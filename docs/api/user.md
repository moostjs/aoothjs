# `@aooth/user` API Reference

Complete export reference for `@aooth/user`. See the [User Conceptual Guide](/user/) for narrative documentation. Every public symbol lives in `packages/user/src/index.ts`.

## Classes

### `UserService<T extends object = object>`

```ts
new UserService<T>(store: UserStore<T>, config?: UserServiceConfig)
```

Orchestrator for credential CRUD, login, lockout, password policy, MFA, and trusted devices. Generic `T` adds custom user columns to every result. See [UserService](/user/service).

Async methods (selected): `createUser`, `getUser(id)`, `getUserSnapshot(id, scope)` (`getUser` memoized per scope until a write; see [UserService](/user/service#getusersnapshot-onuserwrite)), `findByHandle(handle)`, `findByIdentifier(value)`, `login(handle, password, lockoutOverride?, opts?)` (every early exit — unknown / inactive / locked — still spends one password hash, so timing does not reveal the account; the attempt is counted before the password is checked and given back when it is right, so parallel guesses stay within `lockout.threshold`; `opts.recordLogin: false` records no login on a correct password (a lapsed lock is still lifted first), for a caller that calls `recordLogin(id)` once its sign-in completes), `assertCanSignIn(id, fresh?)` (`login`'s account checks without a password, for a magic-link sign-in: throws `NOT_FOUND` / `INACTIVE` / `LOCKED`, lifts an expired lock and restarts the failed count, returns the row; `fresh` — the account's row you just read fresh — skips its own read), `recordLogin(id, { keepFailedCount? }?) → Promise<number>` (stamp `lastLogin` + reset `failedLoginAttempts` — kept with `keepFailedCount`, which `login` uses while a second factor is due; the single login-stamp writer — called by `login`, and by passwordless sign-ins that bypass it), `verifyPassword(id, …)`, `changePassword(id, …)`, `setPassword(id, …)` (both drop every trusted device), `deleteUser(id)`, `update(id, patch)`, `activateAccount(id)`, `acceptInvitation(id, nonce) → Promise<boolean>` (compare-and-set acceptance of a pending invite; clears `account.invitedBy` / `account.inviteContext`), `claimInvitation(id, nonce, next, newPassword) → Promise<boolean>` (the invite's password write: checks the password, then sets it and moves the marker to `next` in one compare-and-set write, only while the invite is pending, its password still initial and its marker `nonce`), `updateInvitee(id, nonce, mutate) → Promise<boolean>` (compare-and-set write of `mutate(freshRow)` while the invite is pending and carries `nonce`), `refreshInvitation(id, patch) → Promise<boolean>` (compare-and-set re-invite / resend write: applies `patch` only while the invite is still pending, and starts a used link over in the same write; `false` when it was accepted, nothing written), `revokeInvitation(id) → Promise<boolean>` (delete a still-pending invited account; `false` when already accepted — see [Invites](/moost/invites#revoking-an-invite)), `deactivateAccount(id)`, `lockAccount(id, …)`, `unlockAccount(id)`, `checkPolicies`, `addMfaMethod(id, …)`, `confirmMfaMethod(id, …)`, `removeMfaMethod(id, …)`, `setDefaultMfaMethod(id, …)`, `setMfaAutoSend(id, …)`, `verifyMfa(id, code, config?, lockoutOverride?)`, `verifyTotpSetupCode(id, …)`, `addTrustedDevice(id, …)`, `verifyTrustedDevice(userId, …)`, `revokeTrustedDevice(id, …)`, `listTrustedDevices(id)`. Sync: `onUserWrite(listener) → unsubscribe` (settled writes with the user id).

> **Identity keying:** every method takes the stable surrogate **`id`** (the token subject), **except** `login`, which resolves a **handle** via `findByHandle` — the base `username`, then any consumer-declared secondary handle fields (e.g. `email`/`phone`) in configured order. `findByHandle` (login) and `findByIdentifier` (permissive admin/recovery) are the two handle-based reads. See [UserService](/user/service) and [Credentials Model](/user/credentials).

Sync helpers: `getLockStatus`, `isPasswordExpired`, `getTransferablePolicies`, `getAvailableMfaMethods`, `issueTrustedDevice`, `getPasswordHasher`, `getConfig`.

**Device recognition (`seenDevices` ledger)** — the always-on counterpart to trusted devices: recognition records suppress "new sign-in" notifications and never skip MFA. Tokens reuse `deviceTrust.secret` with a **domain-separated** HMAC payload, so trust and recognition tokens are not interchangeable; recognition records never bind to IP.

```ts
service.issueSeenDevice(userId: string, opts: { ttlMs: number; name?: string }): TrustedDeviceRecord; // sync — mints, does NOT persist; pair with addSeenDevice
service.addSeenDevice(id: string, record: TrustedDeviceRecord, opts?: { cap?: number }): Promise<void>; // cap default 5 — drops expired first, then evicts least-recently-verified (smallest expiresAt)
service.verifySeenDevice(userId: string, token: string, opts?: { slideTtlMs?: number }): Promise<boolean>; // on a valid hit with slideTtlMs, slides expiresAt to clock() + slideTtlMs (the LRU bump)
service.listSeenDevices(id: string): Promise<TrustedDeviceRecord[]>;
service.revokeSeenDevices(id: string): Promise<void>; // clear the whole ledger (no-op when empty)
service.hasDeviceTrustSecret(): boolean; // sync — true when deviceTrust.secret is configured; gate recognition instead of catching the throw
```

Like the `*TrustedDevice` methods, `issueSeenDevice` / `verifySeenDevice` throw a plain `Error` when `deviceTrust.secret` is unset — call `hasDeviceTrustSecret()` first to degrade gracefully. See [Device recognition](/moost/workflows#device-recognition) for how the workflow layer drives these.

**Correspondence email** — recipient resolution for security notices ("new sign-in" email) plus its auth-proven capture:

```ts
service.setVerifiedEmail(id: string, email: string): Promise<void>; // record account.verifiedEmail — an inbox the user just PROVED (invite click, signup/recovery OTP, email confirm, trusted federated claim); plain overwrite; throws UserAuthError('NOT_FOUND') on a missing row
service.getCorrespondenceEmail(user: UserCredentials & T): string | undefined | Promise<string | undefined>; // sync default, PROVEN-first — account.verifiedEmail → first confirmed email-MFA method → config.emailField column (app-canonical, unproven)
```

`getCorrespondenceEmail` is an **override seam**: subclass `UserService` to source the address from anywhere (a profile table, a CRM) — the return type admits a `Promise`, so async overrides are supported (callers `await` the result). The address is correspondence-only, never a login handle. See [Where security notices go](/moost/workflows#security-notices) for the workflow capture points.

> There are **no** `generateBackupCodes` / `consumeBackupCode` service methods, and the base `UserCredentials` carries no `backupCodes` field — wire your own (a consumer-declared column + service) if you need recovery codes.

### `UserStore<T extends object = object>` (abstract)

```ts
abstract class UserStore<T> {
  abstract exists(handle: string): Promise<boolean>; // by username
  abstract findById(id: string): Promise<(UserCredentials & T) | null>;
  abstract findByHandle(handle: string): Promise<(UserCredentials & T) | null>; // username then configured handle fields
  abstract findByIdentifier(value: string): Promise<(UserCredentials & T) | null>; // id → username → configured handle fields
  abstract create(data: UserCredentials & T): Promise<void>;
  abstract update(id: string, update: UserStoreUpdate): Promise<boolean>;
  abstract delete(id: string, opts?: { expectedVersion?: number }): Promise<boolean>; // expectedVersion: delete only while unchanged
  abstract withCas(id, mutator, opts?): Promise<void>; // read-modify-write under OCC
}
```

Storage contract — reads/writes key on the stable `id` (the three `find*` reads aside; `findByHandle` is the login resolver). `update` MUST deep-merge `set`, atomically apply `inc` per dot-path, and return `false` when no row matched. See [Stores](/user/stores).

### `UserStoreMemory<T>`

```ts
new UserStoreMemory<T>(seed?: Record<string, UserCredentials & T>)
```

In-memory reference implementation using `Map` + `structuredClone`. `create` throws `UserAuthError("ALREADY_EXISTS")`. See [Stores](/user/stores).

### `PasswordHasher`

```ts
new PasswordHasher(config?: PasswordConfig)
hasher.hash(password: string): Promise<string>
hasher.verify(password: string, encoded: string): Promise<boolean>
hasher.generatePassword(length?: number): string
```

Node `scrypt` wrapper. Hash strings are self-describing (`$scrypt$N=...,r=...,p=...,l=...$<salt-b64u>$<hash-b64u>`). Pepper is prepended to the password and never stored. See [Password Hashing](/user/password).

### `PasswordPolicy`

```ts
new PasswordPolicy(def: PasswordPolicyDef)
policy.evaluate(password: string, ctx?: PasswordPolicyContext): boolean | Promise<boolean>
policy.transferable: boolean   // true iff it has a serialized form
```

Wraps one `PasswordPolicyDef`. `rule` is a function called directly on the server. A policy with `serialized` is transferable and is sent to the client for pre-validation. See [Password Policies](/user/policy).

## Functions

### `definePasswordPolicy` / `normalizePolicies`

```ts
function definePasswordPolicy<A extends readonly unknown[]>(opts: {
  rule: (v: string, ...args: A) => boolean | Promise<boolean>;
  args?: A;
  description?: string;
  errorMessage?: string;
  code?: string; // message code for translation
  params?: PasswordPolicyParams; // the code's placeholder values
}): PasswordPolicyDef;
function normalizePolicies(defs?: (PasswordPolicyDef | PasswordPolicyInstance)[]): PasswordPolicy[];
```

`definePasswordPolicy` builds a `PasswordPolicyDef` from one function. The server calls `rule(v, ...args)` directly, and `serialized` is set to `(v) => (<rule source>)(v, <args as JSON>)` for the client. Omit `args` to make the policy backend-only. The rule must reference only its own parameters. `normalizePolicies` wraps an array into ready-to-evaluate `PasswordPolicy` instances. See [Password Policies](/user/policy).

### Built-in policy factories

```ts
function ppHasMinLength(min?: number): PasswordPolicyDef;
function ppHasUpperCase(n?: number): PasswordPolicyDef;
function ppHasLowerCase(n?: number): PasswordPolicyDef;
function ppHasNumber(n?: number): PasswordPolicyDef;
function ppHasSpecialChar(n?: number): PasswordPolicyDef;
function ppMaxRepeatedChars(maxRepeated?: number): PasswordPolicyDef;
```

All are built with `definePasswordPolicy`, so they are transferable. Each carries a `PP_*` `code` and `params`.

```ts
const PASSWORD_POLICY_MESSAGES: { readonly PP_MIN_LENGTH: "Password must be at least {min} characters long" /* … */ };
type PasswordPolicyMessageCode = keyof typeof PASSWORD_POLICY_MESSAGES;
type PasswordPolicyParams = Readonly<Record<string, string | number>>;
```

The English templates of the built-in policies' failures (`PP_*`) and rule texts (`PP_*_DESCRIPTION`); `@aooth/auth-moost` registers them with moost's `registerMessages`. See [Password Policies](/user/policy) and [Messages & Localization](/moost/messages#password-policies).

### TOTP / MFA primitives

```ts
function generateTotpSecret(bytes?: number): string;
function generateTotpUri(
  secret: string,
  issuer: string,
  account: string,
  opts?: { period?: number; digits?: number },
): string;
function generateTotpCode(secret: string, config?: TotpConfig): string;
function verifyTotpCode(secret: string, code: string, config?: TotpConfig): number | null;
function generateMfaCode(length?: number): string;
function hashMfaCode(code: string): string;
function verifyMfaCode(submitted: string, expectedHash: string): boolean;
```

RFC-4226/6238 TOTP and generic MFA-code hash helpers. `verifyTotpCode` is constant-time and walks the full `[-window..window]`; it returns the **matched HOTP counter** on success (consumed by `verifyMfa`'s replay guard against `lastUsedWindow`, RFC 6238 §5.2) or `null` on failure — treat any `number` as success, never `if (result)` (counter `0` is falsy). See [MFA Primitives](/user/mfa).

### Masking & path utilities

```ts
function maskEmail(email: string): string;
function maskPhone(phone: string): string;
function maskMfaValue(method: MfaMethod): string;
function setAtPath(obj: object, path: string, value: unknown): void;
```

`maskEmail` / `maskPhone` / `maskMfaValue` produce UI-safe display strings for MFA targets — see [MFA Primitives](/user/mfa).

`setAtPath` is **advanced — for custom store implementers only**. App code does not call this directly; it's exported so that custom `UserStore` adapters can apply the `inc` patch shape (`{ "account.failedLoginAttempts": 1 }`) against an in-memory snapshot.

## Types

### Core record shapes

```ts
interface UserCredentials {
  id: string; // stable surrogate — the token subject (getUserId())
  username: string; // the one base login handle (always present)
  version?: number; // server-managed OCC counter (seeded 0 on insert)
  password: PasswordData;
  account: AccountData;
  mfa: MfaData;
  trustedDevices?: TrustedDeviceRecord[];
  /** Recognition ledger — suppresses "new sign-in" notices; never skips MFA */
  seenDevices?: TrustedDeviceRecord[];
}
interface PasswordData {
  hash: string;
  history: string[];
  lastChanged: number;
  isInitial: boolean;
}
interface AccountData {
  active: boolean;
  locked: boolean;
  lockReason: string;
  /** 0 = permanent lock, >0 = timestamp (ms) when lock expires */
  lockEnds: number;
  failedLoginAttempts: number;
  lastLogin: number;
  /** Set by the invite workflow; cleared once the invite is accepted. */
  pendingInvitation?: boolean;
  /** Id of the user who issued the pending invite (written by the invite flow); cleared on acceptance. */
  invitedBy?: string;
  /** App context of the pending invite as JSON text (written by the invite flow); cleared on acceptance. */
  inviteContext?: string;
  /** Marker of the current invite link; a re-invite rotates it, so older links answer 410. */
  inviteNonce?: string;
  /** Correspondence address whose inbox the user proved — written by setVerifiedEmail; never a login handle */
  verifiedEmail?: string;
}
interface MfaData {
  methods: MfaMethod[];
  defaultMethod: string;
  autoSend: boolean;
}
interface MfaMethod {
  /** Method discriminator: 'email', 'sms', 'totp' */
  name: string;
  /** Whether this method has been verified/confirmed */
  confirmed: boolean;
  /** Email address, phone number, or TOTP secret */
  value: string;
}
```

The full record model lives at `src/types.ts`. See [Credentials Model](/user/credentials).

### Service configuration

```ts
interface UserServiceConfig {
  password?: PasswordConfig;
  /** Omitted: { threshold: 10, duration: 15 min }. Passed: each missing field is 0. */
  lockout?: LockoutConfig;
  /** Injectable clock for testability. Defaults to Date.now */
  clock?: () => number;
  /** HMAC-SHA256 signing secret for trusted-device AND seen-device (recognition) tokens — domain-separated payloads. */
  deviceTrust?: { secret: string };
  /** Name of the consumer-declared `@aooth.user.email` column — the unproven last level of getCorrespondenceEmail's chain. Thread it from getAoothUserHandleSpec at boot. */
  emailField?: string;
}
interface LockoutConfig {
  /** Lock after this many failed attempts (0 = disabled) */
  threshold?: number;
  /** Lock duration in ms (0 = permanent) */
  duration?: number;
}
interface PasswordConfig {
  pepper?: string;
  /** Number of historical hashes to retain (0 = disabled) */
  historyLength?: number;
  scryptN?: number;
  scryptR?: number;
  scryptP?: number;
  keyLength?: number;
  policies?: (PasswordPolicyDef | PasswordPolicyInstance)[];
}
```

See [UserService](/user/service).

### Policy types

```ts
type PasswordPolicyEvalFn = (
  password: string,
  ctx?: PasswordPolicyContext,
) => boolean | Promise<boolean>;
interface PasswordPolicyDef {
  rule: PasswordPolicyEvalFn;
  serialized?: string; // client form; absent = backend-only
  description?: string;
  errorMessage?: string;
}
interface PasswordPolicyContext {
  passwordData?: PasswordData;
  passwordConfig?: PasswordConfig;
}
interface PasswordPolicyInstance extends PasswordPolicyDef {
  evaluate(password: string, ctx?: PasswordPolicyContext): boolean | Promise<boolean>;
  transferable: boolean;
}
interface TransferablePolicy {
  rule: string;
  description?: string;
  errorMessage?: string;
}
interface PolicyCheckResult {
  passed: boolean;
  policies: Array<{ description: string; passed: boolean }>;
  errors: string[];
}
```

See [Password Policies](/user/policy).

### Store update payload

```ts
interface UserStoreUpdate {
  set?: DeepPartial<UserCredentials>;
  inc?: Record<string, number>; // dot-path → delta
}
type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends string | number | boolean | bigint
    ? T[K] // `decimal` / `long` stay whole
    : T[K] extends object
      ? DeepPartial<T[K]>
      : T[K];
};
```

`set` is a deep-merge; `inc` is an atomic numeric increment per dot-path. Arrays in `set` are wholesale replacements. See [Stores](/user/stores).

### Login / lock results

```ts
interface LoginResult<T extends object = object> {
  user: UserCredentials & T;
  mfaRequired: boolean;
  /** `account.lastLogin` was unset when `login` read the row, before any stamp */
  firstLogin: boolean;
}
interface LockStatus {
  locked: boolean;
  /** True when lock has a non-zero lockEnds that is in the past */
  expired: boolean;
  reason: string;
  lockEnds: number;
}
```

See [UserService](/user/service).

### MFA types

```ts
interface MfaMethodInfo {
  name: string;
  isDefault: boolean;
  masked: string;
}
interface TotpConfig {
  /** Time step in seconds (default 30) */
  period?: number;
  /** Number of digits in the code (default 6) */
  digits?: number;
  /** Verification window — steps to check on each side (default 1) */
  window?: number;
  /** Injectable clock for testability */
  clock?: () => number;
}
interface TrustedDeviceRecord {
  /** `<raw>.<sig>` — opaque token round-tripped by the consumer */
  token: string;
  /** Bound IP — set when `deviceTrust.bindsTo === 'cookie+ip'`; never set on `seenDevices` records */
  ip?: string;
  issuedAt: number;
  expiresAt: number;
  /** Optional human-readable label (e.g. user-agent summary) */
  name?: string;
}
```

See [MFA Primitives](/user/mfa).

### Error type

```ts
type UserAuthErrorType =
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "INACTIVE"
  | "LOCKED"
  | "INVALID_CREDENTIALS"
  | "MFA_INVALID"
  | "MFA_NOT_CONFIGURED"
  | "MFA_REQUIRED"
  | "POLICY_VIOLATION"
  | "PASSWORDS_MISMATCH"
  | "PASSWORD_IN_HISTORY"
  | "CAS_EXHAUSTED";
```

See [Errors](/user/errors).

## Errors

### `UserAuthError`

```ts
class UserAuthError extends Error {
  readonly name: "UserAuthError";
  readonly code: UserAuthErrorCode; // the message code — USER_AUTH_ERROR_CODES[type]
  constructor(
    public type: UserAuthErrorType,
    message?: string,
    public details?: Record<string, unknown>,
  );
}
```

Every error path in `@aooth/user` funnels through this single class. The `type` field drives HTTP mapping at the controller layer. `details` carries `{ reason, lockEnds }` for `LOCKED`, `{ policies }` for `POLICY_VIOLATION`, and `{ lockEnds }` for `INVALID_CREDENTIALS` / `MFA_INVALID` when the failure tripped the lock. See [Errors](/user/errors).

```ts
const USER_AUTH_ERROR_CODES: Readonly<Record<UserAuthErrorType, UserAuthErrorCode>>; // { LOCKED: "AOOTH_USER_LOCKED", NOT_FOUND: "NOT_FOUND", … }
const USER_AUTH_ERROR_MESSAGES: Readonly<Record<UserAuthErrorCode, string>>; // { NOT_FOUND: "Not found", AOOTH_USER_LOCKED: "Account is locked", … }
```

The default English message of each error, keyed by its message code (`USER_AUTH_ERROR_CODES` maps each error type to its code; an error carries it as `err.code`). The code is the id a translator keys on and the `code` of `userAuthErrorToHttp()`'s body; types with a generic name get an `AOOTH_USER_` code so they cannot collide with other libraries' codes. `@aooth/auth-moost` registers the catalogue with moost's `registerMessages`. See [Errors](/user/errors) and [Messages & Localization](/moost/messages).

## Federated identity store

The account-linking table for federated login — maps a provider account `(provider, subject)` to a user `id`. The narrative + policy live in [IdP — Account resolution](/idp/account-resolution); `@aooth/idp`'s `FederatedLoginService` is the consumer.

### `FederatedIdentityStore` (abstract)

```ts
abstract class FederatedIdentityStore {
  abstract find(provider: string, subject: string): Promise<FederatedIdentity | null>;
  abstract listForUser(userId: string): Promise<FederatedIdentity[]>;
  abstract link(rec: NewFederatedIdentity): Promise<FederatedIdentity>; // throws ALREADY_EXISTS if (provider,subject) linked to ANY user
  abstract unlink(provider: string, subject: string): Promise<boolean>;
  abstract touchLogin(
    provider: string,
    subject: string,
    profile?: FederatedProfileSnapshot,
  ): Promise<void>;
  abstract deleteAllForUser(userId: string): Promise<number>; // GDPR — app-level, not a DB cascade
}
```

`(provider, subject)` is the stable key; a user may own many rows (one per linked provider account). The owning `userId` is a **plain indexed column, not a hard FK** (`@aooth/user` can't know your concrete user table). See [Stores](/user/stores).

### `FederatedIdentityStoreMemory`

```ts
new FederatedIdentityStoreMemory(opts?: { clock?: () => number })
```

In-memory reference impl (composite `(provider, subject)` key + `structuredClone` isolation, injectable clock).

### `pickDefinedProfile`

```ts
function pickDefinedProfile(src: FederatedProfileSnapshot): FederatedProfileSnapshot;
```

Copies only the **defined** display fields — so a `touchLogin` / `link` with a partial profile never overwrites a stored value with `undefined`. Shared by every store impl and by `@aooth/idp`.

### Federated types

```ts
interface FederatedProfileSnapshot {
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  avatarUrl?: string;
}
interface FederatedIdentity extends FederatedProfileSnapshot {
  id: string; // surrogate PK
  provider: string;
  subject: string;
  userId: string; // owner — the user's surrogate id
  linkedAt: number;
  lastLoginAt?: number;
}
interface NewFederatedIdentity extends FederatedProfileSnapshot {
  provider: string;
  subject: string;
  userId: string;
}
```

## Subpath: `@aooth/user/atscript-db`

```ts
import { UsersStoreAtscriptDb, AuthUserTable, UserCredentialsRow } from "@aooth/user/atscript-db";
```

### `UsersStoreAtscriptDb<TUserCustom>`

```ts
new UsersStoreAtscriptDb<TUserCustom>(opts: { table: AuthUserTable<TUserCustom> })
```

`@atscript/db`-backed `UserStore`. Translates `DbError.code === 'CONFLICT'` into `UserAuthError('ALREADY_EXISTS')` and emits `set` / `$inc` patches. See [Stores](/user/stores) and the [atscript-db guide](/guide/atscript-db).

### `AuthUserTable<TUserCustom>` / `UserCredentialsRow<TUserCustom>`

Structural-only types describing the subset of `AtscriptDbTable` methods the adapter needs and the row shape it expects. Apps cast their concrete `db.getTable(AppUser)` to `AuthUserTable`. See [Stores](/user/stores).

### `FederatedIdentityStoreAtscriptDb` / `FederatedIdentityTable`

```ts
import { FederatedIdentityStoreAtscriptDb } from "@aooth/user/atscript-db";
new FederatedIdentityStoreAtscriptDb(opts: { table: FederatedIdentityTable; clock?: () => number })
```

`@atscript/db`-backed `FederatedIdentityStore`. Mints the row `id` in-store, translates a unique-index `CONFLICT` into `UserAuthError('ALREADY_EXISTS')`. `FederatedIdentityTable` is the structural table surface (mirrors `AuthUserTable`). The shipped `AoothFederatedIdentity` `.as` model (at `@aooth/user/atscript-db/federated-model.as`) declares the compound-unique `(provider, subject)` index and a plain-indexed `userId`. See [IdP — Account resolution](/idp/account-resolution).

## Subpath: `@aooth/user/atscript-db/model` (or `model.as`)

Raw `.as` file export, under the bare subpath and the `.as` one. Defines `AoothUserCredentials` — the surrogate `id` (`@meta.id` + `@db.default.uuid`), the unique `username` index (the one base login handle), the `@db.column.version` counter, plus `@db.patch.strategy 'merge'` sub-objects for `password` / `account` / `mfa` / `trustedDevices` / `seenDevices`. The base carries **no** `email`/`phone` — a secondary login/recovery handle is **consumer-declared**: add your own field, index it `@db.index.unique`, and tag it `@aooth.user.email` / `@aooth.user.phone`. (`account.verifiedEmail` is not a handle — it's the auth-owned correspondence capture; see [Where security notices go](/moost/workflows#security-notices).) Consumers extend the model to add `@db.table` and any custom columns; `id`/`username` are inherited. See [Credentials Model](/user/credentials) and [Phone, Recovery Channels & Handles](/moost/recovery-and-handles).
