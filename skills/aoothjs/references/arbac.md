# Permissions: roles, routes, checks in code

`@aooth/arbac` (roles, engine) and `@aooth/arbac-moost` (routes, tables). Table controllers and everything a scope can hold: [db-controllers.md](db-controllers.md). Tokens with fewer rights, own scope fields, scopes in your own code: [scopes.md](scopes.md).

## How it is decided

1. Role names that are not registered are ignored (one warning). No known role: refused.
2. **A deny wins, always**, however exact the allow is.
3. Without a rule that allows: refused.
4. The scopes of all rules that allow are added up (union). **A rule without a scope, or a scope `{}`, allows everything**, and makes the limits of the other rules void.

- `*` matches within one part of a dotted name, `**` anything. `.allow("**", "*")` leaves out actions with a dot. Case counts.
- No inheritance of roles, no priorities. Conditions go into the scope function.

## Write a role

```ts
// src/roles.ts
import { defineRole, defineTableAccess } from "@aooth/arbac";
import { type ArbacDbScope, MoostArbac } from "@aooth/arbac-moost";
import type { Order } from "./shop.as";

type Attrs = { region?: string | null };

const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    defineTableAccess<Attrs, ArbacDbScope<typeof Order>>("orders", {
      // For every part. `null`: this rule allows nothing
      scope: (user) =>
        user.region ? { filter: { region: user.region }, projection: { margin: 0 } } : null,
      read: true,
      write: { ops: ["update"], scope: () => ({ allowedFields: ["customer", "total"] }) },
      actions: { names: ["ship"], scope: () => ({ filter: { status: "paid" } }) },
    }),
  )
  .allow("reports", "monthly") // a route of your own
  .build();

export const arbac = new MoostArbac<Attrs, ArbacDbScope>();
arbac.registerRole(sales); // before the server starts; the same id replaces the role
```

| Function                                                  | Gives                                                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `allowTableRead(res, { scope }?)`                         | all reads                                                                                                     |
| `allowTableOps(res, ops, { scope }?)`                     | operations of the list: `read`, `meta`, `insert`, `update`, `replace`, `remove`                               |
| `allowTableWrite(res, { scope }?)`                        | all writes **and all reads**                                                                                  |
| `allowTableAction(res, name or names, { scope }?)`        | row actions (`@DbAction`)                                                                                     |
| `defineTableAccess(res, { scope, read, write, actions })` | parts with a scope each                                                                                       |
| `denyTableOps(res, ops)`                                  | takes operations away from everybody with the role                                                            |
| `definePrivilege<Attrs, Scope>()((…args) => rules)`       | your own function for `.use()`; note the two calls. A rule is `{ resource, action, scope?, effect?: "deny" }` |

Rules:

- **One call per table and role.** `allowTableRead(…, { scope })` next to `allowTableWrite(…)` without a scope opens the table for reading.
- In `defineTableAccess` the `filter` and `check` of a part and the shared ones must both hold; of every other key (`projection`, `allowedFields` …) the part's wins. `write: true` = insert, update, replace, remove.
- **A missing attribute: return `null`, never put it into a filter.** `{ shop: null }` finds the rows without a shop, `{}` finds all.
- **A scope function must not be `async`**: every request with it is a `500`. Load what it needs with the attributes of the user.
- **A key that nobody knows is a `500`** on table controllers, `@DbAction` and `useArbacDbScope()`. Register own keys with `registerScopeFields()` ([scopes.md](scopes.md#own-scope-fields)).
- TypeScript checks the keys of a scope only with the types at each function, `allowTableRead<Attrs, ArbacDbScope<typeof Order>>(…)`. **No type checks column names**: a misspelled `projection: { margn: 0 }` hides nothing (one line in the log). Prefer lists with `1`: they also hide columns that you add later. `0` and `1` in one projection are a `500`.
- `projection` limits reading only. Writes need `allowedFields`.
- Deny seldom. `.deny("orders", "delete")` denies nothing: the actions are `remove` and `removeComposite`. Use `denyTableOps`: `remove` covers both, `update` covers `PATCH` and `PUT`.
- Never combine two filters with spread; use `conjoinScopeFilters(a, b)`.
- Do not freeze roles.

| Request                                              | Action                                               | Operation      |
| ---------------------------------------------------- | ---------------------------------------------------- | -------------- |
| `GET /query`, `/pages`, `/one/:id`, `/one?…`, `/geo` | `query`, `pages`, `getOne`, `getOneComposite`, `geo` | `read`         |
| `GET /meta`, `/meta/form/…`                          | `meta`, `metaForm`                                   | `read`, `meta` |
| `POST`, `PATCH`, `PUT`                               | `insert`, `update`, `replace`                        | the same       |
| `DELETE /:id`, `DELETE ?…`                           | `remove`, `removeComposite`                          | `remove`       |
| `POST /actions/<name>`                               | the name in `@DbAction`                              |                |

A form that only inserts needs `["insert", "meta"]`.

## Several roles

**Rows and columns add up separately.** `sales` (own region, all columns) with `support` (all rows, one column) reads all columns of all rows. Hide the same columns in all roles of a table, or give one role per person, or make a second controller with its own resource: `@TableController(Order, { prefix: "support-orders", canonical: false }) @ArbacResource("support-orders")`.

| Key                                         | Together                                                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `filter`, `check`, `projection`, `controls` | what one role allows. A role **without** the key lifts the limit                                                                                |
| `allowedFields`                             | the lists added up. A role without a list adds nothing, so a second role can make a user write **less**: give all writing roles a list, or none |
| `set`                                       | all values; the role later in the user's list wins                                                                                              |
| `nestedWrites`                              | added up                                                                                                                                        |
| `checkRefs`                                 | only when every role asks for it                                                                                                                |
| `with`                                      | of the roles that name the relation                                                                                                             |

A role takes part only if it allows the action.

Test without a server: `effectiveScope(normalizeScopes(await arbac.evaluate({ resource, action }, { id, roles, attrs }))!)`. Mistakes in a scope show at the first request, not at the start: try each role with one allowed and one refused request.

## Roles and attributes of the user

- `@arbac.role` marks the column with the role names (one; `AoothArbacUserCredentials` has it on `roles`), `@arbac.attribute` the columns that scopes may read. An empty column is `null` on SQL.
- `AtscriptArbacUserProvider` reads them once per request ([getting-started.md](getting-started.md#wiring)); a role that changes counts from the next request. Options: `super(User, table, { extraSelect: ["username"], cache })`; override `extractAttrs(user)`, `extractRoles(user)`.
- It finds the id by `@arbac.userId`, then `@db.table.preferredId.uniqueIndex`, then `@meta.id`. With a preferred id on the user table everybody gets a `403`: mark the id with `annotate User { @arbac.userId id }`.
- Roles in a table of their own: extend `AoothUserCredentials`, put `@arbac.role @db.rel.from` on `roles: UserRole[]`, and `@arbac.userId` on the column of `UserRole` with the role name. You write these rows yourself.
- Cache over requests: `new ArbacUserRecordCache({ ttlMs: 5_000 })` (from `@aooth/arbac-moost/atscript`), passed as `cache`, with `users.onUserWrite((id) => cache.invalidate(id))`. It hears only `UserService` in this process: a role taken away otherwise works up to `ttlMs` longer.
- A provider without Atscript extends `ArbacUserProvider`: `getUserId()`, `getRoles(id)`, `getAttrs(id)`. An error in `getUserId()` is a `401`; `new UserAuthError("NOT_FOUND")` in the others is a `401`, any other error a `500`. Share one read per request with `this.once(id, () => load(id))` (two different reads need two keys: `id`, `limits:${id}`; emptied when a late body is in, before the app's own `onLateBody()` checks that were set after it), not with a cache of your own (`cachedBy`): that one keeps the old roles when a late request body or `useArbac().refresh()` asks again.

## Protect routes

`app.applyGlobalInterceptors(authGuardInterceptor(), arbacAuthorizeInterceptor)`. Then a route that no role allows is a `403`, also one that you add later. **Without the global interceptor `@ArbacResource` does nothing** on your own controllers, and a route that you add to a table controller is open.

```ts
import { ArbacAction, ArbacResource, useArbac } from "@aooth/arbac-moost";
import { Get } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("reports")
@ArbacResource("reports")
export class ReportsController {
  @Get("monthly")
  @ArbacAction("read")
  async monthly() {
    const { allowed } = await useArbac().evaluate({ resource: "reports", action: "margins" });
    return allowed ? { total: 1380, margin: 406 } : { total: 1380 };
  }
}
```

- Resource: `@ArbacResource` on the method, on the class, `@Id` of the class, class name. Action: `@ArbacAction` on the method, `@DbAction` name, `@ArbacAction` on the class, `@Id` of the method, method name. The path does not count.
- `@Public()` (from `@aooth/auth-moost`) switches off sign-in **and** permission. The ready routes of table controllers still ask the roles; own routes on such a controller are open then.
- No permission for "everybody signed in": give a common role in `extractRoles()`.
- Each step of a flow is checked by itself: the same `@ArbacResource` and `@ArbacAction` on the flow and on every step, or `@Public()`.
- `401` nobody signed in (`ARBAC_NOT_AUTHORIZED`), `403` no role allows it (`ARBAC_INSUFFICIENT_PRIVILEGES`), `500` roles cannot be loaded or a role has a mistake (log).
- WebSocket messages, commands and [tools of AI assistants](authorization-server.md#tools-for-assistants) are checked too. A refused message answers `{ code: 500, message: "Internal Error" }`.
- `@ArbacAuthorize()` installs the check for one class or method, in an app that must not have it globally.

Permissions of the bundled parts:

| Rule                                                                       | For                                                   |
| -------------------------------------------------------------------------- | ----------------------------------------------------- |
| `.allow("auth.change-password", "self")`, `.allow("auth.add-mfa", "self")` | own password, own second factor                       |
| `.allow("auth.sessions", "read")`, `"revoke"`                              | own sessions                                          |
| `.allow("auth.sessions", "readAny")`                                       | the sessions of **every** user                        |
| `.allow("auth.invite", "start")`                                           | invite, without a role                                |
| `.allow("auth.invite", "assign:sales")`                                    | give the role `sales`; it must be in `invitableRoles` |

Never `"*"` on `auth.sessions` or `auth.invite`.

## In a handler

- `useArbac().evaluateOrThrow({ resource, action })`: `403 ARBAC_FORBIDDEN`. Without names: the permission of the route. The user is read once per request; `refresh()` first reads the roles again.
- **A scope does nothing by itself.** In a route of your own apply it: `const scope = await useArbacDbScope<typeof Order>()`, then `table.findMany({ filter: scope.filter(own) })`; columns and writes: [db-controllers.md](db-controllers.md#own-routes). Never take only `getScopes()[0]`.
- `const { userId, effectiveRoles, roles, attrs } = await useArbac().principal<Attrs>()`. Decide by `effectiveRoles`, never by `roles`: a token with fewer rights still has all of them there. Better ask for a permission.

## Audit log

Nothing is written by itself. Two interceptors with priority `TInterceptorPriority.BEFORE_ALL` (`defineAfterInterceptor`, `defineErrorInterceptor`) see all requests, refused ones too. Record only `current().get(eventTypeKey) === "http"`: interceptors also run for each step of a flow. Unknown addresses arrive as resource `Moost` without an action. Sign-ins come from `afterLogin()`, wrong passwords from a `UserService` subclass. Never save the typed name or the query string. Recipe: <https://aooth.moost.org/moost/audit>.

## Types from the roles

`npx aoothjs-arbac-codegen --roles src/role-list.ts --output src/generated/permissions.ts` writes `Resource`, `Action`, `ResourceActionMap`. The file exports the built roles as `roles` or by default, and must load in plain Node.js (22.18 for TypeScript, no `.as` import, `import type` for types). Names with a wildcard are left out; a resource with only such actions gets `string`. From code: `generateResourceTypes(extractResourceActions(roles))`.

## Without Moost

```ts
import { Arbac, defineRole, effectiveScope, normalizeScopes } from "@aooth/arbac";

type Attrs = { region: string };
type Scope = { filter?: { region: string } };

const arbac = new Arbac<Attrs, Scope>();
arbac.registerRole(
  defineRole<Attrs, Scope>()
    .id("sales")
    .allow("orders", "read", (user) => ({ filter: { region: user.region } }))
    .build(),
);

export async function ordersFilter(user: { id: string; roles: string[]; attrs: Attrs }) {
  const answer = await arbac.evaluate({ resource: "orders", action: "read" }, user);
  const scopes = normalizeScopes(answer);
  if (!scopes) throw new Error("Not allowed"); // your 403
  return effectiveScope(scopes).filter; // undefined: all rows
}
```

`attrs` may be a function `(id) => attrs`, also async. Use resource names from a fixed list, never one per row.

Docs: https://aooth.moost.org/arbac/ · https://aooth.moost.org/moost/arbac-authorize · https://aooth.moost.org/moost/atscript · https://aooth.moost.org/moost/check-in-code · https://aooth.moost.org/arbac/several-roles
