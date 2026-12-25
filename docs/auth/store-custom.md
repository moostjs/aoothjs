---
description: Keep sessions in a place that Aooth has no store for - the methods, a complete example in SQL, and what to test.
---

# Write Your Own Store

A store is a class with the methods of `CredentialStore`. Write one when your sessions must live somewhere that is neither Redis nor a [database of Atscript DB](./store-database).

This one is complete. It uses the SQLite of Node.js 22.13 or newer, and the SQL is the same elsewhere:

```ts
// src/sql-store.ts
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { CredentialState, CredentialStore } from "@aooth/auth";

const db = new DatabaseSync("sessions.db");
db.exec(`CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL, rotated_at INTEGER, state TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)`);
const run = (sql: string, ...args: (string | number)[]) =>
  Number(db.prepare(sql).run(...args).changes);

type State<Own> = CredentialState & Own;
const read = (row?: Record<string, unknown>) => (row ? JSON.parse(String(row.state)) : null);

/** `Own`: the fields of your own that you pass to `issue()`. */
export class SqlStore<Own extends object = object> implements CredentialStore<Own> {
  async persist(s: State<Own>, ttl?: number) {
    const token = randomUUID();
    await this.persistAs(token, s, ttl);
    return token;
  }
  async persistAs(token: string, s: State<Own>, ttl?: number) {
    const expiresAt = ttl === undefined ? s.expiresAt : Date.now() + ttl;
    run(
      "INSERT INTO sessions (token, user_id, expires_at, state) VALUES (?, ?, ?, ?)",
      token,
      s.userId,
      expiresAt,
      JSON.stringify({ ...s, expiresAt }),
    );
  }
  async retrieve(token: string): Promise<State<Own> | null> {
    const sql = "SELECT state FROM sessions WHERE token = ? AND expires_at > ?";
    return read(db.prepare(sql).get(token, Date.now()));
  }
  async consume(token: string): Promise<State<Own> | null> {
    const sql = "DELETE FROM sessions WHERE token = ? AND expires_at > ? RETURNING state";
    return read(db.prepare(sql).get(token, Date.now()));
  }
  async update(token: string, s: State<Own>) {
    const sql = "UPDATE sessions SET state = ?, expires_at = ? WHERE token = ?";
    run(sql, JSON.stringify(s), s.expiresAt, token);
    return token;
  }
  async markRotated(token: string, s: State<Own>) {
    const sql =
      "UPDATE sessions SET state = ?, rotated_at = ? WHERE token = ? AND rotated_at IS NULL";
    return run(sql, JSON.stringify(s), s.rotatedAt!, token) === 1;
  }
  async revoke(token: string) {
    run("DELETE FROM sessions WHERE token = ?", token);
  }
  async revokeAllForUser(userId: string) {
    return run("DELETE FROM sessions WHERE user_id = ?", userId);
  }
  async listForUser(userId: string) {
    const sql = "SELECT token, state FROM sessions WHERE user_id = ? AND expires_at > ?";
    const rows = db.prepare(sql).all(userId, Date.now());
    return rows.map((row) => ({ ...(read(row) as State<Own>), token: String(row.token) }));
  }
}
```

```ts
import { AuthCredential } from "@aooth/auth";
import { SqlStore } from "./sql-store.ts";

export const auth = new AuthCredential({
  store: new SqlStore(),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true },
});
```

Delete expired rows on a schedule: `DELETE FROM sessions WHERE expires_at < …`.

## Rules that decide about security

1. **Check and write in one step.** `consume()` gives the state to one of several callers, the others get `null`. `markRotated()` writes only if the row is there and has no `rotatedAt`. Reading first and writing then lets two through, and a stolen refresh token stays unnoticed.
2. **Never create a row in `update()`, `markRotated()` or `touch()`.** A request that runs during a sign-out would bring the session back. So no upsert.
3. **Read what was just written.** `listForUser()` must see every finished write, and `retrieve()` every delete. Do not read from a replica.
4. **An expired token is `null`**, also when its row is still there.
5. **Give back every field.** Without `sessionId` each token counts as a session of its own; without `successor` a [second tab](./refresh#the-grace-window-and-concurrency) ends the session.
6. **`retrieve()` rejects when the store is down.** `null` would mean "signed out".
7. **Only a text finds something.** A token or a user id can come from a JSON body. In a query builder an object such as `{ "$ne": "" }` is a condition and finds the session of somebody else, so answer "not found" for everything that is not a string.

## The methods

| Method                          | Must                                                                                                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `persist(state, ttl?)`          | Save it and return a new random token. `ttl` wins over `state.expiresAt`                                                                                                                            |
| `retrieve(token)`               | Return the state or `null`                                                                                                                                                                          |
| `consume(token)`                | Return the state once, and delete it                                                                                                                                                                |
| `update(token, state)`          | Replace the state. Return the token, or a new one if yours changes                                                                                                                                  |
| `revoke(token)`                 | Delete one. An unknown token is no error                                                                                                                                                            |
| `revokeAllForUser(userId)`      | Delete all of a user, access and refresh tokens. Return how many                                                                                                                                    |
| `listForUser(userId)`           | All living tokens, each with its `token`. Without it there is no list, no limit, no `revokeSession()`, and refresh tokens work [as with JWT](./refresh#stateless-stores-the-window-is-per-instance) |
| `persistAs(token, state, ttl?)` | As `persist()` with a given key. Needed for [`hashAtRest`](./store-security) and `generate`                                                                                                         |
| `markRotated(token, state)`     | Rule 1. Return whether it wrote. Leave it out only if you use no refresh tokens                                                                                                                     |
| `touch(token, at, state?)`      | Set `lastSeenAt` of an existing row, for [`trackLastSeen: "validate"`](./sessions#activity-tracking-lastseenat). Without it that option does nothing                                                |

The last four are optional in the type.

## What to test

- Ten calls of `consume()` with one token at the same moment: one gets the state.
- Ten calls of `auth.refresh()` with one token at the same moment: all get the same pair.
- `markRotated()`, `update()` and `touch()` after `revoke()`: there is still no row.
- `revokeAllForUser()` and directly after it `issue()`: the new session works.
- A state with all fields comes back equal.

## A denylist of your own {#denyliststore-—-the-interface}

[JWT and encrypted tokens](./tokens#revocation) need a list of ended tokens, `DenylistStore`:

- `add(id, expiresAt)` returns `false` when the id was there already, checked and written in one step. If it returns nothing, two instances can both use one refresh token.
- `has(id)` returns whether it is listed.
- `cleanup()` removes what has expired, and returns how many.

## Next steps

- [API: CredentialStore](/api/auth#credentialstore-tpayload)
- [Protect Stored Tokens](./store-security)
