---
description: Permissions by role - what a user may do, and in a table which rows and columns they see. What each page of this area covers.
---

# Permissions

A role says what its users may do. For a table it also says with which rows and columns. You write the roles in one place, and the routes ask them for every request.

```ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import { Order } from "./shop.as";

type Attrs = { region: string }; // what the roles read about a user

export const sales = defineRole<Attrs>()
  .id("sales")
  .use(
    allowTableRead<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => ({
        filter: { region: user.region }, // rows: only the own region
        projection: { margin: 0 }, // columns: all except the margin
      }),
    }),
  )
  .build();
```

Ana works in sales for the North. She gets the orders of the North without their margin, and a `403` for every attempt to change one. The controller of the table has no line of code for this.

What no role allows is refused. The [Quick Start](/guide/quick-start) has this role in a running app.

There are two packages. `@aooth/arbac` has the roles and the decision, and works in any Node.js program. `@aooth/arbac-moost` checks the routes and tables of a Moost app. ARBAC stands for _attribute-aware role-based access control_: roles that can read attributes of the user, such as the region.

## Roles

- [How a Permission Is Decided](./concepts): rules, patterns, and why a "deny" always wins
- [Write a Role](./builder)
- [Permissions for a Table](./privileges): read, write, delete, and which request needs what
- [Reuse Rules](./reuse) in several roles
- [Users with Several Roles](./several-roles): what they may do together, which can be more than you expect

## In a Moost app

- [Protect Routes](/moost/arbac-authorize) and [Check a Permission in Code](/moost/check-in-code)
- [Tables with Permissions](/moost/db-controllers): everything a scope can limit
- [Roles and Attributes of a User](/moost/atscript): where they come from

## Special cases

- [Tokens with Fewer Rights](./attenuation), for scripts and to see the app as another role
- [Apply Scopes in Your Own Code](./scopes), without the ready controllers
- [Your Own Scope Fields](./custom-scope-fields)
- [Use the Engine Alone](./core), without Moost
- [Generate Types](./codegen) from your roles

Every function is listed in the API pages: [@aooth/arbac](/api/arbac), [@aooth/arbac-moost](/api/arbac-moost).
