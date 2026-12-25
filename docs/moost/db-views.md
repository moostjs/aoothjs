---
description: Serve a view that writes to its table, and know which rule names fields of the view and which only fields of the table.
---

# Writable Views

A [writable view](https://db.atscript.dev/views/writable-views) shows an order together with the name of the customer, and writes to the table of the orders. One ARBAC controller serves both:

```atscript
// src/views.as
import { Customer, Order } from './shop'

@db.view 'order_rows'
@db.view.for Order
@db.view.joins Customer, `Customer.id = Order.customerId`, 'left'
@db.view.writable
export interface OrderRow extends Order {
    customerName?: Customer.name
    customerLimit?: Customer.creditLimit

    @db.compute `total - margin`
    cost?: number
}
```

```ts
// src/orders.ts
import { defineRole, defineTableAccess } from "@aooth/arbac";
import { type ArbacDbScope, ArbacResource, AsArbacDbController } from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import { OrderRow } from "./views.as";

type Attrs = { region: string };

export const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    defineTableAccess<Attrs, ArbacDbScope<typeof OrderRow>>("orders", {
      scope: (user) => ({
        filter: { region: user.region }, // a field of the table: right for both sides
        projection: { margin: 0, customerLimit: 0 },
      }),
      read: true,
      write: ["update"],
    }),
  )
  .build();

@TableController(OrderRow, "orders")
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof OrderRow> {}
```

## Which fields a rule can name

| Rule for                                | Works on  | `filter` and `check` can name       |
| --------------------------------------- | --------- | ----------------------------------- |
| reading                                 | the view  | every field, such as `customerName` |
| `insert`, `update`, `replace`, `remove` | the table | only fields of the table            |

A rule for writing with a field of the view, such as `{ customerName: "Kiosk" }`, refuses every write with a `403`. Everything else on [Limit What Is Written](./db-write) is as with a table.

The fields of the view itself, here `customerName`, `customerLimit` and `cost`, are ignored in a body, and `/meta` marks them as `readOnly`.

## Hide the columns of the other table {#fields}

::: danger A joined column has no rule of its own
The credit limit of the customer comes with the order, whatever the role may see at `customers`. It is also visible when you hide `customerId`. Name each such column in the `projection`, or list only the visible fields with `1`. This holds for every view, also one that is only read.
:::

[Computed fields](./db-read#derived-computed-and-json-columns) are different: `cost` disappears together with `margin`.

## The view and its table

- When no ARBAC controller serves the table `Order` itself, the rules of this controller count for it too: for `$with=orders` at a customer, and for `checkRefs`. When there is one, its rules count.
- `$with=orders` reads the table. So the parts of the rule that name fields of the view cannot be used: such a `filter` shows no rows there.

## Next steps

- [Limit What Is Read](./db-read) and [Limit What Is Written](./db-write)
- [Actions on a view](./db-actions#actions-listed-on-a-view-dbactionsfrom), for a view that is not writable
