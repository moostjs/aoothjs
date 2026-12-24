# Errors

`@aooth/auth` throws exactly one error class: `AuthError`. Every failure mode that should surface to the caller carries a typed discriminator, an optional `details` payload, and a stable message shape.

This page lists every error type, what triggers it, what the `details` look like, and the recommended HTTP mapping.

## The class

```ts
class AuthError extends Error {
  readonly name = "AuthError";
  constructor(
    readonly type: AuthErrorType,
    message?: string,
    readonly details?: Record<string, unknown>,
  );
}

type AuthErrorType =
  | "INVALID_TOKEN"
  | "TOKEN_EXPIRED"
  | "TOKEN_REVOKED"
  | "REFRESH_REUSE_DETECTED"
  | "STATELESS_OPERATION_UNSUPPORTED"
  | "MAX_CONCURRENT_REACHED"
  | "INVALID_CONFIG";
```

Catching:

```ts
import { AuthError } from "@aooth/auth";

try {
  await auth.refresh(refreshToken);
} catch (e) {
  if (e instanceof AuthError) {
    switch (e.type) {
      case "INVALID_TOKEN":
        return res.status(401).end();
      case "REFRESH_REUSE_DETECTED":
        return logoutAndRedirect(res);
      case "MAX_CONCURRENT_REACHED":
        return res.status(409).json({ kind: "maxConcurrent", ...e.details });
      default:
        throw e;
    }
  }
  throw e;
}
```

::: tip Never catch `Error`
Always check `e instanceof AuthError` first. The package never throws plain `Error` — anything not from `AuthError` is genuinely unexpected (network, bug, etc) and should propagate.
:::

## Full type table

| `type`                                                                | Trigger                                                                           | `details`                            | Suggested HTTP                                    |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------- |
| [`INVALID_TOKEN`](#invalid_token)                                     | Unknown / malformed token, or access token presented to `refresh()`               | none (message only)                  | `401 Unauthorized`                                |
| [`TOKEN_EXPIRED`](#token_expired)                                     | Reserved (not currently thrown — `validate` collapses to `null` instead)          | —                                    | `401 Unauthorized`                                |
| [`TOKEN_REVOKED`](#token_revoked)                                     | Reserved (not currently thrown — `validate` collapses to `null` instead)          | —                                    | `401 Unauthorized`                                |
| [`REFRESH_REUSE_DETECTED`](#refresh_reuse_detected)                   | Rotated-refresh re-presentation outside grace / strict `0` window / superseded    | `{ userId, sessionId?, rotatedAt? }` | `401 Unauthorized`, clear cookies, force re-login |
| [`STATELESS_OPERATION_UNSUPPORTED`](#stateless_operation_unsupported) | `revoke` / `consume` / `update` on JWT or Encapsulated store without a `denylist` | none (message only)                  | `500 Internal Server Error`                       |
| [`MAX_CONCURRENT_REACHED`](#max_concurrent_reached)                   | `issue()` past `maxConcurrent`                                                    | `{ userId, limit, active }`          | `409 Conflict` or `429 Too Many Requests`         |
| [`INVALID_CONFIG`](#invalid_config)                                   | Construction-time misconfiguration                                                | none (message only)                  | `500 Internal Server Error`                       |

The rest of this page details each type.

## `INVALID_TOKEN`

The token presented to `refresh()` is unknown, malformed, or of the wrong kind.

**Triggers**

- `refresh(refreshToken)` where `refreshToken` doesn't exist in the store or has expired.
- `refresh(accessToken)` — passing an access token (`kind: 'access'`) to the refresh endpoint.
- Malformed string that can't be decoded (e.g. truncated JWT, base64url with invalid padding).

**`details`**

None. `refresh()` constructs `AuthError('INVALID_TOKEN')` either bare or with a human message (e.g. `'Token is not a refresh credential'`); the third `details` argument is never populated for this type.

**Why it's only on `refresh`**

`validate()` deliberately collapses every failure to `null` — it's a hot-path Boolean gate. `refresh()` throws because the caller (login form, mobile client) needs to distinguish "your refresh token is bad" from "your refresh token leaked and triggered a reuse detection". The former is `INVALID_TOKEN`; the latter is `REFRESH_REUSE_DETECTED`.

**HTTP mapping**

```
401 Unauthorized
WWW-Authenticate: Bearer error="invalid_token"
```

Clear the cookie and prompt re-login. Don't reveal which sub-reason ("unknown" vs "malformed") — that's a server-side log detail.

## `TOKEN_EXPIRED`

Reserved. `validate()` returns `null` for expired tokens; `refresh()` returns `INVALID_TOKEN` for expired refresh tokens. This variant exists in the type union for future use (e.g. a strict mode that distinguishes "expired" from "unknown") but is not currently thrown by any code path.

Don't write code that depends on receiving this type — handle it identically to `INVALID_TOKEN` if you catch it at all.

## `TOKEN_REVOKED`

Reserved. Same status as `TOKEN_EXPIRED` — `validate()` returns `null`, `refresh()` throws `INVALID_TOKEN`. Reserved for future strict modes.

## `REFRESH_REUSE_DETECTED`

A rotated refresh token was re-presented outside the tolerated grace window. The orchestrator interprets this as either token theft or a client bug and revokes per `reuseResponse` — the compromised session family by default, or every session for the user with `reuseResponse: 'user'`.

**Triggers** (`'sliding'` and `'always'` alike on stateful stores)

- Re-presentation more than `rotationGraceMs` after the rotation.
- Any re-presentation under strict mode (`rotationGraceMs: 0`).
- Re-presentation of a **superseded** token — its successor has itself rotated or been revoked — even inside the window. (A within-grace hit on a live successor is NOT this error: it idempotently re-delivers the successor pair — see [the grace window](./refresh#the-grace-window-and-concurrency).)
- On stateless stores the same three, but under `'always'` only and only on the instance that rotated the token; elsewhere the replay is an `INVALID_TOKEN` (see [stateless stores](./refresh#stateless-stores-the-window-is-per-instance)).

**Side effects that fire _before_ the throw**

1. `onRotationReuse(state)` hook is called with the offending `CredentialState`.
2. Revocation per `reuseResponse`: `revokeSession(userId, sessionId)` (default `'session'`) or `revokeAllForUser(userId)` (`'user'` — also the fallback when the session can't be targeted).

**`details`**

Two shapes, depending on which code path fires the throw:

```ts
// Stateful stores — after grace / strict mode / superseded (rotateWithGrace)
{
  userId: string;
  sessionId?: string;
  rotatedAt: number; // ms timestamp of the original rotation
}

// Stateless stores — replay of a consumed refresh (fireRefreshReuseTheftResponse)
{
  userId: string;
  sessionId?: string;
}
```

There is no `parentCredentialId` on this error — the orchestrator never attaches it.

**HTTP mapping**

```
401 Unauthorized
```

Clear all cookies for the auth domain. Redirect to login. Surface a clear message — "for your security, this session was ended" — and **don't blame the user**. The most common cause is a token leak; the second is a client retrying with a stale token long after a lost response (within-window retries are absorbed by the grace re-delivery).

```ts
catch (e) {
  if (e instanceof AuthError && e.type === 'REFRESH_REUSE_DETECTED') {
    res.clearCookie('access').clearCookie('refresh');
    res.redirect(`/login?reason=session-ended`);
    return;
  }
}
```

::: tip Log every reuse event
Wire the `onRotationReuse` hook to your audit log. The pattern of reuse events — IP, user agent, time of day — is signal you want to retain even after the user re-logs in.
:::

## `STATELESS_OPERATION_UNSUPPORTED`

You called `revoke`, `consume`, or `update` on a stateless store (`CredentialStoreJwt`, `CredentialStoreEncapsulated`) that wasn't given a `DenylistStore`.

**Triggers**

| Operation              | When it throws                                                              |
| ---------------------- | --------------------------------------------------------------------------- |
| `revoke(token)`        | Stateless store, no denylist.                                               |
| `consume(token)`       | Stateless store, no denylist. (Also breaks magic links and password reset.) |
| `update(token, state)` | Stateless store, no denylist (the previous token must be invalidated).      |

`persist`, `retrieve`, and `revokeAllForUser` never throw this — they work without a denylist (using the in-memory epoch map for `revokeAllForUser`).

**`details`**

None. The orchestrator constructs `AuthError('STATELESS_OPERATION_UNSUPPORTED', '<op> requires a denylist on stateless <jwt|encapsulated> store')` without a third argument — read the operation / store name out of `error.message` if you need to surface them, but don't rely on `error.details`.

**HTTP mapping**

```
500 Internal Server Error
```

This is a server misconfiguration, not a client error. Catch it at the framework boundary, log loudly, return a generic 500. The fix is to pass a `denylist` to the store at construction.

```ts
new CredentialStoreJwt({
  secret: process.env.JWT_SECRET!,
  denylist: new DenylistStoreRedis({ redis }), // ← required for revoke/consume/update
});
```

See [Stores](./stores) for the denylist options.

## `MAX_CONCURRENT_REACHED`

`issue()` was called for a new sign-in but the user already has `maxConcurrent` sessions.

**Triggers**

- `auth.issue(userId, ...)` when `onLimit` is `'reject'` and the user has `maxConcurrent` sessions with a live access token. A session that can only still refresh does not count. A credential of another kind (`issue(userId, { kind: "pat" })`) is never refused.

Only fires on stateful stores — stateless stores can't enumerate, so `maxConcurrent` is silently a no-op there (see the [Refresh page](./refresh#counting-and-stateless-stores)).

**`details`**

```ts
{
  userId: string;
  limit: number; // the configured maxConcurrent cap
  active: number; // current count of this user's sessions
}
```

**HTTP mapping**

`'evict-oldest'` never throws this error — it silently ends the oldest sessions and proceeds with the new `issue()`. Only `'reject'` surfaces the throw, and the recommended status varies by intent:

| Policy / use case  | Recommended status      | Body                                                                      |
| ------------------ | ----------------------- | ------------------------------------------------------------------------- |
| Hard cap           | `429 Too Many Requests` | `{ kind: 'maxConcurrent', limit, active }`                                |
| "Pick a device" UX | `409 Conflict`          | `{ kind: 'maxConcurrent', limit, active, sessions: <listSessions data> }` |

```ts
catch (e) {
  if (e instanceof AuthError && e.type === 'MAX_CONCURRENT_REACHED') {
    const sessions = await auth.listSessions(e.details!.userId as string);
    return res.status(409).json({
      kind: 'maxConcurrent',
      limit: e.details!.limit,
      active: e.details!.active,
      sessions: sessions.map(s => ({ sessionId: s.sessionId, label: /* … */ })),
    });
  }
}
```

The framework then prompts the user, calls `auth.revokeSession(userId, theirChoice.sessionId)`, and retries the `issue`.

## `INVALID_CONFIG`

The orchestrator or a store was constructed with bad options. It throws at construction time, before any request hits — with one exception: `CredentialStoreAtscriptDb` without a metadata column throws it on the first write of a credential whose restrictions it cannot store (see below).

**Triggers**

| Trigger                                                                       | Where                                                                                                                                  |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `accessTtl <= 0`                                                              | `new AuthCredential({ accessTtl: 0 })`                                                                                                 |
| `accessTtl < 0`                                                               | `new AuthCredential({ accessTtl: -1 })`                                                                                                |
| Missing HS secret                                                             | `new CredentialStoreJwt({ algorithm: 'HS256' })` (no `secret`)                                                                         |
| Missing key pair                                                              | `new CredentialStoreJwt({ algorithm: 'RS256', privateKey })` (no `publicKey`)                                                          |
| Dead row on `persist` (Redis adapter — throws plain `Error`, not `AuthError`) | `store.persist({ ..., expiresAt: now - 1 })`                                                                                           |
| `tokens.hashAtRest` / `tokens.generate` on a store without `persistAs`        | `new AuthCredential({ store: jwtStore, tokens: { hashAtRest: true } })`                                                                |
| Credential with restricting metadata, no metadata column                      | `issue(...)` / `refresh(...)` on `CredentialStoreAtscriptDb` — see [Stores](./stores#metadata-column-options-and-the-fail-closed-rule) |

**`details`**

None. `INVALID_CONFIG` is always constructed with a human-readable message and no third `details` argument (e.g. `new AuthError('INVALID_CONFIG', 'accessTtl must be > 0 (got 0)')`). Read the option / reason out of `error.message`.

**HTTP mapping**

```
500 Internal Server Error
```

These errors should never surface to a user — they're caught by `npm test` before deploy. If one _does_ reach production, log loudly and page on-call. The fix is always a code change (or, for the metadata column, a schema change).

## Where errors are vs. aren't thrown

| API                          | Throws                                                                                                              | Returns `null`           |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `validate(token)`            | Never (except programmer errors)                                                                                    | Every failure mode       |
| `issue(userId, ...)`         | `MAX_CONCURRENT_REACHED`, `INVALID_CONFIG`                                                                          | —                        |
| `refresh(token)`             | `INVALID_TOKEN`, `REFRESH_REUSE_DETECTED`, `STATELESS_OPERATION_UNSUPPORTED`, `INVALID_CONFIG` (no metadata column) | —                        |
| `revoke(token)`              | `STATELESS_OPERATION_UNSUPPORTED`                                                                                   | —                        |
| `revokeAllForUser(id)`       | Never                                                                                                               | —                        |
| `listForUser(id)`            | Never                                                                                                               | Empty array on stateless |
| `store.persist(state)`       | Plain `Error` (Redis adapter, dead state — not an `AuthError`)                                                      | —                        |
| `store.retrieve(token)`      | Never                                                                                                               | Every failure mode       |
| `store.consume(token)`       | `STATELESS_OPERATION_UNSUPPORTED`                                                                                   | If no state              |
| `store.update(token, state)` | `STATELESS_OPERATION_UNSUPPORTED`, `INVALID_CONFIG`                                                                 | —                        |

The dividing line: **validation paths return `null`** (hot path, can't afford exception overhead), **mutation paths throw**.

## Idiomatic handling

A single catch at the framework boundary covers everything:

```ts
function toHttp(e: unknown): { status: number; body: object } {
  if (!(e instanceof AuthError)) return { status: 500, body: { error: "server_error" } };
  switch (e.type) {
    case "INVALID_TOKEN":
    case "REFRESH_REUSE_DETECTED":
      return { status: 401, body: { error: "invalid_token", type: e.type } };
    case "MAX_CONCURRENT_REACHED":
      return { status: 409, body: { error: "max_concurrent", ...e.details } };
    case "STATELESS_OPERATION_UNSUPPORTED":
    case "INVALID_CONFIG":
      // server-side bugs — log and 500
      logger.error({ err: e }, "auth misconfiguration");
      return { status: 500, body: { error: "server_error" } };
    default:
      return { status: 500, body: { error: "server_error" } };
  }
}
```

`@aooth/auth-moost` does this for you — see [Moost — AuthGuard & useAuth](../moost/auth-guard).

## See also

- [Credentials & Sessions](./credentials) — which methods throw which errors.
- [Refresh](./refresh) — the rotation modes that fire `REFRESH_REUSE_DETECTED`.
- [Stores](./stores) — `STATELESS_OPERATION_UNSUPPORTED` and how denylists fix it.
- Source: [packages/auth/src/errors.ts](https://github.com/moostjs/aoothjs/blob/main/packages/auth/src/errors.ts).
