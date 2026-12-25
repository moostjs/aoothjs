---
description: See what /meta tells a client about its rights - which fields, requests, actions and relations are listed, what is read-only, and how the answer is cached.
---

# What `/meta` Shows

[`GET /orders/meta`](https://db.atscript.dev/http/meta) describes a table for a user interface. On an ARBAC controller each caller gets the description of what **they** may do. You do nothing for it.

The [roles of this area](./db-controllers) lead to this:

|                        | Ana, sales                                  | Ben, finance            |
| ---------------------- | ------------------------------------------- | ----------------------- |
| `fields`               | all except `margin`                         | all                     |
| `readOnly` in `fields` | `region`, `status`                          | none                    |
| `crud`                 | `query`, `pages`, `one`, `insert`, `update` | `query`, `pages`, `one` |

`/meta` itself needs a right. `allowTableRead` contains it. For somebody who only fills in a form, write `allowTableOps("orders", ["insert", "meta"])`.

The answer protects nothing by itself. The server checks each request again, by the same rules.

## Fields

- **A hidden field is missing**, also in the types for forms and in the list of search indexes. When no search is possible, `searchable` is `false`.
- **A hidden field that the caller may write is listed,** with `writeOnly: true`, so its name is no secret. To leave it out, forbid to write it with [`allowedFields`](./db-write#allowedfields-and-set).
- Somebody who may write but not read gets all fields, because a form needs them.
- A relation is listed when the caller [may load it](./db-relations#with). One that they may only [write](./db-relations#nested-writes) is marked with `db.writeOnly`.
- A link to another table, for a selection field, is left out when the caller cannot read that table or the field that it uses.

## Read-only fields {#read-only-fields}

For a caller who may write, `readOnly: true` marks the fields whose value the server would drop or replace. Forms show them without an input:

- fields that are not in `allowedFields`, and those in `set`,
- [create-only fields](https://db.atscript.dev/api/write-lifecycle) for somebody who may only update, and the other way round,
- computed fields, and the own fields of a [view](./db-views).

Insert and update count together: a field that one of the two may write is not marked. The key and the version are never marked. Somebody without a right to write gets no marks from the rules, as Ben above.

## Requests and actions {#meta-capabilities-and-value-help-bindings}

- `crud` has only the requests that the caller may send. `one` stands for both forms of `/one`, `remove` for both forms of `DELETE`.
- [`controls`](./db-controls) are applied: with `$groupBy: false`, no field is `groupable` and the functions for totals are missing. With `$sort: false`, no field is `sortable`.
- `actions` has only the [actions](./db-actions) with a rule. The [form](https://db.atscript.dev/http/action-forms) of an action, `/meta/form/…`, is a `404` for somebody who may run none of the actions that use it. Somebody who runs the action without reading the table needs the operation `meta` for it.

## Caching {#meta-projection-memo}

The roles are asked at every request, so a changed role shows at once. Only the work after that is saved: users with the same rights share one prepared answer.

- The answer has an [`ETag`](https://db.atscript.dev/http/meta#caching), and a client that has it already gets a `304`. It is sent with `Cache-Control: private, no-cache` and `Vary: Authorization, Cookie`. The first answer after a start has no `ETag`.
- 64 answers are kept for each controller. If you have more different combinations of rights, raise the number: `arbac.setMetaMemo({ max: 200 })`. `arbac.setMetaMemo(false)` switches it off. `arbac` is your `MoostArbac`.
- **When you override [`applyMetaOverlay()`](https://db.atscript.dev/http/meta-hooks#applymetaoverlay), never change the object that `super` returns.** Other users get the same one, and it is frozen. Return a copy.

## Very large models

A type that is used in many places is written out for each place. After 20,000 parts the rest is left out of `/meta`. Fields are then missing, but nothing hidden is shown.

## Next steps

- [Limit What Is Read](./db-read)
- [Read `/meta`](https://db.atscript.dev/http/meta): how to build a table and a form from it
