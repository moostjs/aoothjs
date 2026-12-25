---
description: Decide which related rows a caller can load or filter by, which can be written together with a row, and where foreign keys may point.
---

# Related Rows

On this page a customer is a row of its own, and an order has [relations](https://db.atscript.dev/relations/) to its customer and its lines:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    name: string
    region: string
    creditLimit: number

    @db.rel.from
    orders?: Order[]
}

@db.table 'orders'
@db.depth.limit 1
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    region: string
    total: number

    @db.rel.FK
    customerId: Customer.id

    @db.rel.to
    @db.rel.filterable
    customer?: Customer

    @db.rel.from
    lines?: OrderLine[]
}

@db.table 'order_lines'
export interface OrderLine {
    @meta.id
    @db.default.increment
    id: number

    product: string

    @db.rel.FK
    orderId?: Order.id
}
```

Each table has its `AsArbacDbController`, with the resources `customers`, `orders` and `order-lines`.

## Load related rows: `$with` {#with}

`GET /orders/query?$with=customer` [shows customers](https://db.atscript.dev/http/advanced). The role needs a right to read them:

```ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import { Customer, Order } from "./shop.as";

type Attrs = { region: string };

export const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    allowTableRead<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => ({ filter: { region: user.region } }),
    }),
    allowTableRead<Attrs, ArbacDbScope<typeof Customer>>("customers", {
      scope: (user) => ({ filter: { region: user.region }, projection: { creditLimit: 0 } }),
    }),
  )
  .build();
```

| The role has               | Then                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| a rule to read `customers` | its rows, fields and `controls` count here too. A customer out of reach is `null`, or missing in a list |
| no such rule               | `400 Unknown relation "customer"`, like a relation that does not exist                                  |

This holds at every level, such as `$with=customer($with=orders)`. If the `projection` of the orders lists the visible fields with `1`, it must list the relation too: `{ total: 1, customer: 1 }`.

### Other rules inside of an order {#per-relation-with-recursive}

Somebody packs orders. They need the name of the customer, but no list of all customers. Put the rule under `with`, and give no right to read `customers`:

```ts
export const packer = defineRole<Attrs, ArbacDbScope>()
  .id("packer")
  .use(
    allowTableRead<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => ({
        filter: { region: user.region },
        with: { customer: { projection: { name: 1 } } },
      }),
    }),
  )
  .build();
```

**When one role of the user has `with.customer`, only such rules count** for the customers of an order. Their own right to read `customers` is not asked, whether it shows less or more.

::: danger Two controllers for one table
`$with` puts together the rights on **all** ARBAC controllers of the related table. With `customers` (without the credit limit) and `admin-customers` (everything), somebody who may use both sees the credit limit in `/orders/query?$with=customer`, and customers of every region. `/customers/query` stays narrow. Use `with.customer` in the rule for orders when this matters. [`checkRefs`](#check-refs) puts them together in the same way.
:::

## Filter by related rows {#filter-by-related-rows}

**A scope** may look at related rows. No annotation is needed for that. This role sees orders of customers with a low credit limit:

```ts
scope: () => ({
  filter: { customer: { $some: { creditLimit: { $lt: 1000 } } } },
}),
```

For writing, such a filter needs a database [with transactions](./db-write#databases-without-transactions).

**A client** may do the same in the URL, `?customer=$some(name=Kiosk)`, when the relation has [`@db.rel.filterable`](https://db.atscript.dev/relations/navigation#db-rel-filterable). It works for whom `$with=customer` works. Others get `400 Unknown field "customer"`. Only customers that the caller can see count: `$some` does not find the others, and for `$none` they do not exist.

## Write related rows {#nested-writes}

The body of a write [can contain related rows](https://db.atscript.dev/relations/deep-operations), for example an order with its lines. **That is a `403` for everybody**, also without any scope: `Nested writes through "lines" are not allowed`. List the relation to allow it:

```ts
export const seller = defineRole<Attrs, ArbacDbScope>()
  .id("seller")
  .use(
    allowTableOps<Attrs, ArbacDbScope<typeof Order>>("orders", ["insert", "update"], {
      scope: (user) => ({
        filter: { region: user.region },
        nestedWrites: ["lines"],
      }),
    }),
  )
  .build();
```

```json
{ "customerId": 1, "region": "North", "total": 12, "lines": [{ "product": "Green tea" }] }
```

- One entry is one relation. For what is behind it, add its path: `"lines.product"`.
- The model needs [`@db.depth.limit`](https://db.atscript.dev/relations/deep-operations#depth-limit) too. Otherwise the answer is `400 DEPTH_EXCEEDED`.
- With `allowedFields`, the relation needs no entry there. `"customer.name"` in the list allows only this field of the customer in a `PATCH`, and makes a `PUT` with a customer a `403`.
- A new customer inside an order also sets `customerId`. When `set` or `allowedFields` do not let the caller write `customerId`, this is a `403`.

::: danger The rules of the related table do not count here
Nobody asks what the caller may do with `customers`. With `nestedWrites: ["customer"]`, this request overwrites customer 2, whoever they belong to:

`PUT /orders` with `{"id":1, …, "customer":{"id":2,"name":"Mine now", …}}`

The same is possible through a [many-to-many](https://db.atscript.dev/relations/many-to-many) relation. List a relation of these kinds only for roles that may edit every row of the other table. Lines are safer: a line that belongs to another order is refused with `409`.
:::

## Check foreign keys {#check-refs}

`filter` and `check` look at the order, not at the customer it points to. So Ana can write an order for a customer of South that she cannot see. `checkRefs` forbids it:

```ts
scope: (user) => ({
  filter: { region: user.region },
  checkRefs: ["customerId"], // or true, for every foreign key
}),
```

An order for a customer that she cannot read is now `403 Referenced row "customerId" is outside your scope`, the same as for a customer that does not exist.

- "Can read" means the right to `query` on `customers`. Without a controller for customers, or without that right, every value is refused.
- An empty key is not checked, and a `PATCH` only when it contains the key.
- **A key that stays as it is stored passes**, in a `PATCH` and in a `PUT`: a form may send the whole order back. This holds only when the user may `query` the order and see the key there, and in a list of orders only when it is so for each of them. Otherwise the answer would tell whether a guess was right.
- **Every role of the user that may write orders must have it.** One role without `checkRefs` turns it off.
- A wrong name in the list is a `500` at each write.
- In an [action or route of your own](./db-custom-routes) it runs with `writeOptions()`.

## Next steps

- [Limit What a Query May Do](./db-controls): forbid `$with`, or allow some relations only
- [Users with Several Roles](/arbac/several-roles)
- [What `/meta` Shows](./db-meta): which relations a client learns about
