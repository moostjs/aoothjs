---
description: Render the sign-in, sign-up, invite and recovery forms in Vue or React - the set-up, the special fields, links from mails, and a page per flow.
---

# Render the Forms

The server decides which form comes next, and sends it to the browser. [One component](https://ui.atscript.dev/workflows/) draws them all, for Vue and for React. You write one page, and use it for every flow.

## Set it up

::: code-group

```bash [Vue]
npm install @atscript/vue-wf @atscript/vue-form @atscript/vue-aooth @atscript/ui-fns qrcode
```

```bash [React]
npm install @atscript/react-wf @atscript/react-form @atscript/react-aooth @atscript/ui-fns qrcode
```

:::

`qrcode` draws the code for the authenticator app. Without it, the user can only type the secret. For the styles, see the installation for [Vue](https://ui.atscript.dev/guide/installation) or [React](https://ui.atscript.dev/guide/installation-react). Colours and sizes come from a [theme](https://ui.atscript.dev/styling/theme) that you can try out in the [theme builder](https://vunor.atscript.dev/theme-builder) of Vunor.

[Call this once](https://ui.atscript.dev/forms/dynamic-fields#install-the-resolver), where your front end starts:

```ts
// src/ui/main.ts
import { installDynamicResolver } from "@atscript/ui-fns";

installDynamicResolver();
```

::: danger Without this line the forms lose texts and conditions
Everything that a form computes is then missing: "Code sent to a…@shop.example", the QR code, the rules of a password. The [consent screen](./authz-consent) for other apps does not say **who** wants access. Fields that should be hidden appear. With server-side rendering, the server needs the line too.
:::

## The page {#page}

::: code-group

```vue [Vue]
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

```tsx [React]
// src/ui/flow-page.tsx
import {
  AsConsentArray,
  AsCopy,
  AsPasskey,
  AsPasswordRules,
  AsQrCode,
  AsSsoProviders,
} from "@atscript/react-aooth";
import { createDefaultTypes } from "@atscript/react-form";
import { AsWfForm, type WfFinished } from "@atscript/react-wf";
import { useNavigate, useSearchParams } from "react-router";

const types = createDefaultTypes();
const components = {
  AsConsentArray,
  AsCopy,
  AsPasskey,
  AsPasswordRules,
  AsQrCode,
  AsSsoProviders,
};

export function FlowPage({ flow, path = "/auth/trigger" }: { flow: string; path?: string }) {
  const navigate = useNavigate();
  const [query, setQuery] = useSearchParams();
  const wfs = query.get("wfs") ?? undefined;
  const authz = query.get("authz");

  function dropLink() {
    query.delete("wfs");
    setQuery(query, { replace: true });
  }
  function finished(end: unknown) {
    const { data, next, message } = end as WfFinished<{ userId?: string }>;
    if (data?.userId && !next && !message) navigate("/"); // signed in
  }

  return (
    <AsWfForm
      key={flow}
      path={path}
      name={flow}
      types={types}
      components={components}
      navigate={(url) => navigate(url)}
      input={authz && !wfs ? { authz } : undefined}
      initialToken={wfs}
      persistToken={authz ? undefined : "session"}
      onLinkUsed={dropLink}
      onFinished={finished}
    />
  );
}
```

:::

| Option         | For                                                                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flow`         | the id of the [flow](./workflows): `auth/login/flow`, `auth/recovery/flow`, `auth/signup/flow` or `auth/invite/start`                              |
| `path`         | `/auth/trigger`. The two flows for signed-in users have [routes of their own](./workflows)                                                         |
| `components`   | the special fields, see below                                                                                                                      |
| `navigate`     | your router, for the pages of your app. Addresses of other sites are opened by the browser                                                         |
| `input`        | what the flow gets at the start. `authz` is needed for [signing in other apps](./authorization-server#set-up)                                      |
| `initialToken` | the token `wfs` from a [link in a mail](#links)                                                                                                    |
| `persistToken` | [a reload goes on](https://ui.atscript.dev/workflows/reloads#keep-the-run-across-a-reload) where the user was. The token is kept for this tab only |
| `finished`     | a sign-in ends without a target, unless [the server names one](./login). Then the page decides                                                     |

::: danger Never combine `input` with a token
When the component has a token, from a link or from `persistToken`, it goes on with that flow and leaves `input` out. A new `authz` in the address of the page would then never arrive, and the user is not sent back to the app that asked. That is why the page above sets `input` only without `wfs`, and `persistToken` only without `authz`.
:::

If your app has [no cookies](./cookies#tokens-in-the-body), `finished` gets the tokens too, as `data.accessToken` and `data.refreshToken`. The two flows for signed-in users need `:fetch="api"`, your [`createAuthedFetch()`](/auth/client), so that an expired token is refreshed first. All other options are on [ui.atscript.dev](https://ui.atscript.dev/workflows/client).

## The special fields {#components}

A form names the component of such a field as a text. The **key** in `components` must be exactly this text:

| Key               | Shows                                                                                                           | In                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `AsPasswordRules` | the [rules for a password](/user/policy), ticked off while the user types                                       | `SetPasswordForm`, `ChangePasswordForm`                                             |
| `AsConsentArray`  | a box for each open [consent](./consents). Hidden when there is none                                            | `SetPasswordForm`, `AskEmailForm`, `AskPhoneForm`, `TermsBumpForm`                  |
| `AsQrCode`        | the QR code of the authenticator app, and the secret to type                                                    | `EnrollTotpQrForm`                                                                  |
| `AsPasskey`       | the button for a [passkey](./passkeys). Hidden on the login form when passkeys are off, or the browser has none | `LoginCredentialsForm`, `PasskeyCheckForm`, `EnrollPasskeyForm`, `OfferPasskeyForm` |
| `AsSsoProviders`  | the buttons ["Continue with Google"](./oauth). Hidden when there is none                                        | `LoginCredentialsForm`                                                              |
| `AsCopy`          | the list of new [recovery codes](./recovery-codes), with a copy button                                          | `SaveRecoveryCodesForm`                                                             |

If a key is missing, the user gets an ordinary field instead, which is of no use here. Each of these forms can appear during a sign-in, so use the same list on every page, also on the [callback page](./oauth-callback).

To draw a field yourself, put [your own component](https://ui.atscript.dev/forms/custom-components) under the same key. In a [form of your own](./forms), keep the annotation `@ui.form.component` on the field. The [UI docs](https://ui.atscript.dev/forms/aooth-components) describe the options.

## A page for each flow {#routes}

These addresses are the defaults of the server:

| Address    | Flow                 | Who sends people there                                                                                                                      |
| ---------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `/login`   | `auth/login/flow`    | most flows at their end, and [other apps](./authorization-server). Change it with [`loginUrl`](./config#authworkflowopts) and `loginPath()` |
| `/recover` | `auth/recovery/flow` | "Forgot password?" on the login form                                                                                                        |
| `/signup`  | `auth/signup/flow`   | "Sign up", once you [allow it](./signup)                                                                                                    |
| yours      | `auth/invite/start`  | your administrators, and the [link in the mail](./invite-accept)                                                                            |

## Links in mails {#links}

A link has the token of its run in the address, `?wfs=…`. The page above passes it as `initialToken`, and takes it out of the address when the server has answered. Which page a link opens is set in [`buildMagicLinkUrl`](./flow-setup#trigger).

For an invite link that was used already, ask [another route](./invite-accept#used-link) what happened, and show the answer with `<AsWfFinish>`.

## Fill in the name for a forgotten password {#recover-page}

"Forgot password?" goes to `/recover?username=ana@shop.example`, with what the user has typed. Pass it on in the **path**, and the field starts with it:

```ts
const path = `/auth/trigger?username=${encodeURIComponent(username)}`;
```

It works only for an email address. Nothing is looked up before the user sends the form, so it tells nobody who has an account. In `input` the value has no effect.

## A button of your own {#actions}

Buttons such as "Resend code" are part of the form. To fire one from outside, for example "Cancel" in the frame of a dialog, see [Host-fired actions](https://ui.atscript.dev/workflows/client#host-fired-actions).

::: warning The browser must not choose the rules
Do not let a header or a field of the page select a variant of a flow on the server, such as "without a second factor". Everybody can send it. Decide on the server, from the host name or the [account](./flow-policies).
:::

## Next steps

- [Sign-In Flows](./workflows): the same without components, over HTTP
- [Replace a Form](./forms)
- [Messages and Languages](./messages)
