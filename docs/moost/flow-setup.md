---
description: Give the sign-in flows of a Moost app what they need - a way to send codes and links, a table for runs that wait, a secret, and your own options.
---

# Set Up the Flows

With the [Quick Start](/guide/quick-start) people sign in with a password. Codes, links, invites and sign-up need three more things: a table for runs that wait, a way to send messages, and your own options. All of them go into `src/sign-in.ts`.

## 1. A table for runs that wait {#state}

A flow stops at every form and waits for the answer. Give it a table:

```atscript
// src/flows.as
import { AsWfStateRecord } from '@atscript/moost-wf/store'

@db.table 'wf_states'
export interface WfState extends AsWfStateRecord {
    @meta.id
    @db.default.uuid
    id: string
}
```

[This model](https://ui.atscript.dev/workflows/store#the-table) comes with annotations for tables in a user interface. Your build has to know them. Run `npm install @atscript/ui` and add one plugin:

```js
// atscript.config.js
import arbacPlugin from "@aooth/arbac-moost/plugin";
import { defineConfig } from "@atscript/core";
import { dbPlugin } from "@atscript/db/plugin";
import ts from "@atscript/typescript";
import uiPlugin from "@atscript/ui/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin(), arbacPlugin(), uiPlugin()],
});
```

Then run `npx asc`, and add `WfState` to the list of `syncSchema()` in `src/db.ts`. Keep all models in that one list: a table that is missing there [is deleted](/guide/atscript-db).

::: danger Without a store a waiting sign-in can be used again
By default the client keeps the state of its run, encrypted. Somebody who copies the token of a sign-in that waits after the password, at the terms for example, can finish it any number of times in the 24 hours after the password. Each time makes a new session, also after "sign out everywhere". Only a new password, a lock or a deactivated account stops it. A sign-in also stops when what it stands on is removed from the account: the [passkey](./passkeys), the [provider](./oauth-linking), the second factor that was shown or set up, or the trusted device.
:::

## 2. The trigger: secret, store, links {#trigger}

`WfTriggerProvider` starts and continues the flows. This class takes the place of `Trigger` from the Quick Start:

```ts
// src/trigger.ts
import { AuthCredential, type AuthEmailKind } from "@aooth/auth";
import { createAuthEmailOutlet, deriveWfStateSecret, WfTriggerProvider } from "@aooth/auth-moost";
import { AsWfStore } from "@atscript/moost-wf/store";
import { HandleStateStrategy, MoostWf } from "@moostjs/event-wf";
import { Injectable } from "moost";
import { db } from "./db";
import { WfState } from "./flows.as";
import { ShopMail } from "./mail";

const secret = deriveWfStateSecret(process.env.APP_SECRET ?? "");
const waiting = new AsWfStore({ table: db.getTable(WfState) });

const pages: Partial<Record<AuthEmailKind, string>> = {
  "login.magicLink": "/login",
  "recovery.magicLink": "/recover",
  "invite.magicLink": "/invite",
};

@Injectable()
export class Trigger extends WfTriggerProvider {
  constructor(wf: MoostWf, auth: AuthCredential) {
    super(wf, auth);
    this.outlets.push(
      createAuthEmailOutlet({
        emailSender: new ShopMail(),
        buildMagicLinkUrl: (kind, token, info) =>
          `https://shop.example${pages[kind]}?wfs=${token}` +
          (info?.userId ? `&uid=${info.userId}` : ""),
        magicLinkTtlMs: () => 60 * 60_000,
      }),
    );
  }

  protected override wfStateSecret() {
    return secret;
  }

  protected override storeStrategy() {
    return new HandleStateStrategy({
      store: waiting,
      hashHandles: true, // a copy of the table continues no run
      defaultTtl: 60 * 60_000, // a run that nobody continues ends after an hour
    });
  }

  protected override magicLinkStore() {
    return waiting; // sign-in and recovery links
  }
}
```

- **`wfStateSecret()`** protects the first form of a flow, which the client keeps in any case, and the [one-time codes](./codes). It must be the same on all instances. You need the method with sessions in memory, Redis or a database, and with JWT signed by a key pair. Without it every start of a flow is a `500`.
- **[`storeStrategy()`](https://moost.org/wf/state#store-the-state-on-the-server)** takes over once the password, or the address of a recovery, has been sent.
- **`magicLinkStore()`** is in memory by default: one process, and 10,000 links. When it is full, the oldest link stops working. Requests for unknown addresses take a place too.
- **[`outlets`](https://moost.org/wf/email-links#another-channel)**: add yours to the list, as above. A new list loses the parts that deliver invite links and magic links.
- **`ShopMail`** sends the mails with links: [Send Email and SMS](/auth/delivery) has the class. The links bring their own expiry, so `magicLinkTtlMs` is only for links of your own.

## 3. Your options and `deliver()` {#deliver}

Codes and notices go through a method of your sign-in class. Options go into its constructor:

```ts
// src/sign-in.ts
import { AuthCredential } from "@aooth/auth";
import { type AuthDeliveryPayload, AuthWorkflow, ConsentStore } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";
import { sendMail, sendSms } from "./send";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ loginUrl: "/login", totpIssuer: "Shop" }, users, auth, consents);
  }

  protected override async deliver(message: AuthDeliveryPayload) {
    const send = message.channel === "sms" ? sendSms : sendMail;
    await send(message.recipient, textOf(message));
  }
}

function textOf(message: AuthDeliveryPayload): string {
  switch (message.kind) {
    case "mfa-pincode":
      return `${message.code} is your code to sign in. Never give it to anybody.`;
    case "recovery-pincode":
      return `${message.code} is your code to set a new password. Never give it to anybody.`;
    case "signup-pincode":
      return `${message.code} is your code to create an account.`;
    case "enroll-pincode":
      return `${message.code} is your code to confirm this address.`;
    case "invite-link":
      return `You are invited to the shop: ${message.url}`;
    case "new-device-notice":
      return "Somebody signed in to your account on a new device. Not you? Change your password.";
    case "security-alert":
      return `Please check your account: ${message.reason}`;
  }
}
```

`sendMail` and `sendSms` are your functions. Keep the method `resolveMfaPolicy()` from the Quick Start until you have [decided](./mfa-policy): without it every user is asked to set up a second factor. The class needs `@Inherit()` and `@Controller()`: without the first one the flows do not exist.

::: danger Without `deliver()` no code is sent
The method does nothing by default, without a warning. The user reads "Code sent to a***a@shop.example" and waits.
:::

| `kind`              | Sent when                                                                                         | Besides `recipient` and `channel` |
| ------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------- |
| `mfa-pincode`       | a sign-in asks for the second factor; "Manage MFA" checks who it is                               | `code`, `expiresInMs`             |
| `enroll-pincode`    | a user sets up email or SMS as a factor                                                           | `code`, `expiresInMs`             |
| `recovery-pincode`  | a user forgot the password                                                                        | `code`, `expiresInMs`             |
| `signup-pincode`    | somebody signs up                                                                                 | `code`, `expiresInMs`             |
| `invite-link`       | only [if you want](./invite-delivery): by default the link goes through the outlet above          | `url`, `expiresInMs`              |
| `new-device-notice` | a sign-in on an unknown device, [if you turn it on](./devices)                                    | `loginAt`, `deviceLabel`          |
| `security-alert`    | a [provider account](./oauth-linking) was connected, or [your own code](./risk-step-up) sends one | `reason`, `loginAt`, `context`    |

- `locale` is the language of the request. See [Messages and Languages](./messages).
- An error in `deliver()` is a `500` for the user. Put messages in a [queue](/auth/delivery#do-not-wait-for-the-provider), so that a slow provider stops nobody.
- When an anonymous request sends nothing, because the address is unknown for example, `deliverSkipped()` is called instead. If a stranger must not see a difference in time, do [the same work](./recovery) there.

Register both classes in `src/main.ts`, as in [Wire the App](./setup): `SignIn` in `registerControllers()`, `Trigger` in the replace registry. Change the import, because `Trigger` now has a file of its own.

## Decide before the first user {#before-the-first-user}

| Question                                                  | Until you decide                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [Who needs a second factor?](./mfa-policy)                | every user without one is asked to set one up, at each sign-in, and may skip it |
| [How long does a lock last](./lockout), and who lifts it? | 15 minutes after 10 wrong passwords                                             |
| [Who may invite](./invites), and which roles?             | nobody without permissions in the app; else whoever has the grant               |
| [May strangers sign up?](./signup)                        | no                                                                              |
| [Do you use trusted devices](./devices) or notices?       | no; both need a secret                                                          |

For what a real server needs besides the flows, go through the [list for production](./setup#production).

## Several instances {#several-instances}

Every instance needs the same `APP_SECRET` and the same tables. The counters of wrong passwords and codes must be shared too, or an attacker gets each limit once per instance:

```ts
import { RateLimitStoreRedis } from "@aooth/auth/redis";
import { Redis } from "ioredis";

const counters = new RateLimitStoreRedis({ redis: new Redis(process.env.REDIS_URL!) });

// in the constructor of SignIn
super({ lockoutShadowStore: counters }, users, auth, consents);
```

By default the counters are in memory, 50,000 of them. `createShadowStore(200_000)` makes a bigger one for a single process. A store of your own needs `get`, `expire` and `reset`.

::: warning Do not build this store with your own `evictLast`
The store holds the counters for wrong codes, sent codes and links, and the used [passkey](./passkeys) answers, next to the locks. If a flood of made-up names can push these out, an attacker guesses codes without a limit. `createShadowStore()` and Redis keep them.
:::

## Next steps

- [Change What a Flow Asks](./flow-policies)
- [Two-Factor Sign-In](./mfa-policy)
- [Render the Forms](./spa-components)
