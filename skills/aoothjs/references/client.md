# Refresh in the browser

`createAuthedFetch()` of `@aooth/auth/client` (no server code): a `fetch` for sessions in cookies. On a `401` it sends `POST` to the refresh route once for all waiting requests, and repeats each request once.

```ts
import { createAuthedFetch } from "@aooth/auth/client";

export const api = createAuthedFetch({
  refreshPath: "/auth/refresh", // the real path, with a prefix such as /api/auth/refresh
  onLogout: () => location.assign("/login"), // the refresh answered 400, 401 or 403
  onRefreshError: () => console.warn("No connection. Try again."), // still signed in
});
```

- **Not for the sign-in**: a wrong password is a `401` too, and would be sent and counted twice. Use the plain `fetch` there, and no `onLogout` that goes to the sign-in page on that page.
- Do not go to the sign-in page in `onRefreshError`: a server that is down would sign people out.
- A body that is a `ReadableStream`, or a `Request` with a body, cannot be sent twice. Pass the address and options.
- The cookies go to another origin only with CORS (`credentials: "include"` is set).
- A client with an `Authorization` header refreshes on its own: `POST /auth/refresh` with `{ "refreshToken": "…" }` answers with the new pair in the body. It must keep the new refresh token.
- Other options: `logoutOn: "any-failure"`, `refreshOn: [401]`, `fetch`.
- At the start of the app ask `api("/auth/status")` once.

## With `createOfflineStore()` of Atscript DB

`new Client("/orders", { fetch: api, offline })` with the `api` of this page: it refreshes first, so the store sees a `401` only when the session is over (then it empties itself). `await offline.setUser(userId)` after sign-in and after `/auth/status`; `await offline.setUser(null)` at sign-out or when `/auth/status` answers `401`, not without a connection.

Docs: https://aooth.moost.org/auth/client
