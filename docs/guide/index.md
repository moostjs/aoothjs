---
description: The words that the Aooth documentation uses - user and login name, session, flow, role, permission, scope, guard and store.
---

# Core Concepts

These are the words the rest of the documentation uses. This is what happens to a request:

```text
GET /orders/query
      │
      ▼
   guard ───────────── who is it?           no session: 401
      │
      ▼
   permission check ── may the role do it?  no: 403
      │  scope
      ▼
   your controller ─── only the rows and columns of the scope
```

## User and login name

A user is a row in your user table, with columns of Aooth, such as the password hash, and your own. The `id` never changes, and everything else points to it: sessions, permissions, your orders. A **login name** is what somebody types to sign in: the `username`, and also the email address or phone number if you [mark these columns](/guide/atscript-db#email-and-phone).

## Session, access token, refresh token

A **session** is one sign-in on one device. The **access token** goes with each request and lives for a short time, one hour by default. The **refresh token**, if you [turn it on](/auth/refresh), gets a new pair when the access token has expired, so that nobody has to type the password again. In a browser both are [cookies](/moost/cookies) that scripts cannot read. See [Sessions and Tokens](/auth/).

## Flow

[A flow](https://moost.org/wf/) is a process with several steps that the server leads: sign-in, sign-up, invite, forgotten password, change password, second factors. It stops where it needs input, answers with a **form**, and goes on when the form comes back. The class `AuthWorkflow` has all of them. You change a flow by [overriding a method](/moost/flow-policies). See [Sign-In Flows](/moost/workflows).

## Role and permission

A **role** is a name such as `sales`, with a list of rules. A rule allows or denies an **action** on a **resource**, for example `query` on `orders`. A user can have several roles, and what no role allows is refused. Roles are written in code; the user row only has their names. See [Permissions](/arbac/).

## Attribute

An attribute is a column of the user that rules may read, for example the region or the shop. You mark it with `@arbac.attribute` in the user model. See [Roles and Attributes of a User](/moost/atscript).

## Scope

A scope is the second half of an allowed action: on which rows, and with which columns. It is a function of the user's attributes:

```ts
const scope = (user: { region: string }) => ({
  filter: { region: user.region }, // rows
  projection: { margin: 0 }, // every column except this one
});
```

A rule without a scope means every row and every column. See [Tables with Permissions](/moost/db-controllers).

::: warning Your own routes apply the scope themselves
The controllers for tables, `AsArbacDbController` and its relatives, apply it for you. In a route of your own, the check only says yes or no, and the scope is there [for you to use](/moost/db-custom-routes).
:::

## Guard

[The guard](https://moost.org/webapp/guards), `authGuardInterceptor()`, reads the token of each request and finds the user. Routes are closed unless you mark them with `@Public()`. Behind it, `arbacAuthorizeInterceptor` checks the permission. Both are [installed once](/moost/setup) for the whole app. See [Require a Signed-In User](/moost/auth-guard).

## Store

A store is where something is kept: users, sessions, flows that wait for input, counters of the rate limits. Each has a version in memory for tests, and one for a database or Redis. Your choice decides whether you can [end a session](/auth/stores), and whether several instances of your server agree with each other.

## Next steps

- [Installation](/guide/installation): add Aooth to a project
- [Your User Table](/guide/atscript-db): the columns of your users
- [Wire the App](/moost/setup): how the parts come together
