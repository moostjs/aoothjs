---
description: Let signed-in users change their password - the route, the grant, what happens to the sessions, a minimum time between changes, and a notice by mail.
---

# Change Password

A signed-in user types the current password and a new one. The flow is ready. Allow it in the roles:

```ts
import { defineRole } from "@aooth/arbac";

const staff = defineRole().id("staff").allow("auth.change-password", "*").build();
```

The page in the profile starts it with the session of the user, on its own route:

```http
POST /auth/change-password
{ "wfid": "auth/change-password/flow" }
```

The rest is like [every other flow](./workflows#over-http). At the end the user reads "Your password has been changed." and stays signed in.

- The flow always changes the account of the session. No field names a user, so nobody can change the password of somebody else with it. For that, an administrator uses [`setPassword()`](/user/change-password).
- It needs a real session. A [personal access token](/auth/api-tokens) or the token of another app gets `403 AOOTH_SESSION_REQUIRED`.
- A wrong current password comes back as "Incorrect password" at its field (`INCORRECT_PASSWORD`). It counts for the [lock](./lockout), like one at the sign-in.
- Who has no password, because they came in with a [provider](./oauth), sets the first one with the [recovery](./recovery).

::: warning Without permissions in the app
If you do not use `@aooth/arbac-moost`, every signed-in user can use the route. To switch it off, leave out the grant, or [close the route](./extend-routes#no-route).
:::

## The sessions {#sessions}

This device gets a new session, and the old one ends: a stolen copy of its token stops working. By default everything else ends too: the other devices, [personal access tokens](/auth/api-tokens), and the tokens of other apps. Every [trusted device](./devices) is forgotten.

```ts
// src/sign-in.ts
import { AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveChangePasswordPolicy() {
    return {
      revokeOtherSessions: false, // the other devices stay signed in
      rateLimit: { minIntervalMs: 24 * 60 * 60_000 }, // one change a day
    };
  }
}
```

- `revokeOtherSessions: false` is only for apps that offer a choice. Many people change a password because they fear that somebody else is in.
- `minIntervalMs` stops people who go through ten passwords to get back to the old one. Within the time they read "You changed your password too recently. Please try again later." It also counts from a password that was set in another way, a reset for example.
- With JWT and encrypted sessions the server cannot find a single session. Then all sessions of the user end, whatever you set, and [only as far as such a store can](/auth/stores#what-ends-when).

## Tell the user {#notice}

No message is sent on its own. Send one, so that the owner notices a change that they did not make:

```ts
protected override async afterPasswordChanged(ctx: AuthWfCtx) {
  const user = await this.users.getUser(ctx.subject!);
  const recipient = await this.users.getCorrespondenceEmail(user);
  if (!recipient) return;
  await this.deliver({
    kind: "security-alert",
    channel: "email",
    recipient,
    reason: "password-changed",
    loginAt: Date.now(),
  });
}
```

If this method throws, the password is changed all the same, and the user is signed out.

## Next steps

- [Password Rules](/user/policy): length, history, expiry
- [Active Sessions Page](./sessions): let users end single sessions
- [Let Users Manage MFA](./manage-mfa): the other flow of a profile page
