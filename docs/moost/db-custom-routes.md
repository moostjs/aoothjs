---
description: Apply the rules of the roles in your own routes and actions of a table controller, and override its hooks without opening a hole.
---

# Your Own Routes and Overrides

The built-in requests of a table follow the rules by themselves. In code of your own you apply them, with `useArbacDbScope()`:

```ts
// src/orders.ts
import {
  ArbacResource,
  AsArbacDbController,
  type ArbacDbScope,
  useArbacDbScope,
} from "@aooth/arbac-moost";
import { defineRole } from "@aooth/arbac";
import { TableController } from "@atscript/moost-db";
import { Get } from "@moostjs/event-http";
import { Order } from "./shop.as";

type Attrs = { region: string };

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {
  @Get("open")
  async open() {
    const scope = await useArbacDbScope<typeof Order>();
    return this.table.count({ filter: scope.filter({ status: "new" }), controls: {} });
  }
}

export const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .allow("orders", "open", (user) => ({ filter: { region: user.region } }))
  .build();
```

`GET /orders/open` counts only the new orders of the region. The name of the action is the name of the method, or the one in [`@ArbacAction`](./decorators).

::: danger A route without `useArbacDbScope()` sees the whole table
The permission check decides only who may call the route. `this.table.findMany()` then returns every row with every field. And with `@Public()` on the method or on the class, nobody checks such a route at all, except `useArbacDbScope()`.
:::

## Use the rules {#use-the-rules}

`useArbacDbScope()` belongs to the rule for the current route. If there is none, it throws a `403`. Without the [interceptor](./arbac-authorize) it asks the roles itself.

| Helper                                         | What it gives you                                                                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `filter(own?)`                                 | the row filter of the user, together with your own                                                                              |
| `set(table, "insert")`, `set(table, "update")` | the fixed values. Put them last, over your data                                                                                 |
| `writeOptions(table)`                          | the second argument for an insert, update or replace of the table: the checks of the built-in requests, in the same transaction |
| `removeOptions(table)`                         | the same for `deleteOne()`                                                                                                      |
| `assertRowsInScope(table, ids)`                | throws a `404` if one of the rows is out of reach. Use it before you give ids to another service                                |
| `assertRefsInScope(table, rows)`               | the check of [`checkRefs`](./db-relations#check-refs) alone                                                                     |
| `check()`                                      | the filter that a written row must match                                                                                        |
| `scopes`                                       | the scopes of the rules as they are, for [keys of your own](/arbac/custom-scope-fields)                                         |

This action copies an order:

```ts
@Post("actions/copy")
@DbAction("copy", { label: "Copy" })
async copy(@DbActionID() id: { id: number }) {
  const scope = await useArbacDbScope<typeof Order>();
  const order = await this.table.findOne({ filter: scope.filter(id), controls: {} });
  if (!order) throw notFoundError();
  await this.table.insertOne(
    { customer: order.customer, region: order.region, total: order.total, ...scope.set(this.table, "insert") },
    scope.writeOptions(this.table),
  );
  return { message: "Copied" };
}
```

- **`writeOptions()` does not apply `allowedFields` and `set`.** Choose the fields yourself, as above. Never write the body of a request as it is.
- **`projection` is not applied** to what you return. Select the fields yourself.
- Combine filters with `filter(own)`. In `{ ...scope.filter(), region }` your `region` replaces that of the scope, and the rule is gone.
- [`updateMany()`](https://db.atscript.dev/api/crud#update-many) and `deleteMany()` take a filter: use `scope.filter()` there. They do not run `check`.
- For an insert that skips existing rows, pass [the option](https://db.atscript.dev/api/upsert#insert-ignore) to both: `writeOptions(table, { onConflict: "ignore" })`.

`useArbacDbScope()` works in every Moost controller, not only in those of a table.

## Override a hook {#override-a-hook}

The controller uses the [hooks of Atscript DB](https://db.atscript.dev/http/customization#all-hooks) for its rules. When you override one, call `super` and make its result narrower:

```ts
protected override async transformFilter(filter: FilterExpr) {
  const allowed = await super.transformFilter(filter);
  return { $and: [allowed, { status: { $ne: "draft" } }] };
}
```

- `prepareRequest()`: call `super.prepareRequest(ctx)` first.
- `hasField()`: `return super.hasField(path) && …`. It cannot be `async`; the others can.
- `actionRowScope()`: see [Actions](./db-actions#bounding-an-action-by-its-candidate-rows).

::: danger `transformFilter()` does not protect `PATCH`, `PUT` and `POST`
It limits reads, `DELETE` and actions. With the code above, somebody can still change a draft if the role lets them. A condition for all requests belongs into the `filter` of the scope. If you write it in the controller, override [`guardWrite()` and `onWrite()`](https://db.atscript.dev/http/row-access) too.
:::

For renamed ids there is [`resolveRowIds()`](https://db.atscript.dev/http/old-ids). It runs after the permission check, and the row that it names must be in reach too. When it returns a unique value that the caller cannot see, the request is a `500`.

## Read a row after a write {#reading-inside-a-write-handler-override}

When you override `insert`, `update`, `replace` or `remove`, a read such as `this.getOne()` inside is a `403`, and **the write is stored already**. The reason: it would run with the rule for writing, which may show more. `readBackUnderReadGrant()` uses the rule for reading:

```ts
@Patch("")
override async update(@Body() payload: { id: number }) {
  await super.update(payload);
  const row = await readBackUnderReadGrant(payload.id, () => this.getOne(String(payload.id), ""));
  return { row: row ?? null };
}
```

It gives `undefined` when the caller may not read the row, or when `getOne` has an interceptor of its own. The body of a `PATCH` can also be a list of orders. This example then changes all of them, and answers `{ "row": null }`.

## Another base class

To put the same rules on a controller class that does not come from Aooth, build it from the [functions in the API](/api/arbac-moost#custom-arbac-controller-building-blocks).

## Next steps

- [Check a Permission in Code](./check-in-code)
- [Apply Scopes in Your Own Code](/arbac/scopes): without a table controller
- [Your Own Scope Fields](/arbac/custom-scope-fields)
