---
description: Forbid totals, search, sorting or related rows for a role, or allow only some groups and relations.
---

# Limit What a Query May Do

`filter` and `projection` say what a caller can see. `controls` says how they may ask for it. This role may read orders, but not calculate totals, and may load the customer but no other relation:

```ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import { Order } from "./shop.as";

type Attrs = { region: string };

export const packer = defineRole<Attrs, ArbacDbScope>()
  .id("packer")
  .use(
    allowTableRead<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => ({
        filter: { region: user.region },
        controls: { $groupBy: false, $with: ["customer"] },
      }),
    }),
  )
  .build();
```

| Request                                      | Answer                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------- |
| `?$groupBy=region&$select=region,count(*):n` | `403 Control "$groupBy" is not allowed for your role`                   |
| `?$with=lines`                               | `403 Control "$with=lines" is not allowed for your role`                |
| `?$with=customer`                            | `200`, with the customers that the role [may read](./db-relations#with) |

The code of the error is `ARBAC_CONTROL_NOT_ALLOWED`, or `ARBAC_CONTROL_VALUE_NOT_ALLOWED` for a value that is not in the list.

## What you can write {#control-gates}

| Value               | Meaning                           | For                    |
| ------------------- | --------------------------------- | ---------------------- |
| `true`, or no entry | allowed                           | every control          |
| `false`             | a request that uses it is refused | every control          |
| a list              | only these values are allowed     | `$with` and `$groupBy` |

The names are those of the [URL](https://db.atscript.dev/http/query-parameters): `$select`, `$sort`, `$nulls`, `$skip`, `$limit`, `$count`, `$page`, `$size`, `$search`, `$snippet`, `$index`, `$fuzzy`, `$rank`, `$vector`, `$threshold`, `$actions`, `$groupBy`, `$having`, `$rowOrder`, `$from`, `$with`, and for `/geo` `$center`, `$minDistance` and `$maxDistance`. A list for another control than the two is a `500`.

- **`$with`** takes relations, and with a dot what is behind them: `["customer", "customer.orders"]`. Filters like `?customer=$some(…)` need the permission too, also inside one another.
- **`$groupBy`** takes fields of the table. For `bucket(createdAt,month):month` write `createdAt`, not `month`.
- A total without groups, such as `$select=sum(total):t`, is refused by `$groupBy: false`. A list allows it.
- Filters cannot be limited here. Use [`projection`](./db-read#hidden) for fields that nobody may filter by, or [`@db.table.filterable`](https://db.atscript.dev/http/query-gate) for all callers.
- `$limit: false` does not make a query smaller: it forbids to send a limit. Set a [largest size](https://db.atscript.dev/http/permissions#limit-the-size) in the controller.

## Two roles

A control is forbidden only when **every** role that lets the user read the table forbids it. A role without `controls` allows all of them. Lists are put together.

## In the user interface

[`/meta`](./db-meta) leaves out what the caller may not use, so a table can hide its buttons for search and totals.

## Next steps

- [Limit What Is Read](./db-read)
- [Users with Several Roles](/arbac/several-roles)
