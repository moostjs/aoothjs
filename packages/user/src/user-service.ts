import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { UserAuthError } from "./errors";
import { generateRecoveryCodes, hashRecoveryCode } from "./mfa/recovery-codes";
import { verifyTotpCode } from "./mfa/totp";
import { PasswordHasher, scryptCost } from "./password/hasher";
import { checkPasskeyConfig } from "./passkey/config";
import { passkeyInvalid } from "./passkey/refusal";
import type {
  PasskeyAddOptions,
  PasskeyAnswer,
  PasskeyChallenge,
  PasskeyConfig,
  PasskeyDescriptor,
  PasskeyInfo,
  PasskeyLoginOptions,
  PasskeyLoginResult,
  PasskeyRecord,
  PasskeyRequest,
} from "./passkey/types";
import {
  checkPasskeySignature,
  PASSKEY_ALGORITHMS,
  readPasskeyAssertion,
  verifyPasskeyRegistration,
} from "./passkey/verify";
import { normalizePolicies, PasswordPolicy } from "./password/policy";
import type {
  DeepPartial,
  LockStatus,
  LockoutConfig,
  LockoutOverride,
  LoginResult,
  MfaData,
  MfaMethod,
  MfaMethodInfo,
  PasswordConfig,
  PasswordData,
  PasswordPolicyDef,
  PolicyCheckResult,
  TotpConfig,
  TransferablePolicy,
  TrustedDeviceRecord,
  UserCredentials,
  UserServiceConfig,
  UserStoreUpdate,
} from "./types";
import { UserStore } from "./store/user-store";
import { maskMfaValue } from "./utils";

interface ResolvedConfig {
  password: Required<Omit<PasswordConfig, "policies">> & { policies: PasswordPolicy[] };
  lockout: Required<LockoutConfig>;
  clock: () => number;
  deviceTrust?: { secret: string };
  emailField?: string;
  passkeys?: PasskeyConfig;
  recoveryCodes?: boolean;
}

/** The lockout when `UserServiceConfig.lockout` is omitted: 10 failures lock for 15 minutes. */
const DEFAULT_LOCKOUT: Required<LockoutConfig> = { threshold: 10, duration: 15 * 60_000 };

function resolveConfig(config?: UserServiceConfig): ResolvedConfig {
  const cost = scryptCost(config?.password);
  return {
    password: {
      pepper: config?.password?.pepper ?? "",
      historyLength: config?.password?.historyLength ?? 0,
      scryptN: cost.N,
      scryptR: cost.r,
      scryptP: cost.p,
      keyLength: config?.password?.keyLength ?? 64,
      policies: normalizePolicies(config?.password?.policies),
      maxAgeMs: config?.password?.maxAgeMs ?? 0,
    },
    // An explicit `lockout` object keeps its own defaults (threshold 0 = off,
    // duration 0 = permanent); only an omitted one gets the locking default.
    lockout: config?.lockout
      ? { threshold: config.lockout.threshold ?? 0, duration: config.lockout.duration ?? 0 }
      : { ...DEFAULT_LOCKOUT },
    clock: config?.clock ?? Date.now,
    ...(config?.deviceTrust && { deviceTrust: config.deviceTrust }),
    ...(config?.emailField && { emailField: config.emailField }),
    ...(config?.passkeys && { passkeys: checkPasskeyConfig(config.passkeys) }),
    ...(config?.recoveryCodes && { recoveryCodes: true }),
  };
}

// ---- device-trust helpers ----
// Token format: `<raw 32-byte hex>.<hmac-sha256(userId|raw|ip-or-empty)>`.
// The HMAC ties the token to the user (and optionally the IP); the persisted
// record enforces expiry + IP binding on top.
const DEVICE_TRUST_TOKEN_BYTES = 32;
const DEVICE_TRUST_SEPARATOR = ".";
// Recognition ledger cap — beyond this, least-recently-verified records
// (smallest `expiresAt`) are evicted on `addSeenDevice`. Exported so callers
// that pass an explicit cap (e.g. the auth-moost opts merge) share one default.
export const SEEN_DEVICES_DEFAULT_CAP = 5;

// ---- passkey limits ----
/** `mfa.defaultMethod` of an account that wants to be asked for a passkey first. */
const PASSKEY_FACTOR = "passkey";
/** The most passkeys an account can have. */
export const MAX_PASSKEYS = 20;
const MAX_PASSKEY_NAME = 100;
/** How long a sign-in form may wait with its challenge: the browser's autofill starts with the form. */
const PASSKEY_FORM_TTL_MS = 60 * 60_000;
/** The same for a user who is in the middle of a step: adding, second factor, proof. */
const PASSKEY_STEP_TTL_MS = 10 * 60_000;
/** How long a used challenge is remembered after its end (clocks of several instances). */
const PASSKEY_USED_GRACE_MS = 60_000;
/** Compare-and-set rounds: what a user has just shown or proven must not be lost to another write. */
const FACTOR_CAS = { maxAttempts: 10 };

function signDeviceTrust(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

// Domain-separated HMAC payloads — kept adjacent so it stays obvious the two
// token kinds can never be interchangeable (trust skips MFA; seen only
// suppresses the new-sign-in notification).
function trustedDevicePayload(userId: string, raw: string, ip?: string): string {
  return `${userId}|${raw}|${ip ?? ""}`;
}

function seenDevicePayload(userId: string, raw: string): string {
  return `seen|${userId}|${raw}`;
}

function parseDeviceTrustToken(token: string): { raw: string; sig: string } | undefined {
  const sepIdx = token.lastIndexOf(DEVICE_TRUST_SEPARATOR);
  if (sepIdx <= 0) return undefined;
  return { raw: token.slice(0, sepIdx), sig: token.slice(sepIdx + 1) };
}

function deviceTrustSafeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** The patch of an MFA method added or confirmed: what the first factor of an account drops goes along. */
function mfaMethodsPatch(user: UserCredentials, methods: MfaMethod[]) {
  const first = !user.mfa.methods.some((m) => m.confirmed) && methods.some((m) => m.confirmed);
  return {
    mfa: { methods },
    ...(first && user.trustedDevices?.length ? { trustedDevices: [] } : {}),
    ...codesWithoutFactor(user, { methods }),
  };
}

/** Whether the account has a second factor. Recovery codes are none. */
function hasFactor(user: Pick<UserCredentials, "mfa" | "passkeys">): boolean {
  return !!user.passkeys?.length || user.mfa.methods.some((m) => m.confirmed);
}

/**
 * `recoveryCodes: []` when `user` has no second factor before or after a change
 * of its factors: the codes stand in for a factor, so they go with the last one,
 * and none may be waiting when a new first one comes. Written only when the row
 * has some, so a model without the column never receives it.
 */
function codesWithoutFactor(
  user: UserCredentials,
  { methods = user.mfa.methods, passkeys = user.passkeys }: Partial<MfaData & UserCredentials>,
): Pick<UserCredentials, "recoveryCodes"> | undefined {
  if (!user.recoveryCodes?.length) return undefined;
  const after = { mfa: { ...user.mfa, methods }, passkeys };
  return hasFactor(user) && hasFactor(after) ? undefined : { recoveryCodes: [] };
}

/**
 * Orchestrates user credentials over a pluggable {@link UserStore}.
 *
 * Identity model: the stable surrogate **`id`** is the token subject. `getUser`
 * and every mutation/admin method are keyed by `id` (the value carried in the
 * session and returned by `useAuth().getUserId()`); only `login` (and other
 * handle-driven entry points) take a `username`/`email` login handle, resolved
 * via `UserStore.findByHandle`.
 */
export class UserService<T extends object = object> {
  protected readonly config: ResolvedConfig;
  protected readonly hasher: PasswordHasher;
  /** Moves on every store write through this service (start and end). */
  private writeEpoch = 0;
  private readonly writeListeners = new Set<(id: string | undefined) => void>();
  private readonly snapshots = new WeakMap<
    object,
    Map<string, { epoch: number; user: Promise<UserCredentials & T> }>
  >();

  constructor(
    protected readonly store: UserStore<T>,
    config?: UserServiceConfig,
  ) {
    this.config = resolveConfig({ ...config, emailField: config?.emailField ?? store.emailField });
    this.hasher = new PasswordHasher(this.config.password);
    this.store = observeWrites(store, {
      start: () => {
        this.writeEpoch++;
      },
      end: (id) => {
        this.writeEpoch++;
        // Every listener runs (one throwing must not skip, say, a cache
        // eviction); the first error is rethrown once all have run.
        let failure: { error: unknown } | undefined;
        for (const listener of this.writeListeners) {
          try {
            listener(id);
          } catch (error) {
            failure ??= { error };
          }
        }
        if (failure) throw failure.error;
      },
    });
  }

  /** The email handle column of the users table (`config.emailField`, else the store's). */
  get emailField(): string | undefined {
    return this.config.emailField;
  }

  /**
   * Subscribe to user writes made through this service (or its store): the
   * listener gets the written user's id once the write settles (`undefined`
   * when it cannot be told). E.g. evict a cross-request cache:
   * `users.onUserWrite((id) => arbacUserCache.invalidate(id))`.
   *
   * @returns unsubscribe
   */
  onUserWrite(listener: (id: string | undefined) => void): () => void {
    this.writeListeners.add(listener);
    return () => {
      this.writeListeners.delete(listener);
    };
  }

  /**
   * {@link getUser} memoized per `scope` — an object that lives as long as
   * one unit of work (typically the current event context): repeated reads of
   * the same user in that scope share one store read, until any write goes
   * through this service (then the next read is fresh). Rejections are not
   * kept. Writes made around this service are not seen — use `getUser` when
   * that matters.
   */
  getUserSnapshot(id: string, scope: object): Promise<UserCredentials & T> {
    let perScope = this.snapshots.get(scope);
    if (!perScope) {
      perScope = new Map();
      this.snapshots.set(scope, perScope);
    }
    const hit = perScope.get(id);
    if (hit && hit.epoch === this.writeEpoch) return hit.user;
    const entry = { epoch: this.writeEpoch, user: this.getUser(id) };
    perScope.set(id, entry);
    entry.user.catch(() => {
      if (perScope.get(id) === entry) perScope.delete(id);
    });
    return entry.user;
  }

  /**
   * Creates a user with `account.active: false`. The invite workflow relies
   * on this default (pending invitees stay inactive until they accept the
   * invite). For setup scripts / seeders / tests that
   * don't go through invite, follow up with `activateAccount(id)` or `login()`
   * will throw `UserAuthError("INACTIVE")` — which the login workflow
   * deliberately re-maps to `"Invalid credentials"` to avoid account
   * enumeration, so the failure is silent client-side.
   *
   * A stable `id` is minted here (server-managed surrogate, also the token
   * subject) and returned on the record, so callers can `auth.issue(user.id)`
   * without a re-read. Pass `id` via `extras` to override it.
   *
   * Without `password` the account gets a random one nobody knows (an invite,
   * a federated sign-in). An empty one throws `POLICY_VIOLATION`; the password
   * policies are not checked here.
   *
   * @param extras Optional partial user fields merged AFTER the base
   *   `UserCredentials` shape, so callers can populate consumer-specific
   *   required fields (e.g. `tenantId`) without subclassing the store.
   *   Because the merge is shallow and extras win, overlapping top-level
   *   keys (`id`, `email`, `account`, `mfa`, ...) replace the defaults
   *   entirely — pass nested objects with all required sub-fields if you
   *   intend to override them.
   */
  async createUser(
    username: string,
    password?: string,
    extras?: Partial<T>,
  ): Promise<UserCredentials & T> {
    if (password != null && !isPasswordText(password)) throw new UserAuthError("POLICY_VIOLATION");
    const pw = password ?? this.hasher.generatePassword();
    const hash = await this.hasher.hash(pw);

    const base: UserCredentials = {
      id: randomUUID(),
      username,
      password: {
        hash,
        history: [],
        lastChanged: this.config.clock(),
        isInitial: !password,
      },
      account: {
        active: false,
        locked: false,
        lockReason: "",
        lockEnds: 0,
        failedLoginAttempts: 0,
        lastLogin: 0,
      },
      mfa: {
        methods: [],
        defaultMethod: "",
        autoSend: false,
      },
    };

    const userData = { ...base, ...extras } as UserCredentials & T;
    await this.store.create(userData);
    return userData;
  }

  /** Read by the stable `id` (the token subject). */
  async getUser(id: string): Promise<UserCredentials & T> {
    const user = await this.store.findById(id);
    if (!user) throw new UserAuthError("NOT_FOUND");
    return user;
  }

  /**
   * Deterministic handle resolver — `username` exact, then `email` exact.
   * Returns `null` when nothing matches. Maps a login/recovery handle to a row;
   * `login` uses the same resolution.
   */
  async findByHandle(handle: string): Promise<(UserCredentials & T) | null> {
    return this.store.findByHandle(handle);
  }

  /**
   * The handle of `user` that `typed` names, as it is stored: a top-level text
   * column (`username`, an `@aooth.user.*` handle) equal to `typed` when both
   * are trimmed and lower-cased; `undefined` when there is none.
   *
   * Use it whenever a value someone typed (or a provider sent) becomes a place
   * to deliver to, or decides whose account a match is. A lookup alone does
   * not: a database may compare text loosely (MySQL's default collation finds
   * `ana@example.com` for `ana@éxample.com`), so the row `findByHandle` returns
   * can belong to someone other than the owner of the typed address.
   */
  storedHandle(user: UserCredentials & T, typed: string): string | undefined {
    const wanted = typed.trim().toLowerCase();
    if (!wanted) return undefined;
    for (const [column, value] of Object.entries(user)) {
      if (column === "id" || typeof value !== "string") continue;
      if (value.trim().toLowerCase() === wanted) return value;
    }
    return undefined;
  }

  /**
   * Permissive lookup — `id`, then `username`, then `email` (ordered, first
   * match). For internal / admin / recovery callers that may hold either an id
   * or a handle. NOT for the login path (use {@link login}/{@link findByHandle}).
   */
  async findByIdentifier(value: string): Promise<(UserCredentials & T) | null> {
    return this.store.findByIdentifier(value);
  }

  /**
   * Password sign-in: resolves `handle`, checks the account, verifies the
   * password, and on success stamps the login ({@link recordLogin}: sets
   * `lastLogin`, resets the failed count unless a second factor is due).
   *
   * The attempt is counted before the password is checked and given back when
   * it is right, so of any number of parallel guesses at most
   * `lockout.threshold` are ever checked — the rest get `LOCKED`.
   *
   * A lock set with {@link lockAccount} is told to the right password only: a
   * wrong one throws `INVALID_CREDENTIALS`, and so does every password once
   * `lockout.threshold` wrong ones were checked during the lock. Wrong
   * passwords never change such a lock.
   *
   * A right password whose stored hash cost less than the configured scrypt
   * parameters is hashed again with those (the password stays the same:
   * `lastChanged`, history, sessions and trusted devices are not touched).
   *
   * `opts.recordLogin: false` verifies without stamping, so `lastLogin` and
   * the failed count are left as they were (a lapsed lock is still lifted) — for
   * a caller that completes the sign-in later (MFA, a forced password change …)
   * and calls `recordLogin(id)` only then, so an abandoned attempt records
   * no login. `firstLogin` is reported either way.
   *
   * `mfaRequired`: the account has a confirmed MFA method or a passkey, so the
   * password alone is not enough ({@link verifyMfa}, {@link passkeyLoginOptions}
   * with the user's id, or {@link verifyRecoveryCode}). Recovery codes alone never
   * set it.
   */
  async login(
    handle: string,
    password: string,
    lockoutOverride?: LockoutOverride,
    opts?: { recordLogin?: boolean },
  ): Promise<LoginResult<T>> {
    const found = await this.store.findByHandle(handle);
    // Every early exit still spends one password hash: response time must not
    // tell an unknown / inactive / locked account from a wrong password. An
    // unknown handle takes its attempt on an id no account has, for the same
    // read.
    let attempt: Attempt<T>;
    try {
      attempt = await this.takeAttempt(found?.id ?? NO_ACCOUNT_ID, lockoutOverride, PASSWORD);
    } catch (err) {
      await this.burnPasswordHash(password);
      throw err;
    }
    const { user } = attempt;

    if (await this.isPasswordOf(user, password)) {
      await this.releaseAttempt(user.id, attempt);
      if (attempt.lockedByHand) throw lockedError(user.account);
      await this.upgradeHash(user, password);
      const mfaRequired = hasFactor(user);
      // Read before the stamp below overwrites it.
      const firstLogin = !user.account.lastLogin;
      if (opts?.recordLogin === false) return { user, mfaRequired, firstLogin };
      // With a second factor still due the failed count stays: it is reset when
      // the sign-in completes (`verifyMfa` success, or the caller's
      // `recordLogin`) — else each correct password would restart the second
      // factor's guesses.
      const keepFailedCount = mfaRequired || attempt.elsewhere;
      const now = await this.recordLogin(user.id, { keepFailedCount });
      // Patch in-memory instead of re-reading from store
      user.account.lastLogin = now;
      if (!keepFailedCount) user.account.failedLoginAttempts = 0;
      return { user, mfaRequired, firstLogin };
    }

    await this.hasher.spendDifference(password, user.password.hash);
    return this.failAttempt(user.id, attempt, "INVALID_CREDENTIALS");
  }

  /**
   * The account checks `login` runs before the password, without one — for a
   * sign-in that proves the first factor another way (a magic link): throws
   * `NOT_FOUND`, `INACTIVE` (incl. a pending invitation) or `LOCKED`, and
   * lifts a lapsed timed lock like `login` does (the failed-attempt count
   * starts over). Returns the fresh row.
   *
   * `fresh`: the account's row the caller has just read fresh
   * (e.g. to run another check on the same read first) — used instead of a
   * read of its own when its `id` is `id`. The lapsed-lock lift still re-reads
   * under compare-and-set. `lockout`: only its `countedElsewhere` matters here.
   */
  async assertCanSignIn(
    id: string,
    fresh?: UserCredentials & T,
    lockout?: LockoutOverride,
  ): Promise<UserCredentials & T> {
    const user = fresh?.id === id ? fresh : await this.getUser(id);
    if (!user.account.active) throw new UserAuthError("INACTIVE");
    await this.ensureNotLockedOrThrow(user.id, user.account, lockout);
    return user;
  }

  /**
   * Stamp a successful login on the user record: `account.lastLogin = now` and
   * reset `account.failedLoginAttempts = 0` (kept with `opts.keepFailedCount`).
   * The single writer of `lastLogin`.
   *
   * Called by {@link login} on a valid password verify — keeping the count
   * while a second factor is still due — AND by a sign-in that completes after
   * one (call it once the second factor passed), AND by a caller that ran
   * `login(…, { recordLogin: false })` once its sign-in completes, AND by passwordless
   * auto-login terminals (invite-accept / signup) which issue a session without
   * going through `login()`. Stamping there closes out that first login, so
   * the user's first *credentialed* sign-in afterwards is not classified as a
   * first login (`login()` reports `firstLogin: false`).
   *
   * Returns the timestamp written, so callers holding an in-memory row can patch
   * it without re-reading the store.
   */
  async recordLogin(id: string, opts?: { keepFailedCount?: boolean }): Promise<number> {
    const now = this.config.clock();
    await this.store.update(id, {
      set: {
        account: { lastLogin: now, ...(!opts?.keepFailedCount && { failedLoginAttempts: 0 }) },
      },
    });
    return now;
  }

  /**
   * Whether `password` is the account's. A plain check: it counts no failed
   * attempt and ignores a lock, so guard a route that lets a client try
   * passwords with {@link reauthenticate} instead.
   */
  async verifyPassword(id: string, password: string): Promise<boolean> {
    const user = await this.store.findById(id);
    if (!user) throw new UserAuthError("NOT_FOUND");
    return this.isPasswordOf(user, password);
  }

  /**
   * A signed-in user enters their password again. Shares the failed-attempt
   * count and the lockout with {@link login}: a wrong password throws
   * `INVALID_CREDENTIALS` and counts (with `details.lockEnds` when it locked
   * the account), a locked or inactive account throws `LOCKED` / `INACTIVE`
   * without checking it. A lock set with {@link lockAccount} is told to the
   * right password only, as in {@link login}. A right one counts nothing and
   * records no login. Returns the account row.
   */
  async reauthenticate(
    id: string,
    password: string,
    lockoutOverride?: LockoutOverride,
  ): Promise<UserCredentials & T> {
    const attempt = await this.takeAttempt(id, lockoutOverride, PASSWORD);
    if (!(await this.isPasswordOf(attempt.user, password))) {
      return this.failAttempt(id, attempt, "INVALID_CREDENTIALS");
    }
    await this.releaseAttempt(id, attempt);
    if (attempt.lockedByHand) throw lockedError(attempt.user.account);
    return attempt.user;
  }

  /**
   * Change the password after verifying the current one, which counts as in
   * {@link reauthenticate}. Applies the password policies and history, and
   * drops every trusted device (remembered MFA skip) in the same write. That
   * write lands only on the password that was verified: one set meanwhile (a
   * recovery) stays, and this throws `INVALID_CREDENTIALS`. Returns the
   * `password.lastChanged` it wrote.
   */
  async changePassword(
    id: string,
    currentPassword: string,
    newPassword: string,
    repeatPassword?: string,
    lockoutOverride?: LockoutOverride,
  ): Promise<number> {
    if (repeatPassword !== undefined && newPassword !== repeatPassword) {
      throw new UserAuthError("PASSWORDS_MISMATCH");
    }
    const user = await this.reauthenticate(id, currentPassword, lockoutOverride);
    const password = await this.newPasswordData(user, newPassword);
    await this.replacePassword(id, user.password.lastChanged ?? 0, password);
    return password.lastChanged;
  }

  /**
   * Set a new password without the current one (recovery, a forced change, an
   * admin reset). Applies the password policies and history, and drops every
   * trusted device (remembered MFA skip) in the same write. With
   * `expectedLastChanged` (the `password.lastChanged` the caller read, `0` for
   * none) it replaces that password only: one set meanwhile stays, and this
   * throws `INVALID_CREDENTIALS`. Returns the `password.lastChanged` it wrote.
   */
  async setPassword(
    id: string,
    newPassword: string,
    expectedLastChanged?: number,
  ): Promise<number> {
    const user = await this.getUser(id);
    const password = await this.newPasswordData(user, newPassword);
    if (expectedLastChanged === undefined) {
      await this.store.update(id, { set: passwordPatch(user, password) });
    } else {
      await this.replacePassword(id, expectedLastChanged, password);
    }
    return password.lastChanged;
  }

  /** Write `password` over the one last changed at `expected`, or throw `INVALID_CREDENTIALS`. */
  private async replacePassword(
    id: string,
    expected: number,
    password: PasswordData,
  ): Promise<void> {
    let written = false;
    await this.store.withCas(id, (now) => {
      written = (now.password.lastChanged ?? 0) === expected;
      return written ? { set: passwordPatch(now, password) } : null;
    });
    if (!written) throw new UserAuthError("INVALID_CREDENTIALS");
  }

  /**
   * Hard-delete the user row by `id`. Returns nothing on success. Throws
   * `UserAuthError("NOT_FOUND")` when no row matches. To revoke a pending
   * invitation use {@link revokeInvitation}, which never deletes an account
   * whose invite was accepted meanwhile.
   */
  async deleteUser(id: string): Promise<void> {
    const removed = await this.store.delete(id);
    if (!removed) throw new UserAuthError("NOT_FOUND");
  }

  /**
   * Deep-merge `patch` into the user record (top-level fields are shallow-
   * merged; `account` / `mfa` / `password` are merged per their
   * `@db.patch.strategy 'merge'` declaration). Returns the patched record.
   */
  async update(id: string, patch: Partial<UserCredentials & T>): Promise<UserCredentials & T> {
    const found = await this.store.update(id, {
      set: patch,
    });
    if (!found) throw new UserAuthError("NOT_FOUND");
    return this.getUser(id);
  }

  /**
   * Accept a pending invitation in ONE compare-and-set write: clears
   * `account.pendingInvitation` and the pending invite's metadata
   * (`account.invitedBy`, `account.inviteContext`) only while the row is still
   * pending and its `account.inviteNonce` equals `nonce` (a row without a
   * nonce accepts any). The marker stays, so an older link still answers
   * "replaced". Returns `false` (nothing written) when the invite was already
   * accepted or replaced by a newer one, so two links of the same account can
   * never both complete.
   */
  async acceptInvitation(id: string, nonce: string | undefined): Promise<boolean> {
    let accepted = false;
    await this.store.withCas(id, (user) => {
      accepted = isCurrentInvite(user, nonce);
      if (!accepted) return null;
      // `null` in a patch unsets the field (store contract).
      const unset = null as unknown as string;
      return {
        set: { account: { pendingInvitation: false, invitedBy: unset, inviteContext: unset } },
      };
    });
    return accepted;
  }

  /**
   * Claim a pending invitation by setting its password: checks `newPassword`
   * as `setPassword` does (throwing the same `POLICY_VIOLATION` /
   * `PASSWORD_IN_HISTORY` before anything is written), then writes the
   * password AND moves `account.inviteNonce` to `next` in ONE compare-and-set
   * write — only while the row is still pending, its password is still the
   * initial one (no link of this invite set a password yet) and its marker
   * equals `nonce` (a row without a marker matches any). Every state holding
   * the old marker — the emailed link included — then stops matching the
   * account. Returns the `password.lastChanged` written, or `false` (nothing
   * written) when the invite was accepted, replaced, or its password was
   * already set, so of two runs of one link only one sets the password. Drops trusted devices like `setPassword`. Throws
   * `UserAuthError("NOT_FOUND")` when no row matches.
   */
  async claimInvitation(
    id: string,
    nonce: string | undefined,
    next: string,
    newPassword: string,
  ): Promise<number | false> {
    const password = await this.newPasswordData(await this.getUser(id), newPassword);
    let claimed = false;
    await this.store.withCas(id, (user) => {
      claimed = isUnusedInvite(user, nonce);
      if (!claimed) return null;
      return {
        set: {
          password,
          account: { inviteNonce: next },
          ...(user.trustedDevices?.length ? { trustedDevices: [] } : {}),
        },
      };
    });
    return claimed && password.lastChanged;
  }

  /**
   * Write to a pending invitee's row on behalf of its current link, in ONE
   * compare-and-set write: `mutate` builds the patch from the fresh row, and
   * it is applied only while the invite is still pending and its marker equals
   * `nonce` (a row without a marker matches any). Returns `false` (nothing
   * written) when the invite was accepted, replaced or claimed by another run
   * of the link meanwhile — so a write of a superseded link never lands on the
   * account, even when the re-issue happens between a check and the write.
   * Throws `UserAuthError("NOT_FOUND")` when no row matches `id`.
   */
  async updateInvitee(
    id: string,
    nonce: string | undefined,
    mutate: (current: UserCredentials & T) => DeepPartial<UserCredentials & T>,
  ): Promise<boolean> {
    let written = false;
    await this.store.withCas(id, (user) => {
      written = isCurrentInvite(user, nonce);
      return written ? { set: mutate(user) } : null;
    });
    return written;
  }

  /**
   * Refresh a pending invitation — a re-invite or a resend — in ONE
   * compare-and-set write: applies `patch` (the new link marker
   * `account.inviteNonce` and, for a re-invite, its roles, extras, issuer and
   * app context) only while the row is still pending. Passkeys and recovery codes
   * that a holder of an earlier link has are dropped. A row whose invite link
   * was already used to set a password starts the acceptance over in the same
   * write: a fresh random initial password, no MFA methods, no trusted devices
   * and no `account.verifiedEmail` (an earlier link holder may have proven an
   * inbox of their own). Columns of your own, the username and consent records
   * are not reset.
   *
   * Returns `false` (nothing written) when the invite was accepted — also when
   * the acceptance lands while the refresh runs — so no part of a refresh
   * reaches a live account. Throws `UserAuthError("NOT_FOUND")` when no row
   * matches `id`, and `UserAuthError("CAS_EXHAUSTED")` when concurrent writes
   * outlast the retries.
   */
  async refreshInvitation(id: string, patch: DeepPartial<UserCredentials & T>): Promise<boolean> {
    // Hashed up front: the write that decides on the reset is synchronous.
    const hash = await this.hasher.hash(this.hasher.generatePassword());
    let refreshed = false;
    // The base shape: TS cannot spread a member of a `DeepPartial` over the generic `T`.
    const account: DeepPartial<UserCredentials["account"]> | undefined = patch.account;
    await this.store.withCas(id, (user) => {
      refreshed = user.account.pendingInvitation === true;
      if (!refreshed) return null;
      const ways = waysOfEarlierHolder(user);
      if (user.password.isInitial) return { set: { ...patch, ...ways } };
      return {
        set: {
          ...patch,
          password: { hash, history: [], lastChanged: this.config.clock(), isInitial: true },
          mfa: { methods: [], defaultMethod: "", autoSend: false },
          // `null` in a patch unsets the field (store contract).
          account: { ...account, verifiedEmail: null as unknown as string },
          ...(user.trustedDevices?.length ? { trustedDevices: [] } : {}),
          ...ways,
        },
      };
    });
    return refreshed;
  }

  /**
   * Revoke a pending invitation: delete the invited account, so its invite
   * link stops working (the invite workflow answers it with 410
   * `INVITE_CANCELLED`). Returns `false` and deletes nothing when the account
   * is not pending — the invite was already accepted — or when the row
   * changed while the revoke ran. Throws `UserAuthError("NOT_FOUND")` when no
   * row matches `id`.
   *
   * Safe against a concurrent acceptance or re-invite: one compare-and-set
   * write first rotates `account.inviteNonce` while the row is still pending
   * (an accept racing it fails), and the delete is conditional on the row's
   * `version` still being the one that write produced — any write in between
   * (a re-invite, an acceptance) makes it delete nothing. The bundled stores
   * honour the conditional delete; a custom store whose `delete()` ignores
   * `expectedVersion` leaves a window of one round-trip between the re-check
   * and the delete.
   */
  async revokeInvitation(id: string): Promise<boolean> {
    const nonce = randomBytes(16).toString("base64url");
    let pending = false;
    await this.store.withCas(id, (user) => {
      pending = user.account.pendingInvitation === true;
      if (!pending) return null;
      return { set: { account: { inviteNonce: nonce } } };
    });
    if (!pending) return false;
    const claimed = await this.store.findById(id);
    if (!claimed?.account.pendingInvitation || claimed.account.inviteNonce !== nonce) return false;
    return this.store.delete(id, { expectedVersion: claimed.version ?? 0 });
  }

  /**
   * Flip the account active. `opts.verifiedEmail` lets callers that just
   * proved an inbox (invite magic link, signup OTP) record the correspondence
   * address in the same store write — see {@link setVerifiedEmail}. Ends an
   * unfinished signup (`account.pendingSignup`).
   */
  async activateAccount(id: string, opts?: { verifiedEmail?: string }): Promise<void> {
    await this.setActive(id, {
      active: true,
      ...(opts?.verifiedEmail !== undefined && { verifiedEmail: opts.verifiedEmail }),
    });
  }

  /**
   * Flip the account inactive: it cannot sign in, and its refresh tokens are
   * refused, so its sessions end with their current access token. To end them
   * at once, also call `AuthCredential.revokeAllForUser(id)`. Ends an
   * unfinished signup (`account.pendingSignup`), so signing up again does not
   * bring the account back.
   */
  async deactivateAccount(id: string): Promise<void> {
    await this.setActive(id, { active: false });
  }

  private async setActive(
    id: string,
    account: Partial<Pick<UserCredentials["account"], "active" | "verifiedEmail">>,
  ): Promise<void> {
    const { pendingSignup } = (await this.getUser(id)).account;
    const found = await this.store.update(id, {
      set: {
        account: {
          ...account,
          // Written only when set, so a model without the column never receives
          // it. `null` in a patch unsets the field (store contract).
          ...(pendingSignup && { pendingSignup: null as unknown as boolean }),
        },
      },
    });
    if (!found) throw new UserAuthError("NOT_FOUND");
  }

  /**
   * Lock the account for `duration` ms, or until {@link unlockAccount}. The
   * failed-attempt count starts over: it bounds how many passwords are checked
   * during the lock ({@link login}).
   */
  async lockAccount(id: string, reason: string, duration?: number): Promise<void> {
    const lockEnds = duration ? this.config.clock() + duration : 0;
    const found = await this.store.update(id, {
      set: {
        account: { locked: true, lockReason: reason, lockEnds, failedLoginAttempts: 0 },
      },
    });
    if (!found) throw new UserAuthError("NOT_FOUND");
  }

  async unlockAccount(id: string): Promise<void> {
    const found = await this.store.update(id, {
      set: { account: { ...LIFTED_LOCK } },
    });
    if (!found) throw new UserAuthError("NOT_FOUND");
  }

  getLockStatus(account: UserCredentials["account"]): LockStatus {
    if (!account.locked) {
      return { locked: false, expired: false, byAttempts: false, reason: "", lockEnds: 0 };
    }
    const expired = account.lockEnds > 0 && account.lockEnds < this.config.clock();
    return {
      locked: true,
      expired,
      byAttempts: isAttemptLock(account),
      reason: account.lockReason,
      lockEnds: account.lockEnds,
    };
  }

  /**
   * Returns `true` when the user's password is older than
   * `config.password.maxAgeMs`. Returns `false` when:
   * - `maxAgeMs` is unset or `0` (expiry disabled)
   * - `password.lastChanged` is `0` / falsy (no recorded change — never
   *   expire a user whose timestamp wasn't captured, since that would
   *   force-loop on every login)
   *
   * Consulted by `@aooth/auth-moost` `LoginWorkflow`'s `credentials`
   * step to set `ctx.isPasswordExpired` when `guards.passwordExpiry`
   * is true (the default).
   */
  isPasswordExpired(user: UserCredentials & T, now: number = this.config.clock()): boolean {
    const maxAgeMs = this.config.password.maxAgeMs;
    const lastChanged = user.password.lastChanged;
    if (!maxAgeMs || !lastChanged) return false;
    return now - lastChanged > maxAgeMs;
  }

  async checkPolicies(password: string, passwordData?: PasswordData): Promise<PolicyCheckResult> {
    const result: PolicyCheckResult = { passed: true, policies: [], errors: [] };
    for (const policy of this.config.password.policies) {
      const passed = await policy.evaluate(password, {
        passwordData,
        passwordConfig: this.config.password,
      });
      result.passed = result.passed && passed;
      result.policies.push({
        description: policy.description,
        passed,
        errorMessage: policy.errorMessage,
        ...policyCodeOf(policy),
      });
      if (!passed) result.errors.push(policy.errorMessage);
    }
    return result;
  }

  getTransferablePolicies(): TransferablePolicy[] {
    return this.config.password.policies
      .filter((p) => p.transferable)
      .map((p) => ({
        // `serialized` is the pre-baked `(v) => (fn)(v, ...args)` text built
        // by `definePasswordPolicy`. `.filter(transferable)` above guarantees
        // it's present; the `!` reflects that contract.
        rule: p.serialized as string,
        description: p.description,
        errorMessage: p.errorMessage,
        ...policyCodeOf(p),
      }));
  }

  /**
   * Add a method, replacing the one of its name. The account's FIRST confirmed
   * method also drops the trusted devices (as does {@link confirmMfaMethod}):
   * none of them was remembered after a second factor, so none may stand in for it.
   */
  async addMfaMethod(id: string, method: MfaMethod): Promise<void> {
    await this.store.withCas(id, (user) => {
      const methods = [...user.mfa.methods.filter((m) => m.name !== method.name), method];
      return { set: mfaMethodsPatch(user, methods) };
    });
  }

  async confirmMfaMethod(id: string, name: string): Promise<void> {
    await this.store.withCas(id, (user) => {
      let found = false;
      const methods = user.mfa.methods.map((m) => {
        if (m.name === name) {
          found = true;
          return { ...m, confirmed: true };
        }
        return m;
      });
      if (!found) throw new UserAuthError("MFA_NOT_CONFIGURED");
      return { set: mfaMethodsPatch(user, methods) };
    });
  }

  /**
   * Remove the MFA method `name`; one that was the default clears the default.
   * The recovery codes go with the last factor of the account.
   * With `unless`, nothing is removed when it answers `true` for the record the
   * write is based on — the record cannot change between that check and the
   * removal, so a rule like "keep at least one" holds under parallel removals.
   */
  async removeMfaMethod(
    id: string,
    name: string,
    unless?: (user: UserCredentials) => boolean,
  ): Promise<void> {
    await this.store.withCas(id, (user) => {
      if (unless?.(user)) return null;
      const methods = user.mfa.methods.filter((m) => m.name !== name);
      return {
        set: {
          mfa: { methods, ...(user.mfa.defaultMethod === name && { defaultMethod: "" }) },
          ...codesWithoutFactor(user, { methods }),
        },
      };
    });
  }

  /**
   * The factor to ask for first: the name of an MFA method, or `"passkey"` for
   * the account's passkeys. `""` clears it.
   */
  async setDefaultMfaMethod(id: string, name: string): Promise<void> {
    await this.store.withCas(id, (user) => {
      const has =
        name === PASSKEY_FACTOR
          ? !!user.passkeys?.length
          : user.mfa.methods.some((m) => m.name === name);
      if (name && !has) {
        throw new UserAuthError("MFA_NOT_CONFIGURED");
      }
      return { set: { mfa: { defaultMethod: name, autoSend: false } } };
    });
  }

  async setMfaAutoSend(id: string, value: boolean): Promise<void> {
    const found = await this.store.update(id, {
      set: { mfa: { autoSend: value } },
    });
    if (!found) throw new UserAuthError("NOT_FOUND");
  }

  getAvailableMfaMethods(mfa: MfaData): MfaMethodInfo[] {
    return mfa.methods
      .filter((m) => m.confirmed)
      .map((m) => ({
        name: m.name,
        isDefault: mfa.defaultMethod === m.name,
        masked: maskMfaValue(m),
      }));
  }

  /**
   * Verify a TOTP code against the user's confirmed `totp` MFA method.
   * Failures bump the same `failedLoginAttempts` counter as `login` so an
   * attacker who knows the password but not the TOTP gets `lockout.threshold`
   * total tries across BOTH factors, not `2 * threshold`. Like `login`, the
   * attempt is counted before the code is checked, so parallel guesses do not
   * get past the threshold either.
   */
  async verifyMfa(
    id: string,
    code: string,
    config?: TotpConfig,
    lockoutOverride?: LockoutOverride,
  ): Promise<void> {
    const account = await this.assertCanSignIn(id, undefined, lockoutOverride);
    if (!account.mfa.methods.some((m) => m.name === "totp" && m.confirmed)) {
      throw new UserAuthError("MFA_NOT_CONFIGURED");
    }
    const attempt = await this.takeAttempt(id, lockoutOverride);
    // From the row the attempt was counted on (a factor removed meanwhile fails it).
    const totp = attempt.user.mfa.methods.find((m) => m.name === "totp" && m.confirmed);
    if (!totp) return this.failAttempt(id, attempt, "MFA_INVALID");

    const matchedCounter = this.matchTotp(totp.value, code, config);
    // Replay guard: a code whose HOTP counter is `<= lastUsedWindow` was already
    // consumed in this or an earlier window. Fall through to the same wrong-code
    // path so we don't leak "replay" vs "wrong" to an attacker.
    const isReplay =
      matchedCounter !== null &&
      totp.lastUsedWindow !== undefined &&
      matchedCounter <= totp.lastUsedWindow;
    if (matchedCounter !== null && !isReplay) {
      // Re-check replay inside the CAS mutator against the FRESH snapshot so two
      // concurrent same-window logins resolve to exactly one winner: the loser
      // re-reads, sees the winner's `lastUsedWindow`, returns `null` (no-op),
      // and falls through to the wrong-code path. Without this re-check the
      // outer `isReplay` is bypassed by a race between `getUser` and `withCas`.
      let replayDuringCas = false;
      const accept = (current: UserCredentials): UserStoreUpdate | null => {
        const currentTotp = current.mfa.methods.find((m) => m.name === "totp" && m.confirmed);
        if (
          currentTotp?.lastUsedWindow !== undefined &&
          matchedCounter <= currentTotp.lastUsedWindow
        ) {
          replayDuringCas = true;
          return null;
        }
        const methods = current.mfa.methods.map((m) =>
          m.name === "totp" && m.confirmed ? { ...m, lastUsedWindow: matchedCounter } : m,
        );
        return { set: { mfa: { methods }, ...countStartsOver(attempt, current.account) } };
      };
      await this.store.withCas(id, accept, { maxAttempts: attempt.casAttempts });
      if (!replayDuringCas) return;
    }

    return this.failAttempt(id, attempt, "MFA_INVALID");
  }

  /**
   * Verify a TOTP code against an UNCONFIRMED `totp` MFA method during initial
   * enrollment. Differs from `verifyMfa`:
   *   - Looks up unconfirmed (not confirmed) — confirmed totp uses verifyMfa.
   *   - Throws MFA_INVALID on bad code; no failed-login counter bump (this is
   *     pre-activation; lockout doesn't apply).
   *   - No replay/lastUsedWindow tracking: the same code still signs in.
   *
   * A right code confirms the method in the same write, with everything
   * {@link confirmMfaMethod} does (no need to call that one too).
   *
   * Throws: NOT_FOUND if user missing; MFA_NOT_CONFIGURED if no unconfirmed
   * totp method, so also for a second submit after the right code; MFA_INVALID
   * on wrong code.
   */
  async verifyTotpSetupCode(id: string, code: string, config?: TotpConfig): Promise<void> {
    // Checked on the row the write is based on: a secret set meanwhile was not verified.
    await this.store.withCas(id, (user) => {
      const totp = user.mfa.methods.find((m) => m.name === "totp" && !m.confirmed);
      if (!totp) throw new UserAuthError("MFA_NOT_CONFIGURED");
      if (this.matchTotp(totp.value, code, config) === null) throw new UserAuthError("MFA_INVALID");
      const methods = user.mfa.methods.map((m) => (m === totp ? { ...m, confirmed: true } : m));
      return { set: mfaMethodsPatch(user, methods) };
    });
  }

  getPasswordHasher(): PasswordHasher {
    return this.hasher;
  }

  getConfig(): Readonly<ResolvedConfig> {
    return this.config;
  }

  // ---- trusted devices ----
  /**
   * Mint a freshly-signed trust record (does NOT persist — pair with
   * `addTrustedDevice`). Throws when `deviceTrust.secret` is unset.
   */
  issueTrustedDevice(
    userId: string,
    opts: { ip?: string; ttlMs: number; name?: string },
  ): TrustedDeviceRecord {
    return this.mintDeviceRecord((raw) => trustedDevicePayload(userId, raw, opts.ip), opts);
  }

  /**
   * Append a trust record to the user's `trustedDevices` list, dropping the
   * expired ones. Read-modify-write — the array shape is preserved end-to-end
   * so DB adapters with a merge strategy replace the whole array.
   */
  async addTrustedDevice(id: string, record: TrustedDeviceRecord): Promise<void> {
    await this.store.withCas(id, (user) => {
      const now = this.config.clock();
      const live = (user.trustedDevices ?? []).filter((r) => r.expiresAt > now);
      return { set: { trustedDevices: [...live, record] } };
    });
  }

  /**
   * Returns true when the supplied token (a) signs against the user+ip with
   * the configured secret, AND (b) matches a persisted record that is still
   * within its expiry window and whose bound IP (if any) matches.
   */
  async verifyTrustedDevice(userId: string, token: string, ip?: string): Promise<boolean> {
    if (!this.checkDeviceTokenSig(token, (raw) => trustedDevicePayload(userId, raw, ip))) {
      return false;
    }
    const user = await this.store.findById(userId);
    if (!user) return false;
    const list = user.trustedDevices ?? [];
    const now = this.config.clock();
    const found = list.find((r) => r.token === token && r.expiresAt > now);
    if (!found) return false;
    if (found.ip !== undefined && found.ip !== ip) return false;
    return true;
  }

  /**
   * Remove a specific trust record from the user. No-op when the record is
   * absent — mirrors the legacy `DeviceTrustStore.revoke` semantics.
   */
  async revokeTrustedDevice(id: string, token: string): Promise<void> {
    try {
      await this.store.withCas(id, (user) => {
        const list = user.trustedDevices ?? [];
        const next = list.filter((r) => r.token !== token);
        return next.length === list.length ? null : { set: { trustedDevices: next } };
      });
    } catch (err) {
      if (!(err instanceof UserAuthError && err.type === "NOT_FOUND")) throw err;
    }
  }

  async listTrustedDevices(id: string): Promise<TrustedDeviceRecord[]> {
    const user = await this.getUser(id);
    return user.trustedDevices ?? [];
  }

  private requireDeviceTrustSecret(): string {
    const secret = this.config.deviceTrust?.secret;
    if (!secret) {
      throw new Error("UserService: deviceTrust.secret is required to use trusted-device APIs");
    }
    return secret;
  }

  /**
   * Shared mint core for trust + recognition records — the HMAC domain is set
   * by `payloadFor` (see `trustedDevicePayload` / `seenDevicePayload`).
   */
  private mintDeviceRecord(
    payloadFor: (raw: string) => string,
    opts: { ttlMs: number; name?: string; ip?: string },
  ): TrustedDeviceRecord {
    const secret = this.requireDeviceTrustSecret();
    const raw = randomBytes(DEVICE_TRUST_TOKEN_BYTES).toString("hex");
    const sig = signDeviceTrust(secret, payloadFor(raw));
    const now = this.config.clock();
    return {
      token: `${raw}${DEVICE_TRUST_SEPARATOR}${sig}`,
      ...(opts.ip !== undefined && { ip: opts.ip }),
      issuedAt: now,
      expiresAt: now + opts.ttlMs,
      ...(opts.name !== undefined && { name: opts.name }),
    };
  }

  /**
   * Parse + constant-time HMAC check of a device token. Only the stateless
   * half of verification — the persisted-record (expiry/IP) check stays with
   * the caller. Throws only on a missing secret.
   */
  private checkDeviceTokenSig(token: string, payloadFor: (raw: string) => string): boolean {
    const secret = this.requireDeviceTrustSecret();
    const parsed = parseDeviceTrustToken(token);
    if (!parsed) return false;
    return deviceTrustSafeEqual(parsed.sig, signDeviceTrust(secret, payloadFor(parsed.raw)));
  }

  // ---- seen devices (recognition ledger) ----
  // Same token format and signing secret as trust; domain separation lives in
  // `seenDevicePayload` vs `trustedDevicePayload` above.

  /**
   * Mint a freshly-signed recognition record (does NOT persist — pair with
   * `addSeenDevice`). No IP binding — recognition is pure noise control.
   * Throws when `deviceTrust.secret` is unset.
   */
  issueSeenDevice(userId: string, opts: { ttlMs: number; name?: string }): TrustedDeviceRecord {
    return this.mintDeviceRecord((raw) => seenDevicePayload(userId, raw), opts);
  }

  /**
   * Append a recognition record to the user's `seenDevices` ledger and enforce
   * the cap (default 5): expired records are dropped first, then the
   * least-recently-verified records (smallest `expiresAt` — verification
   * slides it, so it doubles as the LRU key) are evicted until at cap.
   * Read-modify-write under CAS — the array shape is preserved end-to-end so
   * DB adapters with a merge strategy replace the whole array.
   */
  async addSeenDevice(
    id: string,
    record: TrustedDeviceRecord,
    opts?: { cap?: number },
  ): Promise<void> {
    const cap = opts?.cap ?? SEEN_DEVICES_DEFAULT_CAP;
    await this.store.withCas(id, (user) => {
      let next = [...(user.seenDevices ?? []), record];
      if (next.length > cap) {
        const now = this.config.clock();
        next = next.filter((r) => r.expiresAt > now);
        if (next.length > cap) {
          // `next` is already a fresh copy — sort in place, keep the cap newest.
          next.sort((a, b) => a.expiresAt - b.expiresAt);
          next = next.slice(next.length - cap);
        }
      }
      return { set: { seenDevices: next } };
    });
  }

  /**
   * Returns true when the supplied token signs against the user with the
   * configured secret (recognition domain) AND matches a persisted
   * `seenDevices` record still within its expiry window. On a valid hit with
   * `opts.slideTtlMs` set, the record's `expiresAt` is slid to
   * `clock() + slideTtlMs` under CAS — the LRU bump. Never throws on a bad
   * token (only on a missing secret, mirroring `verifyTrustedDevice`).
   */
  async verifySeenDevice(
    userId: string,
    token: string,
    opts?: { slideTtlMs?: number },
  ): Promise<boolean> {
    if (!this.checkDeviceTokenSig(token, (raw) => seenDevicePayload(userId, raw))) return false;

    const slideTtlMs = opts?.slideTtlMs;
    if (slideTtlMs === undefined) {
      const user = await this.store.findById(userId);
      if (!user) return false;
      const now = this.config.clock();
      return (user.seenDevices ?? []).some((r) => r.token === token && r.expiresAt > now);
    }

    // Find + slide in one CAS cycle — a single read (+ write on the hit path)
    // instead of a standalone find followed by the CAS re-read.
    let matched = false;
    try {
      await this.store.withCas(userId, (current) => {
        matched = false; // re-evaluated on every CAS retry
        const list = current.seenDevices ?? [];
        const now = this.config.clock();
        const idx = list.findIndex((r) => r.token === token && r.expiresAt > now);
        if (idx === -1) return null;
        matched = true;
        const next = [...list];
        next[idx] = { ...next[idx], expiresAt: now + slideTtlMs };
        return { set: { seenDevices: next } };
      });
    } catch (error) {
      // Unknown user is a clean "not recognized", same as the no-slide branch.
      if (error instanceof UserAuthError && error.type === "NOT_FOUND") return false;
      throw error;
    }
    return matched;
  }

  async listSeenDevices(id: string): Promise<TrustedDeviceRecord[]> {
    const user = await this.getUser(id);
    return user.seenDevices ?? [];
  }

  /**
   * Clear the whole recognition ledger. Unconditional single write — `update`
   * already no-ops on a missing row, and an empty `seenDevices` is equivalent
   * to an absent one everywhere it is read.
   */
  async revokeSeenDevices(id: string): Promise<void> {
    await this.store.update(id, {
      set: { seenDevices: [] },
    });
  }

  /**
   * True when `deviceTrust.secret` is configured — lets the workflow layer
   * skip device recognition entirely (degrade gracefully) instead of throwing.
   */
  hasDeviceTrustSecret(): boolean {
    return !!this.config.deviceTrust?.secret;
  }

  // ---- passkeys ----

  /**
   * Start adding a passkey to an account. Send `options` to the browser, for
   * `navigator.credentials.create()`; keep `challenge` on the server and give it
   * to {@link addPasskey} with the answer. It is good for 10 minutes.
   *
   * Only do this for a user who has just proven who they are: a passkey stays
   * after a new password. The browser stores the user `id` with the passkey, so
   * the ids must not be personal data (such as an email address).
   *
   * For an invited account, whoever holds the link proves that much: check that
   * the link is current, and that `challenge.inviteNonce` is the link's.
   *
   * Throws `PASSKEY_LIMIT_REACHED` when the account has 20 already.
   */
  async passkeyAddOptions(id: string): Promise<PasskeyRequest<PasskeyAddOptions>> {
    const { rpId, rpName } = this.requirePasskeyConfig();
    const user = await this.getUser(id);
    if ((user.passkeys?.length ?? 0) >= MAX_PASSKEYS) {
      throw new UserAuthError("PASSKEY_LIMIT_REACHED");
    }
    const handle = Buffer.from(user.id);
    if (handle.length > 64) {
      throw new Error("UserService: passkeys need user ids of at most 64 bytes");
    }
    const inviteNonce = openInvite(user);
    const challenge: PasskeyChallenge = {
      ...this.newPasskeyChallenge("add", id),
      ...(inviteNonce !== undefined && { inviteNonce }),
    };
    return {
      challenge,
      options: {
        rp: { id: rpId, name: rpName },
        user: {
          id: handle.toString("base64url"),
          name: user.username,
          displayName: user.username,
        },
        challenge: challenge.value,
        pubKeyCredParams: PASSKEY_ALGORITHMS.map((alg) => ({ type: "public-key", alg })),
        timeout: PASSKEY_STEP_TTL_MS,
        excludeCredentials: passkeyDescriptors(user),
        authenticatorSelection: {
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required",
        },
        attestation: "none",
      },
    };
  }

  /**
   * Check the browser's answer to {@link passkeyAddOptions} and add the passkey
   * to the account. `name` is what the user calls it (cut at 100 characters,
   * `"Passkey"` when empty). The first factor of an account (no passkey and no
   * confirmed MFA method before) empties its trusted devices, as the first MFA
   * method does. Like the MFA methods, it does not ask whether the account may
   * sign in, so an invited user can add one.
   *
   * Throws `PASSKEY_INVALID` for an answer that is not right,
   * `PASSKEY_EXPIRED` for a late or used challenge (start again),
   * `PASSKEY_ALREADY_ADDED`, and `PASSKEY_LIMIT_REACHED`. Adds that run at once
   * are all kept; one that lost to ten other writes of the account in a row
   * answers `CAS_EXHAUSTED`.
   *
   * For an invited account the options hold as long as its invite: once it was
   * sent again, claimed by another run or accepted in between, the answer is
   * refused (`PASSKEY_INVALID`), so that nobody with an old link keeps a way in.
   */
  async addPasskey(id: string, answer: PasskeyAnswer & { name: string }): Promise<PasskeyInfo> {
    const config = this.requirePasskeyConfig();
    const challenge = this.openPasskeyChallenge(answer.challenge, "add");
    if (challenge.userId !== id) throw passkeyInvalid("challenge");
    const added = verifyPasskeyRegistration(answer.response, challenge.value, config);
    await this.usePasskeyChallenge(challenge, answer);

    const passkey: PasskeyRecord = {
      ...added,
      name: passkeyName(answer.name),
      createdAt: this.config.clock(),
    };
    await this.store.withCas(
      id,
      (user) => {
        if (challenge.inviteNonce !== openInvite(user)) throw passkeyInvalid("challenge");
        const passkeys = user.passkeys ?? [];
        if (passkeys.some((p) => p.id === passkey.id)) {
          throw new UserAuthError("PASSKEY_ALREADY_ADDED");
        }
        if (passkeys.length >= MAX_PASSKEYS) throw new UserAuthError("PASSKEY_LIMIT_REACHED");
        const added = [...passkeys, passkey];
        return {
          set: {
            passkeys: added,
            ...(!hasFactor(user) && user.trustedDevices?.length ? { trustedDevices: [] } : {}),
            ...codesWithoutFactor(user, { passkeys: added }),
          },
        };
      },
      FACTOR_CAS,
    );
    return passkeyInfo(passkey);
  }

  /**
   * Start a sign-in with a passkey. Send `options` to the browser, for
   * `navigator.credentials.get()`; keep `challenge` on the server and give it to
   * {@link loginWithPasskey} with the answer.
   *
   * - Without `id`: the browser offers the passkeys it has for this site, and
   *   its answer names the user. For a sign-in form; good for one hour, because
   *   the form may wait.
   * - With `id`: only a passkey of this user is accepted. For a second factor,
   *   or a proof before a change; good for 10 minutes. Throws
   *   `PASSKEY_NOT_FOUND` when the user has none. The options list the user's
   *   passkeys, so ask for them only once the user has proven something:
   *   for a name that anybody can type they would tell whether it has an account.
   *   An `undefined` id is the first case, not an error: make sure that you have
   *   one, or any account's passkey passes as this user's second factor.
   */
  async passkeyLoginOptions(id?: string): Promise<PasskeyRequest<PasskeyLoginOptions>> {
    const { rpId } = this.requirePasskeyConfig();
    const allowCredentials = id === undefined ? [] : passkeyDescriptors(await this.getUser(id));
    // To the browser an empty list means "any passkey".
    if (id !== undefined && allowCredentials.length === 0) {
      throw new UserAuthError("PASSKEY_NOT_FOUND");
    }
    const challenge = this.newPasskeyChallenge("login", id);
    return {
      challenge,
      options: {
        challenge: challenge.value,
        timeout: challenge.expiresAt - this.config.clock(),
        rpId,
        allowCredentials,
        userVerification: "required",
      },
    };
  }

  /**
   * Sign in with a passkey: checks the browser's answer to
   * {@link passkeyLoginOptions}, then the account as {@link login} does
   * (`INACTIVE`, also for a pending invitation, or `LOCKED`; a lapsed timed lock
   * is lifted), and stamps the sign-in ({@link recordLogin}) with the use of the
   * passkey in one write.
   *
   * The device has asked for a fingerprint, a face or a PIN, always. So a
   * passkey is two factors, and `mfaRequired` is `false` whatever other factors
   * the account has.
   *
   * Throws `PASSKEY_EXPIRED` for a late or used challenge, and `PASSKEY_INVALID`
   * for everything else that is wrong with the answer, an unknown account
   * included: show one text, log `details.reason`. The state of the account is
   * told only to somebody whose passkey was right. A refused passkey does NOT
   * count towards the lock, unlike a wrong password or code: nobody can guess
   * one, and counting would let strangers lock an account.
   *
   * For a second factor, or a proof before a change, compare `user.id` of the
   * result with the user you are asking.
   *
   * `opts.recordLogin: false` checks without stamping the sign-in, as in
   * {@link login}: for a second factor or a proof, or a sign-in that is
   * completed later with `recordLogin(id)`. `opts.lockout`: only its
   * `countedElsewhere` matters here.
   */
  async loginWithPasskey(
    answer: PasskeyAnswer,
    opts?: { recordLogin?: boolean; lockout?: LockoutOverride },
  ): Promise<PasskeyLoginResult<T>> {
    const config = this.requirePasskeyConfig();
    const challenge = this.openPasskeyChallenge(answer.challenge, "login");
    const assertion = readPasskeyAssertion(answer.response, challenge.value, config);
    const id = assertion.userHandle ?? challenge.userId;
    if (id === undefined) throw passkeyInvalid("unknown");
    if (challenge.userId !== undefined && challenge.userId !== id) {
      throw passkeyInvalid("challenge");
    }
    const found = await this.store.findById(id);
    // The id again: a database may compare text loosely.
    const passkey =
      found?.id === id ? found.passkeys?.find((p) => p.id === assertion.id) : undefined;
    if (!passkey) throw passkeyInvalid("unknown");
    checkPasskeySignature(passkey, assertion);
    await this.usePasskeyChallenge(challenge, answer);

    // Everything else is decided on the row the write is based on.
    let result!: PasskeyLoginResult<T>;
    await this.store.withCas(
      id,
      (user) => {
        const lapsed = this.requireUsable(user.account, opts?.lockout).expired;
        const current = user.passkeys?.find((p) => p.id === passkey.id);
        if (current?.publicKey !== passkey.publicKey) throw passkeyInvalid("unknown");
        const now = this.config.clock();
        const used: PasskeyRecord = {
          ...current,
          signCount: assertion.signCount,
          backedUp: assertion.backedUp,
          lastUsedAt: now,
        };
        const passkeys = user.passkeys!.map((p) => (p === current ? used : p));
        const account = {
          ...(lapsed && LIFTED_LOCK),
          ...(opts?.recordLogin !== false && { lastLogin: now, failedLoginAttempts: 0 }),
        };
        result = {
          user: { ...user, passkeys, account: { ...user.account, ...account } },
          mfaRequired: false,
          firstLogin: !user.account.lastLogin,
          passkey: passkeyInfo(used),
          signCountWentBack:
            (assertion.signCount > 0 || current.signCount > 0) &&
            assertion.signCount <= current.signCount,
        };
        return { set: { passkeys, ...(Object.keys(account).length > 0 && { account }) } };
      },
      FACTOR_CAS,
    );
    if (result.signCountWentBack) {
      console.warn(
        `[aooth] The signature counter of a passkey of user ${id} did not go up: it may have been copied.`,
      );
    }
    return result;
  }

  /** The passkeys of an account, oldest first, without their keys. */
  async listPasskeys(id: string): Promise<PasskeyInfo[]> {
    return ((await this.getUser(id)).passkeys ?? []).map(passkeyInfo);
  }

  /** Rename a passkey (as in {@link addPasskey}). Throws `PASSKEY_NOT_FOUND` for one the account does not have. */
  async renamePasskey(id: string, passkeyId: string, name: string): Promise<void> {
    await this.store.withCas(
      id,
      ({ passkeys }) => {
        if (!passkeys?.some((p) => p.id === passkeyId)) {
          throw new UserAuthError("PASSKEY_NOT_FOUND");
        }
        const renamed = passkeyName(name);
        return {
          set: {
            passkeys: passkeys.map((p) => (p.id === passkeyId ? { ...p, name: renamed } : p)),
          },
        };
      },
      FACTOR_CAS,
    );
  }

  /**
   * Remove a passkey. Returns `false` when the account does not have it.
   *
   * The last passkey of an account that has no password of its own (made by an
   * invite or a provider sign-in, `password.isInitial`) stays, with
   * `LAST_SIGN_IN_METHOD`: nobody could sign in any more. The service cannot see
   * other ways in, such as a linked provider account: say
   * `hasOtherSignIn: true` when there is one. The rule holds for removals that
   * run at once.
   *
   * With `unless`, nothing is removed (`false`) when it answers `true` for the
   * record the write is based on, as in {@link removeMfaMethod}.
   *
   * It does not end sessions: call `AuthCredential.revokeAllForUser(id)` (or
   * end the other ones) for a passkey that was lost.
   */
  async removePasskey(
    id: string,
    passkeyId: string,
    opts?: { hasOtherSignIn?: boolean; unless?: (user: UserCredentials) => boolean },
  ): Promise<boolean> {
    let removed = false;
    await this.store.withCas(
      id,
      (user) => {
        const passkeys = user.passkeys ?? [];
        const rest = passkeys.filter((p) => p.id !== passkeyId);
        removed = rest.length < passkeys.length && !opts?.unless?.(user);
        if (!removed) return null;
        if (rest.length === 0 && user.password.isInitial && !opts?.hasOtherSignIn) {
          throw new UserAuthError("LAST_SIGN_IN_METHOD");
        }
        const mfa: Pick<DeepPartial<UserCredentials>, "mfa"> | undefined =
          rest.length === 0 && user.mfa.defaultMethod === PASSKEY_FACTOR
            ? { mfa: { defaultMethod: "" } }
            : undefined;
        return { set: { passkeys: rest, ...mfa, ...codesWithoutFactor(user, { passkeys: rest }) } };
      },
      FACTOR_CAS,
    );
    return removed;
  }

  private requirePasskeyConfig(): PasskeyConfig {
    const config = this.config.passkeys;
    if (!config) throw new Error("UserService: config.passkeys is required to use passkeys");
    return config;
  }

  private newPasskeyChallenge(
    purpose: PasskeyChallenge["purpose"],
    userId: string | undefined,
  ): PasskeyChallenge {
    const ttl = userId === undefined ? PASSKEY_FORM_TTL_MS : PASSKEY_STEP_TTL_MS;
    return {
      value: randomBytes(32).toString("base64url"),
      purpose,
      ...(userId !== undefined && { userId }),
      expiresAt: this.config.clock() + ttl,
    };
  }

  /** `challenge`, when it is still good and was made for `purpose`. */
  private openPasskeyChallenge(
    challenge: PasskeyChallenge | undefined,
    purpose: PasskeyChallenge["purpose"],
  ): PasskeyChallenge {
    if (!challenge?.value || !(this.config.clock() < challenge.expiresAt)) {
      throw new UserAuthError("PASSKEY_EXPIRED");
    }
    if (challenge.purpose !== purpose) throw passkeyInvalid("challenge");
    return challenge;
  }

  /** Use `challenge` up, after a right answer: of any number of requests with it, one passes. */
  private async usePasskeyChallenge(
    challenge: PasskeyChallenge,
    { uses }: PasskeyAnswer,
  ): Promise<void> {
    const key = createHash("sha256").update(challenge.value).digest("base64url");
    const ttl = challenge.expiresAt - this.config.clock() + PASSKEY_USED_GRACE_MS;
    if ((await uses.hit(`passkey:${key}`, ttl)) !== 1) throw new UserAuthError("PASSKEY_EXPIRED");
  }

  // ---- recovery codes ----

  /**
   * Make a new list of one-time codes for a user who may lose their second
   * factor, in place of the old one. Returns the 10 codes: show them once, the
   * account keeps only hashes. Needs `config.recoveryCodes`.
   *
   * Only do this for a user who has just set up a factor or shown one: each code
   * stands in for it. Throws `MFA_NOT_CONFIGURED` for an account without a second
   * factor.
   *
   * `opts.codes`: a list from {@link generateRecoveryCodes} that the user has seen
   * already. `opts.check` is given the record that the write is based on, and may
   * throw to refuse it.
   */
  async createRecoveryCodes(
    id: string,
    opts?: { codes?: readonly string[]; check?: (user: UserCredentials) => void },
  ): Promise<string[]> {
    this.requireRecoveryCodes();
    const codes = [...(opts?.codes ?? generateRecoveryCodes())];
    await this.store.withCas(
      id,
      (user) => {
        opts?.check?.(user);
        if (!hasFactor(user)) throw new UserAuthError("MFA_NOT_CONFIGURED");
        return { set: { recoveryCodes: codes.map((code) => hashRecoveryCode(id, code)) } };
      },
      FACTOR_CAS,
    );
    // Only now, or a user keeps codes that never work: a store of the app's own may not know the column.
    if (!(await this.getUser(id)).recoveryCodes) {
      throw new Error("UserService: the user store does not save the column `recoveryCodes`");
    }
    return codes;
  }

  /**
   * Check a recovery code in place of the second factor, after the password.
   * The code is used up in the same write, so of two requests with it one
   * passes. Returns how many codes are left. Case, spaces and dashes do not count.
   *
   * A wrong or used code counts like a wrong one of {@link verifyMfa}
   * (`MFA_INVALID`, `LOCKED`). Throws `MFA_NOT_CONFIGURED` for an account without
   * a second factor or without codes. Tell the owner of the account when a code
   * was used.
   */
  async verifyRecoveryCode(
    id: string,
    code: string,
    lockoutOverride?: LockoutOverride,
  ): Promise<number> {
    this.requireRecoveryCodes();
    const account = await this.assertCanSignIn(id, undefined, lockoutOverride);
    if (!hasFactor(account) || !account.recoveryCodes?.length) {
      throw new UserAuthError("MFA_NOT_CONFIGURED");
    }
    const attempt = await this.takeAttempt(id, lockoutOverride);
    const hash = hashRecoveryCode(id, code);
    let left: number | undefined;
    await this.store.withCas(
      id,
      (user) => {
        left = undefined;
        const codes = user.recoveryCodes ?? [];
        const rest = codes.filter((stored) => stored !== hash);
        if (rest.length === codes.length || !hasFactor(user)) return null;
        left = rest.length;
        return { set: { recoveryCodes: rest, ...countStartsOver(attempt, user.account) } };
      },
      { maxAttempts: attempt.casAttempts },
    );
    return left ?? this.failAttempt(id, attempt, "MFA_INVALID");
  }

  private requireRecoveryCodes(): void {
    if (!this.config.recoveryCodes) {
      throw new Error("UserService: config.recoveryCodes is required to use recovery codes");
    }
  }

  // ---- correspondence email ----

  /**
   * Record `account.verifiedEmail` — the correspondence address whose inbox
   * the user just PROVED (invite magic-link click, signup / recovery OTP,
   * email-channel confirm, trusted federated profile). Plain write — a later
   * proof for a different address overwrites the previous one. Throws
   * `UserAuthError("NOT_FOUND")` when no row matches, like the other account
   * mutators.
   */
  async setVerifiedEmail(id: string, email: string): Promise<void> {
    const found = await this.store.update(id, {
      set: { account: { verifiedEmail: email } },
    });
    if (!found) throw new UserAuthError("NOT_FOUND");
  }

  /**
   * Resolve the address security notices should go to — a pure accessor over
   * a row the caller already holds (no store round-trip). PROVEN-first chain:
   *   1. `account.verifiedEmail` — the auth-proven capture written by
   *      {@link setVerifiedEmail} at inbox-proof moments;
   *   2. the first CONFIRMED `email` MFA method's value — also a proven inbox
   *      (pre-capture legacy rows; going forward the confirm step writes
   *      `verifiedEmail` too, so this level fades to a fallback);
   *   3. the consumer's email column (`config.emailField`, the
   *      `@aooth.user.email`-annotated handle) — app-canonical but UNPROVEN
   *      (an admin-typed address proves nothing about the inbox).
   * Returns `undefined` when none yields a non-empty address.
   *
   * Proven-first is deliberate for SECURITY notices: when an email changes,
   * the notice should reach the previously-proven inbox, not an address
   * nobody has demonstrated control of (mirrors the standard
   * "your-email-was-changed goes to the OLD address" posture). Deployments
   * that want app-canonical-first override this method.
   *
   * OVERRIDE SEAM: subclasses may source the address from anywhere (a profile
   * table, a tenant directory, an external CRM) — the return type admits
   * `Promise` so an override can hit a store; the default stays sync (no
   * Promise allocation). Callers `await` the result.
   */
  getCorrespondenceEmail(
    user: UserCredentials & T,
  ): string | undefined | Promise<string | undefined> {
    if (user.account.verifiedEmail) return user.account.verifiedEmail;
    const mfaEmail = user.mfa.methods.find((m) => m.name === "email" && m.confirmed && m.value);
    if (mfaEmail) return mfaEmail.value;
    const emailField = this.config.emailField;
    if (emailField) {
      const value = (user as Record<string, unknown>)[emailField];
      if (typeof value === "string" && value) return value;
    }
    return undefined;
  }

  // ---- private helpers ----

  /** `verifyTotpCode` at the time of the service's clock, unless `config` brings its own. */
  private matchTotp(secret: string, code: string, config?: TotpConfig): number | null {
    return verifyTotpCode(secret, code, { ...config, clock: config?.clock ?? this.config.clock });
  }

  /**
   * Whether `password` is the one of `user`. An empty one never is, also when
   * the stored hash is of an empty text, nor one that is no text (a JSON body
   * can hold anything); it still takes the time of a check.
   */
  private async isPasswordOf(user: UserCredentials & T, password: string): Promise<boolean> {
    return (await this.hasher.verify(password, user.password.hash)) && isPasswordText(password);
  }

  /**
   * The `password` patch of `newPassword` for `user`, after the checks every
   * password write runs: the policies (`POLICY_VIOLATION`, also for an empty
   * password when no policy refuses it, and for one that is no text), then the current
   * password and the history (`PASSWORD_IN_HISTORY`).
   */
  private async newPasswordData(
    user: UserCredentials & T,
    newPassword: string,
  ): Promise<PasswordData> {
    if (typeof newPassword !== "string") throw new UserAuthError("POLICY_VIOLATION");
    const policyResult = await this.checkPolicies(newPassword, user.password);
    if (!policyResult.passed) {
      throw new UserAuthError("POLICY_VIOLATION", policyResult.errors.join("; "), {
        policies: policyResult.policies,
      });
    }
    if (newPassword === "") throw new UserAuthError("POLICY_VIOLATION");

    // Check against current password + history in parallel
    const hashesToCheck = [user.password.hash, ...user.password.history].filter(Boolean);
    if (hashesToCheck.length > 0) {
      const results = await Promise.all(
        hashesToCheck.map((h) => this.hasher.verify(newPassword, h)),
      );
      if (results.some(Boolean)) {
        throw new UserAuthError("PASSWORD_IN_HISTORY");
      }
    }

    const limit = this.config.password.historyLength;
    return {
      hash: await this.hasher.hash(newPassword),
      history:
        limit > 0
          ? [user.password.hash, ...user.password.history].filter(Boolean).slice(0, limit)
          : [],
      lastChanged: this.config.clock(),
      isInitial: false,
    };
  }

  /**
   * Replace a stored hash weaker than the configured cost, now that the
   * password is known — only while the row still holds that hash, so a
   * password changed meanwhile is not undone. A failure must not fail the
   * sign-in: the next one tries again.
   */
  private async upgradeHash(user: UserCredentials & T, password: string): Promise<void> {
    const old = user.password.hash;
    if (!this.hasher.isWeaker(old)) return;
    try {
      const hash = await this.hasher.hash(password);
      await this.store.withCas(user.id, (current) =>
        current.password.hash === old ? { set: { password: { hash } } } : null,
      );
    } catch {
      // the old hash still verifies
    }
  }

  /** Lazily minted hash of a random password, with the configured hasher params. */
  private dummyHash?: Promise<string>;

  /**
   * Verify `password` against a throwaway hash — same cost as a real check.
   * The early exits still skip the failed-attempt counter write a wrong
   * password costs (one store round trip); `AuthWorkflow`'s `'uniform'`
   * lockout disclosure spends a comparable shadow-counter write on them.
   */
  private async burnPasswordHash(password: string): Promise<void> {
    // Memoised only once it succeeds — a failed mint is retried next time.
    this.dummyHash ??= this.hasher.hash(this.hasher.generatePassword()).catch((err: unknown) => {
      this.dummyHash = undefined;
      throw err;
    });
    await this.hasher.verify(password, await this.dummyHash);
  }

  /**
   * If `account.locked`: throw `LOCKED` while the lock holds. A timed lock
   * that has lapsed is lifted and the failed-attempt count starts over, so
   * the attempt being processed counts as the first. `account` is updated in
   * place to the row as written.
   *
   * The lift is one compare-and-set write against a fresh read: a request
   * racing it can't zero a failure another one already counted, nor lift a
   * lock that tripped again meanwhile — a request that finds the lock lifted
   * goes on with the fresh count, one that finds a new lock gets `LOCKED`.
   */
  private async ensureNotLockedOrThrow(
    id: string,
    account: UserCredentials["account"],
    lockout?: LockoutOverride,
  ): Promise<void> {
    if (!this.requireUnlocked(account, lockout).expired) return;
    await this.store.withCas(id, (current) => {
      const { expired } = this.requireUnlocked(current.account, lockout);
      // Already lifted (by a racing request or an admin): nothing to write.
      const { locked, lockReason, lockEnds, failedLoginAttempts } = expired
        ? LIFTED_LOCK
        : current.account;
      Object.assign(account, { locked, lockReason, lockEnds, failedLoginAttempts });
      return expired ? { set: { account: { ...LIFTED_LOCK } } } : null;
    });
  }

  /** Whether a lock set with {@link lockAccount} holds. */
  private isLockedByHand(account: UserCredentials["account"]): boolean {
    const { locked, expired, byAttempts } = this.getLockStatus(account);
    return locked && !expired && !byAttempts;
  }

  /** Throw `INACTIVE` / `LOCKED` for an account that may not sign in, else its lock status. */
  private requireUsable(
    account: UserCredentials["account"],
    lockout?: LockoutOverride,
  ): LockStatus {
    if (!account.active) throw new UserAuthError("INACTIVE");
    return this.requireUnlocked(account, lockout);
  }

  /**
   * Throw `LOCKED` while a lock holds, else the lock status: none, a lapsed one,
   * or one that does not hold a sign-in up whose attempts are `countedElsewhere`.
   */
  private requireUnlocked(
    account: UserCredentials["account"],
    lockout?: LockoutOverride,
  ): LockStatus {
    const status = this.getLockStatus(account);
    const passes = lockout?.countedElsewhere && status.byAttempts && status.lockEnds > 0;
    if (status.locked && !status.expired && !passes) throw lockedError(account);
    return status;
  }

  /**
   * Count one sign-in attempt BEFORE the credential is checked, in ONE
   * compare-and-set write: throws `INACTIVE` / `LOCKED` for an account that may
   * not sign in, else adds the attempt to `failedLoginAttempts` (starting over
   * when a timed lock has lapsed) and locks the account when that reaches the
   * threshold. A right credential gives the attempt back
   * ({@link releaseAttempt}, or the own write of a second factor); a wrong one leaves it
   * ({@link failAttempt}). So parallel guesses can never have more than
   * `threshold` credentials checked. Shared by `login`, `verifyMfa`,
   * `verifyRecoveryCode` and `reauthenticate`: they have one counter.
   *
   * `lockoutOverride` lets a caller (e.g. a workflow policy resolver) force a
   * different posture for THIS lock — notably `{ duration: 0 }` to make the
   * lock permanent (admin-/recovery-lift only) instead of timed. Unset fields
   * fall back to `this.config.lockout`. With lockout off (`threshold: 0`)
   * nothing bounds the guesses, so nothing is counted ahead: only a failure is.
   *
   * With `proof` {@link PASSWORD}, a lock set by hand is not thrown here: the
   * caller checks the password and tells the lock to the right one only
   * (`lockedByHand`). These attempts leave the lock alone, and once `threshold`
   * are counted each further one throws `INVALID_CREDENTIALS` unchecked — else
   * the two answers would let a stranger search for the password.
   *
   * With `lockoutOverride.countedElsewhere` nothing is written, but for a lock
   * set by hand.
   */
  private async takeAttempt(
    id: string,
    lockoutOverride?: LockoutOverride,
    proof?: typeof PASSWORD,
  ): Promise<Attempt<T>> {
    const { threshold, duration } = { ...this.config.lockout, ...lockoutOverride };
    // Each lost round is another request's write, and at most `threshold`
    // attempts can be open before the account is locked.
    const casAttempts = 10 + 2 * Math.min(threshold, 100);
    let attempt: Attempt<T> | undefined;
    await this.store.withCas(
      id,
      (user) => {
        const { account } = user;
        if (proof === PASSWORD && account.active && this.isLockedByHand(account)) {
          const counted = threshold > 0;
          if (counted && account.failedLoginAttempts >= threshold) {
            throw new UserAuthError("INVALID_CREDENTIALS");
          }
          attempt = { user, counted, threshold, casAttempts, lockedByHand: true };
          const failedLoginAttempts = account.failedLoginAttempts + 1;
          return counted ? { set: { account: { failedLoginAttempts } } } : null;
        }
        const status = this.requireUsable(account, lockoutOverride);
        if (lockoutOverride?.countedElsewhere) {
          attempt = { user, counted: false, elsewhere: true, threshold, casAttempts };
          return null;
        }
        if (status.expired) Object.assign(account, LIFTED_LOCK);
        attempt = { user, counted: threshold > 0, threshold, casAttempts };
        const lifted = status.expired && { ...LIFTED_LOCK };
        if (!attempt.counted) return lifted ? { set: { account: lifted } } : null;
        const failedLoginAttempts = account.failedLoginAttempts + 1;
        if (failedLoginAttempts < threshold) {
          return { set: { account: { ...lifted, failedLoginAttempts } } };
        }
        const lockEnds = duration ? this.config.clock() + duration : 0;
        attempt.lockEnds = lockEnds;
        return {
          set: {
            account: {
              failedLoginAttempts,
              locked: true,
              lockReason: ATTEMPT_LOCK_REASON,
              lockEnds,
            },
          },
        };
      },
      { maxAttempts: casAttempts },
    );
    return attempt!;
  }

  /**
   * Give back an attempt whose credential was right: the failed count is as if
   * it had not been made, and a lock this attempt set, or that only counted it,
   * goes with it.
   */
  private async releaseAttempt(id: string, attempt: Attempt<T>): Promise<void> {
    if (!attempt.counted) return;
    await this.store.withCas(
      id,
      ({ account }) => {
        // Already started over (an admin unlock, a parallel completed sign-in).
        if (account.failedLoginAttempts <= 0) return null;
        const failedLoginAttempts = account.failedLoginAttempts - 1;
        // The count alone may reach the threshold without a lock (lockout was
        // off, or the threshold was higher).
        const lift =
          isAttemptLock(account) &&
          (failedLoginAttempts < attempt.threshold || account.lockEnds === attempt.lockEnds);
        return { set: { account: { ...(lift && LIFTED_LOCK), failedLoginAttempts } } };
      },
      { maxAttempts: attempt.casAttempts },
    );
  }

  /**
   * End an attempt whose credential was wrong: always throws `errorCode`, with
   * `details.lockEnds` when this attempt tripped the lockout.
   */
  private async failAttempt(
    id: string,
    attempt: Attempt<T>,
    errorCode: "INVALID_CREDENTIALS" | "MFA_INVALID",
  ): Promise<never> {
    if (!attempt.counted && !attempt.elsewhere) {
      await this.store.update(id, { inc: { "account.failedLoginAttempts": 1 } });
    }
    throw new UserAuthError(
      errorCode,
      undefined,
      attempt.lockEnds === undefined ? undefined : { lockEnds: attempt.lockEnds },
    );
  }
}

/**
 * The patch that sets `password` on `user`. A new password drops every
 * remembered device in the same write: a trusted-device cookie skips MFA, so it
 * must not outlive the password it was earned with (recovery, change, forced
 * change, admin reset alike). Written only when the row has some, so a model
 * without the column never receives it.
 */
function passwordPatch(
  user: UserCredentials,
  password: PasswordData,
): Pick<UserCredentials, "password" | "trustedDevices"> {
  return { password, ...(user.trustedDevices?.length ? { trustedDevices: [] } : {}) };
}

/** What a list shows of a passkey: everything but the key. */
function passkeyInfo(passkey: PasskeyRecord): PasskeyInfo {
  return {
    id: passkey.id,
    name: passkey.name,
    createdAt: passkey.createdAt,
    ...(passkey.lastUsedAt != null && { lastUsedAt: passkey.lastUsedAt }),
    synced: passkey.backedUp,
  };
}

/** The passkeys of `user`, named for the browser. */
function passkeyDescriptors(user: UserCredentials): PasskeyDescriptor[] {
  return (user.passkeys ?? []).map(({ id, transports }) => ({
    type: "public-key",
    id,
    ...(transports && { transports }),
  }));
}

/** A name as typed by the user: trimmed, cut, and never empty. */
function passkeyName(name: unknown): string {
  const text = typeof name === "string" ? name.trim() : "";
  return (
    // By code points: a cut in the middle of a character would leave half of it.
    Array.from(text.slice(0, 2 * MAX_PASSKEY_NAME))
      .slice(0, MAX_PASSKEY_NAME)
      .join("")
      // Control characters, and halves of characters.
      .replace(/[\p{Cc}\p{Cs}]/gu, "")
      .trim() || "Passkey"
  );
}

/** One sign-in attempt taken with `UserService.takeAttempt`. */
interface Attempt<T extends object> {
  /** The row as read when the attempt was taken — its account without the attempt. */
  user: UserCredentials & T;
  /** Whether the attempt was added to the failed count (`false` with lockout off). */
  counted: boolean;
  /** `LockoutOverride.countedElsewhere`: the failed count and a lock stay as they are. */
  elsewhere?: boolean;
  /** The account is locked by hand: a right password throws `LOCKED`. */
  lockedByHand?: boolean;
  threshold: number;
  /** End of the lock this attempt tripped (`0` = permanent). */
  lockEnds?: number;
  /** Compare-and-set rounds the attempt's later writes may take. */
  casAttempts: number;
}

/** `takeAttempt` for a password, the first proof: whoever sends it may know nothing of the account. */
const PASSWORD = "password";

/** An id no account has (`randomUUID` never mints it). */
const NO_ACCOUNT_ID = "00000000-0000-4000-8000-000000000000";

/** `lockReason` of a lock tripped by failed attempts. */
const ATTEMPT_LOCK_REASON = "Too many login attempts";

/** Whether `value` can be a password: a text that is not empty. */
function isPasswordText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** Whether the account is locked by failed attempts (not by an admin). */
function isAttemptLock(account: UserCredentials["account"]): boolean {
  return account.locked && account.lockReason === ATTEMPT_LOCK_REASON;
}

/**
 * The account fields of a lifted lock — written by `unlockAccount` and when a
 * timed lock lapses: the failed-attempt count starts over with the lock.
 */
const LIFTED_LOCK = Object.freeze({
  locked: false,
  lockReason: "",
  lockEnds: 0,
  failedLoginAttempts: 0,
});

/**
 * The account patch of a second factor that was right: the count it shares with
 * the password starts over, and with it a lock that only this and parallel
 * attempts tripped. Not with an attempt that is counted elsewhere.
 */
function countStartsOver(
  attempt: Pick<Attempt<object>, "elsewhere">,
  account: UserCredentials["account"],
): Pick<DeepPartial<UserCredentials>, "account"> | undefined {
  if (attempt.elsewhere) return undefined;
  if (isAttemptLock(account)) return { account: { ...LIFTED_LOCK } };
  return account.failedLoginAttempts > 0 ? { account: { failedLoginAttempts: 0 } } : undefined;
}

/**
 * Whether `user` is a pending invite whose link marker is `nonce` (a row
 * without a marker matches any; `!= null`: a SQL store may read the unset
 * marker back as `null`).
 */
function isCurrentInvite(user: UserCredentials, nonce: string | undefined): boolean {
  const account = user.account;
  return (
    account.pendingInvitation === true &&
    (account.inviteNonce == null || account.inviteNonce === nonce)
  );
}

/** Drops what a holder of an earlier invite link has set up: each one is a way into the account. */
function waysOfEarlierHolder(
  user: UserCredentials,
): Pick<UserCredentials, "passkeys" | "recoveryCodes"> | undefined {
  if (!user.passkeys?.length && !user.recoveryCodes?.length) return undefined;
  return {
    ...(user.passkeys?.length && { passkeys: [] }),
    ...(user.recoveryCodes?.length && { recoveryCodes: [] }),
  };
}

/** The marker of the link that a pending invitation can be accepted with; `""` for an old one without. */
function openInvite({ account }: UserCredentials): string | undefined {
  return account.pendingInvitation ? (account.inviteNonce ?? "") : undefined;
}

/** {@link isCurrentInvite}, and no link of the invite has set a password yet. */
function isUnusedInvite(user: UserCredentials, nonce: string | undefined): boolean {
  return isCurrentInvite(user, nonce) && user.password.isInitial;
}

/** `LOCKED`, with the lock's reason and end (`0` = permanent). */
function lockedError(account: UserCredentials["account"]): UserAuthError {
  return new UserAuthError("LOCKED", undefined, {
    reason: account.lockReason,
    lockEnds: account.lockEnds,
  });
}

/** The store methods that write (keyed by the user id, or `create`'s row). */
const WRITE_METHODS: ReadonlySet<PropertyKey> = new Set(["create", "update", "delete", "withCas"]);

/**
 * `store` with its write methods reporting to `hooks` (before the call and
 * once it settles, with the user id); everything else passes through, bound
 * to the store itself.
 */
function observeWrites<T extends object>(
  store: UserStore<T>,
  hooks: { start: () => void; end: (id: string | undefined) => void },
): UserStore<T> {
  const bound = new Map<PropertyKey, unknown>();
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      let fn = bound.get(prop);
      if (fn === undefined || (fn as { __of?: unknown }).__of !== value) {
        const method = value as (...args: unknown[]) => unknown;
        fn = WRITE_METHODS.has(prop)
          ? Object.assign(
              async (...args: unknown[]) => {
                const id =
                  typeof args[0] === "string"
                    ? args[0]
                    : ((args[0] as { id?: unknown } | undefined)?.id as string | undefined);
                hooks.start();
                try {
                  return await method.apply(target, args);
                } finally {
                  hooks.end(typeof id === "string" ? id : undefined);
                }
              },
              { __of: value },
            )
          : Object.assign(method.bind(target), { __of: value });
        bound.set(prop, fn);
      }
      return fn;
    },
  });
}

/** A policy's message `code` / `params`, when it has them. */
function policyCodeOf({ code, params }: Pick<PasswordPolicyDef, "code" | "params">) {
  return { ...(code !== undefined && { code }), ...(params !== undefined && { params }) };
}
