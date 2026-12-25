---
description: Send the invite link by mail, through your own code, or give it to the person who invites - with people who have no email address, and user names that the invited person picks.
---

# Deliver the Invite Link

The link of an [invite](./invites) works once, for 7 days. The option `inviteDelivery` says how it reaches the person:

| Value                      | What happens                                                                      | You need                                |
| -------------------------- | --------------------------------------------------------------------------------- | --------------------------------------- |
| `"outlet-email"` (default) | your `EmailSender` gets the kind `invite.magicLink`, with the roles in `metadata` | the [mail outlet](./flow-setup#trigger) |
| `"deliver"`                | [`deliver()`](./flow-setup#deliver) gets the kind `invite-link`, with `url`       | `inviteLinkUrl`                         |
| `"return-link"`            | nothing is sent. The person who invites gets the link, and passes it on           | `inviteLinkUrl`                         |

```ts
// src/sign-in.ts
import { AuthCredential } from "@aooth/auth";
import { AuthWorkflow, ConsentStore } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super(
      {
        invitableRoles: ["sales", "finance"],
        inviteDelivery: "return-link",
        inviteLinkUrl: (token, { userId }) =>
          `https://shop.example/invite?wfs=${token}&uid=${userId}`,
      },
      users,
      auth,
      consents,
    );
  }
}
```

The answer to the form of the person who invites is then:

```json
{
  "outlet": "invite",
  "data": { "inviteLink": "https://shop.example/invite?wfs=…", "userId": "8c1f…" }
}
```

- **`wfs`** is the token. [The page](./invite-accept) sends it to `/auth/trigger`.
- **`uid`** lets the page explain a link that [was used already](./invite-accept#used-link).
- If `inviteLinkUrl` is missing, the invite ends with a `500`, and the account is there already. [Invite again](./invite-resend) after you have added it.
- The two values without the mail outlet need the outlet `invite`. It is there, as long as you add yours with `push()`. If you replace the whole list, put `createInviteOutlet()` in.

::: danger The link is the account
Whoever opens it first sets the password. With `"return-link"` it passes through the hands of the person who invites, and through a chat perhaps. That person can also open it themselves. So the address does not count as proven: it gets no sign-in links, and a second factor by email [always asks for a code](./mfa-policy#pre-seeded-enrolment). Do not give away roles in this way that the person who invites must not have.
:::

## Another lifetime {#lifetime}

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { StepTTL } from "@moostjs/event-wf";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  @StepTTL(2 * 24 * 60 * 60_000) // two days
  override sendInviteEmail(ctx: AuthWfCtx) {
    return super.sendInviteEmail(ctx);
  }
}
```

Mail and link both tell the new time. Links that are out already keep theirs.

## People without an email address {#invites-without-email}

In a warehouse not everybody has one. Give the form a user name in place of the address, and hand over the link yourself. The field must still be called `email`, because the flow reads the login name from it:

```atscript
// src/forms.as
@meta.label 'Invite a colleague'
@ui.form.submit.text 'Create the link'
@wf.context.pass 'public'
export interface NameInviteForm {
    @meta.label 'User name'
    @meta.required
    @expect.pattern '^[a-z0-9._-]{3,32}$', '', '3 to 32 small letters, digits, dots, dashes or underscores'
    email: string

    @ui.form.type 'multiselect'
    @ui.form.fn.options '(_, _data, context) => (context.public?.admin?.availableRoles ?? []).map((r) => ({ key: r, label: r }))'
    @meta.label 'Roles'
    roles?: string[]

    @wf.action.withData 'resend'
    @ui.form.fn.hidden '() => true'
    resend?: ui.action
}
```

```ts
super(
  {
    forms: { invite: NameInviteForm },
    invitableRoles: ["sales"],
    inviteDelivery: "return-link",
    inviteLinkUrl: (token, { userId }) => `https://shop.example/invite?wfs=${token}&uid=${userId}`,
  },
  users,
  auth,
  consents,
);
```

- The [pattern in the form](https://atscript.dev/packages/typescript/validation-rules) is the only check of the name. Keep `@` out of it, or a name can look like the address of somebody else.
- In [`prepareUser()`](./invites#prepare-user) `email` is the user name now. Do not write it into an email column.
- `resend` is [an action](https://ui.atscript.dev/workflows/actions) without a button. [Resend an invite](./invite-resend#resend) uses it.
- Without an address there is no "Forgot password". An administrator [sets a new one](/user/change-password), or the user has a [phone number](./recovery-and-handles).

[Replace a Form](./forms) has the plugins for the model.

## Let the invited person pick a user name {#username}

By default people sign in with the invited address. With `inviteUsername: "choose"` the first form after the link asks for a name:

```ts
super({ invitableRoles: ["sales"], inviteUsername: "choose" }, users, auth, consents);
```

::: warning Give the address a column first
Your table needs the [`@aooth.user.email` column](/guide/atscript-db#email-and-phone). The invited address is written there. Without it the address belongs to no account any more: the person cannot recover a password with it, and the next invite to the same address makes a second account.
:::

The rules for the name are [those of the sign-up](./signup#signup-username).

## Next steps

- [The Invitee's Page](./invite-accept)
- [Resend, Change and Revoke Invites](./invite-resend)
- [Send Email and SMS](/auth/delivery)
