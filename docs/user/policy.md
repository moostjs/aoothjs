---
description: Set a minimum length and other rules for passwords, write your own, check against leaked passwords, and show the rules in a form while the user types.
---

# Password Rules

A rule says whether a new password is good enough. Pass a list of them in the options:

```ts
// src/users.ts
import { ppHasMinLength, ppMaxRepeatedChars, UserService, UserStoreMemory } from "@aooth/user";

export const users = new UserService(new UserStoreMemory(), {
  password: { policies: [ppHasMinLength(12), ppMaxRepeatedChars(3)] },
});
```

`changePassword()` and `setPassword()` check every rule, and throw `POLICY_VIOLATION` when one fails. Nothing is written then.

::: warning `createUser()` does not check them
Call `checkPolicies()` first when somebody chooses a password for a new account. See [Create Users](./service#create-an-account).
:::

## Rules that are there

| Rule                    | Default | The password                                                                |
| ----------------------- | ------- | --------------------------------------------------------------------------- |
| `ppHasMinLength(n)`     | `8`     | has at least `n` characters                                                 |
| `ppHasUpperCase(n)`     | `1`     | has at least `n` capital letters, of any alphabet: `A`, `Ö`, `Я`            |
| `ppHasLowerCase(n)`     | `1`     | has at least `n` small letters, of any alphabet                             |
| `ppHasNumber(n)`        | `1`     | has at least `n` digits                                                     |
| `ppHasSpecialChar(n)`   | `1`     | has at least `n` characters that are no letter and no digit. A space counts |
| `ppMaxRepeatedChars(n)` | `2`     | does not repeat a character more than `n` times in a row                    |

Without any rule only an empty password is refused, and a value that is no text. The Moost forms ask for 8 characters on their own, or for as many as [`ppHasMinLength()`](/moost/forms#password-length) says.

## Write a rule

```ts
import { definePasswordPolicy } from "@aooth/user";

export const noShopWords = definePasswordPolicy({
  rule: (password: string, words: string[]) =>
    !words.some((word) => password.toLowerCase().includes(word)),
  args: [["password", "qwerty", "teashop"]],
  description: "No common words",
  errorMessage: "The password must not contain a common word",
});
```

`description` is the line in a list of rules. `errorMessage` is shown when the rule fails. Without it, the description is.

This rule is checked on the server and can be [shown in the browser](#transferable-policies) too, because its source text is sent there. So it may use only its own arguments and what JavaScript has built in: nothing that you import, no constant from outside. Everything else goes into `args`, and must survive `JSON.stringify()`.

A rule without values needs `args: []`. **If you leave `args` out, only the server checks it.**

## Rules only for the server {#server-only}

Some rules need the network, a database, or the old password. Write them as an object, without `definePasswordPolicy()`:

```ts
import { createHash } from "node:crypto";
import type { PasswordPolicyDef } from "@aooth/user";

/** Asks haveibeenpwned.com with the first 5 characters of the SHA-1 hash. */
export const notLeaked: PasswordPolicyDef = {
  description: "Not in a known data leak",
  errorMessage: "This password is in a known data leak, please choose another one",
  rule: async (password) => {
    const hash = createHash("sha1").update(password).digest("hex").toUpperCase();
    const url = `https://api.pwnedpasswords.com/range/${hash.slice(0, 5)}`;
    try {
      const answer = await fetch(url, { signal: AbortSignal.timeout(2000) });
      return !answer.ok || !(await answer.text()).includes(hash.slice(5));
    } catch {
      return true; // the service is down: do not stop the user
    }
  },
};

export const longerThanTheFirst: PasswordPolicyDef = {
  description: "16 characters when you replace the password that we made",
  rule: (password, context) => !context?.passwordData?.isInitial || password.length >= 16,
};
```

`context.passwordData` is the [password part](./credentials#password) of the user, with hashes and not passwords. It is missing when you call `checkPolicies()` without it.

If a rule throws, the change fails with that error, and your server answers `500`.

## When a rule fails

```ts
import { UserAuthError } from "@aooth/user";
import { users } from "./users.ts";

try {
  await users.changePassword(id, oldPassword, "short");
} catch (error) {
  if (error instanceof UserAuthError && error.type === "POLICY_VIOLATION") {
    error.message; // "Password must be at least 12 characters long"
    error.details?.policies; // every rule: { description, passed, errorMessage, code?, params? }
  }
}
```

The message has the texts of all rules that failed, joined with `; `.

To check without changing anything, call `checkPolicies(password)`. It returns `{ passed, policies, errors }` and does not throw. The history is not part of it: an old password passes here, and is [refused later](./password#history). Pass only a text: a rule may accept something else, such as a list.

All these texts are English. In a Moost app, [`translatePolicyTexts()`](/moost/messages#translate-policy-texts) gives them in the language of the request.

## Show the rules in a form {#transferable-policies}

`getTransferablePolicies()` returns the rules that can run in the browser. Send them with the page or from a route, they are no secret:

```ts
import { users } from "./users.ts";

export const passwordRules = users.getTransferablePolicies();
// [{ rule: "(v) => …", description: "Minimum length 12", errorMessage: "…", code: "PP_MIN_LENGTH", … }]
```

`rule` is the source text of a function. Compile it once, and call it while the user types:

```ts
// in the browser
import type { TransferablePolicy } from "@aooth/user";

export function compileRules(rules: TransferablePolicy[]) {
  const compiled = rules.map(({ rule, description }) => ({
    description,
    check: new Function(`return (${rule})`)() as (password: string) => boolean,
  }));
  return (password: string) =>
    compiled.map(({ description, check }) => ({ description, passed: check(password) }));
}
```

- `new Function` runs the text as code. Compile only what your own server has sent.
- A [`Content-Security-Policy`](https://moost.org/webapp/csp) must allow `'unsafe-eval'` for it. If yours does not, write the check in the browser by hand.
- Rules for the server only are missing in the list. Tell the user about them in words, or the password looks good and is then refused.
- The browser is a help for the user. The server checks again.

The Moost forms do this by themselves, with [ready components](/moost/spa-components) for Vue and React.

## Other languages {#translation}

`code` and `params` are for a translator: `errorMessage` is looked up by `code`, and `description` by `code` with `_DESCRIPTION` at the end. The rules above have codes such as `PP_MIN_LENGTH`. Give your own rules one too. See [Messages and Languages](/moost/messages#password-policies).

## Next steps

- [Change and Confirm a Password](./change-password)
- [API: password rules](/api/user#policy-types)
