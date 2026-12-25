---
description: Give users one-time codes for the day when they lose their phone - switch recovery codes on, know when they are shown, what a used code opens, and what to do when none is left.
---

# Recovery Codes

A user who loses the phone with the authenticator app cannot sign in any more, and somebody has to check who is asking. Recovery codes save you that. The user gets ten codes to print or to keep, and signs in with one of them in place of the second factor. Each works once.

## Switch them on {#set-up}

```ts
// src/users.ts
import { UserService } from "@aooth/user";
import { UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import { db } from "./db";
import { User } from "./shop.as";

export const users = new UserService(new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }), {
  recoveryCodes: true,
});
```

The column `recoveryCodes` comes with the model of Aooth. It holds hashes, so nobody can read a code from [your user table](/guide/atscript-db). A [store of your own](/user/store-custom) has to save it, too, else the user gets an error in place of codes. In the browser, add the component `AsCopy` to `components` in [your page](./spa-components#page), next to `AsQrCode`.

If you take the option out again, codes that exist are not accepted. Nobody is locked out by that: everybody who has codes has a second factor, too.

## When the user gets them {#list}

- **After a second factor was set up**, a [passkey](./passkeys) too, if the account has no codes. That happens at the sign-in, in an [invite](./invites), or under [Manage MFA](./manage-mfa).
- **On demand** under Manage MFA: "Make new recovery codes". The new list replaces the old one.

The form shows the list, and has one button: "I have saved them". **The codes work from this click on.** Before it, nothing is stored. If the user closes the page, the account has no codes, or keeps the old ones. The same is true when the codes or the factors change in another window meanwhile: the answer is a `410`. The list is not shown a second time.

The owner is told of a new list: [`deliver()`](./flow-setup#deliver) gets a `security-alert` with the `reason` `recovery-codes-made`. There is none for the list that comes with the first factor of an account.

Users who set up their factor before you switched the codes on get no list by themselves. They make one under Manage MFA, or get it with their next factor.

A code looks like `7K2M-QX4T-9B0R-HZ5E`. Upper and lower case, dashes and spaces make no difference, and neither do letters that look like a digit.

## At the sign-in {#sign-in}

Every form that asks for the second factor has a button "Use a recovery code", if the account has some. The one that asks for a passkey has it, too. The password, a [link](./magic-link-flow) or a [provider](./oauth) comes first, as always. After a sign-in with a passkey no second factor is asked, so no code is needed. The form for a [forgotten password](./recovery) takes no recovery code.

- Wrong codes count for the [lock](./lockout), together with wrong passwords and wrong codes of the app. During a lock a right code is refused, too, except in a [browser that the user knows](./lockout#known-browsers), if you allow that.
- [`deliver()`](./flow-setup#deliver) gets a `security-alert` with the `reason` `recovery-code-used`, and how many codes are `left` in `context`. It goes to the [address for notices](./devices#security-notices). Say in the mail what to do if it was somebody else: choose a new password, which ends the other sessions, then look at the factors and make new codes.
- With three codes or fewer the user is told before the session starts.
- `ctx.recoveryCodes.left` has the number in [`afterLogin()`](./flow-hooks). It is missing when no code was used.

## What a code opens {#what-it-opens}

| Where                                   | A recovery code                                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| second factor at the sign-in            | is enough, also when [your rule](./mfa-policy) has the mode `"required"`, or allows only passkeys               |
| the proof in Manage MFA                 | is enough, so the user can replace the lost factor. It takes one more code                                      |
| [`resolveRiskStepUp()`](./risk-step-up) | is enough, but a new one: the code of the sign-in does not count twice                                          |
| a [trusted device](./devices)           | does not make one                                                                                               |
| your rule for factors                   | does not count. An account with codes and no factor signs in with the password alone, and its codes do not work |

**Removing the last factor removes the codes**, also when an administrator does it with `users.removeMfaMethod()` or `users.removePasskey()`. A new password leaves them, as it leaves the second factor.

::: warning Tell users to keep them away from the password
Whoever has the password and one code is in, and can set up a second factor of their own with another one. Where you [offer a passkey](./passkeys#offer), one code is enough for that.
:::

## No code is left {#none-left}

A user who has the second factor makes a new list under Manage MFA.

A user who has lost it, too, needs an administrator, as [without recovery codes](./mfa-policy#lost-phone). The last code opens the sign-in but not Manage MFA, which asks for another one. So the user should replace the lost factor right after the first sign-in with a code. Say so in your notice. If you [offer a passkey](./passkeys#offer) after a sign-in, the user can add one there, also with the last code, and gets a new list.

## Next steps

- [Let Users Manage MFA](./manage-mfa): the route and its permission
- [Passkeys](./passkeys): one on a second device is the other way to be prepared
- [Recovery codes without the flows](/user/one-time-codes#recovery-codes)
