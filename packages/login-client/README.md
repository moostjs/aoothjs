<p align="center">
  <a href="https://aooth.moost.org">
    <img src="https://aooth.moost.org/logo.svg" alt="Aooth" width="120" />
  </a>
</p>

<h1 align="center">@aooth/login-client</h1>

<p align="center">
  Signs a user in to a command line tool over the browser. No dependencies, Node.js 18 or newer.
</p>

<p align="center">
  <a href="https://aooth.moost.org/moost/authz-cli"><strong>Documentation →</strong></a>
</p>

---

## Install

```bash
npm install @aooth/login-client
```

## Example

```js
import { authorize, AuthorizeError } from "@aooth/login-client";

const server = "https://shop.example"; // an app with @aooth/auth-moost

try {
  const { accessToken, userId } = await authorize({
    authorizeUrl: `${server}/auth/authorize`,
    tokenUrl: `${server}/auth/token`,
    onUrl: (url) => console.log(`If no browser opens, open this address:\n${url}`),
  });
  console.log(`Signed in as ${userId}`);
  // send it as `Authorization: Bearer …`, keep it in a file that only this user can read
} catch (error) {
  if (!(error instanceof AuthorizeError)) throw error;
  console.error(`Sign-in failed: ${error.code}`);
}
```

`authorize()` waits on a free port of `127.0.0.1` for the answer of the browser, checks that it belongs to this sign-in (`state` and PKCE), and exchanges the code for a token. The browser must run on the same computer.

| Option         | Default   |                                                                                                 |
| -------------- | --------- | ----------------------------------------------------------------------------------------------- |
| `authorizeUrl` | required  | `GET /auth/authorize` of the server                                                             |
| `tokenUrl`     | required  | `POST /auth/token` of the server                                                                |
| `onUrl`        | none      | gets the address of the sign-in before the browser opens                                        |
| `openBrowser`  | `true`    | `false` only calls `onUrl`                                                                      |
| `statusUrl`    | none      | is asked with the new token, to check it, for example `GET /auth/status`                        |
| `scope`        | none      | a list of scopes to ask for                                                                     |
| `timeoutMs`    | 5 minutes | how long to wait for the browser                                                                |
| `signal`       | none      | an `AbortSignal` to stop earlier                                                                |
| `clientId`     | none      | only for a server that knows your tool by an id. For the usual command line set-up leave it out |

`error.code` is `provider_denied`, `state_mismatch`, `exchange_failed`, `timeout` or `status_check_failed`.

## Documentation

- [Sign in from a CLI, with the server side](https://aooth.moost.org/moost/authz-cli)
- [API](https://aooth.moost.org/api/login-client)

## License

MIT
