---
description: Memory, Redis, your database, JWT or encrypted tokens - what each can do, which one to take, and what a sign-out ends in each of them.
---

# Choose a Store

**Take your database, or Redis if you have it.** Then a user can see their sessions, a sign-out ends a session at once, and it works with several instances of your server. Take [JWT](./tokens) only when another service must check the tokens without asking you.

```ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreRedis } from "@aooth/auth/redis";
import { Redis } from "ioredis";

export const auth = new AuthCredential({
  store: new CredentialStoreRedis({ redis: new Redis(process.env.REDIS_URL!) }),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true },
});
```

The rest of your code is the same for every store.

|                                                             | [Database](./store-database) or [Redis](./store-redis) | Memory             | [JWT, encrypted](./tokens)                    |
| ----------------------------------------------------------- | ------------------------------------------------------ | ------------------ | --------------------------------------------- |
| Where a session is                                          | in the store                                           | in the process     | in the token itself                           |
| Checking a request                                          | one read                                               | no read            | a signature, and one read with a denylist     |
| After a restart                                             | stays                                                  | **all signed out** | stays                                         |
| Several instances                                           | yes                                                    | no                 | yes, with the limits below                    |
| [List](./sessions) and [limit](./session-limit) of sessions | yes                                                    | yes                | no: the list is empty, the limit does nothing |
| [Hashed tokens](./store-security)                           | yes                                                    | yes                | not needed, nothing is stored                 |

Memory is for tests and development. To save reads on a busy server, see [`validateCache`](./store-security#check-without-a-read).

## What ends when

| Call                                                      | Database, Redis, memory                                                       | JWT, encrypted                                                                                                                              |
| --------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `revokeSession()`                                         | the session, at once                                                          | nothing, and no error                                                                                                                       |
| `revokeOtherSessions()`                                   | all others, at once                                                           | nothing, returns `0`                                                                                                                        |
| `revokeAllForUser()`                                      | everything, at once                                                           | everything, but only **on this instance, until it restarts**                                                                                |
| `revoke(token)`                                           | this token                                                                    | this token. Without a [denylist](./tokens#revocation) it throws `STATELESS_OPERATION_UNSUPPORTED`                                           |
| [`POST /auth/logout`](/moost/controllers) in a Moost app  | the session                                                                   | the access token. In the browser a copy of the refresh token goes on working. Without a denylist nothing ends, only the cookies are deleted |
| Password change or reset in the [flows](/moost/workflows) | the sessions of the user                                                      | as `revokeAllForUser()`                                                                                                                     |
| `users.deactivateAccount()`                               | nothing, until a refresh with an [account check](./refresh#check-the-account) | the same                                                                                                                                    |
| An old refresh token comes back too late                  | the session                                                                   | [depends on `rotation`](./refresh#stateless-stores-the-window-is-per-instance)                                                              |

::: danger JWT and encrypted tokens: a new password does not end the sessions
`revokeAllForUser()` keeps its list in the memory of one process. After a restart, and on every other instance, the old access token works until it expires, **and the old refresh token keeps making new ones for weeks**. Where a password change or "sign out everywhere" must hold, take a database or Redis.
:::

## Move to another store

Tokens belong to the store that made them, so a new store signs everybody out once. There is no tool to copy sessions.

## Set up a store

- [Store Sessions in Your Database](./store-database): `CredentialStoreAtscriptDb` from `@aooth/auth/atscript-db`. **Metadata column**{#metadata-column-options-and-the-fail-closed-rule}: [what is lost or refused without it](./store-database#metadata-column-options-and-the-fail-closed-rule)
- [Store Sessions in Redis](./store-redis): `CredentialStoreRedis` from `@aooth/auth/redis`. **Redis clients**{#redislike-—-structural-typing}: [which ones fit](./store-redis#other-clients)
- [JWT and Encrypted Tokens](./tokens): `CredentialStoreJwt` and `CredentialStoreEncapsulated` from `@aooth/auth`
- **A store of your own**{#writing-your-own-store}: [Write Your Own Store](./store-custom)
