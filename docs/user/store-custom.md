---
description: Keep users in a database that Aooth has no store for - a complete example in SQL, the rules that keep locks and passwords safe, and what to test.
---

# Write Your Own User Store

A store is a class that extends `UserStore`. Write one when your users live in a place that [Atscript DB](./stores) does not reach.

This one is complete. It uses the SQLite of Node.js, and the SQL is the same elsewhere:

```ts
// src/sql-users.ts
import { DatabaseSync } from "node:sqlite";
import { UserAuthError, UserStore, type UserCredentials, type UserStoreUpdate } from "@aooth/user";

const db = new DatabaseSync("users.db");
db.exec(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
  email TEXT UNIQUE, version INTEGER NOT NULL, data TEXT NOT NULL)`);

type User = UserCredentials & { email?: string };
type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Objects are merged, lists replaced, and `null` removes the field. */
function merge(target: Fields, patch: Fields) {
  for (const [key, value] of Object.entries(patch)) {
    if (key === "__proto__") continue; // rule 6
    if (value === null) delete target[key];
    else if (isObject(value) && isObject(target[key])) merge(target[key], value);
    else target[key] = value;
  }
}

function write(sql: string, ...values: (string | number | null)[]) {
  try {
    return Number(db.prepare(sql).run(...values).changes) === 1;
  } catch (error) {
    // the message of SQLite. In PostgreSQL it is the code "23505"
    if (String(error).includes("UNIQUE")) throw new UserAuthError("ALREADY_EXISTS");
    throw error;
  }
}

export class SqlUserStore extends UserStore<{ email?: string }> {
  override emailField = "email";

  private find(column: "id" | "username" | "email", value: string): User | null {
    const row = db.prepare(`SELECT data, version FROM users WHERE ${column} = ?`).get(value);
    return row ? { ...JSON.parse(String(row.data)), version: Number(row.version) } : null;
  }
  async findById(id: string) {
    return this.find("id", id);
  }
  async findByHandle(name: string) {
    return this.find("username", name) ?? this.find("email", name);
  }
  async findByIdentifier(value: string) {
    return this.find("id", value) ?? this.findByHandle(value);
  }
  async exists(name: string) {
    return this.find("username", name) !== null;
  }
  async create(user: User) {
    const sql = "INSERT INTO users (id, username, email, version, data) VALUES (?, ?, ?, 0, ?)";
    write(sql, user.id, user.username, user.email ?? null, JSON.stringify(user));
  }
  async update(id: string, { set, inc, expectedVersion }: UserStoreUpdate) {
    for (;;) {
      const user = this.find("id", id);
      if (!user || (expectedVersion ?? user.version) !== user.version) return false;
      merge(user as object as Fields, (set ?? {}) as Fields);
      for (const [path, amount] of Object.entries(inc ?? {})) {
        const [group, field] = path.split(".") as ["account", "failedLoginAttempts"];
        user[group][field] += amount;
      }
      const sql = `UPDATE users SET username = ?, email = ?, data = ?, version = version + 1
        WHERE id = ? AND version = ?`;
      const data = JSON.stringify(user);
      if (write(sql, user.username, user.email ?? null, data, id, user.version!)) return true;
      if (expectedVersion !== undefined) return false;
    }
  }
  async delete(id: string, opts?: { expectedVersion?: number }) {
    const { expectedVersion } = opts ?? {};
    if (expectedVersion === undefined) return write("DELETE FROM users WHERE id = ?", id);
    return write("DELETE FROM users WHERE id = ? AND version = ?", id, expectedVersion);
  }
  async withCas(
    id: string,
    change: (user: User) => UserStoreUpdate | null,
    opts?: { maxAttempts?: number },
  ) {
    for (let i = 0; i < (opts?.maxAttempts ?? 2); i++) {
      const user = await this.findById(id);
      if (!user) throw new UserAuthError("NOT_FOUND");
      const patch = change(user);
      if (!patch || (await this.update(id, { ...patch, expectedVersion: user.version }))) return;
    }
    throw new UserAuthError("CAS_EXHAUSTED");
  }
}
```

```ts
import { UserService } from "@aooth/user";
import { SqlUserStore } from "./sql-users.ts";

export const users = new UserService(new SqlUserStore());
```

## Rules that decide about security

1. **Honour `expectedVersion`.** When it is there, `update()` writes only while the row still has this version, in one statement, and returns `false` otherwise. Every write makes the version larger. The lock depends on it: a store that ignores the field lets somebody send a hundred guesses at once, and counts only a few of them. A new password, a used code and an accepted invite depend on it too.
2. **`withCas()` reads the row again for each try**, and calls the function with the fresh one. When the function returns `null`, nothing is written.
3. **One account for each login name.** `create()` and `update()` throw `ALREADY_EXISTS` for a `username`, email or phone that is taken. Let a unique index decide. A check before the write lets two requests through.
4. **Compare exactly.** Some databases find `ana` when somebody asks for `Ána`. Choose a binary collation for these columns.
5. **`findByHandle()` looks at `username` first**, then at the others in a fixed order. Do not search all columns with one `OR`, or the row is a matter of chance.
6. **Merge objects, replace lists.** A patch `{ account: { failedLoginAttempts: 0 } }` keeps the other fields of `account`. Skip the key `__proto__`: a JSON body can have it, and merging it would change every object in your server.
7. **`null` in a patch removes the field**, and a field that is not set reads back as missing, not as `null`.
8. **Reject when the database is down.** `null` would mean that there is no such user.
9. **Only a text finds something.** An id or a name can come from a JSON body. In a query builder an object such as `{ "$ne": "" }` is a condition and finds the account of somebody else, so answer "not found" for everything that is not a string.

## The methods

| Method                       | Must                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `findById(id)`               | Return the user or `null`                                                                                                                        |
| `findByHandle(name)`         | Rule 5                                                                                                                                           |
| `findByIdentifier(value)`    | The `id` first, then as `findByHandle()`                                                                                                         |
| `exists(name)`               | Say if the `username` is taken                                                                                                                   |
| `create(user)`               | Save it, with version `0`                                                                                                                        |
| `update(id, patch)`          | Apply `set`, then add the numbers in `inc`, such as `{ "account.failedLoginAttempts": 1 }`, in one step. Return `false` when nothing was written |
| `delete(id, opts?)`          | Return `false` when nothing was deleted. Honour `opts.expectedVersion`: with it an invite is withdrawn                                           |
| `withCas(id, change, opts?)` | Rule 2. `opts.maxAttempts` is 2 without a value. Throw `NOT_FOUND`, and `CAS_EXHAUSTED` when every try was too late                              |
| `emailField`                 | Optional: the name of the email column, for [notices](./find-users#email-field)                                                                  |

## What to test

- Fifty sign-ins with a wrong password at the same moment, with the default lock of 10: exactly 10 are `INVALID_CREDENTIALS`, the rest `LOCKED`.
- The same code of an authenticator app twice at the same moment: one is accepted.
- `createUser()` twice at the same moment with one name: one is `ALREADY_EXISTS`.
- `update()` with an old `expectedVersion` returns `false` and changes nothing.
- `update(id, { account: { lockReason: "x" } })` keeps the other fields.
- Your own columns come back equal, and so do the optional ones of Aooth: `passkeys`, `recoveryCodes`, `trustedDevices`, `seenDevices`. A store that loses one of them loses the feature.

## Next steps

- [API: UserStore](/api/user#userstore-t-extends-object-object-abstract)
- [The User Record](./credentials)
