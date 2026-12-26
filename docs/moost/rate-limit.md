---
description: Limit how often a route may be called - by address, user or anything else - with one decorator, clear 429 answers, and shared counters for several servers.
---

# Limit Requests

`@RateLimit` says how often a route may be called. `rateLimitInterceptors()` enforces it, also the [limits that the routes of Aooth have already](./rate-limit-bundled):

```ts
import { authGuardInterceptor, rateLimitInterceptors } from "@aooth/auth-moost";

app.applyGlobalInterceptors(...rateLimitInterceptors(), authGuardInterceptor());
```

```ts
// src/gift-cards.ts
import { Public, RateLimit } from "@aooth/auth-moost";
import { Get } from "@moostjs/event-http";
import { Controller, Param } from "moost";

@Controller("gift-cards")
export class GiftCardsController {
  @Get(":code/balance")
  @Public()
  @RateLimit("10/5m | Too many tries. Wait {{delta}}.")
  balance(@Param("code") code: string) {
    return { code, balance: 25 };
  }
}
```

<span id="response-headers-the-full-429-contract"></span>One address may ask ten times in five minutes. After that the answer is:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 207
RateLimit-Limit: 10
RateLimit-Remaining: 0
RateLimit-Reset: 207
RateLimit-Policy: 10;w=300
```

```json
{
  "statusCode": 429,
  "error": "Too Many Requests",
  "message": "Too many tries. Wait 3 minutes 27 seconds.",
  "code": "RATE_LIMITED",
  "params": {
    "policy": "GiftCardsController.balance",
    "limit": 10,
    "window": 300,
    "retryAfter": 207
  }
}
```

::: warning Without the interceptors nothing is limited
A decorator alone does nothing. If `AuthController` is registered, the server names the routes with a missing limit in the log at the start. Always spread the result with `...`: it is two interceptors, one before the guard and one after it.
:::

<span id="client-ip-behind-a-proxy"></span>Behind a proxy or load balancer, set [`trustProxy`](./client-ip) first. Otherwise all your users share one budget.

## Rules {#ratelimit-rules-options}

A rule is a number and a time, with an optional text for the user. [Limit Attempts](/auth/rate-limit#rules) has the units and the placeholders.

```ts
@RateLimit("1/1s", "30/1m") // both must pass
@RateLimit("100/1h", { key: "user" }) // per signed-in user, not per address
@RateLimit({ limit: 5, window: "5m" }, { id: "gift-card", message: "Too many tries." })
```

| Option    | Default                                         | Meaning                                                                                  |
| --------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `key`     | that of the interceptors, else `"ip"`           | [who has a budget](./rate-limit-keys): the address, the user, or something of yours      |
| `id`      | class and method, `GiftCardsController.balance` | the name of the budget. Routes with the same `id` share it, and must have the same rules |
| `message` | that of the interceptors                        | the text for rules without one                                                           |

A mistake in a rule throws at the start. A refused request counts too, and so does one that the handler refuses afterwards.

## Two limits on one route {#stack}

Write the decorator twice. A request must pass both:

```ts
@RateLimit("10/5m", { id: "gift-card-ip" }) // from one address
@RateLimit("20/1d", { id: "gift-card-code", key: cardNumber }) // for one card, from anywhere
```

Give each an `id`. Without one, the second is called `GiftCardsController.balance#1`, and changing the order mixes up the counters. <span id="the-subject-seam-setratelimitsubject"></span>[Limit per User, Shop or Account](./rate-limit-keys) shows `cardNumber`.

## A limit for all routes {#default-rules}

```ts
rateLimitInterceptors({ rules: ["300/1m"], id: "app" });
```

With `id`, a visitor has one budget for the whole app; without it, one for each route. `@RateLimit(false)` takes a route out, a health check for example.

## Which limit counts {#which-policies-apply}

The first one that is there, alone. They are never added up:

1. `@RateLimit` on the method, or on the method that a subclass inherits
2. `@RateLimit` on the class
3. the `rules` of the interceptors

So neither a limit on your subclass of `AuthController` nor the `rules` change the routes that have one of their own, such as `/auth/trigger`. [Change these by their id](./rate-limit-bundled#change). Routes without one, such as `/auth/status` and `/auth/logout`, do follow your `rules`.

`@RateLimit(false)` on a class frees only the methods without a limit of their own.

`@RateLimit` also works on [tools for AI assistants](./mcp-tools#limits).

## Options of the interceptors {#options}

| Option        | Default                                 | Meaning                                                                   |
| ------------- | --------------------------------------- | ------------------------------------------------------------------------- |
| `limiter`     | counters in memory, for this process    | a [`RateLimiter`](/auth/rate-limit), for example with Redis               |
| `rules`, `id` | none                                    | a limit for all routes, see above                                         |
| `key`         | `"ip"`                                  | the key of every limit that names none                                    |
| `policies`    | none                                    | [other rules for a limit, by its id](./rate-limit-bundled#change)         |
| `message`     | `Too many requests. Retry after 207 s.` | the text for rules without one                                            |
| `headers`     | `true`                                  | send the `RateLimit-*` headers. `Retry-After` is always sent with a `429` |

## Several servers {#several-instances}

Each process counts for itself, so three of them allow three times as much. Share the counters in Redis:

```ts
import { RateLimiter } from "@aooth/auth";
import { RateLimitStoreRedis } from "@aooth/auth/redis";
import { rateLimitInterceptors } from "@aooth/auth-moost";
import { Redis } from "ioredis";

const store = new RateLimitStoreRedis({ redis: new Redis(process.env.REDIS_URL!) });
const limiter = new RateLimiter({ store });

app.applyGlobalInterceptors(...rateLimitInterceptors({ limiter }), authGuardInterceptor());
```

::: warning When Redis is down, nobody signs in
Every route with a limit then answers `500`, the sign-in too. That is on purpose: an attacker who stops Redis must not get rid of the limits. Watch Redis like your database.
:::

## Limit one controller only {#ratelimited-per-controller-sugar}

`@RateLimited(options)` installs the interceptors for one class or method, in an app that does not have them globally. Both together are fine: with the same `limiter`, a request counts once.

## Show what is left {#useratelimit-reading-the-decision}

```ts
import { useRateLimit } from "@aooth/auth-moost";

const left = useRateLimit().decision?.remaining;
```

`decision` is about the limit that is closest to its end, and `null` when the route has none. In a job or in a step of a flow, call [`limiter.check()`](/auth/rate-limit) yourself.

## Translate the text {#texts}

The server translates by `code`, as [any other text](./messages). A translation of `RATE_LIMITED` wins over the text in your rule. To word one limit differently, look at `params.policy`.

## Tests {#testing}

Give the interceptors a store that you can empty:

```ts
import { RateLimiter, RateLimitStoreMemory } from "@aooth/auth";
import { rateLimitInterceptors } from "@aooth/auth-moost";

const store = new RateLimitStoreMemory();
app.applyGlobalInterceptors(...rateLimitInterceptors({ limiter: new RateLimiter({ store }) }));

beforeEach(() => store.clear());
```

To test a whole window without waiting, [give the limiter a clock](/auth/rate-limit#injectable-clock).

## What it is not

- **No lock.** Many computers that try one account get past a limit per address. `UserService` [locks the account](./lockout) after failed sign-ins.
- **No monthly quota.** A day is a day in UTC, and a refused request counts. For "50 exports a month" count in your database, after the export.

## Next steps

- [Limit per User, Shop or Account](./rate-limit-keys)
- <span id="bundled-limits"></span>[Limits of the Auth Routes](./rate-limit-bundled)
- [Client IP Behind a Proxy](./client-ip)
