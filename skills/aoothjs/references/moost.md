# Guard, cookies and routes in a Moost app

`@aooth/auth-moost`. The file that wires it all: [getting-started.md](getting-started.md#wiring). Flows behind `/auth/trigger`: [workflows.md](workflows.md). Permissions: [arbac.md](arbac.md).

## Guard

`authGuardInterceptor(options?)`, once for the app: every HTTP route needs a sign-in, unless it has `@Public()`.

```ts
import { Public, useAuth, UserId } from "@aooth/auth-moost";
import { Get } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("shop")
export class ShopController {
  @Get("me")
  me(@UserId() userId: string) {
    return { userId };
  }

  @Get("greeting")
  @Public()
  greeting() {
    return useAuth().isAuthenticated() ? "Welcome back" : "Hello";
  }
}
```

- `@Public()` also switches off the permission check. A user who is signed in is still known.
- **Signed in is not allowed**: what the user may do is up to permissions or your code.
- The token comes from `Authorization: Bearer`, else from the cookie. A wrong bearer token is a `401` also with a good cookie. An unknown address is a `401` for somebody not signed in. A store that is down is a `500`.
- A slow body: when it is in, the session is checked and the roles are read again before the handler gets it (guard and `arbacAuthorizeInterceptor`). Not for streams (`@BodyStream()`, `@FormParts()`, `@UploadedFile()`, a proxy): there call `auth.validate(token)` (null = ended) and `useArbac().refresh()` + `evaluateOrThrow()` before you keep the result. Read scopes in the handler, not in a parameter.
- The guard never refreshes: the client does ([client.md](client.md)).
- **Only the person, not a script or another app**: `useAuth().getAuthContext()?.kind === "session"`, else `403`.
- `@AuthGuarded(options)` on a class or method: its options win there, what it leaves out comes from the global guard. `{ enableCookie: false }` makes a route for scripts only. A cookie name of its own protects nothing: the token of any user is accepted.

| `useAuth()`                                                                      | Gives                                                                                            |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `isAuthenticated()`, `getUserId()` (`401` for nobody)                            |                                                                                                  |
| `getAuthContext()`                                                               | `userId`, `kind`, `sessionId`, `expiresAt`, own fields, or `null`                                |
| `getSessionId()`, `listSessions()`, `revokeSession(id)`, `revokeOtherSessions()` | the sessions of this user. On a public route check `isAuthenticated()` first                     |
| `extractToken()`                                                                 | the raw token                                                                                    |
| `writeCookies(tokens)`, `clearCookies()`, `buildLoginResponse(userId, tokens)`   | for a route of your own that calls `auth.issue()`. It must do all [checks](auth.md#rules) itself |

Tools of AI assistants (`@McpTool()`): guarded like routes, see [authorization-server.md](authorization-server.md#tools-for-assistants).

WebSocket: the guard checks the route with `@Upgrade()`, and nobody after that. `useAuth()` in a message is who opened the connection, also after the sign-out: call `auth.validate(useAuth().extractToken() ?? "")` for what matters. Check `Origin` in the upgrade.

## Options of the guard

| Option                                                                 | Default                                                                                                             |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `cookie.name`, `.secure`, `.sameSite`, `.httpOnly`, `.path`, `.domain` | `"aooth_session"`, `true`, `"lax"`, `true`, `"/"`, not set                                                          |
| `refreshCookie.name`, `.path`                                          | `"aooth_refresh"`, the refresh route, found at the start (set it when `AuthController` is mounted twice; never `/`) |
| `refreshCookie.secure`, `.sameSite`, `.httpOnly`, `.domain`            | as in `cookie`                                                                                                      |
| `cookie.persistent`, `refreshCookie.persistent`                        | `false` each. "Stay signed in": `refreshCookie: { persistent: true }` and the `refresh.ttl` that you want           |
| `enableCookie`, `enableBearer`                                         | `true`                                                                                                              |
| `exposeTokensInBody`                                                   | `false`; `true` with `enableCookie: false`                                                                          |
| `hostCookies`                                                          | `false`. `true` or `{ acceptOldUntil: date }`: names with `__Host-`                                                 |

- For a mobile app or script the server answers with tokens only with `enableCookie: false` or `exposeTokensInBody: true`. The second one also gives them to scripts in the page: for both kinds of clients prefer the [authorization server](authorization-server.md).
- `secure: false` only for `http://localhost` in browsers that need it, by a variable that exists only there.
- **Subdomains of other people**: a page there can plant `aooth_session` with its own token, and your visitor works in a stranger's account. `hostCookies: true` prevents it (`__Host-aooth_session`, `__Host-aooth_refresh`, path `/`, no `domain`; the short cookies of a sign-in too; the flow token is then not read from a plain cookie `wfs`, and a trigger with `token.write: "cookie"` needs `name: "__Host-wfs", secure: true`). Not when several hosts share the session, and not with `secure: false` (throws at the start). An app that has visitors: leave `cookie` as it is, also its `domain`, and set `{ acceptOldUntil: "2030-03-01" }`, about two weeks ahead. Old cookies are then replaced on guarded routes, and nobody signs in again; switch all servers together. It does not stop a form that signs your visitor in to a stranger's account: check `Origin` too (CSRF below). Own code: names from `useAuth().options.cookie.name` and `useAuth().cookieName(OAUTH_CSRF_COOKIE)`.
- **CSRF**: only `SameSite=Lax` protects. Another subdomain is the same site, and `GET` by a link carries the cookies: a `GET` must change nothing. If you do not control every subdomain, compare `Origin` in an interceptor of priority `BEFORE_GUARD`; recipe: <https://aooth.moost.org/moost/cookies#csrf>.

## Routes of `AuthController`

| Route                                              | Notes                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /auth/trigger`                               | public. Starts and continues sign-in, sign-up, recovery, invites                                                                                                                                                                                                                                                                                            |
| `POST /auth/change-password`, `POST /auth/add-mfa` | signed in, with the permission `self` on `auth.change-password` / `auth.add-mfa`; without permissions in the app for every user                                                                                                                                                                                                                             |
| `POST /auth/refresh`                               | cookie, or `{ refreshToken }` in the body: then the new pair is in the body. `401 MISSING_REFRESH_TOKEN`, `401 INVALID_REFRESH_TOKEN` (also for a deactivated or deleted account; needs `UserService` in the registry). A locked account still refreshes                                                                                                    |
| `POST /auth/logout`                                | ends the whole session on this device and deletes the cookies. In the browser call it with the function of `createAuthedFetch`: with an expired access token a plain `fetch` gets a `401`. Without cookies and with an expired access token send `{ refreshToken }`: it ends the session too. With JWT read [what ends when](auth-stores.md#what-ends-when) |
| `GET /auth/status`                                 | the session with **all your own fields**, or `401`                                                                                                                                                                                                                                                                                                          |
| `GET /auth/invite/post-redemption`                 | what became of a used invite link                                                                                                                                                                                                                                                                                                                           |

Change them with a subclass, registered in place of `AuthController`:

```ts
import { AuthController, DEFAULT_AUTH_WORKFLOWS, WfTrigger } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit() // without it the class has no routes
@Controller("auth")
export class ShopAuthController extends AuthController {
  @WfTrigger({ allow: [...DEFAULT_AUTH_WORKFLOWS, "shop/open-account"] })
  override triggerWf() {} // stays empty
}
```

- A new `@WfTrigger` replaces the options as a whole. Shorten `allow` to switch flows off, for example `["auth/login/flow", "auth/recovery/flow"]`. The list is open to everybody: flows for signed-in users get [their own route](flow-steps.md#trigger-routes).
- An override without `@WfTrigger` may throw or return an answer; returning nothing runs the flow.
- Close a route: `override addMfa() { throw new HttpError(404, "Not found"); }`, the same for `changePassword()`; `invitePostRedemptionEnabled() { return false; }`.

## Sessions page

Register `SessionsController`: `GET /auth/sessions` (action `read`), `DELETE /auth/sessions/:sessionId` and `DELETE /auth/sessions?others=true` (`revoke`), `GET /auth/sessions/of/:userId` (`readAny`), all on the resource `auth.sessions`.

- **Never `.allow("auth.sessions", "*")`**: it shows every user the sessions of all.
- Without permissions in the app `readAny` is refused (`403 AOOTH_SESSIONS_NOT_ALLOWED`); override `resolveReadAnyPermission(userId)`.
- No route ends sessions of another user: write one with `auth.revokeAllForUser(id)`.
- `?kind=session,cli-session` or `?kind=*` for other tokens. `?others=true` ends tokens of **every** kind.
- Scripts and other apps can use these routes too. To let only the person in, add `@Intercept` with a check of `kind` on a subclass.
- A token of another app has `metadata.authzClientName` and `authzClientHost`. The app chose the name (`Chrome on macOS` is possible): mark the entry by `kind`, show the host next to it. No lookup of the registration needed.
- Close event streams when a session ends: `onSessionsEnded` in [auth.md](auth.md#end-sessions).
- Names for devices: a subclass of `SessionEnricherProvider` in the replace registry, `enrich(session)` with `humanizeUserAgent(session.metadata?.userAgent)`.
- Needs a store that lists (not JWT).

Docs: https://aooth.moost.org/moost/auth-guard · https://aooth.moost.org/moost/cookies · https://aooth.moost.org/moost/controllers · https://aooth.moost.org/moost/sessions · https://aooth.moost.org/moost/config
