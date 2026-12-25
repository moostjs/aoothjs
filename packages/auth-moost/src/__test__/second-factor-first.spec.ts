import { createHash } from "node:crypto";

import { generateTotpCode, generateTotpSecret } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import type { AuthWorkflowOpts } from "../workflow/auth-workflow.opts";
import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
  setPasswordInput,
} from "./flow-utils";

// WHY: the first factor alone (a password, an inbox, a provider) must not reach
// a step that changes the account's credentials. A user who has a confirmed
// factor proves it BEFORE a forced password change and before a forced channel
// enrolment — else the password alone replaces the password, or confirms the
// caller's own inbox as a factor and answers the challenge with it.

let enrollment: { ensureEmail: boolean; ensurePhone: boolean };
let guards: Partial<NonNullable<AuthWfCtx["guards"]>>;
let transports: Array<"email" | "sms" | "totp">;
let riskCalls: number;
let loads: number;
let exits: boolean;
let risk: boolean;
let mfaMode: "required" | "optional" | "disabled";
const delivered: AuthDeliveryPayload[] = [];

@Inherit()
@Injectable()
@Controller()
class FactorWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload);
  }
  protected override resolveEnrollment() {
    return enrollment;
  }
  protected override async resolveGuards(ctx: AuthWfCtx) {
    return { ...(await super.resolveGuards(ctx)), ...guards };
  }
  protected override resolveMfaPolicy() {
    return { mode: mfaMode, availableTransports: transports, issuer: "Test" };
  }
  protected override resolveAlternateCredentials(ctx: AuthWfCtx) {
    return { ...(super.resolveAlternateCredentials(ctx) as object), magicLink: true } as never;
  }
  protected override resolveDeviceTrust(): NonNullable<AuthWfCtx["deviceTrust"]> {
    return { enabled: true, optIn: true, skipsMfa: true };
  }
  protected override resolveAuthzReauthPolicy() {
    return { mode: "consent-only" as const };
  }
  // The docs' recipe: judges the request and the previous sessions only, so it
  // gives the same answer every time it is asked in one sign-in.
  protected override resolvePincodeAltAction(ctx: AuthWfCtx, action: string) {
    return exits ? ("exit" as const) : super.resolvePincodeAltAction(ctx, action);
  }
  /** A loop no step of which pauses must fail the test, not hang the run. */
  override async loadEnrolledMfaMethods(ctx: AuthWfCtx): Promise<undefined> {
    if (++loads > 200) throw new Error("The MFA loop does not end");
    return super.loadEnrolledMfaMethods(ctx);
  }
  protected override async resolveRiskStepUp() {
    riskCalls++;
    return risk ? { require: true, reason: "impossible-travel" } : { require: false };
  }
}

const EMAIL = "victim@example.test";
const PASSWORD = "Password123!";
const TOTP = generateTotpSecret();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  enrollment = { ensureEmail: false, ensurePhone: false };
  guards = {};
  transports = ["email", "sms", "totp"];
  risk = false;
  riskCalls = 0;
  mfaMode = "optional";
  loads = 0;
  exits = false;
  delivered.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

const boot = (workflowOpts: Partial<AuthWorkflowOpts> = {}) =>
  prepareFlowApp({
    workflowClass: FactorWorkflow,
    workflowOpts,
    authorizationServer: true,
    userConfig: { deviceTrust: { secret: "test-device-trust-secret" } },
  });

async function seedTotpUser(app: PreparedFlowApp): Promise<string> {
  const id = await app.seedUser(EMAIL, PASSWORD);
  await app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
  await app.users.setDefaultMfaMethod(id, "totp");
  return id;
}

/** The form a response pauses on (`undefined`: the flow ended or failed). */
const formOf = (res: FlowResponse): string | undefined => res.body.inputRequired?.payload?.id;

const enrolTotp = (app: PreparedFlowApp, id: string) =>
  app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });

const mustChangePassword = (app: PreparedFlowApp, id: string) =>
  app.users.update(id, { password: { isInitial: true } } as never);

/** A fresh TOTP code: a code counts once, so each use moves to the next time step. */
function totp(): { formData: { code: string; rememberDevice: boolean } } {
  vi.setSystemTime(Date.now() + 60_000);
  return { formData: { code: generateTotpCode(TOTP), rememberDevice: false } };
}

const lastCode = () => (delivered.at(-1) as { code?: string }).code!;
const emailCode = () => ({ formData: { code: lastCode(), rememberDevice: false } });
const ownEmail = { formData: { email: "attacker@example.test", consents: [] } };

/** Asked for the authenticator code — and nothing about the account changed yet. */
async function expectChallengeFirst(app: PreparedFlowApp, id: string, res: FlowResponse) {
  expect(formOf(res), JSON.stringify(res.body).slice(0, 300)).toBe("MfaCodeForm");
  expect(delivered).toHaveLength(0);
  const user = await app.users.getUser(id);
  expect(user.mfa.methods.map((m) => m.name)).toEqual(["totp"]);
  expect(await app.users.verifyPassword(id, PASSWORD)).toBe(true);
}

describe("a user with a confirmed factor proves it before the account's credentials change", () => {
  for (const [name, set] of [
    ["ensureEmail", () => (enrollment.ensureEmail = true)],
    ["ensurePhone", () => (enrollment.ensurePhone = true)],
    ["emailVerifiedRequired", () => (guards.emailVerifiedRequired = true)],
  ] as const) {
    it(`${name}: the authenticator code comes before the enrolment`, async () => {
      const app = await boot();
      const id = await seedTotpUser(app);
      set();
      const res = await app.login(EMAIL, PASSWORD);
      await expectChallengeFirst(app, id, res);
      // Neither the enrolment's input nor a wrong code moves the run on.
      const tried = await app.submit(res.body.wfs, ownEmail);
      await expectChallengeFirst(app, id, tried);
    });
  }

  it("the proven factor is not asked for again: enrolment follows, then the session", async () => {
    const app = await boot();
    const id = await seedTotpUser(app);
    enrollment.ensureEmail = true;
    let res = await app.login(EMAIL, PASSWORD);
    res = await app.submit(res.body.wfs, totp());
    expect(formOf(res)).toBe("AskEmailForm");
    res = await app.submit(res.body.wfs, { formData: { email: EMAIL, consents: [] } });
    expect(formOf(res)).toBe("PincodeForm");
    res = await app.submit(res.body.wfs, emailCode());
    expect(res.body.finished, JSON.stringify(res.body).slice(0, 300)).toBe(true);
    expect((await app.users.getUser(id)).account.verifiedEmail).toBe(EMAIL);
  });

  it("a forced password change comes after the authenticator code", async () => {
    const app = await boot();
    const id = await seedTotpUser(app);
    await mustChangePassword(app, id);
    let res = await app.login(EMAIL, PASSWORD);
    await expectChallengeFirst(app, id, res);
    res = await app.submit(res.body.wfs, totp());
    expect(formOf(res)).toBe("SetPasswordForm");
    res = await app.submit(res.body.wfs, setPasswordInput);
    expect(res.body.finished, JSON.stringify(res.body).slice(0, 300)).toBe(true);
    expect(await app.users.verifyPassword(id, "NewPassword456!")).toBe(true);
  });

  it("a sign-in link is a first factor like the password", async () => {
    const app = await boot();
    const id = await seedTotpUser(app);
    await app.users.setVerifiedEmail(id, EMAIL);
    enrollment.ensurePhone = true;
    const started = await app.start("auth/login/flow");
    const atForm = await app.submit(started.body.wfs, { action: "magicLink" });
    await app.submit(atForm.body.wfs, { formData: { identifier: EMAIL } });
    const landing = await app.submit(app.emails.at(-1)!.token, {});
    const res = await app.submit(landing.body.wfs, { formData: {} });
    await expectChallengeFirst(app, id, res);
  });

  it("a live session does not stand in for the factor when the authorize run goes on to enrol", async () => {
    const app = await boot();
    const id = await seedTotpUser(app);
    const run = async () => {
      const { accessToken } = await app.auth.issue(id);
      const bearer = { authorization: `Bearer ${accessToken}` };
      const challenge = createHash("sha256").update("verifier").digest("base64url");
      const redirect = encodeURIComponent("http://127.0.0.1:9999/cb");
      const at = await app.get(
        `/auth/authorize?response_type=code&redirect_uri=${redirect}&code_challenge=${challenge}&code_challenge_method=S256`,
        bearer,
      );
      const authz = new URL(at.response!.headers.get("location")!, "http://x").searchParams.get(
        "authz",
      );
      return app.start(
        "auth/login/flow",
        { ...bearer, cookie: at.setCookies[0].split(";")[0] },
        { formData: { authz } },
      );
    };
    expect(formOf(await run())).toBe("AuthorizeConsentForm");
    enrollment.ensureEmail = true;
    await expectChallengeFirst(app, id, await run());
  });

  it("a user without a factor still enrols, and sets a forced password first", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, PASSWORD);
    await mustChangePassword(app, id);
    enrollment.ensureEmail = true;
    let res = await app.login(EMAIL, PASSWORD);
    expect(formOf(res)).toBe("SetPasswordForm");
    res = await app.submit(res.body.wfs, setPasswordInput);
    expect(formOf(res)).toBe("AskEmailForm");
    res = await app.submit(res.body.wfs, { formData: { email: EMAIL, consents: [] } });
    expect(formOf(res)).toBe("PincodeForm");
    res = await app.submit(res.body.wfs, emailCode());
    // The confirmed email is a factor now, and the MFA round checks it.
    expect(res.status).toBe(201);
    expect((await app.users.getUser(id)).account.verifiedEmail).toBe(EMAIL);
  });

  it("an unconfirmed factor is no factor to prove", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, PASSWORD);
    await app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: false });
    await mustChangePassword(app, id);
    expect(formOf(await app.login(EMAIL, PASSWORD))).toBe("SetPasswordForm");
  });
});

/**
 * Pause at `form`, then drop the recorded check from the stored state: a run
 * paused by an instance (or an app's own login schema) that has no such step.
 */
async function pausedWithoutCheck(app: PreparedFlowApp, form: string): Promise<string> {
  const res = await app.login(EMAIL, PASSWORD);
  expect(formOf(res)).toBe(form);
  const states = (app.durableStore as unknown as { store: Map<string, unknown> }).store;
  let dropped = 0;
  for (const entry of states.values()) {
    const { context } = (entry as { state: { context: AuthWfCtx } }).state;
    if (context.mfa && "hadFactor" in context.mfa) {
      delete context.mfa.hadFactor;
      dropped++;
    }
  }
  expect(dropped).toBeGreaterThan(0);
  return res.body.wfs as string;
}

describe("a sign-in paused at a credential step without a recorded factor check", () => {
  it("answers 410 SIGN_IN_AGAIN for a user with a factor, and changes nothing", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, PASSWORD);
    await mustChangePassword(app, id);
    const wfs = await pausedWithoutCheck(app, "SetPasswordForm");
    await app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
    const res = await app.submit(wfs, setPasswordInput);
    expect(res.status).toBe(410);
    expect(res.body.code).toBe("SIGN_IN_AGAIN");
    expect(await app.users.verifyPassword(id, PASSWORD)).toBe(true);
  });

  it("the same at the enrolment step", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, PASSWORD);
    enrollment.ensureEmail = true;
    const wfs = await pausedWithoutCheck(app, "AskEmailForm");
    await app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
    const res = await app.submit(wfs, ownEmail);
    expect(res.status).toBe(410);
    expect(delivered).toHaveLength(0);
  });

  it("goes on for a user without a factor", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, PASSWORD);
    await mustChangePassword(app, id);
    const wfs = await pausedWithoutCheck(app, "SetPasswordForm");
    const res = await app.submit(wfs, setPasswordInput);
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
    expect(await app.users.verifyPassword(id, "NewPassword456!")).toBe(true);
  });
});

// WHY: "has no factor" is true only until the user enrols one. A run paused
// before that — an attacker's, who has the password — must not go on without it.
describe("a user who enrols a factor while a password-only sign-in is paused", () => {
  it("the paused run answers 410 at the address form, the code form and the password form", async () => {
    const app = await boot();
    enrollment.ensureEmail = true;
    const id = await app.seedUser(EMAIL, PASSWORD);
    const atAddress = await app.login(EMAIL, PASSWORD);
    vi.setSystemTime(Date.now() + 60_000);
    let atCode = await app.login(EMAIL, PASSWORD);
    atCode = await app.submit(atCode.body.wfs, ownEmail);
    expect(formOf(atCode)).toBe("PincodeForm");
    await mustChangePassword(app, id);
    const atPassword = await app.login(EMAIL, PASSWORD);
    expect(formOf(atPassword)).toBe("SetPasswordForm");
    await enrolTotp(app, id);

    for (const [res, input] of [
      [atAddress, ownEmail],
      [atCode, emailCode()],
      [atPassword, setPasswordInput],
    ] as const) {
      const refused = await app.submit(res.body.wfs, input);
      expect(refused).toMatchObject({ status: 410, body: { code: "SIGN_IN_AGAIN" } });
    }
    const user = await app.users.getUser(id);
    expect(user.mfa.methods.filter((m) => m.confirmed).map((m) => m.name)).toEqual(["totp"]);
    expect(user.account.verifiedEmail).toBeUndefined();
    expect(await app.users.verifyPassword(id, PASSWORD)).toBe(true);
  });

  it("the channels the run itself confirmed are no such factor", async () => {
    const app = await boot();
    enrollment = { ensureEmail: true, ensurePhone: true };
    const id = await app.seedUser(EMAIL, PASSWORD);
    let res = await app.login(EMAIL, PASSWORD);
    res = await app.submit(res.body.wfs, { formData: { email: EMAIL, consents: [] } });
    res = await app.submit(res.body.wfs, emailCode());
    expect(formOf(res), JSON.stringify(res.body).slice(0, 300)).toBe("AskPhoneForm");
    res = await app.submit(res.body.wfs, { formData: { phone: "+15551234567", consents: [] } });
    expect(formOf(res)).toBe("PincodeForm");
    // A factor enrolled elsewhere meanwhile is one.
    await enrolTotp(app, id);
    expect((await app.submit(res.body.wfs, emailCode())).status).toBe(410);
  });
});

// WHY: a factor reset (by an admin, or on another device) can land between two
// steps or two writes of a run. The user is told to start over, not shown a 500.
describe("the factor a run is about to make the default is removed meanwhile", () => {
  it("answers 410 at the confirmation of a new factor", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, PASSWORD);
    transports = ["email"];
    const res = await app.login(EMAIL, PASSWORD);
    const atCode = await app.submit(res.body.wfs, { formData: { address: EMAIL } });
    expect(formOf(atCode)).toBe("EnrollConfirmForm");
    const makeDefault = app.users.setDefaultMfaMethod.bind(app.users);
    vi.spyOn(app.users, "setDefaultMfaMethod").mockImplementationOnce(async (user, name) => {
      await app.users.removeMfaMethod(user, name);
      return makeDefault(user, name);
    });
    const refused = await app.submit(atCode.body.wfs, emailCode());
    expect(refused).toMatchObject({ status: 410, body: { code: "SIGN_IN_AGAIN" } });
    expect((await app.users.getUser(id)).mfa.methods).toEqual([]);
  });

  it("answers 410 at the choice of a factor", async () => {
    const app = await boot();
    const id = await seedTotpUser(app);
    await app.users.addMfaMethod(id, { name: "email", value: EMAIL, confirmed: true });
    await app.users.setDefaultMfaMethod(id, "");
    const res = await app.login(EMAIL, PASSWORD);
    expect(formOf(res)).toBe("Select2faForm");
    await app.users.removeMfaMethod(id, "email");
    const refused = await app.submit(res.body.wfs, {
      formData: { methodName: "email", saveAsDefault: true },
    });
    expect(refused).toMatchObject({ status: 410, body: { code: "SIGN_IN_AGAIN" } });
  });
});

// WHY: at the choice of a factor only the password was given. What it saves for
// the next sign-ins must wait until the factor was shown.
it("the picked factor becomes the default once it is proven, not when it is picked", async () => {
  const app = await boot();
  const id = await seedTotpUser(app);
  await app.users.addMfaMethod(id, { name: "email", value: EMAIL, confirmed: true });
  await app.users.setDefaultMfaMethod(id, "");
  const defaultOf = async () => (await app.users.getUser(id)).mfa.defaultMethod;
  const pick = await app.login(EMAIL, PASSWORD);
  const atCode = await app.submit(pick.body.wfs, {
    formData: { methodName: "email", saveAsDefault: true },
  });
  expect(formOf(atCode)).toBe("PincodeForm");
  expect(await defaultOf()).toBe("");
  const done = await app.submit(atCode.body.wfs, emailCode());
  expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
  expect(await defaultOf()).toBe("email");
});

describe("a factor of a transport the policy no longer offers", () => {
  it("still guards the sign-in", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, PASSWORD);
    await app.users.addMfaMethod(id, { name: "sms", value: "+15551234567", confirmed: true });
    transports = ["email", "totp"];
    const res = await app.login(EMAIL, PASSWORD);
    expect(formOf(res)).toBe("PincodeForm");
    expect(delivered.at(-1)).toMatchObject({ channel: "sms", recipient: "+15551234567" });
    const done = await app.submit(res.body.wfs, emailCode());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
  });

  it("an available factor is asked for first", async () => {
    const app = await boot();
    const id = await seedTotpUser(app);
    await app.users.addMfaMethod(id, { name: "sms", value: "+15551234567", confirmed: true });
    await app.users.setDefaultMfaMethod(id, "sms");
    transports = ["email", "totp"];
    const res = await app.login(EMAIL, PASSWORD);
    expect(formOf(res)).toBe("MfaCodeForm");
    expect(delivered).toHaveLength(0);
    const done = await app.submit(res.body.wfs, totp());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
  });
});

describe("risk step-up", () => {
  it("a resolver that always answers yes costs one extra round, not an endless one", async () => {
    const app = await boot();
    await seedTotpUser(app);
    risk = true;
    let res = await app.login(EMAIL, PASSWORD);
    expect(formOf(res)).toBe("MfaCodeForm");
    res = await app.submit(res.body.wfs, totp());
    expect(formOf(res), "the step-up asks once more").toBe("MfaCodeForm");
    res = await app.submit(res.body.wfs, totp());
    expect(res.body.finished, JSON.stringify(res.body).slice(0, 300)).toBe(true);
    expect(riskCalls).toBe(1);
  });

  // WHY: the skip left the enrolment marked done, the step-up asked for another
  // round, and no step of it paused: one request kept the process busy for ever.
  // …and a demanded factor is not skipped: the password alone signs nobody in.
  it("after a skipped enrolment it demands the enrolment, without a skip", async () => {
    const app = await boot();
    await app.seedUser(EMAIL, PASSWORD);
    transports = ["email"];
    risk = true;
    const res = await app.login(EMAIL, PASSWORD);
    expect(formOf(res)).toBe("EnrollAddressForm");
    const typed = { formData: { address: EMAIL } };
    const atCode = await app.submit(res.body.wfs, typed);
    expect(formOf(atCode)).toBe("EnrollConfirmForm");
    const again = await app.submit(atCode.body.wfs, { action: "skip" });
    expect(formOf(again)).toBe("EnrollAddressForm");
    expect(again.body.inputRequired?.context?.public?.mfaEnroll?.mode).toBe("required");
    const refused = await app.submit(again.body.wfs, { action: "skip" });
    expect(formOf(refused)).toBe("EnrollAddressForm");
    expect(refused.setCookies).toHaveLength(0);
    vi.setSystemTime(Date.now() + 120_000); // past the wait for another code
    const demanded = await app.submit(refused.body.wfs, typed);
    expect(formOf(demanded)).toBe("EnrollConfirmForm");
    const refusedCode = await app.submit(demanded.body.wfs, { action: "skip" });
    expect(formOf(refusedCode)).toBe("EnrollConfirmForm");
    const done = await app.submit(refusedCode.body.wfs, emailCode());
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
    expect(riskCalls).toBe(1);
  });

  it("the picker has no skip after the demand either", async () => {
    const app = await boot();
    await app.seedUser(EMAIL, PASSWORD);
    risk = true;
    const res = await app.login(EMAIL, PASSWORD);
    expect(formOf(res)).toBe("EnrollPickMethodForm");
    const again = await app.submit(res.body.wfs, { action: "skip" });
    expect(formOf(again)).toBe("EnrollPickMethodForm");
    const refused = await app.submit(again.body.wfs, { action: "skip" });
    expect(formOf(refused)).toBe("EnrollPickMethodForm");
    expect(refused.body.finished).toBeFalsy();
  });

  it("a demand under a disabled policy signs in as before, with one warning in the log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ignored = () => warn.mock.calls.filter((c) => String(c[0]).includes("resolveRiskStepUp"));
    const app = await boot();
    await app.seedUser(EMAIL, PASSWORD);
    mfaMode = "disabled";
    expect((await app.login(EMAIL, PASSWORD)).body.finished).toBe(true);
    expect(ignored()).toHaveLength(0);
    risk = true;
    expect((await app.login(EMAIL, PASSWORD)).body.finished).toBe(true);
    expect((await app.login(EMAIL, PASSWORD)).body.finished).toBe(true);
    expect(ignored()).toHaveLength(1);
    warn.mockRestore();
  });
});

// WHY: the engine runs a loop none of whose steps pauses for ever, so each of
// these kept the whole process busy with one request.
describe("an MFA loop with nothing left to ask", () => {
  for (const [form, factor] of [
    ["MfaCodeForm", { name: "totp", value: TOTP }],
    ["StepUpConfirmForm", { name: "email", value: EMAIL }],
  ] as const) {
    it(`manage MFA at ${form}, the factor removed elsewhere: 410`, async () => {
      const app = await boot();
      const id = await app.seedUser(EMAIL, PASSWORD);
      await app.users.addMfaMethod(id, { ...factor, confirmed: true });
      const { accessToken } = await app.auth.issue(id, { ttl: 600_000 });
      const step = (body: object) =>
        app.post("/auth/add-mfa", body, { authorization: `Bearer ${accessToken}` });
      const open = await step({ wfid: "auth/add-mfa/flow" });
      expect(formOf(open)).toBe(form);
      await app.users.removeMfaMethod(id, factor.name);
      const res = await step({ wfs: open.body.wfs, input: { action: "useDifferentMethod" } });
      expect(res).toMatchObject({ status: 410, body: { code: "SIGN_IN_AGAIN" } });
    });
  }

  it("an app's exit action on the code form ends the sign-in", async () => {
    const app = await boot();
    const id = await app.seedUser(EMAIL, PASSWORD);
    await app.users.addMfaMethod(id, { name: "email", value: EMAIL, confirmed: true });
    exits = true;
    const res = await app.login(EMAIL, PASSWORD);
    expect(formOf(res)).toBe("PincodeForm");
    const left = await app.submit(res.body.wfs, { action: "useDifferentMethod" });
    expect(left).toMatchObject({ status: 410, body: { code: "SIGN_IN_AGAIN" } });
  });

  it("a transport the library does not know is an error", async () => {
    const app = await boot();
    await app.seedUser(EMAIL, PASSWORD);
    transports = ["passkey"] as never;
    expect((await app.login(EMAIL, PASSWORD)).status).toBe(500);
  });
});

async function reset(app: PreparedFlowApp): Promise<FlowResponse> {
  const started = await app.start("auth/recovery/flow");
  let res = await app.submit(started.body.wfs, { formData: { email: EMAIL } });
  res = await app.submit(res.body.wfs, emailCode());
  expect(formOf(res)).toBe("SetPasswordForm");
  return app.submit(res.body.wfs, setPasswordInput);
}

// WHY: the reset proves the inbox only. A session minted from it would make the
// mailbox enough to get past the second factor.
describe("recovery with autoLoginOnRecover", () => {
  it("a user with a factor sets the password and signs in with both", async () => {
    const app = await boot({ autoLoginOnRecover: true });
    const id = await seedTotpUser(app);
    const res = await reset(app);
    expect(res.body.finished).toBe(true);
    expect(res.body.data?.accessToken).toBeUndefined();
    expect(await app.auth.listSessions(id)).toEqual([]);
    const login = await app.login(EMAIL, "NewPassword456!");
    expect(formOf(login)).toBe("MfaCodeForm");
  });

  it("a user without a factor is signed in", async () => {
    const app = await boot({ autoLoginOnRecover: true });
    const id = await app.seedUser(EMAIL, PASSWORD);
    await reset(app);
    expect(await app.auth.listSessions(id)).toHaveLength(1);
  });
});

describe("a risk step-up outranks a remembered device", () => {
  it("asks for a factor although the trust cookie is valid, and keeps the device trusted", async () => {
    // WHY: the cookie stood in for the factor again on the extra round, so the
    // sign-in the resolver wanted proof for went through without any.
    const app = await boot();
    await seedTotpUser(app);
    const signIn = async (cookie?: string) => {
      const headers = cookie ? { cookie } : undefined;
      const started = await app.start("auth/login/flow", headers);
      const input = { formData: { username: EMAIL, password: PASSWORD } };
      return { res: await app.submit(started.body.wfs, input, headers), headers };
    };
    const first = await signIn();
    const code = totp();
    code.formData.rememberDevice = true;
    const remembered = await app.submit(first.res.body.wfs, code);
    const cookie = remembered.setCookies.find((c) => c.startsWith("aooth_trusted_device="));
    const trusted = cookie!.split(";")[0];
    expect(formOf((await signIn(trusted)).res)).toBeUndefined();

    risk = true;
    const { res, headers } = await signIn(trusted);
    expect(formOf(res), JSON.stringify(res.body).slice(0, 300)).toBe("MfaCodeForm");
    const done = await app.submit(res.body.wfs, totp(), headers);
    expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);

    risk = false;
    expect(formOf((await signIn(trusted)).res)).toBeUndefined();
  });
});
