---
description: Continue with Google in a plain Node.js server - the way to the provider and back, the checks before the session, and connecting an existing account.
---

# Use It Without Moost

You add two routes to the server of [Use It Without Moost](/auth/plain-node) for sessions: one sends the browser to Google, the other takes it back. `auth`, `users` and the cookie functions come from there.

```bash
npm install @aooth/idp
```

At Google, enter `http://localhost:3000/auth/google/callback` as the redirect address.

## 1. The provider

```ts
// src/providers.ts
import { FederatedLoginService, GoogleProvider, OAuthProviderRegistry } from "@aooth/idp";
import { FederatedIdentityStoreMemory } from "@aooth/user";
import { users } from "./auth.ts";

export const providers = new OAuthProviderRegistry({
  baseUrl: "http://localhost:3000",
  callbackPathTemplate: "/auth/:provider/callback",
  stateSecret: process.env.OAUTH_SECRET ?? "", // openssl rand -base64 32
  providers: [
    new GoogleProvider({
      clientId: process.env.GOOGLE_ID ?? "",
      clientSecret: process.env.GOOGLE_SECRET ?? "",
    }),
  ],
  policy: { allowSignup: false }, // true: everybody with a Google account gets in
});

export const logins = new FederatedLoginService({
  users,
  federated: new FederatedIdentityStoreMemory(),
  policy: providers.policy,
});
```

## 2. To Google and back

```ts
// src/google.ts
import type { IncomingMessage, ServerResponse } from "node:http";
import { generateRandomState } from "@aooth/idp";
import { auth, users } from "./auth.ts";
import { readCookie, setTokens } from "./cookies.ts";
import { logins, providers } from "./providers.ts";

const google = providers.require("google");
const redirectUri = providers.redirectUri("google");
const flags = "Path=/auth; HttpOnly; Secure; SameSite=Lax";

export async function toGoogle(res: ServerResponse) {
  const random = generateRandomState();
  const { challenge, nonce } = providers.deriveSeededPkce(random);
  const state = await providers.signState({ random, provider: "google", redirect: "/" });
  const url = await google.authorizationUrl({
    redirectUri,
    state,
    nonce,
    codeChallenge: challenge,
  });
  res.setHeader("Set-Cookie", `oauth=${random}; Max-Age=600; ${flags}`);
  res.writeHead(302, { Location: url }).end();
}

export async function fromGoogle(req: IncomingMessage, res: ServerResponse) {
  try {
    const query = new URL(req.url ?? "", "http://localhost").searchParams;
    const { random, provider, redirect } = await providers.verifyState(query.get("state") ?? "");
    if (provider !== "google") throw new Error("The state is for another provider");
    if (readCookie(req, "oauth") !== random) throw new Error("This is another browser");

    const { verifier, nonce } = providers.deriveSeededPkce(random);
    const profile = await google.exchange({
      code: query.get("code") ?? "",
      redirectUri,
      codeVerifier: verifier,
      expectedNonce: nonce,
    });

    const result = await logins.resolveUser(profile);
    if (!("userId" in result)) throw new Error(`No sign-in: ${result.kind}`);
    const user = await users.assertCanSignIn(result.userId); // not locked, not deactivated
    const hasFactor = user.passkeys?.length || user.mfa.methods.some((m) => m.confirmed);
    if (hasFactor) throw new Error("Second factor needed");

    setTokens(res, await auth.issue(user.id));
    await users.recordLogin(user.id);
    res.appendHeader("Set-Cookie", `oauth=; Max-Age=0; ${flags}`);
    res.writeHead(302, { Location: redirect }).end();
  } catch (error) {
    console.warn("Google sign-in refused:", error);
    res.writeHead(302, { Location: "/login?error=google" }).end();
  }
}
```

## 3. The routes

In `src/server.ts`, add the import, and put the other lines first in the `try` block. The two functions write their answer themselves:

```ts
import { fromGoogle, toGoogle } from "./google.ts";

// first in the `try` block
const { pathname } = new URL(req.url ?? "", "http://localhost");
if (req.method === "GET" && pathname === "/auth/google") return await toGoogle(res);
if (req.method === "GET" && pathname === "/auth/google/callback") return await fromGoogle(req, res);
```

Keep the `await`. When Google cannot be reached, `toGoogle()` throws, and without it the error would stop the whole server.

The button is a link to `/auth/google`.

## Do not leave out a check {#checks}

| Line                | Without it                                                                                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verifyState()`     | anybody can make up a callback                                                                                                                                       |
| the cookie `oauth`  | an attacker sends Ana a link with **their** code. She is then signed in to their account, and enters her data there                                                  |
| `provider !== …`    | a provider under the control of somebody else gets the code of another one. Each callback address accepts the state of its own provider only                         |
| `expectedNonce`     | a stolen ID token from another sign-in is accepted                                                                                                                   |
| `assertCanSignIn()` | locked and deactivated users get in with Google                                                                                                                      |
| `hasFactor`         | Google is a way around the second factor. Ask for it here, with [`users.verifyMfa()`](/user/mfa) or a [passkey](/user/passkeys#second-factor), before `auth.issue()` |

The user sees one text for all errors. The reason is in your log.

For `redirect` pass a fixed path, as above. If you take it from the request, check that it is a path of your own site: a target such as `//evil.example` leads away from it.

## An address that has an account already {#needs-link}

`result.kind` is `needs-link` then, and `fromGoogle` refuses. The user signs in with the password, and connects Google afterwards:

1. Give `toGoogle()` a second parameter, `userId?: string`, and put it into the state: `signState({ random, provider: "google", redirect: "/", userId })`.
2. Add a `POST` route for signed-in users. It checks the password [with `reauthenticate()`](/user/change-password#confirm), and then calls `toGoogle(res, session.userId)`. Without the password, whoever sits at an unlocked laptop connects **their** Google account, and it stays a way in after every change of the password.

   Call the route with an HTML form, not with `fetch()`, because the answer leads the browser to Google. Read the body with `new URLSearchParams(text)`: `readJson()` ignores forms.

3. In `fromGoogle()`, take `userId` from `verifyState()` too, and add this before `resolveUser()`:

```ts
if (userId) {
  const session = await auth.validate(readCookie(req, "session"));
  if (session?.userId !== userId) throw new Error("Another user is signed in");
  await logins.linkIdentity({ provider, subject: profile.subject, userId, profile });
  return void res.writeHead(302, { Location: redirect }).end();
}
```

Pass the whole `profile`: the settings of the provider are in it. With [`emailDomains`](./providers#account-settings), `linkIdentity()` throws `EMAIL_NOT_TRUSTED` unless the address belongs to this very user.

## Before you publish it {#production}

- `FederatedIdentityStoreMemory` forgets the connections at a restart. Use `FederatedIdentityStoreAtscriptDb` from `@aooth/user/atscript-db`, or extend the abstract class `FederatedIdentityStore` for a database of your own. It must refuse a second row with the same `provider` and `subject`.
- Set `baseUrl` to your address with `https`, and register that one at Google.
- Apple sends the browser back with a `POST`, and without your cookie. This example does not cover that.

## Next steps

- [Which Account a Sign-In Gets](./account-resolution)
- [Providers](./providers)
- [Use Aooth Without Moost](/auth/plain-node)
