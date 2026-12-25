---
description: Invite the same person again, send the link once more, list open invites and take one back - what each of them changes, and how to keep the shops apart.
---

# Resend, Change and Revoke Invites

An open invite is an account that is not active yet. You can change the invite, send the link once more, or delete it. In each case the old link stops working.

|                                                                  | Invite again                                                                                               | Resend                                  |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| How                                                              | send the [form](./invites#requests) with the same address                                                  | the same form, with the action `resend` |
| Roles                                                            | the picked ones. If none are picked: the `roles` from `prepareUser()`, if there are any, else the old ones | stay                                    |
| Columns from `prepareUser()`                                     | overwritten with what it returns now                                                                       | stay                                    |
| Who has invited, and the [shop of the invite](./invites#context) | the new ones                                                                                               | stay                                    |
| Your methods `prepareUser()`, `inferAdminRoles()`                | run                                                                                                        | **do not run**                          |
| Link                                                             | a new one, for 7 days                                                                                      | a new one, for 7 days                   |

::: tip Roles that disappear
An empty `roles: []` from `prepareUser()` counts as none, so the old ones stay. To change nothing at all, resend.
:::

An account that was accepted cannot be invited again: "User already exists".

## Resend {#resend}

The body needs only the address:

```http
POST /auth/trigger
{ "wfs": "…", "input": { "action": "resend", "formData": { "email": "carla@shop.example" } } }
```

Before that you start the flow, as for a new invite. The form `InviteForm` knows the action but shows no button, because the button belongs next to the name in your list of invites. If the invite does not exist any more, the answer is `410 INVITE_CANCELLED`; if it was accepted a moment ago, `409 AOOTH_USER_ALREADY_EXISTS`. Roles in the request are ignored.

The person who resends must be allowed to give [all the roles](./invites#roles) that the invite has. Otherwise the form says "Invalid role", and nothing is sent. The same counts when somebody invites again and picks none.

If nobody can pick a role, your server gave them, in `prepareUser()` or `inferAdminRoles()`. The person who sent the invite may always resend it. Somebody else may, if your server would give the same roles to an invite of theirs, or if `invitableRoles` lets them give these roles. Otherwise the form says "Invite already pending".

## What a used link leaves behind {#kept}

Perhaps the person has set a password with the old link, and stopped at the second factor. With the new link everything starts over: password, second factors, trusted devices and the confirmed address are deleted. These things stay:

- a [user name](./invite-delivery#username) that was picked
- [consents](./consents) that were saved
- your own columns, also those that [a step of yours](./custom-steps) has written

If the old link may have been in the wrong hands, revoke the invite and make a new one.

## Keep the shops apart {#tenants}

::: danger By default anybody who may invite can take over every open invite
They can resend it, or invite the same address into their own shop, with roles of their choice. If your app has several shops, refuse that:
:::

```ts
// src/sign-in.ts
import { AuthWorkflow, useAuth } from "@aooth/auth-moost";
import { HttpError } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

type Invite = Parameters<AuthWorkflow["duplicateInviteCheck"]>[0];

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async duplicateInviteCheck(invite: Invite) {
    const { existingUser, pending, app, resend } = invite;
    const me = (await this.users.getUser(useAuth().getUserId())) as User;
    // a form that was opened for another shop
    if (app?.shop !== me.shop) throw new HttpError(403, "This is not your shop");
    const ours = pending?.app?.shop === me.shop;
    if (resend) return pending && ours ? "resend" : "reject";
    if (!existingUser) return "allow";
    return pending && ours ? "reuse" : "reject";
  }
}
```

`pending` describes the open invite, with its `app` and `invitedBy`. `app` is that of the new one, from [`resolveInviteContext()`](./invites#context), and was made when the form [was opened](#open-form). If your managers have several shops, compare `app.shop` with your list of them instead of `me.shop`. A refused invite shows "Invite already pending" or "User already exists" on the form.

The text tells a manager of another shop that the address is known. You cannot avoid that: one address has one account in the whole app.

## Let an open form end {#open-form}

The form for a new invite works only for the user who opened it (`403` for others). When it is sent, the right to invite and the roles are asked again. The shop is not: it stays the one from when the form was opened. And the form never expires, so somebody who has moved to another shop could still invite into the old one.

Give such forms an end, with this method in your [`Trigger`](./flow-setup#trigger). It counts for the login form too:

```ts
protected override wfStateEncapsulatedTtlMs() {
  return 30 * 60_000; // half an hour
}
```

The shop is checked again by the class above. For a check of the whole context, override `resolveInvitePermission(ctx)`: it is asked when the form is opened and again when it is sent, and `ctx.admin?.app` is then what `resolveInviteContext()` returned at the opening.

## Revoke {#revoking-an-invite}

`users.revokeInvitation(id)` deletes the account, but only while it is open. There is no ready route. Write one, with a check of the shop:

```ts
// src/invites.ts
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { useAuth, userAuthErrorInterceptor } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Get, HttpError, Post } from "@moostjs/event-http";
import { Controller, Intercept, Param } from "moost";
import { db } from "./db";
import { User } from "./shop.as";

@Controller("invites")
@ArbacResource("auth.invite")
@Intercept(userAuthErrorInterceptor) // an unknown id is a 404
export class InvitesController {
  constructor(private readonly users: UserService<User>) {}

  @Get("")
  @ArbacAction("list")
  async list() {
    const me = await this.users.getUser(useAuth().getUserId());
    const open = await db.getTable(User).findMany({
      filter: { shop: me.shop, "account.pendingInvitation": true },
    });
    return open.map(({ id, username, roles }) => ({ id, username, roles }));
  }

  @Post(":id/revoke")
  @ArbacAction("revoke")
  async revoke(@Param("id") id: string) {
    const me = await this.users.getUser(useAuth().getUserId());
    const invited = await this.users.getUser(id);
    if (invited.shop !== me.shop) throw new HttpError(404, "Not found");
    if (!(await this.users.revokeInvitation(id))) {
      throw new HttpError(409, "This invite was accepted already");
    }
    return { ok: true };
  }
}
```

The roles need the two actions: `.allow("auth.invite", "list")` and `.allow("auth.invite", "revoke")`. The link then answers `410 INVITE_CANCELLED`.

- **Do not use `deleteUser()`.** It also deletes an account that was accepted one second ago.
- `revokeInvitation()` returns `false` when the invite was accepted, or when something else changed the account at the same moment. Then nothing is deleted.
- Without `@aooth/arbac-moost` every signed-in user can call these routes. Add a rule of your own.
- Never return the whole row in the list: it has the hash of the password in it.

A [store of your own](/user/store-custom) must support `delete(id, { expectedVersion })`. Otherwise an accepted account can be deleted in a rare case.

## Next steps

- [Invites](./invites)
- [The Invitee's Page](./invite-accept): what a replaced or revoked link answers
