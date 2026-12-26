---
description: Every route asks for a sign-in unless you open it - read the user in a handler, know the 401 answers, accept only bearer tokens on one route, and protect a WebSocket.
---

# Require a Signed-In User

Install the guard once, for the whole app. From then on every route needs a sign-in, also one that you add tomorrow:

```ts
import { authGuardInterceptor } from "@aooth/auth-moost";

app.applyGlobalInterceptors(authGuardInterceptor());
```

[Wire the App](./setup) shows where this line stands. Open what everybody may see with `@Public()`:

```ts
// src/shop.controller.ts
import { Public, useAuth, UserId } from "@aooth/auth-moost";
import { Get } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("shop")
export class ShopController {
  @Get("me")
  me(@UserId() userId: string) {
    return { userId };
  }

  @Get("hours")
  @Public()
  hours() {
    return { open: "9:00", close: "18:00" };
  }

  @Get("greeting")
  @Public()
  greeting() {
    return useAuth().isAuthenticated() ? "Welcome back" : "Hello";
  }
}
```

- `@UserId()` gives the id of the signed-in user.
- `@Public()` works on a method and on a class. It also switches off the [permission check](./arbac-authorize) of the route. The guard still looks for a token there, so `greeting()` knows who is signed in.

::: warning Signed in is not the same as allowed
The guard answers "who is it?". What the user may do is up to the [permissions](./arbac-authorize), or to your own code. In an app with permissions, `me()` needs one too, else it is a `403`.
:::

## Where the token comes from

The guard takes the token from `Authorization: Bearer …`, else from the cookie `aooth_session`. [Cookies and CSRF](./cookies) explains the flags, and [Options](./config#authoptions) lists all settings.

| The request has                                                     | Protected route                | Public route        |
| ------------------------------------------------------------------- | ------------------------------ | ------------------- |
| no token                                                            | `401 AOOTH_AUTH_REQUIRED`      | nobody is signed in |
| a token that is wrong, has expired or was ended                     | `401 AOOTH_CREDENTIAL_INVALID` | nobody is signed in |
| a wrong bearer token and a good cookie                              | `401 AOOTH_CREDENTIAL_INVALID` | nobody is signed in |
| another scheme, such as `Authorization: Basic …`, and a good cookie | the cookie counts              | the cookie counts   |
| a token, while the session store is down                            | `500`                          | `500`               |

### When the body comes in late {#slow-body}

A client can send its body slowly, for minutes. When the body is in, the guard looks at the session again, and the [permission check](./arbac-authorize) reads the roles again, before your handler or the table gets the data. So a right that was taken away meanwhile is gone. Read [scopes](./check-in-code#scopes) inside the handler: a parameter of the handler that reads them runs before the body is in.

::: warning Uploads that you read as a stream
With `@BodyStream()`, `@FormParts()`, [`@UploadedFile()`](https://moost.org/webapp/uploads) or a [proxy](https://moost.org/webapp/proxy), your code works while the body still arrives, so nobody asks again. If that matters, ask before you keep the result:

```ts
import { AuthCredential } from "@aooth/auth";
import { useAuth } from "@aooth/auth-moost";
import { useArbac } from "@aooth/arbac-moost";
import { HttpError } from "@moostjs/event-http";

export async function checkAgain(auth: AuthCredential) {
  const session = await auth.validate(useAuth().extractToken() ?? "");
  if (!session) throw new HttpError(401);
  const arbac = useArbac();
  arbac.refresh(); // read the roles again
  await arbac.evaluateOrThrow(); // the permission of this route
}
```
:::

### Unknown addresses and refresh tokens

An address that no route has is a `401` too for somebody who is not signed in, not a `404`.

A refresh token opens nothing. The guard never refreshes a session by itself: the client does that, in the browser with [`createAuthedFetch()`](/auth/client).

## The user and the session in a handler {#useauth}

`useAuth()` works in every handler, interceptor and flow step of a request:

| Call                                                           | Gives                                                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `isAuthenticated()`                                            | `true` or `false`                                                                                             |
| `getUserId()`                                                  | the id, or a `401 AOOTH_NOT_AUTHENTICATED`                                                                    |
| `getAuthContext()`                                             | `userId`, `kind`, `sessionId`, `expiresAt` and [your own fields](/auth/credentials) of the session, or `null` |
| `getSessionId()`                                               | the session of this request, to mark "this device"                                                            |
| `listSessions()`, `revokeSession(id)`, `revokeOtherSessions()` | the [sessions of this user](./sessions#your-own-routes)                                                       |

On a public route, call `isAuthenticated()` before the last three: without a token they are a `500`. If no guard is installed at all, `getAuthContext()` is `null` and `options` is a `500`. The [API](/api/auth-moost#useauth) has the rest, for example how to write the cookies yourself.

In a step of a [flow](./workflows), this is the user of the request that is running now, not of the one that started the flow.

## Only the person, not a script {#kinds}

Personal access tokens, command line tools and other apps pass the guard too. Before something that only the person may do, check the kind:

```ts
import { useAuth } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";

export function requirePerson(): string {
  const session = useAuth().getAuthContext();
  if (session?.kind !== "session") throw new HttpError(403, "Sign in to do this");
  return session.userId;
}
```

[Kinds of tokens](/auth/api-tokens#kinds-of-tokens) says what each may do on the routes of Aooth.

## Other options for one route {#authguarded}

`@AuthGuarded(options)` changes the guard for a method or a class. What you leave out stays as in the global guard, field by field. This route is for scripts and does not accept the cookie, so no page of another site can call it for your user:

```ts
import { AuthGuarded, UserId } from "@aooth/auth-moost";
import { Post } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("import")
export class ImportController {
  @Post("orders")
  @AuthGuarded({ enableCookie: false })
  importOrders(@UserId() userId: string) {
    return { importedBy: userId };
  }
}
```

::: warning A cookie name of its own protects nothing
`@AuthGuarded({ cookie: { name: "admin_session" } })` reads another cookie, but accepts any valid token of your app in it, and the sign-in of Aooth never sets it. To keep people out of an admin area, use [permissions](./arbac-authorize).
:::

In an app without a global guard, `@AuthGuarded()` installs it for one class or method. Everything else is then open, and the routes of [`AuthController`](./controllers) need it too.

## WebSockets and other events {#websocket}

The guard checks HTTP requests, and the calls of [tools for AI assistants](./mcp-tools). A WebSocket starts as one, so the guard protects the route with [`@Upgrade()`](https://moost.org/wsapp/integration): without a session the connection is refused with a `401`. After that nobody asks again.

```ts
// src/chat.ts
import { AuthCredential } from "@aooth/auth";
import { useAuth } from "@aooth/auth-moost";
import { Upgrade } from "@moostjs/event-http";
import { Message, WooksWs, WsError } from "@moostjs/event-ws";
import { useHeaders } from "@wooksjs/event-http";
import { Controller } from "moost";

@Controller("chat")
export class ChatController {
  constructor(
    private ws: WooksWs,
    private auth: AuthCredential,
  ) {}

  @Upgrade("")
  connect() {
    const { origin } = useHeaders();
    if (origin !== "https://shop.example") throw new WsError(403, "Unknown origin");
    return this.ws.upgrade();
  }

  @Message("say", "room")
  async say() {
    const session = await this.auth.validate(useAuth().extractToken() ?? "");
    if (!session) throw new WsError(401, "Sign in again");
    return { from: session.userId };
  }
}
```

- `useAuth()` in a message gives the user who **opened** the connection, also hours after the sign-out. The call of `validate()` finds that out. It also refuses once the access token has expired: the client then refreshes and connects again.
- Check `Origin`. Any page may open a WebSocket to your server, and the browser may send the cookie with it.
- With `@Public()` on the upgrade route, everybody can send messages.

More, such as closing the open connections of a user, is in [Authentication of WebSockets](https://moost.org/wsapp/auth). A command of a command line app has no guard either.

## Next steps

- [Protect Routes](./arbac-authorize) with permissions
- [Sign-Out, Refresh and Status](./controllers)
- [Limit Requests](./rate-limit)
