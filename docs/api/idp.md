---
description: Every export of @aooth/idp - the providers Google, GitHub, Apple and OpenID Connect, the registry, FederatedLoginService, the policy, and the functions for state and PKCE.
---

# @aooth/idp

Signs users in through Google, GitHub, Apple or any provider with OpenID Connect. The guides start at [Provider Sign-In](/idp/), or for a Moost app at [Sign In with Google, GitHub or Apple](/moost/oauth).

## Providers {#providers}

Guide: [Providers](/idp/providers).

### `OidcProvider` {#oidcprovider}

```ts
new OidcProvider(opts: OidcProviderOptions);
```

| Option                                              | Default                           | Meaning                                                                                 |
| --------------------------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------- |
| `issuer`                                            | required                          | exactly as the provider writes it in its document                                       |
| `clientId`                                          | required                          |                                                                                         |
| `clientSecret`                                      | required                          | a text, or a function `({ clock }) => string` that makes one, also `async`              |
| `id`                                                | `oidc:<issuer>`                   | stored with each connected account. Never change it                                     |
| `scopes`                                            | `openid`, `email`, `profile`      |                                                                                         |
| `idTokenSigningAlgs`                                | `RS256`, `ES256`                  | the algorithms that are accepted                                                        |
| `authorizationEndpoint`, `tokenEndpoint`, `jwksUri` | from the document of the provider | set all three for a provider without one                                                |
| `discovery`                                         | is loaded                         | the document itself, of the type `OidcDiscoveryDocument`                                |
| `jwks`                                              | are loaded                        | a function that returns the key, as `createLocalJWKSet()` of `jose` makes it. For tests |
| `clockToleranceSec`                                 | `5`                               | allowed difference between the clocks                                                   |
| `jwksCacheTtlMs`                                    | 1 hour                            | how long the keys are kept                                                              |
| `clock`                                             | the real one                      | for tests                                                                               |
| `fetch`                                             | the global one                    | for all requests to the provider                                                        |

And the [settings for accounts](#provideraccountpolicy).

::: warning Without `emailDomains` every address of this provider is believed
Leave it out only for a provider that proves addresses itself, or that you run.
:::

Methods: `authorizationUrl()` and `exchange()` as in every [`IdentityProvider`](#identityprovider), and `applyDefaults()`. In a subclass you can override:

| Method                           | Default                                                                     |
| -------------------------------- | --------------------------------------------------------------------------- |
| `normalize(payload)`             | makes a [`NormalizedProfile`](#normalizedprofile) from the checked ID token |
| `extraAuthorizationParams(args)` | `{}`. More parameters for the address of the provider                       |

### `GoogleProvider` {#googleprovider}

```ts
new GoogleProvider(opts: GoogleProviderOptions);
```

Options as for `OidcProvider`, without `id` and `issuer`. The id is `google`. Only `RS256` is accepted, unless you set `idTokenSigningAlgs`.

### `AppleProvider` {#appleprovider}

```ts
new AppleProvider(opts: AppleProviderOptions);
```

The id is `apple`. Options as for `OidcProvider`, without `id`, `issuer`, `clientSecret` and `idTokenSigningAlgs`, and with these:

| Option               | Default           | Meaning                                                |
| -------------------- | ----------------- | ------------------------------------------------------ |
| `clientId`           | required          | the Services ID                                        |
| `teamId`, `keyId`    | required          | from your Apple account                                |
| `privateKey`         | required          | the text of the `.p8` file                             |
| `scopes`             | `openid`, `email` |                                                        |
| `clientSecretTtlSec` | `3600`            | how long the secret is valid that is made from the key |

### `GithubProvider` {#githubprovider}

```ts
new GithubProvider(opts: GithubProviderOptions);
```

| Option                                                                     | Default                   |
| -------------------------------------------------------------------------- | ------------------------- |
| `clientId`, `clientSecret`                                                 | required                  |
| `id`                                                                       | `github`                  |
| `scopes`                                                                   | `read:user`, `user:email` |
| `userAgent`                                                                | `aoothjs`                 |
| `authorizationEndpoint`, `tokenEndpoint`, `userEndpoint`, `emailsEndpoint` | those of github.com       |
| `fetch`                                                                    | the global one            |

And the [settings for accounts](#provideraccountpolicy).

### `FakeIdentityProvider` {#fakeidentityprovider}

```ts
new FakeIdentityProvider(opts?: FakeIdentityProviderOptions);
```

For tests, without a network. It checks nothing.

| Option                  | Default                                      |
| ----------------------- | -------------------------------------------- |
| `id`                    | `fake`                                       |
| `authorizationEndpoint` | `https://fake-idp.test/authorize`            |
| `defaultProfile`        | none. The profile for a code that is not set |

And the [settings for accounts](#provideraccountpolicy), which work as in a real provider.

`setProfile(code, profile)` sets the profile for one code. The profile has all fields of [`NormalizedProfile`](#normalizedprofile) but `provider`.

### `ProviderAccountPolicy` {#provideraccountpolicy}

Part of the options of all providers above. [What they do](/idp/providers#account-settings) is in the guide.

| Option         | Type                                   | Default                                              |
| -------------- | -------------------------------------- | ---------------------------------------------------- |
| `emailDomains` | `string[]`                             | none: each address of the provider counts as it says |
| `allowSignup`  | `boolean`                              | `allowSignup` of the [policy](#federatedpolicy)      |
| `emailMatch`   | [`EmailMatchPolicy`](#federatedpolicy) | `emailMatch` of the policy                           |

`INVALID_CONFIG` is thrown for `emailDomains` that is empty, `undefined` or no list, for an entry that is no domain, for a domain that another provider of the registry has, and for an issuer of Entra ID that is not one tenant (`common`, `organizations`, `consumers`). In the property `accountPolicy` a provider has the settings that were given.

### `IdentityProvider` {#identityprovider}

The interface of all providers, also of [your own](/idp/own-provider).

```ts
interface IdentityProvider {
  readonly id: string;
  readonly accountPolicy?: ProviderAccountPolicy; // for `forEmailDomain()`
  authorizationUrl(args: AuthorizationUrlArgs): Promise<string>;
  exchange(args: ExchangeArgs): Promise<NormalizedProfile>;
}
interface AuthorizationUrlArgs {
  redirectUri: string;
  state: string;
  codeChallenge: string;
  nonce?: string;
  scopes?: string[]; // instead of those of the provider
}
interface ExchangeArgs {
  code: string;
  redirectUri: string; // the same as above
  codeVerifier: string;
  expectedNonce?: string;
}
```

::: warning Pass `expectedNonce`
Without it, `exchange()` does not check the `nonce` of an ID token.
:::

`ConfigurableProvider` is one with `applyDefaults(shared)`, through which the registry hands on its options (`SharedProviderConfig`). `isConfigurableProvider(provider)` tells whether it has the method.

### `NormalizedProfile` {#normalizedprofile}

```ts
interface NormalizedProfile {
  provider: string; // the id of the provider
  subject: string; // the id of the user there, which never changes
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  avatarUrl?: string;
  raw: unknown; // all that the provider sent. Never stored
  accountPolicy?: ProviderAccountPolicy; // the settings of the provider. Never stored
}
```

## `OAuthProviderRegistry` {#oauthproviderregistry}

```ts
new OAuthProviderRegistry(opts: OAuthProviderRegistryOptions);
```

| Option                                                   | Default                          | Meaning                                                                                                                                             |
| -------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`                                                | required                         | the public address of your app                                                                                                                      |
| `stateSecret`                                            | required                         | signs the `state`. At least 32 random bytes                                                                                                         |
| `providers`                                              | required                         | two with the same id or the same `emailDomains` throw `INVALID_CONFIG`                                                                              |
| `policy`                                                 | [the defaults](#federatedpolicy) | who gets an account                                                                                                                                 |
| `callbackPathTemplate`                                   | `/auth/oauth/:provider/callback` | the path to which the provider sends the user back. Without `:provider`, several providers, one of them with `emailDomains`, throw `INVALID_CONFIG` |
| `fetch`, `clock`, `clockToleranceSec`, `jwks.cacheTtlMs` | as in `OidcProvider`             | for each provider that has no value of its own                                                                                                      |

`jwks.refreshOnUnknownKid` has no effect: unknown keys are always looked up.

| Member                                                   | What it gives                                                         |
| -------------------------------------------------------- | --------------------------------------------------------------------- |
| `get(id)`, `has(id)`                                     | the provider or `undefined`, and whether it is there                  |
| `require(id)`                                            | the provider. Throws `UNKNOWN_PROVIDER`                               |
| `forEmailDomain(domain)`                                 | the provider with this domain in its `emailDomains`, or `undefined`   |
| `ids()`, `list()`                                        | all ids, all providers                                                |
| `callbackPath(id)`                                       | the path, for example `/auth/oauth/google/callback`                   |
| `redirectUri(id)`                                        | `baseUrl` and the path. Register exactly this address at the provider |
| `signState(payload, opts?)`, `verifyState(token, opts?)` | the [functions below](#state), with your `stateSecret`                |
| `deriveSeededPkce(seed)`                                 | the same                                                              |
| `baseUrl`, `stateSecret`, `policy`                       | the options, `policy` with its defaults                               |

## `FederatedLoginService<T>` {#federatedloginservice-t-extends-object-object}

```ts
new FederatedLoginService<T>(deps: { users: UserService<T>; federated: FederatedIdentityStore; policy?: FederatedPolicy });
```

Finds the user for a profile. Guide: [Which Account a Sign-In Gets](/idp/account-resolution). Pass the policy of the registry, `policy: providers.policy`, or each of the two has its own.

### `resolveUser(profile, opts?)` {#resolveuser}

Returns a `ResolveOutcome`:

| `kind`          | Fields                        | What it means                                                                      |
| --------------- | ----------------------------- | ---------------------------------------------------------------------------------- |
| `"linked"`      | `userId`, `isNew: false`      | a known account                                                                    |
| `"created"`     | `userId`, `isNew: true`       | a new account, already active                                                      |
| `"auto-linked"` | `userId`, `isNew: false`      | the account with the same address, now connected                                   |
| `"needs-link"`  | `candidateUserId`             | there is an account with this address. Ask for a proof, then call `linkIdentity()` |
| `"denied"`      | `reason: "signup-disabled"`   | the user is unknown, and `allowSignup` is `false`                                  |
| `"denied"`      | `reason: "email-unavailable"` | a provider with `emailDomains` gave no address for somebody unknown                |
| `"denied"`      | `reason: "email-not-trusted"` | the address is outside of its `emailDomains`, or not verified                      |
| `"denied"`      | `reason: "account-exists"`    | a value of `opts.prepare` must be unique, and somebody has it                      |

`opts.prepare` is a function that returns your own columns for a new account, such as a column that is required. It runs only when an account is about to be created. If it throws, there is no account.

::: danger It does not look at the account
A locked or deactivated user is `"linked"` too, and no second factor is asked for. The flow in Moost checks both afterwards. [Without Moost](/idp/without-moost) you do it.
:::

### `linkIdentity(params)` {#linkidentity}

```ts
linkIdentity(params: {
  provider: string;
  subject: string;
  userId: string;
  profile?: FederatedProfileSnapshot & { accountPolicy?: ProviderAccountPolicy };
}): Promise<FederatedIdentity>;
```

Connects a provider account with a user. It throws a `UserAuthError` of the type `ALREADY_EXISTS` when it belongs to somebody else. Pass the whole profile of `exchange()`: for a provider with `emailDomains`, an address that it does not vouch for, or that is not one of `userId`, throws an `OAuthError` of the type `EMAIL_NOT_TRUSTED`. Take `userId` from the session, never from the request.

### `hasIdentity(userId)`, `isLinked({ provider, subject, userId })` {#linked}

Whether the user has any provider account, or exactly this one.

The stores are in [`@aooth/user`](./user#federated-identity-store).

## The policy {#federatedpolicy}

`FederatedPolicy`. [What each field does](/idp/account-resolution#policy) is in the guide.

| Field                    | Type                                                                                               | Default                      |
| ------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------- |
| `allowSignup`            | `boolean`                                                                                          | `true`                       |
| `emailMatch`             | `EmailMatchPolicy`: `"require-interactive-link"`, `"create-separate"` or `"auto-link-if-verified"` | `"require-interactive-link"` |
| `trustEmailVerifiedFrom` | `string[]`                                                                                         | `[]`                         |
| `usernameStrategy`       | `(profile) => string`                                                                              | `defaultUsernameStrategy`    |

- `defaultUsernameStrategy(profile)` returns the address if `emailVerified` is `true`, else `<provider>:<subject>`.
- `resolveFederatedPolicy(policy?)` fills in the defaults. Its result is a `ResolvedFederatedPolicy`.

## State and PKCE {#state}

You need these functions only [without Moost](/idp/without-moost).

| Function                                                       | What it does                                                                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `signState(payload, secret, opts?)`                            | a signed text for the parameter `state`. Valid for 10 minutes, `opts.ttlSec` changes that                      |
| `verifyState(token, secret, opts?)`                            | the payload. Throws `STATE_INVALID` or `STATE_EXPIRED`                                                         |
| `deriveSeededPkce(secret, seed)`                               | `{ verifier, challenge, nonce, method }`, the same for the same seed. So you do not have to store the verifier |
| `createPkcePair()`                                             | `{ verifier, challenge, method }`, random                                                                      |
| `pkceChallengeFor(verifier)`                                   | the challenge for a verifier                                                                                   |
| `generateRandomState(bytes = 32)`, `generateNonce(bytes = 32)` | a random text                                                                                                  |

The types of the results are `SeededPkce` and `PkcePair`, those of the options `SignStateOptions` and `VerifyStateOptions`.

```ts
interface OAuthStatePayload {
  random: string; // also put it into a cookie, and compare
  provider: string;
  redirect: string; // where the user goes afterwards
  verifier?: string;
  nonce?: string;
  handle?: string;
  userId?: string; // to connect an account: who started it
  session?: string; // and a mark of the session
}
```

::: warning Everybody can read the state
It is signed, not encrypted, and it stands in the address of the browser. Do not put `verifier` in it, use `deriveSeededPkce()`.
:::

## `OAuthError` {#oautherror}

`type` is one of the values below, `details` can hold more for your log. [What each one means](/idp/account-resolution#errors) is in the guide.

`UNKNOWN_PROVIDER`, `INVALID_CONFIG`, `STATE_INVALID`, `STATE_EXPIRED`, `EXCHANGE_FAILED`, `JWKS_FAILED`, `ID_TOKEN_INVALID`, `EMAIL_NOT_TRUSTED`

The type `OAuthErrorType` also has `PROVIDER_DENIED` and `EMAIL_UNAVAILABLE`. Aooth never throws them. Use them in a provider of your own.

## Other types {#types}

| Type                             | What it is                                            |
| -------------------------------- | ----------------------------------------------------- |
| `FetchLike`, `FetchResponseLike` | the part of `fetch()` that the providers use          |
| `FederatedLoginServiceDeps<T>`   | what the constructor of `FederatedLoginService` takes |
| `ResolveUserOptions<T>`          | the options of `resolveUser()`                        |
