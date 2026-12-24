# `UserService`

`UserService<T>` is the single orchestrator for everything credential-related. Every higher-level package in aoothjs (auth, auth-moost) ultimately delegates to a `UserService`. This page is the reference for its constructor, config, and every public method.

## Constructor

```ts
import { UserService, UserStoreMemory } from "@aooth/user"

const users = new UserService<T extends object = object>(
  store: UserStore<T>,
  config?: UserServiceConfig,
)
```

The generic `T` extends the base `UserCredentials` with custom columns of your choice (e.g. `tenantId`, `displayName`, and your own `email`/`phone` login handles). `id` and `username` are the only handle-bearing fields on the base — `T` adds every _extra_ column, including any secondary login handle. Those flow through `LoginResult.user`, the `createUser(extras)` parameter, and `update(patch)`.

Source: [`user-service.ts:74`](https://github.com/moostjs/aoothjs/blob/main/packages/user/src/user-service.ts#L74).

::: tip Identity model — `id` vs. handle
The stable surrogate **`id`** is the token subject (`useAuth().getUserId()`) and the key for **every read-by-identity and every write** on this service (`getUser`, `update`, `setPassword`, the MFA/lock/trusted-device methods, …). The **one** exception is `login(handle, …)`, which resolves a **handle** via `UserStore.findByHandle` — `username` first, then whatever secondary handle fields your model declares (e.g. `email`, then `phone`; see [Credentials Model](./credentials)). Two passthrough reads cover the rest: `findByHandle` (deterministic login resolution) and `findByIdentifier` (permissive `id`→`username`→ the configured handles, for admin/recovery). See [Stores](./stores).
:::

### Generic example — custom user shape

```ts
interface AppUser {
  tenantId: string;
}

const users = new UserService<AppUser>(store, {
  password: { pepper: process.env.PEPPER },
});

// `id` is minted automatically; `username` is the 1st arg.
const u = await users.createUser("alice", "p4ssw0rd!", { tenantId: "acme" });

const { user } = await users.login("alice", "p4ssw0rd!"); // handle = username or a configured handle field
user.tenantId; // ← typed as string
user.id; // ← base field, the token subject
```

## Config reference

`UserServiceConfig` is a plain object. All fields are optional.

| Field                    | Type                  | Default    | Effect                                                                                                                                                                              |
| ------------------------ | --------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `password.pepper`        | `string`              | `""`       | Static prefix prepended to every password before scrypt. Store in env / secret manager — **never in the DB**.                                                                       |
| `password.historyLength` | `number`              | `0`        | Number of previous hashes to keep in `password.history[]`. `0` disables history checks.                                                                                             |
| `password.scryptN`       | `number`              | `16384`    | scrypt cost parameter (CPU/memory).                                                                                                                                                 |
| `password.scryptR`       | `number`              | `8`        | scrypt block size.                                                                                                                                                                  |
| `password.scryptP`       | `number`              | `5`        | scrypt parallelization; `1` when `scryptN` or `scryptR` is set ([cost tuning](./password#cost-tuning)).                                                                             |
| `password.keyLength`     | `number`              | `64`       | Derived key length in bytes.                                                                                                                                                        |
| `password.policies`      | `PasswordPolicyDef[]` | `[]`       | Password rules enforced by `changePassword`/`setPassword`. See [Policies](./policy).                                                                                                |
| `lockout.threshold`      | `number`              | see below  | Failed-login attempts before auto-locking. `0` disables lockout.                                                                                                                    |
| `lockout.duration`       | `number`              | see below  | Lock duration in ms. `0` ⇒ permanent.                                                                                                                                               |
| `deviceTrust.secret`     | `string`              | —          | HMAC key for trusted-device tokens. Required to call any `*TrustedDevice` method.                                                                                                   |
| `emailField`             | `string`              | —          | Name of your `@aooth.user.email` column. The signup and invite workflows write the email there; last link of `getCorrespondenceEmail`'s chain. Also readable as `users.emailField`. |
| `clock`                  | `() => number`        | `Date.now` | Time source. Override in tests for deterministic lockout/expiry.                                                                                                                    |

**Lockout defaults.** Without a `lockout` object, accounts lock after 10 failed sign-ins for 15 minutes (`{ threshold: 10, duration: 900_000 }`). A `lockout` object you pass is used as given, each missing field defaulting to `0`: `{ threshold: 5 }` locks permanently, and `{ threshold: 0 }` turns lockout off. Wrong passwords and wrong TOTP codes count toward the same threshold. The count is reset by a completed sign-in (the password alone only when no second factor is due), a correct TOTP code, `unlockAccount`, and when a timed lock lapses: the first failure after a lapsed lock counts as the first of a new `threshold`, so one wrong password never locks the account again. A permanent lock never lapses.

```ts
new UserService(store); // locks after 10 failures, for 15 minutes
new UserService(store, { lockout: { threshold: 5, duration: 30 * 60_000 } });
new UserService(store, { lockout: { threshold: 0 } }); // no lockout
```

::: warning Pepper is irrecoverable
Losing the pepper invalidates every stored hash. Treat it like a database master key: rotate via app-level dual-write, store in a secrets manager, and never commit it.
:::

## Login flow

`UserService.login(handle, password)` — `handle` is a `username` **or** one of your model's configured secondary handle fields, resolved via `UserStore.findByHandle` (`username` first, then the configured handle fields in order — e.g. `email`, then `phone`; never a permissive `$or`):

1. Look up the user by handle — throws `NOT_FOUND` if missing.
2. Reject if `account.active === false` — throws `INACTIVE`.
3. Reject if locked — throws `LOCKED`. A timed lock whose `lockEnds` is past is lifted instead and the failed count starts over, in one compare-and-set write (`withCas`), so concurrent sign-ins can't lose a counted failure or lift a lock that tripped again.

   Each of these early exits still verifies the submitted password against a throwaway hash (same hasher, same cost; a weaker stored hash is topped up to that cost), so response time does not reveal whether the account exists, is inactive or is locked. Map all three to one client-facing answer yourself if you call `login()` directly; `AuthWorkflow` does it for you (see [lockout disclosure](/moost/workflows#lockout-disclosure)).

4. Count the attempt — in the same compare-and-set write as step 3 — then verify the password. Counting first means that of any number of parallel guesses at most `lockout.threshold` are ever checked; the rest get `LOCKED`. (With lockout off nothing is counted ahead.)
   - On success: gives the attempt back, [hashes a weaker stored hash again](./password#cost-tuning), stamps `lastLogin`, returns `{ user, mfaRequired, firstLogin }` where `mfaRequired` is `true` iff at least one confirmed MFA method exists and `firstLogin` is `true` iff `lastLogin` was unset before this stamp, and resets `failedLoginAttempts` — unless `mfaRequired`: then the count stays until the sign-in completes (a correct `verifyMfa` code resets it; after a second factor of your own, call `recordLogin(id)`), so a known password does not restart the second factor's guesses. With `{ recordLogin: false }` a correct password leaves `lastLogin` and the failed count as they were (a lapsed lock is still lifted first, step 3) — call `recordLogin(id)` once your sign-in completes (`AuthWorkflow` does, in `record-login`).
   - On failure: the attempt stays counted, and the account locked (`locked`/`lockReason`/`lockEnds`) if it reached the threshold; throws `INVALID_CREDENTIALS` (with `details.lockEnds` when the lock fired on this attempt).

`verifyMfa`, `reauthenticate` and `changePassword` share this exact lockout counter — total tries across all of them is `threshold`.

## Methods — overview

All methods are `async` unless explicitly marked `(sync)`.

| Method                                                                                    | Returns                         | Throws                                                                                                            | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createUser`                                                                              | `UserCredentials & T`           | `ALREADY_EXISTS`                                                                                                  | Mints `id` (`randomUUID`); `extras.id` overrides. `ALREADY_EXISTS` on duplicate `username` **or** any configured handle field.                                                                                                                                                                                                                                                                                                                        |
| `getUser`                                                                                 | `UserCredentials & T`           | `NOT_FOUND`                                                                                                       | By **`id`**.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `findByHandle`                                                                            | `(UserCredentials & T) \| null` | —                                                                                                                 | Login resolver: `username` then the configured handle fields.                                                                                                                                                                                                                                                                                                                                                                                         |
| `findByIdentifier`                                                                        | `(UserCredentials & T) \| null` | —                                                                                                                 | Permissive: `id` → `username` → the configured handle fields.                                                                                                                                                                                                                                                                                                                                                                                         |
| `login`                                                                                   | `LoginResult<T>`                | `NOT_FOUND` / `INACTIVE` / `LOCKED` / `INVALID_CREDENTIALS`                                                       | Arg is a **handle** (`username` or a configured handle field).                                                                                                                                                                                                                                                                                                                                                                                        |
| `recordLogin`                                                                             | `number`                        | —                                                                                                                 | Stamps `lastLogin` + resets `failedLoginAttempts`; by **`id`**. The single login-stamp writer. Returns the timestamp.                                                                                                                                                                                                                                                                                                                                 |
| `verifyPassword`                                                                          | `boolean`                       | `NOT_FOUND`                                                                                                       | No side effects, bypasses lockout.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `reauthenticate`                                                                          | `UserCredentials & T`           | `NOT_FOUND` / `INACTIVE` / `LOCKED` / `INVALID_CREDENTIALS`                                                       |
| `changePassword`                                                                          | `number`                        | `PASSWORDS_MISMATCH` / `INACTIVE` / `LOCKED` / `INVALID_CREDENTIALS` / `POLICY_VIOLATION` / `PASSWORD_IN_HISTORY` | Drops every trusted device.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `setPassword`                                                                             | `number`                        | `INVALID_CREDENTIALS` (with `expectedLastChanged`) / `POLICY_VIOLATION` / `PASSWORD_IN_HISTORY`                   | Admin-style — no current password required. Drops every trusted device.                                                                                                                                                                                                                                                                                                                                                                               |
| `deleteUser`                                                                              | `void`                          | `NOT_FOUND`                                                                                                       |                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `update`                                                                                  | `UserCredentials & T`           | `NOT_FOUND`                                                                                                       | Deep-merge patch.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `activateAccount` / `deactivateAccount`                                                   | `void`                          | `NOT_FOUND`                                                                                                       | A deactivated user cannot sign in or refresh, so their sessions end with the current access token — call `auth.revokeAllForUser(id)` to end them at once. Both end an unfinished signup (`account.pendingSignup`).                                                                                                                                                                                                                                    |
| `acceptInvitation(id, nonce)`                                                             | `boolean`                       | `NOT_FOUND`                                                                                                       | One compare-and-set write: clears `account.pendingInvitation`, `account.invitedBy` and `account.inviteContext` only while pending and `account.inviteNonce` equals `nonce` (no nonce on the row → any). `false` = already accepted or replaced.                                                                                                                                                                                                       |
| `claimInvitation(id, nonce, next, newPassword)`                                           | `number \| false`               | `NOT_FOUND` / `POLICY_VIOLATION` / `PASSWORD_IN_HISTORY`                                                          | Checks `newPassword` as `setPassword` does, then sets it AND moves `account.inviteNonce` to `next` in one compare-and-set write — only while pending, the password still initial and the marker equal to `nonce` (no marker → any). The invite flow's password step. Returns the `password.lastChanged` written; `false` = used, replaced or accepted, nothing written — see [Invites — once the password is set](/moost/invites#after-the-password). |
| `updateInvitee(id, nonce, mutate)`                                                        | `boolean`                       | `NOT_FOUND`                                                                                                       | One compare-and-set write of `mutate(freshRow)`, only while the invite is pending and carries `nonce`. The accept phase writes the invitee's factor and username through it, so a superseded link never writes. `false` = nothing written.                                                                                                                                                                                                            |
| `refreshInvitation(id, patch)`                                                            | `boolean`                       | `NOT_FOUND` / `CAS_EXHAUSTED`                                                                                     | One compare-and-set write: applies `patch` (a re-invite's new `account.inviteNonce`, roles, extras, issuer, app context) only while `account.pendingInvitation` is set; a row whose link already set a password starts over in the same write (random initial password, no MFA methods, no trusted devices). `false` = accepted meanwhile, nothing written — see [Re-invites](/moost/invites#re-invites).                                             |
| `revokeInvitation(id)`                                                                    | `boolean`                       | `NOT_FOUND`                                                                                                       | Deletes a pending invite's account; its link answers 410 `INVITE_CANCELLED`. `false` when already accepted or changed meanwhile — see [Revoking an invite](/moost/invites#revoking-an-invite).                                                                                                                                                                                                                                                        |
| `lockAccount`                                                                             | `void`                          | `NOT_FOUND`                                                                                                       | `duration=0` ⇒ permanent.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `unlockAccount`                                                                           | `void`                          | `NOT_FOUND`                                                                                                       | Resets `failedLoginAttempts` too.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `getLockStatus` (sync)                                                                    | `LockStatus`                    | —                                                                                                                 |                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `checkPolicies`                                                                           | `PolicyCheckResult`             | —                                                                                                                 |                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `getTransferablePolicies` (sync)                                                          | `TransferablePolicy[]`          | —                                                                                                                 | Transferable policies only (with a `serialized` form).                                                                                                                                                                                                                                                                                                                                                                                                |
| `addMfaMethod` / `confirmMfaMethod` / `removeMfaMethod`                                   | `void`                          | `NOT_FOUND` / `MFA_NOT_CONFIGURED`                                                                                |                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `setDefaultMfaMethod`                                                                     | `void`                          | `MFA_NOT_CONFIGURED`                                                                                              | Empty `name` clears the default.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `setMfaAutoSend`                                                                          | `void`                          | `NOT_FOUND`                                                                                                       |                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `getAvailableMfaMethods` (sync)                                                           | `MfaMethodInfo[]`               | —                                                                                                                 | Masks `value`.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `verifyTotpSetupCode`                                                                     | `void`                          | `NOT_FOUND` / `MFA_NOT_CONFIGURED` / `MFA_INVALID`                                                                | Verify first code + flip method to confirmed.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `verifyMfa`                                                                               | `void`                          | `NOT_FOUND` / `INACTIVE` / `LOCKED` / `MFA_INVALID` / `MFA_NOT_CONFIGURED`                                        | 4th arg `lockoutOverride?`.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `isPasswordExpired` (sync)                                                                | `boolean`                       | —                                                                                                                 | Against `config.password` expiry policy.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `issueTrustedDevice` (sync)                                                               | `TrustedDeviceRecord`           | plain `Error` if `deviceTrust.secret` unset                                                                       |                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `addTrustedDevice` / `verifyTrustedDevice` / `revokeTrustedDevice` / `listTrustedDevices` | varies                          | `NOT_FOUND`                                                                                                       |                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `getPasswordHasher` (sync)                                                                | `PasswordHasher`                | —                                                                                                                 | Escape hatch.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `getConfig` (sync)                                                                        | `Readonly<ResolvedConfig>`      | —                                                                                                                 |                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Methods — reference

### `createUser`

Creates a fresh user record. If `password` is omitted, a random password is generated and `password.isInitial` is set `true`.

```ts
createUser(
  username: string,
  password?: string,
  extras?: Partial<T>,
): Promise<UserCredentials & T>
```

```ts
// minimal
await users.createUser("alice", "S3cret!");

// generated initial password (e.g. invitation flow)
const u = await users.createUser("bob");
u.password.isInitial; // → true

// custom columns
await users.createUser("carol", "p4ss", { tenantId: "acme", email: "c@x.dev" });
```

::: warning Top-level `extras` keys replace
`extras` is shallow-merged AFTER the base record is constructed. If you pass `extras.account`, you replace the entire base `account` sub-object — you don't merge into it.
:::

::: warning `account.active` defaults to `false`
`AuthWorkflow`'s invite accept phase relies on this — pending invitees stay inactive until accept. For seed scripts, admin-create flows, or tests that don't go through invite, **call `activateAccount(id)` after** or `login()` throws `UserAuthError("INACTIVE")`. The login workflow deliberately re-maps `INACTIVE` to `"Invalid credentials"` (anti-enumeration), so the client-side failure looks identical to a wrong password.

```ts
const u = await users.createUser("alice", "S3cret!");
await users.activateAccount(u.id); // ← required outside the invite flow
```

:::

### `getUser` / `findByHandle` / `findByIdentifier`

```ts
getUser(id: string): Promise<UserCredentials & T> // throws NOT_FOUND
findByHandle(handle: string): Promise<(UserCredentials & T) | null>
findByIdentifier(value: string): Promise<(UserCredentials & T) | null>
```

`getUser` is the strict identity read by **`id`** (the token subject) — it throws `NOT_FOUND` when there's no row. The two `find*` passthroughs return `null` instead of throwing:

- **`findByHandle`** — the deterministic login resolver: matches `username` exactly, then each configured secondary handle field exactly, in order (e.g. `email`, then `phone` — whatever your model declares via `@aooth.user.*`; see [Credentials Model](./credentials)). Use it anywhere you have a user-supplied login handle (the login workflow's identity-resolution default delegates here).
- **`findByIdentifier`** — permissive admin/recovery lookup: `id`, then `username`, then the configured handle fields (first match). Never use it for login — a value that is one user's username and another's handle would resolve ambiguously.

A database may compare text loosely (MySQL's default collation finds `ana@example.com` for `ana@éxample.com`), so the row a lookup returns is not proof that the typed address belongs to that account. Before you **deliver to** an address someone typed, take the account's own copy of it:

```ts
storedHandle(user: UserCredentials & T, typed: string): string | undefined

const user = await users.findByHandle(typed);
const address = user && users.storedHandle(user, typed); // as stored; undefined for a look-alike
```

`storedHandle` returns the top-level text column equal to `typed` once both are trimmed and lower-cased, `undefined` when there is none. The bundled recovery, magic-link, invite and federated-link steps use it.

### `getUserSnapshot` / `onUserWrite`

```ts
getUserSnapshot(id: string, scope: object): Promise<UserCredentials & T>
onUserWrite(listener: (id: string | undefined) => void): () => void
```

`getUserSnapshot` is `getUser` memoized per `scope` — pass an object that lives for one unit of work, typically the current event context (`current()` from `@wooksjs/event-core`). Repeated reads of the same user in that scope share one store read until any write goes through this service; then the next read is fresh. A rejection (e.g. `NOT_FOUND`) is not kept. Writes made around the service (another process, a direct table write) are not seen inside the scope — use `getUser` where that matters. The bundled auth workflow uses it so one login step chain reads the user once.

`onUserWrite` reports every settled write made through the service (or its store) with the written user's id — the hook for evicting your own cross-request caches, e.g. the opt-in ARBAC record cache:

```ts
const off = users.onUserWrite((id) => arbacUserCache.invalidate(id));
```

### `login`

```ts
login(
  handle: string,
  password: string,
  lockoutOverride?: Partial<LockoutConfig>,
  opts?: { recordLogin?: boolean }, // false: a correct password records no login
): Promise<LoginResult<T>>
// handle = username OR a configured handle field (resolved via findByHandle)
// LoginResult<T> = { user: UserCredentials & T; mfaRequired: boolean; firstLogin: boolean }
```

`mfaRequired` is `true` iff the user has at least one **confirmed** MFA method. `firstLogin` is `true` iff the account had never signed in: its `account.lastLogin` was unset when `login` read it, before stamping it — `user.account.lastLogin` already carries the new stamp, so read this instead. `recordLogin: false` records no login on a correct password — no stamp, and the failed count stays as it was (a lapsed lock is still lifted first) — for a sign-in that completes later (a second factor, a forced password change): call `recordLogin(id)` then, so an abandoned attempt records nothing. Source: [`user-service.ts`](https://github.com/moostjs/aoothjs/blob/main/packages/user/src/user-service.ts).

```ts
try {
  const { user, mfaRequired } = await users.login("alice", input);
  if (mfaRequired) return startMfaChallenge(user);
  return issueSession(user);
} catch (e) {
  if (e instanceof UserAuthError && e.type === "LOCKED") {
    return tooManyAttempts(e.details?.lockEnds);
  }
  throw e;
}
```

### `recordLogin`

```ts
recordLogin(id: string, opts?: { keepFailedCount?: boolean }): Promise<number> // returns the stamped timestamp
```

Stamps `account.lastLogin = clock()` and resets `account.failedLoginAttempts = 0` (`{ keepFailedCount: true }` keeps the count) — the **single writer** of `lastLogin`. `login()` calls it internally on a valid verify, keeping the count while a second factor is due; call it once a second factor of your own passed; call it yourself for any login that bypasses `login()` (e.g. a passwordless / SSO sign-in you mint a session for directly). Returns the timestamp written so a caller holding an in-memory row can patch it without re-reading.

> **Passwordless logins must call this — otherwise `lastLogin` stays `0`.** Any sign-in that establishes a session without going through `login()` (federated, magic-link, invite/signup auto-login) won't stamp `lastLogin` on its own, and a stale `lastLogin` corrupts anything keyed on it (e.g. a derived `isFirstLogin = !lastLogin` re-fires first-login UX on every subsequent sign-in). `@aooth/auth-moost` already routes **every** workflow login through this via its `record-login` funnel step (see [Workflows — Event hooks](/moost/workflows#event-hooks)); call `recordLogin` directly only for a bespoke login path outside that workflow.

### `verifyPassword`

Side-effect-free password check. It counts **no** lockout attempt and ignores a lock.

```ts
verifyPassword(id: string, password: string): Promise<boolean>
```

Do not put it behind a route: whoever holds a session could try passwords without limit. Use `reauthenticate` there.

### `reauthenticate`

A signed-in user enters their password again — for confirm-your-password gates (delete account, change email).

```ts
reauthenticate(
  id: string,
  password: string,
  lockoutOverride?: Partial<LockoutConfig>,
): Promise<UserCredentials & T>
```

Shares the failed-attempt count and the lock with `login`: a wrong password throws `INVALID_CREDENTIALS` (with `details.lockEnds` when it locked the account), a locked or inactive account throws `LOCKED` / `INACTIVE` without checking the password. A right one counts nothing, records no login and returns the account. The lock is the account's: one caused by someone else's wrong guesses at the sign-in form also stops the signed-in owner here until it ends.

### `changePassword`

```ts
changePassword(
  id: string,
  currentPassword: string,
  newPassword: string,
  repeatPassword?: string,
  lockoutOverride?: Partial<LockoutConfig>,
): Promise<number>
```

Returns the `password.lastChanged` it wrote. The current password is checked with `reauthenticate`, so a wrong one counts toward the lockout. Order of checks: `PASSWORDS_MISMATCH` → `INACTIVE` / `LOCKED` → `INVALID_CREDENTIALS` → policies → history. History is checked in parallel against the current hash plus every entry in `password.history[]`.

### `setPassword`

Admin path — skips current-password verification, still enforces policies and history.

```ts
setPassword(id: string, newPassword: string, expectedLastChanged?: number): Promise<number>
```

Returns the `password.lastChanged` it wrote. With `expectedLastChanged` (the `password.lastChanged` you read before, `0` for none) it replaces that password only: one set in the meantime stays, and the call throws `INVALID_CREDENTIALS`.

Both password methods drop every [trusted device](./mfa#trusted-devices) in the same write: a remembered device skips MFA, so it never outlives the password it was trusted with. The next sign-in on each device asks for the second factor again. The seen-device ledger (the "new sign-in" notice) is not touched.

`UserService` knows nothing about tokens, so neither password method ends the user's sessions. In an admin reset (or any password change you build yourself), revoke them afterwards with `AuthCredential.revokeAllForUser(id)` — otherwise a session opened with the old password stays valid. The bundled change-password, recovery and forced-change-at-login workflows already do this; see [Workflows](/moost/workflows#change-password-auth-change-password-flow).

### `update`

```ts
update(id: string, patch: Partial<UserCredentials & T>): Promise<UserCredentials & T>
```

Deep-merges the patch via `store.update({ set })` and returns the re-read record.

### `lockAccount` / `unlockAccount`

```ts
lockAccount(id: string, reason: string, duration?: number): Promise<void>
unlockAccount(id: string): Promise<void>
```

`duration` is milliseconds. `0` or `undefined` ⇒ permanent. A timed lock lapses like one tripped by failures: the next sign-in check lifts it and the failed count starts over. `unlockAccount` lifts any lock and resets the count.

::: warning `lockEnds: 0` is permanent
The expiry check is `lockEnds > 0 && lockEnds < now`. `0` is "no expiry", not "no lock".
:::

### `getLockStatus` (sync)

```ts
getLockStatus(account: AccountData): LockStatus
// LockStatus = { locked: boolean; expired: boolean; reason: string; lockEnds: number }
```

`expired` is `true` only when `lockEnds > 0 && lockEnds < now`. `login`, `verifyMfa` and `assertCanSignIn` lift such a lock (and restart the failed count) themselves; read it to show a lock's state, not to unlock.

### `checkPolicies`

```ts
checkPolicies(
  password: string,
  passwordData?: PasswordData,
): Promise<PolicyCheckResult>
// PolicyCheckResult = { passed: boolean; policies: { description: string, passed: boolean }[]; errors: string[] }
```

Passing `passwordData` lets policies reason about `lastChanged` / `history`.

### `getTransferablePolicies` (sync)

```ts
getTransferablePolicies(): TransferablePolicy[]
// TransferablePolicy = { rule: string; description?: string; errorMessage?: string }
```

Returns only transferable policies, meaning those built by `definePasswordPolicy` with `args` (including every `ppHas*` factory). `rule` is a self-contained function literal `(v) => …` that the client compiles and calls with the password. Backend-only policies are left out. See [Policies](./policy#transferable-policies).

### MFA — `addMfaMethod` / `confirmMfaMethod` / `removeMfaMethod`

```ts
addMfaMethod(id: string, method: MfaMethod): Promise<void>
confirmMfaMethod(id: string, name: string): Promise<void>
removeMfaMethod(id: string, name: string, unless?: (user: UserCredentials) => boolean): Promise<void>
```

`addMfaMethod` upserts by `name`. Removing the current `defaultMethod` clears it.

`unless` keeps a rule such as "at least one factor stays" under parallel removals: it is asked with the record the write is based on, and nothing is removed when it answers `true`. It can be asked more than once (the write retries on a concurrent change), so keep it free of side effects other than noting its last answer.

### `verifyMfa`

```ts
verifyMfa(
  id: string,
  code: string,
  config?: TotpConfig,
  lockoutOverride?: Partial<LockoutConfig>,
): Promise<void>
```

TOTP-only path. Increments the **same** `failedLoginAttempts` counter as `login`. Pass `lockoutOverride` to apply a per-call lockout posture (e.g. a stricter threshold for privileged accounts). Throws `MFA_INVALID` (with `details.lockEnds` when the failure tripped a lock) or `MFA_NOT_CONFIGURED` when no confirmed `totp` method exists.

### `verifyTotpSetupCode`

```ts
verifyTotpSetupCode(id: string, code: string, config?: TotpConfig): Promise<void>
```

Enrollment-confirm helper: verifies `code` against the user's **unconfirmed** `totp` method and flips it to `confirmed: true` in one call. Throws `MFA_INVALID` on a wrong code, `MFA_NOT_CONFIGURED` when there's no pending `totp` method. Use it instead of a manual `verifyTotpCode` + `confirmMfaMethod` pair.

### `isPasswordExpired`

```ts
isPasswordExpired(user: UserCredentials & T, now?: number): boolean
```

Sync check against the configured password-expiry policy. The `now` arg defaults to the injected clock — useful for deterministic tests.

> There are **no** `generateBackupCodes` / `consumeBackupCode` methods — backup codes are not bundled. See [MFA Primitives — Backup codes](./mfa#backup-codes).

### Trusted devices

```ts
issueTrustedDevice(userId: string, opts: { ip?: string; ttlMs: number; name?: string }): TrustedDeviceRecord
addTrustedDevice(id: string, record: TrustedDeviceRecord): Promise<void>
verifyTrustedDevice(userId: string, token: string, ip?: string): Promise<boolean>
revokeTrustedDevice(id: string, token: string): Promise<void>
listTrustedDevices(id: string): Promise<TrustedDeviceRecord[]>
```

The token is an opaque HMAC-signed string bound to the user (and optionally their IP). `verifyTrustedDevice` validates the signature, checks expiry, and (when issued with an `ip`) requires the same IP.

::: warning Requires `deviceTrust.secret`
Any trusted-device call throws a plain `Error` if `config.deviceTrust.secret` was not set on the service.
:::

## Clock injection for tests

Every place that reads "now" goes through `config.clock`. That makes lockout-expiry, MFA window, and trusted-device TTL tests deterministic.

```ts
let now = 1_700_000_000_000;
const users = new UserService(store, {
  clock: () => now,
  lockout: { threshold: 3, duration: 60_000 },
});

// trip the lock
for (let i = 0; i < 3; i++) {
  await users.login("alice", "wrong").catch(() => {});
}

// fast-forward past the lock
now += 60_001;
await users.login("alice", "correct"); // ✓ the lock lapsed (a wrong password would count as the 1st of 3)
```

## Escape hatches

```ts
users.getPasswordHasher(); // → PasswordHasher (hash/verify/generatePassword)
users.getConfig(); // → Readonly<ResolvedConfig>
```

Use sparingly — anything that should be reusable across consumers belongs as a first-class method on `UserService`.

## Testing

For unit tests, lower the scrypt cost so each hash takes single-digit ms instead of the production ~100 ms target:

```ts
const FAST_SCRYPT = { scryptN: 1024, scryptR: 1, scryptP: 1, keyLength: 32 };
const users = new UserService(store, { password: FAST_SCRYPT });
```

Hashes are self-describing, so production and test hashes coexist without breaking verification — useful when seeding fixtures from a snapshot.
