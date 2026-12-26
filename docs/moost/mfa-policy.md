---
description: Decide who needs a second factor and which kinds you accept, know what the first setup does not protect, and tie the factor to an address that you know.
---

# Two-Factor Sign-In

A second factor is a code from an authenticator app, one sent by email or SMS, or a [passkey](./passkeys). You decide who needs one with one method:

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
      availableTransports: ["email" as const, "totp" as const],
      issuer: "Shop", // the name in the authenticator app
    };
  }
}
```

| `mode`                 | A user with a factor | A user without one                                                        |
| ---------------------- | -------------------- | ------------------------------------------------------------------------- |
| `"disabled"`           | is not asked for it  | signs in with the password                                                |
| `"optional"` (default) | must use it          | sees "Set up two-factor authentication" at every sign-in, and may skip it |
| `"required"`           | must use it          | must set one up before the session starts                                 |

- `availableTransports` lists what you accept: `"totp"` (authenticator app), `"email"`, `"sms"`, `"passkey"`. The default is the first three, and passkeys once they are [switched on](./passkeys#set-up).
- `"email"` and `"sms"` send nothing until you write [`deliver()`](./flow-setup#deliver). The limits of these codes are on [One-Time Codes](./codes).
- To turn it off, use `"disabled"`. With `"required"` and an empty list nobody without a factor can sign in: the answer is a `500`.
- A user with several factors is asked for the default one, and can switch to another.
- Another rule per role is shown in [Change What a Flow Asks](./flow-policies).

## The first factor needs only the password {#first-factor}

::: danger Whoever has the password can set up the first factor
An account without a factor accepts the one that is set up at the next sign-in. If a thief signs in first, they add their own address or app. From then on the owner is locked out, and the thief's address also gets the sign-in links and security notices of the account. `"required"` protects the accounts that have a factor already, not the others.
:::

There are two ways out. Let people set up the factor while they accept an [invite](./invites): with `"required"` that happens before the account is active. Or do not let them type the address: tie the factor to one that you know.

## Tie the factor to a known address {#pin-the-address}

`resolveEnrollAddress()` returns the address, here from the [column `email`](/guide/atscript-db#email-and-phone). The user does not see a field for it, and the code goes there:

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
    };
  }

  protected override async resolveEnrollAddress(ctx: AuthWfCtx, method: MfaTransport) {
    if (method !== "email") return "collect"; // the user types it
    const user = (await this.users.getUser(ctx.subject!)) as User;
    if (!user.email) throw new HttpError(403, "Ask your administrator to add your email address");
    return user.email;
  }
}
```

A password alone is now worth nothing without the mailbox. If you close the mailbox of somebody who leaves, they cannot sign in any more. [End their open sessions](/auth/sessions#revoking-sessions) too. For this to be true:

- **Tie every method that you offer.** An app, a passkey, or a phone number that the user types, goes around it. Offer these only on the profile page, where the user shows a factor first: [one rule per flow](./flow-policies#which-flow).
- **Only you may change the address.** Do not let users write the `email` column [through your API](/guide/atscript-db#http).
- **The mailbox becomes the key.** Password resets usually go there as well, so whoever reads it can set the password and get the code.
- If you return `"collect"` or an empty text, the user types an address. For that reason the example throws.
- Your address is taken as it is: `validateMfaAddress()` is not asked, and no [consent text](./consents) is shown or recorded.

The method is asked at every sign-in of a user with such a factor. An error fails the sign-in. When the address changes, the old factor is [treated as dropped](./mfa-change-policy). Upper and lower case make no difference.

For a rule that is less strict, check what the user types with `validateMfaAddress()`:

```ts
protected override validateMfaAddress(ctx: AuthWfCtx, method: MfaTransport, value: string) {
  if (method === "email" && !value.trim().toLowerCase().endsWith("@shop.example")) {
    return "Use your address at shop.example";
  }
  return super.validateMfaAddress(ctx, method, value);
}
```

## Offer it only on the profile page {#only-on-the-profile-page}

If you do not want the question at every sign-in, turn it off for users without a factor. Those who set one up under [Manage MFA](./manage-mfa) are asked for it:

```ts
protected override async resolveMfaPolicy(ctx: AuthWfCtx) {
  const policy = await super.resolveMfaPolicy(ctx);
  const user = ctx.subject ? await this.users.getUser(ctx.subject) : undefined;
  const hasFactor = user?.passkeys?.length || user?.mfa.methods.some((method) => method.confirmed);
  return { ...policy, mode: hasFactor ? ("optional" as const) : ("disabled" as const) };
}
```

## No second code after an invite {#pre-seeded-enrolment}

Who opens an invite link has just shown that they read that mailbox. You can accept this as proof, and confirm the same address without a code:

```ts
protected override resolveEnrollAddress(ctx: AuthWfCtx, method: MfaTransport) {
  return (ctx.accept && method === "email" && ctx.email) || "collect";
}

protected override resolveEnrollPreConfirmed(ctx: AuthWfCtx, method: MfaTransport, address: string) {
  return !!ctx.accept && method === "email" && address === ctx.email;
}
```

Keep the comparison with `ctx.email`. The link proves one address, not one that the user types. If you [hand out the links yourself](./invite-delivery), a code is always sent, because then nothing is proven.

## The name in the app {#totp-label}

An authenticator app shows "Shop: ana". The first half is `issuer`, the second one the email address if the flow knows it, else the username. Change it with `resolveTotpAccountLabel()`. Do it early: the name is stored in the app, and changes only when the user sets it up again.

## Somebody lost the phone {#lost-phone}

With [recovery codes](./recovery-codes) the user gets in alone, and sets up the new phone.

Without one, an administrator has to help: a password reset does not take away the second factor. The administrator removes it, after making sure who is asking:

```ts
await users.removeMfaMethod(userId, "totp"); // or "email", "sms"
```

For a lost passkey see [A device is lost](./passkeys#lost-device). At the next sign-in the user sets up a new one, and the [warning above](#first-factor) applies again.

## Next steps

- [Let Users Manage MFA](./manage-mfa): add, change and remove factors
- [Trusted and Known Devices](./devices): skip the code on a device
- [Drop an MFA Method](./mfa-change-policy)
- [Authenticator Apps](/user/mfa): the same without the flows
