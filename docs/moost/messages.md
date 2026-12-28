---
description: Translate every text of the sign-in - forms, errors, buttons, mails - into the language of the user, or change the English wording for your app.
---

# Messages and Languages

All texts of the flows and errors are English at first. Give Moost your translations once, and each user reads their own language:

```ts
// src/texts.ts
import { setTranslator } from "moost";

setTranslator({
  en: {}, // the language of the built-in texts comes first
  de: {
    // errors and messages, by their code
    INVALID_CREDENTIALS: "Name oder Passwort ist falsch",
    AOOTH_RESEND_WAIT: "Bitte noch {seconds} Sekunden warten.",
    AOOTH_AUTH_REQUIRED: "Bitte melden Sie sich an",
    // everything in a form, by its English text
    Username: "Benutzername",
    "Forgot password?": "Passwort vergessen?",
    "Code sent to {recipient}.": "Code an {recipient} gesendet.",
  },
});
```

Import this file in `src/main.ts`, before the server listens. The language of a request comes from its header `Accept-Language`. [Locale and Translation](https://moost.org/moost/i18n) on moost.org explains how to decide in another way, and how to use a library such as i18next.

To know what there is to translate, print the lists:

```ts
import { ARBAC_MESSAGES } from "@aooth/arbac-moost";
import { RATE_LIMIT_MESSAGES } from "@aooth/auth";
import { AOOTH_HTTP_MESSAGES, AOOTH_MESSAGES } from "@aooth/auth-moost";
import { PASSWORD_POLICY_MESSAGES, USER_AUTH_ERROR_MESSAGES } from "@aooth/user";
import { WF_TRIGGER_ERRORS } from "@moostjs/event-wf";

console.log({
  ...AOOTH_MESSAGES, // the flows
  ...AOOTH_HTTP_MESSAGES, // errors of the routes
  ...PASSWORD_POLICY_MESSAGES, // password rules
  ...USER_AUTH_ERROR_MESSAGES, // errors of UserService
  ...RATE_LIMIT_MESSAGES, // "Too many requests"
  ...ARBAC_MESSAGES, // errors of permissions
});
console.log(WF_TRIGGER_ERRORS); // a flow that has expired, for example
```

The last list looks different: `{ WF_EXPIRED: { status: 410, message: "…" }, … }`. You translate it like the others, by the code: `WF_EXPIRED: "Die Sitzung ist abgelaufen"`. Do not forget it: `WF_EXPIRED` is the most frequent error of a flow.

<span id="error-bodies"></span>[Error Codes](./error-codes) says where each one appears. The texts of the forms are in the file `src/atscript/models/forms.as` of `@aooth/auth-moost`: labels, buttons, and the sentences inside `t("…")`.

## Change the English wording {#how-a-workflow-text-is-resolved}

For your app only, without a translator, pass `messages` to your [sign-in class](./flow-setup#deliver):

```ts
super(
  {
    messages: {
      INVALID_CREDENTIALS: "That did not work. Check the name and the password.",
      AOOTH_RESEND_WAIT: "Wait {seconds} s before asking for a new code.",
    },
  },
  users,
  auth,
  consents,
);
```

- It works for the codes of the flows, `AOOTH_MESSAGES`. Instead of a map you can pass a function `(code, params) => text`; `undefined` means "take the usual one".
- **`messages` counts for all languages.** It comes before the translator, and the translator before the English text. So with several languages use only the translator.
- One exception: in the body of an HTTP error, such as `410 INVITE_REPLACED`, a translation wins over `messages`.
- Texts of a form are changed in [a copy of the form](./forms#change-a-label).

Some methods of the sign-in class return a text: `resolveSetPasswordCopy()`, `resolveAccept()` and `resolveOtpDisclosure()`. It is shown as it is, in every language.

For wording that differs from one shop to the next, use the [`scope` of the translator](https://moost.org/moost/i18n-templates#per-tenant-wording).

## Forms {#forms}

The server translates a form before it sends it. The browser only has to say which language it wants. In the app, once:

::: code-group

```vue [Vue]
<!-- src/ui/App.vue -->
<script setup lang="ts">
import { provideAsLocale } from "@atscript/vue-form";
import { ref } from "vue";

const language = ref("de"); // the choice of the user
provideAsLocale(() => language.value);
</script>

<template>
  <RouterView :key="language" />
</template>
```

```tsx [React]
// src/ui/app.tsx
import { AsLocaleProvider } from "@atscript/react-form";
import type { ReactNode } from "react";

export function App({ language, children }: { language: string; children: ReactNode }) {
  return <AsLocaleProvider locale={language}>{children}</AsLocaleProvider>;
}
```

:::

| In the form                                        | Translated by                              |
| -------------------------------------------------- | ------------------------------------------ |
| title, labels, buttons, options                    | the English text                           |
| sentences with values, such as "Code sent to …"    | the English text, with `{recipient}` in it |
| "At least 8 characters" and other rules of a field | the code of the rule, such as `MIN_LENGTH` |
| an error of the flow                               | its code, such as `AOOTH_INVALID_CODE`     |

In a [form of your own](./forms), write whole sentences with `t()`, so that a translation can change the order of the words:

```atscript
@ui.form.fn.value '(_, _d, ctx, _e, t) => t("Code sent to {recipient}.", { recipient: ctx.public?.pincode?.sentTo })'
hint: ui.paragraph
```

`"Code sent to " + name` cannot be translated. There is nothing to register. [Language & Translations](https://ui.atscript.dev/guide/i18n) has the texts of the components themselves, such as "Start over".

## Password rules {#password-policies}

Each [built-in rule](/user/policy) has two texts: one for the list next to the field, one for the error.

| Rule                 | Error             | In the list                   | Values  |
| -------------------- | ----------------- | ----------------------------- | ------- |
| `ppHasMinLength`     | `PP_MIN_LENGTH`   | `PP_MIN_LENGTH_DESCRIPTION`   | `min`   |
| `ppHasUpperCase`     | `PP_UPPERCASE`    | `PP_UPPERCASE_DESCRIPTION`    | `count` |
| `ppHasLowerCase`     | `PP_LOWERCASE`    | `PP_LOWERCASE_DESCRIPTION`    | `count` |
| `ppHasNumber`        | `PP_NUMBER`       | `PP_NUMBER_DESCRIPTION`       | `count` |
| `ppHasSpecialChar`   | `PP_SPECIAL_CHAR` | `PP_SPECIAL_CHAR_DESCRIPTION` | `count` |
| `ppMaxRepeatedChars` | `PP_MAX_REPEATED` | `PP_MAX_REPEATED_DESCRIPTION` | `max`   |

`count` is `1` by default. Write a text that is right for one and for many: "Großbuchstaben: mindestens {count}".

A rule of your own without a `code` is translated by its text. With a `code`, register the English texts too:

```ts
import { definePasswordPolicy } from "@aooth/user";
import { registerMessages } from "moost";

registerMessages({
  SHOP_NO_SPACES: "The password must not contain spaces",
  SHOP_NO_SPACES_DESCRIPTION: "No spaces",
});

export const noSpaces = definePasswordPolicy({
  rule: (password: string) => !password.includes(" "),
  args: [],
  code: "SHOP_NO_SPACES",
  description: "No spaces",
  errorMessage: "The password must not contain spaces",
});
```

### In your own code {#translate-policy-texts}

The bundled forms translate these texts for you. `checkPolicies()` and `getTransferablePolicies()` of [`UserService`](/user/policy) return them in English. In a route of your own, pass each rule to `translatePolicyTexts()`:

```ts
import { translatePolicyTexts } from "@aooth/auth-moost";
import { users } from "./users.ts";

/** Why this password is refused, in the language of the request. */
export async function refusedBecause(password: string) {
  const { policies } = await users.checkPolicies(password);
  return policies
    .filter((policy) => !policy.passed)
    .map((policy) => translatePolicyTexts(policy).errorMessage);
}

/** The rules for a form, in the language of the request. */
export const rulesForForm = () =>
  users.getTransferablePolicies().map((policy) => translatePolicyTexts(policy));
```

It returns a copy with a translated `description` and `errorMessage`. A text without a translation stays as it is. Call it while a request is handled: outside of one there is no language, and the texts stay English.

If `changePassword()` or `setPassword()` refuses the password, you need none of this: [`userAuthErrorInterceptor`](/user/errors#http-mapping) answers with the translated reasons.

## Mails and SMS {#localized-emails-and-sms}

You write them yourself, and each message tells you the language of the request that caused it:

```ts
protected override async deliver(message: AuthDeliveryPayload) {
  const german = message.locale === "de";
  await sendMail(message.recipient, german ? germanText(message) : englishText(message));
}
```

The [mail sender for links](/auth/delivery) gets `locale` too. It is not there when you have no translator. An invite has the language of the person who invites, not of the one who is invited.

## Good to know

::: warning Registered texts are public
All texts that any package registers with `registerMessages()` are sent to the browser with each form, translated. Never register a text that a user may not see.
:::

- **Give codes of your own a prefix,** such as `SHOP_`. Codes are shared by the whole process. If two have the same name, the last one wins everywhere.
- **Three codes are shared with other libraries on purpose:** `NOT_FOUND`, `INVALID_CREDENTIALS` and `RATE_LIMITED`. Translate them neutrally: "Nicht gefunden", not "Benutzer nicht gefunden".
- **Decide by `code`, never by text,** in your client and in tests.
- **A flow may change the language half-way.** Each answer has the language of its own request.
- **If you create the Wooks HTTP app yourself** and pass it to `MoostHttp`, connect the [language and the translation of errors](https://moost.org/moost/i18n#the-language-of-a-request) yourself.

## Next steps

- [Error Codes](./error-codes)
- [Replace a Form](./forms)
- [Messages in the API](/api/auth-moost#messages)
