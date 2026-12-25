import { generateTotpCode, generateTotpSecret, type UserStore } from "@aooth/user";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RecoveryCodeForm } from "../atscript/index";
import { prepareFederatedApp } from "./federated-utils";
import {
  CLICK,
  type FlowResponse,
  INVITEE_PASSWORD,
  issueInvite,
  type PrepareFlowOpts,
} from "./flow-utils";
import {
  addPasskey,
  answer,
  Authenticator,
  errorOf,
  expectSignedIn,
  formOf,
  knobs,
  PASSKEYS,
  PasskeyWorkflow,
  PASSWORD,
  publicOf,
  resetPasskeyWorkflow,
} from "./passkey-utils";

const CODES = { ...PASSKEYS, recoveryCodes: true };
const USE = { action: "useRecoveryCode" };
const WRONG = { formData: { code: "0000-0000-0000-0000" } };
const bodyOf = (res: FlowResponse) => JSON.stringify(res.body).slice(0, 400);
const typed = (code: string) => ({ formData: { code } });
const listOf = (res: FlowResponse): string[] => publicOf(res).recoveryCodes?.list;
const alerts = () => knobs.delivered.filter((m) => m.kind === "security-alert");

async function boot(opts: PrepareFlowOpts = {}) {
  const app = await prepareFederatedApp({
    workflowClass: PasskeyWorkflow,
    userConfig: CODES,
    ...opts,
  });
  const id = await app.seedUser("ann", PASSWORD);
  await app.users.setVerifiedEmail(id, "ann@x.example");
  const secret = generateTotpSecret();
  const addTotp = () =>
    app.users.addMfaMethod(id, { name: "totp", value: secret, confirmed: true });
  /** An authenticator app and its codes. */
  const withCodes = async () => {
    await addTotp();
    return app.users.createRecoveryCodes(id);
  };
  const login = () => app.login("ann", PASSWORD);
  /** The password, then the form for a recovery code. */
  const toCodeForm = async (at?: FlowResponse) => {
    const res = await app.submit((at ?? (await login())).body.wfs, USE);
    expect(formOf(res), bodyOf(res)).toBe("RecoveryCodeForm");
    return res;
  };
  const count = async () => (await app.users.getUser(id)).recoveryCodes?.length ?? 0;
  const session = async () => ({
    authorization: `Bearer ${(await app.auth.issue(id)).accessToken}`,
  });
  return { app, id, secret, addTotp, withCodes, login, toCodeForm, count, session };
}

beforeEach(() => {
  resetPasskeyWorkflow();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sign in with a recovery code", () => {
  it("in place of the authenticator app, once; the owner is told", async () => {
    const { app, id, withCodes, toCodeForm, count } = await boot();
    const [code] = await withCodes();
    const form = await toCodeForm();
    const done = await app.submit(form.body.wfs, typed(` ${code.toLowerCase()} `));
    expectSignedIn(done, id);
    expect(await count()).toBe(9);
    expect(alerts()).toMatchObject([
      { reason: "recovery-code-used", recipient: "ann@x.example", context: { left: 9 } },
    ]);
    const again = await toCodeForm();
    expect(errorOf(await app.submit(again.body.wfs, typed(code)))).toBe("Invalid code");
    expect(await count()).toBe(9);
  });

  it("two sign-ins at once with one code: one gets in", async () => {
    const { app, withCodes, toCodeForm } = await boot();
    const [code] = await withCodes();
    const forms = [await toCodeForm(), await toCodeForm()];
    const done = await Promise.all(forms.map((f) => app.submit(f.body.wfs, typed(code))));
    expect(done.filter((r) => r.body.finished)).toHaveLength(1);
  });

  it("in place of a passkey, and of a code by email", async () => {
    knobs.policy = { mode: "optional", availableTransports: ["passkey", "email"] };
    const { app, id, login, toCodeForm } = await boot();
    await addPasskey(app, id, new Authenticator());
    const [one, two] = await app.users.createRecoveryCodes(id);
    const passkey = await login();
    expect(formOf(passkey)).toBe("PasskeyCheckForm");
    const form = await toCodeForm(passkey);
    expect(publicOf(form).passkey).toBeUndefined();
    expectSignedIn(await app.submit(form.body.wfs, typed(one)), id);

    const email = { name: "email", value: "ann@x.example", confirmed: true };
    await app.users.addMfaMethod(id, email);
    const pick = await login();
    expect(formOf(pick)).toBe("Select2faForm");
    await toCodeForm(pick); // also from the list of the methods
    const pincode = await app.submit((await login()).body.wfs, {
      formData: { methodName: "email", saveAsDefault: true },
    });
    expect(formOf(pincode), bodyOf(pincode)).toBe("PincodeForm");
    const instead = await toCodeForm(pincode);
    expectSignedIn(await app.submit(instead.body.wfs, typed(two)), id);
    // Not the factor that was picked, so it does not become the default.
    expect((await app.users.getUser(id)).mfa.defaultMethod).toBe("");
  });

  it("and back to the usual factor", async () => {
    const { app, id, secret, withCodes, toCodeForm, count } = await boot();
    await withCodes();
    const form = await toCodeForm();
    const back = await app.submit(form.body.wfs, { action: "useDifferentMethod" });
    expect(formOf(back)).toBe("MfaCodeForm");
    expectSignedIn(await app.submit(back.body.wfs, typed(generateTotpCode(secret))), id);
    expect(await count()).toBe(10);
    expect(alerts()).toEqual([]);
  });

  it("wrong codes lock the account, together with those of the app", async () => {
    const lockout = { threshold: 4, duration: 60_000 };
    const { app, id, withCodes, login, toCodeForm } = await boot({
      userConfig: { ...CODES, lockout },
    });
    const [code] = await withCodes();
    let at = await login();
    for (let i = 0; i < 2; i++) at = await app.submit(at.body.wfs, typed("000000"));
    at = await toCodeForm(at);
    at = await app.submit(at.body.wfs, WRONG);
    expect(errorOf(at)).toBe("Invalid code");
    const locked = "Account locked, please try again later";
    expect(errorOf(await app.submit(at.body.wfs, WRONG))).toBe(locked);
    expect(errorOf(await login())).toBe(locked);
    await expect(app.users.verifyRecoveryCode(id, code)).rejects.toMatchObject({ type: "LOCKED" });
  });

  it.each([
    ["there are no codes", CODES],
    ["they are off", PASSKEYS],
  ])("is not offered when %s", async (_, userConfig) => {
    const { app, addTotp, login } = await boot({ userConfig });
    await addTotp();
    const form = await login();
    expect(publicOf(form).recoveryCodes?.available ?? false).toBe(false);
    expect(formOf(await app.submit(form.body.wfs, USE))).toBe("MfaCodeForm");
  });

  it("codes without a factor are none: the setup is asked as before", async () => {
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    const { app, id, login } = await boot();
    await app.users.update(id, { recoveryCodes: ["left-over"] });
    const form = await login();
    expect(formOf(form)).toBe("EnrollTotpQrForm");
    expect(publicOf(form).recoveryCodes?.available ?? false).toBe(false);
  });

  it.each([false, true])("does not make the device a trusted one (opt-in: %s)", async (optIn) => {
    knobs.trust = { enabled: true, optIn };
    const { app, id, secret, withCodes, login, toCodeForm } = await boot();
    const [code] = await withCodes();
    const form = await toCodeForm();
    const body = { formData: { code, rememberDevice: true } };
    expectSignedIn(await app.submit(form.body.wfs, body), id);
    expect(await app.users.listTrustedDevices(id)).toEqual([]);
    // The control: the authenticator app does.
    const own = { formData: { code: generateTotpCode(secret), rememberDevice: true } };
    expectSignedIn(await app.submit((await login()).body.wfs, own), id);
    expect(await app.users.listTrustedDevices(id)).toHaveLength(1);
  });

  it("a demanded risk step-up takes another code, not the same", async () => {
    knobs.risk = true;
    const { app, id, withCodes, toCodeForm } = await boot();
    const [one, two] = await withCodes();
    const again = await app.submit((await toCodeForm()).body.wfs, typed(one));
    expect(formOf(again), bodyOf(again)).toBe("MfaCodeForm");
    const form = await toCodeForm(again);
    const same = await app.submit(form.body.wfs, typed(one));
    expect(errorOf(same)).toBe("Invalid code");
    expectSignedIn(await app.submit(same.body.wfs, typed(two)), id);
  });

  it("says so when few are left, and when it was the last one", async () => {
    const { app, id, withCodes, toCodeForm, count } = await boot();
    const codes = await withCodes();
    const signIn = async (code: string) => app.submit((await toCodeForm()).body.wfs, typed(code));
    for (const code of codes.slice(0, 6)) expectSignedIn(await signIn(code), id);
    for (const [i, code] of codes.slice(6).entries()) {
      const told = await signIn(code);
      expect(formOf(told), bodyOf(told)).toBe("RecoveryCodesLeftForm");
      expect(publicOf(told).recoveryCodes).toEqual({ left: 3 - i });
      expectSignedIn(await app.submit(told.body.wfs, CLICK), id);
    }
    expect(await count()).toBe(0);
  });
});

describe("a list with the first factor", () => {
  const setUpTotp = async (app: Awaited<ReturnType<typeof boot>>["app"], at: FlowResponse) => {
    const { secret } = publicOf(at).mfaEnroll;
    const code = await app.submit(at.body.wfs, { formData: {} });
    return app.submit(code.body.wfs, typed(generateTotpCode(secret)));
  };

  it("counts from the click on, and signs in", async () => {
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    const { app, id, login, toCodeForm, count } = await boot();
    const shown = await setUpTotp(app, await login());
    expect(formOf(shown), bodyOf(shown)).toBe("SaveRecoveryCodesForm");
    const list = listOf(shown);
    expect(list).toHaveLength(10);
    expect(await count()).toBe(0);
    // Data that is no click shows the same list again.
    const same = await app.submit(shown.body.wfs, { formData: { confirmed: "no" } });
    expect(listOf(same)).toEqual(list);
    const done = await app.submit(same.body.wfs, CLICK);
    expectSignedIn(done, id);
    expect(JSON.stringify(done.body)).not.toContain(list[0]);
    expect(await count()).toBe(10);
    expect(alerts()).toEqual([]);
    expectSignedIn(await app.submit((await toCodeForm()).body.wfs, typed(list[3])), id);
  });

  it("a page closed before the click leaves the account without codes", async () => {
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    const { app, login, count } = await boot();
    const shown = await setUpTotp(app, await login());
    expect(listOf(shown)).toHaveLength(10);
    expect(formOf(await login())).toBe("MfaCodeForm");
    expect(await count()).toBe(0);
  });

  it("no list after 'Skip for now', and none when they are off", async () => {
    const { app, id, login } = await boot();
    expectSignedIn(await app.submit((await login()).body.wfs, { action: "skip" }), id);
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    const off = await boot({ userConfig: PASSKEYS });
    expectSignedIn(await setUpTotp(off.app, await off.login()), off.id);
  });

  it("after a passkey, and after the offer of one", async () => {
    knobs.policy = { mode: "required", availableTransports: ["passkey"] };
    const { app, id, login, count } = await boot();
    const form = await login();
    const shown = await app.submit(form.body.wfs, answer(new Authenticator(), form));
    expect(formOf(shown), bodyOf(shown)).toBe("SaveRecoveryCodesForm");
    expectSignedIn(await app.submit(shown.body.wfs, CLICK), id);
    expect(await count()).toBe(10);

    knobs.policy = { mode: "disabled", availableTransports: [] };
    knobs.offer = true;
    const other = await boot();
    const offer = await other.login();
    expect(formOf(offer)).toBe("OfferPasskeyForm");
    const list = await other.app.submit(offer.body.wfs, answer(new Authenticator(), offer));
    expect(formOf(list), bodyOf(list)).toBe("SaveRecoveryCodesForm");
    expectSignedIn(await other.app.submit(list.body.wfs, CLICK), other.id);
    expect(await other.count()).toBe(10);
  });

  it("the policy dropped the old factor: the code proves, a new factor is set up", async () => {
    const { app, id, withCodes, toCodeForm, count } = await boot();
    const [code] = await withCodes();
    knobs.policy = { mode: "required", availableTransports: ["passkey"] };
    const form = await app.submit((await toCodeForm()).body.wfs, typed(code));
    expect(formOf(form), bodyOf(form)).toBe("EnrollPasskeyForm");
    // It has codes already: no new list.
    expectSignedIn(await app.submit(form.body.wfs, answer(new Authenticator(), form)), id);
    expect(await count()).toBe(9);
  });

  it("…and the list comes when it has none", async () => {
    const { app, id, secret, addTotp, login, count } = await boot();
    await addTotp();
    knobs.policy = { mode: "required", availableTransports: ["passkey"] };
    const form = await app.submit((await login()).body.wfs, typed(generateTotpCode(secret)));
    const shown = await app.submit(form.body.wfs, answer(new Authenticator(), form));
    expect(formOf(shown), bodyOf(shown)).toBe("SaveRecoveryCodesForm");
    expectSignedIn(await app.submit(shown.body.wfs, CLICK), id);
    expect(await count()).toBe(10);
  });

  it("a factor set up in place of a dropped one, then a list, then the offer of a passkey", async () => {
    const { app, id, login } = await boot();
    await app.users.addMfaMethod(id, { name: "email", value: "ann@x.example", confirmed: true });
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    knobs.offer = true;
    const mail = await login();
    const { code } = knobs.delivered.at(-1) as { code: string };
    const shown = await setUpTotp(app, await app.submit(mail.body.wfs, typed(code)));
    expect(formOf(shown), bodyOf(shown)).toBe("SaveRecoveryCodesForm");
    const offer = await app.submit(shown.body.wfs, CLICK);
    expect(formOf(offer), bodyOf(offer)).toBe("OfferPasskeyForm");
    expectSignedIn(await app.submit(offer.body.wfs, { action: "skip" }), id);
  });

  it.each([
    ["the password was changed", "PASSWORD_CHANGED_SIGN_IN_AGAIN"],
    ["the account was locked", "SIGN_IN_AGAIN"],
  ])("left open, and %s: nothing is written", async (what, code) => {
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    vi.useFakeTimers({ toFake: ["Date"] });
    const { app, id, login, count } = await boot();
    const shown = await setUpTotp(app, await login());
    vi.setSystemTime(Date.now() + 1000);
    if (what.includes("password")) await app.users.setPassword(id, "Another-Password1!");
    else await app.users.lockAccount(id, "stolen");
    const res = await app.submit(shown.body.wfs, CLICK);
    expect(res.status, bodyOf(res)).toBe(410);
    expect(res.body.code).toBe(code);
    expect(await count()).toBe(0);
  });

  /** The owner, or an administrator, takes the factors away and sets up another one. */
  const replaceFactors = async ({ app, id }: Awaited<ReturnType<typeof boot>>) => {
    await app.users.removeMfaMethod(id, "totp");
    const value = generateTotpSecret();
    await app.users.addMfaMethod(id, { name: "totp", value, confirmed: true });
  };

  it("left open while the factor was replaced: the list does not fit the new one", async () => {
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    const kit = await boot();
    const shown = await setUpTotp(kit.app, await kit.login());
    await replaceFactors(kit);
    const res = await kit.app.submit(shown.body.wfs, CLICK);
    expect(res.body.code, bodyOf(res)).toBe("SIGN_IN_AGAIN");
    expect(await kit.count()).toBe(0);
  });

  it("…also when it is replaced in the moment of the click", async () => {
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    const kit = await boot();
    const shown = await setUpTotp(kit.app, await kit.login());
    const make = kit.app.users.createRecoveryCodes.bind(kit.app.users);
    vi.spyOn(kit.app.users, "createRecoveryCodes").mockImplementationOnce(async (...args) => {
      await replaceFactors(kit);
      return make(...args);
    });
    const res = await kit.app.submit(shown.body.wfs, CLICK);
    expect(res.body.code, bodyOf(res)).toBe("SIGN_IN_AGAIN");
    expect(await kit.count()).toBe(0);
  });

  it("a sign-in with a code, left open while the factors were replaced, gives no session", async () => {
    const kit = await boot();
    const codes = await kit.withCodes();
    for (const code of codes.slice(1, 7)) await kit.app.users.verifyRecoveryCode(kit.id, code);
    const told = await kit.app.submit((await kit.toCodeForm()).body.wfs, typed(codes[0]));
    expect(formOf(told)).toBe("RecoveryCodesLeftForm");
    await replaceFactors(kit);
    const res = await kit.app.submit(told.body.wfs, CLICK);
    expect(res.body.data?.accessToken).toBeUndefined();
    expect(res.body.message?.text, bodyOf(res)).toBe("Please sign in again.");
  });

  it("client-held state: an old token does not bring used codes back", async () => {
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    const { app, id, login, toCodeForm, count } = await boot({ storeMode: "encapsulated" });
    const shown = await setUpTotp(app, await login());
    const [code] = listOf(shown);
    expectSignedIn(await app.submit(shown.body.wfs, CLICK), id);
    expectSignedIn(await app.submit((await toCodeForm()).body.wfs, typed(code)), id);
    await app.submit(shown.body.wfs, CLICK);
    expect(await count()).toBe(9);
    expect(errorOf(await app.submit((await toCodeForm()).body.wfs, typed(code)))).toBe(
      "Invalid code",
    );
  });
});

it("a store that drops the column: nobody is made to believe that they have codes", async () => {
  knobs.policy = { mode: "required", availableTransports: ["totp"] };
  const { app, id, addTotp } = await boot();
  const { store } = app.users as unknown as { store: UserStore };
  const update = store.update.bind(store);
  vi.spyOn(store, "update").mockImplementation((user, { set, ...rest }) => {
    const { recoveryCodes: _, ...known } = set ?? {};
    return update(user, { ...rest, set: known });
  });
  await addTotp();
  await expect(app.users.createRecoveryCodes(id)).rejects.toThrow("recoveryCodes");
});

it.each(["saveRecoveryCodes", "recoveryCodesLeft"] as const)(
  "an app's form for %s must be able to say that the user clicked",
  async (form) => {
    const forms = { [form]: RecoveryCodeForm };
    await expect(boot({ workflowOpts: { forms } })).rejects.toThrow(`forms.${form}`);
  },
);

describe("accept an invite", () => {
  const EMAIL = "new@x.example";
  async function toList(app: Awaited<ReturnType<typeof boot>>["app"]) {
    expect((await issueInvite(app, EMAIL)).status).toBeLessThan(300);
    const { id } = (await app.users.findByHandle(EMAIL))!;
    const opened = await app.submit(app.emails.at(-1)!.token);
    const secret = { newPassword: INVITEE_PASSWORD, confirmPassword: INVITEE_PASSWORD };
    const pick = await app.submit(opened.body.wfs, { formData: { ...secret, consents: [] } });
    const form = await app.submit(pick.body.wfs, { formData: { method: "passkey" } });
    const shown = await app.submit(form.body.wfs, answer(new Authenticator(), form));
    expect(formOf(shown), bodyOf(shown)).toBe("SaveRecoveryCodesForm");
    return { id, shown };
  }

  it("with a list, which then works", async () => {
    const { app } = await boot();
    const { id, shown } = await toList(app);
    const done = await app.submit(shown.body.wfs, CLICK);
    expect(done.body.finished, bodyOf(done)).toBe(true);
    expect(await app.users.verifyRecoveryCode(id, listOf(shown)[0])).toBe(9);
  });

  it("an invite sent again in between: the old link writes no codes", async () => {
    const { app } = await boot();
    const { id, shown } = await toList(app);
    await issueInvite(app, EMAIL);
    const res = await app.submit(shown.body.wfs, CLICK);
    expect(res.status, bodyOf(res)).toBe(410);
    expect((await app.users.getUser(id)).recoveryCodes ?? []).toEqual([]);
  });
});

describe('"Manage MFA"', () => {
  async function bootManage(opts?: PrepareFlowOpts) {
    const booted = await boot(opts);
    const headers = await booted.session();
    const step = (body: object) => booted.app.post("/auth/add-mfa", body, headers);
    const send = (at: FlowResponse, input: object) => step({ wfs: at.body.wfs, input });
    const open = () => step({ wfid: "auth/add-mfa/flow" });
    /** Past the proof with a recovery code, on the menu. */
    const menu = async (code: string) => {
      const form = await send(await open(), USE);
      expect(formOf(form), bodyOf(form)).toBe("RecoveryCodeForm");
      const at = await send(form, typed(code));
      expect(formOf(at), bodyOf(at)).toBe("ManageMfaForm");
      return at;
    };
    const pick = async (code: string, operation: string) =>
      send(await menu(code), { formData: { operation } });
    return { ...booted, open, send, menu, pick };
  }

  it("a code is a proof: the lost app is replaced", async () => {
    const { app, id, withCodes, send, pick, count } = await bootManage();
    const [code] = await withCodes();
    const qr = await pick(code, "replace:totp");
    const { secret } = publicOf(qr).mfaEnroll;
    const confirm = await send(qr, { formData: {} });
    const done = await send(confirm, typed(generateTotpCode(secret)));
    expect(done.body.data, bodyOf(done)).toEqual({ changed: true, method: "totp" });
    expect(await count()).toBe(9);
    await app.users.verifyMfa(id, generateTotpCode(secret));
  });

  it("…with the last code, too, and then a new list comes", async () => {
    const { app, id, withCodes, send, pick, count } = await bootManage();
    const codes = await withCodes();
    for (const code of codes.slice(1)) await app.users.verifyRecoveryCode(id, code);
    const qr = await pick(codes[0], "replace:totp");
    const { secret } = publicOf(qr).mfaEnroll;
    const confirm = await send(qr, { formData: {} });
    const shown = await send(confirm, typed(generateTotpCode(secret)));
    expect(formOf(shown), bodyOf(shown)).toBe("SaveRecoveryCodesForm");
    const done = await send(shown, CLICK);
    expect(done.body.data).toEqual({ changed: true, method: "totp" });
    expect(await count()).toBe(10);
  });

  it("the first factor brings a list; cancelled, the factor stays", async () => {
    const { send, open, count, app, id } = await bootManage();
    const pick = await send(await open(), { formData: { password: PASSWORD } });
    const form = await send(pick, { formData: { method: "passkey" } });
    const shown = await send(form, answer(new Authenticator(), form));
    expect(formOf(shown), bodyOf(shown)).toBe("SaveRecoveryCodesForm");
    const done = await send(shown, { action: "cancel" });
    expect(done.body.data, bodyOf(done)).toEqual({ added: true, method: "passkey" });
    expect(await count()).toBe(0);
    expect(await app.users.listPasskeys(id)).toHaveLength(1);
  });

  it("a new list replaces the old one, on the click", async () => {
    const { app, id, withCodes, send, menu, pick, count } = await bootManage();
    const codes = await withCodes();
    const at = await menu(codes[0]);
    expect(publicOf(at).manage.recoveryCodes).toBe(9);
    const shown = await send(at, { formData: { operation: "recovery-codes" } });
    expect(formOf(shown), bodyOf(shown)).toBe("SaveRecoveryCodesForm");
    const cancelled = await send(shown, { action: "cancel" });
    expect(cancelled.body.data, bodyOf(cancelled)).toEqual({ added: false, reason: "cancelled" });
    expect(await count()).toBe(9);

    const next = await pick(codes[1], "recovery-codes");
    const list = listOf(next);
    const done = await send(next, CLICK);
    expect(done.body.data, bodyOf(done)).toEqual({ recoveryCodes: true });
    expect(alerts().map((a) => a.reason)).toEqual([
      "recovery-code-used", // the proof, twice
      "recovery-code-used",
      "recovery-codes-made",
    ]);
    expect(await count()).toBe(10);
    await expect(app.users.verifyRecoveryCode(id, codes[2])).rejects.toThrow();
    expect(await app.users.verifyRecoveryCode(id, list[0])).toBe(9);
  });

  it("two windows with a new list each: the second one does not count", async () => {
    const { withCodes, send, pick, app, id } = await bootManage();
    const codes = await withCodes();
    const one = await pick(codes[0], "recovery-codes");
    const stale = await pick(codes[1], "recovery-codes");
    const kept = await pick(codes[2], "recovery-codes");
    // The codes used since then changed the list that `one` was made for.
    expect((await send(one, CLICK)).status).toBe(410);
    expect((await send(kept, CLICK)).body.finished).toBe(true);
    expect((await send(stale, CLICK)).body.code).toBe("SIGN_IN_AGAIN");
    expect(await app.users.verifyRecoveryCode(id, listOf(kept)[0])).toBe(9);
  });

  it("needs the proof, and is not there when they are off", async () => {
    const { open, send, withCodes } = await bootManage();
    await withCodes();
    const check = await open();
    const forged = await send(check, { formData: { operation: "recovery-codes" } });
    expect(formOf(forged)).toBe("MfaCodeForm");

    const off = await bootManage({ userConfig: PASSKEYS });
    await off.addTotp();
    const code = generateTotpCode(off.secret);
    const at = await off.send(await off.open(), typed(code));
    expect(publicOf(at).manage.recoveryCodes).toBeUndefined();
    const res = await off.send(at, { formData: { operation: "recovery-codes" } });
    expect(formOf(res)).toBe("ManageMfaForm");
  });

  it("the last factor removed takes the codes along; codes do not count as one", async () => {
    const { withCodes, send, pick, count } = await bootManage();
    const [one, two] = await withCodes();
    knobs.policy = { mode: "required", availableTransports: ["totp", "passkey"] };
    const kept = await pick(one, "remove:totp");
    expect(errorOf(kept)).toBe("You must keep at least one two-factor method.");
    knobs.policy = undefined;
    const done = await send(await pick(two, "remove:totp"), CLICK);
    expect(done.body.data, bodyOf(done)).toEqual({ removed: true, method: "totp" });
    expect(await count()).toBe(0);
  });
});
