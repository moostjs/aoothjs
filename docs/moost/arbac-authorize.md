# ARBAC Authorize

This page answers: _how does `arbacAuthorizeInterceptor` resolve the resource and action, how does it call the engine, and how does the handler read back the scopes the engine returned?_

## `arbacAuthorizeInterceptor`

```ts
import { arbacAuthorizeInterceptor } from "@aooth/arbac-moost";

app.applyGlobalInterceptors(arbacAuthorizeInterceptor);
```

A `defineBeforeInterceptor` at `TInterceptorPriority.GUARD`. Algorithm:

1. Resolve `resource`, `action`, `isPublic` from metadata, the way `useArbac()` does.
2. Short-circuit (no-op) when `!action || !resource || isPublic`. Public bypass and "no metadata at all" pass through. Works across event kinds — HTTP, WF, CLI, WS.
3. Evaluate the pair for the current user, as `useArbac().evaluate()` does (on an HTTP request the user read is then reused: see [One user read per HTTP request](#one-user-read-per-http-request)). On `allowed: false` → `throw HttpError(403, 'Insufficient privileges for action "${action}" on resource "${resource}"')`. On `allowed: true` → `setScopes(scopes)` for downstream `getScopes()` reads.
4. An error during the evaluation: `UserAuthError("NOT_FOUND")` from the user provider → `HttpError(401, "Not authorized")` (`code: "ARBAC_NOT_AUTHORIZED"`), the caller is unknown. Every other error passes through unchanged: an `HttpError` keeps its status, anything else is a server error. See [Errors of the user provider](#errors-of-the-user-provider).

The interceptor is decorated with `Object.assign(..., { __authTransports: {} as TAuthTransportDeclaration })` so `@moostjs/swagger` sees it as an auth-guard with no transport requirement: ARBAC enforces **authorization, not authentication**. Pair it with `authGuardInterceptor` upstream.

::: warning Strict-by-default action resolution
A handler with no decorators at all gets `resource = ClassName`, `action = methodName`. A globally-applied `arbacAuthorizeInterceptor` will then **deny** unless a matching grant exists in `MoostArbac`. There is no "permissive default". This is a deliberate fail-closed design — accidentally exposing a route without auth requires deleting decorators, not adding them.
:::

## `@ArbacAuthorize()` — per-handler attach

`@ArbacAuthorize()` is sugar that wraps `arbacAuthorizeInterceptor` via `Authenticate()`, so `@moostjs/swagger` picks up the auth-guard metadata. Use it when you do **not** apply the interceptor globally:

```ts
@Controller("articles")
@ArbacResource("articles")
class ArticlesController {
  @Get(":id")
  @ArbacAction("read")
  @ArbacAuthorize()
  async read(@Param("id") id: string) {
    /* ... */
  }
}
```

When the interceptor is global, `@ArbacAuthorize()` is redundant — both attach the same interceptor at the same priority, so the second copy is a no-op. Most apps pick one strategy and stick to it.

## Gating a multi-step workflow {#gating-a-multi-step-workflow}

ARBAC evaluates **per handler the engine lands on** — and a `@moostjs/event-wf` workflow runs each `@Step` as its own evaluated handler, not just the `@Workflow` entry. So gating a workflow means decorating **every step the engine can reach**, not only the trigger. A step left bare (no `@ArbacResource`/`@ArbacAction`, no `@Public()`) falls through to the strict-by-default `resource = ClassName`, `action = methodName` (e.g. `prepareChangePassword` on `DemoAuthWorkflow`) — which no role grants, so a global authorize interceptor **denies mid-flow** with a confusing 403 on a method name.

Two postures, per step:

| Posture                                            | When                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `@Public()`                                        | An anonymous request can legitimately land here (e.g. login / recovery / invite-accept steps — the flow runs before there is a principal). |
| `@ArbacResource(r)` (+ optional `@ArbacAction(a)`) | The step requires a signed-in, authorized principal. Repeat the SAME `(r, a)` on every step so they share one privilege.                   |

The bundled change-password flow takes the second posture end-to-end: the `@Workflow` body, the `POST /auth/change-password` trigger, and all five steps carry `@ArbacResource("auth.change-password")` + `@ArbacAction("self")`. Because method-level `@ArbacResource` wins the resolution chain (step 1) over the class-level `@ArbacResource("auth")` (step 2), they all resolve to the one resource, and a customer enables the entire feature with a single grant:

```ts
// One grant authorizes the trigger + the @Workflow body + every step.
defineRole("member").allow("auth.change-password", "*");
```

Omitting that grant forbids the whole flow — the privilege **is** the on/off switch; there is no per-feature opts flag. Use a lowercase dot-separated resource id (`auth.change-password`) and a short action (`self`), matching the `auth` / `auth.invite` convention — not the slash-form workflow id.

::: warning Decorate every reachable step, or the flow 403s mid-run
A workflow's steps are individually ARBAC-evaluated. One bare step → `resource = ClassName, action = methodName` → denied (no role grants it). Symptom: the trigger authorizes, the form renders, then a step fails with `Insufficient privileges for action "prepareXxx" on resource "<ClassName>"`. Fix: put the same `@ArbacResource`(+`@ArbacAction`) on every step, or `@Public()` the ones an anonymous run can reach.
:::

## The 401 vs 403 split

| Cause                                                                       | Response                                                                                                                                         |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| No token / invalid token (caught by [`authGuardInterceptor`](./auth-guard)) | `401 Unauthorized` / `401 Invalid credential` (`AOOTH_AUTH_REQUIRED` / `AOOTH_CREDENTIAL_INVALID`)                                               |
| User provider throws `UserAuthError("NOT_FOUND")`: the user does not exist  | `401 Not authorized` (`ARBAC_NOT_AUTHORIZED`), cause logged only                                                                                 |
| User provider or a role's scope function fails (database down, a bug)       | `500 Internal Server Error`, cause logged only                                                                                                   |
| No role of the user grants this `resource`/`action`                         | `403 Insufficient privileges for action "${action}" on resource "${resource}"` (`ARBAC_INSUFFICIENT_PRIVILEGES`, `params: { resource, action }`) |
| `@Public()` route, no token                                                 | Handler runs with null context (no 401, no 403)                                                                                                  |

The `code` on each body is what clients branch on and what a translator translates — see [Messages & Localization — error bodies](./messages#error-bodies).

### Errors of the user provider

A `401` tells the client that the session is over, so it is answered only when the caller is unknown. In your own `ArbacUserProvider`, throw `UserAuthError("NOT_FOUND")` for a user that does not exist, and let every other error through. An error of `getUserId()` always means that nobody is signed in: it is a `401`, unless it is an `HttpError` of your own.

```ts
import { ArbacUserProvider } from "@aooth/arbac-moost";
import { useAuth } from "@aooth/auth-moost";
import { UserAuthError } from "@aooth/user";
import { Injectable } from "moost";

@Injectable()
class MyArbacUserProvider extends ArbacUserProvider {
  override getUserId() {
    return useAuth().getUserId();
  }
  override async getRoles(id: string): Promise<string[]> {
    const user = await users.findOne({ filter: { id } }); // a database error → 500
    if (!user) throw new UserAuthError("NOT_FOUND"); // → 401
    return user.roles;
  }
  override getAttrs() {
    return {};
  }
}
```

- `UserService.getUser(id)` throws this error itself, so a provider built on it needs no code of its own.
- A plain `Error` for a missing user is a `500`: it cannot be told from a failure.
- [`AtscriptArbacUserProvider`](./atscript) gives a missing user no roles instead: the answer is `403`.
- The rule is the same for `useArbac().evaluate()` and `principal()` and for the [DB controllers](./db-controllers).

## `useArbac()` — the composable

```ts
const arbac = useArbac();
arbac.resource; // string  — resolved resource id
arbac.action; // string  — resolved action id
arbac.isPublic; // boolean — true if @Public()
arbac.getScopes(); // TScope[] | undefined — set by the interceptor on allow
arbac.setScopes(s); // back-channel used by the interceptor itself
arbac.evaluate(); // returns { allowed, scopes?, userId }
arbac.evaluateOrThrow(); // same but throws 403 on deny
arbac.principal(); // Promise<{ userId, roles, effectiveRoles, attrs(), attenuation? }>
```

::: warning `useArbac` is intentionally NOT a wook
Workflow events created via `WfTriggerProvider.handle()` carry the originating HTTP `EventContext` as `parent`. A wook cache would traverse the parent chain and replay the **HTTP request's** first-resolution `(resource, action)` tuple, silently bypassing the class-level `@ArbacResource` on the workflow controller. So `useArbac()` re-resolves metadata per call. The cost is a few mate reads per request — well under a millisecond.
:::

### Resource resolution chain

| Step | Lookup                                                                           |
| ---- | -------------------------------------------------------------------------------- |
| 1    | Method-level `arbacResourceId` mate (set by `@ArbacResource(...)` on the method) |
| 2    | Class-level `arbacResourceId` mate (set by `@ArbacResource(...)` on the class)   |
| 3    | Class-level `id` mate (set by Moost's `@Controller(id)`)                         |
| 4    | `constructor.name`                                                               |

Step 4 is the strict-by-default fallback. A bare `class FooController` with no decorators resolves to `resource = "FooController"`. **No global authorize interceptor will ever allow that** unless you wrote a role with `allow('FooController', '*')`.

### Action resolution chain

| Step | Lookup                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------- |
| 1    | Method-level `arbacActionId` mate (set by `@ArbacAction(...)`)                                                            |
| 2    | Method-level `atscript_db_action.name` mate (set by `@atscript/moost-db`'s declarative actions — deliberate side-channel) |
| 3    | Class-level `arbacActionId` mate                                                                                          |
| 4    | Method-level `id` mate                                                                                                    |
| 5    | The raw method name via `cc.getMethod()`                                                                                  |

The `atscript_db_action` read is how `AsArbacDbController` lets `@atscript/moost-db`'s declarative actions (`@Action('publish')`-style decorators) flow into ARBAC without you having to write `@ArbacAction` twice.

### `isPublic`

`mMeta.arbacPublic || cMeta.arbacPublic`. Both flags are written by [`@Public()`](./decorators) — the auth-moost decorator writes **both** `authPublic` and `arbacPublic` so a single decorator hides a route from both guards.

### `getScopes<TScope>(): TScope[] | undefined` / `setScopes(scopes)`

Reads and writes the per-event scopes slot keyed by `arbacScopesKey = key('arbac.scopes')`. The interceptor writes via `setScopes(...)`; handler code reads via `getScopes<TScope>()`.

```ts
@Get(":id")
@ArbacAction("read")
async read(@Param("id") id: string) {
  const scopes = useArbac().getScopes<MyScope>();
  return db.articles.find(id, { restrict: mergeScopes(scopes) });
}
```

For DB-backed CRUD, [`AsArbacDbController`](./db-controllers) auto-applies scopes inside its hooks — no explicit `getScopes()` call needed.

### `evaluate({ resource?, action? }?)`

Instantiates `ArbacUserProviderToken` and `MoostArbac` via `cc.instantiate(...)`, builds `{ id, roles, attrs: id => provider.getAttrs(id) }`, and calls `arbac.evaluate(...)`. Returns `{ allowed, scopes?, userId }`.

Throws if `resource` or `action` cannot be resolved through their resolution chains (i.e. you passed neither and the metadata is missing).

### `evaluateOrThrow(...)`

Identical to `evaluate(...)` but throws `HttpError(403, "Forbidden: ${r}/${a}")` on deny (`code: "ARBAC_FORBIDDEN"`, `params: { resource, action }`). Use it in handlers that perform a secondary ARBAC check against a different resource:

```ts
@Post("publish")
async publish(@Param("id") id: string) {
  await useArbac().evaluateOrThrow({ resource: "articles", action: "publish" });
  return articles.publish(id);
}
```

### `principal()`

Returns the current user as ARBAC sees it, read through your `ArbacUserProvider` — the same source `evaluate()` uses — so a handler or workflow step can use the user's roles or attributes without a second read of its own. Authorize with `evaluate()` / `evaluateOrThrow()`; when app logic needs a role check, use `effectiveRoles`:

```ts
await useArbac().evaluateOrThrow({ resource: "invites", action: "issue" }); // authorization

const { effectiveRoles, attrs } = await useArbac().principal<UserAttrs>();
const { tenantId } = await attrs(); // loaded on first call
const label = effectiveRoles.includes("owner") ? "Owner invite" : "Member invite";
```

| Field            | Value                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `userId`         | `provider.getUserId()`                                                                                                     |
| `roles`          | `provider.getRoles(userId)` — the roles the user **holds**, before credential attenuation                                  |
| `effectiveRoles` | The roles this request acts with: `roles` narrowed by `attenuation.roles` (all held roles when the attenuation names none) |
| `attrs()`        | `provider.getAttrs(userId)`, loaded on the first call                                                                      |
| `attenuation`    | `provider.getAttenuation()` when it narrows (`roles` / `attrs`); absent otherwise                                          |

Loaded fresh on every call, like `evaluate()` — a role change applies to the next call.

- **DON'T** decide on `roles`: an owner's token attenuated to `{ roles: ["member"] }` still lists `"owner"` there. `effectiveRoles` is `["member"]` for it.
- A claimed role the user does not hold never appears in `effectiveRoles`, even with `allowUnheldRoles` ("view as" narrows only through `evaluate()`).

## Per-request flow

```
HTTP request
   │
   ▼
authGuardInterceptor                  (GUARD; sets AuthContext)
   │
   ▼
arbacAuthorizeInterceptor             (GUARD; evaluates the handler's resource/action)
   │   │
   │   ├─ reads (resource, action, isPublic) from mate, like useArbac()
   │   ├─ instantiate(ArbacUserProviderToken).getUserId() → reads useAuth()
   │   ├─ provider.getRoles(userId), provider.getAttenuation()
   │   └─ MoostArbac.evaluate({resource,action}, {id,roles,attrs,attenuate})
   │       → { allowed, scopes }      (attrs → provider.getAttrs(userId), on first use)
   │
   ▼  on allow: setScopes(scopes); continue
       on deny:  HttpError(403)
       on UserAuthError("NOT_FOUND") from the provider: HttpError(401)
       on any other error: 500, cause logged
   │
   ▼
Handler — useArbac().getScopes<TScope>() reads back scopes
```

### One user read per HTTP request

The user the interceptor reads through your `ArbacUserProvider` is reused by a [DB controller's](./db-controllers) later checks in the same HTTP request, for example the `/meta` overlay, `$with` relations, `$actions`, `checkRefs` and a write's read-back.

- `useArbac().evaluate()` and `principal()` still read the user on every call. With a provider that reads its store on every call (`AtscriptArbacUserProvider` [reads once per request](./atscript#per-event-memoization)), a role change made during a request reaches them, but not the DB controller's checks, except for a resource/action pair the handler itself evaluates again with `evaluate()` after the change. The next request sees it.
- Workflow, CLI and other non-HTTP events read the user on every check: a workflow spans steps whose user may change.

## See also

- [Decorators](./decorators) — `@ArbacResource`, `@ArbacAction`, `@ArbacAuthorize`, `@Public()`.
- [DB Controllers](./db-controllers) — how `AsArbacDbController` consumes the scopes automatically.
- [Atscript Models](./atscript) — building the `ArbacUserProvider` from a `.as` annotated user type.
