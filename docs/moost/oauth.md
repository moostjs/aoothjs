---
description: Add "Continue with Google" to the sign-in of a Moost app - the redirect address, who may create an account, one company only, roles for new users, and what happens when it fails.
---

# Sign In with Google, GitHub or Apple

The sign-in form gets a button for each provider. Who comes back from Google goes through the rest of the [sign-in](./login) like after a password: second factor, terms, session limit.

::: danger Decide first who may create an account
With a provider, **everybody with a Google account gets an account and a session in your app**, also if [sign-up](./signup) is off. They are two switches. The example below has `allowSignup: false`: then only people who have an account already can use the button.
:::

## 1. Register your app at the provider

There you get a client id and a secret, and enter the address that Google sends people back to. It must be exactly this one, also the `https` and the end:

```
https://shop.example/auth/oauth/google/callback
```

It is a **page of your front end**, not a route of the server. [The Callback Page](./oauth-callback) has its code. [Providers](/idp/providers) tells what is special about Google, GitHub, Apple and others.

## 2. The table and the providers

```bash
npm install @aooth/idp
```

A table keeps which provider account belongs to which user. Add its model to the [list of all your models](/guide/atscript-db#create-the-table-and-the-user-service), in the same call, because a table that is missing there is deleted:

```ts
import { AoothFederatedIdentity } from "@aooth/user/atscript-db/federated-model.as";

await syncSchema(db, [User, Order, AoothAuthCredential, AoothFederatedIdentity]);
```

```ts
// src/providers.ts
import { FederatedLoginService, GoogleProvider, OAuthProviderRegistry } from "@aooth/idp";
import { FederatedIdentityStoreAtscriptDb } from "@aooth/user/atscript-db";
import { AoothFederatedIdentity } from "@aooth/user/atscript-db/federated-model.as";
import { db, users } from "./db";

export const providers = new OAuthProviderRegistry({
  baseUrl: "https://shop.example", // the start of the redirect address
  stateSecret: process.env.OAUTH_SECRET ?? "", // openssl rand -base64 32
  providers: [
    new GoogleProvider({
      clientId: process.env.GOOGLE_ID ?? "",
      clientSecret: process.env.GOOGLE_SECRET ?? "",
    }),
  ],
  policy: { allowSignup: false },
});

export const accounts = new FederatedIdentityStoreAtscriptDb({
  table: db.getTable(AoothFederatedIdentity),
});

export const providerLogin = new FederatedLoginService({
  users,
  federated: accounts,
  policy: providers.policy,
});
```

An empty id or secret stops the server at the start. `stateSecret` must be the same on all instances; they need nothing else in common for this.

## 3. The button

<span id="the-login-form-s-sso-button"></span>

Name the provider in your sign-in class:

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
    return {
      ...(await super.resolveAlternateCredentials(ctx)),
      ssoProviders: [{ id: "google", label: "Google", icon: "i-simple-icons:google" }],
    };
  }
}
```

`id` is the id of the provider, `icon` [a CSS class](https://ui.atscript.dev/styling/icons) of your own. The [form components](./spa-components) draw the button "Continue with Google".

## 4. Register everything

```ts
import { FEDERATED_IDENTITY_STORE_TOKEN, OAuthController } from "@aooth/auth-moost";
import { FederatedLoginService, OAuthProviderRegistry } from "@aooth/idp";
import { accounts, providerLogin, providers } from "./providers";

app.setProvideRegistry(
  createProvideRegistry(
    [OAuthProviderRegistry, () => providers],
    [FederatedLoginService, () => providerLogin],
    [FEDERATED_IDENTITY_STORE_TOKEN, () => accounts],
  ),
);
app.registerControllers(OAuthController);
```

These lines come on top of those in [Wire the App](./setup). `OAuthController` has the routes to [connect accounts](./oauth-linking), and the one that Apple needs.

## Let everybody in {#signup}

Set `allowSignup: true`. A new account is active at once, and has no password. Return the columns that every user must have from `prepareUser()` in your sign-in class:

```ts
protected override prepareUser({ roles }: { roles: string[] }) {
  return { region: "North", roles };
}
```

- With permissions, `roles` is such a column. If one is missing, no account is made, and the sign-in is a `500`.
- `roles` is empty for these users, so they may do nothing until you give them a role. In an app **without** permissions, an account may do everything that a sign-in allows.
- Do not derive a role or a shop from `email` unless `emailVerified` is `true` as well. Both are in the argument.
- The method also runs for invites and sign-ups. In an invite, `roles` has the roles that it gives. An error that you throw here leaves no account.

[Which Account a Sign-In Gets](/idp/account-resolution) explains the user name of the account, and what happens when the address belongs to a user already.

## Only people of your company {#one-company}

Name the domains of your company, for every sign-in:

```ts
new GoogleProvider({
  clientId: process.env.GOOGLE_ID ?? "",
  clientSecret: process.env.GOOGLE_SECRET ?? "",
  emailDomains: ["shop.example"],
  allowSignup: true, // for the people of your company only
}),
```

Everybody else is refused, unless their Google account is connected with a user already. For Google, the end of the address alone is no proof: a private Google account can have it too, and Google itself [says so](https://developers.google.com/identity/openid-connect/openid-connect). Aooth therefore also checks the claim `hd`, which names the organization: enter its main domain, and each further domain of your addresses.

The setting counts only for a sign-in with Google. Somebody who leaves the company keeps the open session, and a password if they [set one](./recovery). So deactivate the account too, and end its sessions.

## When it fails {#errors}

Whatever goes wrong before the user is known, the browser ends at `/login?error=oauth`: the user said no, the ten minutes for the way there and back are over, another browser, a wrong token, no account, a locked or deactivated one. Show one text for all. A more exact one helps an attacker.

You find the reason on the server:

```ts
protected override resolveOAuthErrorRedirect(ctx: AuthWfCtx, reason: string) {
  console.warn(`Provider sign-in failed: ${reason}`);
  return super.resolveOAuthErrorRedirect(ctx, reason);
}
```

The reasons are `provider-denied`, `state`, `csrf`, `exchange`, `denied`, `needs-link`, `already-linked`, `account-state`, `provider-mismatch` (the code came back at the page of another provider) and `account-exists` (somebody has a value that must be unique, from [`prepareUser()`](#signup)), and for a provider with [`emailDomains`](./company-sign-in#errors) also `email-unavailable` and `email-not-trusted`.

## Without cookies {#without-cookies}

An app with [`enableCookie: false`](./cookies#tokens-in-the-body) gets its tokens in `data` of the last answer, as after a password. There is no redirect then, so the page itself decides where to go. The browser still needs one short cookie, `aooth_oauth`, for the way to the provider and back. So the button and the callback page must be in the same browser, on the same host as the server.

## Next steps

- [The Callback Page](./oauth-callback)
- <span id="needs-link-interactive-account-completion"></span>[Connect Provider Accounts](./oauth-linking): an address that has an account already
- [Which Account a Sign-In Gets](/idp/account-resolution)
- [Company Sign-In](./company-sign-in): business customers with their own provider, or with SAML
