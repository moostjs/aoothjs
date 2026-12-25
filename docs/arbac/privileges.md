---
description: Give a role permissions for a database table - read, insert, update, delete and actions, one policy with several parts, and how to deny safely.
---

# Permissions for a Table

A table with an [ARBAC controller](/moost/db-controllers) has [a REST API](https://db.atscript.dev/http/), and each request needs a permission. These functions give them, so that you do not have to know the names of the actions:

```ts
import { allowTableOps, allowTableRead, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import { Order } from "./shop.as";

type Attrs = { region: string };
type OrderScope = ArbacDbScope<typeof Order>;

const ownRegion = (user: Attrs) => ({ filter: { region: user.region } });

// Sees and changes the orders of the own region, never deletes one
export const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(allowTableOps<Attrs, OrderScope>("orders", ["read", "update"], { scope: ownRegion }))
  .build();

// Sees all orders
export const finance = defineRole<Attrs, ArbacDbScope>()
  .id("finance")
  .use(allowTableRead("orders"))
  .build();
```

`"orders"` is the [resource](/moost/arbac-authorize#which-names-a-route-has) of the controller: the text in its `@ArbacResource("orders")`.

| Function                                                                        | Allows                                                                       |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `allowTableRead("orders", { scope })`                                           | to read                                                                      |
| `allowTableOps("orders", ["read", "insert"], { scope })`                        | what is in the list: `read`, `meta`, `insert`, `update`, `replace`, `remove` |
| `allowTableWrite("orders", { scope })`                                          | everything above, **reading included**                                       |
| `allowTableAction("orders", "ship", { scope })`                                 | one [action of your own](/moost/db-actions), or a list of them               |
| [`defineTableAccess("orders", { … })`](#definetableaccess-one-policy-per-table) | several of these, each with a scope of its own                               |
| [`denyTableOps("orders", ["remove"])`](#deny-an-operation)                      | takes operations away                                                        |

The scope counts for all operations of the call. Without one, every row is allowed. A wrong operation in the list throws at the start.

::: danger Do not put two calls for one table next to each other
`allowTableRead("orders", { scope: ownRegion })` together with `allowTableWrite("orders")` opens the whole table, also for reading: the second call allows to read too, without a scope, and [scopes add up](./concepts#the-universe-sentinel). Use one call, or `defineTableAccess`.
:::

## Which request needs what

| Request                     | Action                          | Operation      |
| --------------------------- | ------------------------------- | -------------- |
| `GET /orders/query`         | `query`                         | `read`         |
| `GET /orders/pages`         | `pages`                         | `read`         |
| `GET /orders/one/1`         | `getOne`                        | `read`         |
| `GET /orders/one?id=1`      | `getOneComposite`               | `read`         |
| `GET /orders/geo`           | `geo`                           | `read`         |
| `GET /orders/meta`          | `meta`                          | `read`, `meta` |
| `GET /orders/meta/form/…`   | `metaForm`                      | `read`, `meta` |
| `POST /orders`              | `insert`                        | `insert`       |
| `PATCH /orders`             | `update`                        | `update`       |
| `PUT /orders`               | `replace`                       | `replace`      |
| `DELETE /orders/1`          | `remove`                        | `remove`       |
| `DELETE /orders?id=1`       | `removeComposite`               | `remove`       |
| `POST /orders/actions/ship` | `ship`, the name in `@DbAction` |                |

A `403` names the action and the resource that were missing. The action stands in the log and in the rules, the operation is only for the functions above.

The lists are exported too, for functions of your own: `TABLE_OP_ACTIONS`, `TABLE_READ_ACTIONS` and `TABLE_WRITE_ACTIONS`.

## Only insert {#allowtableops}

```ts
allowTableOps("orders", ["insert", "meta"]);
```

A form asks the server for [its fields](https://db.atscript.dev/http/meta). `meta` allows that without allowing to read the orders.

## Different limits for reading and writing {#definetableaccess-one-policy-per-table}

`defineTableAccess` takes what all parts share once, and adds to it for each part:

```ts
import { defineRole, defineTableAccess } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import { Order } from "./shop.as";

type Attrs = { region: string };

export const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    defineTableAccess<Attrs, ArbacDbScope<typeof Order>>("orders", {
      // For every part: the rows, and the hidden column
      scope: (user) => ({
        filter: { region: user.region },
        projection: { margin: 0 },
      }),
      read: true,
      write: {
        ops: ["update"],
        scope: () => ({ allowedFields: ["customer", "total"] }),
      },
      actions: {
        names: ["ship"],
        scope: () => ({ filter: { status: "paid" } }), // of the own region, and paid
      },
    }),
  )
  .build();
```

| Part      | Value                                  | Allows                                                                           |
| --------- | -------------------------------------- | -------------------------------------------------------------------------------- |
| `read`    | `true`, or `{ scope }`                 | to read                                                                          |
| `write`   | `true`, a list, or `{ ops, scope }`    | the operations in the list. `true`, or no `ops`: insert, update, replace, remove |
| `actions` | a list of names, or `{ names, scope }` | your own actions                                                                 |

The scope of a part and the shared one become one scope:

- `filter` and `check`: both must hold. A part can only narrow the rows.
- Every other key, such as `projection` or `allowedFields`: the one of the part, if it has the key. Lists are not merged.
- If one of the two functions returns `null`, the part allows nothing.

::: warning A hidden column can still be written
`projection` limits only what is read. Without `allowedFields`, Ana could set the margin of an order that she never gets to see. [Limit What Is Written](/moost/db-write) has all rules for writes.
:::

## Deny an operation

```ts
import { allowTableOps, denyTableOps, defineRole } from "@aooth/arbac";

const intern = defineRole()
  .id("intern")
  .use(denyTableOps("orders", ["remove"]))
  .build();
```

Whoever has this role cannot delete orders, whatever other roles they have. If you only want a role that cannot delete, leave `remove` out of its list: that needs no deny.

::: danger Do not write `.deny("orders", "delete")`
There is no action `delete`, and no error tells you: everybody can go on deleting. `.deny("orders", "remove")` is not enough either, because `DELETE /orders?id=1` is another action. `denyTableOps` knows all of them:

- `remove` denies both ways to delete.
- `update` denies `PATCH` and `PUT`, as both change a row. `replace` denies only `PUT`.
- A wrong name throws at the start.
:::

`read` includes the [search by place](https://db.atscript.dev/search/geo-search), `/geo`. For a role that may read, but not search by place, add `.deny("orders", "geo")`.

## Next steps

- [Tables with Permissions](/moost/db-controllers): the controller, and everything a scope can hold
- [Users with Several Roles](./several-roles)
- [Reuse Rules](./reuse)
