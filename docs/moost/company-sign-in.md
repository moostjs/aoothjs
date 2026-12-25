---
description: A business customer asks for SSO or SAML - sign their people in with the company account over OpenID Connect, find the right provider for each customer, take roles from groups, and use Keycloak or Ory Polis as a bridge for SAML.
---

# Company Sign-In (SSO, SAML)

Business customers want their people to use the company account in your app, and no further password. Aooth does this over OpenID Connect. It does not speak SAML itself: for that you run a bridge.

## The answer to "Do you support SSO?" {#answer}

> Yes. Your people sign in with their company account over OpenID Connect. If your provider only offers SAML, that works too.

| The customer has                                                                                                                                                                                                                    | Do this                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Microsoft Entra ID, Okta, [AD FS since Windows Server 2016](https://learn.microsoft.com/en-us/windows-server/identity/ad-fs/overview/ad-fs-openid-connect-oauth-flows-scenarios), Keycloak, or another provider with OpenID Connect | [connect it directly](#set-up)                                                        |
| Google Workspace                                                                                                                                                                                                                    | use the [Google provider and check the organization](./oauth#one-company)             |
| only SAML, or an IT department that insists on it                                                                                                                                                                                   | [put a bridge in between](#saml). For your app it is one more OpenID Connect provider |

For a direct connection, ask the customer for four things: the _issuer_ (the address of their provider), a client id, a client secret, and the domains of their email addresses. Give them the redirect address `https://shop.example/auth/oauth/acme/callback`, with an id of your choice in place of `acme`.

## Set up a customer {#set-up}

Start with the set-up for [Google](./oauth): the table of connected accounts, the registration, and the [callback page](./oauth-callback). These files change or are added.

The user table gets a column that says to which customer an account belongs:

```atscript
// in the model User, src/shop.as
@arbac.attribute
company?: string
```

```ts
// src/companies.ts
import { type ExchangeArgs, OidcProvider } from "@aooth/idp";

export interface Company {
  id: string; // stored with every account: never change it
  domains: string[]; // in lower case, and proven to belong to this customer
  roles: Record<string, string>; // group of the customer: role in your app
  issuer: string;
  clientId: string;
  clientSecret: string;
}

export const companies: Company[] = [
  {
    id: "acme",
    domains: ["acme.example"],
    roles: { "shop-sales": "sales" },
    issuer: "https://login.acme.example",
    clientId: process.env.ACME_ID ?? "",
    clientSecret: process.env.ACME_SECRET ?? "",
  },
];

export class CompanyProvider extends OidcProvider {
  constructor(private readonly company: Company) {
    super(company);
  }

  // An address counts only inside the domains of this customer
  override async exchange(args: ExchangeArgs) {
    const profile = await super.exchange(args);
    const domain = profile.email?.toLowerCase().split("@").at(-1) ?? "";
    return { ...profile, emailVerified: this.company.domains.includes(domain) };
  }
}
```

The next class decides who comes in, and with which roles:

```ts
// src/company-login.ts
import { FederatedLoginService, type NormalizedProfile, type ResolveUserOptions } from "@aooth/idp";
import { companies, type Company } from "./companies";
import { users } from "./db";
import type { User } from "./shop.as";

const denied = { kind: "denied", reason: "signup-disabled" } as const;

export class CompanyLogin extends FederatedLoginService<User> {
  override async resolveUser(profile: NormalizedProfile, options?: ResolveUserOptions<User>) {
    const company = companies.find(({ id }) => id === profile.provider);
    if (!company || !profile.emailVerified) return denied;

    const outcome = await super.resolveUser(profile, {
      prepare: async () => ({ ...(await options?.prepare?.()), company: company.id }),
    });
    if (!("userId" in outcome)) return outcome;

    const user = await users.getUser(outcome.userId);
    if (user.company !== company.id) return denied; // an account of somebody else
    await users.update(user.id, { roles: rolesOf(profile, company) });
    return outcome;
  }
}

function rolesOf(profile: NormalizedProfile, company: Company) {
  const { groups, roles } = profile.raw as { groups?: unknown; roles?: unknown };
  const names = [groups, roles].filter(Array.isArray).flat();
  return Object.keys(company.roles)
    .filter((name) => names.includes(name))
    .map((name) => company.roles[name]);
}
```

In `src/providers.ts`, use both:

```ts
export const providers = new OAuthProviderRegistry({
  baseUrl: "https://shop.example",
  stateSecret: process.env.OAUTH_SECRET ?? "",
  providers: companies.map((company) => new CompanyProvider(company)),
  policy: { allowSignup: true }, // CompanyLogin refuses everybody else
});

export const providerLogin = new CompanyLogin({
  users,
  federated: accounts,
  policy: providers.policy,
});
```

An account is made at the first sign-in. Its other required columns come from [`prepareUser()`](./oauth#signup).

If your app has a Google button too, `CompanyLogin` refuses it. Send such profiles to a second `FederatedLoginService` with a policy of its own, in place of the first `denied`.

### What to know about the providers {#providers}

- **The ID token must have it all.** Aooth never asks the `userinfo` address of the provider. When the address or the groups are missing, the customer has to add them to the ID token.
- **Entra ID:** the issuer is `https://login.microsoftonline.com/<tenant id>/v2.0`, with the id of this customer. The address with `common` fails with `INVALID_CONFIG`. A client secret [ends after 24 months at the latest](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-credentials), and then nobody can sign in: note the date.
- **Okta:** which claims an ID token has depends on the settings of the customer. Look at `profile.raw` of a first sign-in.

## Find the right provider {#find}

Aooth has no form for that. This route takes the domain of an address and sends the browser to the provider. `begin()` is the method behind the bundled routes:

```ts
// src/company.controller.ts
import { OAuthController, Public } from "@aooth/auth-moost";
import { Get, Query } from "@moostjs/event-http";
import { useResponse } from "@wooksjs/event-http";
import { Controller, Inherit } from "moost";
import { companies } from "./companies";

@Inherit()
@Controller("auth/oauth")
export class CompanyController extends OAuthController {
  @Get("start")
  @Public()
  async start(@Query("domain") domain = "", @Query("redirect") redirect?: string) {
    const company = companies.find(({ domains }) => domains.includes(domain.toLowerCase()));
    try {
      if (company) return await this.begin(company.id, redirect, undefined);
    } catch (error) {
      console.warn(`The provider of ${company?.id} does not answer`, error);
    }
    const response = useResponse();
    response.status = 302;
    response.setHeader("location", "/login?error=oauth");
    return "";
  }
}
```

Register it in place of `OAuthController`. There are two ways to use it:

- **By address.** The login page has a field "Company email" and a button. Send only the domain, so that no address ends up in your logs:

  ```ts
  export function companySignIn(email: string) {
    const domain = email.split("@").at(-1) ?? "";
    location.assign(`/auth/oauth/start?domain=${encodeURIComponent(domain)}`);
  }
  ```

- **By link.** Give each customer `https://shop.example/auth/oauth/start?domain=acme.example`, for their intranet. It can end with `&redirect=/orders`.

Do not add the customers to `ssoProviders` of the login form: every visitor could read your customer list there.

The list of companies is read when the server starts. A new customer needs a restart, also if you keep the list in a table.

## Who may come in {#accounts}

A person is recognized by `id` and by the `subject` that the provider gives them, never by the address. [Which Account a Sign-In Gets](/idp/account-resolution) has the general rules. With business customers, three more things count:

::: danger An address from a customer's provider proves nothing about your other customers
The administrator of Acme can create a user `boss@globex.example` there, and mark the address as verified. If your app trusts that, Acme comes into the data of Globex. So `CompanyProvider` ignores what the provider says about the address, and compares it with the domains of this one customer.
:::

- **Check that a domain belongs to the customer** before you enter it, with a DNS record for example. Never enter a domain of a public mail service.
- **People with an address outside of the domains are refused,** such as guests in the customer's directory. Add another domain only if it belongs to the customer too.
- **Accounts from before.** If the customer's people have accounts with a password already, write the id into `company` of these accounts first. At the first company sign-in they [prove the account](./oauth-linking#needs-link-interactive-account-completion) once with the old password. An account without the entry stays closed for the customer's provider.

`company` is also what keeps the data of the customers apart: use it in the [filter of your roles](/arbac/builder), such as `filter: { company: user.company }`.

### Close the other ways in {#only-way}

A new account has the address as its user name. So its owner could set a password by ["Forgot password"](./recovery), and go on using it after they have left the company. This check lets the people of a customer in through their provider only:

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";
import { companies } from "./companies";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async afterLogin(ctx: AuthWfCtx) {
    const user = (await this.users.getUser(ctx.subject!)) as User;
    const via = companies.find(({ id }) => id === ctx.oauth?.provider);
    if (via?.id !== (user.company ?? undefined)) {
      throw new HttpError(403, "Use the sign-in of your company");
    }
  }
}
```

The second factor is the task of the customer's provider then. If your [rule](./mfa-policy) asks for one too, return the mode `"disabled"` when `ctx.oauth` is set.

## Roles from groups {#roles}

`CompanyLogin` reads the claims `groups` and `roles`, and translates them with the list of this customer. It never takes the name of a role from the token: a customer who names a group `admin` gets nothing.

- **Each sign-in sets the roles anew.** Whatever you gave by hand is replaced. A change in the customer's directory counts from the next sign-in on.
- **Entra ID** puts ids into `groups`, no names, and [leaves the claim out for users with more than 200 groups](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference#groups-overage-claim). Better let the customer create [app roles](https://learn.microsoft.com/en-us/entra/identity-platform/howto-add-app-roles-in-apps): they arrive in `roles`, with the names that you agreed on.
- **The claim must be a list.** A single text is ignored here on purpose: `"shop-sales-guests".includes("shop-sales")` is true.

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

A bridge is a server of your own that speaks SAML with the customer and OpenID Connect with your app. [Keycloak](https://www.keycloak.org) is the example here. The labels are those of its administration console. From the customer you need the metadata of their provider, as an address or an XML file, and the domains.

Run it at an address of its own, such as `https://login.shop.example`, as its [guide for production](https://www.keycloak.org/server/configuration-production) says, and back up its database: the `subject` of every user is made there. If it is lost, your app recognizes nobody.

1. **Manage realms → Create realm.** Make one realm per customer, here `globex`. The issuer then says for sure from which customer somebody comes.
2. **Identity providers → SAML v2.0.** Set the alias to `company`. Enter the address of the customer's metadata at **SAML entity descriptor**. If you got a file, turn **Use entity descriptor** off and choose it at **Import config from file**. Then **Add**.
3. On the page that follows, set **Sync mode** to **Force**, and save. With **Import**, Keycloak keeps the groups and the address of the first sign-in for ever.
4. Send the customer the link **SAML 2.0 Service Provider Metadata** from the same page. Their IT department enters it as a new SAML app.
5. **Mappers → Add mapper**, type **Attribute Importer**, once for each of `email`, `firstName`, `lastName` and `groups`. **Attribute Name** is the name in the customer's assertion, **User Attribute Name** is one of these four.
6. **Clients → Create client**, with the client id `shop`. Turn on **Client authentication** and **Require PKCE**. **Valid redirect URIs** is `https://shop.example/auth/oauth/globex/callback`. The secret is on the tab **Credentials**.
7. In this client: **Client scopes → shop-dedicated → Configure a new mapper → User Attribute.** Enter `groups` as **User Attribute** and as **Token Claim Name**, and turn on **Multivalued**. Without it, the claim is a single text.
8. **Authentication → browser**, the gear at **Identity Provider Redirector**: enter `company` as **Default Identity Provider**, and any name as **Alias**. Nobody sees a login page of Keycloak then.
9. **Realm settings → User profile → email**: take **User** out of **Who can edit?**

::: danger Do not skip step 9
Otherwise users can type an address themselves: on the account page of Keycloak, and at the first sign-in, if the assertion has none. With `ceo@globex.example` they are inside the domain of the customer, and your app takes it as proven.
:::

In your app the customer is one more entry in `companies`. The issuer is the address of the realm:

```ts
{
  id: "globex",
  domains: ["globex.example"],
  roles: { "shop-sales": "sales" },
  issuer: "https://login.shop.example/realms/globex",
  clientId: "shop",
  clientSecret: process.env.GLOBEX_SECRET ?? "",
},
```

### Check the assertion {#assertion}

| Setting in Keycloak                                    | Check                                                                                                                                                                                                                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Validate Signatures**, **Want Assertions signed**    | both stay on. Without them anybody can write an assertion                                                                                                                                                                                                         |
| **NameID policy format**: `Persistent`                 | the customer must send a NameID that never changes. With `transient`, the second sign-in stops at "Account already exists". An address changes when somebody marries. If they have only that, set **Principal type** to an attribute, such as the employee number |
| **Metadata descriptor URL**                            | enter it, and turn on **Use metadata descriptor URL**. Keycloak then loads new certificates itself. Otherwise the day comes when all sign-ins end with "Invalid signature in response from identity provider"                                                     |
| **SSO Session Idle**, **SSO Session Max** of the realm | The defaults are 30 minutes and 10 hours. That long Keycloak lets a browser in again without asking the customer, also after the account was disabled there. Shorten it in **Realm settings → Sessions**                                                          |

### Ory Polis, the smaller bridge {#polis}

[Ory Polis](https://www.ory.com/docs/polis) does only this job, and has no users of its own. Each connection to a customer has a client id and a secret, which go into `companies`. The issuer is the same for all: the address of Polis. It needs [keys for the ID token](https://www.ory.com/docs/polis/deploy/env-variables) (`OPENID_PRIVATE_KEY` and `OPENID_PUBLIC_KEY`), and the ID token has [`email`, `firstName` and `lastName`](https://www.ory.com/docs/polis/sso-flow). Look at `profile.raw` for the place where the groups arrive.

## What is not possible {#limits}

| The customer asks for                            | The answer                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a tile in the company portal ("IdP-initiated")   | An answer that your app did not ask for is refused, by the bridge too. Let the tile open your link `/auth/oauth/start?domain=…` instead. Whoever is signed in there sees only redirects. Okta calls this field [Initiate login URI](https://help.okta.com/oie/en-us/content/topics/apps/apps_app_integration_wizard_oidc.htm) |
| one sign-out for everything ("single logout")    | Signing out of your app does not end the session at the provider, nor the other way round. Keep the [sessions short](#leaving)                                                                                                                                                                                                |
| accounts created and removed from there ("SCIM") | Accounts are made at the first sign-in. Nobody tells your app that somebody has left: keep the sessions short, or give the customer a page of yours to deactivate people                                                                                                                                                      |

## When it fails {#errors}

The browser ends at `/login?error=oauth`. [Write the reason to your log](./oauth#errors):

| Reason          | Usual cause                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| `denied`        | no address in the ID token, or one outside of the domains; an account of this address without the right `company` |
| `exchange`      | the client secret is wrong or has ended                                                                           |
| `account-state` | the account is deactivated or locked in your app                                                                  |

If `start` itself fails, the provider cannot be reached, or `issuer` is not written exactly as in [its document](/idp/providers#oidc).

## Next steps

- [The Callback Page](./oauth-callback)
- [Which Account a Sign-In Gets](/idp/account-resolution)
- [Write a Role](/arbac/builder)
