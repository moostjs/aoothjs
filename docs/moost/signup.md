---
description: Let strangers create an account - turn it on, prove the email address first, fill your own columns safely, let people pick a user name, and limit who may sign up.
---

# Self-Signup

With this flow anybody can create an account: they type an email address, prove it with a code, and set a password. It is off by default. Turn it on, add the button to the login form, and give a new account its columns:

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveSignupPolicy() {
    return { allowSignup: true, collectUsername: false };
  }

  protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
    return { ...(await super.resolveAlternateCredentials(ctx)), signup: true };
  }

  protected override prepareUser() {
    return { region: "North", roles: ["customer"] };
  }
}
```

The code goes through [`deliver()`](./flow-setup#deliver) with the kind `signup-pincode`. Your page for `/signup` starts the flow:

```http
POST /auth/trigger
{ "wfid": "auth/signup/flow" }
```

The account is created after the right code, so an address that nobody proved never gets one. It becomes active with the password. Then the user is signed in. If you [require a second factor](./mfa-policy), they go to the login page instead, and set it up there.

## Your own columns {#prepare-user}

`prepareUser()` returns the columns of the new account. It runs before the account is written, so [required columns](/guide/atscript-db) must come from here. If it throws, there is no account, and the user sees your `HttpError`, or a `500`.

**The same method serves every new account:** a sign-up, an [invite](./invites), and the first sign-in with a [provider](./oauth). Tell them apart by what it gets:

| Field                      | Sign-up            | Invite                                           | Provider                                    |
| -------------------------- | ------------------ | ------------------------------------------------ | ------------------------------------------- |
| `email`                    | yes                | yes                                              | if the provider sends one                   |
| `emailVerified`            | `true`             | not set: the invited person has not answered yet | whether you trust the claim of the provider |
| `username`                 | if they picked one | –                                                | –                                           |
| `roles`                    | `[]`               | the picked roles                                 | `[]`                                        |
| `invitedBy`, `app`, `form` | –                  | [data of the invite](./invites#prepare-user)     | –                                           |

::: danger Roles here are for strangers
Everybody can sign up. Give the role with the fewest rights. If a role or a shop follows from the address, check `emailVerified` first, or a provider that does not check addresses lets anybody be `boss@shop.example`.
:::

This one separates the three:

```ts
import { AuthWorkflow } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";

type NewUser = {
  email?: string;
  emailVerified?: boolean;
  invitedBy?: string;
  form?: Record<string, unknown>;
};

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override prepareUser(user: NewUser) {
    // an invite: the region is a field of your own form
    if (user.invitedBy) return { region: user.form?.region, roles: [] };
    const own = user.emailVerified && user.email?.toLowerCase().endsWith("@shop.example");
    if (!own) throw new HttpError(403, "Only for people with an address at shop.example");
    return { region: "North", roles: ["sales"] };
  }
}
```

It also shows how to limit who may sign up. The person has typed the right code by then, so the text tells nothing to a stranger.

## Let people pick a user name {#signup-username}

By default the address is the user name. With `collectUsername: true` the first form asks for a name too.

::: warning Give the address a column first
Your table needs the [`@aooth.user.email` column](/guide/atscript-db#email-and-phone). The address is written there. Without it the account knows only the name: the user can neither sign in nor recover with the address, and signing up again makes a second account.
:::

- A name has at most 256 characters, no spaces and no `@`, and is not a phone number such as `+4915112345`. For other rules override `validateChosenUsername()`: return `"USERNAME_NOT_ALLOWED"` to refuse a name, or call `super`.
- "This username is taken" is an answer that anybody can get, so a stranger can find out user names, but no addresses. If names must stay secret, do not let people pick them.
- If somebody else takes the name while the user looks for the code, one more form asks for another.
- `forms.signup` of your own needs a field `username`.

## Upper and lower case {#lower-case}

::: warning `Ana@Shop.example` and `ana@shop.example` are two accounts
Aooth compares each letter. Somebody whose phone writes the first letter in upper case gets a second account, and later cannot sign in.
:::

With a database, mark the columns in your user model with `@normalize.lowercase`: [Upper and lower case](/user/find-users#lower-case). Then every form, sign-in and search finds one account, and you need nothing more.

With a store of your own, let the form write every address in lower case:

```atscript
// src/forms.as
import { SignupForm } from '@aooth/auth-moost/atscript/models'

export annotate SignupForm as ShopSignup {
    @normalize.lowercase
    email
}
```

```ts
super({ forms: { signup: ShopSignup } }, users, auth, consents);
```

Do the same with `InviteForm` and `EmailIdentifierForm`. On `LoginCredentialsForm` the field is `username`, so your user names must be in lower case too. [Replace a Form](./forms) has their slots, and the plugins.

## Who has an account already {#strangers}

An address that is taken gets the same form for the code, and a code. Only after the right code comes "You already have an account. Please sign in." So a stranger does not learn who has one. An account that you created, invited or deactivated counts as taken too.

Somebody who stops before the password can sign up again with the same address later. The same account goes on, and `prepareUser()` runs again.

## Protect it from robots {#robots}

Each sign-up sends a mail to an address that somebody typed. Install the [rate limit](./rate-limit): `aooth.send` allows 20 in 15 minutes from one IP address, and [one address gets 10 codes an hour](./codes) in any case. Against many computers you need a captcha in front of the route.

## Next steps

- [Run Code After Sign-In or Signup](./flow-hooks): create the workspace of a new user
- [Terms and Consents](./consents): shown on the form for the password
- [Invites](./invites): accounts only for people you know
