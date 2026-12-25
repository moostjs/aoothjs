---
description: Set up Google, GitHub, Apple or any OpenID Connect provider - what each needs, what Aooth checks, how far the email address can be trusted, and a fake one for tests.
---

# Providers

A provider needs the id and the secret that you get when you register your app there:

```ts
import { GithubProvider, GoogleProvider, OAuthProviderRegistry } from "@aooth/idp";

export const providers = new OAuthProviderRegistry({
  baseUrl: "https://shop.example",
  stateSecret: process.env.OAUTH_SECRET ?? "",
  providers: [
    new GoogleProvider({
      clientId: process.env.GOOGLE_ID ?? "",
      clientSecret: process.env.GOOGLE_SECRET ?? "",
    }),
    new GithubProvider({
      clientId: process.env.GITHUB_ID ?? "",
      clientSecret: process.env.GITHUB_SECRET ?? "",
    }),
  ],
});

providers.redirectUri("google"); // https://shop.example/auth/oauth/google/callback
```

Enter the `redirectUri()` at the provider exactly as it is. An empty value throws at the start.

|                                                           | Id                        | Address marked as verified                |
| --------------------------------------------------------- | ------------------------- | ----------------------------------------- |
| [Google](#google)                                         | `google`                  | when Google says so                       |
| [GitHub](#githubprovider-oauth2-no-oidc)                  | `github`                  | only the primary one, when it is verified |
| [Apple](#appleprovider-sign-in-with-apple-oidc-form-post) | `apple`                   | when Apple says so                        |
| [any OpenID Connect](#oidc)                               | `oidc:<issuer>`, or yours | when the provider says so                 |

::: danger Never change the id of a provider
It is stored with each connected account. With another id nobody is recognized any more: users get a second account, or must prove the first one again.
:::

## Google {#google}

There is nothing to add to the example. To let in only one company, see [Only people of your company](/moost/oauth#one-company).

## GitHub {#githubprovider-oauth2-no-oidc}

- The scope `user:email` is asked for by default. Without it Aooth gets only the public address, and does not mark it as verified.
- `userAgent` is the name that GitHub sees, `aoothjs` by default.
- For GitHub Enterprise set `authorizationEndpoint`, `tokenEndpoint`, `userEndpoint` and `emailsEndpoint`.

## Apple {#appleprovider-sign-in-with-apple-oidc-form-post}

```ts
import { AppleProvider } from "@aooth/idp";

const apple = new AppleProvider({
  clientId: "example.shop.web", // the Services ID, not the App ID
  teamId: process.env.APPLE_TEAM ?? "",
  keyId: process.env.APPLE_KEY_ID ?? "",
  privateKey: process.env.APPLE_KEY ?? "", // the text of the .p8 file
});
```

- Apple has no fixed secret. Aooth makes one from the key, valid for one hour. `clientSecretTtlSec` changes that; Apple allows about six months.
- Apple sends its answer with a `POST`. In a Moost app [a route is ready for it](/moost/oauth-callback#form-post-providers-apple).
- You never get a name: Apple sends it once, outside of the token, and Aooth does not read it. Ask the user.
- Users can hide their address. You then get one of Apple that forwards the mail.

## Any OpenID Connect provider {#oidc}

```ts
import { OidcProvider } from "@aooth/idp";

const partner = new OidcProvider({
  id: "partner",
  issuer: "https://login.partner.example",
  clientId: process.env.PARTNER_ID ?? "",
  clientSecret: process.env.PARTNER_SECRET ?? "",
});
```

Aooth reads the rest from `https://login.partner.example/.well-known/openid-configuration`, at the first sign-in.

- Write `issuer` as it stands in that document, also the slash at the end if there is one. Otherwise each sign-in fails with `INVALID_CONFIG`.
- Without `id` it is `oidc:https://login.partner.example`. A short one is nicer in the address.
- For a provider without this document, set `authorizationEndpoint`, `tokenEndpoint` and `jwksUri`.
- The provider belongs to a business customer, or speaks only SAML? See [Company Sign-In](/moost/company-sign-in).
- Another app with `@aooth/auth-moost` can be the provider: [Sign In to Your Other Services](/moost/authz-service-sso).

::: danger Without `emailDomains` every address of this provider is believed
A directory of a company often marks every address as verified, also one that an administrator only typed in. The user name of a new account is then `ceo@other.example`, and nobody proved it. Leave [`emailDomains`](#account-settings) out only for a provider that proves addresses itself, or that you run.
:::

## Whose addresses count, and who gets in {#account-settings}

Every provider above takes three more options:

```ts
new OidcProvider({
  // …
  emailDomains: ["partner.example"],
  allowSignup: true,
  emailMatch: "require-interactive-link",
});
```

| Option         | Default                                           | Meaning                                                                        |
| -------------- | ------------------------------------------------- | ------------------------------------------------------------------------------ |
| `emailDomains` | none: each address counts as the provider says    | the domains whose addresses this provider may vouch for, written exactly       |
| `allowSignup`  | [that of the policy](./account-resolution#policy) | who is unknown gets an account                                                 |
| `emailMatch`   | that of the policy                                | what happens when [somebody has the address](./account-resolution#email-match) |

With `emailDomains`, who is not connected yet is refused if the address is missing, outside of the domains, or not verified. If the provider does not say whether it is verified, an address inside counts. [Company Sign-In](/moost/company-sign-in#accounts) has all cases, and what is special about Entra ID and Google Workspace.

The key `emailDomains` with an empty list or with `undefined` stops the server at the start with `INVALID_CONFIG`, so that a missing environment variable does not open the door.

`providers.forEmailDomain("partner.example")` gives the provider that has the domain.

## What is checked {#checks}

For Google, Apple and OpenID Connect, a sign-in counts only if the ID token passes all of these:

| Check               |                                                                                                                                        |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| signature           | with a key of the provider, which is kept for an hour. The algorithms are RS256 and ES256, for Google only RS256, for Apple only ES256 |
| `iss`, `aud`, `azp` | it is from this provider, and for your app                                                                                             |
| `exp`               | it is there, and not over. A difference of five seconds between the clocks is allowed                                                  |
| `nonce`             | it belongs to this very sign-in                                                                                                        |
| `at_hash`           | if there is one, it fits the access token                                                                                              |

`idTokenSigningAlgs` changes the algorithms. Name only algorithms with a key pair, never `HS256`.

For GitHub there is no such token. Aooth asks GitHub's API with the access token it just got.

The access token of the provider is thrown away after the sign-in, and nothing of it is stored. If you need it, to read a calendar for example, [write your own provider](./own-provider).

## Options for all providers {#shared-options}

`OAuthProviderRegistry` passes these to each provider that does not set its own:

| Option              | Default        | Meaning                                                         |
| ------------------- | -------------- | --------------------------------------------------------------- |
| `fetch`             | the global one | for every request to the providers, for example through a proxy |
| `clockToleranceSec` | `5`            | allowed difference between the clocks                           |
| `jwks.cacheTtlMs`   | 1 hour         | how long keys are kept                                          |
| `clock`             | the real one   | for tests                                                       |

A request to a provider is given up after 10 seconds, one for its keys after 5, and the sign-in fails. An own `fetch` gets a `signal` for that: pass it on.

`callbackPathTemplate` changes the [path of the callback](/moost/oauth-callback#not-found).

## A provider for tests {#fakeidentityprovider}

`FakeIdentityProvider` gives a profile for a code, without a network. The [overview](./) shows one. Give it the id of the real provider, so that your code under test stays the same. An unknown code fails like a refused one. It checks nothing, so never use it on a server that others can reach.

## Next steps

- [Which Account a Sign-In Gets](./account-resolution)
- [Sign In with Google, GitHub or Apple](/moost/oauth) in a Moost app
- [API](/api/idp)
