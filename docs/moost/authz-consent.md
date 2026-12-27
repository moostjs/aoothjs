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

## Let the user choose what the app may do {#choice}

What a connection may do comes from the [`tokenPolicy`](./authz-connectors#policy), the same for everybody. To ask the user, add fields to the form, and turn the answer into the rights of the token.

The form. Repeat the line with `@wf.context.pass`, [it is not inherited](./forms#add-a-field):

```atscript
// src/forms.as
import { AuthorizeConsentForm } from '@aooth/auth-moost/atscript/models'

@meta.label 'Allow access'
@ui.form.submit.text 'Allow'
@wf.context.pass 'public'
export interface ShopConsent extends AuthorizeConsentForm {
    @ui.form.order 5
    @ui.form.type 'select'
    @ui.form.options 'Read orders', 'read'
    @ui.form.options 'Read and change orders', 'write'
    @meta.label 'This app may'
    access: 'read' | 'write'

    @ui.form.order 6
    @ui.form.type 'multiselect'
    @ui.form.fn.options '(_, _d, ctx) => (ctx.public?.regions || []).map(r => ({ key: r, label: r }))'
    @meta.label 'In these regions'
    regions: string[]
}
```

The method, in your [sign-in class](./flow-setup#deliver). It runs after the click on **Allow**, with a checked form:

```ts
import type { AuthWfCtx, AuthzConsentAnswer, AuthzGrant } from "@aooth/auth-moost";
import type { ShopConsent } from "./forms.as";

protected override async resolveAuthzGrant(
  ctx: AuthWfCtx,
  { input, wf }: AuthzConsentAnswer,
): Promise<AuthzGrant> {
  const { access, regions } = input as unknown as ShopConsent;
  const mine = await this.regionsOf(ctx.subject!);
  if (!regions.length || !regions.every((region) => mine.includes(region))) {
    throw this.throwPublic(ctx, wf, { errors: { regions: "Pick one of your regions" } });
  }
  return {
    payload: { onlyRoles: [access === "write" ? "manager" : "viewer"], onlyRegions: regions },
  };
}
```

| Answer    | Meaning                                                                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payload` | the [own fields](/auth/credentials#keep-your-own-fields) of the token, **in place of** those of the policy. With the fields of the example, [Tokens with Fewer Rights](/arbac/attenuation) limits it |
| `scope`   | the granted scope, if it is not the one that the app asked for. `""` grants none                                                                                                                     |
| nothing   | all stays as the policy says                                                                                                                                                                         |

- **The choice counts for the whole connection,** also for each renewed token. To change it, the user connects the app again.
- **Check the answer on the server,** as above. The list in the form only helps the user: a request can hold any region.
- `throwPublic()` shows the form again with the text at the field. Any other error ends the sign-in, and the user starts again from the app. Nothing is allowed until the method has answered.
- **Name the fields of `payload` one by one,** never `payload: input`. Two names have a meaning of their own there: a field `scope` replaces the granted scope in your checks, and `ttl` sets the lifetime.
- `request`, also in the second argument, says which app asks: `clientId` (a command line tool has none), `scope`, `resource`, `tokenPolicy`.
- With **Deny** the method does not run.

The user has no session on this page, so the form cannot load the list of regions itself. Give it along:

```ts
override async authzConsent(ctx: AuthWfCtx & { regions?: string[] }) {
  ctx.regions = await this.regionsOf(ctx.subject!);
  return super.authzConsent(ctx);
}

protected override populatePublic(ctx: AuthWfCtx & { regions?: string[] }) {
  super.populatePublic(ctx);
  Object.assign(ctx.public!, { regions: ctx.regions ?? [] });
}
```

What stands in `ctx.public` goes to the browser: names for the list, no secrets.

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
