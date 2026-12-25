import { describe, expect, it, beforeEach, vi } from "vite-plus/test";
import { UserAuthError } from "./errors";
import { generateTotpCode, generateTotpSecret } from "./mfa/totp";
import { ppHasMinLength, ppHasUpperCase } from "./password/policies";
import { UserService } from "./user-service";
import { UserStoreMemory } from "./store/memory";

// Low-cost scrypt for fast tests
const FAST_SCRYPT = { scryptN: 1024, scryptR: 1, scryptP: 1, keyLength: 32 };

async function createActiveUser(svc: UserService, username: string, password?: string) {
  const user = await svc.createUser(username, password);
  await svc.activateAccount(user.id);
  return user;
}

/** `n` failed sign-ins of `handle`, each answered with an error. */
async function failLogins(service: UserService, handle: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await expect(service.login(handle, "wrong")).rejects.toBeInstanceOf(UserAuthError);
  }
}

describe("UserService", () => {
  let store: UserStoreMemory;
  let svc: UserService;
  let now: number;

  beforeEach(() => {
    now = 1000000;
    store = new UserStoreMemory();
    svc = new UserService(store, {
      password: { ...FAST_SCRYPT },
      clock: () => now,
    });
  });

  describe("assertCanSignIn", () => {
    // WHY: a magic-link sign-in skips the password, so the account checks
    // login() runs before it must still apply — or a link bypasses lockout /
    // deactivation / a pending invitation.
    it("returns an active, unlocked account", async () => {
      const user = await createActiveUser(svc, "alice", "Password1");
      expect((await svc.assertCanSignIn(user.id)).id).toBe(user.id);
    });

    it("refuses unknown, inactive (incl. pending invite) and locked accounts", async () => {
      await expect(svc.assertCanSignIn("nope")).rejects.toMatchObject({ type: "NOT_FOUND" });
      const pending = await svc.createUser("bob");
      await expect(svc.assertCanSignIn(pending.id)).rejects.toMatchObject({ type: "INACTIVE" });
      const locked = await createActiveUser(svc, "carol", "Password1");
      await svc.lockAccount(locked.id, "admin", 60_000);
      await expect(svc.assertCanSignIn(locked.id)).rejects.toMatchObject({ type: "LOCKED" });
    });

    it("lifts an expired lock like login does", async () => {
      const user = await createActiveUser(svc, "dave", "Password1");
      await svc.lockAccount(user.id, "admin", 1000);
      now += 2000;
      expect((await svc.assertCanSignIn(user.id)).account.locked).toBe(false);
      expect((await svc.getUser(user.id)).account.locked).toBe(false);
    });

    it("with a fresh row it runs the same checks without reading the row again", async () => {
      // WHY: a caller that runs another check on one fresh read first (the
      // login's password-unchanged check) passes that row as `fresh` and must
      // get the same INACTIVE / LOCKED outcomes and lapsed-lock lift without a
      // second read — through `assertCanSignIn` itself, so an app's override of
      // it is still the one consulted.
      const findById = vi.spyOn(store, "findById");
      const pending = await svc.createUser("bob");
      const locked = await createActiveUser(svc, "carol", "Password1");
      await svc.lockAccount(locked.id, "admin", 60_000);
      const lapsed = await createActiveUser(svc, "dave", "Password1");
      await svc.lockAccount(lapsed.id, "admin", 1000);
      const rows = {
        pending: await svc.getUser(pending.id),
        locked: await svc.getUser(locked.id),
        lapsed: await svc.getUser(lapsed.id),
      };
      now += 2000;
      findById.mockClear();
      await expect(svc.assertCanSignIn(pending.id, rows.pending)).rejects.toMatchObject({
        type: "INACTIVE",
      });
      await expect(svc.assertCanSignIn(locked.id, rows.locked)).rejects.toMatchObject({
        type: "LOCKED",
      });
      expect(findById).not.toHaveBeenCalled();
      // A row of another account is never judged in its place: read instead.
      await expect(svc.assertCanSignIn(locked.id, rows.pending)).rejects.toMatchObject({
        type: "LOCKED",
      });
      expect(findById).toHaveBeenCalledTimes(1);
      // The lift is a compare-and-set write (it re-reads under CAS), as before.
      expect((await svc.assertCanSignIn(lapsed.id, rows.lapsed)).account.locked).toBe(false);
      expect((await svc.getUser(lapsed.id)).account.locked).toBe(false);
    });
  });

  // WHY: an empty field of an import or a seed (`createUser(name, row.password)`)
  // must not make an account everybody can enter.
  // WHY: a password often comes straight from a JSON body. As text an object is
  // "[object Object]", so a stored one would open the account to that text.
  describe("a password that is no text", () => {
    for (const value of [{}, ["Password1"], 12345678, true] as unknown as string[]) {
      it(`is not stored and never matches: ${JSON.stringify(value)}`, async () => {
        const refused = { type: "POLICY_VIOLATION" };
        await expect(svc.createUser("bob", value)).rejects.toMatchObject(refused);
        const { id } = await createActiveUser(svc, "alice", "Password1");
        await expect(svc.setPassword(id, value)).rejects.toMatchObject(refused);
        await expect(svc.changePassword(id, "Password1", value)).rejects.toMatchObject(refused);

        const { id: carol } = await createActiveUser(svc, "carol", String(value));
        const wrong = { type: "INVALID_CREDENTIALS" };
        await expect(svc.login("carol", value)).rejects.toMatchObject(wrong);
        await expect(svc.reauthenticate(carol, value)).rejects.toMatchObject(wrong);
        expect(await svc.verifyPassword(carol, value)).toBe(false);
        await expect(svc.login("carol", String(value))).resolves.toBeDefined();
      });
    }
  });

  describe("an empty password", () => {
    const refused = { type: "POLICY_VIOLATION", code: "AOOTH_USER_POLICY_VIOLATION" };

    it("is refused by createUser, nothing is stored; without one an account is made as before", async () => {
      await expect(svc.createUser("alice", "")).rejects.toMatchObject(refused);
      expect(await svc.findByHandle("alice")).toBeNull();
      const invited = await svc.createUser("alice");
      expect(invited.password.isInitial).toBe(true);
    });

    it("is refused as a new password, without policies too", async () => {
      const { id } = await createActiveUser(svc, "alice", "Password1");
      await expect(svc.setPassword(id, "")).rejects.toMatchObject(refused);
      await expect(svc.changePassword(id, "Password1", "")).rejects.toMatchObject(refused);
      expect((await svc.login("alice", "Password1")).user.id).toBe(id);
    });

    it("never signs in, not even to an account stored with one", async () => {
      const { id } = await createActiveUser(svc, "alice", "Password1");
      const hash = await svc.getPasswordHasher().hash("");
      await store.update(id, { set: { password: { hash } } });
      const wrong = { type: "INVALID_CREDENTIALS" };
      await expect(svc.login("alice", "")).rejects.toMatchObject(wrong);
      await expect(svc.reauthenticate(id, "")).rejects.toMatchObject(wrong);
      expect(await svc.verifyPassword(id, "")).toBe(false);
      // It counts like any wrong password, and the account can get a new one.
      expect((await svc.getUser(id)).account.failedLoginAttempts).toBe(2);
      await svc.setPassword(id, "Password2");
      expect((await svc.login("alice", "Password2")).user.id).toBe(id);
    });
  });

  describe("createUser", () => {
    it("should create a user with a system-generated password", async () => {
      const user = await svc.createUser("alice");
      expect(user.username).toBe("alice");
      expect(user.password.hash).toMatch(/^\$scrypt\$/);
      expect(user.password.isInitial).toBe(true);
      expect(user.account.active).toBe(false);
      expect(user.mfa.methods).toEqual([]);
    });

    it("should create a user with a provided password", async () => {
      const user = await svc.createUser("alice", "MyPassword1!");
      expect(user.password.isInitial).toBe(false);
      expect(await svc.verifyPassword(user.id, "MyPassword1!")).toBe(true);
    });

    it("should throw ALREADY_EXISTS for duplicate", async () => {
      await svc.createUser("alice");
      try {
        await svc.createUser("alice");
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(UserAuthError);
        expect((e as UserAuthError).type).toBe("ALREADY_EXISTS");
      }
    });

    it("should merge extras into the created user", async () => {
      interface CustomUser {
        tenantId?: string;
        roles?: string[];
      }
      const customStore = new UserStoreMemory<CustomUser>();
      const customSvc = new UserService<CustomUser>(customStore, {
        password: { ...FAST_SCRYPT },
        clock: () => now,
      });
      const user = await customSvc.createUser("alice", "pass123", {
        tenantId: "acme",
        roles: ["admin"],
      });
      expect(user.tenantId).toBe("acme");
      expect(user.roles).toEqual(["admin"]);
      // Base shape is preserved (extras merge AFTER base, but don't clobber
      // unrelated fields).
      expect(user.username).toBe("alice");
      expect(user.account.active).toBe(false);
    });

    it("extras can override base UserCredentials fields", async () => {
      // `id` is the canonical case — consumers' DB schemas often replace the
      // empty-string default with a UUID/ID generator.
      const user = await svc.createUser("alice", "pass123", {
        // biome-ignore lint/suspicious/noExplicitAny: cross-extending base shape in test
        id: "user-123",
      });
      expect(user.id).toBe("user-123");
    });

    // `createUser` now mints a stable surrogate `id` (a server-managed UUID,
    // also the token subject) and stamps it onto the record handed to the
    // store, so callers can `auth.issue(user.id)` without a re-read. The
    // contract being verified: `createUser` DOES put a non-empty `id` on the
    // record when the caller does not supply one.
    it("mints a non-empty `id` on the record passed to store.create when no id is supplied", async () => {
      let received: Record<string, unknown> | undefined;
      const recordingStore = new UserStoreMemory();
      const originalCreate = recordingStore.create.bind(recordingStore);
      recordingStore.create = async (data) => {
        received = data as unknown as Record<string, unknown>;
        return originalCreate(data);
      };
      const recSvc = new UserService(recordingStore, {
        password: { ...FAST_SCRYPT },
        clock: () => now,
      });
      const user = await recSvc.createUser("alice", "pass123");
      expect(received).toBeDefined();
      expect("id" in (received as object)).toBe(true);
      expect(typeof received!.id).toBe("string");
      expect((received!.id as string).length).toBeGreaterThan(0);
      // The minted id is the one returned on the record.
      expect(received!.id).toBe(user.id);
    });

    it("DOES include caller-supplied `id` on the record passed to store.create", async () => {
      let received: Record<string, unknown> | undefined;
      const recordingStore = new UserStoreMemory<{ id?: string }>();
      const originalCreate = recordingStore.create.bind(recordingStore);
      recordingStore.create = async (data) => {
        received = data as unknown as Record<string, unknown>;
        return originalCreate(data);
      };
      const recSvc = new UserService<{ id?: string }>(recordingStore, {
        password: { ...FAST_SCRYPT },
        clock: () => now,
      });
      await recSvc.createUser("alice", "pass123", { id: "explicit-id" });
      expect(received).toBeDefined();
      expect("id" in (received as object)).toBe(true);
      expect(received!.id).toBe("explicit-id");
    });
  });

  describe("getUser", () => {
    it("should return user data", async () => {
      const created = await svc.createUser("alice");
      const user = await svc.getUser(created.id);
      expect(user.username).toBe("alice");
    });

    it("should throw NOT_FOUND for unknown user", async () => {
      try {
        await svc.getUser("unknown");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("NOT_FOUND");
      }
    });
  });

  describe("login", () => {
    it("should throw INACTIVE for inactive account", async () => {
      await svc.createUser("alice", "pass123");
      try {
        await svc.login("alice", "pass123");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("INACTIVE");
      }
    });

    it("should succeed with correct password", async () => {
      await createActiveUser(svc, "alice", "pass123");
      const result = await svc.login("alice", "pass123");
      expect(result.user.username).toBe("alice");
      expect(result.user.account.lastLogin).toBe(now);
      expect(result.mfaRequired).toBe(false);
    });

    it("reports firstLogin from the row as it was before the stamp", async () => {
      // WHY: `login` stamps `lastLogin` itself, so a caller reading the row
      // afterwards can never tell a first sign-in; `firstLogin` carries the
      // fact from the read `login` already made (no extra read or write).
      await createActiveUser(svc, "alice", "pass123");
      const first = await svc.login("alice", "pass123");
      expect(first.firstLogin).toBe(true);
      expect(first.user.account.lastLogin).toBe(now);
      now += 1000;
      expect((await svc.login("alice", "pass123")).firstLogin).toBe(false);
      // A sign-in recorded another way (auto-login, federated) counts too.
      const bob = await createActiveUser(svc, "bob", "pass123");
      await svc.recordLogin(bob.id);
      expect((await svc.login("bob", "pass123")).firstLogin).toBe(false);
    });

    it("recordLogin: false verifies without stamping; the caller stamps when the sign-in completes", async () => {
      // WHY: a sign-in that continues past the password (MFA, a forced password
      // change …) must not record a login it may never complete — the workflow
      // verifies this way and stamps in its `record-login` funnel.
      const user = await createActiveUser(svc, "alice", "pass123");
      await failLogins(svc, "alice", 2);
      const verified = await svc.login("alice", "pass123", undefined, { recordLogin: false });
      expect(verified).toMatchObject({ firstLogin: true, mfaRequired: false });
      expect((await svc.getUser(user.id)).account).toMatchObject({
        lastLogin: 0,
        failedLoginAttempts: 2,
      });
      // Abandoned: the next attempt is still the first login.
      const again = await svc.login("alice", "pass123", undefined, { recordLogin: false });
      expect(again.firstLogin).toBe(true);
      await svc.recordLogin(user.id);
      expect((await svc.getUser(user.id)).account).toMatchObject({
        lastLogin: now,
        failedLoginAttempts: 0,
      });
    });

    it("should throw INVALID_CREDENTIALS for wrong password", async () => {
      await createActiveUser(svc, "alice", "pass123");
      try {
        await svc.login("alice", "wrong");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("INVALID_CREDENTIALS");
      }
    });

    it("should throw NOT_FOUND for unknown user", async () => {
      try {
        await svc.login("unknown", "pass");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("NOT_FOUND");
      }
    });

    it("S5: every early-exit path (unknown / inactive / locked) still runs one password hash", async () => {
      const locked = new UserService(new UserStoreMemory(), {
        password: { ...FAST_SCRYPT },
        clock: () => now,
        lockout: { threshold: 1, duration: 60_000 },
      });
      await locked.createUser("inactive", "pass123");
      await createActiveUser(locked, "lockme", "pass123");
      await expect(locked.login("lockme", "wrong")).rejects.toThrow();
      const hasher = locked.getPasswordHasher();
      let verifies = 0;
      const verify = hasher.verify.bind(hasher);
      hasher.verify = (pw, hash) => {
        verifies++;
        return verify(pw, hash);
      };
      for (const [handle, type] of [
        ["nobody", "NOT_FOUND"],
        ["inactive", "INACTIVE"],
        ["lockme", "LOCKED"],
      ] as const) {
        verifies = 0;
        await expect(locked.login(handle, "pass123")).rejects.toMatchObject({ type });
        expect(verifies, handle).toBe(1);
      }
    });

    it("a failed dummy-hash mint is not memoised — the next early exit retries it", async () => {
      const hasher = svc.getPasswordHasher();
      const hash = hasher.hash.bind(hasher);
      let calls = 0;
      hasher.hash = (pw) => (++calls === 1 ? Promise.reject(new Error("boom")) : hash(pw));
      await expect(svc.login("nobody", "x")).rejects.toThrow("boom");
      await expect(svc.login("nobody", "x")).rejects.toMatchObject({ type: "NOT_FOUND" });
      expect(calls).toBe(2);
    });

    it("should increment failedLoginAttempts on failure", async () => {
      const alice = await createActiveUser(svc, "alice", "pass123");
      try {
        await svc.login("alice", "wrong");
      } catch {}
      try {
        await svc.login("alice", "wrong");
      } catch {}
      const user = await svc.getUser(alice.id);
      expect(user.account.failedLoginAttempts).toBe(2);
    });

    it("should reset failedLoginAttempts on success", async () => {
      const alice = await createActiveUser(svc, "alice", "pass123");
      try {
        await svc.login("alice", "wrong");
      } catch {}
      await svc.login("alice", "pass123");
      const user = await svc.getUser(alice.id);
      expect(user.account.failedLoginAttempts).toBe(0);
    });

    it("should indicate mfaRequired when MFA methods are confirmed", async () => {
      const alice = await createActiveUser(svc, "alice", "pass123");
      await svc.addMfaMethod(alice.id, {
        name: "totp",
        confirmed: true,
        value: "ABCDEF",
      });
      const result = await svc.login("alice", "pass123");
      expect(result.mfaRequired).toBe(true);
    });
  });

  describe("recordLogin", () => {
    it("should stamp lastLogin and return the timestamp", async () => {
      const alice = await createActiveUser(svc, "alice", "pass123");
      const stamped = await svc.recordLogin(alice.id);
      expect(stamped).toBe(now);
      const user = await svc.getUser(alice.id);
      expect(user.account.lastLogin).toBe(now);
    });

    it("should reset failedLoginAttempts to 0", async () => {
      const alice = await createActiveUser(svc, "alice", "pass123");
      try {
        await svc.login("alice", "wrong");
      } catch {}
      await svc.recordLogin(alice.id);
      const user = await svc.getUser(alice.id);
      expect(user.account.failedLoginAttempts).toBe(0);
    });
  });

  describe("lockout default", () => {
    // WHY: without a lockout an online attacker can guess passwords (and TOTP
    // codes, which share the counter) without limit. An omitted `lockout`
    // locks; an explicit one keeps its own defaults.
    it("locks after 10 failed sign-ins for 15 minutes when `lockout` is omitted", async () => {
      const alice = await createActiveUser(svc, "alice", "pass123");
      await failLogins(svc, "alice", 9);
      expect((await svc.getUser(alice.id)).account.locked).toBe(false);
      await failLogins(svc, "alice", 1);
      const locked = await svc.getUser(alice.id);
      expect(locked.account.locked).toBe(true);
      expect(locked.account.lockEnds).toBe(now + 15 * 60_000);
      await expect(svc.login("alice", "pass123")).rejects.toMatchObject({ type: "LOCKED" });
      now += 15 * 60_000 + 1;
      expect((await svc.login("alice", "pass123")).user.id).toBe(alice.id);
    });

    it("counts wrong TOTP codes toward the same default lockout", async () => {
      const alice = await createActiveUser(svc, "alice", "pass123");
      await svc.addMfaMethod(alice.id, {
        name: "totp",
        confirmed: true,
        value: generateTotpSecret(),
      });
      await failLogins(svc, "alice", 5);
      for (let i = 0; i < 5; i++) {
        await expect(svc.verifyMfa(alice.id, "000000", { clock: () => now })).rejects.toMatchObject(
          { type: "MFA_INVALID" },
        );
      }
      expect((await svc.getUser(alice.id)).account.locked).toBe(true);
    });

    it.each([
      ["{ threshold: 0 }", { threshold: 0 }],
      ["{}", {}],
      ["{ duration: 60_000 } (no threshold)", { duration: 60_000 }],
    ])("an explicit lockout %s never locks", async (_label, lockout) => {
      const off = new UserService(store, {
        password: { ...FAST_SCRYPT },
        lockout,
        clock: () => now,
      });
      const alice = await createActiveUser(off, "alice", "pass123");
      await failLogins(off, "alice", 25);
      expect((await off.getUser(alice.id)).account.locked).toBe(false);
      expect(off.getConfig().lockout.threshold).toBe(0);
    });

    it("an explicit threshold without a duration keeps the permanent lock", () => {
      const svcPermanent = new UserService(store, { lockout: { threshold: 5 } });
      expect(svcPermanent.getConfig().lockout).toEqual({ threshold: 5, duration: 0 });
    });
  });

  describe("lockout", () => {
    let lockSvc: UserService;

    beforeEach(() => {
      lockSvc = new UserService(store, {
        password: { ...FAST_SCRYPT },
        lockout: { threshold: 3, duration: 60000 },
        clock: () => now,
      });
    });

    it("should lock account after threshold failures", async () => {
      const alice = await createActiveUser(lockSvc, "alice", "pass123");
      for (let i = 0; i < 3; i++) {
        try {
          await lockSvc.login("alice", "wrong");
        } catch {}
      }
      const user = await lockSvc.getUser(alice.id);
      expect(user.account.locked).toBe(true);
      expect(user.account.lockReason).toBe("Too many login attempts");
    });

    it("should throw LOCKED on login when account is locked", async () => {
      await createActiveUser(lockSvc, "alice", "pass123");
      for (let i = 0; i < 3; i++) {
        try {
          await lockSvc.login("alice", "wrong");
        } catch {}
      }
      try {
        await lockSvc.login("alice", "pass123");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("LOCKED");
        expect((e as UserAuthError).details?.lockEnds).toBe(now + 60000);
      }
    });

    it("should auto-unlock after lock duration expires", async () => {
      await createActiveUser(lockSvc, "alice", "pass123");
      for (let i = 0; i < 3; i++) {
        try {
          await lockSvc.login("alice", "wrong");
        } catch {}
      }
      // Advance time past lock duration
      now += 61000;
      const result = await lockSvc.login("alice", "pass123");
      expect(result.user.username).toBe("alice");
    });

    it("should support permanent lock (duration=0)", async () => {
      const permSvc = new UserService(store, {
        password: { ...FAST_SCRYPT },
        lockout: { threshold: 3, duration: 0 },
        clock: () => now,
      });
      await createActiveUser(permSvc, "alice", "pass123");
      for (let i = 0; i < 3; i++) {
        try {
          await permSvc.login("alice", "wrong");
        } catch {}
      }
      // Even after a long time, permanent lock persists
      now += 999999999;
      try {
        await permSvc.login("alice", "pass123");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("LOCKED");
      }
    });

    // WHY (Rule 9): the per-call `lockoutOverride` is the bridge that lets a
    // workflow policy resolver pick the lock POSTURE per request (the
    // admin-only / self-service / temporary modes) without reconstructing
    // UserService. Here the service is configured TEMPORARY (duration 60s) but
    // the caller forces a PERMANENT lock for this attempt — the override must
    // win, so the lock never auto-expires. A regression that ignored the
    // override (used config.duration) would auto-unlock after 60s and silently
    // downgrade an admin-only/self-service policy to temporary.
    it("per-call lockoutOverride forces a permanent lock even when config is temporary", async () => {
      const alice = await createActiveUser(lockSvc, "alice", "pass123"); // lockSvc: duration 60_000
      for (let i = 0; i < 3; i++) {
        try {
          await lockSvc.login("alice", "wrong", { duration: 0 });
        } catch {}
      }
      const locked = await lockSvc.getUser(alice.id);
      expect(locked.account.locked).toBe(true);
      expect(locked.account.lockEnds).toBe(0); // 0 = permanent, not now+60_000

      // Past the would-be temporary window: still locked (override held).
      now += 61000;
      try {
        await lockSvc.login("alice", "pass123");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("LOCKED");
      }
    });

    // Inverse: with no override the service's own temporary duration applies,
    // so the same threshold trip yields a timed lock that DOES auto-expire.
    // Pins that the override is opt-in and doesn't change the default path.
    it("without an override the lock uses the configured temporary duration", async () => {
      const alice = await createActiveUser(lockSvc, "alice", "pass123");
      for (let i = 0; i < 3; i++) {
        try {
          await lockSvc.login("alice", "wrong");
        } catch {}
      }
      const locked = await lockSvc.getUser(alice.id);
      expect(locked.account.lockEnds).toBe(now + 60000);
    });

    // WHY: a correct password used to reset the count even with a second
    // factor still due — so whoever knows the password got `threshold - 1`
    // TOTP guesses per password entry, without end.
    describe("with a second factor due, the count is reset only when the sign-in completes", () => {
      async function withTotp(username: string) {
        const user = await createActiveUser(lockSvc, username, "pass123");
        const secret = generateTotpSecret();
        await lockSvc.addMfaMethod(user.id, { name: "totp", confirmed: true, value: secret });
        return { id: user.id, secret };
      }
      const wrongCode = (id: string) =>
        expect(lockSvc.verifyMfa(id, "000000", { clock: () => now })).rejects.toMatchObject({
          type: "MFA_INVALID",
        });

      it("wrong codes keep counting across password entries and lock at the threshold", async () => {
        const { id } = await withTotp("alice");
        for (let round = 0; round < 2; round++) {
          expect((await lockSvc.login("alice", "pass123")).mfaRequired).toBe(true);
          await wrongCode(id);
        }
        expect((await lockSvc.getUser(id)).account.failedLoginAttempts).toBe(2);
        await lockSvc.login("alice", "pass123");
        await wrongCode(id);
        expect((await lockSvc.getUser(id)).account.locked).toBe(true);
        await expect(lockSvc.login("alice", "pass123")).rejects.toMatchObject({ type: "LOCKED" });
      });

      it("a correct code resets it; without a second factor the password does", async () => {
        const { id, secret } = await withTotp("alice");
        await lockSvc.login("alice", "pass123");
        await wrongCode(id);
        await lockSvc.login("alice", "pass123");
        expect((await lockSvc.getUser(id)).account.failedLoginAttempts).toBe(1);
        await lockSvc.verifyMfa(id, generateTotpCode(secret, { clock: () => now }), {
          clock: () => now,
        });
        expect((await lockSvc.getUser(id)).account.failedLoginAttempts).toBe(0);

        const bob = await createActiveUser(lockSvc, "bob", "pass123");
        await failLogins(lockSvc, "bob", 2);
        expect((await lockSvc.login("bob", "pass123")).mfaRequired).toBe(false);
        expect((await lockSvc.getUser(bob.id)).account.failedLoginAttempts).toBe(0);
      });

      it("recordLogin({ keepFailedCount }) stamps the login and keeps the count", async () => {
        const user = await createActiveUser(lockSvc, "carol", "pass123");
        await failLogins(lockSvc, "carol", 2);
        await lockSvc.recordLogin(user.id, { keepFailedCount: true });
        expect((await lockSvc.getUser(user.id)).account).toMatchObject({
          lastLogin: now,
          failedLoginAttempts: 2,
        });
      });
    });

    // WHY: if the count outlived a lapsed lock, every single wrong password
    // after the first lock would lock the account again — one request per lock
    // period keeps it locked for good, and a typo costs another full period.
    describe("a lapsed timed lock starts the count over", () => {
      it("one wrong password after the lock lapses counts as the first", async () => {
        const alice = await createActiveUser(lockSvc, "alice", "pass123");
        await failLogins(lockSvc, "alice", 3);
        expect((await lockSvc.getUser(alice.id)).account.locked).toBe(true);
        now += 61_000;
        await expect(lockSvc.login("alice", "wrong")).rejects.toMatchObject({
          type: "INVALID_CREDENTIALS",
          details: undefined,
        });
        const user = await lockSvc.getUser(alice.id);
        expect(user.account).toMatchObject({ locked: false, lockEnds: 0, failedLoginAttempts: 1 });
      });

      it("`threshold` more wrong passwords lock it again", async () => {
        const alice = await createActiveUser(lockSvc, "alice", "pass123");
        await failLogins(lockSvc, "alice", 3);
        now += 61_000;
        await failLogins(lockSvc, "alice", 2);
        expect((await lockSvc.getUser(alice.id)).account.locked).toBe(false);
        await expect(lockSvc.login("alice", "wrong")).rejects.toMatchObject({
          type: "INVALID_CREDENTIALS",
          details: { lockEnds: now + 60_000 },
        });
        await expect(lockSvc.login("alice", "pass123")).rejects.toMatchObject({ type: "LOCKED" });
        expect((await lockSvc.getUser(alice.id)).account.failedLoginAttempts).toBe(3);
      });

      it("wrong TOTP codes start over too (the shared count)", async () => {
        const alice = await createActiveUser(lockSvc, "alice", "pass123");
        await lockSvc.addMfaMethod(alice.id, {
          name: "totp",
          confirmed: true,
          value: generateTotpSecret(),
        });
        await failLogins(lockSvc, "alice", 3);
        now += 61_000;
        await expect(
          lockSvc.verifyMfa(alice.id, "000000", { clock: () => now }),
        ).rejects.toMatchObject({ type: "MFA_INVALID", details: undefined });
        expect((await lockSvc.getUser(alice.id)).account).toMatchObject({
          locked: false,
          failedLoginAttempts: 1,
        });
      });

      it("an admin lock with a duration follows the same rule", async () => {
        const alice = await createActiveUser(lockSvc, "alice", "pass123");
        await failLogins(lockSvc, "alice", 2);
        await lockSvc.lockAccount(alice.id, "admin", 1000);
        now += 2000;
        await expect(lockSvc.login("alice", "wrong")).rejects.toMatchObject({
          type: "INVALID_CREDENTIALS",
          details: undefined,
        });
        expect((await lockSvc.getUser(alice.id)).account.failedLoginAttempts).toBe(1);
      });

      it("a sign-in check without a password (assertCanSignIn) starts it over as well", async () => {
        const alice = await createActiveUser(lockSvc, "alice", "pass123");
        await failLogins(lockSvc, "alice", 3);
        now += 61_000;
        expect((await lockSvc.assertCanSignIn(alice.id)).account.failedLoginAttempts).toBe(0);
        expect((await lockSvc.getUser(alice.id)).account.failedLoginAttempts).toBe(0);
      });

      it("a permanent lock set by hand never lapses, and only the right password reads of it", async () => {
        const alice = await createActiveUser(lockSvc, "alice", "pass123");
        await failLogins(lockSvc, "alice", 3);
        await lockSvc.lockAccount(alice.id, "admin"); // permanent
        now += 999_999_999;
        await expect(lockSvc.login("alice", "pass123")).rejects.toMatchObject({ type: "LOCKED" });
        await expect(lockSvc.login("alice", "wrong")).rejects.toMatchObject({
          type: "INVALID_CREDENTIALS",
        });
        expect((await lockSvc.getUser(alice.id)).account).toMatchObject({
          locked: true,
          lockReason: "admin",
          lockEnds: 0,
          failedLoginAttempts: 1, // started over with the lock
        });
      });

      /** A store that runs `gate` once, right after the next handle lookup read its row. */
      class GatedStore extends UserStoreMemory {
        gate?: () => Promise<void>;
        override async findByHandle(handle: string) {
          const row = await super.findByHandle(handle);
          const gate = this.gate;
          this.gate = undefined;
          await gate?.();
          return row;
        }
      }

      async function racing() {
        const gated = new GatedStore();
        const service = new UserService(gated, {
          password: { ...FAST_SCRYPT },
          lockout: { threshold: 3, duration: 60_000 },
          clock: () => now,
        });
        const alice = await createActiveUser(service, "alice", "pass123");
        await failLogins(service, "alice", 3);
        now += 61_000;
        return { gated, service, alice };
      }

      // WHY: two sign-ins can both read the lapsed lock. The one that lifts it
      // second must not zero the failure the first one already counted, nor
      // lift a lock that tripped again in between.
      it("a failure counted while another request lifts the same lock stays counted", async () => {
        const { gated, service, alice } = await racing();
        gated.gate = () => failLogins(service, "alice", 1);
        await expect(service.login("alice", "wrong")).rejects.toMatchObject({
          type: "INVALID_CREDENTIALS",
        });
        const user = await service.getUser(alice.id);
        expect(user.account).toMatchObject({ locked: false, failedLoginAttempts: 2 });
      });

      it("a late lift never lifts a lock that tripped again meanwhile", async () => {
        const { gated, service, alice } = await racing();
        gated.gate = () => failLogins(service, "alice", 3);
        await expect(service.login("alice", "wrong")).rejects.toMatchObject({ type: "LOCKED" });
        const user = await service.getUser(alice.id);
        expect(user.account).toMatchObject({
          locked: true,
          lockEnds: now + 60_000,
          failedLoginAttempts: 3,
        });
      });
    });
  });

  describe("lockout — case sensitivity invariant", () => {
    // WHY: `findByHandle` and the lockout key are both case-sensitive today
    // (literal `username` string). These tests pin that invariant so a future
    // "let's make username lookup case-insensitive" change can't silently
    // break the lockout side: if lookup goes case-insensitive while the
    // lockout key stays literal, an attacker could dodge throttle via case
    // variants on the SAME underlying account. Conversely, NOT_FOUND probes
    // on a non-existent variant must not leak into a real account's budget.
    let lockSvc: UserService;

    beforeEach(() => {
      lockSvc = new UserService(store, {
        password: { ...FAST_SCRYPT },
        lockout: { threshold: 3, duration: 60000 },
        clock: () => now,
      });
    });

    it("alice and Alice are independent accounts — locking alice does not affect Alice", async () => {
      // Two accounts that differ only in case must have INDEPENDENT lockout
      // budgets. Two accounts = two budgets; collapsing them would let one
      // account's failures DoS the other.
      const lowerUser = await createActiveUser(lockSvc, "alice", "pass123");
      const upperUser = await createActiveUser(lockSvc, "Alice", "pass123");

      for (let i = 0; i < 3; i++) {
        try {
          await lockSvc.login("alice", "wrong");
        } catch {}
      }
      const lower = await lockSvc.getUser(lowerUser.id);
      expect(lower.account.locked).toBe(true);

      // `Alice` must still authenticate cleanly with her own credentials.
      const result = await lockSvc.login("Alice", "pass123");
      expect(result.user.username).toBe("Alice");
      const upper = await lockSvc.getUser(upperUser.id);
      expect(upper.account.locked).toBe(false);
      expect(upper.account.failedLoginAttempts).toBe(0);
    });

    it("case-variant probing of a non-existent account does NOT inflate the real account's lockout budget", async () => {
      // Seed only `alice` (lowercase). `Alice` does not exist.
      const alice = await createActiveUser(lockSvc, "alice", "pass123");

      // Probe the non-existent variant `Alice` 3 times — each must surface as
      // NOT_FOUND and must NOT be charged to `alice`'s budget.
      for (let i = 0; i < 3; i++) {
        try {
          await lockSvc.login("Alice", "wrong");
          expect.unreachable();
        } catch (e) {
          expect((e as UserAuthError).type).toBe("NOT_FOUND");
        }
      }

      // `alice`'s failure counter must still be zero — variant probes did not
      // bleed across.
      const before = await lockSvc.getUser(alice.id);
      expect(before.account.failedLoginAttempts).toBe(0);
      expect(before.account.locked).toBe(false);

      // Now drive `alice` to (threshold - 1) bad attempts: she must STILL be
      // unlocked — proving the variant probes didn't pre-charge her counter.
      for (let i = 0; i < 2; i++) {
        try {
          await lockSvc.login("alice", "wrong");
        } catch {}
      }
      const mid = await lockSvc.getUser(alice.id);
      expect(mid.account.locked).toBe(false);
      expect(mid.account.failedLoginAttempts).toBe(2);

      // The Nth (threshold) bad alice-attempt must trip the lock — exactly N,
      // not 2N. If the variant probes had counted, this would have fired earlier.
      try {
        await lockSvc.login("alice", "wrong");
      } catch {}
      const locked = await lockSvc.getUser(alice.id);
      expect(locked.account.locked).toBe(true);
    });
  });

  describe("changePassword", () => {
    it("should change password with correct current password", async () => {
      const alice = await createActiveUser(svc, "alice", "oldpass");
      await svc.changePassword(alice.id, "oldpass", "newpass");
      expect(await svc.verifyPassword(alice.id, "newpass")).toBe(true);
      expect(await svc.verifyPassword(alice.id, "oldpass")).toBe(false);
    });

    it("should throw INVALID_CREDENTIALS for wrong current password", async () => {
      const alice = await createActiveUser(svc, "alice", "oldpass");
      try {
        await svc.changePassword(alice.id, "wrong", "newpass");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("INVALID_CREDENTIALS");
      }
    });

    it("should throw PASSWORDS_MISMATCH when repeat doesn't match", async () => {
      const alice = await createActiveUser(svc, "alice", "oldpass");
      try {
        await svc.changePassword(alice.id, "oldpass", "newpass", "different");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("PASSWORDS_MISMATCH");
      }
    });

    it("should throw PASSWORD_IN_HISTORY for current password reuse", async () => {
      const alice = await createActiveUser(svc, "alice", "mypass");
      try {
        await svc.changePassword(alice.id, "mypass", "mypass");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("PASSWORD_IN_HISTORY");
      }
    });

    it("should enforce password history", async () => {
      const historySvc = new UserService(store, {
        password: { ...FAST_SCRYPT, historyLength: 3 },
        clock: () => now,
      });
      const alice = await createActiveUser(historySvc, "alice", "pass1");
      await historySvc.changePassword(alice.id, "pass1", "pass2");
      await historySvc.changePassword(alice.id, "pass2", "pass3");

      // pass1 should be in history
      try {
        await historySvc.changePassword(alice.id, "pass3", "pass1");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("PASSWORD_IN_HISTORY");
      }
    });

    it("should enforce password policies", async () => {
      const policySvc = new UserService(store, {
        password: { ...FAST_SCRYPT, policies: [ppHasMinLength(8), ppHasUpperCase(1)] },
        clock: () => now,
      });
      const alice = await createActiveUser(policySvc, "alice", "OldPass1!");
      try {
        await policySvc.changePassword(alice.id, "OldPass1!", "short");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("POLICY_VIOLATION");
      }
    });
  });

  describe("isPasswordExpired", () => {
    // WHY: missing config must NEVER force-expire. Consumers who never opt
    // in to expiry would otherwise get force-locked-out after long
    // deployments — a silent footgun where simply running a long-lived
    // service would start failing logins. Pins "no config => no expiry".
    it("returns false when maxAgeMs is unset", async () => {
      const user = await svc.createUser("alice");
      // Advance the clock 100 years past the user's lastChanged.
      now += 100 * 365 * 24 * 60 * 60 * 1000;
      expect(svc.isPasswordExpired(user)).toBe(false);
    });

    // WHY: an unrecorded `lastChanged` (0 / falsy) must not trigger expiry.
    // Otherwise legacy or imported users whose timestamp was never captured
    // would force-loop the forced-change flow on every login — they'd
    // change their password, the store-side import didn't stamp
    // `lastChanged`, and the next login would expire it again.
    it("returns false when lastChanged is 0", () => {
      const svcExpiry = new UserService(store, {
        password: { ...FAST_SCRYPT, maxAgeMs: 1000 },
        clock: () => now,
      });
      // Construct a literal directly — avoid `createUser` which stamps the
      // current clock onto `lastChanged`.
      const user = {
        id: "x",
        username: "alice",
        password: { hash: "", history: [], lastChanged: 0, isInitial: false },
        account: {
          active: true,
          locked: false,
          lockReason: "",
          lockEnds: 0,
          failedLoginAttempts: 0,
          lastLogin: 0,
        },
        mfa: { methods: [], defaultMethod: "", autoSend: false },
      };
      // Far past any plausible window — proves it's the `lastChanged` guard
      // and not a window check that gives `false`.
      expect(svcExpiry.isPasswordExpired(user, 1_000_000_000)).toBe(false);
    });

    // WHY: pins the inequality direction. A regression flipping `>` to `<`
    // or to `>=` would either expire prematurely (every fresh login fails)
    // or never expire (4s elapsed under a 10s window is the boundary that
    // catches both). Uses the default `now` arg to also cover the
    // implicit `this.config.clock()` binding.
    it("returns false when within window", async () => {
      const svcExpiry = new UserService(store, {
        password: { ...FAST_SCRYPT, maxAgeMs: 10_000 },
        clock: () => now,
      });
      now = 1000;
      const user = await svcExpiry.createUser("alice");
      now = 5000; // 4s elapsed, well under 10s window
      expect(svcExpiry.isPasswordExpired(user)).toBe(false);
    });

    // WHY: positive-case proof the predicate fires at all. Without this
    // the three negative tests above could all pass against a hardcoded
    // `return false`. Passes `now` explicitly to cover the override path
    // (the symmetric case to test 3's default-binding coverage).
    it("returns true when beyond window", async () => {
      const svcExpiry = new UserService(store, {
        password: { ...FAST_SCRYPT, maxAgeMs: 10_000 },
        clock: () => now,
      });
      now = 1000;
      const user = await svcExpiry.createUser("alice");
      // 11s elapsed, past 10s window — explicit `now` arg.
      expect(svcExpiry.isPasswordExpired(user, 12_000)).toBe(true);
    });
  });

  describe("setPassword", () => {
    it("should set password without current password verification", async () => {
      const alice = await svc.createUser("alice", "oldpass");
      await svc.setPassword(alice.id, "newpass");
      expect(await svc.verifyPassword(alice.id, "newpass")).toBe(true);
    });

    it("replaces only the password last changed at expectedLastChanged", async () => {
      const { id } = await svc.createUser("alice", "oldpass");
      const { lastChanged } = (await svc.getUser(id)).password;
      now += 1000;
      await svc.setPassword(id, "owners", lastChanged ?? 0);
      await expect(svc.setPassword(id, "late", lastChanged ?? 0)).rejects.toMatchObject({
        type: "INVALID_CREDENTIALS",
      });
      expect(await svc.verifyPassword(id, "owners")).toBe(true);
    });
  });

  describe("account management", () => {
    it("should activate account", async () => {
      const alice = await svc.createUser("alice");
      await svc.activateAccount(alice.id);
      const user = await svc.getUser(alice.id);
      expect(user.account.active).toBe(true);
    });

    it("should deactivate account", async () => {
      const alice = await svc.createUser("alice");
      await svc.activateAccount(alice.id);
      await svc.deactivateAccount(alice.id);
      const user = await svc.getUser(alice.id);
      expect(user.account.active).toBe(false);
    });

    it("should lock account with reason and duration", async () => {
      const alice = await svc.createUser("alice");
      await svc.lockAccount(alice.id, "Suspicious activity", 60000);
      const user = await svc.getUser(alice.id);
      expect(user.account.locked).toBe(true);
      expect(user.account.lockReason).toBe("Suspicious activity");
      expect(user.account.lockEnds).toBe(now + 60000);
    });

    it("should lock permanently when no duration", async () => {
      const alice = await svc.createUser("alice");
      await svc.lockAccount(alice.id, "Banned");
      const user = await svc.getUser(alice.id);
      expect(user.account.locked).toBe(true);
      expect(user.account.lockEnds).toBe(0);
    });

    it("should unlock account and reset failed attempts", async () => {
      const alice = await svc.createUser("alice");
      await svc.lockAccount(alice.id, "test");
      await svc.unlockAccount(alice.id);
      const user = await svc.getUser(alice.id);
      expect(user.account.locked).toBe(false);
      expect(user.account.lockReason).toBe("");
      expect(user.account.failedLoginAttempts).toBe(0);
    });

    it("should throw NOT_FOUND for unknown user", async () => {
      try {
        await svc.activateAccount("unknown");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("NOT_FOUND");
      }
    });
  });

  describe("refreshInvitation", () => {
    // WHY: a re-invite / resend reads the row, then writes the new link marker
    // (and a re-invite's roles and extras). An acceptance landing between the
    // two must keep the account exactly as accepted — a refresh landing on it
    // would re-arm a link (or change roles) for a live account.
    async function pendingInvite(username: string) {
      const user = await svc.createUser(username, undefined, { roles: ["editor"] });
      await svc.update(user.id, {
        account: { pendingInvitation: true, inviteNonce: "n-1", invitedBy: "issuer-1" },
      } as never);
      return user.id;
    }
    const reInvite = {
      roles: ["admin"],
      tenantId: "t-2",
      account: { inviteNonce: "n-2", invitedBy: "issuer-2" },
    } as never;

    it("applies the refresh to a pending account and returns true", async () => {
      const id = await pendingInvite("invitee@example.com");
      expect(await svc.refreshInvitation(id, reInvite)).toBe(true);
      const row = (await store.findById(id)) as unknown as {
        roles: string[];
        tenantId: string;
        account: { pendingInvitation: boolean; inviteNonce: string; invitedBy: string };
      };
      expect(row.roles).toEqual(["admin"]);
      expect(row.tenantId).toBe("t-2");
      expect(row.account).toMatchObject({
        pendingInvitation: true,
        inviteNonce: "n-2",
        invitedBy: "issuer-2",
      });
    });

    it("leaves an accepted account byte-for-byte unchanged and returns false", async () => {
      const id = await pendingInvite("invitee@example.com");
      expect(await svc.acceptInvitation(id, "n-1")).toBe(true);
      const accepted = await store.findById(id);
      expect(await svc.refreshInvitation(id, reInvite)).toBe(false);
      expect(await store.findById(id)).toEqual(accepted);
    });

    it("an acceptance landing between the refresh's read and its write wins", async () => {
      const id = await pendingInvite("invitee@example.com");
      // The refresh has read the row (still pending); the invitee accepts
      // before its write lands.
      const realFind = store.findById.bind(store);
      let raced = false;
      store.findById = async (rowId) => {
        const row = await realFind(rowId);
        if (!raced) {
          raced = true;
          expect(await svc.acceptInvitation(rowId, "n-1")).toBe(true);
        }
        return row;
      };
      const before = await realFind(id);
      expect(before?.account.pendingInvitation).toBe(true);
      expect(await svc.refreshInvitation(id, reInvite)).toBe(false);
      const after = await realFind(id);
      expect(after?.account.pendingInvitation).toBe(false);
      expect(after?.account.inviteNonce).toBe("n-1");
      expect((after as unknown as { roles: string[] }).roles).toEqual(["editor"]);
      // The acceptance cleared the issuer; the refresh's never landed.
      expect(after?.account).not.toHaveProperty("invitedBy");
    });

    it("never touches a regular (never invited) account", async () => {
      const user = await createActiveUser(svc, "alice");
      const before = await store.findById(user.id);
      expect(await svc.refreshInvitation(user.id, reInvite)).toBe(false);
      expect(await store.findById(user.id)).toEqual(before);
    });

    it("throws NOT_FOUND for an unknown id", async () => {
      await expect(svc.refreshInvitation("nope", reInvite)).rejects.toMatchObject({
        type: "NOT_FOUND",
      });
    });

    // WHY: a re-issue is a new link — whatever was set through the earlier one
    // (a password, a second factor someone else may have enrolled) must not
    // carry over into the acceptance the new link starts.
    it("a row whose link already set a password starts over in the same write", async () => {
      const id = await pendingInvite("invitee@example.com");
      await svc.setPassword(id, "Earlier-Pass1");
      await svc.addMfaMethod(id, { name: "email", value: "someone@x.test", confirmed: true });
      await svc.update(id, {
        trustedDevices: [{ token: "t", issuedAt: now, expiresAt: now + 1000 }],
      });
      // The earlier holder proved an inbox of their own.
      await svc.setVerifiedEmail(id, "attacker@evil.test");
      expect(await svc.refreshInvitation(id, reInvite)).toBe(true);
      const row = (await store.findById(id))!;
      // Unset, read back ABSENT (store contract) — not a stored `null`.
      expect("verifiedEmail" in row.account).toBe(false);
      expect(await svc.getCorrespondenceEmail(row)).toBeUndefined();
      expect(row.account.invitedBy).toBe("issuer-2");
      expect(row.password.isInitial).toBe(true);
      expect(row.password.history).toEqual([]);
      expect(await svc.verifyPassword(id, "Earlier-Pass1")).toBe(false);
      expect(row.mfa).toEqual({ methods: [], defaultMethod: "", autoSend: false });
      expect(row.trustedDevices).toEqual([]);
      expect(row.account).toMatchObject({ pendingInvitation: true, inviteNonce: "n-2" });
    });

    it("an unused pending row keeps its initial password", async () => {
      const id = await pendingInvite("invitee@example.com");
      const before = (await store.findById(id))!.password;
      expect(await svc.refreshInvitation(id, reInvite)).toBe(true);
      expect((await store.findById(id))!.password).toEqual(before);
    });
  });

  describe("acceptInvitation", () => {
    // WHY: `invitedBy` / `inviteContext` describe the PENDING invite (who
    // issued it, into which tenant) — they must not outlive it on a live
    // account. The link marker stays: an older link must still answer
    // "replaced" after the acceptance.
    it("clears the pending invite's issuer and app context, keeps the link marker", async () => {
      const user = await svc.createUser("invitee@example.com");
      await svc.update(user.id, {
        account: {
          pendingInvitation: true,
          inviteNonce: "n-1",
          invitedBy: "issuer-1",
          inviteContext: '{"householdId":"h-1"}',
        },
      } as never);
      expect(await svc.acceptInvitation(user.id, "n-1")).toBe(true);
      const row = (await store.findById(user.id))!;
      expect(row.account.pendingInvitation).toBe(false);
      expect(row.account.inviteNonce).toBe("n-1");
      // Unset, read back ABSENT (store contract) — not a stored `null`.
      expect(row.account).not.toHaveProperty("invitedBy");
      expect(row.account).not.toHaveProperty("inviteContext");
    });
  });

  describe("claimInvitation", () => {
    // WHY: the run that sets an invite's password claims the invite in the
    // same write, so the emailed link (and any copy of its state) can never set
    // it again — and no other write can land between the claim and the password.
    const PW = "Invitee-Pass1";
    async function pendingInvite(username: string, nonce: string | null = "n-1") {
      const user = await svc.createUser(username);
      await svc.update(user.id, {
        account: { pendingInvitation: true, inviteNonce: nonce },
      } as never);
      return user.id;
    }

    it("sets the password and moves the marker of a pending, unused invite in one write", async () => {
      const id = await pendingInvite("invitee@example.com");
      const writes = store.update.bind(store);
      let calls = 0;
      store.update = async (...args) => {
        calls++;
        return writes(...args);
      };
      expect(await svc.claimInvitation(id, "n-1", "n-claimed", PW)).toBe(
        (await svc.getUser(id)).password.lastChanged,
      );
      expect(calls).toBe(1);
      const row = (await store.findById(id))!;
      expect(row.account.inviteNonce).toBe("n-claimed");
      expect(row.password.isInitial).toBe(false);
      expect(await svc.verifyPassword(id, PW)).toBe(true);
    });

    it("refuses another marker, a password already set and an accepted invite — writing nothing", async () => {
      const wrong = await pendingInvite("a@example.com");
      const used = await pendingInvite("b@example.com");
      await svc.setPassword(used, "Earlier-Pass1");
      const accepted = await pendingInvite("c@example.com");
      expect(await svc.acceptInvitation(accepted, "n-1")).toBe(true);
      for (const [id, nonce] of [
        [wrong, "other"],
        [used, "n-1"],
        [accepted, "n-1"],
      ] as const) {
        const before = await store.findById(id);
        expect(await svc.claimInvitation(id, nonce, "n-claimed", PW)).toBe(false);
        expect(await store.findById(id)).toEqual(before);
      }
    });

    it("of two claims with the same marker only the first sets the password", async () => {
      const id = await pendingInvite("invitee@example.com");
      expect(await svc.claimInvitation(id, "n-1", "n-claimed", PW)).toBe(
        (await svc.getUser(id)).password.lastChanged,
      );
      expect(await svc.claimInvitation(id, "n-1", "n-claimed", "Other-Pass1")).toBe(false);
      expect(await svc.verifyPassword(id, PW)).toBe(true);
    });

    it("a row without a marker (issued before 0.2) is claimed by any run", async () => {
      const id = await pendingInvite("invitee@example.com", null);
      expect(await svc.claimInvitation(id, undefined, "n-claimed", PW)).toBe(
        (await svc.getUser(id)).password.lastChanged,
      );
      expect((await store.findById(id))!.account.inviteNonce).toBe("n-claimed");
    });

    it("a re-issue landing between the claim's read and its write wins — nothing of the claim lands", async () => {
      const id = await pendingInvite("invitee@example.com");
      const realFind = store.findById.bind(store);
      let raced = false;
      store.findById = async (rowId) => {
        const row = await realFind(rowId);
        // The second read is the compare-and-set's own: the re-issue lands just before it.
        if (!raced && row) {
          raced = true;
          expect(await svc.refreshInvitation(rowId, { account: { inviteNonce: "n-2" } })).toBe(
            true,
          );
        }
        return row;
      };
      expect(await svc.claimInvitation(id, "n-1", "n-claimed", PW)).toBe(false);
      const row = (await realFind(id))!;
      expect(row.account.inviteNonce).toBe("n-2");
      expect(row.password.isInitial).toBe(true);
    });

    it("checks the password as setPassword does, before writing anything", async () => {
      const strict = new UserService(store, {
        password: { ...FAST_SCRYPT, policies: [ppHasMinLength(12)] },
        clock: () => now,
      });
      const id = await pendingInvite("invitee@example.com");
      const before = await store.findById(id);
      const refused = await strict.claimInvitation(id, "n-1", "n-c", "short").catch((e) => e);
      const viaSet = await strict.setPassword(id, "short").catch((e: unknown) => e);
      expect(refused).toMatchObject({ type: "POLICY_VIOLATION" });
      expect((refused as UserAuthError).message).toBe((viaSet as UserAuthError).message);
      expect(await store.findById(id)).toEqual(before);
    });

    it("throws NOT_FOUND for an unknown id", async () => {
      await expect(svc.claimInvitation("nope", "n-1", "n-2", PW)).rejects.toMatchObject({
        type: "NOT_FOUND",
      });
    });
  });

  describe("updateInvitee", () => {
    // WHY: an accept-phase write (a factor, the username) checked the link and
    // then wrote — a re-issue in between let a superseded link's write land.
    async function pendingInvite(username: string) {
      const user = await svc.createUser(username);
      await svc.update(user.id, {
        account: { pendingInvitation: true, inviteNonce: "n-1" },
      } as never);
      return user.id;
    }

    it("writes while the invite is pending with this marker, from the fresh row", async () => {
      const id = await pendingInvite("invitee@example.com");
      expect(await svc.updateInvitee(id, "n-1", (row) => ({ username: `${row.username}-x` }))).toBe(
        true,
      );
      expect((await store.findById(id))!.username).toBe("invitee@example.com-x");
    });

    it("writes nothing for another marker or an accepted invite", async () => {
      const id = await pendingInvite("invitee@example.com");
      expect(await svc.updateInvitee(id, "other", () => ({ username: "x" }))).toBe(false);
      expect(await svc.acceptInvitation(id, "n-1")).toBe(true);
      expect(await svc.updateInvitee(id, "n-1", () => ({ username: "x" }))).toBe(false);
      expect((await store.findById(id))!.username).toBe("invitee@example.com");
    });

    it("a re-issue landing between its read and its write wins", async () => {
      const id = await pendingInvite("invitee@example.com");
      const realFind = store.findById.bind(store);
      let raced = false;
      store.findById = async (rowId) => {
        const row = await realFind(rowId);
        if (!raced) {
          raced = true;
          await svc.refreshInvitation(rowId, { account: { inviteNonce: "n-2" } });
        }
        return row;
      };
      expect(await svc.updateInvitee(id, "n-1", () => ({ username: "x" }))).toBe(false);
      expect((await realFind(id))!.username).toBe("invitee@example.com");
    });
  });

  describe("revokeInvitation", () => {
    async function pendingInvite(username: string, nonce = "n-1") {
      const user = await svc.createUser(username);
      await svc.update(user.id, {
        account: { pendingInvitation: true, inviteNonce: nonce },
      } as never);
      return user.id;
    }

    it("deletes a pending account and returns true", async () => {
      const id = await pendingInvite("invitee@example.com");
      expect(await svc.revokeInvitation(id)).toBe(true);
      expect(await store.findById(id)).toBeNull();
    });

    it("leaves an accepted account alone and returns false", async () => {
      const id = await pendingInvite("invitee@example.com");
      expect(await svc.acceptInvitation(id, "n-1")).toBe(true);
      expect(await svc.revokeInvitation(id)).toBe(false);
      expect(await store.findById(id)).not.toBeNull();
    });

    it("never deletes a regular (never invited) account", async () => {
      const user = await createActiveUser(svc, "alice");
      expect(await svc.revokeInvitation(user.id)).toBe(false);
      expect(await store.findById(user.id)).not.toBeNull();
    });

    it("throws NOT_FOUND for an unknown id", async () => {
      await expect(svc.revokeInvitation("nope")).rejects.toMatchObject({ type: "NOT_FOUND" });
    });

    it("a re-invite + accept landing between the claim and the delete keeps the account", async () => {
      const id = await pendingInvite("invitee@example.com");
      // Between the revoke's claim and its delete: a re-invite rotates the
      // nonce and the invitee accepts the new link — the account is live now.
      const realDelete = store.delete.bind(store);
      store.delete = async (rowId, opts) => {
        await svc.update(rowId, { account: { inviteNonce: "n-2" } } as never);
        expect(await svc.acceptInvitation(rowId, "n-2")).toBe(true);
        return realDelete(rowId, opts);
      };
      expect(await svc.revokeInvitation(id)).toBe(false);
      expect(await store.findById(id)).not.toBeNull();
    });

    it("an accept racing the revoke (same nonce) fails once the revoke claimed the row", async () => {
      const id = await pendingInvite("invitee@example.com");
      // Stall the delete: the revoke has claimed the row (rotated the nonce) but
      // not removed it yet — the invitee's accept lands in this gap.
      const realDelete = store.delete.bind(store);
      let accepted: boolean | undefined;
      store.delete = async (rowId: string) => {
        accepted = await svc.acceptInvitation(rowId, "n-1");
        return realDelete(rowId);
      };
      expect(await svc.revokeInvitation(id)).toBe(true);
      expect(accepted).toBe(false);
      expect(await store.findById(id)).toBeNull();
    });
  });

  describe("getLockStatus", () => {
    it("should return unlocked status", () => {
      const status = svc.getLockStatus({
        active: true,
        locked: false,
        lockReason: "",
        lockEnds: 0,
        failedLoginAttempts: 0,
        lastLogin: 0,
      });
      expect(status.locked).toBe(false);
      expect(status.expired).toBe(false);
    });

    it("should detect expired timed lock", () => {
      const status = svc.getLockStatus({
        active: true,
        locked: true,
        lockReason: "test",
        lockEnds: now - 1000,
        failedLoginAttempts: 0,
        lastLogin: 0,
      });
      expect(status.locked).toBe(true);
      expect(status.expired).toBe(true);
    });

    it("should detect active timed lock", () => {
      const status = svc.getLockStatus({
        active: true,
        locked: true,
        lockReason: "test",
        lockEnds: now + 60000,
        failedLoginAttempts: 0,
        lastLogin: 0,
      });
      expect(status.locked).toBe(true);
      expect(status.expired).toBe(false);
    });

    it("should detect permanent lock (lockEnds=0)", () => {
      const status = svc.getLockStatus({
        active: true,
        locked: true,
        lockReason: "banned",
        lockEnds: 0,
        failedLoginAttempts: 0,
        lastLogin: 0,
      });
      expect(status.locked).toBe(true);
      expect(status.expired).toBe(false);
    });
  });

  describe("checkPolicies", () => {
    it("should evaluate all policies and return results", async () => {
      const policySvc = new UserService(store, {
        password: { ...FAST_SCRYPT, policies: [ppHasMinLength(8), ppHasUpperCase(1)] },
        clock: () => now,
      });
      const result = await policySvc.checkPolicies("short");
      expect(result.passed).toBe(false);
      expect(result.policies).toHaveLength(2);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it("should pass when all policies are met", async () => {
      const policySvc = new UserService(store, {
        password: { ...FAST_SCRYPT, policies: [ppHasMinLength(4)] },
        clock: () => now,
      });
      const result = await policySvc.checkPolicies("LongEnough");
      expect(result.passed).toBe(true);
      expect(result.errors).toHaveLength(0);
    });
  });

  describe("getTransferablePolicies", () => {
    it("should return only string-rule policies", () => {
      const mixed = new UserService(store, {
        password: {
          ...FAST_SCRYPT,
          policies: [ppHasMinLength(8), { rule: () => true, description: "Custom" }],
        },
        clock: () => now,
      });
      const transferable = mixed.getTransferablePolicies();
      expect(transferable).toHaveLength(1);
      expect(transferable[0].rule).toContain("v.length");
    });
  });

  describe("MFA management", () => {
    let aliceId: string;

    beforeEach(async () => {
      const alice = await svc.createUser("alice", "pass123");
      aliceId = alice.id;
    });

    it("should add an MFA method", async () => {
      await svc.addMfaMethod(aliceId, { name: "email", confirmed: false, value: "alice@test.com" });
      const user = await svc.getUser(aliceId);
      const method = user.mfa.methods.find((m) => m.name === "email");
      expect(method).toBeDefined();
      expect(method!.confirmed).toBe(false);
      expect(method!.value).toBe("alice@test.com");
    });

    it("should replace existing method with same name", async () => {
      await svc.addMfaMethod(aliceId, { name: "email", confirmed: false, value: "old@test.com" });
      await svc.addMfaMethod(aliceId, { name: "email", confirmed: false, value: "new@test.com" });
      const user = await svc.getUser(aliceId);
      expect(user.mfa.methods.filter((m) => m.name === "email")).toHaveLength(1);
      expect(user.mfa.methods.find((m) => m.name === "email")!.value).toBe("new@test.com");
    });

    it("should confirm an MFA method", async () => {
      await svc.addMfaMethod(aliceId, { name: "email", confirmed: false, value: "alice@test.com" });
      await svc.confirmMfaMethod(aliceId, "email");
      const user = await svc.getUser(aliceId);
      expect(user.mfa.methods.find((m) => m.name === "email")!.confirmed).toBe(true);
    });

    it("should throw MFA_NOT_CONFIGURED for unknown method", async () => {
      try {
        await svc.confirmMfaMethod(aliceId, "nonexistent");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("MFA_NOT_CONFIGURED");
      }
    });

    it("should remove an MFA method", async () => {
      await svc.addMfaMethod(aliceId, { name: "totp", confirmed: true, value: "ABC" });
      await svc.removeMfaMethod(aliceId, "totp");
      const user = await svc.getUser(aliceId);
      expect(user.mfa.methods.find((m) => m.name === "totp")).toBeUndefined();
    });

    it("should clear defaultMethod when removing the default method", async () => {
      await svc.addMfaMethod(aliceId, { name: "totp", confirmed: true, value: "ABC" });
      await svc.setDefaultMfaMethod(aliceId, "totp");
      await svc.removeMfaMethod(aliceId, "totp");
      const user = await svc.getUser(aliceId);
      expect(user.mfa.defaultMethod).toBe("");
    });

    it("should set default MFA method", async () => {
      await svc.addMfaMethod(aliceId, { name: "email", confirmed: true, value: "a@b.c" });
      await svc.setDefaultMfaMethod(aliceId, "email");
      const user = await svc.getUser(aliceId);
      expect(user.mfa.defaultMethod).toBe("email");
      expect(user.mfa.autoSend).toBe(false);
    });

    it("should throw MFA_NOT_CONFIGURED for setting non-existent default", async () => {
      try {
        await svc.setDefaultMfaMethod(aliceId, "nonexistent");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("MFA_NOT_CONFIGURED");
      }
    });

    it("should get available (confirmed) MFA methods", async () => {
      await svc.addMfaMethod(aliceId, { name: "email", confirmed: true, value: "alice@test.com" });
      await svc.addMfaMethod(aliceId, { name: "totp", confirmed: false, value: "ABC" });
      const user = await svc.getUser(aliceId);
      const methods = svc.getAvailableMfaMethods(user.mfa);
      expect(methods).toHaveLength(1);
      expect(methods[0].name).toBe("email");
      expect(methods[0].masked).toContain("***");
    });

    it("should set MFA autoSend", async () => {
      await svc.setMfaAutoSend(aliceId, true);
      const user = await svc.getUser(aliceId);
      expect(user.mfa.autoSend).toBe(true);
    });

    it("REGRESSION — concurrent addMfaMethod must not lose a method", async () => {
      // Two devices enrolling different MFA factors at the same time must
      // both land — the read-modify-write of mfa.methods[] used to drop one.
      await Promise.all([
        svc.addMfaMethod(aliceId, { name: "totp", confirmed: false, value: "SECRET" }),
        svc.addMfaMethod(aliceId, { name: "email", confirmed: false, value: "alice@test.com" }),
      ]);
      const user = await svc.getUser(aliceId);
      expect(user.mfa.methods.map((m) => m.name).toSorted((a, b) => a.localeCompare(b))).toEqual([
        "email",
        "totp",
      ]);
    });

    it("REGRESSION — concurrent confirmMfaMethod must not race with addMfaMethod", async () => {
      // User adds totp via one tab while confirming a pre-existing email
      // factor in another. Both writes must compose — confirming email
      // shouldn't wipe the newly-added totp from the methods array.
      await svc.addMfaMethod(aliceId, { name: "email", confirmed: false, value: "alice@test.com" });
      await Promise.all([
        svc.addMfaMethod(aliceId, { name: "totp", confirmed: false, value: "SECRET" }),
        svc.confirmMfaMethod(aliceId, "email"),
      ]);
      const user = await svc.getUser(aliceId);
      const byName = Object.fromEntries(user.mfa.methods.map((m) => [m.name, m.confirmed]));
      expect(byName).toEqual({ email: true, totp: false });
    });
  });

  // WHY: the docs promise one call. An app that trusted them left the method
  // unconfirmed, and a sign-in never asked for the second factor.
  describe("verifyTotpSetupCode", () => {
    const secret = generateTotpSecret();
    const code = () => generateTotpCode(secret, { clock: () => now });
    const config = { clock: () => now };
    let id: string;

    beforeEach(async () => {
      id = (await createActiveUser(svc, "alice", "Password1")).id;
      await svc.addMfaMethod(id, { name: "totp", confirmed: false, value: secret });
    });

    it("confirms the method: the next sign-in asks for it", async () => {
      await svc.verifyTotpSetupCode(id, code(), config);
      expect((await svc.getUser(id)).mfa.methods).toEqual([
        { name: "totp", confirmed: true, value: secret },
      ]);
      expect((await svc.login("alice", "Password1")).mfaRequired).toBe(true);
      await svc.verifyMfa(id, code(), config);
    });

    it("drops the trusted devices with the first factor, as confirmMfaMethod does", async () => {
      await svc.addTrustedDevice(id, { token: "t", issuedAt: now, expiresAt: now + 1000 });
      await svc.verifyTotpSetupCode(id, code(), config);
      expect((await svc.getUser(id)).trustedDevices).toEqual([]);
    });

    it("confirms nothing on a wrong code", async () => {
      const wrong = code() === "000000" ? "000001" : "000000";
      await expect(svc.verifyTotpSetupCode(id, wrong, config)).rejects.toMatchObject({
        type: "MFA_INVALID",
      });
      expect((await svc.getUser(id)).mfa.methods[0].confirmed).toBe(false);
    });

    it("does not confirm a secret that replaced the verified one meanwhile", async () => {
      const other = { name: "totp", confirmed: false, value: generateTotpSecret() };
      const withCas = store.withCas.bind(store);
      store.withCas = async (...args) => {
        await store.update(id, { set: { mfa: { methods: [other] } } });
        return withCas(...args);
      };
      await expect(svc.verifyTotpSetupCode(id, code(), config)).rejects.toMatchObject({
        type: "MFA_INVALID",
      });
      expect((await svc.getUser(id)).mfa.methods).toEqual([other]);
    });

    it("throws MFA_NOT_CONFIGURED once the method is confirmed", async () => {
      await svc.verifyTotpSetupCode(id, code(), config);
      await expect(svc.verifyTotpSetupCode(id, code(), config)).rejects.toMatchObject({
        type: "MFA_NOT_CONFIGURED",
      });
    });
  });

  // WHY: the clock of the service (1970 here) is every "now" it reads; a test
  // of an app moves that one, and the codes of its users have to follow.
  it("checks TOTP codes at the time of its clock; one given per call wins", async () => {
    const secret = generateTotpSecret();
    const { id } = await createActiveUser(svc, "alice", "Password1");
    await svc.addMfaMethod(id, { name: "totp", confirmed: false, value: secret });
    const at = (time: number) => generateTotpCode(secret, { clock: () => time });
    await svc.verifyTotpSetupCode(id, at(now));
    await svc.verifyMfa(id, at(now));
    now += 60_000;
    await svc.verifyMfa(id, at(now), { window: 0 });
    const later = now + 600_000;
    await svc.verifyMfa(id, at(later), { clock: () => later });
  });

  describe("getPasswordHasher", () => {
    it("should return the hasher instance", () => {
      expect(svc.getPasswordHasher()).toBeDefined();
    });
  });

  describe("getConfig", () => {
    it("should return resolved configuration", () => {
      const config = svc.getConfig();
      expect(config.password.scryptN).toBe(1024);
      // No `lockout` passed: the locking default.
      expect(config.lockout).toEqual({ threshold: 10, duration: 15 * 60_000 });
      expect(typeof config.clock).toBe("function");
    });
  });

  describe("setPassword", () => {
    it("should mark isInitial as false and update lastChanged", async () => {
      const alice = await svc.createUser("alice");
      const before = await svc.getUser(alice.id);
      expect(before.password.isInitial).toBe(true);

      now += 1000;
      await svc.setPassword(alice.id, "newpass123");
      const after = await svc.getUser(alice.id);
      expect(after.password.isInitial).toBe(false);
      expect(after.password.lastChanged).toBe(now);
    });
  });

  describe("verifyPassword edge cases", () => {
    it("should throw NOT_FOUND for unknown user", async () => {
      try {
        await svc.verifyPassword("unknown", "pass");
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("NOT_FOUND");
      }
    });
  });

  describe("login with unconfirmed MFA only", () => {
    it("should return mfaRequired false when all MFA methods are unconfirmed", async () => {
      const alice = await createActiveUser(svc, "alice", "pass123");
      await svc.addMfaMethod(alice.id, { name: "totp", confirmed: false, value: "SECRET" });
      const result = await svc.login("alice", "pass123");
      expect(result.mfaRequired).toBe(false);
    });
  });

  describe("setMfaAutoSend edge cases", () => {
    it("should throw NOT_FOUND for unknown user", async () => {
      try {
        await svc.setMfaAutoSend("unknown", true);
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("NOT_FOUND");
      }
    });
  });

  describe("verifyMfa", () => {
    let mfaSvc: UserService;
    let secret: string;
    let aliceId: string;

    beforeEach(async () => {
      mfaSvc = new UserService(store, {
        password: { ...FAST_SCRYPT },
        lockout: { threshold: 3, duration: 60000 },
        clock: () => now,
      });
      const alice = await createActiveUser(mfaSvc, "alice", "pass123");
      aliceId = alice.id;
      secret = generateTotpSecret();
      await mfaSvc.addMfaMethod(aliceId, { name: "totp", confirmed: true, value: secret });
    });

    it("should accept a valid TOTP code", async () => {
      const code = generateTotpCode(secret, { clock: () => now });
      await mfaSvc.verifyMfa(aliceId, code, { clock: () => now });
    });

    it("should throw MFA_INVALID on a wrong code", async () => {
      try {
        await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("MFA_INVALID");
      }
    });

    it("should throw MFA_NOT_CONFIGURED when user has no confirmed TOTP", async () => {
      await mfaSvc.removeMfaMethod(aliceId, "totp");
      try {
        await mfaSvc.verifyMfa(aliceId, "123456", { clock: () => now });
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("MFA_NOT_CONFIGURED");
      }
    });

    it("should increment failedLoginAttempts on wrong code", async () => {
      try {
        await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
      } catch {}
      try {
        await mfaSvc.verifyMfa(aliceId, "111111", { clock: () => now });
      } catch {}
      const user = await mfaSvc.getUser(aliceId);
      expect(user.account.failedLoginAttempts).toBe(2);
    });

    it("should lock the account after threshold MFA failures", async () => {
      for (let i = 0; i < 3; i++) {
        try {
          await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
        } catch {}
      }
      const user = await mfaSvc.getUser(aliceId);
      expect(user.account.locked).toBe(true);
      expect(user.account.lockReason).toBe("Too many login attempts");
      expect(user.account.lockEnds).toBe(now + 60000);
    });

    it("should surface lockEnds in MFA_INVALID details when the failure trips the lock", async () => {
      try {
        await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
      } catch {}
      try {
        await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
      } catch {}
      try {
        await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("MFA_INVALID");
        expect((e as UserAuthError).details?.lockEnds).toBe(now + 60000);
      }
    });

    it("should throw LOCKED on subsequent attempts when account is already locked", async () => {
      for (let i = 0; i < 3; i++) {
        try {
          await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
        } catch {}
      }
      try {
        await mfaSvc.verifyMfa(aliceId, "999999", { clock: () => now });
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("LOCKED");
      }
    });

    it("should reset failedLoginAttempts on successful verification", async () => {
      try {
        await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
      } catch {}
      try {
        await mfaSvc.verifyMfa(aliceId, "111111", { clock: () => now });
      } catch {}
      const code = generateTotpCode(secret, { clock: () => now });
      await mfaSvc.verifyMfa(aliceId, code, { clock: () => now });
      const user = await mfaSvc.getUser(aliceId);
      expect(user.account.failedLoginAttempts).toBe(0);
    });

    it("should share the failure counter with login (one threshold across both factors)", async () => {
      // Two wrong passwords + one wrong MFA = 3 total → lock.
      try {
        await mfaSvc.login("alice", "wrong");
      } catch {}
      try {
        await mfaSvc.login("alice", "wrong");
      } catch {}
      try {
        await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
      } catch {}
      const user = await mfaSvc.getUser(aliceId);
      expect(user.account.locked).toBe(true);
    });

    it("should auto-unlock after lock duration expires before verifying", async () => {
      for (let i = 0; i < 3; i++) {
        try {
          await mfaSvc.verifyMfa(aliceId, "000000", { clock: () => now });
        } catch {}
      }
      now += 61000;
      const code = generateTotpCode(secret, { clock: () => now });
      await mfaSvc.verifyMfa(aliceId, code, { clock: () => now });
      const user = await mfaSvc.getUser(aliceId);
      expect(user.account.locked).toBe(false);
    });

    it("should throw NOT_FOUND for unknown user", async () => {
      try {
        await mfaSvc.verifyMfa("unknown", "123456", { clock: () => now });
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("NOT_FOUND");
      }
    });

    it("rejects a same-window TOTP replay (RFC 6238 SHOULD)", async () => {
      // An attacker who observes a freshly-used code (network sniff, malicious
      // browser ext, shoulder-surf) must not be able to reuse it within the
      // live 30 s window. The replay surfaces as MFA_INVALID — same UX as a
      // wrong code, so we don't leak "replayed" vs "wrong" to the attacker.
      const code = generateTotpCode(secret, { clock: () => now });
      await mfaSvc.verifyMfa(aliceId, code, { clock: () => now });
      try {
        await mfaSvc.verifyMfa(aliceId, code, { clock: () => now });
        expect.unreachable();
      } catch (e) {
        expect((e as UserAuthError).type).toBe("MFA_INVALID");
      }
      const user = await mfaSvc.getUser(aliceId);
      expect(user.account.failedLoginAttempts).toBe(1);
    });
  });

  /** Shared fixture for the trust + recognition suites: secret-configured
   * service over `store` with a test-controlled clock. */
  function makeDeviceSvc(store: UserStoreMemory, clock: () => number): UserService {
    return new UserService(store, {
      password: { ...FAST_SCRYPT },
      clock,
      deviceTrust: { secret: "unit-test-secret" },
    });
  }

  describe("trustedDevices", () => {
    let dtNow: number;
    let dtStore: UserStoreMemory;
    let dtSvc: UserService;
    let aliceId: string;

    beforeEach(async () => {
      dtNow = 1000000;
      dtStore = new UserStoreMemory();
      dtSvc = makeDeviceSvc(dtStore, () => dtNow);
      const alice = await createActiveUser(dtSvc, "alice", "Password1!");
      aliceId = alice.id;
    });

    it("issueTrustedDevice + addTrustedDevice + verifyTrustedDevice round-trips (no IP)", async () => {
      const rec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addTrustedDevice(aliceId, rec);
      expect(await dtSvc.verifyTrustedDevice(aliceId, rec.token)).toBe(true);
    });

    it("the first confirmed MFA method drops them; an unconfirmed or a further one does not", async () => {
      const remember = async () => {
        const rec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
        await dtSvc.addTrustedDevice(aliceId, rec);
      };
      const count = async () => (await dtSvc.listTrustedDevices(aliceId)).length;
      const email = { name: "email", value: "a@b.test" };
      await remember();
      await dtSvc.addMfaMethod(aliceId, { ...email, confirmed: false });
      expect(await count()).toBe(1);
      await dtSvc.confirmMfaMethod(aliceId, "email");
      expect(await count()).toBe(0);
      await remember();
      await dtSvc.addMfaMethod(aliceId, { name: "sms", value: "+15550001111", confirmed: true });
      await dtSvc.addMfaMethod(aliceId, { ...email, confirmed: true });
      expect(await count()).toBe(1);
      await dtSvc.removeMfaMethod(aliceId, "sms");
      await dtSvc.removeMfaMethod(aliceId, "email");
      await dtSvc.addMfaMethod(aliceId, { ...email, confirmed: true });
      expect(await count()).toBe(0);
    });

    it("issueTrustedDevice + verifyTrustedDevice round-trips with IP binding", async () => {
      const rec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000, ip: "10.0.0.1" });
      await dtSvc.addTrustedDevice(aliceId, rec);
      expect(await dtSvc.verifyTrustedDevice(aliceId, rec.token, "10.0.0.1")).toBe(true);
      // Wrong IP rejected — HMAC payload differs AND record IP differs.
      expect(await dtSvc.verifyTrustedDevice(aliceId, rec.token, "10.0.0.2")).toBe(false);
    });

    it("verifyTrustedDevice returns false for a forged signature", async () => {
      const rec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addTrustedDevice(aliceId, rec);
      const [raw] = rec.token.split(".");
      const fake = `${raw}.${"0".repeat(64)}`;
      expect(await dtSvc.verifyTrustedDevice(aliceId, fake)).toBe(false);
    });

    it("verifyTrustedDevice returns false when token signature is valid but no record persisted", async () => {
      const rec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
      // NB: NOT calling addTrustedDevice — signature would verify but record is absent.
      expect(await dtSvc.verifyTrustedDevice(aliceId, rec.token)).toBe(false);
    });

    it("verifyTrustedDevice returns false after expiry (clock advanced past expiresAt)", async () => {
      const rec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addTrustedDevice(aliceId, rec);
      dtNow += 60_001;
      expect(await dtSvc.verifyTrustedDevice(aliceId, rec.token)).toBe(false);
    });

    it("revokeTrustedDevice removes the matching record (subsequent verify false)", async () => {
      const rec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addTrustedDevice(aliceId, rec);
      expect(await dtSvc.verifyTrustedDevice(aliceId, rec.token)).toBe(true);
      await dtSvc.revokeTrustedDevice(aliceId, rec.token);
      expect(await dtSvc.verifyTrustedDevice(aliceId, rec.token)).toBe(false);
    });

    it("revokeTrustedDevice is a no-op for an unknown token (does not throw, leaves siblings)", async () => {
      const rec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addTrustedDevice(aliceId, rec);
      await dtSvc.revokeTrustedDevice(aliceId, "no-such-token.sig");
      expect(await dtSvc.verifyTrustedDevice(aliceId, rec.token)).toBe(true);
    });

    it("listTrustedDevices returns all persisted records in insertion order", async () => {
      const r1 = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000, name: "macbook" });
      await dtSvc.addTrustedDevice(aliceId, r1);
      const r2 = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000, name: "phone" });
      await dtSvc.addTrustedDevice(aliceId, r2);
      const list = await dtSvc.listTrustedDevices(aliceId);
      expect(list.length).toBe(2);
      expect(list[0].name).toBe("macbook");
      expect(list[1].name).toBe("phone");
    });

    it("REGRESSION — concurrent addTrustedDevice must not lose a record", async () => {
      // Two devices opting in to "remember me" at the same instant: both
      // records must land. Pre-OCC the read-modify-write of trustedDevices[]
      // could drop one because both reads saw the empty list.
      const r1 = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000, name: "macbook" });
      const r2 = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000, name: "phone" });
      await Promise.all([dtSvc.addTrustedDevice(aliceId, r1), dtSvc.addTrustedDevice(aliceId, r2)]);
      const list = await dtSvc.listTrustedDevices(aliceId);
      const names = list.map((r) => r.name);
      expect(names).toHaveLength(2);
      expect(names).toContain("macbook");
      expect(names).toContain("phone");
    });

    // WHY: a trusted device skips MFA. A password reset or change after a
    // compromise must not leave the attacker's remembered device able to skip
    // the second factor once they learn the new password.
    it.each(["changePassword", "setPassword"] as const)(
      "%s drops every trusted device (the seen-device ledger is not an MFA bypass and stays)",
      async (method) => {
        const r1 = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000, name: "macbook" });
        const r2 = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000, name: "phone" });
        await dtSvc.addTrustedDevice(aliceId, r1);
        await dtSvc.addTrustedDevice(aliceId, r2);
        const seen = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 });
        await dtSvc.addSeenDevice(aliceId, seen);

        if (method === "changePassword") {
          await dtSvc.changePassword(aliceId, "Password1!", "NewPassword2!");
        } else {
          await dtSvc.setPassword(aliceId, "NewPassword2!");
        }

        expect(await dtSvc.listTrustedDevices(aliceId)).toEqual([]);
        expect(await dtSvc.verifyTrustedDevice(aliceId, r1.token)).toBe(false);
        expect(await dtSvc.verifyTrustedDevice(aliceId, r2.token)).toBe(false);
        expect(await dtSvc.verifySeenDevice(aliceId, seen.token)).toBe(true);
      },
    );

    // WHY: a custom user model or store may have no `trustedDevices` column;
    // a password change of a user who never remembered a device must not
    // write one.
    it("a password change of a user without trusted devices writes no `trustedDevices`", async () => {
      const patches: Array<Record<string, unknown>> = [];
      const originalUpdate = dtStore.update.bind(dtStore);
      dtStore.update = async (id, patch) => {
        patches.push(patch.set ?? {});
        return originalUpdate(id, patch);
      };
      await dtSvc.setPassword(aliceId, "NewPassword2!");
      await dtSvc.changePassword(aliceId, "NewPassword2!", "NewPassword3!");
      const passwordWrites = patches.filter((set) => "password" in set);
      expect(passwordWrites).toHaveLength(2);
      for (const set of passwordWrites) expect(set).not.toHaveProperty("trustedDevices");
    });

    it("a refused password change leaves the remembered devices in place", async () => {
      const rec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addTrustedDevice(aliceId, rec);
      await expect(dtSvc.changePassword(aliceId, "wrong", "NewPassword2!")).rejects.toMatchObject({
        type: "INVALID_CREDENTIALS",
      });
      expect(await dtSvc.verifyTrustedDevice(aliceId, rec.token)).toBe(true);
    });

    it("issueTrustedDevice throws clearly when deviceTrust.secret is not configured", () => {
      const noSecretSvc = new UserService(new UserStoreMemory(), {
        password: { ...FAST_SCRYPT },
      });
      expect(() => noSecretSvc.issueTrustedDevice("alice", { ttlMs: 60_000 })).toThrow(
        /deviceTrust\.secret/,
      );
    });

    it("verifyTrustedDevice throws clearly when deviceTrust.secret is not configured", async () => {
      const noSecretSvc = new UserService(new UserStoreMemory(), {
        password: { ...FAST_SCRYPT },
      });
      await expect(noSecretSvc.verifyTrustedDevice("alice", "x.y")).rejects.toThrow(
        /deviceTrust\.secret/,
      );
    });

    it("HMAC depends on the secret — a record signed by one secret cannot be verified by another", async () => {
      const recA = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
      const otherSvc = new UserService(dtStore, {
        password: { ...FAST_SCRYPT },
        clock: () => dtNow,
        deviceTrust: { secret: "different-secret" },
      });
      await dtSvc.addTrustedDevice(aliceId, recA);
      expect(await otherSvc.verifyTrustedDevice(aliceId, recA.token)).toBe(false);
    });
  });

  describe("seenDevices", () => {
    let dtNow: number;
    let dtStore: UserStoreMemory;
    let dtSvc: UserService;
    let aliceId: string;

    beforeEach(async () => {
      dtNow = 1000000;
      dtStore = new UserStoreMemory();
      dtSvc = makeDeviceSvc(dtStore, () => dtNow);
      const alice = await createActiveUser(dtSvc, "alice", "Password1!");
      aliceId = alice.id;
    });

    it("issueSeenDevice + addSeenDevice + verifySeenDevice round-trips (no slide)", async () => {
      const rec = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addSeenDevice(aliceId, rec);
      expect(await dtSvc.verifySeenDevice(aliceId, rec.token)).toBe(true);
    });

    it("verifySeenDevice returns false for a forged signature", async () => {
      const rec = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addSeenDevice(aliceId, rec);
      const [raw] = rec.token.split(".");
      const fake = `${raw}.${"0".repeat(64)}`;
      expect(await dtSvc.verifySeenDevice(aliceId, fake)).toBe(false);
    });

    it("verifySeenDevice returns false when token signature is valid but no record persisted", async () => {
      const rec = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 });
      // NB: NOT calling addSeenDevice — signature would verify but record is absent.
      expect(await dtSvc.verifySeenDevice(aliceId, rec.token)).toBe(false);
    });

    it("domain separation — a TRUST token never verifies as a SEEN token, and vice versa", async () => {
      // The two ledgers carry different stakes (MFA bypass vs notification
      // suppression); a leaked recognition cookie must never unlock trust.
      const trustRec = dtSvc.issueTrustedDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addTrustedDevice(aliceId, trustRec);
      expect(await dtSvc.verifySeenDevice(aliceId, trustRec.token)).toBe(false);

      const seenRec = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addSeenDevice(aliceId, seenRec);
      expect(await dtSvc.verifyTrustedDevice(aliceId, seenRec.token)).toBe(false);
    });

    it("verifySeenDevice returns false after expiry (clock advanced past expiresAt)", async () => {
      const rec = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addSeenDevice(aliceId, rec);
      dtNow += 60_001;
      expect(await dtSvc.verifySeenDevice(aliceId, rec.token)).toBe(false);
    });

    it("slideTtlMs slides expiry — token outlives its ORIGINAL expiresAt after a verified hit", async () => {
      const rec = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addSeenDevice(aliceId, rec);
      expect(await dtSvc.verifySeenDevice(aliceId, rec.token, { slideTtlMs: 120_000 })).toBe(true);
      // Past the original window (issuedAt + 60s) but inside the slid one.
      dtNow += 90_000;
      expect(await dtSvc.verifySeenDevice(aliceId, rec.token)).toBe(true);
    });

    it("cap + LRU eviction — 6th add evicts the smallest-expiresAt record, 5 most-recent survive", async () => {
      const records = [];
      for (let i = 0; i < 6; i++) {
        // Distinct expiresAt per record: each later add expires later.
        const rec = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 + i * 1000, name: `dev-${i}` });
        records.push(rec);
        await dtSvc.addSeenDevice(aliceId, rec);
      }
      const list = await dtSvc.listSeenDevices(aliceId);
      expect(list.length).toBe(5);
      const names = list.map((r) => r.name);
      expect(names).not.toContain("dev-0"); // least-recently-verified evicted
      for (let i = 1; i < 6; i++) expect(names).toContain(`dev-${i}`);
    });

    it("cap enforcement drops EXPIRED records before evicting healthy ones", async () => {
      // 5 healthy + 1 expired = over cap; the expired one must go first,
      // leaving all 5 healthy records intact.
      const shortLived = dtSvc.issueSeenDevice(aliceId, { ttlMs: 1000, name: "stale" });
      await dtSvc.addSeenDevice(aliceId, shortLived);
      dtNow += 2000; // shortLived is now expired
      for (let i = 0; i < 5; i++) {
        const rec = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 + i * 1000, name: `dev-${i}` });
        await dtSvc.addSeenDevice(aliceId, rec);
      }
      const list = await dtSvc.listSeenDevices(aliceId);
      expect(list.length).toBe(5);
      const names = list.map((r) => r.name);
      expect(names).not.toContain("stale");
      for (let i = 0; i < 5; i++) expect(names).toContain(`dev-${i}`);
    });

    it("revokeSeenDevices clears the whole ledger — subsequent verify false", async () => {
      const rec = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000 });
      await dtSvc.addSeenDevice(aliceId, rec);
      expect(await dtSvc.verifySeenDevice(aliceId, rec.token)).toBe(true);
      await dtSvc.revokeSeenDevices(aliceId);
      expect(await dtSvc.verifySeenDevice(aliceId, rec.token)).toBe(false);
      expect(await dtSvc.listSeenDevices(aliceId)).toEqual([]);
    });

    it("revokeSeenDevices is a no-op on a user with no ledger (does not throw)", async () => {
      await dtSvc.revokeSeenDevices(aliceId);
      expect(await dtSvc.listSeenDevices(aliceId)).toEqual([]);
    });

    it("issueSeenDevice throws clearly when deviceTrust.secret is not configured", () => {
      const noSecretSvc = new UserService(new UserStoreMemory(), {
        password: { ...FAST_SCRYPT },
      });
      expect(() => noSecretSvc.issueSeenDevice("alice", { ttlMs: 60_000 })).toThrow(
        /deviceTrust\.secret/,
      );
    });

    it("verifySeenDevice throws clearly when deviceTrust.secret is not configured", async () => {
      const noSecretSvc = new UserService(new UserStoreMemory(), {
        password: { ...FAST_SCRYPT },
      });
      await expect(noSecretSvc.verifySeenDevice("alice", "x.y")).rejects.toThrow(
        /deviceTrust\.secret/,
      );
    });

    it("hasDeviceTrustSecret lets the workflow layer degrade gracefully (false without, true with)", () => {
      const noSecretSvc = new UserService(new UserStoreMemory(), {
        password: { ...FAST_SCRYPT },
      });
      expect(noSecretSvc.hasDeviceTrustSecret()).toBe(false);
      expect(dtSvc.hasDeviceTrustSecret()).toBe(true);
    });

    it("REGRESSION — concurrent addSeenDevice must not lose a record (CAS)", async () => {
      // Two logins from different devices at the same instant: both
      // recognition records must land despite the read-modify-write.
      const r1 = dtSvc.issueSeenDevice(aliceId, { ttlMs: 60_000, name: "macbook" });
      const r2 = dtSvc.issueSeenDevice(aliceId, { ttlMs: 61_000, name: "phone" });
      await Promise.all([dtSvc.addSeenDevice(aliceId, r1), dtSvc.addSeenDevice(aliceId, r2)]);
      const names = (await dtSvc.listSeenDevices(aliceId)).map((r) => r.name);
      expect(names).toHaveLength(2);
      expect(names).toContain("macbook");
      expect(names).toContain("phone");
    });
  });

  describe("correspondence email", () => {
    describe("setVerifiedEmail", () => {
      it("round-trips through getUser and survives alongside other account fields", async () => {
        const alice = await createActiveUser(svc, "alice", "pass123");
        await svc.login("alice", "pass123"); // stamps account.lastLogin
        await svc.setVerifiedEmail(alice.id, "proved@example.com");
        const user = await svc.getUser(alice.id);
        expect(user.account.verifiedEmail).toBe("proved@example.com");
        // Deep-merge: sibling account fields untouched.
        expect(user.account.active).toBe(true);
        expect(user.account.lastLogin).toBe(now);
      });

      it("overwrites the previous address on a later inbox proof", async () => {
        const alice = await createActiveUser(svc, "alice", "pass123");
        await svc.setVerifiedEmail(alice.id, "first@example.com");
        await svc.setVerifiedEmail(alice.id, "second@example.com");
        const user = await svc.getUser(alice.id);
        expect(user.account.verifiedEmail).toBe("second@example.com");
      });

      it("should throw NOT_FOUND for unknown user", async () => {
        try {
          await svc.setVerifiedEmail("unknown", "x@example.com");
          expect.unreachable();
        } catch (e) {
          expect((e as UserAuthError).type).toBe("NOT_FOUND");
        }
      });
    });

    describe("getCorrespondenceEmail", () => {
      type Extras = { contactEmail?: string };
      let emailStore: UserStoreMemory<Extras>;
      let emailSvc: UserService<Extras>;

      beforeEach(() => {
        emailStore = new UserStoreMemory<Extras>();
        emailSvc = new UserService<Extras>(emailStore, {
          password: { ...FAST_SCRYPT },
          clock: () => now,
          emailField: "contactEmail",
        });
      });

      it("PROVEN-first: verifiedEmail beats both the MFA method and the emailField column", async () => {
        const alice = await emailSvc.createUser("alice", "pass123", {
          contactEmail: "column@example.com",
        });
        await emailSvc.setVerifiedEmail(alice.id, "proved@example.com");
        await emailSvc.addMfaMethod(alice.id, {
          name: "email",
          confirmed: true,
          value: "mfa@example.com",
        });
        const user = await emailSvc.getUser(alice.id);
        expect(await emailSvc.getCorrespondenceEmail(user)).toBe("proved@example.com");
      });

      it("confirmed email MFA (also proven) beats the UNPROVEN column when verifiedEmail is absent", async () => {
        const alice = await emailSvc.createUser("alice", "pass123", {
          contactEmail: "column@example.com",
        });
        await emailSvc.addMfaMethod(alice.id, {
          name: "email",
          confirmed: true,
          value: "mfa@example.com",
        });
        const user = await emailSvc.getUser(alice.id);
        expect(await emailSvc.getCorrespondenceEmail(user)).toBe("mfa@example.com");
      });

      it("falls back to the emailField column as the last resort (app-canonical, unproven)", async () => {
        const alice = await emailSvc.createUser("alice", "pass123", {
          contactEmail: "column@example.com",
        });
        const user = await emailSvc.getUser(alice.id);
        expect(await emailSvc.getCorrespondenceEmail(user)).toBe("column@example.com");
      });

      it("empty-string column never satisfies the chain", async () => {
        const alice = await emailSvc.createUser("alice", "pass123", { contactEmail: "" });
        const user = await emailSvc.getUser(alice.id);
        expect(await emailSvc.getCorrespondenceEmail(user)).toBeUndefined();
      });

      it("ignores an UNCONFIRMED email MFA method (confirmed-only) — undefined", async () => {
        const alice = await emailSvc.createUser("alice", "pass123");
        await emailSvc.addMfaMethod(alice.id, {
          name: "email",
          confirmed: false,
          value: "unconfirmed@example.com",
        });
        const user = await emailSvc.getUser(alice.id);
        expect(await emailSvc.getCorrespondenceEmail(user)).toBeUndefined();
      });

      it("returns undefined when no source yields an address", async () => {
        const alice = await emailSvc.createUser("alice", "pass123");
        const user = await emailSvc.getUser(alice.id);
        expect(await emailSvc.getCorrespondenceEmail(user)).toBeUndefined();
      });

      it("never reads the column without emailField config — even when the row carries it", async () => {
        // `svc` (outer scope) has NO emailField; the column value must be invisible.
        const plainSvc = new UserService<Extras>(new UserStoreMemory<Extras>(), {
          password: { ...FAST_SCRYPT },
          clock: () => now,
        });
        const alice = await plainSvc.createUser("alice", "pass123", {
          contactEmail: "column@example.com",
        });
        await plainSvc.setVerifiedEmail(alice.id, "proved@example.com");
        const user = await plainSvc.getUser(alice.id);
        expect(await plainSvc.getCorrespondenceEmail(user)).toBe("proved@example.com");
      });
    });
  });
});
