<p align="center">
  <a href="https://aooth.moost.org">
    <img src="https://aooth.moost.org/logo.svg" alt="Aooth" width="160" />
  </a>
</p>

<h1 align="center">Aooth</h1>

<p align="center">
  Sign-in and permissions for TypeScript servers, ready to use in <a href="https://moost.org">Moost</a> apps with <a href="https://atscript.dev">Atscript</a> models.
</p>

<p align="center">
  <a href="https://aooth.moost.org"><strong>Documentation →</strong></a>
</p>

---

Aooth runs inside your app and keeps the accounts in your database. It has passwords and second factors, sessions and tokens, complete sign-in flows with invites and password recovery, sign-in with Google, GitHub or Apple, roles that limit rows and columns, and it can be the sign-in for other apps.

## Install

For a Moost app with sign-in and permissions:

```bash
npm install @aooth/user @aooth/auth @aooth/auth-moost @aooth/arbac @aooth/arbac-moost
```

The [Quick Start](https://aooth.moost.org/guide/quick-start) builds a small app from it. [Installation](https://aooth.moost.org/guide/installation) lists the packages of Moost and Atscript that you also need, the build set-up, and four more packages for pnpm.

## Packages

| Package                                          | What it does                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| [`@aooth/user`](./packages/user)                 | accounts, passwords and their rules, second factors, locks, trusted devices                      |
| [`@aooth/auth`](./packages/auth)                 | sessions and tokens in a database, Redis, memory or JWT, refresh, rate limits                    |
| [`@aooth/idp`](./packages/idp)                   | sign-in with Google, GitHub, Apple or any OpenID Connect provider                                |
| [`@aooth/arbac`](./packages/arbac)               | roles and permissions: what a user may do, and on which rows and columns                         |
| [`@aooth/arbac-core`](./packages/arbac-core)     | the small engine inside `@aooth/arbac`                                                           |
| [`@aooth/auth-moost`](./packages/auth-moost)     | for Moost: the guard, the `/auth` routes, the sign-in flows, invites, sign-in for other apps     |
| [`@aooth/arbac-moost`](./packages/arbac-moost)   | for Moost: permission checks on routes, and tables over HTTP that show each user only their rows |
| [`@aooth/login-client`](./packages/login-client) | sign-in for a command line tool, over the browser                                                |

`@aooth/user`, `@aooth/auth`, `@aooth/idp` and `@aooth/arbac` also work without Moost.

## For AI agents

```bash
npx skills add moostjs/aoothjs
```

The skill is in [`skills/aoothjs`](./skills/aoothjs).

## License

MIT
