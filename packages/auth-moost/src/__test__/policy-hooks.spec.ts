import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";
import { UserService, UserStoreMemory } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AuthController } from "../auth.controller";
import { ConsentStore } from "../consent.store";
import { type AuthDeliveryPayload, AuthWorkflow } from "../workflow/auth-workflow";
import type { AuthWfCtx, MfaTransport } from "../workflow/auth-workflow.ctx";
import {
  type FlowResponse,
  FlowWorkflow,
  issueInvite,
  prepareFlowApp,
  type PrepareFlowOpts,
  setPasswordInput,
} from "./flow-utils";

// WHY: what an app's policy hook leaves out, or answers without knowing the
// whole situation, must not open anything the default keeps shut.

const EMAIL = "user@example.test";
const PASSWORD = "Password123!";

let postReset: NonNullable<AuthWfCtx["postReset"]>;
let vouchedFor: string[];
let trust: boolean;
let mfaMode: "required" | "disabled";
let provision: ((ctx: AuthWfCtx) => Promise<void>) | undefined;
const delivered: AuthDeliveryPayload[] = [];

@Inherit()
@Injectable()
@Controller()
class PolicyWorkflow extends FlowWorkflow {
  protected override deliver(payload: AuthDeliveryPayload): void {
    delivered.push(payload);
  }
  protected override resolvePostReset() {
    return postReset;
  }
  protected override resolveMfaPolicy() {
    return { mode: mfaMode, availableTransports: ["email" as const], issuer: "Test" };
  }
  protected override async resolveEnrollAddress(ctx: AuthWfCtx) {
    return ctx.email ?? "collect";
  }
  protected override async afterLogin(ctx: AuthWfCtx): Promise<void> {
    await provision?.(ctx);
  }
  protected override resolveDeviceTrust() {
    return { enabled: trust, optIn: true, skipsMfa: true };
  }
  // The recipe of the docs.
  protected override resolveEnrollPreConfirmed(ctx: AuthWfCtx, method: MfaTransport, to: string) {
    vouchedFor.push(to);
    return !!ctx.accept && method === "email" && to === ctx.email;
  }
}

beforeEach(() => {
  postReset = {};
  vouchedFor = [];
  trust = false;
  mfaMode = "required";
  provision = undefined;
  delivered.length = 0;
});

const formOf = (res: FlowResponse): string | undefined => res.body.inputRequired?.payload?.id;
const code = () => ({
  formData: { code: (delivered.at(-1) as { code: string }).code, rememberDevice: false },
});

describe("resolvePostReset() and the user's sessions", () => {
  async function reset(): Promise<number> {
    const app = await prepareFlowApp({ workflowClass: PolicyWorkflow });
    const id = await app.seedUser(EMAIL, PASSWORD);
    await app.auth.issue(id);
    const started = await app.start("auth/recovery/flow");
    const atCode = await app.submit(started.body.wfs, { formData: { email: EMAIL } });
    const atPassword = await app.submit(atCode.body.wfs, code());
    expect(formOf(atPassword)).toBe("SetPasswordForm");
    const done = await app.submit(atPassword.body.wfs, setPasswordInput);
    expect(done.body.finished, JSON.stringify(done.body)).toBe(true);
    return (await app.auth.listSessions(id)).length;
  }

  it("an override that names only the login page still ends them", async () => {
    postReset = { loginUrl: "/sign-in" };
    expect(await reset()).toBe(0);
  });

  it("only an explicit `false` keeps them", async () => {
    postReset = { loginUrl: "/sign-in", revokeAllSessions: false };
    expect(await reset()).toBe(1);
  });
});

describe("resolveEnrollPreConfirmed() and how the invite travelled", () => {
  const inviteLinkUrl = (token: string) => `https://app.test/invite?wfs=${token}`;

  async function accept(inviteDelivery: "deliver" | "return-link"): Promise<FlowResponse> {
    const app = await prepareFlowApp({
      workflowClass: PolicyWorkflow,
      workflowOpts: { inviteDelivery, inviteLinkUrl },
    });
    const issued = await issueInvite(app, EMAIL);
    const url = issued.body.data?.inviteLink ?? (delivered.at(-1) as { url?: string }).url;
    const opened = await app.submit(new URL(url).searchParams.get("wfs")!);
    return app.submit(opened.body.wfs, setPasswordInput);
  }

  it("a link sent to the inbox proves it: the hook is asked and no code goes out", async () => {
    const res = await accept("deliver");
    expect(formOf(res)).toBeUndefined();
    expect(vouchedFor).toEqual([EMAIL]);
  });

  it("a link handed to the issuer proves nothing: the hook is not asked, a code goes out", async () => {
    const res = await accept("return-link");
    expect(formOf(res)).toBe("EnrollConfirmForm");
    expect(vouchedFor).toEqual([]);
    expect(delivered.at(-1)).toMatchObject({ kind: "enroll-pincode", recipient: EMAIL });
  });
});

describe("resolveDeviceTrust() without UserService's `deviceTrust.secret`", () => {
  // WHY: a missing secret may cost the trusted device. It must neither keep
  // everybody out nor fail the one user who ticks "Remember this device".
  it("signs in without trusting a device, and the log says why", async () => {
    trust = true;
    mfaMode = "disabled";
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = await prepareFlowApp({ workflowClass: PolicyWorkflow });
    await app.seedUser(EMAIL, PASSWORD);
    expect(await app.login(EMAIL, PASSWORD)).toMatchObject({
      status: 201,
      body: { finished: true },
    });
    expect(log.mock.calls.flat().map(String).join("\n")).toContain("deviceTrust: { secret }");
    log.mockRestore();
  });

  it("asks for the second factor and does not offer to remember the device", async () => {
    trust = true;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const offered: boolean[] = [];
    for (const deviceTrust of [undefined, { secret: "s" }]) {
      const app = await prepareFlowApp({
        workflowClass: PolicyWorkflow,
        userConfig: { deviceTrust },
      });
      await app.seedUser(EMAIL, PASSWORD);
      const res = await app.login(EMAIL, PASSWORD);
      expect(formOf(res)).toBe("EnrollAddressForm");
      const code = await app.submit(res.body.wfs, { formData: { address: EMAIL } });
      expect(formOf(code)).toBe("EnrollConfirmForm");
      offered.push(JSON.stringify(code.body).includes('"optIn":true'));
    }
    log.mockRestore();
    expect(offered).toEqual([false, true]);
  });

  it("is nobody's concern while devices are not trusted, nor with the secret", async () => {
    const without = await prepareFlowApp({ workflowClass: PolicyWorkflow });
    await without.seedUser(EMAIL, PASSWORD);
    expect((await without.login(EMAIL, PASSWORD)).status).toBe(201);
    trust = true;
    const app = await prepareFlowApp({
      workflowClass: PolicyWorkflow,
      userConfig: { deviceTrust: { secret: "s" } },
    });
    await app.seedUser(EMAIL, PASSWORD);
    expect((await app.login(EMAIL, PASSWORD)).status).toBe(201);
  });
});

describe("afterLogin() that throws", () => {
  // WHY: the place to provision a tenant at the first sign-in. When that fails,
  // the next sign-in must still be the first one, or it never happens.
  it("does not use up the first login", async () => {
    mfaMode = "disabled";
    const app = await prepareFlowApp({ workflowClass: PolicyWorkflow });
    const id = await app.seedUser(EMAIL, PASSWORD);
    const first: Array<boolean | undefined> = [];
    let down = true;
    provision = async (ctx) => {
      first.push(ctx.isFirstLogin);
      if (down) throw new Error("tenant service is down");
    };
    expect((await app.login(EMAIL, PASSWORD)).status).toBe(500);
    expect((await app.users.getUser(id)).account.lastLogin).toBeFalsy();
    expect(await app.auth.listSessions(id)).toEqual([]);

    down = false;
    expect((await app.login(EMAIL, PASSWORD)).body.finished).toBe(true);
    expect((await app.users.getUser(id)).account.lastLogin).toBeGreaterThan(0);
    await app.login(EMAIL, PASSWORD);
    expect(first).toEqual([true, true, false]);
  });
});

describe("GET /auth/invite/post-redemption and the workflow's options", () => {
  const workflowOpts = {
    loginUrl: "/sign-in",
    messages: { INVITE_ALREADY_ACCEPTED: "Welcome back" },
  };

  async function reclick(opts: PrepareFlowOpts) {
    const app = await prepareFlowApp({ workflowClass: PolicyWorkflow, workflowOpts, ...opts });
    const id = await app.seedUser(EMAIL, PASSWORD);
    const { status, body } = await app.get(`/auth/invite/post-redemption?uid=${id}`);
    expect(status).toBe(200);
    return { text: body.message.text, target: body.next.primary.action.target };
  }

  it("sends people to its `loginUrl`, in its `messages`", async () => {
    expect(await reclick({})).toEqual({ text: "Welcome back", target: "/sign-in" });
  });

  it("the same with an event-scoped workflow", async () => {
    @Inherit()
    @Injectable("FOR_EVENT")
    @Controller()
    class PerEvent extends PolicyWorkflow {}
    expect(await reclick({ workflowClass: PerEvent })).toMatchObject({ target: "/sign-in" });
  });

  it("a workflow registered as an instance DI cannot make: the default page, as before", async () => {
    @Inherit()
    @Controller()
    class ByHand extends AuthWorkflow {
      constructor(_required: string, ...args: ConstructorParameters<typeof AuthWorkflow>) {
        super(...args);
      }
    }
    const users = new UserService(new UserStoreMemory());
    const auth = new AuthCredential({
      store: new CredentialStoreMemory(),
      method: "token",
      accessTtl: 60_000,
    });
    const byHand = new ByHand("x", workflowOpts, users, auth, new ConsentStore());
    expect(await reclick({ workflowClass: byHand as never })).toMatchObject({ target: "/login" });
  });

  it("an override of `resolveInvitePostRedemption()` still decides", async () => {
    @Inherit()
    @Controller("auth")
    class OwnPage extends AuthController {
      protected override resolveInvitePostRedemption() {
        return { ...super.resolveInvitePostRedemption(), loginUrl: "/own" };
      }
    }
    const own = await reclick({ controllerClass: OwnPage });
    expect(own).toEqual({ text: "Welcome back", target: "/own" });
  });
});
