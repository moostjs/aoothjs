---
description: Every export of @aooth/arbac - role builder, permissions for tables, the functions that combine filters, projections, controls and scopes, and the type generator.
---

# @aooth/arbac

Writes roles, and combines the scopes that they return. It has no framework and no database. It also exports everything of [`@aooth/arbac-core`](./arbac-core). The guides start at [Permissions](/arbac/).

In the signatures below, `TUserAttrs` are the attributes of your users and `TScope` is your type for a limit. With Moost tables that is [`ArbacDbScope`](./arbac-moost#arbacdbscope-t).

## Roles

### `defineRole<TUserAttrs, TScope>()` {#definerole}

Returns a `RoleBuilder`. Each method returns the builder again, `build()` returns the finished [`TArbacRole`](./arbac-core#tarbacrole). Guide: [Write a Role](/arbac/builder).

| Method                            | What it does                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `id(id)`                          | the name that is stored with the user. Without it, `build()` throws           |
| `name(name)`                      | a name for people                                                             |
| `describe(text)`                  | a description                                                                 |
| `allow(resource, action, scope?)` | allows an action. `scope` is `(attrs, userId) => TScope \| null \| undefined` |
| `deny(resource, action)`          | forbids it, for everything                                                    |
| `use(...privileges)`              | adds the rules of the functions below, or of your own                         |
| `build()`                         | the role                                                                      |

### `definePrivilege<TUserAttrs, TScope>()(factory)` {#defineprivilege}

```ts
const readReports = definePrivilege<Attrs, Scope>()((name: string) => [
  { resource: "reports", action: name },
]);
defineRole<Attrs, Scope>().id("finance").use(readReports("monthly"));
```

Makes a function of your own that returns rules. The two calls are needed, so that TypeScript finds the types of the arguments. Guide: [Reuse Rules](/arbac/reuse).

### `TPrivilegeFunction<TUserAttrs, TScope>` {#tprivilegefunction}

```ts
type TPrivilegeFunction<TUserAttrs, TScope> = () => TArbacRule<TUserAttrs, TScope>[];
```

What `use()` accepts.

## Permissions for a table {#table-privileges}

They write one rule for each action of a table controller. `opts` is `{ scope }`, a function as in `allow()`. Guide: [Permissions for a Table](/arbac/privileges).

| Function                                  | Allows or denies                                                       |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| `allowTableRead(resource, opts?)`         | all reads                                                              |
| `allowTableWrite(resource, opts?)`        | all reads **and** all writes                                           |
| `allowTableOps(resource, ops, opts?)`     | the operations of the list                                             |
| `denyTableOps(resource, ops)`             | forbids the operations of the list. `"update"` forbids `replace` too   |
| `allowTableAction(resource, name, opts?)` | one [row action](/moost/db-actions), or several with an array of names |
| `defineTableAccess(resource, def)`        | reads, writes and actions, each with its own scope                     |

An operation is one of `"read"`, `"meta"`, `"insert"`, `"update"`, `"replace"` and `"remove"` (type `TTableOp`). An unknown one throws.

### `defineTableAccess(resource, def)` {#definetableaccess}

| Field of `def` (`TTableAccessDef`) | Type                                               | Meaning                                                                                         |
| ---------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `scope`                            | `(attrs, userId) => TScope \| null \| undefined`   | for all parts                                                                                   |
| `read`                             | `true` or `{ scope }`                              | all reads                                                                                       |
| `write`                            | `true`, a list of operations, or `{ ops?, scope }` | without `ops` all four writes. An operation is a `TTableWriteOp`: every `TTableOp` but `"read"` |
| `actions`                          | a list of names, or `{ names, scope? }`            | row actions                                                                                     |

If a part has a scope too, the `filter` and `check` of both must hold. All other keys come from the part. When one of the two functions returns `null`, the part is not allowed. `TScope` must have the type `TTableAccessScope`: `{ filter?, check? }`, with any other keys.

### The names of the actions {#table-action-constants}

| Constant              | Value                                                                    |
| --------------------- | ------------------------------------------------------------------------ |
| `TABLE_READ_ACTIONS`  | `query`, `pages`, `getOne`, `getOneComposite`, `geo`, `meta`, `metaForm` |
| `TABLE_WRITE_ACTIONS` | `insert`, `update`, `replace`, `remove`, `removeComposite`               |
| `TABLE_META_ACTIONS`  | `meta`, `metaForm`                                                       |
| `TABLE_OP_ACTIONS`    | an object: for each `TTableOp` the list of its actions                   |

## Filters

A filter is an object [as in Atscript DB](https://db.atscript.dev/api/filters), such as `{ region: "North" }` (type `TScopeFilter`). `{}` and `undefined` mean: all rows. Guide: [Apply Scopes in Your Own Code](/arbac/scopes).

### `mergeScopeFilters(filters)` {#mergescopefilters}

Rows that **one** of the filters allows.

| Input                                                                             | Result                                    |
| --------------------------------------------------------------------------------- | ----------------------------------------- |
| `[]`                                                                              | `undefined`, all rows                     |
| one of them is `{}`                                                               | `undefined`, all rows                     |
| one filter                                                                        | the same filter                           |
| `[{ region: "North" }, { region: "South" }]`, one plain value for the same column | `{ region: { $in: ["North", "South"] } }` |
| all others                                                                        | `{ $or: [ … ] }`                          |

::: danger An empty list means all rows
Check first that the action is allowed, with [`normalizeScopes()`](#normalizescopes).
:::

### `conjoinScopeFilters(a, b)` {#conjoinscopefilters}

Rows that **both** allow: `{ $and: [a, b] }`. If one is empty, the other one. If both are, `undefined`.

### `DENY_FILTER` {#deny-filter}

`{ $or: [] }`, a filter that no row matches.

### `conjoinRowPolicies(a, b)` {#conjoinrowpolicies}

```ts
function conjoinRowPolicies(a: TRowPolicy, b: TRowPolicy): TRowPolicy;

interface TRowPolicy {
  filter?: TScopeFilter; // rows that may be read and changed
  check?: TScopeFilter; // what a written row must match. Default: the filter
}
```

Both policies must hold. The result has a `check` only when it differs from the `filter`.

## Projections

A projection says which columns are visible: `{ customer: 1 }` only this one, `{ margin: 0 }` all but this one, `{}` all. One object must not mix `1` and `0`, or the functions throw. A path such as `address.city` names a part of a nested object, and the name of the object stands for all of its parts.

### `unionProjections(...projections)` {#unionprojections}

Columns that **one** of them shows.

| Inputs                             | Result                                      |
| ---------------------------------- | ------------------------------------------- |
| none, or one of them is `{}`       | `{}`                                        |
| `{ a: 1 }`, `{ b: 1 }`             | `{ a: 1, b: 1 }`                            |
| `{ a: 0, b: 0 }`, `{ b: 0, c: 0 }` | `{ b: 0 }`: hidden only if all hide it      |
| `{ a: 0 }`, `{ b: 0 }`             | `{}`                                        |
| `{ a: 0, b: 0 }`, `{ a: 1 }`       | `{ b: 0 }`: what a list shows is not hidden |

### `intersectProjections(a, b, childrenOf?)` {#intersectprojections}

Columns that **both** show. The result is `null` when there is none. Do not replace it by `{}`, that would show everything.

| Inputs                                   | Result                                                 |
| ---------------------------------------- | ------------------------------------------------------ |
| `{}`, `{ a: 1 }`                         | `{ a: 1 }`                                             |
| `{ a: 1, b: 1 }`, `{ b: 1, c: 1 }`       | `{ b: 1 }`                                             |
| `{ a: 0 }`, `{ b: 0 }`                   | `{ a: 0, b: 0 }`                                       |
| `{ a: 1, b: 1 }`, `{ b: 0 }`             | `{ a: 1 }`                                             |
| `{ a: 1 }`, `{ b: 1 }`                   | `null`                                                 |
| `{ address: 1 }`, `{ "address.zip": 0 }` | `null`. With `childrenOf` the other parts of `address` |

`childrenOf` is a function `(path) => string[]` (type `TProjectionChildren`) that names the parts of a nested object.

### `restrictProjection(desired, accessControl, childrenOf?)` {#restrictprojection}

For a request that asks for some columns: what it asked for, limited to what is allowed. If nothing is left, it returns `accessControl`, and not an empty answer.

| `desired`        | `accessControl` | Result     |
| ---------------- | --------------- | ---------- |
| `{}`             | `{ a: 1 }`      | `{ a: 1 }` |
| `{ a: 1, b: 1 }` | `{ b: 0 }`      | `{ a: 1 }` |
| `{ b: 1 }`       | `{ b: 0 }`      | `{ b: 0 }` |

### More for projections {#projection-helpers}

| Function                                        | What it does                                                                              |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `isFieldAllowed(field, projection)`             | whether the column, or a part of it, is visible                                           |
| `getProjectionMode(projection)`                 | `"include"`, `"exclude"` or `"empty"` (type `TProjectionMode`)                            |
| `expandExcludeToLeaves(projection, childrenOf)` | writes a hidden object as its single parts. For databases that cannot hide a whole object |

The type `TProjection` is `Record<string, 0 | 1>`.

## Controls

Controls limit the special keys of a query, such as `$with` or `$search`. A gate (type `ControlGate`) is `true`, `false`, or for `$with` and `$groupBy` a list of names. A key that is missing is allowed. Guide: [`controls`](/moost/db-controls#control-gates).

### `unionControlsPolicy(scopes)` {#unioncontrolspolicy}

Takes the scopes, not the controls. What **one** of them allows is allowed.

| Of the scopes                  | Result for the key              |
| ------------------------------ | ------------------------------- |
| one has no `controls` at all   | nothing is limited, for any key |
| one has no such key, or `true` | allowed, the key is left out    |
| some lists, others `false`     | all names of the lists          |
| all `false`                    | `false`                         |

A list for any other key than `$with` and `$groupBy` throws.

### `intersectControlsPolicy(a, b)` {#intersectcontrolspolicy}

Takes two objects of gates. Both must allow it: `false` wins, two lists give their common names, and a list wins over `true`.

## Scopes

These functions work with the whole scope of a table, `TDbScope`:

```ts
interface TDbScope {
  filter?: TScopeFilter;
  check?: TScopeFilter;
  projection?: object;
  controls?: object;
  allowedFields?: readonly string[];
  set?: object;
  nestedWrites?: readonly string[];
  checkRefs?: true | readonly string[];
  with?: object;
}
```

The [keys are explained](./arbac-moost#arbacdbscope-t) with `ArbacDbScope`. `DB_SCOPE_KEYS` is the list of their names.

### `normalizeScopes(outcome)` {#normalizescopes}

```ts
function normalizeScopes<S extends object>(outcome: {
  allowed: boolean;
  scopes?: (S | null | undefined)[];
}): S[] | undefined;
```

The scopes of an answer of `evaluate()`, or `undefined` when the action is not allowed. Call it first, and refuse on `undefined`. An answer that is allowed but has no `scopes` gives `[{}]`, no limit.

### `unionOutcomes(outcomes)` {#unionoutcomes}

The same for several answers: all scopes of those that allow, or `undefined` when none does.

### `effectiveScope(scopes)` {#effectivescope}

```ts
function effectiveScope<S extends TDbScope>(scopes: readonly S[]): TEffectiveDbScope<S>;
```

What the scopes of several rules give together. Pass a list that has at least one scope: an empty one means no limit.

| Field              | Type                  | Combined how                                                                                                                   |
| ------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `filter`           | filter or `undefined` | [`mergeScopeFilters`](#mergescopefilters)                                                                                      |
| `check`            | filter or `undefined` | the same, with the `filter` of a scope that has no `check`                                                                     |
| `hasExplicitCheck` | `boolean`             | whether one scope has a `check`                                                                                                |
| `projection`       | projection            | [`unionProjections`](#unionprojections)                                                                                        |
| `controls`         | gates                 | [`unionControlsPolicy`](#unioncontrolspolicy)                                                                                  |
| `allowedFields`    | `Set` or `undefined`  | all lists together. A scope **without** a list does not lift those of the others. A relation in `nestedWrites` counts as named |
| `set`              | object or `undefined` | all values. For the same column the later scope wins                                                                           |
| `nestedWrites`     | `Set`                 | all lists together                                                                                                             |
| `checkRefs`        | `true` or a `Set`     | only what **every** scope asks for                                                                                             |
| `withNames`        | `Set`                 | the relations that a scope limits                                                                                              |
| `withScopes(name)` | list of scopes        | the limits for one relation                                                                                                    |

[What happens to each limit](/arbac/several-roles#each-limit) explains what this means for a user with two roles.

### `conjoinScopes(a, b, opts?)` {#conjoinscopes}

```ts
function conjoinScopes<S extends TDbScope>(
  a: readonly S[],
  b: readonly S[],
  opts?: TConjoinScopesOptions<S>,
): S;
```

One scope in which both lists hold, for example the user (`a`) and a token with fewer rights (`b`). It is never wider than either of them.

| Option       | Meaning                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `fields`     | the rules for [your own keys](#tscopefieldrule-s-tscopefieldrules-s). A key without a rule throws `ScopeFieldConfigError` |
| `childrenOf` | the parts of a nested object, as for [`intersectProjections`](#intersectprojections)                                      |
| `checkRefs`  | how to combine `checkRefs`. Default: all names of both sides                                                              |

For the same column in `set`, `a` wins. If the two sides have no common column, no row matches.

### `intersectEnabled(inputs)` {#intersectenabled}

The names that every input has. An input is a `Set`, or `true` for all names. It is how `checkRefs` of several roles are combined.

### `needsInheritedConjunction(scope)`, `INHERITED_CONJUNCTION` {#inherited-conjunction}

A scope under `with` that only one of the two sides had is marked with this symbol. The other side said nothing about the relation, so what it may see there is decided by its permission for the related table. If you apply `with` yourself, combine a marked scope with that permission, or hide the relation. The controllers of `@aooth/arbac-moost` do it.

## Your own keys {#custom-fields}

### `TScopeFieldRule<S>`, `TScopeFieldRules<S>` {#tscopefieldrule-s-tscopefieldrules-s}

```ts
interface TScopeFieldRule<S extends object = TDbScope> {
  conjoin(a: readonly S[], b: readonly S[]): unknown;
  rowFilter?(value: unknown, scope: S): TScopeFilter | undefined;
}
type TScopeFieldRules<S extends object = TDbScope> = Readonly<Record<string, TScopeFieldRule<S>>>;
```

- `conjoin` returns the one value in which both sides hold. `undefined` means no limit.
- `rowFilter` returns the condition on rows that the value stands for. Its result is remembered, so it may use only its two arguments.

Guide: [Your Own Scope Fields](/arbac/custom-scope-fields).

### `applyScopeFieldFilters(scopes, fields, opts?)` {#applyscopefieldfilters}

Adds the result of each `rowFilter` to the `filter` of its scope, also under `with`. The scopes that you pass are not changed. `opts.onUnknownField(name)` (`TApplyScopeFieldFiltersOptions`) is called for a key without a rule. The controllers call this function for you. In your own code, call it before you combine the scopes.

### `ScopeFieldConfigError` {#scopefieldconfigerror}

A scope has a key that is neither known nor registered. `field` is its name. It is a mistake in the set-up, so do not show it to users.

## Generate types {#codegen}

Guide, with the command `aoothjs-arbac-codegen`: [Generate Types](/arbac/codegen).

### `extractResourceActions(roles, options?)` {#extractresourceactions}

```ts
function extractResourceActions(
  roles: readonly TArbacRole<any, any>[],
  options?: { includeWildcards?: boolean },
): TResourceActionMap;
```

Collects all names of the roles, also those of denies. Names with `*` are left out, unless `includeWildcards` is `true`.

### `TResourceActionMap` {#tresourceactionmap}

```ts
interface TResourceActionMap {
  resources: Map<string, Set<string>>; // the actions of each resource
  allResources: Set<string>;
  allActions: Set<string>;
}
```

### `generateResourceTypes(map, options?)` {#generateresourcetypes}

Returns the TypeScript source as a string. It writes no file.

| Field of `options` (`TCodegenOptions`) {#tcodegenoptions} | Default                                     | Meaning                                                                                                                              |
| --------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `resourceTypeName`                                        | `"Resource"`                                | name of the type with all resources                                                                                                  |
| `actionTypeName`                                          | `"Action"`                                  | name of the type with all actions                                                                                                    |
| `resourceActionMap`                                       | `true`                                      | also write `<resourceTypeName>ActionMap`, the actions of each resource. For a resource that has only actions with `*` it is `string` |
| `header`                                                  | `// Auto-generated by @aooth/arbac codegen` | the first line. `""` leaves it out                                                                                                   |

## `stableKey(value)` {#stablekey}

A text for a value like JSON, also with a `bigint`, to compare filters or remove doubles. The order of the keys counts: `{ a: 1, b: 2 }` and `{ b: 2, a: 1 }` give two texts.
