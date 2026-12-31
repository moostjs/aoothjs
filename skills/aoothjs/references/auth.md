# Sessions and tokens

`AuthCredential` of `@aooth/auth`: issue, check, refresh, list and end sessions. It works without Moost. In a Moost app the guard and the routes call it ([moost.md](moost.md)). Stores: [auth-stores.md](auth-stores.md). Browser: [client.md](client.md). Links in mails: [magic-links.md](magic-links.md).

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

export const auth = new AuthCredential<{ shopId?: string | null }>({
  store: new CredentialStoreMemory(), // production: database or Redis
  accessTtl: 15 * 60_000, // default: an hour
  refresh: { ttl: 30 * 24 * 60 * 60_000 }, // left out: no refresh tokens
  tokens: { hashAtRest: true },
});

const tokens = await auth.issue("ana-id", {
  shopId: "berlin", // a field of your own
  metadata: { ip: "203.0.113.7", userAgent: "Mozilla/5.0 …", label: "Office laptop" },
});
const session = await auth.validate(tokens.accessToken); // null for every bad token
const next = await auth.refresh(tokens.refreshToken!); // a new pair, the same session; also has `userId`
await auth.revokeSession("ana-id", session!.sessionId!);
```

A **session** is one sign-in on one device: both tokens and all that replace them. `sessionId` stays, `credentialId` (a hash of the access token) changes with each refresh.

## Rules

- **`issue()` checks nothing**: it works for deactivated, locked and unknown users, and for one with a second factor due. Check with `users.login()` or `assertCanSignIn()` first. Pass the `id`, not the name.
- **`validate()` and `refresh()` do not know your users.** When you deactivate or delete one, or change a password, call `revokeAllForUser(id)`; and check the account in each refresh: `auth.refresh(token, { guard: async ({ userId }) => { … } })`. An error in the guard stops the refresh. Answer `401` for it, also for a `UserAuthError` `NOT_FOUND`. Do not check the lock there: a stranger can cause one. The bundled route has this check.
- `validate()` returns `null` for unknown, expired, ended and refresh tokens and for a value that is no text: answer `401`. It **rejects when the store is down**: answer `500`, or an outage signs everybody out.
- **Only access tokens are sessions.** A credential stored with a kind of its own (a link) is `null` for `validate()`; one stored without a kind is a session. Keep links in a store of their own.
- Own fields are a copy from the sign-in: no roles there. In a database each needs a column; in a JWT everybody can read them. Taken names: `metadata`, `sessionId`, `ttl`, `expiresAt`, `kind`, `refresh`, `userId`, `issuedAt`, `token`, `parentCredentialId`, `rotatedAt`, `successor`, `lastSeenAt`, `method`, `credentialId`. Tokens for other apps carry `scope`: do not use that name either.
- `kind` is `"session"` for a person who signed in. Check it before an action that only the person may do (password, new tokens). `method` is a label without effect.
- `accessTtl`, `refresh.ttl`, `rotationGraceMs`: `NaN` (a missing variable) and values out of range throw `INVALID_CONFIG`.

## End sessions

| To end                 | Call                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| this session           | `revokeSession(userId, sessionId)`                                                                                              |
| all others             | `revokeOtherSessions(userId, sessionId)`                                                                                        |
| everything             | `revokeAllForUser(userId)`; `issue()` right after it works                                                                      |
| the session of a token | `revokeSessionOf(token)`: an access or refresh token, also one that was replaced. With JWT and encrypted tokens only this token |
| one token              | `revoke(token)`. Not a sign-out: the rest of the session lives                                                                  |

- Take `userId` from the session of the caller, never from the request.
- `revokeOtherSessions()` and `revokeAllForUser()` also end personal access tokens and tokens of other apps. To keep those, loop over `listSessions(userId)` and end each.
- **With JWT and encrypted tokens** `revokeSession()` and `revokeOtherSessions()` do nothing, and `revokeAllForUser()` works only on this instance until it restarts: [auth-stores.md](auth-stores.md#what-ends-when). `auth.canEnumerateSessions` tells.

**Close live pages** (event streams, WebSocket) with the option `onSessionsEnded` of `AuthCredential`:

```ts
onSessionsEnded({ userId, sessionId, keptSessionId }) {
  for (const s of streams) {
    if (s.userId !== userId || s.sessionId === keptSessionId) continue;
    if (sessionId === undefined || s.sessionId === sessionId) s.close();
  }
},
```

`{ userId, sessionId }`: this one; `{ userId, keptSessionId }`: all others; `{ userId }`: everything. Called for every call of the table above except `revoke(token)`, for the session limit and for a reused refresh token. Not for expiry (close at `expiresAt` yourself), and only in the process that ended the session: send the object to other instances. Nothing waits for it, an error is logged. Do not override the revoke methods for this.

## List sessions

`listSessions(userId, { kind?, enrich? })` → `{ sessionId, userId, createdAt, expiresAt, lastSeenAt?, metadata?, kind? }[]`. Without `kind` only sign-ins; a name, a list, or `"*"`. `enrich(session)` may add `device`, `browser`, `os`, `location`, `geo` from `metadata`. `trackLastSeen: "refresh"` keeps `lastSeenAt` for free, but a token that is never refreshed (personal token, long sign-in) gets none; `"validate"` sets it on requests too, with about one write per token in five minutes; `{ every: ms }` with your own time. With refresh tokens the time of a request goes when its access token expires: then the last refresh, or nothing (show `createdAt`). Metadata needs a column in a database. An own `sessionId` for `issue()` must be a UUIDv7.

## Refresh

| Option of `refresh`                     | Default     |                                                                                                                                                                                                                |
| --------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ttl`                                   | required    |                                                                                                                                                                                                                |
| `rotation`                              | `"sliding"` | `"sliding"`: ends after `ttl` without a visit. `"always"`: ends `ttl` after the sign-in. `"none"`: the refresh token stays, a stolen one is not noticed. With the last two no access token lives past that end |
| `rotationGraceMs`                       | `30_000`    | how long an old token gets **the same pair** again (two tabs, a lost answer). Five minutes for phones and installed web apps. `0`: no second use                                                               |
| `reuseResponse`                         | `"session"` | what ends when an old token comes too late (`REFRESH_REUSE_DETECTED`); `"user"`: all sessions                                                                                                                  |
| `onRotationReuse`, `onRotationGraceHit` | none        | for your log. They cannot stop anything                                                                                                                                                                        |

## Tokens for scripts and command line tools

```ts
const DAY = 24 * 60 * 60_000;

// a personal access token: show it once
const pat = await auth.issue("ana-id", {
  kind: "pat",
  ttl: 90 * DAY,
  refresh: false,
  metadata: { label: "Export script" },
});
// a CLI session with a fixed end after 90 days
const cli = await auth.issue("ana-id", {
  kind: "cli-session",
  ttl: 60 * 60_000,
  refresh: { ttl: 90 * DAY },
});
```

Let people make one themselves:

```ts
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { AuthCredential } from "@aooth/auth";
import { useAuth } from "@aooth/auth-moost";
import { Body, HttpError, Post } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("tokens")
@ArbacResource("tokens") // role: .allow("tokens", "create")
export class TokensController {
  constructor(private readonly auth: AuthCredential) {}

  @Post("")
  @ArbacAction("create")
  async create(@Body() body: { label?: unknown }) {
    const session = useAuth().getAuthContext();
    // without this line a token makes new tokens, for ever
    if (session?.kind !== "session") throw new HttpError(403, "Sign in to do this");
    const label = typeof body?.label === "string" ? body.label.slice(0, 80) : "Token";
    const { accessToken } = await this.auth.issue(session.userId, {
      kind: "pat", // without a kind it is a full sign-in
      ttl: 90 * 24 * 60 * 60_000,
      refresh: false,
      metadata: { label },
    });
    return { token: accessToken };
  }
}
```

List and end them: `SessionsController` with `?kind=pat` ([moost.md](moost.md#sessions-page)). The script sends `Authorization: Bearer <token>`.

- **Such a token can do everything that its user can.** Fewer rights: [scopes.md](scopes.md#tokens-with-fewer-rights).
- A database store needs the metadata column for `kind` and own lifetimes, else `INVALID_CONFIG`.
- `tokens.generate: () => "shop_" + randomBytes(32).toString("base64url")` gives a prefix for secret scanners. At least 128 random bits.
- On the bundled routes such a token cannot change the password, manage the second factor or connect provider accounts (`403 AOOTH_SESSION_REQUIRED`), but can list and end the sessions of the user.
- Bundled kinds: `"cli-session"`, `"dynamic-session"` (connectors), `"oauth-client"` (other apps without a kind).

## Limit sessions

`maxConcurrent: 3, onLimit: "reject"` throws `MAX_CONCURRENT_REACHED` with `details: { userId, limit, active }`; `"evict-oldest"` ends the first. Only sign-ins count. Not exact for sign-ins at the same moment. No effect with JWT and encrypted tokens. In a Moost app use the limit of the sign-in flow (`resolveSessionPolicy`) and not both.

## Errors

`AuthError` with `type`: `INVALID_TOKEN`, `REFRESH_REUSE_DETECTED` (`401`, delete the cookies), `MAX_CONCURRENT_REACHED` (`409`), `STATELESS_OPERATION_UNSUPPORTED`, `INVALID_CONFIG` (`500`, fix the set-up). Do not tell the client which one.

A complete server without Moost, with cookies: <https://aooth.moost.org/auth/plain-node>.

Docs: https://aooth.moost.org/auth/ · https://aooth.moost.org/auth/refresh · https://aooth.moost.org/auth/api-tokens · https://aooth.moost.org/api/auth
