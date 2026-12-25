---
description: Allow only so many attempts in a time - rules, the answer you get, reading the budget, and counters in memory or Redis.
---

# Limit Attempts

`RateLimiter` counts how often somebody does something, and tells you when it is too much. For the routes of a Moost app use [Limit Requests](/moost/rate-limit), which is built on it. Use this one everywhere else: in a plain server, a job, or before you send an SMS.

```ts
import { ipNetwork, RateLimiter } from "@aooth/auth";

const limiter = new RateLimiter();

const attempt = await limiter.check(
  "sign-in", // what is limited
  `ip:${ipNetwork("2001:db8:1:2::7")}`, // who
  ["5/1m", "30/1h"], // 5 in a minute, and 30 in an hour
);
if (!attempt.allowed) {
  console.log(429, attempt.message, attempt.retryAfterMs);
}
```

`ipNetwork()` turns an IPv6 address into its network, here `2001:db8:1:2::/64`. One home connection has a huge number of addresses, and would have as many budgets. Behind a proxy, take care that you count the client and not the proxy: [Client IP Behind a Proxy](/moost/client-ip).

::: warning This does not lock accounts
Limit a sign-in twice: per address here, and per account with the [lock](/user/lockout) of `UserService`. The first one does not stop many computers that try one account, the second does not stop one computer that tries many accounts.
:::

## Rules

A rule is a number and a time: `"6/5m"`, or in words `"6 per 5m"`. The units are `ms`, `s`, `m`, `h` and `d`. As an object: `{ limit: 6, window: "5m" }`, where a number for `window` means milliseconds.

- With several rules every one must pass.
- A refused attempt counts too.
- A window starts at a round time, not at the first attempt: for `1h` at the full hour in UTC. So at the end of one window and the start of the next, twice as many can pass within seconds. Add a short rule against that: `["1/1s", "30/1m"]`.
- `1d` is a day in UTC. For "100 exports a month" of a customer keep a counter in your database.
- A wrong rule throws at once: `Invalid rate-limit rule "6/5x" …`. Parse yours at the start with `parseRateLimitRule()`, and an error does not wait for the first request.

## The message {#message-templates}

Write a text of your own after `|`:

```ts
await limiter.check("sign-in", "ip:203.0.113.7", ["6/5m | Too many attempts. Wait {{delta}}."]);
// "Too many attempts. Wait 4 minutes 32 seconds."
```

| Placeholder                                                | Example                |
| ---------------------------------------------------------- | ---------------------- |
| <code v-pre>{{delta}}</code>, time to wait                 | `4 minutes 32 seconds` |
| <code v-pre>{{window}}</code>                              | `5 minutes`            |
| <code v-pre>{{limit}}</code> or <code v-pre>{{max}}</code> | `6`                    |
| `{retryAfter}`, `{window}`, in seconds, and `{limit}`      | `272`, `300`, `6`      |

Without a text you get `Too many requests. Retry after 272 s.`, or the `defaultMessage` that you pass as `{ defaultMessage }` in the fourth argument. The times in words are English. For another language make the text yourself from `code` and `params` below.

## The answer of `check()` {#check-and-the-decision}

| Field                     | Meaning                                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `allowed`                 | `false` when a rule is broken                                                                                                     |
| `limit`, `remaining`      | Of the rule that matters most: the broken one that frees up last, else the one with the least left                                |
| `resetAt`, `resetAfterMs` | When its window ends, as a time and from now. For headers take `resetAfterMs`                                                     |
| `policies`                | All rules, parsed                                                                                                                 |
| `retryAfterMs`, `message` | Only when refused                                                                                                                 |
| `code`, `params`          | Only when refused: `"RATE_LIMITED"` and `{ policy, limit, window, retryAfter }`, times in seconds. `policy` is the first argument |

## Read the budget without using it {#peek-reading-the-budget-without-spending-it}

`peek()` takes the same arguments and counts nothing:

```ts
const left = await limiter.peek("export", "user:ana-id", ["20/1h"]);
left.remaining; // 20
left.allowed; // whether check() would pass now
```

## Several instances {#ratelimitstoreredis}

Without a store each process counts for itself, so three instances allow three times as much. Share the counters in Redis:

```ts
import { RateLimiter } from "@aooth/auth";
import { RateLimitStoreRedis } from "@aooth/auth/redis";
import { Redis } from "ioredis";

const limiter = new RateLimiter({
  store: new RateLimitStoreRedis({ redis: new Redis(process.env.REDIS_URL!) }),
});
```

[Other Redis clients](./store-redis#other-clients) need a wrapper. The keys start with `aooth:rl`, or your `prefix`.

When Redis is down, `check()` rejects. If you let that error through, nobody can sign in meanwhile; if you catch it, nothing is limited. For a sign-in the first is the safer choice.

## Counters in memory {#ratelimitstorememory}

If strangers choose the second argument, a login name for example, limit the number of counters, or they fill your memory:

```ts
import { RateLimiter, RateLimitStoreMemory } from "@aooth/auth";

const store = new RateLimitStoreMemory({ maxEntries: 50_000 });
const limiter = new RateLimiter({ store });
```

When it is full, the oldest counter goes. `evictLast: (key) => boolean` names counters that go only when there are no others. A store of your own needs `hit()`, and `get()` for `peek()`: [RateLimitStore](/api/auth#ratelimitstore).

## Tests {#injectable-clock}

Give the limiter a clock, and move it instead of waiting. `store.clear()` deletes all counters:

```ts
let now = Date.UTC(2030, 0, 1);
const limiter = new RateLimiter({ clock: { now: () => now } });
await limiter.check("sign-in", "ana", ["1/1m"]); // allowed
await limiter.check("sign-in", "ana", ["1/1m"]); // refused
now += 60_000;
await limiter.check("sign-in", "ana", ["1/1m"]); // allowed
```

If you make the memory store yourself, give it the same clock.

## Next steps

- [Limit Requests](/moost/rate-limit) in a Moost app
- [Lock Accounts](/user/lockout)
- [API: RateLimiter](/api/auth#ratelimiter)
