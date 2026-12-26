---
description: Extend the user model of Aooth with your own columns, sign users in by email or phone, create the tables, and keep password hashes out of your API.
---

# Your User Table

Accounts are rows in a table of your database. Aooth brings the columns it needs, and you add yours, in one [Atscript](https://atscript.dev) model:

```atscript
// src/user.as
import { AoothArbacUserCredentials } from '@aooth/arbac-moost/atscript/models'

@db.table 'users'
export interface User extends AoothArbacUserCredentials {
    @arbac.attribute
    region: string

    @expect.maxLength 80
    displayName?: string

    @db.default.now
    createdAt: number.timestamp
}
```

Only [`@db.table`](https://db.atscript.dev/api/tables#declaring-a-table) is required. [`@expect.maxLength`](https://atscript.dev/packages/typescript/validation-rules) limits the length of a text, and [`@db.default.now`](https://db.atscript.dev/api/defaults) fills in the time. From Aooth come `id`, `username`, `roles`, `password`, `account` (active, locked, last sign-in), `mfa`, and two lists of devices. You cannot declare them again: [the compiler refuses it](https://atscript.dev/packages/typescript/combine-types#extend-an-interface). To add a rule to one, use [`annotate`](/user/find-users#lower-case). [The User Record](/user/credentials) explains each field.

`@arbac.attribute` marks a column that [roles may read](/moost/atscript).

Without roles, extend the smaller model. It is the same without `roles`:

```atscript
import { AoothUserCredentials } from '@aooth/user/atscript-db/model'
```

## Create the table and the user service

```ts
// src/db.ts
import { AoothAuthCredential } from "@aooth/auth/atscript-db/model.as";
import { UserService } from "@aooth/user";
import { UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import { syncSchema } from "@atscript/db/sync";
import { createAdapter } from "@atscript/db-sqlite";
import { User } from "./user.as";

export const db = createAdapter("./shop.db");
await syncSchema(db, [User, AoothAuthCredential]);

export const users = new UserService(new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }));
```

- `syncSchema()` creates the tables and adds columns that are missing. `AoothAuthCredential` is the [table of the sessions](/auth/store-database).
- For another database, change the `createAdapter()` line. See [Connect to the Database](https://db.atscript.dev/guide/connect).

::: danger A model that is not in the list is a table that sync deletes
Pass all your models in one call, also those of Aooth. A second `syncSchema()` with a shorter list drops the tables that are missing in it, with their rows.

The command `asc db sync` and the [generated list of models](https://db.atscript.dev/sync/model-manifest) find only the models in your own `src` folder. So they do not know `AoothAuthCredential`, and the sessions would be deleted. If you use one of the two, declare the model yourself, and use `Session` in its place:

```atscript
// src/session.as
import { AoothAuthCredential } from '@aooth/auth/atscript-db/model'

@db.table 'aooth_credentials'
export interface Session extends AoothAuthCredential {
}
```

There are [more ways to add the model of a package](https://db.atscript.dev/sync/configuration#packaged-models).
:::

How sync works, and how to run it in production, is in [Schema Sync](https://db.atscript.dev/sync/).

## Columns that every user must have

`region` has no `?`, so every new account needs a value. Pass it as the third argument:

```ts
const ana = await users.createUser("ana", "correct horse", { region: "North", roles: ["sales"] });
await users.activateAccount(ana.id);
```

Without it, `createUser` throws `region: Expected string, got undefined`. The same goes for `roles`, which may be an empty list.

Accounts that are made by an [invite](/moost/invites), a [sign-up](/moost/signup) or a [provider sign-in](/moost/oauth) get such values from one method, `prepareUser()` in your `AuthWorkflow`:

```ts
protected override prepareUser() {
  return { region: "North", roles: [] };
}
```

When you add a [required column](https://db.atscript.dev/sync/change-fields#required) to a table that has users already, their rows get an empty text, or the value of `@db.default`. On MongoDB, without a default, the field stays missing. A role that compares the region then finds nothing for these users until you fill it.

## Sign in by email or phone {#email-and-phone}

People sign in with their `username`. To let them use their email address or phone number too, mark the columns:

```atscript
@aooth.user.email
@db.index.unique
email?: string.email

@aooth.user.phone
@db.index.unique
phone?: string
```

- The store finds these columns by itself. Sign-in and password recovery then accept the address, and sign-up and invites write it to the column.
- **[`@db.index.unique`](https://db.atscript.dev/api/indexes#unique-index) is required.** Without it two accounts could have the same address, so Aooth does not use the column, and logs `the email handle is DISABLED`. Take the message seriously: a forgotten password then sends no mail.
- Letters must match exactly: `Ana@shop.example` does not find `ana@shop.example`. Mark the column with `@normalize.lowercase`, and it does: [Upper and lower case](/user/find-users#lower-case).
- One column for each of the two. A second `@aooth.user.email` stops the start.

What happens when a user name looks like the address of somebody else is explained in [Login Names](/user/find-users). Codes by SMS are in [Phone Numbers as Login](/moost/recovery-and-handles).

## The user table in your API {#http}

::: danger A read grant without a list of columns gives away password hashes
The hash of the password, the secret of the authenticator app and the device tokens are ordinary columns. With `allowTableRead("users")` and a [controller for the table](https://db.atscript.dev/http/), `GET /users/query` returns all of them.
:::

Name the columns that may be read. A list with `1` is safer than one with `0`, because a column that you add later stays hidden:

```ts
import { defineRole, defineTableAccess } from "@aooth/arbac";
import { type ArbacDbScope, ArbacResource, AsArbacDbController } from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import { User } from "./user.as";

type Attrs = { region: string };

export const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    defineTableAccess<Attrs, ArbacDbScope<typeof User>>("users", {
      read: {
        scope: () => ({ projection: { id: 1, username: 1, displayName: 1 } }),
      },
      write: {
        ops: ["update"],
        scope: (_user, userId) => ({
          filter: { id: userId }, // only the own row
          allowedFields: ["displayName"], // only this column
        }),
      },
    }),
  )
  .build();

@TableController(User)
@ArbacResource("users")
export class UsersController extends AsArbacDbController<typeof User> {}
```

Everybody in sales now sees the names of the colleagues, and can change the own `displayName`. A hidden column cannot be used in a filter or for sorting either. A `PATCH` with `roles`, `region` or `password` in it leaves these columns as they are, and one for another user is a `404`.

Never list these in `allowedFields`:

- `roles`, and each column with `@arbac.attribute`: whoever may write them chooses their own permissions.
- `username`, and the columns for email and phone: whoever writes an address of somebody else there signs in and recovers with it. [Phone Numbers as Login](/moost/recovery-and-handles) shows how to prove an address first.
- `password`, `account`, `mfa`, `passkeys`, `recoveryCodes`, `trustedDevices`, `seenDevices`: only `UserService` writes them. See [Change and Confirm a Password](/user/change-password) and [Lock Accounts](/user/lockout).

## Next steps

- [Roles and Attributes of a User](/moost/atscript): how a role reads these columns
- [Create Users and Check Passwords](/user/service)
- [Where Users Are Stored](/user/stores): memory for tests, or a store of your own
