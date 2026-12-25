import { RateLimitStoreMemory } from "@aooth/auth";
import { generateTotpCode, generateTotpSecret } from "@aooth/user";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createShadowStore } from "../workflow/auth-workflow";
import { type FlowResponse, prepareFlowApp, type PrepareFlowOpts } from "./flow-utils";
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
  REFUSED,
  requestOf,
  resetPasskeyWorkflow,
} from "./passkey-utils";

const TOTP = generateTotpSecret();
const MINUTE = 60_000;
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
/** A fresh authenticator code: each counts once. */
const totp = () => {
  later(MINUTE);
  return { formData: { code: generateTotpCode(TOTP), rememberDevice: false } };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  resetPasskeyWorkflow();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** `ann` with a password and, if `device` is given, a passkey. */
async function boot(device?: Authenticator, opts: PrepareFlowOpts = {}) {
  const app = await prepareFlowApp({
    workflowClass: PasskeyWorkflow,
    userConfig: PASSKEYS,
    ...opts,
  });
  const id = await app.seedUser("ann", PASSWORD);
  if (device) await addPasskey(app, id, device);
  const addTotp = () => app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
  const open = () => app.start("auth/login/flow");
  return { app, id, addTotp, open };
}

describe("sign in with a passkey", () => {
  const device = new Authenticator();

  it("needs no name, no password and no second factor", async () => {
    const { app, id, addTotp, open } = await boot(device);
    await addTotp();
    const form = await open();
    expect(formOf(form)).toBe("LoginCredentialsForm");
    expect(requestOf(form)).toMatchObject({ kind: "login", options: { allowCredentials: [] } });
    const before = (await app.users.getUser(id)).account.lastLogin;
    expectSignedIn(await app.submit(form.body.wfs, answer(device, form)), id);
    expect((await app.users.getUser(id)).account.lastLogin).not.toBe(before);
    expect(knobs.signedInWith).toEqual([{ id: device.id, name: "Phone" }]);
  });

  it("does not ask for a new password in place of an initial or expired one", async () => {
    const { app, id, open } = await boot(device);
    await app.users.update(id, { password: { isInitial: true } } as never);
    const form = await open();
    expectSignedIn(await app.submit(form.body.wfs, answer(device, form)), id);
  });

  it("an answer counts once, also with the first state of the form sent again", async () => {
    const { app, id, open } = await boot(device);
    const form = await open();
    const sent = answer(device, form);
    expectSignedIn(await app.submit(form.body.wfs, sent), id);
    const again = await app.submit(form.body.wfs, sent);
    expect(formOf(again)).toBe("LoginCredentialsForm");
    expect(errorOf(again)).toBe(REFUSED);
    expect(await app.auth.listSessions(id)).toHaveLength(1);
  });

  it("whatever is wrong, the answer is the same: one status, one text, a new challenge", async () => {
    const { app, id, open } = await boot(device);
    const lock = () => app.users.lockAccount(id, "test");
    const wrong: Record<string, (form: FlowResponse) => object | Promise<object>> = {
      unknown: (form) => {
        const stranger = new Authenticator();
        stranger.userHandle = device.userHandle;
        return answer(stranger, form);
      },
      "no such user": (form) => answer(device, form, { tweaks: { userHandle: "bm9ib2R5" } }),
      "another site": (form) =>
        answer(device, form, { tweaks: { origin: "https://evil.example" } }),
      "no answer": () => ({ action: "passkey", formData: {} }),
      damaged: () => ({ action: "passkey", formData: { passkey: "{" } }),
      late: (form) => {
        const sent = answer(device, form);
        later(61 * MINUTE);
        return sent;
      },
      "a locked account": async (form) => {
        await lock();
        return answer(device, form);
      },
    };
    const seen = new Set<string>();
    for (const [name, make] of Object.entries(wrong)) {
      const form = await open();
      const res = await app.submit(form.body.wfs, await make(form));
      expect(errorOf(res), name).toBe(REFUSED);
      const { challenge } = requestOf(res).options;
      expect(challenge, name).not.toBe(requestOf(form).options.challenge);
      const body = JSON.stringify({ ...res.body, wfs: "" }).replaceAll(challenge, "");
      seen.add(`${res.status} ${body}`);
    }
    expect([...seen]).toHaveLength(1);
    expect(await app.auth.listSessions(id)).toHaveLength(0);
  });

  it("a second try on the form that came back signs in", async () => {
    const { app, id, open } = await boot(device);
    const form = await open();
    const bad = answer(device, form, { tweaks: { origin: "https://evil.example" } });
    const back = await app.submit(form.body.wfs, bad);
    expectSignedIn(await app.submit(back.body.wfs, answer(device, back)), id);
  });

  it("the request stays open while the user tries a password", async () => {
    const { app, id, open } = await boot(device);
    const form = await open();
    const back = await app.submit(form.body.wfs, {
      formData: { username: "ann", password: "wrong" },
    });
    expect(requestOf(back)).toEqual(requestOf(form));
    expectSignedIn(await app.submit(back.body.wfs, answer(device, form)), id);
  });

  it("is off unless the app turns it on: a right answer is not even looked at", async () => {
    knobs.signIn = false;
    const { app, id, open } = await boot(device);
    const login = vi.spyOn(app.users, "loginWithPasskey");
    const form = await open();
    expect(requestOf(form)).toBeUndefined();
    const { options } = await app.users.passkeyLoginOptions();
    const passkey = JSON.stringify(device.get(options));
    const res = await app.submit(form.body.wfs, { action: "passkey", formData: { passkey } });
    expect(formOf(res)).toBe("LoginCredentialsForm");
    expect(login).not.toHaveBeenCalled();
    expect(await app.auth.listSessions(id)).toHaveLength(0);
  });

  it("is off without `passkeys` in the service's config", async () => {
    const { app, open } = await boot(undefined, { userConfig: {} });
    const form = await open();
    expect(form.status).toBe(201);
    expect(requestOf(form)).toBeUndefined();
    const res = await app.submit(form.body.wfs, { action: "passkey", formData: { passkey: "{}" } });
    expect(formOf(res)).toBe("LoginCredentialsForm");
  });

  it("the risk step-up is still asked, and wants a factor shown now", async () => {
    knobs.risk = true;
    const { app, id, open } = await boot(device);
    const form = await open();
    const check = await app.submit(form.body.wfs, answer(device, form));
    expect(formOf(check)).toBe("PasskeyCheckForm");
    expect(await app.auth.listSessions(id)).toHaveLength(0);
    expectSignedIn(await app.submit(check.body.wfs, answer(device, check)), id);
  });

  it("does not make the device a trusted one", async () => {
    knobs.trust = { enabled: true, optIn: false };
    const { app, id, open } = await boot(device);
    const form = await open();
    expectSignedIn(await app.submit(form.body.wfs, answer(device, form)), id);
    expect((await app.users.getUser(id)).trustedDevices ?? []).toHaveLength(0);
  });

  it("the default counter store keeps the used challenges when it is full", async () => {
    const store = createShadowStore(100);
    await store.hit("passkey:used", 60 * MINUTE);
    for (let i = 0; i < 1000; i++) await store.hit(`shadow-fail:${i}`, 60 * MINUTE);
    expect(await store.hit("passkey:used", 60 * MINUTE)).toBe(2);
    expect(store).toBeInstanceOf(RateLimitStoreMemory);
  });
});

describe("a passkey as the second factor", () => {
  const device = new Authenticator();

  it.each([
    ["the policy lists passkeys", ["totp", "passkey"]],
    ["the policy does not", ["totp"]],
  ] as const)("an account with only a passkey is asked for it, when %s", async (_name, list) => {
    knobs.policy = { mode: "optional", availableTransports: [...list] };
    const { app, id } = await boot(device);
    const check = await app.login("ann", PASSWORD);
    expect(formOf(check), JSON.stringify(check.body).slice(0, 300)).toBe("PasskeyCheckForm");
    expect(requestOf(check).options.allowCredentials).toMatchObject([{ id: device.id }]);
    expect(await app.auth.listSessions(id)).toHaveLength(0);
    expectSignedIn(await app.submit(check.body.wfs, answer(device, check)), id);
    expect(knobs.signedInWith).toEqual([undefined]);
  });

  it("another account's passkey is refused, then the right one passes", async () => {
    const { app, id } = await boot(device);
    const other = new Authenticator();
    await addPasskey(app, await app.seedUser("eve", PASSWORD), other);
    const check = await app.login("ann", PASSWORD);
    const back = await app.submit(check.body.wfs, answer(other, check));
    expect(formOf(back)).toBe("PasskeyCheckForm");
    expect(errorOf(back)).toBe(REFUSED);
    expectSignedIn(await app.submit(back.body.wfs, answer(device, back)), id);
  });

  it("the step compares the user itself, too", async () => {
    const { app, id } = await boot(device);
    const eve = await app.users.getUser(await app.seedUser("eve", PASSWORD));
    const check = await app.login("ann", PASSWORD);
    vi.spyOn(app.users, "loginWithPasskey").mockResolvedValue({ user: eve } as never);
    const back = await app.submit(check.body.wfs, answer(device, check));
    expect(errorOf(back)).toBe(REFUSED);
    expect(await app.auth.listSessions(id)).toHaveLength(0);
  });

  it("the step refuses a run without a user before it asks for a passkey", async () => {
    const { app } = await boot(device);
    const step = new PasskeyWorkflow(app.users, app.auth, {} as never);
    const ask = vi.spyOn(app.users, "passkeyLoginOptions");
    await expect(step.passkeyCheck({ mfa: { method: "passkey" } })).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
  });

  it("next to another factor: the picker, the change of method, and the default", async () => {
    const { app, id, addTotp } = await boot(device);
    await addTotp();
    const picker = await app.login("ann", PASSWORD);
    expect(formOf(picker)).toBe("Select2faForm");
    expect(publicOf(picker).mfa.enrolledMethods.map((m: any) => m.kind)).toEqual([
      "totp",
      "passkey",
    ]);
    const pick = (methodName: string) => ({ formData: { methodName, saveAsDefault: true } });
    const check = await app.submit(picker.body.wfs, pick("passkey"));
    expect(formOf(check)).toBe("PasskeyCheckForm");
    const back = await app.submit(check.body.wfs, { action: "useDifferentMethod" });
    expect(formOf(back)).toBe("Select2faForm");
    expect(requestOf(back)).toBeUndefined();
    const again = await app.submit(back.body.wfs, pick("passkey"));
    expectSignedIn(await app.submit(again.body.wfs, answer(device, again)), id);
    expect((await app.users.getUser(id)).mfa.defaultMethod).toBe("passkey");
    expect(formOf(await app.login("ann", PASSWORD))).toBe("PasskeyCheckForm");
  });

  it("can remember the device, when the user says so", async () => {
    knobs.trust = { enabled: true, optIn: true };
    const { app, id } = await boot(device);
    const check = await app.login("ann", PASSWORD);
    const sent = answer(device, check, { rememberDevice: true });
    expectSignedIn(await app.submit(check.body.wfs, sent), id);
    expect((await app.users.getUser(id)).trustedDevices).toHaveLength(1);
  });

  it("a locked account hears so: it has shown its password", async () => {
    const { app, id } = await boot(device);
    const check = await app.login("ann", PASSWORD);
    await app.users.lockAccount(id, "test");
    const back = await app.submit(check.body.wfs, answer(device, check));
    expect(errorOf(back)).toBe("Account locked, please try again later");
  });

  it("removed elsewhere while the form was open: sign in again", async () => {
    const { app, id } = await boot(device);
    const check = await app.login("ann", PASSWORD);
    await app.users.removePasskey(id, device.id);
    const res = await app.submit(check.body.wfs, answer(device, check));
    expect(res.status).toBe(410);
    expect(res.body.code).toBe("SIGN_IN_AGAIN");
  });
});

// WHY: a paused run is stored with the position of its step. These are the
// positions before the loops had `passkey-check`, `enroll-passkey` and the offer.
describe("runs that an older version paused", () => {
  const states = (app: { durableStore: unknown }) => {
    const { store } = app.durableStore as { store: Map<string, { state: { indexes: number[] } }> };
    return [...store.values()].map((entry) => entry.state);
  };
  const FACTOR_FIRST = [14, 2];

  it("on the code of an email and on the authenticator code: same position, same step", async () => {
    knobs.policy = { mode: "optional", availableTransports: ["email", "totp"] };
    const { app, id, addTotp } = await boot();
    await app.users.addMfaMethod(id, { name: "email", value: "ann@x.example", confirmed: true });
    const atCode = await app.login("ann", PASSWORD);
    expect(formOf(atCode)).toBe("PincodeForm");
    expect(states(app)[0].indexes).toEqual([...FACTOR_FIRST, 1, 4, 1]);
    const { code } = knobs.delivered.at(-1) as { code: string };
    const sent = { formData: { code, rememberDevice: false } };
    expectSignedIn(await app.submit(atCode.body.wfs, sent), id);

    await addTotp();
    await app.users.setDefaultMfaMethod(id, "totp");
    (app.durableStore as unknown as { store: Map<string, unknown> }).store.clear();
    const atTotp = await app.login("ann", PASSWORD);
    expect(states(app)[0].indexes).toEqual([...FACTOR_FIRST, 1, 5]);
    expectSignedIn(await app.submit(atTotp.body.wfs, totp()), id);
  });

  it("on the consents, which were one step and are now the first of a group", async () => {
    knobs.offer = true;
    const { app, id } = await boot();
    const consents = [{ id: "terms", text: "New terms", required: "Please accept" }];
    const consentStore = (await import("../consent.store")).ConsentStore.prototype;
    vi.spyOn(consentStore, "getPendingConsents").mockResolvedValue(consents);
    // Skip the setup of a second factor.
    const atSetup = await app.login("ann", PASSWORD);
    const atTerms = await app.submit(atSetup.body.wfs, { action: "skip" });
    expect(formOf(atTerms)).toBe("TermsBumpForm");
    const [state] = states(app);
    expect(state.indexes).toHaveLength(2);
    expect(state.indexes[1]).toBe(0);
    state.indexes = [state.indexes[0]];
    const offer = await app.submit(atTerms.body.wfs, { formData: { consents: ["terms"] } });
    expect(formOf(offer), JSON.stringify(offer.body).slice(0, 300)).toBe("OfferPasskeyForm");
    expectSignedIn(await app.submit(offer.body.wfs, { action: "skip" }), id);
  });
});

describe("the offer after a sign-in", () => {
  const device = new Authenticator();
  /** Sign in with the password, past the setup of a second factor. */
  const signIn = async (app: Awaited<ReturnType<typeof boot>>["app"], cookie?: string) => {
    const headers = cookie ? { cookie } : undefined;
    const form = await app.start("auth/login/flow", headers);
    const formData = { username: "ann", password: PASSWORD };
    let res = await app.submit(form.body.wfs, { formData }, headers);
    if (formOf(res) === "EnrollPickMethodForm") {
      res = await app.submit(res.body.wfs, { action: "skip" }, headers);
    }
    return res;
  };
  const cookieOf = (res: FlowResponse, name: string) =>
    res.setCookies.find((c) => c.startsWith(`${name}=`));

  it("is off by default", async () => {
    const { app, id } = await boot();
    expectSignedIn(await signIn(app), id);
  });

  it("adds one, tells the owner, and is not made again", async () => {
    knobs.offer = true;
    const { app, id } = await boot();
    await app.users.setVerifiedEmail(id, "ann@x.example");
    const offer = await signIn(app);
    expect(formOf(offer)).toBe("OfferPasskeyForm");
    expect(requestOf(offer).kind).toBe("add");
    expectSignedIn(await app.submit(offer.body.wfs, answer(device, offer)), id);
    expect(await app.users.listPasskeys(id)).toMatchObject([{ id: device.id }]);
    expect(knobs.delivered).toMatchObject([
      { kind: "security-alert", reason: "passkey-added", recipient: "ann@x.example" },
    ]);
    const next = await signIn(app);
    expect(formOf(next)).toBe("PasskeyCheckForm");
    expectSignedIn(await app.submit(next.body.wfs, answer(device, next)), id);
  });

  it('"Not now" signs in, and this browser is not asked again for 30 days', async () => {
    knobs.offer = true;
    const { app, id } = await boot();
    const offer = await signIn(app);
    const done = await app.submit(offer.body.wfs, { action: "skip" });
    expectSignedIn(done, id);
    const cookie = cookieOf(done, "aooth_passkey_offer")!;
    expect(cookie).toMatch(/max-age=2592000/i);
    expectSignedIn(await signIn(app, cookie.split(";")[0]), id);
    expect(formOf(await signIn(app))).toBe("OfferPasskeyForm");
  });

  it("not to someone who came in on a remembered device: nobody showed the second factor", async () => {
    knobs.offer = true;
    knobs.trust = { enabled: true, optIn: false };
    const { app, id, addTotp } = await boot();
    await addTotp();
    const offer = await app.submit((await signIn(app)).body.wfs, totp());
    expect(formOf(offer)).toBe("OfferPasskeyForm");
    const done = await app.submit(offer.body.wfs, { action: "skip" });
    expectSignedIn(done, id);
    const trusted = done.setCookies.find((c) => !c.startsWith("aooth_passkey_offer"))!;
    const cookies = done.setCookies
      .filter((c) => !c.startsWith("aooth_passkey_offer"))
      .map((c) => c.split(";")[0])
      .join("; ");
    expect(trusted).toBeDefined();
    expectSignedIn(await signIn(app, cookies), id);
  });

  it("not where the policy asks for no factor, to an account that has one", async () => {
    knobs.offer = true;
    knobs.policy = { mode: "disabled", availableTransports: [] };
    const { app, id, addTotp } = await boot();
    expect(formOf(await signIn(app))).toBe("OfferPasskeyForm");
    await addTotp();
    expectSignedIn(await signIn(app), id);
  });

  it("nor after a sign-in with a passkey", async () => {
    knobs.offer = true;
    const { app, id, open } = await boot(device);
    const form = await open();
    expectSignedIn(await app.submit(form.body.wfs, answer(device, form)), id);
  });
});
