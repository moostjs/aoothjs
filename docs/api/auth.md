---
description: Every export of @aooth/auth - AuthCredential with all methods and options, the stores, the rate limiter, the browser client, types and errors.
---

# @aooth/auth

Sessions, tokens, one-time links and rate limits. The guides start at [Sessions and Tokens](/auth/).

| Path                      | What is in it                                                                  |
| ------------------------- | ------------------------------------------------------------------------------ |
| `@aooth/auth`             | everything on this page up to the stores for Redis                             |
| `@aooth/auth/redis`       | [stores for Redis](#subpath-aooth-auth-redis)                                  |
| `@aooth/auth/atscript-db` | [stores for a database](#subpath-aooth-auth-atscript-db). Needs `@atscript/db` |
| `@aooth/auth/client`      | [`createAuthedFetch`](#client) for the browser                                 |
| `@aooth/auth/authz`       | the sign-in for other apps, on [its own page](./auth-authz)                    |

Times are in milliseconds.

## `AuthCredential<TPayload>` {#authcredential-tpayload-extends-object-object}

```ts
class AuthCredential<TPayload extends object = object> {
  constructor(opts: AuthCredentialOptions<TPayload>);
}
```

`TPayload` has [your own fields](/auth/credentials#keep-your-own-fields). The errors are [`AuthError`](#autherror). Every method also rejects with the error of the store when the store is down.

| Method                                       | Does                                                                                                                                                 | Throws                                                                       |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `issue(userId, options?)`                    | [Makes a session](/auth/credentials#sign-in). Checks nothing about the user. Returns an [`IssueResult`](#issueresult-refreshresult)                  | `MAX_CONCURRENT_REACHED`, `INVALID_CONFIG`                                   |
| `validate(accessToken)`                      | Returns the [`AuthContext`](#authcontext-tpayload), or `null` for every token that is not good                                                       |                                                                              |
| `refresh(refreshToken, { guard? }?)`         | [A new pair of tokens](/auth/refresh). `guard(state)` runs before anything changes, and stops it by throwing. Returns a `RefreshResult`              | `INVALID_TOKEN`, `REFRESH_REUSE_DETECTED`, `STATELESS_OPERATION_UNSUPPORTED` |
| `revoke(token)`                              | Ends one token. The rest of the session goes on                                                                                                      | `STATELESS_OPERATION_UNSUPPORTED`                                            |
| `revokeSession(userId, sessionId)`           | Ends one session                                                                                                                                     |                                                                              |
| `revokeSessionOf(token)`                     | Ends the session of an access or refresh token, also of a refresh token that was replaced. With JWT and encrypted tokens only this token             | `STATELESS_OPERATION_UNSUPPORTED`                                            |
| `revokeOtherSessions(userId, keepSessionId)` | Ends all others. Returns how many sessions                                                                                                           |                                                                              |
| `revokeAllForUser(userId)`                   | Ends everything, also tokens for programs. Returns how many tokens, as far as the store can tell                                                     |                                                                              |
| `listSessions(userId, { kind?, enrich? }?)`  | [The sessions](/auth/sessions) as `SessionInfo[]`, the last used first. Without `kind` only those of a person. `kind` is one, a list, or `"*"`       |                                                                              |
| `listForUser(userId)`                        | The living access tokens as `AuthContext[]`                                                                                                          |                                                                              |
| `canEnumerateSessions`                       | `false` for JWT and encrypted tokens. Then the lists are empty, and `revokeSession()` and `revokeOtherSessions()` do nothing                         |                                                                              |
| `reserveSession(userId, ttl, payload?)`      | Reserves a session that you issue later. Returns a handle, which is no token. `revokeAllForUser()` and `revokeOtherSessions()` end it too            |                                                                              |
| `linkReservation(handle, secret)`            | Lets `revokeSessionOf(secret)` end the reserved session and its tokens too. Call it before `issue()`. Does nothing with JWT and encrypted tokens     |                                                                              |
| `reservedSession(handle)`                    | The `sessionId` for `issue()`, or `undefined` when the reservation has ended                                                                         |                                                                              |
| `redeemReservation(handle)`                  | Call it after `issue()`, in the same transaction if you use one. `false` when the reservation has ended meanwhile: drop the tokens. `true` only once |                                                                              |
| `deriveStateKey(label?)`                     | A key of 32 bytes from the secret of the store, a different one for each `label`                                                                     | `INVALID_CONFIG` for a store without a secret                                |

### `AuthCredentialOptions<TPayload>` {#authcredentialoptions-tpayload}

| Option                 | Type                                            | Default                                                                                                                               |
| ---------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `store`                | [`CredentialStore`](#credentialstore-tpayload)  | required                                                                                                                              |
| `accessTtl`            | `number`                                        | one hour                                                                                                                              |
| `refresh`              | [`RefreshConfig`](#refreshconfig)               | none: there are no refresh tokens                                                                                                     |
| `tokens.hashAtRest`    | `boolean \| "migrate"`                          | `false`. `true` stores [only a hash](/auth/store-security)                                                                            |
| `tokens.generate`      | `() => string`                                  | a random UUID, and 32 random bytes with `hashAtRest`. Yours needs at least 128 random bits                                            |
| `tokens.isLegacyToken` | `(token: string) => boolean`                    | the form of a UUID. For `"migrate"`: which tokens may still be in the store as they are                                               |
| `maxConcurrent`        | `number`                                        | none. The [limit of sessions](/auth/session-limit)                                                                                    |
| `onLimit`              | `"reject" \| "evict-oldest"`                    | `"reject"`                                                                                                                            |
| `trackLastSeen`        | `"refresh" \| "validate" \| { every } \| false` | `false`. Note the [last activity](/auth/sessions#activity-tracking-lastseenat)                                                        |
| `validateCache`        | `{ ttlMs: number; max?: number }`               | off. Keeps checked tokens for `ttlMs`, `max` is 10,000. A sign-out on another instance is seen after that time                        |
| `onSessionsEnded`      | `(ended: SessionsEnded) => void`                | none. Called after sessions ended by an action, [to close live pages](/auth/sessions#sessions-ended)                                  |
| `method`               | `"session" \| "token"`                          | `"token"`. A label in the context, it changes nothing                                                                                 |
| `denylist`             | [`DenylistStore`](#denyliststore)               | none. A list of whole tokens that `validate()` refuses. You fill it yourself. To end JWT sessions, give the denylist to the **store** |
| `clock`                | [`Clock`](#clock)                               | the time of the computer                                                                                                              |

The two `tokens` options need a store with `persistAs()`, so not JWT or encrypted tokens.

### `RefreshConfig` {#refreshconfig}

| Option               | Type                               | Default                                                                                                                    |
| -------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `ttl`                | `number`                           | required                                                                                                                   |
| `rotation`           | `"sliding" \| "always" \| "none"`  | `"sliding"`. See the [modes](/auth/refresh). With the other two the access token ends with the refresh token at the latest |
| `rotationGraceMs`    | `number`                           | `30_000`. How long the [old token still gets the same pair](/auth/refresh#the-grace-window-and-concurrency). `0` is strict |
| `reuseResponse`      | `"session" \| "user"`              | `"session"`. What ends when an old token comes back                                                                        |
| `onRotationReuse`    | `(state: CredentialState) => void` | none. Called when that happens                                                                                             |
| `onRotationGraceHit` | `(state: CredentialState) => void` | none. Called when an old token came back in time                                                                           |

### `IssueOptions<TPayload>` {#issueoptions-tpayload}

```ts
type IssueOptions<TPayload extends object = object> = TPayload & {
  metadata?: CredentialMetadata;
  sessionId?: string;
  ttl?: number;
  expiresAt?: number;
  kind?: string;
  refresh?: false | { ttl?: number; graceMs?: number };
};
```

- Your own fields stand next to these. The [names that are taken](/auth/credentials#keep-your-own-fields) are listed in the guide.
- `sessionId`: add a token to a session that exists. Without it a new one starts.
- `ttl` or `expiresAt`: another lifetime for this access token, not both. With `refresh: { ttl }` in the same call it ends with that at the latest.
- `kind`: what the token is, such as `"pat"`. See [Personal Access Tokens](/auth/api-tokens#kinds-of-tokens).
- `refresh`: `false` for no refresh token, or [its own lifetime](/auth/refresh#per-mint-refresh-control-issueoptions-refresh), also when the option `refresh` above is not set.

`RefreshCallOptions` is the type of the second argument of `refresh()`.

### `IssueResult`, `RefreshResult` {#issueresult-refreshresult}

```ts
interface IssueResult {
  accessToken: string;
  accessExpiresAt: number;
  refreshToken?: string;
  refreshExpiresAt?: number;
}
interface RefreshResult extends IssueResult {
  userId: string;
}
```

### `AuthContext<TPayload>` {#authcontext-tpayload}

```ts
type AuthContext<TPayload extends object = object> = {
  userId: string;
  sessionId?: string;
  kind: string;
  credentialId: string;
  method: "session" | "token";
  scope?: string;
  expiresAt: number;
} & TPayload;
```

The [meaning of each field](/auth/credentials#check-a-request) is in the guide.

### `SessionInfo` {#sessioninfo}

```ts
interface SessionInfo {
  sessionId: string;
  userId: string;
  createdAt: number; // the sign-in
  lastSeenAt?: number; // only with trackLastSeen
  expiresAt: number; // of the refresh token, if there is one
  metadata?: CredentialMetadata;
  kind?: string; // missing for the session of a person
  current?: boolean; // for you to set
}
```

### `EnrichedSession`, `SessionEnricher` {#enrichedsession}

```ts
interface EnrichedSession extends SessionInfo {
  device?: string;
  browser?: string;
  os?: string;
  location?: string;
  geo?: { country?: string; city?: string };
}
type SessionEnricher = (s: SessionInfo) => EnrichedSession | Promise<EnrichedSession>;
```

Your function for `listSessions({ enrich })`, which [adds names](/auth/sessions) for devices and places.

### `SessionsEnded` {#sessionsended}

```ts
interface SessionsEnded {
  userId: string;
  sessionId?: string; // this one
  keptSessionId?: string; // all but this one
}
```

What `onSessionsEnded` [is told](/auth/sessions#sessions-ended). With neither of the two, everything of the user ended.

### `CredentialMetadata` {#credentialmetadata}

```ts
interface CredentialMetadata {
  ip?: string;
  userAgent?: string;
  fingerprint?: string;
  label?: string;
  // written by Aooth
  credentialKind?: string;
  authzClientId?: string;
  authzClientName?: string; // the app chose it: show it as text, with the host
  authzClientHost?: string;
  scope?: string;
  accessTtl?: number;
  refreshRotation?: "none" | "always" | "sliding";
  rotationGraceMs?: number;
}
```

[Add your own keys](/auth/credentials#keep-where-the-sign-in-came-from) with `declare module`. Never set the last eight yourself. The name and host of a [connected app](/moost/sessions#kinds) are only there for an app with a `client_id`.

## Stores

### `CredentialStore<TPayload>` {#credentialstore-tpayload}

```ts
interface CredentialStore<TPayload extends object = object> {
  persist(state: CredentialState & TPayload, ttl?: number): Promise<string>;
  persistAs?(id: string, state: CredentialState & TPayload, ttl?: number): Promise<void>;
  retrieve(token: string): Promise<(CredentialState & TPayload) | null>;
  consume(token: string): Promise<(CredentialState & TPayload) | null>;
  update(token: string, state: CredentialState & TPayload): Promise<string>;
  markRotated?(token: string, state: CredentialState & TPayload): Promise<boolean>;
  revoke(token: string): Promise<void>;
  revokeAllForUser(userId: string): Promise<number>;
  listForUser?(userId: string): Promise<Array<CredentialState & TPayload & { token: string }>>;
  touch?(token: string, at: number, state?: CredentialState & TPayload): Promise<void>;
  deriveSubkey?(label: string): Buffer;
}
```

What each method must do is in [Write Your Own Store](/auth/store-custom#the-methods). `deriveSubkey()` is for stores with a secret of their own, and is behind `deriveStateKey()`.

You can also use a store without `AuthCredential`, for [one-time links](/auth/magic-links).

### `CredentialState` {#credentialstate}

```ts
interface CredentialState {
  userId: string;
  issuedAt: number;
  expiresAt: number;
  metadata?: CredentialMetadata;
  kind?: "access" | "refresh" | (string & {});
  sessionId?: string;
  lastSeenAt?: number;
  parentCredentialId?: string; // a hash of the token before
  rotatedAt?: number;
  successor?: {
    accessToken: string;
    accessExpiresAt: number;
    refreshToken: string;
    refreshExpiresAt: number;
  };
}
```

What a store keeps for a token. `kind` here is the kind of the row. `validate()` accepts only `"access"` and rows without a kind, so give a link of your own another one.

### `CredentialStoreMemory<TPayload>` {#credentialstorememory-tpayload}

```ts
new CredentialStoreMemory<TPayload>(opts?: { clock?: Clock });
```

One process, empty after a restart. For development and tests.

### `CredentialStoreJwt<TPayload>` {#credentialstorejwt-tpayload}

```ts
new CredentialStoreJwt<TPayload>(opts: CredentialStoreJwtOptions);
```

| Option                    | Type                                | Default                                                                           |
| ------------------------- | ----------------------------------- | --------------------------------------------------------------------------------- |
| `algorithm`               | `JwtAlgorithm`                      | `"HS256"`. Also `HS384`, `HS512`, `RS256` to `RS512`, `ES256` to `ES512`, `EdDSA` |
| `secret`                  | `string \| Uint8Array \| CryptoKey` | required for `HS…`                                                                |
| `privateKey`, `publicKey` | `CryptoKey \| Uint8Array`           | both required for the others                                                      |
| `issuer`, `audience`      | `string`                            | not set. When set, they are written and checked                                   |
| `denylist`                | [`DenylistStore`](#denyliststore)   | none. Needed to [end sessions](/auth/tokens#revocation)                           |
| `clock`                   | `Clock`                             | the time of the computer                                                          |

A token with another algorithm than yours is refused. A missing or empty secret throws `INVALID_CONFIG`. See [JWT and Encrypted Tokens](/auth/tokens).

### `CredentialStoreEncapsulated<TPayload>` {#credentialstoreencapsulated-tpayload}

```ts
new CredentialStoreEncapsulated<TPayload>(opts: CredentialStoreEncapsulatedOptions);
interface CredentialStoreEncapsulatedOptions {
  secret: string | Buffer | Uint8Array;
  denylist?: DenylistStore;
  clock?: Clock;
}
```

Keeps the state in the token, encrypted with AES-256-GCM. A `secret` of exactly 32 bytes is the key itself, everything else is turned into one with scrypt.

### `DenylistStore` {#denyliststore}

```ts
interface DenylistStore {
  add(jti: string, expiresAt: number): Promise<boolean | void>;
  has(jti: string): Promise<boolean>;
  cleanup(): Promise<number>;
}
```

The ended tokens of a JWT or encrypted store. [Rules for your own](/auth/store-custom#denyliststore-—-the-interface).

### `DenylistStoreMemory` {#denyliststorememory}

```ts
new DenylistStoreMemory(opts?: { clock?: Clock });
```

One process. After a restart, ended tokens work again until they expire.

## Rate limits

See [Limit Attempts](/auth/rate-limit).

### `RateLimiter` {#ratelimiter}

```ts
class RateLimiter {
  constructor(opts?: RateLimiterOptions); // { store?, clock? }
  check(
    scope: string,
    subject: string,
    rules: RateLimitRuleInput[],
    opts?: { defaultMessage?: string },
  ): Promise<RateLimitDecision>;
  peek(
    scope: string,
    subject: string,
    rules: RateLimitRuleInput[],
    opts?: { defaultMessage?: string },
  ): Promise<RateLimitDecision>;
}
```

`check()` counts and decides, `peek()` only reads. Without a `store` it counts in memory, for this process.

### `RateLimitDecision` {#ratelimitdecision}

```ts
interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
  resetAfterMs: number;
  policies: RateLimitRule[];
  // only when it is not allowed
  retryAfterMs?: number;
  message?: string;
  code?: RateLimitErrorCode; // "RATE_LIMITED"
  params?: RateLimitParams;
}
type RateLimitParams = { policy: string; limit: number; window: number; retryAfter: number };
```

The [fields one by one](/auth/rate-limit#check-and-the-decision). In `params` the times are in seconds.

### `RateLimitRule`, `RateLimitRuleInput` {#ratelimitrule-ratelimitruleinput}

```ts
interface RateLimitRule {
  limit: number;
  window: number;
  message?: string;
}
type RateLimitRuleInput =
  | string // "6/5m", "6 per 5m", "6/5m | Wait {{delta}}"
  | { limit: number; window: number | string; message?: string };
```

### `RateLimitStore` {#ratelimitstore}

```ts
interface RateLimitStore {
  hit(key: string, ttlMs: number): Promise<number>;
  get?(key: string): Promise<number>;
  expire?(key: string, ttlMs: number): Promise<void>;
  reset?(key: string): Promise<void>;
}
```

- `hit()` adds one and returns the new count, in one step. It sets the expiry when it makes the counter.
- `get()` returns the count, `0` for none. `peek()` needs it.
- `expire()` starts the time of a counter again, and does nothing for one that is missing.
- `reset()` deletes a counter.

The [counters of the sign-in flows](/moost/flow-setup#several-instances) need all four.

### `RateLimitStoreMemory` {#ratelimitstorememory}

```ts
new RateLimitStoreMemory(opts?: {
  clock?: Clock;
  maxEntries?: number; // default: no limit
  evictLast?: (key: string) => boolean;
});
```

With `maxEntries` the oldest counter goes when it is full, and those that `evictLast` names go last. `clear()` deletes all, `cleanup()` the expired ones.

### Functions for rules {#rate-limit-rule-helpers}

```ts
function parseRateLimitRule(input: RateLimitRuleInput): RateLimitRule; // throws for a wrong rule
function parseDurationMs(input: string): number; // "5m" → 300000
function formatDurationMs(ms: number): string; // 272000 → "4 minutes 32 seconds"
function renderRateLimitMessage(template: string, rule: RateLimitRule, retryAfterMs: number): string;
function ipNetwork(ip: string): string; // "2001:db8:1:2::7" → "2001:db8:1:2::/64"
function pickGoverning<T extends { resetAt: number; remaining: number }>(
  items: readonly T[],
  rejected: (item: T) => boolean,
): T;
const RATE_LIMIT_MESSAGES: Readonly<Record<RateLimitErrorCode, string>>;
const DEFAULT_RATE_LIMIT_MESSAGE: string; // "Too many requests. Retry after {retryAfter} s."
```

`ipNetwork()` leaves an IPv4 address as it is. `pickGoverning()` picks the decision that matters most among several: the refused one that frees up last, else the one with the least left.

## Links and messages

### `generateMagicLinkToken`, `generateOpaqueToken` {#generateopaquetoken-generatemagiclinktoken}

```ts
function generateMagicLinkToken(): string;
function generateOpaqueToken(): string;
```

Both return 32 random bytes as 43 characters that are safe in a URL. Take them for [links](/auth/magic-links) and other secrets that work once.

### `EmailSender` {#emailsender}

```ts
interface EmailSender {
  send(event: AuthEmailEvent): Promise<void>;
}
```

You write it: [Send Email and SMS](/auth/delivery).

### `AuthEmailEvent` {#authemailevent}

```ts
interface AuthEmailEvent {
  kind: AuthEmailKind;
  recipient: string;
  expiresAt: number;
  url?: string;
  code?: string;
  username?: string;
  metadata?: Record<string, unknown>;
  locale?: string; // the language of the request
}
```

### `AuthEmailKind` {#authemailkind}

```ts
type AuthEmailKind =
  | "recovery.magicLink"
  | "login.magicLink"
  | "invite.magicLink"
  | "mfa.code"
  | "login.pincode"
  | "recovery.pincode"
  | "invite.pincode"
  | "notifyNewDevice"
  | "securityAlert";
```

The Moost flows send only the first three through an `EmailSender`. Codes and notices go to [`deliver()`](/moost/flow-setup#deliver). The other kinds are for messages of your own.

### `SmsSender` {#smssender}

```ts
interface SmsSender {
  send(event: AuthSmsEvent): Promise<void>;
}
```

### `AuthSmsEvent` {#authsmsevent}

```ts
interface AuthSmsEvent {
  kind: AuthSmsKind;
  recipient: string;
  code: string;
  ttlMs: number;
  userId?: string;
  locale?: string;
}
```

### `AuthSmsKind` {#authsmskind}

```ts
type AuthSmsKind = "login.pincode" | "recovery.pincode" | "invite.pincode";
```

The Moost flows never call an `SmsSender`. They hand SMS to `deliver()`.

### `BuildMagicLinkUrl` {#buildmagiclinkurl}

```ts
type BuildMagicLinkUrl = (kind: AuthEmailKind, token: string, ctx?: { userId?: string }) => string;
```

Your function that makes the address of a link, for the [mail outlet](/moost/flow-setup) of the flows. `ctx.userId` is there for invites only.

## Time {#time}

### `Clock`, `defaultClock` {#clock}

```ts
interface Clock {
  now(): number;
}
const defaultClock: Clock; // Date.now()
```

For [tests](/auth/credentials#tests). Give `AuthCredential` and the store the same one.

## Errors

### `AuthError` {#autherror}

```ts
class AuthError extends Error {
  constructor(type: AuthErrorType, message?: string, details?: Record<string, unknown>);
  readonly name: "AuthError";
  readonly type: AuthErrorType;
  readonly details?: Record<string, unknown>;
}
type AuthErrorType =
  | "INVALID_TOKEN"
  | "TOKEN_EXPIRED"
  | "TOKEN_REVOKED"
  | "REFRESH_REUSE_DETECTED"
  | "STATELESS_OPERATION_UNSUPPORTED"
  | "MAX_CONCURRENT_REACHED"
  | "INVALID_CONFIG";
```

When each one comes, with its `details`, is on [Errors](/auth/errors).

## Stores for Redis {#subpath-aooth-auth-redis}

From `@aooth/auth/redis`. See [Store Sessions in Redis](/auth/store-redis).

```ts
new CredentialStoreRedis<TPayload>(opts: { redis: RedisLike; prefix?: string; clock?: Clock });
new DenylistStoreRedis(opts: { redis: RedisLike; prefix?: string; clock?: Clock });
new RateLimitStoreRedis(opts: { redis: RedisLike; prefix?: string });
```

| Class                                        | For              | `prefix`       |
| -------------------------------------------- | ---------------- | -------------- |
| `CredentialStoreRedis`                       | sessions         | `"aooth:cred"` |
| `DenylistStoreRedis`                         | ended JWT tokens | `"aooth:dl"`   |
| `RateLimitStoreRedis` {#ratelimitstoreredis} | counters         | `"aooth:rl"`   |

Redis deletes expired keys by its own time, whatever the `clock` says.

### `RedisLike` {#redislike}

```ts
interface RedisLike {
  set(key: string, value: string, mode: "PX", ttlMs: number): Promise<string | null>;
  set(
    key: string,
    value: string,
    mode: "PX",
    ttlMs: number,
    condition: "XX",
  ): Promise<string | null>;
  get(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
  exists(key: string): Promise<number>;
  pexpire(key: string, ttlMs: number): Promise<number>;
  incr(key: string): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<number>;
  srem(key: string, ...members: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  eval?(script: string, numKeys: 1, key: string, ...args: string[]): Promise<unknown>;
}
```

A client of `ioredis` fits as it is, others need a [small wrapper](/auth/store-redis#other-clients).

- `pexpire` and `PX` take milliseconds. A wrapper that passes seconds on keeps sessions a thousand times too long.
- `set` with `XX` must write only a key that exists, and return `null` otherwise. Without this a sign-out can be undone.
- Leave out `eval` only when you use no refresh tokens. Without it, two refreshes at the same moment both succeed.

## Stores for a database {#subpath-aooth-auth-atscript-db}

From `@aooth/auth/atscript-db`. The stores of the [sign-in for other apps](./auth-authz#stores-for-a-database) are in the same path.

### `CredentialStoreAtscriptDb<TPayload>` {#credentialstoreatscriptdb-tpayload}

```ts
new CredentialStoreAtscriptDb<TPayload>(opts: {
  table: AuthCredentialTable<TPayload>;
  metadataField?: string | false;
  deleteExpiredAfterMs?: number | false;
  onWarning?: (message: string) => void;
  clock?: Clock;
});
```

| Option                 | Default                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `table`                | required, `db.getTable(Session)`                                                                                                                                                                                 |
| `metadataField`        | the column with `@aooth.auth.metadata`. A name takes that column. `false` keeps no metadata, without a warning. See [the metadata column](/auth/store-database#metadata-column-options-and-the-fail-closed-rule) |
| `deleteExpiredAfterMs` | 24 hours. So long an [expired row](/auth/store-database#delete-expired-rows) stays. `false`: the store does not look for them                                                                                    |
| `onWarning`            | `console.warn`. Gets what is wrong with the set-up                                                                                                                                                               |
| `clock`                | the time of the computer                                                                                                                                                                                         |

### `AuthCredentialRow<TPayload>` {#authcredentialrow-tpayload}

The type of a row: the fields of [`CredentialState`](#credentialstate) without `metadata`, the `token`, and your own columns.

### `AuthCredentialTable<TPayload>` {#authcredentialtable-tpayload}

The part of a table that the store needs. `db.getTable(Session)` fits without a cast.

### `getAoothCredentialMetadataSpec`, `AUTHORITY_METADATA_KEYS` {#getaoothcredentialmetadataspec}

```ts
function getAoothCredentialMetadataSpec(credentialType: unknown): AoothCredentialMetadataSpec;
interface AoothCredentialMetadataSpec {
  metadataField: string | undefined;
  warnings: string[];
}
```

Finds the metadata column of a model. The store does that by itself, so you need it only to look. `AUTHORITY_METADATA_KEYS` is the list of metadata that a store without such a column refuses to lose: `accessTtl`, `refreshRotation`, `rotationGraceMs`, `credentialKind`, `authzClientId`.

### Models {#models}

| Model                         | From                            | Is                                                                                   |
| ----------------------------- | ------------------------------- | ------------------------------------------------------------------------------------ |
| `AoothAuthCredential`         | `@aooth/auth/atscript-db/model` | the table `aooth_credentials`. Use it as it is, or [extend it](/auth/store-database) |
| `AoothCredentialMetadataBase` | the same                        | the type of a metadata column: `AoothCredentialMetadataBase & { … }`                 |

In TypeScript, write the path with `.as` at the end.

## The browser client {#client}

From `@aooth/auth/client`. It imports nothing from Node.js. See [Refresh in the Browser](/auth/client).

### `createAuthedFetch` {#createauthedfetch}

```ts
function createAuthedFetch<TFetch extends FetchFn = DefaultFetch>(
  options?: CreateAuthedFetchOptions<TFetch>,
): TFetch;
```

| Option           | Default                                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `refreshPath`    | `"/auth/refresh"`                                                                                              |
| `refreshOn`      | `[401]`. The answers that cause a refresh and one more try                                                     |
| `onLogout`       | none. Called when the session is over, with `{ status?, error? }`                                              |
| `onRefreshError` | none. Called when the refresh failed for another reason. The user is still signed in                           |
| `logoutOn`       | `"auth-failure"`: a `400`, `401` or `403` of the refresh ends the session. `"any-failure"`: every failure does |
| `fetch`          | the global one                                                                                                 |

The argument of the two callbacks has the type `AuthedFetchRefreshFailure`: the `status` of the refresh, or the `error` when there was no answer.

### `FetchFn`, `DefaultFetch`, `MinimalResponse`, `MinimalRequestInit` {#fetchfn-minimalresponse-minimalrequestinit-defaultfetch}

Types of a `fetch`, for a project without the types of the browser. `window.fetch` fits. With those types, `createAuthedFetch()` returns a normal `fetch` with a normal `Response`.

## The authorization server {#authz-subpath}

Everything of `@aooth/auth/authz` is on [its own page](./auth-authz).
