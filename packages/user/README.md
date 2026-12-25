<p align="center">
  <a href="https://aooth.moost.org">
    <img src="https://aooth.moost.org/logo.svg" alt="Aooth" width="120" />
  </a>
</p>

<h1 align="center">@aooth/user</h1>

<p align="center">
  Accounts, passwords, second factors and locks for TypeScript servers. Works with or without Moost.
</p>

<p align="center">
  <a href="https://aooth.moost.org/user/"><strong>Documentation →</strong></a>
</p>

---

## Install

```bash
npm install @aooth/user
```

## Example

```ts
import { ppHasMinLength, UserAuthError, UserService, UserStoreMemory } from "@aooth/user";

const users = new UserService(new UserStoreMemory(), {
  password: { policies: [ppHasMinLength(12)] },
});

const ana = await users.createUser("ana", "correct horse battery staple");
await users.activateAccount(ana.id); // a new account is not active

try {
  const { user, mfaRequired } = await users.login("ana", "correct horse battery staple");
  console.log(user.id, mfaRequired);
} catch (error) {
  if (!(error instanceof UserAuthError)) throw error;
  console.log("Wrong name or password"); // the same text for every reason
}
```

`UserStoreMemory` is for tests. `@aooth/user/atscript-db` keeps the users in SQL or MongoDB, or you write a store of your own. This package makes no sessions: that is [`@aooth/auth`](https://www.npmjs.com/package/@aooth/auth).

## Documentation

- [Quick Start](https://aooth.moost.org/guide/quick-start)
- [UserService](https://aooth.moost.org/user/service)
- [Password rules](https://aooth.moost.org/user/policy)
- [Authenticator apps](https://aooth.moost.org/user/mfa)
- [Locks](https://aooth.moost.org/user/lockout)
- [Stores](https://aooth.moost.org/user/stores)
- [API](https://aooth.moost.org/api/user)

## License

MIT
