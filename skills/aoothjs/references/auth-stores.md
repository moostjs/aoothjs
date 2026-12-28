# Stores for sessions

**Take the database or Redis.** JWT only when another service must check tokens without asking you. Memory is for tests.

|                                       | Database, Redis | Memory         | JWT, encrypted |
| ------------------------------------- | --------------- | -------------- | -------------- |
| After a restart                       | stays           | all signed out | stays          |
| Several instances                     | yes             | no             | with limits    |
| List and limit sessions, `hashAtRest` | yes             | yes            | no             |

## What ends when

| Call                                                         | Database, Redis, memory                       | JWT, encrypted                                                                                 |
| ------------------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `revokeSession()`, `revokeOtherSessions()`                   | at once                                       | nothing, no error                                                                              |
| `revokeAllForUser()`, password change and reset in the flows | at once                                       | **only on this instance, until it restarts**; the old refresh token makes new tokens for weeks |
| `revoke(token)`                                              | this token                                    | this token; without a denylist it throws                                                       |
| `POST /auth/logout`                                          | the session                                   | the access token; a copy of the refresh token goes on. Without a denylist only the cookies go  |
| `users.deactivateAccount()`                                  | nothing until a refresh with an account check | the same                                                                                       |

## Database

`new CredentialStoreAtscriptDb({ table: db.getTable(AoothAuthCredential) })`, set up in [getting-started.md](getting-started.md#wiring). For own fields or metadata extend the model:

```atscript
// src/session.as
import { AoothAuthCredential, AoothCredentialMetadataBase } from '@aooth/auth/atscript-db/model'

@db.table 'aooth_credentials'
export interface Session extends AoothAuthCredential {
    shopId?: string

    @db.json
    metadata?: AoothCredentialMetadataBase & { country?: string }
}
```

```ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreAtscriptDb } from "@aooth/auth/atscript-db";
import { db } from "./db"; // syncSchema(db, [User, Order, Session]): in place of AoothAuthCredential
import { Session } from "./session.as";

export const auth = new AuthCredential<{ shopId?: string | null }>({
  store: new CredentialStoreAtscriptDb({ table: db.getTable(Session), metadataField: "metadata" }),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true },
});
```

- **Keep the table name `aooth_credentials`**, else sync drops the old table and everybody is signed out.
- A field that you pass to `issue()` without a column: `shopId: Unexpected property`, the sign-in fails.
- **The metadata column** is needed for the IP address, browser and label in the list, for personal access tokens, CLI sessions, own lifetimes, and sign-in for other apps. Without it, IP and browser are dropped with a warning, and kinds, lifetimes and client ids are refused with `INVALID_CONFIG`. Build it on `AoothCredentialMetadataBase`. Instead of `metadataField` mark it with `@aooth.auth.metadata` (needs `arbacPlugin()`); `metadataField: false` means none, without a warning.
- An own metadata key must be in the column **and** in the type: `declare module "@aooth/auth" { interface CredentialMetadata { country?: string } }`.
- Expired rows go by themselves 24 hours after their end, a few with every hundredth new row: write no job. `deleteExpiredAfterMs` is another time, `false` turns it off. It is no history of sign-ins. Never inside a transaction of the app. A table that refers to these rows needs `@db.rel.onDelete 'cascade'` or `'setNull'`: without a rule a SQL database keeps the expired rows, MongoDB leaves references to nothing.
- Read from the primary, not from a replica.

## Redis

```ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreRedis } from "@aooth/auth/redis";
import { Redis } from "ioredis";

const redis = new Redis(process.env.REDIS_URL!);
export const auth = new AuthCredential({
  store: new CredentialStoreRedis({ redis }), // prefix: "aooth:cred"
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true },
});
```

- Persistence on, `maxmemory-policy noeviction`, no replica for reads. A cluster works without more settings. Two apps in one Redis need different `prefix`es.
- Also for Redis: `DenylistStoreRedis` (`aooth:dl`), `RateLimitStoreRedis` (`aooth:rl`).
- `ioredis` fits as it is. A wrapper for another client (type `RedisLike`): `set` must pass on `XX` and return `null` when the key was missing, else a session comes back after a sign-out; give it `eval`, else a stolen refresh token can stay unnoticed; all times are milliseconds. Wrapper for `redis`: <https://aooth.moost.org/auth/store-redis#other-clients>.

## Protect stored tokens

- `tokens: { hashAtRest: true }`: a copy of the store signs nobody in. Default for new apps. Not for JWT and encrypted tokens (`INVALID_CONFIG`).
- An app with sessions: deploy `"migrate"`, and `true` after the longest refresh lifetime. Personal access tokens and refresh tokens with `rotation: "none"` are never moved: their owners must make new ones. Tokens from a `generate` of your own need `isLegacyToken: (token) => boolean`, exact from start to end.
- `validateCache: { ttlMs: 3_000 }` saves reads. A sign-out on another instance is then seen up to `ttlMs` later.

## JWT and encrypted tokens

```ts
import { AuthCredential, CredentialStoreJwt } from "@aooth/auth";
import { DenylistStoreRedis } from "@aooth/auth/redis";
import { importPKCS8, importSPKI } from "jose";
import { redis } from "./redis";

export const auth = new AuthCredential({
  store: new CredentialStoreJwt({
    algorithm: "EdDSA", // or HS256 with `secret`, ES*, RS*
    privateKey: await importPKCS8(process.env.JWT_PRIVATE_KEY!, "EdDSA"),
    publicKey: await importSPKI(process.env.JWT_PUBLIC_KEY!, "EdDSA"),
    issuer: "https://shop.example",
    audience: "https://shop.example",
    denylist: new DenylistStoreRedis({ redis }),
  }),
  accessTtl: 5 * 60_000, // short: it can hardly be ended
  refresh: { ttl: 7 * 24 * 60 * 60_000 },
});
```

- `jose` comes with `@aooth/auth`; with pnpm add it to your project to import from it.
- **Without a denylist (option of the store, not of `AuthCredential`) `revoke()` throws, and every refresh fails** unless `rotation: "none"`: the route answers `401` as for a wrong token. `DenylistStoreMemory` forgets at a restart.
- `HS256`: a secret of 32 random bytes. An empty one is refused, a short one or the text `"undefined"` is not. Use it for nothing else.
- Everybody can read a JWT, the metadata with the IP address too.
- Another service that checks the token must compare `payload.state.kind === "access"`: refresh tokens have the same key, issuer and audience. Own fields are under `state.payload`.
- The grace window of a refresh is kept per instance: with several, two tabs can sign a user out. With `"sliding"` a stolen token is not noticed.
- `CredentialStoreEncapsulated({ secret, denylist })`: only your server can read it. `secret` = 32 random bytes as a `Buffer`; a text is stretched with a fixed salt, so a short one can be guessed.

## A store of your own

Implement `CredentialStore<Own>` (generic, else `issue(id, { … })` with own fields does not type-check). A complete example in SQL: <https://aooth.moost.org/auth/store-custom>.

1. `consume()` and `markRotated()` check and write in one statement: one of several callers wins. `markRotated()` writes only while the row is there and has no `rotatedAt`, and returns whether it wrote.
2. `update()`, `markRotated()`, `touch()` never create a row (no upsert), else a sign-out is undone.
3. `listForUser()` sees every finished write. Without it: no list, no limit, no `revokeSession()`.
4. An expired token is `null`. Give back every field, `sessionId` and `successor` too.
5. `retrieve()` rejects when the store is down.
6. A token or user id that is no string finds nothing.
7. `persistAs(token, state, ttl?)` is needed for `hashAtRest` and `generate`; `persist()` makes a random token.

Docs: https://aooth.moost.org/auth/stores · https://aooth.moost.org/auth/store-database · https://aooth.moost.org/auth/store-security · https://aooth.moost.org/auth/tokens
