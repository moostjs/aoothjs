---
description: Ask for a permission inside a handler - refuse, choose between two answers, limit your own query, and read roles and attributes of the user.
---

# Check a Permission in Code

The [interceptor](./arbac-authorize) checks one permission before a route runs. When a handler needs another one, or its answer depends on the role, ask with `useArbac()`.

```ts
import { ArbacAction, ArbacResource, useArbac } from "@aooth/arbac-moost";
import { Get, Post } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("reports")
@ArbacResource("reports")
export class ReportsController {
  @Post("send")
  @ArbacAction("read")
  async send() {
    // Refuse with a 403 when the user may not do this too
    await useArbac().evaluateOrThrow({ resource: "mail", action: "send" });
    return { sent: true };
  }

  @Get("monthly")
  @ArbacAction("read")
  async monthly() {
    // Or decide yourself
    const { allowed } = await useArbac().evaluate({ resource: "reports", action: "margins" });
    return allowed ? { total: 1380, margin: 406 } : { total: 1380 };
  }
}
```

- `evaluateOrThrow()` answers `403` with the code `ARBAC_FORBIDDEN`. The [other errors](./arbac-authorize#what-the-client-gets) are the same as for a route.
- Leave out the names to ask for the permission of the route itself.
- Roles and attributes are [read once per request](./atscript#per-event-memoization). If the handler itself changes the roles of the caller, that counts from the next request on, or after `useArbac().refresh()`.

## Use the scope of the route {#scopes}

A role can allow a route [only for a part](/arbac/builder#limit-a-rule), and the interceptor does not know what the part means. Your handler must apply it. For a table, `useArbacDbScope()` gives the limits of all roles as one filter:

```ts
import { ArbacAction, ArbacResource, useArbacDbScope } from "@aooth/arbac-moost";
import { Get } from "@moostjs/event-http";
import { Controller } from "moost";
import { db } from "./db";
import { Order } from "./shop.as";

@Controller("reports")
@ArbacResource("reports")
export class ReportsController {
  @Get("large")
  @ArbacAction("read")
  async large() {
    const scope = await useArbacDbScope<typeof Order>();
    const orders = db.getTable(Order);
    return { count: await orders.count({ filter: scope.filter({ total: { $gt: 500 } }) }) };
  }
}
```

`scope.filter(own)` combines the limit with your own condition. It is `{}` for a user who may see everything.

::: danger A scope does nothing by itself
If the role has `scope: (user) => ({ filter: { region: user.region } })` and the handler does not ask for it, the user gets the rows of all regions. Nothing warns you.
:::

[Your Own Routes and Overrides](./db-custom-routes) shows the rest: columns, writes, and routes on a controller for a table. For a scope that is not about a table, `useArbac().getScopes()` returns the list, one for each rule that allowed the route. The user has the rights of **all** of them, so never take only the first one.

## Who is the user? {#principal}

```ts
import { useArbac } from "@aooth/arbac-moost";

const { userId, effectiveRoles, attrs } = await useArbac().principal<{ region: string }>();
const { region } = await attrs(); // read when you call it
const greeting = effectiveRoles.includes("finance") ? "All regions" : region;
```

| Field            | Value                                                        |
| ---------------- | ------------------------------------------------------------ |
| `userId`         | the id                                                       |
| `effectiveRoles` | the roles that count in this request                         |
| `roles`          | all roles of the user, also those that the token may not use |
| `attrs()`        | the [attributes](./atscript) of the user                     |
| `attenuation`    | the limits of the token, if it has any                       |

::: warning Do not decide by `roles`
A [token with fewer rights](/arbac/attenuation) of an owner has `"owner"` in `roles`, but not in `effectiveRoles`. `attrs()` has the values of the user too, not those of the token. Best, ask for a permission: then a new role needs no change in the code.
:::

## Next steps

- [Your Own Routes and Overrides](./db-custom-routes)
- [Protect Routes](./arbac-authorize)
- [API: useArbac](/api/arbac-moost#usearbac)
