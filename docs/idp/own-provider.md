---
description: Connect a provider that Aooth does not know - two methods, a complete example for plain OAuth 2, and what you must check yourself.
---

# Write Your Own Provider

If your provider speaks OpenID Connect, you need no code: use [`OidcProvider`](./providers#oidc). For one with plain OAuth 2, write a class with an `id` and two methods:

```ts
// src/partner-provider.ts
import {
  type AuthorizationUrlArgs,
  type ExchangeArgs,
  type IdentityProvider,
  type NormalizedProfile,
  OAuthError,
} from "@aooth/idp";

const site = process.env.PARTNER_URL ?? "https://partner.example";
const clientId = process.env.PARTNER_ID ?? "";
const clientSecret = process.env.PARTNER_SECRET ?? "";

export class PartnerProvider implements IdentityProvider {
  readonly id = "partner";

  async authorizationUrl({ redirectUri, state, codeChallenge }: AuthorizationUrlArgs) {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "profile email",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return `${site}/oauth/authorize?${query}`;
  }

  async exchange({ code, redirectUri, codeVerifier }: ExchangeArgs): Promise<NormalizedProfile> {
    const token = await ask("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: codeVerifier,
      }),
    });
    const user = await ask("/api/me", {
      headers: { authorization: `Bearer ${token.access_token}` },
    });
    if (typeof user.id !== "number") throw new OAuthError("EXCHANGE_FAILED");
    return {
      provider: this.id,
      subject: String(user.id),
      ...(typeof user.email === "string" && {
        email: user.email,
        emailVerified: user.email_verified === true,
      }),
      raw: user,
    };
  }
}

async function ask(path: string, init: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(site + path, init);
  if (!response.ok) throw new OAuthError("EXCHANGE_FAILED");
  return (await response.json()) as Record<string, unknown>;
}
```

```ts
new OAuthProviderRegistry({ baseUrl, stateSecret, providers: [new PartnerProvider()] });
```

`authorizationUrl()` says where the browser goes, `exchange()` who came back. Aooth makes and checks `state` and `codeChallenge`: you only pass them on.

## What you must get right {#rules}

- **`subject` never changes** and is never given to somebody else. Take the number of the user, not the name or the address. Check that it is there: `String(undefined)` would be one account for everybody.
- **`emailVerified` is `true` only if the provider says so.** Leave it `false` when you do not know. It decides over the user name of a new account, and more: [Trust in an address](./account-resolution#email-trust).
- **Ask the provider over HTTPS,** with the token that you got for this code. Never take a user id or an address from the callback itself: the browser can write anything there.
- **Pass on `code_challenge` and `code_verifier`,** if the provider supports PKCE. Without it, somebody who gets hold of a code can use it.
- **Throw when in doubt.** Each error ends the sign-in. An [`OAuthError`](./account-resolution#errors) tells your log what it was.

`raw` can hold what you need in a rule of your own, such as the groups of a [company](/moost/company-sign-in#roles). It is never stored. This is also the place to keep the provider's access token, if your app wants to use it.

To change only a detail of an OpenID Connect provider, extend `OidcProvider` and override `normalize()`.

If your provider has its own rules for [who gets an account](./providers#account-settings), return them in the profile: `accountPolicy: { allowSignup: false }`.

::: warning `emailDomains` is not checked for you
Only the providers of Aooth compare the address with the list. In your own, compare it in `exchange()`, and return `emailVerified: false` for every address outside. Then also return `emailDomains` in `accountPolicy`: it refuses who has no verified address.
:::

## Next steps

- [Which Account a Sign-In Gets](./account-resolution)
- [Providers](./providers)
