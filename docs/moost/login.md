---
description: What happens between the login form and the session - the order of the forms, the buttons on the first one, expired passwords, session limits, where the user goes next, and how to refuse a sign-in.
---

# Sign-In

The sign-in asks for name and password, then for everything that is still missing, and ends with a session. Which forms a user sees depends on the account and on your rules. This class adds two rules: at most three sessions, and a button for sign-up:

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveSessionPolicy() {
    return { concurrencyLimit: { max: 3, onLimit: "kickPrompt" as const } };
  }

  protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
    return { ...(await super.resolveAlternateCredentials(ctx)), signup: true };
  }
}
```

## The order of the forms {#order}

|     | Form                                                                                                 | Shown when                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 1   | name and password, or a [passkey](./passkeys), a [link](./magic-link-flow), or a [provider](./oauth) | always                                                                                        |
| 2   | the second factor                                                                                    | the account has one, and this is no [trusted device](./devices) and no sign-in with a passkey |
| 3   | a new password                                                                                       | the password [has expired or was never chosen](#new-password)                                 |
| 4   | email address or phone number, and a code                                                            | you [require a confirmed one](#confirmed-address)                                             |
| 5   | set up a second factor, and keep its [recovery codes](./recovery-codes)                              | the account has none, and [your rule](./mfa-policy) offers or requires it                     |
| 6   | terms                                                                                                | [some are open](./consents)                                                                   |
| 7   | "Sign in faster next time", with a passkey                                                           | [you offer it](./passkeys#offer)                                                              |
| 8   | that few recovery codes are left                                                                     | the user signed in with [one](./recovery-codes#sign-in)                                       |
| 9   | "Session limit reached"                                                                              | there are [too many sessions](#session-limit)                                                 |
| 10  | "Authorize access"                                                                                   | the sign-in was started by [another app](./authorization-server)                              |

Whoever has a second factor shows it before anything of the account changes. For that reason a trusted device does not skip it when step 3 or 4 follows.

With the defaults, step 5 appears at every sign-in of a user without a factor. That is the first thing to [decide](./mfa-policy).

## Buttons on the first form {#buttons}

`resolveAlternateCredentials()` says what else the login form offers:

| Field            | Default         |                                                                                                        |
| ---------------- | --------------- | ------------------------------------------------------------------------------------------------------ |
| `forgotPassword` | `true`          | ends the run and sends the browser to `recoveryUrl`, with the typed name                               |
| `recoveryUrl`    | `"/recover"`    | your page for the [recovery](./recovery)                                                               |
| `signup`         | `false`         | sends the browser to `signupUrl`. Sign-up itself has [its own switch](./signup)                        |
| `signupUrl`      | `"/signup"`     |                                                                                                        |
| `magicLink`      | `false`         | [a link by mail](./magic-link-flow) instead of the password                                            |
| `passkey`        | with the option | [a passkey](./passkeys#button) instead of name and password. It is there once passkeys are switched on |
| `ssoProviders`   | `[]`            | [Google, GitHub or Apple](./oauth)                                                                     |

## Ask for a new password {#new-password}

The form appears in two cases. After it, all other sessions of the user are ended.

- **The password is too old.** That is off until you set a limit: `new UserService(store, { password: { maxAgeMs: 90 * 24 * 60 * 60_000 } })`.
- **The user never chose one.** The account was made without a password, and the user came in by a link. (Somebody who signs in with a provider or a passkey is not asked: they need no password.) You can also ask for it after you gave somebody a first password:

```ts
const user = await users.createUser("ben", "first password", { region: "North", roles: [] });
await users.update(user.id, { password: { ...user.password, isInitial: true } });
await users.activateAccount(user.id);
```

`resolveGuards()` turns the two checks off: `passwordExpiry` and `passwordInitial`.

## Require an email address or a phone number {#confirmed-address}

```ts
protected override resolveEnrollment() {
  return { ensureEmail: true, ensurePhone: false };
}
```

A user without a confirmed address types one, and proves it with a code. It becomes the address for security notices, and also a second factor. Unless the [mode](./mfa-policy) is `"disabled"`, a second code goes there right away, and one at every later sign-in. If the factor is what you want, use the mode `"required"` instead: that takes one code.

## Limit the sessions {#session-limit}

| `onLimit`      | At one session too many                       | What counts                                                                   |
| -------------- | --------------------------------------------- | ----------------------------------------------------------------------------- |
| `"kickPrompt"` | the user is asked, and all other sessions end | every session that can still be used                                          |
| `"reject"`     | the sign-in waits until another one has ended | only sessions with a live access token, so that a lost phone locks nobody out |

Personal access tokens and the tokens of other apps do not count, and stay. The limit needs sessions in a store that [can list them](/auth/stores). Use this one or the limit [of the session service](/auth/session-limit), not both.

## Where the user goes next {#next-page}

By default the answer says that the user is signed in, and the client decides where to go. The server can decide too: return a path from `resolveRedirect()`. If the target comes from the request, check it. Else a link to your own login page can end on the page of an attacker:

```ts
import { type AuthWfCtx, AuthWorkflow, isSafeRelativeRedirect } from "@aooth/auth-moost";
import { useUrlParams } from "@wooksjs/event-http";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveRedirect(ctx: AuthWfCtx) {
    const next = useUrlParams().params().get("next") ?? undefined;
    return isSafeRelativeRedirect(next) ? next : super.resolveRedirect(ctx);
  }
}
```

`isSafeRelativeRedirect()` accepts only a path on your own site. It refuses `//evil.example`, `/\evil.example` and `https://…`. The client adds [`?next=/orders`](https://wooks.moost.org/webapp/composables/request#query-parameters) to every request to `/auth/trigger`, because the last one counts. `@wooksjs/event-http` comes with `@moostjs/event-http`; with pnpm, [add it](/guide/installation#pnpm) to your project.

::: warning Only with cookies
A redirect takes the place of `data`. If your app has no cookies, the tokens are in `data`, and the client loses them.
:::

This method belongs to the sign-in. The other flows have targets of their own: [recovery](./recovery), [invites](./invite-accept).

## Refuse a sign-in {#refuse}

For a rule of your own, throw in `afterLogin()`. It runs for each kind of sign-in, after all forms and before the session exists:

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async afterLogin(ctx: AuthWfCtx) {
    const user = (await this.users.getUser(ctx.subject!)) as User;
    if (user.region === "Closed") throw new HttpError(403, "This shop is closed");
  }
}
```

The run is over, there is no session, and the sign-in is not recorded. To close an account for good, [deactivate it](/user/service).

## When the account changes meanwhile {#interrupted}

A run can wait for minutes at a form. Before it goes on, and again at the end, the server checks the account:

| What happened                                  | The answer                                                     |
| ---------------------------------------------- | -------------------------------------------------------------- |
| The password was changed somewhere else        | `410` or an error at the end, `PASSWORD_CHANGED_SIGN_IN_AGAIN` |
| The account was deactivated or locked          | `410 SIGN_IN_AGAIN`, or an error at the end                    |
| The user got a second factor in another window | `410 SIGN_IN_AGAIN`                                            |
| The token is used up or too old                | `410 WF_EXPIRED`                                               |

In all four cases start again with the login form. A password that somebody set in another place is never overwritten.

## Next steps

- [Two-Factor Sign-In](./mfa-policy)
- [Failed Sign-Ins and Locks](./lockout)
- [Run Code After Sign-In or Signup](./flow-hooks)
