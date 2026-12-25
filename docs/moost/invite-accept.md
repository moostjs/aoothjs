---
description: What happens after a click on an invite link - the forms, showing who has invited and to what, keeping the token safe in the browser, and the errors of old and used links.
---

# The Invitee's Page

The link of an [invite](./invites) opens a page of yours, for example `/invite?wfs=…&uid=…`. The page sends the token, and shows the forms that come back:

```http
POST /auth/trigger
{ "wfs": "store.4f0c…" }
```

|     | Form                                                            | Shown                                                       |
| --- | --------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | a user name                                                     | if you let people [pick one](./invite-delivery#username)    |
| 2   | "Welcome — set your password", with open [consents](./consents) | always                                                      |
| 3   | a second factor                                                 | as [your rule](./mfa-policy) says. By default it is offered |
| 4   | [your own step](./custom-steps)                                 | if you have one                                             |

Then the account is active, and the person is signed in. The answer has the message "Your account has been created."

```ts
super({ autoLoginOnInvite: false, loginUrl: "/sign-in" }, users, auth, consents);
```

With `autoLoginOnInvite: false` the browser goes to `loginUrl` instead. To change the message, or to leave it out, override `resolveAccept()`: start from `super.resolveAccept(ctx)`, and set `confirmationMessage` or `showConfirmation`. After all of it comes [`afterInvitationAccepted()`](./flow-hooks).

`/auth/trigger` is public, because nobody is signed in yet. The link is what counts, so an invite can be accepted in any browser.

## Show who has invited {#peek-invite}

"Ben invites you to the North shop as sales" is better than a bare password form. `peekInvite()` reads the link without using it. Make a route:

```ts
// src/invite-info.ts
import { peekInvite, Public, RateLimit, WfTriggerProvider } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Get, HttpError, Query } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("invite")
export class InviteInfoController {
  constructor(
    private readonly trigger: WfTriggerProvider,
    private readonly users: UserService,
  ) {}

  @Get("info")
  @Public()
  @RateLimit("30/5m", { id: "invite-info" })
  async info(@Query("wfs") token?: string) {
    const invite = token && (await peekInvite(token, { trigger: this.trigger, users: this.users }));
    if (!invite) throw new HttpError(404, "This invite does not work any more");
    const by = invite.invitedBy && (await this.users.findByIdentifier(invite.invitedBy));
    return { ...invite, invitedBy: by ? by.username : undefined };
  }
}
```

It returns `email`, `roles`, `invitedBy` (an id, here turned into a name) and `expiresAt` in milliseconds. For every link that does not work it returns `null`: too old, replaced, revoked, used, or no invite at all.

For flows of your own, `trigger.peek(token)` returns the whole stored state. Never send it to a client as it is.

::: warning For showing, not for deciding
The invite can change between this request and the next one. To refuse an invite for a reason of your own, use [`beforeResume`](./trigger-hooks#before-resume).
:::

## Until the password, and after it {#after-the-password}

**Until the password is set** the link works for everybody who has it, as often as they like, until it expires. A refused password or a missing consent changes nothing.

**With the password** the link is used up. Only the browser that sent it can go on, with the token from that answer. Somebody who finds the mail later cannot change the password, set up a second factor, or get in. If two people send a password at the same moment, one wins.

If the person closes the window after that, before the end, the account is not active, and the link is dead. Somebody has to [send a new one](./invite-resend#resend).

::: warning A reload must not send the dead link
Keep the newest token in `sessionStorage`, and take `wfs` out of the address after the first answer. The token after the password can sign the person in, so do not put it into the address either.
:::

`<AsWfForm>` does both, with `persist-token="session"` and the event `link-used`. See [Render the Forms](./spa-components) and the [client docs](https://ui.atscript.dev/workflows/client).

## When the link does not work {#errors}

| Answer                               | What happened                                                                                       |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `410 INVITE_REPLACED`                | the person was invited again, and has a newer mail                                                  |
| `410 INVITE_CANCELLED`               | the invite was [revoked](./invite-resend#revoking-an-invite)                                        |
| `410 INVITE_ALREADY_ACCEPTED`        | it was accepted in another window meanwhile                                                         |
| `410 INVITE_LINK_USED`               | the password was set with it already. Only if you have [no table for the state](./flow-setup#state) |
| `410 WF_EXPIRED`                     | the link is older than 7 days, or was used already                                                  |
| `410 PASSWORD_CHANGED_SIGN_IN_AGAIN` | an administrator set another password meanwhile. The account is active: sign in with that one       |

The codes are in the body, next to a text for the user. [Error Codes](./error-codes) has all of them.

### A used link {#used-link}

People keep the mail, and click again next month. The answer is then `WF_EXPIRED`, which does not help them. Ask with the `uid` from the address:

```http
GET /auth/invite/post-redemption?uid=8c1f…
```

| Answer                                                                  | Meaning                                                  |
| ----------------------------------------------------------------------- | -------------------------------------------------------- |
| `200`, "This invite was already accepted.", with a button to `loginUrl` | the account is active                                    |
| `200`, "This invitation link has already been used. …"                  | the password is set, but the rest is open                |
| `404 INVITE_NOT_FOUND`                                                  | the link has really expired, or there is no such account |

The answer has the form of the end of a flow, so the same component shows it. Somebody who knows an id can find out whether it was accepted. To switch the route off, see [Change the Bundled Routes](./extend-routes#no-invites).

## Next steps

- [Resend, Change and Revoke Invites](./invite-resend)
- [Two-Factor Sign-In](./mfa-policy#pre-seeded-enrolment): no second code after an invite
- [Run Code After Sign-In or Signup](./flow-hooks)
