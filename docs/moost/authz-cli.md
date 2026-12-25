---
description: Sign in to a command line tool over the browser, as "gh auth login" does it - the server side, ten lines in the tool, lifetime, sign-out and errors.
---

# Sign In from a CLI

Your users type `shop login`. The browser opens, they sign in as always, and the tool has a token. No password is typed into the terminal.

## The server

Do the [common set-up](./authorization-server#set-up) first. The policy for command line tools is `LoopbackClientPolicy`:

```ts
import { LoopbackClientPolicy } from "@aooth/auth/authz";

const policy = new LoopbackClientPolicy({
  tokenPolicy: { kind: "cli-session", ttl: 7 * 24 * 60 * 60_000 }, // 7 days
});
```

It sends the user back only to the same computer: `127.0.0.1`, `[::1]` or `localhost`, with any port.

| In `tokenPolicy` | Meaning                                                                                                               | Without `tokenPolicy` |
| ---------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `kind`           | the [kind](/auth/api-tokens#kinds-of-tokens) of the token                                                             | `"cli-session"`       |
| `ttl`            | how long it is valid, in ms                                                                                           | 30 days               |
| `payload`        | [your own fields](/auth/credentials#keep-your-own-fields) of the token, for example to [limit it](/arbac/attenuation) | none                  |

If you give a `tokenPolicy`, name both `kind` and `ttl`. Without them the kind is `"oauth-client"`, and the lifetime is that of your [access tokens](/auth/credentials).

::: danger Any program on the computer can ask
A command line tool cannot keep a secret, so your server cannot know which program is asking. The user reads "A local application wants to sign in to your account" and decides. The token can do everything that the user can do. So choose a short `ttl`, and keep asking for the password: [`consent-only`](./authz-consent#consent-only) would leave one click between any program and the account.
:::

## The tool

```bash
npm install @aooth/login-client
```

It has no dependencies, and needs Node.js 18 or newer.

```js
// login.mjs
import { authorize } from "@aooth/login-client";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const server = "https://shop.example";

const { accessToken, expiresIn } = await authorize({
  authorizeUrl: `${server}/auth/authorize`,
  tokenUrl: `${server}/auth/token`,
  onUrl: (url) => console.log(`If no browser opens, open this address:\n${url}`),
});

const folder = join(homedir(), ".shop");
await mkdir(folder, { recursive: true, mode: 0o700 });
await writeFile(join(folder, "token"), accessToken, { mode: 0o600 }); // only for this user
console.log(`Signed in for ${Math.round(expiresIn / 86_400)} days`);
```

`authorize()` waits on a free port of the computer for the answer of the browser, checks that it belongs to this sign-in, and exchanges the code. All other requests of the tool send the token as `Authorization: Bearer …`.

- **Do not pass `clientId`.** Your server would refuse the exchange with a `401`.
- **There is no refresh token.** When the token has expired, the tool signs in again.
- **`openBrowser: false`** only prints the address. The browser must run on the same computer as the tool. On a server without a browser, in a container or in CI, use a [personal access token](/auth/api-tokens).

[@aooth/login-client](/api/login-client) lists all options.

## When it fails

`authorize()` throws an `AuthorizeError`. Look at its `code`:

| `code`                | What happened                                                               |
| --------------------- | --------------------------------------------------------------------------- |
| `provider_denied`     | the user clicked "Deny"                                                     |
| `timeout`             | nobody finished within 5 minutes (`timeoutMs`), or your `signal` stopped it |
| `state_mismatch`      | the answer belongs to another sign-in                                       |
| `exchange_failed`     | your server refused the code, or could not be reached                       |
| `status_check_failed` | `statusUrl` did not accept the token, if you set one                        |

## Sign out {#sign-out}

`POST /auth/logout` with the token ends it. Then delete the file:

```js
await fetch(`${server}/auth/logout`, {
  method: "POST",
  headers: { authorization: `Bearer ${token}` },
});
```

The user can also end it in the browser: `GET /auth/sessions?kind=cli-session` [lists the tools](./sessions#kinds), and `DELETE /auth/sessions/:sessionId` ends one. Without `kind`, the list does not show them.

::: warning Deactivating a user does not end the token at once
It gets no new tokens then, but this one works until it expires. Call `auth.revokeAllForUser(userId)` as well.
:::

## Next steps

- [Consent and Existing Sessions](./authz-consent)
- [Stores and Refresh Tokens](./authz-tokens)
- [Personal Access Tokens and CLI Sessions](/auth/api-tokens)
