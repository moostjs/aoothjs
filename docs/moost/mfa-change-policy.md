---
description: Stop accepting a second factor such as SMS without locking anybody out - what its users see at the next sign-in, and what to do about lost devices.
---

# Drop an MFA Method

You offered SMS and want to stop. Take it out of the list:

```ts
// src/sign-in.ts
import { AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveMfaPolicy() {
    return {
      mode: "required" as const,
      availableTransports: ["totp" as const, "email" as const], // no "sms" any more
      issuer: "Shop",
    };
  }
}
```

Nobody is locked out, and nobody gets in with the password alone. This is what users see at the next sign-in:

| The user has                   | `"required"`                                          | `"optional"`               |
| ------------------------------ | ----------------------------------------------------- | -------------------------- |
| a factor that you still accept | is asked for that one. The dropped one is not offered | the same                   |
| only the dropped one           | shows it one last time, and then sets up a new one    | shows it, at every sign-in |

::: warning Keep sending the codes
Users who only have SMS need one more code by SMS. Remove it from [`deliver()`](./flow-setup#deliver) only when nobody has it as the only factor.
:::

A [passkey](./passkeys) is dropped in the same way, but signing in **with** it stays possible while the button is there.

A [trusted device](./devices) does not replace the setup. An empty list is no way to drop everything: use `mode: "disabled"`.

A factor on an old address is treated in the same way, if you [tie factors to an address](./mfa-policy#pin-the-address) and the address of the user has changed.

## Users who no longer have the old device {#pinned-address}

Somebody who cannot get the SMS any more cannot show it one last time. If you tie the factor to an address that you know, a code to that address can be the proof instead:

```ts
import { type AuthWfCtx, AuthWorkflow, type MfaTransport } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveMfaPolicy() {
    return {
      mode: "required" as const,
      availableTransports: ["email" as const],
      issuer: "Shop",
      droppedFactorProof: "pinned-address" as const, // default: "factor"
    };
  }

  protected override async resolveEnrollAddress(ctx: AuthWfCtx, method: MfaTransport) {
    if (method !== "email") return "collect";
    const user = (await this.users.getUser(ctx.subject!)) as User;
    if (!user.email) throw new HttpError(403, "Ask your administrator to add your email address");
    return user.email;
  }
}
```

A user with only a dropped factor gets a code at the known address, and that address is the second factor from then on. The code is always sent, also where [an address needs none](./mfa-policy#pre-seeded-enrolment).

::: danger The mailbox alone can become enough
Whoever knows the password and reads the mailbox is in. If password resets go to the same mailbox, whoever reads it can set the password too.
:::

The setting only works with `"required"`, and when every method in the list is email or SMS with a known address. Otherwise the old factor is asked for, because an address that the user types, or an app, would let the password alone set up a new factor. After a [sign-in by link](./magic-link-flow) the old factor is asked for as well.

## Next steps

- [Two-Factor Sign-In](./mfa-policy)
- [Let Users Manage MFA](./manage-mfa)
