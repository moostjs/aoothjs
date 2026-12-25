import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { UserAuthError } from "./errors";
import { generateTotpCode, generateTotpSecret } from "./mfa/totp";
import { UserStoreMemory } from "./store/memory";
import type { UserCredentials } from "./types";
import { UserService } from "./user-service";

const FAST_SCRYPT = { scryptN: 1024, scryptR: 1, scryptP: 1, keyLength: 32 };
const PASSWORD = "Password123!";
const THRESHOLD = 10;

/** Counts the settled outcomes: `OK`, or the error's type. */
async function tally(attempts: Array<Promise<unknown>>): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const result of await Promise.allSettled(attempts)) {
    const key =
      result.status === "fulfilled"
        ? "OK"
        : result.reason instanceof UserAuthError
          ? result.reason.type
          : String(result.reason);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

const wrongPasswords = (n: number) => Array.from({ length: n }, (_, i) => `wrong-${i}`);

describe("parallel sign-in attempts and the lockout", () => {
  let now: number;
  let svc: UserService;
  let id: string;
  let checked: number;

  function boot(lockout: { threshold?: number; duration?: number } | undefined) {
    const service = new UserService(new UserStoreMemory(), {
      password: FAST_SCRYPT,
      clock: () => now,
      ...(lockout && { lockout }),
    });
    const hasher = service.getPasswordHasher();
    const verify = hasher.verify.bind(hasher);
    const own = new Set<string>();
    hasher.verify = async (password, hash) => {
      if (own.has(hash)) checked++;
      return verify(password, hash);
    };
    return { service, own };
  }

  beforeEach(async () => {
    now = 1_000_000_000;
    checked = 0;
    const { service, own } = boot({ threshold: THRESHOLD, duration: 60_000 });
    svc = service;
    const user = await svc.createUser("alice", PASSWORD);
    own.add(user.password.hash);
    await svc.activateAccount(user.id);
    id = user.id;
  });

  // WHY: the count was read before the (slow) password check and written after
  // it, so a burst checked every guess and never tripped the lock.
  it("at most `threshold` of any burst of passwords are checked, and the account locks", async () => {
    const outcomes = await tally(
      [...wrongPasswords(199), PASSWORD].map((password) => svc.login("alice", password)),
    );
    expect(outcomes).toEqual({ INVALID_CREDENTIALS: THRESHOLD, LOCKED: 200 - THRESHOLD });
    expect(checked).toBe(THRESHOLD);
    expect((await svc.getUser(id)).account).toMatchObject({
      locked: true,
      failedLoginAttempts: THRESHOLD,
      lockEnds: now + 60_000,
    });
  });

  it("the right password among the last allowed attempts leaves no lock and is not counted", async () => {
    const outcomes = await tally(
      [...wrongPasswords(THRESHOLD - 1), PASSWORD].map((password) =>
        svc.login("alice", password, undefined, { recordLogin: false }),
      ),
    );
    expect(outcomes).toEqual({ INVALID_CREDENTIALS: THRESHOLD - 1, OK: 1 });
    expect((await svc.getUser(id)).account).toMatchObject({
      locked: false,
      lockReason: "",
      lockEnds: 0,
      failedLoginAttempts: THRESHOLD - 1,
    });
  });

  it("the right password on the last allowed attempt, also under a permanent lockout", async () => {
    for (const password of wrongPasswords(THRESHOLD - 1)) {
      await expect(svc.login("alice", password)).rejects.toMatchObject({
        type: "INVALID_CREDENTIALS",
      });
    }
    await svc.login("alice", PASSWORD, { duration: 0 });
    expect((await svc.getUser(id)).account).toMatchObject({
      locked: false,
      failedLoginAttempts: 0,
    });
  });

  // WHY: the count can be at the threshold without a lock (lockout was off, or
  // the threshold was higher): the right password's own attempt locks then.
  for (const duration of [60_000, 0]) {
    it(`the right password never leaves the lock its own attempt set (${duration ? "timed" : "permanent"})`, async () => {
      for (const password of wrongPasswords(THRESHOLD + 2)) {
        await svc.login("alice", password, { threshold: 0 }).catch(() => {});
      }
      await svc.login("alice", PASSWORD, { duration }, { recordLogin: false });
      expect((await svc.getUser(id)).account).toMatchObject({
        locked: false,
        lockEnds: 0,
        failedLoginAttempts: THRESHOLD + 2,
      });
      // A wrong one still locks at once.
      await svc.login("alice", "wrong", { duration }).catch(() => {});
      expect((await svc.getUser(id)).account.locked).toBe(true);
    });
  }

  it("many right passwords at once all pass while they fit under the threshold", async () => {
    const outcomes = await tally(
      Array.from({ length: THRESHOLD - 1 }, () =>
        svc.login("alice", PASSWORD, undefined, { recordLogin: false }),
      ),
    );
    expect(outcomes).toEqual({ OK: THRESHOLD - 1 });
    expect((await svc.getUser(id)).account).toMatchObject({
      locked: false,
      failedLoginAttempts: 0,
    });
  });

  it("giving an attempt back never lifts a lock an admin set meanwhile", async () => {
    const hasher = svc.getPasswordHasher();
    const verify = hasher.verify.bind(hasher);
    hasher.verify = async (password, hash) => {
      await svc.lockAccount(id, "admin");
      return verify(password, hash);
    };
    await svc.login("alice", PASSWORD, undefined, { recordLogin: false });
    expect((await svc.getUser(id)).account).toMatchObject({ locked: true, lockReason: "admin" });
  });

  describe("an account locked with `lockAccount()`", () => {
    const checks = () => [
      (password: string) => svc.login("alice", password),
      (password: string) => svc.reauthenticate(id, password),
      (password: string) => svc.changePassword(id, password, "Another-Pass-1"),
    ];

    // WHY: whoever does not know the password must not learn of the lock.
    it("tells the lock only to the right password", async () => {
      await svc.lockAccount(id, "admin", 90_000);
      const lockEnds = now + 90_000;
      for (const check of checks()) {
        await expect(check("wrong")).rejects.toMatchObject({
          type: "INVALID_CREDENTIALS",
          details: undefined,
        });
        await expect(check(PASSWORD)).rejects.toMatchObject({
          type: "LOCKED",
          details: { reason: "admin", lockEnds },
        });
        await svc.lockAccount(id, "admin", 90_000);
      }
      expect((await svc.getUser(id)).account).toMatchObject({
        locked: true,
        failedLoginAttempts: 0,
      });
    });

    // WHY: the two answers differ, so without a limit they would let a stranger
    // search for the password of a locked account.
    it("checks at most `threshold` passwords, and the lock stays as it was set", async () => {
      await svc.lockAccount(id, "admin");
      const verify = vi.spyOn(svc.getPasswordHasher(), "verify");
      const outcomes = await tally(
        wrongPasswords(THRESHOLD * 3).map((password) => svc.login("alice", password)),
      );
      expect(outcomes).toEqual({ INVALID_CREDENTIALS: THRESHOLD * 3 });
      expect(checked).toBe(THRESHOLD);
      // The others cost a hash too.
      expect(verify).toHaveBeenCalledTimes(THRESHOLD * 3);
      await expect(svc.login("alice", PASSWORD)).rejects.toMatchObject({
        type: "INVALID_CREDENTIALS",
      });
      const { account } = await svc.getUser(id);
      expect(svc.getLockStatus(account)).toEqual({
        locked: true,
        expired: false,
        byAttempts: false,
        reason: "admin",
        lockEnds: 0,
      });
      await svc.unlockAccount(id);
      await svc.login("alice", PASSWORD);
    });

    it("the count starts over with the lock, so its owner reads of it", async () => {
      for (const password of wrongPasswords(THRESHOLD)) {
        await svc.login("alice", password).catch(() => {});
      }
      await svc.lockAccount(id, "admin");
      await expect(svc.login("alice", PASSWORD)).rejects.toMatchObject({ type: "LOCKED" });
    });

    it("a lock that has ended counts for nothing", async () => {
      await svc.lockAccount(id, "admin", 1000);
      await svc.login("alice", "wrong").catch(() => {});
      now += 1001;
      await svc.login("alice", PASSWORD);
      expect((await svc.getUser(id)).account).toMatchObject({ locked: false });
    });

    it("with locks by attempts turned off it is told to the right password only, too", async () => {
      await svc.lockAccount(id, "admin");
      const off = { threshold: 0 };
      await expect(svc.login("alice", "wrong", off)).rejects.toMatchObject({
        type: "INVALID_CREDENTIALS",
      });
      await expect(svc.login("alice", PASSWORD, off)).rejects.toMatchObject({ type: "LOCKED" });
    });

    it("an inactive account stays INACTIVE for every password", async () => {
      await svc.lockAccount(id, "admin");
      await svc.deactivateAccount(id);
      await expect(svc.login("alice", "wrong")).rejects.toMatchObject({ type: "INACTIVE" });
    });
  });

  it("at most `threshold` of any burst of TOTP codes are checked, sharing the password's count", async () => {
    const secret = generateTotpSecret();
    await svc.addMfaMethod(id, { name: "totp", value: secret, confirmed: true });
    const clock = () => now;
    const right = generateTotpCode(secret, { clock });
    const wrong = Array.from({ length: 200 }, (_, i) => String(i).padStart(6, "0")).filter(
      (code) => code !== right,
    );
    // Two failed passwords already count.
    for (const password of wrongPasswords(2)) {
      await expect(svc.login("alice", password)).rejects.toBeInstanceOf(UserAuthError);
    }
    const outcomes = await tally(
      [...wrong, right].map((code) => svc.verifyMfa(id, code, { clock, window: 0 })),
    );
    expect(outcomes.OK).toBeUndefined();
    expect(outcomes.MFA_INVALID).toBe(THRESHOLD - 2);
    expect((await svc.getUser(id)).account.locked).toBe(true);
  });

  it("the right TOTP code on the last allowed attempt leaves no lock and starts the count over", async () => {
    const secret = generateTotpSecret();
    await svc.addMfaMethod(id, { name: "totp", value: secret, confirmed: true });
    const clock = () => now;
    for (const password of wrongPasswords(THRESHOLD - 1)) {
      await expect(svc.login("alice", password)).rejects.toBeInstanceOf(UserAuthError);
    }
    await svc.verifyMfa(id, generateTotpCode(secret, { clock }), { clock });
    expect((await svc.getUser(id)).account).toMatchObject({
      locked: false,
      lockReason: "",
      failedLoginAttempts: 0,
    });
  });

  it("with lockout off a right password writes nothing ahead and every guess is checked", async () => {
    const { service } = boot({ threshold: 0 });
    const user = await service.createUser("bob", PASSWORD);
    await service.activateAccount(user.id);
    const outcomes = await tally(
      [...wrongPasswords(30), PASSWORD].map((password) =>
        service.login("bob", password, undefined, { recordLogin: false }),
      ),
    );
    expect(outcomes).toEqual({ INVALID_CREDENTIALS: 30, OK: 1 });
    expect((await service.getUser(user.id)).account).toMatchObject({
      locked: false,
      failedLoginAttempts: 30,
    });
  });
});

describe("concurrent writes to the arrays of a user row", () => {
  let svc: UserService;
  let id: string;

  beforeEach(async () => {
    svc = new UserService(new UserStoreMemory(), {
      password: FAST_SCRYPT,
      deviceTrust: { secret: "s".repeat(32) },
    });
    id = (await svc.createUser("alice", PASSWORD)).id;
    await svc.addMfaMethod(id, { name: "sms", value: "+15551234567", confirmed: true });
  });

  const names = async () => (await svc.getUser(id)).mfa.methods.map((m) => m.name);
  const email = { name: "email", value: "alice@x.test", confirmed: true };

  it("removeMfaMethod keeps a method enrolled meanwhile", async () => {
    await Promise.all([svc.removeMfaMethod(id, "sms"), svc.addMfaMethod(id, email)]);
    expect(await names()).toEqual(["email"]);
  });

  it("removeMfaMethod clears the default it removes, read with the same row", async () => {
    await svc.setDefaultMfaMethod(id, "sms");
    await svc.removeMfaMethod(id, "sms");
    expect((await svc.getUser(id)).mfa).toMatchObject({ methods: [], defaultMethod: "" });
  });

  it("removeMfaMethod with `unless` keeps the last method under parallel removals", async () => {
    await svc.addMfaMethod(id, email);
    const last = (user: UserCredentials) => user.mfa.methods.length <= 1;
    await Promise.all([
      svc.removeMfaMethod(id, "sms", last),
      svc.removeMfaMethod(id, "email", last),
    ]);
    expect(await names()).toHaveLength(1);
  });

  it("setDefaultMfaMethod never points at a method removed meanwhile", async () => {
    await svc.addMfaMethod(id, email);
    const [, picked] = await Promise.allSettled([
      svc.removeMfaMethod(id, "sms"),
      svc.setDefaultMfaMethod(id, "sms"),
    ]);
    expect(picked).toMatchObject({ status: "rejected", reason: { type: "MFA_NOT_CONFIGURED" } });
    expect((await svc.getUser(id)).mfa.defaultMethod).toBe("");
  });

  it("revokeTrustedDevice keeps a device remembered meanwhile; an unknown user is a no-op", async () => {
    const old = svc.issueTrustedDevice(id, { ttlMs: 60_000 });
    const fresh = svc.issueTrustedDevice(id, { ttlMs: 60_000 });
    await svc.addTrustedDevice(id, old);
    await Promise.all([svc.addTrustedDevice(id, fresh), svc.revokeTrustedDevice(id, old.token)]);
    expect((await svc.listTrustedDevices(id)).map((d) => d.token)).toEqual([fresh.token]);
    await expect(svc.revokeTrustedDevice("nobody", fresh.token)).resolves.toBeUndefined();
  });

  it("addTrustedDevice drops the expired records", async () => {
    for (let i = 0; i < 5; i++) {
      await svc.addTrustedDevice(id, svc.issueTrustedDevice(id, { ttlMs: -1 }));
    }
    const live = svc.issueTrustedDevice(id, { ttlMs: 60_000 });
    await svc.addTrustedDevice(id, live);
    expect((await svc.listTrustedDevices(id)).map((d) => d.token)).toEqual([live.token]);
  });
});

describe("storedHandle", () => {
  it("returns the stored handle the typed value names, ignoring case and outer space only", async () => {
    const svc = new UserService<{ email?: string }>(new UserStoreMemory());
    const user = await svc.createUser("Ana", undefined, { email: "Ana@Example.com" });
    expect(svc.storedHandle(user, " ana@example.COM ")).toBe("Ana@Example.com");
    expect(svc.storedHandle(user, "ANA")).toBe("Ana");
    // WHY: a loose database collation finds the row for these too — they are
    // other people's addresses.
    for (const other of ["ana@éxample.com", "ana@examplé.com", "aná", "", user.id]) {
      expect(svc.storedHandle(user, other), other).toBeUndefined();
    }
  });
});

describe("account.pendingSignup", () => {
  it.each(["activateAccount", "deactivateAccount"] as const)("%s clears it", async (method) => {
    const svc = new UserService(new UserStoreMemory());
    const { id } = await svc.createUser("new@x.test");
    await svc.update(id, { account: { pendingSignup: true } } as never);
    await svc[method](id);
    expect((await svc.getUser(id)).account).not.toHaveProperty("pendingSignup");
  });

  it("activateAccount and deactivateAccount answer NOT_FOUND for an unknown user", async () => {
    const svc = new UserService(new UserStoreMemory());
    await expect(svc.activateAccount("nobody")).rejects.toMatchObject({ type: "NOT_FOUND" });
    await expect(svc.deactivateAccount("nobody")).rejects.toMatchObject({ type: "NOT_FOUND" });
  });
});

// WHY: a caller that bounds the attempts of a known browser itself lets it past
// the lock that strangers caused; nothing else may open with it.
describe("a sign-in whose attempts are counted elsewhere", () => {
  const ELSEWHERE = { countedElsewhere: true };
  const secret = generateTotpSecret();
  let now: number;
  let svc: UserService;
  let id: string;

  beforeEach(async () => {
    now = 1_000_000_000;
    svc = new UserService(new UserStoreMemory(), {
      password: FAST_SCRYPT,
      clock: () => now,
      lockout: { threshold: 3, duration: 60_000 },
      recoveryCodes: true,
    });
    id = (
      await svc.createUser("alice", PASSWORD, {
        mfa: { methods: [{ name: "totp", value: secret, confirmed: true }] },
      })
    ).id;
    await svc.activateAccount(id);
  });

  const account = async () => (await svc.getUser(id)).account;
  const lockByFailures = () => tally(wrongPasswords(3).map((p) => svc.login("alice", p)));
  const code = () => generateTotpCode(secret, { clock: () => now });

  it("passes the lock, and changes neither the lock nor the count", async () => {
    await lockByFailures();
    const before = await account();
    expect(before.locked).toBe(true);
    await expect(svc.login("alice", "wrong", ELSEWHERE)).rejects.toMatchObject({
      type: "INVALID_CREDENTIALS",
    });
    await svc.login("alice", PASSWORD, ELSEWHERE, { recordLogin: false });
    await expect(svc.verifyMfa(id, "000000", undefined, ELSEWHERE)).rejects.toMatchObject({
      type: "MFA_INVALID",
    });
    await svc.verifyMfa(id, code(), undefined, ELSEWHERE);
    await svc.assertCanSignIn(id, undefined, ELSEWHERE);
    expect(await account()).toEqual(before);
    // The sign-in that stamps itself leaves them alone too.
    await svc.login("alice", PASSWORD, ELSEWHERE);
    expect(await account()).toEqual({ ...before, lastLogin: now });
    await expect(svc.login("alice", PASSWORD)).rejects.toMatchObject({ type: "LOCKED" });
  });

  it("counts nothing on an account that is not locked, and does not start its count over", async () => {
    await tally([svc.login("alice", "wrong")]);
    await tally(wrongPasswords(5).map((p) => svc.login("alice", p, ELSEWHERE)));
    await svc.login("alice", PASSWORD, ELSEWHERE);
    await svc.verifyMfa(id, code(), undefined, ELSEWHERE);
    expect(await account()).toMatchObject({ locked: false, failedLoginAttempts: 1 });
  });

  it("a recovery code does the same", async () => {
    const [one, two] = await svc.createRecoveryCodes(id);
    await tally([svc.login("alice", "wrong")]);
    await expect(svc.verifyRecoveryCode(id, "0000", ELSEWHERE)).rejects.toMatchObject({
      type: "MFA_INVALID",
    });
    expect(await svc.verifyRecoveryCode(id, one, ELSEWHERE)).toBe(9);
    expect(await account()).toMatchObject({ locked: false, failedLoginAttempts: 1 });

    await lockByFailures();
    const before = await account();
    expect(before.locked).toBe(true);
    await expect(svc.verifyRecoveryCode(id, "0000", ELSEWHERE)).rejects.toMatchObject({
      type: "MFA_INVALID",
    });
    await expect(svc.verifyRecoveryCode(id, two)).rejects.toMatchObject({ type: "LOCKED" });
    expect(await svc.verifyRecoveryCode(id, two, ELSEWHERE)).toBe(8);
    expect(await account()).toEqual(before);
  });

  it("no passage through a lock by hand, one without an end, or an inactive account", async () => {
    const [recovery] = await svc.createRecoveryCodes(id);
    const refused = async (type: string, password = type) => {
      await expect(svc.login("alice", PASSWORD, ELSEWHERE)).rejects.toMatchObject({
        type: password,
      });
      await expect(svc.verifyMfa(id, code(), undefined, ELSEWHERE)).rejects.toMatchObject({ type });
      await expect(svc.verifyRecoveryCode(id, recovery, ELSEWHERE)).rejects.toMatchObject({ type });
      await expect(svc.assertCanSignIn(id, undefined, ELSEWHERE)).rejects.toMatchObject({ type });
    };
    await svc.lockAccount(id, "Unusual payments", 60_000);
    await refused("LOCKED");
    // The guesses during a lock by hand stay limited by the account.
    await tally(wrongPasswords(3).map((p) => svc.login("alice", p, ELSEWHERE)));
    await refused("LOCKED", "INVALID_CREDENTIALS");
    await svc.unlockAccount(id);
    await tally(wrongPasswords(3).map((p) => svc.login("alice", p, { duration: 0 })));
    expect(await account()).toMatchObject({ locked: true, lockEnds: 0 });
    await refused("LOCKED");
    await svc.unlockAccount(id);
    await svc.deactivateAccount(id);
    await refused("INACTIVE");
  });
});
