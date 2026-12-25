---
description: Write down who did what - every request with its answer, refused ones included, and events of the sign-in flows.
---

# Audit Log

Aooth does not write an audit log. Two [interceptors](https://moost.org/moost/interceptor-hooks#log-what-really-happened) give you one for all requests: the first sees what worked, the second what was refused or failed.

```ts
// src/audit.ts
import { useArbac } from "@aooth/arbac-moost";
import { type AuditEvent, useAuth } from "@aooth/auth-moost";
import { useHeaders, useRequest } from "@wooksjs/event-http";
import {
  current,
  defineAfterInterceptor,
  defineErrorInterceptor,
  eventTypeKey,
  TInterceptorPriority,
} from "moost";
import { saveEvent } from "./audit-store"; // your own: a table, a file, a queue

async function record(result: "ok" | number) {
  if (current().get(eventTypeKey) !== "http") return; // the steps of a flow
  try {
    const { resource, action } = useArbac();
    const { method, url, getIp } = useRequest();
    const event: AuditEvent = {
      kind: `${resource}.${action}`,
      userId: useAuth().getAuthContext()?.userId,
      ip: getIp(),
      userAgent: useHeaders()["user-agent"],
      at: Date.now(),
      method,
      path: url?.split("?")[0], // the rest can hold secrets
      result,
    };
    await saveEvent(event);
  } catch (error) {
    console.error("audit", error); // a broken log must not break the request
  }
}

const statusOf = (error: unknown) =>
  (error as { body?: { statusCode?: number } }).body?.statusCode ?? 500;

export const auditInterceptors = [
  defineAfterInterceptor(() => record("ok"), TInterceptorPriority.BEFORE_ALL),
  defineErrorInterceptor((error) => record(statusOf(error)), TInterceptorPriority.BEFORE_ALL),
];
```

```ts
app.applyGlobalInterceptors(
  ...auditInterceptors,
  ...rateLimitInterceptors(),
  authGuardInterceptor(),
  arbacAuthorizeInterceptor,
);
```

::: warning `BEFORE_ALL` is needed
A request that the guard, the permission check or a rate limit refuses never gets to interceptors that [come later](https://moost.org/moost/interceptors#order). With another priority, exactly the refused requests are missing in your log.
:::

- An address that no route has is recorded too, with the `kind` `Moost.` and no action. If scanners fill your log, leave these out with `if (!action) return;` below the line with `useArbac()`.
- `kind` is the [resource and the action](./arbac-authorize#which-names-a-route-has) of the route. For a refused request it says what was tried.
- `ip` is the address of your proxy, unless you set [`trustProxy`](./client-ip).
- The request waits until the event is saved. Use a queue if that takes long.

## Sign-ins

All flows run through `POST /auth/trigger`, so the log above does not tell a sign-in from a new password. Record these in your [flow class](./flow-setup):

```ts
// src/sign-in.ts
import { AuthCredential } from "@aooth/auth";
import { type AuthWfCtx, AuthWorkflow, ConsentStore } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";
import { saveEvent } from "./audit-store";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({}, users, auth, consents);
  }
  protected override afterLogin(ctx: AuthWfCtx) {
    return this.record("signed-in", ctx);
  }
  protected override afterPasswordReset(ctx: AuthWfCtx) {
    return this.record("password-reset", ctx);
  }
  private async record(kind: string, ctx: AuthWfCtx) {
    const [ip, userAgent] = [this.resolveClientIp(), this.resolveUserAgent()];
    await saveEvent({ kind, userId: ctx.subject, ip, userAgent, at: Date.now() });
  }
}
```

An error in such a method stops the sign-in. Catch it if the log may fail. [Run Code After Sign-In or Signup](./flow-hooks) has the other methods.

A wrong password reaches no hook. Record it where passwords are checked:

```ts
import { type LoginResult, UserAuthError, UserService } from "@aooth/user";
import { saveEvent } from "./audit-store";

export class AuditedUsers<T extends object> extends UserService<T> {
  override async login(...args: Parameters<UserService<T>["login"]>): Promise<LoginResult<T>> {
    try {
      return await super.login(...args);
    } catch (error) {
      if (error instanceof UserAuthError) {
        const user = await this.findByHandle(args[0]);
        await saveEvent({
          kind: "sign-in-failed",
          userId: user?.id,
          reason: error.type,
          at: Date.now(),
        });
      }
      throw error;
    }
  }
}
```

Create your `users` from this class, in `src/db.ts`, in place of `UserService`.

Do not save the name that somebody typed: people type their password there by mistake.

## The type of an event {#types}

`AuditEvent` has `kind`, `userId`, `workflow`, `ip` and `userAgent`, and takes any other field. `AuditEmitter` is the matching type for a class with `emit(event)`. Both are only types, to share between your files. Nothing in Aooth uses them. To give your own fields a type, add them:

```ts
import "@aooth/auth-moost";

declare module "@aooth/auth-moost" {
  interface AuditEvent {
    path?: string;
    result?: "ok" | number;
  }
}
```

## Next steps

- [Run Code After Sign-In or Signup](./flow-hooks)
- [List and End Sessions](/auth/sessions)
- [Limit Requests](./rate-limit)
