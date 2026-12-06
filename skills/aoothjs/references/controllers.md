# controllers

REST surface and composables. Covers `AuthController`'s seven endpoints (five `@Public()`, two ARBAC-gated), `authGuardInterceptor` options, `useAuth()` / `useArbac()` API, the decorator quartet, and the 401-vs-403 split. Workflow internals live in [workflows.md](workflows.md); DB scoping in [db-controllers.md](db-controllers.md).

## Contents

- [`AuthController` REST surface](#authcontroller-rest-surface)
- [Subclassing `AuthController.triggerWf()`](#subclassing-authcontrollertriggerwf)
- [`authGuardInterceptor(opts)`](#authguardinterceptoropts)
- [`useAuth()` API](#useauth-api)
- [`useArbac()` API](#usearbac-api)
- [Decorators](#decorators)
- [401 vs 403](#401-vs-403)

## `AuthController` REST surface

Class-decorated `@Controller("auth") @ArbacResource("auth")`. Constructor `(auth: AuthCredential, @Optional() users?: UserService)` — `users` is optional; only `GET /auth/invite/post-redemption` reads it (returns 500 when unset). Five of the seven routes are `@Public()`; auth is enforced **inside** those handler bodies (defence-in-depth) so anonymous callers can still reach login / refresh / invite-redeem. The exceptions are `POST /auth/change-password` and `POST /auth/add-mfa` — both ARBAC-gated authenticated self-service flows (NOT `@Public()`, gated by `@ArbacResource(...) @ArbacAction("self")`) — see their rows.

| Method | Path                           | Decorators                                                                                                                                       | Body                                       | Response                      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST   | `/auth/logout`                 | `@Public()`                                                                                                                                      | `AuthLogoutBody { refreshToken? }`         | `AuthOkResponse { ok: true }` | Defence-in-depth 401 if null context. Revokes THIS device's whole session family by `sessionId` (`revokeSession`), with access/refresh token-level revokes + `{ refreshToken? }` body as fallback (covers stateless), then `clearCookies()`. The logged-out session leaves `listSessions` immediately on a stateful store.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| POST   | `/auth/refresh`                | `@Public()` + `@RateLimit` ×2 (`aooth.refresh` `150/5m`/IP, `aooth.refresh-token` `10/1m`/token → coded 429; [rate-limit.md](rate-limit.md) #12) | `AuthRefreshBody { refreshToken? }`        | `AuthLoginResponse`           | Reads body OR refresh cookie. 401 on missing token / `AuthError`. A refused refresh COOKIE also clears BOTH auth cookies (`Max-Age=0`); a refused BODY token or a request with no refresh token leaves cookies untouched (no cross-site forced logout) → client treats any 401 as signed out. Writes rotated cookies; tokens in the body under `exposeTokensInBody` (default `!enableCookie`) AND always when the refresh token came in the body. Body `userId` = `RefreshResult.userId` (the redeemed token's owner); the minted access token is NOT re-validated (one store read fewer, no `touch` under `trackLastSeen: 'validate'`; a revocation racing the rotation leaves an already-dead pair in a body that still names the user). |
| GET    | `/auth/status`                 | `@Public()`                                                                                                                                      | —                                          | `AuthContext`                 | 401 when no context. Handler runs with null context (defence-in-depth) and explicitly null-checks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| POST   | `/auth/trigger`                | `@Public()` + `@RateLimit` `aooth.trigger` `150/5m` (one budget with change-password/add-mfa) + `@WfTrigger({ allow: DEFAULT_AUTH_WORKFLOWS })`  | `{ wfs?, input?: { action?, formData? } }` | `WfFinished` envelope         | Single entry point covering `auth/login/flow`, `auth/invite/start`, `auth/recovery/flow`, `auth/signup/flow` — start AND resume; a `wfs` of any other workflow → 403 (not consumed). Body fields in [workflows.md](workflows.md). Limit re-tuned via `rateLimitInterceptors({ policies: { "aooth.trigger": … } })` ([rate-limit.md](rate-limit.md) #12).                                                                                                                                                                                                                                                                                                                                                                                   |
| GET    | `/auth/invite/post-redemption` | `@Public() @RateLimit("30/5m", { id: "aooth.invite-post-redemption" })`                                                                          | `?uid=<userId>`                            | `WfFinished` envelope         | Idempotent "already accepted" envelope for re-clicked invite links after the wf state row is evicted. Unknown id AND still-pending invite → identical `404 "Invite not found"` (no oracle). Rate limit enforced only with `rateLimitInterceptors`. Opt out: override `protected invitePostRedemptionEnabled() → false` (404 for every id). `resolveInvitePostRedemption()` may return `messages` (pass the same value as `AuthWorkflowOpts.messages`). Needs the `@Optional()` `UserService` (500 when unset).                                                                                                                                                                                                                             |
| POST   | `/auth/change-password`        | `@ArbacResource("auth.change-password") @ArbacAction("self") @WfTrigger({ allow: [CHANGE_PASSWORD_WORKFLOW] })`                                  | `{ wfs?, input?: { action?, formData? } }` | `WfFinished` envelope         | GUARDED trigger for `auth/change-password/flow` (NOT `@Public()`, NOT in `DEFAULT_AUTH_WORKFLOWS`). Shares the `aooth.trigger` limit (counted before the guard under the default `'ip'` key — unauthenticated calls count against that IP's shared budget — and after it under a named key such as `'user'`). 401 if unauthenticated; 403 unless the principal's role grants `allow("auth.change-password","*")`. Method-level `@ArbacResource` overrides the class `"auth"`. See [workflows.md § change-password](workflows.md#invariants).                                                                                                                                                                                               |
| POST   | `/auth/add-mfa`                | `@ArbacResource("auth.add-mfa") @ArbacAction("self") @WfTrigger({ allow: [ADD_MFA_WORKFLOW] })`                                                  | `{ wfs?, input?: { action?, formData? } }` | `WfFinished` envelope         | GUARDED trigger for `auth/add-mfa/flow` (shares the `aooth.trigger` limit) — the profile-maintenance twin of change-password (authenticated user adds a 2nd factor). NOT `@Public()`, NOT in `DEFAULT_AUTH_WORKFLOWS`. 401/403 as above, keyed on `allow("auth.add-mfa","*")`. Reuses login's enroll trio; `init-add-mfa` narrows `availableTransports` to un-enrolled methods (empty ⇒ `{ added: false, reason: "no-methods-available" }`). See [workflows.md § add-mfa](workflows.md#invariants).                                                                                                                                                                                                                                        |

`DEFAULT_AUTH_WORKFLOWS = ["auth/login/flow", "auth/invite/start", "auth/recovery/flow", "auth/signup/flow"] as const`. The two gated wfids are exported separately and deliberately excluded from the public trigger's allow-list: `CHANGE_PASSWORD_WORKFLOW = "auth/change-password/flow"` and `ADD_MFA_WORKFLOW = "auth/add-mfa/flow"` — each is the sole entry on its own route's `@WfTrigger({ allow })`. Granting the matching ARBAC resource (`allow("auth.change-password","*")` / `allow("auth.add-mfa","*")`) is the on/off switch. (`auth/signup/flow` IS public but gated by `resolveSignupPolicy().allowSignup`, default off.)

### DTOs

| DTO                 | Field               | Type     | Notes                                                     |
| ------------------- | ------------------- | -------- | --------------------------------------------------------- |
| `AuthLogoutBody`    | `refreshToken?`     | `string` | —                                                         |
| `AuthRefreshBody`   | `refreshToken?`     | `string` | —                                                         |
| `AuthLoginResponse` | `userId`            | `string` | —                                                         |
| `AuthLoginResponse` | `accessExpiresAt`   | `number` | —                                                         |
| `AuthLoginResponse` | `refreshExpiresAt?` | `number` | —                                                         |
| `AuthLoginResponse` | `accessToken?`      | `string` | Only when `exposeTokensInBody` (default `!enableCookie`). |
| `AuthLoginResponse` | `refreshToken?`     | `string` | Same.                                                     |
| `AuthOkResponse`    | `ok`                | `true`   | Literal `true`.                                           |

Exact shapes: [docs api](https://aooth.moost.org/api/auth-moost#dtos).

## Subclassing `AuthController.triggerWf()`

To add app-specific workflows to the single trigger route, subclass `AuthController` and override `triggerWf()` with an extended allow-list. `@Inherit()` carries the parent's `@Get("status")` / `@Post("logout")` / `@Post("refresh")` metadata — without it those endpoints disappear when moost re-scans the subclass — and merges the parent's method metadata under a decorated override: the override below keeps `@Post("trigger")`, `@Public()` and the bundled `aooth.trigger` rate limit without re-declaring them; the constructor is inherited too.

```ts
@Inherit()
@Controller("auth")
class AppAuthController extends AuthController {
  @WfTrigger({ allow: [...DEFAULT_AUTH_WORKFLOWS, "project.handover"] })
  override triggerWf(): void {
    /* body intentionally empty — interceptor does the work */
  }
}
app.registerControllers(AppAuthController);
```

Tune the trigger's limit with `rateLimitInterceptors({ policies: { "aooth.trigger": … } })` — a `@RateLimit` on the override REPLACES `aooth.trigger` (method-level policies replace inherited ones).

`allow` governs START **and RESUME**: a `wfs` for a workflow outside the list → 403 before it is consumed. Omitted = unrestricted; `[]` = deny all. Ids match with/without a leading `/`. Access is judged on the REGISTERED flow a request resolves to (not its spelling), and `@WfTrigger` also takes `resumeOnly` (resume yes, start never — even if `allow` lists it), `startOnly` (start yes, resume never — even if `allow` lists it; for a flow whose first step emails a link accepted on another route) and `block` (wins over all); refused start = 403 `AOOTH_WORKFLOW_NOT_ALLOWED`, refused resume = 403 `AOOTH_WORKFLOW_RESUME_NOT_ALLOWED` (token not consumed). Hooks, incl. `beforeResume` (refuse a resume before its token is consumed), can be set per route too — [workflows.md](./workflows.md).

Public trigger that resumes the admin-issued invite flow but never starts it (the issuing route lists `auth/invite/start` in its own `allow`):

```ts
@Post("trigger")
@Public()
@WfTrigger({ allow: ["auth/login/flow", "auth/recovery/flow"], resumeOnly: ["auth/invite/start"] })
override triggerWf(): void {}
```

Issuing route of an app flow whose first step emails its link (`{ wfid, input }` on the start) — starts it, never accepts a link (the public route lists it in `resumeOnly`):

```ts
@Post("team-invite")
@ArbacResource("app.team-invite")
@ArbacAction("create")
@WfTrigger({ allow: [], startOnly: ["app/team-invite"] })
teamInvite(): void {}
```

The handler body is intentionally empty. `@WfTrigger` is an after-interceptor at `INTERCEPTOR` priority: when the handler returns `undefined`, it `instantiate(WfTriggerProvider)`s the provider and replies with `provider.handle(opts)`. To short-circuit, return any non-`undefined` value from your override.

Override semantics: re-decorating an inherited handler with `@WfTrigger({...})` under `@Inherit()` REPLACES the base options as a whole — the override's `allow` is the only list checked (narrow or widen), its hooks the only route hooks; repeat any base option you want to keep. One trigger runs per request. An override WITHOUT its own `@WfTrigger` keeps the base options.

## `authGuardInterceptor(opts)`

Factory — returns a `defineBeforeInterceptor` at `TInterceptorPriority.GUARD`. HTTP-only — on non-HTTP events (WF, CLI, WS) it returns immediately. `AuthGuarded(opts)` is `@Intercept(authGuardInterceptor(opts))` sugar for per-controller mounting.

`AuthOptions` fields:

| Field                      | Default                            | Notes                                                                                                                                                                                     |
| -------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cookie.name`              | `'aooth_session'`                  | Access cookie name.                                                                                                                                                                       |
| `cookie.secure`            | `true`                             | HTTPS-only — flip to `false` for local HTTP dev.                                                                                                                                          |
| `cookie.sameSite`          | `'lax'`                            | `'lax' \| 'strict' \| 'none'`.                                                                                                                                                            |
| `cookie.httpOnly`          | `true`                             | —                                                                                                                                                                                         |
| `cookie.path`              | `'/'`                              | —                                                                                                                                                                                         |
| `cookie.domain`            | undefined                          | —                                                                                                                                                                                         |
| `refreshCookie.name`       | `'aooth_refresh'`                  | —                                                                                                                                                                                         |
| `refreshCookie.path`       | _auto-derived_ (`'/auth/refresh'`) | **Narrow path** so refresh isn't sent to other endpoints — auto-derived at boot from `AuthController`'s mounted route; set explicitly to override. See [invariants.md](invariants.md) #5. |
| `refreshCookie.*`          | inherit from `cookie`              | `secure`, `sameSite`, `httpOnly`, `domain` defaults inherited.                                                                                                                            |
| `enableCookie`             | `true`                             | Disable to suppress cookie writes/reads entirely.                                                                                                                                         |
| `cookie.persistent`        | `false`                            | `true` → `Max-Age` = access token's remaining life (renewed on every issue).                                                                                                              |
| `refreshCookie.persistent` | `false` (NOT inherited)            | `true` → `Max-Age` = refresh token's remaining life, renewed on every rotation. "Stay signed in" switch.                                                                                  |
| `enableBearer`             | `true`                             | ACCEPT `Authorization: Bearer` on requests. Bearer wins over cookie ([invariants.md](invariants.md) #6). Does NOT gate body tokens.                                                       |
| `exposeTokensInBody`       | `!enableCookie`                    | Put `accessToken` / `refreshToken` in login-finish `data` + `/auth/refresh` body. Default cookie app → `false`. Set `true` for CLI / mobile clients sharing the cookie deployment.        |

Algorithm:

1. Skip if `ctx.get(eventTypeKey) !== "http"`.
2. Stash resolved options into the per-event slot `authOptionsKey` (read later by `useAuth()`).
3. Extract token: Bearer first, then cookie.
4. Read method-level then class-level `authPublic` mate.
5. Public route:
   - No token → `setAuthContext(ctx, null)`, return.
   - Invalid token → `setAuthContext(ctx, null)`, return.
6. Protected route:
   - No token → `throw new HttpError(401, "Unauthorized")`.
   - Invalid token → `throw new HttpError(401, "Invalid credential")`.

**Never auto-refreshes** — refresh is a separate REST endpoint.

## `useAuth()` API

`useAuth()` is a `defineWook` returning an `AuthBindings` object memoized per event.

| Method                                     | Returns                                       | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------ | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getAuthContext<TPayload>()`               | `AuthContext<TPayload> \| null`               | The stashed context.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `getUserId()`                              | `string`                                      | Throws `HttpError(401, "Not authenticated")` when no context. **Returns the stable surrogate `id`** — the token `sub` claim `auth.issue(subject)` set, which is the base model's `@meta.id`. `AtscriptArbacUserProvider`'s default lookup chain (`@arbac.userId` → preferredId → `@meta.id`) already resolves to it, so do NOT add `@arbac.userId username` — that points the lookup at `username` while the subject is the `id` → every request 401s "user not found". |
| `isAuthenticated()`                        | `boolean`                                     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `getSessionId()`                           | `string \| undefined`                         | "This device" — `AuthContext.sessionId`. See [sessions.md](sessions.md).                                                                                                                                                                                                                                                                                                                                                                                                |
| `listSessions(opts?)`                      | `Promise<SessionInfo[] \| EnrichedSession[]>` | Session facade, scoped to current user. Reads the guard-stashed `AuthCredential`; off-request → `HttpError(500)`. See [sessions.md](sessions.md).                                                                                                                                                                                                                                                                                                                       |
| `revokeSession(sessionId)`                 | `Promise<void>`                               | Revoke one of the current user's sessions.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `revokeOtherSessions()`                    | `Promise<number>`                             | Log out everywhere else; keeps current. Throws `HttpError(401)` if no current session.                                                                                                                                                                                                                                                                                                                                                                                  |
| `options` (getter)                         | `ResolvedAuthOptions`                         | **Throws `HttpError(500)`** when no `authGuardInterceptor` on chain — configuration error.                                                                                                                                                                                                                                                                                                                                                                              |
| `extractToken()`                           | `string \| null`                              | Bearer-wins precedence, same logic as the guard.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `writeCookies(issue)`                      | `void`                                        | Writes `aooth_session` + `aooth_refresh` Set-Cookie headers. No-op when `enableCookie === false`.                                                                                                                                                                                                                                                                                                                                                                       |
| `clearCookies()`                           | `void`                                        | Clears both cookies.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `buildLoginResponse(userId, issue, opts?)` | `AuthLoginResponse`                           | Token fields populated when `exposeTokensInBody` (default `!enableCookie`); `opts.exposeTokens` overrides per response.                                                                                                                                                                                                                                                                                                                                                 |
| `buildFinishedCookies(issue)`              | `Record<string, ...>`                         | Builds the `cookies` map for `WfFinishedResponse["cookies"]` — used by workflow finalize steps.                                                                                                                                                                                                                                                                                                                                                                         |
| `cookieAttrs(extra?)`                      | `CookieAttrs`                                 | Raw cookie attrs for ad-hoc Set-Cookie writes.                                                                                                                                                                                                                                                                                                                                                                                                                          |

Internal helper `setAuthContext(ctx, value)` is the **only** writer — exported solely for use by the guard.

## `useArbac()` API

Returns `ArbacBindings`. **Not** a `defineWook` — re-resolves metadata per call. See [invariants.md](invariants.md) #3.

| Field / Method                      | Type                                                                | Notes                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resource`                          | `string`                                                            | Strict resolution: `mMeta.arbacResourceId → cMeta.arbacResourceId → cMeta.id → constructor.name`.                                                                                                                                                                                                                                              |
| `action`                            | `string`                                                            | Resolution chain: `mMeta.arbacActionId → mMeta.atscript_db_action.name → cMeta.arbacActionId → mMeta.id → cc.getMethod()`. The `atscript_db_action` read is a deliberate side-channel into `@atscript/moost-db` method metadata.                                                                                                               |
| `isPublic`                          | `boolean`                                                           | `mMeta.arbacPublic \|\| cMeta.arbacPublic`.                                                                                                                                                                                                                                                                                                    |
| `getScopes<TScope>()`               | `TScope[] \| undefined`                                             | Reads the per-event scopes slot set by `arbacAuthorizeInterceptor` on allow.                                                                                                                                                                                                                                                                   |
| `setScopes(scopes)`                 | `void`                                                              | Writes the scopes slot — used by the interceptor and `AsArbacDbController.transformFilter()`.                                                                                                                                                                                                                                                  |
| `evaluate({ resource?, action? }?)` | `Promise<{ allowed, scopes?, userId }>`                             | Instantiates `ArbacUserProviderToken` and `MoostArbac` via DI; builds `{ id, roles, attrs: id => provider.getAttrs(id) }`; calls `arbac.evaluate(...)`. Throws if resource/action unresolved.                                                                                                                                                  |
| `evaluateOrThrow(...)`              | same                                                                | Throws `HttpError(403, "Forbidden: ${r}/${a}")` on deny.                                                                                                                                                                                                                                                                                       |
| `principal<TAttrs>()`               | `Promise<{ userId, roles, effectiveRoles, attrs(), attenuation? }>` | Reads the user through the `ArbacUserProvider` (fresh every call). Role checks → `effectiveRoles` (`roles` ∩ `attenuation.roles`; unheld claims never included) or `evaluate()`. NEVER check `roles` — it ignores attenuation (an owner token attenuated to `member` still lists `owner`). `attrs()` lazy; `attenuation` only when it narrows. |

`arbacAuthorizeInterceptor` short-circuits when `!action || !resource || isPublic` — public bypass works across HTTP / WF / CLI / WS event kinds.

One user read per HTTP request: the DB controller's later checks in that request (e.g. `/meta` overlay, `$with`, `$actions`, `checkRefs`, write read-back) reuse the interceptor's read; `evaluate()` / `principal()` still read fresh, so with a provider that reads its store every call a mid-request role change reaches them but not the DB controller's checks until the next request — except a resource/action pair the handler itself re-evaluates with `evaluate()` after the change. Non-HTTP events read on every check.

## Decorators

| Decorator              | Target             | Writes                                   | Notes                                                                                                    |
| ---------------------- | ------------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `@Public()`            | class \| method    | `authPublic=true` + `arbacPublic=true`   | Dual-purpose — see [invariants.md](invariants.md) #1.                                                    |
| `@UserId()`            | parameter          | `Resolve(() => useAuth().getUserId())`   | No `@User()` counterpart — `AuthContext` is credential context only.                                     |
| `@AuthGuarded(opts)`   | class \| method    | `@Intercept(authGuardInterceptor(opts))` | Per-controller mounting sugar — use when you don't want the guard globally.                              |
| `@ArbacResource(name)` | class \| method    | `arbacResourceId`                        | —                                                                                                        |
| `@ArbacAction(name)`   | method (typically) | `arbacActionId`                          | —                                                                                                        |
| `@ArbacAuthorize()`    | class \| method    | wraps `arbacAuthorizeInterceptor`        | Implemented as `Authenticate(arbacAuthorizeInterceptor)` so `@moostjs/swagger` sees auth-guard metadata. |

`@ArbacPublic` and `@ArbacScopes` are intentionally **not exported**. Use `@Public()` for both auth+arbac bypass; read scopes via `useArbac().getScopes<T>()`.

`TArbacMeta = { arbacResourceId?, arbacActionId?, arbacPublic? }` is **declaration-merged** into `moost`'s `TMoostMetadata`.
`TAuthMeta = { authPublic? }` is declaration-merged the same way.

## 401 vs 403

| Status | Source                                           | Trigger                                                                                                                                                                                       |
| ------ | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401    | `authGuardInterceptor`                           | Protected route + no token / invalid token.                                                                                                                                                   |
| 401    | `useAuth().getUserId()`                          | Public route ran the handler with null context, then handler called `getUserId()`.                                                                                                            |
| 401    | `arbacAuthorizeInterceptor`                      | Any non-`HttpError` raised during `evaluate()` (e.g. user provider rejection) is rethrown as `HttpError(401)`; the original error is logged, never sent to the caller.                        |
| 403    | `arbacAuthorizeInterceptor`                      | `evaluate({...})` returned `{ allowed: false }`. Message: `Insufficient privileges for action "${action}" on resource "${resource}"`.                                                         |
| 403    | `useArbac().evaluateOrThrow()`                   | Manual deny path.                                                                                                                                                                             |
| 404    | `AsArbacDbController.guardWrite` / `guardRemove` | Caller knows PK but the stored row falls outside the union of role scope filters — same response as a missing row. (Hides existence — see [db-controllers.md](db-controllers.md).)            |
| 403    | ARBAC DB controller `prepareRequest`             | No grant for the endpoint's action — every route incl. `/meta`, even without the interceptor or under `@Public()`.                                                                            |
| 403    | `AsArbacDbController.onWrite`                    | Payload carries a nav prop not listed in any scope's `nestedWrites`. Message: `Nested writes through "x" are not allowed`.                                                                    |
| 403    | `AsArbacDbController.guardWrite` (`checkRefs`)   | An enforced FK the write sets points at a row the caller cannot read on the target table (or no grant / no registered controller there). Message: `Referenced row "x" is outside your scope`. |
| 403    | `AsArbacDbController.checkWrite` / `guardWrite`  | A written row fails the scope `check` (default `filter`). Message: `Row outside your write scope`; the write is rolled back (or never runs on non-transactional adapters).                    |

The auth guard never issues 403. The arbac interceptor never issues 401 from a "valid token, wrong role" path — that path is always 403.
