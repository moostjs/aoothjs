import { generateTotpSecret } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import { type FlowResponse, FlowWorkflow, prepareFlowApp, setPasswordInput } from "./flow-utils";

// WHY: signing a user in at the end of a recovery or a signup is a shortcut
// for the sign-in they would do next. Whatever that sign-in refuses or asks
// for — a lock that still holds, a second factor — the shortcut must not skip.

const EMAIL = "alice@example.test";
const delivered: Array<{ code?: string }> = [];
let required = false;
const logins: string[] = [];

@Inherit()
@Injectable()
@Controller()
class GateWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload as { code?: string });
  }
  protected override resolveSignupPolicy() {
    return { allowSignup: true, collectUsername: false };
  }
  protected override resolveMfaPolicy(ctx: AuthWfCtx) {
    const policy = super.resolveMfaPolicy(ctx) as NonNullable<AuthWfCtx["mfaPolicy"]>;
    return required ? { ...policy, mode: "required" as const } : policy;
  }
  protected override afterLogin(ctx: AuthWfCtx): void {
    logins.push(ctx.subject!);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  delivered.length = 0;
  logins.length = 0;
  required = false;
});
afterEach(() => {
  vi.useRealTimers();
});

const boot = () =>
  prepareFlowApp({ workflowClass: GateWorkflow, workflowOpts: { autoLoginOnRecover: true } });
type App = Awaited<ReturnType<typeof boot>>;

/** Prove EMAIL in `flow` and set a password. */
async function finish(app: App, flow: "recovery" | "signup"): Promise<FlowResponse> {
  const started = await app.start(`auth/${flow}/flow`);
  const atCode = await app.submit(started.body.wfs, { formData: { email: EMAIL } });
  const atPassword = await app.submit(atCode.body.wfs, {
    formData: { code: delivered.at(-1)!.code, rememberDevice: false },
  });
  return app.submit(atPassword.body.wfs, setPasswordInput);
}

const RESET_DONE = {
  finished: true,
  message: { level: "success", text: "Password updated. Redirecting to sign-in…" },
  next: {
    trigger: "auto",
    action: { type: "redirect", target: "/login", reason: "reset-success" },
  },
};

/** The run ended on the way to the sign-in page: no tokens, no login on record. */
async function expectNoSession(app: App, res: FlowResponse, finishBody: object): Promise<void> {
  expect(res.body).toMatchObject(finishBody);
  expect(res.body.data).toBeUndefined();
  const { id, account } = (await app.users.findByHandle(EMAIL))!;
  expect(await app.auth.listSessions(id)).toEqual([]);
  expect(account.lastLogin).toBe(0);
  expect(logins).toEqual([]);
}

describe("autoLoginOnRecover and the account's lock", () => {
  it("a timed lock that holds: the password is reset, nobody is signed in", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, "Password123!");
    await app.users.lockAccount(id, "test", 60_000);
    await expectNoSession(app, await finish(app, "recovery"), RESET_DONE);
    expect(await app.users.verifyPassword(id, "NewPassword456!")).toBe(true);
    expect((await app.users.getUser(id)).account.locked).toBe(true);
  });

  it("a timed lock that lapsed: signed in, and the lock is lifted", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, "Password123!");
    await app.users.lockAccount(id, "test", 60_000);
    vi.setSystemTime(Date.now() + 61_000);
    const done = await finish(app, "recovery");
    expect(done.body.data?.accessToken, JSON.stringify(done.body).slice(0, 300)).toBeDefined();
    expect((await app.users.getUser(id)).account.locked).toBe(false);
  });

  // WHY: a reset is how an owner throws out whoever reads the mailbox.
  it("a reset between the new password and the sign-in: no session", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, "Password123!");
    const issue = app.auth.issue.bind(app.auth);
    app.auth.issue = async (...args: Parameters<typeof issue>) => {
      vi.setSystemTime(Date.now() + 5);
      await app.users.setPassword(id, "ResetByOwner1!");
      await app.auth.revokeAllForUser(id);
      return issue(...args);
    };
    const res = await finish(app, "recovery");
    expect(res).toMatchObject({
      status: 410,
      body: { code: "PASSWORD_CHANGED_SIGN_IN_AGAIN" },
    });
    expect(await app.auth.listSessions(id)).toEqual([]);
    expect(await app.users.verifyPassword(id, "ResetByOwner1!")).toBe(true);
  });
});

describe("a required second factor and the sign-in at the end of a flow", () => {
  const SIGN_IN = {
    finished: true,
    next: {
      trigger: "immediate",
      action: { type: "redirect", target: "/login", reason: "fresh-login-required" },
    },
  };
  const totp = () => ({ name: "totp", value: generateTotpSecret(), confirmed: true });

  it("signup: the account is created, and its first sign-in enrols the factor", async () => {
    required = true;
    const app = await boot();
    await expectNoSession(app, await finish(app, "signup"), SIGN_IN);
    expect((await app.users.findByHandle(EMAIL))!.account.active).toBe(true);
    const first = await app.login(EMAIL, "NewPassword456!");
    expect(first.body.inputRequired?.payload?.id).toBe("EnrollPickMethodForm");
  });

  it("recovery of an account without a factor", async () => {
    required = true;
    const app = await boot();
    await app.seedUser(EMAIL, "Password123!");
    await expectNoSession(app, await finish(app, "recovery"), RESET_DONE);
  });

  it("an optional one holds nobody up", async () => {
    const app = await boot();
    const signup = await finish(app, "signup");
    expect(signup.body.data?.accessToken, JSON.stringify(signup.body).slice(0, 300)).toBeDefined();
    vi.setSystemTime(Date.now() + 120_000);
    // a resolver may answer per user: this account is asked for its factor
    const { id } = (await app.users.findByHandle(EMAIL))!;
    await app.users.addMfaMethod(id, totp());
    const before = (await app.users.getUser(id)).account.lastLogin;
    const reset = await app.start("auth/recovery/flow");
    const atCode = await app.submit(reset.body.wfs, { formData: { email: EMAIL } });
    const atPassword = await app.submit(atCode.body.wfs, {
      formData: { code: delivered.at(-1)!.code, rememberDevice: false },
    });
    const again = { newPassword: "Third789!", confirmPassword: "Third789!", consents: [] };
    const done = await app.submit(atPassword.body.wfs, { formData: again });
    expect(done.body).toMatchObject(RESET_DONE);
    expect((await app.users.getUser(id)).account.lastLogin).toBe(before);
  });
});
