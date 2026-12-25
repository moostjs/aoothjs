---
description: Keep sessions in Redis with ioredis or node-redis - set-up, key names, and what the client must be able to do.
---

# Store Sessions in Redis

Every instance of your server sees the same sessions, and Redis removes the expired ones by itself.

```bash
npm install @aooth/auth ioredis
```

```ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreRedis } from "@aooth/auth/redis";
import { Redis } from "ioredis";

const redis = new Redis(process.env.REDIS_URL!);

export const auth = new AuthCredential({
  store: new CredentialStoreRedis({ redis }),
  accessTtl: 15 * 60_000,
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true }, // Redis holds hashes, no usable tokens
});
```

Turn on persistence in Redis, and do not let it evict keys when its memory is full (`maxmemory-policy noeviction`). Every lost key signs somebody out. Read from the primary: a replica can still show a session that has just ended.

## Key names

| Key                      | Holds                                                    |
| ------------------------ | -------------------------------------------------------- |
| `aooth:cred:t:<token>`   | One token with its data, as JSON. It ends with the token |
| `aooth:cred:u:<user id>` | The set of a user's tokens. It has no end                |

`prefix` replaces `aooth:cred`, without a colon at the end. Two apps in one Redis need different ones:

```ts
new CredentialStoreRedis({ redis, prefix: "shop:cred" }); // shop:cred:t:<token>
```

A Redis Cluster works without more settings.

## Other clients {#other-clients}

The stores take every object with the methods of the type `RedisLike`. A client of [`ioredis`](https://github.com/redis/ioredis) fits as it is. For [`node-redis`](https://github.com/redis/node-redis), the package `redis`, write this wrapper once:

```ts
import type { RedisLike } from "@aooth/auth/redis";
import { createClient } from "redis";

const client = createClient({ url: process.env.REDIS_URL });
await client.connect();

export const redis: RedisLike = {
  set: (key: string, value: string, _px: "PX", ttl: number, xx?: "XX") =>
    client.set(key, value, { PX: ttl, ...(xx && { XX: true }) }) as Promise<string | null>,
  get: (key) => client.get(key),
  del: (...keys) => client.del(keys),
  exists: (key) => client.exists(key),
  pexpire: async (key, ttl) => ((await client.pExpire(key, ttl)) ? 1 : 0),
  incr: (key) => client.incr(key),
  sadd: (key, ...members) => client.sAdd(key, members),
  srem: (key, ...members) => client.sRem(key, members),
  smembers: (key) => client.sMembers(key),
  eval: (script, _count, key, ...args) => client.eval(script, { keys: [key], arguments: args }),
};
```

If you write a wrapper for another client, three things decide about security:

- **`XX` must arrive.** It means "write only if the key is still there". Without it, a request that runs at the moment of the sign-out can bring the session back. Return `null` when the key was missing.
- **Give it `eval`.** Without it, two refreshes at the same moment can both succeed, and a stolen token stays unnoticed.
- **All times are milliseconds**: `PX` and `PEXPIRE`, never `EX` and `EXPIRE`.

## The other stores for Redis

They take the same `redis`:

- `DenylistStoreRedis`, key `aooth:dl:<id>`: ended [JWT and encrypted tokens](./tokens#revocation)
- `RateLimitStoreRedis`, key `aooth:rl:<…>`: the counters of [Limit Attempts](./rate-limit#ratelimitstoreredis)

## An expired session is refused

Writing a session that has already ended throws a plain `Error`, not an `AuthError`: `CredentialStoreRedis.persist: refusing to persist an already-expired credential`. You meet it when you pass an `expiresAt` in the past to `issue()`.

## Next steps

- [What ends when](./stores#what-ends-when)
- [Protect Stored Tokens](./store-security)
- [API: Redis stores](/api/auth#subpath-aooth-auth-redis)
