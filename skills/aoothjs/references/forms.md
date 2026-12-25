# Forms: replace them, render them

Each step of a [flow](workflows.md) sends a form, an Atscript model. The browser draws it, the server checks the answer with the same model. Only other texts or languages? See [messages.md](messages.md).

## Set-up

Own forms need the packages for user interfaces and three plugins:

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

## Own forms

```atscript
// src/forms.as
import { InviteForm, LoginCredentialsForm } from '@aooth/auth-moost/atscript/models'

// a copy with other texts: everything that is not named stays
@meta.label 'Welcome back'
export annotate LoginCredentialsForm as ShopSignIn {
    @meta.label 'Username or email'
    username
}

// more fields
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

```ts
// in the constructor of the sign-in class
super({ forms: { loginCredentials: ShopSignIn, invite: ShopInvite } }, users, auth, consents);
```

- **`extends` takes the fields, not what stands above the interface.** Repeat the title, the text of the button and `@wf.context.pass 'public'`. Without the last one the form gets no data: no list of roles, no "Forgot password?".
- Fields that the form does not declare are dropped. Only the extra fields of `forms.invite` reach a method (`form` in `prepareUser()`). For more questions add a [step](flow-steps.md).
- Keep the names of the fields and buttons that the flow reads.
- **Seven forms have only a button:** `authzConsent`, `concurrencyLimit`, `magicLinkConfirm`, `removeMfaConfirm`, `stepUpConfirm`, `saveRecoveryCodes`, `recoveryCodesLeft`. They carry a hidden field `confirmed`. `annotate … as` and `extends` keep it. A form written from nothing must extend `ConfirmForm`, **else the app does not start**.
- Extend `WithInlineConsentForm` for a form that also asks for open [consents](recovery-and-signup.md#terms-and-consents).
- Passwords: at least 8 characters, more with `ppHasMinLength(12)` in the [password rules](password.md), also in your own form. A length rule of your own does not change the 8.

### Slots

All from `@aooth/auth-moost/atscript/models`. The slot `x` has the form `XForm`, except where a name stands in brackets.

| For                   | Slots                                                                                                                                                                                                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in               | `loginCredentials`, `askEmail`, `askPhone`, `termsBump`, `concurrencyLimit`, `magicLinkRequest`, `magicLinkConfirm`                                                                                                                                 |
| Second factor         | `select2fa`, `mfaCode` (authenticator app), `pincode` (email, SMS), `enrollPickMethod`, `enrollAddress`, `enrollTotpQr`, `enrollConfirm`, `passkeyCheck`, `enrollPasskey`, `offerPasskey`, `recoveryCode`, `saveRecoveryCodes`, `recoveryCodesLeft` |
| Manage MFA            | `manageMfa`, `removeMfaConfirm`, `passwordReauth`, `stepUpConfirm`                                                                                                                                                                                  |
| Passwords             | `setPassword`, `changePassword`, `recoveryEmailIdentifier` (`EmailIdentifierForm`), `recoveryModeSelect`, `recoveryPincode` (`PincodeForm`)                                                                                                         |
| Accounts              | `signup` (with `collectUsername`: `SignupUsernameForm`), `invite`, `inviteChooseUsername`                                                                                                                                                           |
| Providers, other apps | `proveControl`, `proveControlOtp`, `authzConsent` (`AuthorizeConsentForm`)                                                                                                                                                                          |

## The page

One component draws all forms.

```bash
npm install @atscript/vue-wf @atscript/vue-form @atscript/vue-aooth @atscript/ui-fns qrcode
# React: @atscript/react-wf @atscript/react-form @atscript/react-aooth @atscript/ui-fns qrcode
```

```ts
// once, where the front end starts, and in the server for server-side rendering
import { installDynamicResolver } from "@atscript/ui-fns";

installDynamicResolver();
```

**Without this call everything that a form computes is missing:** "Code sent to …", the QR code, and on the consent screen who wants access. Hidden fields and buttons appear.

```vue
<!-- src/ui/FlowPage.vue -->
<script setup lang="ts">
import {
  AsConsentArray,
  AsCopy,
  AsPasskey,
  AsPasswordRules,
  AsQrCode,
  AsSsoProviders,
} from "@atscript/vue-aooth";
import { createDefaultTypes } from "@atscript/vue-form";
import { AsWfForm, type WfFinished } from "@atscript/vue-wf";
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";

const { path = "/auth/trigger" } = defineProps<{ flow: string; path?: string }>();
const types = createDefaultTypes();
const components = {
  AsConsentArray,
  AsCopy,
  AsPasskey,
  AsPasswordRules,
  AsQrCode,
  AsSsoProviders,
};

const route = useRoute();
const router = useRouter();
const query = computed(() => route.query as { wfs?: string; authz?: string });

function dropLink() {
  const { wfs: _used, ...rest } = route.query;
  router.replace({ query: rest });
}
function finished(end: unknown) {
  const { data, next, message } = end as WfFinished<{ userId?: string }>;
  if (data?.userId && !next && !message) router.push("/"); // signed in
}
</script>

<template>
  <AsWfForm
    :key="flow"
    :path="path"
    :name="flow"
    :types="types"
    :components="components"
    :navigate="(url: string) => void router.push(url)"
    :input="query.authz && !query.wfs ? { authz: query.authz } : undefined"
    :initial-token="query.wfs"
    :persist-token="query.authz ? undefined : 'session'"
    @link-used="dropLink"
    @finished="finished"
  />
</template>
```

React has the same props (`initialToken`, `persistToken`, `onLinkUsed`, `onFinished`); the full page: https://aooth.moost.org/moost/spa-components#page

- **Never combine `input` with a token** (`initialToken`, `persistToken`): the flow of the token goes on and `input` is left out, so an `authz` in it never arrives.
- `components`: the **key** is the text in the form. Give them all on every page that shows a flow, the callback page of a provider too. `AsPasswordRules` (`SetPasswordForm`, `ChangePasswordForm`), `AsConsentArray` (`SetPasswordForm`, `AskEmailForm`, `AskPhoneForm`, `TermsBumpForm`), `AsQrCode` (`EnrollTotpQrForm`), `AsSsoProviders` (`LoginCredentialsForm`), `AsPasskey` (`LoginCredentialsForm`, `PasskeyCheckForm`, `EnrollPasskeyForm`, `OfferPasskeyForm`; [passkeys](passkeys.md)), `AsCopy` (`SaveRecoveryCodesForm`; [recovery codes](mfa.md#recovery-codes)). A component of your own goes under the same key.
- Default addresses: `/login`, `/recover`, `/signup`; the invite page is yours. The links in mails open the page from `buildMagicLinkUrl`.
- The flows for signed-in users: `path="/auth/change-password"` or `"/auth/add-mfa"`, and `:fetch="api"` with `createAuthedFetch()` ([client.md](client.md)).
- Without cookies `finished` gets `data.accessToken` and `data.refreshToken`.
- `/recover?username=…`: pass it on in the path, `/auth/trigger?username=…`. In `input` it has no effect.
- A button outside of the form, such as "Cancel": `form.action("cancel")`, shown when `form.supportsAction("cancel")`.
- `<AsWfFinish>` shows an end that came from another route, for example a used invite link.

Docs: https://aooth.moost.org/moost/forms · https://aooth.moost.org/moost/spa-components · options of the component: https://ui.atscript.dev/workflows/client
