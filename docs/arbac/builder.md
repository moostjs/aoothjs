---
description: Write roles with defineRole - rules, scopes that depend on the user, missing attributes, and what TypeScript checks and what not.
---

# Write a Role

`defineRole()` collects rules and gives you a role. Register it, and users with its name have these permissions.

```ts
// src/roles.ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import { type ArbacDbScope, MoostArbac } from "@aooth/arbac-moost";
import { Order } from "./shop.as";

type Attrs = { region: string };

const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    allowTableRead<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => ({ filter: { region: user.region } }),
    }),
  )
  .allow("reports", "monthly")
  .build();

export const arbac = new MoostArbac<Attrs, ArbacDbScope>();
arbac.registerRole(sales);
```

| Call                               | Effect                                                                                 |
| ---------------------------------- | -------------------------------------------------------------------------------------- |
| `.id("sales")`                     | the name, as it stands in the user record. Needed: `.build()` throws without it        |
| `.name()`, `.describe()`           | texts for your own screens. Nothing reads them                                         |
| `.allow(resource, action, scope?)` | one rule that allows. For the routes of [your own controllers](/moost/arbac-authorize) |
| `.deny(resource, action)`          | one rule that denies. It has no scope, and [always wins](./concepts#the-decision)      |
| `.use(…)`                          | adds ready-made rules: for [tables](./privileges), or [your own](./reuse)              |
| `.build()`                         | returns the role                                                                       |

- Create the `MoostArbac` with its roles before the server starts, and [provide it](/moost/setup#_1-services) to the app.
- A role that you register again, with the same name, replaces the old one. It counts from the next request on.
- Do not freeze a role or its rules with `Object.freeze()`.

## Limit a rule to a part {#limit-a-rule}

The scope is a function. It gets the attributes and the id of the user, and returns what this user may reach:

```ts
const support = defineRole<Attrs, ArbacDbScope>()
  .id("support")
  .use(
    allowTableRead<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (_user, userId) => ({ filter: { assignedTo: userId } }),
    }),
  )
  .build();
```

For tables the scope is an `ArbacDbScope`: [`filter`](https://db.atscript.dev/api/filters) for the rows, `projection` for the columns, and [more](/moost/db-controllers). Rows are limited only by `filter`. A key that nobody knows is a `500`, so that a misspelled `filtr` cannot open the table.

::: danger A scope function must not be `async`
A promise is refused: every request that needs the rule is a `500`, and the log says why. Load what the rule needs together with the [attributes of the user](/moost/atscript#read-more-or-compute-the-roles).
:::

## When an attribute is missing {#a-scope-that-returns-null-undefined-admits-nothing}

Return `null`. The rule then allows nothing, as if it were not there:

```ts
type Attrs = { shop?: string | null };

const shopkeeper = defineRole<Attrs, ArbacDbScope>()
  .id("shopkeeper")
  .use(
    allowTableRead<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => (user.shop ? { filter: { shop: user.shop } } : null),
    }),
  )
  .build();
```

::: danger Never put an attribute that can be empty into a filter
`{ filter: { shop: null } }` is not "no rows". It finds all orders that have no shop. And `{}` is not "nothing" but everything.
:::

If no other rule allows the request, it is a `403`.

## Let TypeScript help {#generic-pinning}

Write the types at each function for a table, as in the examples: `allowTableRead<Attrs, ArbacDbScope<typeof Order>>(…)`. Your editor then suggests the columns, and an unknown key of the scope, such as `filtr`, does not compile. `defineRole<Attrs, ArbacDbScope>()` alone does not do this: it checks the scopes of `.allow()`, but not what is inside `.use()`.

No type checks the **names of the columns**:

| Misspelled in                | What happens                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `projection: { margn: 0 }`   | **the column stays visible.** The log has one line: `names "margn", which is no field of "orders"` |
| `projection: { custmer: 1 }` | reads are a `400`, `Unknown field "custmer"`, although the client did nothing wrong                |
| `filter: { regin: … }`       | reads are a `400`, writes a `403`                                                                  |

A projection shows columns with `1` or hides them with `0`. Both in one projection are a `500`.

::: tip Name the columns that a role may see
`{ customer: 1, total: 1 }` shows only these. `{ margin: 0 }` shows all others, and also every column that you add to the model later.
:::

## Try each role once

Mistakes in a scope show when a request uses the rule, not when the server starts. Test each role with one request that it allows and one that it must refuse. You need no server for that:

```ts
const user = { id: "ana-id", roles: ["sales"], attrs: { region: "North" } };

await arbac.evaluate({ resource: "orders", action: "query" }, user);
// { allowed: true, scopes: [{ filter: { region: "North" } }] }
await arbac.evaluate({ resource: "orders", action: "update" }, user);
// { allowed: false }
```

## Next steps

- [Permissions for a Table](./privileges)
- [Users with Several Roles](./several-roles)
- [Protect Routes](/moost/arbac-authorize)
