# Google, GitHub, Apple in a Moost app

A button on the sign-in form; who comes back goes through the rest of the [sign-in](workflows.md#sign-in): second factor, terms, session limit. The package `@aooth/idp`, its policy and other providers: [idp.md](idp.md).

**Decide first who gets an account: `policy.allowSignup` is `true` by default.** Then everybody with a Google account gets an account and a session, also when the sign-up flow is off.

## Set-up

1. At the provider, register the redirect address exactly: `https://shop.example/auth/oauth/google/callback`. It is a **page of your front end**.
2. Add the table `AoothFederatedIdentity` to the one list of `syncSchema()`.
3. Create the providers, name the button, register:

```ts
// src/providers.ts
import { FederatedLoginService, GoogleProvider, OAuthProviderRegistry } from "@aooth/idp";
import { FederatedIdentityStoreAtscriptDb } from "@aooth/user/atscript-db";
import { AoothFederatedIdentity } from "@aooth/user/atscript-db/federated-model.as";
import { db, users } from "./db";

export const providers = new OAuthProviderRegistry({
  baseUrl: "https://shop.example",
  stateSecret: process.env.OAUTH_SECRET ?? "", // openssl rand -base64 32, the same on all instances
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

```ts
// in the sign-in class
protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
  return {
    ...(await super.resolveAlternateCredentials(ctx)),
    ssoProviders: [{ id: "google", label: "Google", icon: "i-simple-icons:google" }],
  };
}
```

```ts
// in main.ts, on top of the wiring of getting-started.md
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

A missing id, secret or `stateSecret` stops the server at the start. `icon` is a CSS class of your front end: it comes from the server, so a tool that collects classes from your files (UnoCSS, Tailwind) needs it in its safelist.

## New accounts

- Active at once, no password. Required columns come from `prepareUser()` ([recovery-and-signup.md](recovery-and-signup.md#self-signup)); a missing one is a `500` and no account. `roles` is empty: they may do nothing until you give a role. In an app without permissions they may do everything.
- **The user name is the address if the provider says it is verified**, else `google:<subject>`. It is then also a name for "Forgot password".
- A provider that marks addresses as verified without a check (a directory of a partner) could make `ceo@shop.example`. Name the domains it may vouch for: `emailDomains` ([idp.md](idp.md#whose-addresses-count-and-who-gets-in)). Without domains to name, set `usernameStrategy` in the policy and `resolveFederatedEmailTrust(ctx, profile)` in the sign-in class: `checked.has(ctx.oauth?.provider ?? "") && super.resolveFederatedEmailTrust(ctx, profile)`.
- One company only: `new GoogleProvider({ …, emailDomains: ["shop.example"], allowSignup: true })`. It checks the claim `hd` too, not only the end of the address.

## The callback page

```vue
<script setup lang="ts">
import {
  AsConsentArray,
  AsCopy,
  AsPasskey,
  AsPasswordRules,
  AsQrCode,
  AsSsoProviders,
} from "@atscript/vue-aooth";
import { createDefaultTypes } from "@atscript/vue-form";
import { AsWfForm } from "@atscript/vue-wf";
import { api } from "./api"; // createAuthedFetch()

const { code, state, error } = Object.fromEntries(new URLSearchParams(location.search));
const provider = decodeURIComponent(location.pathname.split("/").at(-2) ?? ""); // …/google/callback
const types = createDefaultTypes();
const components = {
  AsConsentArray,
  AsCopy,
  AsPasskey,
  AsPasswordRules,
  AsQrCode,
  AsSsoProviders,
};
</script>

<template>
  <AsWfForm
    path="/auth/trigger"
    name="auth/login/flow"
    :input="{ provider, code, state, error }"
    :fetch="api"
    :types="types"
    :components="components"
  />
</template>
```

- No `persistToken` here ([forms.md](forms.md#the-page)). Same host as the server, with cookies: the way there and back needs the cookie `aooth_oauth`, for ten minutes, also when `enableCookie` is `false`.
- By hand: `{ "wfid": "auth/login/flow", "input": { "formData": { "provider", "code", "state" } } }` (or `error`), then forms as usual, then go to `next.action.target`. On `401` refresh and send the same once more; on `403 AOOTH_SESSION_REQUIRED` do not.
- **Always send `provider`, from the address of the page itself:** the server then refuses a code of one provider with the `state` of another. A provider with `emailDomains` lets nobody in without it. Keep `:provider` in a `callbackPathTemplate`.
- `404`? The path begins with `/auth/`: the proxy of the development server and the production server must answer a `GET` with the front end. Or set `callbackPathTemplate` in the registry (not for Apple, whose `POST` goes to `OAuthController` and is sent on to the page).
- Target: `/`, or `redirect` in the `formData` of the action `sso` (a path of your site).
- With `enableCookie: false` the tokens are in `data`, and there is no redirect.
- **Every failure ends at `/login?error=oauth`. Show one text.** The reason goes to `resolveOAuthErrorRedirect(ctx, reason)`: log it there.

## Connected accounts

- The address belongs to a user already: the user proves it with the password, or with a code to the confirmed email or phone factor; with neither the sign-in fails. No code to write; forms `proveControl`, `proveControlOtp`. Other rules: `emailMatch` in [idp.md](idp.md#policy).
- Settings page: a **navigation** (no `fetch`) to `GET /auth/oauth/google/link?redirect=/settings`. `GET /auth/oauth/identities` lists, `DELETE /auth/oauth/:provider/:subject` disconnects and **ends all sessions**. `409 LAST_SIGN_IN_METHOD` when there is no password and no passkey.
- **The link route asks for no password:** one minute at an unlocked laptop connects a stranger's account for good. Override `link()` in a subclass of `OAuthController`, and ask for a fresh sign-in: https://aooth.moost.org/moost/oauth-linking#connect
- It works only in the live session that started it: `401` or `403 AOOTH_SESSION_REQUIRED` otherwise. The owner gets a `security-alert` with `reason: "account-linked"`, through `deliver()`.
- **A new password disconnects nothing.** But a sign-in that still waits at a form ends when its provider account was disconnected. After a theft, and when you delete a user: `accounts.deleteAllForUser(userId)`.

## Company SSO and SAML

A business customer brings an own provider. With OpenID Connect (Entra ID, Okta, Keycloak): one `OidcProvider` per customer. Only SAML: a bridge in between, Keycloak or Ory Polis; for the app it is an `OidcProvider` too. Aooth has no SAML. Complete code and the settings of Keycloak: https://aooth.moost.org/moost/company-sign-in

- **Always set `emailDomains`,** with domains that are proven to belong to the customer. Else the provider of one customer can claim the account or the address of somebody at another one.
- Google Workspace: one `OidcProvider({ id: "acme", issuer: "https://accounts.google.com", … })` per customer. `GoogleProvider` has the fixed id `google`: two customers in it are one company.
- On the settings page only a user whose account has the address can connect such a provider.
- Who gets in: `allowSignup: true` everybody whom the customer lets in; `false` only people with an account, who prove it once, or are connected at once with `emailMatch: "auto-link-if-verified"`; `false` and `"create-separate"` only who is connected already.
- Which provider: `GET /auth/oauth/start?domain=acme.example&redirect=/orders` of `OAuthController`, public. It is the link for the portal of the customer, and the target of a field "Company email" (send only the domain). Pass `authz` on if the login page got one. Unknown domain or provider down: `/login?error=oauth`. With a live session it goes straight to `redirect`. A stranger who guesses a domain learns that it is a customer. No customers in `ssoProviders`: everybody sees that list.
- Keep the customer in a column of the user (`company`), set it in `prepare` in a subclass of `FederatedLoginService`, and refuse an account of another customer or of none, also the `candidateUserId` of `needs-link`. In `afterLogin(ctx)` compare it with `ctx.oauth?.provider`: else a password from "Forgot password" goes on working after the person has left.
- Roles: translate `groups` or `roles` of `profile.raw` with a list per customer, at each sign-in. Never use a name from the token as a role. Check `Array.isArray()`: `includes()` on a text finds parts of names.
- Only the ID token is read, never `userinfo`. The issuer of Entra ID has the tenant id, not `common`.
- Providers are fixed at the start of the server.
- Keycloak: one realm per customer, **Sync mode** `Force`, **Trust Email** on (else no address counts), a persistent NameID, and users may not edit `email` (Realm settings → User profile).
- Not possible: sign-in started by the provider, single logout, SCIM. Limit the sessions: `refresh: { ttl, rotation: "always" }`; when somebody leaves, `users.deactivateAccount(id)` and `auth.revokeAllForUser(id)`.

Docs: https://aooth.moost.org/moost/oauth · https://aooth.moost.org/moost/oauth-callback · https://aooth.moost.org/moost/oauth-linking · https://aooth.moost.org/moost/company-sign-in
