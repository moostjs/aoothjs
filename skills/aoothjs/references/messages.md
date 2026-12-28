# Texts, languages, error codes

## Translate

```ts
// src/texts.ts, imported in main.ts before the server listens
import { setTranslator } from "moost";

setTranslator({
  en: {}, // the language of the built-in texts comes first
  de: {
    // errors and messages: by code
    INVALID_CREDENTIALS: "Name oder Passwort ist falsch",
    AOOTH_RESEND_WAIT: "Bitte noch {seconds} Sekunden warten.",
    // everything in a form: by the English text
    Username: "Benutzername",
    "Code sent to {recipient}.": "Code an {recipient} gesendet.",
  },
});
```

- The language comes from `Accept-Language` (other ways: https://moost.org/moost/i18n). In the front end once: `provideAsLocale(() => lang.value)` (`@atscript/vue-form`) or `<AsLocaleProvider locale>` (`@atscript/react-form`).
- Lists of codes and English texts: `AOOTH_MESSAGES` (flows), `AOOTH_HTTP_MESSAGES` (routes) from `@aooth/auth-moost`; `PASSWORD_POLICY_MESSAGES`, `USER_AUTH_ERROR_MESSAGES` from `@aooth/user`; `RATE_LIMIT_MESSAGES` from `@aooth/auth`; `ARBAC_MESSAGES` from `@aooth/arbac-moost`; `WF_TRIGGER_ERRORS` from `@moostjs/event-wf` (another shape: `{ WF_EXPIRED: { status, message } }`; do not forget it, `WF_EXPIRED` is the most frequent error of a flow). Texts of the forms: `src/atscript/models/forms.as` in `@aooth/auth-moost`.
- Other English wording for the app: option `messages` of `AuthWorkflow`, a map or `(code, params) => text | undefined`. Only for the codes of the flows. **It counts for all languages**, before the translator (in the body of an HTTP error the translator wins). With several languages use only the translator.
- `resolveSetPasswordCopy()`, `resolveAccept()`, `resolveOtpDisclosure()` return texts that are shown as they are.
- In steps of your own use `this.msg("INVALID_CREDENTIALS")` for a built-in text, not English in the code.
- In own forms write whole sentences with `t("Code sent to {recipient}.", { … })`.
- Password rules have two texts: `PP_MIN_LENGTH` (error) and `PP_MIN_LENGTH_DESCRIPTION` (list), and so on. A rule of your own with a `code`: register both with `registerMessages()` of `moost`.
- `checkPolicies()` and `getTransferablePolicies()` return English texts. In a request: `policies.filter((p) => !p.passed).map((p) => translatePolicyTexts(p).errorMessage)`, from `@aooth/auth-moost`. It returns a copy with `description` and `errorMessage` translated.
- **Everything passed to `registerMessages()` is sent to the browser.** Codes are shared by the whole process: use a prefix, `SHOP_…`.
- Mails: `message.locale` in `deliver()`, `locale` in the `EmailSender`. An invite has the language of the person who invites.
- `NOT_FOUND`, `INVALID_CREDENTIALS`, `RATE_LIMITED` are shared with other libraries: translate them neutrally.

## Error codes

`{ statusCode, error, code, message, params? }`. **Decide by `code`, never by text.** Each `4xx` of Aooth has a code, a `5xx` has none (see the log). A wrong password in a flow is no HTTP error: status `201`, `context.errors`.

| Status      | Code                                                                                                                                                       | Meaning, what to do                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `401`       | `AOOTH_AUTH_REQUIRED`, `AOOTH_NOT_AUTHENTICATED`                                                                                                           | nobody is signed in                                                                      |
| `401`       | `AOOTH_CREDENTIAL_INVALID`                                                                                                                                 | refresh, then try once more                                                              |
| `401`       | `MISSING_REFRESH_TOKEN`, `INVALID_REFRESH_TOKEN`                                                                                                           | to the login page                                                                        |
| `403`       | `AOOTH_SESSION_REQUIRED`                                                                                                                                   | only the person in the browser may do this                                               |
| `403`       | `AOOTH_SCOPE_REQUIRED`                                                                                                                                     | the token of an app does not have this [scope](authorization-server.md#limit-the-tokens) |
| `410`       | `WF_EXPIRED`, `WF_INVALID_TOKEN`, `SIGN_IN_AGAIN`, `PASSWORD_CHANGED_SIGN_IN_AGAIN`                                                                        | the run is over: start again                                                             |
| `403`       | `AOOTH_WORKFLOW_NOT_ALLOWED`, `AOOTH_WORKFLOW_RESUME_NOT_ALLOWED`                                                                                          | the [route](flow-steps.md#trigger-routes) does not run this flow                         |
| `400`/`404` | `WF_MISSING`, `WF_INVALID` / `WF_NOT_FOUND`                                                                                                                | wrong request                                                                            |
| `403`       | `AOOTH_ACCOUNT_CANNOT_SIGN_IN`, `AOOTH_ACCOUNT_NOT_ACTIVE`                                                                                                 | locked or deactivated just before the end                                                |
| `429`       | `AOOTH_CODE_LIMIT_REACHED`                                                                                                                                 | too many wrong codes: wait                                                               |
| `429`       | `RATE_LIMITED`                                                                                                                                             | header `Retry-After`                                                                     |
| `400`       | `UNKNOWN_SSO_PROVIDER`, `TOTP_NOT_CONFIGURED`, `AOOTH_MISSING_UID`, `LOGOUT_OTHERS_REQUIRED` (`DELETE /auth/sessions` without `?others=true`)              | wrong request                                                                            |
| `403`       | `AOOTH_INVITE_NOT_ALLOWED`                                                                                                                                 |                                                                                          |
| `409`       | `AOOTH_USER_ALREADY_EXISTS`                                                                                                                                |                                                                                          |
| `410`/`404` | `INVITE_REPLACED`, `INVITE_CANCELLED`, `INVITE_LINK_USED`, `INVITE_ALREADY_ACCEPTED` / `INVITE_NOT_FOUND`                                                  | [invites.md](invites.md)                                                                 |
| `401`/`403` | `NO_CURRENT_SESSION` / `AOOTH_SESSIONS_NOT_ALLOWED`                                                                                                        | session pages                                                                            |
| `404`/`409` | `LINKED_IDENTITY_NOT_FOUND`, `AOOTH_UNKNOWN_PROVIDER` / `LAST_SIGN_IN_METHOD`                                                                              | [oauth.md](oauth.md), [passkeys.md](passkeys.md)                                         |
| `403`       | `ARBAC_INSUFFICIENT_PRIVILEGES`, `ARBAC_FORBIDDEN`                                                                                                         | no grant for this route, or in your code                                                 |
| `401`       | `ARBAC_NOT_AUTHORIZED`                                                                                                                                     | the user provider does not know who is asking                                            |
| `403`       | `ARBAC_ROW_OUT_OF_SCOPE`, `ARBAC_REFERENCE_OUT_OF_SCOPE`, `ARBAC_NESTED_WRITE_NOT_ALLOWED`, `ARBAC_CONTROL_NOT_ALLOWED`, `ARBAC_CONTROL_VALUE_NOT_ALLOWED` | [db-controllers.md](db-controllers.md)                                                   |
| `400`       | `ARBAC_MIXED_REPLACE`, `ARBAC_INVALID_QUERY_STRING`                                                                                                        | the same                                                                                 |

A row that the user may not see is `404 NOT_FOUND`. `/auth/authorize` and `/auth/token` answer in the format of OAuth ([authorization-server.md](authorization-server.md)). Errors of `UserService`: [user.md](user.md).

Docs: https://aooth.moost.org/moost/messages · https://aooth.moost.org/moost/error-codes
