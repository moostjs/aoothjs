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

Do not widen the path to `/` yourself. The refresh token is the valuable one, and would travel with every request. Only [names with a prefix](#host-cookies) need that. `/auth/logout` does not need the cookie: it ends the whole session on the server. This works for sessions in memory, Redis or a database; for JWT read [Choose a Store](/auth/stores).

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

## A cookie planted by another subdomain {#host-cookies}

Your shop runs on `shop.example.com`, and other people run pages on `demo.example.com`. Such a page can set a cookie `aooth_session` for all of `example.com`, with the token of its own account. Your visitor then works in a stranger's account and does not notice: a card or an address saved there belongs to the stranger. The server cannot see the difference. If two cookies with one name arrive, it takes one of them.

A browser protects names that begin with `__Host-`. It keeps such a cookie only when it comes from the host itself, over HTTPS, for the path `/` and without a `domain`. If you do not control every subdomain, switch the names on:

```ts
authGuardInterceptor({ hostCookies: true });
```

The cookies are now `__Host-aooth_session` and `__Host-aooth_refresh`. The short cookies of a sign-in with a provider, for another app or with a link get the prefix too. The cookies that [remember a device](./devices) stay as they are: they sign nobody in. And the [token of a flow](./flow-tokens) is not read from a plain cookie, or a stranger could plant the token of their own half-finished sign-in.

- **It protects the cookies, not your forms.** A page on `demo.example.com` can still send a form that signs your visitor in to its own account. So also [check where a request comes from](#csrf).
- **The session belongs to one host.** If several hosts share it with `cookie.domain`, you cannot use the prefix.
- **The refresh cookie goes with every request**, because the path must be `/`. Keep the header `Cookie` out of your logs.
- **It needs HTTPS**, as `Secure` does. Where you set `secure: false`, leave `hostCookies` off. The server does not start with both.
- **Your own code** takes the name of the cookie from `useAuth().options.cookie.name`. A route with [a cookie of its own](./auth-guard) reads the name with the prefix too: write it under `useAuth().cookieName("office_session")`.
- **A trigger that writes the token of a flow into a cookie** needs the prefix in its [`token` option](./trigger): `{ read: ["cookie"], write: "cookie", name: "__Host-wfs", secure: true }`.

### Switch an app that has visitors {#host-cookies-switch}

With `true` alone, everybody has to sign in again. Name a time until which the old cookies count:

```ts
authGuardInterceptor({
  // Your options stay as they are, also a `domain`
  cookie: { domain: "example.com" },
  hostCookies: { acceptOldUntil: "2030-03-01" },
});
```

A visitor who opens a guarded route with an old cookie gets the new one in the same answer, and the old one is deleted. Nobody has to sign in again. A [public route](./auth-guard) knows the visitor by the old cookie and leaves it as it is.

1. **Choose the time.** Until then, a planted cookie still works on a visitor who has none of the new cookies, so also after signing out. The session it starts gets the new names too and may last longer than your date. So keep the time short: two weeks are enough for most apps. Whoever does not come back in this time signs in again.
2. **Switch all servers together.** A server without the option does not know the new cookies and answers 401.
3. **After it**, the old cookies are not read any more. Sign-in and sign-out still delete them.
4. **Later**, remove `domain` and set `hostCookies: true`.

A date without a time means midnight UTC, at the start of that day.

## Requests from other sites (CSRF) {#csrf}

A page of somebody else can make the browser of your user send a request to your server. What stops it by default is `SameSite=Lax`: the cookies are not sent with a `POST`, `PUT`, `PATCH` or `DELETE` from another site.

Two gaps remain:

- **Other subdomains are the same site.** A page on `blog.shop.example` can send a form to `shop.example`, with the cookies. It can also [plant a cookie of its own](#host-cookies).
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
