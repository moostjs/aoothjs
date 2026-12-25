---
description: What a user with two roles may do - rows and columns are added separately, which can give more than both roles, and how to avoid it.
---

# Users with Several Roles

A user with two roles may do what either of them allows, and nothing that one of them denies. For the action itself this is easy. For the limits of a table it needs care.

::: danger Two roles can give more than you see in them
Rows and columns are added up **separately**. Ana has two roles:

- `sales`: all columns, but only the orders of her region
- `support`: all orders, but only the column `customer`

Together she reads **all columns of all orders**, the margin of other regions included. Neither role allows that. The same happens with writes, when one role limits the rows and the other one the columns with `projection`.
:::

## Avoid it

Pick one of these for each table where roles can meet:

- **Hide the same columns in all of them.** If `sales` and `support` both have `projection: { margin: 0 }`, nobody with these two roles sees a margin.
- **Give a person only one role** that allows this table.
- **Use a second controller** with a resource name of its own. Its permissions do not mix with those of the first one:

```ts
import { ArbacResource, AsArbacDbController } from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import { Order } from "./shop.as";

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {}

@TableController(Order, { prefix: "support-orders", canonical: false })
@ArbacResource("support-orders")
export class SupportOrdersController extends AsArbacDbController<typeof Order> {}
```

The role `support` then allows `support-orders` instead of `orders`, and its users ask `GET /support-orders/query`. With [`canonical: false`](https://db.atscript.dev/http/routes#several-controllers), pickers for an order go on using the first controller. One place still adds them up: orders that come as [related rows](/moost/db-relations) of another table.

## What happens to each limit {#each-limit}

| Key of the scope  | With several roles                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `filter`, `check` | a row that one role allows is allowed. A role without a filter allows all rows                                                                               |
| `projection`      | a column that one role shows is shown. A role without a projection shows all                                                                                 |
| `allowedFields`   | the lists are added up. A role **without** a list adds nothing: `admin` without a list, and `editor` with `["customer"]`, may together write only `customer` |
| `set`             | all values are set. For the same column the role that stands **later** in the list of the user wins                                                          |
| `controls`        | what one role allows is allowed. A role without `controls` lifts the limits of all others                                                                    |
| `nestedWrites`    | added up                                                                                                                                                     |
| `checkRefs`       | checked only when **every** role asks for it                                                                                                                 |
| `with`            | for a relation that some of the roles name, their limits are added up. The other roles count for nothing here                                                |

A role takes part only if it allows the action in question. A role that can only read does not change what may be written.

`allowedFields` surprises most: a second role can make a user write less. The fields that are not allowed are dropped, and the answer is a `200`. Give every role that may write the table a list, or none.

## See what a user gets {#see-what-a-user-gets}

Ask the engine, with the roles that you want to combine:

```ts
import { effectiveScope, normalizeScopes } from "@aooth/arbac";
import { arbac } from "./roles";

const answer = await arbac.evaluate(
  { resource: "orders", action: "query" },
  { id: "ana-id", roles: ["sales", "support"], attrs: { region: "North" } },
);
const scopes = normalizeScopes(answer);
if (!scopes) {
  console.log("not allowed");
} else {
  const { filter, projection } = effectiveScope(scopes);
  console.log(filter, projection); // undefined {}  → all rows, all columns
}
```

`undefined` for the rows and `{}` for the columns mean: no limit.

## Next steps

- [Permissions for a Table](./privileges)
- [Limit What Is Written](/moost/db-write)
