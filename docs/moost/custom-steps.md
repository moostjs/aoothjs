---
description: Ask a question of your own during a sign-in, an invite or a sign-up - the ready places for it, how a step repeats its form, how it checks a secret, and the rules that are easy to miss.
---

# Add Steps of Your Own

The sign-in should ask new people for the name on their badge. That is a step: a method that shows a form, and goes on when the answer is good. `AuthWorkflow` has two empty steps for this, and you override one.

The name goes into `displayName`, a [column of your own](/guide/atscript-db). The form is a model, as in [Replace a Form](./forms), which also has the plugins for it:

```atscript
// src/forms.as
@meta.label 'Your badge'
@ui.form.submit.text 'Continue'
export interface BadgeForm {
    @meta.label 'Name on your badge'
    @meta.required
    @expect.maxLength 40
    displayName: string
}
```

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { useAtscriptWf } from "@atscript/moost-wf";
import { Controller, Inherit } from "moost";
import { BadgeForm } from "./forms.as";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  override async extraStep(ctx: AuthWfCtx) {
    const user = (await this.users.getUser(ctx.subject!)) as User;
    if (user.displayName) return; // nothing to ask, the flow goes on
    const form = useAtscriptWf(BadgeForm);
    const { displayName } = form.resolveInput();
    if (/[<>]/.test(displayName)) {
      throw form.requireInput({ errors: { displayName: "Please use letters only" } });
    }
    await this.users.update(user.id, { displayName } as Partial<User>);
  }
}
```

`resolveInput()` shows the form when there is no answer yet, or a wrong one, and [returns the checked answer](https://ui.atscript.dev/workflows/form-input#ask-for-a-form) otherwise. **The method runs from its first line each time**, so what stands above `resolveInput()` runs again with every answer. Do not send a mail there.

## The two places {#places}

| Method            | Runs                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `extraStep`       | at a sign-in, **only until the first one is finished**; and in an accepted invite, after the password and the second factor |
| `signupExtraStep` | in a sign-up, when the account is active, before the session                                                                |

- **Not every way in passes here.** A sign-up, and a [password reset that signs in](./recovery#end), end with a session without `extraStep`, and count as the first sign-in. If nobody may get in without the answer, see [below](#secret).
- In an invite the account is not accepted yet when `extraStep` runs. If the person stops here and gets a new link, what you have written [stays in the row](./invite-resend#kept).
- For data that you can ask for **before** the account exists, extend the [invite form](./forms#add-a-field).
- For work without a question use the [methods after a flow](./flow-hooks).

For a question in another place, or at every sign-in, write [a flow of your own](./trigger#own-flow), and send the user there after the sign-in.

## A wrong answer, or the end {#errors}

A step can end a request in two ways. Ask yourself: can the user repair it on this form?

|           | Yes                                                                            | No                                              |
| --------- | ------------------------------------------------------------------------------ | ----------------------------------------------- |
| Write     | `throw form.requireInput({ errors })`, or `{ formMessage }` for the whole form | `throw new HttpError(403, "…")`                 |
| The user  | sees the form again, with the text                                             | sees an error, and starts again                 |
| The token | still works                                                                    | is used up                                      |
| Examples  | a wrong code, a name that is taken, a missing box                              | the account was closed, the shop does not exist |

## A step that checks a secret {#secret}

Say the shop hands out a code on paper, and the first sign-in asks for it. `paperCodes` is your own table. `use()` compares the code and marks it as used, in one query:

```ts
import { RateLimiter } from "@aooth/auth";
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { useAtscriptWf } from "@atscript/moost-wf";
import { HttpError } from "@moostjs/event-http";
import { renewStateToken } from "@moostjs/event-wf";
import { Controller, Inherit } from "moost";
import { PaperCodeForm } from "./forms.as";
import { paperCodes } from "./paper-codes";

const limiter = new RateLimiter(); // with several instances: one store in Redis

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  override async extraStep(ctx: AuthWfCtx) {
    const userId = ctx.subject!;
    if (await paperCodes.isUsed(userId)) return;
    const form = useAtscriptWf(PaperCodeForm);
    const { code } = form.resolveInput();
    const attempt = await limiter.check("paper-code", userId, ["10/1h"]);
    if (!attempt.allowed) throw form.requireInput({ formMessage: "Too many attempts" });
    if (!(await paperCodes.use(userId, code))) {
      throw form.requireInput({ errors: { code: "This code is wrong" } });
    }
    renewStateToken();
  }

  protected override async afterLogin(ctx: AuthWfCtx) {
    if (await paperCodes.isUsed(ctx.subject!)) return;
    throw new HttpError(403, "Please sign in again, and enter your paper code");
  }
}
```

Four rules:

1. **Count the attempts per user, outside of `ctx`.** A counter in `ctx` starts at zero in the next run.
2. **Answer a wrong secret with `requireInput()`, never with an `HttpError`.** In [one transaction](./trigger-hooks#transaction) an error takes back everything the request has written, also your count.
3. **Call [`renewStateToken()`](https://moost.org/wf/state#give-out-a-new-token) after the right one.** Somebody may have started the run, and sent the page to the person who knows the code. With a new token only the browser of that person goes on.
4. **Refuse in `afterLogin()` who has not answered.** A sign-up and a password reset can end with a session without this step. After the refusal the next sign-in asks for the code. Accounts that have signed in before you add the step are never asked: mark them as done first, or this refuses them for ever.

## Permission of a step {#permission}

A step has the same checks as a route. `extraStep` and `signupExtraStep` are open, because nobody is signed in yet, and an override stays open. Every step that **you add** needs its own mark: `@Public()`, or the same `@ArbacResource()` and `@ArbacAction()` as the route that starts the flow. Without one, the flow stops there with a `403`, in the middle.

## Easy to miss {#rules}

- **`ctx` is stored as JSON.** A `Date` comes back as a text, a `Map` is empty. Keep texts, numbers, booleans, lists and plain objects in it, and use `delete ctx.x` to remove something.
- **A step accepts only the answer to its own form.** Do not show the form of the next step from the one before.
- **Names of steps are global in the app.** Give yours a prefix, such as `shop/badge`. Do not begin the name of a method with `resolve`, `prepare` or `after`: the base class uses these.
- **Do not call a step yourself**, also not in a test. [Send requests](./flow-policies#test).
- **Your class exists once for all requests.** Never keep something about a user in a property. A class whose constructor reads the request needs [`@Injectable("FOR_EVENT")`](https://moost.org/moost/di/scopes).
- **If you build a sign-in of your own from the bundled steps**, put `record-login` before the session. Without it a right password does not reset the count of wrong ones, and each sign-in is the first one.

## Next steps

- [Trigger Routes](./trigger#own-flow): a complete flow of your own
- [The Token of a Run](./flow-tokens)
- [Workflows](https://moost.org/wf/) in the Moost docs: steps, conditions, loops
