---
description: Every export of @aooth/auth-moost - the guard, useAuth and decorators, all controllers with their routes, rate limits, the trigger of the flows, provider sign-in, the authorization server, messages and forms.
---

# @aooth/auth-moost

Sign-in for a Moost app: the guard, the routes, the limits and the flows. The guides start at [Moost](/moost/). The class of the flows has [a page of its own](./auth-workflow).

| Import from                         | What is in it                                  |
| ----------------------------------- | ---------------------------------------------- |
| `@aooth/auth-moost`                 | everything on this page but the forms          |
| `@aooth/auth-moost/atscript`        | [the forms](#forms) as classes, for TypeScript |
| `@aooth/auth-moost/atscript/models` | the same forms, for your `.as` files           |

The package is ESM only. It also exports some types and functions of [`@aooth/auth`](./auth) that you need next to it: [the list](#re-exports) is at the end.

## The guard {#guard}

### `authGuardInterceptor(opts?)` {#authguardinterceptor}

```ts
app.applyGlobalInterceptors(authGuardInterceptor(opts));
```

Finds the user of each HTTP request, and of each call of a [tool for AI assistants](/moost/mcp-tools#guard), from the header `Authorization` or the cookie. On a protected route it answers `401` without a valid token. On a [`@Public()`](#public) route it lets everybody in, and still knows who is signed in. It never refreshes a session. For other events it does nothing. Guide: [Require a Signed-In User](/moost/auth-guard).

`opts` are the [`AuthOptions`](/moost/config#authoptions), with their defaults in the guide:

```ts
interface AuthOptions {
  cookie?: Partial<ResolvedAuthCookieConfig>;
  refreshCookie?: Partial<ResolvedAuthCookieConfig>;
  enableCookie?: boolean;
  enableBearer?: boolean;
  exposeTokensInBody?: boolean;
  hostCookies?: boolean | { acceptOldUntil: string | Date };
}
interface ResolvedAuthCookieConfig {
  name: string;
  secure: boolean;
  sameSite: "lax" | "strict" | "none";
  httpOnly: boolean;
  path: string;
  domain?: string;
  persistent: boolean;
}
```

`ResolvedAuthOptions` has the same fields, all filled in. With [`hostCookies`](/moost/cookies#host-cookies), its `cookie` and `refreshCookie` are the ones with the prefix, and its `hostCookies` holds both as configured.

### `useAuth()` {#useauth}

The user and the session of the request. The type of the result is `AuthBindings`.

| Member                       | What it gives                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `getUserId()`                | the id. Throws a `401` when nobody is signed in                                                                           |
| `isAuthenticated()`          | `boolean`                                                                                                                 |
| `getAuthContext<TPayload>()` | the [`AuthContext`](./auth): user, session, kind of the token, scope and your own fields. `null` when nobody is signed in |
| `getSessionId()`             | the id of this session, or `undefined`                                                                                    |
| `listSessions(opts?)`        | the sessions of this user. `opts.kind` is a kind, a list or `"*"`, `opts.enrich` adds fields to each                      |
| `revokeSession(sessionId)`   | ends one session of this user                                                                                             |
| `revokeOtherSessions()`      | ends all but this one, and returns how many. Throws a `401` when the token has no session                                 |

For a [sign-in route of your own](/moost/cookies):

| Member                                     | What it does                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `writeCookies(issue)`                      | sets both cookies from the result of `auth.issue()`                                                                                                   |
| `clearCookies()`                           | deletes both                                                                                                                                          |
| `buildLoginResponse(userId, issue, opts?)` | the body of the answer, an [`AuthLoginResponse`](#dtos). It has the tokens only with `exposeTokensInBody`, or with `opts.exposeTokens: true`          |
| `buildFinishedCookies(issue)`              | the cookies in the form that the end of a flow takes. `undefined` when cookies are off                                                                |
| `cookieAttrs(extra?)`                      | the attributes of the access cookie, for [a cookie of your own](https://wooks.moost.org/webapp/cookies#set). With `hostCookies` they have no `domain` |
| `cookieName(name)`                         | `name`, with the prefix `__Host-` when [`hostCookies`](/moost/cookies#host-cookies) is on. For a cookie of a sign-in, such as `OAUTH_CSRF_COOKIE`     |
| `extractToken()`                           | the token of the request, as it was sent                                                                                                              |
| `options`                                  | the options of the guard, with all defaults                                                                                                           |

Without the guard, the members for sessions, cookies and options throw a `500`. Only `cookieName()` then returns the name as it is.

## Decorators {#decorators}

| Decorator              | On            | Effect                                                                                          |
| ---------------------- | ------------- | ----------------------------------------------------------------------------------------------- |
| `@Public()`            | class, method | [see below](#public)                                                                            |
| `@UserId()`            | parameter     | the id of the user. A `401` when nobody is signed in                                            |
| `@AuthGuarded(opts?)`  | class, method | installs the guard here with options of its own. What you leave out comes from the global guard |
| `@RateLimit(...rules)` | class, method | the [limits](#ratelimit) of a route                                                             |
| `@RateLimited(opts?)`  | class, method | enforces them here, for an app without the global interceptors                                  |
| `@WfTrigger(opts?)`    | method        | a route that [starts and continues flows](#wftrigger)                                           |

### `@Public()` {#public}

Opens a route or a whole controller. It switches off the sign-in, and also the permission check of [`@aooth/arbac-moost`](./arbac-moost#arbacauthorizeinterceptor). The ready routes of tables with permissions go on asking the roles.

### `getAuthMate()` {#getauthmate}

Reads what `@Public()` has set: `getAuthMate().read(ReportsController, "monthly")?.authPublic`. The type of the field is `TAuthMeta`.

## Routes {#rest-endpoints}

Register the controllers that you need. All paths begin with `/auth`, unless you [mount them elsewhere](/moost/extend-routes).

| Route                                              | Controller            | Open to                               |
| -------------------------------------------------- | --------------------- | ------------------------------------- |
| `POST /auth/trigger`                               | `AuthController`      | everybody                             |
| `POST /auth/change-password`                       | `AuthController`      | `auth.change-password`, action `self` |
| `POST /auth/add-mfa`                               | `AuthController`      | `auth.add-mfa`, action `self`         |
| `POST /auth/logout`                                | `AuthController`      | whoever has a token                   |
| `POST /auth/refresh`                               | `AuthController`      | whoever has a refresh token           |
| `GET /auth/status`                                 | `AuthController`      | a signed-in user                      |
| `GET /auth/invite/post-redemption?uid=`            | `AuthController`      | everybody                             |
| `GET /auth/sessions`                               | `SessionsController`  | `auth.sessions`, action `read`        |
| `GET /auth/sessions/of/:userId`                    | `SessionsController`  | `auth.sessions`, action `readAny`     |
| `DELETE /auth/sessions/:sessionId`                 | `SessionsController`  | `auth.sessions`, action `revoke`      |
| `DELETE /auth/sessions?others=true`                | `SessionsController`  | `auth.sessions`, action `revoke`      |
| `GET /auth/oauth/start?domain=`                    | `OAuthController`     | everybody                             |
| `GET /auth/oauth/identities`                       | `OAuthController`     | a signed-in user                      |
| `GET /auth/oauth/:provider/link`                   | `OAuthController`     | a signed-in person                    |
| `POST /auth/oauth/:provider/callback`              | `OAuthController`     | everybody                             |
| `DELETE /auth/oauth/:provider/:subject`            | `OAuthController`     | a signed-in person                    |
| `GET /auth/authorize`                              | `AuthorizeController` | everybody                             |
| `POST /auth/token`                                 | `AuthorizeController` | an app with a code or refresh token   |
| `POST /auth/register`                              | `AuthorizeController` | everybody, if you switch it on        |
| `GET /auth/jwks`                                   | `AuthorizeController` | everybody                             |
| `GET /auth/.well-known/openid-configuration`       | `AuthorizeController` | everybody                             |
| `GET /auth/.well-known/oauth-authorization-server` | `AuthorizeController` | everybody                             |

Names such as `auth.sessions` are [permissions](/moost/arbac-authorize#bundled-routes). In an app without permissions the signed-in user may use these routes for the own account, and nobody may use `readAny`. "A signed-in person" means that a [token of a script or another app](/auth/api-tokens#kinds-of-tokens) gets a `403`.

### `AuthController` {#authcontroller}

```ts
new AuthController(auth: AuthCredential, users?: UserService);
```

Guide: [Sign-Out, Refresh and Status](/moost/controllers). With `users`, a refresh is refused for an account that is inactive or gone. In a subclass with a constructor of its own, pass it on.

| Method                                                        | Override it to                                                                                                                     |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `triggerWf()`, `changePassword()`, `addMfa()`                 | allow [other flows](/moost/trigger) on these routes                                                                                |
| `invitePostRedemptionEnabled()`                               | return `false`: the route answers `404`                                                                                            |
| `resolveInvitePostRedemption()`                               | name other pages: `{ loginUrl, alreadyAcceptedRedirectUrl, messages? }`. Default: `loginUrl` and `messages` of your `AuthWorkflow` |
| `logout()`, `refresh()`, `status()`, `invitePostRedemption()` | [change the route](/moost/extend-routes)                                                                                           |

### `SessionsController` {#sessionscontroller}

```ts
new SessionsController(auth: AuthCredential, enricher: SessionEnricherProvider);
```

Guide: [Active Sessions Page](/moost/sessions). The routes are the methods `listSessions()`, `listSessionsOf()`, `revokeSession()` and `revokeOthers()`. The two lists take `?kind=`, one kind, several with commas, or `*`. Override `resolveReadAnyPermission(userId)` to say who may see the sessions of others. By default that is the permission `readAny`, and nobody in an app without permissions.

`SessionEnricherProvider` has one method, `enrich(session)`, which adds [names for device and place](/moost/sessions#device-names). Replace the class in the replace registry.

### `OAuthController` {#oauthcontroller}

Connects provider accounts, starts the sign-in of a company, and takes the `POST` of Apple. Guides: [Connect Provider Accounts](/moost/oauth-linking), [Find the right provider](/moost/company-sign-in#find). The routes are the methods `identities()`, `link()`, `start()`, `formPostCallback()` and `unlink()`. `begin(provider, redirect, userId, authz?)` sends the browser to the provider; `userId` is `undefined` for a sign-in. The list consists of `ConnectedAccount`:

```ts
interface ConnectedAccount {
  provider: string;
  subject: string;
  linkedAt: number;
  lastLoginAt?: number;
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  avatarUrl?: string;
}
```

`GET /auth/oauth/start` takes `domain`, `redirect` and `authz`. It answers with a `302` to the provider that has the domain in its [`emailDomains`](./idp#provideraccountpolicy), else to `/login?error=oauth`. Somebody who is signed in goes to `redirect` instead, unless there is an `authz`.

Override `defaultRedirect()` for the page afterwards, `"/"` by default, and `loginPath()` for the sign-in page, `"/login"`.

### Types of the answers {#dtos}

| Type                                | Fields                                                                                                                                             |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AuthLoginResponse`                 | `userId`, `accessExpiresAt`, `refreshExpiresAt?`, and with [tokens in the body](/moost/cookies#tokens-in-the-body) `accessToken?`, `refreshToken?` |
| `AuthRefreshBody`, `AuthLogoutBody` | `refreshToken?`. Without it the cookie counts                                                                                                      |
| `AuthOkResponse`                    | `ok: true`                                                                                                                                         |

## Rate limits {#rate-limits}

### `rateLimitInterceptors(opts?)` {#ratelimitinterceptors}

```ts
app.applyGlobalInterceptors(...rateLimitInterceptors(opts), authGuardInterceptor());
```

Returns two interceptors, one before the guard and one after it. The options are `RateLimitInterceptorOptions`: `limiter`, `rules`, `id`, `key`, `policies`, `message` and `headers`, [with defaults](/moost/rate-limit#options) in the guide. `trustProxy` is deprecated: set it [on the HTTP app](/moost/client-ip#trust).

### `@RateLimit(...rules, opts?)` {#ratelimit}

```ts
@RateLimit("10/1m", "100/1h", { key: "user", message: "Try again in {{delta}}", id: "report" })
```

A rule (`RateLimitRuleInput`) is a text `"<limit>/<window>"` or an object `{ limit, window, message? }`. `@RateLimit(false)` takes a route out of the rules for all routes. Guide: [Rate Limits](/moost/rate-limit).

| Field of `RateLimitDecoratorOptions` | Default                             | Meaning                                                                                                                                        |
| ------------------------------------ | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `key` (`RateLimitKeyStrategy`)       | the one of the interceptors, `"ip"` | what is counted: `"ip"`, `"user"`, `"auto"`, `"session"`, `"refresh-token"`, a name of your own, or a function. [Keys](/moost/rate-limit-keys) |
| `message`                            | a general text                      | the text of the `429`                                                                                                                          |
| `id`                                 | class and method                    | handlers with the same id share the counter                                                                                                    |

### More for limits {#rate-limit-helpers}

| Export                                   | What it does                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `useRateLimit()`                         | `{ decision }` (`RateLimitBindings`): the [`RateLimitDecision`](./auth) of this request, or `null` when the route has no limit |
| `setRateLimitSubject(kind, subject)`     | says who a caller is, for a [key of your own](/moost/rate-limit-keys#the-subject-seam-setratelimitsubject)                     |
| `getRateLimitSubject(kind)`              | reads it                                                                                                                       |
| `getRateLimitMate()`                     | reads what `@RateLimit` has set (`TRateLimitMeta`): `rateLimitPolicies` and `rateLimitDisabled`                                |
| `createShadowStore(maxEntries = 50_000)` | a store in memory for the option [`lockoutShadowStore`](/moost/flow-setup#several-instances)                                   |

The routes of this package [bring their own limits](/moost/rate-limit-bundled).

## The trigger of the flows {#trigger}

### `WfTriggerProvider` {#wftriggerprovider}

```ts
new WfTriggerProvider(wf: MoostWf, auth: AuthCredential);
```

Starts and continues the flows, keeps their state, and hands out links. Extend it with `@Injectable()`, and put your class into the [replace registry](https://moost.org/moost/di/provide-inject#replace-a-class). Guide: [Set Up the Flows](/moost/flow-setup#trigger).

| Member                                          | Default                                                             | Meaning                                                                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outlets`                                       | forms, invite links, magic links                                    | the ways out of a flow. Add yours with `push()`                                                                                                    |
| `token`                                         | `{ read: ["body", "query", "cookie"], write: "body", name: "wfs" }` | where the [token of a run](/moost/flow-tokens) travels                                                                                             |
| `wfStateSecret()`                               | a key from the secret of your token store                           | must return 32 bytes. Required with sessions in memory, Redis or a database                                                                        |
| `pincodeSecret()`                               | `wfStateSecret()`                                                   | protects the one-time codes                                                                                                                        |
| `pincodeKey()`                                  | made from `pincodeSecret()`                                         |                                                                                                                                                    |
| `storeStrategy()`                               | the state stays with the client, encrypted                          | where a run is kept after the first form                                                                                                           |
| `magicLinkStore()`                              | memory, at most 10,000 links                                        | where links are kept                                                                                                                               |
| `wfStateEncapsulatedTtlMs()`                    | no limit                                                            | how long the first form may wait, in ms                                                                                                            |
| `triggerHooks()`                                | none                                                                | the [hooks](/moost/trigger-hooks) for all routes                                                                                                   |
| `stateRegistry()`                               | made of the methods above                                           | all places for the state, by name                                                                                                                  |
| `handle(opts?)`                                 |                                                                     | answers a request. `@WfTrigger()` calls it                                                                                                         |
| `mint({ wfid, context?, input?, ttl?, meta? })` |                                                                     | starts a flow without a request, up to its first form. Returns `{ token, expiresAt }`. Guide: [A link that you make yourself](/moost/trigger#mint) |
| `peek(token)`                                   |                                                                     | the state behind a token without using it up, or `null`                                                                                            |

::: warning Never send the result of `peek()` to a client
It is the whole state of the run, with values that only the server may know. For an invite use [`peekInvite()`](#peekinvite).
:::

### `@WfTrigger(opts?)` {#wftrigger}

`WfTriggerOpts` has the lists `allow`, `resumeOnly`, `startOnly` and `block`, the [hooks](/moost/trigger-hooks) `around`, `beforeResume`, `beforePersist`, `renderEnvelope`, `restoreOnError` and `maxRestores` (type `WfTriggerHooks`), and `token`. [Trigger Routes](/moost/trigger#lists) explains the lists. **Without `allow`, a route starts every flow.**

The ids of the ready flows are in three constants:

| Constant                   | Value                                                                            |
| -------------------------- | -------------------------------------------------------------------------------- |
| `DEFAULT_AUTH_WORKFLOWS`   | `auth/login/flow`, `auth/invite/start`, `auth/recovery/flow`, `auth/signup/flow` |
| `CHANGE_PASSWORD_WORKFLOW` | `auth/change-password/flow`                                                      |
| `ADD_MFA_WORKFLOW`         | `auth/add-mfa/flow`                                                              |

### `deriveWfStateSecret(secret)` {#derivewfstatesecret}

Makes the 32 bytes for `wfStateSecret()` from a text of any length. An empty text throws `INVALID_CONFIG`.

### `createAuthEmailOutlet(deps)` {#createauthemailoutlet}

Sends the mails with links: invites, and links for sign-in and recovery. Add the result to `outlets`.

| Field of `deps` (`AuthEmailOutletDeps`) | Meaning                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------ |
| `emailSender`                           | your [`EmailSender`](/auth/delivery)                                                       |
| `buildMagicLinkUrl`                     | `(kind, token, { userId }?) => string`, the address of your page                           |
| `magicLinkTtlMs`                        | `(kind) => number`, for links of your own flows. The bundled flows set the time themselves |

### Outlets and constants for links {#createinviteoutlet-invite-outlet}

`createInviteOutlet()` and `createMagicLinkOutlet(emailOutlet)` make the outlets with the names `INVITE_OUTLET` (`"invite"`) and `MAGIC_LINK_OUTLET` (`"magic-link"`). They are in `outlets` already. You need them only when you replace the whole list. `MAGIC_LINK_STRATEGY` (`"magic-link"`) is the name under which links are kept.

### `peekInvite(token, deps)` {#peekinvite}

```ts
function peekInvite(
  token: string,
  deps: { trigger: WfTriggerProvider; users: UserService },
): Promise<InvitePeek | null>;
interface InvitePeek {
  email: string;
  invitedBy?: string; // a user id
  roles?: string[];
  expiresAt?: number;
}
```

What an invite link is for, without using it. `null` when it is unknown, too old, used or replaced. Guide: [Show who has invited](/moost/invite-accept#peek-invite).

## The flows {#authworkflow}

`AuthWorkflow` is the class with all sign-in flows: [its own page](./auth-workflow) has the constructor, every method that you can override with its default, and the types of the state.

<a id="authworkflowopts-resolvedauthworkflowopts"></a><a id="authdeliverypayload"></a>

- **The options:** `AuthWorkflowOpts`, and `ResolvedAuthWorkflowOpts` with all defaults, are in the guide [Options](/moost/config#authworkflowopts).
- **The codes and notices** that a flow sends have the type [`AuthDeliveryPayload`](./auth-workflow#authdeliverypayload).

### `ConsentStore` {#consentstore}

Keeps what users have accepted. Extend it, and replace it in the registry. Every method does nothing by default. The first argument is the id of the user. Guide: [Terms and Consents](/moost/consents).

| Method                                                    | When it is called                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `getPendingConsents(userId?)`                             | returns the open questions, a list of `ConsentDescriptor`                                  |
| `save(userId, events)`                                    | after the flow, with one `ConsentEvent` for each question, also for a "no"                 |
| `read(userId, { id? }?)`                                  | never by the flows. For your own code                                                      |
| `recordOtpChannelConsent(userId, channel, address, text)` | after a user [confirmed an address](/moost/consents#channel), with the text that was shown |

```ts
interface ConsentDescriptor {
  id: string;
  text: string; // may have Markdown links
  required?: string; // the error text without a "yes". Without it, the question is optional
  version?: string;
}
interface ConsentEvent {
  id: string;
  accepted: boolean;
  version?: string;
  at: number;
}
```

## Provider sign-in {#provider-sign-in}

The providers are in [`@aooth/idp`](./idp). These exports connect them with the flows. Guide: [Sign In with Google, GitHub or Apple](/moost/oauth).

| Export                                                | What it is                                                                                                                                    |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `FEDERATED_IDENTITY_STORE_TOKEN`                      | the key in the provide registry for the store of the connected accounts                                                                       |
| `OAuthRuntime`                                        | the `registry` and the `federated` service, as the sign-in gets them                                                                          |
| `OAUTH_CSRF_COOKIE`                                   | `"aooth_oauth"`, the cookie that ties the way to the provider and back to one browser. Set it under `useAuth().cookieName(OAUTH_CSRF_COOKIE)` |
| `oauthCsrfCookieAttrs({ secure, maxAgeSec?, path? })` | its attributes, for a route of your own that starts a sign-in                                                                                 |
| `isSafeRelativeRedirect(target)`                      | whether an address stays on your own site                                                                                                     |
| `resolveOAuthRedirect(target, fallback)`              | the address if it does, else `fallback`                                                                                                       |

::: danger Check every address that comes from a request
A page that sends the user on to any `?redirect=` helps an attacker: the link begins with your address and ends at theirs. `resolveOAuthRedirect()` lets only paths such as `/orders` through.
:::

## Authorization server {#authorization-server}

Policies, stores and the signer are in [`@aooth/auth/authz`](./auth-authz). Guide: [Be the Sign-In for Other Apps](/moost/authorization-server).

### `AuthorizeController` {#authorizecontroller}

```ts
new AuthorizeController(auth, policy, pending, codes, users?);
```

Moost passes the arguments. Register the policy and the stores under these keys in the [provide registry](https://moost.org/moost/di/provide-inject#provide-a-value):

| Key                                 | Holds                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------- |
| `CLIENT_REDIRECT_POLICY_TOKEN`      | the policy: which apps may ask                                              |
| `PENDING_AUTHORIZATION_STORE_TOKEN` | the store of the requests                                                   |
| `AUTH_CODE_STORE_TOKEN`             | the store of the codes                                                      |
| `DYNAMIC_CLIENT_STORE_TOKEN`        | the store of the registered apps, for [connectors](/moost/authz-connectors) |

Override these methods in a subclass:

| Method                                                 | Default                                                            | Return                                                                                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `getIdTokenSigner()`                                   | none                                                               | an `IdTokenSigner`, for [your other services](/moost/authz-service-sso)                                                                        |
| `getOidcClaimsResolver()`                              | only the user id                                                   | a resolver for more claims, such as the email address                                                                                          |
| `loginPath()`                                          | `"/login"`                                                         | your login page                                                                                                                                |
| `getIssuer()`                                          | the issuer of the signer                                           | your address, for [discovery](/moost/authz-discovery) without a signer, and for `iss` in each answer to an app. Never take it from the request |
| `getDynamicClientRegistration()`                       | none, `/auth/register` is a `404`                                  | a `DynamicClientRegistration`                                                                                                                  |
| `scopesSupported()`                                    | not told                                                           | the scopes to show in the discovery document                                                                                                   |
| `ownResources()`                                       | the origin of `getIssuer()`                                        | the addresses of the servers that connectors may [ask a token for](/moost/authz-tokens#resource)                                               |
| `refreshTokenGrant(body)`                              | [refresh tokens for apps](/moost/authz-tokens#refresh-token-grant) |                                                                                                                                                |
| `clientAuthenticates(clientId, secret, codeRedeemed?)` | asks the policy                                                    |                                                                                                                                                |
| `redirectError(redirectUri, error, state)`             | sends the browser back to the app with an error                    |                                                                                                                                                |

::: warning A constructor of your own must pass `users` on
Without it, a deactivated user goes on getting tokens.
:::

### `@McpSignIn({ resourceMetadataUrl })` {#mcpsignin}

```ts
@Mcp()
@McpSignIn({ resourceMetadataUrl })
mcp() {}
```

The guard for the route with the [tools for AI assistants](/moost/mcp-tools): `@AuthGuarded({ enableBearer: true, enableCookie: false })`, and a `401` with the header that [leads to the sign-in](/moost/authz-discovery#challenge). With a wrong token the header also has `error="invalid_token"`. For a method or a controller.

`resourceMetadataUrl` can be a function too: `() => settings.origin + "/.well-known/oauth-protected-resource/mcp"`. A decorator runs when its file is loaded, and the function only when a request is refused, so your settings can be read in between.

### `requireGrantedScope({ resourceMetadataUrl })` {#requiregrantedscope}

```ts
const requireScope = requireGrantedScope({ resourceMetadataUrl });
requireScope("orders:write"); // in a route, or as the option `requireScope` of `MoostMcp`
```

Returns a function that checks the scope of the current request. It lets the person pass, and a token that has the scope. Else it throws a `403 AOOTH_SCOPE_REQUIRED`, or a `401` when nobody is signed in, with the header `WWW-Authenticate`. `resourceMetadataUrl` (`RequireGrantedScopeOptions`) is the address of the [document about your server](/moost/authz-discovery), as a text or as a function. [Who passes](/moost/authz-connector-access#scope).

### Runtime and cookie {#authorize-runtime}

`AuthorizeRuntime` holds the two stores `pending` and `codes`, as the flow gets them. `AUTHZ_BINDING_COOKIE` (`"aooth_authz"`) ties a request to one browser, `authzBindingCookieAttrs({ secure, maxAgeSec })` returns its attributes, and `useAuth().cookieName(AUTHZ_BINDING_COOKIE)` the name under which it travels.

## Messages and errors {#messages}

| Export                                          | What it is                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `AOOTH_MESSAGES`                                | the English texts of the flows, by code                                                  |
| `AOOTH_HTTP_MESSAGES`                           | the English texts of the routes                                                          |
| `AoothMessageCode`, `AoothHttpMessageCode`      | the codes                                                                                |
| `AoothMessages`                                 | your own texts: an object by code, or a function `(code, params) => text`                |
| `AoothMessageParams`                            | the values for a text                                                                    |
| `resolveAoothMessage(code, params?, messages?)` | the text in the language of the request: first yours, then the translation, then English |
| `renderAoothMessage(template, params?)`         | fills `{name}` in a text                                                                 |

[Error Codes](/moost/error-codes) lists all of them, [Messages and Languages](/moost/messages) shows how to translate.

### `userAuthErrorToHttp(error)`, `userAuthErrorInterceptor` {#userautherrortohttp}

Make an HTTP error from a [`UserAuthError`](./user#userautherror), with the body `UserAuthErrorBody`: `message`, `code`, `params?` and the `field?` of a password form. A refused password also has `errors`, with its text for the field. Use the interceptor on one controller: `@Intercept(userAuthErrorInterceptor)`. [The table](/user/errors#http-mapping) has the status for each error.

::: danger Not on a sign-in route, and not globally
The answers tell an unknown user from a locked one, and so who has an account.
:::

### `translatePolicyTexts(policy)` {#translatepolicytexts}

Returns a copy of a [password rule](./user#policy-types) with `description` and `errorMessage` in the language of the request. Takes an entry of `(await checkPolicies(…)).policies` or of `getTransferablePolicies()`, and keeps its other keys. [An example](/moost/messages#translate-policy-texts).

## Audit types {#audit-types}

Two types for a log of your own. The package does not write one: [Audit Log](/moost/audit) shows how.

```ts
interface AuditEmitter {
  emit(event: AuditEvent): void | Promise<void>;
}
interface AuditEvent {
  kind: string;
  userId?: string;
  workflow?: string;
  ip?: string;
  userAgent?: string;
  [key: string]: unknown;
}
```

## Forms {#forms}

`@aooth/auth-moost/atscript` and `@aooth/auth-moost/atscript/models` have one model for each form of the flows. [The bundled forms](/moost/forms#forms) says what each one asks for, and how to replace it.

- **Sign-in:** `LoginCredentialsForm`, `AskEmailForm`, `AskPhoneForm`, `TermsBumpForm`, `ConcurrencyLimitForm`, `MagicLinkRequestForm`, `MagicLinkConfirmForm`
- **Second factor:** `Select2faForm`, `MfaCodeForm`, `PincodeForm`, `EnrollPickMethodForm`, `EnrollAddressForm`, `EnrollTotpQrForm`, `EnrollConfirmForm`, `PasskeyCheckForm`, `EnrollPasskeyForm`, `OfferPasskeyForm`, `RecoveryCodeForm`, `SaveRecoveryCodesForm`, `RecoveryCodesLeftForm`, `ManageMfaForm`, `RemoveMfaConfirmForm`, `PasswordReauthForm`, `StepUpConfirmForm`
- **Passwords:** `SetPasswordForm`, `ChangePasswordForm`, `EmailIdentifierForm`, `RecoveryModeSelectForm`
- **Sign-up and invites:** `SignupForm`, `SignupUsernameForm`, `InviteForm`, `InviteChooseUsernameForm`
- **Providers and other apps:** `ProveControlForm`, `ProveControlOtpForm`, `AuthorizeConsentForm`
- **To extend:** `WithInlineConsentForm`, a form that also shows the open consents, and `ConfirmForm`, a form that only asks to go on

::: warning Forms with nothing but a button
`AuthorizeConsentForm`, `ConcurrencyLimitForm`, `MagicLinkConfirmForm`, `RemoveMfaConfirmForm`, `SaveRecoveryCodesForm`, `RecoveryCodesLeftForm` and `StepUpConfirmForm` extend `ConfirmForm`. It has one hidden field, so that the server can tell a click from other data. The ready components send it. Another client sends `{ "formData": { "confirmed": "yes" } }`, or the same form comes again.

A form of your own in one of these places must extend the bundled one. Without the field `confirmed` the step is a `500`.
:::

## Small helpers {#helpers}

| Export                                                                          | What it does                                                                                             |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `humanizeUserAgent(userAgent)`                                                  | `"Chrome on macOS"`, or `undefined`                                                                      |
| `haversineKm(a, b)`                                                             | the distance of two points `{ lat, lon }` in kilometres, for a [check of the place](/moost/risk-step-up) |
| `parseInviteRoles(roles?)`                                                      | the names without spaces around them and without doubles                                                 |
| `stripReservedUserKeys(data)`                                                   | a copy without the fields that a form must never set, such as `roles` or `password`                      |
| `RESERVED_USER_KEYS`                                                            | the set of these fields                                                                                  |
| `buildInviteAlreadyAcceptedEnvelope(opts)`, `buildInviteLinkUsedEnvelope(opts)` | the last screen of an invite that is done, for a route of your own                                       |

## From @aooth/auth {#re-exports}

- **Email and SMS:** `EmailSender`, `AuthEmailEvent`, `AuthEmailKind`, `SmsSender`, `AuthSmsEvent`, `AuthSmsKind`, `BuildMagicLinkUrl`, `generateMagicLinkToken`
- **Limits:** `RateLimiter`, `RateLimiterOptions`, `RateLimitStore`, `RateLimitStoreMemory`, `RateLimitDecision`, `RateLimitRule`, `RateLimitRuleInput`, `ipNetwork`
- **Sessions:** `AuthContext`, `IssueResult`, `SessionInfo`, `EnrichedSession`, `SessionEnricher`
- **Authorization server** (from [`@aooth/auth/authz`](./auth-authz)): `DynamicClientRegistration`, `DynamicClientRegistrationOptions`, `AuthorizationServerMetadata`, `BuildAuthorizationServerMetadataOptions`, `ProtectedResourceMetadata`, `BuildProtectedResourceMetadataOptions`, `WwwAuthenticateBearerChallengeOptions`, `buildAuthorizationServerMetadata`, `buildProtectedResourceMetadata`, `buildWwwAuthenticateBearerChallenge`, `canonicalizeIssuer`
