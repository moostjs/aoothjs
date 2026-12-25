---
description: Let users sign in with a phone number, recover by SMS or through their second factor, and turn a confirmed address into a login name.
---

# Phone Numbers as Login

A user name is one way to say who you are. A phone number can be another. This page has four things that you can use one by one: sign in with the number, recover by SMS, recover through the second factor, and make a confirmed number a login name.

All of them need the column. How it is declared, and why it must be unique, is in [Your User Table](/guide/atscript-db#email-and-phone):

```atscript
@aooth.user.phone
@db.index.unique
phone?: string
```

## Log in by phone

With the column there is nothing else to turn on. The user types the number into the field for the user name. The name is looked up first, then the email address, then the phone number.

::: warning The number must be typed as it is stored
`+1 555 555 0101` does not find `+15555550101`. The user reads "Invalid credentials".
:::

Store all numbers in one form, `+` and digits, and bring the typed text into this form. For the sign-in one place on the server is enough:

```ts
// src/user-store.ts
import { UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import type { User } from "./shop.as";

export class ShopUserStore extends UsersStoreAtscriptDb<User> {
  override findByHandle(typed: string) {
    const phone = typed.replace(/[\s().-]/g, "");
    return super.findByHandle(/^\+\d{6,15}$/.test(phone) ? phone : typed);
  }
}
```

Use it in place of `UsersStoreAtscriptDb` in `src/db.ts`. A number without a country code is not touched: `0171 …` exists in many countries. Ask for the code in the label of the field.

## Recover by SMS {#recovery-channel-m1}

By default the form of the [recovery](./recovery) accepts only an email address. Give it a form that accepts both, and say which text is a number:

```atscript
// src/forms.as
@meta.label 'Forgot your password?'
@meta.description 'Enter your email address, or your phone number with the country code.'
@wf.context.pass 'public'
export interface RecoverForm {
    @meta.label 'Email or phone'
    @ui.form.autocomplete 'username'
    @meta.required
    @expect.pattern '^([+][0-9]{6,15}|[^ @]+@[^ @]+)$', '', 'Enter an email address, or a number such as +351912345678'
    email: string

    @ui.form.action 'backToLogin', 'Back to sign in'
    backToLogin?: ui.action
}
```

```ts
// src/sign-in.ts
import { AuthCredential } from "@aooth/auth";
import { type AuthWfCtx, AuthWorkflow, ConsentStore } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";
import { RecoverForm } from "./forms.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ forms: { recoveryEmailIdentifier: RecoverForm } }, users, auth, consents);
  }

  protected override resolveRecoveryChannel(ctx: AuthWfCtx) {
    return ctx.email?.startsWith("+") ? ("sms" as const) : ("email" as const);
  }
}
```

- The field must have the name `email`, also for a number. `ctx.email` is the typed text.
- The code goes through [`deliver()`](./flow-setup#deliver) with the channel `sms`.
- The number goes to the account only if it is stored there, so nobody can send the code to another phone.
- [The pattern](https://atscript.dev/packages/typescript/validation-rules) refuses other spellings on purpose. The [limits of codes](./codes#identifier) belong to the typed text: if many spellings found one account, each would have limits of its own.

[Replace a Form](./forms) has the plugins that the form needs.

## Recover through the second factor {#registered-channel-recovery-m2}

Here the user types any login name, and the code goes to a phone or mailbox that the account has confirmed as a second factor: by SMS if there is one, else by email. Nothing that was typed becomes a destination.

```ts
import { AuthCredential } from "@aooth/auth";
import { AuthWorkflow, ConsentStore } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";
import { LoginNameForm } from "./forms.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ forms: { recoveryEmailIdentifier: LoginNameForm } }, users, auth, consents);
  }

  protected override resolveRecoveryDeliverySource() {
    return "registered" as const;
  }
}
```

```atscript
// src/forms.as
@meta.label 'Forgot your password?'
@meta.description 'Enter your user name. We send a code to the phone or mailbox that you have confirmed.'
@wf.context.pass 'public'
export interface LoginNameForm {
    @meta.label 'User name'
    @ui.form.autocomplete 'username'
    @meta.required
    email: string

    @ui.form.action 'backToLogin', 'Back to sign in'
    backToLogin?: ui.action
}
```

The bundled form would refuse a user name with "Invalid email format."

- An account with no such factor, or only with an authenticator app, gets no code. The answers are the same as for an unknown name. These people need your support.
- The form for the code does not show where the code went, not even masked: that would tell a stranger part of the number.
- To prefer the mailbox, override `selectRecoveryRegisteredMethod(user)`, and return one of `user.mfa.methods` or `null`.

::: warning The phone is then the only thing that counts
Whoever holds it sets the password with one code, and passes the second factor with the next. If that is too little, use the mailbox for one of the two.
:::

## Make a confirmed address a login name {#promote-a-confirmed-channel-to-a-handle}

A user who sets up SMS or email as a second factor has proven the address. Copy it into the column, and they can sign in and recover with it:

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolvePromoteHandleField(_ctx: AuthWfCtx, channel: "email" | "sms") {
    return channel === "sms" ? "phone" : "email"; // your columns
  }
}
```

- It happens at the sign-in, in [Manage MFA](./manage-mfa), and at the end of an accepted [invite](./invite-accept). An old value in the column is replaced.
- If another account has the address already, that one keeps it. The user keeps the factor, but cannot sign in with it. There is no error.
- Return `undefined` to leave a column alone. That is the default for both.

::: danger Not without a required second factor at the invite
The [first factor needs only the password](./mfa-policy#first-factor). With this method the address of a thief becomes a login name too, and receives the codes of the recovery.
:::

## Next steps

- [Login Names](/user/find-users): what happens when a name looks like the address of somebody else
- [Password Recovery](./recovery)
- [Set Up the Flows](./flow-setup#deliver): send an SMS
