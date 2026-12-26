---
description: Let an AI assistant call methods of your controllers with the rights of its user - sign-in, a guard or a limit on one tool, scopes, permissions, and tools that not everybody sees.
---

# Tools for AI Assistants

With [`@moostjs/event-mcp`](https://moost.org/mcp/), an assistant such as Claude can call methods of your controllers as _tools_. Guards, limits and permissions of Aooth work on a tool as they do on a route.

```ts
// src/order.tools.ts
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { RateLimit, UserId } from "@aooth/auth-moost";
import { McpInput, McpTool } from "@moostjs/event-mcp";
import { Controller } from "moost";
import { ChangeOrder } from "./change-order.as";
import { OrdersService } from "./orders.service";

@Controller()
@ArbacResource("orders")
export class OrderTools {
  constructor(private orders: OrdersService) {}

  @McpTool("change_order", { scope: "orders:write" })
  @ArbacAction("update")
  @RateLimit("20/1h", { key: "user" })
  change(@McpInput() input: ChangeOrder, @UserId() userId: string) {
    return this.orders.change(input, userId);
  }
}
```

## Set it up {#set-up}

**1. The sign-in.** An assistant is an [MCP connector](./authz-connectors): it registers, and its user agrees. It finds your sign-in through the [discovery documents](./authz-discovery). There is also the [route for the tools](./authz-discovery#challenge), `McpController`. In an app with [permissions](./arbac-authorize), give this route one, such as `@ArbacResource("mcp")` with `@ArbacAction("use")`.

**2. The adapter**, next to `MoostHttp`, and the check of the input. Leave out the option `path`, because `McpController` is the route:

```ts
// src/main.ts
import { requireGrantedScope } from "@aooth/auth-moost";
import { validatorPipe } from "@atscript/moost-validator";
import { buildJsonSchema } from "@atscript/typescript/utils";
import { MoostMcp } from "@moostjs/event-mcp";
import { ORIGIN } from "./connectors";

app.adapter(
  new MoostMcp({
    name: "Shop",
    jsonSchema: buildJsonSchema,
    requireScope: requireGrantedScope({
      resourceMetadataUrl: `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    }),
  }),
);
app.applyGlobalPipes(validatorPipe());
app.registerControllers(McpController, OrderTools);
```

::: danger Without `validatorPipe()` the input is not checked
The assistant learns the schema of the input, but nothing makes it keep to it. An `id` could arrive as an object, such as a condition for your database. The [setup of the check](https://moost.org/validation/) is a page of its own.
:::

**3. The global interceptors**, as in [any app](./setup): the guard, the limits and the permissions.

::: warning With `path`, the assistant does not find your sign-in
The route that the adapter makes for `path` is closed by the global guard too. But its `401` has no `WWW-Authenticate` header, and in an app with permissions it needs a rule for the resource `McpEndpoint` and the action `mcpEndpoint`.
:::

## What is checked, and when {#order}

| Step           | What is checked                                                                                                  | A refusal is                                       |
| -------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 1. the request | limits, sign-in and permission of the route                                                                      | `401`, `403` or `429`: the assistant can act on it |
| 2. `visible`   | whether the user has the tool                                                                                    | "There is no tool …"                               |
| 3. `scope`     | whether the user [granted it](./authz-connector-access#scope); a tool without `scope` is open to every connector | `403`: the assistant asks its user for the right   |
| 4. each call   | `@AuthGuarded`, `@RateLimit` and permission of the tool                                                          | a text for the assistant                           |

Only a refusal of the request can start a sign-in. In step 4 the assistant just reads the code and the message, such as `ARBAC_INSUFFICIENT_PRIVILEGES: Insufficient privileges for action "update" on resource "orders"`. So put the guard on the route, or install it for the whole app.

## The guard on a tool {#guard}

Under a global guard, all tools need a sign-in, and take the login of the request. The token is not checked a second time. `useAuth()` and `@UserId()` work as in a route.

- **`@Public()` on a tool** opens it only if the route is public too. It also switches off the permission check of this tool.
- **`@Public()` on the route** lets everybody see the list of the tools, and call the public ones. The others still ask for a sign-in.
- **`@AuthGuarded(options)` on a tool** or its controller looks for the login again with these options, for example in another cookie. What you leave out comes from the global guard. This user counts for this call only, not for `visible` and `scope`.
- **Without any guard for the request**, `@AuthGuarded()` closes a single tool. The assistant reads `AOOTH_AUTH_REQUIRED`, but does not learn where to sign in.

## Limits {#limits}

`@RateLimit` on a tool or its controller counts its calls. The assistant reads `RATE_LIMITED` with your text; there are no `RateLimit-*` headers. The [limit for all routes](./rate-limit#default-rules) counts the request, and not the call again. So a route with `@RateLimit(false)` or limits of its own needs a `@RateLimit` on its tools too.

## Hide a tool {#visible}

A tool that the user may not call is still in the list. To leave it out, ask for the permission in `visible`:

```ts
import { useArbac } from "@aooth/arbac-moost";

/** Whether the user has this permission. */
const allowed = (resource: string, action: string) => async () =>
  (await useArbac().evaluate({ resource, action })).allowed;
```

```ts
@McpTool("delete_order", {
  destructive: true,
  scope: "orders:write",
  visible: allowed("orders", "delete"),
})
@ArbacAction("delete")
delete(@McpInput() input: OrderId) {
  return this.orders.delete(input.id);
}
```

Name the resource and the action: `visible` runs for the request, where the defaults are those of the route. Keep the permission on the tool too. It decides on the call.

## Next steps

- [Limit What a Connector May Do](./authz-connector-access): scopes, and keeping its token away from your other routes
- [Check in Your Code](./check-in-code), when a tool reads the database
- [Tools in Moost](https://moost.org/mcp/): input, results, errors, tests
