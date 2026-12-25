---
description: Serve a list of values for selection fields, and give roles the right to read it, with a filter and hidden fields like a table.
---

# Value Help

A selection field needs a list of values, such as the reasons for a refund. When the list is not a table but an array in your code, `AsArbacJsonValueHelpController` serves it with permissions:

```atscript
// src/reason.as
export interface Reason {
    @meta.id
    code: string

    label: string
    active: boolean
    internalNote?: string
}
```

```ts
// src/reasons.ts
import { allowTableRead, defineRole } from "@aooth/arbac";
import {
  type ArbacDbScope,
  ArbacResource,
  AsArbacJsonValueHelpController,
} from "@aooth/arbac-moost";
import { Controller, Inherit, Moost } from "moost";
import { Reason } from "./reason.as";

const reasons = [
  { code: "broken", label: "Arrived broken", active: true, internalNote: "Ask for a photo" },
  { code: "late", label: "Came too late", active: false },
];

@Inherit()
@Controller("reasons")
@ArbacResource("reasons")
export class ReasonsController extends AsArbacJsonValueHelpController<typeof Reason> {
  constructor(app: Moost) {
    super(Reason, reasons, app, "reasons");
  }
}

export const sales = defineRole<object, ArbacDbScope>()
  .id("sales")
  .use(
    allowTableRead<object, ArbacDbScope<typeof Reason>>("reasons", {
      scope: () => ({ filter: { active: true }, projection: { internalNote: 0 } }),
    }),
  )
  .build();
```

`GET /reasons/query` now answers `[{"code":"broken","label":"Arrived broken","active":true}]` for sales.

**Do not forget `@Inherit()`.** Without it the controller has no routes, and every request is a `404`.

## What the rule does {#value-help-controllers}

`allowTableRead` is the right rule, as for a table. Every request needs it, `/meta` too, also without the [interceptor](./arbac-authorize) and with `@Public()`.

| In the scope   | Effect                                                                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filter`       | the other rows are missing in lists, and `404` at `/one/late`                                                                                            |
| `projection`   | the field is not in the rows. In a filter, a sort or `$select` it is `400 Unknown field`, and `$search` does not look into it. The key is always visible |
| `controls`     | for example `{ $search: false }` is a `403` for a search                                                                                                 |
| all other keys | no effect: nothing is written, and there are no related rows                                                                                             |

::: warning Extend the class of Aooth
The value-help controllers of Atscript DB itself do not know scopes. With the interceptor, `allowTableRead` opens only their `/meta`, and a rule with other names shows all rows.
:::

## Values from another service

Extend `AsArbacValueHelpController` and write `query()` and `getOne()`, as in the [docs of Atscript DB](https://db.atscript.dev/http/dictionaries#own-source).

- `query()` gets the `filter` of the request and that of the rule in one. **Apply it completely.**
- Search only in fields for which `this.hasField(name)` is `true`. Nobody else can check what your search looks at.
- Do not override `runQuery()` and the other `run…` methods. If you must, repeat `@ArbacAction("query")` on yours, else the rule has another name.

## In the forms

A field of a form that [points to `Reason`](https://ui.atscript.dev/forms/references) shows a selection only to somebody who may read `reasons`. For all others [`/meta`](./db-meta) leaves the link out, and the field is a plain input.

## Next steps

- [What `/meta` Shows](./db-meta)
- [Serve a Dictionary](https://db.atscript.dev/http/dictionaries): the requests, and hints for the browser
