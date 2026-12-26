---
description: Let MCP connectors sign in to your app - they register themselves, and you set what they get, how many may register, and which ones you accept.
---

# MCP Connectors

A user pastes the address of your MCP server, such as `https://shop.example/mcp`, into an assistant. The assistant finds your sign-in by itself, registers, and sends the user to your login page. You did not know this app before.

::: danger Decide first what a connector may do
Its token can do everything that the user can do. The scopes below are only shown to the user until your code [checks them](./authz-connector-access).
:::

## Set it up

You need the [common set-up](./authorization-server#set-up), and this file:

```ts
// src/connectors.ts
import { DynamicClientStoreAtscriptDb } from "@aooth/auth/atscript-db";
import { AoothDynamicClient } from "@aooth/auth/atscript-db/dynamic-client.as";
import { DynamicClientPolicy, DynamicClientRegistration } from "@aooth/auth/authz";
import { AuthorizeController } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import { db } from "./db";

export const ORIGIN = process.env.PUBLIC_ORIGIN ?? "http://localhost:3000";
export const SCOPES = ["orders:read", "orders:write"];
const DAY = 24 * 60 * 60_000;

// The apps that registered themselves
export const clients = new DynamicClientStoreAtscriptDb({ table: db.getTable(AoothDynamicClient) });

// What they get
export const connectorPolicy = new DynamicClientPolicy({
  store: clients,
  allowedScopes: SCOPES,
  tokenPolicy: {
    kind: "mcp-session",
    ttl: 60 * 60_000, // an access token is valid for an hour
    refresh: { ttl: 60 * DAY }, // the user is asked again after 60 days
  },
});

// Who may register
const registration = new DynamicClientRegistration({
  store: clients,
  maxClients: 1000,
  unusedClientTtlMs: DAY,
});

@Inherit()
@Controller("auth")
export class ShopAuthorizeController extends AuthorizeController {
  protected override getIssuer() {
    return `${ORIGIN}/auth`;
  }
  protected override getDynamicClientRegistration() {
    return registration;
  }
  protected override scopesSupported() {
    return SCOPES;
  }
}
```

1. In the common set-up, use `connectorPolicy` as the policy, and register `ShopAuthorizeController` instead of `AuthorizeController`.
2. Add `AoothDynamicClient` to the list of `syncSchema()`, [with all your models in one call](./authz-tokens#stores).
3. Add the [discovery documents](./authz-discovery). Without them no connector finds your server, or knows what to send as [`resource`](./authz-tokens#resource).
4. Is your MCP server on another origin than `getIssuer()`? Add its address in [`ownResources()`](./authz-tokens#own-resources). Connectors get a token only for your own servers.

::: warning Set `PUBLIC_ORIGIN`, never read it from the request
The documents are cached. If the address came from the `Host` header, a stranger could put their own server into them.
:::

## The policy {#policy}

| Option                | Default             | Meaning                                                                                                                                                                                                                             |
| --------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`               | required            | the same one as in the registration                                                                                                                                                                                                 |
| `allowedScopes`       | any scope           | the scopes that can be granted. **Set it:** without it the app writes any text on the consent screen. What is not in the list is left out silently. Without a list, the app gets no scope that it has not named in its registration |
| `tokenPolicy.kind`    | `"dynamic-session"` | the [kind](/auth/api-tokens#kinds-of-tokens) of the tokens. Give connectors one of their own, so that you can list and check them                                                                                                   |
| `tokenPolicy.ttl`     | 30 days             | lifetime of an access token. If you give a `tokenPolicy` without it, that of your access tokens counts                                                                                                                              |
| `tokenPolicy.refresh` | none                | [refresh tokens](./authz-tokens#refresh-token-grant). Without it, the user has to agree again when the access token expires                                                                                                         |
| `requireResource`     | `true`              | refuses a connector that does not say [which server it wants a token for](./authz-tokens#resource). `false` lets in old ones, and with them a stranger's server that hides its address                                              |

Connectors never get an ID token.

## Connectors that do not register {#documents}

Some connectors have a public document about themselves, and send its address as their `client_id`, such as `https://claude.ai/oauth/mcp-oauth-client-metadata`. Your server reads the name and the addresses to return to from there. Nobody registers, and no row is stored. This is the [way that MCP prefers](https://modelcontextprotocol.io/specification/draft/basic/authorization/client-registration#client-id-metadata-documents). It is off until you name the hosts that you accept:

```ts
import { CompositeClientPolicy, DocumentClientPolicy } from "@aooth/auth/authz";

const policy = new CompositeClientPolicy({
  loopback: connectorPolicy, // no command line tool
  document: new DocumentClientPolicy({
    hosts: ["claude.ai"],
    allowedScopes: SCOPES,
    tokenPolicy: { kind: "mcp-session", ttl: 60 * 60_000, refresh: { ttl: 60 * DAY } },
  }),
  dynamic: connectorPolicy, // the ones that register
});
```

Use this `policy` in the common set-up. With a command line tool, `loopback` is [its policy](./authorization-server#several-cases). In your own [discovery document](./authz-discovery#the-documents), add `clientIdMetadataDocuments: policy.clientIdMetadataDocuments`. Then connectors know that they need not register.

| Option            | Default             | Meaning                                                                                                                              |
| ----------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `hosts`           | required            | exact host names, without port or wildcard. Nothing is ever fetched from another host. With an empty list, the policy accepts nobody |
| `allowedScopes`   | any scope           | as [above](#policy). **Set it**                                                                                                      |
| `tokenPolicy`     | as [above](#policy) | as above. `refresh` counts if the document has the grant type `refresh_token`, or names none                                         |
| `requireResource` | `true`              | as [above](#policy)                                                                                                                  |

::: warning List only hosts where strangers cannot publish files
Whoever can put a JSON file on a listed host is a connector of that host for your users. A host for pages or files of its users does not belong here.
:::

**What the document must have:** its own address as `client_id`, at least one [good address](#registration) in `redirect_uris`, and `none` as its way to authenticate, if it names one. It can also have `client_name` and `grant_types`. All else is ignored, also its `scope` and its logo.

**What your server does.** Anybody can make it send a request, so the request is narrow: `https` on the normal port, only to a public IP address, no redirect, no cookies, 3 seconds, 5 KB. It keeps a document for 5 minutes in memory, and sends at most 60 requests a minute for the unknown clients of a host. Through a proxy it does not work: the server needs direct access to the internet.

**Limit `/auth/authorize` to well under 60 calls a minute from one address**, such as `20/1m` ([how](./authorization-server#rate-limits)). Somebody who asks for made-up addresses of a host uses up its 60 requests, and then a connector that your server has not read yet cannot sign in for that minute.

| When                                             | New sign-ins                                            | Connections that exist                                |
| ------------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------- |
| the document cannot be reached, is gone or wrong | refused after 5 minutes at the latest, until it is back | go on, refresh too                                    |
| the document no longer lists an address          | not to this address                                     | go on                                                 |
| you remove the host from `hosts`                 | refused                                                 | no refresh any more. An access token lives to its end |

A refused sign-in shows a page with "invalid request" and status `400`. The reason is in the log of your server.

The [consent screen](./authz-consent) shows the host of the document. If the access goes elsewhere, it says so. For `localhost` it speaks of "a program on this computer": any program there can use the document of a connector, so the user should agree only to what they have just started.

## Strangers can register {#abuse}

The protocol wants `POST /auth/register` to be open to everybody. A registration alone opens nothing: a user still has to sign in and agree. It takes a row in your table.

| What limits it                                          | Default                 |                                                                                                                        |
| ------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| the [rate limit](./rate-limit-bundled) `aooth.register` | 20 per hour and address | counts only with the interceptors installed                                                                            |
| `maxClients`                                            | `1000`                  | when it is reached, new apps get `400 invalid_client_metadata`, "registration limit reached". The others go on working |
| `unusedClientTtlMs`                                     | off                     | deletes apps that nobody signed in with, at the next registration. **Set it,** or a script fills the table for good    |
| `guard`                                                 | none                    | your own check                                                                                                         |

An app that was used once is never deleted: the assistant remembers its id, and would not work any more. To remove one, call `clients.delete(clientId)`. Its refresh tokens stop at once. An access token goes on until it expires, unless you [end the session](./authz-connector-access#list-and-end) too.

### Accept only apps that you know {#guard}

This is the strongest protection. The host of the address to return to cannot be faked, because the code is sent there:

```ts
import { ClientRegistrationError, DynamicClientRegistration } from "@aooth/auth/authz";

const accepted = new Set(["assistant.example"]);

const registration = new DynamicClientRegistration({
  store: clients,
  unusedClientTtlMs: DAY,
  guard({ metadata }) {
    if (metadata.redirectUris.some((uri) => !accepted.has(new URL(uri).host))) {
      throw new ClientRegistrationError("invalid_redirect_uri", "This app may not connect");
    }
  },
});
```

Compare the `host`, not the start of the text. An error of another class is a `500`.

If there is only one such assistant, you can do without registration: enter it by hand in a [`RegisteredClientPolicy`](./authz-service-sso#shop), with `accessToken: true` and `idToken: false`, and give the user its client id.

## What an app can register {#registration}

The request must be JSON.

- **Addresses:** up to 5, of at most 512 characters, with `https`. Programs on the user's computer may use `http://127.0.0.1`, `[::1]` or `localhost`, and there any port. All else must match exactly at the sign-in. Others, such as `myapp://`, are left out. An app without any good address is refused. The answer lists what was registered.
- **`token_endpoint_auth_method`:** `none` (the default) or `client_secret_post`. The secret is in the answer once; your table has a hash. Anything else is refused.
- **`grant_types`:** `authorization_code` is required. `refresh_token` counts if it is named, or if the app names none. The answer lists what you really support.
- **`client_name`:** up to 128 characters, without control characters. It is text of a stranger. The [consent screen](./authz-consent) shows it next to the host.
- **`scope`:** up to 256 characters.

`validation` in `DynamicClientRegistration` changes the numbers, or allows only one of the two methods: see the [API](/api/auth-authz).

## A policy of your own around it {#wrap}

To log or refuse sign-ins, extend `DynamicClientPolicy`, and call `super`. If you wrap it in an object instead, pass **all** arguments on:

```ts
import type { ClientRedirectPolicy } from "@aooth/auth/authz";

export const logged: ClientRedirectPolicy = {
  async resolveClient(args) {
    const client = await connectorPolicy.resolveClient(args);
    console.log("sign-in for", client.clientName, client.redirectUri);
    return client;
  },
  authenticateClient: (args) => connectorPolicy.authenticateClient(args), // all of args
  hasClient: (clientId) => connectorPolicy.hasClient(clientId),
};
```

::: warning Do not pick single fields out of `args`
`args.codeRedeemed` tells the policy that a user has signed in with this app. If it gets lost, the app counts as unused, and `unusedClientTtlMs` deletes connectors that are in use.
:::

Refuse an app with an `AuthorizeError` from `@aooth/auth/authz`. In `authenticateClient`, any other error is a `500`, and the connector tries again later.

## Next steps

- [Discovery Documents](./authz-discovery)
- [Tools for AI Assistants](./mcp-tools)
- [Limit What a Connector May Do](./authz-connector-access)
- [Stores and Refresh Tokens](./authz-tokens)
