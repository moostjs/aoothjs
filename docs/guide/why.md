---
description: Which problem Aooth solves, how it compares with Better Auth, Keycloak and CASL, when to choose it and when not to.
---

# Why Aooth

Most apps solve sign-in and permissions in two places. A library or a service says who the user is. Then each route decides what this user may see, with a check here and a `where` there. Sooner or later one route is forgotten: a list hides the orders of other regions, but the export does not, or the sum gives away the column that the table hides.

Aooth keeps both in one place. The user that signs in is a row in your database, with roles and with attributes such as a region. The role says once which rows and columns that means, and every request to the table goes through it.

## What is different

- **Permissions reach the column.** A hidden column cannot be read, filtered, sorted or grouped by, and a hidden row answers like a missing one. This also holds for [related rows](/moost/db-relations) that a request loads with an order.
- **One rule for all requests to a table.** Lists, single rows, totals, writes and [actions](/moost/db-actions) ask the same role. You do not add the filter to each route.
- **The user table is yours.** You [extend a model](/guide/atscript-db) with your own columns. There is no second user record to keep in step.
- **Sign-in runs on the server, step by step.** What comes after the password is decided by [methods that you override](/moost/flow-policies): who needs a second factor, who has to accept new terms.
- **Nothing in between.** The packages are open source (MIT) and run inside your server. A sign-in needs no other service.

## Compared with other tools

|                  | Aooth                                                         | [Better Auth](https://better-auth.com/docs/introduction)                                        | [Keycloak](https://www.keycloak.org/)                     | [CASL](https://github.com/stalniy/casl)                              |
| ---------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------- |
| What it is       | packages for a Moost server                                   | a TypeScript library for [many frameworks](https://better-auth.com/docs/installation)           | a server that you run next to your app                    | a JavaScript library for permissions only                            |
| Users are stored | in your database                                              | in [your database](https://better-auth.com/docs/concepts/database)                              | in Keycloak, or in LDAP                                   | –                                                                    |
| Permissions      | actions, rows and columns, applied to the REST API of a table | [actions on resources](https://better-auth.com/docs/plugins/organization), checked by your code | roles and groups for your apps                            | actions, conditions and fields, with helpers for Prisma and Mongoose |
| Passkeys         | no                                                            | [with a plugin](https://better-auth.com/docs/plugins/passkey)                                   | [yes](https://www.keycloak.org/docs/latest/server_admin/) | –                                                                    |
| SAML             | [with a bridge that speaks OIDC](/moost/company-sign-in)      | [with a plugin](https://better-auth.com/docs/plugins/sso)                                       | yes                                                       | –                                                                    |

## When to choose it

- You build with [Moost](https://moost.org), and your data is in [Atscript DB](https://db.atscript.dev).
- Different people see different rows and columns of the same table.
- You want to own the accounts, and to add your own columns and steps.

## When not to

- **You use another framework.** Next.js, Nuxt or Express have libraries that are made for them, such as Better Auth. From Aooth you would only use the [parts without Moost](/guide/ecosystem).
- **You need passkeys or LDAP.** Aooth has neither of them. SAML needs [a bridge](/moost/company-sign-in), which is one more server to run.
- **Many products of a company share one sign-in,** and an administrator manages it in a console. That is the work of Keycloak or of a hosted service. Aooth can sign users in to [a few services of your own](/moost/authz-service-sso).
- **You do not want to run the sign-in yourself.** With Aooth, backups, updates and mail delivery are your job.
- **You cannot have a build step.** The user models are [compiled before your code runs](https://atscript.dev/packages/typescript/build-setup).
- **You want a big community.** Aooth is a small project, and you will find few answers and courses.

## Next steps

- [Quick Start](/guide/quick-start): one server, two roles
- [Core Concepts](/guide/): the words that this documentation uses
