---
name: aoothjs
description: >-
  Use when adding sign-in or permissions to a Moost or Node.js app with the
  @aooth/* packages: users, passwords, sessions, JWT, refresh, MFA (TOTP,
  email, SMS), passkeys (WebAuthn), recovery codes, locks, rate limits, magic links, password reset, sign-up,
  invites, consents, sign-in with Google / GitHub / Apple / OIDC, roles with
  row and column scopes (RBAC), personal access tokens, or being the
  OAuth/OIDC server for CLIs, services and MCP connectors (DCR, discovery).
  Triggers on @aooth/user, auth, idp, arbac, auth-moost, arbac-moost,
  login-client; `AuthWorkflow`, `AuthCredential`, `UserService`,
  `authGuardInterceptor`, `useAuth`, `arbacAuthorizeInterceptor`, `useArbac`,
  `AsArbacDbController`, `defineRole`, `WfTriggerProvider`,
  `FederatedLoginService`; `.as` models extending `AoothUserCredentials` /
  `AoothArbacUserCredentials`; `@arbac.*`, `@aooth.*`. Not for Moost itself
  (`moostjs`), `.as` syntax (`atscript`), tables (`atscript-db`) or form
  components (`atscript-ui`).
---

# Aooth

Sign-in and permissions for TypeScript servers. With Moost the routes, the sign-in flows and the permission checks are ready; you configure and override. `@aooth/user`, `@aooth/auth`, `@aooth/idp` and `@aooth/arbac` also run in plain Node.js.

Docs: https://aooth.moost.org. A page about each error code, option and method is there, under `/moost/` and `/api/`.

**New app: start with [getting-started.md](references/getting-started.md)**, which has the install lines, the build set-up and a complete wiring that compiles.

## How it fits together

| Part                                                | Package                                      | You write                                                                 |
| --------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------- |
| Accounts, passwords, second factors, locks          | `@aooth/user`                                | a user model, one `UserService`                                           |
| Sessions and tokens                                 | `@aooth/auth`                                | one `AuthCredential` with a store                                         |
| Guard, `/auth/*` routes, sign-in flows, rate limits | `@aooth/auth-moost`                          | a subclass of `AuthWorkflow`, one of `WfTriggerProvider`                  |
| Roles, scopes                                       | `@aooth/arbac` (engine: `@aooth/arbac-core`) | roles with `defineRole()`                                                 |
| Permission checks on routes and tables              | `@aooth/arbac-moost`                         | a user provider, `@ArbacResource` / `@ArbacAction`, `AsArbacDbController` |
| Google, GitHub, Apple, OpenID Connect               | `@aooth/idp`                                 | a registry of providers                                                   |
| Sign-in for a command line tool                     | `@aooth/login-client`                        | `authorize()` in the tool                                                 |

The **`id` of the user** is the subject everywhere: sessions, permissions, flows. A user name or address is only typed at the sign-in.

## Rules that keep an app safe

1. **All models in one `syncSchema()` list.** A table that is missing there is deleted, with its rows.
2. **Install both interceptors**, `authGuardInterceptor()` and `arbacAuthorizeInterceptor`, for the whole app. The second one checks permissions, it does not sign anybody in. `@Public()` opens a route for both.
3. **A route without `@ArbacResource` / `@ArbacAction` is still checked**, under names made from the class and the method. Nothing is allowed until a role allows it; `deny` wins over every `allow`.
4. **Roles of one user add up.** One grant without a scope removes the row and column limits of all others for this action.
5. **Do not write sign-in routes of your own.** Override methods of `AuthWorkflow`. Subclasses need `@Inherit()` and `@Controller()`.
6. **Give the flows a table** (`storeStrategy()`), or a copied token of a half-done sign-in makes new sessions for a whole day.
7. **`deliver()` does nothing by default.** Without it no code is sent, and nothing tells you.
8. **Two doors are wider than they look:** `allowSignup` of the provider policy is `true` by default; the first second factor needs only the password.
9. **Install the rate limit**, set `trustProxy` behind a proxy, and share the counters (Redis) between instances.
10. **After a change of password, lock or deactivation in your own code** call `auth.revokeAllForUser(id)`. The flows do it, `UserService` does not.
11. **Never send a user row to a browser, never pass a request body to `users.update()`**, and keep `roles`, `username`, email and phone columns, `password`, `account`, `mfa`, `passkeys`, `recoveryCodes` out of what a role may write.
12. **A handler that reads tables itself is not limited** by the scope of the route: use `useArbacDbScope()`.
13. **OAuth scopes limit nothing** until your code checks them. Decide by `kind` of the token.
14. Values from a request that go into `users.*` or `auth.*` must be text: check `typeof x === "string"`.
15. Clients decide by `code` of an error, never by its text.

## References

| File                                                          | Read it for                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [getting-started.md](references/getting-started.md)           | install, packages and import paths, Vite, wiring, production list, tests |
| [annotations.md](references/annotations.md)                   | `@arbac.*`, `@aooth.*` in models                                         |
| **Accounts**                                                  |                                                                          |
| [user.md](references/user.md)                                 | `UserService`, locks, login names                                        |
| [password.md](references/password.md)                         | rules, history, expiry, pepper                                           |
| [mfa.md](references/mfa.md)                                   | TOTP, codes, recovery codes, trusted devices                             |
| [passkeys.md](references/passkeys.md)                         | passkeys: with the flows and in your own code                            |
| [user-stores.md](references/user-stores.md)                   | user table, its API, own store                                           |
| **Sessions**                                                  |                                                                          |
| [auth.md](references/auth.md)                                 | `AuthCredential`: issue, refresh, end, personal access tokens            |
| [auth-stores.md](references/auth-stores.md)                   | database, Redis, JWT, encrypted tokens                                   |
| [client.md](references/client.md)                             | `createAuthedFetch()`                                                    |
| [magic-links.md](references/magic-links.md)                   | links, mail sender, password reset without the flows                     |
| **Moost: sign-in**                                            |                                                                          |
| [moost.md](references/moost.md)                               | guard, `useAuth()`, cookies, CSRF, routes, sessions page                 |
| [workflows.md](references/workflows.md)                       | sign-in flows: set-up, HTTP, options, codes, second factor, devices      |
| [flow-steps.md](references/flow-steps.md)                     | own steps, flows and trigger routes, `@WfTrigger`, transactions          |
| [recovery-and-signup.md](references/recovery-and-signup.md)   | forgotten password, sign-in links, phone login, sign-up, consents        |
| [invites.md](references/invites.md)                           | invites, roles, delivery, resend, revoke                                 |
| [forms.md](references/forms.md)                               | own forms, list of slots, the page in Vue or React                       |
| [messages.md](references/messages.md)                         | translations, all error codes                                            |
| [rate-limit.md](references/rate-limit.md)                     | `@RateLimit`, bundled limits, client IP                                  |
| **Providers and other apps**                                  |                                                                          |
| [oauth.md](references/oauth.md)                               | "Continue with Google" in a Moost app, connected accounts, company SSO   |
| [idp.md](references/idp.md)                                   | providers, account policy, own provider, without Moost                   |
| [authorization-server.md](references/authorization-server.md) | sign-in for other services, MCP connectors, tools of AI assistants, CLIs |
| [login-client.md](references/login-client.md)                 | the CLI side                                                             |
| **Permissions**                                               |                                                                          |
| [arbac.md](references/arbac.md)                               | roles, user provider, route checks, audit, codegen                       |
| [db-controllers.md](references/db-controllers.md)             | `AsArbacDbController`: rows, columns, writes, relations, actions, views  |
| [scopes.md](references/scopes.md)                             | scopes in own code, own scope fields, tokens with fewer rights           |

Skills of the packages around it: `npx skills add moostjs/moostjs`, `moostjs/atscript`, `moostjs/atscript-db`.
