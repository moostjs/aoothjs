---
description: Let people sign in with Google, GitHub, Apple or any OpenID Connect provider - what the package @aooth/idp does, and which page you need.
---

# Provider Sign-In

`@aooth/idp` turns "Continue with Google" into one of your users. It sends the browser to the provider, checks what comes back, and finds or creates the account. The session is then made as after every other sign-in.

**With Moost** all of it is ready: the button on the sign-in form, the way back, the second factor afterwards, and connected accounts on the settings page. Start with [Sign In with Google, GitHub or Apple](/moost/oauth).

**Without Moost** you write two routes: [Use It Without Moost](./without-moost).

This is the heart of it, in a test that needs no network:

```ts
import { FakeIdentityProvider, FederatedLoginService } from "@aooth/idp";
import { FederatedIdentityStoreMemory, UserService, UserStoreMemory } from "@aooth/user";

const users = new UserService(new UserStoreMemory());
const logins = new FederatedLoginService({ users, federated: new FederatedIdentityStoreMemory() });

const google = new FakeIdentityProvider({ id: "google" }).setProfile("code-1", {
  subject: "110169484474386276334", // Google's id of this person
  email: "ana@shop.example",
  emailVerified: true,
  raw: {},
});

const profile = await google.exchange({ code: "code-1", redirectUri: "", codeVerifier: "" });
const first = await logins.resolveUser(profile);
const again = await logins.resolveUser(profile);
console.log(first.kind, again.kind); // created linked
```

The person is recognized by `provider` and `subject`, never by the email address: that one can change, and can belong to somebody else tomorrow.

::: danger By default everybody may create an account
Set `allowSignup: false` if only your existing users may come in. [Which Account a Sign-In Gets](./account-resolution) explains this and the other decisions.
:::

## The pages

**In a Moost app**

- [Sign In with Google, GitHub or Apple](/moost/oauth): set it up
- [The Callback Page](/moost/oauth-callback): the page that the provider sends people to
- [Connect Provider Accounts](/moost/oauth-linking): an address that has an account already, and the settings page
- [Company Sign-In (SSO, SAML)](/moost/company-sign-in): the company account of a business customer, with groups, and with a bridge for SAML

**For every app**

- [Providers](./providers): Google, GitHub, Apple, any OpenID Connect, and one for tests
- [Write Your Own Provider](./own-provider)
- [Which Account a Sign-In Gets](./account-resolution): sign-up, user names, trust in an address
- [Use It Without Moost](./without-moost)
- [API](/api/idp)

You want the opposite, and let others sign in with **your** app? That is [Sign-In for Other Apps](/moost/authorization-server).
