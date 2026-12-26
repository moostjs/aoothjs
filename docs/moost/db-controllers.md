---
description: Serve a table over HTTP with one empty class, and let the roles decide which rows, fields and writes each caller gets.
---

# Tables with Permissions

`AsArbacDbController` serves a table over HTTP and asks the roles of the caller at every request. Which rows somebody sees, which fields, and what they may write stands in the role. The controller stays empty.

This page goes on with the [Quick Start](/guide/quick-start), where Ana from sales could only read. Now she may also add and change orders. Two columns of the table get [a default](https://db.atscript.dev/api/defaults), so that she does not have to send them:

```atscript
// src/shop.as (User stays as it is)
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    customer: string
    region: string

    @db.default 'new'
    status: string

    total: number

    @db.default '0'
    margin: number
}
```

One rule for the whole table replaces the old role `sales`:

```ts
// src/orders.ts
import { allowTableRead, defineRole, defineTableAccess } from "@aooth/arbac";
import {
  type ArbacDbScope,
  ArbacResource,
  AsArbacDbController,
  MoostArbac,
} from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import { Order } from "./shop.as";

type Attrs = { region: string };
type OrderScope = ArbacDbScope<typeof Order>;

const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    defineTableAccess<Attrs, OrderScope>("orders", {
      // for reading and writing
      scope: (user) => ({ filter: { region: user.region }, projection: { margin: 0 } }),
      read: true,
      write: {
        ops: ["insert", "update"],
        // for writing, in addition
        scope: (user) => ({
          allowedFields: ["customer", "total"],
          set: { region: user.region },
        }),
      },
    }),
  )
  .build();

const finance = defineRole<Attrs, ArbacDbScope>()
  .id("finance")
  .use(allowTableRead("orders"))
  .build();

export const arbac = new MoostArbac<Attrs, ArbacDbScope>();
arbac.registerRole(sales);
arbac.registerRole(finance);

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {}
```

`@ArbacResource("orders")` is the name that the rules use. Without it the name is that of the class, `OrdersController`.

Order 1 is in Ana's region North, order 2 in South. This is what she gets:

| Request                                                                             | Answer                                               |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `GET /orders/query`                                                                 | `200` with the orders of North, without `margin`     |
| `GET /orders/one/2`                                                                 | `404`, like an order that does not exist             |
| `POST /orders` with `{"customer":"Bakery","total":80,"region":"South","margin":70}` | `201`. Stored with `region: "North"` and `margin: 0` |
| `PATCH /orders` with `{"id":1,"total":450}`                                         | `200`                                                |
| `PATCH /orders` with `{"id":2,"total":1}`                                           | `404`, and nothing is written                        |
| `DELETE /orders/1`                                                                  | `403`: no rule allows it                             |

The requests themselves are those of [Atscript DB](https://db.atscript.dev/http/crud). Which name a rule uses for which request, and the other ways to write one, are in [Permissions for a Table](/arbac/privileges).

## What a scope can limit {#arbacdbscope-t-contract}

The function `scope` gets the [attributes of the user](./atscript) and returns any of these:

| Key             | What it does                                                 | Explained in                                              |
| --------------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| `filter`        | the rows that can be read, changed and deleted               | [Limit What Is Read](./db-read)                           |
| `projection`    | the fields that can be seen                                  | [Limit What Is Read](./db-read#fields)                    |
| `allowedFields` | the fields that a write may set                              | [Limit What Is Written](./db-write#allowedfields-and-set) |
| `set`           | values that the server writes, whatever the client sends     | [Limit What Is Written](./db-write#set)                   |
| `check`         | how a row must look after a write. Default: `filter`         | [Limit What Is Written](./db-write#check)                 |
| `with`          | rows and fields of a related table                           | [Related Rows](./db-relations#with)                       |
| `nestedWrites`  | the related rows that may be written together with the row   | [Related Rows](./db-relations#nested-writes)              |
| `checkRefs`     | foreign keys may only point to rows that the caller can read | [Related Rows](./db-relations#check-refs)                 |
| `controls`      | sorting, totals, search and more                             | [Limit What a Query May Do](./db-controls)                |

A rule without a scope, and a scope `{}`, allow every row and field. A scope function that returns `null` allows nothing.

::: warning Somebody with two roles can get more than both
The rows of all roles are put together, and so are the fields. "Own rows with all fields" and "all rows with few fields" make all rows with all fields. Read [Users with Several Roles](/arbac/several-roles) before you give a second role to somebody.
:::

A key of your own next to these must be registered with `MoostArbac.registerScopeFields()`. Otherwise each request that gets it is a `500`: see [Your Own Scope Fields](/arbac/custom-scope-fields).

## Every request is checked {#fail-closed-every-endpoint}

- **No rule, no access.** All built-in routes and all [actions](./db-actions) answer `403` with the code `ARBAC_INSUFFICIENT_PRIVILEGES`, or `401` to somebody who is not signed in.
- The controller asks by itself. It does so also when the app has no [`arbacAuthorizeInterceptor`](./arbac-authorize), and on a class with `@Public()`. To open a table to everybody, serve it with the [`AsDbController`](https://db.atscript.dev/http/setup) of Atscript DB and `@Public()`.
- **Your own routes in the class are different.** They have no filter, and `@Public()` opens them: see [Your Own Routes and Overrides](./db-custom-routes).
- The rules count for this controller. Another controller for the same table needs a resource name and rules of its own.

::: tip Test each role once
A mistake in a scope shows at the first request, not at the start. It is a `500` without details, and the reason is in the log: a key that nobody registered, an `async` scope function, or `1` and `0` in one `projection`. A `filter` with a wrong field name is a `400` for reads and a `403` for writes.
:::

## Hidden fields do not exist for the caller {#column-scope-security-floor}

A field that the `projection` hides cannot be used in a filter, for sorting or in a total either. The answer is `400 Unknown field "margin"`, the same as for a name that no table has. [Limit What Is Read](./db-read#hidden) has the details.

## Many customers in one table {#row-owner}

When each row belongs to one customer of your app, say so in the model, with [`@db.table.ownedBy`](https://db.atscript.dev/api/row-owner). The controller names the customer, and the rules no longer have to:

```ts
@TableController(Invoice)
@ArbacResource("invoices")
export class InvoicesController extends AsArbacDbController<typeof Invoice> {
  protected override async rowOwner() {
    const caller = await useArbac().principal<{ tenantId: string }>();
    return (await caller.attrs()).tenantId;
  }
}
```

The rules then work inside the rows of this customer. A rule without a scope allows all rows of one customer, never those of another. This holds for related rows, `checkRefs` and actions too, and a rule that somebody forgets a filter in shows nothing of a stranger.

`useArbac` comes from `@aooth/arbac-moost`, and `tenantId` is one of the [attributes of the user](./atscript). A caller without one gets an error, not all rows.

## Only reading

For a [view](https://db.atscript.dev/views/), or a table that nobody changes over HTTP, use `AsArbacDbReadableController`. It has no routes for writing:

```ts
import { ArbacResource, AsArbacDbReadableController } from "@aooth/arbac-moost";
import { ReadableController } from "@atscript/moost-db";
import { OpenOrder } from "./views.as";

@ReadableController(OpenOrder)
@ArbacResource("open-orders")
export class OpenOrdersController extends AsArbacDbReadableController<typeof OpenOrder> {}
```

## All pages about tables

- [Limit What Is Read](./db-read) and [Limit What Is Written](./db-write)
- [Related Rows](./db-relations): customers of orders, and who may see them
- [Limit What a Query May Do](./db-controls): no totals, no search
- [Actions](./db-actions): "ship this order", for the rows of a role
- [Your Own Routes and Overrides](./db-custom-routes)
- [Writable Views](./db-views), and [Value Help](./db-dictionaries) for lists of values
- [What `/meta` Shows](./db-meta): what a user interface learns about the caller
