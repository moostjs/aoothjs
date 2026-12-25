---
description: Connect a business customer who only has SAML - run Keycloak or Ory Polis as a bridge to OpenID Connect, set it up step by step, and check the settings that keep it safe.
---

# SAML Through a Bridge

Aooth does not speak SAML. A bridge does: a server of your own that speaks SAML with the customer and OpenID Connect with your app. [Keycloak](https://www.keycloak.org) is the example here. The labels are those of its administration console. From the customer you need the metadata of their provider, as an address or an XML file, and the domains.

Set up your app first, as in [Company Sign-In](./company-sign-in). That page also says who may come in, how roles arrive, and what happens when somebody leaves.

## Set up the bridge {#set-up}

Run it at an address of its own, such as `https://login.shop.example`, as its [guide for production](https://www.keycloak.org/server/configuration-production) says, and back up its database: the `subject` of every user is made there. If it is lost, your app recognizes nobody.

1. **Manage realms → Create realm.** Make one realm per customer, here `globex`. The issuer then says for sure from which customer somebody comes.
2. **Identity providers → SAML v2.0.** Set the alias to `company`. Enter the address of the customer's metadata at **SAML entity descriptor**. If you got a file, turn **Use entity descriptor** off and choose it at **Import config from file**. Then **Add**.
3. On the page that follows, set **Sync mode** to **Force**, turn on **Trust Email**, and save. Without **Trust Email**, Keycloak says that no address is verified, and your app refuses everybody. With **Import**, Keycloak keeps the groups and the address of the first sign-in for ever.
4. Send the customer the link **SAML 2.0 Service Provider Metadata** from the same page. Their IT department enters it as a new SAML app.
5. **Mappers → Add mapper**, type **Attribute Importer**, once for each of `email`, `firstName`, `lastName` and `groups`. **Attribute Name** is the name in the customer's assertion, **User Attribute Name** is one of these four.
6. **Clients → Create client**, with the client id `shop`. Turn on **Client authentication** and **Require PKCE**. **Valid redirect URIs** is `https://shop.example/auth/oauth/globex/callback`. The secret is on the tab **Credentials**.
7. In this client: **Client scopes → shop-dedicated → Configure a new mapper → User Attribute.** Enter `groups` as **User Attribute** and as **Token Claim Name**, and turn on **Multivalued**. Without it, the claim is a single text.
8. **Authentication → browser**, the gear at **Identity Provider Redirector**: enter `company` as **Default Identity Provider**, and any name as **Alias**. Nobody sees a login page of Keycloak then.
9. **Realm settings → User profile → email**: take **User** out of **Who can edit?**

::: danger Do not skip step 9
Otherwise users can type an address themselves: on the account page of Keycloak, and at the first sign-in, if the assertion has none. With `ceo@globex.example` they are inside the domain of the customer, and your app takes it as proven.
:::

In your app the customer is one more provider, as in [Company Sign-In](./company-sign-in#set-up). The issuer is the address of the realm:

```ts
new OidcProvider({
  id: "globex",
  issuer: "https://login.shop.example/realms/globex",
  clientId: "shop",
  clientSecret: process.env.GLOBEX_SECRET ?? "",
  emailDomains: ["globex.example"],
  allowSignup: true,
}),
```

## Check the assertion {#assertion}

| Setting in Keycloak                                    | Check                                                                                                                                                                                                                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Validate Signatures**, **Want Assertions signed**    | both stay on. Without them anybody can write an assertion                                                                                                                                                                                                         |
| **NameID policy format**: `Persistent`                 | the customer must send a NameID that never changes. With `transient`, the second sign-in stops at "Account already exists". An address changes when somebody marries. If they have only that, set **Principal type** to an attribute, such as the employee number |
| **Metadata descriptor URL**                            | enter it, and turn on **Use metadata descriptor URL**. Keycloak then loads new certificates itself. Otherwise the day comes when all sign-ins end with "Invalid signature in response from identity provider"                                                     |
| **SSO Session Idle**, **SSO Session Max** of the realm | The defaults are 30 minutes and 10 hours. That long Keycloak lets a browser in again without asking the customer, also after the account was disabled there. Shorten it in **Realm settings → Sessions**                                                          |

## Ory Polis, the smaller bridge {#polis}

[Ory Polis](https://www.ory.com/docs/polis) does only this job, and has no users of its own. Each connection to a customer has a client id and a secret, which go into an `OidcProvider`. The issuer is the same for all: the address of Polis. It needs [keys for the ID token](https://www.ory.com/docs/polis/deploy/env-variables) (`OPENID_PRIVATE_KEY` and `OPENID_PUBLIC_KEY`), and the ID token has [`email`, `firstName` and `lastName`](https://www.ory.com/docs/polis/sso-flow). Look at `profile.raw` for the place where the groups arrive.

## Next steps

- [Company Sign-In](./company-sign-in)
- [When it fails](./company-sign-in#errors): the reasons in your log
