---
description: Change the rules of the sign-in flows - override one method, decide by user, role or flow, and keep the defaults that you did not mean to change.
---

# Change What a Flow Asks

Who needs a second factor? When does a lock end? How many sessions may a user have? Each of these questions has a method in `AuthWorkflow`, with a name that starts with `resolve`. Override it in your sign-in class, and return your answer:

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  // finance must have a second factor, everybody else may
  protected override async resolveMfaPolicy(ctx: AuthWfCtx) {
    const policy = await super.resolveMfaPolicy(ctx);
    if (!ctx.subject) return policy;
    const user = (await this.users.getUser(ctx.subject)) as User;
    return { ...policy, mode: user.roles.includes("finance") ? "required" : policy.mode };
  }
}
```

- `ctx.subject` is the id of the user, never the name. It is missing as long as nobody has proved who they are, for example when a sign-up starts.
- The method may be `async`. It is asked again in every run, so keep it cheap.
- If it throws, the request fails. The user does not get in.

Values that are the same for everybody, such as times, lengths and addresses of pages, are [options](./config#authworkflowopts) of the constructor instead. [AuthWorkflow](/api/auth-workflow) lists all methods with their defaults.

## Start from the default {#keep-the-rest}

::: warning What you return replaces the whole answer
A field that you leave out is not filled with its default. In some answers all fields are optional, and TypeScript does not warn you.
:::

Take the default and change one field:

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async resolvePostReset(ctx: AuthWfCtx) {
    return { ...(await super.resolvePostReset(ctx)), loginUrl: "/sign-in" };
  }
}
```

## Decide by the user, not by the request {#not-by-the-request}

A header, a query or a form field comes from the client. If a header chooses the rule, an attacker sends the one without a second factor. Decide by what the server knows: the account, its roles, its shop. A value from the request may only make a rule stricter, as in [Ask Again on Suspicious Sign-Ins](./risk-step-up).

## Another rule for one flow {#which-flow}

Several flows ask the same method. `schemaId` tells which one is running. Here "Manage MFA" offers an authenticator app, and the sign-in does not offer to set one up. Who has one may use it:

```ts
import { type AuthWfCtx, AuthWorkflow, type MfaTransport } from "@aooth/auth-moost";
import { normalizeWfId, useWfState } from "@moostjs/event-wf";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async resolveMfaPolicy(ctx: AuthWfCtx) {
    const flow = normalizeWfId(useWfState().schemaId);
    const user = ctx.subject ? await this.users.getUser(ctx.subject) : undefined;
    const hasApp = user?.mfa.methods.some((m) => m.name === "totp" && m.confirmed);
    const withApp = flow === "auth/add-mfa/flow" || hasApp;
    const availableTransports: MfaTransport[] = withApp ? ["totp", "email"] : ["email"];
    return { mode: "required" as const, availableTransports, issuer: "Shop" };
  }
}
```

`normalizeWfId()` takes away the slash at the front. The ids are in the [list of flows](./workflows). This method is asked by the sign-in, by an accepted invite, by "Manage MFA", and when a sign-up or a recovery ends.

## Test your rules {#test}

Steps cannot be called one by one. [Start the app in the test](https://moost.org/wf/testing#test-a-flow-over-http), with memory stores, and send requests:

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";
import {
  AuthController,
  authGuardInterceptor,
  deriveWfStateSecret,
  WfTriggerProvider,
} from "@aooth/auth-moost";
import { UserService, UserStoreMemory } from "@aooth/user";
import { MoostHttp } from "@moostjs/event-http";
import { MoostWf } from "@moostjs/event-wf";
import { createProvideRegistry, createReplaceRegistry, Injectable, Moost } from "moost";
import { SignIn } from "../src/sign-in";

@Injectable()
class TestTrigger extends WfTriggerProvider {
  protected override wfStateSecret() {
    return deriveWfStateSecret("test");
  }
}

export async function startApp() {
  const users = new UserService(new UserStoreMemory());
  const auth = new AuthCredential({ store: new CredentialStoreMemory() });
  const http = new MoostHttp();
  const app = new Moost();
  app.adapter(http);
  app.adapter(new MoostWf());
  app.setProvideRegistry(
    createProvideRegistry([UserService, () => users], [AuthCredential, () => auth]),
  );
  app.setReplaceRegistry(createReplaceRegistry([WfTriggerProvider, TestTrigger]));
  app.applyGlobalInterceptors(authGuardInterceptor());
  app.registerControllers(AuthController, SignIn);
  await app.init();

  const send = async (body: object) => {
    const response = await http.request("/auth/trigger", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return response!.json();
  };
  return { users, send };
}
```

```ts
const { users, send } = await startApp();
const ben = await users.createUser("ben", "battery staple", { roles: ["finance"] });
await users.activateAccount(ben.id);

const { wfs } = await send({ wfid: "auth/login/flow" });
const formData = { username: "ben", password: "battery staple" };
const answer = await send({ wfs, input: { formData } });
answer.inputRequired.payload.id; // "EnrollPickMethodForm"
```

## Next steps

- [Sign-In](./login) and [Two-Factor Sign-In](./mfa-policy): the methods that you need most
- [Run Code After Sign-In or Signup](./flow-hooks)
- [Add Steps of Your Own](./custom-steps)
