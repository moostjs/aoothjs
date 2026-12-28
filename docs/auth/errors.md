---
description: Every error of @aooth/auth - its type, when it comes, what is in details, and the status to answer.
---

# Errors

When `@aooth/auth` refuses something, it throws an `AuthError`. Its `type` says why, `message` is for your log, and two types have `details`.

| `type`                                                               | When                                                                                                                   | `details`                           | Answer                    |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------- |
| `INVALID_TOKEN` {#invalid_token}                                     | `refresh()` with a token that is unknown, expired, ended, or no refresh token                                          | none                                | `401`, delete the cookies |
| `REFRESH_REUSE_DETECTED` {#refresh_reuse_detected}                   | An old refresh token [came back too late](./refresh#when-a-token-was-stolen). The session is over                      | `userId`, `sessionId?`, `rotatedAt` | `401`, delete the cookies |
| `MAX_CONCURRENT_REACHED` {#max_concurrent_reached}                   | `issue()` over the [limit of sessions](./session-limit), with `onLimit: "reject"`                                      | `userId`, `limit`, `active`         | `409`                     |
| `STATELESS_OPERATION_UNSUPPORTED` {#stateless_operation_unsupported} | `revoke()`, or a refresh that replaces the token, on JWT or encrypted tokens [without a denylist](./tokens#revocation) | none                                | `500`, and fix the set-up |
| `INVALID_CONFIG` {#invalid_config}                                   | A wrong option. See below                                                                                              | none                                | `500`, and fix the set-up |
| `TOKEN_EXPIRED`, `TOKEN_REVOKED`                                     | Never thrown. Treat them as `INVALID_TOKEN`                                                                            | none                                | `401`                     |

## In one place

```ts
import { AuthError } from "@aooth/auth";

export function toResponse(error: unknown) {
  if (error instanceof AuthError) {
    if (error.type === "INVALID_TOKEN" || error.type === "REFRESH_REUSE_DETECTED") {
      return { status: 401, body: { error: "Sign in again" } };
    }
    if (error.type === "MAX_CONCURRENT_REACHED") {
      return { status: 409, body: { error: "Too many devices", limit: error.details?.limit } };
    }
  }
  console.error(error);
  return { status: 500, body: { error: "Server error" } };
}
```

Tell the client no more than that. "Unknown token" and "stolen token" are for your log.

In a Moost app the refresh route of `@aooth/auth-moost` answers `401` by itself. The errors of accounts and passwords are of another class, `UserAuthError`: see [Users: Errors](/user/errors).

## What does not throw

`validate()` returns `null` for every token that is not good, and `listSessions()` an empty list where a store cannot list.

But every call, `validate()` too, **rejects with the error of the store** when the store or the denylist cannot be reached. That is not an `AuthError`. Answer `500` and not `401`, or a short failure of Redis signs everybody out.

## `INVALID_CONFIG`

When your app starts:

- `accessTtl`, `refresh.ttl` or `validateCache.ttlMs` is not above 0, or `rotationGraceMs` is below 0. `NaN`, from a missing variable, counts as wrong too.
- The secret of a JWT or encrypted store is missing or empty, or one of the two keys is missing.
- [`hashAtRest`](./store-security) or `generate` with a store that cannot do it.
- [`metadataField`](./store-database#metadata-column-options-and-the-fail-closed-rule) is a column that the row already uses.
- [`deleteExpiredAfterMs`](./store-database#delete-expired-rows) is negative or no number.

Later, at the call:

- `issue()` with `ttl` and `expiresAt` together, with a `ttl` or `refresh.ttl` that is not above 0, with a `refresh.graceMs` below 0, or with `refresh: {}` when no lifetime is known.
- `issue()` on a database without a metadata column, for a token whose [kind or lifetime](./store-database#metadata-column-options-and-the-fail-closed-rule) would be lost.

## Plain errors

These are an `Error`, not an `AuthError`:

| Text                                                                              | When                                                                |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `CredentialStoreRedis.persist: refusing to persist an already-expired credential` | `issue()` with an `expiresAt` in the past, on Redis                 |
| `aooth: revocation did not converge after 8 passes …`                             | Refreshes kept coming in while sessions were ended. Repeat the call |
| `Invalid rate-limit rule …`, `Invalid rate-limit window …`                        | A [rule](./rate-limit#rules) with a mistake                         |
| `RateLimiter.peek: the rate-limit store does not implement get()`                 | `peek()` with a store of your own                                   |
| `getAoothCredentialMetadataSpec: multiple @aooth.auth.metadata fields declared …` | Two metadata columns in one model                                   |
