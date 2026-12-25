---
description: The eight Aooth packages, which of them work without Moost, what to import from which path, and the models of the tables.
---

# Packages

| Package                                        | What it is for                                                                            | Needs Moost |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------- |
| [`@aooth/user`](/user/)                        | accounts, passwords, locks, authenticator codes, trusted devices                          | no          |
| [`@aooth/auth`](/auth/)                        | sessions, access and refresh tokens, one-time links, rate limits                          | no          |
| [`@aooth/idp`](/idp/)                          | sign-in with Google, GitHub, Apple or another provider                                    | no          |
| [`@aooth/arbac`](/arbac/)                      | write roles, check permissions, generate types                                            | no          |
| [`@aooth/arbac-core`](/arbac/core)             | the engine behind it. `@aooth/arbac` exports all of it, so you rarely install it yourself | no          |
| [`@aooth/auth-moost`](/moost/)                 | the sign-in flows, the guard, the routes under `/auth`                                    | yes         |
| [`@aooth/arbac-moost`](/moost/arbac-authorize) | permissions for routes and tables                                                         | yes         |
| [`@aooth/login-client`](/api/login-client)     | sign-in for a command line tool, through the browser                                      | no          |

Each one brings the other `@aooth` packages that it needs. `@aooth/auth-moost` brings four: `user`, `auth`, `idp` and `arbac-moost`. `@aooth/arbac-moost` works without it. Install by name what your own code imports, see [Installation](./installation).

The packages without Moost run in plain Node.js, and need no build step. This does not count for the `.as` models in them.

## What to import from where {#subpaths}

| Path                                | What you get                                                                                                                            |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `@aooth/user/atscript-db`           | the [user store](/user/stores) for a database, `UsersStoreAtscriptDb`, and the store of connected provider accounts                     |
| `@aooth/auth/atscript-db`           | the stores for a database: [sessions](/auth/store-database), and those of the sign-in for other apps                                    |
| `@aooth/auth/redis`                 | the stores for Redis: [sessions](/auth/store-redis), revoked tokens, rate limits                                                        |
| `@aooth/auth/client`                | `createAuthedFetch` for the [browser](/auth/client)                                                                                     |
| `@aooth/auth/authz`                 | the classes of the [sign-in for other apps](/moost/authorization-server)                                                                |
| `@aooth/arbac-moost/atscript`       | `AtscriptArbacUserProvider`: [roles and attributes](/moost/atscript) from your user model                                               |
| `@aooth/arbac-moost/plugin`         | the annotations `@arbac.*` and `@aooth.*`, only for [`atscript.config.js`](https://atscript.dev/packages/typescript/configuration)      |
| `@aooth/auth-moost/atscript/models` | the [forms](/moost/forms) of the flows, to extend them in an `.as` file. `@aooth/auth-moost/atscript` has them compiled, for TypeScript |

## Models of the tables {#models}

You [extend](https://atscript.dev/packages/typescript/combine-types#extend-an-interface) the first two in your own `.as` file. The others are complete tables: pass them to `syncSchema()` when you use the feature, always [all models in one call](./atscript-db#create-the-table-and-the-user-service).

| Model                       | Path                                            | Table                                                                          |
| --------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------ |
| `AoothArbacUserCredentials` | `@aooth/arbac-moost/atscript/models`            | [users](./atscript-db), with roles                                             |
| `AoothUserCredentials`      | `@aooth/user/atscript-db/model`                 | users, without roles                                                           |
| `AoothAuthCredential`       | `@aooth/auth/atscript-db/model`                 | [sessions](/auth/store-database). Extend it for columns of your own            |
| `AoothFederatedIdentity`    | `@aooth/user/atscript-db/federated-model`       | [connected accounts](/moost/oauth) of Google and others                        |
| `AoothPendingAuthorization` | `@aooth/auth/atscript-db/pending-authorization` | [sign-in for other apps](/moost/authz-tokens): requests that wait for the user |
| `AoothAuthCode`             | `@aooth/auth/atscript-db/auth-code`             | the same: codes to redeem                                                      |
| `AoothDynamicClient`        | `@aooth/auth/atscript-db/dynamic-client`        | the same: apps that [registered themselves](/moost/authz-connectors)           |

In TypeScript, write the path with `.as` at the end, for example `@aooth/auth/atscript-db/model.as`. In an `.as` file, leave it out.

## Next steps

- [Installation](./installation)
- [API reference](/api/auth-moost)
