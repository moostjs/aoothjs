# Sign in from a command line tool

`@aooth/login-client` (no dependencies, Node.js 18 or newer) opens the browser, waits on a free port of `127.0.0.1` and returns a token. The server needs the [common set-up](authorization-server.md#common-set-up) with this policy:

```ts
import { LoopbackClientPolicy } from "@aooth/auth/authz";

export const policy = new LoopbackClientPolicy({
  tokenPolicy: { kind: "cli-session", ttl: 7 * 24 * 60 * 60_000 }, // give both
});
```

Without `tokenPolicy`: `cli-session`, 30 days. **Any program on the computer can ask, and the token can do all that the user can do**: a short `ttl`, and no `consent-only`.

```js
// login.mjs
import { authorize } from "@aooth/login-client";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const server = "https://shop.example";
const { accessToken } = await authorize({
  authorizeUrl: `${server}/auth/authorize`,
  tokenUrl: `${server}/auth/token`,
  onUrl: (url) => console.log(`If no browser opens, open this address:\n${url}`),
});
const folder = join(homedir(), ".shop");
await mkdir(folder, { recursive: true, mode: 0o700 });
await writeFile(join(folder, "token"), accessToken, { mode: 0o600 });
```

- **Do not pass `clientId`** with this policy: the exchange is a `401`.
- Options: `scope` (list), `statusUrl` (`/auth/status`, checks the token and gives `userId`), `timeoutMs` (5 min), `signal`, `openBrowser: false` (only prints the address).
- Result: `accessToken`, `expiresIn` (seconds), `userId?`, `idToken?` (**not** checked). No refresh token: sign in again.
- The browser must run on the same computer. Server, container, CI: a personal access token ([auth.md](auth.md)).
- `AuthorizeError.code`: `provider_denied` (the user clicked "Deny"), `state_mismatch`, `exchange_failed`, `timeout` (also a `signal` during the wait), `status_check_failed`.
- Sign out: `POST /auth/logout` with the token. In the browser: `GET /auth/sessions?kind=cli-session`, `DELETE /auth/sessions/:sessionId`.

Docs: https://aooth.moost.org/moost/authz-cli
