---
description: Create a workspace, send a welcome mail or log a sign-in - the six methods that run when a flow has finished, in which order, and what stays when one of them fails.
---

# Run Code After Sign-In or Signup

When a flow has done its work, it calls a method of your class. By default it does nothing. This one sends a mail to new customers, and counts sign-ins:

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import { queue } from "./queue";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async afterSignup(ctx: AuthWfCtx) {
    await queue.add("welcome", { userId: ctx.subject });
  }

  protected override async afterLogin(ctx: AuthWfCtx) {
    await queue.add("sign-in", { userId: ctx.subject, first: ctx.isFirstLogin });
  }
}
```

`queue` is your own list of jobs, `ctx.subject` the id of the user. The flow waits for the method.

| Method                    | Runs when                                                                           | Does `afterLogin` follow?                                      |
| ------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `afterLogin`              | somebody signs in, in whatever way, just before the session exists                  | –                                                              |
| `afterSignup`             | a [new account](./signup) is active                                                 | yes, unless your rule [requires a second factor](./mfa-policy) |
| `afterInvitationAccepted` | an [invited](./invite-accept) account is active                                     | yes, unless you set `autoLoginOnInvite: false`                 |
| `afterPasswordReset`      | a [forgotten password](./recovery) was replaced, also when the account stays locked | only with `autoLoginOnRecover: true`                           |
| `afterPasswordChanged`    | a signed-in user [changed it](./change-password)                                    | no, the user was signed in before                              |
| `afterMfaChanged`         | a second factor was [added, changed or removed](./manage-mfa)                       | no                                                             |

- `ctx.isFirstLogin` in `afterLogin` is `true` when the account has never finished a sign-in before.
- `ctx.oauth` has the [provider](./oauth), if the user came with one. `ctx.accept` is set after an invite.
- A sign-in for [another app](./authorization-server) counts too, even if the user then refuses that app. If the other app asks somebody who is signed in already, nothing is called.

What happens outside of the flows calls none of these: `users.setPassword()` in your own code, a renewed session, a sign-out. For a log of all requests see [Audit Log](./audit).

## If your code fails {#failure}

An error in the method is the answer of the request, and the run is over. What the flow has written before **stays**:

| It throws in              | What stays                                                              | What the user can do                          |
| ------------------------- | ----------------------------------------------------------------------- | --------------------------------------------- |
| `afterLogin`              | nothing: no session, no recorded sign-in                                | sign in again. `isFirstLogin` is still `true` |
| `afterSignup`             | the active account, with its password                                   | sign in. The method is **not** called again   |
| `afterInvitationAccepted` | the accepted account. The link is used up                               | sign in. The method is **not** called again   |
| `afterPasswordReset`      | the new password. The old sessions are ended                            | sign in with it                               |
| `afterPasswordChanged`    | the new password. All sessions are ended that should end, also this one | sign in with it                               |
| `afterMfaChanged`         | the changed factor                                                      | go on, the session stays                      |

::: warning Work that must happen does not belong into `afterSignup` alone
If the workspace of a new customer cannot be created there, they have an account without one, for ever.
:::

Use one of these ways:

**Check at each sign-in.** `afterLogin` is called again until it works. Make it safe to repeat:

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import { workspaces } from "./workspaces";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async afterLogin(ctx: AuthWfCtx) {
    const ownerId = ctx.subject!;
    if (!(await workspaces.exists(ownerId))) await workspaces.create(ownerId);
  }
}
```

**Put everything into one transaction.** With [`around`](./trigger-hooks#transaction) all that a request writes is kept or taken back together: the account, the state of the run, and your own rows. After an error the user can press the button again.

For work that may fail, such as a mail or statistics, catch the error yourself, or only put a job in a queue as above. Else a broken mail server stops every sign-in.

## Refuse a sign-in {#refuse}

An `HttpError` in `afterLogin` refuses it, after all forms and before the session. [Sign-In](./login#refuse) has the recipe.

## Next steps

- [Add Steps of Your Own](./custom-steps): ask the user something
- [Hooks of a Trigger Route](./trigger-hooks): one transaction
- [Audit Log](./audit)
