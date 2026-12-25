---
description: Every export of @aooth/login-client - authorize() signs a user in through the browser and returns a token to a command line tool, with an example, all options and all errors.
---

# @aooth/login-client

Signs a user in to a command line tool. It opens the browser, waits on a free port of `127.0.0.1`, and exchanges the code for a token. It has no dependencies and needs Node.js 18 or newer. Guide, with the server side: [Sign In from a CLI](/moost/authz-cli).

```bash
npm install @aooth/login-client
```

```js
import { authorize, AuthorizeError } from "@aooth/login-client";

try {
  const { accessToken, userId } = await authorize({
    authorizeUrl: "https://shop.example/auth/authorize",
    tokenUrl: "https://shop.example/auth/token",
    statusUrl: "https://shop.example/auth/status",
    onUrl: (url) => console.log(`If no browser opens, open this address:\n${url}`),
  });
  console.log(`Signed in as ${userId}`);
  // Keep `accessToken` in the keychain, or in a file that only this user can read
} catch (error) {
  if (!(error instanceof AuthorizeError)) throw error;
  console.error(`Sign-in failed: ${error.code}`);
  process.exitCode = 1;
}
```

::: warning The token is not stored
`authorize()` only returns it. It can do all that the user can do, so write it to a file with the mode `0600`, never into the folder of a project.
:::

## `authorize(opts)` {#authorize}

```ts
function authorize(opts: AuthorizeOptions): Promise<AuthorizeResult>;
```

One sign-in. It creates `state` and the PKCE pair itself, and checks that the answer belongs to them.

### `AuthorizeOptions` {#authorizeoptions}

| Option         | Default   | Meaning                                                                                                                                                         |
| -------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorizeUrl` | required  | `GET /auth/authorize` of your server                                                                                                                            |
| `tokenUrl`     | required  | `POST /auth/token` of your server                                                                                                                               |
| `onUrl`        | none      | is called with the address of the sign-in, before the browser opens                                                                                             |
| `openBrowser`  | `true`    | `false` only calls `onUrl`                                                                                                                                      |
| `statusUrl`    | none      | is asked with the new token, to check it. `GET /auth/status` also tells the `userId`                                                                            |
| `scope`        | none      | a list of scopes to ask for                                                                                                                                     |
| `timeoutMs`    | 5 minutes | how long to wait for the browser                                                                                                                                |
| `signal`       | none      | an `AbortSignal` to stop earlier                                                                                                                                |
| `clientId`     | none      | only for a server that knows your tool by an id. With the [policy for command line tools](/moost/authz-cli#the-server) leave it out, or the exchange is refused |

The browser must run on the same computer as the tool.

### `AuthorizeResult` {#authorizeresult}

| Field         | Meaning                                                          |
| ------------- | ---------------------------------------------------------------- |
| `accessToken` | send it as `Authorization: Bearer <accessToken>`                 |
| `expiresIn`   | seconds until it expires, if the server tells it                 |
| `idToken`     | an identity token, if the server sent one. It is **not** checked |
| `userId`      | from the answer of the server, or from `statusUrl`               |

If the server also sends a refresh token, it is dropped. When the token has expired, sign in again.

## `AuthorizeError` {#authorizeerror}

An `Error` with a `code` of the type `AuthorizeErrorCode`:

| `code`                | What happened                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `provider_denied`     | the server sent an error back, for example because the user clicked "Deny"                                                 |
| `state_mismatch`      | the answer belongs to another sign-in                                                                                      |
| `exchange_failed`     | the server refused the code, answered without a token, or could not be reached. Also when `signal` stops it at this moment |
| `timeout`             | no answer within `timeoutMs`, or `signal` stopped the wait                                                                 |
| `status_check_failed` | `statusUrl` did not answer with a success                                                                                  |
