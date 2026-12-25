# `@aooth/idp`: providers and accounts

Checks the answer of a provider and finds or creates the user. In a Moost app the flow uses it: [oauth.md](oauth.md). A person is recognized by `provider` + `subject`, never by the address.

## Providers

| Class                                                    | `id`            | Notes                                                                                                  |
| -------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------ |
| `GoogleProvider({ clientId, clientSecret })`             | `google`        |                                                                                                        |
| `GithubProvider({ clientId, clientSecret, userAgent? })` | `github`        | verified: only the primary address. GitHub Enterprise: set the four endpoints                          |
| `AppleProvider({ clientId, teamId, keyId, privateKey })` | `apple`         | `clientId` is the Services ID, `privateKey` the text of the `.p8` file. Answers with a `POST`. No name |
| `OidcProvider({ issuer, clientId, clientSecret, id? })`  | `oidc:<issuer>` | `issuer` exactly as in its discovery document, also the slash at the end                               |
| `FakeIdentityProvider({ id })`                           | `fake`          | tests: `.setProfile(code, profile)`. Checks nothing                                                    |

- **Never change the `id` of a provider:** it is stored with each connected account.
- Signature, `iss`, `aud`, `azp`, `exp`, `nonce` and `at_hash` are checked. `idTokenSigningAlgs`: only algorithms with a key pair, never `HS256`.
- `OAuthProviderRegistry({ baseUrl, stateSecret, providers, policy?, callbackPathTemplate?, fetch?, clockToleranceSec?, jwks? })` passes `fetch` and times on to the providers. An own `fetch` also gets the requests for the discovery document and the keys. `redirectUri(id)` is the address to register.
- The access token of the provider is thrown away. To use it, write a provider.

### Whose addresses count, and who gets in

Options of every provider above; `allowSignup` and `emailMatch` win over the [policy](#policy):

```ts
new OidcProvider({
  id: "acme",
  issuer,
  clientId,
  clientSecret,
  emailDomains: ["acme.example"],
  allowSignup: true,
});
```

- **Without `emailDomains` every address of the provider is believed.** Leave it out only for one that proves addresses itself, or that you run. Set it for each directory of a company: its administrator can write any address and call it verified.
- With it, who is not connected yet is `denied` when the address is missing (`email-unavailable`), or outside or unverified (`email-not-trusted`). Nobody looks whether an account has it. Who is connected comes in by `subject`, but such an address does not become the proven one.
- Exact domains: no subdomains, no patterns. Case and punycode do not matter. No claim `email_verified` (Entra ID) counts as a yes inside of the domains, any value but `true` as a no. For Google the claim `hd` must be in the list too.
- `linkIdentity({ …, profile })`: pass the whole profile. It throws `EMAIL_NOT_TRUSTED` unless the provider vouches for the address and it belongs to `userId`.
- `INVALID_CONFIG` at the start: empty list or `undefined`, no domain, one domain at two providers, an Entra issuer that is not one tenant (`common`, `organizations`, `consumers`).
- `emailMatch: "auto-link-if-verified"` here needs no `trustEmailVerifiedFrom`.
- `providers.forEmailDomain(domain)`: the provider that has it.

### Own provider

`implements IdentityProvider`: `id`, `authorizationUrl({ redirectUri, state, codeChallenge, nonce? })`, `exchange({ code, redirectUri, codeVerifier, expectedNonce? })` → `NormalizedProfile { provider, subject, email?, emailVerified?, displayName?, avatarUrl?, raw }`. Complete example: https://aooth.moost.org/idp/own-provider

- `subject` is the number of the user, never a name or an address. Check that it is there: `String(undefined)` is one account for everybody.
- `emailVerified: true` only if the provider says so.
- Ask the provider with the token of this code. Take nothing about the user from the callback.
- Own rules for who gets an account: `accountPolicy: { allowSignup, emailMatch }` in the returned profile. **`emailDomains` there is not checked:** compare the address yourself, and return `emailVerified: false` outside.
- Throw `new OAuthError("EXCHANGE_FAILED")` when in doubt.

For a detail of an OpenID Connect provider extend `OidcProvider` and override `normalize(payload)` or `extraAuthorizationParams(args)`.

## Policy

Pass one policy to both: `new FederatedLoginService({ users, federated, policy: providers.policy })`.

| Field                    | Default                                           |                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allowSignup`            | **`true`**                                        | unknown people get an account                                                                                                                                                                                                    |
| `emailMatch`             | `"require-interactive-link"`                      | asks for a proof when a user has the address (as user name or in the `@aooth.user.email` column)                                                                                                                                 |
|                          | `"create-separate"`                               | a second account                                                                                                                                                                                                                 |
|                          | `"auto-link-if-verified"`                         | connects at once for providers in `trustEmailVerifiedFrom`. **Only if nobody can have an address that they did not prove**, also not in the email column: else a stranger prepares an account with Ana's address and reads along |
| `trustEmailVerifiedFrom` | `[]`                                              | only for the row above                                                                                                                                                                                                           |
| `usernameStrategy`       | the verified address, else `<provider>:<subject>` | `(profile) => string`. Only from the verified address or `subject`, never from `displayName`. The second form too if somebody has the name as user name or address                                                               |

## `resolveUser(profile, { prepare? })`

| `kind`                             |                                                                                                                                                                        |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linked`, `auto-linked`, `created` | with `userId`. A new account is active, without a password                                                                                                             |
| `needs-link`                       | `candidateUserId`: ask for a proof, then `linkIdentity({ provider, subject, userId, profile })`, with `userId` from the session                                        |
| `denied`                           | `reason`: `signup-disabled` (unknown, and `allowSignup` is `false`), `email-unavailable`, `email-not-trusted`, `account-exists` (a unique value of `prepare` is taken) |

- **It does not look at the account:** no lock, no `deactivated`, no second factor. Without Moost call `users.assertCanSignIn(userId)` and check `user.mfa.methods` and `user.passkeys` before `auth.issue()`.
- `prepare: () => ({ roles: [] })` returns the columns of a new account; it runs before the row is written.
- Stores: `FederatedIdentityStoreAtscriptDb` (`@aooth/user/atscript-db`), `FederatedIdentityStoreMemory` for tests. Deleting a user does not delete the rows: `deleteAllForUser(userId)`.

## Without Moost

Two routes; the complete code: https://aooth.moost.org/idp/without-moost. Do not leave out:

1. To the provider: `random = generateRandomState()`; `{ challenge, nonce } = providers.deriveSeededPkce(random)`; `state = await providers.signState({ random, provider, redirect })`; `random` in an `HttpOnly` cookie.
2. Back: `verifyState(state)`, the provider in it is the right one, the cookie equals `random`, `exchange({ code, redirectUri, codeVerifier: verifier, expectedNonce: nonce })`. Without `expectedNonce` the nonce is not checked.
3. `resolveUser` → `assertCanSignIn` → second factor → `auth.issue` → `recordLogin`.
4. `redirect` is a fixed path, or a checked one. The state is signed, not encrypted.

`OAuthError.type`: `INVALID_CONFIG`, `UNKNOWN_PROVIDER`, `STATE_INVALID`, `STATE_EXPIRED`, `EXCHANGE_FAILED`, `ID_TOKEN_INVALID`, `JWKS_FAILED` (an outage of the provider, no attack). Users see one text for all.

Docs: https://aooth.moost.org/idp/
