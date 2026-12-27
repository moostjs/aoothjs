# Tables with permissions

`AsArbacDbController` (`@aooth/arbac-moost`) serves a table over HTTP and asks the roles at every request. The controller stays empty; the limits stand in the scopes of the roles ([arbac.md](arbac.md)). The requests themselves are those of `@atscript/moost-db`.

```ts
import { allowTableRead, defineRole, defineTableAccess } from "@aooth/arbac";
import { type ArbacDbScope, ArbacResource, AsArbacDbController } from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import { Order } from "./shop.as";

type Attrs = { region: string };

export const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    defineTableAccess<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => ({ filter: { region: user.region }, projection: { margin: 0 } }),
      read: true,
      write: {
        ops: ["insert", "update"],
        scope: (user) => ({ allowedFields: ["customer", "total"], set: { region: user.region } }),
      },
    }),
  )
  .build();

export const finance = defineRole<Attrs, ArbacDbScope>()
  .id("finance")
  .use(allowTableRead("orders"))
  .build();

@TableController(Order)
@ArbacResource("orders") // without it the resource is "OrdersController"
export class OrdersController extends AsArbacDbController<typeof Order> {}
```

- Use `ArbacDbScope<typeof Order>`, not `ArbacDbScope<Order>`.
- No rule: `403` (`401` for nobody). Rows out of reach: left out of lists, `404` by id.
- Only reading, and every view that is not writable: `AsArbacDbReadableController` with `@ReadableController(View)`.
- The built-in routes and `@DbAction`s ask the roles also without the interceptor and with `@Public()`. Your own routes on the class do not. To open a table to everybody use the plain `AsDbController`.

## What a scope can hold

| Key             | Limits                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| `filter`        | rows that can be read, changed, deleted                                                                           |
| `projection`    | fields that can be read: `{ a: 1 }` only these and the key, `{ a: 0 }` all others                                 |
| `allowedFields` | fields that a write may set; others in the body are dropped without an error. The key and the version always pass |
| `set`           | values that the server writes over whatever the client sends (not a default)                                      |
| `check`         | how a row must look after a write. Default: `filter`. `{}`: no check                                              |
| `with`          | rows and fields of a related table, for this table only                                                           |
| `nestedWrites`  | relations that may be written together with the row                                                               |
| `checkRefs`     | foreign keys may only point to rows that the caller can read                                                      |
| `controls`      | `$with`, `$groupBy`, `$search` …                                                                                  |

No scope or `{}`: everything. `null`: nothing. Own keys must be registered ([scopes.md](scopes.md#own-scope-fields)).

## Reading

- A hidden field behaves like one that does not exist: `400 Unknown field "margin"` in a filter, sort, `$select`, total or group.
- The primary key and the preferred key cannot be hidden.
- **The write rule needs the same `projection` for hidden unique fields**: whether `DELETE` and `PATCH` may address a row by one is decided by the scope of the write rule. A shared scope in `defineTableAccess` does it.
- Fields made from others (`@db.column.derived`, `@db.compute`, `@db.compute.host`) are hidden with their source; name every field that your `computeHost` reads. On SQL a `@db.json` column is visible as a whole or not at all.
- A field of a related table is hidden with `with: { customer: { projection: { creditLimit: 0 } } }`. `{ "customer.creditLimit": 0 }` is a `500`.
- A wrong column name in `filter` is a `400` for reads and a `403` for writes.

## Writing

- **Always write the `filter` too.** `set: { region }` alone lets the user change rows of others, and moves them.
- A `check` of your own replaces the filter for the row afterwards: repeat what must stay true.
- `$inc` / `$dec` / `$mul` in a `PATCH` on a field with a limit (`@expect.max`) need a role that may READ the field (`query`, `pages` or `one`); else 400 `FIELD_OP_UNREADABLE`, as the refusal would tell the stored number.
- Without `allowedFields` a caller may set hidden fields, and a `PUT` resets them. Under `allowedFields` a `PUT` touches only the listed ones.
- An insert whose required field is dropped by the list is a `400`: give it a default or a `set`.
- Nested: `"address.city"` in `allowedFields` works for a `PATCH` only with `@db.patch.strategy 'merge'` on the object.
- A list of rows with one out of reach is refused as a whole.
- A forbidden insert is a `403`, also for a taken key. A permitted insert can be a `409` from a row that the caller cannot see: use a unique index over both fields, such as shop and number.
- Without transactions (memory, MongoDB without a replica set) `check` runs before the write: `$inc` on a checked field, `$regex` and related rows in `check` are a `403`.
- `Prefer: return=representation` answers with the row as the caller may read it; needs an override of `returnRepresentation()`.

## Related rows

- `$with=customer` and `?customer=$some(…)` need a right to read `customers`; its rows, fields and `controls` count. Without it: `400 Unknown relation`. Filters by the client also need `@db.rel.filterable`. With a `projection` of `1`s, list the relation too.
- `with: { customer: { projection: { name: 1 } } }` gives this view of customers without a right on `customers`. When one role has `with.customer`, only such rules count there.
- **`$with` and `checkRefs` add up the rights on all ARBAC controllers of the related table.** Next to a second, wider controller use `with`.
- Nested writes are a `403` until the relation is in `nestedWrites` (by path, `"lines.product"`); the model needs `@db.depth.limit`.
- **With `nestedWrites` the rules of the related table do not count.** Through a to-one or many-to-many relation the caller can overwrite any row there. List these only for roles that may edit all of them.
- `filter` and `check` do not look at foreign keys: use `checkRefs: ["customerId"]` or `true`. Every writing role of the user must have it. Without a controller or a right to `query` on the target every value is refused. An update that sends the stored value again passes, if the user can read that field of the row.
- A scope `filter` may use related rows: `{ customer: { $some: { region: "North" } } }`; for writes only with transactions.

## Controls

`controls: { $groupBy: false, $with: ["customer"] }`. `true` or no entry: allowed; `false`: `403 ARBAC_CONTROL_NOT_ALLOWED`; a list only for `$with` (dotted paths behind a relation, `"customer.orders"`) and `$groupBy` (source fields, not aliases of `bucket()`). `$groupBy: false` also refuses totals without groups. `$limit: false` forbids to send a limit; for a largest size see moost-db. Filters cannot be limited here: hide the field.

## Actions

```ts
import { ArbacResource, AsArbacDbController, useArbacDbScope } from "@aooth/arbac-moost";
import { DbAction, DbActionID, notFoundError, TableController } from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { Order } from "./shop.as";

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {
  // role: allowTableAction("orders", ["ship"], { scope: (user) => ({ filter: { region: user.region } }) })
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

- Each action needs its own rule; `allowTableRead` and `allowTableWrite` contain none. **The right to read limits nothing**: an action rule without a `filter` runs on every row.
- Rows out of reach: `404`, for several rows `409`, or left out with `onDisabledRows: "skip"`. The method itself is not limited: use the scope as above. An action for the whole table gets no filter at all.
- `disabled` rules see hidden fields as `undefined`: refuse then.
- A further limit: override `async actionRowScope(name, ctx)` and return `conjoinScopeFilters(await super.actionRowScope(name, ctx), own)`, never your own filter alone.
- `queryTarget`: only rows that the user may read **and** act on; needs the right to read. `resolveQuery()` is a read of its table by the current user.
- `@DbActionsFrom(() => OrdersController)` on a view: who sees rows is decided by the rules of the view, who may act by the rule on the source (`orders`). The `filter` of `orders` does not count for the view.

## Own routes

The permission check only decides who may call a route. **Without `useArbacDbScope()` your code sees the whole table.** It throws `403` without a rule. The action is the method name or `@ArbacAction`.

| Helper                                           | Gives                                                                                                                                  |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `filter(own?)`                                   | row filter of the user and your own together                                                                                           |
| `set(table, "insert" or "update")`               | fixed values; spread them **last**                                                                                                     |
| `writeOptions(table, { onConflict: "ignore" }?)` | second argument for `insertOne`, `insertMany`, `updateOne`, `replaceOne`: row, `check`, `nestedWrites`, `checkRefs` in the transaction |
| `removeOptions(table)`                           | the same for `deleteOne()`                                                                                                             |
| `assertRowsInScope(table, ids)`                  | `404` if one is out of reach                                                                                                           |
| `assertRefsInScope(table, rows)`                 | `checkRefs` alone                                                                                                                      |
| `check()`, `scopes`                              | the merged check; the raw scopes for own keys                                                                                          |

- **Not applied for you: `allowedFields`, `set`, `projection`.** Pick the fields of a write by name, never store a request body, and select what you return.
- `updateMany()` and `deleteMany()` take `scope.filter()`; they run no `check`.
- Never spread: `{ ...scope.filter(), region }` replaces the rule.
- Override a hook: call `super` and narrow its result, `{ $and: [await super.transformFilter(filter), own] }`. **`transformFilter()` does not protect `POST`, `PATCH`, `PUT`**: put a general condition into the scope, or override `guardWrite()` and `onWrite()` too. `hasField()` cannot be `async`.
- Inside an overridden `insert` / `update` / `replace` / `remove` a read is a `403` after the write was stored. Use `readBackUnderReadGrant(id, () => this.getOne(String(id), ""))`; it gives `undefined` when the caller may not read the row.
- `resolveRowIds()` runs after the permission check; the row it names must be in reach.
- ARBAC on another base class: <https://aooth.moost.org/api/arbac-moost#custom-arbac-controller-building-blocks>.

## Rows of one customer

A model with `@db.table.ownedBy 'tenantId'` (Atscript DB) needs `rowOwner()` in its controller: `protected override async rowOwner() { return (await (await useArbac().principal<{ tenantId: string }>()).attrs()).tenantId; }`. Scopes, `$with`, `checkRefs` and actions then work inside the rows of that owner, so no scope has to name the tenant. More: <https://aooth.moost.org/moost/db-controllers#row-owner>.

## Writable views

`@TableController(View, "orders")` with `AsArbacDbController<typeof View>` over a `@db.view.writable` view.

- A read rule names fields of the view, a write rule only fields of the **table**: a view field in its `filter` or `check` refuses every write.
- **A joined column has no rule of its own**: hide it by name, also when the foreign key is hidden, or list the visible fields with `1`. This holds for every view.
- Fields of the view itself are ignored in a body.
- Without an ARBAC controller for the table itself, the rules of the view count for `$with` and `checkRefs` into the table.

## Value help

```ts
import { ArbacResource, AsArbacJsonValueHelpController } from "@aooth/arbac-moost";
import { Controller, Inherit, Moost } from "moost";
import { Reason } from "./reason.as";

const reasons = [{ code: "broken", label: "Arrived broken", active: true }];

@Inherit() // without it: no routes
@Controller("reasons")
@ArbacResource("reasons")
export class ReasonsController extends AsArbacJsonValueHelpController<typeof Reason> {
  constructor(app: Moost) {
    super(Reason, reasons, app, "reasons");
  }
}
```

- Rule: `allowTableRead("reasons", { scope })`; `filter`, `projection`, `controls` count. The value-help controllers of moost-db itself know no scopes.
- Another source: extend `AsArbacValueHelpController`, write `query()` and `getOne()`. Apply the whole `filter` that `query()` gets, and search only fields with `this.hasField(name)`. Do not override `runQuery()` and the other `run…` methods: without `@ArbacAction("query")` they have another action name.

## `/meta`

- Shows each caller only their fields, relations, requests (`crud`), actions and controls. Nothing to do; it protects nothing by itself.
- A hidden field that the caller may write is listed with `writeOnly: true`: forbid the write with `allowedFields` to hide the name. Fields that a write would drop have `readOnly: true`.
- Needs `read` or the operation `meta`; also for somebody who only runs an action with a form.
- Answers are kept per set of rights: `arbac.setMetaMemo({ max: 200 })` (default 64), or `false`. In an override of `applyMetaOverlay()` never change what `super` returns; copy it.

## Offline rows (`@db.http.offline`)

- The permission controllers name the user with every answer whose rows a browser may keep, and with `/meta` (`offlineOwner()`: the user id of the `ArbacUserProvider`, sent as a hash).
- A plain `AsDbController` in the same app must do it too, else its rows are not kept: `protected override offlineOwner() { return useAuth().getAuthContext()?.userId }`.
- Several tenants at one address: override it, `` `${tenant}:${await super.offlineOwner()}` ``, and use the same name in the app's `setUser()`.
- The calls in the app: [client.md](client.md).

Docs: https://aooth.moost.org/moost/db-controllers · https://aooth.moost.org/moost/db-read · https://aooth.moost.org/moost/db-write · https://aooth.moost.org/moost/db-relations · https://aooth.moost.org/moost/db-actions · https://aooth.moost.org/moost/db-custom-routes · https://aooth.moost.org/moost/db-views
