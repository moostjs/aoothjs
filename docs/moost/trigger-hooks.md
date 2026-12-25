---
description: Run a whole request of a flow in one database transaction, refuse a single run before its token is used up, change each answer, and let people try again after a technical error.
---

# Hooks of a Trigger Route

Between the request and the steps of a flow you can put code of your own: a transaction around everything, a check before a link is used, a last look at each answer. You set these hooks for the whole app in your `Trigger` class, or for one route in [`@WfTrigger`](./trigger).

| Hook                             | Runs                                            | For                                             |
| -------------------------------- | ----------------------------------------------- | ----------------------------------------------- |
| [`around`](#transaction)         | around everything that the request does         | a transaction                                   |
| [`beforeResume`](#before-resume) | when a run goes on, before its token is used up | refuse this run                                 |
| `beforePersist`                  | before the state of a waiting run is stored     | refuse a state, for example one that is too big |
| [`renderEnvelope`](#render)      | on each form and each end                       | change the answer                               |
| [`restoreOnError`](#restore)     | when a step fails                               | let the user try again with the same token      |

A hook on a route takes the place of the hook with the same name in the app. The others still run. `undefined` does not switch one off: pass a function that does nothing, or `false` for `restoreOnError`.

## One transaction {#transaction}

If the users, the state of the runs and your own tables are in one database, let each request [succeed or fail as a whole](https://db.atscript.dev/api/transactions):

```ts
// src/trigger.ts
import { type WfTriggerHooks, WfTriggerProvider } from "@aooth/auth-moost";
import { Injectable } from "moost";
import { db } from "./db";
import { WfState } from "./flows.as";

@Injectable()
export class Trigger extends WfTriggerProvider {
  // … secret, store and links as in "Set Up the Flows"

  protected override triggerHooks(): WfTriggerHooks {
    return { around: (run) => db.getAdapter(WfState).withTransaction(run) };
  }
}
```

Say [`afterSignup()`](./flow-hooks#failure) fails in the last request of a sign-up. Without the transaction the account is active, the token is used up, and your method is never called again. With it that request has changed nothing: the account still waits for its password, and the user can press the button once more.

- **The state must be in the same database.** With a [store](./flow-setup#state) somewhere else, or without one, a failed request loses the token, or keeps an old one alive.
- **A mail that was sent is not taken back.** A [queue](/auth/delivery#do-not-wait-for-the-provider) in the same database is.
- **A wrong password or code still counts.** The bundled steps answer it with the form, and that is a success for the transaction. Do the same in [your steps](./custom-steps#secret): an `HttpError` takes back the count, and an attacker can guess for ever.
- `run()` may be [called again](https://db.atscript.dev/api/transactions#retrying), after a deadlock for example. Each call starts from the same request.

## Refuse a run {#before-resume}

`beforeResume` sees the waiting run before anything is used up. Throw, and the client gets your error, while the token stays valid. This route refuses invites to a shop that has closed:

```ts
// src/auth.controller.ts
import {
  AuthController,
  type AuthWfCtx,
  DEFAULT_AUTH_WORKFLOWS,
  WfTrigger,
  type WfTriggerHooks,
} from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { normalizeWfId } from "@moostjs/event-wf";
import { Controller, Inherit } from "moost";
import { shops } from "./shops";

const openShopsOnly: WfTriggerHooks["beforeResume"] = async (state) => {
  if (normalizeWfId(state.schemaId) !== "auth/invite/start") return;
  const invite = state.context as AuthWfCtx;
  if (!invite.email) return; // still the form of the person who invites
  const shop = invite.admin?.app?.shop as string | undefined;
  if (shop && (await shops.isClosed(shop))) {
    throw new HttpError(409, { message: "This shop has closed", code: "SHOP_CLOSED" });
  }
};

@Inherit()
@Controller("auth")
export class ShopAuthController extends AuthController {
  @WfTrigger({ allow: [...DEFAULT_AUTH_WORKFLOWS], beforeResume: openShopsOnly })
  override triggerWf() {}
}
```

- **Look at the flow first.** The hook runs for every run on this route, sign-ins too. The id may start with a `/`: `normalizeWfId()` removes it.
- `state.context` is the `ctx` of the flow. `email` is the invited address, and `admin.app` is what you returned from [`resolveInviteContext()`](./invites#context). Only read it.
- It runs each time the run goes on, so for a link when it is opened and at each form after it. It does not run at a start, nor for a token that the [lists](./trigger#lists) refuse.
- Something can change between this check and the step. If the rule must hold in the end, check it in a step too, for example in [`extraStep()`](./custom-steps).

### Accept links only {#only-links}

The second argument tells who holds the state: `"encapsulated"` is the client, `"store"` your table, `"magic-link"` a sign-in or recovery link. An invite link is always in the table, the form of the person who invites never. So a public route can accept the links, and nothing else of this flow:

```ts
const linksOnly: WfTriggerHooks["beforeResume"] = (state, { strategy }) => {
  if (normalizeWfId(state.schemaId) === "auth/invite/start" && strategy !== "store") {
    throw new HttpError(403, "Please open the link from your mail");
  }
};
```

To only **show** what an invite link is for, use [`peekInvite()`](./invite-accept#peek-invite).

## Change an answer {#render}

`renderEnvelope(body, info)` gets each form (`info.phase` is `"paused"`) and each end (`"finished"`), and returns what the client gets:

```ts
@WfTrigger({
  allow: ["shop/refund"],
  renderEnvelope: (body) => ({ ...(body as object), shopName: "Tea Shop" }),
})
```

Return a new object, and do not change the one you get: all requests may share a form. Errors do not come here, nor does a request that was refused. For the language of the texts you need no hook: see [Messages and Languages](./messages).

## Try again after a technical error {#restore}

A token in your table works once. If the database fails for a second just then, the user has a dead link. `restoreOnError` puts the run back as it was before the request:

```ts
@WfTrigger({
  allow: ["shop/refund"],
  restoreOnError: (error) => (error as { code?: string }).code === "SQLITE_BUSY",
  maxRestores: 3, // the default
})
```

- It is off by default, and needs a run in your table. The end of its life stays the same.
- The function must not be `async`: a promise counts as "yes".
- **Never use `true`** where somebody could guess. An error that a wrong secret causes would then be free.
- The steps of the request run again. What they did outside, a payment or a mail, happens twice.

With `around` you do not need it, because the token is part of the transaction.

::: tip Exact rules
[Failed Requests and Transactions](https://wooks.moost.org/wf/failures) on the Wooks site has every detail of `around`, `restoreOnError` and `beforePersist`.
:::

## Next steps

- [Trigger Routes](./trigger)
- [The Invitee's Page](./invite-accept)
- [The Token of a Run](./flow-tokens)
