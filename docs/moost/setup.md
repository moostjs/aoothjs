---
description: Connect Aooth to a Moost app - services, replaced classes, the order of the interceptors, the routes you get, and the list to go through before production.
---

# Wire the App

This page explains the file that starts your server. It needs the [user table](/guide/atscript-db) (`users` and `db`) and the roles from the [Quick Start](/guide/quick-start).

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

// 1. The services that Aooth asks for
app.setProvideRegistry(
  createProvideRegistry(
    [UserService, () => users],
    [AuthCredential, () => auth],
    [MoostArbac, () => arbac],
  ),
);

// 2. Your classes in place of the bundled ones
app.setReplaceRegistry(
  createReplaceRegistry([WfTriggerProvider, Trigger], [ArbacUserProviderToken, CurrentUser]),
);

// 3. The checks of every request, in this order
app.applyGlobalInterceptors(
  ...rateLimitInterceptors(),
  authGuardInterceptor(),
  arbacAuthorizeInterceptor,
);

// 4. The routes
app.registerControllers(AuthController, SignIn, OrdersController);

await app.init();
```

## 1. Services

| Service          | What it is                               | Without it                     |
| ---------------- | ---------------------------------------- | ------------------------------ |
| `UserService`    | [accounts and passwords](/user/service)  | the server does not start      |
| `AuthCredential` | [sessions and tokens](/auth/credentials) | the server does not start      |
| `MoostArbac`     | your [roles](/arbac/builder)             | nobody has a permission: `403` |

Moost can create `MoostArbac` itself. [Provide your own](https://moost.org/moost/di/provide-inject#provide-a-value), as above, to register the roles before the first request.

Keep the sessions in your [database](/auth/store-database) or in [Redis](/auth/store-redis). With these stores a sign-out ends the session at once. With JWT that needs [more care](/auth/stores).

## 2. Replaced classes

Moost makes your class wherever the other one [is asked for](https://moost.org/moost/di/provide-inject#replace-a-class):

| Class                    | Your subclass says                                                                      | Needed                                                             |
| ------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `ArbacUserProviderToken` | [who the user is](./atscript) and which roles they have                                 | with permissions                                                   |
| `WfTriggerProvider`      | which secret protects a flow that waits for input, where it waits, and how mail is sent | the secret always; the rest is in [Set Up the Flows](./flow-setup) |

```ts
// src/sign-in.ts
import { deriveWfStateSecret, WfTriggerProvider } from "@aooth/auth-moost";
import { Injectable } from "moost";

const secret = deriveWfStateSecret(process.env.APP_SECRET ?? "");

@Injectable()
export class Trigger extends WfTriggerProvider {
  protected override wfStateSecret() {
    return secret;
  }
}
```

An empty secret is refused. Because `secret` is made outside of the class, the server then does not start. Inside the method, the mistake would show only when the first user signs in, as a `500`.

::: warning A subclass needs its decorators again
`@Injectable()` is not inherited. Without it the server starts, and then fails at the requests that need the class: the log says `Class is not Injectable`. A subclass of `AuthWorkflow` or `AuthController` needs `@Inherit()` and `@Controller()`.
:::

## 3. Interceptors {#interceptors}

[The order counts](https://moost.org/moost/interceptors#order):

1. `rateLimitInterceptors()` refuses a flood before it costs anything. It returns two interceptors, so spread it with `...`. Without it, the [limits of the bundled routes](./rate-limit-bundled) do nothing, and the server says so at the start.
2. `authGuardInterceptor()` finds the user. Without it, the end of a sign-in is a `500`.
3. `arbacAuthorizeInterceptor` checks the permission, and needs to know the user. In front of the guard, it answers every request that it checks with `401`.

## 4. Routes {#routes}

`AuthController` adds these routes. `AuthWorkflow`, or your subclass, has no routes of its own: its flows run through `/auth/trigger`, `/auth/change-password` and `/auth/add-mfa`.

| Route                              | What it does                                                                                    | Who                          |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------- |
| `POST /auth/trigger`               | starts and continues the flows: sign-in, sign-up, forgotten password, accept or issue an invite | everybody                    |
| `POST /auth/change-password`       | runs the flow [Change Password](./change-password)                                              | signed in, with a permission |
| `POST /auth/add-mfa`               | runs the flow [Manage MFA](./manage-mfa)                                                        | signed in, with a permission |
| `POST /auth/refresh`               | gives a new pair of tokens                                                                      | who has a refresh token      |
| `POST /auth/logout`                | ends the session                                                                                | who has a token              |
| `GET /auth/status`                 | tells who is signed in, or `401`                                                                | everybody                    |
| `GET /auth/invite/post-redemption` | tells what happened to an [invite link](./invite-accept) that was used already                  | everybody                    |

Sign-up is off until you allow it. [Sign-Out, Refresh and Status](./controllers) explains the requests, and [Change the Bundled Routes](./extend-routes) shows how to alter them.

For a common prefix, give the whole path. The cookies follow it:

```ts
app.registerControllers(["api/auth", AuthController], SignIn);
```

## Only sign-in, without permissions {#without-permissions}

Leave out `MoostArbac`, `ArbacUserProviderToken` and `arbacAuthorizeInterceptor`. Every signed-in user may then call every route that is not public, also `change-password` and `add-mfa`. Checking more than that is up to your routes.

## Before production {#production}

- **A secret for the flows** that is long, random and the same on all instances: `openssl rand -base64 32`.
- **A durable store for flows that wait.** Without one, the client holds the state of a half-finished sign-in, which never expires and [can be used again](./flow-setup), even after "sign out everywhere".
- **Sessions in a database or Redis,** with `hashAtRest: true`, so that nobody can sign in with a copy of the table. See [Protect Stored Tokens](/auth/store-security).
- **Rate limits** installed. With several instances, count in Redis: `rateLimitInterceptors({ limiter })`. See [Limit Requests](./rate-limit).
- **One counter store for the flows,** when you have several instances: [`lockoutShadowStore`](./config#authworkflowopts). It counts wrong codes and failed sign-ins, and remembers used [passkey](./passkeys) answers.
- **`trustProxy`** on `MoostHttp` when a proxy or load balancer is in front. Otherwise all users share one address, and one limit. See [Client IP Behind a Proxy](./client-ip).
- **Cookies with `Secure`.** That is the default: check that no `secure: false` from your laptop is left. See [Cookies and CSRF](./cookies).
- **A second factor.** Decide [who needs one](./mfa-policy), and set the secret for [trusted devices](/user/trusted-devices) if you use them.
- **Mail and SMS.** Until you write [`deliver()`](./flow-setup), codes go nowhere, and the user is told that one was sent.
- **`invitableRoles`,** the list of roles that an [invite](./invites) may give. Without it an invite gives none. Leave `admin` out.
- **Clean up.** Expired sessions and flows stay in their tables. Delete them once a day.

```ts
import { AoothAuthCredential } from "@aooth/auth/atscript-db/model.as";
import { db } from "./db";
import { WfState } from "./flows.as"; // your table of waiting flows

export async function deleteExpired() {
  const expired = { expiresAt: { $lt: Date.now() } };
  await db.getTable(AoothAuthCredential).deleteMany(expired);
  await db.getTable(WfState).deleteMany(expired);
}
```

With several instances, a proxy and Redis, the first lines become:

```ts
import { RateLimiter } from "@aooth/auth";
import { RateLimitStoreRedis } from "@aooth/auth/redis";
import { Redis } from "ioredis";

const redis = new Redis(process.env.REDIS_URL!);
const limiter = new RateLimiter({ store: new RateLimitStoreRedis({ redis }) });

app.adapter(new MoostHttp({ trustProxy: 1 })).listen(3000); // one proxy in front
app.applyGlobalInterceptors(
  ...rateLimitInterceptors({ limiter }),
  authGuardInterceptor(),
  arbacAuthorizeInterceptor,
);
```

## Next steps

- [Set Up the Flows](./flow-setup): mail, a durable store, your own rules
- [Protect Routes](./arbac-authorize) and [Tables with Permissions](./db-controllers)
- [Options](./config)
