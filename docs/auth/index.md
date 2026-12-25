---
description: Keep users signed in with sessions and tokens - issue, check, refresh and end them, in memory, Redis, your database or JWT.
---

# Sessions and Tokens

After a user has proved who they are, `@aooth/auth` gives them a token, checks it with every request, and ends it when they sign out. It works in every Node.js server, with or without Moost. It does not know passwords or accounts: those are in [Users](/user/).

```bash
npm install @aooth/auth
```

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

const auth = new AuthCredential({
  store: new CredentialStoreMemory(), // lost at a restart, so for development only
  accessTtl: 15 * 60_000,
});

const { accessToken } = await auth.issue("ana-id"); // after Ana has signed in
await auth.validate(accessToken); // { userId: "ana-id", sessionId: "…", … }

await auth.revokeAllForUser("ana-id"); // sign out everywhere
await auth.validate(accessToken); // null
```

All times are in milliseconds.

In a Moost app the [sign-in flows](/moost/workflows), the [guard](/moost/auth-guard) and the [routes](/moost/controllers) make these calls for you. You choose the store and the options.

## Sessions

- [Sign In, Check, Sign Out](./credentials): the calls you need first, and what they do not check
- [Use It Without Moost](./plain-node): a small server with cookies
- [Refresh Tokens](./refresh): stay signed in for weeks with short access tokens
- [Refresh in the Browser](./client): a `fetch` that renews the session by itself
- [List and End Sessions](./sessions): the page "where you are signed in"
- [Limit Sessions per User](./session-limit)
- [Personal Access Tokens and CLI Sessions](./api-tokens): tokens for programs

## Stores

- [Choose a Store](./stores): what each can do, and what ends when
- [Store Sessions in Your Database](./store-database)
- [Store Sessions in Redis](./store-redis)
- [JWT and Encrypted Tokens](./tokens): no store, with a price
- [Protect Stored Tokens](./store-security): what somebody can do with a copy of your database
- [Write Your Own Store](./store-custom)

## Links, messages, limits

- [One-Time Links](./magic-links) and [Password Reset](./password-reset), when you build them yourself
- [Send Email and SMS](./delivery)
- [Limit Attempts](./rate-limit)
- [Errors](./errors)
- [API: @aooth/auth](/api/auth)
