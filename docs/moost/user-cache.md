---
description: Keep the roles and attributes of users in memory for a few seconds to save database reads, and know when a changed role is seen.
---

# Cache the User Record

Each request that is checked reads the user once, for the roles and attributes. When this costs too much, keep the record for a few seconds:

```ts
// src/current-user.ts
import { ArbacUserRecordCache, AtscriptArbacUserProvider } from "@aooth/arbac-moost/atscript";
import { useAuth } from "@aooth/auth-moost";
import { Injectable } from "moost";
import { db, users } from "./db";
import { User } from "./user.as";

const cache = new ArbacUserRecordCache({ ttlMs: 5_000 });

// Forget a user as soon as UserService has changed the row
users.onUserWrite((id) => cache.invalidate(id));

@Injectable()
export class CurrentUser extends AtscriptArbacUserProvider<User> {
  constructor() {
    super(User, db.getTable(User), { cache });
  }
  override getUserId() {
    return useAuth().getUserId();
  }
}
```

| Option  | Default    | Meaning                                              |
| ------- | ---------- | ---------------------------------------------------- |
| `ttlMs` | required   | how long a record is used, in milliseconds           |
| `max`   | `1000`     | how many users are kept. The oldest entry goes first |
| `now`   | `Date.now` | the clock, for tests                                 |

## When a change is seen {#staleness}

::: warning A role that you take away can work for `ttlMs` longer
The cache belongs to one process, and only hears of changes that go through `UserService` in this process. Keep `ttlMs` at a few seconds.
:::

| The user row was changed by                                              | The change counts           |
| ------------------------------------------------------------------------ | --------------------------- |
| `users.update()` and the other methods of `UserService`, in this process | with the next request       |
| `UserService` in another instance                                        | after `ttlMs` at the latest |
| a [table controller](./db-controllers), a script, or `db.getTable(User)` | after `ttlMs` at the latest |

After a write of your own, call `cache.invalidate(id)`, or `cache.invalidate()` for all users.

To lock somebody out at once, end their sessions with `auth.revokeAllForUser(id)`. The next request is then a `401`, whatever this cache holds. It needs [sessions in a database or Redis](/auth/stores).

The rules of the roles run for every request as before, and so do the limits of a [token with fewer rights](/arbac/attenuation). A user who was not found is not remembered.

Use one cache per provider class.

## Next steps

- [Roles and Attributes of a User](./atscript)
- [Protect Stored Tokens](/auth/store-security): a cache for the check of the token
