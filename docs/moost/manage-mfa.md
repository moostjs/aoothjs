---
description: Let signed-in users add, change and remove their second factors - the route, the permission, the proof that is asked first, the cancel button, and factors that must stay.
---

# Let Users Manage MFA

The flow "Manage MFA" is the page in a profile where users add, change or remove their second factors, [passkeys](./passkeys) too, and make new [recovery codes](./recovery-codes). It is ready. Allow it in the roles:

```ts
import { defineRole } from "@aooth/arbac";

const staff = defineRole().id("staff").allow("auth.add-mfa", "*").build();
```

The page starts it with the session of the user, on its own route:

```http
POST /auth/add-mfa
{ "wfid": "auth/add-mfa/flow" }
```

The rest is like [every other flow](./workflows#over-http): forms, answers, the newest `wfs`.

- Which kinds can be added is the list in [`resolveMfaPolicy()`](./mfa-policy).
- The flow only ever changes the account of the session. No field names a user. If somebody else signs in meanwhile in the same browser, the run answers `403`.
- It needs a real session. A [personal access token](/auth/api-tokens) or the token of another app gets `403 AOOTH_SESSION_REQUIRED`.

::: warning Without permissions in the app
If you do not use `@aooth/arbac-moost`, every signed-in user can use the route. To switch it off, leave out the grant, or [close the route](./extend-routes#no-route).
:::

## Proof first {#proof-first}

A session can be borrowed: a laptop left open is enough. So the flow asks who is there before it changes anything:

| The account has                | It asks for                                                |
| ------------------------------ | ---------------------------------------------------------- |
| a factor that you accept       | that factor. A trusted device does not replace it          |
| no such factor, but a password | the password. A wrong one counts for the [lock](./lockout) |
| no factor and no password      | a code to the confirmed email address                      |
| none of these                  | nothing: it ends with "Please sign in again."              |

Before a code goes out by email or SMS, the user confirms a form: "To continue, we will send a verification code to a***a@shop.example". So nobody gets a message only because they opened the page. If you want the code at once, return `false` from `resolveStepUpConfirmBeforeSend()`.

After the proof the user picks what to do: add, change or remove. Without a factor they go straight to the setup. A [recovery code](./recovery-codes) is a proof, too: that is how a lost factor is replaced. A changed factor replaces the old one only when its first code is right. Until then, and after a cancel, the old one works. The factor that the sign-in asks for first stays the same.

An account can have several [passkeys](./passkeys#manage). Each is added and removed on its own, and none is changed. After a passkey was removed, the other sessions of the user end.

## Open it at one item {#operation}

Your profile page may list the factors itself. Then name in the start what the user has picked, and the flow leaves out its menu:

```http
POST /auth/add-mfa
{ "wfid": "auth/add-mfa/flow", "input": { "formData": { "operation": "remove:passkey:4f1c…" } } }
```

With the components it is the start data of the form:

```vue
<AsWfForm
  name="auth/add-mfa/flow"
  path="/auth/add-mfa"
  :input="{ operation: `remove:passkey:${passkey.id}` }"
/>
```

| `operation`           | The user goes to                                                        |
| --------------------- | ----------------------------------------------------------------------- |
| `add:<kind>`          | the setup of an `email`, `sms`, `totp` or `passkey`                     |
| `replace:<kind>`      | the setup of a new one in its place. Not for a passkey                  |
| `remove:<kind>`       | the question whether to remove it                                       |
| `remove:passkey:<id>` | the same for one passkey, with the `id` from `users.listPasskeys()`     |
| `recovery-codes`      | a new list of [recovery codes](./recovery-codes), if you turned them on |

The proof still comes first, and nothing is removed without a click of the user. If the operation is not possible, the menu opens as usual, for example when the passkey is already gone.

- To forbid something, use [`resolveMfaPolicy()`](./mfa-policy) and [`resolveLockedMfaTransports()`](#locked). A menu form of your own that offers less is not enough, because this start skips it.
- If your route keeps the [token in a cookie](./trigger), an open run goes on and the new `operation` is not read. [Cancel](#cancel) the open one first.

## The end {#result}

The user keeps the session. `data` in the last answer tells what happened:

| `data`                                                 | Meaning                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| `{ "added": true, "method": "totp" }`                  | also `changed` and `removed`                                |
| `{ "recoveryCodes": true }`                            | the user has new [recovery codes](./recovery-codes)         |
| `{ "added": false, "reason": "cancelled" }`            | the user gave up                                            |
| `{ "added": false, "reason": "no-methods-available" }` | your list of methods is empty                               |
| `{ "added": false, "reason": "last-required-factor" }` | the last factor must stay, because the mode is `"required"` |
| `{ "added": false, "reason": "method-locked" }`        | [you do not allow](#locked) to remove it                    |
| `{ "added": false, "reason": "sign-in-again" }`        | no proof was possible                                       |

## The cancel button {#cancel}

The forms of this flow have no cancel button, because your dialog probably has one. Let it send the action, so that the run is closed and its row in the table goes:

```http
POST /auth/add-mfa
{ "wfs": "…", "input": { "action": "cancel" } }
```

With the components it is `form.action("cancel")`. `form.supportsAction("cancel")` tells you whether to show the button: the form for the code of the first proof does not have it. See [Render the Forms](./spa-components).

## Factors that must stay {#locked}

If the phone number or email address is also a [login name](/guide/atscript-db#email-and-phone), a change here would leave the login name behind. Take the choice away:

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow, type MfaTransport } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async resolveLockedMfaTransports(ctx: AuthWfCtx) {
    const user = (await this.users.getUser(ctx.subject!)) as User;
    const email = user.mfa.methods.find((m) => m.name === "email" && m.confirmed);
    const locked: MfaTransport[] = [];
    if (email && email.value === user.email) locked.push("email");
    return locked;
  }
}
```

The last factor can be changed but not removed when the mode is `"required"`. Return `"passkey"` in the list, and no passkey can be removed.

## Tell the user about a change {#notice}

Only [a new passkey](./passkeys#manage), a used [recovery code](./recovery-codes#sign-in) and [a new list](./recovery-codes#list) of them send a message on their own. For the other changes send one in `afterMfaChanged()`, to the address in your table. The confirmed address may be the new one, that is the one of a thief:

```ts
protected override async afterMfaChanged(ctx: AuthWfCtx) {
  const user = (await this.users.getUser(ctx.subject!)) as User;
  if (!user.email) return;
  await this.deliver({
    kind: "security-alert",
    channel: "email",
    recipient: user.email,
    reason: "mfa-changed",
    loginAt: Date.now(),
  });
}
```

The change is done when this runs. If it throws, the user sees an error, and the factor is changed all the same.

## Next steps

- [Two-Factor Sign-In](./mfa-policy)
- [Change Password](./change-password): the other flow of a profile page
- [Protect Routes](./arbac-authorize): the grants for the bundled routes
