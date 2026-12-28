---
description: Every error of @aooth/user - its type, when it comes, what is in details, and the HTTP status that Aooth gives it.
---

# Errors

When `@aooth/user` refuses something, it throws a `UserAuthError`. Its `type` says why.

| `type`                  | When                                                                                                                                                                                                                         | `details`                                                                             | Status |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------ |
| `NOT_FOUND`             | There is no such user, in every method that takes an `id`, and in `login()`                                                                                                                                                  | none                                                                                  | `404`  |
| `ALREADY_EXISTS`        | The user name, email or phone is taken                                                                                                                                                                                       | none                                                                                  | `409`  |
| `INACTIVE`              | The account is [not active](./service#create-an-account)                                                                                                                                                                     | none                                                                                  | `403`  |
| `LOCKED`                | The account is [locked](./lockout). After `lockAccount()` only the right password gets this                                                                                                                                  | `reason`, `lockEnds`                                                                  | `403`  |
| `INVALID_CREDENTIALS`   | The password is wrong. Also when a password was [changed in the meantime](./change-password#expected)                                                                                                                        | `lockEnds`, only when this try locked the account                                     | `400`  |
| `MFA_INVALID`           | The code of the app, or the recovery code, is wrong, too old, or was used before                                                                                                                                             | the same                                                                              | `400`  |
| `MFA_NOT_CONFIGURED`    | There is no method of that name. In `verifyMfa()`: none that is confirmed. In `verifyTotpSetupCode()`: none that waits. For [recovery codes](./one-time-codes#recovery-codes): the account has no second factor, or no codes | none                                                                                  | `400`  |
| `POLICY_VIOLATION`      | A [rule](./policy) refuses the new password, or it is empty or no text                                                                                                                                                       | `policies`, [each rule](./policy#when-a-rule-fails). None when no rule was the reason | `422`  |
| `PASSWORDS_MISMATCH`    | The repeated password differs                                                                                                                                                                                                | none                                                                                  | `400`  |
| `PASSWORD_IN_HISTORY`   | It is the current password, or [an old one](./password#history)                                                                                                                                                              | none                                                                                  | `400`  |
| `PASSKEY_INVALID`       | The answer of a [passkey](./passkeys) is not right, or nobody has this passkey                                                                                                                                               | `reason`, for your log only                                                           | `400`  |
| `PASSKEY_EXPIRED`       | The request for the passkey is too old, or was used before                                                                                                                                                                   | none                                                                                  | `400`  |
| `PASSKEY_NOT_FOUND`     | The account has no such passkey, or none at all                                                                                                                                                                              | none                                                                                  | `404`  |
| `PASSKEY_ALREADY_ADDED` | It is on the account already                                                                                                                                                                                                 | none                                                                                  | `409`  |
| `PASSKEY_LIMIT_REACHED` | The account has 20                                                                                                                                                                                                           | none                                                                                  | `409`  |
| `LAST_SIGN_IN_METHOD`   | [The last passkey](./passkeys#manage) of an account without a password of its own                                                                                                                                            | none                                                                                  | `409`  |
| `CAS_EXHAUSTED`         | Other requests kept changing the same user. Try again                                                                                                                                                                        | none                                                                                  | `409`  |
| `MFA_REQUIRED`          | Never thrown. `login()` returns `mfaRequired` instead                                                                                                                                                                        | none                                                                                  | `403`  |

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

If an app has two copies of the package, `instanceof` fails for errors of the other one. Then compare `error.name === "UserAuthError"`, and better [remove the second copy](https://moost.org/webapp/bundling#the-rule).

## In a Moost app {#http-mapping}

[`userAuthErrorInterceptor`](https://moost.org/moost/interceptors#apply-an-interceptor) turns these errors into answers with the status of the table:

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
  },
  "errors": [
    {
      "path": "newPassword",
      "message": "Password must be at least 12 characters long",
      "code": "AOOTH_USER_POLICY_VIOLATION",
      "custom": true
    }
  ]
}
```

- `message` has the reasons, in the language of the request. If several rules fail, they are joined with `; `.
- `errors` has the same text for the field, so that a form can show it there. Only a refused password has it. `custom` says that the text is finished: it is not translated again by its `code`.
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
