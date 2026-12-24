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
  protected override afterLogin(ctx: AuthWfCtx): void {
    logins.push(ctx.subject!);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  delivered.length = 0;
  logins.length = 0;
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
});
