# Users: accounts, passwords, locks

`UserService` of `@aooth/user`: create accounts, check passwords, lock, change. It works without Moost. In a Moost app the flows ([workflows.md](workflows.md)) call it; use it in your own code for seeds, admin routes and settings.

Related: [password.md](password.md) (rules, hashing) · [mfa.md](mfa.md) (second factor, codes, devices) · [user-stores.md](user-stores.md).

## Set up

```ts
import { ppHasMinLength, UserService, UserStoreMemory } from "@aooth/user";

const store = new UserStoreMemory<{ email?: string }>(undefined, { handleFields: ["email"] });
export const users = new UserService(store, {
  password: { policies: [ppHasMinLength(12)] },
  emailField: "email", // UsersStoreAtscriptDb finds it by @aooth.user.email
});
```

| Option                                            | Default                                                                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `password.policies`                               | none                                                                                                                                              |
| `password.historyLength`                          | `0` (the current password is always refused)                                                                                                      |
| `password.maxAgeMs`                               | `0`: does not expire                                                                                                                              |
| `password.pepper`, `scryptN`/`R`/`P`, `keyLength` | [password.md](password.md)                                                                                                                        |
| `lockout`                                         | 10 tries, 15 minutes. **In an object that you pass, a missing field is `0`**: `{ threshold: 5 }` locks for good, `threshold: 0` is off. Give both |
| `deviceTrust.secret`                              | not set. Needed for trusted and known devices                                                                                                     |
| `emailField`                                      | found by the store, unless you pass `handleFields` to it                                                                                          |
| `clock`                                           | `Date.now` (a function)                                                                                                                           |

## Rules

- **`id` everywhere, a login name only in `login()`, `findByHandle()`, `findByIdentifier()`.** The `id` is what sessions and permissions point to.
- **Check values of a request body for `typeof x === "string"`** before you pass them on. A name that is no text belongs to nobody, a password that is no text is wrong or refused.
- **`createUser()` makes an inactive account.** Call `activateAccount(id)`, else sign-in fails with `INACTIVE`, which the flow shows as "wrong password".
- **`createUser()` checks no rules** and accepts a user name that is the address of somebody else. For values from a form: call `checkPolicies(password)` first, and allow only names such as `/^[a-z][a-z0-9._-]{2,29}$/` (no `@`, no `+`, no digit in front). `username` is looked up first, so such a name takes over the address.
- `extras` of `createUser()` replaces whole fields: with `{ account: {…} }` give all of `account`. Pass required columns, `roles` too. `id` is made for you, unless you pass one.
- **Never pass a request body to `update()`**: it writes `roles`, `account` and `mfa` too. Pick the columns by name.
- **One answer for every refusal of a sign-in.** `login()` throws `NOT_FOUND`, `INACTIVE`, `LOCKED` or `INVALID_CREDENTIALS`; a stranger may not see which one.
- **`UserService` knows nothing about sessions.** After `setPassword`, `changePassword`, `deactivateAccount`, `deleteUser` or `lockAccount` call `auth.revokeAllForUser(id)` ([auth.md](auth.md)). The bundled flows do it.
- `verifyPassword()` counts nothing and ignores locks: never behind a route. Use `reauthenticate()`.
- The record has the password hash, the TOTP secret and device tokens: never send `user`, `user.mfa`, `user.passkeys` or `user.recoveryCodes` to a browser.
- Delete connected provider accounts yourself: `federatedStore.deleteAllForUser(id)`.

## Methods

| Method                                                                                         | Does                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createUser(name, password?, extras?)`                                                         | New inactive account, returns the user. Without a password: a random one that nobody knows, `password.isInitial: true`                                                         |
| `activateAccount(id, { verifiedEmail? }?)`, `deactivateAccount(id)`, `deleteUser(id)`          |                                                                                                                                                                                |
| `update(id, patch)`                                                                            | Objects are merged, lists replaced                                                                                                                                             |
| `getUser(id)`                                                                                  | Throws `NOT_FOUND`                                                                                                                                                             |
| `getUserSnapshot(id, scope)`                                                                   | The same, read once per `scope` object (the event context) until the next write through the service                                                                            |
| `findByHandle(name)`                                                                           | `username`, then the email and phone columns. For sign-in and recovery. `null` for nobody                                                                                      |
| `findByIdentifier(value)`                                                                      | Also by `id`. For admin search, never for a sign-in                                                                                                                            |
| `storedHandle(user, typed)`                                                                    | The column of the user that really equals `typed`, else `undefined`                                                                                                            |
| `login(name, password, lockout?, { recordLogin? }?)`                                           | `{ user, mfaRequired, firstLogin }`                                                                                                                                            |
| `recordLogin(id, { keepFailedCount? }?)`                                                       | Sets `lastLogin`, count of failures to 0                                                                                                                                       |
| `assertCanSignIn(id, fresh?, lockout?)`                                                        | The checks of `login()` without a password. Throws `INACTIVE`, `LOCKED`                                                                                                        |
| `reauthenticate(id, password, lockout?)`                                                       | Password again before something important. Counts wrong ones                                                                                                                   |
| `changePassword(id, old, next, repeated?, lockout?)`                                           | Checks the old one. Drops trusted devices. Returns the time                                                                                                                    |
| `setPassword(id, next, expectedLastChanged?)`                                                  | Without the old one, checks rules and history, not who is calling. The third argument writes only over that password (`user.password.lastChanged`), else `INVALID_CREDENTIALS` |
| `isPasswordExpired(user, now?)`, `checkPolicies(password, data?)`, `getTransferablePolicies()` | [password.md](password.md)                                                                                                                                                     |
| `lockAccount(id, reason, duration?)`                                                           | Without `duration` the lock does not end                                                                                                                                       |
| `unlockAccount(id)`, `getLockStatus(user.account)`                                             | The status is `{ locked, expired, byAttempts, reason, lockEnds }`; `byAttempts`: by wrong passwords or codes, not by `lockAccount()`                                           |
| `setVerifiedEmail(id, email)`                                                                  | Notes an address that the user has proven. Not a login name                                                                                                                    |
| `getCorrespondenceEmail(user)`                                                                 | Address for notices: `account.verifiedEmail`, then a confirmed `email` factor, then the column `emailField`. May be overridden with an async method: `await` it                |
| `onUserWrite((id) => …)`                                                                       | After every write through this service. Returns the function that ends it                                                                                                      |
| `revokeInvitation(id)`                                                                         | Withdraws an open invite and deletes the account ([invites.md](invites.md))                                                                                                    |

## Sign-in of your own

```ts
import { UserAuthError } from "@aooth/user";
import { users } from "./users";

export async function signIn(name: unknown, password: unknown) {
  const wrong = { error: "Wrong name or password" };
  if (typeof name !== "string" || typeof password !== "string") return wrong;
  try {
    const { user, mfaRequired } = await users.login(name, password, undefined, {
      recordLogin: false,
    });
    if (mfaRequired) return { next: "code" }; // keep user.id on the server: mfa.md
    await users.recordLogin(user.id);
    return { userId: user.id }; // now auth.issue(user.id)
  } catch (error) {
    if (error instanceof UserAuthError) return wrong;
    throw error; // the database is down: 500
  }
}
```

- Without `recordLogin: false`, `login()` writes `lastLogin` at once. Use it when a code or a new password still has to follow.
- After a sign-in without `login()` (a link, a provider) call `assertCanSignIn(id)`, ask for the second factor if `getAvailableMfaMethods(user.mfa)` or `user.passkeys` has an entry, and call `recordLogin(id)` at the end.
- Limit attempts per address too ([rate-limit.md](rate-limit.md)): the lock does not stop one password that is tried on many names.

## Locks

- One count for wrong passwords and wrong TOTP codes together. A try is counted before it is checked, so parallel requests get no extra ones. The count starts over after a complete sign-in, or when a lock ends.
- A locked account throws `LOCKED` with `details.lockEnds` (`0`: does not end), also for the right password. A lock ends no sessions.
- A lock set with `lockAccount()` is told to the right password only: `login()`, `reauthenticate()` and `changePassword()` throw `INVALID_CREDENTIALS` for a wrong one, and for every password after `threshold` wrong ones, until the lock ends.
- A stranger who knows the name can lock an account. Keep a `duration`.
- A reset by an administrator does not lift a lock: call `unlockAccount(id)`.

## Email and phone as login names

```atscript
@aooth.user.email
@db.index.unique
email?: string.email

@aooth.user.phone
@db.index.unique
phone?: string
```

- Without `@db.index.unique` the column is not used (log: `the email handle is DISABLED`): then recovery by email sends nothing. One column for each of the two.
- Letters must match exactly, until the model says otherwise: `@normalize.trim @normalize.lowercase` on the `email` column, and `annotate User { @normalize.trim @normalize.lowercase username }` for the inherited name. Then the table stores and finds both in lower case (`UsersStoreAtscriptDb` only). Rows from before must be rewritten once.
- Send mail to the stored address, never to the typed one: `storedHandle(user, typed)`. A database can take two different addresses for the same.
- Whoever may write these columns, `username` or `roles` owns the sign-in. Never put them into `allowedFields` of a role; ask for a code first ([recovery-and-signup.md](recovery-and-signup.md)).

## Errors

`UserAuthError` has `type`, `code`, `message`, `details`. Compare `type`.

| `type`                                                            | Status | Notes                                                                             |
| ----------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------- |
| `NOT_FOUND`                                                       | 404    |                                                                                   |
| `ALREADY_EXISTS`, `CAS_EXHAUSTED`                                 | 409    | the second one: others kept writing, try again                                    |
| `INACTIVE`, `LOCKED`                                              | 403    | `details`: `reason`, `lockEnds`                                                   |
| `INVALID_CREDENTIALS`, `MFA_INVALID`                              | 400    | `details.lockEnds` only when this try locked the account                          |
| `MFA_NOT_CONFIGURED`, `PASSWORDS_MISMATCH`, `PASSWORD_IN_HISTORY` | 400    |                                                                                   |
| `POLICY_VIOLATION`                                                | 422    | `details.policies`: every rule. Also for an empty password or one that is no text |
| `PASSKEY_…`, `LAST_SIGN_IN_METHOD`                                |        | [passkeys.md](passkeys.md#in-your-own-code)                                       |

In Moost, `@Intercept(userAuthErrorInterceptor)` of `@aooth/auth-moost` on a controller answers with these (`userAuthErrorToHttp(error)` for one place): `{ message, code, params?, field? }`. A refused password also has `errors: [{ path: "newPassword", message, code, custom: true }]`, with the translated reasons in `message`. Not on a route that signs in, and not globally: `404` and `403` tell who has an account.

Docs: https://aooth.moost.org/user/ · https://aooth.moost.org/user/service · https://aooth.moost.org/api/user
