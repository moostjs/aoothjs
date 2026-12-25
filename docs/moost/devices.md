---
description: Skip the second factor on a device that the user trusts, tell users about a sign-in on a new device, and choose the address for such notices.
---

# Trusted and Known Devices

Aooth remembers a device for two different reasons:

|                  | Trusted device                        | Known device                                                                                                     |
| ---------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| What for         | the second factor is skipped          | no mail "somebody signed in to your account", and as an option [no waiting for a lock](./lockout#known-browsers) |
| Who decides      | the user ticks "Remember this device" | nobody, every sign-in is noted                                                                                   |
| How long         | 24 hours                              | 180 days since the last sign-in                                                                                  |
| Without a secret | off                                   | not remembered                                                                                                   |

Both use a signed cookie and a list in the user row, and both need a secret. Turn them on like this:

```ts
// src/db.ts
export const users = new UserService(new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }), {
  deviceTrust: { secret: process.env.DEVICE_SECRET! }, // openssl rand -base64 32
});
```

```ts
// src/sign-in.ts
import { AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveDeviceTrust() {
    return { enabled: true, optIn: true, skipsMfa: true };
  }

  protected override resolveFinalize() {
    return { notifyNewDevice: true, redirect: false as const };
  }
}
```

The notice goes through [`deliver()`](./flow-setup#deliver) with the kind `new-device-notice`.

::: warning Do not forget the secret
With `enabled: true` and no secret, nobody can trust a device: the box is not shown, and the second factor is asked every time. An error in the log says why. The notices are sent at every sign-in then.
:::

## Trusted devices {#trusted}

The box is on the form for the code. With `optIn: false` there is no box, and every device is trusted after the first code. A client of your own must send `rememberDevice`, `true` or `false`, when the box is shown.

A trusted device does not skip the second factor when

- the user has to choose a new password or to confirm an address in the same sign-in
- the mode is `"required"` and the account has [no factor that you accept](./mfa-change-policy)
- you [ask again](./risk-step-up) because the sign-in looks suspicious
- the user [manages the factors](./manage-mfa)

A sign-in with a [passkey](./passkeys) needs no trusted device, and does not make one. Neither does one with a [recovery code](./recovery-codes). All trusted devices of a user are forgotten when the password changes, and when the first factor is set up. How to list and remove them is on [Trusted Devices](/user/trusted-devices).

The times and names are [options](./config#authworkflowopts) in the constructor of your sign-in class:

```ts
super(
  { deviceTrust: { ttlMs: 7 * 24 * 60 * 60_000, bindsTo: "cookie+ip" } },
  users,
  auth,
  consents,
);
```

`bindsTo: "cookie+ip"` ends the trust when the address changes. On a phone that happens many times a day. Behind a proxy set [`trustProxy`](./client-ip).

## The mail about a new device {#device-recognition}

| Sign-in from                     | Second factor | Mail |
| -------------------------------- | ------------- | ---- |
| a new device                     | asked         | yes  |
| a known device, not trusted      | asked         | no   |
| a trusted device                 | skipped       | no   |
| a device whose trust has expired | asked         | no   |

- The first sign-in of an account never sends a mail.
- A known device never skips the second factor. It keeps the mails away, and with `passLockout` it [does not wait for a lock](./lockout#known-browsers) that strangers caused.
- A browser is known for one user: the last one who signed in there.
- Five devices are kept for each user. With a sixth one, the device that was not used for the longest time is forgotten.
- After a password change in one of the flows every device is new again, so one mail for each is normal. In your own code, `users.revokeSeenDevices(id)` does this.

Change the numbers with the [option](./config#authworkflowopts) `deviceRecognition: { ttlMs, maxDevices }`.

The message has the time in `loginAt` and the device in `deviceLabel`, such as `Chrome on macOS`. The browser says this about itself, and `deviceLabel` is missing when it says nothing that Aooth knows.

## Where notices go {#security-notices}

A notice about a sign-in goes to the first address that exists:

1. the email address that is a second factor
2. the one that the user has proven last: by an invite link, a code, or a provider that says it is confirmed
3. the `@aooth.user.email` column of [your user table](/guide/atscript-db#email-and-phone)

The column comes last, because an address that nobody has proven may belong to somebody else. If there is none, no mail is sent, and nothing tells you.

To take the address of 2 and 3 from another place, override one method of the user service:

```ts
import { UserService, type UserCredentials } from "@aooth/user";
import type { User } from "./shop.as";

export class ShopUsers extends UserService<User> {
  override getCorrespondenceEmail(user: UserCredentials & User) {
    return user.email ?? super.getCorrespondenceEmail(user);
  }
}
```

If one of your providers calls addresses confirmed that nobody has checked, do not count them as proven. `resolveFederatedEmailTrust()` decides that for each [provider](./oauth).

## Next steps

- [Ask Again on Suspicious Sign-Ins](./risk-step-up)
- [Active Sessions Page](./sessions): show the user where they are signed in
- [Trusted Devices](/user/trusted-devices) in your own code
