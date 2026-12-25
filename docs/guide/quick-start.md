---
description: From an empty folder to a server with sign-in and two roles - Ana sees the orders of her region without the margin, Ben sees them all.
---

# Quick Start

You build a small server for the orders of a shop. Ana from sales signs in and sees the orders of her region, without the margin. Ben from finance sends the same request and sees everything.

It takes about ten minutes, most of it copying. You need Node.js 22.12 or newer. The database is SQLite, a file in your project.

## 1. Create a project

```bash
mkdir my-shop
cd my-shop
mkdir src
npm init -y
npm pkg set type=module
npm install @aooth/user @aooth/auth @aooth/auth-moost @aooth/arbac @aooth/arbac-moost
npm install @atscript/core @atscript/typescript @atscript/db @atscript/db-sqlite better-sqlite3
npm install moost @moostjs/event-http @moostjs/event-wf @atscript/moost-db @atscript/moost-wf
npm install -D vite unplugin-atscript typescript @types/node
```

npm may warn that the install script of `better-sqlite3` did not run. That is fine: the package brings ready-made binaries. With pnpm you need [four more packages](/guide/installation#pnpm).

Three files in this folder set up [the build](https://atscript.dev/packages/typescript/build-setup#vite):

```js
// vite.config.js
import { defineConfig } from "vite";
import atscript from "unplugin-atscript/vite";

export default defineConfig({
  plugins: [atscript()],
  ssr: { noExternal: [/^@aooth\//] }, // these packages contain .as files
});
```

```js
// atscript.config.js
import arbacPlugin from "@aooth/arbac-moost/plugin";
import { defineConfig } from "@atscript/core";
import { dbPlugin } from "@atscript/db/plugin";
import ts from "@atscript/typescript";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin(), arbacPlugin()],
});
```

```json
// tsconfig.json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "types": ["node"]
  },
  "include": ["src"]
}
```

## 2. Describe the tables

The user table gets its columns from Aooth: name, password hash, roles and more. You add the region. `@arbac.attribute` lets the roles read it.

```atscript
// src/shop.as
import { AoothArbacUserCredentials } from '@aooth/arbac-moost/atscript/models'

@db.table 'users'
export interface User extends AoothArbacUserCredentials {
    @arbac.attribute
    region: string
}

@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    customer: string
    region: string
    total: number
    margin: number
}
```

```bash
npx asc
```

This command [writes the TypeScript types](https://atscript.dev/packages/typescript/cli) of the models. Run it again after you change an `.as` file.

## 3. Open the database

```ts
// src/db.ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreAtscriptDb } from "@aooth/auth/atscript-db";
import { AoothAuthCredential } from "@aooth/auth/atscript-db/model.as";
import { UserService } from "@aooth/user";
import { UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import { syncSchema } from "@atscript/db/sync";
import { createAdapter } from "@atscript/db-sqlite";
import { Order, User } from "./shop.as";

export const db = createAdapter("./shop.db");
await syncSchema(db, [User, Order, AoothAuthCredential]);

export const users = new UserService(new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }));

export const auth = new AuthCredential({
  store: new CredentialStoreAtscriptDb({ table: db.getTable(AoothAuthCredential) }),
  refresh: { ttl: 30 * 24 * 60 * 60_000 }, // a session lives 30 days
  tokens: { hashAtRest: true }, // the table holds only hashes of the tokens
});
```

[`syncSchema()`](https://db.atscript.dev/sync/) creates the tables. `users` creates accounts and checks passwords. `auth` makes the tokens of a session, checks them and ends them.

```ts
// src/seed.ts
import { db, users } from "./db";
import { Order } from "./shop.as";

async function addUser(name: string, password: string, role: string) {
  const user = await users.createUser(name, password, { region: "North", roles: [role] });
  await users.activateAccount(user.id); // a new account cannot sign in before this
}

export async function seed() {
  if (await users.findByHandle("ana")) return;
  await addUser("ana", "correct horse", "sales");
  await addUser("ben", "battery staple", "finance");
  await db.getTable(Order).insertMany([
    { customer: "Book shop", region: "North", total: 420, margin: 96 },
    { customer: "Kiosk", region: "South", total: 960, margin: 310 },
  ]);
}
```

## 4. Set up the sign-in

```ts
// src/sign-in.ts
import { AtscriptArbacUserProvider } from "@aooth/arbac-moost/atscript";
import { AuthWorkflow, deriveWfStateSecret, useAuth, WfTriggerProvider } from "@aooth/auth-moost";
import { Controller, Inherit, Injectable } from "moost";
import { db } from "./db";
import { User } from "./shop.as";

// The sign-in, without a second factor for now
@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveMfaPolicy() {
    return { mode: "disabled" as const, availableTransports: [], issuer: "" };
  }
}

// Protects a sign-in that waits for its next form
const secret = deriveWfStateSecret(process.env.APP_SECRET ?? "");

@Injectable()
export class Trigger extends WfTriggerProvider {
  protected override wfStateSecret() {
    return secret;
  }
}

// Tells the permission check whose roles and region to read
@Injectable()
export class CurrentUser extends AtscriptArbacUserProvider<User> {
  constructor() {
    super(User, db.getTable(User));
  }
  override getUserId() {
    return useAuth().getUserId();
  }
}
```

`SignIn` brings the whole [sign-in flow](/moost/workflows). Without the override it would offer every user to set up a [second factor](/moost/mfa-policy).

## 5. Write the roles

```ts
// src/orders.ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import {
  type ArbacDbScope,
  ArbacResource,
  AsArbacDbController,
  MoostArbac,
} from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import { Order } from "./shop.as";

type Attrs = { region: string };
type OrderScope = ArbacDbScope<typeof Order>;

const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    allowTableRead<Attrs, OrderScope>("orders", {
      scope: (user) => ({
        filter: { region: user.region }, // rows
        projection: { margin: 0 }, // columns: all except this one
      }),
    }),
  )
  .build();

const finance = defineRole<Attrs, ArbacDbScope>()
  .id("finance")
  .use(allowTableRead("orders"))
  .build();

export const arbac = new MoostArbac<Attrs, ArbacDbScope>();
arbac.registerRole(sales);
arbac.registerRole(finance);

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {}
```

`allowTableRead` allows only to read. The controller gets no other code: it has the [routes of a table](https://db.atscript.dev/http/), and asks the roles for every request.

## 6. Start the server

```ts
// src/main.ts
import { arbacAuthorizeInterceptor, ArbacUserProviderToken, MoostArbac } from "@aooth/arbac-moost";
import { AuthCredential } from "@aooth/auth";
import {
  AuthController,
  authGuardInterceptor,
  rateLimitInterceptors,
  WfTriggerProvider,
} from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { provideDbSpace } from "@atscript/moost-db";
import { MoostHttp } from "@moostjs/event-http";
import { MoostWf } from "@moostjs/event-wf";
import { createProvideRegistry, createReplaceRegistry, Moost } from "moost";
import { auth, db, users } from "./db";
import { arbac, OrdersController } from "./orders";
import { seed } from "./seed";
import { CurrentUser, SignIn, Trigger } from "./sign-in";

await seed();
provideDbSpace(db);

const app = new Moost();
app.adapter(new MoostHttp()).listen(3000);
app.adapter(new MoostWf());
app.setProvideRegistry(
  createProvideRegistry(
    [UserService, () => users],
    [AuthCredential, () => auth],
    [MoostArbac, () => arbac],
  ),
);
app.setReplaceRegistry(
  createReplaceRegistry([WfTriggerProvider, Trigger], [ArbacUserProviderToken, CurrentUser]),
);
app.applyGlobalInterceptors(
  ...rateLimitInterceptors(),
  authGuardInterceptor(),
  arbacAuthorizeInterceptor,
);
app.registerControllers(AuthController, SignIn, OrdersController);
await app.init();
```

The `.env` file holds a secret of your own. Keep it out of git.

```bash
echo "APP_SECRET=$(openssl rand -base64 32)" > .env
npx vite build --ssr src/main.ts
node --env-file=.env dist/main.js
```

The server prints its routes and the steps of the flows, and waits on port 3000.

## 7. Ask for the orders

A sign-in takes two requests: the first one gets the form, the second one sends it. Run this script in a second terminal:

```js
// try.js
const server = "http://localhost:3000";

async function signIn(username, password) {
  const post = async (body) =>
    fetch(`${server}/auth/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  // 1. Start: the answer has the form, and a token for the next request
  const { wfs } = await (await post({ wfid: "auth/login/flow" })).json();
  // 2. Send the form: the answer sets the cookies
  const done = await post({ wfs, input: { formData: { username, password } } });
  return done.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

async function get(who, cookie, path) {
  const answer = await fetch(server + path, { headers: { cookie } });
  const body = await answer.json();
  console.log(who, path, answer.status, JSON.stringify(body.message ?? body));
}

const ana = await signIn("ana", "correct horse");
const ben = await signIn("ben", "battery staple");
await get("nobody", "", "/orders/query");
await get("ana", ana, "/orders/query");
await get("ben", ben, "/orders/query");
await get("ana", ana, "/orders/one/2");
await get("ana", ana, "/orders/query?$sort=-margin");
```

```bash
node try.js
```

```text
nobody /orders/query 401 "Unauthorized"
ana /orders/query 200 [{"id":1,"customer":"Book shop","region":"North","total":420}]
ben /orders/query 200 [{"id":1,"customer":"Book shop","region":"North","total":420,"margin":96},{"id":2,"customer":"Kiosk","region":"South","total":960,"margin":310}]
ana /orders/one/2 404 "Not found"
ana /orders/query?$sort=-margin 400 "Unknown field \"margin\""
```

Ana cannot find out that order 2 exists, or that there is a margin. A `POST` to `/orders` is a `403` for both.

The server logs that it does not store the browser and the address of a session. For that you [add a column](/auth/store-database).

::: warning Not ready for real users yet
There is no second factor, attempts are counted in memory, and nobody can reset a forgotten password. Go through the [list for production](/moost/setup#production) before you publish the server.
:::

## Next steps

- [Core Concepts](/guide/): the words behind these files
- [Your User Table](/guide/atscript-db): more columns, and sign-in by email
- [Wire the App](/moost/setup): what each part of `main.ts` does
- [Sign-In Flows](/moost/workflows): sign-up, invites, forgotten passwords
- [Tables with Permissions](/moost/db-controllers): roles that may write
