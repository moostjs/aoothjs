---
description: Every export of @aooth/auth/authz - client policies, registration, the signer of identity tokens, the stores, discovery documents and errors.
---

# @aooth/auth/authz

The parts of an authorization server: other apps let their users sign in through yours. The guides start at [Be the Sign-In for Other Apps](/moost/authorization-server). The routes for Moost are in [`AuthorizeController`](./auth-moost#authorization-server), and these classes work without Moost too.

The database stores are in `@aooth/auth/atscript-db`, [further down](#stores-for-a-database). Times are in milliseconds, unless a name ends with `Sec`.

## Who may sign in {#policies}

A policy decides which app may ask, where the user is sent back to, and what the app gets.

| Class                    | For                                                            | `client_id`    | Guide                                                      |
| ------------------------ | -------------------------------------------------------------- | -------------- | ---------------------------------------------------------- |
| `LoopbackClientPolicy`   | programs on the computer of the user                           | none           | [Sign In from a CLI](/moost/authz-cli)                     |
| `RegisteredClientPolicy` | your own services, listed in code                              | in your list   | [Sign In to Your Other Services](/moost/authz-service-sso) |
| `DynamicClientPolicy`    | apps that register themselves, such as MCP connectors          | from the store | [MCP Connectors](/moost/authz-connectors)                  |
| `DocumentClientPolicy`   | apps whose `client_id` is the address of a document about them | that address   | [MCP Connectors](/moost/authz-connectors#documents)        |
| `CompositeClientPolicy`  | several of them together                                       |                |                                                            |

::: warning Scopes limit nothing by themselves
The options `scopes` and `allowedScopes` decide which scopes are granted. The token still has all rights of its user, until [your routes check the scope](/moost/authz-connector-access).
:::

### `LoopbackClientPolicy` {#loopbackclientpolicy}

```ts
new LoopbackClientPolicy(opts?: LoopbackClientPolicyOptions);
interface LoopbackClientPolicyOptions {
  tokenPolicy?: TokenPolicy;
}
```

Accepts every port of `127.0.0.1`, `[::1]` and `localhost`, and no other address. Default for `tokenPolicy`: `{ kind: "cli-session", ttl: 30 days }`, a token with all rights of the user.

### `RegisteredClientPolicy` {#registeredclientpolicy}

```ts
new RegisteredClientPolicy(opts: RegisteredClientPolicyOptions);
interface RegisteredClientPolicyOptions {
  clients: RegisteredClient[];
}
```

| Field of `RegisteredClient` | Default                                                               |
| --------------------------- | --------------------------------------------------------------------- |
| `clientId`                  | required                                                              |
| `clientName`                | the `clientId`. Shown to the user                                     |
| `redirectUris`              | none. Addresses that must be equal                                    |
| `redirectPrefixes`          | none. Beginnings of addresses. Looser, so only for a path of your own |
| `type`                      | `"public"`. `"confidential"` needs a `clientSecret`                   |
| `clientSecret`              | none. Asked for at `/token`                                           |
| `idToken`                   | `true`, when the scope has `openid`                                   |
| `accessToken`               | `false`. `true` gives a token for **your** API too                    |
| `scopes`                    | every scope that is asked for                                         |
| `tokenPolicy`               | `{}`. For the access token                                            |

A secret without `type: "confidential"`, and the other way round, throws `INVALID_CONFIG` at the start.

### `DynamicClientPolicy` {#dynamicclientpolicy}

```ts
new DynamicClientPolicy(opts: DynamicClientPolicyOptions);
```

| Option            | Default                                                                                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`           | required, a [`DynamicClientStore`](#stores)                                                                                                                                      |
| `tokenPolicy`     | `{ kind: "dynamic-session", ttl: 30 days }`, without a refresh token. Its `refresh` counts only for an app that has registered the grant type `refresh_token`, or no grant types |
| `allowedScopes`   | what the app has registered, or all if it has registered none. It writes that itself, so set your own list                                                                       |
| `requireResource` | `true`: an app that does not send [`resource`](/moost/authz-tokens#resource) is refused                                                                                          |
| `clock`           | the time of the computer                                                                                                                                                         |

It gives access tokens only, never an identity token.

### `DocumentClientPolicy` {#documentclientpolicy}

```ts
new DocumentClientPolicy(opts: DocumentClientPolicyOptions);
interface DocumentClientPolicyOptions {
  hosts: string[];
  tokenPolicy?: TokenPolicy;
  allowedScopes?: string[];
  requireResource?: boolean;
}
```

Reads who the client is from the document at its `client_id`, for the listed `hosts` only. [What it checks, and what happens when the document changes](/moost/authz-connectors#documents). `tokenPolicy`, `allowedScopes` and `requireResource` are as in `DynamicClientPolicy`, but nothing that the document says about scopes counts. A host that is no plain name throws `INVALID_CONFIG` at the start.

### `CompositeClientPolicy` {#compositeclientpolicy}

```ts
new CompositeClientPolicy(opts: CompositeClientPolicyOptions);
interface CompositeClientPolicyOptions {
  loopback: ClientRedirectPolicy;
  registered?: ClientRedirectPolicy;
  document?: ClientRedirectPolicy;
  dynamic?: ClientRedirectPolicy;
}
```

A request without a `client_id` goes to `loopback`, one that `registered` knows to `registered`, one that `document` accepts to `document`, all others to `dynamic`. At least one of the last three is needed.

### `ClientRedirectPolicy` {#clientredirectpolicy}

```ts
interface ClientRedirectPolicy {
  resolveClient(args: {
    clientId?: string;
    redirectUri: string;
    scope?: string;
  }): ResolvedClient | Promise<ResolvedClient>;
  authenticateClient?(args: AuthenticateClientArgs): void | Promise<void>;
  hasClient?(clientId: string): boolean | Promise<boolean>;
  readonly clientIdMetadataDocuments?: boolean;
}
interface AuthenticateClientArgs {
  clientId?: string;
  clientSecret?: string;
  codeRedeemed?: true;
}
```

For a policy of your own.

- `resolveClient()` must check `redirectUri`, and throw an [`AuthorizeError`](#authorizeerror) for one that is not allowed. Nothing else checks it. An address that you let through gets the code.
- For clients that describe themselves, `resolveClient()` returns `requireResource: true`. Without it, a client that sends no [`resource`](/moost/authz-tokens#resource) is let in.
- `authenticateClient()` runs at `/token`. Check the secret, and throw `invalid_client`. `codeRedeemed: true` says that a user has just agreed to this client. For a refresh it is missing. A policy around another one must pass all arguments on, or [clients in use are deleted](#dynamicclientregistration).
- `hasClient()` is needed in the place `document`, and in the place `registered` when there is a `document` or `dynamic` too.
- `clientIdMetadataDocuments` is `true` for a policy that takes the address of a document as `client_id`. The discovery documents of `AuthorizeController` then say so. A policy around another one passes it on.

### `ResolvedClient` {#resolvedclient}

```ts
interface ResolvedClient {
  redirectUri: string;
  tokenPolicy: TokenPolicy;
  clientId?: string;
  clientName?: string; // shown to the user, as text
  scope?: string; // what is granted
  idToken?: boolean;
  accessToken?: boolean; // missing means yes
  audience?: string; // `aud` of the identity token
  requireResource?: boolean; // refuse a sign-in without `resource`
}
```

### `TokenPolicy` {#tokenpolicy}

```ts
interface TokenPolicy {
  kind?: string;
  ttl?: number;
  payload?: Record<string, unknown>;
  refresh?: { ttl?: number; graceMs?: number };
  client?: { name?: string; host: string };
  issuer?: string;
  reservation?: string;
}
```

What the app gets. It is fixed when the user agrees.

| Field         | Default                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`        | `"oauth-client"`. The [kind](/auth/api-tokens#kinds-of-tokens) of the token                                                                                                                 |
| `ttl`         | `accessTtl` of `AuthCredential`                                                                                                                                                             |
| `payload`     | none. [Fields of your own](/auth/credentials#keep-your-own-fields) in the token, for example to [take rights away](/arbac/attenuation). Must be JSON                                        |
| `refresh`     | none: no refresh token. `{}` gives one for 30 days (`DEFAULT_AUTHZ_REFRESH_TTL_MS`). `graceMs` as in [`RefreshConfig`](./auth#refreshconfig). Ignored for an app without a `client_id`      |
| `client`      | Leave it out: `/authorize` writes it, from the `clientName` and the `redirectUri` of the [policy](#clientredirectpolicy)                                                                    |
| `issuer`      | Leave it out: `/authorize` writes it, for [`iss`](/moost/authz-discovery#iss) in the answer to the app                                                                                      |
| `reservation` | Leave it out: written with the code, a handle of [`auth.reserveSession()`](./auth#authcredential-tpayload-extends-object-object). It makes the code void when the user signs out everywhere |

## Registration {#registration}

### `DynamicClientRegistration` {#dynamicclientregistration}

```ts
class DynamicClientRegistration {
  constructor(opts: DynamicClientRegistrationOptions);
  register(body: unknown): Promise<RegisteredDynamicClient>;
}
```

Takes the body of a registration ([RFC 7591](https://www.rfc-editor.org/rfc/rfc7591)), leaves out what [cannot be registered](/moost/authz-connectors#registration), and throws a [`ClientRegistrationError`](#clientregistrationerror) for a wrong one.

| Option              | Default                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `store`             | required                                                                                           |
| `maxClients`        | `1000`. When it is full, new ones are refused, nothing is deleted                                  |
| `unusedClientTtlMs` | off. Deletes, at the next registration, clients that are older and that no user has ever agreed to |
| `guard`             | none. `({ metadata }) => …` runs before saving. Throw a `ClientRegistrationError` to refuse        |
| `validation`        | the limits below                                                                                   |
| `clock`             | the time of the computer                                                                           |

`RegisteredDynamicClient` is a [`DynamicClient`](#dynamicclient), with `clientSecret` and `clientSecretExpiresAt: 0` when it asked for a secret. This is the only time that you see the secret: the store has a hash.

### `validateClientRegistration` {#validateclientregistration}

```ts
function validateClientRegistration(
  body: unknown,
  opts?: ClientRegistrationValidationOptions,
): NewDynamicClient;
```

| Option                            | Default                                                       |
| --------------------------------- | ------------------------------------------------------------- |
| `maxRedirectUris`                 | `5`                                                           |
| `maxRedirectUriLength`            | `512`                                                         |
| `maxClientNameLength`             | `128`                                                         |
| `maxScopeLength`                  | `256`                                                         |
| `allowedScopes`                   | all. Others are left out without an error                     |
| `allowedTokenEndpointAuthMethods` | both, `"none"` and `"client_secret_post"`. Others are refused |

### `DynamicClient`, `NewDynamicClient`, `DynamicClientAuthMethod` {#dynamicclient}

```ts
interface DynamicClient {
  clientId: string;
  clientName?: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: DynamicClientAuthMethod; // "none" | "client_secret_post"
  clientSecretHash?: string;
  grantTypes: string[];
  responseTypes: string[];
  scope?: string;
  createdAt: number;
  lastUsedAt?: number; // missing until a user has agreed
}
```

`NewDynamicClient` is the same without `clientId`, `createdAt` and `lastUsedAt`.

### Secrets of clients {#client-secrets}

```ts
function mintClientSecret(): string;
function hashClientSecret(secret: string): string; // SHA-256
function verifyClientSecret(secret: string, hash: string): boolean;
```

For a store or policy of your own. The hash is enough only for secrets that `mintClientSecret()` has made.

## Identity tokens {#identity-tokens}

### `IdTokenSigner` {#idtokensigner}

```ts
class IdTokenSigner {
  constructor(opts: IdTokenSignerOptions);
  readonly issuer: string; // without a slash at the end
  readonly alg: IdTokenAlg;
  readonly kid: string;
  sign(claims: IdTokenClaims): Promise<string>;
  jwks(): Promise<{ keys: JWK[] }>;
}
```

| Option       | Default                                |
| ------------ | -------------------------------------- |
| `issuer`     | required, `{your address}/auth`        |
| `kid`        | required. A name for the key           |
| `privateKey` | required, PKCS#8 as PEM                |
| `publicKey`  | required, SPKI as PEM                  |
| `alg`        | `"RS256"`, or `"ES256"` (`IdTokenAlg`) |
| `ttlSec`     | `300`                                  |
| `clock`      | the time of the computer               |

```ts
interface IdTokenClaims {
  sub: string; // the id of the user
  aud: string; // the client_id
  nonce?: string;
  ttlSec?: number;
  extra?: Record<string, unknown>; // name, email and so on, as JSON
}
```

### `OidcClaimsResolver`, `NoopOidcClaimsResolver` {#oidcclaimsresolver}

```ts
abstract class OidcClaimsResolver {
  abstract resolveClaims(
    userId: string,
    scope: string | undefined,
  ): Record<string, unknown> | Promise<Record<string, unknown>>;
}
function scopeGrants(scope: string | undefined, claim: string): boolean;
```

[Your class](/moost/authz-service-sso) that adds the name and the email address of a user. Give only what the scope asks for: `scopeGrants(scope, "email")`. `NoopOidcClaimsResolver`, the default, adds nothing.

## Stores {#stores}

```ts
abstract class PendingAuthorizationStore {
  abstract create(rec: NewPendingAuthorization): Promise<{ handle: string; expiresAt: number }>;
  abstract get(handle: string): Promise<PendingAuthorization | null>;
  abstract delete(handle: string): Promise<boolean>;
}
abstract class AuthCodeStore {
  abstract mint(rec: NewAuthCode): Promise<{ code: string }>;
  abstract consume(code: string): Promise<AuthCode | null>;
}
abstract class DynamicClientStore {
  abstract create(rec: NewDynamicClient): Promise<DynamicClient>;
  abstract get(clientId: string): Promise<DynamicClient | null>;
  abstract delete(clientId: string): Promise<boolean>;
  abstract count(): Promise<number>;
  abstract touch(clientId: string, at: number): Promise<void>; // sets lastUsedAt
  abstract deleteUnusedBefore(cutoff: number): Promise<number>; // only without lastUsedAt
}
```

| Store                       | Keeps                                    | How long                              |
| --------------------------- | ---------------------------------------- | ------------------------------------- |
| `PendingAuthorizationStore` | requests that wait for the user          | 15 minutes (`DEFAULT_PENDING_TTL_MS`) |
| `AuthCodeStore`             | codes that the app exchanges for a token | 60 seconds, once                      |
| `DynamicClientStore`        | registered clients                       | until you delete them                 |

If you write your own: `consume()` must give a code to one of several callers, in one step, and return the whole `tokenPolicy` that `mint()` got. Without its `reservation`, no app gets a token. `get()` must return every field that `create()` got, `binding` too. Without it, no user can agree any more.

### In memory {#in-memory}

```ts
new PendingAuthorizationStoreMemory(opts?: { clock?: Clock; ttlMs?: number });
new AuthCodeStoreMemory(opts?: { clock?: Clock; ttlMs?: number });
new DynamicClientStoreMemory(opts?: { clock?: Clock });
```

One process, empty after a restart. For tests. The types of the options are `PendingAuthorizationStoreMemoryOptions`, `AuthCodeStoreMemoryOptions` and `DynamicClientStoreMemoryOptions`.

### In a database {#stores-for-a-database}

From `@aooth/auth/atscript-db`:

```ts
new PendingAuthorizationStoreAtscriptDb(opts: {
  table: PendingAuthorizationTable;
  clock?: Clock;
  ttlMs?: number;
});
new AuthCodeStoreAtscriptDb(opts: { table: AuthCodeTable; clock?: Clock; ttlMs?: number });
new DynamicClientStoreAtscriptDb(opts: { table: DynamicClientTable; clock?: Clock });
```

| Model, from `@aooth/auth/atscript-db/…`                | Table                          |
| ------------------------------------------------------ | ------------------------------ |
| `AoothPendingAuthorization`, `…/pending-authorization` | `aooth_pending_authorizations` |
| `AoothAuthCode`, `…/auth-code`                         | `aooth_auth_codes`             |
| `AoothDynamicClient`, `…/dynamic-client`               | `aooth_dynamic_clients`        |

- `table` is `db.getTable(…)` with the model. Pass the models [with all others](/guide/atscript-db#create-the-table-and-the-user-service) to `syncSchema()`.
- The first two stores delete expired rows by themselves, while they write.
- `PendingAuthorizationRow`, `AuthCodeRow` and `DynamicClientRow` are the types of the rows, and the `…Table` types the part of a table that a store needs. The `…StoreAtscriptDbOptions` are the options above.

### Records {#records}

```ts
interface NewPendingAuthorization {
  redirectUri: string;
  codeChallenge: string; // PKCE, S256
  tokenPolicy: TokenPolicy;
  binding: string; // the secret in the cookie of the browser
  clientId?: string;
  clientName?: string;
  clientState?: string; // `state` of the app, sent back to it
  resource?: string;
  scope?: string;
  nonce?: string;
  idToken?: boolean;
  accessToken?: boolean;
  audience?: string;
}
interface NewAuthCode {
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  tokenPolicy: TokenPolicy;
  clientId?: string;
  resource?: string;
  scope?: string;
  nonce?: string;
  idToken?: boolean;
  accessToken?: boolean;
  audience?: string;
}
```

`PendingAuthorization` adds `handle`, `createdAt` and `expiresAt`. `AuthCode` adds `code` and `expiresAt`.

## Discovery {#discovery}

```ts
function buildAuthorizationServerMetadata(
  opts: BuildAuthorizationServerMetadataOptions,
): AuthorizationServerMetadata;
function buildProtectedResourceMetadata(
  opts: BuildProtectedResourceMetadataOptions,
): ProtectedResourceMetadata;
function buildWwwAuthenticateBearerChallenge(opts?: WwwAuthenticateBearerChallengeOptions): string;
function canonicalizeIssuer(issuer: string): string; // without a slash at the end
```

The documents that tell an app [where to sign in](/moost/authz-discovery), as objects to send as JSON, and the text of the header `WWW-Authenticate` for a `401`.

| Function                              | Required                           | Optional                                                                                                                                                                                                   |
| ------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildAuthorizationServerMetadata`    | `issuer`                           | `authorizationEndpoint` (`{issuer}/authorize`), `tokenEndpoint` (`{issuer}/token`), `registrationEndpoint`, `jwksUri`, `scopesSupported`, `tokenEndpointAuthMethodsSupported`, `clientIdMetadataDocuments` |
| `buildProtectedResourceMetadata`      | `resource`, `authorizationServers` | `scopesSupported`, `bearerMethodsSupported` (`["header"]`), `resourceName`                                                                                                                                 |
| `buildWwwAuthenticateBearerChallenge` | nothing                            | `resourceMetadataUrl`, `error`, `errorDescription`, `scope`, `realm`                                                                                                                                       |

The document of `buildAuthorizationServerMetadata` promises `iss` in the answers of `/authorize`. `AuthorizeController` sends it. A `/authorize` of your own has to do the same, with the same `issuer`.

Values in the header are cleaned: control characters are removed and quotes escaped.

## Helpers

```ts
function isLoopbackRedirectUri(uri: string): boolean;
function tokenPolicyToIssueOptions(
  policy: TokenPolicy,
  clientId: string | undefined,
  scope?: string,
): IssueOptions;
function isResourceBelow(resource: unknown, addresses: readonly string[]): boolean;
```

`tokenPolicyToIssueOptions()` turns a policy into the options of [`auth.issue()`](./auth#issueoptions-tpayload), for a `/token` route of your own. It writes the client into the token as `metadata.authzClientId`, `authzClientName` and `authzClientHost`, and the granted scope. Pass `sessionId: await auth.reservedSession(policy.reservation)` too, and refuse the code when that is `undefined`, before and after `issue()`: then the user has signed out everywhere meanwhile. To end the tokens of a code that is used twice, call [`auth.linkReservation()`](./auth#authcredential-tpayload-extends-object-object) when you make the code, with a hash of the code and its `code_challenge`. Your `/token` route gets the same hash from the verifier. In a refresh, compare the client in the `guard` of [`auth.refresh()`](./auth#authcredential-tpayload-extends-object-object), or one app can use the refresh token of another.

`isResourceBelow()` tells whether the parameter `resource` names [one of your servers](/moost/authz-tokens#resource): one of `addresses`, or an address below it. In a route of your own, refuse any other with `invalid_target`. Else a foreign server can get tokens of your app.

## Errors

### `AuthorizeError` {#authorizeerror}

```ts
class AuthorizeError extends Error {
  constructor(code: AuthorizeErrorCode, message: string);
  readonly code: AuthorizeErrorCode;
}
```

| `AuthorizeErrorCode`        | When                                                                              |
| --------------------------- | --------------------------------------------------------------------------------- |
| `invalid_request`           | a parameter is missing or wrong                                                   |
| `unsupported_response_type` | `response_type` is not `code`                                                     |
| `invalid_redirect`          | the address to go back to is not allowed                                          |
| `invalid_client`            | the client is unknown, or its secret is wrong                                     |
| `unauthorized_client`       | the client may not do this                                                        |
| `invalid_grant`             | the code or refresh token is unknown, used, expired, or belongs to another client |
| `invalid_target`            | `resource` is not yours, missing, differs from the first request, or came twice   |
| `access_denied`             | the user has refused                                                              |
| `server_error`              | something else failed                                                             |

[`@aooth/login-client`](./login-client#authorizeerror) has another class of the same name.

### `ClientRegistrationError` {#clientregistrationerror}

```ts
class ClientRegistrationError extends Error {
  constructor(code: ClientRegistrationErrorCode, message: string);
  readonly code: ClientRegistrationErrorCode; // "invalid_redirect_uri" | "invalid_client_metadata"
}
```

The app gets the `message`.
