---
description: Every option of the auth guard (cookies, bearer tokens) and of AuthWorkflow (codes, links, invites, locks, devices, forms), with its default.
---

# Options

Two objects configure Aooth in a Moost app. Every option is optional. All times are in milliseconds.

- [`AuthOptions`](#authoptions): how tokens travel. You pass them to `authGuardInterceptor()`.
- [`AuthWorkflowOpts`](#authworkflowopts): the flows. You pass them to the constructor of `AuthWorkflow`.

What depends on the user or the request, such as who needs a second factor, is not an option but a method. See [Change What a Flow Asks](./flow-policies), and the list in [AuthWorkflow](/api/auth-workflow).

Other options: [`UserService`](/api/user) has the password rules and the lock, [`AuthCredential`](/api/auth) the lifetime of sessions, [`rateLimitInterceptors`](./rate-limit) the limits.

## `AuthOptions` {#authoptions}

```ts
app.applyGlobalInterceptors(
  authGuardInterceptor({
    cookie: { sameSite: "strict" },
    refreshCookie: { persistent: true },
  }),
);
```

| Option                                                      | Default                                        | Meaning                                                                                                                                                                                     |
| ----------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cookie.name`                                               | `"aooth_session"`                              | name of the access cookie                                                                                                                                                                   |
| `cookie.secure`                                             | `true`                                         | only over HTTPS                                                                                                                                                                             |
| `cookie.sameSite`                                           | `"lax"`                                        | `"lax"`, `"strict"` or `"none"`                                                                                                                                                             |
| `cookie.httpOnly`                                           | `true`                                         | scripts in the page cannot read it                                                                                                                                                          |
| `cookie.path`                                               | `"/"`                                          | the paths it is sent to                                                                                                                                                                     |
| `cookie.domain`                                             | not set                                        | without it, the cookie goes only to the host that set it                                                                                                                                    |
| `cookie.persistent`                                         | `false`                                        | `true`: the cookie outlives the browser, as long as its token is valid                                                                                                                      |
| `refreshCookie.name`                                        | `"aooth_refresh"`                              | name of the refresh cookie                                                                                                                                                                  |
| `refreshCookie.path`                                        | the refresh route, usually `"/auth/refresh"`   | [found at the start](./cookies#refresh-path)                                                                                                                                                |
| `refreshCookie.secure`, `.sameSite`, `.httpOnly`, `.domain` | as in `cookie`                                 |                                                                                                                                                                                             |
| `refreshCookie.persistent`                                  | `false`, **not** as in `cookie`                | `true`: [stay signed in](./cookies#stay-signed-in)                                                                                                                                          |
| `enableCookie`                                              | `true`                                         | read and write the cookies                                                                                                                                                                  |
| `enableBearer`                                              | `true`                                         | accept `Authorization: Bearer`. If a request has both, it wins over the cookie                                                                                                              |
| `exposeTokensInBody`                                        | `false`, and `true` with `enableCookie: false` | [put the tokens into the answers](./cookies#tokens-in-the-body) of sign-in and refresh                                                                                                      |
| `hostCookies`                                               | `false`                                        | `true`: names with `__Host-`, so that [no other subdomain can plant a cookie](./cookies#host-cookies). `{ acceptOldUntil }`: the same, and cookies without the prefix count until that time |

In a request, `useAuth().options` returns the same object with all defaults filled in. With `hostCookies`, its `cookie` and `refreshCookie` are the ones with the prefix.

A single route can have its own guard, with [`@AuthGuarded(options)`](./auth-guard). Its options win on that route. What they leave out, such as the name of the cookie, comes from the global guard.

### Stay signed in {#persistent-cookies-stay-signed-in}

Set `refreshCookie: { persistent: true }`, as shown in [Cookies and CSRF](./cookies#stay-signed-in).

## `AuthWorkflowOpts` {#authworkflowopts}

A subclass passes the options to `super()`. It then needs the constructor with the three services:

```ts
import { AuthCredential } from "@aooth/auth";
import { AuthWorkflow, ConsentStore } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ loginUrl: "/sign-in", totpIssuer: "Tea Shop" }, users, auth, consents);
  }
}
```

Import the three classes as values, not with `import type`: Moost [finds the services by them](https://moost.org/moost/di/).

### General

| Option               | Default           | Meaning                                                                                                                                       |
| -------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `loginUrl`           | `"/login"`        | your sign-in page. The flows send people there                                                                                                |
| `totpIssuer`         | `"aooth"`         | the name of your app inside the authenticator app                                                                                             |
| `messages`           | English texts     | [your own texts](./messages): an object, or a function `(code, params) => text`                                                               |
| `forms`              | the bundled forms | [replace a form](./forms)                                                                                                                     |
| `autoLoginOnInvite`  | `true`            | signed in right after an invite was accepted                                                                                                  |
| `autoLoginOnRecover` | `false`           | signed in right after a password reset. Whoever has a second factor, lacks a required one, or is still locked goes to the sign-in in any case |

### Invites

| Option               | Default          | Meaning                                                                                                                                                          |
| -------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invitableRoles`     | not set: no role | the roles that an [invite](./invites) may give. With permissions, the inviting user also needs the action `assign:<role>` on `auth.invite`                       |
| `allowAnyInviteRole` | `false`          | `true` without a list: whoever may invite can give every role, `admin` too                                                                                       |
| `inviteDelivery`     | `"outlet-email"` | [how the link travels](./invite-delivery): by the mail outlet, with `"deliver"` through your `deliver()`, or with `"return-link"` back to the person who invites |
| `inviteLinkUrl`      | –                | `(token, { userId }) => string`. Required for `"deliver"` and `"return-link"`                                                                                    |
| `inviteUsername`     | `"email"`        | `"choose"`: the invited person picks a user name                                                                                                                 |

### Codes and links

| Option                         | Default    | Meaning                                                                                         |
| ------------------------------ | ---------- | ----------------------------------------------------------------------------------------------- |
| `mfa.pincodeLength`            | `6`        | digits of a [code](./codes)                                                                     |
| `mfa.pincodeTtlMs`             | 5 minutes  | how long a code is valid                                                                        |
| `mfa.pincodeResendTimeoutMs`   | 1 minute   | wait before the next code, per address and client IP                                            |
| `mfa.pincodeMaxAttempts`       | `5`        | wrong tries per code                                                                            |
| `mfa.pincodeMaxFailures`       | `10`       | wrong tries per address and client IP in one window. After that: `429 AOOTH_CODE_LIMIT_REACHED` |
| `mfa.pincodeMaxFailuresGlobal` | `100`      | the same from all IPs together                                                                  |
| `mfa.pincodeMaxSendsGlobal`    | `10`       | codes sent to one address in one window, from all IPs together                                  |
| `mfa.pincodeFailureWindowMs`   | 1 hour     | the window of the last three                                                                    |
| `magicLinkTtlMs`               | 15 minutes | how long a [link for sign-in or recovery](./magic-link-flow) is valid. It works once            |
| `recoveryStateTtlMs`           | 1 hour     | how long each form of the [recovery](./recovery) waits. A wrong try does not extend it          |

### Locks and devices

| Option                          | Default                     | Meaning                                                                                                                                                                                             |
| ------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lockoutDisclosure`             | `"uniform"`                 | what a failed sign-in [says about a lock](./lockout): `"uniform"`, `"generic"` or `"reveal"`                                                                                                        |
| `lockoutShadowStore`            | in memory, for this process | counts wrong codes, sent codes, and failed sign-ins with unknown names and on known devices, and remembers used [passkey](./passkeys) answers. With several instances, pass a `RateLimitStoreRedis` |
| `deviceTrust.cookieName`        | `"aooth_trusted_device"`    | cookie of a [trusted device](./devices)                                                                                                                                                             |
| `deviceTrust.ttlMs`             | 24 hours                    | how long a device is trusted                                                                                                                                                                        |
| `deviceTrust.bindsTo`           | `"cookie"`                  | `"cookie+ip"`: another IP address ends the trust                                                                                                                                                    |
| `deviceRecognition.cookieName`  | the name above with `_seen` | cookie of a [known device](./devices#device-recognition). It avoids mails about a new sign-in                                                                                                       |
| `deviceRecognition.ttlMs`       | 180 days                    | how long a device is known. Each sign-in extends it                                                                                                                                                 |
| `deviceRecognition.maxDevices`  | `5`                         | known devices per user. The oldest goes first                                                                                                                                                       |
| `deviceRecognition.passLockout` | `false`                     | `true`: a known device [does not wait for a lock](./lockout#known-browsers) after wrong passwords                                                                                                   |

Trusted devices are off until [`resolveDeviceTrust()`](./devices) switches them on.

## Protection against CSRF

There is no option for it beyond `cookie.sameSite`. See [Requests from other sites](./cookies#csrf).
