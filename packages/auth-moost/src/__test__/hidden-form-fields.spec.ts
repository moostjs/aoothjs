import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConsentStore } from "../consent.store";
import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import {
  type FlowResponse,
  FlowWorkflow,
  pauseOnForcedPasswordChange,
  prepareFlowApp,
} from "./flow-utils";

// WHY: `consents` and `rememberDevice` are required fields of the bundled
// forms, hidden most of the time. A client of one's own that sends what the
// form shows got "Expected array" / "Expected boolean" for a field it never saw.

const PASSWORD = "Password123!";
let trust: boolean;
const delivered: AuthDeliveryPayload[] = [];

@Inherit()
@Injectable()
@Controller()
class CodeWorkflow extends FlowWorkflow {
  protected override deliver(payload: AuthDeliveryPayload): void {
    delivered.push(payload);
  }
  protected override resolveDeviceTrust() {
    return { enabled: trust, optIn: true, skipsMfa: true };
  }
}

beforeEach(() => {
  trust = false;
  delivered.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const errorsOf = (res: FlowResponse) => res.body.inputRequired?.context?.errors;

async function atCode() {
  const app = await prepareFlowApp({
    workflowClass: CodeWorkflow,
    userConfig: { deviceTrust: { secret: "s" } },
  });
  const id = await app.seedUser("alice", PASSWORD);
  await app.users.addMfaMethod(id, { name: "email", value: "a@x.test", confirmed: true });
  const { wfs } = (await app.login("alice", PASSWORD)).body;
  const { code } = delivered.at(-1) as { code: string };
  return { app, wfs, code };
}

describe("a field the form does not show may be left out", () => {
  it("rememberDevice, when devices are not trusted", async () => {
    const { app, wfs, code } = await atCode();
    const done = await app.submit(wfs, { formData: { code } });
    expect(done.body.finished, JSON.stringify(errorsOf(done))).toBe(true);
  });

  it("consents, when none is pending", async () => {
    const app = await prepareFlowApp();
    const wfs = await pauseOnForcedPasswordChange(app);
    const next = { newPassword: "NewPassword456!", confirmPassword: "NewPassword456!" };
    const res = await app.submit(wfs, { formData: next });
    expect(errorsOf(res)).toBeUndefined();
    expect(res.body.inputRequired?.payload?.id).toBe("EnrollPickMethodForm");
  });
});

describe("a field the form shows is still asked for", () => {
  it("rememberDevice, when the user may choose", async () => {
    trust = true;
    const { app, wfs, code } = await atCode();
    const res = await app.submit(wfs, { formData: { code } });
    expect(errorsOf(res)).toHaveProperty("rememberDevice");
    const done = await app.submit(res.body.wfs, { formData: { code, rememberDevice: true } });
    expect(done.setCookies.some((c) => c.startsWith("aooth_trusted_device="))).toBe(true);
  });

  // WHY: taken as "declined", an optional consent nobody saw would be recorded.
  it("consents, when one is pending, an optional one too", async () => {
    vi.spyOn(ConsentStore.prototype, "getPendingConsents").mockResolvedValue([
      { id: "news", text: "Newsletter" },
    ]);
    const app = await prepareFlowApp();
    const wfs = await pauseOnForcedPasswordChange(app);
    const next = { newPassword: "NewPassword456!", confirmPassword: "NewPassword456!" };
    expect(errorsOf(await app.submit(wfs, { formData: next }))).toHaveProperty("consents");
  });
});
