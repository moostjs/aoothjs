---
description: Add a limit of your own to the scopes, such as a maximum discount or a list of regions - declare it, register it, and use it.
---

# Your Own Scope Fields

A scope can hold a limit that Aooth does not know, for example the highest discount that a role may give. Declare it, register it, and read it in your code.

```ts
// src/roles.ts
import { allowTableAction, defineRole } from "@aooth/arbac";
import { type ArbacDbScope, MoostArbac } from "@aooth/arbac-moost";

declare module "@aooth/arbac-moost" {
  interface ArbacDbScope<T> {
    maxDiscount?: number; // percent. Without it: no limit
  }
}

type Attrs = { region: string };

const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    allowTableAction<Attrs, ArbacDbScope>("orders", "discount", {
      scope: (user) => ({ filter: { region: user.region }, maxDiscount: 10 }),
    }),
  )
  .build();

// The highest limit of several roles. A role without one sets no limit
export const maxDiscount = (scopes: readonly { maxDiscount?: number }[]) =>
  Math.max(...scopes.map((scope) => scope.maxDiscount ?? 100));

export const arbac = new MoostArbac<Attrs, ArbacDbScope>();
arbac.registerRole(sales);
arbac.registerScopeFields({
  maxDiscount: {
    conjoin: (user, token) => Math.min(maxDiscount(user), maxDiscount(token)),
  },
});
```

::: warning Register every field of your own
On a controller for tables, and in `useArbacDbScope()`, a scope with a key that is not registered is a `500` for every request. The log names the key. Otherwise a misspelled `filtr` would open the table. Register the fields before the server starts, each one once.
:::

`conjoin` is needed for [tokens with fewer rights](./attenuation). It gets the scopes of the user and those of the token, and returns the one value that respects both. It must never be wider than either side. `undefined` means no limit.

## Read the field

Aooth does nothing with the value. Your code does:

```ts
import {
  ArbacAction,
  ArbacResource,
  AsArbacDbController,
  useArbacDbScope,
} from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import { Body, HttpError, Post } from "@moostjs/event-http";
import { Param } from "moost";
import { maxDiscount } from "./roles";
import { Order } from "./shop.as";

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {
  @Post("discount/:id")
  @ArbacAction("discount")
  async discount(@Param("id") id: string, @Body() body: { percent?: unknown }) {
    const scope = await useArbacDbScope<typeof Order>();
    await scope.assertRowsInScope(this.table, [Number(id)]); // 404 outside of the own region
    const percent = Number(body?.percent);
    if (!(percent >= 0 && percent <= maxDiscount(scope.scopes))) {
      throw new HttpError(403, "This discount is too high");
    }
    return { id: Number(id), percent }; // save it here
  }
}
```

`scope.scopes` is a list with one scope for each rule that allows the action. How several roles combine is your decision. As for all limits, [rows and values add up separately](./several-roles): one role with all orders and 5 percent, and one with the own region and 10 percent, together give 10 percent on all orders.

## A field that limits rows {#row-filter}

When the field stands for a condition on rows, add `rowFilter`. Then the reads, writes and actions of the controllers respect it:

```ts
import type { ArbacDbScope } from "@aooth/arbac-moost";
import { arbac } from "./roles";

declare module "@aooth/arbac-moost" {
  interface ArbacDbScope<T> {
    regions?: string[]; // without it: all regions
  }
}

const regionsOf = (scopes: readonly ArbacDbScope[]) =>
  scopes.some((scope) => !scope.regions) ? undefined : scopes.flatMap((scope) => scope.regions!);

arbac.registerScopeFields({
  regions: {
    conjoin(user, token) {
      const [a, b] = [regionsOf(user), regionsOf(token)];
      return a && b ? a.filter((region) => b.includes(region)) : (a ?? b);
    },
    rowFilter: (regions) => ({ region: { $in: regions as string[] } }),
  },
});
```

A role now uses it for every table that has a column `region`:

```ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";

const viewer = defineRole<{ regions?: string[] }, ArbacDbScope>()
  .id("viewer")
  .use(
    allowTableRead<{ regions?: string[] }, ArbacDbScope>("orders", {
      scope: (user) => (user.regions ? { regions: user.regions } : null),
    }),
  )
  .build();
```

The condition is added to the `filter` of the same scope, and also counts in `with`, for related rows.

::: danger A field without a value limits nothing
`{ regions: undefined }` is a scope without a limit, so a user without regions would see every order. Return `null` when the attribute is missing, as above.
:::

- `rowFilter` may use only the value that it gets, and never the request: its result is kept and used again. Put what depends on the user into the value.
- A scope with a `check` of its own does not get the condition there. Add it yourself, or a write can move a row out of the regions.
- Without `rowFilter`, reads and writes ignore the field.

## Without Moost

`conjoinScopes(a, b, { fields })` takes the same rules. Without a rule for a field it throws `ScopeFieldConfigError`.

## Next steps

- [Tokens with Fewer Rights](./attenuation)
- [Your Own Routes and Overrides](/moost/db-custom-routes): everything that `useArbacDbScope()` can do
