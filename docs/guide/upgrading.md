# Upgrading

What to check when you move to a newer aooth release. Each entry lists the changes that can break an app or change what users see, and links to the page that documents the current behaviour. All `@aooth/*` packages share one version number — upgrade them together.

## To 0.2.50

Peers: `@atscript/core` / `@atscript/typescript` 0.2.38, `@atscript/db` / `@atscript/moost-db` 0.1.217, `@atscript/moost-wf` 0.1.214 (atscript-ui client packages: 0.1.214); `moost` / `@moostjs/*` 0.7.16 and `@wooksjs/*` 0.8.11 are unchanged. No aooth API or behavior changes. Read the [atscript-db 0.1.217 upgrade notes](https://db.atscript.dev/guide/upgrading#v0-1-217) and the [atscript-ui 0.1.214 notes](https://ui.atscript.dev/guide/installation): value-help compile checks now see bindings, fills and columns that `annotate` blocks give a field.

## To 0.2.49

Peers: `moost` / `@moostjs/*` 0.7.16, `@wooksjs/*` 0.8.11, `@atscript/core` / `@atscript/typescript` 0.2.37, `@atscript/db` / `@atscript/moost-db` 0.1.216, `@atscript/moost-wf` 0.1.213 (atscript-ui client packages: 0.1.213). Read the [atscript-db 0.1.216 upgrade notes](https://db.atscript.dev/guide/upgrading#v0-1-216). A token refresh makes two fewer reads on the atscript-db credential store (one fewer on the other stores), and a password sign-in makes one fewer read of the user record: its two pre-sign-in checks (password unchanged, account can still sign in) share one fresh read, with the same checks, order and errors; with a second factor due it also writes the user record once less. An HTTP request to an ARBAC DB controller reads the user through the `ArbacUserProvider` once instead of twice when the controller checks more than the route's own grant (for example `/meta`, `$with`, `checkRefs`, a write's read-back). New API: `LoginResult.firstLogin`, `UserService.login(…, { recordLogin: false })` and `UserService.assertCanSignIn(id, fresh?)`.

- **A password sign-in is recorded when it completes.** `AuthWorkflow`'s password steps (`credentials`, and `prove-control`'s password proof) now only verify the password (`users.login(…, { recordLogin: false })`). The `record-login` step stamps `account.lastLogin` once the sign-in completes, as it already did for every other credential. A sign-in abandoned at a later pause (the MFA code, a forced change of an initial or expired password, enrolment, consents) records no login, so the account's next sign-in is still its first login. Until the sign-in completes, `lastLogin` keeps the previous sign-in's time. `prove-control` no longer writes `lastLogin` twice. `UserService.login()` called without the option still stamps at the password, as before. **Who notices:** custom login schemas or workflows that reuse `credentials` / `prove-control` must include the `record-login` step before their delivery terminal. Without it `lastLogin` is never stamped, so `isFirstLogin` stays `true` on every sign-in, and a successful password sign-in no longer resets the failed count.
- **Lockout: the failed sign-in count is reset when the sign-in completes, not by the password alone.** Before, a correct password without a second factor due reset `failedLoginAttempts` at once (with one due, the count was already kept until completion). Now it is reset when the sign-in completes (`record-login`) or by a correct TOTP code (`verifyMfa`), not by the password alone. A user who enters the right password and then abandons the run before either keeps their earlier failures toward `threshold`. **Who notices:** tests that read `failedLoginAttempts` while a run is paused after the password.
- **`isFirstLogin` is true on an account's first sign-in, whatever the credential.** It is true exactly when the account had never completed a sign-in before this login: by password (an admin-created user with an initial password too), magic link, federated sign-in, invite accept, signup or a recovery auto-login. A password sign-in used to read it after `users.login()` had stamped `account.lastLogin` at the password, so there it was always `false`. On an account's first password sign-in the login's `extra-step` now runs, the "new sign-in" email is not sent (its gate is `!ctx.isFirstLogin && …`), and `afterLogin` sees `ctx.isFirstLogin === true`. A user whose first sign-in was an invite or signup auto-login is not on a first login when they later sign in with a password. With `autoLoginOnInvite: false` the accept opens no session, so the invitee's first password sign-in is their first login (and the invite tail runs its own `extra-step` at accept, as before). Signup and recovery auto-logins now set it (it was unset), and a silent consent-only authorize run sets it to `false`. `UserService.login()` reports it as `LoginResult.firstLogin`. **Who notices:** apps that override `extraStep`, turn on `notifyNewDevice`, or read `isFirstLogin` in `afterLogin`, and tests that expect a "new sign-in" email on a fresh account's first sign-in. See [Event hooks](../moost/workflows#event-hooks).
- **`POST /auth/refresh` no longer validates the access token it mints.** The response's `userId` comes from `AuthCredential.refresh()`. Under `trackLastSeen: 'validate'` a refresh therefore no longer stamps `lastSeenAt` on the new access token; the first request that uses it does. If a revocation lands right after the rotation, the body now names the user instead of `""`; the token pair in it is already revoked either way and cannot be used. See [`POST /auth/refresh`](../moost/controllers#post-auth-refresh).
- **`CredentialStoreAtscriptDb` refuses a `metadataField` that names one of the row's own columns.** `token`, `userId`, `issuedAt`, `expiresAt`, `kind`, `parentCredentialId`, `rotatedAt`, `successor`, `sessionId` or `lastSeenAt`, given in the options or resolved from the `@aooth.auth.metadata` field, now throws `AuthError('INVALID_CONFIG')` naming the field when the store is constructed. Such a config wrote the metadata over that column of every row, so it never worked. See [Metadata column options](../auth/stores#metadata-column-options-and-the-fail-closed-rule).
- **`CredentialStoreAtscriptDb.update()` no longer reads the row before replacing it.** It relies on the table's `replaceOne` never inserting, so an unknown or revoked token still gets no row (atscript-db's `replaceOne` is an `UPDATE` on every engine). **Who notices:** a hand-written `AuthCredentialTable` whose `replaceOne` inserts a missing row: make it update only, or a revoked refresh token could be written back by a rotation racing its revocation. See [`AuthCredentialTable`](../auth/stores#authcredentialtable-tpayload-—-structural-interface).
- **A DB controller's checks reuse the user the authorize interceptor read** (`getUserId`, `getRoles`, `getAttenuation`), on HTTP requests only. **Who notices:** apps with an `ArbacUserProvider` that reads its store on every call and that change a user's roles in the middle of a request. The DB controller's checks for the rest of that request no longer see the change, except for a resource/action pair the handler itself evaluates again with `useArbac().evaluate()` after the change. The next request sees it. `AtscriptArbacUserProvider` already reads the user once per request, so with it nothing changes. See [One user read per HTTP request](../moost/arbac-authorize#one-user-read-per-http-request).

## To 0.2.48

Peers: `moost` / `@moostjs/*` 0.7.15, `@wooksjs/*` 0.8.10, `@atscript/core` / `@atscript/typescript` 0.2.36, `@atscript/db` / `@atscript/moost-db` 0.1.215, `@uniqu/core` 0.4.2, `@atscript/moost-wf` 0.1.212 (atscript-ui client packages: 0.1.212). No aooth API changes: a faster request path (public routes, a route without a rate-limit policy, a delegated db endpoint). Read the [atscript-db 0.1.215 upgrade notes](https://db.atscript.dev/guide/upgrading#v0-1-215): a performance release; a SQLite write by exact primary key relies on the table's primary-key constraint.

## To 0.2.47

Peers: `@atscript/db` / `@atscript/moost-db` 0.1.214, `@uniqu/core` 0.4.1, `@atscript/moost-wf` 0.1.211 (atscript-ui client packages: 0.1.211). No aooth API changes. Read the [atscript-db 0.1.214 upgrade notes](https://db.atscript.dev/guide/upgrading): aggregate rows that may read no row (ungrouped, a `$where` condition, a `sum` / `avg` over an optional or nullable field) are typed `| null`. Then the [atscript-ui 0.1.211 upgrade notes](https://ui.atscript.dev/guide/installation#ecosystem-versions): an error of a hidden field shows in the form's error banner instead of blocking the submit invisibly; `string.date` / `string.isoDate` fields get date pickers; `decimal` / `long` values compare by value in change tracking.

## To 0.2.46

Peers: `@atscript/db` / `@atscript/moost-db` 0.1.213, `@atscript/core` / `@atscript/typescript` 0.2.35, `@uniqu/core` 0.4.0, `@atscript/moost-wf` 0.1.210 (atscript-ui client packages: 0.1.210). Regenerate your `.as.d.ts` files and read the [atscript-db 0.1.213 upgrade notes](https://db.atscript.dev/guide/upgrading#v0-1-213): create-only and update-only fields (`@db.writable.create` / `@db.writable.update`, refused under `unwritable: "reject"`), closed typed read controls (`DbReadQuery<any, any>` in generic code) and the `decimal` / `long` marker types. Then the [atscript-ui 0.1.209 upgrade notes](https://ui.atscript.dev/guide/installation#ecosystem-versions): a form per write mode (a field its write may not set is read-only and never sent), code `REQUIRED` for every required field left empty, and date inputs over a number that start unset in a new form. atscript-ui 0.1.210 fixes a sign-in that stopped at the e-mail step: a hidden `<AsConsentArray>` (consents already decided) refused the form's submit.

- **A `set` pin skips a field the write may not set.** An update or replace no longer gets a scope's `set` value for a `@db.writable.create` field, and an insert no longer gets one for a `@db.writable.update` field: the row keeps its value. A tenant pin `set: { tenantId }` on a create-only `tenantId` is written by the insert and leaves PATCH and PUT alone. Before, on a space with `unwritable: "reject"`, every PATCH and PUT of such a role was refused with `FIELD_NOT_WRITABLE`. A value the caller sends follows the space's mode as before. A handler of your own gets the same skip from `useArbacDbScope().set(this.table, "update")` (or `"insert"`). See [`allowedFields` and `set`](../moost/db-controllers#allowedfields-and-set).
- **`/meta` marks a flagged field `readOnly` when the caller can write it only through a write its flag forbids.** A role that may update but not insert sees a `@db.writable.create` field read-only; a role that may insert but not update sees a `@db.writable.update` field read-only. A flagged field that some allowed op may write stays unmarked: `/meta` serves the flags, and forms decide per mode (create or edit). A `set` pin on the only op that may write such a field marks it as well. **Who notices:** tests or clients that compare whole `/meta` field entries for roles whose write ops differ — one write op, per-op `allowedFields` (an insert limited to some fields next to an open update), or a `set` pin on the only op that writes a flagged field (then also stamped `meta.readonly`, and value-help fills into it are dropped). A PATCH that found its row by a unique key the pin completed (e.g. `(tenant, code)` with a create-only `tenant`) now needs the primary key or the key column in its payload.
- **`DeepPartial` keeps `decimal` / `long` fields whole.** atscript 0.2.35 types them `string & { __exactNumeric?: true }`, so `DeepPartial` turned such a field of your user type into a partial object type in the `mutate` result of `UserService.updateInvitee` and the patch of `refreshInvitation`. It now keeps the field `decimal` / `long`.

## To 0.2.45

Peers: `@atscript/db` / `@atscript/moost-db` 0.1.212, `@atscript/core` / `@atscript/typescript` 0.2.34, `@atscript/moost-wf` 0.1.208 (atscript-ui client packages: 0.1.208). No aooth API changes. Read the [atscript-ui 0.1.208 upgrade notes](https://ui.atscript.dev/guide/installation): the required marker follows the validator (a required number, date or selection now shows it), and `<AsConsentArray>`'s required-consent rule now blocks the form's submit — before, it only showed its message. A component of your own can reuse the password-policy and consent rules: `evaluatePasswordPolicies` and `consentRule` from `@atscript/vue-aooth`.

## To 0.2.44

Peers: `@atscript/db` / `@atscript/moost-db` 0.1.211, `@atscript/core` / `@atscript/typescript` 0.2.33, `@atscript/moost-wf` 0.1.207 (atscript-ui client packages: 0.1.207). Codes bound to a dictionary now show its `@ui.dict.label` text in tables and forms: read the [atscript-ui 0.1.207 upgrade notes](https://ui.atscript.dev/guide/installation).

- **`/meta.relations` lists only the relations the caller can load.** A relation stays listed while some read op may `$with` it: a role with `controls: { $with: false }` gets an empty `relations`, and a `$with` whitelist keeps only the relations it names. Such relations used to stay listed, and a client that loaded them from `/meta` got 403. The relation's nested fields in the serialized `type` stay, so forms and nested writes keep working. **Who notices:** clients or tests that read `relations` for a role whose `$with` is denied or whitelisted. See [`/meta`: capabilities and value-help bindings](../moost/db-controllers#meta-capabilities-and-value-help-bindings).
- **A `@ui.valueHelp.label` naming a hidden field drops only the label.** The label (atscript-ui 0.1.207) names the dictionary field a bound field shows as its text. When the caller cannot see that field on the dictionary, `/meta` and `/meta/form/:name` drop the `ui.valueHelp.label` key. The binding, its fills and its columns stay, and the field shows the dictionary's `@ui.dict.label`, or the code. A binding that is stripped takes its label along.
- **A nullable foreign key keeps its value help.** A `@db.rel.FK` field typed `Dict.id | null` lost its `ref` in `/meta` and `/meta/form/:name`, and its fills, columns and label with it, even for a caller who could read the dictionary. It now follows the rule of a non-nullable foreign key: kept while the caller can read the dictionary and see every field it names there. **Who notices:** UIs that showed such a field as a plain input.

## To 0.2.42

Peers: `@atscript/db` / `@atscript/moost-db` 0.1.209, `@atscript/core` / `@atscript/typescript` 0.2.31, `@uniqu/core` 0.3.0. Regenerate your `.as.d.ts` files and read the [atscript-db 0.1.209 upgrade notes](https://db.atscript.dev/guide/upgrading#v0-1-209): exact decimals, the `long` type, `Decimal128` on MongoDB (no data migration), and `/meta`'s `fields[path].readOnly` in place of an injected `@meta.readonly`.

- **`/meta` marks the fields a write cannot change `readOnly`.** For a caller with a write grant, a field it can read but no write op writes now carries `fields[path].readOnly: true`: a field outside every op's `allowedFields`, or one that `set` pins in every op that writes it. atscript-ui forms render such fields read-only and never send them, so a required field that `set` fills no longer blocks a create form. The primary key, `preferredId` and the version column are never marked, even when `set` pins them (a form addresses the row with them; the server overwrites a pinned value), and a caller without a write grant gets no marks. **Who notices:** tests or clients that compare whole `/meta` field entries. See [`allowedFields` and `set`](../moost/db-controllers#allowedfields-and-set).
- **A whitelist no longer lets a write change a unique column it does not list.** Identifiers are kept only to locate the row: an update or replace keeps the primary key, or the unique index the row is addressed by when the payload has no primary key; an insert keeps the primary key and `preferredId`. Every other unique column follows `allowedFields` and is dropped silently, like any field outside it; `/meta` marks it `readOnly`. **Who notices:** a role that changed a non-whitelisted unique column (an email, a username, a code) through a whitelisted write. Add the column to its `allowedFields`. See [Identifier auto-preservation](../moost/db-controllers#identifier-auto-preservation).
- **`collectWritableFields` returns an empty set for an empty whitelist.** Write scopes whose `allowedFields` union is empty (`allowedFields: []`) now give `new Set()` — a write grant that writes no field — instead of `undefined`, which reads as no write grant. `undefined` still means no write scopes.
- **`@uniqu/core` is a peer** of `@aooth/arbac-moost` (its `NavTarget` type is part of the public API) and of `@aooth/auth-moost`. It was a regular dependency of `@aooth/arbac-moost`, which left a second, older copy in apps. Install it in the app; `@atscript/db` already peers on it.
- **`@atscript/typescript` is a required peer** of `@aooth/arbac-moost` and `@aooth/auth-moost`. It was marked optional, but both main entry points use it (`@aooth/auth-moost` imports `@atscript/typescript/utils` at run time). Apps that compile `.as` models already install it.
- **`@aooth/auth-moost` declares `@atscript/moost-wf` and `@wooksjs/http-body` only as peers.** They were listed as both a dependency and a peer, so pnpm kept an old copy on upgrade and warned about an unmet peer. Both were already required in the app ([Installation](./installation#aooth-auth-moost)); nothing to change unless you relied on the bundled copy.

## To 0.2.41

Peers: `@atscript/db` / `@atscript/moost-db` 0.1.208, `@atscript/core` / `@atscript/typescript` 0.2.30, `@atscript/moost-wf` 0.1.204 (atscript-ui client packages: 0.1.204). Regenerate your `.as.d.ts` files and read the [atscript-db 0.1.207 upgrade notes](https://db.atscript.dev/guide/upgrading#v0-1-207): `aggregate()` is typed, and `decimal` fields are typed `string`.

- **Typed scopes take the model class: `ArbacDbScope<typeof Task>`.** With the instance type (`ArbacDbScope<Task>`) every key is a plain string. With the class, each `with` entry is now typed by the related model, so its fields autocomplete. `NavTarget`, exported by `@aooth/arbac-moost`, is now `@uniqu/core`'s: it also drops the `undefined` / `null` of an optional or nullable relation.
- **A shared aggregate query is typed by its model.** In `this.readable.aggregate()` / `this.table.aggregate()`, a query typed `AggregateQuery` / `AggregateControls` no longer compiles. Declare it `satisfies AggregateControls<OwnPropsOf<typeof Model>>` (both from `@atscript/db`) to keep its field names checked, or pass it `as never`.

## To 0.2.40

Peers: `@atscript/db` / `@atscript/moost-db` 0.1.206, `@atscript/core` / `@atscript/typescript` 0.2.29. Read the [atscript-db 0.1.205 upgrade notes](https://db.atscript.dev/guide/upgrading#v0-1-205) first — the changes below are what they mean under ARBAC.

### `@DbDecorations` is gone: declare host-computed fields on a view

moost-db 0.1.205 removed `@DbDecorations`, `/meta.decorations` and `fields[key].decoration`. Declare each decoration as a [`@db.compute.host`](https://db.atscript.dev/views/host-computed) field of a view that extends the table, list the columns it reads as its inputs, bind the controller to the view and fill the fields in `computeHost(rows, ctx)` — see moost-db's [migration steps](https://db.atscript.dev/http/customization#migrating-from-dbdecorations). An ARBAC controller that also writes stays an `AsArbacDbController` over a `@db.view.writable` view; a read-only one becomes an `AsArbacDbReadableController`. The scope rule is unchanged: a host field is served only while every input is visible. Filters and sorts on one answer `FIELD_HOST_COMPUTED` (was `FIELD_DISPLAY_ONLY`). See [Derived, computed and JSON columns](../moost/db-controllers#derived-computed-and-json-columns).

### One ARBAC controller over a table's read model

`AsArbacDbController` bound to a `@db.view.writable` view reads through the view and writes to the table. Read grants may name any view field; write grants' `filter` and `check` run on the table and must name table fields — one naming a field only the view has fails closed (`403`, nothing written). The controller also answers for the table (`$with`, `ref` / value-help bindings, `checkRefs`) when no ARBAC controller is bound to the table itself. An unmarked view under `AsArbacDbController` is now a boot error: serve it with `AsArbacDbReadableController`. See [Writable views](../moost/db-controllers#writable-views).

::: warning Review exclusion grants when a resource moves to a writable view
A writable view's join columns are governed by the view's read grant only, never by the joined table's grant. When you move a resource from a table controller to a writable view, every join column the view adds becomes visible to a role whose grant is an exclusion projection: `{ salary: 0 }` written for the table does not hide the new `ownerName`. Prefer include lists for such roles, or hide the join columns explicitly.
:::

### A write grant naming a missing field answers 403

A write grant whose `filter` or `check` names a field the table does not have now answers `403` before the write, on every ARBAC DB controller and in the `useArbacDbScope().writeOptions()` guard. It used to reach the database, which answered `400 Unknown field` with the grant's field name in the message; on an adapter without transactions, a `check` with a negated operator (`$ne`, `$nin`, `$exists: false`, `$not`) on such a field let the write through. **Who notices:** clients or tests that matched that 400.

### A computed view column follows its operands in `/meta`

A view's `@db.compute` column whose expression reads a column the read scope hides is now dropped from `/meta` (`fields` and `type`) and unknown to `hasField`. Reads already sealed it; `/meta` listed it as sortable and filterable. **Who notices:** UIs that showed such a column as permanently empty.

### The recovery-mode picker's `mode` is a literal union

`RecoveryModeSelectForm.mode` is typed `'magicLink' | 'otp'` (was `string` with `@meta.required`), so the form validator refuses any other value. A form that `extends RecoveryModeSelectForm` and narrows or widens `mode` must follow.

## To 0.2.39

### `@aooth/arbac-moost` no longer loads the Atscript compiler

Its main entry loaded the compiler, and with it rolldown, whose native binding does not load from a bundled server. It now reads only a compiler-free entry of `@atscript/core`, which it declares as a peer: keep it installed where the server runs. With `@atscript/db` 0.1.204 the `ssr.external` workaround for `@atscript/core` can be removed. See [Installation — `@aooth/arbac-moost`](./installation#aooth-arbac-moost).

`@atscript/db` and `@atscript/moost-db` are now required peers. They were declared optional, but the package never loaded without them, so nothing changes for a working app. `@aooth/auth-moost`, which installs `@aooth/arbac-moost`, declares the same three peers.

## To 0.2.33

### A class-level `@RateLimit(false)` no longer switches off a method's own limits

A controller marked `@RateLimit(false)` silently dropped the `@RateLimit` policies of its own methods, including the bundled limits a subclass of `AuthController` or `AuthorizeController` inherits (`aooth.trigger`, `aooth.refresh`, …). Now the method's own declaration wins, as the [policy order](../moost/rate-limit#which-policies-apply) says: a class-level `@RateLimit(false)` switches off only the methods without a `@RateLimit` of their own. **Who notices:** apps with a class-level `@RateLimit(false)` on a controller whose methods declare limits; those limits are enforced again. To switch a method off, put `@RateLimit(false)` on the method, or switch a bundled policy off by id with `rateLimitInterceptors({ policies: { "aooth.trigger": false } })`.

## To 0.2.24

### Security: an emailed invite link stops working once the invitee sets the password

Fixed: whoever held the invite email could go on using its link after the invitee had set a password. With a durable `store`, the emailed token continued the run — enrolling an MFA factor of their choosing and, with `autoLoginOnInvite`, getting signed in — for as long as the stored state lived. With the encapsulated `store` (the bundled default), the emailed token opened the password form again and **overwrote the invitee's password**; the docs said that form was refused, and it was not.

Now the password submit claims the invite for its run: `UserService.claimInvitation` writes the password and moves the account's link marker in one compare-and-set write. From then on the run continues only in the browser that set the password — with a durable `store` under a fresh `wfs` that only the password submit's response carries — and the emailed link stops working: a durable emailed token answers `410 WF_EXPIRED` (its state is gone), an encapsulated one `410` with the new code **`INVITE_LINK_USED`** ("This invitation link has already been used. Sign in, or ask for a new invitation."). Of two holders at the password form only the first sets it. Every later pause of the run expires with the link at the latest (the strategy's default when sooner) — before, a pause after the password never expired under a strategy without a default, such as the encapsulated default. A strategy that cannot report its expiry (no `expiresAtFor`, or a bundled one whose `persist` you override) is left uncapped and keeps its own expiry; runs that set the password before the upgrade are capped too. Before the password is set the link works exactly as before.

Who notices:

- **SPAs** that branch on invite `410` codes: add `INVITE_LINK_USED`, and translate its text. `GET /auth/invite/post-redemption?uid=` answers a still-pending invite whose password was already set with a new "link already used" envelope (`buildInviteLinkUsedEnvelope`) instead of `404` — it tells a `uid` holder that the acceptance has started, as it already told accepted from pending.
- **Clients** must send the `wfs` of the latest response (the bundled `<AsWfForm>` does), and must not resend the link's `?wfs=` after a reload once the password is set. With `<AsWfForm>` (`@atscript/vue-wf` 0.1.187) pass `persist-token="session"` and drop the link from the URL on `@link-used` (`router.replace`): the current token then lives per tab in `sessionStorage`, never in the URL or the history. A client of your own does the same: keep the latest token in `sessionStorage`, prefer it over the URL on load, and remove the link's token from the URL after the first answer.
- `peekInvite` reads a used link, and the token of a run past its password, as `null`.
- An encapsulated invite link opened again after its run **finished** answers `410 INVITE_LINK_USED` instead of the "already accepted" envelope.
- **Runs paused after the password before the upgrade** recorded no claim: their emailed link keeps continuing the run until it finishes or its state's TTL ends (set a `defaultTtl` on the durable `store`). An encapsulated link whose password was set before the upgrade can no longer set it again.

See [Invites — once the password is set](/moost/invites#after-the-password).

**Upgrade the workflow peers too if the issuer's run is durable.** If your `WfTriggerProvider.stateRegistry()` makes `store` the default strategy (or a step of yours swaps the issuer's run to `store` before `send-email`), the issuer's browser held the very token the invite email carries: `@wooksjs/event-wf` up to 0.8.5 persisted an out-of-band pause (the invite email, `'deliver'`) under the handle the request came in with when the strategy name did not change, so the issuer's page could open the invitee's password form. `@wooksjs/event-wf` 0.8.6 (`@moostjs/event-wf` 0.7.10, the peers of this release) always gives such a pause a fresh handle. With the bundled registry (`encapsulated` default) the issuer's run swaps to `store` right at `send-email`, so the email always got a fresh handle; the magic-link pauses use their own `magic-link` strategy and were never affected.

**Steps run outside a workflow run now throw.** With `@wooksjs/event-wf` 0.8.6, `swapStrategy()` (and `useWfStrategy()`) throw when called outside a workflow run. App code or tests that call `AuthWorkflow` step methods directly — say `ssoCallback` in an HTTP test context — now fail; drive them through a flow request (`POST /auth/trigger`) instead.

### A re-issued invite starts the acceptance over

A re-invite or a resend (`'resend'` verdict) of a pending invite whose earlier link already set a password now resets the account to "never used", in the same compare-and-set write that rotates the link marker (`UserService.refreshInvitation`): a fresh random initial password, no MFA methods, no trusted devices and no `account.verifiedEmail`. An admin who resends such an invite restarts the acceptance: the invitee sets a password (and enrols MFA) again through the new link. A channel confirmed through the earlier link is no longer promoted to a login handle before the acceptance (`promote-to-handle` now runs after it for invites), so none was. Not reset: the username, consent records already stored, columns of your own and what your `extra-step` wrote. The earlier run answers `410 INVITE_REPLACED`, and its writes (a factor, a username) no longer land on the reset row even when the re-issue happens mid-request. Invites whose link was never used are refreshed as before. See [Invites — re-invites](/moost/invites#re-invites).

### A refused consent on the set-password form no longer dead-ends

Fixed: a required consent missing from a set-password submit (invite accept, a forced password change at sign-in, recovery) was checked after the password was written. The form re-paused with the consent error, and the corrected submit then answered `410 PASSWORD_CHANGED_SIGN_IN_AGAIN` — for an invite a dead end, the account stayed inactive. The consents are now checked before anything is written; the corrected submit sets the password. The bundled consent component blocks such a submit in the browser, so you notice this only with a client of your own.

### A lapsed lock starts the failed sign-in count over

When a timed lock lapses, the failed sign-in count (`account.failedLoginAttempts`) now starts over: the wrong password that finds the lapsed lock is the first of a new `threshold`. Before, the count outlived the lock, so after the first lock every further wrong password locked the account for another full `duration` until a successful sign-in — anyone could keep an account locked with one request per lock period, and a single typo after a lock cost the user another 15 minutes. The trade-off: an online guesser now gets `threshold` tries per lock period after the first lock (10 per 15 minutes by default), where before it got one — keep a rate limit on the sign-in route ([`aooth.trigger`](/moost/rate-limit#bundled-limits)), and pick `threshold` / `duration` with that rate in mind.

The rule covers every timed lock — one tripped by failures and one set by `lockAccount(id, reason, duration)` — wherever a lapsed lock is lifted: `login`, `verifyMfa` and `assertCanSignIn` (magic-link sign-ins, and the check before a paused sign-in finishes). The account-state gate of the sign-ins without a password — `sso-callback`, the silent authorize probe and `prove-control` — now judges a lock the same way: before, it refused a lapsed lock until a password sign-in lifted it; now it lifts it, and the count starts over. A permanent lock (`lockEnds: 0`) never lapses and keeps its count. With the default `lockoutDisclosure: 'uniform'`, an unknown handle's shadow count starts over the same way, so it still reads like a real account.

No code change is required. You notice the change if your tests or code expect the first failure after a lapsed lock to lock again, or read `failedLoginAttempts` after a lock lapsed. A custom `UserStore` sees the lift as a compare-and-set write through its `withCas` that now also sets `failedLoginAttempts: 0` (see [What `UserService` actually emits](/user/stores#what-userservice-actually-emits)). A `lockoutShadowStore` of your own needs `reset` for the shadow count to start over (both bundled stores have it); without it an unknown handle locks again on its first failure after a lapse, as before. See [`UserService` — lockout defaults](/user/service#config-reference).

`AuthWorkflow.isAccountBlocked(user)` — the protected account-state gate of those sign-ins — now returns `Promise<boolean>` (it may lift a lapsed lock). An override must be `async` (or return a Promise), and code that calls it must `await` it: `return super.isAccountBlocked(u) && extra` without `await` evaluates to `extra` (a Promise is truthy), so the base check is skipped — a locked or inactive account passes whenever `extra` is false. Write `return (await super.isAccountBlocked(u)) || extra`.

### A correct password no longer resets the count while a second factor is due

Fixed: a correct password reset the failed sign-in count even when a second factor was still to come, so whoever knew the password got `threshold - 1` TOTP guesses per password entry, without end — the docs said both factors share one `threshold`. Now `UserService.login()` stamps the login but keeps the count when `mfaRequired` is `true`; the count is reset when the sign-in completes — by a correct `verifyMfa` code, or, in `AuthWorkflow`, by `record-login` (an emailed or texted code, a trusted device). A sign-in without a second factor resets it at the password, as before. If you call `login()` yourself and check the second factor with code of your own, call `users.recordLogin(id)` once it passed. See [`UserService` — login flow](/user/service#login-flow).

## To 0.2.21

### An opened invite link keeps its 7 days until the password is set

Before, the pauses after the emailed link — the username pick, the password form and their re-pauses — stated no expiry of their own, so opening the link re-saved the state with the state store's default TTL: a short default (say one hour, for abandoned sign-ins) killed the link for an invitee who opened the email and came back the next day, and a store with no default let an opened link live on without end. Now every pause before the password is set expires exactly when the emailed link does, 7 days after it was issued, whatever the store's default — so `peekInvite` reports the same `expiresAt` across opens. The steps after the password (MFA enrolment, `extra-step`) keep the store's default, as before. (In 0.2.21–0.2.23 the emailed link also continued the run past the password; since 0.2.24 it stops working there — see [To 0.2.24](#to-0-2-24).)

No code change is required; setting a `defaultTtl` on your durable store is recommended. You notice the change when that `defaultTtl` is shorter than 7 days, or unset. Invites issued before 0.2.21 carry no recorded link expiry: their links keep working and behave as before (once opened, the store's default applies). See [How long a paused state lives](/moost/workflows#paused-state-lifetime).

### Recovery retries keep their step's expiry

Retries on a recovery step now keep that step's `recoveryStateTtlMs` window. Before, a wrong code, the resend wait, a refused password or an invalid mode pick fell to the state store's default TTL ("never" for a store without one), and a submitted but invalid form restarted the step's window; both now keep it. First displays are unchanged: each step (the mode picker, the code form — again after a resend — and the password form, also after a magic link) still gets a full `recoveryStateTtlMs` from when it is shown. No code change is required.

The pauses these flows stamp themselves ignore an `@StepTTL` of your own on `choose-username`, `create-password-form`, `pincode-check` or `select-recovery-mode`. New in 0.2.21: the invite pauses before the password and the recovery retries; the first display of each recovery step was already stamped. See [How long a paused state lives](/moost/workflows#paused-state-lifetime).

### Invite emails state the link's real lifetime

Fixed: with the default invite delivery (`'outlet-email'`), the invite email now states the link's own lifetime (7 days, or your re-decorated `@StepTTL`); before, the email outlet fell back to `magicLinkTtlMs`, so apps on the default delivery that set `magicLinkTtlMs` (say, to an hour) sent invite emails with that expiry.

### The send limits show your app-wide 429 message

Fixed: the `message` option of `rateLimitInterceptors` now also words the 429 of the send limits checked inside the auth workflow (`aooth.send`, `aooth.send-user`), which showed the built-in "Too many requests" text before — apps that set an app-wide `message` see it there too, and a rule message given through `policies` still wins. See [Rate Limiting — bundled limits](/moost/rate-limit#bundled-limits).

## To 0.2.19

### A password change drops remembered devices

`UserService.changePassword` and `setPassword` now remove all of the user's trusted devices (the "remember this device" MFA skip) in the same write — so recovery, change-password, a forced change at sign-in and an admin reset all do. Each remembered device asks for the second factor once more on its next sign-in. Remove your own clean-up of `trustedDevices` after a password change; it is no longer needed. See [Trusted devices](/user/mfa#trusted-devices).

A forced password change at sign-in (an initial or expired password) happens before that sign-in's second factor, so the device the user signs in from is asked for the second factor in that same sign-in, even if it was remembered. Remembering it again there works: the new record is written after the password change.

### Accounts lock by default

`UserService` without a `lockout` option now locks an account for 15 minutes after 10 failed sign-ins (`{ threshold: 10, duration: 900_000 }`); before, it never locked. A `lockout` object you already pass keeps its meaning. To keep accounts from locking, pass `lockout: { threshold: 0 }`. What this means in practice:

- **What counts.** Wrong passwords at sign-in, wrong TOTP codes (also in the signed-in manage-MFA step-up), the password proof of a federated account link, and every call your own code makes to `UserService.login()` or `verifyMfa()` all count toward the same threshold.
- **Permanent locks under `admin-only` / `self-service`.** If your `resolveLockout` returns `mode: 'admin-only'` or `'self-service'` and you configure no `UserService` lockout, accounts now lock **permanently** after 10 failures — those modes make every lock permanent, and before there was no threshold. `self-service` locks are lifted by a password reset, `admin-only` ones only by `unlockAccount`.
- **The count outlived a temporary lock (until 0.2.24).** In 0.2.19 to 0.2.23, `account.failedLoginAttempts` was reset only by a successful sign-in (or a correct TOTP code, or `unlockAccount`), so after the first lock every further wrong password locked the account again. Since 0.2.24 the count starts over when the lock lapses — see [To 0.2.24](#to-0-2-24). An account that collected 9 or more failures while lockout was off locks on its next failure.
- **Recovery does not lift a temporary lock.** A password reset leaves a `temporary` lock in place: the account opens when the lock lapses (since 0.2.24 the count starts over then). To have a reset lift the lock and clear the count at once, return `mode: 'self-service'` from `resolveLockout` (locks are then permanent until a reset or an admin unlock), or call `users.unlockAccount(ctx.subject)` from `afterPasswordReset`.
- **Unknown handles.** With the default `lockoutDisclosure: 'uniform'`, unknown handles now read "Account locked" after the same number of failures; pass a shared `lockoutShadowStore` when several instances serve sign-ins.

See [`UserService` — lockout defaults](/user/service#config-reference) and [lockout disclosure](/moost/workflows#lockout-disclosure).

### The workflow trigger routes are rate limited

`POST /auth/trigger`, `/auth/change-password` and `/auth/add-mfa` carry a new bundled limit, `aooth.trigger` — `150/5m` per client IP (or per your interceptor `key`), one budget shared by the three routes, enforced when `rateLimitInterceptors` are installed. Every step of the bundled flows counts, so a caller behind a large NAT may need more; re-tune or switch it off with `rateLimitInterceptors({ policies: { "aooth.trigger": "600/5m" } })` (or `false`).

The new policy is declared on the methods, so it takes precedence over the interceptor's app-wide `rules` and over a class-level `@RateLimit` on your `AuthController` subclass. If you limited these routes that way to something stricter, that limit no longer applies — they now run at `150/5m` — so set your figure with `policies: { "aooth.trigger": … }`. A `@RateLimit` on an overriding method still wins (it replaces `aooth.trigger` for that route), and a subclass that overrode `triggerWf()` only to put a `@RateLimit` on it can drop the override and tune `aooth.trigger` instead. See [Rate Limiting — bundled limits](/moost/rate-limit#bundled-limits).

### Re-invites: kept roles must be grantable, and a resend action

A re-invite that picks no roles keeps the pending invite's roles. When the role picker is on with a whitelist (`resolveAdminForm` → `collectRoles: true`, the default, and `getAvailableRoles()` returns a list — e.g. `invitableRoles` is set), the issuer must now be allowed to grant every role the invite keeps; otherwise the admin form answers `AOOTH_INVALID_ROLE` on `roles`, as for a picked role.

New: submitting the admin form with the `resend` action — `{ action: "resend", formData: { email } }` — sends a fresh link and keeps the invite's roles, extras and issuer (`duplicateInviteCheck` verdict `'resend'`). If you re-send invites by reading the stored link back, switch to the action — it works with hashed handles. A resend does not call `prepareUser` or `inferAdminRoles`: authorization you do there must also be done in `duplicateInviteCheck`, and by default any holder of the invite permission can resend (and so replace the link of) any pending invite. An override of `duplicateInviteCheck` that never returns `'resend'` turns a resend submit into an ordinary re-invite. See [Invites — resending an invite](/moost/invites#resending-an-invite).

`InviteForm.roles` is now optional (`roles?: string[]`) so a resend needs only the email — a change to the form's public type for code that reads it.

If your `AuthWorkflow` subclass overrides `duplicateInviteCheck` with a written-out return type and returns `super.duplicateInviteCheck(input)`, add `"resend"` to that type (or drop the annotation): the base method can now return it, so the old annotation no longer compiles.

### Bundled form changes

- `SetPasswordForm` and `ChangePasswordForm` take the minimum password length from your `ppHasMinLength(n)` policy, else 8 — the fixed `@expect.minLength 8` is gone, so a looser policy is no longer refused by the form, and a stricter one is checked in the browser. Only a policy with the `PP_MIN_LENGTH` code moves the minimum: a length rule of your own with another code leaves the floor of 8 in the bundled flows, and a direct `UserService.setPassword` call has no floor (its policies only). The message is the policy's text, or `"Password must be at least {min} characters long"`: translate that English text for the browser and the `PP_MIN_LENGTH` code for the server — the `MIN_LENGTH` validator code no longer applies to these two fields. The server side of the rule runs in the workflow step, so it also covers a `forms.setPassword` / `forms.changePassword` of your own: without a `ppHasMinLength` policy, a password shorter than 8 characters is refused there too. See [Atscript models](/moost/atscript#the-forms-model-from-aooth-auth-moost).
- `EmailIdentifierForm`'s description is now "Enter your account email and we will send you instructions to reset your password." (it promised a link even with the default one-time code). If you translated the old text, translate the new one.
- `InviteForm.roles` is declared as the multiselect it already rendered as (and is now optional, above), and the form declares the never-rendered `resend` action.

### Peers

Needs `moost` / `@moostjs/*` `^0.7.8`, `@wooksjs/*` `^0.8.5`, `@atscript/db` / `@atscript/moost-db` `^0.1.188`, `@atscript/typescript` `^0.2.16` and `@atscript/moost-wf` `^0.1.182` (the atscript-ui client packages at `^0.1.182` too).

## To 0.2.18

### Peers

Needs `moost` / `@moostjs/*` `^0.7.7`, `@wooksjs/*` `^0.8.4`, `@atscript/db` / `@atscript/moost-db` `^0.1.187`, `@atscript/typescript` `^0.2.15` and `@atscript/moost-wf` `^0.1.181` (the atscript-ui client packages at `^0.1.181` too). The two trigger options below come from the `@moostjs/event-wf` trigger of that line.

### Two new trigger options: `startOnly` and `beforeResume`

Nothing breaks. `@WfTrigger({ startOnly })` lists flows a route may start but never resume — the mirror of `resumeOnly`, for a flow whose first step hands its link to another route. A resume there answers the same `403 AOOTH_WORKFLOW_RESUME_NOT_ALLOWED` as any refused resume, and the token stays usable on the route that admits it. The bundled invite flow's issuing route keeps the flow in `allow`: the issuer submits the invite form there, which is a resume.

`beforeResume(state, { strategy })` is a new trigger hook, set app-wide in `triggerHooks()` or per route on `@WfTrigger`. It runs on a resume after the access lists admitted it and before the token is consumed; what it throws reaches the client as thrown, and the token stays usable. If your app refuses links with a `WfTriggerProvider.peek()` check in front of the trigger, or refuses resumes on a start route in its own handler code, replace that with `beforeResume` or `startOnly`. See [Workflows — trigger allow lists](/moost/workflows#trigger-allow-lists-start-and-resume) and [trigger hooks](/moost/workflows#trigger-hooks).

## To 0.2.7

### Peers

Needs `moost` / `@moostjs/*` `^0.7.6`, `@wooksjs/*` `^0.8.3`, `@atscript/db` / `@atscript/moost-db` `^0.1.175`, `@atscript/typescript` `^0.2.11` and `@atscript/moost-wf` `^0.1.170` (the atscript-ui client packages at `^0.1.170` too). The workflow access lists below are enforced by the `@moostjs/event-wf` trigger of that line.

### A refused workflow resume answers its own code

`@WfTrigger` access lists are now judged by the wooks workflow trigger. A resume the route refuses answers `403` with code `AOOTH_WORKFLOW_RESUME_NOT_ALLOWED` and no params — it used to answer `AOOTH_WORKFLOW_NOT_ALLOWED` with the stored flow's id in `params.workflow`. A refused start keeps `AOOTH_WORKFLOW_NOT_ALLOWED`. Update clients and tests that branch on the code, and add the new code to your translator catalogue.

The flow judged is now the registered flow a request resolves to, not the id the client spelled: an `allow` entry admits only a flow registered under exactly that id — list a parametric flow by its pattern (`user/:id`), not by a concrete id. A start of an id that resolves to no flow answers the same `403 AOOTH_WORKFLOW_NOT_ALLOWED` whenever `allow` is set. New options: `resumeOnly` (resume, never start) and `block`. See [Workflows — trigger allow lists](/moost/workflows#trigger-allow-lists-start-and-resume) and [Messages](/moost/messages).

### Rate limits on two apps sharing one router

Each rate-limit policy is now checked once per event per limiter. When a request runs the handler chains of two apps sharing one router, the second chain answers the same 429 for a policy the same limiter already rejected (without counting it again) and checks the policies it adds; before, the second chain skipped the whole phase. See [Rate Limiting — why a pair](/moost/rate-limit#why-a-pair-flood-rejection-before-credential-work).

### The rate limiter's `trustProxy` is deprecated

`rateLimitInterceptors({ trustProxy })` is deprecated and logs a one-time warning; it is removed in 0.3. `true` is still honoured — one proxy hop — but now reads the header family the HTTP app's `proxyHeaders` names, so under `proxyHeaders: 'forwarded'` a client can no longer pick its bucket through `X-Forwarded-For`. Every client IP aooth keys on (rate-limit buckets, one-time-code failure budgets, session and device-trust IPs) comes from one place: the HTTP app's resolution, or this option while it is set. Move the setting to the HTTP app (`trustProxy`, plus `proxyHeaders` if your proxy writes `Forwarded`) before 0.3 — `trustProxy: { addresses: ["10.0.0.0/8"], hops: 1 }` is the one-hop setting with the proxy's address checked. Without either, every caller behind the proxy shares one budget. See [Rate Limiting — client IP behind a proxy](/moost/rate-limit#client-ip-behind-a-proxy).

### `@WfTrigger` on an overriding handler replaces the base trigger

Re-decorating an inherited trigger route (e.g. `triggerWf()` of an `AuthController` subclass) with `@WfTrigger({...})` now replaces the base route's options as a whole — the override's `allow` is the only list checked — and the trigger runs once per request. Before, the base trigger also ran, and could run the workflow a second time when the reply was `undefined` (e.g. from `renderEnvelope`). An override without its own `@WfTrigger` keeps the base options. See [Controllers — what a re-decorated trigger inherits](/moost/controllers#trigger-override-semantics).

### Invites issued before 0.2 work on SQL stores

On SQL user stores a pending invite issued before 0.2 answered `410 INVITE_REPLACED`; it now resumes and accepts. Optional fields the bundled atscript-db stores read back as `null` (an unset column) are now left out of the returned user, federated-identity and credential rows, as the `field?` types promise. For the same reason, refresh-token reuse on a credential row written before session ids existed now revokes every session of the user, as the [theft response](/auth/refresh#reuse-detection) promises; it used to revoke nothing. Nothing to change in your app.

## To 0.2.6

### Message codes no longer collide with other libraries

Message codes share one process-wide registry with every library on the server (moost's `registerMessages`): when two catalogues register one code with different texts, the last one wins and one translation applies to both. aooth's generically named codes now carry a prefix ([One id space](/moost/messages#one-id-space-shared-with-other-libraries)). Rename them in your translator catalogue, in `AuthWorkflowOpts.messages` overrides, and wherever a client or test branches on an error body's `code`:

| Before                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Now                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| Workflow (`AOOTH_MESSAGES`): `ACCOUNT_LOCKED`, `INVALID_CODE`, `CODE_EXPIRED`, `TOO_MANY_CODE_ATTEMPTS`, `RESEND_WAIT`, `RESEND_WAIT_ANOTHER`, `RESEND_WAIT_CHANNEL`, `ADDRESS_REQUIRED`, `INVALID_EMAIL_ADDRESS`, `INVALID_PHONE_NUMBER`, `UNKNOWN_METHOD`, `METHOD_UNAVAILABLE`, `METHOD_NOT_CHANGEABLE`, `CHOOSE_OPTION`, `ACCOUNT_LINKED`, `ACCOUNT_CREATED`, `ALREADY_HAVE_ACCOUNT`, `INVALID_ROLE`, `USER_ALREADY_EXISTS` (also a 409 body code), `BACK`, `GO_NOW` | the same with an `AOOTH_` prefix |
| HTTP (`AOOTH_HTTP_MESSAGES`): `AUTH_REQUIRED`, `CREDENTIAL_INVALID`, `NOT_AUTHENTICATED`, `MISSING_UID`, `UNKNOWN_PROVIDER`, `WORKFLOW_NOT_ALLOWED`                                                                                                                                                                                                                                                                                                                      | the same with an `AOOTH_` prefix |
| ARBAC (`ARBAC_MESSAGES`): `INSUFFICIENT_PRIVILEGES`, `CONTROL_NOT_ALLOWED`, `CONTROL_VALUE_NOT_ALLOWED`, `NESTED_WRITE_NOT_ALLOWED`, `ROW_OUT_OF_SCOPE`, `REFERENCE_OUT_OF_SCOPE`, `INVALID_QUERY_STRING`                                                                                                                                                                                                                                                                | the same with an `ARBAC_` prefix |
| `UserAuthError` (`USER_AUTH_ERROR_MESSAGES`): `ALREADY_EXISTS`, `LOCKED`, `INACTIVE`, `POLICY_VIOLATION`, `CAS_EXHAUSTED`                                                                                                                                                                                                                                                                                                                                                | `AOOTH_USER_<type>`              |

- A `UserAuthError`'s `type` is unchanged — keep branching on it in code. Its message code is the new `err.code` (`USER_AUTH_ERROR_CODES` maps type → code); `USER_AUTH_ERROR_MESSAGES` is keyed by code, and `userAuthErrorToHttp()` bodies carry it as `code` ([Errors — HTTP mapping](/user/errors#http-mapping)).
- `NOT_FOUND`, `INVALID_CREDENTIALS` and `RATE_LIMITED` keep their ids: they are shared with other libraries on purpose. `NOT_FOUND`'s English text is now the neutral `"Not found"` (was `"User not found"`), also as `UserAuthError("NOT_FOUND")`'s default message.
- English texts are unchanged otherwise.

### `POST /auth/refresh` is rate limited

`AuthController.refresh` now declares two rate-limit policies, enforced when `rateLimitInterceptors` are installed: `aooth.refresh` — `150/5m` per client IP — and `aooth.refresh-token` — `10/1m` per presented refresh token, from any IP. A rejected call answers the usual coded `429` (`RATE_LIMITED`, `Retry-After`). Re-tune or switch them off with the new `rateLimitInterceptors({ policies })` option ([Rate Limiting — bundled limits](/moost/rate-limit#bundled-limits)). A client that refreshes in a loop, or behind a NAT shared by many users, may need a higher `aooth.refresh` budget.

### Magic links for recovery and sign-in

Recovery can send a single-use link instead of a code (`resolveRecoveryDeliveryMode` → `'magicLink'` or `'choice'`), and the login form's `magicLink` action now signs in by link (first factor only) instead of answering `501` — see [Workflows — Magic links](/moost/workflows#magic-links). Nothing changes until you enable one. If you do:

- Both send through the `email` outlet (`createAuthEmailOutlet`) with the new kinds `recovery.magicLink` / `login.magicLink` — an `EmailSender` that switches over `AuthEmailKind` needs a `login.magicLink` case.
- `WfTriggerProvider` registers a third outlet (`magic-link`) and a third state strategy (`magic-link`). If you replace `this.outlets` or override `stateRegistry()`, keep them (`createMagicLinkOutlet`, `MAGIC_LINK_STRATEGY`). With several instances, override `magicLinkStore()` with a shared store and pass a shared `lockoutShadowStore`.
- The unused `magicLinkSkipsMfa` and `embedRecovery` fields are gone from the alternate-credentials policy (`ctx.alternateCredentials`): a sign-in link is always the first factor only, and recovery always runs as its own flow.
- Opening a link shows `MagicLinkConfirmForm` ("Continue as a•••@example.com"); the link is used up only when that step is submitted, so a mail scanner that opens links does not spend it. Your SPA renders it like any other workflow form. Serve the landing page with `Referrer-Policy: no-referrer`.
- `resolveAlternateCredentials` may return `magicLinkSameBrowser: true` to bind sign-in links to the browser that asked for them (a cookie); off by default.

### `/auth/token` and `/auth/register` are rate limited

The authorization server's token and registration endpoints declare bundled limits, enforced when `rateLimitInterceptors` are installed: `aooth.token` (`150/5m` per IP), `aooth.token-refresh` (`10/1m` per presented `refresh_token`) and `aooth.register` (`20/1h` per IP) — see [Authorization server — Rate limits](/moost/authorization-server#rate-limits). Tune them with `rateLimitInterceptors({ policies })`.

### ARBAC: un-aliased inner aggregates of `$from`

Under a `$groupBy` whitelist, the outer level of a two-level aggregate may now group by an inner aggregate that has no `$as` — by its default name (`count(*)` → `count_star`), like an aliased one. It answered `403` before.

### ARBAC 404s carry `code: "NOT_FOUND"`

Needs `@atscript/db` / `@atscript/moost-db` `^0.1.174`, `@atscript/typescript` `^0.2.9` and `@atscript/moost-wf` `^0.1.169` (the atscript-ui client packages at `^0.1.169` too). The 404s of ARBAC-scoped tables (a write or delete outside the scope, `assertRowsInScope`) now use moost-db's `notFoundError()`, so they are byte-identical with a missing row: `{ statusCode: 404, message: "Not found", code: "NOT_FOUND", error: "Not Found" }`. An action identifier that matches no row answers the same body (it said "Row not found for action identifier"). Branch on `code`.

### Recovery no longer tells whether an account exists

Before, an unknown identifier finished the one-time-code recovery at once ("If an account exists, …"), while a known one paused on the code form — a different response and token. Now every identifier gets the code form ([No enumeration](/auth/password-reset#no-enumeration)):

- Unknown identifiers, **inactive accounts** (pending invitations, deactivated users) and, under M2, accounts without a deliverable channel run a ghost code step: nothing is sent and no code is accepted. Inactive accounts no longer receive a recovery code.
- Under M2 (`resolveRecoveryDeliverySource` → `'registered'`) the code form no longer shows the masked destination (`ctx.public.pincode.sentTo` is absent).
- Recovery stages pending consents only after the code is verified (`ctx.consents` is unset on the code form).
- The `RECOVERY_INSTRUCTIONS_SENT` message code is gone (nothing renders it any more). Drop it from your translations.
- Recovery keeps nothing about the account in its state before the code is verified: `ctx.subject` is unset for **every** run until then, so a resolver override that reads it in recovery (`resolvePostReset`, `resolveLockout`, …) sees it unset. The account is looked up from the typed identifier when a code is sent and when one is checked.

### One-time codes: server-side limits, bound and single-use

Applies to every emailed or texted code — recovery, the email/SMS second factor, signup, enrolment, the federated link proof ([One-time codes](/moost/workflows#one-time-codes)).

- The attempt limit (`mfa.pincodeMaxAttempts`) is counted on the server, in `lockoutShadowStore`, and holds against replayed older tokens. **With several instances, pass a shared `lockoutShadowStore`** (e.g. `RateLimitStoreRedis`) — the in-memory default counts per instance.
- Past the limit every submit for that code answers `AOOTH_TOO_MANY_CODE_ATTEMPTS` (it answered `AOOTH_CODE_EXPIRED` after the first). A code that verified is spent: replaying the earlier state with it answers `AOOTH_CODE_EXPIRED`.
- The state holds a keyed digest of the code instead of the code: `ctx.pin` and `ctx.pinAttempts` are gone (the code in flight is `ctx.pinNonce` + `ctx.pinDigest`). A code sent before the upgrade answers `AOOTH_CODE_EXPIRED`; the user requests a new one.
- The digests are keyed with the new `WfTriggerProvider.pincodeSecret()` — the wf-state secret by default, so nothing to configure. A workflow run outside `WfTriggerProvider` derives the same key as a default provider; with a credential store that has no derivable secret, or a provider whose `wfStateSecret()` / `pincodeSecret()` is overridden, it overrides `AuthWorkflow.pincodeKey()`.
- A recovery code works only for the account the identifier resolved to when it was sent; if the identifier resolves to another account by the time it is entered, the code reads as wrong.
- To keep recovery reads equal for every identifier, `resolvePincodeTarget` now also runs for an unknown or inactive identifier, with the placeholder subject `00000000-0000-4000-8000-000000000000`; its result, or any error it throws, is discarded there.
- A recovery code is bound to the account **and the address** it went to: with registered-channel delivery, a code sent to a channel that changed before the check answers `AOOTH_INVALID_CODE`.
- The resend wait is enforced on the server, per destination (the typed identifier for recovery and signup, the account and address otherwise) and client IP: a resend inside it answers `AOOTH_RESEND_WAIT` from any state, and a new run inside it pauses on the code form without sending. Two recovery requests for the same identifier from one IP within `mfa.pincodeResendTimeoutMs` send one code. New option `mfa.pincodeMaxSendsGlobal` (10) caps the codes per destination from all IPs per `mfa.pincodeFailureWindowMs`; past it a request sends nothing.
- New failure budgets per destination, across its codes, per `mfa.pincodeFailureWindowMs` (1 h): `mfa.pincodeMaxFailures` (10) per client IP and `mfa.pincodeMaxFailuresGlobal` (100) from all IPs. Past one, every send and check answers `429 AOOTH_CODE_LIMIT_REACHED` (new code in `AOOTH_HTTP_MESSAGES` — add it to your translations). These budgets and the resend wait key on the client IP the HTTP app resolves, not on the rate-limit interceptor's `key`: behind a proxy, set `trustProxy` on the HTTP app (see [client IP behind a proxy](/moost/rate-limit#client-ip-behind-a-proxy); the limiter's own `trustProxy` option is deprecated since 0.2.7).
- New bundled limit `aooth.send-user` (`10/1h` per account) on codes sent after a first factor (second factor, enrolment, link proof), enforced with `rateLimitInterceptors`. Re-tune or switch it off with `policies`.
- Subclass overrides: `mintPin(ctx, binding, length?, ttlMs?)` takes the binding, and `verifyPin(ctx, code, binding, target)` takes the binding and the destination key and is async; a custom send calls `await claimCodeSend(target, account?)` first and sends only when it returns `true`.

### Auto-login stops before the login stamp for an inactive account

A new `auto-login-check` step runs ahead of `record-login` on the invite, recovery and signup auto-login paths. An account deactivated meanwhile is no longer stamped with `lastLogin` and no longer fires `afterLogin`: invite and recovery finish with the fresh-login redirect, signup answers `403`. `finalize-auto-login` still refuses an inactive account itself (403), for custom schemas.

The login flow does the same: a new `check-can-sign-in` step before `record-login` finishes a run whose account was deactivated or locked while it was paused (second factor, enrolment, consent) with an error — `AOOTH_ACCOUNT_LOCKED` for a lock (unless `lockoutDisclosure: 'generic'`), else `INVALID_CREDENTIALS` — without a `lastLogin` stamp, `afterLogin` or session. `issue` and `mint-authz-code` re-check it too.

### Recommended: hash the `store` strategy's handles

aooth stores the [magic-link](/moost/workflows#magic-links) handles hashed; the `store` strategy is yours. Pass `hashHandles: true` to the `HandleStateStrategy` you return from `storeStrategy()`, so a read of the wf-state table yields no resumable invite link or paused recovery run ([state strategy](/moost/workflows#workflow-state-strategy)). Runs paused before the switch keep working: their plain (UUID) handles are still found until they are used. In production, also return a durable `magicLinkStore()`: the bounded in-memory default can be flooded.

### Rate limits: declared ids, a send limit

- `rateLimitInterceptors({ policies })` accepts only declared policy ids — the bundled ones and every `@RateLimit({ id })` — and throws on an unknown one. Import your controllers before you configure the interceptors.
- The `GET /auth/invite/post-redemption` policy is now named `aooth.invite-post-redemption` (its 429's `params.policy`; before, `AuthController.invitePostRedemption`).
- A new bundled limit, `aooth.send` (`20/15m` per IP), counts every anonymous send request of the auth workflow — recovery codes, magic links, signup codes. Over it the request answers the coded `429` and the run ends. Re-tune or switch it off with `policies`. It keys on the client IP the HTTP app resolves, never on the interceptor's `key` — set `trustProxy` on the HTTP app behind a proxy, or every caller shares the proxy's budget.

### Workflow state

- Every strategy `WfTriggerProvider` registers now records itself in the states it stores and refuses to resume another strategy's state (`410`). Tokens issued before the upgrade keep working. If you override `stateRegistry()`, you lose this.
- Encapsulated workflow tokens are padded to 256-byte buckets, so they are longer than before.
- `CredentialStoreEncapsulated` (`@aooth/auth`) accepts only the canonical base64url spelling of a token; a token with added `=` padding, whitespace or `+/` characters no longer validates.

### `RecoveryFactorForm` removed

The `RecoveryFactorForm` model is gone from `@aooth/auth-moost/atscript`. No workflow step ever rendered it: the recovery flow verifies the OTP and goes straight to the new password. Drop any `extends RecoveryFactorForm` and imports of it.

## To 0.2.5

The moost-facing packages need `moost` / `@moostjs/*` `^0.7.3` (its translator API), `@wooksjs/*` `^0.8.1`, `@atscript/typescript` `^0.2.8`, `@atscript/moost-wf` `^0.1.167` and `@atscript/db` / `@atscript/moost-db` `^0.1.171`. The SPA that renders the bundled workflow forms needs the atscript-ui client packages (`@atscript/ui-fns`, `@atscript/vue-form`, `@atscript/vue-wf`) at `^0.1.167`: the forms' expressions call `t`, the argument those versions pass. **Clients below 0.1.165 fail to render the sign-in and other workflow forms** — upgrade the client packages together with the server. An app that compiles the forms itself (an `extends` of a bundled form, or the `.as` source) needs `@atscript/ui-fns` ≥ 0.1.166 in its atscript config; with 0.1.165 the paragraph texts (`fn.value`) are not served translated and stay English.

### Localization through the moost translator

aooth's texts now go through moost's translator. Nothing changes until you register one with `setTranslator`; then:

- The auth workflow resolves each text through `AuthWorkflowOpts.messages`, then the translator in the request's locale, then the English template. An existing `messages` override keeps winning.
- Every 4xx `HttpError` aooth raises carries a `code` and `params` (new catalogues `AOOTH_HTTP_MESSAGES` and `ARBAC_MESSAGES`), and `MoostHttp` translates error bodies by code. With a translator registered, `message` can be in the user's language — branch on `code` in clients and tests, never on `message`.
- The built-in password policies carry `PP_*` codes and `params` (`PASSWORD_POLICY_MESSAGES`); the set-password forms list their rules and failures in the request's language. `PolicyCheckResult.policies` entries and `POLICY_VIOLATION`'s `params.policies` gain `errorMessage`, `code` and `params` (all optional in the type).
- Workflow texts that were hard-coded are catalogue codes now — the password screens' headings and intros (`CHANGE_PASSWORD_*`, `SET_PASSWORD_*`), the invite confirmation (`ACCOUNT_CREATED`), pincode and address checks, the OTP disclosure and the manage-MFA results. The English wording is unchanged.
- Texts are resolved per response: the workflow state keeps codes (or your own text), never a translation, so a flow resumed in another language answers in that language. `WfTriggerProvider` strips the rendered `ctx.public` projection before a paused state is persisted; your own `beforePersist` hook still runs, after the strip. **Changed hooks:** `resolveSetPasswordCopy()` returns `SetPasswordCopy` — by default the codes (`headingCode` / `introCode`) instead of English text; `heading` / `intro` you return are shown as is and win over the codes. `resolveAccept()` no longer returns a default `confirmationMessage` (the confirmation renders `ACCOUNT_CREATED`); a `confirmationMessage` you return is shown as is. An override that read the default text from `super` now gets codes.
- The rate limiter's default 429 text is `RATE_LIMIT_MESSAGES.RATE_LIMITED` (`@aooth/auth`), now `"Too many requests. Retry after {retryAfter} s."` — plural-safe, with the 429's own `retryAfter` (seconds); it read "Too many requests. Please try again in 4 minutes 32 seconds." before. Rule messages may use `{limit}`, `{window}`, `{retryAfter}` (seconds) besides the <code v-pre>{{…}}</code> placeholders. Under a translator a rule's own English `message` is replaced by the `RATE_LIMITED` translation.
- `AuthEmailEvent`, `AuthSmsEvent` and `AuthDeliveryPayload` carry `locale` — copy `payload.locale` across when your `deliver()` builds your own events.
- The workflow forms are served in the request's language: labels, action and option labels and validator messages are translated, and the texts the forms' expressions build go through `t(text, params)`, keyed by the English text, and are served with the form. The English wording is unchanged. To show them translated in the browser, provide the locale with atscript-ui's `provideAsLocale` — see [Forms in the user's language](/moost/messages#forms-in-the-user-s-language).
- `UserAuthError`'s default messages are exported as `USER_AUTH_ERROR_MESSAGES` (`@aooth/user`), keyed by type, and registered by `@aooth/auth-moost`.

The catalogues are registered with moost's `registerMessages` on import. See [Messages & Localization](/moost/messages).

### ARBAC and two-level aggregates

For atscript-db's two-level aggregates (`$from`) and conditional aggregates:

- A scope may gate `$from` like any boolean control: `controls: { $from: false }` answers 403 `CONTROL_NOT_ALLOWED`.
- Under a `$groupBy` whitelist the outer level of a two-level aggregate may group by the inner level's columns (its keys and aliases); before 0.2.5 an outer `$groupBy` on an inner alias answered 403. The inner keys still meet the whitelist.
- `/meta` drops `nestedAggregates` (and `from`) when `$from`, `$groupBy` or `$select` is denied, and `conditionalAggregates` / `distinctFieldLists` when `$groupBy` or `$select` is.

See [DB Controllers — control gates](/moost/db-controllers#control-gates).

## To 0.2.4

### Reads inside write handlers answer 403

On an ARBAC DB controller, a read (`this.getOne()`, `this.getOneComposite()`, `this.query()`, `this.pages()`, `this.geo()`) inside an override of `insert`, `update`, `replace`, `remove` or `removeComposite` now answers **403**. Before 0.2.4 that read ran with the write grant, so a caller could see rows and fields their read grant hides. The 403 comes after the write has committed.

If an override answers the written row, read it with `readBackUnderReadGrant`. It uses the caller's read grant on the `/one` handler and returns `undefined` when that grant does not allow the read:

```ts
await super.update(payload);
const row = await readBackUnderReadGrant(payload.id, () => this.getOne(String(payload.id), ""));
```

See [Reading inside a write handler override](/moost/db-controllers#reading-inside-a-write-handler-override).

### Additive

- **Inserted row on an ARBAC DB controller.** A controller that overrides `returnRepresentation()` to return `true` answers `POST /` with `Prefer: return=representation` with the stored row as `row`, exactly as `GET /one/:id` would answer the caller. Off by default. See [Returning the inserted row](/moost/db-controllers#returning-the-inserted-row-prefer-return-representation).

## To 0.2.3

The moost-facing packages peer on `moost` / `@moostjs/*` `^0.7.2`, `@atscript/typescript` `^0.2.4`, `@atscript/moost-wf` `^0.1.164` and `@atscript/db` / `@atscript/moost-db` `^0.1.168` ([Installation — peer dependencies](./installation#per-package-peer-dependencies)). moost 0.7.2 accumulates class-level interceptors, pipes and auth transports along `extends` under `@Inherit()`, so a subclass of an aooth controller keeps the base class's guards and error mapping.

Additive, no action needed:

- **Workflow trigger hooks.** `WfTriggerProvider.triggerHooks()` and `@WfTrigger({ around, beforePersist, renderEnvelope, restoreOnError, maxRestores })` — transactions around a step, pre-persist checks, custom rendering and retryable links. `restoreOnError` is opt-in and also works on allow-listed routes. See [Trigger hooks](/moost/workflows#trigger-hooks).
- **Coded 429.** A rate-limited request answers `code: "RATE_LIMITED"` with `params` (`limit`, `window` and `retryAfter` in seconds), so clients translate by code instead of parsing `message`. See [Rate Limiting](/moost/rate-limit).
- **`userAuthErrorToHttp()` / `userAuthErrorInterceptor`** map a `UserAuthError` to a coded 4xx `HttpError`. See [Errors — HTTP mapping](/user/errors#http-mapping).
- **`UserService.revokeInvitation(id)`** cancels a pending invite, safely against a racing acceptance; the invite link then answers `410`. See [Revoking an invite](/moost/invites#revoking-an-invite).
- **`useArbac().principal()`** returns the user id, effective roles and attributes. See [`principal()`](/moost/arbac-authorize#principal).

## To 0.2.2

Dependency update only. The moost-facing packages peer on `moost` / `@moostjs/*` `^0.7.1`, `@atscript/typescript` `^0.2.3`, `@atscript/moost-wf` `^0.1.163` and `@atscript/db` / `@atscript/moost-db` `^0.1.167` ([Installation — peer dependencies](./installation#per-package-peer-dependencies)). Use `@atscript/typescript` 0.2.3: 0.2.2 is not installable from npm. If you added an `@atscript/core>glob` override for the glob advisories, remove it — `@atscript/core` 0.2.3 depends on glob 14.

## To 0.2.1

### Ecosystem line: moost 0.7, wooks 0.8, atscript 0.2

The moost-facing packages now peer on `moost` / `@moostjs/*` `^0.7.0`, `@wooksjs/*` `^0.8.0`, `@atscript/typescript` `^0.2.1` and `@atscript/db` / `@atscript/moost-db` `^0.1.166` (full list: [Installation — peer dependencies](./installation#per-package-peer-dependencies)). Upgrade the whole stack in one step, and read the moost 0.7 and wooks 0.8 release notes for changes to your own handlers — among them, numeric cookie and cache durations are seconds, and a `PUT` / `PATCH` / `DELETE` that returns a body answers `200`.

What this changes in aooth:

- **`OAuthController.unlink`** (`DELETE /auth/oauth/:provider/:subject`) answers `200` instead of `202`. Accept any `2xx` in clients.
- **Rate-limit `trustProxy: true`** trusts exactly one proxy hop and reads the right-most `x-forwarded-for` entry (it read the left-most, which a client can forge). Behind more than one proxy, or with the app also reachable directly, leave it off and configure `trustProxy` on the wooks HTTP app instead — see [Rate Limiting](/moost/rate-limit#ratelimitinterceptors-options-—-the-interceptor-pair).
- Cookies aooth sets (session, refresh, trusted device, OAuth CSRF, authorize binding) keep their lifetimes — no action needed.

### `RedisLike` must support `SET … XX`

`CredentialStoreRedis` now rewrites existing credentials with a conditional `SET key value PX ms XX`, so a write racing a logout can't bring a revoked credential back. An `ioredis` client already fits. A hand-written adapter (for example over `node-redis`) must pass `XX` through and resolve `null` when the key is missing — see [Stores — `RedisLike`](/auth/stores#redislike-—-structural-typing). A custom `CredentialStore` must likewise never upsert in `update` / `touch` ([method semantics](/auth/stores#method-semantics)).

### Session revocation and password changes

No code changes; behaviour you may notice:

- A refresh in flight can no longer outlive a logout or session revocation on a stateful store — it fails with `INVALID_TOKEN`. A revocation that keeps finding fresh rows after 8 passes throws; retry it. Point the store at a primary, not a lagging replica. See [Sessions — revoking sessions](/auth/sessions#revoking-sessions).
- Changing the password ends the session it was changed from, as well as the others the flow revokes ([Change password](/moost/workflows#change-password-auth-change-password-flow)).
- A forced password change at sign-in (initial or expired password) revokes the user's existing sessions, and a sign-in paused across a password change made elsewhere ends with `PASSWORD_CHANGED_SIGN_IN_AGAIN` — translate that new code if you localize the [message catalogue](/moost/messages) (untranslated codes fall back to English).
- A refused refresh **cookie** clears both auth cookies ([`POST /auth/refresh`](/moost/controllers#post-auth-refresh)).

## To 0.2.0

### Changed defaults

| Change                                                                                                                                                                           | Where it is documented                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Tokens appear in JSON bodies only under `exposeTokensInBody` (default `!enableCookie`), no longer whenever `enableBearer` is on                                                  | [Config Reference](/moost/config#authoptions)                                             |
| `@WfTrigger({ allow })` also checks resumes, and `allow: []` refuses every workflow                                                                                              | [Workflows — trigger allow lists](/moost/workflows#trigger-allow-lists-start-and-resume)  |
| `createAuthedFetch` logs out only on a 400/401/403 from refresh (`logoutOn: 'any-failure'` restores the old behaviour)                                                           | [Client](/auth/client#options)                                                            |
| Stacked `@RateLimit` decorators are independent policies (the last one used to replace the others)                                                                               | [Rate Limiting — stacking](/moost/rate-limit#stacking-decorators-—-independent-policies)  |
| `lockoutDisclosure` defaults to `'uniform'` — unknown handles lock like real accounts, so the lock message no longer tells which handles exist (`'reveal'` is the old behaviour) | [Workflows — lockout disclosure](/moost/workflows#lockout-disclosure)                     |
| A re-invite voids the earlier links of that account (`410 INVITE_REPLACED`)                                                                                                      | [Invites — re-invites](/moost/invites#re-invites)                                         |
| `CredentialStoreAtscriptDb` refuses credentials with restricting metadata when the table has no metadata column                                                                  | [Stores — metadata column](/auth/stores#metadata-column-options-and-the-fail-closed-rule) |
| An ARBAC allow rule whose scope returns `null` / `undefined` denies (it used to allow with no scope)                                                                             | [Builder API](/arbac/builder#a-scope-that-returns-null-undefined-admits-nothing)          |
| A `$with` control whitelist checks nested relations as dotted paths (`"author.org"`)                                                                                             | [DB Controllers — control gates](/moost/db-controllers#control-gates)                     |
| `/meta` no longer offers fields pinned by a write scope's `set` as inputs                                                                                                        | [DB Controllers — `allowedFields` and `set`](/moost/db-controllers#allowedfields-and-set) |
| A failing ARBAC user provider answers a generic `401`; its error message is logged, not sent                                                                                     | [ARBAC Authorize](/moost/arbac-authorize#arbacauthorizeinterceptor)                       |

### Moved export

`getAoothCredentialMetadataSpec` moved from `@aooth/arbac-moost/atscript` to `@aooth/auth/atscript-db` — update the import ([API](/api/auth#getaoothcredentialmetadataspec-authority-metadata-keys)).

### Schema

`@aooth/user` adds two optional account fields, `account.invitedBy` and `account.inviteNonce`. Run your schema sync after upgrading ([Credentials Model](/user/credentials)).

### New opt-ins

Nothing changes until you turn these on: hashed tokens at rest ([`tokens.hashAtRest`](/auth/credentials#tokens-at-rest-tokens-hashatrest)), persistent "stay signed in" cookies ([Config](/moost/config#persistent-cookies-stay-signed-in)), the message catalogue ([Messages & Localization](/moost/messages)) and the invite options ([Invites](/moost/invites)).

## See also

- [Installation](./installation) — packages and peer dependencies of the current release.
- [Ecosystem & Packages](./ecosystem) — which package owns what.
