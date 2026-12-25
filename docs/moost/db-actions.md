---
description: Let a role run an action such as "ship" on some rows only, also for all matching rows and for actions that a view lists.
---

# Actions

An [action](https://db.atscript.dev/http/actions) is a command such as "ship this order". Each action needs a rule of its own, and that rule says on which rows it may run:

```ts
// src/orders.ts
import { allowTableAction, allowTableRead, defineRole } from "@aooth/arbac";
import {
  type ArbacDbScope,
  ArbacResource,
  AsArbacDbController,
  useArbacDbScope,
} from "@aooth/arbac-moost";
import { DbAction, DbActionID, notFoundError, TableController } from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { Order } from "./shop.as";

type Attrs = { region: string };

export const warehouse = defineRole<Attrs, ArbacDbScope>()
  .id("warehouse")
  .use(
    allowTableRead("orders"), // sees the orders of all regions
    allowTableAction<Attrs, ArbacDbScope<typeof Order>>("orders", ["ship"], {
      scope: (user) => ({ filter: { region: user.region } }), // ships those of its own
    }),
  )
  .build();

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {
  @Post("actions/ship")
  @DbAction("ship", { label: "Ship" })
  async ship(@DbActionID() id: { id: number }) {
    const scope = await useArbacDbScope<typeof Order>();
    const done = await this.table.updateMany(scope.filter(id), { status: "shipped" });
    if (done.matchedCount === 0) throw notFoundError();
    return { message: "Shipped" };
  }
}
```

The name in the rule is the name in `@DbAction`. `allowTableRead` and `allowTableWrite` contain no actions.

| Request of the warehouse in North                                      | Answer                             |
| ---------------------------------------------------------------------- | ---------------------------------- |
| `POST /orders/actions/ship` with `{"ids":{"id":1}}`, an order of North | `201`                              |
| the same with an order of South, or one that does not exist            | `404`, and the method does not run |
| by somebody without the rule                                           | `403`                              |

## What the rule does {#row-actions-run-only-where-their-grant-reaches}

- **The right to read adds nothing and limits nothing.** An action rule without a `filter` runs on every row, also on one that the user cannot read, if they send the id. Write the filter at each rule, or once with [`defineTableAccess`](/arbac/privileges).
- For an action on [several rows](https://db.atscript.dev/http/action-rules#rows-batch-mode), one row out of reach refuses the request with `409`, or is left out with `onDisabledRows: "skip"`.
- **The method itself is not limited.** What it writes is checked only if you do it, as `scope.filter(id)` above. For inserts and other tables see [Your Own Routes and Overrides](./db-custom-routes#use-the-rules).
- An action for the whole table gets no ids, so nothing is filtered for it. Use `useArbacDbScope()` there too.

## Which actions a row allows

The [lists for the user interface](https://db.atscript.dev/http/action-availability) follow the rules:

- `?$actions=true` names `ship` only at the orders where this user may ship.
- `GET /orders/meta/actions/1` needs no right to read. It needs a rule for at least one action on rows, else `403`. For a row out of reach, and for one that does not exist, it answers `{ "actions": [] }`.

The rule [`disabled`](https://db.atscript.dev/http/action-rules) of an action sees only the fields that the scope of the action shows. In a list it sees only those that the reader sees too. A hidden field is `undefined` there, so write rules that refuse then.

## A limit that no scope can express {#bounding-an-action-by-its-candidate-rows}

A scope knows only the attributes of the user. When the answer is in another place, override `actionRowScope()` and add your condition to that of the role:

```ts
import { ArbacResource, AsArbacDbController, conjoinScopeFilters } from "@aooth/arbac-moost";
import { TableController, type TDbActionScopeContext } from "@atscript/moost-db";
import { paidOrders } from "./payments"; // your own service
import { Order } from "./shop.as";

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {
  // …the method ship() as above

  protected override async actionRowScope(name: string, ctx?: TDbActionScopeContext) {
    const allowed = await super.actionRowScope(name, ctx);
    if (name !== "ship" || !ctx) return allowed;
    const rows = await ctx.loadRows(["id"]);
    const paid = await paidOrders(rows.map((row) => row.id as number));
    return conjoinScopeFilters(allowed, { id: { $in: paid } });
  }
}
```

Never return your own filter alone: that would open the action for rows of other regions. What `ctx` contains is in the [docs of Atscript DB](https://db.atscript.dev/http/action-access#action-row-scope-candidates).

## All matching rows {#query-targets-read-and-action}

With [`queryTarget`](https://db.atscript.dev/http/query-targets) a client sends a filter instead of ids. Such a request reaches only rows that the user may **both read and ship**:

- Somebody with the right to ship, but not to read, gets a `403`, also for a count with `dryRun`. They can ship by id.
- The filter can use only fields that they can read. Others are a `400`.
- A `$search` that could look into no visible field is a `400 TARGET_INVALID`. It never means "all rows".

## Actions on a view {#actions-listed-on-a-view-dbactionsfrom}

A view can offer the actions of a table with [`@DbActionsFrom`](https://db.atscript.dev/http/view-actions):

```ts
import { ArbacResource, AsArbacDbReadableController } from "@aooth/arbac-moost";
import { DbActionsFrom, ReadableController } from "@atscript/moost-db";
import { OrdersController } from "./orders";
import { OrderListRow } from "./views.as";

@ReadableController(OrderListRow)
@DbActionsFrom(() => OrdersController)
@ArbacResource("order-list")
export class OrderListController extends AsArbacDbReadableController<typeof OrderListRow> {}
```

- Who may see the rows: the rules for `order-list`. **Those for `orders` do not count there.** Without a `filter` the view shows every region.
- Who may ship: only the rule for `ship` on `orders`. A rule for `ship` on `order-list` does nothing.
- For all matching rows of the view, the user needs the right to read the view. Orders that they may not ship are reported as `skipped`.

## Orders of a query in another action {#resolve-query}

[`resolveQuery()`](https://db.atscript.dev/http/resolve-query) gives an action of another table the orders that match a query. It is a read by the current user: they need the right to read `orders`, and get only the rows and fields of that rule. The rule for the action that calls it does not count for the orders.

## Next steps

- [Your Own Routes and Overrides](./db-custom-routes)
- [Permissions for a Table](/arbac/privileges)
- [What `/meta` Shows](./db-meta)
