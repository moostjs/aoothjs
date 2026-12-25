---
description: Create accounts with your own columns, check a password, give strangers one answer, and finish a sign-in that needs more than a password.
---

# Create Users and Check Passwords

You make one `UserService` for the whole app. It reads and writes accounts through a [store](./stores):

```ts
// src/users.ts
import { ppHasMinLength, UserService, UserStoreMemory } from "@aooth/user";

/** Your own columns of the user table. */
export interface ShopUser {
  region: string;
  email?: string;
}

export const store = new UserStoreMemory<ShopUser>(undefined, { handleFields: ["email"] });

export const users = new UserService<ShopUser>(store, {
  password: { policies: [ppHasMinLength(12)] },
  emailField: "email",
});
```

`handleFields` lets people [sign in with their address](./find-users).

## Create an account

```ts
import { users } from "./users.ts";

const ana = await users.createUser("ana", "correct horse", {
  region: "North",
  email: "ana@shop.example",
});
await users.activateAccount(ana.id);
```

- **A new account is not active.** Until `activateAccount()` a sign-in fails with `INACTIVE`. This way somebody can first confirm the address.
- The third argument has your own columns. A database [refuses the account](https://db.atscript.dev/api/validation) when a required one is missing. The argument replaces whole fields: with `{ account: { … } }` you would have to give all of `account`.
- Without a password the account gets a random one that nobody knows. Its owner sets one through a [password reset](/auth/password-reset), an invite, or `setPassword()`.
- A name or address that is taken throws `ALREADY_EXISTS`.

::: warning `createUser()` checks no rules
It accepts the password `1`, and a user name that is the email address of somebody else. When the values come from a form, check both first:

```ts
import { users } from "./users.ts";

export async function signUp(name: unknown, password: unknown, region: string) {
  if (typeof name !== "string" || typeof password !== "string") return { error: "Missing" };
  if (!/^[a-z][a-z0-9._-]{2,29}$/.test(name)) return { error: "Choose another name" };
  const { passed, errors } = await users.checkPolicies(password);
  if (!passed) return { error: errors.join(" ") };
  const user = await users.createUser(name, password, { region });
  return { userId: user.id };
}
```

[Login Names](./find-users#names-that-look-like-an-address) says why a name must not look like an address.
:::

## Check a password

```ts
import { UserAuthError } from "@aooth/user";
import { users } from "./users.ts";

export async function signIn(name: unknown, password: unknown) {
  if (typeof name !== "string" || typeof password !== "string") {
    return { error: "Wrong name or password" };
  }
  try {
    const { user, mfaRequired } = await users.login(name, password);
    return mfaRequired ? { next: "code" } : { userId: user.id };
  } catch (error) {
    if (error instanceof UserAuthError) return { error: "Wrong name or password" };
    throw error; // the database is down: answer 500
  }
}
```

`login()` takes a login name, everything else the `id`. It returns:

| Field         | Meaning                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| `user`        | The [whole record](./credentials), with the password hash. Do not send it anywhere                         |
| `mfaRequired` | The account has a second factor, or a [passkey](./passkeys#second-factor). The sign-in is **not finished** |
| `firstLogin`  | Nobody has signed in to this account before                                                                |

::: danger One answer for every refusal
`login()` says why it refused: `NOT_FOUND`, `INACTIVE`, `LOCKED` or `INVALID_CREDENTIALS`. That is for your log. Shown to a stranger, it tells who has an account. All four take nearly the same time.
:::

- A JSON body can have anything in it, so check that name and password are texts, as above. A name that is no text belongs to nobody (`NOT_FOUND`), and a password that is no text is wrong.
- Wrong passwords are counted, and [lock the account](./lockout). That does not stop somebody who tries one password on a thousand names, so [limit attempts per address](/auth/rate-limit) too.
- After a sign-in, `auth.issue(user.id)` gives the user a [session](/auth/credentials).

`verifyPassword(id, password)` only compares. It counts nothing and ignores locks, so never put it behind a route. When a signed-in user has to type the password again, use [`reauthenticate()`](./change-password#confirm).

## When a password is not enough {#record-login}

`login()` writes the time into `account.lastLogin`. If more has to follow, a code or a new password, note the sign-in only at the end:

```ts
import { users } from "./users.ts";

const { user, mfaRequired } = await users.login("ana", "correct horse", undefined, {
  recordLogin: false,
});
if (mfaRequired) {
  // ask for the code and check it, see "Authenticator Apps"
}
await users.recordLogin(user.id);
```

`recordLogin()` also sets the count of wrong tries to zero. Call it after every sign-in that does not use `login()`, such as a link in a mail. Otherwise the next one looks like the first.

For such a sign-in, `assertCanSignIn(id)` does the checks without a password. It throws `NOT_FOUND`, `INACTIVE` or `LOCKED`, and returns the user. Then ask for a second factor, if `users.getAvailableMfaMethods(user.mfa)` or `user.passkeys` has an entry.

## Change an account

```ts
await users.update(id, { region: "South" });
```

`update()` changes the fields that you name. Lists are replaced as a whole.

::: danger Never pass a request body to `update()`
It writes every field, also `account`, `mfa`, and `roles` if you have it. Pick the columns that a user may change by name: `users.update(id, { region: String(body.region) })`.
:::

| To                            | Call                                                      |
| ----------------------------- | --------------------------------------------------------- |
| stop somebody from signing in | `deactivateAccount(id)`, then `auth.revokeAllForUser(id)` |
| let them in again             | `activateAccount(id)`                                     |
| delete the account            | `deleteUser(id)`, then `auth.revokeAllForUser(id)`        |
| lock it for a while           | [`lockAccount()`](./lockout#lock-by-hand)                 |

`UserService` does not know about sessions, so end them yourself with [`auth`](/auth/credentials#sign-out). Accounts connected with [Google or others](/idp/) are rows of their own: delete them with `deleteAllForUser(id)` of that store.

## Read an account {#getusersnapshot-onuserwrite}

`getUser(id)` returns the account, or throws `NOT_FOUND`. It reads the store each time. `getUserSnapshot(id, scope)` reads once as long as you pass the same object as `scope`, for example the request, and again after a write through this service.

`onUserWrite((id) => …)` calls you after every write through this service. Use it to clear a [cache](/moost/user-cache). It returns a function that ends it.

## Tests

Give the service a `clock` and move the time instead of waiting, and take a [cheap hash](./password#tests):

```ts
import { UserService, UserStoreMemory } from "@aooth/user";

let now = Date.UTC(2030, 0, 1);
const users = new UserService(new UserStoreMemory(), {
  clock: () => now,
  password: { scryptN: 1024, scryptR: 1, scryptP: 1 },
});
now += 15 * 60_000; // a quarter of an hour later
```

## Options {#config-reference}

| Option               | Default                  | See                                     |
| -------------------- | ------------------------ | --------------------------------------- |
| `password.policies`  | none                     | [Password Rules](./policy)              |
| `password.*`         | scrypt, no pepper        | [Password Hashing](./password)          |
| `lockout`            | 10 tries, 15 minutes     | [Lock Accounts](./lockout)              |
| `deviceTrust.secret` | not set                  | [Trusted Devices](./trusted-devices)    |
| `emailField`         | what the store has found | [Login Names](./find-users#email-field) |
| `clock`              | `Date.now`               | above                                   |

## Next steps

- [Login Names](./find-users)
- [Authenticator Apps (TOTP)](./mfa)
- [All methods of UserService](/api/user#userservice-t-extends-object-object)
