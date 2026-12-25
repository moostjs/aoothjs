---
description: Let your own flows run through /auth/trigger, answer or refuse some requests yourself, switch the invite route off, and rename the path - with a subclass of AuthController.
---

# Change the Bundled Routes

Make a subclass of `AuthController`, and register it in its place. This one lets a flow of your own start at `/auth/trigger`:

```ts
// src/auth.controller.ts
import { AuthController, DEFAULT_AUTH_WORKFLOWS, WfTrigger } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller("auth")
export class ShopAuthController extends AuthController {
  @WfTrigger({ allow: [...DEFAULT_AUTH_WORKFLOWS, "shop/open-account"] })
  override triggerWf() {}
}
```

```ts
app.registerControllers(ShopAuthController, SignIn);
```

The method stays empty: the decorator does the work. The path, `@Public()` and the [rate limit](./rate-limit-bundled) come from the original.

::: warning `@Inherit()` is not optional
Without it the class has no routes at all: no sign-out, no refresh, no sign-in. The server starts and logs a warning that names them. More about subclasses is in [the Moost docs](https://moost.org/moost/subclassing).
:::

The same works for [`SessionsController`](./sessions) and [`OAuthController`](./oauth-linking).

## What the new `@WfTrigger` replaces {#trigger-override-semantics}

It replaces the options of the original **as a whole**. Only the list in your `allow` counts, so you can also shorten it. This app has no sign-up and no invites, and nobody can even start them:

```ts
@WfTrigger({ allow: ["auth/login/flow", "auth/recovery/flow"] })
override triggerWf() {}
```

- A flow outside the list is `403 AOOTH_WORKFLOW_NOT_ALLOWED`, also when somebody continues it.
- An entry that is no registered flow admits nothing. The log names it at the first request.
- The list is open to **everybody**, because the route is public. A flow for signed-in users belongs on [a route of its own](./trigger).
- `CHANGE_PASSWORD_WORKFLOW` and `ADD_MFA_WORKFLOW` have such routes already. Do not add them here.

## Refuse a request, or answer it yourself {#refuse}

Override the method without `@WfTrigger`. What it returns or throws is the answer. If it returns nothing, the flow runs as always:

```ts
// src/auth.controller.ts
import { AuthController } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller("auth")
export class ShopAuthController extends AuthController {
  override triggerWf() {
    if (process.env.SIGN_IN_CLOSED === "1") {
      throw new HttpError(503, "The shop is closed for maintenance");
    }
  }
}
```

This is for rules that need nothing but the request. To refuse a certain user, throw in [`afterLogin()`](./login#refuse): here nobody knows yet who it is.

You can override `logout()`, `refresh()` and `status()` in the same way, and call `super`.

## Switch the invite route off {#no-invites}

`GET /auth/invite/post-redemption` tells people what happened to an [invite link](./invite-accept) that was used already. A subclass cannot remove a route, but it can close this one:

```ts
protected override invitePostRedemptionEnabled() {
  return false; // 404 for every id
}
```

## Switch off "Manage MFA" or "Change password" {#no-route}

In an app with permissions, leave out the grant. In an app without them, close the route:

```ts
override addMfa() {
  throw new HttpError(404, "Not found");
}
```

`changePassword()` works in the same way. `/auth/trigger` does not accept these two flows, so there is no way around it.

## Next steps

- [Trigger Routes](./trigger): routes for flows of your own
- [Your Own Steps](./custom-steps)
- [Limits of the Auth Routes](./rate-limit-bundled)
