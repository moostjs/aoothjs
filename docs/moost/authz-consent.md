---
description: What the user reads before another app may sign in, how to change the text, how to skip the password for a live session, and why the sign-in works in one browser only.
---

# Consent and Existing Sessions

Before another app gets anything, the user reads who is asking, and clicks **Authorize** or **Deny**. This happens at every sign-in of an app, and cannot be switched off.

> “Order helper” (assistant.example) wants to sign in to your account. It is requesting access to: orders:read. Authorize this only if you started it.

- The name in quotes comes from the app. An app that [registered itself](./authz-connectors) can call itself anything. The host behind it is checked: the code goes there.
- For an app that is [known by a document](./authz-connectors#documents), the host is the one of the document. If the code goes to another host, the next sentence names it: "The access goes to a program on this computer (localhost:8787)."
- A command line tool has no name: "A local application wants to sign in to your account."
- The scopes stand there as they are, so choose names that people understand. Give the policy a list of them (`allowedScopes`, or `scopes` of a [service](./authz-service-sso)). Without a list, the app can put any text there.
- The text is computed in the browser. If the screen shows only the buttons, [one line](./spa-components#set-it-up) is missing at the start of your front end.
- **Deny** sends the user back to the app with `error=access_denied`.
- The user has 15 minutes from `/auth/authorize` to the click. After that, "Authorization request expired. Please try again."
- "Sign out everywhere" ends a consent that waits, too. The click then connects nothing, and the user starts again.

The user signs in on your page only for the other app. No session starts in your own app, and no cookie of one is set.

## Change the text {#text}

It is an ordinary form of the flows, `AuthorizeConsentForm`. To change title and buttons, make [a copy](./forms#change-a-label), and pass it as `forms: { authzConsent: ShopConsent }`:

```atscript
// src/forms.as
import { AuthorizeConsentForm } from '@aooth/auth-moost/atscript/models'

@meta.label 'Connect an app'
@ui.form.submit.text 'Connect'
export annotate AuthorizeConsentForm as ShopConsent {
    @ui.form.action 'deny', 'Cancel'
    deny
}
```

The sentences are [translated](./messages#forms) by their English text. A sentence of your own needs a new [`@ui.form.fn.value`](https://ui.atscript.dev/forms/dynamic-fields#computed-values) on the field `notice`. Keep the host in it, and show the name as plain text.

## Skip the password for a signed-in user {#consent-only}

By default the user types the password again for each app, also a minute after signing in to yours. To go straight to the consent screen, override one method of your [sign-in class](./flow-setup#deliver):

```ts
import type { AuthzReauthPolicy } from "@aooth/auth-moost";

protected override resolveAuthzReauthPolicy(): AuthzReauthPolicy {
  return { mode: "consent-only", maxSessionAgeMs: 12 * 60 * 60_000 };
}
```

The screen then also says "Signed in as ana", so that somebody with two accounts notices the wrong one.

| Option            | Meaning                                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`            | `"always-reauth"` (default) or `"consent-only"`                                                                                                                                                         |
| `maxSessionAgeMs` | an older session has to sign in again. The age counts from the sign-in, not from the last refresh. It needs sessions in a [database, Redis or memory](/auth/stores): with JWT, everybody signs in again |
| `requireMfa`      | `true`: still ask for the second factor                                                                                                                                                                 |

- Only a session of the person counts. With a personal access token, the token of another app, no session, an expired one, or a deactivated or locked account, the login form comes, without an error.
- `POST /auth/trigger` has to see the session: by cookie, or as a `Bearer` token that your page sends along.
- The consent ends with the session: after a sign-out in another tab, the click connects nothing. With JWT and encrypted tokens only `revokeAllForUser()` ends it.
- It is no sign-in: "last login" does not change, and [`afterLogin()`](./flow-hooks) does not run. New terms are still asked for.

::: warning One click is then enough
Whoever sits at an unlocked computer can connect an app of their own with one click, and keep its access. Set `maxSessionAgeMs`, and think twice when you also accept [command line tools](./authz-cli).
:::

## One browser, one sign-in at a time {#same-browser}

`GET /auth/authorize` sets the cookie `aooth_authz`. The user can agree only in the browser that has it. So nobody can start a sign-in for their own app, and send the link `/login?authz=…` to a victim who then agrees.

What follows from it:

- **Your login page and `/auth/authorize` need the same origin.** Otherwise each sign-in ends with "This authorization could not be verified for your browser. Please start again."
- **The second sign-in in one browser ends the first.** If two tools ask at the same time, the user starts the first one again.
- **A proxy that filters cookies** has to let `aooth_authz` pass, or `__Host-aooth_authz` with [`hostCookies`](./cookies#host-cookies).
- **A store of your own** for the sign-ins under way must keep the field `binding`.

## Next steps

- [Replace a Form](./forms)
- [Stores and Refresh Tokens](./authz-tokens)
- [Limit What a Connector May Do](./authz-connector-access)
