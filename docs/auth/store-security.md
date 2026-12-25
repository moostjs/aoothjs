---
description: Keep only hashes of tokens in your store, move an app with live sessions to it, and check tokens without a read for each request.
---

# Protect Stored Tokens

By default the store keeps the tokens themselves. Whoever reads the table, a backup or a replica can sign in as every user who is in it. With `hashAtRest` the store gets only a hash:

```ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreRedis } from "@aooth/auth/redis";
import { redis } from "./redis.ts";

export const auth = new AuthCredential({
  store: new CredentialStoreRedis({ redis }),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true },
});
```

Nothing else changes for you or the client. Somebody who sends the hash as a token is refused. The new pair that a used refresh token keeps for [30 seconds](./refresh#the-grace-window-and-concurrency) is encrypted, and only the old token opens it.

It works with a database, Redis, memory, and [stores of your own](./store-custom) that have `persistAs`. With JWT and encrypted tokens nothing is stored, and the option throws `INVALID_CONFIG`.

## Move an app that has sessions

`true` does not find the old rows, so everybody is signed out. To keep the sessions, go in two steps:

1. Deploy `hashAtRest: "migrate"`. New tokens are hashed. Old ones still work, and a refresh replaces them with hashed ones.
2. When the longest refresh lifetime has passed, deploy `true`.

::: warning While you migrate
- Old rows still hold tokens that work. The protection is complete only with `true`.
- What is never replaced does not move: [personal access tokens](./api-tokens) and refresh tokens with `rotation: "none"`. They stop working with `true`. Ask their owners to make new ones before that.
:::

This finds the tokens of a user that are not hashed. Ask the store, because `auth.listForUser()` does not return the keys:

```ts
const rows = await store.listForUser(userId);
const old = rows.filter((row) => !/^[0-9a-f]{64}$/.test(row.token));
```

`"migrate"` recognizes old tokens by their form, a UUID. If yours came from a `generate` function, describe them exactly, from start to end: `isLegacyToken: (token) => /^pat_[\w-]{43}$/.test(token)`.

## Options of `tokens`

| Option          | Default                 | Meaning                                                                                                                                           |
| --------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hashAtRest`    | `false`                 | `true`, or `"migrate"` for an app with sessions                                                                                                   |
| `generate`      | 32 random bytes as text | Makes the tokens, for example with a [prefix](./api-tokens). At least 128 random bits: the hash of a token that can be guessed can be guessed too |
| `isLegacyToken` | the form of a UUID      | For `"migrate"`: which tokens may be old ones                                                                                                     |

## Check without a read

Every `validate()` reads the store. On a busy server you can keep the answer for a few seconds:

```ts
const auth = new AuthCredential({
  store: new CredentialStoreRedis({ redis }),
  validateCache: { ttlMs: 3_000 },
});
```

::: warning Another instance sees a sign-out later
A session that ends on another instance, or by a change in the store itself, works here for up to `ttlMs` more. Sessions that end on this instance are gone at once. Leave the cache off where a sign-out must hold everywhere at that moment.
:::

`ttlMs` must be given. `max` is the number of tokens to keep, 10,000 by default. An expired token is never accepted from the cache.

## Next steps

- [Choose a Store](./stores)
- [Personal Access Tokens and CLI Sessions](./api-tokens)
