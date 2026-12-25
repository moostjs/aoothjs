---
description: Let users sign in with a fingerprint, their face or a security key - switch passkeys on, use them as a second factor, offer them after a sign-in, and know what happens when a device is lost.
---

# Passkeys

With a passkey a user signs in by fingerprint, face or screen lock, or with a security key. There is no password to type, to guess or to steal, and a passkey does not work on a fake copy of your site. It counts as both factors, so no code follows.

## Switch it on {#set-up}

Tell the user service who your site is:

```ts
// src/users.ts
import { UserService } from "@aooth/user";
import { UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import { db } from "./db";
import { User } from "./shop.as";

export const users = new UserService(new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }), {
  passkeys: {
    rpId: "shop.example",
    rpName: "Shop",
    origins: ["https://shop.example"],
  },
});
```

| Field     | Meaning                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `rpId`    | your domain, without `https://` and without a port. Passkeys also work on its subdomains, such as `login.shop.example`              |
| `rpName`  | the name of your site, which some browsers show                                                                                     |
| `origins` | the addresses of your pages, as the browser writes them: with `https://`, and with a port if there is one. Each is compared exactly |

::: danger `rpId` can never change
A passkey belongs to its `rpId` for ever. With another one, all passkeys of all users stop working. Choose the domain that you will keep. `shop.example` also covers `login.shop.example`, but not the other way round.
:::

A wrong value stops the server at the start. On your own computer use `rpId: "localhost"` and `origins: ["http://localhost:3000"]`. Passkeys need `https`, except on `localhost`.

That is all for the server. The login form now has a button "Sign in with a passkey", and passkeys are one more kind of second factor. The passkeys are in the column `passkeys` of [your user table](/guide/atscript-db), which comes with the model of Aooth.

In the browser, the forms need the component `AsPasskey`: add it to `components` in [your page](./spa-components#page), next to `AsQrCode`. It asks the browser, and shows a text of its own when that does not work, for example "This device already has a passkey for this account." If the user closes the dialog, nothing happens. For a button that looks different, take [`useAsPasskey()`](https://ui.atscript.dev/api/vue-aooth).

::: warning Keep the option while accounts have passkeys
If you remove `passkeys` from the options, users whose only second factor is a passkey cannot sign in any more: the answer is a `500`. Remove their passkeys first.
:::

With several instances, share the [counter store](./flow-setup#several-instances) `lockoutShadowStore`. It also remembers which answers of a passkey were used. In memory, an answer that somebody recorded would work once more on each other instance.

## The button {#button}

It is on the first form as soon as the option is set. A user can also click into the name field, and pick a passkey from the list of the browser. To take the button away, and keep passkeys as a second factor only:

```ts
protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
  return { ...(await super.resolveAlternateCredentials(ctx)), passkey: false };
}
```

After a sign-in with a passkey

- no second factor is asked, whatever [your rule](./mfa-policy) says. [`resolveRiskStepUp()`](./risk-step-up) can still ask for one
- an [expired password](./login#new-password) is no reason to ask for a new one
- the device does not become a [trusted one](./devices)
- `ctx.passkey.signIn` has the `id` and the `name` of the passkey, for example in [`afterLogin()`](./flow-hooks)

If it fails, the form always says "This passkey was not accepted. Please try again.", also for a locked account. The reason is in the log of the server. `origin` or `rp-id` there means that the options do not fit your address. A refused passkey does not count towards the [lock](./lockout).

## As a second factor {#second-factor}

A user with a password and a passkey needs both, when they sign in with the password. They can set it up like the other kinds: at the sign-in, while they accept an [invite](./invites), or on the [profile page](./manage-mfa).

The default rule offers it. **If you have a rule of your own, add `"passkey"` to it:**

```ts
protected override resolveMfaPolicy() {
  return {
    mode: "optional" as const,
    availableTransports: ["passkey" as const, "totp" as const],
    issuer: "Shop",
  };
}
```

Without it nobody can add a passkey as a second factor, and users with several factors are not asked for it. A user whose only factor is a passkey is still asked for it. Only with the mode `"disabled"` a password alone opens the account.

## Offer it after a sign-in {#offer}

Most people do not look for passkeys in their settings. You can ask them at the end of a sign-in with a password or a link:

```ts
protected override resolvePasskeyOffer() {
  return true;
}
```

- The user adds a passkey, or clicks "Not now". Then this browser does not ask again for 30 days.
- Who has a passkey already is not asked, and neither is somebody who signs in with a provider or for [another app](./authorization-server).
- An account with a second factor is asked only when that factor was shown. A [recovery code](./recovery-codes) in its place counts, too. A [trusted device](./devices) is not enough: a passkey stays, so whoever adds one must be the owner.

The method gets `ctx`, so you can offer it to some users only.

## Add, name and remove {#manage}

Users do it under [Manage MFA](./manage-mfa), after a proof of who they are. An account can have 20 passkeys, each with a name. Without a name it is called after the browser, such as "Chrome on macOS".

- **A new passkey is announced.** [`deliver()`](./flow-setup#deliver) gets a `security-alert` with the `reason` `passkey-added`, and the `name` in `context`. It goes to the [address for notices](./devices#security-notices). Say in the mail how to remove a passkey. The name is free text of the person who added it, so show it in quotes.
- **After a removal the other sessions of the user end**, because one of them may have been opened with it. This one stays. A sign-in that was started with this passkey, and still waits at a form, cannot be finished.
- **The last way in stays.** Without a password that the user chose, and without a connected [provider account](./oauth-linking), the last passkey cannot be removed. In the same way the last provider account can only be disconnected while there is a passkey.

::: warning If you took the button away
A passkey still counts as a way in for this rule, although the login form has no button for it.
:::

## A device is lost {#lost-device}

Many passkeys are saved in the account of Apple, Google or a password manager, and are on the next device by themselves. A security key is not.

| The user has                                       | What to do                                                                                                                 |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| another passkey, or another second factor          | sign in with it, and remove the lost one under Manage MFA                                                                  |
| only a password, and the lost passkey was a factor | sign in with a [recovery code](./recovery-codes), or an administrator removes the passkey, after making sure who is asking |
| no password and no other way in                    | the user [sets a password](./recovery), and then does as in the line above                                                 |

```ts
import { auth } from "./auth";
import { users } from "./users";

export async function removeAllPasskeys(id: string) {
  for (const { id: passkeyId } of await users.listPasskeys(id)) {
    await users.removePasskey(id, passkeyId, { hasOtherSignIn: true });
  }
  await auth.revokeAllForUser(id);
}
```

A password reset does **not** remove passkeys and recovery codes, as it does not disconnect provider accounts. After a reset the second factor is asked as before. If an account was taken over, look at its passkeys too, and make new recovery codes.

::: tip Tell people to add a second one
Two passkeys on two devices, or a passkey and an authenticator app, save you most of these requests.
:::

## What a passkey does not protect

The password still works. Whoever has it, and the second factor that you accept, gets in without the passkey. For accounts that need more, return only `["passkey"]` from `resolveMfaPolicy()`, with the mode `"required"`. A lost passkey is then a case for a [recovery code](./recovery-codes), or for an administrator if you have not switched the codes on.

## Next steps

- [Two-Factor Sign-In](./mfa-policy): who needs a second factor
- [Let Users Manage MFA](./manage-mfa): the route and its permission
- [Passkeys without the flows](/user/passkeys)
