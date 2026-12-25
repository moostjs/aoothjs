---
description: Give several roles the same rules - a function that returns them, with parameters, and with the ready functions for tables inside.
---

# Reuse Rules

When two roles need the same rules, write a function that returns them. `definePrivilege` makes one that fits into `.use()`:

```ts
import { definePrivilege, defineRole } from "@aooth/arbac";

type Attrs = { region: string };

const readReports = definePrivilege<Attrs, object>()((...names: string[]) =>
  names.map((name) => ({ resource: `reports.${name}`, action: "read" })),
);

const sales = defineRole<Attrs>().id("sales").use(readReports("orders")).build();
const finance = defineRole<Attrs>().id("finance").use(readReports("orders", "taxes")).build();
```

Mind the two pairs of brackets: the first call sets the types, the second one takes your function. Your function gets the parameters that you choose, and returns a list of rules:

| Key of a rule        | Meaning                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| `resource`, `action` | names or [patterns](./concepts#wildcard-matching)                                               |
| `scope`              | a function as in [Write a Role](./builder#limit-a-rule). Without it, the rule allows everything |
| `effect: "deny"`     | makes it a rule that denies. It cannot have a scope                                             |

## Rules for several tables

The [functions for tables](./privileges) return rules when you call them once more, so you can combine them:

```ts
import { allowTableRead, allowTableWrite, definePrivilege, defineRole } from "@aooth/arbac";
import type { ArbacDbScope } from "@aooth/arbac-moost";

type Attrs = { region: string };

const workInOwnRegion = definePrivilege<Attrs, ArbacDbScope>()(() => {
  const scope = (user: Attrs) => ({ filter: { region: user.region } });
  return [
    ...allowTableWrite<Attrs, ArbacDbScope>("orders", { scope })(),
    ...allowTableRead<Attrs, ArbacDbScope>("customers", { scope })(),
  ];
});

const sales = defineRole<Attrs, ArbacDbScope>().id("sales").use(workInOwnRegion()).build();
```

The role has a flat list of rules in the end. Two functions that allow the same action on the same table [add up](./concepts#the-universe-sentinel), and the one without a scope wins.

## Combine two filters

Never spread two filters into one object: `{ ...a, ...b }` drops the condition of `a` when both have the same column. Use `conjoinScopeFilters(a, b)`, so that both must hold.

## Next steps

- [Permissions for a Table](./privileges)
- [Generate Types](./codegen) with the names of your resources and actions
