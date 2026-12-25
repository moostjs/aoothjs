<p align="center">
  <a href="https://aooth.moost.org">
    <img src="https://aooth.moost.org/logo.svg" alt="Aooth" width="120" />
  </a>
</p>

<h1 align="center">@aooth/idp</h1>

<p align="center">
  Sign-in with Google, GitHub, Apple or any OpenID Connect provider. Checks the answer of the provider, and finds or creates the user.
</p>

<p align="center">
  <a href="https://aooth.moost.org/idp/"><strong>Documentation →</strong></a>
</p>

---

## Install

```bash
npm install @aooth/idp @aooth/user
```

## Example

```ts
import { FederatedLoginService, GoogleProvider, OAuthProviderRegistry } from "@aooth/idp";
import { FederatedIdentityStoreMemory, UserService, UserStoreMemory } from "@aooth/user";

const users = new UserService(new UserStoreMemory());

export const providers = new OAuthProviderRegistry({
  baseUrl: "https://shop.example",
  stateSecret: process.env.OAUTH_SECRET ?? "",
  providers: [
    new GoogleProvider({
      clientId: process.env.GOOGLE_ID ?? "",
      clientSecret: process.env.GOOGLE_SECRET ?? "",
    }),
  ],
  policy: { allowSignup: false }, // the default is true: everybody with a Google account gets in
});

export const logins = new FederatedLoginService({
  users,
  federated: new FederatedIdentityStoreMemory(),
  policy: providers.policy,
});
```

In a Moost app, `@aooth/auth-moost` has the routes, the button and the forms. Without Moost you write two routes.

When the address of a provider account belongs to a user already, the user must prove that it is the same person. [Which account a sign-in gets](https://aooth.moost.org/idp/account-resolution) explains why, and how to change it.

## Documentation

- [In a Moost app](https://aooth.moost.org/moost/oauth)
- [Without Moost](https://aooth.moost.org/idp/without-moost)
- [Providers](https://aooth.moost.org/idp/providers)
- [Which account a sign-in gets](https://aooth.moost.org/idp/account-resolution)
- [Your own provider](https://aooth.moost.org/idp/own-provider)
- [API](https://aooth.moost.org/api/idp)

## License

MIT
