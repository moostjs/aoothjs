# Limit requests

`app.applyGlobalInterceptors(...rateLimitInterceptors(), authGuardInterceptor(), …)`. **Without the interceptors no limit works**, neither yours nor the bundled ones (a warning at the start names the routes). Always spread: there are two.

```ts
import { Public, RateLimit } from "@aooth/auth-moost";
import { Body, HttpError, Post } from "@moostjs/event-http";
import { useBody } from "@wooksjs/http-body";
import { Controller } from "moost";

// one spelling, for the limit and for the handler
const normalize = (body: { card?: unknown } | undefined) =>
  typeof body?.card === "string" ? body.card.replace(/[\s-]/g, "").toUpperCase() : "";

async function cardNumber() {
  const body = await useBody().parseBody<{ card?: unknown }>();
  return `card:${normalize(body).slice(0, 32)}`;
}

@Controller("gift-cards")
export class GiftCardsController {
  @Post("balance")
  @Public()
  @RateLimit("30/5m | Too many tries. Wait {{delta}}.", { id: "gift-card-ip" })
  @RateLimit("5/15m", { id: "gift-card-number", key: cardNumber })
  balance(@Body() body: { card?: unknown }) {
    const card = normalize(body);
    if (!/^[A-Z0-9]{16}$/.test(card)) throw new HttpError(400, "This is no card number");
    return { card, balance: 25 };
  }
}
```

- A rule: `"10/5m"`, units `ms s m h d`, or `{ limit, window }`; text after `|`. Several rules in one decorator must all pass. Windows start at round times (UTC), so add a short rule such as `"1/1s"`. Refused requests count too.
- Several decorators on one route: give each an `id`.
- Which limit counts, the first that exists, never added up: on the method (inherited ones too), on the class, `rules` of the interceptors. So a limit on your subclass of `AuthController` does not change its bundled limits. `@RateLimit(false)`: none.
- Answer: `429`, `Retry-After`, `code: "RATE_LIMITED"`, `params: { policy, limit, window, retryAfter }` in seconds.

## Who has a budget: `key`

`"ip"` (default; IPv6 by its /64 network), `"user"`, `"session"`, `"refresh-token"`, a name of your own, or a function.

- A name of your own: `setRateLimitSubject("shop", "shop:" + id)` in an interceptor of priority `GUARD`, registered **after** the guard. Only when there is a value, else all without one share a budget. Names fall back to the address. Limits by name run after the guard: on a route that needs a sign-in, wrong tokens are not counted.
- A function runs **before** the guard and does not know the user. It returns a text, or `null` for "do not count": an attacker must not be able to cause that, nor a new budget by another spelling or type. In a key with the address use `ipNetwork(useRequest().getIp())`.

## Options of `rateLimitInterceptors()`

| Option               |                                                                                                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limiter`            | `new RateLimiter({ store: new RateLimitStoreRedis({ redis }) })` for several instances. When Redis is down, limited routes answer `500`                                      |
| `rules`, `id`        | a limit for all routes without one; with `id` one budget for the whole app                                                                                                   |
| `key`                | default key. `aooth.send`, `aooth.send-user` and the counts of [codes](workflows.md#one-time-codes) ignore it: a key from a header of your CDN does not replace `trustProxy` |
| `policies`           | other rules by id: `{ "aooth.trigger": "600/5m", "aooth.register": false }`. An unknown id throws, so import the controllers first                                           |
| `message`, `headers` |                                                                                                                                                                              |

`@RateLimited(options)` installs them for one controller. `useRateLimit().decision?.remaining` tells what is left.

## Bundled limits

| Id                                     | Limit                     | For each                                                                                                      |
| -------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `aooth.trigger`                        | 150 in 5 min              | address: `/auth/trigger`, `/auth/change-password`, `/auth/add-mfa` together. Raise it for offices and schools |
| `aooth.refresh`, `aooth.refresh-token` | 150 in 5 min, 10 in 1 min | address, refresh token                                                                                        |
| `aooth.invite-post-redemption`         | 30 in 5 min               | address                                                                                                       |
| `aooth.token`, `aooth.token-refresh`   | 150 in 5 min, 10 in 1 min | address, refresh token (`/auth/token`)                                                                        |
| `aooth.register`                       | 20 in 1 h                 | address (`/auth/register`)                                                                                    |
| `aooth.send`                           | 20 in 15 min              | address: codes and links before a sign-in                                                                     |
| `aooth.send-user`                      | 10 in 1 h                 | account: sign-ins that get to the code, also when no new message goes out                                     |

Logout, status, sessions, provider accounts and `GET /auth/authorize` have none: use `rules`.

## Client IP

`new MoostHttp({ trustProxy: 1 })` for one proxy; `["10.0.0.0/8"]` for known addresses; `{ addresses, hops }`. `true` is refused. Read from `X-Forwarded-*`, or from `Forwarded` with `proxyHeaders: "forwarded"`. It counts for rate limits, codes, the session list and trusted devices. **Too much trust lets a client choose its address.** Test from outside: a request with `X-Forwarded-For: 6.6.6.6` must still show your own address.

## Without a route

```ts
import { ipNetwork, RateLimiter } from "@aooth/auth";

const limiter = new RateLimiter(); // memory; { store, clock } for Redis and tests

export async function maySend(ip: string) {
  const attempt = await limiter.check("sign-in", `ip:${ipNetwork(ip)}`, ["5/1m", "30/1h"]);
  return attempt.allowed; // else attempt.message, attempt.retryAfterMs
}
```

- `peek()` counts nothing. `new RateLimitStoreMemory({ maxEntries: 50_000 })` when strangers choose the key. In tests `store.clear()` or a `clock: { now }`.
- A limit per address does not replace the lock of the account ([user.md](user.md#locks)), and is no monthly quota: count that in your database.

Docs: https://aooth.moost.org/moost/rate-limit · https://aooth.moost.org/moost/rate-limit-keys · https://aooth.moost.org/moost/client-ip · https://aooth.moost.org/auth/rate-limit
