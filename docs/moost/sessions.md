---
description: Routes for the page "where am I signed in" - list the sessions of a user with device and place, end one or all others, and decide who may see the sessions of somebody else.
---

# Active Sessions Page

`SessionsController` has the routes for a page where a user sees every device and can sign it out. Register it next to `AuthController`:

```ts
import { AuthController, SessionsController } from "@aooth/auth-moost";

app.registerControllers(AuthController, SessionsController, SignIn);
```

| Route                               | What it does                              | Action    |
| ----------------------------------- | ----------------------------------------- | --------- |
| `GET /auth/sessions`                | the own sessions, the newest first        | `read`    |
| `DELETE /auth/sessions/:sessionId`  | ends one of them: `{ "ok": true }`        | `revoke`  |
| `DELETE /auth/sessions?others=true` | ends all but this one: `{ "revoked": 2 }` | `revoke`  |
| `GET /auth/sessions/of/:userId`     | the sessions of **another** user          | `readAny` |

A session in the list:

```json
{
  "sessionId": "01a2ab90-…",
  "userId": "04477cc0-…",
  "createdAt": 1798174715307,
  "expiresAt": 1798180715307,
  "metadata": { "ip": "203.0.113.7", "userAgent": "Mozilla/5.0 …" },
  "current": true
}
```

`current` marks the device in front of the user. [List and End Sessions](/auth/sessions#what-a-session-tells-you) explains the fields. The sign-in records address and browser, and a refresh keeps them.

The sessions must be in a database, Redis or memory. With JWT the list is empty, and the `DELETE` routes answer as usual but end nothing.

## Who may use the routes {#permissions}

All need a sign-in. In an app with [permissions](./arbac-authorize), give a role the resource `auth.sessions`:

```ts
import { defineRole } from "@aooth/arbac";

export const user = defineRole()
  .id("user")
  .allow("auth.sessions", "read")
  .allow("auth.sessions", "revoke")
  .build();
```

::: warning Do not allow `*`
`.allow("auth.sessions", "*")` includes `readAny`. Every user then sees when, where and with which browser all others signed in. Give `readAny` only to a role such as `admin`.
:::

Without permissions in the app, everybody may see and end the own sessions, and nobody those of others: `403 AOOTH_SESSIONS_NOT_ALLOWED`. To let your support see them, override the check:

```ts
// src/sessions.controller.ts
import { SessionsController, useAuth } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";
import { isSupport } from "./support"; // your own rule

@Inherit()
@Controller("auth")
export class ShopSessionsController extends SessionsController {
  protected override resolveReadAnyPermission() {
    return isSupport(useAuth().getUserId());
  }
}
```

No route ends the sessions of somebody else. Write your own for it, with `auth.revokeAllForUser(userId)`.

## Keep scripts out {#only-the-person}

A personal access token, or the token of another app, may use these routes like the user. A leaked script token could sign its owner out everywhere. This [interceptor](https://moost.org/moost/interceptors#refuse-an-event) lets only the person in:

```ts
// src/sessions.controller.ts
import { SessionsController, useAuth } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import {
  Controller,
  defineBeforeInterceptor,
  Inherit,
  Intercept,
  TInterceptorPriority,
} from "moost";

const personOnly = defineBeforeInterceptor(() => {
  if (useAuth().getAuthContext()?.kind !== "session") {
    throw new HttpError(403, "Sign in to do this");
  }
}, TInterceptorPriority.AFTER_GUARD);

@Inherit()
@Controller("auth")
@Intercept(personOnly)
export class ShopSessionsController extends SessionsController {}
```

## Show tokens of scripts and apps {#kinds}

The list has only sign-ins. Ask for other [kinds](/auth/api-tokens#kinds-of-tokens) with `kind`:

| Query                       | Shows                         |
| --------------------------- | ----------------------------- |
| none                        | sign-ins                      |
| `?kind=pat`                 | only this kind                |
| `?kind=session,cli-session` | both, as one list with commas |
| `?kind=*`                   | everything                    |

A repeated `?kind=a&kind=b` counts only the first one.

::: warning `?others=true` ends them too
It ends the tokens of **every** kind, also those that the page does not show, so scripts and connected apps of the user stop working. [How to keep them](/auth/api-tokens#list-and-end-them).
:::

A token of [another app](./authorization-server) says in `metadata` whose it is:

```json
{
  "sessionId": "01a2ab91-…",
  "kind": "mcp-session",
  "metadata": {
    "authzClientId": "5d0c…",
    "authzClientName": "My Assistant",
    "authzClientHost": "assistant.example",
    "scope": "orders:read"
  }
}
```

The name and the host are those of the moment when the user agreed. A later change, or a deleted registration, does not change them. An app without a `client_id`, such as your [command line tool](./authz-cli), has neither.

::: warning The name can be any text
An app that registers itself chooses its name, and `Chrome on macOS` is a name too. Mark such an entry as a connected app, by its `kind` or `authzClientId`, and show the host next to the name. The host cannot be faked: the user's code was sent there.
:::

## Names for device and place {#device-names}

Turn the raw text into names with a class of your own, and [put it in place of](https://moost.org/moost/di/provide-inject#replace-a-class) `SessionEnricherProvider`:

```ts
// src/device-names.ts
import type { EnrichedSession, SessionInfo } from "@aooth/auth";
import { humanizeUserAgent, SessionEnricherProvider } from "@aooth/auth-moost";
import { Injectable } from "moost";

@Injectable()
export class DeviceNames extends SessionEnricherProvider {
  override enrich(session: SessionInfo): EnrichedSession {
    return { ...session, device: humanizeUserAgent(session.metadata?.userAgent) };
  }
}
```

```ts
app.setReplaceRegistry(createReplaceRegistry([SessionEnricherProvider, DeviceNames]));
```

Do this before `app.init()`; a further call adds to the pairs that are [there already](./setup). `humanizeUserAgent()` gives a text such as `Chrome on macOS`. The fields are `device`, `browser`, `os`, `location` and `geo`. The method may be `async`.

The sign-in records what `resolveIssueMetadata()` of your [sign-in class](./flow-setup) returns. Override it to store less, or a `label`.

## Close live pages {#live-pages}

A page with an event stream or a WebSocket stays connected when its session ends. The option [`onSessionsEnded`](/auth/sessions#sessions-ended) of `AuthCredential` tells you when to close it: after a sign-out, a `DELETE` of this page, a changed or reset password, a disconnected provider account, or a sign-in that ends other sessions. Changing or removing the second factor ends no session.

## Your own routes {#your-own-routes}

`useAuth()` has the same functions for the user of the request:

```ts
// src/devices.controller.ts
import { useAuth } from "@aooth/auth-moost";
import { Get, Post } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("devices")
export class DevicesController {
  @Get("")
  async list() {
    const auth = useAuth();
    const sessions = await auth.listSessions();
    return sessions.map((s) => ({ since: s.createdAt, here: s.sessionId === auth.getSessionId() }));
  }

  @Post("sign-out-others")
  async signOutOthers() {
    return { ended: await useAuth().revokeOtherSessions() };
  }
}
```

## Errors

| Answer                           | When                                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `400 LOGOUT_OTHERS_REQUIRED`     | `DELETE /auth/sessions` without `?others=true`. To end this session, use [`POST /auth/logout`](./controllers#post-auth-logout) |
| `401 NO_CURRENT_SESSION`         | the token belongs to no session, so there is none to keep                                                                      |
| `403 AOOTH_SESSIONS_NOT_ALLOWED` | the sessions of somebody else, without the right to see them                                                                   |

An unknown session id, or the one of another user, is `{ "ok": true }` and ends nothing.

## Next steps

- [Limit Sessions per User](/auth/session-limit)
- [Sign-Out, Refresh and Status](./controllers)
- [Trusted and Known Devices](./devices)
