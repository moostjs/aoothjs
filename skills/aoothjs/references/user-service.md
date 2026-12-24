# user-service

`UserService<T extends object = object>` is the orchestrator. Generic `T` adds custom user columns (`tenantId`, `roles`, ...) that flow through `LoginResult.user`, `createUser` extras, and the underlying `UserStore<T>`. Constructor: `new UserService(store, config?)`.

## Contents

- [Config defaults](#config-defaults)
- [CRUD methods](#crud-methods)
- [Login + password flow](#login--password-flow)
- [Account lifecycle](#account-lifecycle)
- [Password policy methods](#password-policy-methods)
- [MFA methods](#mfa-methods)
- [Trusted-device methods](#trusted-device-methods)
- [Seen-device (recognition) methods](#seen-device-recognition-methods)
- [Correspondence email](#correspondence-email)
- [Escape hatches](#escape-hatches)
- [The login sequence](#the-login-sequence)

## Config defaults

`UserServiceConfig` resolves with these defaults (`user-service.ts:36`):

| Key                            | Default             | Notes                                                                                                                                                                                                                                                          |
| ------------------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `password.pepper`              | `""`                | Prefixed to every password before scrypt. Irrecoverable if lost.                                                                                                                                                                                               |
| `password.historyLength`       | `0`                 | `0` disables password-history check.                                                                                                                                                                                                                           |
| `password.scryptN` / `R` / `P` | `16384` / `8` / `5` | OWASP minimum at 16 MiB. Setting any one of them makes a missing R `8` and P `1`. Stored on the hash string; `login` re-hashes a stored hash of less work (`N·r·p`) at the next right password.                                                                |
| `password.keyLength`           | `64`                | Hash output bytes.                                                                                                                                                                                                                                             |
| `password.policies`            | `[]`                | Array of `PasswordPolicyDef` or `PasswordPolicyInstance` — normalized on init.                                                                                                                                                                                 |
| `lockout.threshold`            | `10` / `0`          | `lockout` omitted → `10` (with `duration` 15 min). A passed `lockout` object → each missing field is `0`; `{ threshold: 0 }` disables lockout.                                                                                                                 |
| `lockout.duration`             | 15 min / `0`        | `0` produces permanent locks when the threshold trips (so `{ threshold: 5 }` locks permanently).                                                                                                                                                               |
| `clock`                        | `Date.now`          | Injectable for tests.                                                                                                                                                                                                                                          |
| `deviceTrust.secret`           | _(unset)_           | Required for trusted-device AND seen-device APIs — those throw if absent; `hasDeviceTrustSecret()` is the non-throwing probe.                                                                                                                                  |
| `emailField`                   | _(unset)_           | Name of the `@aooth.user.email`-annotated column: signup / invite write the email there, and it is the UNPROVEN last link in `getCorrespondenceEmail`'s chain. Readable as `users.emailField`. Thread from `getAoothUserHandleSpec(Model).emailField` at boot. |

`getConfig()` returns the resolved config as `Readonly<ResolvedConfig>`; `getPasswordHasher()` exposes the constructed `PasswordHasher` for escape-hatch use.

## CRUD methods

> **Identity keying.** Every read-by-identity and EVERY write takes the stable surrogate **`id`** (the token subject, `getUserId()`) — `getUser`, `update`, `deleteUser`, `setPassword`/`changePassword`, the lock/MFA/trusted-device methods. The ONE exception is **`login(handle, …)`**, which resolves a handle via `store.findByHandle` — `username` (the one base login handle, always present) then any consumer-declared secondary handle fields. Two passthrough reads cover the rest: `findByHandle` (deterministic login) and `findByIdentifier` (permissive admin/recovery).

### `createUser(username, password?, extras?) → Promise<UserCredentials & T>`

If `password` is omitted, `PasswordHasher.generatePassword()` runs and `password.isInitial` is `true`. The base record **mints `id: randomUUID()`** (the model's `@db.default.uuid` is just a fallback for direct inserts); `extras` shallow-merges over the base AFTER it, so `extras.id` overrides. Top-level keys (`account`, `mfa`, `password`) in `extras` are wholesale replaced — pass full sub-objects when overriding.

```ts
const u = await svc.createUser("alice"); // system-generated, isInitial=true
await svc.createUser("bob", "Strong-Pass-1!");
await svc.createUser("carol", "Strong-Pass-1!", { tenantId: "acme" });
await svc.activateAccount(u.id); // ← required outside the invite flow (by id)
```

> **`createUser` writes `account.active: false`.** AuthWorkflow's invite accept phase relies on this default (pending invitees stay inactive until accept). For seed scripts, admin-create flows, or tests that don't go through invite, **call `activateAccount(id)` after** (the `id` from `createUser`'s result) or `login()` throws `UserAuthError("INACTIVE")` — and the login workflow deliberately re-maps that to `"Invalid credentials"` (anti-enumeration), so the failure looks like a wrong password client-side. `create` throws `ALREADY_EXISTS` on a duplicate `username` **or** any configured secondary handle field (mirrors the DB unique index).

### `getUser(id) → Promise<UserCredentials & T>`

Strict read by the surrogate `id` (via `store.findById`). Throws `NOT_FOUND` if missing.

### `getUserSnapshot(id, scope)` / `onUserWrite(listener)`

- `getUserSnapshot(id, current())` = `getUser` memoized per scope object (use the event context) until ANY write goes through this service; rejections not kept. Use it for repeated reads in one request / WF step chain; writes made around the service are NOT seen inside the scope.
- `onUserWrite((id) => …)` fires after every settled write through the service (or its store) with the user id → evict cross-request caches (`arbacUserCache.invalidate(id)`). Returns unsubscribe.

### `findByHandle(handle)` / `findByIdentifier(value) → Promise<(UserCredentials & T) | null>`

`storedHandle(user, typed) → string | undefined` = the account's own top-level text value equal to `typed` (trimmed, lower-cased), `undefined` for a look-alike a loose DB collation let through → use it before DELIVERING to a typed address or treating a match as that person's account.

Passthroughs to the store. `findByHandle` = the deterministic LOGIN resolver (`username` then the configured secondary handle fields in order — never `$or`). `findByIdentifier` = permissive admin/recovery (`id` → `username` → the configured secondary handles). Both return `null` (don't throw) when missing. NEVER use `findByIdentifier` for login. The secondary handle fields (e.g. email then phone) are consumer-declared on the user model — see [recovery-and-handles.md](./recovery-and-handles.md).

### `update(id, patch) → Promise<UserCredentials & T>`

Deep-merge `patch` via `store.update(id, { set })`, then re-read. Top-level fields are shallow-merged; the merged sub-objects (`account` / `mfa` / `password`) follow their `@db.patch.strategy 'merge'` declaration.

### `deleteUser(id) → Promise<void>`

Hard-delete by `id`. Throws `NOT_FOUND` when no row matched (`store.delete` returned `false`). To cancel a pending invite use `revokeInvitation` instead.

### `refreshInvitation(id, patch) → Promise<boolean>`

Re-invite / resend write in ONE CAS (`store.withCas`): applies `patch` (`{ set }`-style deep merge — new `account.inviteNonce`, and for a re-invite roles / extras / `invitedBy` / `inviteContext`) only while `account.pendingInvitation` is still set → `true`. A row whose link already set a password (`!password.isInitial`) starts over in the SAME write: random initial password (hashed up front), `mfa` emptied, `trustedDevices` emptied, `account.verifiedEmail` → `null` (reads as unset). NOT reset: username, consent records, consumer columns (`backupCodes` …), `extra-step` writes. Accepted (before or during the call) → `false`, NOTHING written. Unknown id → `NOT_FOUND`; retries saturated under concurrent writes → `CAS_EXHAUSTED` (like every `withCas` write). The invite workflow's `create-user` uses it for both `'reuse'` and `'resend'` (lost race → 409, no email; a row revoked between its lookup and the refresh = vanished → resend 410 `INVITE_CANCELLED`, re-invite creates anew; `CAS_EXHAUSTED` → 409 `AOOTH_USER_CAS_EXHAUSTED`). See [invites.md](./invites.md) #15.

### `claimInvitation(id, nonce, next, newPassword) → Promise<number | false>`

The invite's password write. Checks `newPassword` like `setPassword` (throws `POLICY_VIOLATION` / `PASSWORD_IN_HISTORY` BEFORE any write), then ONE CAS sets the password AND moves `account.inviteNonce` to `next` (drops trusted devices) — only while pending AND `password.isInitial` AND marker === `nonce` (no marker → any) → the `password.lastChanged` written; else `false`, nothing written. Never split it into claim + `setPassword`: a re-issue or a store error in between leaves a dead / wrongly-used link. `NOT_FOUND` for an unknown id ([invites.md](./invites.md) #17).

### `updateInvitee(id, nonce, mutate) → Promise<boolean>`

ONE CAS of `mutate(freshRow)` while the invite is pending AND carries `nonce` → `true`; else `false`, nothing written. Use it for every write an invite accept makes on the invitee's row (the bundled flow: the enrolled factor + `verifiedEmail` + default method, the chosen username) — a check-then-write lets a re-issued row receive a superseded link's write.

### `revokeInvitation(id) → Promise<boolean>`

Cancel a pending invite: one CAS write rotates `account.inviteNonce` while `account.pendingInvitation` is still set (a racing `acceptInvitation` then fails), then deletes the row only while its `version` is unchanged (`store.delete(id, { expectedVersion })`) → `true`. Not pending (accepted / never invited) or changed meanwhile (re-invite, accept) → `false`, nothing deleted. Unknown id → `NOT_FOUND`. See [invites.md](./invites.md) #13.

## Login + password flow

### `login(handle, password, lockoutOverride?, opts?) → Promise<LoginResult<T>>`

`handle` = `username` OR any configured secondary handle field (resolved via `store.findByHandle`). `LoginResult<T> = { user: UserCredentials & T; mfaRequired: boolean; firstLogin: boolean }`. `mfaRequired` is `true` iff at least one MFA method on the user is `confirmed`. `firstLogin` = `account.lastLogin` was unset when `login` read the row, BEFORE stamping it — `user.account.lastLogin` already carries the new stamp, so a first sign-in is only knowable from this. `opts.recordLogin: false` = NO write on a correct password (no `lastLogin` stamp, no failed-count reset; a lapsed lock is still lifted first, step 3) — the caller calls `recordLogin(id)` once its sign-in completes, so an abandoned attempt records no login (`AuthWorkflow`'s `credentials` / `prove-control` do this; `record-login` stamps). See [the login sequence](#the-login-sequence).

### `recordLogin(id) → Promise<number>`

The SINGLE writer of `lastLogin`: stamps `account.lastLogin = clock()` + resets `account.failedLoginAttempts = 0` (`{ keepFailedCount: true }` keeps it), by `id`; returns the timestamp. `login()` calls it internally on a valid verify (not with `{ recordLogin: false }`). **A passwordless login that bypasses `login()` (federated / magic-link / invite-signup auto-login) MUST call it — else `lastLogin` stays `0`** and anything keyed on it breaks (e.g. a derived `isFirstLogin = !lastLogin` re-fires first-login UX every sign-in). In `@aooth/auth-moost` this is already handled: every workflow login routes through the `record-login` funnel step (see [workflows](./workflows.md) invariant 25) — call `recordLogin` directly only for a bespoke login OUTSIDE that workflow.

### `verifyPassword(id, password) → Promise<boolean>`

No side effects, bypasses lockout → NEVER behind a route (unlimited guesses for a session holder); use `reauthenticate`.

### `reauthenticate(id, password, lockoutOverride?) → Promise<UserCredentials & T>`

A signed-in user enters the password again (delete account, change email …). Shares the failed count + lock with `login`: wrong → `INVALID_CREDENTIALS` (`details.lockEnds` when it locked), locked / inactive → `LOCKED` / `INACTIVE` unchecked; right → counts nothing, no `lastLogin`. The bundled manage-MFA password step uses it.

### `changePassword(id, current, new, repeat?, lockoutOverride?) → Promise<number>` (the `password.lastChanged` written)

1. `repeat !== undefined && new !== repeat` → `PASSWORDS_MISMATCH`.
2. `current` is checked with `reauthenticate` → `INACTIVE` / `LOCKED` / `INVALID_CREDENTIALS` (counted).
3. `checkPolicies(new, passwordData)` — failure throws `POLICY_VIOLATION` with `details.policies = [{description, passed}, ...]`.
4. Parallel `Promise.all` verifies `new` against `current.hash` + every `password.history[]` entry — any match throws `PASSWORD_IN_HISTORY`.
5. Persist new hash + rotate history (length capped at `historyLength`; `0` keeps history empty) AND empty `trustedDevices` in the same write (every remembered device asks for MFA again; `seenDevices` untouched).

### `setPassword(id, new, expectedLastChanged?) → Promise<number>` (the `password.lastChanged` written)

Admin-style. `expectedLastChanged` (the `password.lastChanged` read before, `0` = none) → CAS over that password only, else `INVALID_CREDENTIALS`, the newer one stays. Same policy + history checks, no current-password verification; also empties `trustedDevices`. Neither `setPassword` nor `changePassword` touches sessions → an admin reset / hand-built change MUST follow with `auth.revokeAllForUser(id)` or old-password sessions stay valid (bundled change-password, recovery + forced change at login already revoke).

## Account lifecycle

| Method                               | Behavior                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `activateAccount(id)`                | Set `account.active = true`. Throws `NOT_FOUND` if no row.                                                               |
| `deactivateAccount(id)`              | Set `account.active = false`. Throws `NOT_FOUND` if no row.                                                              |
| `lockAccount(id, reason, duration?)` | `duration` ms → `lockEnds = clock() + duration`. Omitted / `0` → `lockEnds: 0` = permanent lock.                         |
| `unlockAccount(id)`                  | Clears `locked` / `lockReason` / `lockEnds` and resets `failedLoginAttempts`.                                            |
| `getLockStatus(account)`             | **Sync.** Returns `{ locked, expired, reason, lockEnds }`. `expired` is `true` iff `lockEnds > 0 && lockEnds < clock()`. |

`assertCanSignIn(id, fresh?)` — `fresh` = the account's row you just read fresh (its `id` must be `id`, else it reads): same `INACTIVE` / `LOCKED` checks and CAS lift, without its own read. It stays the ONE override seam: the workflow's `check-can-sign-in` / `mint-authz-code` pass `check-password-unchanged`'s row through it.

`login`, `verifyMfa` and `assertCanSignIn` lift a lock when `expired` is true (any timed lock — tripped or `lockAccount` with a duration) and the failed count STARTS OVER. One `withCas` write against a fresh read: a racing request never zeroes a counted failure nor lifts a lock that re-tripped (it gets `LOCKED`). Permanent locks never lapse, count kept.

## Password policy methods

### `checkPolicies(password, passwordData?) → Promise<PolicyCheckResult>`

Runs every configured policy. `passwordData` lets a policy reason about `lastChanged` / `history` via `PasswordPolicyContext`. Result shape:

```ts
{
  passed: boolean,
  policies: { description: string, passed: boolean }[],
  errors: string[]   // every failed policy's `errorMessage`
}
```

### `getTransferablePolicies() → TransferablePolicy[]` (sync)

Returns the transferable policies, meaning those with a `serialized` form: built by `definePasswordPolicy` with `args`, which includes every `ppHas*` factory. Each `rule` is a self-contained function literal `(v) => (…)(v, …args)` that the client compiles and calls with the password. Backend-only policies are silently excluded. See [password.md](./password.md#gettransferablepolicies--client-side-pre-validation).

## MFA methods

| Method                                           | Behavior                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `addMfaMethod(id, method)`                       | Upsert by `method.name` (existing same-name method is replaced).                                                                                                                                                                                                                                                                                   |
| `confirmMfaMethod(id, name)`                     | Marks the method `confirmed: true`. Throws `MFA_NOT_CONFIGURED` if `name` unknown.                                                                                                                                                                                                                                                                 |
| `removeMfaMethod(id, name, unless?)`             | Removes the method. If it was the default, `mfa.defaultMethod` is cleared to `""`. `unless(user) => boolean` is asked with the record the CAS write is based on (maybe more than once): `true` ⇒ nothing removed — e.g. "keep at least one" under parallel removals.                                                                               |
| `setDefaultMfaMethod(id, name)`                  | Sets `defaultMethod` and `autoSend: false`. Empty `name` clears the default. Throws `MFA_NOT_CONFIGURED` on non-empty unknown name.                                                                                                                                                                                                                |
| `setMfaAutoSend(id, value)`                      | Toggles `mfa.autoSend`. Throws `NOT_FOUND` on no row.                                                                                                                                                                                                                                                                                              |
| `getAvailableMfaMethods(mfa)` (sync)             | Returns `{ name, isDefault, masked }[]` for confirmed methods. `masked` uses `maskMfaValue`.                                                                                                                                                                                                                                                       |
| `verifyTotpSetupCode(id, code, config?)`         | Enroll-confirm helper: verifies `code` against the user's **unconfirmed** `totp` method and flips it to `confirmed: true` in one call. Throws `MFA_INVALID` / `MFA_NOT_CONFIGURED` / `NOT_FOUND`. Use instead of a manual `verifyTotpCode` + `confirmMfaMethod` pair.                                                                              |
| `verifyMfa(id, code, config?, lockoutOverride?)` | TOTP-only path. Lifts expired locks (count starts over), increments **the same** `failedLoginAttempts` as `login`, throws `MFA_INVALID`, `MFA_NOT_CONFIGURED`, `INACTIVE`, `LOCKED`, or `NOT_FOUND` per case. 4th `lockoutOverride?: Partial<LockoutConfig>` applies a per-call lockout posture (e.g. stricter threshold for privileged accounts). |
| `isPasswordExpired(user, now?)` (sync)           | Checks `user.password` against the configured password-expiry policy. `now` defaults to the injected clock — deterministic in tests.                                                                                                                                                                                                               |

`verifyMfa` finds the method via `mfa.methods.find(m => m.name === 'totp' && m.confirmed)` — no other method names participate in this path; email / SMS challenges live in `@aooth/auth`.

> **No bundled backup-code API.** There is no `generateBackupCodes` / `consumeBackupCode` service method and no `generateBackupCodePlaintext` export, and the base record carries no `backupCodes` field — compose recovery codes yourself from `hashMfaCode` / `verifyMfaCode` + `users.update(...)`, declaring your own column on the user model if you want to persist them. See [mfa.md § Backup codes](./mfa.md#backup-codes).

## Trusted-device methods

All require `config.deviceTrust.secret`. Without it, `issueTrustedDevice` / `verifyTrustedDevice` throw a plain `Error` (not `UserAuthError`).

### `issueTrustedDevice(userId, { ip?, ttlMs, name? }) → TrustedDeviceRecord` (sync)

Mints `<raw 32-byte hex>.<hmac-sha256(userId|raw|ip-or-empty)>`. Does NOT persist — pair with `addTrustedDevice`. Returned record carries `token`, `ip` (if supplied), `issuedAt`, `expiresAt = clock() + ttlMs`, optional `name`.

### `addTrustedDevice(id, record) → Promise<void>`

Appends to `trustedDevices` and drops the expired records. Read-modify-write — the whole array is replaced in the patch.

### `verifyTrustedDevice(userId, token, ip?) → Promise<boolean>`

Returns `true` iff the HMAC verifies against `userId|raw|ip ?? ""` AND a persisted record matches `token` AND `expiresAt > now` AND `(record.ip === undefined || record.ip === ip)`. The HMAC is bound to the same id you minted the token with (`issueTrustedDevice(userId, …)`). Pass the same `ip` you issued with — IP-binding is enforced when the stored record carries an `ip`.

### `revokeTrustedDevice(id, token) → Promise<void>`

Filters out by `token`. No-op when absent.

### `listTrustedDevices(id) → Promise<TrustedDeviceRecord[]>`

Returns `user.trustedDevices ?? []`. Throws `NOT_FOUND` if the user is missing.

## Seen-device (recognition) methods

The `seenDevices` ledger backs device RECOGNITION — suppressing the "new sign-in" notice — NOT MFA skip (that's trusted devices above; the decoupling rationale + workflow wiring: [workflows.md](workflows.md) invariant 18). Same `config.deviceTrust.secret`, same `<raw>.<sig>` token format, but a DOMAIN-SEPARATED HMAC payload (`seen|userId|raw` vs trust's `userId|raw|ip`) — trust and recognition tokens are never interchangeable. No IP binding, ever. `seenDevices` records reuse `TrustedDeviceRecord`.

| Method                                           | Behavior                                                                                                                                                   |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `issueSeenDevice(userId, {ttlMs, name?})` (sync) | Mint only — does NOT persist; pair with `addSeenDevice`. An `undefined` `name` is dropped.                                                                 |
| `addSeenDevice(id, record, {cap?})`              | CAS read-modify-write append. Default cap **5**: drops expired rows first, then evicts least-recently-verified (smallest `expiresAt`).                     |
| `verifySeenDevice(userId, token, {slideTtlMs?})` | Timing-safe; `true` iff sig verifies AND a persisted record matches AND `expiresAt > now`. `slideTtlMs` extends expiry on hit — the slide IS the LRU bump. |
| `listSeenDevices(id)`                            | `user.seenDevices ?? []`. Throws `NOT_FOUND` on missing user.                                                                                              |
| `revokeSeenDevices(id)`                          | Drops ALL records (no per-token revoke). Call on password change / recovery.                                                                               |
| `hasDeviceTrustSecret()` (sync)                  | `true` iff `deviceTrust.secret` is configured — graceful-degrade predicate; never throws.                                                                  |

## Correspondence email

### `setVerifiedEmail(id, email) → Promise<void>`

Writes `account.verifiedEmail` — the inbox-proven correspondence address. Deliberately NOT a login handle: no uniqueness, never used for account resolution. Throws `NOT_FOUND` on no row.

### `getCorrespondenceEmail(user) → string | undefined | Promise<string | undefined>`

Where security notices go. PROVEN-first chain: `account.verifiedEmail` → first confirmed email-MFA method's value → the `config.emailField` column (app-canonical, UNPROVEN — last). Security rationale: a changed address gets noticed at the previously-proven inbox. Sync by default, but the Promise-admitting return type is an explicit OVERRIDE SEAM — subclass to source the address from anywhere (profile table, CRM) or to restore app-canonical-first, async ok. Capture points in the moost workflow: [workflows.md](workflows.md) invariant 19.

## Escape hatches

- `getPasswordHasher() → PasswordHasher` (sync) — call `.hash` / `.verify` / `.generatePassword` directly when wiring custom flows that bypass `UserService` (e.g. seeding).
- `getConfig() → Readonly<ResolvedConfig>` (sync) — read resolved scrypt/lockout/clock; useful for tests asserting wiring.

## The login sequence

`UserService.login(handle, password)` runs (`handle` = `username` or a configured secondary handle, resolved via `findByHandle`):

1. Look up the user by handle — throw `NOT_FOUND` if missing.
2. Reject if `account.active === false` — throw `INACTIVE`.
3. Reject if locked — throws `LOCKED` with `details = { reason, lockEnds }`; a lapsed lock (`lockEnds > 0 && lockEnds < clock()`) is lifted instead and `failedLoginAttempts` restarts at 0 (this attempt counts as the 1st).

   Steps 1–3 still verify the password against a throwaway hash before throwing (same cost), so timing does not reveal account existence / state. Callers of `login()` must map `NOT_FOUND` / `INACTIVE` (and, unless deliberately revealing, `LOCKED`) to one client answer — `AuthWorkflow` does this via `lockoutDisclosure` ([workflows.md](workflows.md) #26).

   The attempt is counted in the same CAS write (and the lock set when it reaches the threshold), BEFORE the password is checked → of any number of parallel guesses at most `threshold` are checked. Lockout off → only failures are counted.

4. Verify the password using the parameters baked into the stored hash + the configured pepper.
5. On success (with `{ recordLogin: false }`: only give the attempt back, `lastLogin` + count as before):
   - Give the attempt back, then persist `{ set: { account: { lastLogin: clock(), failedLoginAttempts: 0 } } }` — WITHOUT the count reset when a confirmed MFA method exists: the count is reset when the sign-in completes (`verifyMfa` success; `AuthWorkflow` `record-login`; your own second factor → call `recordLogin(id)`).
   - Return `{ user, mfaRequired: mfa.methods.some(m => m.confirmed), firstLogin: !lastLogin /* as read, before the stamp */ }`.
6. On failure:
   - The attempt stays counted in `account.failedLoginAttempts`.
   - If it reached the threshold (`locked`/`lockReason`/`lockEnds` are set), throw `INVALID_CREDENTIALS` with `details = { lockEnds }`.
   - Otherwise throw `INVALID_CREDENTIALS` with no details.

`verifyMfa` shares step 3 + 6 — both factors burn the same counter, so the user gets `threshold` total tries across password and TOTP, not `2 × threshold`.
