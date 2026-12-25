---
description: Show a user where they are signed in, with device and time, and let them end one session or all others.
---

# List and End Sessions

A session is one sign-in on one device, however often its tokens were replaced. You can show a user all of theirs, and end each of them:

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

const auth = new AuthCredential({
  store: new CredentialStoreMemory(),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
});

await auth.issue("ana-id", {
  metadata: { ip: "203.0.113.7", userAgent: "Mozilla/5.0 (Macintosh; …) Firefox/140.0" },
});

const sessions = await auth.listSessions("ana-id");
// [{ sessionId, userId, createdAt, expiresAt, metadata: { ip, userAgent } }]

await auth.revokeSession("ana-id", sessions[0].sessionId);
```

This needs a store that can list: a database, Redis or memory. With JWT and encrypted tokens the list is empty, and ending a session does nothing.

In a Moost app the routes for this page are ready: [Active Sessions Page](/moost/sessions).

## What a session tells you

The newest comes first, or the one used last if you [keep the last activity](#activity-tracking-lastseenat).

| Field        | Meaning                                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `sessionId`  | Stays the same over every refresh. It is no secret: you can use it in a URL                                                      |
| `createdAt`  | When the user signed in                                                                                                          |
| `expiresAt`  | When it ends without another refresh                                                                                             |
| `lastSeenAt` | The last activity, if you [turned that on](#activity-tracking-lastseenat)                                                        |
| `metadata`   | What you gave to `issue()`. On a database it needs a [column](./store-database#metadata-column-options-and-the-fail-closed-rule) |
| `kind`       | Only on tokens that are no sign-in, such as [personal access tokens](./api-tokens)                                               |

- Mark the device in front of the user: compare `sessionId` with that of `validate()`.
- Tokens of another kind are not in the list. Ask for them with `{ kind: "pat" }`, or `{ kind: "*" }` for all.
- If you pass a `sessionId` of your own to `issue()`, make it a UUIDv7 of that moment, because `createdAt` is read from it. With another id `createdAt` moves forward as old tokens expire.

## Show the device and the place

`metadata` has the raw text of the browser and the address. Turn them into names when you show the list, with the packages of your choice:

```ts
import type { SessionEnricher } from "@aooth/auth";

const enrich: SessionEnricher = (session) => ({
  ...session,
  browser: /Firefox|Edg|Chrome|Safari/.exec(session.metadata?.userAgent ?? "")?.[0],
  location: lookUpCity(session.metadata?.ip), // your GeoIP database
});

const rows = await auth.listSessions("ana-id", { enrich });
```

You can add `device`, `browser`, `os`, `location` and `geo`. The function may be `async`.

A user agent is what the client says about itself. Show it as text, never as HTML.

## End sessions {#revoking-sessions}

```ts
await auth.revokeSession(userId, sessionId); // this one
const ended = await auth.revokeOtherSessions(userId, currentSessionId); // all but this one
await auth.revokeAllForUser(userId); // all, this one too
```

- Take `userId` from the session of the caller, never from the request. Then nobody can end a session of somebody else, because the id must belong to that user.
- `revokeOtherSessions()` returns the number of sessions. It and `revokeAllForUser()` also end personal access tokens and the tokens of other apps, which the list does not show. [How to keep them](./api-tokens#list-and-end-them).
- A refresh at the same moment cannot save a session that you end. The store must read from the primary database for that, not from a replica.
- If refreshes keep coming in while you end a session, the call can throw after 8 attempts. Repeat it.
- `auth.canEnumerateSessions` is `false` on a store that cannot list. There only `revokeAllForUser()` does something: [What ends when](./stores#what-ends-when).

## Show the last activity {#activity-tracking-lastseenat}

```ts
const auth = new AuthCredential({
  store: new CredentialStoreMemory(),
  accessTtl: 15 * 60_000,
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  trackLastSeen: "refresh",
});
```

| `trackLastSeen`   | `lastSeenAt` is                                                  |
| ----------------- | ---------------------------------------------------------------- |
| `false` (default) | not there                                                        |
| `"refresh"`       | the last refresh, so up to one `accessTtl` old. It costs nothing |
| `"validate"`      | the last request. It costs one more write with every request     |

## Next steps

- [Limit Sessions per User](./session-limit)
- [Personal Access Tokens and CLI Sessions](./api-tokens)
- [Active Sessions Page](/moost/sessions) in a Moost app
