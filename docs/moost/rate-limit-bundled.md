---
description: The limits that the routes and flows of Aooth bring along - route, id, rule and key - and how to change a number, a text, or switch one off.
---

# Limits of the Auth Routes

The routes and flows of Aooth have limits ready. They count as soon as you [install the interceptors](./rate-limit).

| Id                             | Limit            | For each      | Where                                                                                                          |
| ------------------------------ | ---------------- | ------------- | -------------------------------------------------------------------------------------------------------------- |
| `aooth.trigger`                | 150 in 5 minutes | address       | `POST /auth/trigger`, `/auth/change-password`, `/auth/add-mfa` together                                        |
| `aooth.refresh`                | 150 in 5 minutes | address       | `POST /auth/refresh`                                                                                           |
| `aooth.refresh-token`          | 10 in 1 minute   | refresh token | `POST /auth/refresh`                                                                                           |
| `aooth.invite-post-redemption` | 30 in 5 minutes  | address       | `GET /auth/invite/post-redemption`                                                                             |
| `aooth.token`                  | 150 in 5 minutes | address       | `POST /auth/token` of the [authorization server](./authorization-server)                                       |
| `aooth.token-refresh`          | 10 in 1 minute   | refresh token | the same, when an app refreshes                                                                                |
| `aooth.register`               | 20 in 1 hour     | address       | `POST /auth/register`, where [connectors](./authz-connectors) register themselves                              |
| `aooth.send`                   | 20 in 15 minutes | address       | each code or link for a recovery, a sign-up or a sign-in by link, inside the flow                              |
| `aooth.send-user`              | 10 in 1 hour     | account       | each code after the password: second factor, a new factor, the proof for a [provider account](./oauth-linking) |

- The numbers are per address, so an office or a school with one address shares them. A sign-in takes two to four requests: 150 are enough for about 40 sign-ins in 5 minutes. Raise `aooth.trigger` if that is not enough.
- "Address" in the first rows is the [`key` option](./rate-limit-keys#default-key) of the interceptors. The last two rows always count as written.
- `aooth.trigger` counts every request, also those without a sign-in to the two protected routes.
- `aooth.send` counts also when nothing is sent, because the address is unknown. So the limit tells nobody who has an account.
- `aooth.send-user` counts every sign-in that gets to the code, also when no new message goes out because the last one was sent only seconds ago.
- The logout, the status, the [sessions](./sessions), the [provider accounts](./oauth-linking) and `GET /auth/authorize` have no limit of their own. They follow [your `rules` for all routes](./rate-limit#default-rules).

These limits hold back one caller. Against many computers there are more counters: wrong codes and sent codes [per account](./codes), and the [lock](./lockout) after wrong passwords.

## Change a limit {#change}

`policies` replaces the rules by the id. The key and the place stay as they are:

```ts
import { rateLimitInterceptors } from "@aooth/auth-moost";

const limits = rateLimitInterceptors({
  policies: {
    "aooth.trigger": "600/5m", // a school behind one address
    "aooth.send": ["5/15m | Too many messages. Try again in {{delta}}.", "10/1d"],
    "aooth.register": false, // switched off
  },
});

app.applyGlobalInterceptors(...limits, authGuardInterceptor());
```

It works for your own limits too, by the `id` in `@RateLimit`.

- An unknown id throws at the start, and names those that exist. Import your controllers before this line, because an id exists only after its class was loaded.
- An empty list throws too. Use `false`.
- [`rules` and a limit on the class](./rate-limit#which-policies-apply) do not change these routes.

## What the user sees {#texts}

A `429 RATE_LIMITED`, with [the usual headers and text](./rate-limit). For `aooth.send` and `aooth.send-user` the flow ends with it, and the user starts again later. The text comes from the rule, else from the `message` of the interceptors, else it is the built-in one.

Other limits have [codes of their own](./error-codes): `AOOTH_CODE_LIMIT_REACHED` for too many wrong codes.

## Next steps

- [Limit per User, Shop or Account](./rate-limit-keys)
- [One-Time Codes](./codes)
- [Client IP Behind a Proxy](./client-ip)
