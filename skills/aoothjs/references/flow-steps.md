# Own steps, trigger routes and hooks

For [the sign-in flows](workflows.md). Only a policy or a form to change? Then you need none of this: see the methods in [workflows.md](workflows.md#policies) and [forms.md](forms.md).

## A step of your own

Two empty steps are ready to override: `extraStep(ctx)` (at a sign-in **until the first one is finished**, and in an accepted invite after the password and the factor), and `signupExtraStep(ctx)` (sign-up, account active, before the session).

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
    const { displayName } = form.resolveInput(); // shows the form until there is a valid answer
    if (/[<>]/.test(displayName)) {
      throw form.requireInput({ errors: { displayName: "Please use letters only" } });
    }
    await this.users.update(user.id, { displayName } as Partial<User>);
  }
}
```

- **The method runs from its first line with every answer.** Send nothing above `resolveInput()`.
- **Not every way in passes `extraStep`:** a sign-up and a password reset that signs in end without it, and count as the first sign-in. If nobody may get in without the answer, also refuse in `afterLogin()`. Accounts that have signed in before you add the step are never asked: mark them as done first, or that refuses them for ever.
- The user can repair it → `throw form.requireInput({ errors })` or `{ formMessage }`: the token stays valid. They cannot → `throw new HttpError(403, "…")`: the run is over.
- A form needs the plugins of [forms.md](forms.md#set-up).

### A step that checks a secret

1. Count the attempts per user in a `RateLimiter`, not in `ctx`: a new run starts `ctx` at zero.
2. Answer a wrong secret with `requireInput()`, never with an `HttpError`: in one transaction an error takes back your count.
3. Call `renewStateToken()` (`@moostjs/event-wf`) after the right one. Else somebody who started the run and sent the page to the owner of the secret can go on with the old token.
4. Refuse in `afterLogin()` who has not answered.

```ts
import { RateLimiter } from "@aooth/auth";
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { useAtscriptWf } from "@atscript/moost-wf";
import { HttpError } from "@moostjs/event-http";
import { renewStateToken } from "@moostjs/event-wf";
import { Controller, Inherit } from "moost";
import { PaperCodeForm } from "./forms.as";
import { paperCodes } from "./paper-codes"; // your table; use() checks and marks in one query

const limiter = new RateLimiter(); // several instances: a store in Redis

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

A step that sends a code by email or SMS: `claimCodeSend(address, userId)` → `mintPin(ctx, binding)` → `deliver()`; `withholdPin(ctx)` when `claimCodeSend` says `false`; `verifyPin(ctx, code, binding, address)` returns `null` for the right code, else the errors for the form.

### Easy to miss

- **`ctx` is stored as JSON.** A `Date` comes back as text, a `Map` empty. No functions and no `undefined` inside lists: the state table refuses them. Remove a field with `delete ctx.x`.
- A step accepts only the answer to its own form. Do not show the form of the next step.
- Names of steps are global: use a prefix, `shop/badge`. Do not begin a method name with `resolve`, `prepare` or `after`.
- Do not call a step yourself, also not in a test: send requests.
- **A new step needs a permission mark:** `@Public()`, or the same `@ArbacResource()` and `@ArbacAction()` as the route that starts the flow. Else the flow stops there with a `403`. `extraStep` and `signupExtraStep` are open already.
- A sign-in of your own made of bundled steps needs `record-login` before the session, or a right password does not reset the count of wrong ones.

## Trigger routes

A route with `@WfTrigger` starts and continues flows. `POST /auth/trigger` is public.

| List           | Start                                | Continue |
| -------------- | ------------------------------------ | -------- |
| `allow`        | yes                                  | yes      |
| `resumeOnly`   | no, also when the flow is in `allow` | yes      |
| `startOnly`    | yes                                  | no       |
| `block` (wins) | no                                   | no       |

**Always give `allow`.** Without it the route runs every flow of the app that no other list forbids. `allow: []` for none. Refused: `403 AOOTH_WORKFLOW_NOT_ALLOWED` (start), `403 AOOTH_WORKFLOW_RESUME_NOT_ALLOWED` (continue; the token stays valid on its own route). Ids are the registered ones: with the prefix, and with the pattern of a parameter (`orders/export/:format`).

Invites on a route for the staff:

```ts
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { AuthController, RateLimit, WfTrigger, type WfTriggerHooks } from "@aooth/auth-moost";
import { HttpError, Post } from "@moostjs/event-http";
import { normalizeWfId } from "@moostjs/event-wf";
import { Controller, Inherit } from "moost";

// "store": an invite link. "encapsulated": the open form of the person who invites
const linksOnly: WfTriggerHooks["beforeResume"] = (state, { strategy }) => {
  if (normalizeWfId(state.schemaId) === "auth/invite/start" && strategy !== "store") {
    throw new HttpError(403, "Please open the link from your mail");
  }
};

@Inherit()
@Controller("auth")
export class ShopAuthController extends AuthController {
  @WfTrigger({
    allow: ["auth/login/flow", "auth/recovery/flow", "auth/signup/flow"],
    resumeOnly: ["auth/invite/start"],
    beforeResume: linksOnly, // without it the form of the staff is accepted here too
  })
  override triggerWf() {}

  @Post("invite")
  @ArbacResource("auth.invite")
  @ArbacAction("start")
  @RateLimit("30/5m", { key: "user" })
  @WfTrigger({ allow: ["auth/invite/start"] })
  invite() {}
}
```

Register it in place of `AuthController` ([moost.md](moost.md)). The three bundled routes keep their rate limit when you override them; a new route has none until you write `@RateLimit`. Never leave it out where a step sends mail or checks a secret.

### A link made on the server

`WfTriggerProvider.mint()` starts a flow without a request, up to its first form (setup links, links of a script or an administrator). Nothing is sent:

```ts
const { token, expiresAt } = await trigger.mint({
  wfid: "shop/setup",
  context: { shop },
  ttl: 24 * 60 * 60_000,
}); // token: undefined when the flow ended without a form
const url = `https://shop.example/setup?wfs=${token}`;
```

Inject `WfTriggerProvider` for it. The lists do not apply to `mint()`: put the flow into `resumeOnly` of its route, never into `allow`. With `storeStrategy()` in a table the link works once, without it again and again until it ends.

### A flow of your own

```ts
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { RateLimit, useAuth, WfTrigger } from "@aooth/auth-moost";
import { finishWf, useAtscriptWf } from "@atscript/moost-wf";
import { HttpError, Post } from "@moostjs/event-http";
import { Step, Workflow, WorkflowParam, WorkflowSchema } from "@moostjs/event-wf";
import { Controller } from "moost";
import { payBack } from "./payments";
import { RefundForm } from "./refund.as";

type Refund = { userId?: string; orderId?: number; amount?: number };

@Controller()
@ArbacResource("refunds")
@ArbacAction("create") // for the route, the flow and every step
export class Refunds {
  @Post("refunds")
  @RateLimit("60/5m", { key: "user" })
  @WfTrigger({ allow: ["shop/refund"] })
  route() {}

  @Workflow("shop/refund")
  @WorkflowSchema<Refund>(["shop/refund/ask", "shop/refund/pay"])
  flow(@WorkflowParam("context") refund: Refund) {
    // runs at the start and each time the run goes on: tie it to the user
    const me = useAuth().getUserId();
    refund.userId ??= me;
    if (refund.userId !== me) throw new HttpError(403, "This is not your refund");
  }

  @Step("shop/refund/ask")
  ask(@WorkflowParam("context") refund: Refund) {
    Object.assign(refund, useAtscriptWf(RefundForm).resolveInput());
  }

  @Step("shop/refund/pay")
  async pay(@WorkflowParam("context") refund: Refund) {
    await payBack(refund.orderId!, refund.amount!); // must refuse a second time
    finishWf({ message: { level: "success", text: "The money is on its way" } });
  }
}
```

- **The same request can come twice.** Until a step calls `swapStrategy("store")` (`@moostjs/event-wf`) the client holds the state and can send it again. Make the work repeatable.
- **`finishWf()` only sets the answer.** Later steps still run, and can replace it. To stop early, set a flag in the context and put `{ break: (ctx) => !!ctx.done }` after the step in the schema.
- For people who are not signed in: `@Public()` on the class.
- Schemas, conditions and loops: https://moost.org/wf/

## Hooks

For one route in `@WfTrigger({ … })`, or for all in `triggerHooks()` of your `Trigger`. A hook of the route replaces the one of the same name.

| Hook                                | For                                                                                                                                                                                                  |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `around(run)`                       | one transaction for all that a request writes                                                                                                                                                        |
| `beforeResume(state, { strategy })` | refuse this run. Throw: the token stays valid. Also runs for sign-ins, so look at `state.schemaId` first. `strategy` is `"encapsulated"`, `"store"` or `"magic-link"`                                |
| `beforePersist`                     | refuse a state, for example one that is too big                                                                                                                                                      |
| `renderEnvelope(body, info)`        | change an answer: return a new object. `info.phase` is `"paused"` or `"finished"`. Not for errors                                                                                                    |
| `restoreOnError(error)`             | the same token works again after a technical error. Not `async`; needs a run in the table; at most `maxRestores: 3`. **Never `true`** where a secret is checked, and not with steps that pay or send |

```ts
protected override triggerHooks(): WfTriggerHooks {
  return { around: (run) => db.getAdapter(WfState).withTransaction(run) };
}
```

With `around`: users, state and your tables in one database; mails that were sent are not taken back; an `HttpError` for a wrong secret takes back the count of attempts; `run()` may be called again.

Docs: https://aooth.moost.org/moost/custom-steps · https://aooth.moost.org/moost/trigger · https://aooth.moost.org/moost/trigger-hooks
