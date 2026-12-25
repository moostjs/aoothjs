---
description: The six ready flows of Aooth - sign-in, sign-up, invite, forgotten password, change password and second factors - and how a client talks to them over HTTP.
---

# Sign-In Flows

A flow is a [workflow of Moost](https://moost.org/wf/) that asks the user for one thing after the other: name and password, a code, a new password. The server leads. It answers each request with the next form, and at the end with a session. The class `AuthWorkflow` has six flows ready. You register it once, or [your subclass](./flow-setup), and change only what is different in your app.

| Flow                                  | Id                          | Route                        | By default                                            |
| ------------------------------------- | --------------------------- | ---------------------------- | ----------------------------------------------------- |
| [Sign-in](./login)                    | `auth/login/flow`           | `POST /auth/trigger`         | on                                                    |
| [Forgotten password](./recovery)      | `auth/recovery/flow`        | `POST /auth/trigger`         | on; needs a way to [send codes](./flow-setup#deliver) |
| [Sign-up](./signup)                   | `auth/signup/flow`          | `POST /auth/trigger`         | off                                                   |
| [Invite](./invites)                   | `auth/invite/start`         | `POST /auth/trigger`         | on for users with the permission                      |
| [Change password](./change-password)  | `auth/change-password/flow` | `POST /auth/change-password` | on for users with the permission                      |
| [Manage second factors](./manage-mfa) | `auth/add-mfa/flow`         | `POST /auth/add-mfa`         | on for users with the permission                      |

::: warning Without permissions in the app
If you do not use `@aooth/arbac-moost`, every signed-in user may change their own password and second factors, and nobody may invite.
:::

## One sign-in over HTTP {#over-http}

All bodies are JSON. The client starts the flow by its id, and gets a form and a token:

```http
POST /auth/trigger
{ "wfid": "auth/login/flow" }
```

```json
{
  "wfs": "encapsulated.hR2b…",
  "inputRequired": {
    "payload": { "id": "LoginCredentialsForm", … },
    "context": { … }
  }
}
```

It sends the answers with the token:

```http
POST /auth/trigger
{ "wfs": "encapsulated.hR2b…", "input": { "formData": { "username": "ana", "password": "correct horse" } } }
```

If more is needed, the next form comes. If not, this is the end:

```json
{ "finished": true, "data": { "userId": "8c1f…", "accessExpiresAt": 1798174721135 } }
```

- The tokens of the session are in cookies. An app without cookies finds them in `data`: [Cookies and CSRF](./cookies).
- **Always send the newest `wfs`.** It changes during a flow, and an old one may be refused.
- A button of a form is `"input": { "action": "forgotPassword" }`, if needed together with `formData`.
- A wrong answer is no error of HTTP: the same form comes again, with the messages in `context.errors`: one per field, and `__form` for the whole form. Every form, and the end, has the status `201`.
- `410` with `WF_EXPIRED` means that the token is used up or too old. Start the flow again. See [Error Codes](./error-codes).

In a browser you do not write this yourself: ready components for Vue and React [render the forms](./spa-components).

## Set up and change

- [Set Up the Flows](./flow-setup): messages, a store, options
- [Change What a Flow Asks](./flow-policies): your rules, by user or role

## Sign-in

- [Sign-In](./login): the order of the forms, and what ends a sign-in
- [Failed Sign-Ins and Locks](./lockout)
- [One-Time Codes](./codes): their limits
- [Sign-In and Recovery by Link](./magic-link-flow)
- [Password Recovery](./recovery) and [Phone Numbers as Login](./recovery-and-handles)
- [Self-Signup](./signup)
- [Change Password](./change-password)
- <span id="consent-collection-—-consentstore"></span>[Terms and Consents](./consents)

## Two-factor

- [Two-Factor Sign-In](./mfa-policy): who needs it, and what it protects
- [Drop an MFA Method](./mfa-change-policy)
- [Let Users Manage MFA](./manage-mfa)
- [Trusted and Known Devices](./devices)
- [Ask Again on Suspicious Sign-Ins](./risk-step-up)

## Your own code

- [Run Code After Sign-In or Signup](./flow-hooks)
- [Add Steps of Your Own](./custom-steps)
- [Trigger Routes](./trigger), [Hooks of a Trigger Route](./trigger-hooks) and [The Token of a Run](./flow-tokens)
- [Messages and Languages](./messages)
