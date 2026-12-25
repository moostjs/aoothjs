---
description: Every field of a user in Aooth - what it means, who writes it, and which fields may leave the server.
---

# The User Record

A user is one record: the fields of Aooth, and [your own columns](/guide/atscript-db). `users.getUser(id)` and `users.login()` return all of it.

::: danger Do not send this record to a browser
It has the hash of the password, the secret of the authenticator app and the tokens of the devices. Pick what you show: `{ id: user.id, name: user.username }`. For a table in your API see [The user table in your API](/guide/atscript-db#http).
:::

Times are in milliseconds, `0` means never. "Secret" fields must never leave the server.

## At the top

| Field            | Meaning                                                                                                                                                        | May be shown                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `id`             | Never changes. Sessions, permissions and your own tables point to it                                                                                           | yes                                 |
| `username`       | A [login name](./find-users), unique                                                                                                                           | to others only if your app wants it |
| `version`        | [Goes up with each write](https://db.atscript.dev/api/versioning). The store writes it                                                                         | yes                                 |
| `password`       | [below](#password)                                                                                                                                             | no                                  |
| `account`        | [below](#account)                                                                                                                                              | parts, to administrators            |
| `mfa`            | [below](#mfa)                                                                                                                                                  | with `getAvailableMfaMethods()`     |
| `passkeys`       | [Passkeys](./passkeys): `id`, `publicKey`, `alg`, `signCount`, `backedUp`, `transports?`, `name`, `createdAt`, `lastUsedAt?`. Missing when there never was one | with `listPasskeys()`               |
| `recoveryCodes`  | Secret. Hashes of the unused [recovery codes](./one-time-codes#recovery-codes). Missing when there never were any                                              | only how many                       |
| `trustedDevices` | [Trusted devices](./trusted-devices): `token`, `ip?`, `issuedAt`, `expiresAt`, `name?`. Missing when there are none                                            | without `token`                     |
| `seenDevices`    | [Known devices](./trusted-devices#seen-devices), the same fields                                                                                               | without `token`                     |

There is no email address and no phone number. Add the columns that you need, and [mark them as login names](/guide/atscript-db#email-and-phone).

## `password` {#password}

| Field         | Meaning                                                                 |
| ------------- | ----------------------------------------------------------------------- |
| `hash`        | Secret. The [hash](./password) with its own settings                    |
| `history`     | Secret. Hashes of [old passwords](./password#history), the newest first |
| `lastChanged` | When it was set                                                         |
| `isInitial`   | `true` while it is a password that `createUser()` made up               |

## `account` {#account}

| Field                 | Meaning                                                                                               |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| `active`              | `false`: cannot sign in. `activateAccount()` and `deactivateAccount()` change it                      |
| `locked`              | `true`: [locked](./lockout). Look at `lockEnds` too, the time can be over                             |
| `lockReason`          | A text, `Too many login attempts` or your own                                                         |
| `lockEnds`            | When the lock ends. With `locked: true`, `0` means that it **does not end**                           |
| `failedLoginAttempts` | Wrong passwords and codes since the last complete sign-in                                             |
| `lastLogin`           | The last sign-in                                                                                      |
| `verifiedEmail`       | The last address that the user has proven. For [notices](./find-users#email-field), not a login name  |
| `pendingSignup`       | `true` after a [sign-up](/moost/signup) that has no password yet                                      |
| `pendingInvitation`   | `true` until an [invite](/moost/invites) is accepted                                                  |
| `invitedBy`           | The id of the user who invited. Gone after the acceptance                                             |
| `inviteContext`       | What your app wanted to keep with the invite, as JSON text. Gone after the acceptance                 |
| `inviteNonce`         | Secret. The mark of the current invite link. A new link gets a new mark, so the old one stops working |

The last six are missing when they are not set. The flows write the ones for invites and sign-ups. Do not change them yourself.

## `mfa` {#mfa}

| Field           | Meaning                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------ |
| `methods`       | The second factors. Each has `name`, `confirmed`, `value`, and `lastUsedWindow` for `totp` |
| `defaultMethod` | The `name` of the one to offer first, `passkey`, or an empty text                          |
| `autoSend`      | `true`: the Moost sign-in sends the code of the default method without a click             |

`value` is an address, a phone number, or for `totp` the **secret**. `name` is `totp`, `email` or `sms` in the flows. Each name exists once.

## Write to it

Change your own columns with `users.update(id, { … })`. For the fields of Aooth there are methods: [passwords](./change-password), [locks](./lockout), [second factors](./mfa), [passkeys](./passkeys), [recovery codes](./one-time-codes#recovery-codes). They check what has to be checked, and write in one step what belongs together.

The types are on the [API page](/api/user#core-record-shapes).
