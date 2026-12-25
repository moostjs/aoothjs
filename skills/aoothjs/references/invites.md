# Invites

`auth/invite/start`: somebody with the permission sends an address and roles, the invited person opens a link, sets a password and is signed in. Set-up of table and outlet: [workflows.md](workflows.md#trigger-and-state).

```ts
import { AuthCredential } from "@aooth/auth";
import { AuthWorkflow, ConsentStore, useAuth } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

type Invite = Parameters<AuthWorkflow["duplicateInviteCheck"]>[0];

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ invitableRoles: ["sales", "finance"] }, users, auth, consents);
  }

  // the shop of the person who invites, stored with the invite, read again as `app`
  protected override async resolveInviteContext() {
    return { shop: await this.myShop() };
  }

  // the columns of the new account, also for sign-ups and providers
  protected override prepareUser(invite: { app?: Record<string, unknown> }) {
    return { shop: invite.app?.shop, region: "North", roles: [] };
  }

  // several shops in one table: without this anybody who may invite takes over any open invite
  protected override async duplicateInviteCheck(invite: Invite) {
    const { existingUser, pending, app, resend } = invite;
    const shop = await this.myShop();
    if (app?.shop !== shop) throw new HttpError(403, "This is not your shop");
    const ours = pending?.app?.shop === shop;
    if (resend) return pending && ours ? "resend" : "reject";
    if (!existingUser) return "allow";
    return pending && ours ? "reuse" : "reject";
  }

  private async myShop() {
    return ((await this.users.getUser(useAuth().getUserId())) as User).shop;
  }
}
```

Grants: `.allow("auth.invite", "start")` to invite, `.allow("auth.invite", "assign:sales")` for each role. **Never `.allow("auth.invite", "*")`**: it includes every role of the list.

## Roles

- An invite gives only roles from `invitableRoles`. Not set or `[]`: nobody can pick a role ("Invalid role"), the form has no field for it. Not set also logs one warning.
- **`allowAnyInviteRole: true` without a list: whoever may invite can give every role, `admin` too.**
- With arbac the person also needs `assign:<role>`; without it the list counts as it is.
- `getAvailableRoles()`: a list per person. It then decides alone; `[]` allows none, `undefined` too unless `allowAnyInviteRole` is on.
- `inferAdminRoles({ email, … })`: roles that the server adds. Not checked against the list; but if people can pick roles too, name these in `invitableRoles` as well, for the resend.

## Who may invite

`auth.invite` / `start`; without arbac nobody, until `resolveInvitePermission()` returns `true`. Refused: `401 AOOTH_NOT_AUTHENTICATED`, `403 ARBAC_INSUFFICIENT_PRIVILEGES` (no grant), `403 AOOTH_INVITE_NOT_ALLOWED` (your method). A personal access token may invite too, unless you ask for `useAuth().getAuthContext()?.kind === "session"`.

**An open form works only for the user who opened it** (`403` for others). The permission and the roles are asked again when it is sent; the result of `resolveInviteContext()` is not: check it in `duplicateInviteCheck()`. The form never expires: set `wfStateEncapsulatedTtlMs()` in the `Trigger`.

## Requests

```http
POST /auth/trigger  { "wfid": "auth/invite/start" }
POST /auth/trigger  { "wfs": "…", "input": { "formData": { "email": "carla@shop.example", "roles": ["sales"] } } }
→ { "sent": true, "outlet": "email" }

resend: { "wfs": "…", "input": { "action": "resend", "formData": { "email": "carla@shop.example" } } }
```

- `resolveInviteContext(ctx, start)` gets `input.formData` of the first request: the client can name a shop there. Check it. The value is kept as JSON until the invite is accepted: copy what the account needs in `prepareUser()`.
- The account exists after the invite: not active, without a password. If `prepareUser()` throws, there is no account and no mail.
- More fields: extend `InviteForm` ([forms.md](forms.md#own-forms)); they arrive as `form`.
- Each invite sends a mail. A route of its own for the staff: [flow-steps.md](flow-steps.md#trigger-routes).
- A script has no session: `createUser(address, undefined, columns)`, then `activateAccount(id)`; the person sets the password with "Forgot password".

## Delivery

| `inviteDelivery`           |                                                                |
| -------------------------- | -------------------------------------------------------------- |
| `"outlet-email"` (default) | your `EmailSender` gets the kind `invite.magicLink`            |
| `"deliver"`                | `deliver()` gets `invite-link` with `url`                      |
| `"return-link"`            | nothing is sent; the answer has `data: { inviteLink, userId }` |

- The last two need `` inviteLinkUrl: (token, { userId }) => `https://shop.example/invite?wfs=${token}&uid=${userId}` ``. Without it: `500`, and the account is there already.
- **The link is the account.** With `"return-link"` the person who invites can open it, so the address does not count as proven: no sign-in links, and a factor by email always asks for a code.
- The link works for 7 days. Another time: override `sendInviteEmail(ctx)` with `@StepTTL(ms)` (`@moostjs/event-wf`) and call `super`.
- `inviteUsername: "choose"`: the person picks a name. Needs an `@aooth.user.email` column, or the address belongs to no account.
- People without an address: an own `invite` form whose field `email` takes a user name. Forbid `@` with a pattern, keep an action `resend`, and do not write the value into an email column.

## Again, resend, revoke

|                                      | Invite again                                                                                           | Resend     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------ | ---------- |
| Roles                                | the picked ones, else those of `prepareUser()`, else the old ones: **`roles: []` keeps the old roles** | stay       |
| Columns, `app`, `invitedBy`          | new                                                                                                    | stay       |
| `prepareUser()`, `inferAdminRoles()` | run                                                                                                    | do not run |

Both make a new link and end the old one. Who resends needs the right to give all roles of the invite (nobody can pick a role: the sender may always, others only if `prepareUser()` / `inferAdminRoles()` would give the same roles for them, or `invitableRoles` allows them; else "Invite already pending"). Password, factors and confirmed address of a half-done accept are deleted; a picked user name, consents and your columns stay. If a stranger may have opened the old link, revoke and invite anew.

**Revoke with `users.revokeInvitation(id)`**, never with `deleteUser()`: it deletes only while the invite is open, and returns `false` otherwise. There is no ready route: write one that checks the shop. List: `filter: { "account.pendingInvitation": true }`, and return picked columns, never the row.

## The page of the invited person

Forms: user name (if they pick) → password and consents → second factor → `extraStep` → signed in. `autoLoginOnInvite: false` sends them to `loginUrl`. Last message: `resolveAccept(ctx)` (`confirmationMessage`, `showConfirmation`).

- Until the password is set the link works for everybody who has it. With the password it is used up, and only that browser goes on: keep the newest token in `sessionStorage`, take `wfs` out of the address. Closed the window? Resend.
- Show who has invited: `peekInvite(token, { trigger, users })` → `{ email, roles, invitedBy (id), expiresAt }`, `null` for every link that does not work. Put it on a `@Public()` route with `@RateLimit`. For showing only; to refuse, use `beforeResume` ([flow-steps.md](flow-steps.md#hooks)).
- `410`: `INVITE_REPLACED` (newer mail), `INVITE_CANCELLED`, `INVITE_ALREADY_ACCEPTED`, `INVITE_LINK_USED` (only without a state table), `WF_EXPIRED` (too old or used).
- After `WF_EXPIRED` ask `GET /auth/invite/post-redemption?uid=…`: `200` with the end of a flow when the link was used, `404 INVITE_NOT_FOUND` when it has expired.

Docs: https://aooth.moost.org/moost/invites
