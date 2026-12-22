import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
  setPasswordInput,
} from "./flow-utils";

// WHY: signup creates the (inactive) account once the email is proven and
// before the password is set. Closing the tab there must not burn the address:
// signing up again with the same proven email continues on the same account.
// Any other existing account — an admin's, an invited or a deactivated one —
// is never taken over that way.

const EMAIL = "new@example.test";
const delivered: Array<{ code?: string }> = [];

@Inherit()
@Injectable()
@Controller()
class SignupWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload as { code?: string });
  }
  protected override resolveSignupPolicy() {
    return { allowSignup: true, collectUsername: false };
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  delivered.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

const boot = () => prepareFlowApp({ workflowClass: SignupWorkflow });
const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;

/** Sign up with EMAIL up to (and including) the emailed code. */
async function proveEmail(app: PreparedFlowApp): Promise<FlowResponse> {
  vi.setSystemTime(Date.now() + 120_000);
  const started = await app.start("auth/signup/flow");
  const atCode = await app.submit(started.body.wfs, { formData: { email: EMAIL } });
  return app.submit(atCode.body.wfs, {
    formData: { code: delivered.at(-1)!.code, rememberDevice: false },
  });
}

describe("a signup abandoned before its password", () => {
  it("is continued by signing up again: same account, active after the password", async () => {
    const app = await boot();
    expect(formOf(await proveEmail(app))).toBe("SetPasswordForm");
    const first = await app.users.findByHandle(EMAIL);
    expect(first?.account.active).toBe(false);

    const again = await proveEmail(app);
    expect(formOf(again), JSON.stringify(again.body).slice(0, 300)).toBe("SetPasswordForm");
    await app.submit(again.body.wfs, setPasswordInput);
    const done = await app.users.findByHandle(EMAIL);
    expect(done?.id).toBe(first?.id);
    expect(done?.account).toMatchObject({ active: true, verifiedEmail: EMAIL });
    expect(done?.account.pendingSignup).toBeFalsy();
    expect(await app.users.verifyPassword(done!.id, "NewPassword456!")).toBe(true);
  });

  it("a finished signup is a registered account", async () => {
    const app = await boot();
    const atPassword = await proveEmail(app);
    await app.submit(atPassword.body.wfs, setPasswordInput);
    const again = await proveEmail(app);
    expect(formOf(again)).toBeUndefined();
    expect(again.body.finished).toBe(true);
  });

  for (const [name, account] of [
    ["created by an admin and not activated", {}],
    ["invited", { pendingInvitation: true }],
    ["whose abandoned signup was locked", { pendingSignup: true, locked: true }],
  ] as const) {
    it(`does not take over an inactive account ${name}`, async () => {
      const app = await boot();
      const user = await app.users.createUser(EMAIL, "Password123!");
      await app.users.update(user.id, { account } as never);
      const res = await proveEmail(app);
      expect(formOf(res)).toBeUndefined();
      expect(res.body.finished).toBe(true);
      expect((await app.users.getUser(user.id)).account.active).toBe(false);
      expect(await app.users.verifyPassword(user.id, "Password123!")).toBe(true);
    });
  }

  it("does not take over an account deactivated after its signup", async () => {
    const app = await boot();
    const atPassword = await proveEmail(app);
    await app.submit(atPassword.body.wfs, setPasswordInput);
    const user = await app.users.findByHandle(EMAIL);
    await app.users.deactivateAccount(user!.id);
    expect(formOf(await proveEmail(app))).toBeUndefined();
  });
});
