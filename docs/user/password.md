---
description: How passwords are hashed, what the cost and the pepper do, how old hashes get stronger, and how to refuse old passwords or let them expire.
---

# Password Hashing

Passwords are stored as [scrypt](https://en.wikipedia.org/wiki/Scrypt) hashes, each with a salt of its own. The defaults are safe, so you can leave this page unread until you want to change something. All options stand under `password`:

```ts
import { UserService, UserStoreMemory } from "@aooth/user";

const DAY = 24 * 60 * 60_000;

export const users = new UserService(new UserStoreMemory(), {
  password: {
    historyLength: 5, // refuse the last 5 passwords
    maxAgeMs: 365 * DAY, // ask for a new one after a year
  },
});
```

| Option          | Default | Meaning                                                                  |
| --------------- | ------- | ------------------------------------------------------------------------ |
| `scryptN`       | `16384` | cost in memory and time, a power of two                                  |
| `scryptR`       | `8`     | block size                                                               |
| `scryptP`       | `5`     | number of passes. It is `1` as soon as you set one of the three yourself |
| `keyLength`     | `64`    | length of the hash in bytes                                              |
| `pepper`        | none    | [a secret](#pepper) that is added to every password                      |
| `historyLength` | `0`     | [how many old passwords](#history) are refused                           |
| `maxAgeMs`      | off     | [how long a password is good](#expiry)                                   |
| `policies`      | none    | [rules](./policy) for a new password                                     |

## Cost {#cost-tuning}

The defaults are one of the [settings that OWASP recommends](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt). They need 16 MiB for each password that is checked. With more memory a stolen hash is harder to attack:

```ts
const users = new UserService(store, { password: { scryptN: 2 ** 17, scryptP: 1 } }); // 128 MiB
```

- One hash needs `128 × N × r` bytes. It must be less than 1 GiB, or every new password fails with a `RangeError`.
- Every sign-in pays the price, also one with a wrong password. Measure it on your server.
- Node.js runs four hashes at a time. The variable `UV_THREADPOOL_SIZE` changes that.

**You can raise the cost at any time.** Each hash remembers its own settings and stays valid. When its owner signs in the next time, it is replaced by a stronger one. Whoever never signs in keeps the old hash. A lower cost changes no existing hash.

## Pepper {#pepper}

A pepper is a secret of your server that goes into every hash. With it, a copy of the database is not enough to guess passwords. Keep it outside of the database:

```ts
import { UserService, UserStoreMemory } from "@aooth/user";

const pepper = process.env.PASSWORD_PEPPER; // openssl rand -base64 32
if (!pepper) throw new Error("PASSWORD_PEPPER is not set");

export const users = new UserService(new UserStoreMemory(), { password: { pepper } });
```

::: danger Decide before the first user, and never lose it
All of these lock out every user until each has set a new password:

- you add a pepper to an app that has users
- you change it, or lose it. There is no way to give an old and a new one
- the variable is missing at one start. Without the check above, the server then works on without a pepper: old passwords fail, and new ones are stored without it

Keep a copy where you keep the keys of your backups.
:::

## Old passwords {#history}

A new password that is equal to the current one is always refused with `PASSWORD_IN_HISTORY`. With `historyLength: 5` the five before it are refused too. They are kept as hashes, and each of them costs one hash more when a password changes.

`setPassword()` follows the same rule as `changePassword()`.

## Expiry {#expiry}

With `maxAgeMs` a password gets old. `UserService` does not refuse it, you ask:

```ts
const { user } = await users.login("ana", "correct horse");
if (users.isPasswordExpired(user) || user.password.isInitial) {
  // let the user choose a new one, before the sign-in is complete
}
```

`isInitial` is `true` while the password is one that `createUser()` made up. The Moost [sign-in](/moost/login) asks for a new password in both cases.

## Users of another system

Hashes of bcrypt or Argon2 cannot be read. Create the accounts without a password, and let their owners set one with a [password reset](/auth/password-reset).

## Hash and generate yourself {#generatepassword}

The class behind it can be used alone:

```ts
import { PasswordHasher } from "@aooth/user";

const hasher = new PasswordHasher();
const stored = await hasher.hash("correct horse");
await hasher.verify("correct horse", stored); // true
await hasher.verify("correct horse", "no hash"); // false, it does not throw

hasher.generatePassword(); // 16 characters
```

A generated password has small and capital letters, a digit and a special character, and at least 8 characters.

## Tests {#tests}

The cost is meant to be slow. Take a cheap one in tests:

```ts
const password = { scryptN: 1024, scryptR: 1, scryptP: 1 };
const users = new UserService(new UserStoreMemory(), { password });
```

::: danger Only in tests
Such a hash can be attacked quickly when it gets out. Keep the numbers in the test files, not in a setting of the app.
:::

## Next steps

- [Password Rules](./policy)
- [Change and Confirm a Password](./change-password)
