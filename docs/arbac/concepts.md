---
description: How a role allows or denies an action - rules, patterns with wildcards, scopes, and the order in which a request is decided.
---

# How a Permission Is Decided

Each question has two names in it: may this user do the **action** `query` on the **resource** `orders`? The answer is no, or yes with a **scope**, which says with which part of the resource.

```ts
import { Arbac, defineRole } from "@aooth/arbac";

type Attrs = { region: string };
type Scope = { filter?: { region: string } };

const arbac = new Arbac<Attrs, Scope>();
arbac.registerRole(
  defineRole<Attrs, Scope>()
    .id("sales")
    .allow("orders", "query", (user) => ({ filter: { region: user.region } }))
    .build(),
);

const ana = { id: "ana-id", roles: ["sales"], attrs: { region: "North" } };

await arbac.evaluate({ resource: "orders", action: "query" }, ana);
// { allowed: true, scopes: [{ filter: { region: "North" } }] }
await arbac.evaluate({ resource: "orders", action: "remove" }, ana);
// { allowed: false }
```

In a Moost app the interceptor and the controllers ask this question for you.

## The words

| Word      | Meaning                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------- |
| Resource  | what is protected: a name of your choice, such as `orders` or `reports.monthly`                            |
| Action    | what somebody wants to do with it. For tables the [names are given](./privileges#which-request-needs-what) |
| Rule      | allows or denies an action on a resource                                                                   |
| Role      | a name with a list of rules. A user can have several                                                       |
| Attribute | something that rules may read about the user, for example the region                                       |
| Scope     | what an allowing rule returns: the part of the resource that the user gets                                 |

## The decision

1. **The roles of the user are looked up.** A name that you did not register is ignored, with one warning in the log. A user without a known role is refused.
2. **A rule that denies wins,** whatever another rule or role allows. It does not matter which rule is more exact, or which came first.
3. **A rule that allows is needed.** Without one the answer is no.
4. **The scopes of all rules that allow are collected.** They add up: what one of them gives, the user gets.

```ts
arbac.registerRole(defineRole<Attrs, Scope>().id("intern").deny("orders", "*").build());

await arbac.evaluate(
  { resource: "orders", action: "query" },
  { ...ana, roles: ["sales", "intern"] },
);
// { allowed: false }
```

So a deny takes a right away from everybody with that role, administrators too. Use it seldom. To give somebody less, leave the rule out.

## No scope means everything {#the-universe-sentinel}

A rule without a scope, and a scope that is empty (`{}`), allow the whole resource. As scopes add up, one such rule makes the limits of all others void:

```ts
arbac.registerRole(defineRole<Attrs, Scope>().id("finance").allow("orders", "query").build());

await arbac.evaluate(
  { resource: "orders", action: "query" },
  { ...ana, roles: ["sales", "finance"] },
);
// { allowed: true, scopes: [{ filter: { region: "North" } }, {}] }  → all orders
```

This is right when Ana also works in finance. It is a mistake when one role has two rules for the same action, one with a scope and one without. See [Users with Several Roles](./several-roles).

A scope function that returns `null` is the opposite: [its rule allows nothing](./builder#a-scope-that-returns-null-undefined-admits-nothing) for this user.

## Patterns {#wildcard-matching}

Names may have parts, divided by dots. `*` stands for anything within one part, `**` for anything, dots included.

| Pattern   | Matches                            | Does not match              |
| --------- | ---------------------------------- | --------------------------- |
| `*`       | `query`, `mark-done`               | `report.export`             |
| `shop.*`  | `shop.orders`                      | `shop`, `shop.orders.items` |
| `shop.**` | `shop.orders`, `shop.orders.items` | `shop`                      |
| `**`      | everything                         |                             |

- Patterns work in rules, for the resource and for the action.
- Upper and lower case count: a rule for `Orders` does not match `orders`.
- `.allow("**", "**")` is a role that may do everything, also what you add next year. `.allow("**", "*")` leaves out actions with a dot in their name.

## What it does not have

- **Roles that inherit.** Give a user both roles, or put the common rules into a [function](./reuse).
- **Conditions.** Decide in the scope function: return a scope, or `null`.
- **Priorities.** A deny wins, always.

## Next steps

- [Write a Role](./builder)
- [Permissions for a Table](./privileges)
