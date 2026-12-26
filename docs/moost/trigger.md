---
description: Decide which flows a route starts and continues - the four lists of @WfTrigger, a separate route for issuing invites, a complete flow of your own, and its rate limit.
---

# Trigger Routes

A flow has no address of its own. A route with `@WfTrigger` starts and continues it, and says which flows it accepts. `POST /auth/trigger` is such a route, and it is public. This page shows how to change it, and how to add one for a flow of your own.

## Issue invites on a route of their own {#invites}

Everybody can reach `/auth/trigger`, and may start four flows there: sign-in, recovery, sign-up and [invite](./invites). The invite checks the permission itself. If you want the check at the route already, give the staff another route:

```ts
// src/auth.controller.ts
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { AuthController, RateLimit, WfTrigger } from "@aooth/auth-moost";
import { Post } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller("auth")
export class ShopAuthController extends AuthController {
  // everybody: an invite can be accepted here, but not started
  @WfTrigger({
    allow: ["auth/login/flow", "auth/recovery/flow", "auth/signup/flow"],
    resumeOnly: ["auth/invite/start"],
  })
  override triggerWf() {}

  // staff
  @Post("invite")
  @ArbacResource("auth.invite")
  @ArbacAction("start")
  @RateLimit("30/5m", { key: "user" })
  @WfTrigger({ allow: ["auth/invite/start"] })
  invite() {}
}
```

Register it [in place of `AuthController`](./extend-routes). The form of the person who invites is sent to `/auth/invite` now, the link of the invited person still to `/auth/trigger`.

With `@ArbacAction("start")` one grant opens the route and the steps behind it. With another action the role needs both.

A form of the staff that somebody sends to `/auth/trigger` is accepted there too. The steps check the permission, but the limit of your route does not count then. [`beforeResume`](./trigger-hooks#only-links) closes this way.

## The four lists {#lists}

| List         | Start | Continue |
| ------------ | ----- | -------- |
| `allow`      | yes   | yes      |
| `resumeOnly` | no    | yes      |
| `startOnly`  | yes   | no       |
| `block`      | no    | no       |

::: danger Always give `allow`
Without it the route starts and continues **every** flow of the app, except those that another list forbids. `@WfTrigger({ resumeOnly: ["auth/invite/start"] })` looks strict, and starts all the others. If nothing else may run, write `allow: []`.
:::

- `resumeOnly` and `startOnly` add to `allow`, and they are stricter: a flow in `allow` and `resumeOnly` cannot be started. `block` wins over everything.
- Write the id under which the flow is registered. An id with a prefix or a parameter needs the prefix and the pattern: `orders/export/:format`. An entry that is no flow admits nothing, and the log names it.
- `startOnly` is for a flow whose first step sends a link that is opened on another route. The invite is not one of them: whoever invites sends a form first.
- A token of another flow is refused, and stays valid on its own route. So nobody carries a run from a protected route to a public one.

The decorator takes two more things: the [hooks](./trigger-hooks), and `token`, which says where the token is read. By default that is `wfs` in the body, then in the query, then in a cookie. With [`hostCookies`](./cookies#host-cookies) a plain cookie is not read.

The lists know nothing about the user. That is the job of [`@ArbacResource`](./arbac-authorize), or of [`beforeResume`](./trigger-hooks#before-resume).

| The request                                                 | Answer                                  |
| ----------------------------------------------------------- | --------------------------------------- |
| starts a flow that is not allowed, or an unknown one        | `403 AOOTH_WORKFLOW_NOT_ALLOWED`        |
| continues one that is not allowed                           | `403 AOOTH_WORKFLOW_RESUME_NOT_ALLOWED` |
| starts an unknown one on a route without `allow`            | `404 WF_NOT_FOUND`                      |
| continues with a token that is used up, too old or no token | `410 WF_EXPIRED`                        |

## A flow of your own {#own-flow}

This one gives money back for an order. It asks for the amount, and only people with the permission can use it:

```atscript
// src/refund.as
@meta.label 'Refund'
@ui.form.submit.text 'Pay back'
export interface RefundForm {
    @meta.label 'Order'
    orderId: number

    @meta.label 'Amount'
    @expect.min 1
    amount: number
}
```

```ts
// src/refunds.ts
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
    // runs at the start and each time the run goes on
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
    await payBack(refund.orderId!, refund.amount!);
    finishWf({ message: { level: "success", text: "The money is on its way" } });
  }
}
```

Register the class in `registerControllers()`. The page starts it with `POST /refunds` and `{ "wfid": "shop/refund" }`. `finishWf()` makes the last answer: `data`, a `message`, and where to go `next`, as described in [Finish Screens](https://ui.atscript.dev/workflows/finish-screens).

::: danger The same request can come twice
A run starts with its state in the token, on the side of the client. Whoever sends such a token again runs the step again, here with a second payment. Let `payBack()`, your own function, check the order and the amount, and remember which order was refunded. A step can also move the run to your [table](./flow-setup#state) with [`swapStrategy("store")`](https://moost.org/wf/state#use-both) from `@moostjs/event-wf`: from the next form on, each token works once.
:::

A flow for people who are **not** signed in needs `@Public()` on the class. Put it on `/auth/trigger`, as in [Change the Bundled Routes](./extend-routes), and do not trust anything in it that was not checked by a step.

How to write [conditions and loops](https://moost.org/wf/schemas), and how to [send a link](https://moost.org/wf/email-links), is in the Moost docs.

## A link that you make yourself {#mint}

A script that sets up the first account, or an administrator who helps somebody, needs a link and has no form to start from. `mint()` starts the flow on the server and returns the token at its first form:

```ts
// src/setup-link.ts
import { WfTriggerProvider } from "@aooth/auth-moost";
import { Injectable } from "moost";

@Injectable()
export class SetupLinks {
  constructor(private trigger: WfTriggerProvider) {}

  async create(shop: string) {
    const { token } = await this.trigger.mint({
      wfid: "shop/setup",
      context: { shop }, // the state that the flow starts with
      ttl: 24 * 60 * 60_000, // the link ends after a day
    });
    if (!token) throw new Error("The flow ended without a form");
    return `https://shop.example/setup?wfs=${token}`;
  }
}
```

The page of the link sends `{ "wfs": "<the token>" }` to a trigger route, as with every other flow.

- **Write the flow into `resumeOnly` of that route,** never into `allow`. The lists do not count for `mint()`, so nobody else can start the flow and choose the state.
- With a [table](./flow-setup#state) the link works once. Without `storeStrategy()` the state is in the token, and the link works again and again until it ends.
- Nothing is sent. Deliver the link yourself, and do not write it into a log.
- `expiresAt` in the result is the end of the link in milliseconds. Without `ttl` the `defaultTtl` of your table counts.

For invites and forgotten passwords you need none of this: the bundled flows make [their links](./magic-link-flow) themselves.

## Limit it {#rate-limit}

`/auth/trigger`, `/auth/change-password` and `/auth/add-mfa` have [a limit](./rate-limit-bundled) already, also when you override them. A new route has none until you write [`@RateLimit`](./rate-limit). Never leave it out where a step sends mail or checks a secret.

## Next steps

- [Hooks of a Trigger Route](./trigger-hooks): one transaction, refuse a single run
- [The Token of a Run](./flow-tokens)
- [Add Steps of Your Own](./custom-steps)
