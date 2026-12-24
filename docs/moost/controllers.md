# REST Controllers

This page documents the bundled `AuthController` — its seven endpoints (five `@Public()`, two ARBAC-gated), their decorators, request/response shapes, and how to subclass it to extend the workflow allow-list.

## `AuthController`

```ts
import { AuthController } from "@aooth/auth-moost";

app.registerControllers(AuthController);
```

Decorated `@Controller("auth") @ArbacResource("auth")`. Constructor takes a DI-provided `AuthCredential` plus an `@Optional()` `UserService`:

```ts
constructor(
  protected readonly auth: AuthCredential,
  @Optional() protected readonly users?: UserService,
)
```

`users` is optional — `POST /auth/refresh` reads it to refuse an account that is inactive or gone (without it the account is not checked), and `GET /auth/invite/post-redemption` needs it (returns 500 when unset); the other routes work without a `UserService` on the controller (the workflow-dispatching routes resolve `UserService` through the workflow, not this field).

**Five endpoints are `@Public()`; two are ARBAC-gated.** The public ones enforce authentication **inside** the handler bodies as defence-in-depth — every endpoint that requires a context calls `useAuth().getAuthContext()` and returns 401 if it's null. The reason they're public is that the routes themselves must be reachable to anonymous callers (a logged-out user trying to log in, an expired-access-token caller refreshing, an unauthenticated invitee redeeming a magic link). The remaining two — `POST /auth/change-password` and `POST /auth/add-mfa` — are **not** `@Public()`: they are authenticated self-service flows gated by `@ArbacResource(...) @ArbacAction("self")`, so the guard rejects anonymous (401) and unprivileged (403) callers before the handler runs (see their rows).

## Endpoint table

| Method | Path                           | Decorators                                                                                                                                           | Body                                       | Response                      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/auth/logout`                 | `@Public()`                                                                                                                                          | `AuthLogoutBody { refreshToken? }`         | `AuthOkResponse { ok: true }` | 401 only when the request carries neither a valid access token nor a refresh token. Without a valid access token the refresh token (body, or cookie where its path covers this route) is revoked, see [below](#post-auth-logout). With one: revokes the current session's whole token family (`revokeSession`), with token-level revokes as fallback, then `clearCookies()`.                                                                                                             |
| `POST` | `/auth/refresh`                | `@Public()` + two `@RateLimit` policies (`aooth.refresh` `150/5m` per IP, `aooth.refresh-token` `10/1m` per token)                                   | `AuthRefreshBody { refreshToken? }`        | `AuthLoginResponse`           | Falls back to the refresh cookie. 401 on `AuthError`. Writes the rotated pair as cookies; the body carries the tokens under `exposeTokensInBody`, and always when the refresh token was sent in the body (that client already holds tokens).                                                                                                                                                                                                                                             |
| `GET`  | `/auth/status`                 | `@Public()`                                                                                                                                          | —                                          | `AuthContext`                 | 401 when no context.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST` | `/auth/trigger`                | `@Public()` + `@RateLimit` (`aooth.trigger` `150/5m` per IP, shared with the other trigger routes) + `@WfTrigger({ allow: DEFAULT_AUTH_WORKFLOWS })` | `{ wfs?, input?: { action?, formData? } }` | `WfFinished` envelope         | The single entry-point covering `auth/login/flow`, `auth/invite/start`, `auth/recovery/flow`, `auth/signup/flow` — for both starting and resuming. A `wfs` of any other workflow is refused with 403. Re-tune the limit with `rateLimitInterceptors({ policies: { "aooth.trigger": … } })` ([bundled limits](./rate-limit#bundled-limits)).                                                                                                                                              |
| `GET`  | `/auth/invite/post-redemption` | `@Public() @RateLimit("30/5m", { id: "aooth.invite-post-redemption" })`                                                                              | `?uid=<userId>`                            | `WfFinished` envelope         | Idempotent "already accepted" envelope for re-clicked invite links after the wf state row is evicted ("link already used" while pending with the password set). Needs `UserService`. Unknown id and pending, unused invite both answer the same 404.                                                                                                                                                                                                                                     |
| `POST` | `/auth/change-password`        | `@ArbacResource("auth.change-password") @ArbacAction("self") @WfTrigger({ allow: [CHANGE_PASSWORD_WORKFLOW] })`                                      | `{ wfs?, input?: { action?, formData? } }` | `WfFinished` envelope         | **Gated** trigger for `auth/change-password/flow` — NOT `@Public()`, NOT in `DEFAULT_AUTH_WORKFLOWS`. 401 if unauthenticated, 403 unless the role grants `allow("auth.change-password", "*")`, `403 AOOTH_SESSION_REQUIRED` for a token that is not an interactive session. The method-level `@ArbacResource` overrides the class `"auth"`. Rate limited by the shared `aooth.trigger` policy. See [Workflows — Change password](./workflows#change-password-auth-change-password-flow). |
| `POST` | `/auth/add-mfa`                | `@ArbacResource("auth.add-mfa") @ArbacAction("self") @WfTrigger({ allow: [ADD_MFA_WORKFLOW] })`                                                      | `{ wfs?, input?: { action?, formData? } }` | `WfFinished` envelope         | **Gated** trigger for `auth/add-mfa/flow` — the "Manage MFA" flow (add / change / remove, step-up first), the profile-maintenance twin of change-password. NOT `@Public()`, NOT in `DEFAULT_AUTH_WORKFLOWS`. 401/403 identical to above but keyed on `allow("auth.add-mfa", "*")`. Rate limited by the shared `aooth.trigger` policy. See [Workflows — Manage MFA](./workflows#add-mfa-auth-add-mfa-flow).                                                                               |

`DEFAULT_AUTH_WORKFLOWS` is the exported `as const` allow-list:

```ts
export const DEFAULT_AUTH_WORKFLOWS = [
  "auth/login/flow",
  "auth/invite/start",
  "auth/recovery/flow",
  "auth/signup/flow",
] as const;
```

The two gated flows are **not** in this list — `auth/change-password/flow` (`CHANGE_PASSWORD_WORKFLOW`) and `auth/add-mfa/flow` (`ADD_MFA_WORKFLOW`) are each dispatched from their own ARBAC-guarded route above, so they are unreachable from the public `/auth/trigger`. `auth/signup/flow` is public (gated by `resolveSignupPolicy().allowSignup`, off by default) — see [Workflows — Self-signup](./workflows#self-signup-auth-signup-flow).

## `POST /auth/logout`

```ts
// minimal
POST /auth/logout
Cookie: aooth_session=<access>
Content-Type: application/json

{ "refreshToken": "<optional>" }
```

Response: `{ "ok": true }`.

Behaviour:

1. Without a valid access token (`useAuth().getAuthContext()` is null) the request must carry a refresh token — in the body, or as the cookie where its path covers this route. That token is revoked and the answer is `{ "ok": true }` (a body token leaves the cookies alone). With neither → `401`, `code: "AOOTH_NOT_AUTHENTICATED"`.
2. **Ends THIS device's whole session family.** Resolves the current `sessionId` from the auth context and best-effort calls `auth.revokeSession(userId, sessionId)` — revoking every token in the family (access + refresh + all rotations) on a store that can enumerate. This is what "log out" means when a session is a token family: the SPA can't read the httpOnly refresh cookie, and that cookie's narrow path keeps it off `/auth/logout`, so the token-level revokes below can't reach the refresh credential on their own.
3. **Token-level fallback.** Pulls the access token via `useAuth().extractToken()` and a `refreshToken` from the body, and best-effort revokes each. This covers stateless stores (where `revokeSession` is a no-op) and is a harmless no-op once the family is already gone. Failures are silently swallowed (logout must not block on a denied revoke).
4. Calls `useAuth().clearCookies()` to clear both `Set-Cookie` headers.

Net effect: a logged-out device disappears from `auth.listSessions(userId)` immediately on a stateful store — it doesn't linger for the refresh TTL — while the user's _other_ devices keep working.

::: warning Refresh cookie path is narrow on purpose
The default `refreshCookie.path` is `/auth/refresh` (auto-derived to the controller's actual mount, see [Config Reference](./config)), so browsers won't send it to any other path. `/auth/logout` therefore can't read the refresh cookie — which is exactly why logout revokes the whole family by `sessionId` rather than relying on the cookie. A body `refreshToken` field is still accepted as a belt-and-suspenders fallback (and for stateless stores). A cookie client whose access token has expired gets the `401`: send the logout through [`createAuthedFetch`](/auth/client), which refreshes once and repeats it, so the session ends on the server too. If you widen the path (e.g. to `/`), you lose the CSRF-resistance benefit — the refresh cookie is then sent on every request.
:::

## `POST /auth/refresh`

```ts
// minimal
POST /auth/refresh
Cookie: aooth_refresh=<refresh>
Content-Type: application/json

{}
```

Response: `AuthLoginResponse`.

Behaviour:

1. Pulls `refreshToken` from the body, falls back to the refresh cookie (path-scoped so it actually arrives here).
2. If missing → 401 `Missing refresh token` (`MISSING_REFRESH_TOKEN`).
3. Calls `auth.refresh(refreshToken)`. On `AuthError` → 401 `Invalid refresh token` (`INVALID_REFRESH_TOKEN`). The same 401 answers — before anything is rotated — a token whose account is inactive or no longer exists, and a refresh token issued to an OAuth client, which redeems at [`/auth/token`](./authorization-server) only. A **locked** account still refreshes: failed sign-ins lock it, and anyone can cause those.
   When the refused token came from the refresh **cookie**, the 401 also clears **both** auth cookies (`Max-Age=0`), so a dead refresh cookie doesn't linger in a [persistent](./config#persistent-cookies-stay-signed-in) jar. A refused body token, or a request that carried no refresh token at all (such as a cross-site form POST), leaves the cookies alone. Either way, treat a 401 here as "signed out" and send the user to login.
4. Writes new `Set-Cookie` for both access + refresh via `useAuth().writeCookies(issue)` (persistent cookies get a fresh `Max-Age` — see [Config — persistent cookies](./config#persistent-cookies-stay-signed-in)).
5. Returns `useAuth().buildLoginResponse(userId, issue)` — `userId` + expiry timestamps, plus `accessToken` / `refreshToken` only when `exposeTokensInBody` is on (default `!enableCookie`). `userId` is the owner of the redeemed refresh token, as `auth.refresh()` reports it; the new access token is not read back. If a revocation lands right after the rotation, the body still names that user, but the pair it carries is already revoked and cannot be used.

**Rate limited** when [`rateLimitInterceptors`](./rate-limit) are installed, by the two refresh policies in the endpoint table — per client IP (checked before the auth guard) and per presented refresh token. Over a limit the call answers the coded `429` (`RATE_LIMITED`, `Retry-After`). Values, keys and re-tuning: [Bundled limits](./rate-limit#bundled-limits).

## `GET /auth/status`

Response: `AuthContext` (the stashed context).

```ts
// minimal
GET /auth/status
Cookie: aooth_session=<access>
```

Returns `{ userId, kind, claims, expiresAt, ... }`. **401 if no context** (defence-in-depth — null bodies are not acceptable for a status check).

Use this for an SPA's "am I logged in?" probe on page load. Pair with `/auth/refresh` to bootstrap: if `/auth/status` returns 401, the SPA tries `/auth/refresh` and re-probes.

## `POST /auth/trigger`

The single workflow trigger endpoint. The request body shape is `@atscript/moost-wf`'s wf-trigger contract — the wf engine reads the action + form data directly from `body.input`:

```ts
POST /auth/trigger
Content-Type: application/json

{
  "wfs":  "<resume-token>",          // resume an in-flight workflow (absent on start)
  "input": {
    "action":   "forgotPassword",    // alt-action name (forgotPassword, signup, magicLink, sso-<id>)
    "formData": { /* values for the current paused step */ }
  }
}
```

On **start** (no `wfs`), the workflow id is supplied by the client's `<AsWfForm :name="…">` (e.g. `auth/login/flow`) — the trigger rejects any id not in `allow`. On **resume**, the `wfs` token carries the id, and it is checked against the same `allow` list (see [Workflows — trigger allow lists](./workflows#trigger-allow-lists-start-and-resume)). Response: `WfFinished` envelope (paused form, finished, or aborted) — see [Workflows](./workflows#finish-error-envelopes).

Behaviour:

1. The handler body is intentionally empty (`override triggerWf(): void { }`). `@WfTrigger({ allow: DEFAULT_AUTH_WORKFLOWS })` wraps it as a `defineAfterInterceptor` that:
   - Instantiates `WfTriggerProvider`.
   - Reads the trigger payload from body/query/cookie according to the provider's `token` wire config.
   - Dispatches into the requested workflow — a start **or** a resume of any workflow not in `allow` is refused with 403 (a refused `wfs` is not consumed).
   - Pauses on a form-input step → returns a paused envelope.
   - Finishes → returns the `WfFinished` envelope.
2. Cookies attached by the login/auto-login finalize steps flow through the `cookies` field on the envelope (built via `useAuth().buildFinishedCookies(issue)`).

## `GET /auth/invite/post-redemption`

A side route for re-clicked invite magic links. When an invitee clicks an already-redeemed link, the wf state row has been evicted (the resume returns `410`), so the workflow can't re-enter to render the idempotent "already accepted" envelope. The magic-link URL carries the invitee `uid` (from `buildMagicLinkUrl(kind, token, { userId })`), and this route rebuilds the same envelope from it:

```ts
GET /auth/invite/post-redemption?uid=<userId>
```

Resolves the user via the `@Optional()` `UserService` (500 if no `UserService` is wired) and returns a `WfFinished` "already accepted" envelope when the invite is redeemed.

| Situation                                                     | Response                                                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| invite redeemed                                               | `WfFinished` "already accepted" envelope                                                                                       |
| invite pending, its password already set through the link     | `WfFinished` "link already used" envelope — `INVITE_LINK_USED`, level `warn`, the same buttons (`buildInviteLinkUsedEnvelope`) |
| unknown `uid` **or** invite still pending with an unused link | `404 "Invite not found"` — identical, so the route reveals neither which ids exist nor their state                             |
| `uid` missing                                                 | `400`                                                                                                                          |
| route switched off (see below)                                | `404 "Invite not found"` for every id                                                                                          |

The "link already used" answer tells whoever holds the `uid` that this invite's acceptance has started (the route already tells accepted from not accepted). It is what an invitee sees on re-opening the emailed link after setting the password: the run continues only in the browser that set it — see [Invites — once the password is set](./invites#after-the-password).

- **Rate limited** — `@RateLimit("30/5m", { id: "aooth.invite-post-redemption" })` per client IP. Like every `@RateLimit`, it is enforced only when [`rateLimitInterceptors`](./rate-limit) are installed.
- **Switch it off** when your app does not use magic-link invites: override `protected invitePostRedemptionEnabled(): boolean` to return `false` (a subclass cannot unregister an inherited route).
- Override `protected resolveInvitePostRedemption()` to keep `loginUrl` / `alreadyAcceptedRedirectUrl` in sync with your workflow opts; it may also return `messages` — pass the same value as `AuthWorkflowOpts.messages` so the envelope's texts match (see [Messages](./messages)).

## DTOs

```ts
// AuthLogoutBody
interface AuthLogoutBody {
  refreshToken?: string;
}

// AuthRefreshBody
interface AuthRefreshBody {
  refreshToken?: string;
}

// AuthLoginResponse
interface AuthLoginResponse {
  userId: string;
  accessExpiresAt: number;
  refreshExpiresAt?: number;
  accessToken?: string; // only when exposeTokensInBody (default !enableCookie)
  refreshToken?: string; // same
}

// AuthOkResponse
interface AuthOkResponse {
  ok: true;
}
```

`accessToken` and `refreshToken` are present only when the guard's `exposeTokensInBody` is on. It defaults to `!enableCookie`, so a default cookie deployment omits them — the browser relies on the httpOnly cookies, and an XSS calling `/auth/refresh` cannot read a fresh refresh token. They do not follow `enableBearer`. Token clients sharing a cookie deployment set `exposeTokensInBody: true`. The `userId` and `accessExpiresAt` fields are always present for SPAs to schedule their next status probe.

## Subclassing `AuthController`

The most common subclass extends the workflow allow-list. Two patterns:

### Pattern A — override `triggerWf` with a wider `allow`

```ts
import { AuthController, DEFAULT_AUTH_WORKFLOWS, WfTrigger } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller("auth")
class MyAuthController extends AuthController {
  @WfTrigger({
    allow: [...DEFAULT_AUTH_WORKFLOWS, "project.handover", "tenant.onboard"],
  })
  override triggerWf(): void {
    // body intentionally empty — see AuthController.triggerWf
  }
}
```

The override keeps everything else the base method declares — `@Post("trigger")`, `@Public()` and the [`aooth.trigger`](./rate-limit#bundled-limits) rate limit — and the constructor is inherited too. Tune that limit with `rateLimitInterceptors({ policies: { "aooth.trigger": … } })`; a `@RateLimit` on the override would replace it instead.

::: warning `@Inherit()` is mandatory on the subclass
Without `@Inherit()`, moost re-scans method decorators only on the subclass body and the unoverridden endpoints (`logout`, `refresh`, `status`) disappear from the route table. The `@Inherit()` decorator flows the parent class's `@Get('status')` / `@Post('logout')` / `@Post('refresh')` metadata down, and merges the parent's metadata under a decorated override's own. Class-level interceptors, pipes and auth transports accumulate along `extends` the same way, so the subclass keeps the base class's guards and error mapping.
:::

### What a re-decorated trigger inherits {#trigger-override-semantics}

The override's `@WfTrigger({...})` **replaces** the base route's trigger options as a whole: its `allow` is the only list checked (it can narrow as well as widen the base list), and its hooks (`renderEnvelope`, `around`, …) are the only route-level hooks. The trigger still runs once per request. Repeat any base option you want to keep. An override without its own `@WfTrigger` keeps the base route's options unchanged.

### Pattern B — answer some requests yourself

To answer some requests yourself — e.g. refuse them based on a header — put the logic in the override. Whatever it returns other than `undefined` (or throws) is the response, and the workflow trigger is skipped; `undefined` falls through to the bundled trigger. The override needs no decorators: `@Post("trigger")`, `@Public()`, `@WfTrigger` and the `aooth.trigger` limit are inherited.

```ts
import { AuthController } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { useRequest } from "@wooksjs/event-http";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller("auth")
class MyAuthController extends AuthController {
  override triggerWf(): unknown {
    if (useRequest().headers["x-tenant"] === undefined) {
      throw new HttpError(400, "Missing tenant");
    }
    return undefined; // the bundled trigger handles the request
  }
}
```

See [Workflows](./workflows#wftriggerprovider) for the provider subclassing pattern (state store, outlets, token wire).

## See also

- [Workflows](./workflows) — what happens inside `/auth/trigger`.
- [AuthGuard & useAuth](./auth-guard) — the composable used by every endpoint above.
- [Config Reference](./config) — `AuthOptions` field-by-field.
