import type { PasskeyConfig, PasskeyRecord } from "./passkey/types";

export interface UserCredentials {
  id: string;
  username: string;
  /**
   * Server-managed optimistic-concurrency counter. Bumped by `UserStore.update`
   * on every successful write; checked against `UserStoreUpdate.expectedVersion`
   * for CAS. Callers MUST NOT write it directly — atscript-db rejects direct
   * writes with `DbError("VERSION_COLUMN_WRITE")`. Optional in TS so pre-OCC
   * fixtures keep compiling; the store seeds `0` on insert.
   */
  version?: number;
  password: PasswordData;
  account: AccountData;
  mfa: MfaData;
  /**
   * Persisted device-trust records ("remember this device, skip MFA next
   * time"). Managed by `UserService.{issue,add,verify,revoke,list}TrustedDevice`.
   * Absent when the user has never opted in. Emptied by every password change
   * (`changePassword` / `setPassword`).
   */
  trustedDevices?: TrustedDeviceRecord[];
  /**
   * Recognition ledger — devices that completed a login. Used purely to
   * suppress the "new sign-in" notification; carries NO security bypass
   * (unlike `trustedDevices`, which skips MFA). Same record shape as trust
   * (`ip` stays unused for recognition). Capped + LRU-evicted by most-recent
   * verification — `expiresAt` is the LRU key, since verification slides it.
   * Managed by `UserService.{issue,add,verify,list}SeenDevice` /
   * `revokeSeenDevices`.
   */
  seenDevices?: TrustedDeviceRecord[];
  /**
   * The user's passkeys. Managed by `UserService.{add,list,rename,remove}Passkey`
   * and `loginWithPasskey`. Absent when the user never added one. Kept by a
   * password change or reset, like connected provider accounts.
   */
  passkeys?: PasskeyRecord[];
  /**
   * Hashes of the unused recovery codes, one-time codes for a user who lost the
   * second factor. Managed by `UserService.createRecoveryCodes` and
   * `verifyRecoveryCode`. They are no second factor of their own, and are dropped
   * with the last one.
   */
  recoveryCodes?: string[];
}

export interface TrustedDeviceRecord {
  /** `<raw>.<sig>` — what we hand back to the consumer and what they round-trip. */
  token: string;
  /** Bound IP — set when `deviceTrust.bindsTo === 'cookie+ip'`. */
  ip?: string;
  issuedAt: number;
  expiresAt: number;
  /** Optional human-readable label (e.g. user-agent summary). */
  name?: string;
}

export interface PasswordData {
  /** Self-describing scrypt hash: $scrypt$N=...,r=...,p=...,l=...$salt$hash */
  hash: string;
  /** Previous password hashes (self-describing strings) */
  history: string[];
  lastChanged: number;
  /** True when password was system-generated and user hasn't set their own */
  isInitial: boolean;
}

export interface AccountData {
  active: boolean;
  locked: boolean;
  lockReason: string;
  /** 0 = permanent lock, >0 = timestamp (ms) when lock expires */
  lockEnds: number;
  failedLoginAttempts: number;
  lastLogin: number;
  /**
   * True while the user record exists from an admin-issued invite but the
   * invitee has not yet accepted (set password + activate). The invite
   * workflow uses it to gate the accept tail and to detect re-invites
   * (`'reuse'` refreshes the pending row and sends a new link);
   * `UserService.revokeInvitation()` deletes only rows that still have it.
   * Absent / `false` once the invite has been accepted.
   */
  pendingInvitation?: boolean;
  /**
   * True on an account a self-signup created whose password was never set: the
   * signup was abandoned, and signing up again with the same proven email picks
   * it up. Cleared by `activateAccount` / `deactivateAccount`; absent on every
   * account made another way.
   */
  pendingSignup?: boolean;
  /**
   * Id of the user who issued the pending invite (written by the invite flow).
   * Cleared when the invite is accepted.
   */
  invitedBy?: string;
  /**
   * App context of the pending invite — what the invite flow's
   * `resolveInviteContext` returned for it (e.g. a tenant id) — as JSON text:
   * a `set` patch deep-merges objects, and a re-invite must replace the
   * context whole. The invite flow hands it to `duplicateInviteCheck` parsed,
   * as `pending.app`. Cleared when the invite is accepted.
   */
  inviteContext?: string;
  /**
   * Random marker of the current invite link. A re-invite rotates it, so a
   * link issued before the re-invite answers 410 ("replaced") instead of
   * activating the account. A pending row without one accepts any link.
   */
  inviteNonce?: string;
  /**
   * Correspondence address whose inbox the user PROVED ownership of — written
   * at every inbox-proof moment (invite magic-link click, signup / recovery
   * OTP, email-channel confirm, trusted federated profile). Auth-owned; NOT a
   * login handle (no uniqueness, never used for account resolution). Read
   * through `UserService.getCorrespondenceEmail`.
   */
  verifiedEmail?: string;
}

export interface MfaData {
  /** Registered MFA methods */
  methods: MfaMethod[];
  /** Name of the default MFA method */
  defaultMethod: string;
  /** Auto-send MFA challenge on login */
  autoSend: boolean;
}

export interface MfaMethod {
  /** Method name: 'email', 'sms', 'totp' */
  name: string;
  /** Whether this method has been verified/confirmed */
  confirmed: boolean;
  /** The method's value: email address, phone number, or TOTP secret */
  value: string;
  /**
   * Last HOTP counter accepted for this method (TOTP only). Server-managed
   * replay guard — `verifyMfa` rejects any code whose matched counter is
   * `<= lastUsedWindow`. Never written from user-facing input.
   */
  lastUsedWindow?: number;
}

// ---- Configuration ----

export interface UserServiceConfig {
  password?: PasswordConfig;
  /**
   * Failed-sign-in lockout (password and TOTP failures share one counter).
   * Omitted: 10 failures lock the account for 15 minutes. Passed: its own
   * fields apply, each defaulting to `0` — `{ threshold: 0 }` turns lockout
   * off, `duration: 0` makes a lock permanent.
   */
  lockout?: LockoutConfig;
  /** Injectable clock for testability. Defaults to Date.now */
  clock?: () => number;
  /**
   * Device-trust config. Required (with a non-empty `secret`) when any
   * `issueTrustedDevice` / `verifyTrustedDevice` API — or any `*SeenDevice`
   * recognition API, which reuses the same secret with a domain-separated
   * payload — is called; the methods throw clearly when invoked without it.
   */
  deviceTrust?: {
    /** HMAC-SHA256 signing secret for trust-device and seen-device (recognition) tokens. */
    secret: string;
  };
  /**
   * Name of the consumer's `@aooth.user.email`-annotated column. Default: the
   * one the store found (`UsersStoreAtscriptDb` without `handleFields` reads the
   * annotation). When set, the signup and invite workflows write the email
   * there, and `getCorrespondenceEmail` falls back to its value when there is
   * neither an `account.verifiedEmail` nor a confirmed email MFA method.
   */
  emailField?: string;
  /**
   * Who this site is, for passkeys. Checked when the service is made; required
   * by the methods that make or check a passkey request, which throw clearly
   * without it.
   */
  passkeys?: PasskeyConfig;
  /**
   * Recovery codes: users get a list of one-time codes with their second factor,
   * for the day when it is lost. Off by default; off, codes that exist are not
   * accepted.
   */
  recoveryCodes?: boolean;
}

export interface PasswordConfig {
  /** Pepper string prepended to password before hashing */
  pepper?: string;
  /** Number of historical hashes to retain (0 = disabled) */
  historyLength?: number;
  /** scrypt cost parameter N (default 16384) */
  scryptN?: number;
  /** scrypt block size r (default 8) */
  scryptR?: number;
  /** scrypt parallelism p (default 5; 1 when `scryptN` or `scryptR` is set) */
  scryptP?: number;
  /** Hash output length in bytes (default 64) */
  keyLength?: number;
  /** Password policy rules */
  policies?: (PasswordPolicyDef | PasswordPolicyInstance)[];
  /**
   * Force re-set of an existing password after this many ms since
   * `password.lastChanged`. `0` / undefined disables expiry. Read by
   * `UserService.isPasswordExpired()`; consulted by `@aooth/auth-moost`
   * `LoginWorkflow`'s forced-change branch when `guards.passwordExpiry`
   * is true (the default).
   */
  maxAgeMs?: number;
}

export interface LockoutConfig {
  /** Lock after this many failed attempts (0 = disabled) */
  threshold?: number;
  /** Lock duration in ms (0 = permanent) */
  duration?: number;
}

/** The lockout of one call (`login`, `verifyMfa` …). What is missing comes from `UserServiceConfig.lockout`. */
export interface LockoutOverride extends LockoutConfig {
  /**
   * `true`: the caller limits the attempts of this sign-in itself, e.g. per
   * browser. They are not counted on the account, its count does not start over,
   * and its lock after failed attempts neither refuses them nor is lifted. Two
   * locks hold all the same: one set with `lockAccount()` (the attempts during
   * it count on the account as ever), and one that does not end by itself.
   */
  countedElsewhere?: boolean;
}

// ---- Password Policy ----

export interface PasswordPolicyDef {
  /**
   * Backend evaluator. Function only — executed directly with no sandbox.
   * String rules were removed: `@prostojs/ftring`'s sandbox does NOT block
   * prototype-chain escapes (`constructor.constructor("return process")()`,
   * `__proto__.x = ...`), so accepting strings was an RCE vector. Authors
   * use `definePasswordPolicy({ rule, args })` to get both this fn AND the
   * serialized form for free.
   */
  rule: PasswordPolicyEvalFn;
  /**
   * Pre-baked function-literal text shipped to clients for cross-tier
   * validation via `getTransferablePolicies()`. Authored as
   * `(v) => (${ruleSource})(v, ${args.map(JSON.stringify).join(', ')})` by
   * `definePasswordPolicy`. Absent → the policy is backend-only (frontend
   * skips it; server-side check remains authoritative).
   */
  serialized?: string;
  description?: string;
  /** What a refused password is told. Default: the `description`. */
  errorMessage?: string;
  /**
   * Message code of the policy's texts, for translation: `errorMessage` is
   * translated by `code`, `description` by `${code}_DESCRIPTION`, both with
   * `params` — the English texts are the fallback. The built-in `pp*`
   * policies carry `PP_*` codes (`PASSWORD_POLICY_MESSAGES`).
   */
  code?: string;
  /** Values of the code's `{name}` placeholders (e.g. `{ min: 8 }`). */
  params?: PasswordPolicyParams;
}

/** Values of a password policy's message placeholders. */
export type PasswordPolicyParams = Readonly<Record<string, string | number>>;

export type PasswordPolicyEvalFn = (
  password: string,
  context?: PasswordPolicyContext,
) => boolean | Promise<boolean>;

export interface PasswordPolicyContext {
  passwordData?: PasswordData;
  passwordConfig?: PasswordConfig;
}

/** Interface satisfied by the PasswordPolicy class (avoids circular import) */
export interface PasswordPolicyInstance extends PasswordPolicyDef {
  evaluate(password: string, context?: PasswordPolicyContext): boolean | Promise<boolean>;
  transferable: boolean;
}

// ---- Store ----

// Primitives first: atscript's `decimal` / `long` (`string & { __exactNumeric? }`) also extend `object`.
export type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends string | number | boolean | bigint
    ? T[P]
    : T[P] extends object
      ? DeepPartial<T[P]>
      : T[P];
};

export interface UserStoreUpdate {
  /**
   * Partial object with fields to set (deep-merged). A `null` value means
   * "unset" — the service sends it only for optional fields it owns (e.g.
   * `account.verifiedEmail`), and they must read back absent. `UserStoreMemory`
   * removes any key set to `null`; `UsersStoreAtscriptDb` stores NULL and drops
   * it on read for those aooth-owned optional fields only.
   */
  set?: DeepPartial<UserCredentials>;
  /** Dot-paths to atomically increment: e.g. {'account.failedLoginAttempts': 1} */
  inc?: Record<string, number>;
  /**
   * Optimistic concurrency control: when supplied, the store applies the
   * update iff the row's current `version` equals this value. On mismatch
   * the store returns `false` (same shape as "not found") and does NOT
   * mutate. Service callers treat both states as "stale read, retry".
   */
  expectedVersion?: number;
}

// ---- Error ----

export type UserAuthErrorType =
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "LOCKED"
  | "INACTIVE"
  | "INVALID_CREDENTIALS"
  | "POLICY_VIOLATION"
  | "PASSWORDS_MISMATCH"
  | "PASSWORD_IN_HISTORY"
  | "MFA_REQUIRED"
  | "MFA_INVALID"
  | "MFA_NOT_CONFIGURED"
  | "PASSKEY_INVALID"
  | "PASSKEY_EXPIRED"
  | "PASSKEY_ALREADY_ADDED"
  | "PASSKEY_LIMIT_REACHED"
  | "PASSKEY_NOT_FOUND"
  | "LAST_SIGN_IN_METHOD"
  | "CAS_EXHAUSTED";

// ---- Service results ----

export interface LoginResult<T extends object = object> {
  user: UserCredentials & T;
  /** Whether MFA verification is required before granting full access */
  mfaRequired: boolean;
  /**
   * Whether the account had never signed in before this login: its
   * `account.lastLogin` was unset (`0`) when `login` read it — before stamping
   * it, so a stamped `user.account.lastLogin` already carries the new value.
   */
  firstLogin: boolean;
}

export interface LockStatus {
  locked: boolean;
  /** True when lock has a non-zero lockEnds that is in the past */
  expired: boolean;
  /** True for a lock of too many failed attempts, which a stranger can cause; false for `lockAccount()`. */
  byAttempts: boolean;
  reason: string;
  lockEnds: number;
}

export interface PolicyCheckResult {
  passed: boolean;
  /** Every policy and its result, with its texts and (when set) message `code` + `params`. */
  policies: {
    description: string;
    passed: boolean;
    /** The policy's failure text (always set by `checkPolicies`). */
    errorMessage?: string;
    code?: string;
    params?: PasswordPolicyParams;
  }[];
  errors: string[];
}

export interface TransferablePolicy {
  rule: string;
  description?: string;
  errorMessage?: string;
  /** The policy's message code ({@link PasswordPolicyDef.code}). */
  code?: string;
  /** The code's placeholder values ({@link PasswordPolicyDef.params}). */
  params?: PasswordPolicyParams;
}

export interface MfaMethodInfo {
  name: string;
  isDefault: boolean;
  masked: string;
}

// ---- TOTP ----

export interface TotpConfig {
  /** Time step in seconds (default 30) */
  period?: number;
  /** Number of digits in the code (default 6) */
  digits?: number;
  /** Verification window — number of steps to check on each side (default 1) */
  window?: number;
  /** Injectable clock for testability. Default: `Date.now`; in `UserService`, its own `clock`. */
  clock?: () => number;
}
