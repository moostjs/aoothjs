---
description: Behind a proxy or load balancer, tell the server which one to trust - else all users share one address, one rate limit, and one entry in the session list.
---

# Client IP Behind a Proxy

If nginx, a load balancer or a CDN stands in front of your server, every request seems to come from it. Say how many proxies there are:

```ts
import { MoostHttp } from "@moostjs/event-http";

app.adapter(new MoostHttp({ trustProxy: 1 })).listen(3000); // one proxy in front
```

Without this line all your users have one address together. After 150 requests in 5 minutes [nobody can sign in](./rate-limit-bundled).

## What uses the address

- the [rate limits](./rate-limit) by address, also the ones inside the flows
- the counters of [one-time codes](./codes)
- the [session list](./sessions), which shows it to the user
- [trusted devices](./devices), if you bind them to the address
- [`useRequest().getIp()`](https://wooks.moost.org/webapp/client-address) in your own code

There is one setting for all of them, and it is the one of Moost.

## What to trust {#trust}

| `trustProxy`                             | Take it when                                                                            |
| ---------------------------------------- | --------------------------------------------------------------------------------------- |
| `1`, `2`, …                              | that many proxies are in front, and nobody can get around them                          |
| `["10.0.0.0/8"]`                         | you know the addresses of your proxies. Best if the server can also be reached directly |
| `{ addresses: ["10.0.0.0/8"], hops: 1 }` | clients are in the same network as the proxy                                            |
| a function                               | you have a rule of your own                                                             |

`true` is refused at the start. The headers `X-Forwarded-*` count, or `Forwarded` with `proxyHeaders: "forwarded"`; never both. [Client Address behind a Proxy](https://moost.org/webapp/client-ip) explains each form.

::: danger Do not trust more than there is
With a number that is too high, or when clients reach the server without the proxy, a client chooses its own address: it sends the header itself. Each request then comes from a new address, and no limit per address holds.
:::

## Check it

Ask your server from outside:

```ts
import { Public } from "@aooth/auth-moost";
import { Get } from "@moostjs/event-http";
import { useRequest } from "@wooksjs/event-http";
import { Controller } from "moost";

@Controller("ip")
export class IpController {
  @Get("")
  @Public()
  ip() {
    return { ip: useRequest().getIp() };
  }
}
```

```bash
curl https://shop.example/ip
curl https://shop.example/ip -H "X-Forwarded-For: 6.6.6.6"
```

Both must show your own address. If the second one shows `6.6.6.6`, the setting trusts too much. Remove the route again.

## Next steps

- [Limit Requests](./rate-limit)
- [Before production](./setup#production)
