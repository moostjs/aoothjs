---
description: A business customer asks for SSO or SAML - sign their people in with the company account over OpenID Connect, only with addresses of their own domains, find the right provider for each customer, take roles from groups, and use a bridge for SAML.
---

# Company Sign-In (SSO, SAML)

Business customers want their people to use the company account in your app, and no further password. Aooth does this over OpenID Connect. It does not speak SAML itself: for that you run a bridge.

## The answer to "Do you support SSO?" {#answer}

> Yes. Your people sign in with their company account over OpenID Connect. If your provider only offers SAML, that works too.

| The customer has                                                                                                                                                                                                                    | Do this                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Microsoft Entra ID, Okta, [AD FS since Windows Server 2016](https://learn.microsoft.com/en-us/windows-server/identity/ad-fs/overview/ad-fs-openid-connect-oauth-flows-scenarios), Keycloak, or another provider with OpenID Connect | [connect it directly](#set-up)                                                                 |
| Google Workspace                                                                                                                                                                                                                    | [connect it directly](#set-up), with the [issuer of Google](#providers)                        |
| only SAML, or an IT department that insists on it                                                                                                                                                                                   | [put a bridge in between](./company-saml). For your app it is one more OpenID Connect provider |

For a direct connection, ask the customer for four things: the _issuer_ (the address of their provider), a client id, a client secret, and the domains of their email addresses. Give them the redirect address `https://shop.example/auth/oauth/acme/callback`, with an id of your choice in place of `acme`.

## Set up a customer {#set-up}

Start with the set-up for [Google](./oauth): the table of connected accounts, the registration, and the [callback page](./oauth-callback). The page must send [`provider`](./oauth-callback#rules), or nobody gets in. Then each customer is one provider in `src/providers.ts`:

```ts
import { OAuthProviderRegistry, OidcProvider } from "@aooth/idp";

export const providers = new OAuthProviderRegistry({
  baseUrl: "https://shop.example",
  stateSecret: process.env.OAUTH_SECRET ?? "",
  providers: [
    new OidcProvider({
      id: "acme", // stored with every account: never change it
      issuer: "https://login.acme.example",
      clientId: process.env.ACME_ID ?? "",
      clientSecret: process.env.ACME_SECRET ?? "",
      emailDomains: ["acme.example"], // proven to belong to this customer
      allowSignup: true, // everybody whom Acme lets in gets an account
    }),
  ],
  policy: { allowSignup: false }, // for providers without a value of their own
});
```

| Option         | Default                                              | Meaning                                                                                   |
| -------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `emailDomains` | none: every address of the provider is believed      | the domains of the addresses that this provider may vouch for                             |
| `allowSignup`  | that of the [policy](/idp/account-resolution#policy) | who is unknown gets an account                                                            |
| `emailMatch`   | that of the policy                                   | what happens when somebody [has the address already](/idp/account-resolution#email-match) |

::: danger Set `emailDomains` for every customer
The administrator of Acme can create a user `boss@globex.example` there, and mark the address as verified. Without `emailDomains`, every address of this provider is believed, and Acme comes into the data of Globex. Leave it out only for a provider that proves addresses itself, or that you run.

Check that a domain belongs to the customer before you enter it, with a DNS record for example. Never enter a domain of a public mail service.
:::

- **Only the exact domain counts,** no subdomains and no patterns. Capital letters do not matter, and `müller.example` is the same as `xn--mller-kva.example`.
- **One domain, one provider.** The same domain at two providers, an empty list, `undefined`, or something that is no domain stops the server at the start with `INVALID_CONFIG`.

The providers are read when the server starts. A new customer needs a restart.

### What to know about the providers {#providers}

- **The ID token must have the address.** Aooth never asks the `userinfo` address of the provider. When it is missing, the customer has to add it to the ID token.
- **Entra ID:** the issuer is `https://login.microsoftonline.com/<tenant id>/v2.0`, with the id of this customer. With `common`, `organizations` or `consumers` any tenant could name any address: together with `emailDomains` they fail at the start with `INVALID_CONFIG`, and without it nobody can sign in. Entra does [not say whether an address is verified](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference#payload-claims): inside of the domains, Aooth takes it as the word of the customer's administrator. A client secret [ends after 24 months at the latest](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-credentials), and then nobody can sign in: note the date.
- **Google Workspace:** each customer needs a provider with an id of its own: `new OidcProvider({ id: "acme", issuer: "https://accounts.google.com", … })`. `GoogleProvider` always has the id `google`: with the domains of two customers in it, both would be one company for your app, and see each other's data. With `emailDomains` Aooth also checks the [claim `hd`](https://developers.google.com/identity/openid-connect/openid-connect), which names the organization: enter its main domain too. A private Google account with a company address does not count.
- **All others:** when the provider says that an address is **not** verified, it does not count. That can be an employee who typed the address of a colleague.

## Who may come in {#accounts}

A person is recognized by `id` and by the `subject` that the provider gives them, never by the address. So whoever is connected comes in, whatever their address is by now. For everybody else, with `emailDomains`:

| The address                                      | An account has it | What happens                                                                                                             |
| ------------------------------------------------ | ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| is missing, outside of the domains or unverified | is not looked up  | refused                                                                                                                  |
| counts                                           | yes               | the user [proves the account](./oauth-linking#needs-link-interactive-account-completion) once. `emailMatch` changes that |
| counts                                           | no                | a new account, or refused without `allowSignup`                                                                          |

Guests in the customer's directory are refused by this, because their address is outside. A new address from outside does not replace the proven one of a connected account either.

**On the settings page,** only a user whose account has the address that the provider names can [connect it](./oauth-linking#connect). Everybody else ends at `/login?error=oauth`. Otherwise the administrator of Acme could connect an identity of Acme to the account of anybody who opens a link.

Choose for each customer:

| Who gets in                                       | Settings                                                                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| everybody whom the customer lets in               | `allowSignup: true`                                                                                                    |
| people with an account, invited by you or by them | `allowSignup: false`. At the first company sign-in they enter their password once                                      |
| the same, without that question                   | `allowSignup: false`, `emailMatch: "auto-link-if-verified"`. Read [what it needs](/idp/account-resolution#email-match) |
| only who is connected already                     | `allowSignup: false`, `emailMatch: "create-separate"`                                                                  |

::: tip When an address goes to somebody else
A new employee can get the address of one who has left. With `auto-link-if-verified` they land in the old account. Delete it, or change its user name, before.
:::

- **A public button beside the company providers,** such as "Continue with Google", can still bring an address of a company domain: somebody who has left Acme may have a private Google account with their old address. The default `emailMatch` asks them for a proof. Never use `auto-link-if-verified` for such a button, neither in its options nor through `trustEmailVerifiedFrom`: it would let them into the account that has this address.
- **Capital letters in an address:** providers send `Ana@acme.example` as well as `ana@acme.example`. On a database that compares letters exactly, such as SQLite, the existing account is then not found, and a second one with a look-alike name can appear. Mark the columns of the user name and the address with `@normalize.lowercase`: [Upper and lower case](/user/find-users#lower-case).

## Find the right provider {#find}

`OAuthController` has a route that sends the browser to the provider with this domain in its `emailDomains`:

```http
GET /auth/oauth/start?domain=acme.example&redirect=/orders
```

There are two ways to use it:

- **By link.** Give the customer this address for their intranet, or put it behind a button.
- **By address.** The login page has a field "Company email" and a button. Send only the domain, so that no address ends up in your logs:

  ```ts
  export function companySignIn(email: string) {
    const domain = email.split("@").at(-1) ?? "";
    location.assign(`/auth/oauth/start?domain=${encodeURIComponent(domain)}`);
  }
  ```

| Parameter  | Meaning                                                                                                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domain`   | one of the `emailDomains`                                                                                                                                   |
| `redirect` | a path of your site for afterwards. Anything else becomes `/`                                                                                               |
| `authz`    | only for a [sign-in for another app](./authorization-server): when your login page was opened with `?authz=…`, pass it on, or the user ends in your own app |

Somebody who is signed in goes straight to `redirect`, without a new sign-in. To change the account, they sign out first. An unknown domain leads to `/login?error=oauth`, and so does a provider that cannot be reached. A subclass changes that path with `loginPath()`.

::: warning A stranger can find out who your customers are
Whoever tries `acme.example` sees whether it is a customer, and which provider they use. Nobody gets a list. If even that is too much, override `start()` in a subclass of `OAuthController` so that it always redirects to `/login`, and start the sign-in with a route of your own, under a name that nobody can guess: `return this.begin("acme", redirect, undefined)`.

Do not add the customers to `ssoProviders` of the login form: every visitor could read the list there.
:::

::: warning Another page can start the sign-in too
The administrator of a company can lead a visitor who has no live session, also one whose access token has just run out, through `/auth/oauth/start` into an account of that company, and wait for what they enter there. So show on every page who is signed in.
:::

## Keep the customers apart, with roles from groups {#roles}

The user table gets a column that says to which customer an account belongs. Use it in the [filter of your roles](/arbac/builder), such as `filter: { company: user.company }`:

```atscript
// in the model User, src/shop.as
@arbac.attribute
company?: string
```

This class fills it, and translates the groups of the customer into your roles. Use it in place of `FederatedLoginService` in `src/providers.ts`:

```ts
// src/company-login.ts
import { FederatedLoginService, type NormalizedProfile, type ResolveUserOptions } from "@aooth/idp";
import { users } from "./db";
import type { User } from "./shop.as";

// id of the provider: group of the customer: role in your app
export const companyRoles: Record<string, Record<string, string>> = {
  acme: { "shop-sales": "sales" },
};

export class CompanyLogin extends FederatedLoginService<User> {
  override async resolveUser(profile: NormalizedProfile, options?: ResolveUserOptions<User>) {
    // A provider without domains belongs to no customer
    if (!profile.accountPolicy?.emailDomains) return super.resolveUser(profile, options);
    const company = profile.provider;
    const roles = companyRoles[company] ?? {};

    const outcome = await super.resolveUser(profile, {
      prepare: async () => ({ ...(await options?.prepare?.()), company }),
    });
    if (outcome.kind === "denied") return outcome;

    const asksForProof = outcome.kind === "needs-link";
    const user = await users.getUser(asksForProof ? outcome.candidateUserId : outcome.userId);
    if (user.company !== company) {
      return { kind: "denied" as const, reason: "signup-disabled" as const }; // of somebody else
    }
    if (asksForProof) return outcome;

    const { groups, roles: appRoles } = profile.raw as { groups?: unknown; roles?: unknown };
    const names = [groups, appRoles].filter(Array.isArray).flat();
    const given = Object.keys(roles).filter((name) => names.includes(name));
    await users.update(user.id, { roles: given.map((name) => roles[name]) });
    return outcome;
  }
}
```

- **Never take the name of a role from the token.** With the list, a customer who names a group `admin` gets nothing.
- **Each sign-in sets the roles anew.** Whatever you gave by hand is replaced. A change in the customer's directory counts from the next sign-in on.
- **Accounts from before** need the id in `company` first. An account without it stays closed for the customer's provider. After the [proof](./oauth-linking#needs-link-interactive-account-completion) they get their roles at the next sign-in.
- **When a person moves from one customer to another,** change `company`, and both the user name and the address column of the account. An address of the old company that stays there lets the old company still connect its own identity to the account. Also [disconnect](./oauth-linking#after-a-takeover) the old one.
- **Entra ID** puts ids into `groups`, no names, and [leaves the claim out for users with more than 200 groups](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference#groups-overage-claim). Better let the customer create [app roles](https://learn.microsoft.com/en-us/entra/identity-platform/howto-add-app-roles-in-apps): they arrive in `roles`, with the names that you agreed on.
- **Okta:** which claims an ID token has depends on the settings of the customer. Look at `profile.raw` of a first sign-in.
- **The claim must be a list.** A single text is ignored here on purpose: `"shop-sales-guests".includes("shop-sales")` is true.

### Close the other ways in {#only-way}

A new account has the address as its user name. So its owner could set a password by ["Forgot password"](./recovery), and go on using it after they have left the company. This check lets the people of a customer in through their provider only:

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async afterLogin(ctx: AuthWfCtx) {
    const user = (await this.users.getUser(ctx.subject!)) as User;
    if (user.company && user.company !== ctx.oauth?.provider) {
      throw new HttpError(403, "Use the sign-in of your company");
    }
  }
}
```

The second factor is the task of the customer's provider then. If your [rule](./mfa-policy) asks for one too, return the mode `"disabled"` when `ctx.oauth` is set.

## When somebody leaves {#leaving}

The customer disables the account in their directory. From then on **no new** sign-in works, but nobody tells your app, and an open session goes on.

- **Limit the sessions.** With this setting everybody goes to the provider again after 12 hours. For somebody who is still signed in there, that is one redirect. It holds for all users of your app:

  ```ts
  refresh: { ttl: 12 * 60 * 60_000, rotation: "always" }, // in new AuthCredential({ … })
  ```

- **End it at once,** when the customer calls:

  ```ts
  await users.deactivateAccount(id);
  await auth.revokeAllForUser(id); // personal access tokens too
  ```

  The account then stays closed, also when the provider lets the person in.

## A customer with SAML {#saml}

A bridge is a server of your own that speaks SAML with the customer and OpenID Connect with your app. For your app the customer is one more `OidcProvider`, and everything on this page stays the same. [SAML Through a Bridge](./company-saml) shows each step with Keycloak.

## What is not possible {#limits}

| The customer asks for                            | The answer                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a tile in the company portal ("IdP-initiated")   | An answer that your app did not ask for is refused, by the bridge too. Let the tile open your link `/auth/oauth/start?domain=…` instead. Whoever is signed in there sees only redirects. Okta calls this field [Initiate login URI](https://help.okta.com/oie/en-us/content/topics/apps/apps_app_integration_wizard_oidc.htm) |
| one sign-out for everything ("single logout")    | Signing out of your app does not end the session at the provider, nor the other way round. Keep the [sessions short](#leaving)                                                                                                                                                                                                |
| accounts created and removed from there ("SCIM") | Accounts are made at the first sign-in. Nobody tells your app that somebody has left: keep the sessions short, or give the customer a page of yours to deactivate people                                                                                                                                                      |

## When it fails {#errors}

The browser ends at `/login?error=oauth`. [Write the reason to your log](./oauth#errors):

| Reason              | Usual cause                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `email-unavailable` | no address in the ID token                                                                                                                                                            |
| `email-not-trusted` | the address is outside of `emailDomains`, or the provider says that it is not verified. On the settings page: it is not an address of this user. For Google: no `hd` of these domains |
| `denied`            | the person has no account, and `allowSignup` is off; an account without the right `company`                                                                                           |
| `needs-link`        | an account has the address, and its owner did not prove it, or has [nothing to prove it with](./oauth-linking#needs-link-interactive-account-completion)                              |
| `provider-mismatch` | the callback page does not send [`provider`](./oauth-callback#rules), or the code came from another provider than the one that was asked: perhaps an attack                           |
| `exchange`          | the client secret is wrong or has ended                                                                                                                                               |
| `account-state`     | the account is deactivated or locked in your app                                                                                                                                      |

If the browser never gets to the provider, look for `cannot start` in the log: the provider cannot be reached, or `issuer` is not written exactly as in [its document](/idp/providers#oidc). Without such a line, no provider has this domain.

## Next steps

- [SAML Through a Bridge](./company-saml)
- [The Callback Page](./oauth-callback)
- [Which Account a Sign-In Gets](/idp/account-resolution)
- [Write a Role](/arbac/builder)
