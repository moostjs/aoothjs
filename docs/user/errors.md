---
description: Every error of @aooth/user - its type, when it comes, what is in details, and the HTTP status that Aooth gives it.
---

# Errors

When `@aooth/user` refuses something, it throws a `UserAuthError`. Its `type` says why.

| `type`                | When                                                                                                                   | `details`                                                                                       | Status |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------ |
| `NOT_FOUND`           | There is no such user, in every method that takes an `id`, and in `login()`                                            | none                                                                                            | `404`  |
| `ALREADY_EXISTS`      | The user name, email or phone is taken                                                                                 | none                                                                                            | `409`  |
| `INACTIVE`            | The account is [not active](./service#create-an-account)                                                               | none                                                                                            | `403`  |
| `LOCKED`              | The account is [locked](./lockout). The password was not checked                                                       | `reason`, `lockEnds`                                                                            | `403`  |
| `INVALID_CREDENTIALS` | The password is wrong. Also when a password was [changed in the meantime](./change-password#expected)                  | `lockEnds`, only when this try locked the account                                               | `400`  |
| `MFA_INVALID`         | The code of the app is wrong, too old, or was used before                                                              | the same                                                                                        | `400`  |
| `MFA_NOT_CONFIGURED`  | There is no method of that name. In `verifyMfa()`: none that is confirmed. In `verifyTotpSetupCode()`: none that waits | none                                                                                            | `400`  |
| `POLICY_VIOLATION`    | A [rule](./policy) refuses the new password, or it is empty                                                            | `policies`, [each rule](./policy#when-a-rule-fails). None for an empty one that no rule refused | `422`  |
| `PASSWORDS_MISMATCH`  | The repeated password differs                                                                                          | none                                                                                            | `400`  |
| `PASSWORD_IN_HISTORY` | It is the current password, or [an old one](./password#history)                                                        | none                                                                                            | `400`  |
| `CAS_EXHAUSTED`       | Other requests kept changing the same user. Try again                                                                  | none                                                                                            | `409`  |
| `MFA_REQUIRED`        | Never thrown. `login()` returns `mfaRequired` instead                                                                  | none                                                                                            | `403`  |

In `lockEnds`, `0` means that the lock does not end.

`message` is an English text that you may show, with two exceptions: `ALREADY_EXISTS` names what is taken, and [at a sign-in](./service#check-a-password) all of them must look the same.

```ts
import { UserAuthError } from "@aooth/user";

try {
  await users.changePassword(id, old, next);
} catch (error) {
  if (!(error instanceof UserAuthError)) throw error; // the database is down, for example
  if (error.type === "LOCKED") console.log("Locked until", error.details?.lockEnds);
  else console.log(error.message);
}
```

If an app has two copies of the package, `instanceof` fails for errors of the other one. Then compare `error.name === "UserAuthError"`, and better remove the second copy.

## In a Moost app {#http-mapping}

`userAuthErrorInterceptor` turns these errors into answers with the status of the table:

```ts
import { userAuthErrorInterceptor } from "@aooth/auth-moost";
import { Controller, Intercept } from "moost";

@Controller("admin/users")
@Intercept(userAuthErrorInterceptor)
export class AdminUsers {}
```

A password that is too short is answered like this:

```json
{
  "statusCode": 422,
  "error": "Unprocessable Entity",
  "message": "Password must be at least 12 characters long",
  "code": "AOOTH_USER_POLICY_VIOLATION",
  "field": "newPassword",
  "params": {
    "policies": [
      {
        "description": "Minimum length 12",
        "passed": false,
        "errorMessage": "Password must be at least 12 characters long",
        "code": "PP_MIN_LENGTH",
        "params": { "min": 12 }
      }
    ]
  }
}
```

- `field` names the input of a password form: `currentPassword` for `INVALID_CREDENTIALS`, `newPassword` for `POLICY_VIOLATION` and `PASSWORD_IN_HISTORY`, `confirmPassword` for `PASSWORDS_MISMATCH`.
- Of `details` only `policies` is sent, not the reason of a lock.
- A wrong password is a `400` and not a `401`, because [`createAuthedFetch`](/auth/client) answers a `401` with a refresh and sends the request again. The wrong password would then count twice.

::: danger Not on a sign-in, and not for the whole app
Set it on the controllers where a signed-in user or an administrator works. On a route that calls `login()`, `404` and `403` tell a stranger which accounts exist. With `applyGlobalInterceptors()` it would reach that route too.
:::

To make the answer yourself, call `userAuthErrorToHttp(error)`.

## Codes and languages {#codes}

`error.code` is for a translator, and is the `code` in the answer above. It is the `type`, with `AOOTH_USER_` in front of five common names: `ALREADY_EXISTS`, `LOCKED`, `INACTIVE`, `POLICY_VIOLATION` and `CAS_EXHAUSTED`. The English texts are in `USER_AUTH_ERROR_MESSAGES`. See [Messages and Languages](/moost/messages).

## Plain errors

`issueTrustedDevice()`, `verifyTrustedDevice()` and the two for [known devices](./trusted-devices#seen-devices) throw an `Error` without a secret: `UserService: deviceTrust.secret is required to use trusted-device APIs`.
