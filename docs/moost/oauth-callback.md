---
description: The page that Google, GitHub or Apple sends people back to - its code in Vue and React, what it must do with a 401, and the mistakes that make it answer 404.
---

# The Callback Page

After the sign-in at Google, the browser opens a page of your front end:

```
https://shop.example/auth/oauth/google/callback?code=4%2F0Ab…&state=eyJhbGci…
```

The page hands `code` and `state`, and the `provider` from its own address, to the sign-in flow. Then it shows what the flow still asks for, a second factor for example. The form component does both:

::: code-group

```vue [Vue]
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
import { AsWfForm } from "@atscript/vue-wf";
import { api } from "./api";

const { code, state, error } = Object.fromEntries(new URLSearchParams(location.search));
const provider = decodeURIComponent(location.pathname.split("/").at(-2) ?? ""); // …/google/callback
const types = createDefaultTypes();
const components = {
  AsConsentArray,
  AsCopy,
  AsPasskey,
  AsPasswordRules,
  AsQrCode,
  AsSsoProviders,
};
</script>

<template>
  <h1>Signing you in…</h1>
  <AsWfForm
    path="/auth/trigger"
    name="auth/login/flow"
    :input="{ provider, code, state, error }"
    :fetch="api"
    :types="types"
    :components="components"
  />
</template>
```

```tsx [React]
import {
  AsConsentArray,
  AsCopy,
  AsPasskey,
  AsPasswordRules,
  AsQrCode,
  AsSsoProviders,
} from "@atscript/react-aooth";
import { createDefaultTypes } from "@atscript/react-form";
import { AsWfForm } from "@atscript/react-wf";
import { useState } from "react";
import { api } from "./api";

const types = createDefaultTypes();
const components = {
  AsConsentArray,
  AsCopy,
  AsPasskey,
  AsPasswordRules,
  AsQrCode,
  AsSsoProviders,
};

export function OAuthCallback() {
  const [input] = useState(() => {
    const { code, state, error } = Object.fromEntries(new URLSearchParams(location.search));
    const provider = decodeURIComponent(location.pathname.split("/").at(-2) ?? ""); // …/google/callback
    return { provider, code, state, error };
  });
  return (
    <>
      <h1>Signing you in…</h1>
      <AsWfForm
        path="/auth/trigger"
        name="auth/login/flow"
        input={input}
        fetch={api}
        types={types}
        components={components}
      />
    </>
  );
}
```

:::

`api` is your [`createAuthedFetch()`](/auth/client). Use the same `components` as on the sign-in page: every form of the [sign-in](./login) can appear here. If a request fails, the component shows the message.

At the end the component opens the target that the server names: the page of your app, or `/login?error=oauth`. The browser loads it anew, so your app starts with the new session.

## What the page has to do {#rules}

If you write it without the component, it has four tasks:

1. **Send** what came in the address, to the same host, with cookies:

   ```http
   POST /auth/trigger
   { "wfid": "auth/login/flow", "input": { "formData": { "provider": "google", "code": "…", "state": "…" } } }
   ```

   `provider` is the one in the address of this page, never the one from somewhere else. With it the server refuses a code of one provider that arrives with the `state` of another. Without that check, the administrator of one company could get a code of another company, and sign in with it. For a provider with [`emailDomains`](./company-sign-in#set-up), a sign-in without `provider` is refused.

   If the user said no, there is an `error` in place of `code`. Send it in the same way.

2. **Show the form** if the answer has `inputRequired`, and [go on](./workflows#over-http) with it.
3. **Go** to `next.action.target` if the answer has `finished: true`:

   ```json
   {
     "finished": true,
     "next": { "trigger": "immediate", "action": { "type": "redirect", "target": "/" } }
   }
   ```

4. **After a `401`, refresh the session and send the same request once more.** This happens when a signed-in user [connects an account](./oauth-linking), and the access token ran out while they were at Google. The code from Google is not used up yet. `createAuthedFetch()` does this by itself.

A `403 AOOTH_SESSION_REQUIRED` means that somebody else is signed in now than at the start. Do not try again: show the message, and a link to your app.

The code works once. If the user reloads the page, the sign-in fails and starts again at the login page.

## Where users go afterwards {#redirect}

To `/`, or to the path in `redirect` that the login page sends together with the click on the button:

```http
POST /auth/trigger
{ "wfs": "…", "input": { "action": "sso", "formData": { "ssoProvider": "google", "redirect": "/orders" } } }
```

Only a path of your own site is accepted; anything else becomes `/`.

The form component cannot add this field. With it, keep the path in `sessionStorage` on the login page, and put it on the address of the trigger here: `path="/auth/trigger?next=/orders"`. [Where the user goes next](./login#next-page) has the method for the server that reads `next` and checks it.

## Apple sends a POST {#form-post-providers-apple}

Apple does not open the page but sends a form to the same address. The route `POST /auth/oauth/apple/callback` of `OAuthController` takes it, and sends the browser on to your page with a `GET`. The page is the same.

For this, page and server must be on the same host. If you [check the origin of requests](./cookies#csrf), let this one path through.

## If the page is a 404 {#not-found}

The path starts with `/auth/`, like the routes of the server:

- **The development server** often sends all of `/auth` to the API. Leave out the `GET` of the callback, in [Vite](https://vite.dev/config/server-options#server-proxy) like this:

  ```ts
  // vite.config.ts
  import { defineConfig } from "vite";

  export default defineConfig({
    server: {
      proxy: {
        "/auth": {
          target: "http://localhost:3001", // your API
          bypass: ({ method, url }) =>
            method === "GET" && /^\/auth\/oauth\/[^/]+\/callback/.test(url ?? "")
              ? "/index.html"
              : null,
        },
      },
    },
  });
  ```

- **The server in production** must answer a `GET` on this path with your front end, as it does for `/login`.

Or choose another address for the page, in the options of `OAuthProviderRegistry`. Then register that one at the provider:

```ts
callbackPathTemplate: "/sign-in/:provider/callback",
```

The page takes `provider` from the second-last part of its address, `at(-2)`. If `:provider` stands somewhere else in your template, change that line: for `/sign-in/:provider` it is `at(-1)`.

Keep `:provider` in the template: without it the page cannot tell which provider somebody comes from. With several providers, one of them with `emailDomains`, such a template stops the server at the start with `INVALID_CONFIG`. With a single provider, let the page send its id.

Another path does not work for Apple, whose `POST` arrives at the route of the controller. If you register `OAuthController` with a prefix, such as `["api/auth/oauth", OAuthController]`, the template for Apple is `/api/auth/oauth/:provider/callback`, and your page must be there.

## Next steps

- [Connect Provider Accounts](./oauth-linking)
- [Render the Forms](./spa-components)
- [Sign In with Google, GitHub or Apple](./oauth)
