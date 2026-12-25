---
description: What happens when a Google address belongs to an existing account, and how a signed-in user connects, lists and disconnects provider accounts - with the protection it needs.
---

# Connect Provider Accounts

A user with a password can also sign in with Google, once the two accounts are connected. That happens in two ways: during a sign-in with Google, or from the settings page.

## The address has an account already {#needs-link-interactive-account-completion}

Ana has an account with `ana@shop.example`. She clicks "Continue with Google" for the first time, and Google names the same address. Aooth does not trust that alone. It asks for a proof that the account is hers:

| Her account has                                              | She must enter                                                  |
| ------------------------------------------------------------ | --------------------------------------------------------------- |
| a password                                                   | that password                                                   |
| no password, but a confirmed email or phone as second factor | a code that is sent **there**, never to the address from Google |
| neither                                                      | nothing helps: the sign-in fails with `/login?error=oauth`      |

After the proof the accounts stay connected, and the next click on the button signs her in at once. You need no code for this: the [callback page](./oauth-callback) shows the forms.

- The proof counts only in the browser that came back from Google, for ten minutes.
- A wrong password counts towards the [lock](./lockout), as in every sign-in.
- "Cancel" ends the sign-in. Nothing is connected, and no account is made.
- Your own forms go into the slots [`proveControl` and `proveControlOtp`](./forms).

You can [change this rule](/idp/account-resolution#policy). Read there first why the convenient one is dangerous.

## Connect from the settings page {#connect}

::: danger The route asks for no password
Whoever sits at Ana's unlocked laptop for a minute can connect **their own** Google account to hers. They can then sign in as Ana for ever, also after she has changed her password and signed out everywhere. Aooth sends her a [notice](#notice). Also ask for a fresh sign-in, as this class does:
:::

```ts
// src/accounts.controller.ts
import { OAuthController, useAuth } from "@aooth/auth-moost";
import { useResponse } from "@wooksjs/event-http";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller("auth/oauth")
export class AccountsController extends OAuthController {
  override async link(provider: string, redirect: string | undefined) {
    const auth = useAuth();
    if (auth.isAuthenticated()) {
      const sessions = await auth.listSessions();
      const here = sessions.find((s) => s.sessionId === auth.getSessionId());
      if (!here || Date.now() - here.createdAt > 10 * 60_000) {
        const response = useResponse();
        response.status = 302;
        response.setHeader("location", "/login?again=1");
        return "";
      }
    }
    return super.link(provider, redirect);
  }
}
```

Register it in place of `OAuthController`. Who signed in more than ten minutes ago must do it again first; a refresh does not count as a sign-in. With JWT the list of sessions is empty, so nobody can connect anything.

The button on the page is a **navigation**, no `fetch`, because the answer leads the browser to Google:

```ts
import { api } from "./api";

export async function connect(provider: string) {
  const status = await api("/auth/status"); // renews the session, if it is needed
  if (status.ok) location.assign(`/auth/oauth/${provider}/link?redirect=/settings`);
}
```

Google sends the browser to the [callback page](./oauth-callback), the same one as for a sign-in. There the account is connected, and the browser goes on to `/settings`.

- Only a sign-in may connect something. For a personal access token, or the token of another app, the answer is `403 AOOTH_SESSION_REQUIRED`. The class above sends them to the login page instead.
- The session that started must still be alive at the end. After a sign-out, or in the session of somebody else, nothing is connected: `401` or `403`.
- If only the access token ran out meanwhile, it works in a store that [lists sessions](/auth/stores). With JWT the answer is a `401`, and the callback page [refreshes and sends the same again](./oauth-callback#rules).
- If the Google account belongs to another user already, the browser ends at `/login?error=oauth`.
- An app that keeps its tokens itself and sends them in a header cannot use this route: a navigation has no header.

A provider with [`emailDomains`](./company-sign-in#accounts) can be connected only by a user whose account has the address that it names, as user name or in the column of the address. For everybody else the browser ends at `/login?error=oauth`.

::: danger Any page can start this route
It is a `GET`, and the browser sends the cookie along. Whoever controls a provider can use that to connect an identity of their own to the account of a user who opens a link. Google, GitHub and Apple do not do that. For a provider that belongs to somebody else, always set `emailDomains`.
:::

### The notice {#notice}

After each new connection from this page, [`deliver()`](./flow-setup#deliver) gets a message of the kind `security-alert`, with the `reason` `account-linked`, and `provider` and `email` of the new account in `context`. It goes to the [proven address](./devices#security-notices) of the user. A user without one gets nothing. If sending fails, the connection stays, and the log has the error.

Write in the mail where to disconnect it.

## List and disconnect {#manage}

| Route                                       | Answer                                   |
| ------------------------------------------- | ---------------------------------------- |
| `GET /auth/oauth/identities`                | the connected accounts, the oldest first |
| `GET /auth/oauth/:provider/link?redirect=…` | `302` to the provider                    |
| `DELETE /auth/oauth/:provider/:subject`     | `{ "ok": true }`                         |

```json
[
  {
    "provider": "google",
    "subject": "110169484474386276334",
    "linkedAt": 1798174610747,
    "lastLoginAt": 1798174610750,
    "email": "ana@shop.example",
    "emailVerified": true
  }
]
```

`provider` and `subject` go into the address of the `DELETE`, encoded with `encodeURIComponent()`.

**Disconnecting ends all sessions of the user**, also this one, because one of them may have come from that account. A sign-in with it that still waits at a form cannot be finished. Send the user to the login page afterwards.

| Error                           | When                                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `404 LINKED_IDENTITY_NOT_FOUND` | the user has no such account                                                                                                |
| `404 AOOTH_UNKNOWN_PROVIDER`    | you have no such provider                                                                                                   |
| `409 LAST_SIGN_IN_METHOD`       | it is the only one, the user has no [passkey](./passkeys), and never chose a password. Let them [set one](./recovery) first |

The routes belong to the signed-in user and need no [permission](./arbac-authorize). Any kind of token can read the list.

## After an account was stolen {#after-a-takeover}

A new password and "sign out everywhere" do **not** disconnect anything, and do not remove [passkeys](./passkeys#lost-device). Look at the connected accounts too, or remove them all:

```ts
import { accounts } from "./providers";

export async function disconnectAll(userId: string) {
  return accounts.deleteAllForUser(userId); // how many there were
}
```

Do this only for users with a password: others lose their way in. Call it also when you delete a user, because the table does not follow the user table by itself.

## Next steps

- [Which Account a Sign-In Gets](/idp/account-resolution)
- [Active Sessions Page](./sessions)
- [Send notices](./flow-setup#deliver)
