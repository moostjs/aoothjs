# User stores

| Store                                              | For                                                    |
| -------------------------------------------------- | ------------------------------------------------------ |
| `UserStoreMemory` (`@aooth/user`)                  | tests                                                  |
| `UsersStoreAtscriptDb` (`@aooth/user/atscript-db`) | SQLite, PostgreSQL, MySQL, MongoDB through Atscript DB |
| a class that extends `UserStore`                   | everything else                                        |

## In the database

```ts
import { UserService } from "@aooth/user";
import { UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import { db } from "./db";
import { User } from "./shop.as";

const store = new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }); // no cast needed
export const users = new UserService(store);
```

- The model extends `AoothArbacUserCredentials` (with `roles`) or `AoothUserCredentials` and adds `@db.table`. It brings `id`, `username`, `version`, `password`, `account`, `mfa`, `passkeys`, `recoveryCodes`, `trustedDevices`, `seenDevices`; you cannot declare these again. No email and no phone.
- The store finds the login columns by `@aooth.user.email` / `@aooth.user.phone` ([user.md](user.md#email-and-phone-as-login-names)). These annotations come from `arbacPlugin()`. Without that plugin pass `handleFields: ["email"]` to the store **and** `emailField: "email"` to `UserService`; then nothing checks for `@db.index.unique`.
- Create the table with `syncSchema` from `@atscript/db/sync`, with **all** models of the app in one call: tables of models that are missing in the list are dropped ([getting-started.md](getting-started.md#wiring)).
- A required column of your own needs a value in `createUser(…, extras)`, and in `prepareUser()` of the flows.

## The user table in an API

`password.hash`, the TOTP secret and the device tokens are ordinary columns. A read grant on the table needs a list of allowed columns, a write grant `allowedFields`:

```ts
import { defineRole, defineTableAccess } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import type { User } from "./shop.as";

type Attrs = { region: string };

export const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    defineTableAccess<Attrs, ArbacDbScope<typeof User>>("users", {
      read: { scope: () => ({ projection: { id: 1, username: 1, displayName: 1 } }) },
      write: {
        ops: ["update"],
        scope: (_user, userId) => ({ filter: { id: userId }, allowedFields: ["displayName"] }),
      },
    }),
  )
  .build();
```

Never in `allowedFields`: `roles`, `@arbac.attribute` columns, `username`, the email and phone columns, `password`, `account`, `mfa`, `passkeys`, `recoveryCodes`, `trustedDevices`, `seenDevices`. Whoever writes `passkeys` signs in as this user.

## The record

| Field                                                                                     | Meaning                                                                                                                |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `password`                                                                                | `hash`, `history`, `lastChanged`, `isInitial` (made by `createUser()`)                                                 |
| `account.active`                                                                          | `false`: cannot sign in                                                                                                |
| `account.locked`, `lockReason`, `lockEnds`                                                | `lockEnds: 0` with `locked: true`: does not end                                                                        |
| `account.failedLoginAttempts`, `lastLogin`                                                |                                                                                                                        |
| `account.verifiedEmail`                                                                   | the last proven address, for notices                                                                                   |
| `account.pendingSignup`, `pendingInvitation`, `invitedBy`, `inviteContext`, `inviteNonce` | written by the flows only                                                                                              |
| `mfa`                                                                                     | `methods: { name, confirmed, value, lastUsedWindow? }[]`, `defaultMethod`, `autoSend`. `value` of `totp` is the secret |
| `passkeys?`                                                                               | `id`, `publicKey`, `name` and more ([passkeys.md](passkeys.md)). Missing when there never was one                      |
| `recoveryCodes?`                                                                          | hashes of the unused [recovery codes](mfa.md#recovery-codes)                                                           |

Times are in milliseconds, `0` means never.

## A store of your own

Extend `UserStore<T>`: `exists`, `findById`, `findByHandle`, `findByIdentifier`, `create`, `update`, `delete`, `withCas`, optional field `emailField`. A complete example in SQL: <https://aooth.moost.org/user/store-custom>. What the security depends on:

1. `update(id, { set, inc, expectedVersion })` with `expectedVersion` writes only while the row has this version, in one statement, else returns `false`. Each write raises `version`. Locks, one-time codes and invites depend on it.
2. `withCas(id, change, { maxAttempts = 2 })` reads the row again for each try. `change` returns `null`: nothing is written. Throws `NOT_FOUND`, and `CAS_EXHAUSTED` after the last try.
3. `create()` and `update()` throw `new UserAuthError("ALREADY_EXISTS")` for a taken `username`, email or phone. A unique index decides, not a check before the write.
4. Compare names exactly (binary collation). `findByHandle()` looks at `username` first, then at the others in a fixed order, not with one `OR`.
5. `set` merges objects and replaces lists, `null` removes the field, and an unset field reads back as missing, not as `null`. Skip the key `__proto__`. `inc` adds numbers by path in the same step.
6. A value that is no string finds nothing: in a query builder `{ "$ne": "" }` from a JSON body is a condition.
7. Save the optional columns too (`passkeys`, `recoveryCodes`, `trustedDevices`, `seenDevices`).
8. `update()` and `delete()` return `false` when no row matched; `delete()` honours `expectedVersion`. Throw when the database is down.

## Connected provider accounts

`FederatedIdentityStoreMemory` and `FederatedIdentityStoreAtscriptDb({ table: db.getTable(AoothFederatedIdentity) })` connect an account at a provider with a user: [idp.md](idp.md). Call `deleteAllForUser(id)` when you delete a user; the database does not.

Docs: https://aooth.moost.org/user/stores · https://aooth.moost.org/guide/atscript-db
