---
description: Use the limits of a role in code of your own - find rows, choose columns, and what to check in a query that comes from a client.
---

# Apply Scopes in Your Own Code

The [controllers for tables](/moost/db-controllers) apply the limits of a role by themselves. For a route of your own in a Moost app, [`useArbacDbScope()`](/moost/db-custom-routes) does it, writes included. This page is for the rest: a job, a report, or a server without Moost.

```ts
import {
  conjoinScopeFilters,
  effectiveScope,
  normalizeScopes,
  restrictProjection,
} from "@aooth/arbac";
import { db } from "./db";
import { arbac } from "./roles";
import { Order } from "./shop.as";

interface Caller {
  id: string;
  roles: string[];
  attrs: { region: string };
}

export async function findOrders(caller: Caller, customer: string, columns: string[]) {
  const answer = await arbac.evaluate({ resource: "orders", action: "query" }, caller);
  const scopes = normalizeScopes(answer);
  if (!scopes) throw new Error("Not allowed"); // your 403

  const limits = effectiveScope(scopes);
  const wanted = Object.fromEntries(columns.map((name) => [name, 1 as const]));
  return db.getTable(Order).findMany({
    filter: conjoinScopeFilters(limits.filter, { customer }) ?? {},
    controls: { $select: restrictProjection(wanted, limits.projection) },
  });
}
```

1. `normalizeScopes()` gives the list of scopes, or `undefined` when the user may not do this at all. Stop then.
2. `effectiveScope()` makes one set of limits out of the list, by the rules for [several roles](./several-roles#each-limit).
3. `conjoinScopeFilters()` combines the limit and your own condition, so that both must hold. `undefined` means all rows.
4. `restrictProjection()` takes the columns that somebody wants, and leaves only those that the role shows. If nothing is left, or nothing was asked for, you get all columns that the role shows.

::: danger Do not read `answer.scopes` yourself
- `scopes[0]` is the limit of one role. A user can have several.
- `answer.scopes ?? []` makes "not allowed" look like "no limit".
- `{ ...limits.filter, ...own }` drops the limit when both name the same column. Then `?region=South` gives Ana the orders of the South.
:::

## A filter or sort order from the client {#hidden-columns}

Do not pass a filter of the client on. Somebody who does not see the margin could ask for all orders with `margin > 90` and learn it from the result. Sorting tells the same. Take single values, as above, or check each column:

```ts
import { isFieldAllowed } from "@aooth/arbac";

if (!isFieldAllowed(sortBy, limits.projection)) throw new Error("Unknown column"); // your 400
```

## The form of a filter {#mergescopefilters}

A scope filter has the form of a MongoDB query, which [Atscript DB](https://db.atscript.dev/api/filters) uses too. For another query builder, translate what `effectiveScope()` returns. It can contain:

| Roles                           | `limits.filter`                           |
| ------------------------------- | ----------------------------------------- |
| one with `{ region: "North" }`  | `{ region: "North" }`                     |
| two that differ in the value    | `{ region: { $in: ["North", "South"] } }` |
| two that differ in more         | `{ $or: [ … ] }`                          |
| one without a filter among them | `undefined`: every row                    |

`conjoinScopeFilters()` adds `{ $and: [ … ] }`.

## Combine two limits so that both hold

`effectiveScope()` adds up. When two limits must both hold, for example those of a user and those of a token, use `conjoinScopes(userScopes, tokenScopes)`. It returns one scope that is never wider than either side.

## Writes

A write needs more than a filter: the stored row must be in reach, the new row must stay there, and some columns may not be set. In Moost, use the controllers or [`useArbacDbScope()`](/moost/db-custom-routes), which check all of it in one transaction.

## Your own scope fields {#custom-scope-fields}

Moved to a page of its own: [Your Own Scope Fields](./custom-scope-fields).

### Fields that restrict rows {#fields-that-restrict-rows-rowfilter}

See [A field that limits rows](./custom-scope-fields#row-filter).

## Next steps

- [Check a Permission in Code](/moost/check-in-code), in a Moost app
- [API: scope functions](/api/arbac#effectivescope)
