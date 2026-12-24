# Sessions

A **session is a token family, not a token.** One login mints one stable, opaque `sessionId` that is shared by the access token, the refresh token, and every rotation thereafter. The session APIs let you list a user's signed-in devices, show per-device metadata, and revoke one device (or all-but-this-one) — the data an "active sessions" / "where you're signed in" screen needs.

This is the layer below the HTTP wiring: `@aooth/auth` produces the raw session data; [`@aooth/auth-moost`](../moost/sessions) exposes it over REST and ties "this device" to the current request.

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

const auth = new AuthCredential({
  store: new CredentialStoreMemory(),
  refresh: { ttl: 7 * 24 * 60 * 60 * 1000, rotation: "always" },
});

// One login → one session, carried across every refresh.
const { accessToken } = await auth.issue("alice", {
  metadata: { ip: "1.2.3.4", userAgent: "Mozilla/5.0 …" },
});

const sessions = await auth.listSessions("alice");
// [{ sessionId, userId: 'alice', createdAt, expiresAt, metadata: { ip, userAgent } }]
```

## What a session is

`issue()` mints a `sessionId` once — a UUIDv7: random, with the sign-in time in it — and stamps it on both the access and refresh credentials. `refresh()` copies it forward onto every rotated pair, so logging in once and refreshing N times stays **one** session — not N. The `sessionId` carries no token material; it is safe to put in a URL or a UI.

A credential stored without a `sessionId` falls back to the token's SHA‑256 fingerprint, so it still lists as a singleton session. The same fallback drives [`AuthContext.sessionId`](./credentials#the-credentialid-fingerprint), so "this device" matching is consistent for every token.

## Listing sessions

```ts
listSessions(userId: string, opts?: { enrich?: SessionEnricher; kind?: string | string[] }): Promise<SessionInfo[] | EnrichedSession[]>;
```

Collapses every credential of the user into **one `SessionInfo` row per family** (access + refresh + rotations deduped by `sessionId`; a family left with nothing but rotated-out refresh tokens is over and not listed), newest first by `lastSeenAt ?? createdAt`:

| Field        | Meaning                                                                       |
| ------------ | ----------------------------------------------------------------------------- |
| `sessionId`  | Stable id of the family.                                                      |
| `createdAt`  | When the session signed in; refreshes and expired credentials do not move it. |
| `expiresAt`  | Expiry of the live refresh token (or the access token if no refresh).         |
| `lastSeenAt` | Newest activity time across the family; absent unless tracked (below).        |
| `metadata`   | The `CredentialMetadata` captured at login (ip / userAgent / …).              |
| `current`    | Set by the caller, not the store — see [auth-moost](../moost/sessions).       |
| `kind`       | The [credential kind](./credentials), absent for an ordinary session.         |

`createdAt` is read from the `sessionId`. If you pass a `sessionId` of your own to `issue()`, use a UUIDv7 minted at the sign-in. With any other id `createdAt` is the `issuedAt` of the oldest credential still stored, and under `'sliding'` rotation that moves forward as the first ones expire.

By default only a person's own interactive sign-ins are listed. Tokens of another kind — a PAT, a CLI session, an OAuth client's token (`"oauth-client"` or its policy's kind) — are listed with `kind`: one kind, an array, or `"*"` for all.

`listSessions` reads through the store's `listForUser` and groups in memory, so it works on Redis / atscript-db with no extra store code. **Stateless stores (JWT, Encapsulated) can't enumerate, so it returns `[]`** — same degradation as `listForUser`. This is the main reason to pick a [stateful store](./stores) when you want a sessions screen.

`listSessions` is the surface a sessions UI should consume. `listForUser` stays as-is for callers that want the flat per-credential `AuthContext` list.

## Read-time enrichment (device / location)

aooth stores only raw facts (`ip`, `userAgent`, timestamps) and ships **no** UA parser or GeoIP dependency. Derive display fields at read time by passing an enricher:

```ts
import type { SessionEnricher } from "@aooth/auth";

const enrich: SessionEnricher = (s) => ({
  ...s,
  browser: parseUA(s.metadata?.userAgent).browser, // your ua-parser
  location: geoip(s.metadata?.ip)?.city, // your GeoIP
});

const rows = await auth.listSessions("alice", { enrich }); // EnrichedSession[]
```

`EnrichedSession extends SessionInfo` with optional `device` / `browser` / `os` / `location` / `geo`. With no enricher the result is plain `SessionInfo[]` and the API stays dependency-free.

## Revoking sessions

```ts
revokeSession(userId: string, sessionId: string): Promise<void>;          // one device's whole family
revokeOtherSessions(userId: string, keepSessionId: string): Promise<number>; // all but one; returns count
```

`revokeSession` kills every token in one family — its access and refresh stop validating immediately; other sessions keep working. `revokeOtherSessions` is the "log out everywhere else" primitive: it revokes every family except `keepSessionId` and returns the number of sessions revoked. Both are no-ops on stores that can't enumerate; check `auth.canEnumerateSessions` (`false` for the stateless JWT / encapsulated stores) and fall back to `revokeAllForUser` when you must not leave a session alive. `revokeAllForUser` (kill everything, including the caller) stays for the nuclear case.

**A refresh in flight can't outlive a revocation** (stateful stores). `revokeSession`, `revokeOtherSessions` and `revokeAllForUser` — and so logout and a password change — repeat list-then-delete until a listing comes back with nothing to revoke (normally two passes), and every refresh checks the refresh row it was minted from after persisting the new pair; if that row is gone, the refresh revokes what it just minted and fails with `INVALID_TOKEN`. Together they hold even against a chain of refreshes each minting off the previous one. A rotation makes this check in the same step that marks the old row, so it costs no extra read; a revocation costs one extra listing. A revocation that still finds rows after 8 passes (refreshes minting on every pass) throws instead of spinning — retry it. This relies on the store's `listForUser` seeing every completed write and `retrieve` seeing deletes at once: point the store at a primary, not a lagging replica.

On stateless stores only `revokeAllForUser` revokes (it bumps the per-user epoch, and a refresh stamps its mint time when it starts, so a racing mint predates the epoch); `revokeSession` / `revokeOtherSessions` do nothing there, and logout falls back to denylisting the tokens it is shown.

## Activity tracking (`lastSeenAt`)

Off by default — `lastSeenAt` is `undefined` and `listSessions` falls back to `createdAt`. Opt in via the constructor:

```ts
new AuthCredential({ store, trackLastSeen: "refresh" });
```

| `trackLastSeen`   | Behavior                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `false` (default) | No extra writes. `lastSeenAt` stays unset.                                                                                                             |
| `'refresh'`       | Stamp `lastSeenAt` on the credentials minted during `refresh()` — piggybacks the rotation write, no extra round-trip. Recommended.                     |
| `'validate'`      | `store.touch(token, now)` on **every** successful `validate()` — accurate, but one write per authenticated request. Document the cost before enabling. |

`'validate'` needs a store that implements the optional [`touch`](./stores#method-semantics) capability; it is a no-op on stores that don't. `validate` hands `touch` the state it just read, so the write costs no second read: the atscript-db store patches only `lastSeenAt` (when its table exposes `updateOne`, as an `AtscriptDbTable` does) and the Redis store skips its `GET`. A `validateCache` hit passes no state (the cached one may predate a revocation made elsewhere), so the store reads the row first and a revoked token is never written back. A refresh is not an authenticated request: `@aooth/auth-moost`'s `POST /auth/refresh` does not validate the access token it just minted, so under `'validate'` that token's `lastSeenAt` is first stamped by the first request that uses it.

## DOs and DON'Ts

- Pick a **stateful store** (Memory / Redis / atscript-db) if you want a sessions screen — stateless stores return `[]` from `listSessions`. Don't expect JWT/Encapsulated to enumerate.
- Capture `metadata` at **issue time** — `refresh` carries it forward, so login-time capture is enough; you don't re-capture per refresh. (In `@aooth/auth-moost` this is the `resolveIssueMetadata` hook.)
- Keep enrichment **consumer-side** — don't add a UA/geo dependency to your auth layer; pass a `SessionEnricher` at read time.
- Default `trackLastSeen` to `false` (or `'refresh'`) — reach for `'validate'` only when you accept a write per request.
- Don't store derived `device`/`location` — they're read-time only; raw `ip`/`userAgent` retention is already bounded by token expiry.

## See also

- [Credentials & Sessions](./credentials) — the `AuthContext` shape (including `sessionId`) and the `AuthCredential` lifecycle.
- [Stores](./stores) — the optional `touch` / `listSessions` store capabilities and `CredentialState`'s `sessionId` / `lastSeenAt` fields.
- [Refresh & Rotation](./refresh) — how `sessionId` is carried across rotation and how `'refresh'` tracking stamps `lastSeenAt`.
- [auth-moost · Sessions](../moost/sessions) — `useAuth().getSessionId()`, the session facade, and the mountable `SessionsController`.
- [`@aooth/auth` API reference](../api/auth) — full signatures for `SessionInfo`, `EnrichedSession`, `SessionEnricher`.
