# Engine + builder

`Arbac<TUserAttrs, TScope>` is the engine. `defineRole()` is the fluent role authoring API. `definePrivilege()` and the `allowTable*` helpers package related rules into reusable, parameterizable units.

## Contents

- [The `Arbac` class](#the-arbac-class)
- [`defineRole()` chain](#definerole-chain)
- [`definePrivilege()` — double-call pattern](#defineprivilege--double-call-pattern)
- [The `allowTable*` family](#the-allowtable-family)
- [Hand-written `TArbacRole` literals](#hand-written-tarbacrole-literals)

## The `Arbac` class

`Arbac<TUserAttrs extends object, TScope extends object>` exposes three members:

| Member             | Signature                                                                                                                                                                                                                | Notes                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `registerRole`     | `(role: TArbacRole<TUserAttrs, TScope>) => this`                                                                                                                                                                         | Chainable.                                                             |
| `registerResource` | `(resource: string) => this`                                                                                                                                                                                             | Chainable.                                                             |
| `evaluate`         | `<T extends string \| undefined>(res: { resource: string; action: string }, user: { id: T; roles: string[]; attrs: TUserAttrs \| ((id: T) => TUserAttrs \| Promise<TUserAttrs>) }) => Promise<TArbacEvalResult<TScope>>` | `user.attrs` is eager or a lazy `(id) => attrs` resolver (sync/async). |

Exact shape: [docs api](https://aooth.moost.org/api/arbac-core#arbac-tuserattrs-extends-object-tscope-extends-object).

**`registerRole(role)`** — stores under `roles[id]` (idempotent overwrite by `id`), then re-evaluates the role against every already-registered resource. Pre-compiles allow/deny lists per `(resource, role)` pair into the internal cache `resources[resourceId][roleId]`.

**`registerResource(resource)`** — idempotent no-op if already registered. Auto-called by `evaluate()`, so explicit pre-registration is rare. Use it to bound the cache in long-lived processes with high resource cardinality.

**`evaluate(res, user)`** — async because `user.attrs` may be a lazy `(userId) => Promise<TUserAttrs>`. Algorithm:

1. Auto-register `res.resource` if unseen.
2. Look up the user's roles in `resources[res.resource][roleId]`. Unknown role IDs log `console.warn` ONCE per ID.
3. **Empty resolved roles** → return `{ allowed: false }` immediately.
4. **Deny pass** — iterate every resolved role's deny list. First `_actionRegex` match → return `{ allowed: false }`.
5. **Allow pass** — iterate every resolved role's allow list. For each match:
   - Rule has `scope` fn → lazily resolve `userAttrs` (once, then memoized), then `scopes.push(rule.scope(userAttrs, String(user.id)))`.
   - No `scope` fn → push `{}` (universe sentinel).
6. Return `allowed ? { allowed: true, scopes } : { allowed: false }` (branches on whether any allow rule matched, not on `scopes.length` — a universe-sentinel `{}` still counts as a match).

## `defineRole()` chain

```ts
import { defineRole, allowTableRead } from "@aooth/arbac";

type Attrs = { dept: string };
type Scope = { dept: string };

const role = defineRole<Attrs, Scope>()
  .id("manager") // required, last call wins
  .name("Department Manager") // optional metadata
  .describe("Read articles in own dept; moderate comments") // optional metadata
  .allow("articles", "read", (a) => ({ dept: a.dept })) // allow with scope
  .allow("comments", "moderate") // allow without scope (universe)
  .deny("articles", "publish") // deny — no scope allowed
  .use(allowTableRead("reports", { scope: (a) => ({ dept: a.dept }) })) // splice privilege
  .build();
// role: TArbacRole<Attrs, Scope>
```

### Methods

| Method                 | Effect                                                                                                                                                                                                                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.id(string)`          | Required. Last call wins. Building without it throws `"Role id is required. Call .id() before .build()."`.                                                                                                                                                                                                     |
| `.name(string)`        | Optional human label. Stored on the emitted role as `name`.                                                                                                                                                                                                                                                    |
| `.describe(string)`    | Optional description. Stored as `description`.                                                                                                                                                                                                                                                                 |
| `.allow(r, a, scope?)` | Pushes `{ resource: r, action: a, scope? }`. When `scope` is omitted, the property is NOT present on the rule (not `undefined`).                                                                                                                                                                               |
| `.deny(r, a)`          | Pushes `{ resource: r, action: a, effect: "deny" }`. Deny rules cannot carry a scope.                                                                                                                                                                                                                          |
| `.use(...privs)`       | Invokes each `TPrivilegeFunction` and splices its rules in-line in call order. Accepts a mix of privileges with different per-resource scope shapes (e.g. `ArbacDbScope<typeof Task>` + `ArbacDbScope<typeof Comment>`) in a single call; the role-level `TScope` pin stays as upper-bound documentation only. |
| `.build()`             | Returns a plain `TArbacRole<TUserAttrs, TScope>` with a COPY of the internal rules array. The builder may be discarded after.                                                                                                                                                                                  |

Rules are emitted in call order. `.deny()` and a subsequent `.allow()` for the same `(resource, action)` are both emitted — the engine's deny-wins logic decides precedence at evaluation time, not the builder.

### Generics

Signature: `defineRole<TUserAttrs extends object = object, TScope extends object = object>(): RoleBuilder<TUserAttrs, TScope>`. Exact shape: [docs api](https://aooth.moost.org/api/arbac#definerole).

The generics are pinned at builder construction. Every subsequent `.allow(...)` / `.use(...)` / privilege carries them through. Set the generics once at `defineRole<Attrs, Scope>()` and the rest type-checks for free.

## `definePrivilege()` — double-call pattern

A privilege is a reusable bundle of rules. The factory is curried into TWO calls:

```ts
const def = definePrivilege<TUserAttrs, TScope>(); // 1st call — binds generics
const factory = def((arg1, arg2) => [/* TArbacRule[] */]); // 2nd call — provides rule factory
// `factory` is now `(arg1, arg2) => TPrivilegeFunction<TUserAttrs, TScope>`
// `TPrivilegeFunction` is `() => TArbacRule[]`, suitable for `.use(...)`.
```

Worked example:

```ts
import { definePrivilege, defineRole } from "@aooth/arbac";

type Attrs = { dept: string };
type Scope = { dept: string };

const canManageUsers = definePrivilege<Attrs, Scope>()((scope: (a: Attrs, id: string) => Scope) => [
  { resource: "users", action: "read", scope },
  { resource: "users", action: "update", scope },
]);

const role = defineRole<Attrs, Scope>()
  .id("manager")
  .use(canManageUsers((a) => ({ dept: a.dept })))
  .build();
```

Why two calls? Generics. TypeScript inference only flows one direction through a single call. The first call pins `<TUserAttrs, TScope>` so the factory's `scope` parameter types and `TArbacRule` return type resolve. Forgetting the first `()`:

```ts
// WRONG — generics collapse to `unknown`, rules become weakly typed
const broken = definePrivilege((scope) => [...]);
```

## The `allowTable*` family

These privileges bake in the action vocabulary exposed by `AsDbController` (from `@atscript/moost-db`) so app developers don't have to memorize action names.

Exported constants: `TABLE_READ_ACTIONS` (`query`, `pages`, `getOne`, `getOneComposite`, `geo`, `meta`, `metaForm`), `TABLE_WRITE_ACTIONS` (`insert`, `update`, `replace`, `remove`, `removeComposite`), `TABLE_META_ACTIONS` (`meta`, `metaForm`), `TABLE_OP_ACTIONS` (op → actions map).

| Helper                                                | Emits                                      | Notes                                                                                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allowTableRead(resource, opts?)`                     | 7 allow rules — every `TABLE_READ_ACTIONS` | Read-side only. Includes `geo` — `.deny(r, "geo")` to block it.                                                                                                        |
| `allowTableWrite(resource, opts?)`                    | 12 allow rules — read + write actions      | Includes everything `allowTableRead` emits PLUS the 5 write actions.                                                                                                   |
| `allowTableOps(resource, ops, opts?)`                 | Actions of the listed ops, deduped         | Ops: `read`, `meta` (`meta`+`metaForm`), `insert`, `update`, `replace`, `remove` (+`removeComposite`). Insert-only form role: `["insert", "meta"]`. Unknown op throws. |
| `allowTableAction(resource, name \| string[], opts?)` | One allow rule per name                    | `allowTableAction(r, "x")` ≡ `allowTableAction(r, ["x"])`.                                                                                                             |
| `defineTableAccess(resource, def)`                    | read / write / action rules, one policy    | See below.                                                                                                                                                             |

All return `TPrivilegeFunction<TUserAttrs, TScope>` for `.use(...)`.

### `defineTableAccess` — one table policy

Use when reads, writes and actions of ONE table need different scopes over a shared row filter (instead of repeating the filter across several `allowTable*` calls):

```ts
import { defineTableAccess } from "@aooth/arbac";

defineTableAccess<Attrs, ArbacDbScope<typeof Task>>("tasks", {
  scope: (a) => ({ filter: { tenantId: a.tenantId }, projection: { notes: 0 } }), // shared
  read: true,
  write: { ops: ["insert", "update"], scope: () => ({ allowedFields: ["title", "status"] }) },
  actions: ["markDone"], // or { names, scope }
});
```

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Part scope merges over the shared one: `filter` CONJOINED (`$and`); WITH CHECK = `(shared.check ?? shared.filter) ∧ (part.check ?? part.filter)` — a part only narrows (a part `check: {}` does not drop the shared filter's check). Other keys: part wins, arrays not merged.                                                                                                                                                           |
| 2   | `write: true` / no `ops` = insert + update + replace + remove. The op list may add `meta` (forms without `read`).                                                                                                                                                                                                                                                                                                                        |
| 3   | An action granted by an earlier part (`read` → `write` → `actions`) is not re-emitted by a later one.                                                                                                                                                                                                                                                                                                                                    |
| 4   | Scope callbacks are NOT inference sites — pass `<Attrs, Scope>` explicitly or call inside `defineRole<A, S>().use(...)`.                                                                                                                                                                                                                                                                                                                 |
| 5   | A scope returning `null` / `undefined` (any rule, shared OR part scope) → that rule grants nothing: the engine treats it as not matching, so with no other allowing rule the evaluation is `allowed: false` (403 everywhere, attenuated too). NEVER build a filter from a possibly missing attribute: `{ tenantId: a.tenantId }` without one is not "no rows" — `null` means `IS NULL`, so every row with a NULL tenant becomes visible. |

`opts.scope` is `(attrs: TUserAttrs, userId: string) => TScope | null | undefined` (nullish = the rule admits nothing). When present, it attaches to EVERY generated rule. Omit `opts.scope` to grant unrestricted access (each rule will push `{}` into the scopes array).

```ts
import { defineRole, allowTableWrite, allowTableAction } from "@aooth/arbac";

type Attrs = { dept: string };
type Scope = { dept: string };

const editor = defineRole<Attrs, Scope>()
  .id("editor")
  .use(allowTableWrite("articles", { scope: (a) => ({ dept: a.dept }) }))
  .use(allowTableAction("articles", ["publish", "unpublish"]))
  .build();
```

The "db" in `db-privileges.ts` refers strictly to the `AsDbController` REST contract — no runtime DB I/O happens here. The helpers exist purely as a vocabulary shortcut.

## Hand-written `TArbacRole` literals

When you don't need the builder's ergonomics (e.g. roles loaded from a config file or DB), emit plain literals:

```ts
import type { TArbacRole } from "@aooth/arbac";

const role: TArbacRole<{ dept: string }, { dept: string }> = {
  id: "reader",
  name: "Reader",
  rules: [
    { resource: "articles", action: "read", scope: (a) => ({ dept: a.dept }) },
    { resource: "articles", action: "publish", effect: "deny" },
  ],
};
```

The engine doesn't care whether a role came from the builder or a literal — both end up in the same internal cache.
