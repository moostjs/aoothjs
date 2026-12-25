---
description: Keep users in memory for tests, or in your database with Atscript DB, and tell the store which columns are login names.
---

# Where Users Are Stored

`UserService` reads and writes through a store. There are two:

| Store                  | For                                          | Needs                                                                            |
| ---------------------- | -------------------------------------------- | -------------------------------------------------------------------------------- |
| `UserStoreMemory`      | tests and first steps. Empty after a restart | nothing                                                                          |
| `UsersStoreAtscriptDb` | everything else                              | [Atscript DB](https://db.atscript.dev) with SQLite, PostgreSQL, MySQL or MongoDB |

For a database that you use another way, [write your own](./store-custom).

## In memory

```ts
import { UserService, UserStoreMemory } from "@aooth/user";

type ShopUser = { region: string; email?: string };

const store = new UserStoreMemory<ShopUser>(undefined, { handleFields: ["email"] });
const users = new UserService<ShopUser>(store, { emailField: "email" });
```

`handleFields` names the columns that are [login names](./find-users) next to `username`. The first argument can be an object of records to start with.

## In your database

[Your User Table](/guide/atscript-db) has the whole set-up: the model, the tables, the service. The short form is:

```ts
import { UserService } from "@aooth/user";
import { UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import { db } from "./db";
import { User } from "./user.as";

const store = new UsersStoreAtscriptDb<User>({ table: db.getTable(User) });
export const users = new UserService(store);
```

The store finds the columns for email and phone by their annotations `@aooth.user.email` and `@aooth.user.phone`.

### Without `@aooth/arbac-moost` {#handle-fields}

The two annotations come from the plugin of that package. If you use `@aooth/user` alone, name the columns yourself:

```atscript
// src/user.as
import { AoothUserCredentials } from '@aooth/user/atscript-db/model'

@db.table 'users'
export interface User extends AoothUserCredentials {
    @db.index.unique
    email?: string.email
}
```

```ts
const store = new UsersStoreAtscriptDb<User>({
  table: db.getTable(User),
  handleFields: ["email"],
});
export const users = new UserService(store, { emailField: "email" });
```

::: warning Each of these columns needs [`@db.index.unique`](https://db.atscript.dev/api/indexes#unique-index)
With `handleFields` nothing checks that. Without the index two accounts can have the same address, and a sign-in finds one of them by chance.
:::

`syncSchema(db, [User, …])` [creates the table](https://db.atscript.dev/sync/). Always pass [all your models in one call](/guide/atscript-db#create-the-table-and-the-user-service): it drops the tables that are missing in the list.

## Connected provider accounts {#federated}

Who signs in with Google or another provider has a row in a second table, which connects the account there with the user here. Its stores are `FederatedIdentityStoreMemory` and `FederatedIdentityStoreAtscriptDb`. See [Which Account a Sign-In Gets](/idp/account-resolution).

## Next steps

- [The User Record](./credentials)
- [Choose a Store](/auth/stores) for the sessions
