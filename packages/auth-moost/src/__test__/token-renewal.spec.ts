import { generateTotpCode, generateTotpSecret } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { OAuthRuntime } from "../oauth/oauth-runtime";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
  type PrepareFlowOpts,
} from "./flow-utils";

// WHY: whoever STARTED a run holds its state token. An attacker starts one for
// a victim's address, sends the victim the page with that token, and the victim
// types the real code there. What the code opens belongs to the browser that
// typed it: from there on the token the attacker kept must be worthless.

const PASSWORD = "Password123!";
const VICTIM = "victim@example.test";
const TOTP = generateTotpSecret();
const NEW = { newPassword: "Another123!", confirmPassword: "Another123!", consents: [] };

const delivered: Array<AuthDeliveryPayload & { code?: string }> = [];
let required = false;
let ensureEmail = false;

@Inherit()
@Injectable()
@Controller()
class RenewalWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload);
  }
  protected override resolveSignupPolicy() {
    return { allowSignup: true, collectUsername: false };
  }
  protected override resolveEnrollment() {
    return { ensureEmail, ensurePhone: false };
  }
  protected override resolveMfaPolicy(ctx: AuthWfCtx) {
    const policy = super.resolveMfaPolicy(ctx) as NonNullable<AuthWfCtx["mfaPolicy"]>;
    return required ? { ...policy, mode: "required" as const } : policy;
  }
  protected override oauthRuntime(): Promise<OAuthRuntime> {
    return Promise.resolve({
      registry: {
        verifyState: async () => ({ provider: "test", redirect: "/", random: "seed" }),
        deriveSeededPkce: () => ({ verifier: "v", nonce: "n" }),
        require: () => ({
          exchange: async () => ({ provider: "test", subject: "attacker", email: VICTIM }),
        }),
        redirectUri: () => "https://app.test/cb",
      },
      federated: {
        resolveUser: async () => ({
          kind: "needs-link",
          candidateUserId: (await this.users.findByHandle(VICTIM))!.id,
        }),
        linkIdentity: async (link: { subject: string }) => void linked.push(link.subject),
      },
    } as unknown as OAuthRuntime);
  }
}

const linked: string[] = [];
const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;
const textOf = (res: FlowResponse) => JSON.stringify(res.body).slice(0, 400);
const code = (value = delivered.at(-1)!.code) => ({
  formData: { code: value, rememberDevice: false },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  delivered.length = 0;
  linked.length = 0;
  required = false;
  ensureEmail = false;
});
afterEach(() => {
  vi.useRealTimers();
});

const boot = (opts: PrepareFlowOpts = {}) =>
  prepareFlowApp({ workflowClass: RenewalWorkflow, ...opts });

/** The victim's answer is on `form`; the attacker's copy of the token gets nothing. */
async function expectTokenMoved(
  app: PreparedFlowApp,
  kept: string,
  victim: FlowResponse,
  form: string,
  input: object,
): Promise<void> {
  expect(formOf(victim), textOf(victim)).toBe(form);
  expect(victim.body.wfs).not.toBe(kept);
  for (const attempt of [{}, input]) {
    const attacker = await app.submit(kept, attempt);
    expect(attacker.status, textOf(attacker)).toBe(410);
    expect(attacker.body.code).toBe("WF_EXPIRED");
  }
  // The victim's page goes on with the token its answer carried.
  const next = await app.submit(victim.body.wfs, input);
  expect(next.status, textOf(next)).toBe(201);
}

describe("a proof moves the run to a token only its answer carries", () => {
  it("recovery: the code is typed into a run someone else started", async () => {
    const app = await boot();
    const id = await app.seedUser(VICTIM, PASSWORD);
    const started = await app.start("auth/recovery/flow");
    const kept = (await app.submit(started.body.wfs, { formData: { email: VICTIM } })).body.wfs;

    const victim = await app.submit(kept, code());
    await expectTokenMoved(app, kept, victim, "SetPasswordForm", { formData: NEW });
    expect(await app.users.verifyPassword(id, NEW.newPassword)).toBe(true);
  });

  it("signup: the account of the victim's address is not the starter's", async () => {
    const app = await boot();
    const started = await app.start("auth/signup/flow");
    const kept = (await app.submit(started.body.wfs, { formData: { email: VICTIM } })).body.wfs;
    const victim = await app.submit(kept, code());
    await expectTokenMoved(app, kept, victim, "SetPasswordForm", { formData: NEW });
  });

  it("sign-in: an emailed code, with another form after it", async () => {
    const app = await boot();
    const id = await app.seedUser("victim", PASSWORD);
    await app.users.addMfaMethod(id, { name: "email", value: VICTIM, confirmed: true });
    await app.users.update(id, { password: { isInitial: true } } as never);
    const kept = (await app.login("victim", PASSWORD)).body.wfs;
    const victim = await app.submit(kept, code());
    await expectTokenMoved(app, kept, victim, "SetPasswordForm", { formData: NEW });
  });

  it("sign-in: an authenticator code, with another form after it", async () => {
    const app = await boot();
    const id = await app.seedUser("victim", PASSWORD);
    await app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
    await app.users.update(id, { password: { isInitial: true } } as never);
    const kept = (await app.login("victim", PASSWORD)).body.wfs;
    const victim = await app.submit(kept, code(generateTotpCode(TOTP)));
    await expectTokenMoved(app, kept, victim, "SetPasswordForm", { formData: NEW });
  });

  it("sign-in: the password, where runs start in the durable store already", async () => {
    const app = await boot({ durableStart: true });
    const id = await app.seedUser("victim", PASSWORD);
    await app.users.update(id, { password: { isInitial: true } } as never);
    const kept = (await app.start("auth/login/flow")).body.wfs;
    const credentials = { formData: { username: "victim", password: PASSWORD } };
    const victim = await app.submit(kept, credentials);
    await expectTokenMoved(app, kept, victim, "SetPasswordForm", { formData: NEW });
  });

  it("sign-in: a new password, and a confirmed channel", async () => {
    ensureEmail = true;
    required = true;
    const app = await boot();
    const id = await app.seedUser("victim", PASSWORD);
    await app.users.update(id, { password: { isInitial: true } } as never);
    const first = (await app.login("victim", PASSWORD)).body.wfs;
    const atEmail = await app.submit(first, { formData: NEW });
    expect(formOf(atEmail), textOf(atEmail)).toBe("AskEmailForm");
    expect((await app.submit(first)).status).toBe(410);

    const kept = (await app.submit(atEmail.body.wfs, { formData: { email: VICTIM, consents: [] } }))
      .body.wfs;
    expect(kept).toBe(atEmail.body.wfs); // nothing was proven in between
    vi.setSystemTime(Date.now() + 120_000);
    const victim = await app.submit(kept, code());
    await expectTokenMoved(app, kept, victim, "PincodeForm", code());
  });

  it("a wrong code keeps the token: the page can try again", async () => {
    const app = await boot();
    await app.seedUser(VICTIM, PASSWORD);
    const started = await app.start("auth/recovery/flow");
    const kept = (await app.submit(started.body.wfs, { formData: { email: VICTIM } })).body.wfs;
    const wrong = await app.submit(kept, code("nope"));
    expect(formOf(wrong)).toBe("PincodeForm");
    expect(wrong.body.wfs).toBe(kept);
    expect(formOf(await app.submit(kept, code()))).toBe("SetPasswordForm");
  });

  it("client-held state: the kept token is still at the code, which is used up", async () => {
    const app = await boot({ storeMode: "encapsulated" });
    await app.seedUser(VICTIM, PASSWORD);
    const started = await app.start("auth/recovery/flow");
    const kept = (await app.submit(started.body.wfs, { formData: { email: VICTIM } })).body.wfs;
    const victim = await app.submit(kept, code());
    expect(formOf(victim)).toBe("SetPasswordForm");
    for (const attempt of [{ formData: NEW }, code()]) {
      const attacker = await app.submit(kept, attempt);
      expect(formOf(attacker), textOf(attacker)).toBe("PincodeForm");
    }
  });
});

describe("a federated identity is linked in the browser that brought it", () => {
  const callback = { formData: { state: "s", code: "c" } };
  const cookie = { cookie: "aooth_oauth=seed" };

  it("the owner's password typed into someone else's run links nothing", async () => {
    const app = await boot();
    await app.seedUser(VICTIM, PASSWORD);
    const attacker = await app.start("auth/login/flow", cookie, callback);
    expect(formOf(attacker), textOf(attacker)).toBe("ProveControlForm");

    const victim = await app.submit(attacker.body.wfs, { formData: { password: PASSWORD } });
    expect(linked).toEqual([]);
    expect(victim.body).toMatchObject({
      finished: true,
      next: { action: { type: "redirect", target: "/login?error=oauth", reason: "oauth-failed" } },
    });
  });

  it("in the same browser it is linked", async () => {
    const app = await boot();
    await app.seedUser(VICTIM, PASSWORD);
    const started = await app.start("auth/login/flow", cookie, callback);
    const done = await app.submit(started.body.wfs, { formData: { password: PASSWORD } }, cookie);
    expect(linked).toEqual(["attacker"]);
    expect(done.body.wfs).not.toBe(started.body.wfs);
  });
});
