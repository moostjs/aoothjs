# DB Controllers

This page documents `AsArbacDbController<T>` and `AsArbacDbReadableController<T>` — the `@atscript/moost-db`-derived controllers that auto-apply ARBAC scopes to CRUD endpoints. **The package does not own role/privilege storage** — there are no tables or migrations here. The controllers are pure hook overlays on top of `@atscript/moost-db`'s base classes.

## When to use them

Use `AsArbacDbController<T>` when:

- You expose a `.as`-annotated DB table over HTTP via `@atscript/moost-db`.
- You want ARBAC's `scope.filter` / `scope.projection` / `scope.set` / `scope.allowedFields` / `scope.controls` to be enforced automatically on every read / write / delete — without per-handler `getScopes()` plumbing.

The bound model may also be a table's read model — a [`@db.view.writable`](https://db.atscript.dev/views/writable-views) view: reads go through the view, writes to its table (see [Writable views](#writable-views)).

Use `AsArbacDbReadableController<T>` when:

- The same, but read-only (view controllers, joined-table projections).

## `AsArbacDbController<T>` extends `AsDbController<T>`

The class wires these protected hooks of `@atscript/moost-db`'s base controller:

| Hook                                    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prepareRequest(ctx)`                   | Runs first on every endpoint. Reuses the scopes the authorize interceptor cached, else evaluates the handler's resource/action itself. A deny is a **403**. On reads it also resolves the `$with` relation policy — for the `$with` entries and the relations the client filter's [relational predicates](#relational-filter-predicates-some-none) name. See [Fail-closed](#fail-closed-every-endpoint).                                         |
| `transformFilter(filter)`               | Merges the user filter with the **UNION of scope filters** as `$and: [merged, userFilter]` (never object spread). Also the row overlay of `/one`, `DELETE` and `@DbAction` ids. On a route that skipped `prepareRequest`, evaluates lazily; a deny returns a match-nothing filter (`{ $or: [] }`).                                                                                                                                               |
| `transformProjection(projection)`       | Unions per-scope `projection` whitelists and narrows the user `$select` (array inclusion or object exclusion) to its intersection with that union: `$select=a` under a scope that shows only `a.b` (or hides `a.c`) returns just `a.b`. An excluded nested object or array goes whole.                                                                                                                                                           |
| `transformRelationFilter(path, filter)` | The operand of a client [relational predicate](#relational-filter-predicates-some-none) (`ticket=$some(…)`) ∧ the row filter of the related rows the caller may see there — the same policy `$with` of that relation applies.                                                                                                                                                                                                                    |
| `validateControls(controls, ...)`       | Runs the parent validator; then invokes `enforceControlsPolicy(unionControlsPolicy(scopes), controls)`. Violations throw `HttpError(403)`. Gates judge the controls the client sent, at every `$with` level.                                                                                                                                                                                                                                     |
| `applyMetaOverlay(meta)`                | For `/meta`, evaluates ARBAC in parallel for every declared action and CRUD op, filters `meta.actions` and `meta.crud` so the UI only sees ops the caller can invoke — then **prunes the field surface** (`fields`, the serialized `type`, `relations`, `versionColumn`) to the union of the allowed read ops' scope projections; marks fields a write cannot change [`readOnly`](#allowedfields-and-set). Memoized per-class action-meta map.   |
| `authorizeForm(name, actions)`          | `GET /meta/form/:name` serves a form only if the caller may run at least one action that takes it as input. Otherwise the response is the unknown-form 404.                                                                                                                                                                                                                                                                                      |
| `actionRowScope(name, ctx)`             | The rows the `@DbAction` `name` may run on: the filter of the caller's grant on that action. Enforced by the action gate, reflected in `$actions` and `GET /meta/actions/:id`. `ctx` (the candidate rows) is passed through but not consulted — see [Bounding an action by its candidate rows](#bounding-an-action-by-its-candidate-rows).                                                                                                       |
| `actionFieldVisible(name)`              | The fields the `disabled` rule of the `@DbAction` `name` is judged on where several actions are listed (`$actions`, `GET /meta/actions/:id`): those the caller's grant on that action shows. Next to rows of a read, only fields the read shows as well.                                                                                                                                                                                         |
| `allowedActions(names)`                 | The row-level actions `$actions` and `GET /meta/actions/:id` list: the ones the caller holds a grant on, by the `/meta` overlay's rule, without building the overlay.                                                                                                                                                                                                                                                                            |
| `hasField(path)`                        | Scope-aware field visibility — moost-db's visibility hook, consulted at every gated query position: paths outside the read-scope projection union — or, inside a `$with` sub-query, outside the [relation's policy](#per-relation-with-recursive) — answer `false`, so any reference to a hidden field gets the **identical** `Unknown field "x"` 400 a nonexistent field gets. See [Column-scope security floor](#column-scope-security-floor). |
| `onWrite(action, data)`                 | Rejects [nested writes](#nested-writes) the scopes don't opt in, then applies `allowedFields` / `set` (see [`allowedFields` and `set`](#allowedfields-and-set)).                                                                                                                                                                                                                                                                                 |
| `keptOnReplace(action)`                 | The fields a `PUT` keeps as stored where the body carries no value: everything `allowedFields` and `set` do not cover. No whitelist → a plain replace.                                                                                                                                                                                                                                                                                           |
| `guardWrite(ctx)`                       | Inside the write's transaction: **USING** — every update / replace target's pre-image must match the scope `filter`. Without a real transaction it also runs **WITH CHECK** before the write.                                                                                                                                                                                                                                                    |
| `guardRemove(ctx)`                      | Inside the delete's transaction: USING for the row being deleted.                                                                                                                                                                                                                                                                                                                                                                                |
| `checkWrite(ctx)`                       | After the write, inside its transaction: **WITH CHECK** — every written row must match the scope `check`. A failure rolls the write back.                                                                                                                                                                                                                                                                                                        |

::: tip A scope projection removes fields from EXISTENCE, not just from rows
With a constrained read projection, `/meta` does not advertise the hidden fields (a table UI cannot even offer them as columns, and secret-bearing column NAMES do not leak), and referencing one anywhere in a query (`$select`, a filter, a sort, a group, an aggregate) is indistinguishable from referencing a field that was never declared — see [Column-scope security floor](#column-scope-security-floor). PK + `preferredId` always stay visible — reads always return them (projection widening / id addressing). Unscoped read grants keep the full field envelope. Relations and their nav types follow the `$with` policy (see [Per-relation `with`](#per-relation-with-recursive)): a declared `with.<rel>` sub-scope, else the caller's own grant on the related table — none → the relation is dropped. A `ref` to a hidden field or an unreadable table is stripped.

The search surface is pruned by moost-db itself (under the overridden `hasField`): a `searchIndexes` entry that reads a hidden field is dropped and `searchable` / `vectorSearchable` / `geoSearchable` turn off when the default index reads one. The ARBAC overlay does not prune it a second time for field visibility: `search` / `index` / `vector` stay in `crud.query` / `crud.pages` and `crud.geo` stays — read the flags. The `controls` policy still narrows them (see [`/meta`: capabilities](#meta-capabilities-and-value-help-bindings)). Each `crud` op is evaluated as the handler(s) serving it: `one` via `getOne` / `getOneComposite`, `remove` via `remove` / `removeComposite` (allowed when any is), the rest by name. An action is evaluated with the same id `useArbac` uses for its handler (`@ArbacAction`, else the `@DbAction` name, never the method `@Id`). If several methods declare it, it is allowed when any of them is. A class-level `@DbActions` / `@DbRowActions` entry has no handler method, so it is evaluated as the controller's resource plus the entry name. The same rule applies in `$actions`, `GET /meta/actions/:id` and `/meta/form/:name`.
:::

### `/meta` projection memo

The overlay memoizes the pruning. Every grant behind `/meta` (actions, crud ops, read and write scopes, relations, `ref` targets) is still evaluated on every request; only the pruning of the cached envelope by those decisions is reused. The memo key is the evaluated visibility decisions — never the user, the token, row filters or a JSON of the scopes — so two callers share a projection only when every decision `/meta` depends on is equal, and an admin role edit or a re-login with another role shows on the next request.

```ts
const arbac = (await getMoostInfact().get(MoostArbac)) as MoostArbac<UserAttrs, ArbacDbScope>;
arbac.setMetaMemo({ max: 32 }); // projections kept per envelope (default 64, LRU)
arbac.setMetaMemo(false); // prune every /meta afresh
```

- Memoized projections are returned through moost-db's `stableMeta()`, so moost-db's own later `/meta` steps (the pruning of host-computed fields, the search-index narrowing of the overridden `hasField`, the mount path) reuse their output too. A repeated `GET /meta` with the same decisions is sent from JSON serialized once, with a weak `ETag`, and a matching `If-None-Match` gets `304`. The `ETag` is a hash of the final bytes, so a role that sees a different body always gets a different one. The headers follow moost-db's [`metaHttpCaching()`](https://db.atscript.dev/http/customization#metahttpcaching) (default `Cache-Control: private, no-cache`, `Vary: Authorization, Cookie`). Override it to return `false` to send no `ETag` at all; no tag is matched then, and only `If-None-Match: *` still gets `304` (wooks answers `*` for every `GET` `200`). Only a controller's first `/meta` (after start, or after its envelope is rebuilt) is pruned uncached; from then on each new set of decisions is memoized on its first request.
- **Never mutate a `/meta` object an overlay returned** (the existing `applyMetaOverlay` contract): a memoized one is shared and deep-frozen.
- A request whose decisions cannot be keyed exactly is pruned afresh, uncached: a one-sided `with.<rel>` sub-scope of a credential attenuation, or a scope piece holding a function or a symbol-keyed property.

::: warning `$and: [scope, user]`, never object spread
A user filter may constrain the same field as the scope. Merging via `{ ...scope, ...userFilter }` lets the user's value **replace** the scope's — a reader scoped to `tenantId: 'a'` who asks for `tenantId: 'b'` would be served tenant b's rows. `$and` intersects instead, so the contradiction matches nothing.

Prefer `conjoinScopeFilters(scope, userFilter)` from `@aooth/arbac` over hand-rolling the wrap: it owns this invariant and treats an empty side as the identity.
:::

### Write pipeline

A write runs these checks, in order:

| Step                         | Rule                                                                                                                                                       | Failure                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `prepareRequest`             | The caller holds a grant for the write action.                                                                                                             | 403                                             |
| `onWrite` — nested writes    | No nav-prop key, at any level, unless a scope lists its path in `nestedWrites`; a nested to-one object may not set a foreign key the caller may not write. | 403 `Nested writes through "x" are not allowed` |
| `onWrite` — fields           | `allowedFields` whitelist + `set` overlay. A `PUT` keeps the stored value of every field the whitelist leaves out.                                         | Fields dropped; marked `readOnly` in `/meta`    |
| `guardWrite` / `guardRemove` | **USING**: the stored row (by exact primary key, read inside the transaction) matches the scope `filter`.                                                  | 404 `NOT_FOUND`, the body of a missing row      |
| `guardWrite` — `checkRefs`   | Opt-in: every FK the write sets references a row the caller can read on the target table.                                                                  | 403 `Referenced row "x" is outside your scope`  |
| `checkWrite`                 | **WITH CHECK**: every written row matches `check` (default: `filter`; `{}` = off).                                                                         | 403 `Row outside your write scope`, rolled back |

- **Every targeted row must pass.** A bulk PATCH / PUT with one out-of-scope row is a 404, and nothing is written. Duplicate ids count once.
- **USING and WITH CHECK are different questions.** USING asks "may you touch this row?"; WITH CHECK asks "is the result still yours?". A tenant-scoped writer can edit their rows but cannot insert into, or move a row to, another tenant.
- **A grant that names a field the table does not have fails closed.** A write grant whose `filter` or `check` names a missing field answers `403` before the write, on every ARBAC DB controller and in the `useArbacDbScope().writeOptions()` guard.
- **`check` overrides the default.** `{ filter: { tenant }, check: { status: { $ne: "archived" } } }` lets the writer move rows between tenants but never archive one. `check: {}` turns WITH CHECK off. Across roles, a row passing any role's check passes.
- **A forbidden row is refused before the write.** An insert's rows are evaluated against `check` in memory before the write whenever the evaluator can model it and the row carries every field `check` reads. A forbidden row then answers 403, including one whose key already exists: a forbidden duplicate answers 403, not 409, so the status is no existence probe. A permitted duplicate still answers 409. **Residual:** a `check` the evaluator cannot model (a relational predicate, `$regex`) or that reads a column the row omits (a database default or generated value) is decided only by the post-write check, so a forbidden duplicate of such a row can still answer 409.
- **A stale version answers 409 with the row's `currentVersion`**, also when the read grant hides the version column: whoever may write a row may learn its version.
- **Deletes** are scoped twice: moost-db pins the id among the rows the remove scope's `filter` admits, and `guardRemove` re-checks the stored row.

::: warning Adapters without transactions (in-memory, standalone MongoDB)
A post-write check cannot roll back there, so the controller checks **before** the write. It evaluates `check` in memory:

- An insert / replace row is checked as sent.
- An update patch is checked against the stored row plus the patch. Every field `check` references must be untouched or set to a plain value.

Everything else is a **403** (fail closed): an operator (`$inc`, array ops) or a nested object over a checked field, or an operator outside `$eq` / `$ne` / `$in` / `$nin` / `$gt(e)` / `$lt(e)` / `$exists` / `$and` / `$or` / `$not` (e.g. `$regex`) in `check`.
:::

### Returning the inserted row (`Prefer: return=representation`)

A single-object `POST /` that sends `Prefer: return=representation` can get the stored row back as `row`, with server defaults and `set` values filled in. It is off by default. Turn it on per controller:

```ts
@TableController(Comment)
@ArbacResource("comments")
export class CommentsController extends AsArbacDbController<typeof Comment> {
  protected returnRepresentation(): boolean {
    return true;
  }
}
```

The read-back calls the controller's own `getOne` handler (`getOneComposite` for a composite key), so an overridden handler body runs too. It runs with the caller's **read** grant on that handler, not the insert grant. A method-level `@ArbacAction` / `@ArbacResource` on the handler decides which grant. The result is exactly what `GET /one/:id` would answer the same caller:

| The caller's grant on the `/one` handler  | Response                                                       |
| ----------------------------------------- | -------------------------------------------------------------- |
| None (an insert-only role)                | `{ insertedId }` without `row` or `Preference-Applied`; no 403 |
| A row `filter` the new row does not match | `{ insertedId }` without `row` or `Preference-Applied`         |
| A `projection` that hides fields          | `row` without those fields, plus `Preference-Applied`          |
| An unrestricted read                      | The full row, plus `Preference-Applied: return=representation` |

- **The insert always stands.** A read-back that is denied or fails, including a scope predicate that throws, never turns the insert into an error. The failure is logged as a warning, and the response is the plain `{ insertedId }`.
- **Method-level interceptors switch the read-back off.** A direct call does not run interceptors or guards declared on the `getOne` / `getOneComposite` method (for example `@Intercept(...)` or `@Authenticate(...)` on an override). When the handler carries any, the response is the plain `{ insertedId }`. Class-level and global interceptors already ran for the insert request.
- **Hooks see the read grant during the read-back.** Use `useArbacDbScope()` (or `cachedRequestScopes()`) in a hook: it answers the read scopes while the row is read, and the insert scopes again afterwards. `useArbac()` (`resource`, `action`, `getScopes()`) and `useControllerContext().getMethod()` still report the insert handler.
- **Without the opt-in the header is ignored.** The response is the plain `{ insertedId }`.

#### Reading inside a write handler override

A read (`/one`, `/query`, `/pages`, `/geo`) that runs inside a `POST`, `PUT`, `PATCH` or `DELETE` handler of an ARBAC DB controller answers **403**: run with the write grant, it could show rows and fields the caller's read grant hides. The 403 comes after the write has committed.

To answer the written row from a write override, read it with `readBackUnderReadGrant`. It runs the read with the caller's read grant on the `/one` handler and returns `undefined` when that grant does not allow the read:

```ts
import { readBackUnderReadGrant } from "@aooth/arbac-moost";

@TableController(Task)
@ArbacResource("tasks")
export class TasksController extends AsArbacDbController<typeof Task> {
  @Patch("")
  async update(@Body() payload: { id: string }) {
    await super.update(payload);
    const row = await readBackUnderReadGrant(payload.id, () => this.getOne(payload.id, ""));
    return { row: row ?? null };
  }
}
```

### Nested writes

A write payload that carries a nav prop (`TO` / `FROM` / `VIA`) is a **403** unless a write scope lists that relation in `nestedWrites`. This covers `{ owner: {...} }`, `{ comments: [...] }` and patch operators like `{ tags: { $insert: [...] } }`, at every level of the payload. Bulk payloads are checked row by row.

```ts
allowTableWrite("projects", {
  scope: () => ({ filter: { tenant: "a" }, nestedWrites: ["notes", "notes.attachments"] }),
});
```

- **One entry, one relation, by its path.** `notes` allows writes through `notes` only. A relation of a note is an entry of its own (`notes.attachments`), next to the entry of the relation it is reached through; without it the request is refused with that path: `Nested writes through "notes.author" are not allowed`. A relation that leads back to the parent's own table is no exception.
- **List a relation only when the role may edit the rows of the related table in general.** The parent's `filter` does not reach them: a `PUT`, or a `$replace` in a `PATCH`, that names a row by its key through a listed to-one or many-to-many relation overwrites **any** row of the related table, linked to the parent or not, and `$insert` creates or links one.
- **Being listed is the permission, also under a whitelist.** `{ allowedFields: ["title"], nestedWrites: ["comments"] }` lets the caller write `title` and the comments: a relation in `nestedWrites` needs no entry in `allowedFields`, and leaving it out there does not forbid it. An entry below a to-one relation (`owner.name`) narrows what a `PATCH` writes through it to those fields. An insert needs the related row's key and required fields listed too. A `PUT` writes the related row whole, so it is a 403 when only a part of the relation is listed.
- **A nested to-one object of an insert or replace also writes its foreign key.** `{ title, owner: {...} }` sets `ownerId`, so it is the same 403 when `set` pins `ownerId` or `allowedFields` leaves it out. `check` and `checkRefs` judge the key the nested object sets; a key only the database can generate is refused by a `check` that reads it, and by `checkRefs`, since the new row is not one the caller can read yet. A `PATCH` never changes the foreign key through a nested object: it edits the row the stored key references.

- **The table opts in as well.** Creating or changing a related row also needs [`@db.depth.limit`](https://db.atscript.dev/relations/deep-operations#depth-limit) 1 or more on the table, whichever kind the relation is; without it the request is a **400** `DEPTH_EXCEEDED`. Linking by key needs no annotation.
- **Opt-in only.** An unrestricted scope (`{}`) does not allow nested writes. Across roles the listed relations union; a [credential](/arbac/attenuation) can only narrow them.
- **Parent authority.** The related rows are written under the PARENT scope. The related table's own ARBAC policy, `filter`, `set` and `check` are not applied to them. Opt a relation in only when the parent's policy is enough for its rows.
- **`/meta` follows the same rule.** A relation is never offered as writable unless a write scope lists it: one the caller cannot read but may write through keeps its nav type in `/meta`, stamped `db.writeOnly`, with only those relations behind it that are listed too; any other hidden relation is dropped.

### FK target checks (`checkRefs`)

The row `filter` / `check` constrain the row being written, not the rows its foreign keys point at. A tenant-scoped writer can still set `projectId` to another tenant's project. `checkRefs` closes that: each listed FK must reference a row the caller can **read** on the target table.

```ts
allowTableWrite<UserAttrs, ArbacDbScope<typeof Task>>("tasks", {
  scope: (attrs) => ({
    filter: { tenantId: attrs.tenantId },
    set: { tenantId: attrs.tenantId },
    checkRefs: ["projectId"], // or the TO relation name ("project"), or `true` for every FK
  }),
});
```

- **What is checked.** Insert and replace rows, also when a nested to-one object sets the FK; update patches only when they touch the FK. A null or absent FK is skipped. A bulk write costs one `count` per FK, inside the write's transaction.
- **"Can read" = the caller's own `query` grant on the target's ARBAC resource**, found through the target table's registered ARBAC DB controller (the same rule as [`$with`](#per-relation-with-recursive)). No registered controller, or no read grant there → 403. So is a missing target row.
- **Union across roles: every scope must enable it.** Write scopes are additive, so a role without the flag grants unconstrained writes of that FK.

  | Roles (each a write scope on `tasks`)     | `projectId` checked? |
  | ----------------------------------------- | -------------------- |
  | `member: { checkRefs: ["projectId"] }`    | yes                  |
  | `member` + `auditor: { checkRefs: true }` | yes                  |
  | `member` + `importer: {}` (no flag)       | **no**               |

  A [credential](/arbac/attenuation) enforces what either side (user or credential) enforces.

- **Handler-side writes** (a `@DbAction` that calls `this.table.insertOne`) skip `guardWrite`. Pass [`useArbacDbScope()`](#custom-routes-usearbacdbscope)`.writeOptions(this.table)` to the write — it runs the same check (with that action's scopes) inside the write's transaction. `scope.assertRefsInScope(this.table, [row])` is the standalone check.
- **FK values that are class instances** (a Mongo `ObjectId`, a `Date`) are referenced values; a plain object or an array in an FK field (an operator shape) is a 403.
- **A name that is neither an FK field nor a TO relation** throws on the first write (configuration error, 500).

### `allowedFields` and `set`

`allowedFields` entries are paths:

| Entry          | Payload `{ profile: { name, tenant } }` keeps    |
| -------------- | ------------------------------------------------ |
| `profile`      | The whole `profile` object                       |
| `profile.name` | `{ profile: { name } }` — other nested keys drop |

- **`PUT` never changes a field the whitelist leaves out.** It replaces the fields the caller may write: a value sent for one is written, a missing one is reset to its default or empty value. Every other field keeps what is stored, whether the body carries it or not, and may be left out even when the model requires it. A form can therefore send a whole row back. Under `profile.name` a `PUT` that sends `profile` writes `name` (or resets it, when the object lacks it) and keeps the rest; one that leaves `profile` out, or sends no object for it, keeps it whole. A `profile` listed whole is a field like any other: left out, it is reset. A value stored as one unit (an array, `@db.json`, `@db.encrypted`, a union of objects) is written whole or kept whole. Without a whitelist the caller may write every field, so a `PUT` resets every field the body leaves out, those the read scope hides included.
- **PATCH replaces a nested object as a whole** unless the field is `@db.patch.strategy 'merge'`. So on PATCH, a dotted entry only works under a merge block. Under a replace block the partial object is dropped: writing it would clear the non-whitelisted leaves.
- **Always kept:** the `@db.column.version` column and `$cas`, so optimistic concurrency works under any whitelist. An insert also keeps the primary key and `preferredId`; an update or replace keeps only the fields that locate its row. See [Identifier auto-preservation](#identifier-auto-preservation).
- **A dotted `set` key** (`set: { "profile.tenant": "a" }`) sets the nested path and merges into the payload's object. On PATCH it never adds a replace block the payload doesn't carry, so the stored block is not cleared. On `PUT` it sets that part and keeps the parts the caller may not write; when the body leaves out an object the whitelist lists in part, the rest of that object stays as stored too. One bulk `PUT` cannot do both to the same field: rows that leave `profile` out next to rows that send it without `profile.name` are a **400** `ARBAC_MIXED_REPLACE`, so send them in separate requests. Below a value stored as one unit (`@db.json`, `@db.encrypted`, a union of objects) that the caller may not write, the key is skipped: the value is kept whole.
- **`/meta` marks the fields a write drops or overwrites `readOnly`.** For a caller with a write grant (with or without a read op), a field it can read but no write op writes carries `fields[path].readOnly: true`: a field outside every op's `allowedFields`, or a field that `set` pins (or pins an ancestor of) in every op that writes it. Forms render it read-only and never send it, so a required field that `set` fills does not block a create form. Each write op counts on its own, and `remove` writes no field: an unrestricted `insert` next to an `update` whitelisted to `title` marks nothing, and a field that only one op may write is not marked. The primary key, `preferredId` and the version column are never marked, even when `set` pins them (a form addresses the row with them; the server overwrites a pinned value). A unique column outside the whitelist is marked: a write keeps it only to locate the row. A caller without a write grant gets no marks. The server's own marks (derived, computed and host-computed fields, a writable view's own fields) are kept.
- **`/meta` does not offer `set` fields as inputs.** The server overwrites whatever a client sends to a field the write scopes pin via `set` (or anything under it), so it is never a write affordance: a forced field the caller cannot read is removed from `/meta` (`fields` and `type`); a forced field the caller can read stays, marked `readOnly` (above) and with its type node stamped `meta.readonly: true` so forms render it read-only. A caller with no read op (an insert-only form) gets the whole field surface; its forced fields are stamped `meta.readonly: true` too. A value-help fill (`@ui.valueHelp.fill`) into a forced field is removed from the binding: a pick writes `meta.readonly` fields and would otherwise show a value the server overwrites. A fill into a field `/meta` does not serve is removed too.
- **Create-only and update-only fields.** A `set` key is skipped in a write that may not set its field — a [`@db.writable.create`](https://db.atscript.dev/api/write-lifecycle) field on an update or replace, a `@db.writable.update` field on an insert — so a tenant pin on a create-only `tenantId` is written by the insert and leaves updates alone, also under `unwritable: "reject"`. `/meta` marks such a field `readOnly` when every op the caller may write it through is one its flag forbids (a role that may update but not insert sees a create-only field read-only), or when `set` pins it in every op that may write it (see above); otherwise it stays unmarked and forms read the flag per mode. A patch addresses its row by the primary key or by the create-only key column it sends: a skipped pin does not complete a unique key that includes it.

### Writable views

Bound to a [`@db.view.writable`](https://db.atscript.dev/views/writable-views) view that extends its table, `AsArbacDbController` is moost-db's [combined controller](https://db.atscript.dev/http/writable-views): one endpoint reads view rows and writes table rows.

```ts
import { AsArbacDbController, ArbacResource } from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import type { TDbComputeHostContext } from "@atscript/moost-db";
import { TicketRow } from "./ticket.as"; // @db.view.writable, extends Ticket

@TableController(TicketRow)
@ArbacResource("tickets")
export class TicketsController extends AsArbacDbController<typeof TicketRow> {
  // only when the view declares @db.compute.host fields
  protected async computeHost(rows: Partial<TicketRow>[], ctx: TDbComputeHostContext<TicketRow>) {
    if (!ctx.fields.has("unread")) return;
    const unread = await countUnread(rows.map((r) => r.id!));
    for (const row of rows) row.unread = unread.get(row.id!) ?? 0;
  }
}
```

| Side                                        | Runs against             | A grant's `filter` / `check` / `projection` names                     |
| ------------------------------------------- | ------------------------ | --------------------------------------------------------------------- |
| Reads — `/query`, `/pages`, `/one`, `/meta` | The view                 | Any view field: the table's, join columns, computed and host-computed |
| Writes — `POST`, `PUT`, `PATCH`, `DELETE`   | The table (`this.table`) | Table fields only                                                     |

- **The read grant governs the whole view row.** Its `filter` may name a join column (`{ ownerName: "alice" }`) and its `projection` hides one like any field. A join column is governed by this resource, not by the joined table's grant. Hiding the foreign key does not hide the join column: `{ ownerId: 0 }` leaves `ownerName` visible — hide both. An exclusion projection shows every join column it does not name (`{ salary: 0 }` leaves `ownerName` visible), so prefer include lists for such roles, or hide the join columns explicitly.
- **Computed and host-computed fields follow their sources** — see [Derived, computed and JSON columns](#derived-computed-and-json-columns).
- **Every write-side rule runs on the table**: USING (`filter`), WITH CHECK (`check`), the [nested-write gate](#nested-writes), [`checkRefs`](#fk-target-checks-checkrefs) (the table's foreign keys), the merge-patch rule of [`allowedFields`](#allowedfields-and-set) and the [identifiers and version column a whitelist keeps](#identifier-auto-preservation).
- **A write grant whose `filter` or `check` names a field only the view has fails closed.** Every write under it answers `403` before anything is written, on every adapter, and the answer does not name the field.
- **The view's own fields are never written.** moost-db drops join, computed and host-computed keys from every write body before `onWrite`, and `/meta` marks them `readOnly` and never offers one as a write-only field — not even under an unrestricted write grant.
- **The controller answers for its table.** A `$with` into the table, a `ref` or value-help binding to it and a `checkRefs` target in it follow the caller's read grant on this controller, as long as no ARBAC controller of the app is bound to the table itself. If one is, its grant applies instead. Only ARBAC controllers count here: moost-db's `canonical: false` flag is ignored, and a plain moost-db controller published for the table does not take over from this one.
- **A `$with` into the table reads table rows**, so the read grant is cut down to the table there. Projection keys that name a view-only field are dropped; an include list left with no keys shows only the identifiers. A scope whose `filter` names a view-only field adds no rows; when no scope is left, the relation answers `Unknown relation`, exactly as without a grant. `checkRefs` counts through the view, where the whole grant applies.

### Column-scope security floor

::: warning Column scopes gate every query position
moost-db consults `hasField` at every gated query position: filter keys at any depth (`$exists` included), `$sort`, `$select`, `$groupBy`, `$having`, aggregate and calendar-bucket `$field`s, navigation paths, `$with` relation names and the `$search` fallback fields. A unique index over a hidden column does not identify a row (see [Hidden unique keys](#hidden-unique-keys)). Excluding a nested object (`$select=-a`, or a scope's `{ a: 0 }`) removes its whole subtree. If you override `hasField`, keep the `super` call.

`hasField` and `transformProjection`'s value stripping read the scopes `prepareRequest` resolves before anything else runs (reusing [`arbacAuthorizeInterceptor`](./arbac-authorize)'s cache), so a controller without the interceptor hides the same columns. If scopes are somehow unresolved, `hasField` hides every field and the other hooks answer 403.

Native full-text, vector and geo search run inside the database over their indexes. An index that reads a hidden field answers like a nonexistent one. `$search` without `$index` whose DEFAULT text index reads a hidden field answers `400 No search index available`. Tables without native search fall back to the `@db.column.searchable` fields, and that fallback only ever matches fields the caller can see.
:::

#### Derived, computed and JSON columns

- **Derived columns follow their source.** A `@db.column.derived` field is visible only while its source path is. `{ settings: 0 }` also hides a `apiKeyCopy: Model.settings.apiKey` column: it is stripped from rows, unknown to filters and dropped from `/meta`.
- **Computed view columns follow their operands.** A view's [`@db.compute`](https://db.atscript.dev/views/computed-columns) column is visible only while every column its expression reads — and every computed column it reads through — is visible. `{ estimate: 0 }` also hides `remaining` (``@db.compute `estimate - spent` ``): it is stripped from rows, unknown at every query position and dropped from `/meta`, so its value cannot give `estimate` back. A whitelist that names the computed column without its operands does not reveal it.
- **Host-computed fields follow their inputs.** A view's [`@db.compute.host`](https://db.atscript.dev/views/host-computed) field is served only while every input it declares is visible (an object input: its whole subtree). A scope `{ ownerId: 0 }` hides `ownerName` (`@db.compute.host 'ownerId'`) everywhere: it is gone from `/meta` (`fields` and `type`), `$select=ownerName` answers `400 Unknown field "ownerName"` (the answer a nonexistent field gets), and a read without `$select` leaves it out. Inputs read for `computeHost` are stripped from the row unless the client selected them. List every column your `computeHost` reads as an input: a value that reveals a field without listing it would outlive the scope that hides the field. Data `computeHost` fetches from elsewhere is yours to protect. A visible host field is usable only in `$select`: a filter, `$sort`, `$groupBy` or aggregate on it answers `400` with code `FIELD_HOST_COMPUTED`.
- **`@db.json` columns are atomic on SQL adapters** (SQLite, PostgreSQL, MySQL), which cannot address a JSON sub-path. A hidden leaf (`{ "settings.apiKey": 0 }`) hides the whole `settings` column. A whitelisted leaf alone (`{ id: 1, "settings.theme": 1 }`) does not reveal it. MongoDB and the memory adapter keep sub-path precision: only `settings.apiKey` is hidden.

#### Hidden related fields

The floor extends to joined rows. A path under a relation is checked against the policy of its joined rows (see [Per-relation `with`](#per-relation-with-recursive)), not the parent projection. With a declared `with.<rel>` sub-scope:

```ts
scope: () => ({
  projection: { secret: 0 },
  with: { author: { projection: { salary: 0 }, with: { org: { projection: { budget: 0 } } } } },
});
```

| Request                                                    | Result                                                |
| ---------------------------------------------------------- | ----------------------------------------------------- |
| `?$with=author(salary>100)` / `$with=author($sort=salary)` | 400 `Unknown field "author.salary"`                   |
| `?$with=author($select=salary)`                            | 400, identical to `$with=author($select=nope)`        |
| `?$with=author($with=org(budget>1))`                       | 400 `Unknown field "author.org.budget"`               |
| `?$with=author(name='b')`, `$with=author($select=id)`      | 200 (visible field; the related PK is always visible) |
| `/one/2?$with=author(salary>100)`                          | 400, same rule on `/one`                              |

- The sub-scopes **union across roles** like top-level projections: a field any role's `with.<rel>` shows is visible.
- The related table's own PK / `preferredId` stay visible even when the sub-scope whitelist omits them. The parent's top-level rule works the same way.
- **No sub-scope declared**: joined rows and their paths follow the caller's own read grant on the related table. No grant there → `400 Unknown relation`, identical to a nonexistent relation.
- `/meta` agrees: `relations` and the nav types under `type` list only what the same rule shows, recursively. A `ref` to a hidden field or to a table the caller cannot read is stripped.
- Row stripping (`transformProjection` / the `$with` sub-select) stays in place as the second layer.

#### `$select` narrowing and nested objects

A client `$select` is narrowed to its intersection with the scope projection, by path. It can ask for less than the scope shows, never more. Both wire forms are handled: an inclusion (`$select=a,b`) and an exclusion (`$select=-a`). For a row `{ id: 1, title: "t", a: { b: "B", c: "C" } }`:

| Scope projection                | Request          | Row returned               |
| ------------------------------- | ---------------- | -------------------------- |
| `{ id: 1, title: 1, "a.b": 1 }` | `$select=a`      | `{ id: 1, a: { b: "B" } }` |
| `{ id: 1, title: 1, "a.b": 1 }` | `$select=-title` | `{ id: 1, a: { b: "B" } }` |
| `{ "a.c": 0 }`                  | `$select=a`      | `{ id: 1, a: { b: "B" } }` |
| `{ a: 0 }`                      | (none)           | `{ id: 1, title: "t" }`    |
| `{ a: 0 }`                      | `$select=-title` | `{ id: 1 }`                |
| `{ title: 1 }`                  | `$select=id`     | `{ id: 1 }`                |
| `{ title: 1 }`                  | `$select=-title` | `{ id: 1 }`                |

`/query`, `/pages` and `/one` return the same rows, and `$with` sub-selects follow the same rule against the [relation's policy](#per-relation-with-recursive). A scope that excludes a parent (`{ a: 0 }`) hides the whole object. Across roles, projections [union by path](/arbac/scopes): `{ a: 0 }` from one role and `{ "a.c": 0 }` from another leave only `a.c` hidden. A [credential](/arbac/attenuation) narrows the same way and never widens the user's projection.

- **Identifiers always survive.** A requested primary key or `preferredId` is returned even when the projection does not list it, in `$with` too. A `$select` that leaves no visible field reads only the identifiers, and is a 400 on a table without any, or when it excludes every field inside `$with`.
- **A relation name in a projection is not a column.** `{ title: 1, author: 1 }` returns `title` and lets the caller expand `author` with `$with`. A projection that names only relations returns only the identifiers.
- **A mixed `$select`** (`$select=title,-id`) is a 400 at every level.
- **The projection is not a client `$select`.** It never trips a `controls: { $select: false }` gate; a `$select` in the request does.

#### Hidden unique keys

A unique index over a column the read scope hides is not an identification. Addressing a row through it answers exactly like a value that matches no row, so the key cannot confirm that a value exists:

| Request (scope hides the unique `code`)     | Hidden existing value vs. nonexistent value |
| ------------------------------------------- | ------------------------------------------- |
| `DELETE /<code>`                            | Identical response; nothing is deleted      |
| `PATCH /` or `PUT /` keyed by `code`, no PK | Identical response; nothing is written      |
| `GET /one/<code>`                           | Identical `404`                             |

DELETE and PATCH answer both with the same 404. A PUT is a full row, so without its primary key both get the same 400. The primary key and `preferredId` stay addressable.

### More controller rules

No setup: the controllers apply every rule below on their own.

#### Row ids and aliases (`resolveRowIds`)

`resolveRowIds(ids, ctx)` maps an alias to its canonical id before the row is read. It runs only after `prepareRequest`, so a caller with no grant gets the usual 403 and the hook is never called. The resolved id is never trusted for access: the endpoint still reads, deletes or runs the action under the caller's row scope, and `ctx.overlay` is that scope. An alias of an out-of-scope row therefore answers exactly like an id that names nothing, on `/one`, `DELETE`, `/meta/actions/:id` and row actions alike. A `'rows'` action that refuses an id names the id the client sent, never the canonical key. If the hook returns a unique key the caller's scope hides (`hasField` answers `false`), the request fails with 500: that is a server bug, not a client error. Resolve inside `ctx.overlay` when one alias could name several rows. Never throw for an unknown alias and never put the canonical id in an error message: either one is an oracle.

#### Action gate: scope first

The action gate asks `actionRowScope` before it loads any row. A grant on the action without a row filter runs the handler on any id, including one that names no row, with no query. A grant with a row filter answers the missing-row 404 for an out-of-scope and a missing id alike, with one query. An action whose scope differs from the request's read overlay also costs one query.

#### `/meta`: capabilities and value-help bindings

- **`fields[*].groupable`** follows `controls.$groupBy`, the same rule that gates the query with a 403. `$groupBy: false` drops the flag from every field. A whitelist keeps it only on the listed paths. The gate also governs distinct-value pickers, because they are `$groupBy` reads.
- **The other capabilities follow the `controls` policy too**, so a UI never offers what the query would refuse with a 403. Each read op follows the policy of its own grant, the one its requests are checked against. A field or envelope flag stays when some op that takes the control keeps it, so an unscoped `getOne` grant does not bring back grouping that the `query` grant denies.
  - A `false` control leaves the op's `crud[op]` control list, together with the controls that only qualify it: `$search` takes `index`, `fuzzy`, `rank`, `vector` and `threshold` with it (the `/geo` `index` stays), `$vector` takes `threshold`, and `$groupBy` or `$select` takes `rowOrder`. `nulls` goes when `$sort` is denied and `$rowOrder` is unusable, because `$nulls` also places NULLs in `$rowOrder` keys. `filter` and `insights` are not controls, so a gate on them is neither enforced nor reflected.
  - `$groupBy: false` also drops `bucketable` and `numeric` from every field, and `aggregateFns`, `aggregateExpressions` and `bucketUnits` from the envelope: every aggregate, calendar-bucket or arithmetic `$select` counts as `$groupBy` use. A `$groupBy` whitelist keeps `bucketable` only on the listed fields (a bucket is checked as the field it buckets) and leaves `numeric` and the aggregate functions alone, because an ungrouped aggregate passes it. `$select: false` drops the same aggregate surface (`groupable` stays).
  - `$sort: false` sets every `sortable` to `false`. `nullsPlacement` goes when `nulls` does.
  - `$search: false` sets `searchable` and `vectorSearchable` to `false` and empties `searchIndexes`. `$vector: false` sets `vectorSearchable` to `false` and drops the vector indexes. `$index: false` keeps only the default text index in `searchIndexes`. `$rank: false` (the moost-db control that turns off relevance ordering of a text `$search`) only removes `rank` from the `crud[op]` list; a typed scope accepts it next to `$fuzzy`.
  - `$with: false` removes `with` from the control lists. `relations` lists only the relations the caller can load: a relation stays while some read op may `$with` it, so `$with: false` lists none and a `$with` whitelist keeps only the relations it names. The relation's nested fields in the serialized `type` stay, so forms and nested writes keep working. A relation filter (`$some` / `$none`) is `$with` use of the relation, so a listed relation is `filterable` only while an op that takes `filter` may `$with` it: a `$with` whitelist keeps `filterable` only on the listed relations.
- **`ui.valueHelp` bindings** (a dictionary binding on a field of the serialized `type`) are dropped when the caller cannot read the dictionary, or when the field the binding commits, a dictionary field its filter compares, a fill source (`@ui.valueHelp.fill`) or a dialog column (`@ui.valueHelp.column`) is hidden on the dictionary; the fills and columns are dropped with it. A host reference on the right of a comparison (`country = Customer.country`, a field of the form) is not looked up in the dictionary. Fills and columns on a field without `@ui.valueHelp` belong to its foreign key's `ref`: a hidden one drops that `ref`, and they are dropped with it. This is the rule `ref`s already follow. A readable binding is served unchanged, except for its fills into fields the write scopes pin or `/meta` does not serve (see the `set` rule above). A `@ui.valueHelp.label` names a field of the field's own binding (`@ui.valueHelp`, else the foreign key's `ref`). When that field is hidden on the dictionary, only the label is dropped: the binding stays and the field shows the dictionary's own `@ui.dict.label`, or the code.

#### The overlay fails closed

The `/meta` and form overlay strips a `ref` or `ui.valueHelp` binding whenever it cannot prove the binding safe. One rule applies to every node of the serialized `type`: a binding or `ref` is kept only when the caller can read the target table and see every field it names.

- **Every node kind is checked.** Object props, array elements (`codes?: DictCode[]`, `refs?: Dict.code[]`), union, intersection and tuple members (`either?: DictCode | number`), wildcard props (`[*]: string`) and the metadata of a `ref` target (a type alias that carries the binding) are all gated. A binding sitting directly on an element or member is stripped like one on a prop.
- **Branches are judged per member.** A union or intersection member is checked against its own runtime type. A prop inside an object member is stripped, because the flat field map merges same-named props across branches.
- **A ref that names no field is still checked.** A prop typed as a table interface (`@db.json snap?: Dict`) keeps its `ref` only when the caller can read that table. A ref to a type that is not table-served (a plain alias) is kept. "Table-served" means an ARBAC controller of the same app serves the type, or the schema declares a type-level `db.*` annotation other than `db.http.path` (e.g. `@db.table`, `@db.view`); the runtime `db.http.path` mirror (which moost-db may delete or rewrite) is never consulted, so the answer does not change with it.
- A binding whose target is unresolvable or unknown is stripped.
- A form tree deeper than the cap is stripped below the cap, wildcard props included.
- Relations are resolved after `$ref` entries are inlined, so two relations to the same table (`author` and `editor`, both typed `User`) each keep their own nested relations (`editor.org`).
- The overlay inlines every shared `$ref` body so each use is pruned by its own path. Inlining is bounded to 20,000 nodes per `/meta`. A schema that reuses types so heavily that it passes the budget loses the fields beyond it from `/meta` (fail closed, never served unpruned). Positional members (array elements, union members) become empty placeholders instead.
- An inlined copy of a type gets a unique `id` (`Name#n`) and a recursive back-reference points at its own ancestor copy. The `id` on the back-reference entry itself still shows the original type name. Clients ignore it.

#### Value-help targets

A binding (or `ref`) to a dictionary served by an `AsArbacJsonValueHelpController` or `AsArbacValueHelpController` is kept for a caller who can read it: the controller registers itself as the owner of its bound type's ARBAC resource, so the overlay evaluates the caller's `query` grant on it (`allowTableRead("<its resource>")`) and applies the grant's projection to the fields the binding names. A caller without the grant gets the binding stripped. The value-help controller's own `/meta` follows the same rule for its refs and bindings.

#### Aggregate expressions, `first` / `last` and `$rowOrder`

Every field an expression reads (`sum(price*qty)`), every `first(field)` / `last(field)` field and every `$rowOrder` key goes through the same field gates as aggregates and `$sort`. A field the scope hides answers `400 Unknown field "x"`, and a group-level expression cannot reach a hidden column through an alias. `$rowOrder` is also a control: `controls: { $rowOrder: false }` answers 403 when a query uses it (whitelists: see the [`ControlGate` table](#control-gates)).

#### Time series {#time-series}

A table with `@db.mongo.timeseries` is insert-only, and a written row cannot be read back. Its inserts are therefore checked before the write only, on every adapter: a submitted row outside the scope's `check` is a 403, and so is a row the check cannot be decided from. That is a check with a [relational predicate](#relational-filter-predicates-some-none) or a `$regex`, or one on a field whose missing value the database fills in. An optional field left out counts as `null`. Let `check` compare fields every row carries, or pin them with `set`. `useArbacDbScope().writeOptions(table)` follows the same rule.

#### Insert ignore (`POST /?$onConflict=ignore`)

Ignore mode is an insert like any other: it needs the insert grant, `prepareRequest` sees it as `ctx.onConflict`, and the [insert rule](#write-pipeline) applies to every submitted row, conflicting or not. Conflicting rows are skipped by the database and never reach the post-write check, so this mode closes the residual: a `check` that cannot be decided before the write is refused with 403. In a handler of your own, pass the mode to `useArbacDbScope().writeOptions(table, { onConflict: "ignore" })`.

An in-scope row whose unique value collides with another tenant's row still reports the conflict (`conflict: true` in ignore mode, 409 in plain mode): a global unique index discloses existence. For per-tenant uniqueness use per-tenant unique indexes, see the insert-ignore note in atscript-db's `api/crud#insert-ignore`.

## `ArbacDbScope<T>` contract

```ts
interface ArbacDbScope<T = unknown> {
  filter?: TScopeFilter; // a Mongo-style filter merged into the read/delete/update WHERE
  check?: TScopeFilter; // WITH CHECK: a written row must match it (default: `filter`; `{}` = off)
  projection?: ProjectionOf<T>; // a field-whitelist applied to read responses
  set?: Partial<Record<OwnFieldKey<T>, unknown>>; // default values overlaid onto inserts/updates
  allowedFields?: Array<OwnFieldKey<T>>; // whitelist of writable field paths; a PUT keeps the rest as stored
  controls?: ControlsOf<T>; // gate `$with` / `$groupBy` / etc. (whitelists: `$with` / `$groupBy` only)
  with?: WithOf<T>; // per-relation sub-scopes for `?$with=<name>` expansion
  nestedWrites?: Array<NavRelationPath<T>>; // nav relations writable through the parent payload, by path
  checkRefs?: true | Array<OwnFieldKey<T> | NavRelationKey<T>>; // FK targets must be readable
}
```

::: info `check`, `nestedWrites` and `checkRefs`

- **`check`** — Postgres-RLS-style WITH CHECK. Every row an insert / replace / update writes must match it, or the write is rejected. Omitted → the scope's `filter` is the check, so a tenant-scoped writer cannot move a row out of their tenant. `check: {}` turns it off. Multiple roles: a row passing any role's check passes.
- **`nestedWrites`** — nested writes through nav props (`{ title, comments: [...] }`) are **denied by default** (403). List a relation by its path (`comments`, `comments.author`) to allow that one, whether or not `allowedFields` names it; the related rows are written under the PARENT scope, the related table's own ARBAC policy is not consulted. See [Nested writes](#nested-writes).
- **`checkRefs`** — FKs whose target row must be readable by the caller (403 otherwise). Enforced only when every write scope enables it. See [FK target checks](#fk-target-checks-checkrefs).

:::

Pass the generated model class as `T` (`ArbacDbScope<typeof Task>`) to get autocomplete on `projection` / `with` / `controls` / `set` / `allowedFields` / `nestedWrites` against the model's own and navigation fields; the instance type (`ArbacDbScope<Task>`) leaves every key a plain string. Without `T` (the default `unknown`) the scope is untyped (`Record<string, ...>`). Dotted-path projections into nested objects (e.g. `'mfa.value'`) type-check too.

### Per-relation `with` (recursive)

`with[name]` is a sub-scope applied when the request expands the `name` relation via `?$with=<name>`. Recursive — each sub-scope has the same shape and can declare its own `with` for nested expansions (`tasks → comments → task`).

Which policy the joined rows of `?$with=<name>` obey, at every nesting level:

- **Declared** — some role's scope declares `with.<name>`: the union of the declared sub-scopes (parent authority). Across roles they union additively (`unionProjections` / `mergeScopeFilters` / `unionControlsPolicy`). Roles silent on `with.<name>` contribute nothing.
- **Not declared** — the caller's OWN `query` grant on the related table's ARBAC resource: its `filter`, `projection`, `controls` and `with` apply. The resource comes from the ARBAC DB controller serving that table (`@ArbacResource`, else the controller id or class name). No such controller, or no grant → the relation is hidden: `400 Unknown relation`, absent from `/meta`. The 400's `Available relations: …` lists only the relations the caller may expand at that level (never a hidden one), so a hidden and a nonexistent name answer alike. An include-mode parent projection must also name the relation (`{ title: 1, author: 1 }`).

The `controls.$with` whitelist applies either way. A field the policy hides is unknown in `$with` sub-queries and pruned from the `/meta` nav type — see [Hidden related fields](#hidden-related-fields).

::: tip Letting a role expand a relation
Grant `query` on the related resource (e.g. `allowTableRead("users")`), or declare `with.<name>`. Without either, `?$with=<name>` answers `400 Unknown relation`.
:::

Apps can **declaration-merge** custom fields into `ArbacDbScope` — for example, to add a `restrictRows: number` cap or an `auditTag: string` you read in a custom subclass.

```ts
declare module "@aooth/arbac-moost" {
  interface ArbacDbScope {
    auditTag?: string;
    restrictRows?: number;
  }
}
```

Register every custom field with `MoostArbac.registerScopeFields`: a scope with an unknown key is refused with a `500` (the log names the key), because a misspelled `filter` would otherwise open the whole table — see [Custom scope fields](/arbac/scopes#custom-scope-fields).

## Relational filter predicates (`$some` / `$none`)

moost-db filters rows by their related rows: `ticket=$some(status=open)` (has a matching related row), `ticket=$none()` (has none). Under the ARBAC controllers both sides of the feature are covered.

**In your scopes** — a scope `filter` (or a custom field's [`rowFilter`](/arbac/scopes#fields-that-restrict-rows-rowfilter)) may use a predicate on any relation, opted in or not. It is the rule itself, so it applies on every row path: reads, `$with` inherited grants, the action gate, `$actions`, `GET /meta/actions/:id`, query targets and write USING. Several grants union (`$or`), attenuation intersects:

```ts
allowTableAction<UserAttrs, ArbacDbScope<typeof Issue>>("issues", ["resolve"], {
  scope: (attrs) => ({
    filter: { ticket: { $some: { teamId: { $in: attrs.teams }, status: "open" } } },
  }),
});
```

**From the client** — a predicate on a relation (it must also carry `@db.rel.filterable`) is allowed exactly when `$with` of that relation is for the caller: the same [relation policy](#per-relation-with-recursive) (a declared `with.<rel>` sub-scope, else the caller's own read grant on the related table; none → `Unknown field` 400) and the same `controls.$with` gate (`false` or a whitelist without the relation → 403). There is no separate per-role switch. Its operand is conjoined with the related rows the caller may see (`transformRelationFilter`), so `$some` only matches, and `$none` only excludes, on rows `$with` would show: a hidden related row never changes the answer. The same holds for predicates inside `$with` sub-filters (`$with=ticket(issues=$some(…))`).

::: warning A relational `check` needs a transactional adapter
WITH CHECK runs in the database inside the write's transaction, so a predicate works there. On an adapter without real transactions the check runs in memory before the write and cannot read related rows: a `check` (or a `filter` used as the default check) containing a predicate fails closed with 403 on every insert / update / replace. Use a transactional adapter, or give the scope an explicit non-relational `check`.
:::

## Control gates

`ControlGate` is `true | false | readonly string[]`. Semantics:

| Value               | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true`              | Allowed. Any value is acceptable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `false`             | Denied. Throws `HttpError(403, 'Control "${name}" is not allowed for your role')` with `code: "ARBAC_CONTROL_NOT_ALLOWED"` and `params: { control }` (a whitelist miss: `ARBAC_CONTROL_VALUE_NOT_ALLOWED`, `params: { control, value }`). `$from: false` denies two-level aggregates. An ungrouped aggregate such as `$select=sum(amount):total` with no `$groupBy` counts as `$groupBy` use, so `$groupBy: false` denies it. A `$groupBy` whitelist allows it, because no column is grouped on.                                                                                                                                                                                                                                                                                                                                                                                         |
| `readonly string[]` | Whitelist. Values outside the list are rejected with 403. Supported for `$with` and `$groupBy` (`$rowOrder`, like `$sort`, takes `true` / `false` only). A `$with` whitelist sees nested relations as dotted paths: `$with=author($with=org)` uses `author` and `author.org`, so list `"author.org"` to allow the nested join. A `$groupBy` whitelist lists **source fields**: a calendar-bucket alias (`$select=bucket(openedAt,week):week&$groupBy=week`) is checked as the field it buckets (`openedAt`), so whitelist `openedAt`, not the alias. In a two-level aggregate (`$from`) the inner level's `$groupBy` is checked against the whitelist; the outer `$groupBy` may also name the inner level's columns — its keys and aliases (`$from=($groupBy=deptId&$select=count(*):n)&$groupBy=n`), and an un-aliased inner aggregate by its default name (`count(*)` → `count_star`). |

**Cross-role union**: when multiple roles match, the union is computed:

| Combination                                   | Result                                                     |
| --------------------------------------------- | ---------------------------------------------------------- |
| Any role has `true`                           | `true` (silence wins — more permissive role lifts denial). |
| All roles have `false`                        | `false`.                                                   |
| Some role has `string[]`, others have `false` | Union of all string lists (whitelists union additively).   |
| Multiple `string[]`                           | Union of all string lists.                                 |

`/meta` follows the gates: a control the role cannot use leaves `crud[op]`, and the capability flags go with it — `$groupBy` / `$select: false` drop the aggregate flags (`aggregateFns`, `aggregateExpressions`, `bucketUnits`, `conditionalAggregates`, `distinctFieldLists`, `nestedAggregates`), and `$from: false` drops `from` and `nestedAggregates`.

### Control-gate enforcement table

| Caller sends             | Scope `$with`            | Outcome                    |
| ------------------------ | ------------------------ | -------------------------- |
| `?$with=author`          | `true`                   | Allowed.                   |
| `?$with=author`          | `false`                  | 403.                       |
| `?$with=author`          | `['comments']`           | 403 (not in whitelist).    |
| `?$with=author,comments` | `['comments', 'author']` | Allowed.                   |
| `?$with=` (omitted)      | `false`                  | Allowed (no control sent). |

## `AsArbacDbReadableController<T>`

Read-only mirror of `AsArbacDbController<T>`. Wires only the read hooks (`prepareRequest`, `transformFilter`, `transformProjection`, `validateControls`, `applyMetaOverlay`, `authorizeForm`, `hasField` — including the same fail-closed `prepareRequest`, `/meta` field pruning + `Unknown field` parity). Use it for view controllers and joined-table projections that should never accept writes.

::: tip Binding a `@db.view`
Bind view models with `@ReadableController(ViewModel)` from `@atscript/moost-db`. Both ARBAC controller classes are view-safe on every read path — the read seams go through the bound readable surface. A view under `AsArbacDbController` must be `@db.view.writable` (see [Writable views](#writable-views)); any other view is a boot error.
:::

## Subclassing

The most common subclass overrides nothing and just plugs in a table — the table is bound by the `@TableController(table)` decorator from `@atscript/moost-db`, **not** by passing it through `super(...)`:

```ts
import { AsArbacDbController, ArbacResource } from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import type { AtscriptDbTable } from "@atscript/db";
import { Article } from "./article.as";

export function makeArticlesController(table: AtscriptDbTable<typeof Article>) {
  @TableController(table)
  @ArbacResource("articles")
  class ArticlesController extends AsArbacDbController<typeof Article> {}
  return ArticlesController;
}
```

For a custom secondary check (e.g. enforce a tenant filter even when no scope is configured), override one of the hooks and call `super` first. For a controller on another moost-db base class, compose the same hook bodies from the [building blocks](/api/arbac-moost#custom-arbac-controller-building-blocks) (`prepareArbacRequest`, `arbacRowFilter`, `registerArbacDbTarget`, …):

```ts
@TableController(table)
@ArbacResource("articles")
class ArticlesController extends AsArbacDbController<typeof Article> {
  protected override async transformFilter(filter: FilterExpr): Promise<FilterExpr> {
    const merged = await super.transformFilter(filter);
    const tenantId = useAuth().getAuthContext<{ tenantId?: string }>()?.tenantId;
    if (!tenantId) throw new HttpError(403, "Missing tenant");
    return { $and: [merged, { tenantId }] };
  }
}
```

`transformFilter` and `transformProjection` keep moost-db's async-capable signatures (`FilterExpr | Promise<FilterExpr>`, `$select | undefined | Promise<…>`) on every ARBAC controller — read-only and value-help included — so an override may be `async` (await a lookup, then `super`); moost-db awaits the result, on built-in reads, grouped reads and `/one` alike. A custom route that calls the hook itself must `await` it too. The ARBAC bodies compute synchronously.

## Custom routes: `useArbacDbScope()`

A `@DbAction` handler or custom route that queries `this.table` directly bypasses the controller's hooks — it must apply the scope itself. `useArbacDbScope()` returns the current event's merged scope as ready-to-use helpers ([signature](/api/arbac-moost#usearbacdbscope)):

```ts
import { ArbacResource, AsArbacDbController, useArbacDbScope } from "@aooth/arbac-moost";
import { DbAction, DbActionID, TableController } from "@atscript/moost-db";
import { HttpError, Post } from "@moostjs/event-http";
import { Task } from "./task.as";

@TableController(Task)
@ArbacResource("tasks")
export class TasksController extends AsArbacDbController<typeof Task> {
  @Post("actions/markDone")
  @DbAction<typeof Task>("markDone", { label: "Mark done" })
  async markDone(@DbActionID() id: { id: string }) {
    const scope = await useArbacDbScope<typeof Task>();
    const r = await this.table.updateMany(scope.filter({ id: id.id }), {
      status: "done",
      ...scope.set(this.table, "update"),
    });
    if (r.matchedCount === 0) throw new HttpError(404, "Not found");
    return { ok: true };
  }
}
```

| Helper                           | Returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filter(extra?)`                 | The union of the scopes' row filters, `$and` `extra`. `{}` when unrestricted.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `set()`                          | The merged `set` overrides (later scopes win) — spread them LAST over your data.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `set(table, write)`              | `set()` without the keys under a field `write` (`"insert"` / `"update"`) may not set on `table` ([create-only and update-only fields](#allowedfields-and-set)), so the spread passes a space with `unwritable: "reject"`; the row keeps its value.                                                                                                                                                                                                                                                    |
| `check()`                        | The effective WITH CHECK filter (`check`, else `filter`; unioned across roles). `{}` when unrestricted.                                                                                                                                                                                                                                                                                                                                                                                               |
| `assertRowsInScope(table, ids)`  | Resolves every id to exactly one row (primary key first, else a unique key the scope shows), one `count`; 404 `Not found` if any is missing or out of scope. Duplicate ids count once.                                                                                                                                                                                                                                                                                                                |
| `assertRefsInScope(table, rows)` | The [`checkRefs`](#fk-target-checks-checkrefs) FK target check for rows you insert: 403 `Referenced row "x" is outside your scope`.                                                                                                                                                                                                                                                                                                                                                                   |
| `writeOptions(table)`            | Write options for `table.insertOne/Many`, `replaceOne` / `bulkReplace`, `updateOne` / `bulkUpdate`: the CRUD endpoints' in-transaction enforcement — nested writes (403), USING (404), `checkRefs` (403), WITH CHECK (403, rolled back). Does not apply `allowedFields` / `set` to the row (a nested to-one object setting a foreign key they bar is still a 403). For a replace, name the fields it must not reset in the write's own [`keep`](https://db.atscript.dev/api/crud#keep-fields) option. |
| `removeOptions(table)`           | Options for `table.deleteOne`: the id is pinned among in-scope rows and an out-of-scope row is a 404, like `DELETE`.                                                                                                                                                                                                                                                                                                                                                                                  |
| `scopes`                         | The raw evaluated `ArbacDbScope[]`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

- **Fails closed.** Scopes come from the authorize interceptor's cache; when none are cached (a `@Public()` route, no interceptor) it evaluates ARBAC for the route's resource/action — a deny is a 403. The [empty-scope rule](#empty-scope-rule) applies: an allow left with no scope is a 403 too.
- **Prefer `writeOptions` over hand-rolled checks** for inserts / updates through `this.table`: the checks run inside the write's transaction against the exact rows written.
- **Never spread the scope filter.** `{ ...scopeFilter, id }` lets a key of your filter replace the scope's; pass your filter as `filter(extra)` (or combine with `conjoinScopeFilters`).
- Use `assertRowsInScope` before a write that addresses rows by id but doesn't filter by the scope itself (a handler that takes ids and calls another service).
- `useArbac().getScopes<ArbacDbScope>()` still returns the raw cached list (or `undefined`) when you need it without evaluation.

## Tuning ARBAC roles for DB controllers

A typical role tuned for `AsArbacDbController`:

```ts
import { allowTableRead, allowTableWrite, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import { Article } from "./article.as";

type UserAttrs = { tenantId: string; id: string };

const editor = defineRole<UserAttrs>()
  .id("editor")
  .use(
    allowTableRead<UserAttrs, ArbacDbScope<typeof Article>>("articles", {
      scope: (attrs) => ({ filter: { tenantId: attrs.tenantId } }),
    }),
    allowTableWrite<UserAttrs, ArbacDbScope<typeof Article>>("articles", {
      // ... see @aooth/arbac for the full allowTable* surface
    }),
  )
  .deny("articles", "delete")
  .build();
```

Note: typed scopes are passed **per-privilege** (the `ArbacDbScope<typeof Article>` generic on `allowTable*`). Don't pin a single `ArbacDbScope<X>` at the `defineRole<UserAttrs, ArbacDbScope<X>>()` level — `ArbacDbScope<T>` is not assignable to `ArbacDbScope<unknown>` across `allowTable*` calls. The role-level generic stays as the untyped upper bound.

| Scope field                            | What it does at runtime                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `filter: { tenantId: attrs.tenantId }` | Every read/update/delete is wrapped in `$and: [filter, userFilter]`.                                          |
| `set: { tenantId, ownerId }`           | Every insert/update has these defaults overlaid (caller can't fake `tenantId`).                               |
| `allowedFields: ["title", "body"]`     | Every write strips fields outside these paths, a `PUT` keeps their stored values. Row locator + version kept. |
| `controls: { $with: false }`           | Caller can't expand joined relations on this resource.                                                        |
| `projection: { id: 1, title: 1 }`      | Read responses are whitelisted to these fields only.                                                          |
| `check: { status: "draft" }`           | Written rows must match (default: `filter`; `{}` = off).                                                      |
| `nestedWrites: ["comments"]`           | Allows nested writes through the `comments` nav prop, no further (default: 403).                              |
| `checkRefs: ["projectId"]`             | A set `projectId` must reference a project the caller can read (403).                                         |

To give reads, writes and actions of one table different scopes over a shared row filter, use [`defineTableAccess`](/arbac/privileges#definetableaccess-one-policy-per-table) instead of separate `allowTable*` calls.

## Identifier auto-preservation

`applyAllowedFieldsAndSet` keeps the `@db.column.version` column and `$cas` under any whitelist, so a scope like `allowedFields: ["title"]` never turns off optimistic concurrency (a stale PATCH answers 409). Identifiers are kept only where the write needs them:

- **Insert** keeps the primary key and `preferredId`.
- **Update and replace** keep the fields that locate the row: the primary key when the payload carries it, else the unique index the table addresses the row by. Each row of a bulk write is located on its own.

Any other unique column follows the whitelist like every other field, so a role cannot rewrite a unique column (an email, a code) it was not given. Under `allowedFields: ["title"]`, a PATCH `{ id, code, title }` drops `code`, and a PATCH `{ code, title }` is still addressed by `code`.

## Row actions run only where their grant reaches

A caller may read many rows but act on only some of them. Each row-level `@DbAction` is scoped by the caller's grant **on that action**, not by the read grant:

```ts
defineRole<UserAttrs>()
  .id("triage")
  .use(
    allowTableRead("tickets"), // reads the whole table
    allowTableAction("tickets", ["resolve"], { scope: (a) => ({ filter: { teamId: a.teamId } }) }),
  );
```

- **Action gate.** `POST /tickets/actions/resolve` on another team's ticket answers the missing-row 404.
- **`$actions`.** `?$actions=true` lists `resolve` only on the team's rows.
- **`GET /tickets/meta/actions/:id`** (and `meta/actions?k=v`). This answers which row-level actions the caller may run on one row, as `{ actions, disabledReasons? }`, with no row data. It needs no read grant. The caller must hold a grant on at least one row-level action of the controller, otherwise 403. An out-of-scope row and a missing one both answer `{ actions: [] }`, with the same headers. Each action is judged on the fields its own grant shows: its `disabled` rule, and the reason it gives, never see a column that grant hides, whatever another action's grant or the read grant shows. A value stored as one unit (an array, `@db.json`, a union of objects) is seen whole or not at all: hide the value itself (`payload: 0`), not a path inside it. The rule does not run on a row outside that grant's filter.

The action's filter includes custom-field [`rowFilter`s](/arbac/scopes#fields-that-restrict-rows-rowfilter) and credential [attenuation](/arbac/attenuation). Actions with equal grants are checked with one query. How the route is authorized: it has no grant of its own. moost-db tags its handlers as delegating authorization to `prepareRequest` (`getDbEndpoint`). The ARBAC authorize interceptor therefore skips its own evaluation for them on the ARBAC DB controllers, and `prepareRequest` authorizes them. Subclasses need nothing extra and the route is not public (`useArbac().isPublic` stays `false`). On a plain moost-db controller the interceptor still evaluates the handler, so the route answers 403.

`$actions` and the route list only the actions the caller holds a grant on. The controllers' `allowedActions(names)` override answers this per action, with the same rule `/meta` uses, without building the `/meta` overlay on every read.

### Bounding an action by its candidate rows

`actionRowScope(name, ctx)` receives the candidate rows (`ctx.purpose`, `ctx.ids`, `ctx.loadRows(fields)`), so an app can bound an action by data the grant cannot express — e.g. "resolve only issues whose **ticket** belongs to my team" (a related table). The ARBAC grant filter stays candidate-free (it is evaluated once per action per request): several grants on the action **union**, credential attenuation **intersects**. Add your bound on top with `conjoinScopeFilters` (re-exported from `@aooth/arbac-moost`) — always AND it onto `super`'s filter, never return it instead:

```ts
import { AsArbacDbController, conjoinScopeFilters } from "@aooth/arbac-moost";
import type { TDbActionScopeContext } from "@atscript/moost-db";

class IssuesController extends AsArbacDbController<typeof Issue> {
  protected async actionRowScope(name: string, ctx?: TDbActionScopeContext) {
    const grant = await super.actionRowScope(name, ctx); // union of grants ∧ attenuation
    if (name !== "resolve" || !ctx) return grant;
    const issues = await ctx.loadRows(["ticketKey"]);
    const own = await tickets.findMany({
      filter: { key: { $in: issues.map((i) => i.ticketKey) }, teamId: currentTeamId() },
      controls: { $select: ["key"] },
    });
    return conjoinScopeFilters(grant, { ticketKey: { $in: own.map((t) => t.key) } });
  }
}
```

The bound applies on every surface — `$actions`, `GET /meta/actions/:id` and the action gate (an id outside it answers the missing-row 404, a `'rows'` request fails like a disabled row). An action-only caller (an action grant, no read grant) keeps working: the action event's overlay is the action grant. Call `super.actionRowScope(name, ctx)` with `ctx` possibly `undefined` (a direct call from your own code passes none).

### Actions listed on a view (`@DbActionsFrom`)

A view controller decorated with moost-db's `@DbActionsFrom(() => SourceController)` lists the source's row actions on its rows. Under ARBAC:

- Every delegated verdict — `/meta.actions`, `$actions` on the view's rows, `GET /meta/actions…` — is the SOURCE's, evaluated under the caller's grants on the source's resource (its row grants, `actionRowScope`, `disabled`). A grant on the view's own resource never adds a delegated action, even under the same action name.
- The view's rows (and so the source ids) come only from what the caller may read on the view.
- `GET {view}/meta/actions…` is served without any grant on the view when the view has no own row-level grant: its own part lists nothing; each delegated action is answered by the source (no source grant → `{ actions: [] }`).
- Executing always goes through the source's own route (`info.value`), authorized there.

### Query targets: read and action

An action declaring moost-db's `queryTarget` accepts `{ query: { q, exclude?, expectCount?, dryRun? } }` instead of `{ ids }` — "every row matching this query". On the ARBAC controllers the target reaches only rows the caller can **both act on** (the action's grant, as the row overlay) **and list**: moost-db re-checks the query as a READ of the controller (its `query` route), where `prepareRequest` resolves the caller's read grant (attenuation included) and its filter becomes the read overlay. Nothing to override:

- A caller with an action grant but no read grant gets **403** (dry run included). It targets rows by id.
- A region reader with an unrestricted action grant targets only its region; a whole-table reader with a team-scoped action grant targets only the team's rows; an attenuated credential narrows `matched`.
- The query's filter is checked exactly like a `/query` filter, under the read grant's field visibility: a field the caller cannot read is `Unknown field` (400); a field only the action grant hides may filter the target (the caller can read it anyway).
- A query that matches nothing never runs the handler (an empty summary).
- A [relational predicate](#relational-filter-predicates-some-none) in the target's `q` works as on `/query`: it is allowed when the read-side `$with` policy allows the relation (else `Unknown field` 400), and the related table's row scope is conjoined into it.

A target's `$search` is resolved inside that read: it searches only fields the caller's **read** grant shows. If none is searchable for the caller, the target answers **400 `TARGET_INVALID`** instead of ignoring the term or searching a hidden field (`/query` itself stays lenient). The same holds for a view's delegated target.

**Reading another table from your own command** (`resolveQuery`): a command (say a `tickets` action) can call `issuesController.resolveQuery(q, { select?, cap?, scope? })` to get the rows of another ARBAC controller matching a query. It is a READ of the target for the current user, so it needs the user's **read grant on the target's resource** (attenuation included) and returns only fields that grant shows (identity fields are always returned): `select` is gated by `hasField`, an object parent expands to its visible leaves, and `@db.writeOnly` or hidden leaves never return (the projection overlay itself is not applied, so hide fields via the read grant's `hasField`). A caller with no read grant on the target gets **403**; a field the read grant hides is `Unknown field` in `select`/`q` and `$search` over it is `TARGET_INVALID`. The calling command's own grant is irrelevant to the read, and its scopes neither narrow the read nor change afterwards. `scope` is a server-side restriction ANDed in (it narrows, never widens). Route guards and interceptors on the target's `query` route do not run; authorization is the controller's `prepareRequest`, which the ARBAC controllers already do. See moost-db's query-targets guide (atscript-db docs) for the full API.

On a view, `POST {view}/delegated-actions/:name` is a READ of the view: it needs the caller's read grant on the view (else 403) and grants nothing on the action. The source must also list the action for the caller (any grant on it there) — else 403, dry runs included. The matching rows are run through the source's own route in batches, and that route re-authorizes every batch (guards, the action grant, `actionRowScope`, `disabled`): rows outside the caller's source grant are reported as `skipped` and never run.

## Fail-closed: every endpoint

Every built-in route (`/query`, `/pages`, `/geo`, `/one`, `/meta`, `/meta/form`, and every write) resolves the caller's scopes in `prepareRequest` before anything else runs — `@DbAction` handlers too (moost-db calls `prepareRequest` with `endpoint: "action"` before any action id is validated or row loaded, table-level actions included). It uses the ones [`arbacAuthorizeInterceptor`](./arbac-authorize) cached, otherwise the controller evaluates the handler's resource/action itself. So:

- A principal with no grant gets **403** on every route.
- A missing authorize interceptor does **not** open the table.
- `@Public()` (`arbacPublic`) does **not** bypass an ARBAC DB controller. It only skips the interceptor. Grant the actions to a public role instead.
- `GET /meta/actions/:id` is authorized by row-level action grants, not a read grant. See [Row actions](#row-actions-run-only-where-their-grant-reaches).
- `POST /delegated-actions/:name` (a view's delegated query target) is authorized by the read grant on the view; the source route authorizes each batch. See [Query targets](#query-targets-read-and-action).
- A read inside a write handler (an override of `insert` / `update` / `replace` / `remove` that calls `this.getOne()` or `this.query()`) answers 403. Use `readBackUnderReadGrant`, see [Reading inside a write handler override](#reading-inside-a-write-handler-override).

The scopes are resolved **once** per request at that entry point; every other hook (`transformFilter`, `hasField`, `validateControls`, the write guards) reads them and answers **403** when they are unresolved — never "unrestricted". A custom (non-action) route that wants the scope calls [`useArbacDbScope()`](#custom-routes-usearbacdbscope), which resolves them. A granted action is still bound to its own scope: an id outside it answers like a missing row (404).

### Empty-scope rule

How an evaluation outcome turns into scopes (`normalizeScopes` in `@aooth/arbac`):

| Outcome                                                | Result                                      |
| ------------------------------------------------------ | ------------------------------------------- |
| denied                                                 | 403                                         |
| allowed, rule without `scope`                          | unrestricted (`{}`)                         |
| allowed, no `scopes` list (a scope-agnostic evaluator) | unrestricted (`[{}]`)                       |
| a `scope` function returns `undefined` / `null`        | that rule contributes nothing (fail closed) |
| allowed, but no scope left (`scopes: []`)              | 403                                         |

Every deny answers `Insufficient privileges for action "<action>" on resource "<resource>"`, the same message as the authorize interceptor.

If you override `prepareRequest`, call `super.prepareRequest(ctx)` first.

## Value-help controllers

`AsArbacJsonValueHelpController<T>` and `AsArbacValueHelpController<T>` are the ARBAC mirrors of `@atscript/moost-db`'s value-help controllers — the `/query`, `/pages`, `/one`, `/meta` surface behind FK pickers and dictionaries. Use the JSON variant for a static row set, the abstract one to plug your own source (implement `query` + `getOne`).

```ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import { ArbacResource, AsArbacJsonValueHelpController } from "@aooth/arbac-moost";
import { Controller, Moost } from "moost";

@Controller("dicts/status")
@ArbacResource("dict-status")
export class StatusDictController extends AsArbacJsonValueHelpController<typeof StatusDict> {
  constructor(app: Moost) {
    super(StatusDict, STATUS_ROWS, app);
  }
}

// Grant it like a table:
export const staffRole = defineRole()
  .id("staff")
  .use(allowTableRead("dict-status", { scope: () => ({ filter: { active: true } }) }))
  .build();
```

### Resource and action names

The resource is the controller's `@ArbacResource(...)` (else the usual fallback: controller id, then class name). The data routes are re-tagged with the standard table **read** action ids, so `allowTableRead` / `allowTableOps(resource, ["read"])` / `defineTableAccess({ read })` grant a value-help source exactly like a table:

| Route             | Handler              | ARBAC action      |
| ----------------- | -------------------- | ----------------- |
| `GET /query`      | `runQuery`           | `query`           |
| `GET /pages`      | `runPages`           | `pages`           |
| `GET /one/:id`    | `runGetOne`          | `getOne`          |
| `GET /one?<pk>=…` | `runGetOneComposite` | `getOneComposite` |
| `GET /meta`       | `meta`               | `meta`            |

The plain moost-db value-help controllers keep the method names (`runQuery`, …) as action ids — `allowTableRead` grants only their `/meta`, and no scope is applied to their data routes. Put ARBAC-governed value-help sources on the ARBAC classes.

### What the scope does

The same [`ArbacDbScope`](#arbacdbscope-t-contract) contract as the DB controllers, through the value-help hooks:

| Scope field     | Effect on value-help                                                                                                                    |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `filter`        | `$and`-ed with the request filter on `/query` / `/pages`; a row outside it answers **404** on `/one`.                                   |
| `projection`    | Hidden columns are stripped from every row; the PK is always returned (unless an explicit `$select` leaves it out).                     |
| (hidden fields) | A hidden field in a filter, `$sort` or `$select` is `400 Unknown field "x"`, and never matches `$search`.                               |
| `controls`      | Gates such as `{ $search: false }` answer 403.                                                                                          |
| — (`/meta`)     | `crud` filtered per action; `fields` / `type` pruned to the visible fields; `searchable: false` when no searchable field stays visible. |

`with`, `set`, `allowedFields`, `check`, `nestedWrites` and `checkRefs` do not apply — value-help is read-only and has no relations.

### Fail-closed

Every route resolves the caller's scopes before anything else runs: the ones [`arbacAuthorizeInterceptor`](./arbac-authorize) cached, otherwise the controller evaluates the handler's resource/action itself. So:

- A principal with no grant gets **403** on every route (`/meta` included).
- A missing authorize interceptor does **not** open the data — the controller evaluates on its own.
- `@Public()` (`arbacPublic`) does **not** bypass it — it only skips the interceptor.

### DOs and DON'Ts

- **Do** keep the `super` call when overriding `hasField`, `transformFilter`, `transformProjection`, `validateControls`, `applyMetaOverlay` or `prepareRequest`.
- **Do**, in a custom `AsArbacValueHelpController.query`, skip fields `this.hasField(f)` rejects when you implement `$search` — the ARBAC layer can't see inside your search. `filter` and `$select` arrive already scoped.
- **Don't** override `runQuery` / `runPages` / `runGetOne` / `runGetOneComposite` without re-applying `@ArbacAction(...)` — without it the action id reverts to the method name and `allowTableRead` stops granting the route.
- **Don't** mark an ARBAC value-help controller `@Public()` expecting open access — grant the read actions to the public role instead.

## See also

- [ARBAC Authorize](./arbac-authorize) — the upstream interceptor that produces the scopes.
- [Atscript Models](./atscript) — the `.as`-annotated user model that drives `getRoles` / `getAttrs`.
- [Config Reference](./config) — workflow-level options. Role tuning is framework-agnostic, see [/arbac](../arbac/) for the engine.
