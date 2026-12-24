# Quick Start

This walkthrough builds a minimal moost HTTP app with:

- A `.as`-modelled user table backed by `@atscript/db-sqlite`.
- JWT-issued sessions managed by `AuthCredential`.
- The unified `AuthWorkflow` (login / invite / recovery) mounted under `/auth/trigger`.
- An ARBAC-aware `GET /me` route guarded by both the auth and arbac interceptors.

Every snippet below is lifted from the working `packages/e2e-demo/` app — wire each block in order and you have a runnable server. Source references: [`e2e-demo/src/app.ts`](https://github.com/moostjs/aoothjs/blob/main/packages/e2e-demo/src/app.ts) and [`e2e-demo/src/aooth.ts`](https://github.com/moostjs/aoothjs/blob/main/packages/e2e-demo/src/aooth.ts).

## 1. Install packages

```bash
pnpm add @aooth/user @aooth/auth @aooth/auth-moost \
         @aooth/arbac @aooth/arbac-moost \
         moost @moostjs/event-http @moostjs/event-wf \
         @wooksjs/event-core @wooksjs/event-http @wooksjs/http-body \
         @atscript/core @atscript/typescript @atscript/db @atscript/db-sqlite @atscript/moost-db @atscript/moost-wf \
         @uniqu/core better-sqlite3
pnpm add -D unplugin-atscript
```

::: info Catalogued versions
The aoothjs monorepo pins `moost`, `@moostjs/*`, `@atscript/*`, and `vite-plus` in `pnpm-workspace.yaml`. Match those versions when consuming the `@aooth/*` workspace packages out-of-tree.
:::

## 2. Configure atscript

Create `atscript.config.mts` so the compiler understands the `@arbac.*` annotations used by the bundled `AoothArbacUserCredentials` model.

```ts:line-numbers
import arbacPlugin from '@aooth/arbac-moost/plugin'
import { defineConfig } from '@atscript/core'
import dbPlugin from '@atscript/db/plugin'
import wfPlugin from '@atscript/moost-wf/plugin'
import ts from '@atscript/typescript'

export default defineConfig({
  rootDir: 'src',
  plugins: [ts(), dbPlugin(), wfPlugin(), arbacPlugin()],
  format: 'dts',
  unknownAnnotation: 'warn',
})
```

Add `"gen:atscript": "asc -f dts"` to `package.json` and run it once: it emits `*.as.d.ts` siblings next to every `.as` file.

## 3. Define your user model

Extend `AoothArbacUserCredentials` to add the columns your app needs. Mark one `@arbac.attribute` per scope key (here, `tenantId`) — those become the keys the role's `scope` functions can read.

::: code-group

```ts [src/models/user.as]
import { AoothArbacUserCredentials } from '@aooth/arbac-moost/atscript/models'

// `id` (PK / @meta.id — the auth subject), `username` + `email` (unique
// handles), and `version` are all inherited. Add only your own columns.
// The provider resolves users by `@meta.id` (= the subject) with no @arbac.userId.
@db.table 'users'
export interface AppUser extends AoothArbacUserCredentials {
    @arbac.attribute
    @meta.required
    tenantId: string

    @db.default.now
    createdAt: number.timestamp
}
```

:::

::: tip Why `AoothArbacUserCredentials` and not `AoothUserCredentials`
`AoothArbacUserCredentials` is just `AoothUserCredentials` + `@arbac.role roles: string[]`. If you only need authentication (no RBAC) you can extend `@aooth/user/atscript-db/model.as`'s `AoothUserCredentials` directly. See [Using atscript-db Models](./atscript-db).
:::

## 4. Wire the database

```ts:line-numbers
import { DbSpace } from '@atscript/db'
import { syncSchema } from '@atscript/db/sync'
import { BetterSqlite3Driver, SqliteAdapter } from '@atscript/db-sqlite'
import { AoothAuthCredential } from '@aooth/auth/atscript-db/model.as'
import { AppUser } from './models/user.as'

const driver = new BetterSqlite3Driver('./app.db')
const db = new DbSpace(() => new SqliteAdapter(driver))

const tables = {
  users: db.getTable(AppUser),
  credentials: db.getTable(AoothAuthCredential),
}

await syncSchema(db, [AppUser, AoothAuthCredential])
```

::: warning Schema sync
`syncSchema()` is idempotent and safe to run on every boot. It acquires the `__atscript_control` lock so multi-process startup is also safe.
:::

## 5. Compose `UserService` + `AuthCredential`

The pattern below mirrors [`createAooth()`](https://github.com/moostjs/aoothjs/blob/main/packages/e2e-demo/src/aooth.ts) in the demo.

```ts:line-numbers
import { AuthCredential, CredentialStoreJwt, DenylistStoreMemory } from '@aooth/auth'
import { UserService, definePasswordPolicy, ppHasMinLength, ppHasNumber } from '@aooth/user'
import { UsersStoreAtscriptDb, type AuthUserTable } from '@aooth/user/atscript-db'
import { CredentialStoreAtscriptDb } from '@aooth/auth/atscript-db'
import type { AppUser } from './models/user.as'

const denylist = new DenylistStoreMemory()

const userStore = new UsersStoreAtscriptDb<AppUser>({
  table: tables.users as unknown as AuthUserTable<AppUser>,
})

const userService = new UserService<AppUser>(userStore, {
  password: {
    historyLength: 5,
    policies: [
      ppHasMinLength(8),
      definePasswordPolicy({
        rule: (v: string) => /[A-Za-z]/.test(v),
        args: [],
        description: 'Contains a letter',
      }),
      ppHasNumber(1),
    ],
  },
  lockout: { threshold: 5, duration: 15 * 60_000 },
})

const credentialStore = new CredentialStoreJwt<Record<string, unknown>>({
  algorithm: 'HS256',
  secret: process.env.JWT_SECRET!,
  denylist,
})

const authCredential = new AuthCredential<Record<string, unknown>>({
  store: credentialStore,
  method: 'token',
  accessTtl: 60 * 60_000,
  refresh: { ttl: 30 * 24 * 3600_000, rotation: 'always' },
  denylist,
})
```

::: tip Stateful credential store? Hash tokens at rest
With a stateful store (`CredentialStoreAtscriptDb`, Redis or memory) instead of the JWT store, add `tokens: { hashAtRest: true }` to `AuthCredential` so the table holds token hashes, not usable tokens. See [Tokens at rest](../auth/credentials#tokens-at-rest-tokens-hashatrest).
:::

The cast on `tables.users` bridges atscript-db's generic row shape (`Record<string, unknown>`) into the narrower `AuthUserTable<AppUser>` surface that `UsersStoreAtscriptDb` actually calls — copy as-is, no runtime cost. See [`aooth.ts`](https://github.com/moostjs/aoothjs/blob/main/packages/e2e-demo/src/aooth.ts).

## 6. Define a role

```ts:line-numbers
import { allowTableRead, defineRole } from '@aooth/arbac'
import type { ArbacDbScope } from '@aooth/arbac-moost'

type UserAttrs = { tenantId: string }

export const memberRole = defineRole<UserAttrs, ArbacDbScope>()
  .id('member')
  .name('Member')
  .allow('me', 'read')
  .use(
    allowTableRead<UserAttrs, ArbacDbScope>('users', {
      scope: (attrs) => ({ filter: { tenantId: attrs.tenantId } }),
    }),
  )
  .build()
```

`allow('me', 'read')` matches the controller below — `@ArbacResource('me')` on the class and `@ArbacAction('read')` on the method are what `arbacAuthorizeInterceptor` looks up against the role's rule list. (If you omit them the interceptor falls back to `@Controller(id)` and the method name, but explicit is safer — a typo'd handler name silently denies.)

## 7. Build the moost app

```ts:line-numbers
import {
  ArbacAction,
  arbacAuthorizeInterceptor,
  ArbacResource,
  ArbacUserProviderToken,
  MoostArbac,
  type ArbacDbScope,
} from '@aooth/arbac-moost'
import { AtscriptArbacUserProvider } from '@aooth/arbac-moost/atscript'
import {
  AuthController,
  authGuardInterceptor,
  AuthWorkflow,
  ConsentStore,
  createAuthEmailOutlet,
  useAuth,
  UserId,
  WfTrigger,
  WfTriggerProvider,
} from '@aooth/auth-moost'
import { AuthCredential } from '@aooth/auth'
import { UserService } from '@aooth/user'
import { AsWfStore, formInputInterceptor } from '@atscript/moost-wf'
import { HandleStateStrategy, MoostWf, type WfStateStrategy } from '@moostjs/event-wf'
import { Get, MoostHttp } from '@moostjs/event-http'
import {
  Controller, createProvideRegistry, createReplaceRegistry,
  getMoostInfact, Inherit, Injectable, Moost,
} from 'moost'
import { AppUser } from './models/user.as'
import { memberRole } from './roles/member'

@Controller('me')
@ArbacResource('me')
class MeController {
  @Get()
  @ArbacAction('read')
  whoami(@UserId() userId: string) {
    return { userId }
  }
}
```

::: warning `@Public()` is dual-purpose
`@Public()` from `@aooth/auth-moost` writes BOTH `authPublic=true` AND `arbacPublic=true`. There is no separate `@ArbacPublic`, so a route can't bypass one guard without the other.
:::

### 7a. The workflow

There is **one** workflow class — `AuthWorkflow` — declaring six `@Workflow` schemas (`auth/login/flow`, `auth/invite/start`, `auth/recovery/flow`, `auth/signup/flow`, and the guarded `auth/change-password/flow` and `auth/add-mfa/flow`). If the default opts suit you, register it directly:

```ts
app.registerControllers(AuthController, AuthWorkflow);
```

When you need custom infrastructure opts or to override `protected` policy hooks (`deliver`, `resolveXxx`), subclass it. Re-declare the **4-arg** constructor (the 4th param is the `ConsentStore`) so TS emits `design:paramtypes`:

```ts:line-numbers
import type { AuthDeliveryPayload, AuthWfCtx } from '@aooth/auth-moost'

@Inherit()
@Controller() // SINGLETON
class AppAuth extends AuthWorkflow {
  constructor(users: UserService, auth: AuthCredential, consents: ConsentStore) {
    super({ totpIssuer: 'AcmeCorp' }, users, auth, consents)
  }
  protected override resolveMfaPolicy(_ctx: AuthWfCtx) {
    return {
      mode: 'optional' as const,
      availableTransports: ['email' as const, 'totp' as const],
      issuer: this.opts.totpIssuer,
    }
  }
  protected override async deliver(payload: AuthDeliveryPayload) {
    // forward to your EmailSender / SmsSender, routed by payload.kind + payload.channel
  }
}

app.setReplaceRegistry(createReplaceRegistry([AuthWorkflow, AppAuth]))
app.registerControllers(AuthController, AppAuth)
```

::: warning Re-apply decorators + re-declare the constructor
The base constructor's first parameter is the plain options object, which DI cannot resolve — so the subclass declares its own constructor (DI resolves only the subclass's own parameters) and passes the options to `super(...)`. `@Inherit()` carries the parent's `@Workflow` / `@WorkflowSchema` / `@Step` / `@Public` metadata — without it the subclass serves no workflow steps; `@Controller()` keeps the SINGLETON scope. Add `@Injectable("FOR_EVENT")` ONLY if the constructor reads request-scoped composables.
:::

### 7b. ARBAC user provider

```ts:line-numbers
import type { ArbacUserTable } from '@aooth/arbac-moost/atscript'

@Injectable()
class AppArbacUserProvider extends AtscriptArbacUserProvider<AppUser> {
  constructor() {
    // Provider resolves users by `@meta.id` (= `id` = the auth subject) —
    // no `@arbac.userId` annotate, no shim.
    super(AppUser, db.getTable(AppUser) as unknown as ArbacUserTable<AppUser>)
  }
  override getUserId(): string {
    // Returns the stable `id` — the token subject `auth.issue(subject)` set.
    return useAuth().getUserId()
  }
}
```

The provider reads `@arbac.role` and `@arbac.attribute` from the user model and turns each request into `{ roles: string[], attrs: UserAttrs }` for the evaluator. The cast on `db.getTable(AppUser)` is required because `AtscriptDbTable.findOne` is typed wider (engine-specific `controls.*` keys) than `ArbacUserTable.findOne` — structurally compatible at runtime.

### 7c. WF trigger provider

The default `WfTriggerProvider` persists nothing durable (state rides inside the SPA-held encapsulated token) and has no email outlet. Subclass it to make state durable via `storeStrategy()` and add the magic-link mailer. The constructor is `(wf, auth)`.

```ts:line-numbers
@Injectable()
class AppWfTriggerProvider extends WfTriggerProvider {
  constructor(wf: MoostWf, auth: AuthCredential) {
    super(wf, auth)
    this.outlets = [
      ...this.outlets,
      createAuthEmailOutlet({
        emailSender,
        buildMagicLinkUrl: (kind, token, ctx) =>
          `${process.env.FRONTEND_URL}/${kind === 'recovery.magicLink' ? 'recover' : kind === 'login.magicLink' ? 'login' : 'accept-invite'}?wfs=${token}${ctx?.userId ? `&uid=${ctx.userId}` : ''}`,
        magicLinkTtlMs: () => 60 * 60_000,
      }),
    ]
  }
  // Make the durable `store` strategy real — override storeStrategy(), do NOT assign `this.state`.
  protected override storeStrategy(): WfStateStrategy {
    // hashHandles: a read of the table yields no resumable token
    // defaultTtl: pauses with no expiry of their own (sign-in, an invite after its password)
    return new HandleStateStrategy({
      store: new AsWfStore({ table: tables.wfStates }),
      hashHandles: true,
      defaultTtl: 60 * 60_000,
    })
  }
}
```

### 7d. Boot

```ts:line-numbers
const app = new Moost()
const http = new MoostHttp()
app.adapter(http)
app.adapter(new MoostWf())

app.setProvideRegistry(createProvideRegistry(
  [AuthCredential, () => authCredential],
  [UserService,    () => userService],
  ['EmailSender',  () => emailSender],
))

app.setReplaceRegistry(createReplaceRegistry(
  [WfTriggerProvider,      AppWfTriggerProvider],
  [ArbacUserProviderToken, AppArbacUserProvider],
  [AuthWorkflow,           AppAuth],
))

app.applyGlobalInterceptors(authGuardInterceptor({ cookie: { secure: false } }))
app.applyGlobalInterceptors(formInputInterceptor())
app.applyGlobalInterceptors(arbacAuthorizeInterceptor)

app.registerControllers(AuthController, AppAuth, MeController)
await app.init()
await http.listen(3000)

const arbac = (await getMoostInfact().get(MoostArbac)) as MoostArbac<UserAttrs, ArbacDbScope>
arbac.registerRole(memberRole)
```

::: info Why register roles after `init()`
`MoostArbac` is `@Injectable()` and constructed lazily by moost's IoC container. Grabbing it via `getMoostInfact().get(MoostArbac)` after `init()` is the simple form — roles registered this way persist for the process lifetime. For larger role sets, prefer providing a pre-populated `MoostArbac` from your `setProvideRegistry` factory so the role list is set before any request hits the interceptor.
:::

## 8. Create a user and log in

Seed a user — the workflow is the production path, but for first boot you can call the service directly:

```ts:line-numbers
await userService.createUser('alice', 'CorrectHorse123', {
  tenantId: 't1',
  roles: ['member'],
} as Partial<AppUser>)
await userService.activateAccount('alice')
```

::: warning `createUser` writes `account.active: false`
`AuthWorkflow`'s invite accept phase relies on this default — pending invitees stay inactive until accept. For seed scripts and admin-create flows, **call `activateAccount(user.id)` after** (pass the `id` from `createUser`'s result) or `login()` throws `UserAuthError("INACTIVE")`, which the login workflow deliberately re-maps to `"Invalid credentials"` (anti-enumeration). The client-side failure looks identical to a wrong password.
:::

Trigger the login workflow (this is the same wire your frontend's `<AsWfForm>` posts). **Start** a run by naming the workflow id in `wfid`; **resume** by sending back the `wfs` token plus `input`:

```bash
# Start — `wfid` names the workflow to start (no wfs yet)
curl -X POST http://localhost:3000/auth/trigger \
  -H 'content-type: application/json' \
  -d '{"wfid":"auth/login/flow"}'
```

The first call returns a paused-form envelope containing `LoginCredentialsForm` and a `wfs` token — the workflow-session handle, **reused on every subsequent step until the run finishes**. Submit credentials (form values go under `input.formData`):

```bash
curl -X POST http://localhost:3000/auth/trigger -c cookies.txt \
  -H 'content-type: application/json' \
  -d '{"wfs":"<wfs-from-initial-response>","input":{"formData":{"username":"alice","password":"CorrectHorse123"}}}'
```

::: tip `wfid` starts, `wfs` resumes
On **start** there is no token — the body carries `wfid` (the workflow id). On every later step the body carries the `wfs` token instead; the engine resumes the in-flight run. The `wfs` value stays the same across `wf.requireInput` re-renders, refresh, bookmark, and multi-tab — it changes when a step accepts a code or a password (the old one then answers `410`), so always send the `wfs` of the latest response. See [Workflows — state tokens](../moost/workflows#workflow-state-tokens-wfs).
:::

On success the envelope's `type` is `"data"`, the response sets the `aooth_session` + `aooth_refresh` httpOnly cookies (saved to `cookies.txt` above), and `data` carries `userId`, `accessExpiresAt` and `refreshExpiresAt` — **no token material**. Tokens appear in JSON bodies only when you set `exposeTokensInBody: true` on the guard (for CLI / mobile clients — see [Config](../moost/config#authoptions)).

Hit the protected route with the session cookie:

```bash
curl http://localhost:3000/me -b cookies.txt
# → { "userId": "9f8c2e10-…" }   ← alice's stable id (the token subject), not her username
```

## What the request just did

1. `authGuardInterceptor` read the access token from the `aooth_session` cookie, validated it via `AuthCredential.validate()` and stashed `AuthContext { userId: '<alice-id>' }` onto the event — `userId` is the stable surrogate `id`, the token `sub`.
2. `arbacAuthorizeInterceptor` resolved `resource = 'me'` (from class-level `@ArbacResource('me')`), `action = 'read'` (from method-level `@ArbacAction('read')`), instantiated `AppArbacUserProvider`, fetched alice's `{ roles: ['member'], attrs: { tenantId: 't1' } }` (looked up by that id via `@meta.id`), and called `Arbac.evaluate(...)`.
3. The `memberRole`'s `.allow('me', 'read')` rule matched. Scopes were set on the event.
4. The handler ran, `useAuth().getUserId()` returned alice's `id`, and moost serialised the response.

## What else `/auth/*` ships

`AuthController` mounts seven routes under `@Controller('auth')`. These five are `@Public()` (the auth guard does not block them — they validate their own inputs):

| Method + path                      | Body / Query                   | Purpose                                                                                                                                           |
| ---------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /auth/logout`                | `{ refreshToken? }` (optional) | Revokes the current access token + refresh (cookie or body). Always clears `aooth_session` / `aooth_refresh` cookies.                             |
| `POST /auth/refresh`               | `{ refreshToken? }` (optional) | Trades a refresh token for a fresh access + refresh pair (as cookies; in the body only with `exposeTokensInBody`). Reads cookie if no body field. |
| `GET /auth/status`                 | —                              | Returns the resolved `AuthContext { userId, claims }` if the guard could validate; 401 otherwise.                                                 |
| `POST /auth/trigger`               | `{ wfid?, wfs?, input? }`      | Drives any workflow in `DEFAULT_AUTH_WORKFLOWS = ['auth/login/flow', 'auth/invite/start', 'auth/recovery/flow', 'auth/signup/flow']`.             |
| `GET /auth/invite/post-redemption` | `?uid=<userId>`                | Idempotent "already accepted" envelope for re-clicked invite links (needs a `UserService`; rate limited; unknown and pending ids → the same 404). |

Two further routes — `POST /auth/change-password` and `POST /auth/add-mfa` — are **not** `@Public()`: they're ARBAC-gated authenticated self-service flows, each switched on by granting its resource (`allow('auth.change-password', '*')` / `allow('auth.add-mfa', '*')`). See [REST Controllers](/moost/controllers) and [Workflows](/moost/workflows#add-mfa-auth-add-mfa-flow).

Subclass `AuthController` to widen the trigger allow-list (override `triggerWf()` with your own `@WfTrigger({ allow })`). The list governs resuming as well as starting: a `wfs` of a workflow outside it is refused with 403.

Self-signup, password reset, and invite acceptance are all flows of the same `AuthWorkflow` — drive them through the same `/auth/trigger` wire by starting `auth/signup/flow`, `auth/recovery/flow`, or `auth/invite/start`. (Self-signup is off by default — enable it via `resolveSignupPolicy().allowSignup`.) See the [Moost integration guide](../moost/) for the option + resolver surface.

## Common flows

End-to-end snippets for the four most-asked Day-1 recipes. Each one assumes the Quick Start app is running with `AppAuth` (the `AuthWorkflow` subclass) registered — all the flows live on that one class.

### Guard a single route by role

```ts:line-numbers
import { ArbacAction, ArbacResource, useArbac } from '@aooth/arbac-moost'
import { Controller, Get } from '@moostjs/event-http'
import { allowTableRead, defineRole } from '@aooth/arbac'

// Role: editors see only their own tenant's tasks.
export const editorRole = defineRole<UserAttrs, ArbacDbScope>()
  .id('editor')
  .allow('tasks', 'read')
  .use(allowTableRead<UserAttrs, ArbacDbScope>('tasks', {
    scope: (attrs) => ({ filter: { tenantId: attrs.tenantId } }),
  }))
  .build()

@Controller('tasks')
@ArbacResource('tasks')
class TasksController {
  @Get()
  @ArbacAction('read')
  async list() {
    // Pull the scope union from the request — apply it to your DB filter.
    const scopes = useArbac().getScopes<ArbacDbScope>() ?? []
    return tables.tasks.findMany({ filter: scopes[0]?.filter ?? {} })
  }
}
```

A request from a user whose `@arbac.attribute tenantId` is `'t1'` will see `scopes[0].filter = { tenantId: 't1' }` — apply it directly to the query.

### Password reset (recovery flow)

The recovery flow (`auth/recovery/flow`) is a multi-step run that pauses on each user interaction. The envelope's `wfs` is the **workflow-session handle** you send back with the next step. By default recovery mails a one-time code; this recipe sends a **magic link** instead — add the resolver to `AppAuth`:

```ts
class AppAuth extends AuthWorkflow {
  // …
  protected override resolveRecoveryDeliveryMode() {
    return "magicLink" as const; // 'otp' (default) or 'choice' (the user picks)
  }
}
```

```bash
# 1. Start: name the workflow with `wfid`; the server returns wfs + the identifier form
curl -X POST http://localhost:3000/auth/trigger \
  -H 'content-type: application/json' \
  -d '{"wfid":"auth/recovery/flow"}'

# 2. Submit the account's email. The answer is always { "sent": true, "outlet": "email" } —
#    whether or not the account exists; the link goes only to an existing account's inbox.
curl -X POST http://localhost:3000/auth/trigger \
  -H 'content-type: application/json' \
  -d '{"wfs":"<wfs-from-step-1>","input":{"formData":{"email":"alice@example.com"}}}'

# 3. The user clicks the emailed link (…/recover?wfs=<token>); the FE posts that token as wfs.
#    The link works once and expires after 15 minutes. → the new-password form + a new wfs
curl -X POST http://localhost:3000/auth/trigger \
  -H 'content-type: application/json' \
  -d '{"wfs":"<token-from-the-link>"}'

# 4. Set the new password with the wfs from step 3 → finished: a redirect to /login
curl -X POST http://localhost:3000/auth/trigger \
  -H 'content-type: application/json' \
  -d '{"wfs":"<wfs-from-step-3>","input":{"formData":{"newPassword":"NewCorrectHorse42!","confirmPassword":"NewCorrectHorse42!","consents":[]}}}'
```

The link is sent by the `createAuthEmailOutlet({ emailSender, buildMagicLinkUrl })` you wired in step 7c, with the kind `'recovery.magicLink'`. See [Workflows — Magic links](../moost/workflows#magic-links) for the guarantees (single use, expiry, no account-existence oracle).

### Refresh-token flow

After login, the response carries the `aooth_session` and `aooth_refresh` (path `/auth/refresh`) HTTP-only cookies. To rotate before expiry:

```bash
# Browsers send the cookie automatically:
curl -X POST http://localhost:3000/auth/refresh -b cookies.txt -c cookies.txt
# → { userId, accessExpiresAt, refreshExpiresAt } + rotated cookies

# Non-browser clients (guard configured with exposeTokensInBody: true) pass it in the body
# and read the rotated pair back from it:
curl -X POST http://localhost:3000/auth/refresh \
  -H 'content-type: application/json' \
  -d '{"refreshToken":"<refresh-token>"}'
# → { userId, accessToken, refreshToken, accessExpiresAt, refreshExpiresAt }
```

With `refresh: { rotation: 'always' }` (the Quick Start setting) every call mints a NEW refresh and invalidates the previous one — replaying the old refresh raises `REFRESH_REUSE_DETECTED` and ends that session. The user's other sessions go on, unless you set [`reuseResponse`](/auth/refresh) to `'user'`.

### Magic-link login

The login form can offer "Sign in with a magic link": enable it in `AppAuth`, and the link goes out through the same email outlet with the kind `'login.magicLink'` (the step-7c `buildMagicLinkUrl` sends it to `/login`):

```ts
class AppAuth extends AuthWorkflow {
  // …
  protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
    return { ...(await super.resolveAlternateCredentials(ctx)), magicLink: true };
  }
}
```

```bash
# 1. Start the login flow → the credentials form + wfs
curl -X POST http://localhost:3000/auth/trigger \
  -H 'content-type: application/json' \
  -d '{"wfid":"auth/login/flow"}'

# 2. Choose the magic link → the identifier form + a new wfs
curl -X POST http://localhost:3000/auth/trigger \
  -H 'content-type: application/json' \
  -d '{"wfs":"<wfs-from-step-1>","input":{"action":"magicLink"}}'

# 3. Submit the email or username → always { "sent": true, "outlet": "email" }
curl -X POST http://localhost:3000/auth/trigger \
  -H 'content-type: application/json' \
  -d '{"wfs":"<wfs-from-step-2>","input":{"formData":{"identifier":"alice@example.com"}}}'

# 4. The user clicks the link (…/login?wfs=<token>); the FE posts the token as wfs
curl -X POST http://localhost:3000/auth/trigger \
  -H 'content-type: application/json' \
  -d '{"wfs":"<token-from-the-link>"}'
```

The link is the **first factor only**: from step 4 the run continues exactly as after a password — the MFA challenge (or enrolment) your `resolveMfaPolicy` asks for, then the session with the same cookies as the password path. The link goes only to an inbox the account proved (its verified email or a confirmed email MFA method).

## Next steps

- [Ecosystem & Packages](./ecosystem) — see what every package contributes and how they depend on each other.
- [Using atscript-db Models](./atscript-db) — add custom columns, layer in `@arbac.attribute`, and wire `syncSchema`.
- [Moost integration](../moost/) — the unified `AuthWorkflow`, its `resolveXxx` policy hooks, MFA, invites, password reset.
- [SPA Components](../moost/spa-components) — render the workflow forms (QR, consents, password rules) in your frontend.
- [ARBAC / Scopes](../arbac/scopes) — write scopes that filter DB queries automatically.
