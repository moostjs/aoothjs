# Your app signs in other apps

Your app as an OAuth 2.0 / OpenID Connect server: `GET /auth/authorize` → your login page → consent → code (60 s, once) → `POST /auth/token`. PKCE with `S256` is required for every app. Classes: `@aooth/auth/authz`; routes: `AuthorizeController` of `@aooth/auth-moost`.

| Who                                                      | Policy                   | `client_id`               | Gets                                                     |
| -------------------------------------------------------- | ------------------------ | ------------------------- | -------------------------------------------------------- |
| a command line tool ([login-client.md](login-client.md)) | `LoopbackClientPolicy`   | none                      | access token, 30 d, kind `cli-session`, no refresh token |
| your other services                                      | `RegisteredClientPolicy` | in your code              | ID token; access token only with `accessToken: true`     |
| MCP connectors that do not register                      | `DocumentClientPolicy`   | the address of a document | the same                                                 |
| MCP connectors                                           | `DynamicClientPolicy`    | registers itself          | access token, refresh token if you turn it on            |

**A scope limits nothing.** The library shows it and stores it; the token can do all that its user can do, until [you check it](#limit-the-tokens). Only changing the password, managing the second factor and connecting provider accounts are refused.

## Common set-up

1. **A metadata column with a field `scope`** in the table of the sessions ([auth-stores.md](auth-stores.md)). Without the column `/auth/token` is a `500`; without the field the scope is lost. Redis, memory and JWT need nothing.
2. Services and controller:

```ts
// src/authz.ts, called in main.ts before app.init()
import {
  AuthCodeStoreAtscriptDb,
  PendingAuthorizationStoreAtscriptDb,
} from "@aooth/auth/atscript-db";
import { AoothAuthCode } from "@aooth/auth/atscript-db/auth-code.as";
import { AoothPendingAuthorization } from "@aooth/auth/atscript-db/pending-authorization.as";
import {
  AUTH_CODE_STORE_TOKEN,
  CLIENT_REDIRECT_POLICY_TOKEN,
  PENDING_AUTHORIZATION_STORE_TOKEN,
} from "@aooth/auth-moost";
import { createProvideRegistry, type Moost } from "moost";
import { connectorPolicy, ShopAuthorizeController } from "./connectors";
import { db } from "./db";

const pending = new PendingAuthorizationStoreAtscriptDb({
  table: db.getTable(AoothPendingAuthorization),
});
const codes = new AuthCodeStoreAtscriptDb({ table: db.getTable(AoothAuthCode) });

export function addSignInForApps(app: Moost) {
  app.setProvideRegistry(
    createProvideRegistry(
      [CLIENT_REDIRECT_POLICY_TOKEN, () => connectorPolicy],
      [PENDING_AUTHORIZATION_STORE_TOKEN, () => pending],
      [AUTH_CODE_STORE_TOKEN, () => codes],
    ),
  );
  app.registerControllers(ShopAuthorizeController); // or AuthorizeController
}
```

Add the models to the **one** list of `syncSchema()`: called with these alone it deletes your other tables. For one process: `PendingAuthorizationStoreMemory`, `AuthCodeStoreMemory` from `@aooth/auth/authz`. A store of your own returns the whole `tokenPolicy` from `consume()`: without `tokenPolicy.reservation`, `/auth/token` is a `500`.

Then:

- The login page passes `?authz=…` on as `input: { authz }`, **without** `persistToken` ([forms.md](forms.md#the-page)). It must be on the same origin as `/auth/authorize` (cookie `aooth_authz`). Not at `/login`: override `loginPath()`.
- `GET /auth/authorize` has no rate limit: add a rule for all routes ([rate-limit.md](rate-limit.md)).

In a subclass of `AuthorizeController` override the getters; **write no constructor**: one that does not pass `users` on loses the check of the account.

Several cases: `new CompositeClientPolicy({ loopback, registered?, document?, dynamic? })`. `loopback` lets any program on the computer of a user ask. No command line tool? Pass `registered` there too, or use the dynamic policy alone.

## MCP connectors

```ts
// src/connectors.ts
import { DynamicClientStoreAtscriptDb } from "@aooth/auth/atscript-db";
import { AoothDynamicClient } from "@aooth/auth/atscript-db/dynamic-client.as";
import {
  ClientRegistrationError,
  DynamicClientPolicy,
  DynamicClientRegistration,
} from "@aooth/auth/authz";
import { AuthorizeController } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import { db } from "./db";

export const ORIGIN = process.env.PUBLIC_ORIGIN ?? "http://localhost:3000"; // never from the request
export const SCOPES = ["orders:read", "orders:write"];
const DAY = 24 * 60 * 60_000;

export const clients = new DynamicClientStoreAtscriptDb({ table: db.getTable(AoothDynamicClient) });

export const connectorPolicy = new DynamicClientPolicy({
  store: clients,
  allowedScopes: SCOPES, // always: without it the app writes any text on the consent screen
  tokenPolicy: { kind: "mcp-session", ttl: 60 * 60_000, refresh: { ttl: 60 * DAY } },
});

const accepted = new Set(["assistant.example"]);
const registration = new DynamicClientRegistration({
  store: clients,
  unusedClientTtlMs: DAY, // else a script fills the table for good
  guard({ metadata }) {
    if (metadata.redirectUris.some((uri) => !accepted.has(new URL(uri).host))) {
      throw new ClientRegistrationError("invalid_redirect_uri", "This app may not connect");
    }
  },
});

@Inherit()
@Controller("auth")
export class ShopAuthorizeController extends AuthorizeController {
  protected override getIssuer() {
    return `${ORIGIN}/auth`; // the same text in all documents: apps compare it with `iss` in the answer
  }
  protected override getDynamicClientRegistration() {
    return registration;
  }
  protected override scopesSupported() {
    return SCOPES;
  }
}
```

- **`resource` must be yours** (the MCP server that the connector wants a token for): the origin of `getIssuer()` with any path, else `invalid_target`. MCP server on another origin: `protected override ownResources() { return [...super.ownResources(), "https://api.shop.example"]; }`; each address covers all below it. Without this check a stranger's MCP server gets tokens of your app. A connector without `resource` is refused too (`invalid_target`; the log says so): it reads the address from your `oauth-protected-resource` document, so publish that. `requireResource: false` in the policy (`DynamicClientPolicy`, `DocumentClientPolicy`) lets in old ones; a policy of your own sets `requireResource: true` in what `resolveClient()` returns.
- `POST /auth/register` is open to everybody. A registration alone opens nothing. `maxClients` is 1000: when it is full, new apps are refused.
- An app can register: 5 addresses of 512 characters (`https`, or loopback with any port; others are left out, and an app with none is refused), name of 128, scope of 256, methods `none` or `client_secret_post`. Its name is text of a stranger; the host is what counts. Show **all** hosts.
- Refresh tokens are opt-in: `refresh.ttl` (30 d) is a fixed end: a refresh does not move it, and no access token lives longer. The last token gets the same pair again for `graceMs` (30 s); after that a second use ends the connection. `/auth/refresh` refuses these tokens.
- A policy of your own around it passes **all** of `args` on in `authenticateClient(args)`: without `codeRedeemed` connectors in use are deleted. Refuse with `AuthorizeError`; another error is a `500`.

### Connectors that do not register

Some send the https address of a public document about themselves as `client_id` (Client ID Metadata Documents). Off until you list hosts:

```ts
const policy = new CompositeClientPolicy({
  loopback: connectorPolicy, // no command line tool; else new LoopbackClientPolicy()
  document: new DocumentClientPolicy({
    hosts: ["claude.ai"], // exact names; never a host where strangers can publish files
    allowedScopes: SCOPES,
    tokenPolicy: { kind: "mcp-session", ttl: 60 * 60_000, refresh: { ttl: 60 * DAY } },
  }),
  dynamic: connectorPolicy,
});
```

- In your own discovery document: `clientIdMetadataDocuments: policy.clientIdMetadataDocuments`. `AuthorizeController` does it by itself.
- The server fetches the document itself: listed hosts, public IP addresses, no redirect, no proxy, 3 seconds, 5 KB, kept for 5 minutes in memory. There is no option to loosen this; in development use registration.
- At most 60 fetches a minute for the unknown clients of a host: limit `/auth/authorize` to less than that for one IP address (`20/1m`), or a stranger can stop first sign-ins.
- A document that is gone or changed stops new sign-ins, never a connection. Removing the host from `hosts` also ends the refreshes.
- A refused sign-in is a plain `400 invalid request`; the reason is in the log of the server.

### Discovery

Connectors look at the root of the domain: serve these yourself, and answer a `POST /mcp` without a token with a `401` that has the header.

```ts
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  McpSignIn,
  Public,
} from "@aooth/auth-moost";
import { Get } from "@moostjs/event-http";
import { Mcp } from "@moostjs/event-mcp";
import { Controller } from "moost";
import { ORIGIN, SCOPES } from "./connectors";

const mcpServer = buildProtectedResourceMetadata({
  resource: `${ORIGIN}/mcp`,
  authorizationServers: [`${ORIGIN}/auth`],
  scopesSupported: SCOPES,
});
const signIn = buildAuthorizationServerMetadata({
  issuer: `${ORIGIN}/auth`,
  registrationEndpoint: `${ORIGIN}/auth/register`,
  scopesSupported: SCOPES,
});

@Public()
@Controller(".well-known")
export class DiscoveryController {
  @Get("oauth-protected-resource/mcp")
  @Get("oauth-protected-resource")
  mcpServer() {
    return mcpServer;
  }

  @Get("oauth-authorization-server/auth")
  @Get("oauth-authorization-server")
  signIn() {
    return signIn;
  }
}

@Controller()
export class McpController {
  @Mcp() // the route /mcp with the tools, see below
  @McpSignIn({ resourceMetadataUrl: `${ORIGIN}/.well-known/oauth-protected-resource/mcp` }) // tokens only, 401 with WWW-Authenticate
  mcp() {}
}
```

- Unknown addresses below `/.well-known/` must be a `404`, not the page of the front end.
- CORS for every site, without cookies, only for the documents, `/auth/register`, `/auth/token` and `/mcp`; never for the rest of `/auth`. Code: https://aooth.moost.org/moost/authz-discovery#cors

## Tools for assistants

`@moostjs/event-mcp` (https://moost.org/mcp/): a tool is a method with `@McpTool()`. Attach `new MoostMcp({ name, jsonSchema: buildJsonSchema, requireScope })`; the route is `McpController` above. **Install `app.applyGlobalPipes(validatorPipe())`** (`@atscript/moost-validator`): without it nothing checks the input of a tool. Without `@McpSignIn()` the `401` has no header, and no assistant finds the sign-in. `resourceMetadataUrl` may be a function (also in `requireGrantedScope()`): asked at each refusal, for an origin that is configured after the import.

```ts
import { ArbacAction, ArbacResource, useArbac } from "@aooth/arbac-moost";
import { RateLimit, UserId } from "@aooth/auth-moost";
import { McpInput, McpTool } from "@moostjs/event-mcp";
import { Controller } from "moost";
import { ChangeOrder } from "./change-order.as";
import { OrdersService } from "./orders.service";

const allowed = (resource: string, action: string) => async () =>
  (await useArbac().evaluate({ resource, action })).allowed;

@Controller()
@ArbacResource("orders")
export class OrderTools {
  constructor(private orders: OrdersService) {}

  // `visible` hides the tool from who may not call it; @ArbacAction still decides on the call
  @McpTool("change_order", { scope: "orders:write", visible: allowed("orders", "update") })
  @ArbacAction("update")
  @RateLimit("20/1h", { key: "user" }) // counts each call
  change(@McpInput() input: ChangeOrder, @UserId() userId: string) {
    return this.orders.change(input, userId);
  }
}
```

- Order: the request (limits, guard, permission of the route), `visible`, `scope`, then guard, limits and permission of the tool. Only a refusal of the request or of the `scope` has a status (`401`, `403`, `429`); in the call the assistant reads code and message.
- Under a global guard a tool takes the login of the request; the token is not checked twice. `@Public()` on a tool opens it only on a public route. On a public route the other tools still need a sign-in.
- `@AuthGuarded(options)` on a tool looks for a login of its own, for this call only (not for `visible` and `scope`). Without a guard for the request `@AuthGuarded()` closes one tool, but the assistant does not learn where to sign in.
- **A tool without `scope` is open to every connector**, with all rights of its user.
- Requests from web pages (`Origin`) get a `403`, unless the option `allowedOrigins` of `MoostMcp` names them. `"*"` allows all: only for a route with `@McpSignIn()` or `enableCookie: false`.
- `rules` of `rateLimitInterceptors()` count the request, not the call again. No `RateLimit-*` headers for a call.

Docs: https://aooth.moost.org/moost/mcp-tools

## Limit the tokens

`useAuth().getAuthContext()` has `kind` and `scope` (text, spaces between). **Decide by `kind`; never read a missing scope as "all allowed".** `""` means nothing was granted (the answer of `/auth/token` then has no `scope`).

```ts
import { requireGrantedScope, useAuth } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { useRequest } from "@wooksjs/event-http";
import { defineBeforeInterceptor, TInterceptorPriority } from "moost";
import { ORIGIN } from "./connectors";

// in applyGlobalInterceptors(), after authGuardInterceptor()
export const connectorsOnlyOnMcp = defineBeforeInterceptor(() => {
  if (useAuth().getAuthContext()?.kind !== "mcp-session") return;
  if (useRequest().url?.split("?")[0] !== "/mcp") {
    throw new HttpError(403, "This token works on /mcp only");
  }
}, TInterceptorPriority.AFTER_GUARD);

// option of MoostMcp for tools with a `scope`; in a route: requireScope("orders:write")
export const requireScope = requireGrantedScope({
  resourceMetadataUrl: `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
});
```

`requireGrantedScope()`: only the person's own session (`kind === "session"`, no scope) passes without the scope. A connector that was granted nothing (`""`), and a personal access token without `metadata: { scope: "…" }` in `issue()`, get `403 AOOTH_SCOPE_REQUIRED` with a `WWW-Authenticate` header: it names the missing scope and those the token has, so that no right gets lost. Nobody signed in: `401` with the header. Needs a guard for the request, else `500`. Each scope of a tool must be in `allowedScopes` and in `scopesSupported` of the documents, else the user agrees and it is still missing. No scope contains another.

With permissions: one role for each scope, and `getAttenuation()` in the user provider returns `{ roles: scopes, allowUnheldRoles: true }` for this `kind` ([scopes.md](scopes.md#tokens-with-fewer-rights)).

**Show and end connections:** `useAuth().listSessions({ kind: "mcp-session" })`, `revokeSession(sessionId)`, only for `kind === "session"`; `metadata.authzClientName` (text that the app chose, may be missing) and `metadata.authzClientHost` (where the code was sent: show it next to the name). There is no revocation route for apps. `clients.delete(id)` stops the refresh tokens; access tokens go on until they expire. A deactivated user gets no new tokens: call `auth.revokeAllForUser(id)` too. It, `revokeOtherSessions()` and a new password in the flows also end codes that are not redeemed yet and consents that wait: add no code for that. With JWT and encrypted tokens: on this instance only. Complete code: https://aooth.moost.org/moost/authz-connector-access#list-and-end

## Your other services

```ts
import { readFileSync } from "node:fs";
import {
  IdTokenSigner,
  OidcClaimsResolver,
  RegisteredClientPolicy,
  scopeGrants,
} from "@aooth/auth/authz";
import { AuthorizeController } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import { users } from "./db";

export const services = new RegisteredClientPolicy({
  clients: [
    {
      clientId: "billing",
      clientName: "Shop Billing",
      type: "confidential", // needed with clientSecret, else the server does not start
      clientSecret: process.env.BILLING_SECRET,
      redirectUris: ["https://billing.example/auth/oauth/shop/callback"],
      scopes: ["openid", "email", "profile"],
    },
  ],
});

const signer = new IdTokenSigner({
  issuer: "https://shop.example/auth",
  kid: "2026-01", // a new key gets a new name
  privateKey: readFileSync("keys/id-token.key", "utf8"), // PKCS#8
  publicKey: readFileSync("keys/id-token.pub", "utf8"), // SPKI
});

class ShopClaims extends OidcClaimsResolver {
  async resolveClaims(userId: string, scope: string | undefined) {
    const user = await users.getUser(userId);
    const email = user.account.verifiedEmail; // only an address that was proven
    return {
      ...(scopeGrants(scope, "profile") && { name: user.username }),
      ...(scopeGrants(scope, "email") && email && { email, email_verified: true }),
    };
  }
}
const claims = new ShopClaims();

@Inherit()
@Controller("auth")
export class ShopAuthorizeController extends AuthorizeController {
  protected override getIdTokenSigner() {
    return signer;
  }
  protected override getOidcClaimsResolver() {
    return claims;
  }
}
```

- `email_verified` for a column that users can fill in hands over accounts in the other service.
- `accessToken: true` gives the service all rights of the user in your app. `redirectPrefixes`: avoid.
- The other side: `new OidcProvider({ id: "shop", issuer: "https://shop.example/auth", clientId, clientSecret })` ([idp.md](idp.md)). It must ask for `openid`, or `/auth/token` has nothing to give (`400 invalid_request`).

## Consent

- Asked at each sign-in of an app, for 15 minutes, in the browser that started it. A second one in the same browser ends the first. Own form: `forms.authzConsent`, a copy of `AuthorizeConsentForm`; keep the host in the text: `clientHost` when it is there (the host of a document), then name `redirectHost` too.
- The user chooses the rights: own fields in `forms.authzConsent` (`extends AuthorizeConsentForm`, repeat `@wf.context.pass 'public'`) and `protected async resolveAuthzGrant(ctx, { request, input, wf }): Promise<AuthzGrant>` in the `AuthWorkflow` class. It runs after the click and returns `{ payload?, scope? }`: `payload` replaces that of the policy (e.g. `onlyRoles`, [scopes.md](scopes.md#tokens-with-fewer-rights)) on the token and all renewed ones. Check `input` against what this user may pick; refuse with `throw this.throwPublic(ctx, wf, { errors: { field: "…" } })`. Data for the form: set it on `ctx` in `override authzConsent(ctx)` before `super`, copy it to `ctx.public` in `override populatePublic(ctx)`.
- `resolveAuthzReauthPolicy()` → `{ mode: "consent-only", maxSessionAgeMs }`: no password for a live session of the person (`kind: "session"`; with JWT and `maxSessionAgeMs` never). One click is then enough at an unlocked computer: not together with command line tools. The second factor is not asked either, unless you add `requireMfa: true`, and `afterLogin()` does not run: refuse a user in `isAccountBlocked()`.

## Errors of `/auth/token`

`{ "error": "…" }`: `invalid_grant` (`400`: code or refresh token unknown, used, expired, ended, of another app; another `redirect_uri` than at `/auth/authorize`; account not active; for a code also: account locked with `lockAccount()`), `invalid_client` (`401`: wrong secret, or a `client_id` for the code of a command line tool), `invalid_request`, `unsupported_grant_type`, `invalid_target` (`resource` is not yours, missing from a connector at `/auth/authorize`, or another one than at `/auth/authorize`), `server_error` (`500`: no signer, or a store of codes without `reservation`). A code is used up at the first try; a second one with the right `code_verifier` also ends the connection it became (not with JWT and encrypted tokens). `/auth/authorize` answers `400` without a reason until the policy has accepted the app.

A token is not limited to the server in `resource`: it works on all that share the sessions. Check `kind` and scope.

Docs: https://aooth.moost.org/moost/authorization-server · https://aooth.moost.org/moost/authz-connectors · https://aooth.moost.org/moost/authz-tokens · https://aooth.moost.org/api/auth-authz
