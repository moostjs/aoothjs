---
description: Tell the permission check which roles a user has and which of their columns the roles may read - annotations, the user provider, roles in their own table.
---

# Roles and Attributes of a User

The permission check has to know two things about the caller: the **roles**, and the **attributes** that the roles use, such as a region. Both are columns of your user table. You mark them in the model, and a small class reads them.

## Mark the columns

```atscript
// src/user.as
import { AoothArbacUserCredentials } from '@aooth/arbac-moost/atscript/models'

@db.table 'users'
export interface User extends AoothArbacUserCredentials {
    @arbac.attribute
    region: string

    @arbac.attribute
    shop?: string
}
```

| Annotation         | Meaning                                                                                                                                                                     | How many   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `@arbac.role`      | the names of the roles, a text or a list of texts. `AoothArbacUserCredentials` has it on `roles`                                                                            | one        |
| `@arbac.attribute` | a column that roles may read, under the same name                                                                                                                           | any number |
| `@arbac.userId`    | the column that holds the id of the signed-in user. You do not need it: `id` is found by itself. Never put it on `username`, or no user is found and everybody gets a `403` | one        |

They need [`arbacPlugin()`](/guide/installation#atscript-codegen) in `atscript.config.js`.

## Read them for each request

```ts
// src/current-user.ts
import { AtscriptArbacUserProvider } from "@aooth/arbac-moost/atscript";
import { useAuth } from "@aooth/auth-moost";
import { Injectable } from "moost";
import { db } from "./db";
import { User } from "./user.as";

@Injectable()
export class CurrentUser extends AtscriptArbacUserProvider<User> {
  constructor() {
    super(User, db.getTable(User));
  }
  override getUserId() {
    return useAuth().getUserId();
  }
}
```

```ts
app.setReplaceRegistry(createReplaceRegistry([ArbacUserProviderToken, CurrentUser]));
```

`getUserId()` says who is calling. The base class does the rest. Its `@Injectable()` is not inherited, so write it again.

- A role that you did not [register](/arbac/builder) is ignored, with a line in the log.
- A user without roles, or one who was deleted, is refused with `403`.
- Two columns with `@arbac.role` are an error: every checked request is a `500`, and the log names the columns.

::: warning With [`@db.table.preferredId.uniqueIndex`](https://db.atscript.dev/api/tables#preferred-identifier) on the user table
Then the column of that index is taken for the id, for example `username`. No user is found, and everybody gets a `403`. Mark the right column below the model:

```atscript
annotate User {
    @arbac.userId
    id
}
```

:::

## Use the attributes in a role

```ts
type Attrs = { region: string; shop?: string | null };

const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    allowTableRead<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => (user.shop ? { filter: { shop: user.shop } } : null),
    }),
  )
  .build();
```

::: warning An empty column is `null`
A user without a shop has `shop: null` on SQL databases. As a filter, `{ shop: null }` finds the orders that have no shop. Return `null` instead of a scope, as above: then the rule allows nothing. `{}` would allow every row.
:::

## Roles in a table of their own

Use this when a role assignment needs more columns, such as who gave it. Extend the model without `roles`, and mark [the relation](https://db.atscript.dev/relations/navigation#db-rel-from):

```atscript
import { AoothUserCredentials } from '@aooth/user/atscript-db/model'

@db.table 'users'
export interface User extends AoothUserCredentials {
    @arbac.role
    @db.rel.from
    roles: UserRole[]
}

@db.table 'user_roles'
export interface UserRole {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    userId: User.id

    @arbac.userId
    role: string
}
```

Here `@arbac.userId` marks the column with the name of the role. The user and the roles are read together. You add and remove the rows yourself, also for a new account: `createUser()` and the [invite form](./invites) can write only a `roles` list.

## Read more, or compute the roles

`extraSelect` reads more columns with the same query. `extractAttrs()` and `extractRoles()` turn the row into what the check gets:

```ts
@Injectable()
export class CurrentUser extends AtscriptArbacUserProvider<User> {
  constructor() {
    super(User, db.getTable(User), { extraSelect: ["username"] });
  }
  override getUserId() {
    return useAuth().getUserId();
  }
  protected override extractAttrs(user: User) {
    return { ...super.extractAttrs(user), username: user.username };
  }
  protected override extractRoles(user: User) {
    return [...super.extractRoles(user), "member"]; // everybody has this role too
  }
}
```

`username` has no annotation of its own, because it comes from the model of Aooth.

## One read per request {#per-event-memoization}

Roles and attributes are read once per request, however often they are asked for. The next request reads them again, so a changed role counts at once. They are also read again when the [body of a request comes in late](./auth-guard#slow-body), and after `useArbac().refresh()`. To save these reads, [cache the user record](./user-cache).

## Without an Atscript model

Extend `ArbacUserProvider` from `@aooth/arbac-moost` and write `getUserId()`, `getRoles(id)` and `getAttrs(id)` yourself. For a user that does not exist, throw `new UserAuthError("NOT_FOUND")` from `@aooth/user`: the answer is a `401`. Any other error is a `500`.

Several checks in one request call these methods again. Wrap your read in `once()`, and it happens once per request:

```ts
import { ArbacUserProvider } from "@aooth/arbac-moost";
import { useAuth } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Injectable } from "moost";

@Injectable()
export class AppUserProvider extends ArbacUserProvider {
  constructor(private users: UserService<{ roles: string[] }>) {
    super();
  }

  private user(id: string) {
    return this.once(id, () => this.users.getUser(id));
  }

  getUserId() {
    return useAuth().getUserId();
  }

  async getRoles(id: string) {
    return (await this.user(id)).roles;
  }

  async getAttrs(id: string) {
    const { username } = await this.user(id);
    return { username };
  }
}
```

::: warning Do not cache roles in your own way
A cache of your own, for example with [`cachedBy`](https://wooks.moost.org/wooks/custom-composables#one-result-per-argument), still has the old roles when the [body of a request comes in late](./auth-guard#slow-body). `once()` reads them again then, and after `useArbac().refresh()`.
:::

## Forms {#the-forms-model-from-aooth-auth-moost}

The forms of the flows are Atscript models too. [Replace a Form](./forms) lists them.

## Next steps

- [Write a Role](/arbac/builder)
- [Tables with Permissions](./db-controllers)
- [Tokens with Fewer Rights](/arbac/attenuation): a token that may do less than its user
