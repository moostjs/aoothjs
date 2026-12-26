---
description: How a user who forgot the password sets a new one - the forms, where the code goes, what ends with the reset, signing in right after it, and why the answers tell no stranger who has an account.
---

# Password Recovery

A user who forgot the password proves an address with a code, and sets a new one. The flow is on by default. It needs a way to [send codes](./flow-setup#deliver), and a column for the [email address](/guide/atscript-db#email-and-phone), unless people sign in with their address anyway.

```http
POST /auth/trigger
{ "wfid": "auth/recovery/flow" }
```

|     | Form                    | What happens                                                                                                   |
| --- | ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | "Forgot your password?" | the user types the address. From the login form, the name is [filled in](./spa-components) if it is an address |
| 2   | the code                | `deliver()` gets the kind `recovery-pincode`. See [One-Time Codes](./codes) for the limits                     |
| 3   | "Reset your password"   | the new password, twice, checked by [your rules](/user/policy). Open [consents](./consents) are asked here too |

After that all sessions of the user end, and all [trusted devices](./devices) are forgotten. [Passkeys](./passkeys#lost-device), [recovery codes](./recovery-codes) and [connected accounts](./oauth-linking) stay. The user reads "Password updated. Redirecting to sign-in…", and goes to `loginUrl`.

The whole thing by [link](./magic-link-flow) instead of a code is one method. Each form waits an hour ([`recoveryStateTtlMs`](./config#codes-and-links)). A wrong code does not make it longer.

## Change the end {#end}

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async resolvePostReset(ctx: AuthWfCtx) {
    return { ...(await super.resolvePostReset(ctx)), loginUrl: "/sign-in?reset=1" };
  }
}
```

`revokeAllSessions: false` keeps the other sessions alive. Do not use it: people reset a password also because somebody else knows the old one.

**Sign in right after the reset:** set the [option](./config#authworkflowopts) `autoLoginOnRecover: true`. The flow then ends with a session. It still goes to the login page when the account has a second factor, needs one, or is locked. So the mailbox alone never replaces the second factor.

A [lock](./lockout#modes) after wrong passwords may stay after the reset. That depends on the mode, and the page has a recipe that lifts it.

## Where the code goes {#address}

To the address that was typed, if it belongs to the account. That is safe as long as only proven addresses are in the column: whoever may write an address there can take over the account. See [The user table in your API](/guide/atscript-db#http).

The code can also go to a phone, or to the second factor of the account, no matter what was typed. Both are on [Phone Numbers as Login](./recovery-and-handles).

Nothing is sent when the address is unknown, or when the account is not active: deactivated, or with an open invite. A locked account gets its code.

## A stranger learns nothing {#no-enumeration}

"There is no account with this address" would tell a stranger who your customers are. So the flow gives everybody the same answers:

- **The same forms.** An unknown address gets the form for the code too. Every code is wrong there, with the same messages and the same [limits](./codes#identifier) as for a real account.
- **The same token.** Nothing about the account is in it, and its length is the same.
- **The same queries.** The database is asked the same questions in both cases.

If you override a method of this flow, keep it that way: do not look up the account and answer differently.

### Same work for every request {#same-work}

One difference is left: a mail takes time, and only real accounts get one. [Queue the messages](/auth/delivery#do-not-wait-for-the-provider), so that nobody waits for the provider. If even the job in the queue is too much of a difference, add an empty one when nothing is sent. `deliverSkipped()` is called for exactly these requests:

```ts
import { type AuthDeliveryPayload, type AuthDeliverySkip, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import { queue } from "./queue";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async deliver(message: AuthDeliveryPayload) {
    await queue.add("message", message);
  }

  protected override async deliverSkipped(skip: AuthDeliverySkip) {
    await queue.add("nothing", skip); // the worker throws it away
  }
}
```

`skip.kind` is `recovery-pincode`, `recovery-link` or `login-link`. It is also called for a real account when a second message comes too soon.

A [sign-up](./signup#strangers) hides accounts in the same way, and so do the [sign-in links](./magic-link-flow). For wrong passwords see [What a stranger learns](./lockout#messages).

## Next steps

- [One-Time Codes](./codes)
- [Phone Numbers as Login](./recovery-and-handles): codes by SMS
- [Failed Sign-Ins and Locks](./lockout)
- [Password Reset](/auth/password-reset): the same without these flows
