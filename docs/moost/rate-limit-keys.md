---
description: Give every user, session, shop or gift card a budget of its own - ready keys, a key from your own sign-in, a key from the request body, and how attackers get around a careless one.
---

# Limit per User, Shop or Account

By default every address has a budget. With `key` it belongs to somebody else:

```ts
// src/exports.ts
import { RateLimit } from "@aooth/auth-moost";
import { Post } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("exports")
export class ExportsController {
  @Post("orders")
  @RateLimit("20/1h", { key: "user" })
  exportOrders() {
    return { started: true };
  }
}
```

Ana has 20 exports an hour, from her laptop and her phone together. Ben has his own 20, also in the same office.

| `key`                     | Who has a budget                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `"ip"` (default)          | the address of the client. For IPv6 the network (`/64`), because one home has countless addresses |
| `"user"`                  | the signed-in user                                                                                |
| `"session"`               | one device of the user                                                                            |
| `"refresh-token"`         | the refresh token in the request. A request without one is not counted                            |
| a name of yours, `"shop"` | [what your code sets](#the-subject-seam-setratelimitsubject)                                      |
| a function                | [what it returns](#custom-key-functions-run-pre-guard)                                            |

Every name falls back to the address: on a public route a visitor without a sign-in shares a budget with the others at that address.

## A key that you know after the sign-in {#the-subject-seam-setratelimitsubject}

All users of one shop share a budget. An interceptor finds the shop and sets the key:

```ts
// src/shop-limit.ts
import { setRateLimitSubject, useAuth } from "@aooth/auth-moost";
import { defineBeforeInterceptor, TInterceptorPriority } from "moost";
import { users } from "./db";

export const shopLimit = defineBeforeInterceptor(async () => {
  const session = useAuth().getAuthContext();
  if (!session) return; // nobody is signed in: the address counts
  const user = await users.getUser(session.userId);
  if (user.shop) setRateLimitSubject("shop", `shop:${user.shop}`);
}, TInterceptorPriority.GUARD);
```

```ts
app.applyGlobalInterceptors(...rateLimitInterceptors(), authGuardInterceptor(), shopLimit);
```

```ts
@RateLimit("1000/1h", { key: "shop" })
```

- Register the interceptor **after** the guard, with the [priority `GUARD`](https://moost.org/moost/interceptors#order). What is set later, in the handler for example, is not seen.
- Check that there is a value, as above. Otherwise all users without a shop share the budget `shop:null`.
- Put a prefix of your own into the value, `shop:` here. Values with the same `id` and the same text share one budget.
- An app with another sign-in than Aooth sets `"user"` in the same way. A value that you set wins over the user of Aooth.

## A key from the request {#custom-key-functions-run-pre-guard}

A function gets its key from the request itself. This one limits the guesses for one gift card, from however many addresses they come:

```ts
// src/gift-cards.ts
import { Public, RateLimit } from "@aooth/auth-moost";
import { Body, HttpError, Post } from "@moostjs/event-http";
import { useBody } from "@wooksjs/http-body";
import { Controller } from "moost";

// The one spelling of a card number, for the limit and for the handler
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
  @RateLimit("30/5m", { id: "gift-card-ip" })
  @RateLimit("5/15m", { id: "gift-card-number", key: cardNumber })
  balance(@Body() body: { card?: unknown }) {
    const card = normalize(body);
    if (!/^[A-Z0-9]{16}$/.test(card)) throw new HttpError(400, "This is no card number");
    return { card, balance: 25 };
  }
}
```

An attacker looks for a way to get a fresh budget, or none at all:

- **Another spelling.** If the handler accepts `abcd 1234` and `ABCD-1234` as one card, the key must be the same for both. Use one function for the two.
- **Another type.** `null` or `undefined` as a key means "do not count this request". Return that only for a request that can do no harm. Here a `card` that is a number or a list counts under `card:`.
- **Somebody else's budget.** Whoever knows a card number can use up its tries, and the owner waits. Where that hurts, put the address into the key: `` `card:${card}|${address}` ``.

The function runs **before** the guard, so that a flood costs nothing. It cannot see who is signed in; use a name for that. If you count in memory, [limit the number of counters](/auth/rate-limit#ratelimitstorememory), because a stranger chooses the key.

::: warning Take the network, not the address
In a key of your own, wrap the address: `ipNetwork(useRequest().getIp())`, with `ipNetwork` from `@aooth/auth-moost` and `useRequest` from `@wooksjs/event-http`. A home connection with IPv6 has 2<sup>64</sup> addresses, and each would have a budget.
:::

## Another default key {#default-key}

`rateLimitInterceptors({ key: "user" })` changes the key of all limits that name none, also of the [bundled ones](./rate-limit-bundled). The limits inside the sign-in flows always count by address. So a `key` that reads the address from a header of your own is no replacement for [`trustProxy`](./client-ip).

With a name as the default key, the limits run after the guard. A flood of wrong tokens then costs one lookup each, and on a route that needs a sign-in it is never counted: the guard answers `401` before.

## Next steps

- [Limits of the Auth Routes](./rate-limit-bundled)
- [Client IP Behind a Proxy](./client-ip)
- [Limit Attempts](/auth/rate-limit) without a route
