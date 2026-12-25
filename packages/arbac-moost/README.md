<p align="center">
  <a href="https://aooth.moost.org">
    <img src="https://aooth.moost.org/logo.svg" alt="Aooth" width="120" />
  </a>
</p>

<h1 align="center">@aooth/arbac-moost</h1>

<p align="center">
  Permissions for <a href="https://moost.org">Moost</a> apps: checks on every route, and tables over HTTP where each user gets only their rows and columns.
</p>

<p align="center">
  <a href="https://aooth.moost.org/moost/arbac-authorize"><strong>Documentation →</strong></a>
</p>

---

## Install

```bash
npm install @aooth/arbac-moost @aooth/arbac @aooth/user
```

Your app also needs Moost and Atscript, and with pnpm four more packages: `pnpm add @wooksjs/event-core @wooksjs/event-http @wooksjs/http-body @uniqu/core`. [Installation](https://aooth.moost.org/guide/installation) has all of it, and the build set-up.

## A route of your own on a table

`AsArbacDbController` limits its ready routes. A handler that you write is only checked at the door: may this user call it? What it reads and writes inside is not limited, until you use the scope:

```ts
import { ArbacResource, AsArbacDbController, useArbacDbScope } from "@aooth/arbac-moost";
import { TableController } from "@atscript/moost-db";
import { Get } from "@moostjs/event-http";
import { Order } from "./shop.as";

@TableController(Order)
@ArbacResource("orders")
export class OrdersController extends AsArbacDbController<typeof Order> {
  @Get("open") // needs a role that allows "open" on "orders"
  async open() {
    const scope = await useArbacDbScope<typeof Order>();
    return this.table.count({ filter: scope.filter({ status: "new" }), controls: {} });
  }
}
```

[Your own routes on a table](https://aooth.moost.org/moost/db-custom-routes) has the same for writes, columns and related rows.

## Documentation

- [Wire the app](https://aooth.moost.org/moost/setup)
- [Protect routes](https://aooth.moost.org/moost/arbac-authorize)
- [Tables with permissions](https://aooth.moost.org/moost/db-controllers)
- [Users with roles](https://aooth.moost.org/moost/atscript)
- [Actions on rows](https://aooth.moost.org/moost/db-actions)
- [API](https://aooth.moost.org/api/arbac-moost)

## License

MIT
