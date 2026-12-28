---
description: Every error code of the routes, the flows and the permission checks, with its HTTP status, when it comes and what the client should do.
---

# Error Codes

An error has a `code` that never changes, and a `message` that may be [translated](./messages). Decide by the code:

```json
{
  "statusCode": 403,
  "error": "Forbidden",
  "code": "AOOTH_WORKFLOW_NOT_ALLOWED",
  "message": "Workflow 'auth/x' is not allowed",
  "params": { "workflow": "auth/x" }
}
```

`params` has the values in the text, where there are any. Below they stand in `{braces}`.

- Every `4xx` of Aooth has a code. A `5xx` has none: the reason is in the log of the server.
- `/auth/authorize` and `/auth/token` have [errors of their own](./authz-tokens#errors), in the format of OAuth.
- A wrong password inside a flow is no HTTP error. The form comes again, with status `201`, and the text in [`context.errors`](./workflows#over-http).

## Who are you? {#auth}

| Status | Code                             | When                                                                                                                                                              |
| ------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401`  | `AOOTH_AUTH_REQUIRED`            | a protected route without a token                                                                                                                                 |
| `401`  | `AOOTH_CREDENTIAL_INVALID`       | the token is wrong, has expired or was ended. Refresh, then try once more                                                                                         |
| `401`  | `AOOTH_NOT_AUTHENTICATED`        | the code needs a user, and nobody is signed in                                                                                                                    |
| `401`  | `MISSING_REFRESH_TOKEN`          | `/auth/refresh` without a refresh token                                                                                                                           |
| `401`  | `INVALID_REFRESH_TOKEN`          | the refresh token is unknown, has expired or was used before. Go to the login page                                                                                |
| `403`  | `AOOTH_SESSION_REQUIRED`         | only the person in the browser may do this: change the password, manage the second factor, connect a provider account. A token of a script or another app may not |
| `403`  | `AOOTH_SCOPE_REQUIRED` `{scope}` | the token of an app does not have [this scope](./authz-connector-access#scope)                                                                                    |

`createAuthedFetch()` [does the refresh](/auth/client) for you.

## Flows {#flows}

These come from `/auth/trigger`, `/auth/change-password` and `/auth/add-mfa`. After a `410`, the run is over: start again.

| Status | Code                                      | When                                                                                                                                   |
| ------ | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `410`  | `WF_EXPIRED`                              | the token `wfs` is too old, was used before, or is unknown. **The most frequent one,** for example in a tab that was open for too long |
| `410`  | `WF_INVALID_TOKEN`                        | `wfs` is no token at all                                                                                                               |
| `410`  | `SIGN_IN_AGAIN`                           | something changed meanwhile: a second factor was added or removed, or the account was locked, deactivated or deleted                   |
| `410`  | `PASSWORD_CHANGED_SIGN_IN_AGAIN`          | the password was changed elsewhere during this run                                                                                     |
| `400`  | `WF_MISSING`                              | neither `wfid` nor `wfs` was sent                                                                                                      |
| `400`  | `WF_INVALID`                              | `wfid` is no text                                                                                                                      |
| `404`  | `WF_NOT_FOUND` `{wfid}`                   | there is no such flow. Only on a [route of your own](./trigger) without a list of flows                                                |
| `403`  | `AOOTH_WORKFLOW_NOT_ALLOWED` `{workflow}` | this [route](./trigger) does not start this flow, or there is no such flow                                                             |
| `403`  | `AOOTH_WORKFLOW_RESUME_NOT_ALLOWED`       | this route does not continue the flow of this token                                                                                    |
| `403`  | `AOOTH_ACCOUNT_CANNOT_SIGN_IN`            | the account was locked or deactivated just before the end of the sign-in                                                               |
| `403`  | `AOOTH_ACCOUNT_NOT_ACTIVE`                | the same after a sign-up, an invite or a password reset that signs in                                                                  |
| `429`  | `AOOTH_CODE_LIMIT_REACHED`                | too many wrong [codes](./codes) for this address. Only waiting helps                                                                   |
| `400`  | `UNKNOWN_SSO_PROVIDER`                    | a provider that you do not offer                                                                                                       |
| `400`  | `TOTP_NOT_CONFIGURED`                     | a code of an authenticator app for a user who has none                                                                                 |

## Invites {#invites}

| Status | Code                        | When                                                                                                                       |
| ------ | --------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `403`  | `AOOTH_INVITE_NOT_ALLOWED`  | this user may not [invite](./invites)                                                                                      |
| `409`  | `AOOTH_USER_ALREADY_EXISTS` | the invited person has an account                                                                                          |
| `410`  | `INVITE_REPLACED`           | there is a newer link. Tell the invitee to use the latest mail                                                             |
| `410`  | `INVITE_CANCELLED`          | the invite was taken back                                                                                                  |
| `410`  | `INVITE_LINK_USED`          | this link has set a password already: sign in. With a [table for the state](./flow-setup#state) it is `WF_EXPIRED` instead |
| `410`  | `INVITE_ALREADY_ACCEPTED`   | the invite is done: sign in                                                                                                |
| `400`  | `AOOTH_MISSING_UID`         | `/auth/invite/post-redemption` without `uid`                                                                               |
| `404`  | `INVITE_NOT_FOUND`          | the same route: unknown, or still open                                                                                     |

## Sessions and provider accounts {#sessions}

| Status | Code                                  | When                                                                                                                  |
| ------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `400`  | `LOGOUT_OTHERS_REQUIRED`              | `DELETE /auth/sessions` without `?others=true`                                                                        |
| `401`  | `NO_CURRENT_SESSION`                  | "all others" from a token without a session                                                                           |
| `403`  | `AOOTH_SESSIONS_NOT_ALLOWED`          | the [sessions](./sessions#permissions) of somebody else                                                               |
| `404`  | `LINKED_IDENTITY_NOT_FOUND`           | this user has no such [provider account](./oauth-linking)                                                             |
| `404`  | `AOOTH_UNKNOWN_PROVIDER` `{provider}` | the account belongs to a provider that is no longer set up                                                            |
| `409`  | `LAST_SIGN_IN_METHOD`                 | without this one, the user could not sign in any more. Also a text of [Manage MFA](./manage-mfa) for the last passkey |

## Permissions {#permissions}

| Status | Code                                                    | When                                                                                                       |
| ------ | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `403`  | `ARBAC_INSUFFICIENT_PRIVILEGES` `{resource}` `{action}` | no role [allows](./arbac-authorize) this route                                                             |
| `403`  | `ARBAC_FORBIDDEN` `{resource}` `{action}`               | the same from `evaluateOrThrow()` in [your code](./check-in-code)                                          |
| `401`  | `ARBAC_NOT_AUTHORIZED`                                  | the [class that reads the user](./arbac-authorize#errors-of-the-user-provider) does not know who is asking |
| `403`  | `ARBAC_ROW_OUT_OF_SCOPE`                                | a [written row](./db-write) would be outside of what the user may write                                    |
| `403`  | `ARBAC_REFERENCE_OUT_OF_SCOPE` `{fields}`               | it points to a row that the user may not see                                                               |
| `403`  | `ARBAC_NESTED_WRITE_NOT_ALLOWED` `{relation}`           | writing through this [relation](./db-relations) is not allowed                                             |
| `403`  | `ARBAC_CONTROL_NOT_ALLOWED` `{control}`                 | this [query control](./db-controls), such as `$groupBy`, is not allowed                                    |
| `403`  | `ARBAC_CONTROL_VALUE_NOT_ALLOWED` `{control}` `{value}` | this value of it is not allowed                                                                            |
| `400`  | `ARBAC_MIXED_REPLACE` `{field}`                         | the rows of one `PUT` differ in a way that a limit cannot handle: send them one by one                     |
| `400`  | `ARBAC_INVALID_QUERY_STRING` `{error}`                  | the query cannot be read                                                                                   |

A row that the user may not see is `404 NOT_FOUND`, just like one that does not exist. The errors of tables themselves are in the [docs of Atscript DB](https://db.atscript.dev/http/errors#all-codes).

## Too many requests {#rate-limit}

| Status | Code                                                          | When                                                                                                        |
| ------ | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `429`  | `RATE_LIMITED` `{policy}` `{limit}` `{window}` `{retryAfter}` | a [rate limit](./rate-limit). `window` and `retryAfter` are seconds; the header `Retry-After` says the same |

## Errors of `UserService` {#user}

In a route of your own, `userAuthErrorToHttp()` makes an HTTP error of them: see [Errors](/user/errors#http-mapping). Their codes are `NOT_FOUND`, `INVALID_CREDENTIALS`, `AOOTH_USER_ALREADY_EXISTS`, `AOOTH_USER_LOCKED`, `AOOTH_USER_INACTIVE`, `AOOTH_USER_POLICY_VIOLATION`, `AOOTH_USER_CAS_EXHAUSTED`, `PASSWORD_IN_HISTORY`, `PASSWORDS_MISMATCH`, `MFA_REQUIRED`, `MFA_INVALID` and `MFA_NOT_CONFIGURED`.

## Texts of the flows {#catalogue}

These are no HTTP errors. They stand in a form or on the last screen, and are here for your [translation](./messages). The English texts are in `AOOTH_MESSAGES`.

| Where                        | Codes                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in                      | `INVALID_CREDENTIALS`, `AOOTH_ACCOUNT_LOCKED`, `INVALID_PASSWORD`, `INCORRECT_PASSWORD`, `SESSION_LIMIT_REACHED`, `PASSKEY_INVALID`                                                                                                                                                                                                                                                                                                       |
| One-time codes               | `AOOTH_INVALID_CODE`, `AOOTH_CODE_EXPIRED`, `AOOTH_TOO_MANY_CODE_ATTEMPTS`, `AOOTH_RESEND_WAIT` `{seconds}`, `AOOTH_RESEND_WAIT_ANOTHER` `{seconds}`, `AOOTH_RESEND_WAIT_CHANNEL` `{seconds}` `{channel}`, `TOTP_RESEND_NOT_APPLICABLE`                                                                                                                                                                                                   |
| Addresses                    | `AOOTH_ADDRESS_REQUIRED`, `AOOTH_INVALID_EMAIL_ADDRESS`, `AOOTH_INVALID_PHONE_NUMBER`, `OTP_DISCLOSURE_EMAIL`, `OTP_DISCLOSURE_PHONE`                                                                                                                                                                                                                                                                                                     |
| Second factors               | `UNKNOWN_MFA_METHOD`, `AOOTH_UNKNOWN_METHOD`, `AOOTH_METHOD_UNAVAILABLE`, `AOOTH_METHOD_NOT_CHANGEABLE`, `KEEP_ONE_MFA_METHOD`, `RECOVERY_CODES_MADE`, `LAST_MFA_METHOD_NOT_REMOVABLE`, `AOOTH_CHOOSE_OPTION`, `ALL_MFA_METHODS_SET_UP`, `NO_MFA_CHANGES`, `MFA_METHOD_TOTP`, `MFA_METHOD_EMAIL`, `MFA_METHOD_SMS`, `MFA_METHOD_PASSKEY`, `MFA_METHOD_ADDED` `{method}`, `MFA_METHOD_UPDATED` `{method}`, `MFA_METHOD_REMOVED` `{method}` |
| Passwords                    | `PASSWORDS_DO_NOT_MATCH`, `PASSWORD_CHANGE_TOO_RECENT`, `PASSWORD_CHANGED`, `PASSWORD_UPDATED_REDIRECTING`, `PASSWORD_UPDATED_STILL_LOCKED`                                                                                                                                                                                                                                                                                               |
| Titles of the password forms | `CHANGE_PASSWORD_HEADING`, `CHANGE_PASSWORD_INTRO`, and for `SET_PASSWORD_`: `EXPIRED`, `RESET`, `INVITE` and `INITIAL`, each with `_HEADING` and `_INTRO`                                                                                                                                                                                                                                                                                |
| Links, sign-up, providers    | `AOOTH_MAGIC_LINK_INVALID`, `SIGNUP_DISABLED`, `AOOTH_ALREADY_HAVE_ACCOUNT`, `AOOTH_ACCOUNT_LINKED`                                                                                                                                                                                                                                                                                                                                       |
| Invites                      | `AOOTH_ACCOUNT_CREATED`, `AOOTH_INVALID_ROLE`, `INVITE_ALREADY_PENDING`, `DUPLICATE_INVITE_REJECTED`, `CHOOSE_USERNAME_TAKEN`, `USERNAME_NOT_ALLOWED`                                                                                                                                                                                                                                                                                     |
| Other apps                   | `AUTHZ_EXPIRED`, `AUTHZ_BROWSER_MISMATCH`, `AUTHZ_FAILED`                                                                                                                                                                                                                                                                                                                                                                                 |
| Buttons                      | `GO_TO_SIGN_IN`, `BACK_TO_SIGN_IN`, `REQUEST_NEW_INVITE`, `AOOTH_BACK`, `AOOTH_GO_NOW`                                                                                                                                                                                                                                                                                                                                                    |

`AOOTH_MESSAGES` also has the texts of the errors above that a flow raises.
