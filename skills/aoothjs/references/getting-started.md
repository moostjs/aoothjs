# Getting started

Install, build set-up, wiring of a Moost app, the list for production, tests, and what to import from where.

## Install

```bash
# Sign-in and permissions for a Moost app (npm)
npm install @aooth/user @aooth/auth @aooth/auth-moost @aooth/arbac @aooth/arbac-moost
npm install moost @moostjs/event-http @moostjs/event-wf
npm install @atscript/core @atscript/typescript @atscript/db @atscript/moost-db @atscript/moost-wf
npm install @atscript/db-sqlite better-sqlite3     # or another adapter with its driver
npm install -D vite unplugin-atscript typescript @types/node

# pnpm: the same with `pnpm add`, and these four by name
pnpm add @wooksjs/event-core @wooksjs/event-http @wooksjs/http-body @uniqu/core
```

- pnpm without the four: the build bundles a second copy, the server warns `A second copy of @wooksjs/event-core … was loaded` and answers every request with `500`.
- `@atscript/core` and `@atscript/typescript` are normal dependencies: the packages load them at runtime.
- Node.js 22.12 or newer. All `@aooth/*` on one version.
- Optional: `@aooth/idp` (Google, GitHub, Apple …), `ioredis` (Redis stores), `@aooth/login-client` (in a CLI).
- Without Moost, one package is enough: `@aooth/user`, `@aooth/auth`, `@aooth/arbac` and `@aooth/idp` run in plain Node.js.

## Packages and paths

| Package or path                     | What it has                                                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `@aooth/user`                       | `UserService`, password hashing and rules, TOTP, locks, trusted devices, `UserStoreMemory`, `FederatedIdentityStoreMemory` |
| `@aooth/user/atscript-db`           | `UsersStoreAtscriptDb`, `FederatedIdentityStoreAtscriptDb`                                                                 |
| `@aooth/auth`                       | `AuthCredential` (sessions, tokens), memory / JWT / encapsulated stores, `RateLimiter`, `generateMagicLinkToken`           |
| `@aooth/auth/redis`                 | credential, denylist and rate limit stores for Redis                                                                       |
| `@aooth/auth/atscript-db`           | `CredentialStoreAtscriptDb`, stores of the authorization server                                                            |
| `@aooth/auth/client`                | `createAuthedFetch` for the browser                                                                                        |
| `@aooth/auth/authz`                 | client policies, `IdTokenSigner`, stores of the authorization server                                                       |
| `@aooth/idp`                        | providers, `FederatedLoginService`                                                                                         |
| `@aooth/arbac`                      | `defineRole`, `allowTable*`, scope helpers, codegen. Re-exports `@aooth/arbac-core`                                        |
| `@aooth/auth-moost`                 | guard, routes, `AuthWorkflow`, rate limit decorators. Brings `user`, `auth`, `idp`, `arbac-moost`                          |
| `@aooth/auth-moost/atscript/models` | the forms, for `.as` files. Compiled for TypeScript: `@aooth/auth-moost/atscript`                                          |
| `@aooth/arbac-moost`                | permission interceptor, `useArbac`, table controllers                                                                      |
| `@aooth/arbac-moost/atscript`       | `AtscriptArbacUserProvider`, `ArbacUserRecordCache`                                                                        |
| `@aooth/arbac-moost/plugin`         | `arbacPlugin()`. Only for `atscript.config.js`: it loads the compiler                                                      |
| `@aooth/login-client`               | `authorize()` for a CLI. No dependencies                                                                                   |

Models of tables. In TypeScript the path ends with `.as`, in an `.as` file it does not:

| Model                                                       | Path                                            |
| ----------------------------------------------------------- | ----------------------------------------------- |
| `AoothArbacUserCredentials` (users with roles)              | `@aooth/arbac-moost/atscript/models`            |
| `AoothUserCredentials` (users without roles)                | `@aooth/user/atscript-db/model`                 |
| `AoothAuthCredential` (sessions, table `aooth_credentials`) | `@aooth/auth/atscript-db/model`                 |
| `AoothFederatedIdentity`                                    | `@aooth/user/atscript-db/federated-model`       |
| `AoothPendingAuthorization`                                 | `@aooth/auth/atscript-db/pending-authorization` |
| `AoothAuthCode`                                             | `@aooth/auth/atscript-db/auth-code`             |
| `AoothDynamicClient`                                        | `@aooth/auth/atscript-db/dynamic-client`        |

## Build set-up

The packages contain `.as` files, so the server is built with Vite:

```js
// vite.config.js
import { defineConfig } from "vite";
import atscript from "unplugin-atscript/vite";

export default defineConfig({
  plugins: [atscript()],
  ssr: { noExternal: [/^@aooth\//] }, // in a backend-only build only @aooth: more names can bring a second copy of the framework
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

- Without `noExternal` the server stops with `Unknown file extension ".as"`.
- `arbacPlugin()` brings `@arbac.*` and `@aooth.*`. Own forms and the table of waiting flows need more plugins: [forms.md](forms.md#set-up).
- `tsconfig.json` needs `experimentalDecorators`, `emitDecoratorMetadata`, `"moduleResolution": "bundler"`.
- `npx asc` writes the types of the models. Run it after each change of an `.as` file and before `tsc` (else `Cannot find name 'AtscriptMetadata'`). Never edit `*.as.d.ts` or `atscript.d.ts`.
- Dev server with `moostVite`: `plugins: [atscript(), moostVite({ entry: "/src/main.ts" })]`, with the same `ssr.noExternal`. When it also builds a front end (`middleware: true`): `noExternal: [/^@aooth\//, /^@atscript\//]`, else the finished server loads Moost twice. Vite does not put `.env` into `process.env`.

## Wiring

```atscript
// src/shop.as
import { AoothArbacUserCredentials } from '@aooth/arbac-moost/atscript/models'

@db.table 'users'
export interface User extends AoothArbacUserCredentials {
    @arbac.attribute
    region: string

    @aooth.user.email
    @db.index.unique
    email?: string.email
}

@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    region: string
    total: number
    margin: number
}
```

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
await syncSchema(db, [User, Order, AoothAuthCredential]); // ALL models, in ONE call

export const users = new UserService(new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }));

export const auth = new AuthCredential({
  store: new CredentialStoreAtscriptDb({ table: db.getTable(AoothAuthCredential) }),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true }, // an app with live sessions sets "migrate" first
});
```

```ts
// src/sign-in.ts
import { AtscriptArbacUserProvider } from "@aooth/arbac-moost/atscript";
import { AuthWorkflow, deriveWfStateSecret, useAuth, WfTriggerProvider } from "@aooth/auth-moost";
import { Controller, Inherit, Injectable } from "moost";
import { db } from "./db";
import { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveMfaPolicy() {
    return { mode: "disabled" as const, availableTransports: [], issuer: "" };
  }
}

const secret = deriveWfStateSecret(process.env.APP_SECRET ?? ""); // outside the class: "" stops the start

@Injectable()
export class Trigger extends WfTriggerProvider {
  protected override wfStateSecret() {
    return secret;
  }
}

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

const sales = defineRole<Attrs, ArbacDbScope>()
  .id("sales")
  .use(
    allowTableRead<Attrs, ArbacDbScope<typeof Order>>("orders", {
      scope: (user) => ({ filter: { region: user.region }, projection: { margin: 0 } }),
    }),
  )
  .build();

export const arbac = new MoostArbac<Attrs, ArbacDbScope>();
arbac.registerRole(sales);

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {}
```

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
import { CurrentUser, SignIn, Trigger } from "./sign-in";

provideDbSpace(db);

const app = new Moost();
app.adapter(new MoostHttp()).listen(3000);
app.adapter(new MoostWf()); // runs the steps of the flows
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
  ...rateLimitInterceptors(), // 1. returns two: spread it
  authGuardInterceptor(), // 2. finds the user
  arbacAuthorizeInterceptor, // 3. checks the permission
);
app.registerControllers(AuthController, SignIn, OrdersController);
await app.init();
```

```bash
npx asc && npx vite build --ssr src/main.ts && node --env-file=.env dist/main.js
```

Rules of the wiring:

- `syncSchema()` comes from `@atscript/db/sync` and **drops every table whose model is not in the list**. `asc db sync` and the generated model list see only your `src` folder: declare the models of Aooth yourself there (`@db.table 'aooth_credentials' export interface Session extends AoothAuthCredential {}`) and keep the table name.
- `createUser()` makes an inactive account. Call `users.activateAccount(user.id)`, or nobody can sign in.
- Decorators are not inherited: a subclass of a provider needs `@Injectable()` again, one of `AuthWorkflow` or a controller needs `@Inherit() @Controller()`.
- A constructor of your own replaces the one of the base class: list all services again and pass them to `super()`.
- Import services that a constructor asks for as values, never with `import type`.
- Without `authGuardInterceptor()` the end of a sign-in is a `500`. With the permission check in front of the guard every checked request is a `401`.
- Common prefix: `app.registerControllers(["api/auth", AuthController], SignIn)`. The path of the refresh cookie follows.
- Only sign-in: leave out `MoostArbac`, `ArbacUserProviderToken` and `arbacAuthorizeInterceptor`. Every signed-in user may then call every route that is not public.

## Before production

- `APP_SECRET`: long, random (`openssl rand -base64 32`), the same on all instances.
- A durable store for waiting flows. Without it the client holds the state, and a run can be used again: [workflows.md](workflows.md#trigger-and-state).
- Sessions in the database or Redis with `hashAtRest: true`: [auth-stores.md](auth-stores.md).
- `rateLimitInterceptors()` installed. Several instances: `rateLimitInterceptors({ limiter: new RateLimiter({ store: new RateLimitStoreRedis({ redis }) }) })`, and the same kind of store as `lockoutShadowStore` of `AuthWorkflow`.
- `new MoostHttp({ trustProxy: 1 })` behind one proxy, else all users share one address and one limit: [rate-limit.md](rate-limit.md#client-ip).
- No `secure: false` for cookies.
- `deliver()` in your `AuthWorkflow`: until then codes go nowhere, and the user is told that one was sent.
- A policy for the second factor; `deviceTrust.secret` in `UserService` if devices can be trusted.
- `invitableRoles` without `admin`. Not set means: an invite gives no role.
- Delete expired rows of waiting flows once a day: `deleteMany({ expiresAt: { $lt: Date.now() } })`. Expired sessions go by themselves.

## Tests

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";
import { UserService, UserStoreMemory } from "@aooth/user";

let now = 1_700_000_000_000;
const users = new UserService(new UserStoreMemory(), {
  password: { scryptN: 1024, scryptR: 1, scryptP: 1, keyLength: 32 }, // fast, for tests only
  clock: () => now, // a function here
});
const clock = { now: () => now }; // an object here
const auth = new AuthCredential({
  store: new CredentialStoreMemory({ clock }), // the store too, or nothing ever expires
  accessTtl: 5_000,
  clock,
});
```

- Compare `error.type` (`UserAuthError` of `@aooth/user`, `AuthError` of `@aooth/auth`), not the text.
- Test a flow through `POST /auth/trigger`, never by calling a step: steps work only inside a run. First request `{ wfid: "auth/login/flow" }` → `{ wfs, … }`, second `{ wfs, input: { formData: { username, password } } }` → cookies.

Docs: https://aooth.moost.org/guide/quick-start · https://aooth.moost.org/moost/setup · https://aooth.moost.org/guide/atscript-db
