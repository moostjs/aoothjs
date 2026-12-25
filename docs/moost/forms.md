---
description: Change a label or add a field to the forms of the sign-in flows, with the list of all bundled forms and the option that replaces each.
---

# Replace a Form

Each step of a [flow](./workflows) that needs input sends a form: an Atscript model with labels, field types and rules. The browser draws it, and the server checks the answer with the same model. You can put your own in its place.

## Prepare the project

The forms use [annotations for user interfaces](https://ui.atscript.dev/forms/annotations) and flows. Install their packages, and add three plugins to `atscript.config.js`:

```bash
npm install -D @atscript/ui @atscript/ui-fns
```

```js
// atscript.config.js
import arbacPlugin from "@aooth/arbac-moost/plugin";
import { defineConfig } from "@atscript/core";
import { dbPlugin } from "@atscript/db/plugin";
import wfPlugin from "@atscript/moost-wf/plugin";
import ts from "@atscript/typescript";
import uiPlugin from "@atscript/ui/plugin";
import uiFnsPlugin from "@atscript/ui-fns/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin(), arbacPlugin(), wfPlugin(), uiPlugin(), uiFnsPlugin()],
});
```

## Change a label

`annotate … as` [makes a copy](https://atscript.dev/packages/typescript/ad-hoc-annotations#make-a-copy) of the form with other annotations. Everything that you do not name stays:

```atscript
// src/forms.as
import { LoginCredentialsForm } from '@aooth/auth-moost/atscript/models'

@meta.label 'Welcome back'
export annotate LoginCredentialsForm as ShopSignIn {
    @meta.label 'Username or email'
    username
}
```

Pass it under the name of its slot:

```ts
// src/sign-in.ts
import { AuthCredential } from "@aooth/auth";
import { AuthWorkflow, ConsentStore } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";
import { ShopSignIn } from "./forms.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ forms: { loginCredentials: ShopSignIn } }, users, auth, consents);
  }
}
```

For other texts, and for other languages, you need no form of your own. See [Messages and Languages](./messages).

## Add a field

Extend the form. Here an administrator picks the region of the person they invite:

```atscript
import { InviteForm } from '@aooth/auth-moost/atscript/models'

@meta.label 'Invite a colleague'
@ui.form.submit.text 'Send'
@wf.context.pass 'public'
export interface ShopInvite extends InviteForm {
    @ui.form.order 15
    @ui.form.type 'select'
    @ui.form.options 'North'
    @ui.form.options 'South'
    @meta.label 'Region'
    region: 'North' | 'South'
}
```

The new field reaches `prepareUser()`, which gives the account its columns:

```ts
protected override prepareUser(input: { form?: Record<string, unknown> }) {
  return { region: input.form?.region, roles: [] };
}
```

`roles` is a required column, so a new account needs a list. The roles that were picked in the form win over it.

Fields that the form does not declare are dropped before that.

::: warning Repeat the annotations above the interface
`extends` [takes over the fields](https://atscript.dev/packages/typescript/combine-types#extend-an-interface), but not what stands above `export interface`: the title, the text of the button, and [`@wf.context.pass 'public'`](https://ui.atscript.dev/workflows/context#let-a-key-through). Without the last one the form gets no data from the server. Then the list of roles stays empty, and links such as "Forgot password?" do not appear.
:::

Only the fields of `forms.invite` reach a hook. To ask for more at another place, [add a step of your own](./custom-steps).

## The bundled forms {#forms}

All come from `@aooth/auth-moost/atscript/models`. The slot is the name in `forms`.

| Slot                              | Form                                                          | Asks for                                                                        |
| --------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **Sign-in**                       |                                                               |                                                                                 |
| `loginCredentials`                | `LoginCredentialsForm`                                        | user name and password                                                          |
| `askEmail`, `askPhone`            | `AskEmailForm`, `AskPhoneForm`                                | an email address or a phone number that the policy requires                     |
| `termsBump`                       | `TermsBumpForm`                                               | consent to new terms                                                            |
| `concurrencyLimit`                | `ConcurrencyLimitForm`                                        | shall the other sessions end, when there are too many                           |
| `magicLinkRequest`                | `MagicLinkRequestForm`                                        | the name to send a sign-in link for                                             |
| `magicLinkConfirm`                | `MagicLinkConfirmForm`                                        | "Continue as …" after a click on a link                                         |
| **Second factor**                 |                                                               |                                                                                 |
| `select2fa`                       | `Select2faForm`                                               | which method to use                                                             |
| `mfaCode`                         | `MfaCodeForm`                                                 | the code of the authenticator app                                               |
| `pincode`                         | `PincodeForm`                                                 | the code from a mail or SMS                                                     |
| `enrollPickMethod`                | `EnrollPickMethodForm`                                        | which method to set up                                                          |
| `enrollAddress`                   | `EnrollAddressForm`                                           | the email address or phone number                                               |
| `enrollTotpQr`                    | `EnrollTotpQrForm`                                            | shows the QR code                                                               |
| `enrollConfirm`                   | `EnrollConfirmForm`                                           | the first code                                                                  |
| `passkeyCheck`                    | `PasskeyCheckForm`                                            | a passkey of the account                                                        |
| `enrollPasskey`                   | `EnrollPasskeyForm`                                           | a new passkey, and its name                                                     |
| `offerPasskey`                    | `OfferPasskeyForm`                                            | a new passkey, or "Not now"                                                     |
| `recoveryCode`                    | `RecoveryCodeForm`                                            | a [recovery code](./recovery-codes) in place of the factor                      |
| `saveRecoveryCodes`               | `SaveRecoveryCodesForm`                                       | the new recovery codes, and "I have saved them"                                 |
| `recoveryCodesLeft`               | `RecoveryCodesLeftForm`                                       | that only a few recovery codes are left                                         |
| **Manage MFA**                    |                                                               |                                                                                 |
| `manageMfa`                       | `ManageMfaForm`                                               | add, change or remove a method                                                  |
| `removeMfaConfirm`                | `RemoveMfaConfirmForm`                                        | confirm the removal                                                             |
| `passwordReauth`                  | `PasswordReauthForm`                                          | the password again                                                              |
| `stepUpConfirm`                   | `StepUpConfirmForm`                                           | may a code be sent now                                                          |
| **Passwords**                     |                                                               |                                                                                 |
| `setPassword`                     | `SetPasswordForm`                                             | a new password, twice                                                           |
| `changePassword`                  | `ChangePasswordForm`                                          | the current and the new password                                                |
| `recoveryEmailIdentifier`         | `EmailIdentifierForm`                                         | whose password was forgotten                                                    |
| `recoveryModeSelect`              | `RecoveryModeSelectForm`                                      | a link or a code                                                                |
| `recoveryPincode`                 | `PincodeForm`                                                 | the code of the recovery                                                        |
| **Sign-up and invites**           |                                                               |                                                                                 |
| `signup`                          | `SignupForm`, or `SignupUsernameForm` when people pick a name | email address, and the name                                                     |
| `invite`                          | `InviteForm`                                                  | email address and roles of the invited person                                   |
| `inviteChooseUsername`            | `InviteChooseUsernameForm`                                    | a user name                                                                     |
| **Other apps and providers**      |                                                               |                                                                                 |
| `proveControl`, `proveControlOtp` | `ProveControlForm`, `ProveControlOtpForm`                     | the password or a code, before a Google account is connected to an existing one |
| `authzConsent`                    | `AuthorizeConsentForm`                                        | may the other app sign in                                                       |

`SetPasswordForm`, `AskEmailForm`, `AskPhoneForm` and `TermsBumpForm` extend `WithInlineConsentForm`, which shows [open consents](./consents). Extend it in a form of your own that should do the same.

Some fields need a component of their own in the browser, for example the QR code. [Render the Forms](./spa-components) has the list.

::: warning Forms with only a button
`authzConsent`, `concurrencyLimit`, `magicLinkConfirm`, `removeMfaConfirm`, `saveRecoveryCodes`, `recoveryCodesLeft` and `stepUpConfirm` ask for one click. They have a hidden field, `confirmed`, which only the submit button sends. Without it the server shows the form again, so that nobody approves something by opening a page. `annotate X as Y` and `extends` keep the field. A form that you write from nothing must extend `ConfirmForm`, else the app does not start. A client of your own sends `{ "formData": { "confirmed": "yes" } }`.
:::

## Minimum length of a password {#password-length}

`SetPasswordForm` and `ChangePasswordForm` ask for at least 8 characters. With the rule `ppHasMinLength(12)` in your [password rules](/user/policy) it is 12, also in a form of your own. Only this rule changes the number: when you write a length rule yourself, 8 stays the lower limit.

The limit of 8 belongs to the flows. `UserService.setPassword()` in your own code checks only your rules.

## Next steps

- [Render the Forms](./spa-components)
- [Messages and Languages](./messages)
- [Add Steps of Your Own](./custom-steps)
