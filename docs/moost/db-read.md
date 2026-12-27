---
description: Choose the rows and fields that a role can read from a table, and know what a hidden field answers in a filter, a sort or a search.
---

# Limit What Is Read

A scope has two parts for reading: `filter` for the rows, and `projection` for the fields.

```ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import { Order } from "./shop.as";

type Attrs = { region: string };
type OrderScope = ArbacDbScope<typeof Order>;

export const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    allowTableRead<Attrs, OrderScope>("orders", {
      scope: (user) => ({
        filter: { region: user.region },
        projection: { margin: 0 },
      }),
    }),
  )
  .build();
```

Write the types at `allowTableRead<…>` as shown. Then TypeScript refuses a key that does not exist, such as `filtr`, and your editor suggests the fields.

## Rows

| Request                                            | Orders of other regions                                  |
| -------------------------------------------------- | -------------------------------------------------------- |
| `/query`, `/pages`, `/geo`, with counts and totals | are left out                                             |
| `/one/2`                                           | `404`, like an order that does not exist                 |
| `/query?region=South`                              | `[]`: your filter and that of the client must both match |

A [query too long for a URL](https://db.atscript.dev/http/query-syntax#long) comes as a `POST` to the same path. It needs no rule of its own: the rights to read count.

- The `filter` is a [filter of Atscript DB](https://db.atscript.dev/api/filters). It may use hidden fields, and [related rows](./db-relations#filter-by-related-rows).
- **When an attribute of the user can be empty, return `null` from the scope.** `{ region: null }` finds the orders without a region: see [Roles and Attributes of a User](./atscript#use-the-attributes-in-a-role).
- A wrong field name in the filter makes each read a `400`. It never opens the table.

## Fields

| `projection`                | The caller sees                                                                     |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `{ margin: 0 }`             | every field except `margin`. **A field that you add to the model later is visible** |
| `{ customer: 1, total: 1 }` | only these two and the key                                                          |
| `{ "address.street": 0 }`   | the address without the street                                                      |
| none, or `{}`               | every field                                                                         |

- For a role that may see little, list the visible fields with `1`.
- The primary key cannot be hidden, and neither can the [preferred key](https://db.atscript.dev/api/tables#preferred-identifier) of a table that has one.
- `1` and `0` in one `projection` are a `500` at each request.
- [`$select`](https://db.atscript.dev/http/query-syntax#projection-select) of the client can ask for less than the scope shows, never for more.

::: warning A misspelled field hides nothing
With `{ margn: 0 }` the margin is visible. The log says so once: `A scope's projection names "margn", which is no field of "orders".` Look for it after you change a role.
:::

A field of a **related** table cannot be hidden this way: `{ "customer.creditLimit": 0 }` is a `500`, and the log shows the right form. It is on [Related Rows](./db-relations#with).

## What a hidden field answers {#hidden}

A hidden field behaves like one that does not exist, so nobody can guess its value by filtering or sorting:

| Request                                                                         | Answer                                                                            |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `?margin>100`, `?$sort=margin`, `?$select=margin`                               | `400 Unknown field "margin"`                                                      |
| `?$groupBy=margin&…`, `?$select=sum(margin):m`                                  | the same                                                                          |
| [`/meta`](./db-meta)                                                            | does not name it, unless the caller [may write it](./db-meta#fields)              |
| [`$search`](https://db.atscript.dev/search/), on a table without a search index | does not look into it. When no visible field can be searched, the text is ignored |
| `$search`, when the search index of the database contains it                    | `400 No search index available`                                                   |

### A hidden field that is unique {#hidden-unique-keys}

A row can also be named by a unique field: `GET /orders/one/A-17` with a unique `code`. When `code` is hidden, this is a `404`, whether there is such an order or not.

For `DELETE` and `PATCH` the scope of the **write** rule decides. So the write rule needs the same `projection`. `defineTableAccess` with a common `scope` does that, as on [Tables with Permissions](./db-controllers).

## Fields that are made from others {#derived-computed-and-json-columns}

They are hidden together with their source:

| Field                                                                                    | Is visible only if                                                                                                               |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| [`@db.column.derived`](https://db.atscript.dev/api/derived-columns)                      | its source is visible                                                                                                            |
| [`@db.compute`](https://db.atscript.dev/views/computed-columns) in a view                | every field in the expression is visible. With `margin` hidden, `total - margin` is hidden too                                   |
| [`@db.compute.host`](https://db.atscript.dev/views/host-computed), filled by your server | every field that it names is visible. **Name all fields that your code reads**                                                   |
| [`@db.json`](https://db.atscript.dev/api/storage#columns-or-json), on SQL databases      | everything in it is visible. `{ "extra.secret": 0 }` hides `extra` as a whole, and `{ "extra.color": 1 }` alone does not show it |

A column that a view takes from another table is **not** hidden with the foreign key: see [Writable Views](./db-views#fields).

## Rows on the device of the user {#offline}

With [`@db.http.offline`](https://db.atscript.dev/http/offline) a browser keeps the rows that the user has seen, for the time without a network. Only what the rules above let through gets there.

The controllers with permissions say with each answer whose rows it has, as a hash of the user id. So when somebody else is signed in, the browser empties its store before it keeps anything. On the server there is nothing to set up for them. The app says who is signed in: [Data for the time without a network](/auth/client#offline).

**Other controllers in the same app must name the user too.** As soon as one answer has a name, the browser does not keep answers without one. So give a plain `AsDbController` whose rows are to be kept the same user id:

```ts
@Public()
@TableController(countries)
export class CountriesController extends AsDbController<typeof Country> {
  protected override offlineOwner() {
    return useAuth().getAuthContext()?.userId;
  }
}
```

If the same address serves several tenants, and a user can be in more than one, put the tenant into the name, here and [in the app](/auth/client#offline). In a base class for your controllers:

```ts
protected override async offlineOwner() {
  return `${currentTenant()}:${await super.offlineOwner()}`;
}
```

`currentTenant()` is your own function. When a role is taken away, rows that were seen before can stay on the device [for up to 7 days](https://db.atscript.dev/http/offline#server).

## What reading rules do not cover

- **Writing.** Somebody who may not see `margin` can still set it, unless [`allowedFields`](./db-write#allowedfields-and-set) forbids it.
- **Your own code.** An [action or route](./db-custom-routes) that returns a row returns all of its fields.

## Next steps

- [Limit What Is Written](./db-write)
- [Related Rows](./db-relations)
- [Users with Several Roles](/arbac/several-roles)
