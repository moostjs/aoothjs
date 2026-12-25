<p align="center">
  <a href="https://aooth.moost.org">
    <img src="https://aooth.moost.org/logo.svg" alt="Aooth" width="120" />
  </a>
</p>

<h1 align="center">@aooth/auth</h1>

<p align="center">
  Sessions and tokens for TypeScript servers: in a database, Redis, memory or JWT, with refresh tokens, rate limits and one-time links. Works with or without Moost.
</p>

<p align="center">
  <a href="https://aooth.moost.org/auth/"><strong>Documentation →</strong></a>
</p>

---

## Install

```bash
npm install @aooth/auth @aooth/user
```

## Example

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

const auth = new AuthCredential({
  store: new CredentialStoreMemory(),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
});

const { accessToken, refreshToken } = await auth.issue("user-1");
const session = await auth.validate(accessToken); // null for a wrong or expired token
console.log(session?.userId);

const next = await auth.refresh(refreshToken!);
await auth.revokeAllForUser("user-1"); // sign out everywhere
console.log(await auth.validate(next.accessToken)); // null
```

| Path                      | What it has                                                     |
| ------------------------- | --------------------------------------------------------------- |
| `@aooth/auth/atscript-db` | stores for SQL and MongoDB                                      |
| `@aooth/auth/redis`       | stores for Redis                                                |
| `@aooth/auth/client`      | `createAuthedFetch()`, which refreshes a session in the browser |
| `@aooth/auth/authz`       | parts of an authorization server, for the sign-in of other apps |

## Documentation

- [Sessions without Moost](https://aooth.moost.org/auth/plain-node)
- [Issue and check](https://aooth.moost.org/auth/credentials)
- [Refresh](https://aooth.moost.org/auth/refresh)
- [Which store](https://aooth.moost.org/auth/stores)
- [One-time links](https://aooth.moost.org/auth/magic-links)
- [Password reset](https://aooth.moost.org/auth/password-reset)
- [API](https://aooth.moost.org/api/auth)

## License

MIT
