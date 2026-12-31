# Sign-in flows: `AuthWorkflow`

Six ready flows of `@aooth/auth-moost`. You extend one class and override its methods. Do not write sign-in routes of your own.

More: [flow-steps.md](flow-steps.md) (own steps, own trigger routes, hooks) · [forms.md](forms.md) (own forms, the page) · [recovery-and-signup.md](recovery-and-signup.md) (forgotten password, links, phone, sign-up, consents) · [invites.md](invites.md) · [oauth.md](oauth.md) · [messages.md](messages.md) (texts, error codes).

| Flow (`wfid`)               | Route                        | For                                                                 |
| --------------------------- | ---------------------------- | ------------------------------------------------------------------- |
| `auth/login/flow`           | `POST /auth/trigger`         | everybody                                                           |
| `auth/recovery/flow`        | `POST /auth/trigger`         | everybody                                                           |
| `auth/signup/flow`          | `POST /auth/trigger`         | everybody, **off** until `resolveSignupPolicy()` allows it          |
| `auth/invite/start`         | `POST /auth/trigger`         | grant `auth.invite` / `start`; the invited person continues it      |
| `auth/change-password/flow` | `POST /auth/change-password` | signed in, grant `auth.change-password`                             |
| `auth/add-mfa/flow`         | `POST /auth/add-mfa`         | signed in, grant `auth.add-mfa` ("Manage MFA": add, change, remove) |

In an app without `@aooth/arbac-moost` every signed-in user may use the last two, and nobody may invite. The last two change only the account of the session, and need a real session: a personal access token or the token of another app gets `403 AOOTH_SESSION_REQUIRED`.

Constants: `DEFAULT_AUTH_WORKFLOWS` (the first four), `CHANGE_PASSWORD_WORKFLOW`, `ADD_MFA_WORKFLOW`.

## Trigger and state

The minimal app is in [getting-started.md](getting-started.md#wiring). For codes, links, invites and more than one instance, add a table, a `Trigger` with a store and an outlet, and `deliver()`.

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

The model needs `@atscript/ui` and its plugin in `atscript.config.js` (`import uiPlugin from "@atscript/ui/plugin"`, `uiPlugin()`). Add `WfState` to the **one** list of `syncSchema()`: a table that is missing there is deleted.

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
    // push: a new list would lose the outlets of invites and links
    this.outlets.push(
      createAuthEmailOutlet({
        emailSender: new ShopMail(), // implements EmailSender, see magic-links.md
        buildMagicLinkUrl: (kind, token, info) =>
          `https://shop.example${pages[kind]}?wfs=${token}` +
          (info?.userId ? `&uid=${info.userId}` : ""),
        magicLinkTtlMs: () => 60 * 60_000, // only for links of your own flows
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
      defaultTtl: 60 * 60_000, // without it unfinished runs wait for up to a day, or for ever before the first proof
    });
  }

  protected override magicLinkStore() {
    return waiting; // sign-in and recovery links
  }
}
```

- **No `storeStrategy()` is a security hole:** the client then keeps the state, encrypted. A copied token of a sign-in that waits after the password makes new sessions for 24 hours, any number of times, also after "sign out everywhere".
- `wfStateSecret()`: needed with sessions in memory, Redis or a database, and with JWT signed by a key pair. Without it each start of a flow is a `500`. The same on all instances. It also keys the one-time codes (`pincodeSecret()` for another key).
- `magicLinkStore()` is in memory by default: one process, 10,000 links.
- `wfStateEncapsulatedTtlMs()`: a lifetime for the forms that the client holds (the login form, the open form of an invite). Default: none.
- Several instances: also `lockoutShadowStore: new RateLimitStoreRedis({ redis })` in the options below, or an attacker gets each limit once per instance, and a recorded answer of a passkey works once more on each other one.

## Options and `deliver()`

```ts
// src/sign-in.ts
import { AuthCredential } from "@aooth/auth";
import { type AuthDeliveryPayload, AuthWorkflow, ConsentStore } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";
import { queue } from "./queue"; // your jobs

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ loginUrl: "/login", totpIssuer: "Shop" }, users, auth, consents);
  }

  protected override async deliver(message: AuthDeliveryPayload) {
    await queue.add("message", message);
  }
}
```

- `@Inherit()` and `@Controller()` are both required: without `@Inherit()` the flows do not exist. A subclass without a constructor is fine.
- The class exists once for all requests. Keep nothing about a user in a property.
- **`deliver()` does nothing by default, without a warning.** The user reads "Code sent" and waits.
- Queue the messages: an error in `deliver()` is a `500`, and the time that a provider takes tells a stranger who has an account. `deliverSkipped(skip)` is called when an anonymous request sends nothing: add an empty job there.

| `message.kind`      | Sent when                                                                                                                                                                                                                                             | Fields besides `recipient`, `channel`, `locale?` |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `mfa-pincode`       | second factor at the sign-in, proof in "Manage MFA"                                                                                                                                                                                                   | `code`, `expiresInMs`                            |
| `enroll-pincode`    | email or SMS is set up as a factor                                                                                                                                                                                                                    | `code`, `expiresInMs`                            |
| `recovery-pincode`  | forgotten password                                                                                                                                                                                                                                    | `code`, `expiresInMs`                            |
| `signup-pincode`    | sign-up (`email` only)                                                                                                                                                                                                                                | `code`, `expiresInMs`                            |
| `invite-link`       | only with `inviteDelivery: "deliver"`                                                                                                                                                                                                                 | `url`, `expiresInMs`                             |
| `new-device-notice` | `notifyNewDevice: true`                                                                                                                                                                                                                               | `loginAt`, `deviceLabel?`                        |
| `security-alert`    | a provider account was connected (`reason: "account-linked"`), a passkey was added (`"passkey-added"`), a recovery code was used (`"recovery-code-used"`), a new list was made (`"recovery-codes-made"`, not with the first factor), or your own code | `reason`, `loginAt`, `context?`                  |

Links (`login.magicLink`, `recovery.magicLink`, `invite.magicLink`) go through the `EmailSender` of the outlet, not through `deliver()`.

### Constructor options

| Option                                                                | Default                                                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `loginUrl`                                                            | `"/login"`                                                                                             |
| `totpIssuer`                                                          | `"aooth"`                                                                                              |
| `autoLoginOnInvite` / `autoLoginOnRecover`                            | `true` / `false`                                                                                       |
| `invitableRoles`, `inviteDelivery`, `inviteLinkUrl`, `inviteUsername` | [invites.md](invites.md)                                                                               |
| `magicLinkTtlMs`                                                      | 15 min                                                                                                 |
| `recoveryStateTtlMs`                                                  | 1 h, for each form                                                                                     |
| `lockoutDisclosure`                                                   | `"uniform"`                                                                                            |
| `lockoutShadowStore`                                                  | in memory, 50,000 counters. `createShadowStore(200_000)` for more; never one with your own `evictLast` |
| `deviceTrust`                                                         | `{ cookieName: "aooth_trusted_device", ttlMs: 24 h, bindsTo: "cookie" }`, or `"cookie+ip"`             |
| `deviceRecognition`                                                   | `{ ttlMs: 180 d, maxDevices: 5, passLockout: false }`, [below](#locks)                                 |
| `mfa`                                                                 | [codes](#one-time-codes)                                                                               |
| `messages`, `forms`                                                   | [messages.md](messages.md), [forms.md](forms.md)                                                       |

## Over HTTP

```http
POST /auth/trigger   { "wfid": "auth/login/flow" }
→ { "wfs": "…", "inputRequired": { "payload": { "id": "…", … }, "context": { … } } }

POST /auth/trigger   { "wfs": "…", "input": { "formData": { "username": "ana", "password": "…" } } }
→ the next form, or { "finished": true, "data": { "userId": "…", "accessExpiresAt": … } } and the cookies
```

- A button of a form: `"input": { "action": "resend", "formData": { … } }`.
- A wrong answer is no HTTP error: status `201`, the same form, the texts in `context.errors` (`__form` for the whole form).
- The end can have `message` and `next` (where to go). Without cookies the tokens are in `data`.
- **Send the newest `wfs`** of each answer, one request at a time. It is a secret: `sessionStorage`, never the address.
- `410` → the run is over: start again. Trying again does not help.
- `context.public.pincode.notSent` in place of `sentTo`: no code went out. Show it.
- Forms with only a button (`authzConsent`, `concurrencyLimit`, `magicLinkConfirm`, `removeMfaConfirm`, `stepUpConfirm`, `saveRecoveryCodes`, `recoveryCodesLeft`): send `{ "formData": { "confirmed": "yes" } }`. With `{}` the same form comes again, without an error text. `<AsWfForm>` does it for you.

| The run waits at                                                         | It ends after                                        |
| ------------------------------------------------------------------------ | ---------------------------------------------------- |
| the first form (state in the token)                                      | never, or `wfStateEncapsulatedTtlMs()`               |
| a form of the recovery after the address                                 | `recoveryStateTtlMs`; a wrong code does not renew it |
| a sign-in or recovery link                                               | `magicLinkTtlMs`                                     |
| an invite link and its forms up to the password                          | 7 days after it was sent                             |
| everything else in the table                                             | `defaultTtl`                                         |
| any form after the first proof (password, link, code, passkey, provider) | 24 h after that proof at the latest; no option       |

Expired rows stay in the table: delete them with a job.

## Methods that decide {#policies}

Each `resolve…()` answers one question. Rules for all:

- **What you return replaces the whole default.** Change one field with `{ ...(await super.resolveGuards(ctx)), passwordExpiry: false }`.
- May be `async` (exceptions: `resolveRedirect`, `resolveRecoveryUrl`, `resolveOAuthErrorRedirect`, `resolveIssueMetadata`). `ctx.subject` is the id of the user, set once proven.
- **Never decide by a header, a field or a query of the request**: everybody can send it. Use the account, or the host name.
- One rule per flow: `normalizeWfId(useWfState().schemaId)`, both from `@moostjs/event-wf`.

| Method                        | Default                                                                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveAlternateCredentials` | `{ forgotPassword: true, recoveryUrl: "/recover", signup: false, signupUrl: "/signup", magicLink: false, ssoProviders: [], passkey }`; `passkey` is `true` once [passkeys](passkeys.md) are switched on |
| `resolveMfaPolicy`            | `{ mode: "optional", availableTransports: ["sms", "email", "totp"], issuer }`, and `"passkey"` in the list once they are switched on                                                                    |
| `resolveGuards`               | `{ passwordInitial: true, passwordExpiry: true }`: ask for a new password                                                                                                                               |
| `resolveEnrollment`           | `{ ensureEmail: false, ensurePhone: false }`: require a confirmed address                                                                                                                               |
| `resolveSessionPolicy`        | `{}`. `{ concurrencyLimit: { max: 3, onLimit: "kickPrompt" } }` asks and ends the others, `"reject"` refuses the new one                                                                                |
| `resolveFinalize`             | `{ notifyNewDevice: false, redirect: false }`, or `"home"`, `"referer"`                                                                                                                                 |
| `resolveRedirect`             | made from `finalize.redirect`                                                                                                                                                                           |
| `resolveLockout`              | `{ mode: "temporary" }`                                                                                                                                                                                 |
| `resolveDeviceTrust`          | `{ enabled: false, optIn: true, skipsMfa: true }`                                                                                                                                                       |
| `resolvePasskeyOffer`         | `false`. `true` [offers a passkey](passkeys.md#with-the-flows) after a sign-in                                                                                                                          |
| `resolveRiskStepUp`           | `{ require: false }`                                                                                                                                                                                    |
| `resolvePostReset`            | `{ revokeAllSessions: true, loginUrl }`                                                                                                                                                                 |
| `resolveChangePasswordPolicy` | `{ revokeOtherSessions: true }`, `rateLimit?: { minIntervalMs }`                                                                                                                                        |

The full list: https://aooth.moost.org/api/auth-workflow

## Sign-in

Order of the forms: password (or [passkey](passkeys.md), link, provider) → second factor (not after a passkey) → new password (expired, or `password.isInitial`; not after a provider or a passkey) → confirmed address → set up a factor, and its [recovery codes](mfa.md#recovery-codes) → terms → offer of a passkey → few recovery codes left → session limit → consent for another app.

- `ensureEmail` with a second factor in use costs two codes. If the factor is what you want, use `mode: "required"`.
- The session limit needs a store that can list sessions ([auth-stores.md](auth-stores.md)). Use this one or the limit of `AuthCredential`, not both.
- **Where to go next:** the client decides, unless `resolveRedirect(ctx)` returns a path. Check a target from the request with `isSafeRelativeRedirect(next)`. A redirect takes the place of `data`, so never use it without cookies.
- **Refuse a sign-in** in `afterLogin()`: it runs for every way in, after all forms, before the session.

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async afterLogin(ctx: AuthWfCtx) {
    const user = (await this.users.getUser(ctx.subject!)) as User;
    if (user.region === "Closed") throw new HttpError(403, "This shop is closed");
  }
}
```

`isAccountBlocked(user)` is asked only for sign-ins by provider and, in the browser, for another app. Keep the default: `(await super.isAccountBlocked(user)) || yourRule`.

## Locks

`lockout` of `UserService`: 10 wrong passwords, 15 minutes ([user.md](user.md#locks)). Wrong codes of an authenticator app count too. Install the [rate limit](rate-limit.md) as well: a lock does not stop one password tried on many accounts.

| `resolveLockout()` mode | The lock ends                       | After a password reset                                                                         |
| ----------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| `"temporary"`           | after `duration`                    | stays until then. To lift it: `this.users.unlockAccount(ctx.subject!)` in `afterPasswordReset` |
| `"self-service"`        | with a reset or `unlockAccount(id)` | ends                                                                                           |
| `"admin-only"`          | with `unlockAccount(id)`            | stays                                                                                          |

**With the last two a stranger can lock any known account for good.** Only for few accounts with names that are not public.

With `"temporary"` a stranger can still keep the owner out, 15 minutes at a time. `deviceRecognition: { passLockout: true }` in the options lets a browser in which this user signed in before past such a lock with the right password. Wrong passwords, authenticator codes and [recovery codes](mfa.md#recovery-codes) there count per device (`threshold` per `duration`), then it is a stranger. The lock and the count of the account stay.

- Needs `deviceTrust.secret` of `UserService`, a `lockout` with `duration`, and a shared `lockoutShadowStore` with several instances. Without the first two it does nothing; only a missing secret is warned about, at the start.
- Not for locks of `lockAccount()`, `"self-service"` and `"admin-only"`, nor for sign-in links, providers and passkeys without a password. It does cover the password typed again in "change password" and "manage MFA", but not a code or a passkey asked for in "manage MFA".
- After a password change or reset every browser is new until its next sign-in.

`lockoutDisclosure`: `"uniform"` shows "Account locked" for unknown names too, after the same number of tries; `"generic"` always "Invalid credentials"; `"reveal"` tells a stranger which accounts exist. The message counts per typed name, so it does not prove that the account is locked. A lock set with `lockAccount()` is told to the right password only.

## One-time codes

Codes by email and SMS. Group `mfa` of the options:

| Option                                            | Default                                                               |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| `pincodeLength`                                   | 6. Do not shorten it: 4 digits are guessed in about a week            |
| `pincodeTtlMs`                                    | 5 min                                                                 |
| `pincodeResendTimeoutMs`                          | 1 min, per address and client IP                                      |
| `pincodeMaxAttempts`                              | 5 for one code                                                        |
| `pincodeMaxFailures` / `pincodeMaxFailuresGlobal` | 10 / 100 wrong codes for one address, per client IP / from everywhere |
| `pincodeMaxSendsGlobal`                           | 10 messages to one address                                            |
| `pincodeFailureWindowMs`                          | 1 h, for the two rows above                                           |

A code works once, for one purpose, account and address. Above the limit of wrong codes: `429 AOOTH_CODE_LIMIT_REACHED`. Behind a proxy set `trustProxy` ([rate-limit.md](rate-limit.md#client-ip)), or all users share one count.

## Second factor

| `mode`       | User with a factor | User without one                                    |
| ------------ | ------------------ | --------------------------------------------------- |
| `"disabled"` | not asked          | signs in with the password                          |
| `"optional"` | must use it        | is offered the set-up **at each sign-in**, may skip |
| `"required"` | must use it        | must set one up before the session                  |

- An empty `availableTransports` is no way to switch off: with `"required"` it is a `500`. Use `"disabled"`.
- **The first factor needs only the password.** Who has the password of an account without a factor sets up their own, and the owner is locked out. Let people set it up in the invite (`"required"`), or tie it to an address that you know. Tie or leave out every method: an app, a passkey or a typed phone number goes around it.

```ts
import { type AuthWfCtx, AuthWorkflow, type MfaTransport } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveMfaPolicy() {
    return {
      mode: "required" as const,
      availableTransports: ["email" as const],
      issuer: "Shop",
    };
  }

  // asked at each sign-in with such a factor. "collect": the user types it
  protected override async resolveEnrollAddress(ctx: AuthWfCtx, method: MfaTransport) {
    if (method !== "email") return "collect";
    const user = (await this.users.getUser(ctx.subject!)) as User;
    if (!user.email) throw new HttpError(403, "Ask your administrator to add your email address");
    return user.email;
  }
}
```

Then users must not be able to write that column through your API.

- Typed addresses: `validateMfaAddress(ctx, method, value)` returns an error text or `super.validateMfaAddress(…)`.
- No second code after an invite: `resolveEnrollPreConfirmed(ctx, method, address)` returns `!!ctx.accept && method === "email" && address === ctx.email`. Keep all three conditions.
- The authenticator app shows `issuer` and the address or user name. Another name: `resolveTotpAccountLabel(ctx)`. It stays in the app until the user sets it up again.
- Offer the set-up only in the profile: return `"optional"` for users with a confirmed method or a passkey, else `"disabled"`.
- Lost phone: with [recovery codes](mfa.md#recovery-codes) the user gets in alone. Else an administrator calls `users.removeMfaMethod(id, "totp")`. A password reset does not remove a factor. Lost passkey: [passkeys.md](passkeys.md#a-device-is-lost).
- You stop accepting a method: go on sending its codes. Users whose only factor it is prove it once, then set up another one. With `droppedFactorProof: "pinned-address"` a code to the known address is the proof instead: only with `"required"`, and when each offered method is email or SMS tied by `resolveEnrollAddress()`.

**Manage MFA** asks for the factor (or the password, or a code to the confirmed address) before it changes anything. Skip its menu with start data `{ operation }`: `add:<kind>`, `replace:<kind>`, `remove:<kind>`, `remove:passkey:<id>` (id from `users.listPasskeys()`) or `recovery-codes`; the proof stays, a removal still asks for a click, and what is not possible opens the menu. Forbid with `resolveMfaPolicy()` / `resolveLockedMfaTransports()`, not with a menu form of your own. Cancel with `{ "wfs": "…", "input": { "action": "cancel" } }`. `data` at the end: `{ added | changed | removed: true, method }`, or `{ added: false, reason }` with `cancelled`, `no-methods-available`, `last-required-factor`, `method-locked`, `sign-in-again`. `resolveLockedMfaTransports(ctx)` returns methods that must stay, for example an address that is also the login name.

## Devices and suspicious sign-ins

Both need `deviceTrust: { secret }` in `UserService`; without it nobody can trust a device, and an error is in the log.

- **Trusted device** (`resolveDeviceTrust` → `enabled: true`): the user ticks a box and skips the factor for 24 h. A client of your own sends `rememberDevice`. Forgotten with each new password. Not skipped when a new password or address follows, or in "Manage MFA".
- **Known device** (`resolveFinalize` → `notifyNewDevice: true`): only keeps the mail `new-device-notice` away.
- Notices go to: the confirmed `email` factor, then `account.verifiedEmail`, then the `@aooth.user.email` column. No address, no mail.
- `resolveRiskStepUp(ctx)` → `{ require: true, reason }` asks for the factor once more. Useful on trusted devices only: begin with `if (!ctx.trust?.deviceTrustToken) return { require: false }`. **It does not stop a thief if the account has no factor**, and does nothing with `"disabled"`: refuse in `afterLogin()` instead.
- `sendSecurityAlert(ctx, reason, context)` sends a `security-alert`. `resolveIssueMetadata(ctx)` adds fields to the session (spread `super`; in a database they must be in the metadata column, or every sign-in fails). In `resolveRiskStepUp` `this.auth.listSessions(ctx.subject!)` has the older sessions to compare with; `haversineKm(a, b)` for distances. Recipe: https://aooth.moost.org/moost/risk-step-up

## Change the password

The device gets a new session; all others, personal access tokens and tokens of other apps end, and trusted devices are forgotten. `revokeOtherSessions: false` keeps them; with JWT and encrypted sessions everything ends in any case. A user without a password (provider) sets the first one with the recovery. No notice is sent: do it in `afterPasswordChanged`.

## Code after a flow {#after-hooks}

`afterLogin`, `afterSignup`, `afterInvitationAccepted`, `afterPasswordReset`, `afterPasswordChanged`, `afterMfaChanged`: each gets `ctx`, the flow waits, an error is the answer of the request.

- `ctx.subject` (user id), `ctx.isFirstLogin` (in `afterLogin`), `ctx.oauth?.provider`.
- `afterLogin` also follows `afterSignup` and `afterInvitationAccepted`, unless the sign-up needs a second factor or `autoLoginOnInvite` is `false`.
- **What was written before stays when the method throws**, and only `afterLogin` is called again at the next try. Work that must happen (the workspace of a new customer): make it repeatable in `afterLogin`, or use one transaction ([flow-steps.md](flow-steps.md#hooks)). Mails and statistics: only queue a job.
- A notice about a changed factor goes to the address in your table, not to the confirmed one: that may be the thief's.

Docs: https://aooth.moost.org/moost/flow-setup · https://aooth.moost.org/moost/login · https://aooth.moost.org/moost/mfa-policy · https://aooth.moost.org/moost/manage-mfa · https://aooth.moost.org/moost/codes · https://aooth.moost.org/moost/config
