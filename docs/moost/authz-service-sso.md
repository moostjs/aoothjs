---
description: Sign in to your other services with the accounts of your main app - keys, the list of services, name and email, and the configuration of the other side.
---

# Sign In to Your Other Services

Your shop has the accounts. The billing service should not have its own: its login page gets a button "Sign in with Shop". The shop tells it who the user is, in a signed _ID token_, as Google would do.

## 1. Make a key {#key}

The shop signs with a private key, and the services check with the public one:

```bash
mkdir keys
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out keys/id-token.key
openssl pkey -in keys/id-token.key -pubout -out keys/id-token.pub
```

Keep `id-token.key` out of git. All instances of the shop need the same pair.

## 2. The shop {#shop}

```ts
// src/services.ts
import { readFileSync } from "node:fs";
import {
  IdTokenSigner,
  OidcClaimsResolver,
  RegisteredClientPolicy,
  scopeGrants,
} from "@aooth/auth/authz";
import { AuthorizeController } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import { users } from "./db";

// Which services may sign in
export const services = new RegisteredClientPolicy({
  clients: [
    {
      clientId: "billing",
      clientName: "Shop Billing", // the user reads this
      type: "confidential",
      clientSecret: process.env.BILLING_SECRET,
      redirectUris: ["https://billing.example/auth/oauth/shop/callback"],
      scopes: ["openid", "email", "profile"],
    },
  ],
});

const signer = new IdTokenSigner({
  issuer: "https://shop.example/auth",
  kid: "2026-01", // the name of this key
  privateKey: readFileSync("keys/id-token.key", "utf8"),
  publicKey: readFileSync("keys/id-token.pub", "utf8"),
});

// What the services learn about a user, besides the id
class ShopClaims extends OidcClaimsResolver {
  async resolveClaims(userId: string, scope: string | undefined) {
    const user = await users.getUser(userId);
    const claims: Record<string, unknown> = {};
    if (scopeGrants(scope, "profile")) claims.name = user.username;
    const email = user.account.verifiedEmail; // only an address that was proven
    if (scopeGrants(scope, "email") && email) {
      claims.email = email;
      claims.email_verified = true;
    }
    return claims;
  }
}
const claims = new ShopClaims();

@Inherit()
@Controller("auth")
export class ShopAuthorizeController extends AuthorizeController {
  protected override getIdTokenSigner() {
    return signer;
  }
  protected override getOidcClaimsResolver() {
    return claims;
  }
}
```

In the [common set-up](./authorization-server#set-up), use `services` as the policy, and register `ShopAuthorizeController` instead of `AuthorizeController`.

Services find everything else at `https://shop.example/auth/.well-known/openid-configuration`: the addresses, and the public key at `/auth/jwks`.

::: danger `email_verified` opens accounts in the other service
Billing may connect a user to an existing account with the same address. If the shop calls an address verified that somebody only typed, this person gets the account of its owner. So never set `email_verified` for a column that the user can fill in.
:::

### Options of a service

| Option             | Default        | Meaning                                                                                                                                                                    |
| ------------------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clientId`         | required       | the name of the service in the protocol                                                                                                                                    |
| `clientName`       | the `clientId` | the name on the [consent screen](./authz-consent)                                                                                                                          |
| `redirectUris`     | none           | where the user may be sent back to. The address must match exactly                                                                                                         |
| `redirectPrefixes` | none           | the same for all addresses below a path. Avoid it: one bad page below that path can catch the codes                                                                        |
| `type`             | `"public"`     | `"confidential"`: the service has to prove itself with `clientSecret`. Use it for everything with a server                                                                 |
| `clientSecret`     | none           | a long random text, `openssl rand -base64 32`                                                                                                                              |
| `scopes`           | any scope      | what the service may ask for. The rest is left out silently                                                                                                                |
| `idToken`          | `true`         | it gets an ID token, if it asks for the scope `openid`                                                                                                                     |
| `accessToken`      | `false`        | it also gets an access token for the API of the shop                                                                                                                       |
| `tokenPolicy`      | –              | [kind, lifetime and refresh](./authz-tokens#refresh-token-grant) of the access token. By default the kind is `"oauth-client"`, and the lifetime that of your access tokens |

A `clientSecret` without `type: "confidential"`, or the other way round, stops the server at the start. So does an empty `BILLING_SECRET`.

::: warning `accessToken: true` hands over the account
With this token the service can do in the shop all that the user can do, whatever `scopes` says. Leave it off if the service only needs to know who the user is. Else [limit the token](./authz-connector-access).
:::

## 3. The billing service {#other-side}

For billing, the shop is a provider like Google:

```ts
import { OidcProvider } from "@aooth/idp";

export const shop = new OidcProvider({
  id: "shop",
  issuer: "https://shop.example/auth",
  clientId: "billing",
  clientSecret: process.env.BILLING_SECRET!,
});
```

Set it up as on [Sign In with Google, GitHub or Apple](./oauth). The `id` is a part of the address in `redirectUris`. Billing makes an account for each new user of the shop, unless you [say otherwise](/idp/account-resolution).

- **`issuer` is the same text on both sides,** without a slash at the end.
- **Use `subject` to recognize a user,** never the email. It is the user id of the shop, which stays the same.
- A service that does not use Aooth can take any OpenID Connect library. It must use PKCE with `S256`, and send the secret in the body of the request (`client_secret_post`).

## Change the key {#new-key}

`IdTokenSigner` has one key. Make a new pair, give it a **new `kid`**, and restart all instances at about the same time. The services fetch the new key when they see the new name. For up to 30 seconds a sign-in can still fail, if a service fetched the keys just before. Nobody who is signed in notices: an ID token is read once, right after the sign-in, and is valid for 5 minutes (`ttlSec`).

## When it fails {#errors}

| What you see                                                       | Reason                                                                                   |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `400` "invalid request" on `/auth/authorize`                       | unknown `clientId`, or an address that is not in `redirectUris`                          |
| `401 invalid_client` from `/auth/token`                            | wrong secret, or the code belongs to another service                                     |
| `400 invalid_request` from `/auth/token`, after a complete sign-in | the service did not ask for `openid`, and `accessToken` is off: there is nothing to give |
| `500 server_error` from `/auth/token`                              | `getIdTokenSigner()` is missing                                                          |
| `404` on the discovery document                                    | the same, or `AuthorizeController` is registered instead of your subclass                |

## Next steps

- [Consent and Existing Sessions](./authz-consent): skip the password when the user is signed in to the shop
- [Which Account a Sign-In Gets](/idp/account-resolution), for the other side
- [Stores and Refresh Tokens](./authz-tokens)
