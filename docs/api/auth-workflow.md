---
description: AuthWorkflow from @aooth/auth-moost - every method that you can override with its default, the methods after a flow, what deliver() gets, and the types of the state.
---

# AuthWorkflow

The class with the six [sign-in flows](/moost/workflows) of `@aooth/auth-moost`. You extend it, and override the methods of this page. Guides: [Set Up the Flows](/moost/flow-setup) and [Change What a Flow Asks](/moost/flow-policies).

```ts
import { AuthCredential } from "@aooth/auth";
import { AuthWorkflow, ConsentStore } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ loginUrl: "/sign-in" }, users, auth, consents);
  }
}
```

- The first argument has the [options](/moost/config#authworkflowopts), all optional.
- In your methods, `this.opts` has the options with their defaults, and `this.users`, `this.auth` and `this.consentStore` the services.
- The class exists once for all requests. Do not keep anything about a user in it.

## Rules {#policies}

Each of these methods answers one question of a flow. All get the state `ctx` as the first argument and may be `async`, unless the table says otherwise.

::: warning What you return replaces the whole default
Take the default and change one field: `return { ...(await super.resolveGuards(ctx)), passwordExpiry: false }`.
:::

### Sign-in {#sign-in}

| Method                        | Default                                                                                                                                                                                                                                      | Guide                                                |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `resolveAlternateCredentials` | `{ forgotPassword: true, signup: false, magicLink: false, passkey, ssoProviders: [], recoveryUrl: "/recover", signupUrl: "/signup" }`, and `magicLinkSameBrowser`, off. `passkey` is `true` once [passkeys](/moost/passkeys) are switched on | [Buttons](/moost/login#buttons)                      |
| `resolveGuards`               | `{ passwordInitial: true, passwordExpiry: true, emailVerifiedRequired: false }`                                                                                                                                                              | [New password](/moost/login#new-password)            |
| `resolveEnrollment`           | `{ ensureEmail: false, ensurePhone: false }`                                                                                                                                                                                                 | [Require an address](/moost/login#confirmed-address) |
| `resolveSessionPolicy`        | `{}`. A limit is `{ concurrencyLimit: { max, onLimit } }`, with `"reject"` or `"kickPrompt"`                                                                                                                                                 | [Limit the sessions](/moost/login#session-limit)     |
| `resolveFinalize`             | `{ notifyNewDevice: false, redirect: false }`. `redirect` can be `"home"` or `"referer"`                                                                                                                                                     | [Next page](/moost/login#next-page)                  |
| `resolveRedirect`             | made from `finalize.redirect`, not `async`                                                                                                                                                                                                   | [Next page](/moost/login#next-page)                  |
| `resolveLockout`              | `{ mode: "temporary" }`, or `"self-service"`, `"admin-only"`                                                                                                                                                                                 | [Failed Sign-Ins](/moost/lockout#modes)              |
| `resolveDeviceTrust`          | `{ enabled: false, optIn: true, skipsMfa: true }`. Without a secret in `UserService` it stays off, with an error in the log                                                                                                                  | [Devices](/moost/devices#trusted)                    |
| `resolveRiskStepUp`           | `{ require: false }`. With `reason?`                                                                                                                                                                                                         | [Suspicious sign-ins](/moost/risk-step-up)           |
| `resolvePasskeyOffer`         | `false`. `true` [offers a passkey](/moost/passkeys#offer) at the end                                                                                                                                                                         | [Passkeys](/moost/passkeys#offer)                    |
| `resolveAuthzReauthPolicy`    | `{ mode: "always-reauth" }`. With `"consent-only"` also `maxSessionAgeMs?` and `requireMfa?`                                                                                                                                                 | [Consent](/moost/authz-consent#consent-only)         |
| `resolveAuthzGrant`           | `undefined`: what the policy of the client says. Gets `{ request, input, wf }` after the consent, returns `{ payload?, scope? }`                                                                                                             | [Let the user choose](/moost/authz-consent#choice)   |

### Second factor {#second-factor}

| Method                                            | Default                                                                                                                                                                                                                                  | Guide                                                     |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `resolveMfaPolicy`                                | `{ mode: "optional", availableTransports: ["sms", "email", "totp"], issuer }`, and `"passkey"` in the list once [passkeys](/moost/passkeys) are switched on. Other modes: `"required"`, `"disabled"`. `droppedFactorProof` is `"factor"` | [Two-Factor Sign-In](/moost/mfa-policy)                   |
| `resolveEnrollAddress(ctx, method)`               | `"collect"`: the user types it. A text is the only allowed address                                                                                                                                                                       | [Known address](/moost/mfa-policy#pin-the-address)        |
| `resolveEnrollPreConfirmed(ctx, method, address)` | `false`. `true` sets the factor up without a code                                                                                                                                                                                        | [After an invite](/moost/mfa-policy#pre-seeded-enrolment) |
| `resolveTotpAccountLabel`                         | the address, else the user name                                                                                                                                                                                                          | [Name in the app](/moost/mfa-policy#totp-label)           |
| `resolveLockedMfaTransports`                      | `[]`. These factors cannot be changed or removed                                                                                                                                                                                         | [Factors that must stay](/moost/manage-mfa#locked)        |
| `resolveStepUpConfirmBeforeSend`                  | `true`: ask before a code is sent                                                                                                                                                                                                        | [Proof first](/moost/manage-mfa#proof-first)              |
| `resolveOtpDisclosure(ctx, channel)`              | the text below the field for an address                                                                                                                                                                                                  | [Consents](/moost/consents#channel)                       |
| `validateMfaAddress(ctx, method, value)`          | a plain check of the form. Return the error text, or `undefined`                                                                                                                                                                         | [Known address](/moost/mfa-policy#pin-the-address)        |
| `normalizeMfaAddress(method, value)`              | no spaces around it, and digits only for a phone number, with the `+`. Not `async`                                                                                                                                                       |                                                           |

### Forgotten password {#recovery}

| Method                                    | Default                                                                                                   | Guide                                                                                           |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `resolveRecoveryDeliveryMode`             | `"otp"`, a code. Or `"magicLink"`, or `"choice"`                                                          | [Links](/moost/magic-link-flow)                                                                 |
| `resolveRecoveryChannel`                  | `"email"`, or `"sms"`                                                                                     | [Recover by SMS](/moost/recovery-and-handles#recovery-channel-m1)                               |
| `resolveRecoveryDeliverySource`           | `"typed"`: to the address that was typed, if it belongs to an account. `"registered"`: to a second factor | [Recover through the second factor](/moost/recovery-and-handles#registered-channel-recovery-m2) |
| `selectRecoveryRegisteredMethod(user)`    | the confirmed SMS factor, else the email factor. Not `async`                                              | [the same](/moost/recovery-and-handles#registered-channel-recovery-m2)                          |
| `resolvePostReset`                        | `{ revokeAllSessions: true, loginUrl }`. The sessions also end when the field is missing                  | [Change the end](/moost/recovery#end)                                                           |
| `resolveRecoveryAltActions`               | `{ backToLogin: true }`                                                                                   |                                                                                                 |
| `resolveRecoveryUrl(username, policy)`    | `recoveryUrl` with `?username=`. Not `async`                                                              | [Fill in the name](/moost/spa-components#recover-page)                                          |
| `resolvePromoteHandleField(ctx, channel)` | `undefined`. A column name makes a confirmed address a login name                                         | [Login name](/moost/recovery-and-handles#promote-a-confirmed-channel-to-a-handle)               |

### Sign-up and accounts {#accounts}

| Method                                     | Default                                                                                                   | Guide                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `resolveSignupPolicy`                      | `{ allowSignup: false, collectUsername: false }`                                                          | [Sign-Up](/moost/signup)                                    |
| `prepareUser(input)`                       | `{}`. Your own columns for every new account                                                              | [Your own columns](/moost/signup#prepare-user)              |
| `validateChosenUsername(ctx, name)`        | at most 256 characters, no spaces, no foreign address. Return a message code, or `undefined`. Not `async` | [Pick a user name](/moost/signup#signup-username)           |
| `resolveSetPasswordCopy`                   | title and text of the password form, by the situation                                                     | [Messages](/moost/messages#how-a-workflow-text-is-resolved) |
| `resolveChangePasswordPolicy`              | `{ revokeOtherSessions: true }`, and `rateLimit?: { minIntervalMs }`                                      | [Change password](/moost/change-password#sessions)          |
| `resolveFederatedEmailTrust(ctx, profile)` | whether the provider says that the address is verified                                                    | [Trust in an address](/idp/account-resolution#email-trust)  |
| `resolveOAuthErrorRedirect(ctx, reason)`   | `<loginUrl>?error=oauth`. Do not show the reason. Not `async`                                             | [When it fails](/moost/oauth#errors)                        |

`prepareUser()` gets one object:

| Field                      | Set                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `email`                    | if there is one. A provider may send none                                                               |
| `emailVerified`            | `true` after a sign-up. For a provider, what `resolveFederatedEmailTrust()` says. Missing for an invite |
| `username`                 | in a sign-up where people pick a name                                                                   |
| `roles`                    | the roles of an invite, else `[]`                                                                       |
| `invitedBy`, `app`, `form` | for an invite: who invites, the result of `resolveInviteContext()`, more fields of the form             |

It runs before the account is written. If it throws, there is no account.

### Invites {#invites}

| Method                                     | Default                                                                                                  | Guide                                            |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `resolveInvitePermission`                  | the permission `auth.invite`, action `start`. Nobody in an app without permissions                       | [Who may invite](/moost/invites#who)             |
| `getAvailableRoles()`                      | `invitableRoles` of the options, limited to those that this user may assign. `undefined` means no role   | [Which roles](/moost/invites#roles)              |
| `resolveAdminForm`                         | `{ collectRoles: true }`                                                                                 | [Which roles](/moost/invites#roles)              |
| `inferAdminRoles(input)`                   | `[]`. Roles that you add on the server                                                                   | [Which roles](/moost/invites#roles)              |
| `resolveInviteContext(ctx, startFormData)` | `undefined`. Data of your own for this invite, stored as JSON                                            | [The shop of the invite](/moost/invites#context) |
| `duplicateInviteCheck(input)`              | an open invite is `"reuse"`, or `"resend"` with that button. An account is `"reject"`, else `"allow"`    | [Again and Revoke](/moost/invite-resend)         |
| `resolveAccept`                            | `{ alreadyAcceptedRedirectUrl: loginUrl, loginUrl, showConfirmation: true }`, and `confirmationMessage?` | [Accept an Invite](/moost/invite-accept)         |

`input` of `duplicateInviteCheck()` has `email`, `existingUser`, `invitedBy`, `app`, `form`, `resend`, and `pending` with `invitedBy` and `app` of the open invite. If several shops invite into one table, [compare them](/moost/invite-resend#tenants).

## After a flow {#event-hooks}

Six methods that do nothing by default: `afterLogin`, `afterSignup`, `afterInvitationAccepted`, `afterPasswordReset`, `afterPasswordChanged` and `afterMfaChanged`. Each gets `ctx`. The flow waits for them, and an error ends the request. [Run Code After Sign-In or Signup](/moost/flow-hooks) says when each one runs, and what stays after an error.

## Steps of your own {#own-steps}

`extraStep(ctx)` runs at the first sign-in and in an accepted invite, `signupExtraStep(ctx)` in a sign-up. Both do nothing by default. `passkey(ctx)` is an empty step too, which no flow uses, not even a sign-in with a passkey. Guide: [Add Steps of Your Own](/moost/custom-steps).

In a step of your own you can use:

| Method                                            | What it does                                                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `useAtscriptWfPublic(ctx, form)`                  | as `useAtscriptWf(form)`, and the form gets the values of the flow that it may show, such as open consents |
| `throwPublic(ctx, wf, { errors?, formMessage? })` | returns the pause to throw, with the same values                                                           |
| `msg(code, params?)`                              | a text of Aooth in the language of the request                                                             |
| `httpError(status, code, params?)`                | an error with a code, to throw                                                                             |
| `requireSubject(ctx)`                             | throws a `500` when `ctx.subject` is missing                                                               |
| `maskAddress(address, channel)`                   | `a***a@shop.example`                                                                                       |
| `processInlineConsent(ctx, input, wf)`            | takes the answers to the consents from a form of yours                                                     |

## Send codes and notices {#deliver}

### `deliver(payload)` {#authdeliverypayload}

Sends a code or a notice. **By default it does nothing.** Guide: [Set Up the Flows](/moost/flow-setup#deliver). `AuthDeliveryPayload` depends on `kind`:

| `kind`                | `channel`          | More fields                                                                 |
| --------------------- | ------------------ | --------------------------------------------------------------------------- |
| `"mfa-pincode"`       | `"sms"`, `"email"` | `code`, `expiresInMs`                                                       |
| `"enroll-pincode"`    | `"sms"`, `"email"` | `code`, `expiresInMs`                                                       |
| `"recovery-pincode"`  | `"sms"`, `"email"` | `code`, `expiresInMs`                                                       |
| `"signup-pincode"`    | `"email"`          | `code`, `expiresInMs`                                                       |
| `"invite-link"`       | `"email"`          | `url`, `expiresInMs`                                                        |
| `"new-device-notice"` | `"email"`          | `loginAt`, `deviceLabel?` such as `Chrome on macOS`. The client can fake it |
| `"security-alert"`    | `"email"`          | `loginAt`, `reason`, `context?`                                             |

All have `recipient`, and `locale?` with the language of the request. The library sends four alerts itself: `reason: "account-linked"`, with `provider` and `email?` in `context`, when a [provider account](/moost/oauth-linking#notice) was connected, `"passkey-added"`, with `name`, for a [new passkey](/moost/passkeys#manage), `"recovery-code-used"`, with `left`, for a used [recovery code](/moost/recovery-codes#sign-in), and `"recovery-codes-made"` for a [new list](/moost/recovery-codes#list), unless it comes with the first factor of the account.

### `deliverSkipped(skip)` {#authdeliveryskip}

Is called when an anonymous request sends nothing, for example because the address is unknown. `AuthDeliverySkip` has `kind` (`"recovery-pincode"`, `"recovery-link"` or `"login-link"`), `channel?` and `locale?`. Do [the same work](/moost/recovery#same-work) here, or the time of the answer tells who has an account.

### More about sending {#sending}

| Method                                     | What it does                                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `sendSecurityAlert(ctx, reason, context?)` | sends an alert through `deliver()`. Without a known address it does nothing. [Alert](/moost/risk-step-up#alert) |
| `sendEnrollPincode(ctx, address, code)`    | sends the code for a new factor                                                                                 |
| `magicLinkAddress(ctx, link)`              | where a link goes: [the rules](/moost/magic-link-flow#address). `undefined` sends nothing                       |
| `magicLinkBrowserCookie()`                 | the name of the cookie for [links tied to a browser](/moost/magic-link-flow#same-browser)                       |

## Sessions and devices {#sessions}

| Method                                                                        | Default                                                                                                                                                                           |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveIssueMetadata(ctx)`                                                   | `{ ip, userAgent }`, stored with each new session. Not `async`                                                                                                                    |
| `resolveClientIp()`, `resolveUserAgent()`                                     | from the request. Overriding them does not change the rate limits                                                                                                                 |
| `loadActiveSessionsCount(userId, onLimit)`                                    | counts the sessions for the limit                                                                                                                                                 |
| `logoutOtherSessions(userId)`                                                 | ends them, when the user agrees                                                                                                                                                   |
| `issueTrustedDevice(userId, ip, ttlMs)`, `storeTrustedDevice(userId, record)` | make and store a [trusted device](/moost/devices#trusted), with `UserService`                                                                                                     |
| `isAccountBlocked(user)`                                                      | whether an account may **not** sign in without a password: by provider, or in the browser for another app. Keep the default: `(await super.isAccountBlocked(user)) \|\| yourRule` |

::: warning Two more ways in
`isAccountBlocked()` is not asked for a sign-in with a password or a link. To refuse every sign-in, throw in [`afterLogin()`](/moost/login#refuse).
:::

## One-time codes {#one-time-codes}

For a step that sends a code of its own. Guide: [One-Time Codes](/moost/codes).

| Method                                     | What it does                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `claimCodeSend(address, userId?)`          | asks the limits. `false`: do not send, and call `withholdPin()`. Throws a `429` after too many wrong codes, or too many codes for this user |
| `mintPin(state, binding, length?, ttlMs?)` | makes a code and returns it. The state keeps only a hash. `binding` says for whom it is                                                     |
| `verifyPin(state, code, binding, address)` | `null` for the right code, else `{ code: text }` for the form. It counts the tries                                                          |
| `withholdPin(state)`, `clearPin(state)`    | makes the code impossible to guess; removes it                                                                                              |
| `pincodeKey()`                             | the key of the hashes. Override it only if you do not use `WfTriggerProvider`                                                               |

`state` is `ctx`.

## Less often needed {#rest}

| Method                                                                                                       | What it does                                                                                                 |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `emailToUserId(name)`                                                                                        | finds the account for a typed name, `null` for none                                                          |
| `resolvePincodeTarget(ctx)`                                                                                  | address and channel for the next code                                                                        |
| `resolvePincodeForm(ctx)`, `resolvePincodeAltAction(ctx, action)`                                            | the form for a code, and what its buttons do                                                                 |
| `filterInvitableRolesByArbac(roles)`                                                                         | the roles that this user may assign                                                                          |
| `effectiveInviteRoles(ctx, roles)`                                                                           | the roles of the invite form that count                                                                      |
| `applyHandlePromotion(userId, column, value)`                                                                | writes a confirmed address into a column for login names                                                     |
| `buildAddMfaFinishEnvelope(ctx)`                                                                             | the last screen of "Manage MFA"                                                                              |
| `populatePublic(ctx)`                                                                                        | what the forms may show. `useAtscriptWfPublic()` calls it                                                    |
| `beginSso(providerId, authz?)`, `stashPendingLink(…)`                                                        | start a provider sign-in; ask for the proof of an existing account                                           |
| `oauthRuntime()`, `authorizeRuntime()`                                                                       | the services for provider sign-in and for other apps. Replace them in a test                                 |
| `probeSilentAuthz(ctx, policy)`, `verifyAuthzBinding(request)`                                               | the checks for a sign-in to another app                                                                      |
| `lockoutOverride(ctx)`                                                                                       | the duration of a lock for this run                                                                          |
| `stampRecoveryExpiry(pause)`                                                                                 | limits how long a form of the recovery waits                                                                 |
| `withStoreErrorTranslation(run)`                                                                             | makes a `409` of `CAS_EXHAUSTED`                                                                             |
| `requireClick(ctx, wf, slot)`                                                                                | goes on only after a click on a form that has nothing but a button. `slot` is its name in the option `forms` |
| `mfaKindOf(name)`, `clearEnrollScratch(ctx)`, `cancelManageEnrollment(ctx)`, `handleEnrollExit(ctx, action)` | parts of the set-up of a factor                                                                              |

All other public methods are the flows and their steps. Do not call them yourself. If you override one, keep its decorators with `@Inherit()`.

## The state {#ctx}

`AuthWfCtx` is what a flow knows about its run. It stays on the server or is encrypted, and it is stored as JSON. These fields are for your methods:

| Field                                                       | Meaning                                                                                                                                                  |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subject`                                                   | the id of the user, as soon as it is proven                                                                                                              |
| `email`                                                     | the address of a recovery, sign-up or invite. It may be typed only, and not proven                                                                       |
| `isFirstLogin`                                              | in `afterLogin`: the first finished sign-in of the account                                                                                               |
| `oauth`                                                     | after a provider sign-in: `provider`, `outcome?` (`"linked"`, `"created"`, `"auto-linked"`, `"interactively-linked"`), `isNew?`, `redirect?`, `subject?` |
| `passkey.signIn`                                            | after a sign-in with a passkey: its `id` and `name`                                                                                                      |
| `recoveryCodes.left`                                        | after a sign-in with a [recovery code](/moost/recovery-codes): how many are left                                                                         |
| `authz`                                                     | during a sign-in for another app: `clientName?`, `scope?`, `clientHost?`, `redirectHost?`, `approved?`                                                   |
| `notice.email`                                              | where notices go, if known                                                                                                                               |
| `admin`                                                     | in an invite: `roles`, `invitedBy`, `app`, `form`                                                                                                        |
| `accept`, `postReset`, `signup`, `changePassword`, `addMfa` | is set only in this kind of run. In an invite, `accept` is there once the link was opened                                                                |

The other fields belong to the flow: the results of the methods above, codes and forms. Read them if you must, but do not write them.

### Types {#types}

| Type                                                                                                                                                                                                                  | What it is                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `MfaTransport`                                                                                                                                                                                                        | `"sms"`, `"email"`, `"totp"` or `"passkey"`                              |
| `MfaSummary`                                                                                                                                                                                                          | a factor as a form shows it: `kind`, `methodName`, `masked`, `isDefault` |
| `SsoProvider`                                                                                                                                                                                                         | a button for a provider: `id`, `label`, `icon?`                          |
| `LoginRedirect`                                                                                                                                                                                                       | `"referer"`, `"home"`, `false` or `null`                                 |
| `ConcurrencyLimitOptions`                                                                                                                                                                                             | `{ max: number; onLimit: "reject" \| "kickPrompt" }`                     |
| `AuthzReauthPolicy`                                                                                                                                                                                                   | `{ mode, maxSessionAgeMs?, requireMfa? }`                                |
| `SetPasswordCopy`                                                                                                                                                                                                     | `heading?`, `intro?`, `headingCode?`, `introCode?`                       |
| `AuthWfRecoveryDeliveryMode`                                                                                                                                                                                          | `"otp"`, `"magicLink"` or `"choice"`                                     |
| `ConsentDescriptorLike`                                                                                                                                                                                               | the same as [`ConsentDescriptor`](./auth-moost#consentstore)             |
| `AuthWfCompletionState`, `AuthWfConsentsState`, `AuthWfMagicLinkState`, `AuthWfMfaEnrollState`, `AuthWfOAuthState`, `AuthWfPasskeyState`, `AuthWfPasswordUiState`, `AuthWfPincodeUiState`, `AuthWfRecoveryCodesState` | parts of `AuthWfCtx`                                                     |
