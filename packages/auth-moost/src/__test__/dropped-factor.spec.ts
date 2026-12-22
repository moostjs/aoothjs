import { generateTotpCode, generateTotpSecret } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx, AuthWfMfaPolicy, MfaTransport } from "../workflow/auth-workflow.ctx";
import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
} from "./flow-utils";

// WHY: a policy that no longer offers a method (for this role, say) must not
// keep accepting it from a user who has an offered one — and must not hand an
// account to the password alone when the user has none.

let policy: Omit<AuthWfMfaPolicy, "issuer">;
let pinned: Partial<Record<MfaTransport, string>>;
let vouch: boolean;
let ensureEmail: boolean;
let ensurePhone: boolean;
let trust: boolean;
let optIn: boolean;
/** An app's override that hides factors from the challenge. */
let hide: boolean;
const delivered: AuthDeliveryPayload[] = [];

@Inherit()
@Injectable()
@Controller()
class DroppedWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload);
  }
  protected override resolveMfaPolicy() {
    return { ...policy, issuer: "Test" };
  }
  protected override async resolveEnrollAddress(_ctx: AuthWfCtx, method: MfaTransport) {
    return method in pinned ? pinned[method]! : "collect";
  }
  protected override resolveEnrollPreConfirmed() {
    return vouch;
  }
  protected override resolveEnrollment() {
    return { ensureEmail, ensurePhone };
  }
  protected override resolveAlternateCredentials(ctx: AuthWfCtx) {
    return { ...(super.resolveAlternateCredentials(ctx) as object), magicLink: true } as never;
  }
  protected override resolveDeviceTrust() {
    return { enabled: trust, optIn, skipsMfa: true };
  }
  override async loadEnrolledMfaMethods(ctx: AuthWfCtx): Promise<undefined> {
    await super.loadEnrolledMfaMethods(ctx);
    if (hide) ctx.mfa!.enrolledMethods = [];
    return undefined;
  }
}

const HANDLE = "user@corp.example";
const PASSWORD = "Password123!";
const OTHER = "other@example.test";
const PHONE = "+15550001111";
const PINNED = { email: HANDLE };
const TOTP = generateTotpSecret();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  policy = { mode: "required", availableTransports: ["email"] };
  pinned = {};
  vouch = false;
  ensureEmail = false;
  ensurePhone = false;
  trust = false;
  optIn = false;
  hide = false;
  delivered.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

const formOf = (res: FlowResponse): string | undefined => res.body.inputRequired?.payload?.id;
const recipients = () => delivered.map((d) => (d as { recipient?: string }).recipient);
const code = () => ({
  formData: { code: (delivered.at(-1) as { code?: string }).code!, rememberDevice: false },
});
/** A fresh authenticator code: each counts once, so every use moves to the next time step. */
const totp = () => {
  vi.setSystemTime(Date.now() + 60_000);
  return { formData: { code: generateTotpCode(TOTP), rememberDevice: false } };
};
const address = (value: string) => ({ formData: { address: value } });

const FACTORS = { totp: TOTP, email: HANDLE, sms: PHONE } as const;
async function boot(...confirmed: Array<keyof typeof FACTORS>) {
  const app = await prepareFlowApp({
    workflowClass: DroppedWorkflow,
    userConfig: { deviceTrust: { secret: "test-device-trust-secret" } },
  });
  const id = await app.seedUser(HANDLE, PASSWORD);
  for (const name of confirmed) {
    await app.users.addMfaMethod(id, { name, value: FACTORS[name], confirmed: true });
  }
  if (confirmed[0]) await app.users.setDefaultMfaMethod(id, confirmed[0]);
  return { app, id };
}
const names = async (app: PreparedFlowApp, id: string) =>
  (await app.users.getUser(id)).mfa.methods.filter((m) => m.confirmed).map((m) => m.name);
const refused = (res: FlowResponse) => {
  expect(res.body.finished, JSON.stringify(res.body).slice(0, 300)).toBeFalsy();
  expect(res.setCookies).toHaveLength(0);
};

describe("a user with an offered factor", () => {
  it("proves that one, also when a dropped one is the default", async () => {
    const { app } = await boot("totp", "email");
    const res = await app.login(HANDLE, PASSWORD);
    expect(formOf(res)).toBe("PincodeForm");
    expect(recipients()).toEqual([HANDLE]);
    // The dropped one is neither listed nor taken.
    const listed = res.body.inputRequired?.context?.public?.mfa?.enrolledMethods;
    expect(listed.map((m: { kind: string }) => m.kind)).toEqual(["email"]);
    refused(await app.submit(res.body.wfs, totp()));
    expect((await app.submit(res.body.wfs, code())).body.finished).toBe(true);
  });

  it("the picker lists the offered ones only and refuses a dropped one", async () => {
    policy.availableTransports = ["email", "sms"];
    const { app } = await boot("totp", "email", "sms");
    const res = await app.login(HANDLE, PASSWORD);
    expect(formOf(res)).toBe("Select2faForm");
    const picked = await app.submit(res.body.wfs, { formData: { methodName: "totp" } });
    expect(formOf(picked)).toBe("Select2faForm");
    refused(picked);
  });
});

describe("a user whose confirmed factors are all of dropped methods", () => {
  it("required: proves the old one, then enrols an offered one, then is signed in", async () => {
    const { app, id } = await boot("totp");
    const res = await app.login(HANDLE, PASSWORD);
    expect(formOf(res)).toBe("MfaCodeForm");
    expect(delivered).toHaveLength(0);
    const atEnrol = await app.submit(res.body.wfs, totp());
    expect(formOf(atEnrol)).toBe("EnrollAddressForm");
    refused(await app.submit(atEnrol.body.wfs, { action: "skip" }));
    const again = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, totp());
    const atCode = await app.submit(again.body.wfs, address(HANDLE));
    const done = await app.submit(atCode.body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
    expect(await names(app, id)).toEqual(["totp", "email"]);
    // From now on only the offered one counts.
    vi.setSystemTime(Date.now() + 120_000);
    expect(formOf(await app.login(HANDLE, PASSWORD))).toBe("PincodeForm");
  });

  it("required: the enrolment comes after a forced password change", async () => {
    const { app, id } = await boot("totp");
    await app.users.update(id, { password: { isInitial: true } } as never);
    const atPassword = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, totp());
    expect(formOf(atPassword)).toBe("SetPasswordForm");
    const next = "Another123!";
    const atEnrol = await app.submit(atPassword.body.wfs, {
      formData: { newPassword: next, confirmPassword: next, consents: [] },
    });
    expect(formOf(atEnrol)).toBe("EnrollAddressForm");
  });

  it("required: the channel ensureEmail confirms is the offered factor, nothing more is asked", async () => {
    ensureEmail = true;
    trust = true;
    optIn = true;
    const { app, id } = await boot("totp");
    const atChallenge = await app.login(HANDLE, PASSWORD);
    const atAsk = await app.submit(atChallenge.body.wfs, totp());
    expect(formOf(atAsk)).toBe("AskEmailForm");
    const atCode = await app.submit(atAsk.body.wfs, { formData: { email: HANDLE, consents: [] } });
    // The form names the address, not the authenticator app proved before.
    const shown = atCode.body.inputRequired?.context?.public;
    expect(shown?.pincode?.sentTo).toBeTruthy();
    expect(shown?.mfa?.method).toBeUndefined();
    expect(shown?.mfa?.methodCount).toBeUndefined();
    // Only the challenge's own form offers to remember the device.
    expect(atChallenge.body.inputRequired?.context?.public?.trust?.optIn).toBe(true);
    expect(shown?.trust).toBeUndefined();
    const done = await app.submit(atCode.body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
    expect(await names(app, id)).toEqual(["totp", "email"]);
  });

  it("optional: the old factor is enough", async () => {
    policy.mode = "optional";
    const { app, id } = await boot("totp");
    const done = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, totp());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
    expect(await names(app, id)).toEqual(["totp"]);
  });

  it("required with nothing on offer: the old factor is enough, not an error", async () => {
    policy.availableTransports = [];
    const { app } = await boot("totp");
    const done = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, totp());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
  });

  it("required: a remembered device replaces neither the proof nor the enrolment", async () => {
    trust = true;
    policy = { mode: "required", availableTransports: ["totp"] };
    const { app } = await boot("totp");
    const done = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, totp());
    const cookie = done.setCookies.map((c) => c.split(";")[0]).join("; ");
    const signIn = async () => {
      const { wfs } = (await app.start("auth/login/flow")).body;
      const input = { formData: { username: HANDLE, password: PASSWORD } };
      return app.submit(wfs, input, { cookie });
    };
    expect((await signIn()).body.finished).toBe(true);
    policy.availableTransports = ["email"];
    expect(formOf(await signIn())).toBe("MfaCodeForm");
  });
});

describe("droppedFactorProof: 'pinned-address'", () => {
  beforeEach(() => {
    policy.droppedFactorProof = "pinned-address";
  });

  it("the code to the pinned address replaces the old factor", async () => {
    pinned = PINNED;
    const { app, id } = await boot("totp");
    const res = await app.login(HANDLE, PASSWORD);
    expect(formOf(res)).toBe("EnrollConfirmForm");
    expect(recipients()).toEqual([HANDLE]);
    refused(await app.submit(res.body.wfs, { action: "skip" }));
    vi.setSystemTime(Date.now() + 120_000); // past the resend wait
    const again = await app.login(HANDLE, PASSWORD);
    const done = await app.submit(again.body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
    expect(await names(app, id)).toEqual(["totp", "email"]);
  });

  it("is asked for even when the app vouches for the address", async () => {
    pinned = PINNED;
    vouch = true;
    const { app } = await boot("totp");
    const res = await app.login(HANDLE, PASSWORD);
    expect(formOf(res)).toBe("EnrollConfirmForm");
    expect(recipients()).toEqual([HANDLE]);
  });

  const cases: Array<[string, Partial<AuthWfMfaPolicy>, typeof pinned]> = [
    ["the address is typed", {}, {}],
    ["an authenticator is offered too", { availableTransports: ["email", "totp"] }, PINNED],
    ["the enrolment is optional", { mode: "optional" }, PINNED],
  ];
  for (const [name, change, pins] of cases) {
    it(`does not apply when ${name}: the old factor is asked for`, async () => {
      Object.assign(policy, change);
      pinned = pins;
      const { app } = await boot("sms");
      const res = await app.login(HANDLE, PASSWORD);
      expect(formOf(res)).toBe("PincodeForm");
      expect(recipients()).toEqual([PHONE]);
    });
  }
});

it("pinned-address: a sign-in link to that inbox still asks for the old factor", async () => {
  policy.droppedFactorProof = "pinned-address";
  pinned = PINNED;
  const { app, id } = await boot("totp");
  await app.users.setVerifiedEmail(id, HANDLE);
  const started = await app.start("auth/login/flow");
  const atForm = await app.submit(started.body.wfs, { action: "magicLink" });
  await app.submit(atForm.body.wfs, { formData: { identifier: HANDLE } });
  const landing = await app.submit(app.emails.at(-1)!.token, {});
  const res = await app.submit(landing.body.wfs, { formData: {} });
  expect(formOf(res), JSON.stringify(res.body).slice(0, 300)).toBe("MfaCodeForm");
});

it("an override that hides the user's factor cannot open the enrolment: 410, nothing sent", async () => {
  hide = true;
  const { app, id } = await boot("totp");
  const res = await app.login(HANDLE, PASSWORD);
  expect(res.status, JSON.stringify(res.body)).toBe(410);
  refused(res);
  expect(delivered).toHaveLength(0);
  expect(await names(app, id)).toEqual(["totp"]);
  // A user without any factor still enrols.
  const fresh = await boot();
  expect(formOf(await fresh.app.login(HANDLE, PASSWORD))).toBe("EnrollAddressForm");
});

describe("a sign-in left open after the old factor was proven", () => {
  async function openAtEnrolment() {
    const { app, id } = await boot("totp");
    const res = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, totp());
    const atCode = await app.submit(res.body.wfs, address(OTHER));
    expect(formOf(atCode)).toBe("EnrollConfirmForm");
    return { app, id, atAddress: res.body.wfs, atCode: atCode.body.wfs };
  }
  const changes = {
    "the password changed": (app: PreparedFlowApp, id: string) =>
      app.users.setPassword(id, "Another123!"),
    "the user enrolled an offered factor": (app: PreparedFlowApp, id: string) =>
      app.users.addMfaMethod(id, { name: "email", value: HANDLE, confirmed: true }),
    "the account was deactivated": (app: PreparedFlowApp, id: string) =>
      app.users.deactivateAccount(id),
  };
  for (const [name, change] of Object.entries(changes)) {
    it(`writes nothing once ${name}`, async () => {
      const { app, id, atAddress, atCode } = await openAtEnrolment();
      const sent = code();
      vi.setSystemTime(Date.now() + 1000);
      await change(app, id);
      const before = (await app.users.getUser(id)).mfa.methods;
      for (const [wfs, input] of [
        [atAddress, address(OTHER)],
        [atCode, sent],
      ] as const) {
        const late = await app.submit(wfs, input);
        expect(late.status, JSON.stringify(late.body)).toBe(410);
        refused(late);
      }
      expect((await app.users.getUser(id)).mfa.methods).toEqual(before);
    });
  }

  it("the same at the address form of ensureEmail", async () => {
    ensureEmail = true;
    const { app, id } = await boot("totp");
    const atAsk = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, totp());
    vi.setSystemTime(Date.now() + 1000);
    await app.users.setPassword(id, "Another123!");
    const late = await app.submit(atAsk.body.wfs, { formData: { email: OTHER, consents: [] } });
    expect(late.status, JSON.stringify(late.body)).toBe(410);
    expect(delivered).toHaveLength(0);
  });
});

it("pinned-address: a pin that is gone meanwhile opens no address form", async () => {
  policy = {
    mode: "required",
    availableTransports: ["email", "sms"],
    droppedFactorProof: "pinned-address",
  };
  pinned = { email: HANDLE, sms: PHONE };
  const { app } = await boot("totp");
  const atPicker = await app.login(HANDLE, PASSWORD);
  expect(formOf(atPicker)).toBe("EnrollPickMethodForm");
  pinned = {};
  const late = await app.submit(atPicker.body.wfs, { formData: { method: "email" } });
  expect(late.status, JSON.stringify(late.body)).toBe(410);
});

// WHY: an address is pinned so that access ends with that mailbox. A factor
// confirmed on another address before must not keep the account open.
// WHY: a run parked between two channel enrolments must notice that the account
// got an offered factor of its own meanwhile, also when it confirmed one itself.
it("a factor enrolled elsewhere stops a run that already confirmed a channel", async () => {
  ensureEmail = true;
  ensurePhone = true;
  policy.availableTransports = ["email", "sms"];
  const { app, id } = await boot("totp");
  const atEmail = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, totp());
  const atCode = await app.submit(atEmail.body.wfs, { formData: { email: OTHER, consents: [] } });
  const atPhone = await app.submit(atCode.body.wfs, code());
  expect(formOf(atPhone)).toBe("AskPhoneForm");
  await app.users.addMfaMethod(id, { name: "email", value: HANDLE, confirmed: true });
  const late = await app.submit(atPhone.body.wfs, { formData: { phone: PHONE, consents: [] } });
  expect(late.status, JSON.stringify(late.body)).toBe(410);
  expect(await names(app, id)).toEqual(["totp", "email"]);
});

describe("a pinned address and a factor on another one", () => {
  const bootOther = async (...more: Array<keyof typeof FACTORS>) => {
    const booted = await boot(...more);
    await booted.app.users.addMfaMethod(booted.id, {
      name: "email",
      value: OTHER,
      confirmed: true,
    });
    return booted;
  };
  const emailOf = async (app: PreparedFlowApp, id: string) =>
    (await app.users.getUser(id)).mfa.methods.find((m) => m.name === "email")?.value;

  beforeEach(() => {
    pinned = PINNED;
  });

  it("required: proves the old address, then enrols the pinned one", async () => {
    const { app, id } = await bootOther();
    const res = await app.login(HANDLE, PASSWORD);
    expect(recipients()).toEqual([OTHER]);
    const atEnrol = await app.submit(res.body.wfs, code());
    refused(atEnrol);
    expect(formOf(atEnrol)).toBe("EnrollConfirmForm");
    expect(recipients()).toEqual([OTHER, HANDLE]);
    refused(await app.submit(atEnrol.body.wfs, { action: "skip" }));
    const done = await app.submit(atEnrol.body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
    expect(await emailOf(app, id)).toBe(HANDLE);
  });

  it("'pinned-address': the code to the pinned address is enough", async () => {
    policy.droppedFactorProof = "pinned-address";
    const { app, id } = await bootOther();
    const res = await app.login(HANDLE, PASSWORD);
    expect(formOf(res)).toBe("EnrollConfirmForm");
    expect(recipients()).toEqual([HANDLE]);
    expect((await app.submit(res.body.wfs, code())).body.finished).toBe(true);
    expect(await emailOf(app, id)).toBe(HANDLE);
  });

  it("with another offered factor the other address is not accepted", async () => {
    policy.availableTransports = ["email", "totp"];
    const { app } = await bootOther("totp");
    const res = await app.login(HANDLE, PASSWORD);
    expect(formOf(res)).toBe("MfaCodeForm");
    expect(delivered).toHaveLength(0);
    expect((await app.submit(res.body.wfs, totp())).body.finished).toBe(true);
  });

  it("optional: the old address is enough", async () => {
    policy.mode = "optional";
    const { app, id } = await bootOther();
    const done = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
    expect(await emailOf(app, id)).toBe(OTHER);
  });

  it("a device remembered with the other address does not stand in", async () => {
    trust = true;
    pinned = {};
    const { app } = await bootOther();
    const done = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, code());
    const cookie = done.setCookies.map((c) => c.split(";")[0]).join("; ");
    vi.setSystemTime(Date.now() + 120_000);
    const signIn = async () => {
      const { wfs } = (await app.start("auth/login/flow")).body;
      const input = { formData: { username: HANDLE, password: PASSWORD } };
      return app.submit(wfs, input, { cookie });
    };
    expect((await signIn()).body.finished).toBe(true);
    pinned = PINNED;
    refused(await signIn());
    expect(recipients().at(-1)).toBe(OTHER);
  });

  it("a method dropped by the policy does not come back because of the pin", async () => {
    policy.mode = "optional";
    const { app } = await bootOther("totp");
    const res = await app.login(HANDLE, PASSWORD);
    expect(formOf(res)).toBe("PincodeForm");
    expect(recipients()).toEqual([OTHER]);
    refused(await app.submit(res.body.wfs, totp()));
  });

  it("a placeholder that is no phone number pins nothing: the phone is asked for", async () => {
    ensurePhone = true;
    pinned = { sms: "-" };
    const { app } = await boot("totp");
    const res = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, totp());
    expect(formOf(res)).toBe("AskPhoneForm");
    expect(delivered).toHaveLength(0);
  });

  it("a hook that answers null pins nothing", async () => {
    pinned = { email: null } as never;
    const { app } = await boot("email");
    const done = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
  });

  it("a factor on the pinned address signs in, however the record spells it", async () => {
    pinned = { email: " User@Corp.example " };
    const { app } = await boot("email");
    const done = await app.submit((await app.login(HANDLE, PASSWORD)).body.wfs, code());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
  });
});

describe("no method on offer", () => {
  beforeEach(() => {
    policy.availableTransports = [];
  });
  it("optional: a user without a factor signs in", async () => {
    policy.mode = "optional";
    const { app } = await boot();
    expect((await app.login(HANDLE, PASSWORD)).body.finished).toBe(true);
  });
  it("required: a user without a factor gets an error, not an endless loop", async () => {
    const { app } = await boot();
    expect((await app.login(HANDLE, PASSWORD)).status).toBe(500);
  });
});
