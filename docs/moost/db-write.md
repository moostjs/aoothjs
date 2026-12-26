---
description: Decide which rows a role may change, which fields it may set, which values the server writes itself, and how a row must look afterwards.
---

# Limit What Is Written

A scope answers four questions about a write. This role may work on open orders of its region, and may cancel them:

```ts
import { allowTableOps, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import { Order } from "./shop.as";

type Attrs = { region: string };
type OrderScope = ArbacDbScope<typeof Order>;

export const clerk = defineRole<Attrs, ArbacDbScope>()
  .id("clerk")
  .use(
    allowTableOps<Attrs, OrderScope>("orders", ["insert", "update"], {
      scope: (user) => ({
        // 1. Which stored rows may be changed?
        filter: { region: user.region, status: "new" },
        // 2. Which fields may the client set?
        allowedFields: ["customer", "total", "status"],
        // 3. Which values does the server write itself?
        set: { region: user.region },
        // 4. How must the row look afterwards?
        check: { region: user.region, status: { $in: ["new", "cancelled"] } },
      }),
    }),
  )
  .build();
```

| Request of a clerk in North                              | Answer                                                    |
| -------------------------------------------------------- | --------------------------------------------------------- |
| `PATCH {"id":1,"status":"cancelled"}`                    | `200`                                                     |
| the same order once more                                 | `404`: it is not `new` any longer                         |
| `PATCH {"id":3,"status":"shipped"}`                      | `403 Row outside your write scope`, and nothing is stored |
| `PATCH {"id":2,"total":1}`, an order of South            | `404`                                                     |
| `PATCH {"id":3,"total":5,"margin":90}`                   | `200`, and `margin` keeps its value                       |
| `POST {"customer":"Bakery","total":80,"region":"South"}` | `201`, with `region: "North"`                             |

A list with one row out of reach is refused as a whole.

## Which rows: `filter`

The `filter` counts for `PATCH`, `PUT` and `DELETE`. It is checked again inside the transaction of the write. A row outside of it answers like a missing one.

It must name fields of the table. With a name that the table does not have, every write is a `403`.

## The row afterwards: `check` {#check}

Each row that is inserted or changed must match `check`. Otherwise the answer is `403` with `ARBAC_ROW_OUT_OF_SCOPE`, and the write is undone.

| You write   | Meaning                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| nothing     | `filter` counts here too. Nobody can move an order to another region, or insert one there            |
| a `check`   | it **replaces** the filter for this question. Repeat the part that must stay true, as `region` above |
| `check: {}` | no check. A row can be moved out of the own region                                                   |

## Which fields: `allowedFields` {#allowedfields-and-set}

Without the list, a caller may set every field, hidden ones too. With it, all other fields in the body are **dropped without an error**.

- The key and the [version](https://db.atscript.dev/http/concurrency) always work.
- **An insert without a required field is a `400`**, also when the client did send it: the list has dropped it. Give the field a default in the model, or a value in `set`.
- For a field inside an object, write `"address.city"`. A `PATCH` replaces an object as a whole, so there the list drops the object, unless the model says [`@db.patch.strategy 'merge'`](https://db.atscript.dev/api/patch-rules).

### `$inc` on a field that the role cannot read {#unreadable}

A clerk may write `margin` and not see it. If the model has `@expect.max 100` there, `{ "id": 1, "margin": { "$inc": 5 } }` would be refused or not, depending on the stored number. So [`$inc`, `$dec` and `$mul`](https://db.atscript.dev/api/update-patch#field-ops) on a field with a limit need a role that may **read** the field too, through `query`, `pages` or `one`. Otherwise the answer is always a `400` with the code `FIELD_OP_UNREADABLE`. A plain number can be written.

### `PUT` keeps the other fields {#keptonreplace}

A `PUT` [normally resets every field](https://db.atscript.dev/http/crud#put-replace) that the body leaves out. Under `allowedFields` it touches only the listed ones: a listed field that is missing is reset, and all others keep what is stored. The body may leave them out, even required ones.

::: warning Without `allowedFields`, a `PUT` resets hidden fields
Somebody who does not see `margin` cannot send it back, and it is set to its default or to empty. Give such a role `allowedFields`, or only `insert` and `update`: a `PUT` is the operation `replace`.
:::

## Fixed values: `set` {#set}

The server writes these values in each insert, `PATCH` and `PUT`, over whatever the client sends. They need no entry in `allowedFields`.

- `"address.country": "NL"` sets one field of an object. In a `PATCH` that does not send the object, it does nothing. An insert without the object creates it, so its other fields must not be required. In one `PUT` of several rows, either all or none may leave the object out, else `400 ARBAC_MIXED_REPLACE`.
- A [create-only field](https://db.atscript.dev/api/write-lifecycle) is set by an insert, and left alone by an update.

::: danger `set` alone protects nothing
`set: { region: user.region }` without a `filter` lets Ana change an order of South, and moves it to North with it. Always write the `filter` too.
:::

## Different rules for insert and update

Write one `allowTableOps` for each, or [`defineTableAccess`](/arbac/privileges) for what they share. Two rules of one user for the **same** operation are put together. The result can surprise, above all with `allowedFields` and `set`: see [Users with Several Roles](/arbac/several-roles#each-limit).

## Unique values {#write-pipeline}

- An insert that the caller may not do is a `403`, also when its key exists already. So nobody can test for keys that way. When `check` needs a value that the database fills in, or looks at related rows, such an insert can be a `409`.
- **A `409` for a permitted insert can come from a row that the caller cannot see.** If a number must be unique per shop, make the index over both fields.
- [`?$onConflict=ignore`](https://db.atscript.dev/http/crud#post-insert-ignore) checks every row as usual, those that are skipped too. A `check` that cannot be decided before the write is a `403` here.
- An old version is a `409` with the `currentVersion`, also for somebody who cannot see that field.

## Databases without transactions

In memory, and on MongoDB without a replica set, a write cannot be undone. So `check` runs **before** the write, on the row as it will be. What cannot be decided then is a `403`:

- a change like [`{ "$inc": 1 }`](https://db.atscript.dev/api/update-patch#field-ops) of a field that `check` looks at. Other fields can be changed like that,
- `$regex` or [related rows](./db-relations#filter-by-related-rows) in `check`. That includes a `filter` that is used as `check`.

[Time series](https://db.atscript.dev/http/write-hooks#usescheckwrite) are checked before the write on every database, because their rows cannot be read back.

## Get the stored row back {#returning-the-inserted-row-prefer-return-representation}

With [`returnRepresentation()`](https://db.atscript.dev/http/crud#post-insert-representation) in the controller and `Prefer: return=representation` in the request, a `POST` answers with the stored row. It is the row as the caller may **read** it. Without a right to read it, the answer is only `{ "insertedId": 7 }`, and the order is stored all the same.

## Next steps

- [Related Rows](./db-relations): write an order together with its lines, and check foreign keys
- [Your Own Routes and Overrides](./db-custom-routes): the same rules in your own code
- [What `/meta` Shows](./db-meta#read-only-fields): fields that a form shows without an input
