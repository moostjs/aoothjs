---
description: Every export of @aooth/arbac-core - the class Arbac with evaluate() and attenuate, the types of roles and rules, and arbacPatternToRegex.
---

# @aooth/arbac-core

The permission engine alone, without dependencies. [`@aooth/arbac`](./arbac) exports all of it again and adds the functions that write roles, so you rarely install this package yourself. Guides: [How a Permission Is Decided](/arbac/concepts) and [Use the Engine Alone](/arbac/core).

## `Arbac<TUserAttrs, TScope>` {#arbac-tuserattrs-extends-object-tscope-extends-object}

Holds the roles, and answers whether a user may do something. Both type parameters are objects of your own: the attributes of a user, and the scope that a rule returns.

```ts
const arbac = new Arbac<TUserAttrs, TScope>();
```

| Method                       | What it does                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------ |
| `registerRole(role)`         | adds a role. One with the same `id` is replaced. Returns the instance          |
| `registerResource(resource)` | prepares a resource name. `evaluate()` does it by itself. Returns the instance |
| `evaluate(res, user)`        | the answer, a promise                                                          |

### `evaluate(res, user)` {#evaluate}

```ts
evaluate(
  res: { resource: string; action: string },
  user: {
    id: string | undefined;
    roles: string[];
    attrs: TUserAttrs | ((userId) => TUserAttrs | Promise<TUserAttrs>);
    attenuate?: { roles?: string[]; attrs?: Partial<TUserAttrs>; allowUnheldRoles?: boolean };
  },
): Promise<TArbacEvalResult<TScope>>;
```

- A deny of one role wins over the allows of all roles.
- `attrs` as a function runs at most once for each call, and only when a rule with a scope matches.
- A role that is not registered adds nothing. The log warns once about each name.
- A scope function that returns `null` or `undefined` adds nothing. If no other rule allows the action, it is refused.
- A scope function must not be `async`: its promise throws.

| Field of `attenuate` | Meaning                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `roles`              | only these of the user's roles count. `[]` refuses everything. Left out: all roles                                                          |
| `attrs`              | these values replace the attributes of the user                                                                                             |
| `allowUnheldRoles`   | `true` also takes roles that the user does not have, for a [preview](/arbac/attenuation#view-as-—-previewing-a-role-the-user-does-not-hold) |

Both must allow the action: the user with all roles, and the limited view. The answer then has two lists of scopes, and a row must fit both. [Tokens with Fewer Rights](/arbac/attenuation#without-moost) shows how to combine them.

For subclasses, `roles`, `resources`, `evalRoleForResource()` and `evaluateForRoles()` are `protected`.

## Types

### `TArbacEvalResult<TScope>` {#tarbacevalresult}

```ts
interface TArbacEvalResult<TScope> {
  allowed: boolean;
  scopes?: TScope[]; // one for each rule that allows. {} means: no limit
  credScopes?: TScope[]; // the scopes of the limited view, only with `attenuate`
}
```

When `allowed` is `false`, both lists are missing.

### `TArbacRole<TUserAttrs, TScope>` {#tarbacrole}

```ts
interface TArbacRole<TUserAttrs, TScope> {
  id: string;
  name?: string;
  description?: string;
  rules: TArbacRule<TUserAttrs, TScope>[];
}
```

[`defineRole()`](./arbac#definerole) builds one.

### `TArbacRule<TUserAttrs, TScope>` {#tarbacrule}

```ts
type TArbacRule<TUserAttrs, TScope> =
  | {
      resource: string;
      action: string;
      scope?: (userAttrs: TUserAttrs, userId: string) => TScope | null | undefined;
    }
  | { resource: string; action: string; effect: "deny" };
```

A rule without `effect` allows. A deny has no scope: it is for everything.

### `TArbacCompiledRule`, `TArbacRoleForResource` {#compiled-types}

The prepared form of a rule and of a role, for a subclass that overrides `evaluateForRoles()`.

## `arbacPatternToRegex(pattern)` {#arbacpatterntoregex}

```ts
function arbacPatternToRegex(input: string): RegExp;
```

The regular expression for a [pattern](/arbac/concepts#wildcard-matching) of a rule: `*` is any text without a dot, `**` any text. It must match the whole name.
