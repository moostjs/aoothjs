# Password rules and hashing

All options stand under `password` of `UserService`.

## Rules

```ts
import {
  definePasswordPolicy,
  type PasswordPolicyDef,
  ppHasMinLength,
  ppMaxRepeatedChars,
} from "@aooth/user";

// In the browser and on the server: `args` is given
export const noShopWords = definePasswordPolicy({
  rule: (password: string, words: string[]) =>
    !words.some((word) => password.toLowerCase().includes(word)),
  args: [["password", "qwerty"]],
  description: "No common words",
  errorMessage: "The password must not contain a common word",
});

// Only on the server: a plain object
export const longerThanTheFirst: PasswordPolicyDef = {
  description: "16 characters when you replace the password that we made",
  rule: (password, context) => !context?.passwordData?.isInitial || password.length >= 16,
};

export const policies = [
  ppHasMinLength(12),
  ppMaxRepeatedChars(3),
  noShopWords,
  longerThanTheFirst,
];
```

- Ready ones: `ppHasMinLength(8)`, `ppHasUpperCase(1)`, `ppHasLowerCase(1)`, `ppHasNumber(1)`, `ppHasSpecialChar(1)`, `ppMaxRepeatedChars(2)`; the numbers are the defaults. Letters of every alphabet count as letters, and a special character is neither letter nor digit.
- `changePassword()` and `setPassword()` check all rules, `createUser()` checks none. Without rules only an empty password, or one that is no text, is refused. The bundled forms ask for 8 characters, or for as many as `ppHasMinLength()` says.
- `definePasswordPolicy()` **without `args` is checked only on the server**; a rule without values needs `args: []`.
- The source text of a rule with `args` is sent to the browser: it may use only its arguments and built-ins, no import and no constant from outside. `args` must survive `JSON.stringify()`.
- A rule that throws makes the change fail with that error (`500`). Catch a network that is down in the rule.
- `rule` is a function. A text is refused.
- Give your rules a `code` (and `params`) for translations: [messages.md](messages.md).
- `checkPolicies(password, user.password?)` returns `{ passed, policies, errors }`, does not throw, and does not look at the history.

In a form of your own: `users.getTransferablePolicies()` gives `{ rule, description, errorMessage, code, params }[]`. Compile with `new Function("return (" + rule + ")")()`, only what your server sent; a `Content-Security-Policy` must allow `'unsafe-eval'`. The bundled `AsPasswordRules` component does it. Rules for the server only are missing in the list.

## Hashing

scrypt, a salt per password. Each hash remembers its settings.

| Option                          | Default                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `scryptN`, `scryptR`, `scryptP` | `16384`, `8`, `5`. When you set one of the three, a missing `scryptP` is `1` |
| `keyLength`                     | `64` bytes                                                                   |
| `pepper`                        | none                                                                         |

- Raise the cost at any time (`{ scryptN: 2 ** 17, scryptP: 1 }`): old hashes stay valid and are replaced at the next sign-in. One hash needs `128 × N × r` bytes, less than 1 GiB.
- **Pepper**: decide before the first user. Adding, changing or losing it locks out every user until each sets a new password. Stop the start when the variable is missing: `if (!pepper) throw new Error(…)`. An empty default lets the server work on without it. All services that share the user table need the same one.
- `isPasswordExpired(user)` and `user.password.isInitial`: `UserService` does not refuse such a sign-in; the Moost sign-in asks for a new password.
- Hashes of bcrypt or Argon2 cannot be imported: create the accounts without a password and let the owners reset it.
- `PasswordHasher` works alone: `hash()`, `verify()` (`false` for a broken hash), `generatePassword(16)`.
- In tests: `{ scryptN: 1024, scryptR: 1, scryptP: 1 }`. Never in the app.

Docs: https://aooth.moost.org/user/password · https://aooth.moost.org/user/policy
