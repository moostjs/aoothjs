---
description: What Aooth does for a Moost app - sign-in, sessions and permissions down to the column - what it is not, and how it fits with its sister projects.
---

# What is Aooth

Aooth adds user accounts to a server that is built with [Moost](https://moost.org), the TypeScript server framework. It answers two questions for every request: **who is calling**, and **what may they see and change**.

## One role as an example

A shop has a table of orders. Ana works in sales and may see the orders of her own region, but not the margin:

```ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";
import type { Order } from "./shop.as";

type User = { region: string };

export const sales = defineRole<User, ArbacDbScope>()
  .id("sales")
  .use(
    allowTableRead<User, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => ({
        filter: { region: user.region }, // rows
        projection: { margin: 0 }, // every column except this one
      }),
    }),
  )
  .build();
```

`GET /orders/query` now gives her only the orders of the North, without the margin. If she sorts by `margin`, the answer is `Unknown field "margin"`. If she opens an order of the South, it is `Not found`. What she may not see is answered as if it did not exist.

The [Quick Start](/guide/quick-start) builds this server.

## What it does for you

- **Sign-in, ready to run.** Password, second factor, sign-up, invites and a forgotten password are [flows](/moost/workflows) on the server. They ask for their input with forms that you can [show in your own page](https://ui.atscript.dev/workflows/).
- **Users in your own table.** Accounts live in [your database](/guide/atscript-db), next to the columns that you add.
- **Sessions that you can end.** You can list the [devices of a user](/auth/sessions) and sign out one of them, or all.
- **Permissions by role.** A role allows [actions](/arbac/), and for a [table](/moost/db-controllers) also decides which rows and columns.
- **Sign-in with others.** Users come in with [Google, GitHub or Apple](/moost/oauth). Your server can also be [the sign-in for other apps](/moost/authorization-server), such as your command line tool.
- **Protection against guessing.** Accounts [lock](/user/lockout) after too many wrong passwords, and [rate limits](/moost/rate-limit) stop floods.

## What it is not

- **Not a service.** It is a set of packages in your server. There is no account to open, and no user data leaves your database.
- **Not a set of pages.** The forms are descriptions. [Atscript UI](https://ui.atscript.dev) draws them, or your own code does.
- **Not a mail service.** Aooth says what to send and to whom. [Your code sends it](/auth/delivery).
- **Not finished without you.** Before the first real user signs in, go through the [list for production](/moost/setup#production).

## How it fits with the sister projects

| Project                                | What Aooth uses it for                                    |
| -------------------------------------- | --------------------------------------------------------- |
| [Moost](https://moost.org)             | routes, controllers and the steps of the sign-in flows    |
| [Atscript](https://atscript.dev)       | the model of your users, in an `.as` file                 |
| [Atscript DB](https://db.atscript.dev) | the tables, and the REST API that the permissions protect |
| [Atscript UI](https://ui.atscript.dev) | the forms on the screen, with Vue or React                |

Some parts work alone in any Node.js program: [users and passwords](/user/), [sessions and tokens](/auth/plain-node), [permissions](/arbac/core) and [provider sign-in](/idp/without-moost).

## Next steps

- [Why Aooth](/guide/why): when to choose it, and when not to
- [Quick Start](/guide/quick-start): sign in and ask for the orders
- [Core Concepts](/guide/): the words that this documentation uses
