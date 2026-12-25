---
description: Turn on refresh tokens, choose how they are replaced, survive two tabs and lost answers, and react to a stolen token.
---

# Refresh Tokens

A refresh token lets the access token live for minutes while the user stays signed in for weeks. Each use replaces it, so a stolen one is noticed.

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

const auth = new AuthCredential({
  store: new CredentialStoreMemory(),
  accessTtl: 15 * 60_000, // 15 minutes
  refresh: { ttl: 30 * 24 * 60 * 60_000 }, // 30 days without a visit end the session
});

const first = await auth.issue("ana-id");
const second = await auth.refresh(first.refreshToken!); // a new pair, the same session
```

Store both new tokens and forget the old ones. The session keeps its `sessionId`, your own fields and its metadata.

`refresh()` throws an `AuthError` when it refuses. For the client every type is the same `401`: sign in again. [Errors](./errors) lists them.

In a Moost app this is the route [`POST /auth/refresh`](/moost/controllers), and in the browser [`createAuthedFetch`](./client) calls it.

## Check the account

`refresh()` does not know if the user may still sign in. The `guard` runs before anything changes. An error in it stops the refresh and reaches the caller:

```ts
import { AuthError } from "@aooth/auth";
import { auth, users } from "./auth.ts";

export function refresh(token: string) {
  return auth.refresh(token, {
    guard: async ({ userId }) => {
      const user = await users.getUser(userId); // throws when there is none
      if (!user.account.active) throw new AuthError("INVALID_TOKEN");
    },
  });
}
```

For a deleted user the error is a `UserAuthError`, `NOT_FOUND`. Answer `401` to that too.

Do not check the lock here: anybody can lock Ana's account with ten wrong passwords, and would sign her out with it.

The bundled route of `@aooth/auth-moost` has this check.

## How long a session lives {#the-three-modes}

| `rotation`            | A refresh gives                              | The session ends                                | Take it for                                  |
| --------------------- | -------------------------------------------- | ----------------------------------------------- | -------------------------------------------- |
| `"sliding"` (default) | a new pair, valid for `ttl` from now         | after `ttl` without a refresh                   | most apps: "stay signed in while I visit"    |
| `"always"`            | a new pair, valid until the first `ttl` ends | `ttl` after the sign-in, whatever the user does | rules such as "sign in again every 12 hours" |
| `"none"`              | a new access token, the same refresh token   | `ttl` after the sign-in                         | clients that cannot store a new token        |

With `"always"` and `"none"` the access token ends with the session too: a refresh just before the end gives one that lives only until then.

With `"none"` nobody notices a stolen refresh token: it works until it expires.

## Two tabs, a lost answer {#the-grace-window-and-concurrency}

Two tabs refresh at the same moment. Or the server has replaced the token, and the answer never arrived. In both cases an old token comes back from an honest client. So for 30 seconds after its first use, an old refresh token gets **the same pair again**:

| The old refresh token comes      | Answer                                            |
| -------------------------------- | ------------------------------------------------- |
| for the first time               | a new pair                                        |
| again within 30 seconds          | the same pair                                     |
| again after that                 | `REFRESH_REUSE_DETECTED`, and the session is over |
| after its successor was used too | the same error, also within the 30 seconds        |

- An answer that is given again makes nothing new, does not extend the session and does not count as activity. A thief with the old token gets nothing that the first answer did not have.
- Of several refreshes at the same moment one wins, and all get its pair. With Redis and a database this holds over all instances of your server.
- Change the time with `rotationGraceMs`. 30 to 60 seconds are enough for a restart of the server. `0` allows no second use at all, so two tabs can end a session.

::: tip Phones and installed web apps
The system can stop an app while the answer is on its way. When it is opened again minutes later, it sends the old token. Give such apps five minutes: `rotationGraceMs: 5 * 60_000`.
:::

## When a token was stolen

An old token that comes back too late means that two parties have the session: the user and somebody else. Nobody can tell them apart, so the session ends for both, and the user signs in again. Other devices stay signed in. To end all of them, set `reuseResponse: "user"`.

Write both events to your log:

```ts
const auth = new AuthCredential({
  store: new CredentialStoreMemory(),
  refresh: {
    ttl: 30 * 24 * 60 * 60_000,
    onRotationReuse: (token) => log("refresh token reused", token.userId, token.sessionId),
    onRotationGraceHit: (token) => log("refresh repeated", token.userId, token.sessionId),
  },
});
```

- Some repeated refreshes are normal, for example after a deployment. Many of them mean that somebody is replaying tokens.
- The hooks get `userId`, `sessionId`, `issuedAt`, `expiresAt`, `kind` and `rotatedAt`, but no IP address and none of your own fields. Take the address from the request.
- They cannot stop what happens. An error in a hook is written to the console, and the session ends anyway.
- Tell the user why they have to sign in again. The usual reason is not their fault.

## Options

| Option               | Default     | Meaning                                                                |
| -------------------- | ----------- | ---------------------------------------------------------------------- |
| `ttl`                | required    | Lifetime of a refresh token                                            |
| `rotation`           | `"sliding"` | [How long a session lives](#the-three-modes)                           |
| `rotationGraceMs`    | `30_000`    | How long an old token gets the same pair again. `0`: never             |
| `reuseResponse`      | `"session"` | What ends after a reuse: `"session"` or, for all of the user, `"user"` |
| `onRotationReuse`    | none        | Called on a reuse                                                      |
| `onRotationGraceHit` | none        | Called when a pair is given again                                      |

## Other values for one token {#per-mint-refresh-control-issueoptions-refresh}

`issue(userId, { ttl, refresh })` sets the lifetimes of one sign-in, for example for a command line tool. See [Personal Access Tokens and CLI Sessions](./api-tokens#per-mint-refresh-control-issueoptions-refresh).

## With JWT and encrypted tokens {#stateless-stores-the-window-is-per-instance}

These stores cannot mark a token as used. `"sliding"` and `"always"` need a [denylist](./tokens#revocation), and the 30 seconds are kept in the memory of the instance that did the refresh:

| The old token comes again                                  | `"sliding"`                        | `"always"`                                                              |
| ---------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| to the same instance, within the time                      | the same pair                      | the same pair                                                           |
| to the same instance, later or after the new pair was used | `INVALID_TOKEN`, the sessions stay | `REFRESH_REUSE_DETECTED`, all sessions of the user end on this instance |
| to another instance, or after a restart                    | `INVALID_TOKEN`, the sessions stay | `INVALID_TOKEN`, the sessions stay                                      |

- The same pair is given only while its access token is valid and neither of the two was ended.
- With several instances, two tabs can sign a user out. Send a client always to the same instance, or take a database or Redis.
- `"sliding"` does not notice a stolen token here.

## Sign out everywhere {#the-per-user-revocation-epoch}

`revokeAllForUser()` ends every session of a user, also one that is just being refreshed. You may call `issue()` right after it: the new session stays. With JWT and encrypted tokens it works only on [this instance, until it restarts](./tokens#revocation).

## Next steps

- [Refresh in the Browser](./client)
- [List and End Sessions](./sessions)
- [Limit Sessions per User](./session-limit)
