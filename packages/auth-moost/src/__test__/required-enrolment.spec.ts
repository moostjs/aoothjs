import { generateTotpCode } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConsentStore } from "../consent.store";
import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx, MfaTransport } from "../workflow/auth-workflow.ctx";
import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
} from "./flow-utils";

// WHY: a required second factor, a pinned address and an address rule are
// controls of the deployment. A caller who has only the password must not get
// past them with an action the form hides, or through the other form that
// collects an address.

let mode: "required" | "optional";
let transports: MfaTransport[];
let enrollment: { ensureEmail: boolean; ensurePhone: boolean };
let pinned: Partial<Record<MfaTransport, string>>;
let domain: string | undefined;
let enrolFirst: boolean;
let trust: boolean;
let notify: boolean;
const delivered: AuthDeliveryPayload[] = [];

@Inherit()
@Injectable()
@Controller()
class EnrolWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload);
  }
  protected override resolveEnrollment() {
    return enrollment;
  }
  protected override resolveMfaPolicy() {
    return { mode, availableTransports: transports, issuer: "Test" };
  }
  protected override async resolveEnrollAddress(_ctx: AuthWfCtx, method: MfaTransport) {
    return pinned[method] ?? "collect";
  }
  protected override resolveDeviceTrust() {
    return { enabled: trust, optIn: false, skipsMfa: true };
  }
  protected override resolveFinalize() {
    return { notifyNewDevice: notify, redirect: false as const };
  }
  override async checkConfirmedFactor(ctx: AuthWfCtx): Promise<undefined> {
    await super.checkConfirmedFactor(ctx);
    if (enrolFirst) ctx.mfa!.hadFactor = true;
    return undefined;
  }
  protected override async validateMfaAddress(ctx: AuthWfCtx, method: MfaTransport, value: string) {
    if (method === "email" && domain && !value.trim().endsWith(domain)) return "Corporate only";
    return super.validateMfaAddress(ctx, method, value);
  }
}

const HANDLE = "user@corp.example";
const PASSWORD = "Password123!";
const OTHER = "other@example.test";

beforeEach(() => {
  mode = "required";
  transports = ["email"];
  enrollment = { ensureEmail: false, ensurePhone: false };
  pinned = {};
  domain = undefined;
  enrolFirst = false;
  trust = false;
  notify = false;
  delivered.length = 0;
});

const formOf = (res: FlowResponse): string | undefined => res.body.inputRequired?.payload?.id;
const recipients = () => delivered.map((d) => (d as { recipient?: string }).recipient);
const code = () => ({
  formData: { code: (delivered.at(-1) as { code?: string }).code!, rememberDevice: false },
});
const address = (value: string) => ({ formData: { address: value } });
const email = (value: string) => ({ formData: { email: value, consents: [] } });

async function start(
  clock?: () => number,
): Promise<{ app: PreparedFlowApp; id: string; res: FlowResponse }> {
  const app = await prepareFlowApp({
    workflowClass: EnrolWorkflow,
    userConfig: { deviceTrust: { secret: "test-device-trust-secret" }, clock },
  });
  const id = await app.seedUser(HANDLE, PASSWORD);
  return { app, id, res: await app.login(HANDLE, PASSWORD) };
}
const factors = async (app: PreparedFlowApp, id: string) =>
  (await app.users.getUser(id)).mfa.methods.map((m) => [m.name, m.value, m.confirmed]);

describe("a required enrolment cannot be skipped", () => {
  for (const only of ["email", "sms", "totp"] as const) {
    it(`${only} as the only method: \`skip\` signs nobody in, at any form`, async () => {
      transports = [only];
      const { app, id, res } = await start();
      const first = only === "totp" ? "EnrollTotpQrForm" : "EnrollAddressForm";
      expect(formOf(res)).toBe(first);
      const skipped = await app.submit(res.body.wfs, { action: "skip" });
      expect(skipped.body.finished, JSON.stringify(skipped.body)).toBeFalsy();
      expect(skipped.setCookies).toHaveLength(0);
      if (only === "totp") return;
      const value = only === "email" ? HANDLE : "+15550001111";
      const again = await app.login(HANDLE, PASSWORD);
      const atCode = await app.submit(again.body.wfs, address(value));
      expect(formOf(atCode)).toBe("EnrollConfirmForm");
      const skippedCode = await app.submit(atCode.body.wfs, { action: "skip" });
      expect(skippedCode.body.finished, JSON.stringify(skippedCode.body)).toBeFalsy();
      expect(skippedCode.setCookies).toHaveLength(0);
      expect(await factors(app, id)).toEqual([]);
    });
  }

  it("a pinned address leads straight to the code form, and `skip` is refused there too", async () => {
    pinned = { email: HANDLE };
    const { app, res } = await start();
    expect(formOf(res)).toBe("EnrollConfirmForm");
    const skipped = await app.submit(res.body.wfs, { action: "skip" });
    expect(skipped.body.finished, JSON.stringify(skipped.body)).toBeFalsy();
    expect(skipped.setCookies).toHaveLength(0);
  });

  it("the forms are told the mode, so they hide the action", async () => {
    const { app, res } = await start();
    expect(res.body.inputRequired?.context?.public?.mfaEnroll?.mode).toBe("required");
    const atCode = await app.submit(res.body.wfs, address(HANDLE));
    expect(atCode.body.inputRequired?.context?.public?.mfaEnroll?.mode).toBe("required");
  });

  it("an optional enrolment is still skipped", async () => {
    mode = "optional";
    const { app, res } = await start();
    const skipped = await app.submit(res.body.wfs, { action: "skip" });
    expect(skipped.body.finished, JSON.stringify(skipped.body)).toBe(true);
  });
});

describe("ensureEmail / ensurePhone keep to the deployment's address rules", () => {
  it("a pinned email is never typed: one code to it, and it becomes the factor", async () => {
    enrollment.ensureEmail = true;
    pinned = { email: HANDLE };
    const { app, id, res } = await start();
    expect(formOf(res)).toBe("PincodeForm");
    expect(recipients()).toEqual([HANDLE]);
    const typed = await app.submit(res.body.wfs, email(OTHER));
    expect(typed.body.finished).toBeFalsy();
    expect(recipients()).toEqual([HANDLE]);
    const done = await app.submit(typed.body.wfs ?? res.body.wfs, code());
    expect(formOf(done)).toBe("PincodeForm"); // the MFA challenge of the confirmed channel
    expect(await factors(app, id)).toEqual([["email", HANDLE, true]]);
  });

  it("a pinned phone is never typed either", async () => {
    transports = ["sms"];
    enrollment.ensurePhone = true;
    pinned = { sms: "+1 (555) 000-1111" };
    const { app, id, res } = await start();
    expect(formOf(res)).toBe("PincodeForm");
    expect(recipients()).toEqual(["+15550001111"]);
    await app.submit(res.body.wfs, code());
    expect(await factors(app, id)).toEqual([["sms", "+15550001111", true]]);
  });

  it("a typed email passes validateMfaAddress", async () => {
    enrollment.ensureEmail = true;
    domain = "@corp.example";
    const { app, id, res } = await start();
    expect(formOf(res)).toBe("AskEmailForm");
    const refused = await app.submit(res.body.wfs, email(OTHER));
    expect(formOf(refused)).toBe("AskEmailForm");
    expect(JSON.stringify(refused.body)).toContain("Corporate only");
    expect(delivered).toHaveLength(0);
    expect(await factors(app, id)).toEqual([]);
    const accepted = await app.submit(refused.body.wfs, email(HANDLE));
    expect(formOf(accepted)).toBe("PincodeForm");
    expect(recipients()).toEqual([HANDLE]);
  });

  it("an email factor the run enrolled is the confirmed channel: it is not asked for again", async () => {
    // A login that enrols before `ask/email` runs (an app's own order or step).
    enrollment.ensureEmail = true;
    enrolFirst = true;
    pinned = { email: HANDLE };
    const { app, id, res } = await start();
    expect(formOf(res)).toBe("EnrollConfirmForm");
    const done = await app.submit(res.body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
    expect(recipients()).toEqual([HANDLE]);
    expect(await factors(app, id)).toEqual([["email", HANDLE, true]]);
  });
});

describe("a sign-in paused at the enrolment while the user confirms a factor elsewhere", () => {
  const byUser = (app: PreparedFlowApp, id: string) =>
    app.users.addMfaMethod(id, { name: "email", value: HANDLE, confirmed: true });

  it("answers 410 at the address and the code form, and the user's factor stays", async () => {
    const { app, id, res } = await start();
    const atCode = await app.submit(res.body.wfs, address(OTHER));
    await byUser(app, id);
    for (const [wfs, input] of [
      [res.body.wfs, address(OTHER)],
      [atCode.body.wfs, code()],
    ] as const) {
      const late = await app.submit(wfs, input);
      expect(late.status, JSON.stringify(late.body)).toBe(410);
      expect(late.setCookies).toHaveLength(0);
    }
    expect(await factors(app, id)).toEqual([["email", HANDLE, true]]);
  });

  it("the same at the picker, and for `skip` of an optional enrolment", async () => {
    mode = "optional";
    transports = ["email", "totp"];
    const { app, id, res } = await start();
    expect(formOf(res)).toBe("EnrollPickMethodForm");
    await byUser(app, id);
    const late = await app.submit(res.body.wfs, { action: "skip" });
    expect(late.status, JSON.stringify(late.body)).toBe(410);
  });

  it("the same for a manage-MFA dialog left open: no factor is replaced without the step-up", async () => {
    mode = "optional";
    const { app, id, res } = await start();
    const { accessToken } = (await app.submit(res.body.wfs, { action: "skip" })).body.data;
    const step = (body: unknown) =>
      app.post("/auth/add-mfa", body, { authorization: `Bearer ${accessToken}` });
    const { wfs } = (await step({ wfid: "auth/add-mfa/flow" })).body;
    const open = await step({ wfs, input: { formData: { password: PASSWORD } } });
    expect(formOf(open)).toBe("EnrollAddressForm");
    await byUser(app, id);
    const late = await step({ wfs: open.body.wfs, input: address(OTHER) });
    expect(late.status, JSON.stringify(late.body)).toBe(410);
    expect(await factors(app, id)).toEqual([["email", HANDLE, true]]);
  });
});

describe("a remembered device and a factor", () => {
  const withCookie = async (app: PreparedFlowApp, cookies: string[]) => {
    const cookie = cookies.map((c) => c.split(";")[0]).join("; ");
    const started = await app.start("auth/login/flow");
    const input = { formData: { username: HANDLE, password: PASSWORD } };
    return app.submit(started.body.wfs, input, { cookie });
  };

  it("one remembered after a skipped enrolment stands in for no required or later factor", async () => {
    trust = true;
    mode = "optional";
    const { app, id, res } = await start();
    const skipped = await app.submit(res.body.wfs, { action: "skip" });
    expect(skipped.body.finished).toBe(true);
    expect(await app.users.listTrustedDevices(id)).toHaveLength(1);
    // The device still spares the optional question.
    expect((await withCookie(app, skipped.setCookies)).body.finished).toBe(true);
    mode = "required";
    expect(formOf(await withCookie(app, skipped.setCookies))).toBe("EnrollAddressForm");
    await app.users.addMfaMethod(id, { name: "email", value: HANDLE, confirmed: true });
    expect(await app.users.listTrustedDevices(id)).toHaveLength(0);
    expect(formOf(await withCookie(app, skipped.setCookies))).toBe("PincodeForm");
  });

  it("one remembered after the factor keeps skipping the challenge", async () => {
    trust = true;
    const { app, id, res } = await start();
    const atCode = await app.submit(res.body.wfs, address(HANDLE));
    const done = await app.submit(atCode.body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body)).toBe(true);
    expect(await app.users.listTrustedDevices(id)).toHaveLength(1);
    expect((await withCookie(app, done.setCookies)).body.finished).toBe(true);
  });
});

describe("what a confirmed address is recorded as", () => {
  it("the new-device notice goes to the address known before the enrolment", async () => {
    notify = true;
    const app = await prepareFlowApp({ workflowClass: EnrolWorkflow });
    const id = await app.seedUser(HANDLE, PASSWORD);
    await app.users.setVerifiedEmail(id, HANDLE);
    await app.users.update(id, { account: { lastLogin: 1 } } as never); // not the first sign-in
    const res = await app.login(HANDLE, PASSWORD);
    const atCode = await app.submit(res.body.wfs, address(OTHER));
    const done = await app.submit(atCode.body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body)).toBe(true);
    const notice = delivered.find((d) => d.kind === "new-device-notice");
    expect((notice as { recipient?: string } | undefined)?.recipient).toBe(HANDLE);
  });

  it("a code confirms the address it was sent to, not one another run stored since", async () => {
    enrollment.ensureEmail = true;
    const { app, id, res } = await start();
    const mine = await app.submit(res.body.wfs, email(HANDLE));
    const sent = code();
    const other = await app.login(HANDLE, PASSWORD);
    await app.submit(other.body.wfs, email(OTHER));
    await app.submit(mine.body.wfs, sent);
    expect(await factors(app, id)).toEqual([["email", HANDLE, true]]);
  });

  it("a pinned phone records no disclosure, also after a typed email showed one", async () => {
    transports = ["email", "sms"];
    enrollment = { ensureEmail: true, ensurePhone: true };
    pinned = { sms: "+15550001111" };
    const record = vi.spyOn(ConsentStore.prototype, "recordOtpChannelConsent");
    const { app, id, res } = await start();
    const atCode = await app.submit(res.body.wfs, email(HANDLE));
    const atPhone = await app.submit(atCode.body.wfs, code());
    expect(recipients()).toEqual([HANDLE, "+15550001111"]);
    await app.submit(atPhone.body.wfs, code());
    expect(await factors(app, id)).toContainEqual(["sms", "+15550001111", true]);
    expect(record.mock.calls.map((call) => call[1])).toEqual(["email"]);
    record.mockRestore();
  });
});

// WHY: a code is checked at the time of the service's clock at the sign-in; the
// enrolment took the time of the machine and refused the same code.
it("an authenticator app is enrolled and used at the time of the service's clock", async () => {
  transports = ["totp"];
  const clock = () => Date.now() - 86_400_000;
  const { app, res } = await start(clock);
  const secret = JSON.stringify(app.savedStates.at(-1)).match(/"secret":"([A-Z2-7]+)"/)![1];
  const totp = (rest = {}) => ({
    formData: { code: generateTotpCode(secret, { clock }), ...rest },
  });
  const atCode = await app.submit(res.body.wfs, { formData: {} });
  const enrolled = await app.submit(atCode.body.wfs, totp());
  expect(enrolled.body.finished, JSON.stringify(enrolled.body)).toBe(true);
  const again = await app.login(HANDLE, PASSWORD);
  const signedIn = await app.submit(again.body.wfs, totp({ rememberDevice: false }));
  expect(signedIn.body.finished, JSON.stringify(signedIn.body)).toBe(true);
});
