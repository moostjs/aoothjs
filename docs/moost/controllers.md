---
description: The routes of AuthController - sign out, renew a session and ask who is signed in - with their requests, answers and status codes.
---

# Sign-Out, Refresh and Status

`AuthController` brings the routes that every app with a sign-in needs. Register it next to your flows:

```ts
import { AuthController } from "@aooth/auth-moost";

app.registerControllers(AuthController, SignIn);
```

| Route                                              | What it does                                                                  | Good answer            |
| -------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------- |
| `POST /auth/logout`                                | ends this session                                                             | `201 { "ok": true }`   |
| `POST /auth/refresh`                               | gives a new pair of tokens                                                    | `201`, and new cookies |
| `GET /auth/status`                                 | tells who is signed in                                                        | `200` with the session |
| `POST /auth/trigger`                               | starts and continues the [flows](./workflows#over-http), the sign-in too      | `201`                  |
| `POST /auth/change-password`, `POST /auth/add-mfa` | the flows [Change Password](./change-password) and [Manage MFA](./manage-mfa) | `201`                  |

All of them but the last row are public: they look for the token themselves. The last row needs a sign-in and a [permission](./arbac-authorize#bundled-routes).

For a prefix, give the whole path: `["api/auth", AuthController]`. The cookies [follow it](./cookies#refresh-path).

## Sign out {#post-auth-logout}

In the browser, send the request with the [`api` function](/auth/client) of your app:

```ts
import { api } from "./api";

export async function signOut() {
  await api("/auth/logout", { method: "POST" });
  location.assign("/login");
}
```

With a plain `fetch`, somebody who comes back after an hour gets a `401`: the access token has expired, and the browser does not send the refresh cookie to this route. `api` refreshes first, so the session really ends.

- The route ends the whole session on this device: access token, refresh token and all their successors. Other devices stay signed in.
- It deletes both cookies.
- An app without cookies sends its access token as usual. Its refresh token does not have to be in the request.
- When the access token has expired, send `{ "refreshToken": "…" }`. That ends the whole session too, and does not touch the cookies.
- Without any token the answer is `401 AOOTH_NOT_AUTHENTICATED`.

::: warning With JWT a sign-out is not the end
The answer is `{ "ok": true }` too, but a copy of the refresh token goes on working, and without a denylist the access token as well. Read [What ends when](/auth/stores#what-ends-when) before you choose JWT.
:::

To end other sessions, see [Active Sessions Page](./sessions).

## Renew a session {#post-auth-refresh}

A browser needs no code for it: [`createAuthedFetch()`](/auth/client) calls the route after a `401`. Another client sends its refresh token in the body:

```http
POST /auth/refresh
{ "refreshToken": "7f7b7ede-…" }
```

```json
{
  "userId": "9bc54b8b-…",
  "accessExpiresAt": 1798175167991,
  "refreshExpiresAt": 1798180567991,
  "accessToken": "08c1a502-…",
  "refreshToken": "5d02c0ab-…"
}
```

Store both new tokens. Whoever sends the token in the body gets the new ones in the body. A request with the cookie gets new cookies, and no tokens [unless you ask for that](./cookies#tokens-in-the-body).

| Answer                      | When                                                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401 MISSING_REFRESH_TOKEN` | neither body nor cookie has one                                                                                                                       |
| `401 INVALID_REFRESH_TOKEN` | the token is unknown, has expired or was ended; the account was deactivated or deleted; or the token belongs to [another app](./authorization-server) |
| `429 RATE_LIMITED`          | too many requests, see [the limits](./rate-limit-bundled)                                                                                             |

- After a `401` the user must sign in again. If the refused token came from the cookie, both cookies are deleted.
- A **locked** account still refreshes. Anybody can lock Ana with ten wrong passwords, and must not sign her out with it.
- JWT needs a [denylist](/auth/tokens#revocation) to refresh. Without one every refresh is this `401`.
- The account is checked only when `UserService` is in the [provide registry](./setup).

## Who is signed in {#get-auth-status}

`GET /auth/status` answers with the session, or `401 AOOTH_NOT_AUTHENTICATED`:

```json
{
  "userId": "9bc54b8b-…",
  "method": "token",
  "kind": "session",
  "credentialId": "a089c315…",
  "sessionId": "01a2ab8e-…",
  "expiresAt": 1798175167989
}
```

[Start the app](/auth/client#start-the-app) with it. It also shows **every field that you gave to the session yourself**, so put nothing secret there.

The name or the roles of the user are not in it. Write a route for them, as `me()` in [Require a Signed-In User](./auth-guard).

## Change the routes

- <span id="trigger-override-semantics"></span>[Change the Bundled Routes](./extend-routes): allow more flows, refuse a request, what an override keeps
- <span id="get-auth-invite-post-redemption"></span>[Accept an Invite](./invite-accept): `GET /auth/invite/post-redemption` tells what happened to an invite link that was used already
- [API of `AuthController`](/api/auth-moost#authcontroller): all bodies and types

## Next steps

- [Require a Signed-In User](./auth-guard)
- [Cookies and CSRF](./cookies)
- [Limits of the Auth Routes](./rate-limit-bundled)
