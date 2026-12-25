---
description: The two cookies of a session and their flags, stay signed in, tokens in the body for mobile apps and scripts, and protection against requests from other sites.
---

# Cookies and CSRF

After a sign-in, a browser holds two cookies. You set nothing up for that: the guard reads them, the flows and `/auth/refresh` write them, and `/auth/logout` clears them.

| Cookie          | Holds             | Sent to                | Flags                                |
| --------------- | ----------------- | ---------------------- | ------------------------------------ |
| `aooth_session` | the access token  | every path             | `HttpOnly`, `Secure`, `SameSite=Lax` |
| `aooth_refresh` | the refresh token | only the refresh route | the same                             |

`HttpOnly` keeps scripts in the page away from the tokens. Both cookies are gone when the browser closes. To change them, pass options to the guard. All are in the [reference](./config#authoptions):

```ts
authGuardInterceptor({ cookie: { sameSite: "strict" } });
```

The refresh cookie takes `secure`, `sameSite`, `httpOnly` and `domain` from `cookie`, unless you set them in `refreshCookie`.

## Stay signed in {#stay-signed-in}

Make the refresh cookie persistent. The access cookie can stay as it is: when it is missing, [the client gets a new one](/auth/client).

```ts
authGuardInterceptor({ refreshCookie: { persistent: true } });
```

The cookie then lives as long as the refresh token in it, and gets a new date with each refresh. How long that is, you say where you create `AuthCredential`:

```ts
new AuthCredential({
  store,
  refresh: { ttl: 90 * 24 * 60 * 60_000 }, // 90 days without a visit
});
```

Apps on the home screen of a phone need [a longer grace window](/auth/refresh#the-grace-window-and-concurrency).

`cookie.persistent` does not count for the refresh cookie. Set it on the one that you mean.

## On your laptop

`Secure` cookies need HTTPS. Browsers make an exception for `http://localhost`, but not all of them. If the sign-in succeeds and the next request is a `401`, switch the flag off, with a variable that exists only on your machine:

```ts
authGuardInterceptor({ cookie: { secure: process.env.INSECURE_COOKIES !== "1" } });
```

## The path of the refresh cookie {#refresh-path}

The browser sends `aooth_refresh` only to the refresh route, `/auth/refresh`. Aooth finds this path at the start, also with a prefix such as `/api/auth/refresh`. When `AuthController` is mounted twice, it cannot know which one you mean and logs a warning. Then set `refreshCookie.path`.

Do not widen the path to `/`. The refresh token is the valuable one, and would travel with every request. `/auth/logout` does not need the cookie: it ends the whole session on the server. This works for sessions in memory, Redis or a database; for JWT read [Choose a Store](/auth/stores).

A refresh cookie that is refused clears both cookies.

## Tokens in the body, for apps and scripts {#tokens-in-the-body}

A mobile app or a script has no cookie jar. It sends `Authorization: Bearer <access token>`, which every guarded route accepts. How it gets the tokens:

| Your server is for | Option                     | Result                                                                       |
| ------------------ | -------------------------- | ---------------------------------------------------------------------------- |
| browsers only      | none                       | tokens only in cookies                                                       |
| apps only          | `enableCookie: false`      | no cookies. Sign-in and refresh answer with `accessToken` and `refreshToken` |
| both               | `exposeTokensInBody: true` | cookies, and the tokens in the body as well                                  |

::: warning `exposeTokensInBody` gives the tokens to scripts in the page
With it, a malicious script on your page can call `/auth/refresh` and read a refresh token. For both kinds of clients, prefer [sign-in for other apps](./authorization-server): the app gets its own tokens, and the browser keeps its cookies.
:::

A client that sends its refresh token in the body of `POST /auth/refresh`, as `{ "refreshToken": "…" }`, gets the new pair in the body, whatever the options say.

If a request has both, the `Authorization` header counts, not the cookie. `enableBearer: false` switches the header off.

## Requests from other sites (CSRF) {#csrf}

A page of somebody else can make the browser of your user send a request to your server. What stops it by default is `SameSite=Lax`: the cookies are not sent with a `POST`, `PUT`, `PATCH` or `DELETE` from another site.

Two gaps remain:

- **Other subdomains are the same site.** A page on `blog.shop.example` can send a form to `shop.example`, with the cookies.
- **`GET` requests by a link do carry the cookies.** So a `GET` route must never change anything.

If you do not control every subdomain, or set `sameSite: "none"`, also [check where a request comes from](https://moost.org/moost/interceptors#refuse-an-event). Browsers name the sender in the `Origin` header, and a page cannot change it:

```ts
// src/own-origin.ts
import { HttpError } from "@moostjs/event-http";
import { useHeaders, useRequest } from "@wooksjs/event-http";
import { defineBeforeInterceptor, TInterceptorPriority } from "moost";

const ownOrigins = new Set(["https://shop.example"]);
// Routes that other sites may call. They do not use the cookies
const openPaths = new Set(["/auth/token", "/auth/register", "/auth/oauth/apple/callback"]);

export const ownOriginOnly = defineBeforeInterceptor(() => {
  const { method = "GET", url = "" } = useRequest();
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return;
  if (openPaths.has(url.split("?")[0])) return;
  const { origin } = useHeaders();
  if (origin !== undefined && !ownOrigins.has(origin)) {
    throw new HttpError(403, "This request came from another site");
  }
}, TInterceptorPriority.BEFORE_GUARD);
```

```ts
app.applyGlobalInterceptors(
  ownOriginOnly,
  ...rateLimitInterceptors(),
  authGuardInterceptor(),
  arbacAuthorizeInterceptor,
);
```

A request without `Origin` passes, because it does not come from a page in a browser: apps and scripts send none. Remove the paths in `openPaths` that you do not use. The first two belong to the [sign-in for other apps](./authorization-server), the third to Apple.

A WebSocket starts with a `GET`, which this check lets through. Compare the `Origin` [in the upgrade route](./auth-guard#websocket).

A client that sends only the `Authorization` header is not affected by CSRF.

## Next steps

- [Refresh in the Browser](/auth/client)
- [Sign-Out, Refresh and Status](./controllers)
- [Options](./config)
