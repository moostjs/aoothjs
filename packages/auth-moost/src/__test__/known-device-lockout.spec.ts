import { generateTotpCode, generateTotpSecret, UserStoreMemory } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createShadowStore } from "../workflow/auth-workflow";
import type { AuthWfLockoutMode } from "../workflow/auth-workflow.ctx";
import type { AuthWorkflowOpts } from "../workflow/auth-workflow.opts";
import {
  CLICK,
  type FlowResponse,
  type PreparedFlowApp,
  prepareFlowApp,
  type PrepareFlowOpts,
  setPasswordInput,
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
  REFUSED,
  resetPasskeyWorkflow,
} from "./passkey-utils";

// WHY: anybody who knows a name can keep its account locked with wrong
// passwords. `deviceRecognition.passLockout` lets a browser the user signed in
// from before past such a lock, with a limit of wrong attempts of its own.

const THRESHOLD = 3;
const DURATION = 60_000;
const INVALID = "Invalid credentials";
const LOCKED = "Account locked, please try again later";
const WRONG_CODE = "Invalid code";
const SEEN = "aooth_trusted_device_seen";
const TOTP = generateTotpSecret();
const NO_FACTOR = { mode: "disabled" as const, availableTransports: [] };

let mode: AuthWfLockoutMode;
@Inherit()
@Injectable()
@Controller()
class LockoutWorkflow extends PasskeyWorkflow {
  protected override resolveLockout() {
    return { mode };
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  resetPasskeyWorkflow();
  knobs.policy = NO_FACTOR;
  knobs.signIn = false;
  mode = "temporary";
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const cookieOf = (res: FlowResponse) =>
  res.setCookies.find((c) => c.startsWith(`${SEEN}=`))!.split(";")[0];

interface BootOpts extends PrepareFlowOpts {
  recognition?: AuthWorkflowOpts["deviceRecognition"];
  disclosure?: AuthWorkflowOpts["lockoutDisclosure"];
}

/** `ann`, who has signed in from the browser `cookie` before, and `bob` likewise. */
async function boot({ recognition, disclosure, ...opts }: BootOpts = {}) {
  const counters = createShadowStore(30);
  const app = await prepareFlowApp({
    workflowClass: LockoutWorkflow,
    userStore: new UserStoreMemory(undefined, { handleFields: ["email"] }),
    userConfig: { ...PASSKEYS, lockout: { threshold: THRESHOLD, duration: DURATION } },
    workflowOpts: {
      lockoutShadowStore: counters,
      deviceRecognition: recognition ?? { passLockout: true },
      ...(disclosure && { lockoutDisclosure: disclosure }),
    },
    ...opts,
  });
  const id = await app.seedUser("ann", PASSWORD);
  const bob = await app.seedUser("bob", PASSWORD);
  const cookie = cookieOf(await app.login("ann", PASSWORD));
  const bobs = cookieOf(await app.login("bob", PASSWORD));
  const account = async () => (await app.users.getUser(id)).account;
  return { app, id, bob, cookie, bobs, account, counters };
}

/** Sign in from the browser that sends `cookie` (none: a stranger). */
async function signIn(app: PreparedFlowApp, password: string, cookie?: string, name = "ann") {
  const headers = cookie === undefined ? undefined : { cookie };
  const at = await app.start("auth/login/flow", headers);
  return app.submit(at.body.wfs, { formData: { username: name, password } }, headers);
}

/** Strangers lock `ann`. */
async function strangersLock(app: PreparedFlowApp) {
  for (let i = 0; i < THRESHOLD; i++) await signIn(app, "wrong-password");
}

async function repeat(n: number, attempt: () => Promise<FlowResponse>) {
  const out: Array<string | undefined> = [];
  for (let i = 0; i < n; i++) out.push(errorOf(await attempt()));
  return out;
}

/** What a client sees of an answer, without the token of the run. */
const seen = ({ status, body, setCookies }: FlowResponse) => ({
  status,
  setCookies,
  body: { ...body, wfs: undefined },
});

describe("deviceRecognition.passLockout", { timeout: 30_000 }, () => {
  it("is off by default: a known browser meets the lock", async () => {
    const { app, cookie } = await boot({ recognition: {} });
    await strangersLock(app);
    expect(errorOf(await signIn(app, PASSWORD, cookie))).toBe(LOCKED);
  });

  it("lets a known browser in with the right password, and leaves the lock to the strangers", async () => {
    const { app, id, cookie, account } = await boot();
    await strangersLock(app);
    const before = await account();
    expect(before.locked).toBe(true);
    later(1000);
    expectSignedIn(await signIn(app, PASSWORD, cookie), id);
    expect(await account()).toEqual({ ...before, lastLogin: Date.now() });
    // The owner in a browser that is new, and everybody else, waits.
    expect(errorOf(await signIn(app, PASSWORD))).toBe(LOCKED);
    // Again and again.
    for (let i = 0; i < 2 * THRESHOLD; i++) {
      expectSignedIn(await signIn(app, PASSWORD, cookie), id);
    }
    later(DURATION);
    expectSignedIn(await signIn(app, PASSWORD), id);
  });

  it("a sign-in there gives strangers no fresh round of attempts", async () => {
    const { app, id, cookie, account } = await boot();
    await repeat(THRESHOLD - 1, () => signIn(app, "wrong-password"));
    expectSignedIn(await signIn(app, PASSWORD, cookie), id);
    expect((await account()).failedLoginAttempts).toBe(THRESHOLD - 1);
    expect(errorOf(await signIn(app, "wrong-password"))).toBe(INVALID);
    expect(errorOf(await signIn(app, "wrong-password"))).toBe(LOCKED);
  });

  it("wrong passwords there count for that browser only", async () => {
    const { app, id, cookie, account } = await boot();
    const before = await account();
    expect(await repeat(THRESHOLD, () => signIn(app, "wrong-password", cookie))).toEqual(
      Array(THRESHOLD).fill(INVALID),
    );
    expect(await account()).toEqual(before);
    // Its limit is reached: a stranger, whose attempts count on the account.
    expect(errorOf(await signIn(app, "wrong-password", cookie))).toBe(INVALID);
    expect((await account()).failedLoginAttempts).toBe(1);
    later(DURATION);
    expectSignedIn(await signIn(app, PASSWORD, cookie), id);
    expect((await account()).failedLoginAttempts).toBe(1);
  });

  it("a complete sign-in starts the count of the browser over", async () => {
    const { app, id, cookie } = await boot();
    await strangersLock(app);
    for (let round = 0; round < 3; round++) {
      await repeat(THRESHOLD - 1, () => signIn(app, "wrong-password", cookie));
      expectSignedIn(await signIn(app, PASSWORD, cookie), id);
    }
  });
});

describe("attacks on passLockout", { timeout: 30_000 }, () => {
  /** How often the password of `ann` is compared. */
  async function countChecks(app: PreparedFlowApp, id: string) {
    const { hash } = (await app.users.getUser(id)).password;
    const hasher = app.users.getPasswordHasher();
    const verify = hasher.verify.bind(hasher);
    const checks = { count: 0 };
    vi.spyOn(hasher, "verify").mockImplementation((password, of) => {
      if (of === hash) checks.count++;
      return verify(password, of);
    });
    return checks;
  }

  it("a stolen cookie: `threshold` guesses on a locked account, then it is a stranger", async () => {
    const { app, id, cookie } = await boot();
    await strangersLock(app);
    const checks = await countChecks(app, id);
    expect(await repeat(THRESHOLD + 2, () => signIn(app, "guess", cookie))).toEqual([
      ...Array(THRESHOLD).fill(INVALID),
      LOCKED,
      LOCKED,
    ]);
    expect(errorOf(await signIn(app, PASSWORD, cookie))).toBe(LOCKED);
    expect(checks.count).toBe(THRESHOLD);
  });

  it("a flood of other counters does not start its count over", async () => {
    const { app, cookie, counters } = await boot();
    await strangersLock(app);
    await repeat(THRESHOLD, () => signIn(app, "guess", cookie));
    for (let i = 0; i < 100; i++) await counters.hit(`shadow-fail:${i}`, DURATION);
    expect(errorOf(await signIn(app, PASSWORD, cookie))).toBe(LOCKED);
  });

  it("parallel guesses with a stolen cookie get no more", async () => {
    const { app, id, cookie } = await boot();
    const checks = await countChecks(app, id);
    await Promise.all(Array.from({ length: 40 }, (_, i) => signIn(app, `guess-${i}`, cookie)));
    // The limit of the browser and the one of the account.
    expect(checks.count).toBe(2 * THRESHOLD);
    await Promise.all(Array.from({ length: 40 }, (_, i) => signIn(app, `more-${i}`, cookie)));
    expect(checks.count).toBe(2 * THRESHOLD);
  });

  it.each(["another user's", "a changed", "an expired", "a revoked"])(
    "%s cookie counts as none: the answers and the counters are those of a stranger",
    async (kind) => {
      const run = async (withCookie: boolean) => {
        const { app, id, cookie, bobs, account, counters } = await boot({
          recognition: { passLockout: true, ttlMs: 10 * DURATION },
        });
        const cookies: Record<string, string> = {
          "another user's": bobs,
          "a changed": `${cookie.slice(0, -1)}${cookie.endsWith("0") ? "1" : "0"}`,
          "an expired": cookie,
          "a revoked": cookie,
        };
        later(11 * DURATION);
        if (kind === "a revoked") await app.users.revokeSeenDevices(id);
        const hit = vi.spyOn(counters, "hit");
        const sent = withCookie ? cookies[kind] : undefined;
        const answers: unknown[] = [];
        for (let i = 0; i < THRESHOLD + 1; i++) {
          answers.push(seen(await signIn(app, "wrong-password", sent)));
        }
        const right = await signIn(app, PASSWORD, sent);
        expect(errorOf(right)).toBe(LOCKED);
        answers.push(seen(right));
        const { lockEnds, failedLoginAttempts } = await account();
        const keys = hit.mock.calls.map(([key]) => key);
        return { answers, left: lockEnds - Date.now(), failedLoginAttempts, keys };
      };
      expect(await run(true)).toEqual(await run(false));
    },
  );

  it.each(["uniform", "generic", "reveal"] as const)(
    "the option changes nothing for a stranger (%s)",
    async (disclosure) => {
      const run = async (passLockout: boolean) => {
        const { app, bobs } = await boot({ recognition: { passLockout }, disclosure });
        const answers: unknown[] = [];
        for (const name of ["ann", "ghost"]) {
          for (let i = 0; i < THRESHOLD + 2; i++) {
            answers.push(seen(await signIn(app, "wrong-password", bobs, name)));
          }
        }
        answers.push(seen(await signIn(app, PASSWORD, bobs)));
        return answers;
      };
      expect(await run(true)).toEqual(await run(false));
    },
  );

  it("a sign-in past the lock does not show in the answers to strangers", async () => {
    const { app, id, cookie } = await boot();
    // The memory store finds nobody by this spelling: only the shadow counter answers.
    const probe = () => signIn(app, "wrong-password", undefined, "ANN");
    await repeat(THRESHOLD, probe);
    await strangersLock(app);
    expect(errorOf(await probe())).toBe(LOCKED);
    expectSignedIn(await signIn(app, PASSWORD, cookie), id);
    expect(errorOf(await probe())).toBe(LOCKED);
  });

  it("somebody with a cookie of their own cannot start the count of a stolen one over", async () => {
    const { app, id, bob, cookie, bobs } = await boot();
    await strangersLock(app);
    await repeat(THRESHOLD, () => signIn(app, "guess", cookie));
    // `bob` signs in from his own browser, and sends the stolen cookie at the end.
    knobs.policy = { mode: "optional", availableTransports: ["totp", "passkey"] };
    const offer = await signIn(app, PASSWORD, bobs, "bob");
    expect(formOf(offer)).toBe("EnrollPickMethodForm");
    expectSignedIn(await app.submit(offer.body.wfs, { action: "skip" }, { cookie }), bob);
    knobs.policy = NO_FACTOR;
    expect(errorOf(await signIn(app, PASSWORD, cookie))).toBe(LOCKED);
    expect((await app.users.getUser(id)).account.locked).toBe(true);
  });
});

describe("locks that a known browser does not pass", { timeout: 30_000 }, () => {
  it("one set by hand: told to the right password only, as to everybody", async () => {
    const { app, id, cookie, account } = await boot();
    await app.users.lockAccount(id, "Unusual payments", DURATION);
    expect(errorOf(await signIn(app, "wrong-password", cookie))).toBe(INVALID);
    expect(errorOf(await signIn(app, PASSWORD, cookie))).toBe(LOCKED);
    expect(await account()).toMatchObject({ locked: true, lockReason: "Unusual payments" });
  });

  it.each(["admin-only", "self-service"] as const)("the mode %s", async (permanent) => {
    mode = permanent;
    const { app, cookie, account } = await boot();
    await strangersLock(app);
    expect((await account()).lockEnds).toBe(0);
    expect(errorOf(await signIn(app, PASSWORD, cookie))).toBe(LOCKED);
    // Nor does the device get tries of its own.
    const other = await boot();
    await repeat(THRESHOLD, () => signIn(other.app, "guess", other.cookie));
    expect(await other.account()).toMatchObject({ locked: true, lockEnds: 0 });
  });

  it("one without an end, also after the mode was changed", async () => {
    const { app, cookie } = await boot();
    mode = "admin-only";
    await strangersLock(app);
    mode = "temporary";
    expect(errorOf(await signIn(app, PASSWORD, cookie))).toBe(LOCKED);
  });

  it("an account that is deactivated during the sign-in", async () => {
    const { app, id, cookie } = await boot();
    await strangersLock(app);
    knobs.policy = { mode: "optional", availableTransports: ["totp", "passkey"] };
    const offer = await signIn(app, PASSWORD, cookie);
    await app.users.deactivateAccount(id);
    const res = await app.submit(offer.body.wfs, { action: "skip" }, { cookie });
    expect(res.body.data?.accessToken).toBeUndefined();
  });

  it("a passkey as the first factor: the option is for the password", async () => {
    knobs.signIn = true;
    const { app, id, cookie } = await boot();
    const device = new Authenticator();
    await addPasskey(app, id, device);
    await strangersLock(app);
    const at = await app.start("auth/login/flow", { cookie });
    expect(errorOf(await app.submit(at.body.wfs, answer(device, at), { cookie }))).toBe(REFUSED);
  });
});

describe("the rest of a sign-in past the lock", { timeout: 30_000 }, () => {
  async function withTotp() {
    const all = await boot();
    knobs.policy = { mode: "optional", availableTransports: ["totp", "passkey", "email"] };
    await all.app.users.addMfaMethod(all.id, { name: "totp", value: TOTP, confirmed: true });
    const { app, cookie } = all;
    const send = (at: FlowResponse, code: string, from = cookie) =>
      app.submit(at.body.wfs, { formData: { code, rememberDevice: false } }, { cookie: from });
    const right = () => {
      later(30_000);
      return generateTotpCode(TOTP);
    };
    return { ...all, send, right };
  }

  it("a code of an authenticator app, and the lock stays", async () => {
    const { app, id, cookie, account, send, right } = await withTotp();
    await strangersLock(app);
    const before = await account();
    const wrong = await send(await signIn(app, PASSWORD, cookie), "000000");
    expect(errorOf(wrong)).toBe(WRONG_CODE);
    expectSignedIn(await send(wrong, right()), id);
    expect(await account()).toEqual({ ...before, lastLogin: Date.now() });
  });

  it("wrong codes share the limit of the browser, over any number of sign-ins", async () => {
    const { app, cookie, account, send, right } = await withTotp();
    await strangersLock(app);
    const before = await account();
    const outcomes: Array<string | undefined> = [];
    let at = await signIn(app, PASSWORD, cookie);
    for (let i = 0; i < THRESHOLD + 1; i++) {
      at = await send(at, "000000");
      outcomes.push(errorOf(at));
    }
    expect(outcomes).toEqual([...Array(THRESHOLD).fill(WRONG_CODE), LOCKED]);
    expect(errorOf(await send(at, right()))).toBe(LOCKED);
    expect(errorOf(await signIn(app, PASSWORD, cookie))).toBe(LOCKED);
    expect(await account()).toEqual(before);
  });

  it("a password that was right does not start the count over, nor shorten it for the code", async () => {
    const { app, id, cookie, send, right } = await withTotp();
    await strangersLock(app);
    await repeat(THRESHOLD - 1, () => signIn(app, "wrong-password", cookie));
    const atCode = await signIn(app, PASSWORD, cookie);
    expectSignedIn(await send(atCode, right()), id);
    await repeat(THRESHOLD - 1, () => signIn(app, "wrong-password", cookie));
    const wrong = await send(await signIn(app, PASSWORD, cookie), "000000");
    expect(errorOf(wrong)).toBe(WRONG_CODE);
    expect(errorOf(await send(wrong, right()))).toBe(LOCKED);
  });

  it("the account is locked while the known browser is at the code", async () => {
    const { app, id, cookie, send, right } = await withTotp();
    const atCode = await signIn(app, PASSWORD, cookie);
    await strangersLock(app);
    expectSignedIn(await send(atCode, right()), id);
  });

  it("the device is forgotten while its browser is at the code: a stranger's attempt", async () => {
    const { app, id, cookie, send, right } = await withTotp();
    await strangersLock(app);
    const atCode = await signIn(app, PASSWORD, cookie);
    await app.users.revokeSeenDevices(id);
    expect(errorOf(await send(atCode, right()))).toBe(LOCKED);
  });

  it("an emailed code", async () => {
    const { app, id, cookie, account } = await boot();
    knobs.policy = { mode: "optional", availableTransports: ["email"] };
    await app.users.addMfaMethod(id, {
      name: "email",
      value: "ann@example.test",
      confirmed: true,
    });
    await strangersLock(app);
    const atCode = await signIn(app, PASSWORD, cookie);
    const { code } = knobs.delivered.findLast((d) => d.kind === "mfa-pincode") as { code: string };
    const done = await app.submit(
      atCode.body.wfs,
      { formData: { code, rememberDevice: false } },
      { cookie },
    );
    expectSignedIn(done, id);
    expect((await account()).locked).toBe(true);
  });

  it("a passkey as the second factor", async () => {
    const { app, id, cookie, account } = await boot();
    knobs.policy = { mode: "optional", availableTransports: ["passkey"] };
    const device = new Authenticator();
    await addPasskey(app, id, device);
    await strangersLock(app);
    const check = await signIn(app, PASSWORD, cookie);
    expect(formOf(check)).toBe("PasskeyCheckForm");
    expectSignedIn(await app.submit(check.body.wfs, answer(device, check), { cookie }), id);
    expect((await account()).locked).toBe(true);
  });

  it("a password that must be changed: the browser is known again after it", async () => {
    const { app, id, cookie } = await boot();
    await app.users.update(id, { password: { isInitial: true } } as never);
    await strangersLock(app);
    const atForm = await signIn(app, PASSWORD, cookie);
    const done = await app.submit(atForm.body.wfs, setPasswordInput, { cookie });
    expectSignedIn(done, id);
    const next = setPasswordInput.formData.newPassword;
    // The old cookie went with the old password, the new one came with this sign-in.
    expect(errorOf(await signIn(app, next, cookie))).toBe(LOCKED);
    expectSignedIn(await signIn(app, next, cookieOf(done)), id);
  });

  it("the set-up of a factor", async () => {
    const { app, id, cookie } = await boot();
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    await strangersLock(app);
    let at = await signIn(app, PASSWORD, cookie);
    for (let i = 0; i < 3 && !at.body.finished; i++) {
      const secret = at.body.inputRequired?.context?.public?.mfaEnroll?.secret as string;
      const formData = secret ? { code: generateTotpCode(secret), rememberDevice: false } : {};
      at = await app.submit(at.body.wfs, { formData }, { cookie });
    }
    expectSignedIn(at, id);
  });
});

// The user who lost the phone is the last one who should wait for a lock of strangers.
describe("a recovery code past the lock", { timeout: 30_000 }, () => {
  async function withCodes() {
    const lockout = { threshold: THRESHOLD, duration: DURATION };
    const all = await boot({ userConfig: { ...PASSKEYS, lockout, recoveryCodes: true } });
    const { app, id, cookie } = all;
    knobs.policy = { mode: "optional", availableTransports: ["totp"] };
    await app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
    const codes = await app.users.createRecoveryCodes(id);
    const send = (at: FlowResponse, code: string) =>
      app.submit(at.body.wfs, { formData: { code } }, { cookie });
    /** The password, then the form for a code. */
    const toForm = async () => {
      const at = await signIn(app, PASSWORD, cookie);
      const form = await app.submit(at.body.wfs, { action: "useRecoveryCode" }, { cookie });
      expect(formOf(form), JSON.stringify(form.body).slice(0, 300)).toBe("RecoveryCodeForm");
      return form;
    };
    return { ...all, codes, send, toForm };
  }

  it("works on a known browser, and the lock stays", async () => {
    const { app, id, account, codes, send, toForm } = await withCodes();
    await strangersLock(app);
    const before = await account();
    const wrong = await send(await toForm(), "0000-0000-0000-0000");
    expect(errorOf(wrong)).toBe(WRONG_CODE);
    expectSignedIn(await send(wrong, codes[0]), id);
    expect(await account()).toEqual({ ...before, lastLogin: Date.now() });
  });

  it("the account is locked while the browser is at the form for the code", async () => {
    const { app, id, codes, send, toForm } = await withCodes();
    const form = await toForm();
    await strangersLock(app);
    expectSignedIn(await send(form, codes[0]), id);
  });

  it("wrong ones count on the browser, together with codes of the app, up to its limit", async () => {
    const { app, cookie, account, codes, send } = await withCodes();
    await strangersLock(app);
    const before = await account();
    const typed = await send(await signIn(app, PASSWORD, cookie), "000000");
    expect(errorOf(typed)).toBe(WRONG_CODE);
    let at = await app.submit(typed.body.wfs, { action: "useRecoveryCode" }, { cookie });
    const outcomes: Array<string | undefined> = [];
    for (let i = 0; i < THRESHOLD; i++) {
      at = await send(at, "0000-0000-0000-0000");
      outcomes.push(errorOf(at));
    }
    expect(outcomes).toEqual([...Array(THRESHOLD - 1).fill(WRONG_CODE), LOCKED]);
    // The limit is reached: now also the right one is refused, and is not used up.
    expect(errorOf(await send(at, codes[0]))).toBe(LOCKED);
    expect(await account()).toEqual(before);
    expect((await app.users.findByHandle("ann"))!.recoveryCodes).toHaveLength(10);
  });

  it("the device is forgotten meanwhile: a stranger's attempt", async () => {
    const { app, id, codes, send, toForm } = await withCodes();
    await strangersLock(app);
    const form = await toForm();
    await app.users.revokeSeenDevices(id);
    expect(errorOf(await send(form, codes[0]))).toBe(LOCKED);
  });

  it("a lock set by hand while the browser is at the form stays closed", async () => {
    const { app, id, codes, send, toForm, account } = await withCodes();
    const form = await toForm();
    await app.users.lockAccount(id, "Unusual payments", DURATION);
    expect(errorOf(await send(form, codes[0]))).toBe(LOCKED);
    expect(await account()).toMatchObject({ locked: true, lockReason: "Unusual payments" });
    expect((await app.users.getUser(id)).recoveryCodes).toHaveLength(10);
  });

  it("a list that comes with a new factor is stored during the lock", async () => {
    const { app, id, cookie } = await withCodes();
    await app.users.removeMfaMethod(id, "totp");
    knobs.policy = { mode: "required", availableTransports: ["passkey"] };
    await strangersLock(app);
    const at = await signIn(app, PASSWORD, cookie);
    const list = await app.submit(at.body.wfs, answer(new Authenticator(), at), { cookie });
    expect(formOf(list), JSON.stringify(list.body).slice(0, 300)).toBe("SaveRecoveryCodesForm");
    expectSignedIn(await app.submit(list.body.wfs, CLICK, { cookie }), id);
    expect((await app.users.getUser(id)).recoveryCodes).toHaveLength(10);
  });
});

// A signed-in user enters the password again: the screens share the lock.
describe("the password again, of a signed-in user", { timeout: 30_000 }, () => {
  const NEXT = "Another123!";
  const screens = {
    "change password": {
      path: "/auth/change-password",
      wfid: "auth/change-password/flow",
      form: "ChangePasswordForm",
      wrong: INVALID,
      input: (password: string) => ({
        formData: { currentPassword: password, newPassword: NEXT, confirmPassword: NEXT },
      }),
    },
    "manage MFA": {
      path: "/auth/add-mfa",
      wfid: "auth/add-mfa/flow",
      form: "PasswordReauthForm",
      wrong: "Incorrect password",
      input: (password: string) => ({ formData: { password } }),
    },
  };

  describe.each(Object.entries(screens))("%s", (name, screen) => {
    /** `ann` is signed in; `enter` sends a password from the browser with `from`. */
    async function signedIn() {
      const all = await boot();
      const { app, id } = all;
      // An authenticator that is not offered: manage MFA asks for the password.
      await app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
      knobs.policy = { mode: "optional", availableTransports: ["email"] };
      const { accessToken } = await app.auth.issue(id, { ttl: 600_000 });
      const enter = async (password: string, from?: string) => {
        const headers = {
          authorization: `Bearer ${accessToken}`,
          ...(from !== undefined && { cookie: from }),
        };
        const at = await app.post(screen.path, { wfid: screen.wfid }, headers);
        expect(formOf(at), JSON.stringify(at.body).slice(0, 300)).toBe(screen.form);
        const body = { wfs: at.body.wfs, input: screen.input(password) };
        return app.post(screen.path, body, headers);
      };
      return { ...all, enter };
    }

    it("goes on in a known browser while strangers hold the lock, which stays", async () => {
      const { app, cookie, account, enter } = await signedIn();
      await strangersLock(app);
      const before = await account();
      const res = await enter(PASSWORD, cookie);
      expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBeLessThan(300);
      expect(formOf(res)).not.toBe(screen.form);
      expect(await account()).toEqual(before);
    });

    it.runIf(name === "manage MFA")("the whole set-up of a factor works then", async () => {
      const { app, id, cookie } = await boot();
      knobs.policy = { mode: "optional", availableTransports: ["passkey"] };
      const { accessToken } = await app.auth.issue(id, { ttl: 600_000 });
      await strangersLock(app);
      const headers = { authorization: `Bearer ${accessToken}`, cookie };
      const post = (body: object) => app.post(screen.path, body, headers);
      let at = await post({ wfid: screen.wfid });
      at = await post({ wfs: at.body.wfs, input: screen.input(PASSWORD) });
      at = await post({
        wfs: at.body.wfs,
        input: { formData: { operation: "add:passkey" } },
      });
      expect(formOf(at), JSON.stringify(at.body).slice(0, 300)).toBe("EnrollPasskeyForm");
      at = await post({ wfs: at.body.wfs, input: answer(new Authenticator(), at) });
      expect(at.body.data, JSON.stringify(at.body).slice(0, 300)).toMatchObject({ added: true });
      expect(await app.users.listPasskeys(id)).toHaveLength(1);
    });

    it("a stolen session in another browser meets the lock", async () => {
      const { app, bobs, enter } = await signedIn();
      await strangersLock(app);
      expect(errorOf(await enter(PASSWORD))).toBe(LOCKED);
      expect(errorOf(await enter(PASSWORD, bobs))).toBe(LOCKED);
    });

    it("wrong passwords count on the device, together with its sign-ins, up to the limit", async () => {
      const { app, cookie, account, enter } = await signedIn();
      await strangersLock(app);
      const before = await account();
      expect(errorOf(await signIn(app, "wrong-password", cookie))).toBe(INVALID);
      expect(await repeat(THRESHOLD - 1, () => enter("wrong-password", cookie))).toEqual(
        Array(THRESHOLD - 1).fill(screen.wrong),
      );
      expect(errorOf(await enter(PASSWORD, cookie))).toBe(LOCKED);
      expect(errorOf(await signIn(app, PASSWORD, cookie))).toBe(LOCKED);
      expect(await account()).toEqual(before);
    });

    // A changed password drops the device, so only the other screen can tell.
    it.runIf(name === "manage MFA")("the right one does not start that count over", async () => {
      const { cookie, account, enter } = await signedIn();
      await repeat(THRESHOLD - 1, () => enter("wrong-password", cookie));
      expect((await account()).failedLoginAttempts).toBe(0);
      await enter(PASSWORD, cookie);
      await enter("wrong-password", cookie);
      expect((await account()).failedLoginAttempts).toBe(1);
    });

    it("a lock set by hand stays closed", async () => {
      const { app, id, cookie, enter } = await signedIn();
      await app.users.lockAccount(id, "Unusual payments", DURATION);
      expect(errorOf(await enter(PASSWORD, cookie))).toBe(LOCKED);
    });

    it.each(["admin-only", "self-service"] as const)("so does one of %s", async (permanent) => {
      const { app, cookie, enter } = await signedIn();
      mode = permanent;
      await strangersLock(app);
      expect(errorOf(await enter(PASSWORD, cookie))).toBe(LOCKED);
    });
  });
});

// WHY: the option does nothing without a secret for the cookies, and nobody saw it.
describe("passLockout without deviceTrust.secret", () => {
  const start = async (passLockout: boolean, secret?: string) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = await prepareFlowApp({
      userConfig: secret === undefined ? {} : { deviceTrust: { secret } },
      workflowOpts: { deviceRecognition: { passLockout } },
    });
    return { app, warnings: () => warn.mock.calls.filter(([t]) => `${t}`.includes("passLockout")) };
  };

  it("is warned once, at the start", async () => {
    const { app, warnings } = await start(true);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0][0]).toMatch(/^\[aooth\] .*deviceTrust: \{ secret \}/);
    await app.start("auth/login/flow");
    await app.start("auth/login/flow");
    expect(warnings()).toHaveLength(1);
  });

  it("no warning with the secret, or without the option", async () => {
    expect((await start(true, "test-device-trust-secret")).warnings()).toEqual([]);
    expect((await start(false)).warnings()).toEqual([]);
  });
});
