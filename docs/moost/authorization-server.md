---
description: Let a command line tool, another service or an MCP connector sign in with the accounts of your app - the three cases, the common set-up, and the login page.
---

# Be the Sign-In for Other Apps

Other programs can use the accounts of your app, without ever seeing a password. The program opens your sign-in page in the browser, the user agrees, and the program gets a token. In the words of [OAuth 2.0](https://oauth.net/2/) and [OpenID Connect](https://openid.net/developers/how-connect-works/), your app is an _authorization server_.

| Who signs in                                                                         | Your server knows it by                                  | It gets                                              | Page                                                  |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------- |
| a command line tool of yours                                                         | nothing: any program on the computer of the user may ask | an access token                                      | [Sign In from a CLI](./authz-cli)                     |
| another service of yours, "Sign in with Shop"                                        | an entry in your code                                    | an ID token: a signed note that says who the user is | [Sign In to Your Other Services](./authz-service-sso) |
| an [MCP](https://modelcontextprotocol.io) connector that a user adds to an assistant | it registers itself                                      | an access token and a refresh token                  | [MCP Connectors](./authz-connectors)                  |

::: danger An access token can do all that the user can do
The app may ask for a scope such as `orders:read`, and the user sees it. But the library does not enforce it. Read [Limit What a Connector May Do](./authz-connector-access) before you let foreign programs in.
:::

## How a sign-in goes

1. The app opens `GET /auth/authorize` of your server in the browser, with the address that it wants the answer at.
2. Your **policy** checks the app and the address. It also fixes now what the app will get.
3. The browser comes to your login page. The user signs in as always, with the second factor or with Google, and [agrees](./authz-consent).
4. The browser goes back to the app with a code. It works once, for 60 seconds.
5. The app sends the code to `POST /auth/token` and gets its tokens. They never appear in an address.

## Set it up {#set-up}

All three cases need the following. You start from a [Moost app with sign-in](./setup).

**1. A [metadata column](/auth/store-database#metadata-column-options-and-the-fail-closed-rule) in the table of the sessions.** It keeps what kind of token this is, and for which app. Without it, `/auth/token` answers `500`. Redis, memory and JWT need nothing.

**2. Three services and a controller:**

```ts
// src/authz.ts
import {
  AuthCodeStoreMemory,
  LoopbackClientPolicy,
  PendingAuthorizationStoreMemory,
} from "@aooth/auth/authz";
import {
  AUTH_CODE_STORE_TOKEN,
  AuthorizeController,
  CLIENT_REDIRECT_POLICY_TOKEN,
  PENDING_AUTHORIZATION_STORE_TOKEN,
} from "@aooth/auth-moost";
import { createProvideRegistry, type Moost } from "moost";

const policy = new LoopbackClientPolicy(); // who may sign in: see the page of your case
const pending = new PendingAuthorizationStoreMemory();
const codes = new AuthCodeStoreMemory();

export function addSignInForApps(app: Moost) {
  app.setProvideRegistry(
    createProvideRegistry(
      [CLIENT_REDIRECT_POLICY_TOKEN, () => policy],
      [PENDING_AUTHORIZATION_STORE_TOKEN, () => pending],
      [AUTH_CODE_STORE_TOKEN, () => codes],
    ),
  );
  app.registerControllers(AuthorizeController);
}
```

Call `addSignInForApps(app)` in `src/main.ts`, before `app.init()`. The two stores hold sign-ins that are under way. In memory they are right for one process; with several instances, use [tables](./authz-tokens#stores).

**3. A login page that passes `authz` on.** Step 2 above ends at `/login?authz=…`. Give this value to the flow when it starts:

::: code-group

```vue [Vue]
<!-- src/ui/LoginPage.vue -->
<script setup lang="ts">
import { createDefaultTypes } from "@atscript/vue-form";
import { AsWfForm } from "@atscript/vue-wf";

const types = createDefaultTypes();
const authz = new URLSearchParams(location.search).get("authz");
</script>

<template>
  <AsWfForm
    path="/auth/trigger"
    name="auth/login/flow"
    :types="types"
    :input="authz ? { authz } : undefined"
  />
</template>
```

```tsx [React]
// src/ui/login-page.tsx
import { createDefaultTypes } from "@atscript/react-form";
import { AsWfForm } from "@atscript/react-wf";

const types = createDefaultTypes();

export function LoginPage() {
  const authz = new URLSearchParams(location.search).get("authz");
  return (
    <AsWfForm
      path="/auth/trigger"
      name="auth/login/flow"
      types={types}
      input={authz ? { authz } : undefined}
    />
  );
}
```

:::

The component also follows the way back to the app. For the rest of the page, and for what it needs to show the consent, see [Render the Forms](./spa-components). **Do not add `persistToken` here:** the saved run would get [`authz` as an answer](./spa-components#page). If yours is not at `/login`, override `loginPath()` in a subclass of `AuthorizeController`. It must be on the same origin as `/auth/authorize`, because the sign-in is [bound to the browser](./authz-consent#same-browser) by a cookie.

## Several cases in one app {#several-cases}

`CompositeClientPolicy` asks the right policy for each request. An app without a `client_id` is a command line tool. Your own list comes before apps that registered themselves:

```ts
import { CompositeClientPolicy, LoopbackClientPolicy } from "@aooth/auth/authz";

const policy = new CompositeClientPolicy({
  loopback: new LoopbackClientPolicy(),
  registered: services, // Sign In to Your Other Services
  document: documentPolicy, // MCP Connectors that do not register
  dynamic: connectorPolicy, // MCP Connectors
});
```

::: warning Add `loopback` only if you have a command line tool
It lets **any** program on the computer of a user ask for a token. `loopback` is a required option. If you have no such tool, pass the list again, `loopback: services`: then a request without a `client_id` is refused. For connectors alone, use their policy without `CompositeClientPolicy`.
:::

## Rate limits {#rate-limits}

`/auth/token` and `/auth/register` have [limits](./rate-limit-bundled), which count once you install the interceptors. `GET /auth/authorize` has none, and each call stores an entry for 15 minutes. Give it one with a [rule for all routes](./rate-limit#default-rules), such as `rateLimitInterceptors({ rules: ["60/1m"] })`.

## All pages

- [Sign In from a CLI](./authz-cli)
- [Sign In to Your Other Services](./authz-service-sso)
- <span id="wiring-mcp-connectors"></span>[MCP Connectors](./authz-connectors): how an assistant finds your server and registers
- [Tools for AI Assistants](./mcp-tools): what a connector can call, and with which checks
- [Limit What a Connector May Do](./authz-connector-access): scopes, permissions, the list of connected apps
- [Discovery Documents](./authz-discovery): the addresses at which connectors look for you
- <span id="consent-gate-browser-binding"></span><span id="consent-only"></span>[Consent and Existing Sessions](./authz-consent): what the user sees, and signing in without the password again
- <span id="refresh-token-grant"></span>[Stores and Refresh Tokens](./authz-tokens): tables, lifetimes, errors

The other way round, "Sign in with Google" in your app, is on [Sign In with Google, GitHub or Apple](./oauth).
