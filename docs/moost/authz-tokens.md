---
description: The tables behind the sign-in for other apps, what /auth/token answers, refresh tokens for connectors, and the errors of both routes.
---

# Stores and Refresh Tokens

This page is about `GET /auth/authorize` and `POST /auth/token`: where they keep their data, what they answer, and how long it is valid.

## Keep the data in your database {#stores}

With several instances, or when a restart must not break a sign-in under way, use tables:

| Model, from `@aooth/auth/atscript-db/…`                 | Table                          | Holds                                                 | For        |
| ------------------------------------------------------- | ------------------------------ | ----------------------------------------------------- | ---------- |
| `AoothPendingAuthorization`, `pending-authorization.as` | `aooth_pending_authorizations` | sign-ins under way                                    | 15 minutes |
| `AoothAuthCode`, `auth-code.as`                         | `aooth_auth_codes`             | codes                                                 | 60 seconds |
| `AoothDynamicClient`, `dynamic-client.as`               | `aooth_dynamic_clients`        | [apps that registered themselves](./authz-connectors) | for good   |

```ts
// src/db.ts
import { AoothAuthCode } from "@aooth/auth/atscript-db/auth-code.as";
import { AoothDynamicClient } from "@aooth/auth/atscript-db/dynamic-client.as";
import { AoothPendingAuthorization } from "@aooth/auth/atscript-db/pending-authorization.as";
import { syncSchema } from "@atscript/db/sync";
import { createAdapter } from "@atscript/db-sqlite";
import { Session } from "./session.as";
import { Order, User } from "./shop.as";

export const db = createAdapter("./shop.db");

// All your models, in one call
await syncSchema(db, [
  User,
  Order,
  Session,
  AoothPendingAuthorization,
  AoothAuthCode,
  AoothDynamicClient,
]);
```

::: danger Never call `syncSchema()` with these three alone
It [deletes every table](https://db.atscript.dev/sync/) that it made before and that is missing in the list, with all rows: your users, for example.
:::

Then replace the two memory stores of the [common set-up](./authorization-server#set-up):

```ts
import {
  AuthCodeStoreAtscriptDb,
  PendingAuthorizationStoreAtscriptDb,
} from "@aooth/auth/atscript-db";
import { AoothAuthCode } from "@aooth/auth/atscript-db/auth-code.as";
import { AoothPendingAuthorization } from "@aooth/auth/atscript-db/pending-authorization.as";
import { db } from "./db";

const pending = new PendingAuthorizationStoreAtscriptDb({
  table: db.getTable(AoothPendingAuthorization),
});
const codes = new AuthCodeStoreAtscriptDb({ table: db.getTable(AoothAuthCode) });
```

- `ttlMs` changes the lifetime of each: `{ table, ttlMs: 5 * 60_000 }`.
- Both delete expired rows by themselves, a few with every hundredth write. You need no job for them. Expired tokens stay in the table of the [sessions](/auth/store-database#delete-expired-rows).
- In a store of your own, `consume(code)` must give the code to one caller only, also when two ask at the same moment. It must return the whole `tokenPolicy` that `mint()` got: without its field `reservation`, `/auth/token` answers `500`. Keep its lifetime at 10 minutes or less.

## Get the tokens {#token}

The app sends the code with its PKCE secret, as a form or as JSON:

```http
POST /auth/token
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&code=050777bf-…&code_verifier=dBjftJeZ…&client_id=d20c8870-…
```

```json
{
  "token_type": "Bearer",
  "access_token": "95025b25-…",
  "expires_in": 3599,
  "refresh_token": "a4b3a3d7-…",
  "scope": "orders:read",
  "userId": "1bec256d-…"
}
```

| Field                                  | When it is there                                                                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `access_token`, `expires_in` (seconds) | always, but for a [service](./authz-service-sso) only with `accessToken: true`                            |
| `refresh_token`                        | when the policy has `refresh`, and the app has a `client_id`                                              |
| `id_token`                             | for a service that asked for `openid`                                                                     |
| `scope`                                | what was granted; not there when that is nothing. [It limits nothing by itself](./authz-connector-access) |
| `userId`                               | always                                                                                                    |

- **What an app gets was fixed at `/auth/authorize`.** Nothing that it sends here can change it. A new policy counts for the next sign-in.
- **A code is used up at the first try,** also when the secret, the `code_verifier` or the `redirect_uri` was wrong. An app may leave `redirect_uri` out here.
- **A code that comes twice, with the right `code_verifier`, ends the connection.** Somebody may have copied both from the app. Who has only the code can end nothing. An app that never got the first answer sends the user to sign in again. With JWT, encrypted tokens, or a store of your own without `persistAs()`, the second try is refused, and the connection goes on.
- **PKCE with `S256` is required** for every app.
- **A code ends with the connections of the user.** `auth.revokeAllForUser(id)`, `auth.revokeOtherSessions()`, a new password in the [flows](./workflows) or a disconnected provider account make every code void that is not redeemed yet: `invalid_grant`. You need no code for it. With JWT and encrypted tokens it holds [on this instance only](/auth/stores#what-ends-when).
- The account is checked: a user who was deactivated, deleted or [locked by you](/user/lockout#lock-by-hand) since the click gets `invalid_grant`. A lock after wrong passwords does not count here, because a stranger can cause it. In a subclass of `AuthorizeController` with a constructor of its own, pass `users` on to `super()`, or this check is gone. Better have no constructor.

## Refresh tokens for apps {#refresh-token-grant}

Turn them on in the `tokenPolicy` of a [connector](./authz-connectors#policy) or a service:

```ts
tokenPolicy: {
  kind: "mcp-session",
  ttl: 60 * 60_000, // access token: an hour
  refresh: { ttl: 60 * 24 * 60 * 60_000, graceMs: 60_000 }, // the whole connection: 60 days
}
```

| Option            | Default                                        | Meaning                                                                                                                                      |
| ----------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh.ttl`     | 30 days                                        | after that the user has to agree again. A refresh never moves this end, and no access token lives longer                                     |
| `refresh.graceMs` | that of your `AuthCredential`, else 30 seconds | how long the last refresh token gets the same pair once more. An app whose answer got lost during a restart then goes on. `0`: strictly once |

The app sends `grant_type=refresh_token`, `refresh_token`, `client_id`, and its secret if it has one. It gets a new access token **and** a new refresh token.

- **An old refresh token that comes back after the grace time ends the connection.** Somebody may have copied it. Both tokens stop working, and the user has to sign in again.
- **It works only for the app that got it.** `/auth/refresh`, the route of your own app, refuses it, and `/auth/token` refuses the refresh token of a browser session.
- **The rights never grow:** kind, scope, your own fields and the lifetime stay as they were.
- **A deactivated user** gets no new tokens. A locked one does, because a stranger can cause a lock with wrong passwords.
- A command line tool has no `client_id`, so it never gets a refresh token.

With refresh tokens, keep the `ttl` of the access token short: it is the time that a stolen one works.

## Errors {#errors}

Until the policy has accepted the app and its address, `/auth/authorize` answers `400` with a short text, and does not say what was wrong. After that, errors go back to the app, in the address, with `state` and [`iss`](./authz-discovery#iss):

| `error`                     | When                                                         |
| --------------------------- | ------------------------------------------------------------ |
| `invalid_request`           | no `response_type`, or no PKCE with `S256`                   |
| `unsupported_response_type` | a `response_type` other than `code`                          |
| `invalid_target`            | `resource` is [not yours](#resource), missing, or came twice |
| `access_denied`             | the user clicked "Deny"                                      |

`/auth/token` answers `{ "error": "…" }`, as OAuth wants it, without the [codes](./error-codes) of your other routes:

| Status | `error`                  | When                                                                                                                                                                                              |
| ------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | `invalid_grant`          | the code or the refresh token is unknown, used, expired, ended or of another app; a wrong `code_verifier`; a `redirect_uri` that is not the one from `/auth/authorize`; the account is not active |
| `401`  | `invalid_client`         | unknown app, wrong secret, another app's code, no `client_id`, or one for the code of a command line tool                                                                                         |
| `400`  | `invalid_request`        | a field is missing or is no text, or there is nothing to give                                                                                                                                     |
| `400`  | `unsupported_grant_type` | another `grant_type`                                                                                                                                                                              |
| `400`  | `invalid_target`         | `resource` is [not yours](#resource), or not the one from `/auth/authorize`                                                                                                                       |
| `500`  | `server_error`           | an ID token is due, and there is no signer; or your store of codes lost `reservation`                                                                                                             |

An app throws its tokens away on `invalid_grant` and `invalid_client`. So a database that is down is never one of them, but a `500`: the app can try again. The [rate limit](./rate-limit-bundled) answers `429 RATE_LIMITED`.

## The parameter `resource` {#resource}

Connectors name the MCP server that they want a token for. **Aooth gives a token only for a server of yours.** Else a stranger could set up an MCP server that names your app as its sign-in: the user sees your real consent screen, and the connector then hands your token to the stranger.

| `resource`                                                             | Answer                                |
| ---------------------------------------------------------------------- | ------------------------------------- |
| missing or empty, from a connector                                     | `invalid_target` at `/auth/authorize` |
| missing or empty, from a command line tool or a service of yours       | a token                               |
| the origin of your `getIssuer()`, with any path                        | a token                               |
| an address from `ownResources()`, or below it                          | a token                               |
| any other server, another port, `http` instead of `https`              | `invalid_target`                      |
| twice, longer than 2,000 characters, or not a plain address (below)    | `invalid_target`                      |
| at `/auth/token`, for a code: not the text from `/auth/authorize`      | `invalid_target`                      |
| any, while the server knows neither `getIssuer()` nor `ownResources()` | `invalid_target`                      |

A connector is an app that has registered itself, or that a [document](./authz-connectors#documents) describes. It must name the server, because a stranger's server can hide its address from the connector. To let in old connectors that never send `resource`, set [`requireResource: false`](./authz-connectors#policy).

This stops a server that only hides its address. Against one that also gives the connector a changed address of your sign-in, no server can help: the connector has to compare [`iss`](./authz-discovery#iss).

The other rules are the same at `/auth/authorize` and for both grants of `/auth/token`. But at `/auth/token`, a missing `resource` is no error. A refused refresh does not use up the refresh token. A plain address has no user name, no `#`, no backslash or space, only ASCII, and no `//`, `..`, `%2F`, `%5C` or `%2E` in its path: other programs could read those as another server. Your server logs each refused address, with the method to override.

### Your API has another address {#own-resources}

Your sign-in is at `https://auth.shop.example`, and the MCP server at `https://api.shop.example/mcp`? Then say so in your [controller](./authz-connectors#set-it-up):

```ts
protected override ownResources() {
  return [...super.ownResources(), "https://api.shop.example"];
}
```

An address covers itself and all that is below it. `https://apps.example/shop` covers `/shop/mcp`, and not `/shop-two`. The list replaces the default. So if other people's apps run on the same origin as yours, leave `super` out, and return only your own path.

### What it does not do

The token is not limited to the server in `resource`. If several of your servers share one table of sessions, a token works on all of them: check its [kind and scope](./authz-connector-access).

## Next steps

- [MCP Connectors](./authz-connectors)
- [Protect Stored Tokens](/auth/store-security)
- [Limits of the Auth Routes](./rate-limit-bundled)
