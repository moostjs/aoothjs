---
description: A fetch for the browser that renews an expired session and repeats the request, and tells you when the user must sign in again.
---

# Refresh in the Browser

`createAuthedFetch()` returns a `fetch` that renews the session when a request answers `401`, and then repeats the request. Your components do not notice.

```ts
// src/api.ts
import { createAuthedFetch } from "@aooth/auth/client";

export const api = createAuthedFetch({
  refreshPath: "/auth/refresh",
  onLogout: () => location.assign("/login"), // the session is over
  onRefreshError: () => showMessage("No connection. Try again."), // still signed in
});
```

```ts
import { api } from "./api";

const response = await api("/orders/query");
const orders = await response.json();
```

It is for sessions in [cookies](./plain-node#_3-cookies), which the browser sends by itself. Your code never sees a token. A client that sends an `Authorization` header must refresh on its own. The import `@aooth/auth/client` has no server code in it.

## What happens on a 401

1. The first failed request sends `POST` to `refreshPath`. Requests that fail meanwhile wait for the same answer.
2. After a good answer each request is sent once more, and you get that response.
3. Otherwise you get the first `401`, and one of the two functions is called, once for all waiting requests:

| The refresh answers                  | Called                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `400`, `401` or `403`                | `onLogout({ status })`: the user must sign in again                                                           |
| anything else, or there is no answer | `onRefreshError({ status })` or `({ error })`. The next `401` tries again. Do not go to the sign-in page here |

## Requests that must not go through it

::: warning Use the plain `fetch` for the sign-in
A wrong password is a `401` too. While an older refresh cookie still works, `api("/auth/login")` refreshes and sends the wrong password a second time. Each mistake then counts twice towards the [lock of the account](/user/lockout).
:::

- On the sign-in page itself, do not call `api` with an `onLogout` that goes to the sign-in page: the page would load again and again.
- A body that can be read only once, a `ReadableStream`, cannot be sent again, and neither can a `Request` object with a body: the second try throws a `TypeError`. Pass the address and the options, with text, `FormData` or a `Blob` as the body.

## Start the app

Ask once at the start if the user is signed in. In a Moost app the route is `GET /auth/status`:

```ts
import { api } from "./api";

export async function start() {
  const response = await api("/auth/status");
  if (response.ok) return showApp(await response.json());
  // onLogout has already left the page, or there is no connection:
  showRetry();
}
```

## Data for the time without a network {#offline}

If your app [works offline](https://db.atscript.dev/http/offline) with Atscript DB, tell its store who is signed in. Then nobody finds the rows of the user before:

```ts
// src/api.ts
import { createAuthedFetch } from "@aooth/auth/client";
import { Client } from "@atscript/db-client";
import { createOfflineStore } from "@atscript/db-client/offline";

export const offline = createOfflineStore();

export const api = createAuthedFetch({
  onLogout: async () => {
    await offline.setUser(null); // deletes everything on the device
    location.assign("/login");
  },
  onRefreshError: ({ error }) => {
    throw error ?? new Error("No connection"); // still signed in: use the device
  },
});

export const orders = new Client("/orders", { fetch: api, offline });
```

**Throw in `onRefreshError`.** Else the store gets the first `401`, takes it for the end of the session and deletes everything, only because the connection broke for a moment.

Then say who is signed in, before the first read:

```ts
export async function start() {
  try {
    const response = await api("/auth/status");
    if (!response.ok) return; // onLogout leaves the page
    const { userId } = await response.json();
    await offline.setUser(userId);
  } catch {
    // no connection: the app shows what is on the device
  }
  showApp();
}
```

- After a sign-in without a new page, call `await offline.setUser(userId)` too. In a Moost app the end of the [sign-in flow](/moost/workflows) has the `userId` in `data`.
- At sign-out, call `await offline.setUser(null)` before you leave the page. It works without a network.
- Can a user be in several tenants? Put the tenant into the name, ``setUser(`${tenant}:${userId}`)``, and call it again when the tenant changes.

What the server does: [Rows on the device of the user](/moost/db-read#offline).

## Options

| Option           | Default           | Meaning                                                                                                                                           |
| ---------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refreshPath`    | `"/auth/refresh"` | The real path of your refresh route, with its prefix, such as `/api/auth/refresh`. The [refresh cookie](/moost/cookies) is sent only to that path |
| `onLogout`       | none              | The session is over                                                                                                                               |
| `onRefreshError` | none              | The refresh failed for now                                                                                                                        |
| `logoutOn`       | `"auth-failure"`  | `"any-failure"` calls `onLogout` for every failed refresh, also without a connection                                                              |
| `refreshOn`      | `[401]`           | Status codes that start a refresh                                                                                                                 |
| `fetch`          | the global one    | Another `fetch`, for tests or a server                                                                                                            |

The result has the type of `fetch`, so you can give it to any client that accepts one. Every request is sent with `credentials: "include"`. For another origin the server must allow that with [CORS](https://moost.org/webapp/headers#cors).

## Next steps

- [Refresh Tokens](./refresh): what the server does
- [Sign-Out, Refresh and Status](/moost/controllers): the routes in a Moost app
- [Cookies and CSRF](/moost/cookies)
