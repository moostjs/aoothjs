# Sessions (active devices, per-session revoke)

A **session = a token family**: one login → one stable opaque `sessionId`, shared by the access token, its refresh token, and every rotation. Backs an "active sessions" / "where you're signed in" screen. Core APIs in `@aooth/auth`; HTTP surface in `@aooth/auth-moost`.

## Quick start

```ts
// core (@aooth/auth) — needs a STATEFUL store (Memory/Redis/AtscriptDb)
const auth = new AuthCredential({
  store,
  refresh: { ttl, rotation: "always" },
  trackLastSeen: "refresh",
});
await auth.issue("alice", { metadata: { ip, userAgent } }); // sessionId minted, metadata captured
const rows = await auth.listSessions("alice", { enrich }); // SessionInfo[] | EnrichedSession[]
await auth.revokeSession("alice", sessionId); // kill one device's family
await auth.revokeOtherSessions("alice", keepSessionId); // log out everywhere else → count

// moost (@aooth/auth-moost)
useAuth().getSessionId(); // "this device" (AuthContext.sessionId)
useAuth().listSessions({ enrich }); // facade, scoped to current user
app.registerControllers(AuthController, SessionsController); // GET/DELETE /auth/sessions
```

## Invariants

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `issue()` mints `sessionId` once (UUIDv7, carries the sign-in time), stamps both access + refresh. `refresh()` copies it forward → **N refreshes = 1 session**, not N.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2   | A credential without `sessionId` (a custom store that doesn't record it) falls back to `fingerprint(token)` — same fallback in `validate()` (→ `AuthContext.sessionId`) and the `listSessions` grouper, so "this device" matching is consistent. Access and refresh then count as two sessions (also for `maxConcurrent`) — a custom store should record it.                                                                                                                                                                                                                                                                                                     |
| 3   | `listSessions` groups `store.listForUser` output by `sessionId` in memory → works on Redis/AtscriptDb with no store code. **Stateless stores (JWT/Encapsulated) return `[]`** (no `listForUser`). Same for `revokeSession`/`revokeOtherSessions` (no-op) — branch on `auth.canEnumerateSessions` and fall back to `revokeAllForUser` where a session MUST die. Want a sessions screen ⇒ pick a stateful store.                                                                                                                                                                                                                                                   |
| 4   | `SessionInfo`: `createdAt` = sign-in time, read from the `sessionId` (an app-supplied id that is no UUIDv7: min `issuedAt` of the stored rows, which moves forward under `'sliding'` — supply a UUIDv7); `expiresAt` = live refresh token's expiry (else access); `lastSeenAt` = max across family (falls back to `createdAt`); `metadata` = login-time facts. `current` is set by the **caller** (controller), never the store.                                                                                                                                                                                                                                 |
| 5   | `trackLastSeen` default `false` (no extra writes). `'refresh'` stamps `lastSeenAt` on rotation (cheap). `'validate'` calls `store.touch(token, now)` per successful `validate()` (one write/request — document cost; needs a store implementing `touch`; `touch` receives the just-read state, so no second read; a `validateCache` hit passes none). `POST /auth/refresh` does not validate the token it mints, so under `'validate'` a fresh access token is first stamped by the first request that uses it.                                                                                                                                                  |
| 6   | Enrichment is **read-time + consumer-side**: pass `SessionEnricher` to `listSessions`; aooth ships NO UA-parser/GeoIP. `EnrichedSession extends SessionInfo` with `device/browser/os/location/geo`. No enricher → plain `SessionInfo[]`, dependency-free. Don't store derived fields.                                                                                                                                                                                                                                                                                                                                                                            |
| 7   | Capture `metadata` at issue time only — `refresh` carries it forward (no per-refresh recapture). In auth-moost, the `AuthWorkflow.resolveIssueMetadata(ctx)` hook does this (default IP+UA; `undefined` outside HTTP).                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 8   | `SessionsController` is opt-in by **registration**, NOT `@Public()`. ARBAC resource `auth.sessions`; actions `read` (self) / `revoke` / `readAny` (cross-user, admin). Routes: `GET /auth/sessions`, `GET /auth/sessions/of/:userId`, `DELETE /auth/sessions/:sessionId`, `DELETE /auth/sessions?others=true`. Bare `DELETE /auth/sessions` → **400** (use `/auth/logout` to end your _current_ device's session; per-session `DELETE /auth/sessions/:sessionId` or `?others=true` for the rest).                                                                                                                                                                |
| 8a  | `SessionsController` reads take `?kind=`: none → ordinary sessions only; `?kind=cli-session`; comma list `?kind=session,cli-session` (values trimmed, empties dropped, nothing left → default); `?kind=*` → all. Repeated `?kind=a&kind=b` is refused by wooks — use the comma form.                                                                                                                                                                                                                                                                                                                                                                             |
| 9   | `useAuth()` facade (`listSessions`/`revokeSession`/`revokeOtherSessions`) reads the guard-stashed `AuthCredential` — off-request → `HttpError(500)`; `revokeOtherSessions()` with no current session → `HttpError(401)`.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 10  | `SessionEnricherProvider` is a SINGLETON DI seam (default identity). Subclass + `setReplaceRegistry([SessionEnricherProvider, MyEnricher])` to add device/location.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 11  | Change-password: `revokeOtherSessions(getSessionId())` (policy, default on), then the finish `revokeSession`s the pre-change one and issues a pair under a NEW `sessionId` — the old access/refresh never survive. Stateless store or a credential without `sessionId` → `revokeAllForUser` (all sessions). Recovery + forced change at login use `revokeAllForUser` (anonymous, nothing to keep). Own credential-change code: same pattern, or `revokeAllForUser`.                                                                                                                                                                                              |
| 12  | The atscript-db credential store has no `deriveSubkey`, so `WfTriggerProvider.wfStateSecret()`'s default throws — override with `deriveWfStateSecret(env.SECRET)` (SHA-256 → exactly 32 bytes; a raw string is parsed as hex by `EncapsulatedStateStrategy`).                                                                                                                                                                                                                                                                                                                                                                                                    |
| 13  | **Revocation beats an in-flight refresh** (stateful stores): `revokeSession` / `revokeOtherSessions` / `revokeAllForUser` (→ logout, password change) repeat list-then-delete until a listing is empty (normally 2 passes; >8 passes → throws, retry); every refresh checks its old refresh row after minting and, if gone, revokes the new pair + throws `INVALID_TOKEN`. Holds against refresh CHAINS. Cost: +1 listing per revoke. Needs read-your-writes `listForUser`/`retrieve` (no lagging replica). Custom store `update`/`markRotated`/`touch` must never re-create a deleted row (conditional write). Stateless: only `revokeAllForUser` (epoch) acts. |
| 14  | Forced password change at login (initial/expired) → `revoke-sessions` → `revokeAllForUser` in the same request, before the forms that follow (a user with a factor has proved it before the password form). A login paused across a password change elsewhere ends at `check-password-unchanged` (`PASSWORD_CHANGED_SIGN_IN_AGAIN`, no tokens/code).                                                                                                                                                                                                                                                                                                             |

A reset racing a sign-in or change-password already past its checks: the issued session is re-checked against `password.lastChanged` → ended, 410 `PASSWORD_CHANGED_SIGN_IN_AGAIN`. `UserService.changePassword` writes only over the password it verified (else `INVALID_CREDENTIALS`); the set-password form (recovery, forced change) only over the one it was opened on (else the same 410).

## Key imports

```ts
import { AuthCredential } from "@aooth/auth";
import type { SessionInfo, EnrichedSession, SessionEnricher } from "@aooth/auth";
import {
  SessionsController,
  SessionEnricherProvider,
  deriveWfStateSecret,
  useAuth,
} from "@aooth/auth-moost";
```

`SessionInfo`/`EnrichedSession`/`SessionEnricher` are re-exported from `@aooth/auth-moost` too.

## See also

- [tokens.md](tokens.md) — sessions-vs-tokens, `method: 'session' | 'token'`.
- [refresh.md](refresh.md) — `sessionId`/`metadata`/`claims` carried across rotation; `'refresh'` lastSeen stamping.
- [auth-stores.md](auth-stores.md) — `touch?` / `listSessions?` store capabilities, `CredentialState.sessionId`/`lastSeenAt`.
- [controllers.md](controllers.md) — `useAuth()`, `AuthController`, guard/ARBAC split.
- API: https://aooth.moost.org/auth/sessions · https://aooth.moost.org/moost/sessions
