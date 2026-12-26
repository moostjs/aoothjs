---
description: Check a permission before every route - install the interceptor, name the resource and the action, and know what the 401 and 403 mean.
---

# Protect Routes

One [interceptor](https://moost.org/moost/interceptors) asks the [roles](/arbac/builder) before each route. A route that no role allows is a `403`, also one that you add tomorrow.

```ts
import { arbacAuthorizeInterceptor } from "@aooth/arbac-moost";
import { authGuardInterceptor } from "@aooth/auth-moost";

app.applyGlobalInterceptors(authGuardInterceptor(), arbacAuthorizeInterceptor);
```

The guard finds out who the user is, so it stands first. [Wire the App](./setup) shows the whole file, with the two classes that the check needs: your roles, and the class that [reads the user](./atscript).

Name what the controller protects:

```ts
// src/reports.ts
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { Get } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("reports")
@ArbacResource("reports")
export class ReportsController {
  @Get("monthly")
  @ArbacAction("read")
  monthly() {
    return { orders: 2, total: 1380 };
  }
}
```

A role allows it with `.allow("reports", "read")`. Without that, the answer is:

```json
{
  "statusCode": 403,
  "error": "Forbidden",
  "message": "Insufficient privileges for action \"read\" on resource \"reports\"",
  "code": "ARBAC_INSUFFICIENT_PRIVILEGES",
  "params": { "action": "read", "resource": "reports" }
}
```

::: danger Install it for the whole app
Without the interceptor, a controller of your own answers everybody, and its `@ArbacResource` does nothing. The ready routes of a [table with permissions](./db-controllers) always check, but a route that you add to such a controller does not.
:::

The check also runs for WebSocket messages, commands and [tools for AI assistants](./mcp-tools). In a message, the user is the one who [opened the connection](./auth-guard#websocket). [A refused message](https://moost.org/wsapp/errors#in-a-guard) is answered with the error code `500` and the text `Internal Error`, not with a `403`; the reason is in the log. A command has no signed-in user, so there your user class must find one in another way.

`@ArbacAuthorize()` installs the check for one controller or route. Use it only in an app that must not check the rest.

## Which names a route has {#which-names-a-route-has}

<a id="resource-resolution-chain"></a>

The first one that is there counts:

| Resource                                   | Action                                  |
| ------------------------------------------ | --------------------------------------- |
| `@ArbacResource` on the method             | `@ArbacAction` on the method            |
| `@ArbacResource` on the class              | the name in [`@DbAction`](./db-actions) |
| `@Id("…")` on the class                    | `@ArbacAction` on the class             |
| the name of the class, `ReportsController` | `@Id("…")` on the method                |
|                                            | the name of the method, `monthly`       |

- The path does not count: `@Controller("reports")` alone gives the resource `ReportsController`.
- Without any of these decorators, a route is still checked, by the names of class and method. Renaming a method then changes the permission, so name what you protect.
- For tables, the methods and so the [actions](/arbac/privileges#which-request-needs-what) are given.

## Open a route

[`@Public()`](./auth-guard) on a method or class switches off both checks, the sign-in and the permission. The exception are the ready routes of [tables with permissions](./db-controllers), which still ask the roles.

There is no permission for "everybody who is signed in". Give each user a [common role](./atscript#read-more-or-compute-the-roles), and allow it there.

## Permissions of the bundled routes {#bundled-routes}

These parts of Aooth check a permission too. Without it they are off:

| Allow                                    | For                                                          |
| ---------------------------------------- | ------------------------------------------------------------ |
| `.allow("auth.change-password", "self")` | [change the own password](./change-password)                 |
| `.allow("auth.add-mfa", "self")`         | [manage the own second factor](./manage-mfa)                 |
| `.allow("auth.sessions", "read")`        | [see the own sessions](./sessions)                           |
| `.allow("auth.sessions", "revoke")`      | end own sessions                                             |
| `.allow("auth.sessions", "readAny")`     | see the sessions of **every** user                           |
| `.allow("auth.invite", "start")`         | [invite somebody](./invites), without a role                 |
| `.allow("auth.invite", "assign:sales")`  | give the role `sales` with an invite, one rule for each role |

The rules with `assign:` count only for roles in the list [`invitableRoles`](./invites#roles). Without that list an invite gives no role.

::: warning Do not write `*` for the last two resources
`.allow("auth.sessions", "*")` shows a user the sessions of all others. `.allow("auth.invite", "*")` lets them give every role that an invite can give.
:::

Sign-in, sign-out and refresh are public or need only a sign-in.

## In a handler {#principal}

To ask for one more permission, to use the [scope of a role](/arbac/builder#limit-a-rule), or to read the roles and attributes of the user, see [Check a Permission in Code](./check-in-code).

## Steps of a flow {#gating-a-multi-step-workflow}

Each step of a [flow of your own](./custom-steps) is checked like a route. Put the same `@ArbacResource` and `@ArbacAction` on the flow and on every step, or `@Public()` where somebody without a sign-in can get to. A step that you forget stops the flow in the middle, with a `403` that names the method.

## What the client gets

| What happened                                                  | Answer                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------- |
| No token, or an invalid one. The [guard](./auth-guard) answers | `401`, `AOOTH_AUTH_REQUIRED` or `AOOTH_CREDENTIAL_INVALID` |
| Nobody is signed in, or the user does not exist                | `401`, `ARBAC_NOT_AUTHORIZED`                              |
| No role allows it                                              | `403`, `ARBAC_INSUFFICIENT_PRIVILEGES`                     |
| The roles cannot be loaded, or a role has a mistake            | `500` without details. The reason is in the log            |

After a `401` a client signs in again, after a `403` it does not help. [Messages and Languages](./messages) translates the texts by their code.

### Errors of your user class {#errors-of-the-user-provider}

If you write the [class that reads the user](./atscript#without-an-atscript-model) yourself, what it throws decides:

| Method                     | Throws                                              | Answer                                                             |
| -------------------------- | --------------------------------------------------- | ------------------------------------------------------------------ |
| `getUserId()`              | any error                                           | `401`: nobody is signed in                                         |
| `getRoles()`, `getAttrs()` | `new UserAuthError("NOT_FOUND")` from `@aooth/user` | `401`: the user is gone                                            |
|                            | any other error                                     | `500`, so that a database that is down does not sign everybody out |
| each of them               | an `HttpError`                                      | as it is                                                           |

`AtscriptArbacUserProvider` gives a deleted user no roles, so the answer is a `403`.

## Next steps

- [Check a Permission in Code](./check-in-code)
- [Permissions for a Table](/arbac/privileges)
- [Require a Signed-In User](./auth-guard)
