---
description: Invite people to your app by email - who may invite, which roles they may give, fields of your own on the form, the shop of the new account, and accounts made by a script.
---

# Invites

Somebody with the permission types an email address and picks roles. The invited person gets a link, sets a password, and has an account. Here managers invite people into their own shop:

```ts
// src/sign-in.ts
import { AuthCredential } from "@aooth/auth";
import { AuthWorkflow, ConsentStore, useAuth } from "@aooth/auth-moost";
import { UserService } from "@aooth/user";
import { Controller, Inherit } from "moost";
import type { User } from "./shop.as";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ invitableRoles: ["sales", "finance"] }, users, auth, consents);
  }

  // asked when the invite starts: the shop of the person who invites
  protected override async resolveInviteContext() {
    const me = (await this.users.getUser(useAuth().getUserId())) as User;
    return { shop: me.shop };
  }

  // the columns of the new account
  protected override prepareUser(invite: { app?: Record<string, unknown> }) {
    return { shop: invite.app?.shop, region: "North", roles: [] };
  }
}
```

```ts
// a role that may invite, and may give one role
import { defineRole } from "@aooth/arbac";

const manager = defineRole()
  .id("manager")
  .allow("auth.invite", "start")
  .allow("auth.invite", "assign:sales")
  .build();
```

`shop` is a column of [your user table](/guide/atscript-db), as `region` is. With more than one shop you also need the check from [Keep the shops apart](./invite-resend#tenants): without it a manager can take over the open invites of another shop. The link goes out through the mail outlet of [Set Up the Flows](./flow-setup#trigger), or [in another way](./invite-delivery).

## Which roles may be given {#roles}

An invite gives only the roles that you list in `invitableRoles`. Without the option, or with an empty list, nobody can pick a role: the form has no field for it, and a request by hand is refused.

With permissions in the app, the person who invites also needs `assign:<role>` for each role. So a manager can hand out `sales`, and nothing else.

::: danger Two ways to let people make administrators
- `allowAnyInviteRole: true` instead of a list: whoever may invite can then give every role, `admin` too.
- `.allow("auth.invite", "*")`: that includes `assign:` for every role in your list.
:::

- With the list and only the grant `start`, the person can invite, but give no role.
- Without `@aooth/arbac-moost` the list counts as it is, for everybody who may invite.
- For a list that depends on the person, override `getAvailableRoles()`. It then decides alone: `invitableRoles` and the `assign:` grants are not asked. An empty list allows none, and so does `undefined`, unless `allowAnyInviteRole` is on.
- A role that is not allowed is refused on the form with "Invalid role".

To give the roles on the server instead, return `{ collectRoles: false }` from `resolveAdminForm()`. Submitted ones are then ignored:

```ts
protected override resolveAdminForm() {
  return { collectRoles: false };
}

protected override inferAdminRoles(invite: { email: string }) {
  return invite.email.endsWith("@finance.shop.example") ? ["finance"] : ["sales"];
}
```

What `inferAdminRoles()` returns is added to the picked roles, and is **not** checked against the list. When people can pick roles too, put these roles into `invitableRoles` as well: whoever [resends an invite](./invite-resend#resend) must be allowed to give all of its roles.

## Who may invite {#who}

With permissions: whoever has `auth.invite` / `start`. Without them nobody, until you decide:

```ts
protected override async resolveInvitePermission() {
  const me = (await this.users.getUser(useAuth().getUserId())) as User;
  return me.username === "ben";
}
```

It is asked when the invite starts and when the form is sent. A stranger gets `401 AOOTH_NOT_AUTHENTICATED`. Somebody who may not gets a `403`: `AOOTH_INVITE_NOT_ALLOWED`, or `ARBAC_INSUFFICIENT_PRIVILEGES` when the grant is missing.

A [personal access token](/auth/api-tokens) of such a person may invite too, for example in a script. If only people may, add `useAuth().getAuthContext()?.kind === "session"` to the rule.

## The requests {#requests}

```http
POST /auth/trigger
{ "wfid": "auth/invite/start" }
```

The answer has the form, with the roles that may be picked. Then:

```http
POST /auth/trigger
{ "wfs": "…", "input": { "formData": { "email": "carla@shop.example", "roles": ["sales"] } } }
```

The answer is `{ "sent": true, "outlet": "email" }`. The account exists from now on. It is not active, and has no password that anybody knows. An address with an account gets "User already exists" on the form. One with an open invite is [invited again](./invite-resend).

Every invite sends a mail. [Limit](./rate-limit) the route if you [make your own](./trigger#invites).

## Ask for more {#form}

Give the form more fields. [Replace a Form](./forms#add-a-field) has the example with a `region`, and the plugins. Repeat [`@wf.context.pass 'public'`](https://ui.atscript.dev/workflows/context#let-a-key-through) above your form, or it gets no list of roles. The new fields arrive in every method below as `form`, checked by the rules of the form.

## The shop of the invite {#context}

`resolveInviteContext()` returns what belongs to this invite. Its second argument is what the client sent with the first request, in `input.formData`. If managers have several shops, the client says which one, and you **check** it:

```ts
protected override async resolveInviteContext(ctx: AuthWfCtx, start?: Record<string, unknown>) {
  const shop = String(start?.shop ?? "");
  if (!(await shops.isManager(shop, useAuth().getUserId()))) {
    throw new HttpError(403, "This is not your shop");
  }
  return { shop };
}
```

The value stays on the server, and arrives in the methods below as `app`. It is stored as JSON with the open invite, so return texts, numbers and plain objects. When the invite is accepted, it is deleted: copy what the account needs into columns, with `prepareUser()`.

The shop is decided when the form is opened, not when it is sent. Read [Let an open form end](./invite-resend#open-form).

## The columns of the account {#prepare-user}

`prepareUser()` gets the invite, and returns columns:

| Field       |                               |
| ----------- | ----------------------------- |
| `email`     | the invited address           |
| `roles`     | the roles so far              |
| `app`       | from `resolveInviteContext()` |
| `form`      | the extra fields of your form |
| `invitedBy` | id of the person who invites  |

It runs before the account is written. Return every column that your table requires, also `roles: []` when nobody picked one. Picked roles win over the ones that you return. If it throws, there is no account, and no mail.

::: warning It is not only for invites
The same method serves the [sign-up](./signup#prepare-user) and the first sign-in with a [provider](./oauth). There `app`, `form` and `invitedBy` are missing, and `email` may be. In the example above such an account would have no shop.
:::

## Accounts from a script {#script}

An invite needs somebody who is signed in. A script or a job makes the account itself:

```ts
const carla = await users.createUser("carla@shop.example", undefined, {
  shop: "north-1",
  region: "North",
  roles: ["sales"],
});
await users.activateAccount(carla.id);
```

The account has no password. Carla sets one with [Forgot password](./recovery), if her address is the user name or in the [email column](/guide/atscript-db#email-and-phone).

## More about invites {#more}

- [Deliver the Invite Link](./invite-delivery): mail, your own way, or a link to copy. <span id="invites-without-email"></span>Also for people without an email address.
- <span id="re-invites"></span><span id="revoking-an-invite"></span>[Resend, Change and Revoke Invites](./invite-resend)
- <span id="peek-invite"></span><span id="after-the-password"></span>[The Invitee's Page](./invite-accept): what the link shows, and its errors
