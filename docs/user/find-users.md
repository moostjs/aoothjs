---
description: Sign in with a user name, an email address or a phone number, find the right account for a typed address, and refuse names that look like the address of somebody else.
---

# Login Names

A login name is what somebody types to sign in. The `username` always is one. An email address or a phone number can be one too, if you say so:

```ts
import { UserService, UserStoreMemory } from "@aooth/user";

type ShopUser = { email?: string; phone?: string };

const store = new UserStoreMemory<ShopUser>(undefined, { handleFields: ["email", "phone"] });
const users = new UserService<ShopUser>(store, { emailField: "email" });

const ana = await users.createUser("ana", "correct horse", { email: "ana@shop.example" });
await users.activateAccount(ana.id);

await users.login("ana@shop.example", "correct horse"); // the same account as "ana"
```

With a database, `UsersStoreAtscriptDb` takes them from the model. How to mark the columns is in [Your User Table](/guide/atscript-db#email-and-phone), and [without `@aooth/arbac-moost`](./stores#handle-fields) you pass the same list to the store.

- `username` is compared first, then the columns in your order.
- Every letter counts: `Ana@shop.example` does not find `ana@shop.example`. With a database, two lines in the model change that: see [Upper and lower case](#lower-case).
- Two accounts cannot have the same address. The second `createUser()` or `update()` throws `ALREADY_EXISTS`.

## Upper and lower case {#lower-case}

People type `Ana` on a phone and `ana` at a desk, and mean one account. Say it in your user model, and [the table stores and looks up every name and address in lower case](https://db.atscript.dev/api/normalization):

```atscript
// src/user.as
@db.table 'users'
export interface User extends AoothUserCredentials {
    @aooth.user.email
    @db.index.unique
    @normalize.trim
    @normalize.lowercase
    email?: string.email
}

annotate User {
    @normalize.trim
    @normalize.lowercase
    username
}
```

`username` comes from Aooth's model, so it is marked with [`annotate`](https://atscript.dev/packages/typescript/ad-hoc-annotations#when-blocks-apply). Now `login("ANA", …)` signs Ana in, and a second account `aNa` is refused with `ALREADY_EXISTS`.

- This works with `UsersStoreAtscriptDb`. `UserStoreMemory` compares every letter.
- `createUser()` returns the name as you passed it. Read the account again when you need the stored one.
- **Rows that are there already are not changed,** and an old `Ana` is not found any more. Rewrite them once, as shown in [Rows from before](https://db.atscript.dev/api/normalization#existing-rows).

## Which lookup to take

| Method                   | Looks at                           | For                                                                                           |
| ------------------------ | ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `getUser(id)`            | the `id`                           | everything after the sign-in. Throws `NOT_FOUND`                                              |
| `findByHandle(text)`     | `username`, then the columns       | sign-in and "forgot your password". Returns `null` for nobody                                 |
| `findByIdentifier(text)` | `id`, `username`, then the columns | a search field for administrators. **Not for a sign-in**: with an id it finds the account too |

`login()` uses the second one.

## Send mail to the stored address, not to the typed one {#stored-handle}

A database can take two different addresses for the same. MySQL finds `ana@example.com` when somebody types `ana@éxample.com`, a domain that an attacker can own. So the row that you found does not prove that the typed address is Ana's:

```ts
import { sendMail } from "./mail.ts";
import { users } from "./users.ts";

export async function forgotPassword(typed: string) {
  const user = await users.findByHandle(typed.trim().toLowerCase());
  const address = user && users.storedHandle(user, typed);
  if (address?.includes("@")) await sendMail(address, "https://shop.example/reset#…");
}
```

`storedHandle()` returns the value as it is in the row, or `undefined` when it is not really the same. When somebody types `ana`, it returns `"ana"`, which is no address. To send mail also then, take [`getCorrespondenceEmail()`](#email-field).

The complete recipe is in [Password Reset](/auth/password-reset).

## Names that look like an address {#names-that-look-like-an-address}

::: danger Somebody can take your address as a user name
The user name is compared first. If Mallory may choose the name `ana@shop.example`, that address leads to Mallory's account, and Ana can no longer sign in or reset her password with it. `createUser()` does not refuse this.
:::

When people choose their name, allow no `@`, no `+` and no digit at the start, and check it on the server:

```ts
export const isUserName = (name: string) => /^[a-z][a-z0-9._-]{2,29}$/.test(name);
```

If the address is the user name in your app, let nobody write it by hand: create the account only after a mail to this address was answered. The [sign-up](/moost/signup) and the [invites](/moost/invites) of the Moost flows check both cases.

The same care counts for the email column. Whoever may change it without a proof can write in an address that is not theirs, and its owner cannot use it any more. Ask for a [code by mail](./one-time-codes) first.

## The address of an account {#email-field}

`getCorrespondenceEmail(user)` returns the address for notices, the first one that exists:

1. `account.verifiedEmail`: the last address that the user has proven. Your code writes it with `setVerifiedEmail(id, email)`, or with `activateAccount(id, { verifiedEmail })`. The Moost flows do that by themselves.
2. the address of a confirmed second factor named `email`
3. the column `emailField`, which nobody has proven

`emailField` in the options names that column. A store that found it in the model fills it in.

Override the method when the address is somewhere else. It may return a promise, so always `await` the result.

## Next steps

- [Your User Table](/guide/atscript-db#email-and-phone)
- [Password Reset](/auth/password-reset)
- [Phone Numbers as Login](/moost/recovery-and-handles) in the Moost flows
