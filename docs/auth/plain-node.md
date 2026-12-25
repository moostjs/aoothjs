---
description: A small Node.js server with sign-in, refresh and sign-out over cookies, with nothing but @aooth/auth and @aooth/user.
---

# Use It Without Moost

You build a server on `node:http` with four routes: sign in, who am I, refresh, sign out. The tokens are in cookies that no script of the page can read. With Express, Fastify or Hono the calls are the same, only reading the request differs.

You need Node.js 22.18 or newer, because the example runs TypeScript files directly.

## 1. Install

```bash
mkdir shop && cd shop && mkdir src
npm init -y
npm pkg set type=module
npm install @aooth/auth @aooth/user
```

## 2. Users and sessions

```ts
// src/auth.ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";
import { UserService, UserStoreMemory } from "@aooth/user";

export const users = new UserService(new UserStoreMemory());

export const auth = new AuthCredential({
  store: new CredentialStoreMemory(),
  accessTtl: 15 * 60_000, // 15 minutes
  refresh: { ttl: 30 * 24 * 60 * 60_000 }, // 30 days
});

const ana = await users.createUser("ana", "correct horse");
await users.activateAccount(ana.id); // a new account cannot sign in before this
```

Both stores are in memory and empty after a restart. For production see [Choose a Store](./stores) and [Where Users Are Stored](/user/stores).

## 3. Cookies

```ts
// src/cookies.ts
import type { IncomingMessage, ServerResponse } from "node:http";
import type { IssueResult } from "@aooth/auth";

const cookie = (name: string, value: string, path: string, until: number) =>
  `${name}=${value}; Path=${path}; Expires=${new Date(until).toUTCString()}; HttpOnly; Secure; SameSite=Lax`;

export function setTokens(res: ServerResponse, tokens: IssueResult) {
  res.setHeader("Set-Cookie", [
    cookie("session", tokens.accessToken, "/", tokens.accessExpiresAt),
    cookie("refresh", tokens.refreshToken!, "/auth", tokens.refreshExpiresAt!),
  ]);
}

export function clearTokens(res: ServerResponse) {
  res.setHeader("Set-Cookie", [cookie("session", "", "/", 0), cookie("refresh", "", "/auth", 0)]);
}

export function readCookie(req: IncomingMessage, name: string) {
  const pairs = (req.headers.cookie ?? "").split(/; */).map((pair) => pair.split("="));
  return pairs.find(([key]) => key === name)?.[1] ?? "";
}
```

Keep all three flags:

- `HttpOnly`: scripts of the page cannot read the token.
- `Secure`: it is sent over HTTPS only. Chrome, Firefox and curl make an exception for `http://localhost`.
- `SameSite=Lax`: a `POST` from another site comes without the cookie. So change data only in `POST`, `PUT`, `PATCH` and `DELETE`, never in `GET`.

The refresh token has the path `/auth`, so it is not sent with every request.

## 4. The routes

```ts
// src/routes.ts
import type { IncomingMessage, ServerResponse } from "node:http";
import { AuthError } from "@aooth/auth";
import { auth, users } from "./auth.ts";
import { clearTokens, readCookie, setTokens } from "./cookies.ts";

type Answer = [status: number, body: object];
type Body = Record<string, unknown>;

export async function login(res: ServerResponse, body: Body): Promise<Answer> {
  const { user, mfaRequired } = await users.login(String(body.name), String(body.password));
  if (mfaRequired) return [403, { error: "Second factor needed" }]; // ask for it here
  setTokens(res, await auth.issue(user.id));
  return [200, { name: user.username }];
}

export async function me(req: IncomingMessage): Promise<Answer> {
  const session = await auth.validate(readCookie(req, "session"));
  const user = session && (await users.getUser(session.userId));
  return user?.account.active ? [200, { name: user.username }] : [401, { error: "Not signed in" }];
}

export async function refresh(req: IncomingMessage, res: ServerResponse): Promise<Answer> {
  const guard = async ({ userId }: { userId: string }) => {
    const user = await users.getUser(userId);
    if (!user.account.active) throw new AuthError("INVALID_TOKEN");
  };
  setTokens(res, await auth.refresh(readCookie(req, "refresh"), { guard }));
  return [200, {}];
}

export async function logout(req: IncomingMessage, res: ServerResponse): Promise<Answer> {
  const session = await auth.validate(readCookie(req, "session"));
  if (session) await auth.revokeSession(session.userId, session.sessionId!);
  else await auth.revoke(readCookie(req, "refresh")); // the access token has expired
  clearTokens(res);
  return [200, {}];
}
```

## 5. The server

```ts
// src/server.ts
import { createServer, type IncomingMessage } from "node:http";
import { AuthError } from "@aooth/auth";
import { UserAuthError } from "@aooth/user";
import { login, logout, me, refresh } from "./routes.ts";

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers["content-type"] !== "application/json") return {};
  let text = "";
  for await (const chunk of req) if ((text += chunk).length > 10_000) return {};
  try {
    return Object(JSON.parse(text));
  } catch {
    return {};
  }
}

createServer(async (req, res) => {
  let [status, body]: [number, object] = [404, { error: "Not found" }];
  try {
    const route = `${req.method} ${req.url}`;
    if (route === "POST /auth/login") [status, body] = await login(res, await readJson(req));
    else if (route === "POST /auth/refresh") [status, body] = await refresh(req, res);
    else if (route === "POST /auth/logout") [status, body] = await logout(req, res);
    else if (route === "GET /me") [status, body] = await me(req);
  } catch (error) {
    const refused = error instanceof UserAuthError || error instanceof AuthError;
    if (!refused) console.error(error);
    [status, body] = refused ? [401, { error: "Not signed in" }] : [500, { error: "Server error" }];
  }
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}).listen(3000);
```

- `users.login()` says why it refused: no such user, wrong password, locked, not active. The client gets **one answer for all of them**, otherwise a stranger can find out who has an account.
- The sign-in takes only JSON. A form on another site cannot send that, so nobody can sign your visitor in to a foreign account.

## 6. Try it

```bash
node src/server.ts
```

```bash
curl http://localhost:3000/auth/login -c cookies.txt \
  -H "Content-Type: application/json" \
  -d '{"name": "ana", "password": "correct horse"}'

curl http://localhost:3000/me -b cookies.txt
```

Both answer `{"name":"ana"}`. In the browser, [`createAuthedFetch`](./client) calls `/auth/refresh` for you.

## Before you publish it

- A database or Redis for sessions and users, and [`hashAtRest`](./store-security).
- [Limits per address](./rate-limit) on `/auth/login` and `/auth/refresh`. An account is locked for 15 minutes after 10 wrong passwords, but that does not stop somebody who tries one password on many accounts.
- The [second factor](/user/mfa), if your users can have one.

## Next steps

- [Refresh Tokens](./refresh)
- [Password Reset](./password-reset)
