---
description: Use roles and permissions without Moost - one package without dependencies on a framework, in Express, a worker or a command line tool.
---

# Use the Engine Alone

The permission engine is one class. It needs no framework, no database and no user table: you give it the roles, and ask it.

```bash
npm install @aooth/arbac
```

```ts
// src/orders.ts
import { createServer } from "node:http";
import { Arbac, defineRole, effectiveScope, normalizeScopes } from "@aooth/arbac";

interface Attrs {
  region: string;
}
interface Scope {
  filter?: { region: string };
}

const arbac = new Arbac<Attrs, Scope>();
arbac.registerRole(
  defineRole<Attrs, Scope>()
    .id("sales")
    .allow("orders", "read", (user) => ({ filter: { region: user.region } }))
    .build(),
);

// Your own: who sends this request? Here a fixed user
async function whoIs(_header?: string) {
  return { id: "ana-id", roles: ["sales"], attrs: { region: "North" } };
}

createServer(async (request, response) => {
  const user = await whoIs(request.headers.authorization);
  const answer = await arbac.evaluate({ resource: "orders", action: "read" }, user);
  const scopes = normalizeScopes(answer);
  if (!scopes) {
    response.writeHead(403).end();
    return;
  }
  const { filter } = effectiveScope(scopes); // { region: "North" }, or undefined for all rows
  response.end(JSON.stringify({ filter }));
}).listen(3000);
```

`@aooth/arbac` brings its functions for [roles](./builder) and [scopes](./scopes). Its only dependency is `@aooth/arbac-core`, the class itself.

## What you pass

| Field of the user | Meaning                                                                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | given to the scope functions, as a text                                                                                                  |
| `roles`           | the names of the roles. Empty, or only unknown names: refused                                                                            |
| `attrs`           | the attributes, or a function `(id) => attrs` that loads them. It may be `async`, and runs only when a scope needs it, once per question |
| `attenuate`       | optional: [fewer rights](./attenuation#without-moost) for this one question                                                              |

The scope can be any object of your own. The engine only collects it. With the names of Aooth, such as `filter` and `projection`, you can use the [functions that combine scopes](./scopes).

## Good to know

- Decide by `answer.allowed` or `normalizeScopes(answer)`. When the answer is no, there is no `scopes`.
- Use names from a fixed list as resources. The engine remembers each name that it is asked about, so one name for each row, such as `orders.17`, fills the memory. Put the row into the scope.
- `registerRole()` can be called at any time. A role with the same name replaces the old one.
- An unknown role is a warning in the log, once per `Arbac`.

## Test a pattern {#arbacpatterntoregex}

```ts
import { arbacPatternToRegex } from "@aooth/arbac";

arbacPatternToRegex("shop.*").test("shop.orders"); // true
arbacPatternToRegex("shop.*").test("shop.orders.items"); // false
```

The [patterns](./concepts#wildcard-matching) are explained with the rules.

## Next steps

- [How a Permission Is Decided](./concepts)
- [Apply Scopes in Your Own Code](./scopes)
- [API: @aooth/arbac-core](/api/arbac-core)
