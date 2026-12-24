# Atscript Models

This page covers the atscript integration — the compile-time `arbacPlugin()`, the `@arbac.*` annotations it registers, the bundled `AoothArbacUserCredentials` model, the `AtscriptArbacUserProvider` runtime that auto-derives roles + attrs from a `.as` annotated user type, and the bundled forms model from `@aooth/auth-moost`.

## The two atscript surfaces

| Surface               | Subpath                                   | Purpose                                                                                                                          |
| --------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Compile-time plugin   | `@aooth/arbac-moost/plugin`               | Registers `@arbac.role` / `@arbac.attribute` / `@arbac.userId` so `.as` files type-check.                                        |
| Runtime user provider | `@aooth/arbac-moost/atscript`             | `AtscriptArbacUserProvider` builds `getRoles` / `getAttrs` automatically from the model's annotations.                           |
| Bundled user model    | `@aooth/arbac-moost/atscript/models[.as]` | `AoothArbacUserCredentials` — extends `@aooth/user`'s base credential record and pre-applies `@arbac.role` to `roles: string[]`. |
| Bundled forms model   | `@aooth/auth-moost/atscript/models.as`    | 18 form types consumed by `AuthWorkflow`. Replaceable per-workflow via `opts.forms.*`.                                           |

::: warning Compile-time vs runtime imports
`@aooth/arbac-moost/plugin` is **compile-time only** — atscript pulls it inside `atscript.config.ts`. No runtime DI surface. `@aooth/arbac-moost` (main) is the runtime — interceptor, composable, decorators, DB controllers, `MoostArbac`, hand-rolled provider base. `@aooth/arbac-moost/atscript` is the atscript-aware runtime: `AtscriptArbacUserProvider`, `ArbacUserTable`, and the re-exported `AoothArbacUserCredentials` model class.
:::

## `arbacPlugin()` in `atscript.config.ts`

```ts
// atscript.config.ts
import { defineConfig } from "@atscript/typescript/config";
import arbacPlugin from "@aooth/arbac-moost/plugin";

export default defineConfig({
  plugins: [arbacPlugin()],
  // ... your other atscript config
});
```

The plugin is a single default function exporting a `TAtscriptPlugin` that registers three `AnnotationSpec`s under the `arbac` namespace:

| Annotation         | Target | Multiple?                                                        |
| ------------------ | ------ | ---------------------------------------------------------------- |
| `@arbac.role`      | `prop` | No — exactly one                                                 |
| `@arbac.attribute` | `prop` | No — but the _user model_ can have many `@arbac.attribute` props |
| `@arbac.userId`    | `prop` | No                                                               |

## The `@arbac.*` annotations

### `@arbac.role`

Marks the field that carries the user's roles. Two valid shapes:

```as
// inline — string or string[]
interface User {
  @arbac.role
  roles: string[]
}

// rel.from — 1:N nav prop to a roles table
interface User {
  @db.rel.from
  @arbac.role
  roleAssignments: UserRole[]
}
```

::: warning `@arbac.role` is single-source, fail-loud
Exactly one `@arbac.role` field per user model. The provider's `extractRoles` resolution walks one field; finding zero or more than one is a fatal `Error` at construction time, not a runtime guess. Multi-role inheritance from base interfaces is fine — only the resolved set on the final type is counted.
:::

### `@arbac.attribute`

Marks each field that should appear in the `UserAttrs` map. Zero or more:

```as
interface User {
  @arbac.role
  roles: string[]

  @arbac.attribute
  tenantId: string

  @arbac.attribute
  department?: string
}
```

At runtime, `getAttrs(userId)` returns `{ tenantId, department }` (omitting undefined fields).

### `@arbac.userId`

Marks the field carrying the canonical user id. Optional — if omitted, the resolution chain falls through.

### User-id resolution chain

| Step | Lookup                                             | Notes                                        |
| ---- | -------------------------------------------------- | -------------------------------------------- |
| 1    | Field with `@arbac.userId`                         | Explicit. Highest priority.                  |
| 2    | Field of `@db.table.preferredId.uniqueIndex` group | Pulled from `@atscript/db`'s table metadata. |
| 3    | Field with `@meta.id`                              | The atscript primary-id annotation.          |

If none resolve, `AtscriptArbacUserProvider`'s constructor throws. Fail-loud, not fail-silent.

::: tip The default chain already matches the auth subject — leave `@arbac.userId` off
`useAuth().getUserId()` returns the stable surrogate **`id`** — the token `sub` claim `auth.issue(subject)` set, which is the base model's `@meta.id`. So the chain falls through to `@meta.id` and `findOne({ filter: { id: <subject> } })` matches with **no annotation**. Don't add `@arbac.userId username` — that points the lookup at `username` while the subject is the `id`, so no user is ever found: nobody has roles and every gated request answers 403.
:::

## The bundled `AoothArbacUserCredentials` model

[`packages/arbac-moost/src/atscript/models/user.as`](https://github.com/moostjs/aoothjs/blob/main/packages/arbac-moost/src/atscript/models/user.as):

```as
import { AoothUserCredentials } from '@aooth/user/atscript-db/model'

/**
 * Base credential record for ARBAC-enabled atscript users.
 * Pre-applies `@arbac.role` to `roles: string[]` so subclasses inherit it.
 */
export interface AoothArbacUserCredentials extends AoothUserCredentials {
    @arbac.role
    roles: string[]
}
```

Intentionally minimal. Extend it in your app model:

```as
// my-app/models/user.as
import { AoothArbacUserCredentials } from '@aooth/arbac-moost/atscript/models'

export interface MyUser extends AoothArbacUserCredentials {
  @arbac.attribute
  tenantId: string

  @arbac.attribute
  department?: string

  // ... your domain fields
}
```

Now `roles` is already typed `string[]` and pre-annotated with `@arbac.role`; you only add the `@arbac.attribute` fields.

## `AtscriptArbacUserProvider`

```ts
import { AtscriptArbacUserProvider, type ArbacUserTable } from "@aooth/arbac-moost/atscript";
import { Injectable } from "moost";
import { MyUser } from "./models/user.as";

@Injectable()
class MyArbacUserProvider extends AtscriptArbacUserProvider<MyUser> {
  constructor() {
    super(MyUser, myUserTable);
  }
  override getUserId(): string {
    return useAuth().getUserId();
  }
}
```

### Constructor — `(userType, table, options?)`

| Param      | Type                               | Purpose                                                                                                   |
| ---------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `userType` | `TAtscriptAnnotatedType`           | The runtime-metadata class generated by `unplugin-atscript` or `asc -f dts`.                              |
| `table`    | `ArbacUserTable<T>`                | A minimal `{ findOne({ filter, controls? }): Promise<T \| null> }` shim. Often an `AtscriptDbTable` cast. |
| `options`  | `AtscriptArbacUserProviderOptions` | Optional: `extraSelect` and `cache` — see below.                                                          |

### What's left abstract

Only `getUserId()`. Everything else is auto-derived:

- `getRoles(id)` — resolves through the `@arbac.role` field (inline array or `rel.from`).
- `getAttrs(id)` — collects every `@arbac.attribute` field into a `UserAttrs` map.

### `getUserId()` — the consumer's seam

Typically reads from `useAuth()`:

```ts
override getUserId(): string {
  return useAuth().getUserId();
}
```

For event kinds where the auth context isn't HTTP (e.g. a CLI script with a hard-coded admin id), override to return that id directly.

### `extractRoles` / `extractAttrs` — protected seams

If your model encodes roles in a non-standard shape (e.g. a comma-separated string field), override one of the protected `extractRoles(record)` / `extractAttrs(record)` methods:

```ts
@Injectable()
class MyArbacUserProvider extends AtscriptArbacUserProvider<MyUser> {
  constructor() {
    super(MyUser, myUserTable);
  }
  override getUserId() {
    return useAuth().getUserId();
  }

  protected override extractRoles(record: MyUser): string[] {
    return record.rolesCsv
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
}
```

### `extraSelect` — read extra fields from the same fetch

Scope functions sometimes need a user field that cannot carry `@arbac.attribute` (e.g. a `username` inherited from a base model). Don't fetch the user a second time in `getAttrs` — add the field to the provider's single fetch and read it in `extractAttrs`:

```ts
@Injectable()
class MyArbacUserProvider extends AtscriptArbacUserProvider<MyUser> {
  constructor() {
    super(MyUser, myUserTable, { extraSelect: ["username"] });
  }
  override getUserId() {
    return useAuth().getUserId();
  }
  protected override extractAttrs(record: MyUser): object {
    return { ...super.extractAttrs(record), username: record.username };
  }
}
```

`extraSelect` only widens the `$select` of the one per-event `findOne`; it does not make the fields attributes by itself.

## Per-event memoization

`getRoles(id)` and `getAttrs(id)` both dispatch through a private `fetchRecord(userId)` that runs `table.findOne({ filter: { [userIdField]: userId }, controls: { $select, $with? } })`. The result is **memoized per `(EventContext, this, userId)`** via a wooks slot — so `getRoles + getAttrs` collapse to **one round-trip per request**.

By default two distinct events do NOT share the record: a role or attribute change is seen by the very next request.

### Opt-in cross-request cache — `ArbacUserRecordCache`

For read-heavy apps, pass an `ArbacUserRecordCache` as the `cache` option to reuse a fetched record across requests for a short TTL:

```ts
import { ArbacUserRecordCache, AtscriptArbacUserProvider } from "@aooth/arbac-moost/atscript";

export const arbacUserCache = new ArbacUserRecordCache({ ttlMs: 5_000, max: 1_000 });

@Injectable()
class MyArbacUserProvider extends AtscriptArbacUserProvider<MyUser> {
  constructor() {
    super(MyUser, myUserTable, { cache: arbacUserCache });
  }
  override getUserId() {
    return useAuth().getUserId();
  }
}

// evict on this process as soon as a user is written through UserService
userService.onUserWrite((id) => arbacUserCache.invalidate(id));
```

| Option  | Default    | Meaning                                                       |
| ------- | ---------- | ------------------------------------------------------------- |
| `ttlMs` | (required) | How long a fetched record is reused. Keep it short (seconds). |
| `max`   | `1000`     | Most cached users; the oldest entry is dropped first.         |
| `now`   | `Date.now` | Clock, for tests.                                             |

::: warning Staleness is bounded by `ttlMs`, not zero

- A role / attribute change made on **another process**, or written **around** `UserService` (e.g. through a DB controller or a script), is seen only after the entry expires — at most `ttlMs` later. `invalidate(userId)` (or `invalidate()` for all) evicts on the current process only.
- Only the stored record (roles + attributes) is cached. Credential attenuation is read from the token on every request, and every policy evaluation still runs per request.
- A missing user and a failed fetch are never cached. Share one cache instance per provider class.
:::

## Injectable inheritance gotcha

::: warning `@Injectable()` does NOT carry across `extends` on its own
Every concrete subclass of `AtscriptArbacUserProvider` MUST re-apply `@Injectable()`. Without it, Moost's DI fails to instantiate the provider with an opaque "could not instantiate" error.
:::

```ts
// CORRECT
@Injectable()
class MyProvider extends AtscriptArbacUserProvider<MyUser> {
  /* ... */
}

// WRONG — Moost won't instantiate
class MyProvider extends AtscriptArbacUserProvider<MyUser> {
  /* ... */
}
```

The same gotcha applies to workflow subclasses, where the recipe is `@Inherit() @Injectable("FOR_EVENT") @Controller()`.

## Codegen — `unplugin-atscript` or `asc -f dts`

The runtime provider reads `@atscript/typescript`'s generated metadata at construction time. **`unplugin-atscript` (or `asc -f dts`) must run before app build.**

```bash
# one-shot codegen
pnpm exec asc -f dts

# or via Vite plugin
# vite.config.ts
import unpluginAtscript from "unplugin-atscript/vite";
export default defineConfig({
  plugins: [unpluginAtscript({ /* ... */ })],
});
```

Without a built `.as.d.ts` / `.as.js` pair, importing `MyUser` from `./models/user.as` will fail at runtime with `Cannot read properties of undefined (reading 'metadata')`.

## The forms model from `@aooth/auth-moost`

`AuthWorkflow` consumes these `.as` form types (among others) from [`packages/auth-moost/src/atscript/models/forms.as`](https://github.com/moostjs/aoothjs/blob/main/packages/auth-moost/src/atscript/models/forms.as):

| Form                              | Used by                                                                                                                                                                                                                      |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WithInlineConsentForm`           | Base — carries the inline `consents` field (extended by the four below)                                                                                                                                                      |
| `LoginCredentialsForm`            | Login — username + password                                                                                                                                                                                                  |
| `Select2faForm`                   | Login / invite — MFA method picker                                                                                                                                                                                           |
| `MfaCodeForm`                     | Login / invite — TOTP code entry                                                                                                                                                                                             |
| `PincodeForm`                     | Login / recovery — SMS/email OTP entry                                                                                                                                                                                       |
| `SignupForm`                      | Self-signup — email                                                                                                                                                                                                          |
| `SignupUsernameForm`              | Self-signup with [`collectUsername`](./workflows#signup-username) — email and username                                                                                                                                       |
| `EmailIdentifierForm`             | Recovery — identifier (email/username)                                                                                                                                                                                       |
| `SetPasswordForm` ⁺               | Login forced change / invite set / recovery reset                                                                                                                                                                            |
| `EnrollPickMethodForm`            | MFA enrollment — pick method                                                                                                                                                                                                 |
| `EnrollAddressForm`               | MFA enrollment — email/phone address                                                                                                                                                                                         |
| `EnrollConfirmForm` ⁺             | MFA enrollment — confirm (TOTP shows a QR)                                                                                                                                                                                   |
| `AskEmailForm` / `AskPhoneForm` ⁺ | Login — channel enrollment carrier forms                                                                                                                                                                                     |
| `TermsBumpForm` ⁺                 | Login — terms re-acceptance                                                                                                                                                                                                  |
| `ConcurrencyLimitForm`            | Login — session-limit kick prompt                                                                                                                                                                                            |
| `InviteForm`                      | Invite admin form — email / optional roles multiselect, plus the never-rendered, data-carrying `resend` action ([resend](./invites#resending-an-invite)); extend it via `forms.invite` (extra fields reach the invite hooks) |
| `InviteChooseUsernameForm`        | Invite accept — username pick (`inviteUsername: 'choose'`); signup — another username when the picked one was taken meanwhile                                                                                                |
| `MagicLinkRequestForm`            | Login — `magicLink` alt-action (`forms.magicLinkRequest`): the identifier a sign-in link is sent for                                                                                                                         |
| `MagicLinkConfirmForm`            | Magic link — the landing step ("Continue as …", `forms.magicLinkConfirm`); the link is used up on submit                                                                                                                     |
| `RecoveryModeSelectForm`          | Recovery — magic link vs one-time code (`forms.recoveryModeSelect`, `'choice'` delivery mode)                                                                                                                                |

⁺ extends `WithInlineConsentForm` (renders the inline pending-consents field).

`SetPasswordForm` and `ChangePasswordForm` take the new password's minimum length from your configured `ppHasMinLength(n)` password policy (code `PP_MIN_LENGTH`), else 8 characters. Only a policy with that code moves it: a length rule of your own with another code leaves the floor of 8, and `UserService.setPassword` called directly has no floor (its policies only). The browser checks it with the policies the form is served, and the workflow applies the same rule on the server — to a replacement `forms.setPassword` / `forms.changePassword` too; the other policies are checked by `UserService`. The message is the policy's own text, or `"Password must be at least {min} characters long"` (a form text, translated by its English text in the browser and by the `PP_MIN_LENGTH` code on the server).

Three fields carry a `@ui.form.component '<Name>'` annotation pointing at SPA components from `@atscript/vue-aooth` — register the matching component name in `<AsWfForm :components>` (see [SPA Components](./spa-components)):

| Field                            | `@ui.form.component` | Renders                                 |
| -------------------------------- | -------------------- | --------------------------------------- |
| `WithInlineConsentForm.consents` | `AsConsentArray`     | one checkbox per pending consent        |
| `SetPasswordForm.passwordRules`  | `AsPasswordRules`    | live password-policy fulfillment dots   |
| `EnrollConfirmForm.qrCode`       | `AsQrCode`           | scannable TOTP `otpauth://` QR + secret |

Every form is replaceable per-workflow through `opts.forms.<slot>`:

```ts
import { LoginCredentialsForm as MyLoginForm } from "./my-forms.as";

new AuthWorkflow({ forms: { loginCredentials: MyLoginForm } }, users, auth, consentStore);
```

Annotations used in `forms.as`: `@meta.label` / `@meta.required` / `@meta.sensitive` / `@meta.default` / `@meta.description`, `@ui.form.type` / `@ui.form.autocomplete` / `@ui.form.component` / `@ui.form.options` / `@ui.form.order` / `@ui.form.grid.colSpan` / `@ui.form.action` / `@ui.form.attr` / `@ui.form.pushDown` / `@ui.form.submit.text` / `@ui.form.validate`, the `@ui.form.fn.*` reactive family (`value` / `hidden` / `options` / `attr` / `title` / `description`), `@expect.minLength` / `@expect.maxLength` / `@expect.pattern`, and `@wf.context.pass` / `@wf.action.withData`.

The cross-flow navigation actions (login's `signup` + `magicLink`, signup's `backToLogin`, recovery's `backToLogin`) carry `@ui.form.pushDown` + `@ui.form.attr 'text'/'align'` so they render as pushed-down, centered "text + link" affordances below the submit button — see [SPA Components — cross-flow alt-action links](./spa-components#cross-flow-alt-actions).

Clients consume the forms via `@atscript/vue-wf` (`<AsWfForm>` mounts the form at the paused step automatically). See [SPA Components](./spa-components).

## See also

- [Setup](./setup) — wiring the provider via `setReplaceRegistry([ArbacUserProviderToken, ...])`.
- [ARBAC Authorize](./arbac-authorize) — how the provider feeds into the interceptor.
- [Workflows](./workflows) — how the forms are consumed at each paused step.
