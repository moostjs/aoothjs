---
description: The scope of a connector limits nothing by itself. Check it in your routes, tie it to your roles, and give users a page where they see and end their connected apps.
---

# Limit What a Connector May Do

Ana connects an assistant, reads "It is requesting access to: orders:read", and agrees. The token that the assistant gets could still delete orders, on any route of your app.

::: danger Nothing enforces a scope until you do
The library shows the scope to the user, and stores it with the token. No route looks at it. The same holds for [other services](./authz-service-sso) with `accessToken: true`. Until you add one of the checks below, a connector can do everything that its user can do. Only three things refuse it from the start: changing the password, managing the second factor, and connecting provider accounts.
:::

## Open only the MCP server {#only-mcp}

First keep connectors away from the rest of your app:

```ts
// src/connector-access.ts
import { useAuth } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { useRequest } from "@wooksjs/event-http";
import { defineBeforeInterceptor, TInterceptorPriority } from "moost";

export const connectorsOnlyOnMcp = defineBeforeInterceptor(() => {
  if (useAuth().getAuthContext()?.kind !== "mcp-session") return;
  if (useRequest().url?.split("?")[0] !== "/mcp") {
    throw new HttpError(403, "This token works on /mcp only");
  }
}, TInterceptorPriority.AFTER_GUARD);
```

[Install it for the whole app](https://moost.org/moost/interceptors#apply-an-interceptor), after the guard:

```ts
app.applyGlobalInterceptors(
  ...rateLimitInterceptors(),
  authGuardInterceptor(),
  connectorsOnlyOnMcp,
);
```

It looks at the `kind` that you set in the [policy](./authz-connectors#policy). A route that you add tomorrow is closed too.

## Check the scope {#scope}

`requireGrantedScope()` makes a check for one scope. For the [tools of an assistant](./mcp-tools), give it to the adapter. It runs before each call of a tool that names a `scope`:

```ts
import { requireGrantedScope } from "@aooth/auth-moost";
import { MoostMcp } from "@moostjs/event-mcp";
import { ORIGIN } from "./connectors";

const requireScope = requireGrantedScope({
  resourceMetadataUrl: `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
});

new MoostMcp({ name: "Shop", requireScope });
```

```ts
@McpTool("change_order", { scope: "orders:write" })
```

In a route, call it yourself, in the first line: `requireScope("orders:write")`. If all of several scopes are needed, write them into one text with spaces.

| Who asks                                                                                 | `scope` of the token                              | The check                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------ |
| the person, signed in to your app                                                        | not there                                         | passes: this is all that the person may do |
| a connector or a service                                                                 | what was granted: asked for, **and** in your list | passes if the scope is in it               |
| a connector that asked for nothing you allow, or a command line tool that named no scope | `""`                                              | `403`                                      |
| a [personal access token](/auth/api-tokens)                                              | not there                                         | `403`                                      |
| a personal access token with `metadata: { scope: "orders:read" }` in `issue()`           | what you wrote                                    | passes if the scope is in it               |
| nobody                                                                                   |                                                   | `401`                                      |

**What the app learns.** The `403` has the code `AOOTH_SCOPE_REQUIRED` and a header, and the app then asks its user for the right:

```http
www-authenticate: Bearer error="insufficient_scope", resource_metadata="https://…", scope="orders:read orders:write"
```

The list has the missing scope **and** those that the app has already. Some apps ask for exactly this list, and would lose the others with the new token.

- **The scope of a tool must be in `allowedScopes`** of the [policy](./authz-connectors#policy), and in `scopesSupported` of the [documents](./authz-discovery#the-documents). Many connectors register with exactly the scopes of the documents, and get no other later. Then the app asks, the user agrees, and the scope is still missing.
- **No scope contains another.** `orders:write` does not allow what needs `orders:read`.
- **Never read a missing scope as "all allowed"** in a check of your own: only `kind === "session"` has no scope by nature. A [metadata column](/auth/store-database#metadata-column-options-and-the-fail-closed-rule) whose type has no field `scope` cannot keep it. The server warns once, and then the token of a connector has no scope either. So do not name the `kind` of a connector `"session"`.
- **A field `scope` of your own collides.** If you already pass one to `issue()`, for example a list on personal access tokens, code that reads it now also meets the text above. In the `payload` of a policy, your own value wins over the granted scope. Rename your field.
- **A guard must run for the request**, global or on the route. Without one the check is a `500`.

The scope stays the same over every refresh. `useAuth().getAuthContext()?.scope` reads it.

## Tie scopes to your roles {#roles}

In an app with [permissions](./arbac-authorize), let the permission check do it. Make one role for each scope, with the scope as its name:

```ts
// src/connector-roles.ts
import { allowTableOps, allowTableRead, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";

const read = defineRole<object, ArbacDbScope>()
  .id("orders:read")
  .allow("mcp", "use")
  .use(allowTableRead("orders"))
  .build();

const write = defineRole<object, ArbacDbScope>()
  .id("orders:write")
  .allow("mcp", "use")
  .use(allowTableOps("orders", ["insert", "update"]))
  .build();

export const connectorRoles = [read, write];
```

Register them like your other roles, with `arbac.registerRole()`. Then limit the token to them, in the class that [reads the user](./atscript#read-them-for-each-request):

```ts
// src/current-user.ts
import { AtscriptArbacUserProvider } from "@aooth/arbac-moost/atscript";
import { useAuth } from "@aooth/auth-moost";
import { Injectable } from "moost";
import { db } from "./db";
import { User } from "./shop.as";

@Injectable()
export class CurrentUser extends AtscriptArbacUserProvider<User> {
  constructor() {
    super(User, db.getTable(User));
  }
  override getUserId() {
    return useAuth().getUserId();
  }
  override getAttenuation() {
    const token = useAuth().getAuthContext();
    if (token?.kind !== "mcp-session") return undefined; // no limit
    const roles = (token.scope ?? "").split(" ").filter(Boolean);
    return { roles, allowUnheldRoles: true };
  }
}
```

A request now needs both: the user may do it, **and** a role of the scope allows it. Ana still sees only her region and no margin, and with `orders:read` nothing can be changed. With an empty scope, nothing is allowed at all.

- Keep `allowedScopes` in the [policy](./authz-connectors#policy). Without it an app can ask for `sales`, the name of one of your ordinary roles, and gets all that this role allows.
- Give the route `/mcp` a permission, here `@ArbacResource("mcp")` with `@ArbacAction("use")` on `McpController`, and allow it to the roles of your users too. So you also decide who may connect an assistant.
- The limit counts wherever permissions are checked. On a tool, `@ArbacAction()` does it. A tool that reads the database itself also has to [apply the row filter](./check-in-code).
- Keep `connectorsOnlyOnMcp`: it also closes routes that ask for no permission.

[Tokens with Fewer Rights](/arbac/attenuation) explains the details.

## Show and end connections {#list-and-end}

The protocol has a way for an app to give its token back. Aooth does not offer it. The user ends a connection in your app. This controller lists them with the name and the host of the app:

```ts
// src/connected-apps.controller.ts
import { useAuth } from "@aooth/auth-moost";
import { Delete, Get, HttpError } from "@moostjs/event-http";
import { Controller, Param } from "moost";

function requirePerson() {
  const auth = useAuth();
  if (auth.getAuthContext()?.kind !== "session") throw new HttpError(403, "Sign in to do this");
  return auth;
}

@Controller("connected-apps")
export class ConnectedAppsController {
  @Get("")
  async list() {
    const sessions = await requirePerson().listSessions({ kind: "mcp-session" });
    return sessions.map(({ sessionId, createdAt, metadata }) => ({
      sessionId,
      since: createdAt,
      name: metadata?.authzClientName,
      host: metadata?.authzClientHost,
      scope: metadata?.scope,
    }));
  }

  @Delete(":sessionId")
  async disconnect(@Param("sessionId") sessionId: string) {
    await requirePerson().revokeSession(sessionId);
    return { ok: true };
  }
}
```

`DELETE` ends the access token and the refresh token at once. Another user's connection cannot be ended this way.

::: warning Show the host next to the name
The app chose its name, and may have none. The host is the one that the user read on the [consent screen](./authz-consent), where the code was sent. `localhost` and `127.0.0.1` are a program on the user's computer.
:::

- "Sign out all other devices" [ends connections too](./sessions#kinds).
- A deactivated user gets no new tokens, but an access token works until it expires. `auth.revokeAllForUser(userId)` ends it at once.
- Tokens in a JWT cannot be listed. Use a [database or Redis](/auth/stores).

## Next steps

- [Tokens with Fewer Rights](/arbac/attenuation)
- [Active Sessions Page](./sessions)
- [Consent and Existing Sessions](./authz-consent)
