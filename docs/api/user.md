---
description: Every export of @aooth/user - UserService with all methods, the stores, password rules, TOTP functions, types and error codes.
---

# @aooth/user

Accounts, passwords, locks and second factors. The guides start at [Users and Passwords](/user/).

| Path                                                 | What is in it                                                                      |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `@aooth/user`                                        | everything on this page up to the stores for a database                            |
| `@aooth/user/atscript-db`                            | [the stores for a database](#subpath-aooth-user-atscript-db). Needs `@atscript/db` |
| `@aooth/user/atscript-db/model`, `…/federated-model` | [the models](#models), as `.as` files                                              |

Times are in milliseconds.

## `UserService<T>` {#userservice-t-extends-object-object}

```ts
class UserService<T extends object = object> {
  constructor(store: UserStore<T>, config?: UserServiceConfig);
}
```

`T` has your own columns. They are in every user that the service returns. "User" below stands for `UserCredentials & T`.

`id` is the id of the user, never the name. Every method that takes an `id` throws `NOT_FOUND` when there is no such user, except where the table says something else. The errors are [`UserAuthError`](#userautherror).

### Accounts

| Method                                     | Does                                                                                                                                                             | Throws                                                                       |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `createUser(username, password?, extras?)` | [Creates an account](/user/service#create-an-account) that is not active, with a new `id`. `extras` has your columns and replaces whole fields. Returns the user | `ALREADY_EXISTS`, `POLICY_VIOLATION` for a password that is empty or no text |
| `activateAccount(id, { verifiedEmail? }?)` | Lets the user sign in                                                                                                                                            |                                                                              |
| `deactivateAccount(id)`                    | Refuses the sign-in. In the Moost flows the refresh too, elsewhere [you check it](/auth/refresh). End the sessions yourself                                      |                                                                              |
| `deleteUser(id)`                           | Deletes the row                                                                                                                                                  |                                                                              |
| `update(id, patch)`                        | [Changes fields](/user/service#change-an-account): objects are merged, lists replaced. Returns the user                                                          | `ALREADY_EXISTS`                                                             |
| `getUser(id)`                              | Reads the user                                                                                                                                                   |                                                                              |
| `getUserSnapshot(id, scope)`               | As `getUser()`, but reads once for each object `scope`, until the next write through this service                                                                |                                                                              |
| `findByHandle(name)`                       | Finds by [login name](/user/find-users). Returns `null` for nobody                                                                                               | nothing                                                                      |
| `findByIdentifier(value)`                  | Finds by `id` or login name, for administrators. Returns `null` for nobody                                                                                       | nothing                                                                      |
| `storedHandle(user, typed)`                | Not async. The text column of the user that is [really equal](/user/find-users#stored-handle) to `typed`, as stored, or `undefined`                              | nothing                                                                      |
| `setVerifiedEmail(id, email)`              | Notes an address that the user has proven                                                                                                                        |                                                                              |
| `getCorrespondenceEmail(user)`             | The [address for notices](/user/find-users#email-field), or `undefined`. You may override it with an async method                                                | nothing                                                                      |
| `onUserWrite(listener)`                    | Not async. Calls `listener(id)` after every write through this service. `id` is `undefined` when it is not known. Returns a function that ends it                | nothing                                                                      |

### Sign-in

| Method                                               | Does                                                                                                                                                               | Throws                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `login(name, password, lockout?, { recordLogin? }?)` | [Checks the password](/user/service#check-a-password). Returns a [`LoginResult`](#login-lock-results). `recordLogin: false` leaves `lastLogin` and the count alone | `NOT_FOUND`, `INACTIVE`, `LOCKED`, `INVALID_CREDENTIALS`  |
| `recordLogin(id, { keepFailedCount? }?)`             | [Notes a complete sign-in](/user/service#record-login): sets `lastLogin`, and the count to 0. Returns the time                                                     | nothing for an unknown `id`                               |
| `assertCanSignIn(id, fresh?, lockout?)`              | The checks of `login()` without a password. Returns the user. Pass the row as `fresh` if you have just read it                                                     | `INACTIVE`, `LOCKED`                                      |
| `verifyMfa(id, code, totp?, lockout?)`               | [Checks a code](/user/mfa#sign-in) of an authenticator app. Each code works once                                                                                   | `INACTIVE`, `LOCKED`, `MFA_INVALID`, `MFA_NOT_CONFIGURED` |
| `verifyRecoveryCode(id, code, lockout?)`             | Checks a [recovery code](/user/one-time-codes#recovery-codes) and uses it up. Returns how many are left                                                            | `INACTIVE`, `LOCKED`, `MFA_INVALID`, `MFA_NOT_CONFIGURED` |

`lockout` is a `LockoutOverride` for this call only: `{ threshold?, duration?, countedElsewhere? }`. What is missing comes from the options. `countedElsewhere: true` is for code that [limits the tries itself](/user/lockout#own-limit); `assertCanSignIn()` and `loginWithPasskey()` look at nothing else.

### Passwords

| Method                                                   | Does                                                                                                                         | Throws                                                                                                       |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `changePassword(id, current, next, repeated?, lockout?)` | [Sets a new password](/user/change-password) after a check of the old one. Drops trusted devices. Returns the time           | `PASSWORDS_MISMATCH`, `INACTIVE`, `LOCKED`, `INVALID_CREDENTIALS`, `POLICY_VIOLATION`, `PASSWORD_IN_HISTORY` |
| `setPassword(id, next, expectedLastChanged?)`            | The same without the old one. With the third argument only [while it is still that password](/user/change-password#expected) | `POLICY_VIOLATION`, `PASSWORD_IN_HISTORY`, `INVALID_CREDENTIALS`                                             |
| `reauthenticate(id, password, lockout?)`                 | [Asks for the password again](/user/change-password#confirm). Counts a wrong one. Returns the user                           | `INACTIVE`, `LOCKED`, `INVALID_CREDENTIALS`                                                                  |
| `verifyPassword(id, password)`                           | `true` or `false`. Counts nothing and ignores locks: not for a route                                                         |                                                                                                              |
| `isPasswordExpired(user, now?)`                          | Not async. Whether it is older than [`maxAgeMs`](/user/password#expiry)                                                      | nothing                                                                                                      |
| `checkPolicies(password, passwordData?)`                 | Checks the [rules](/user/policy) and changes nothing. Returns a [`PolicyCheckResult`](#policy-types)                         | nothing                                                                                                      |
| `getTransferablePolicies()`                              | Not async. The rules for the [browser](/user/policy#transferable-policies)                                                   | nothing                                                                                                      |

### Locks

| Method                               | Does                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| `lockAccount(id, reason, duration?)` | [Locks](/user/lockout#lock-by-hand). Without `duration` the lock does not end  |
| `unlockAccount(id)`                  | Lifts every lock and sets the count to 0                                       |
| `getLockStatus(account)`             | Not async. Takes `user.account`, returns a [`LockStatus`](#login-lock-results) |

### Second factors

| Method                                         | Does                                                                                                                                                                                             | Throws                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `addMfaMethod(id, method)`                     | Adds a method. **Replaces** [the one with the same name](/user/mfa#set-it-up), a confirmed one too                                                                                               |                                                                              |
| `verifyTotpSetupCode(id, code, totp?)`         | Checks the first code of a new `totp` method and confirms it. Counts nothing                                                                                                                     | `MFA_INVALID`, `MFA_NOT_CONFIGURED` when none waits, so also the second time |
| `confirmMfaMethod(id, name)`                   | Confirms a method that you have checked yourself                                                                                                                                                 | `MFA_NOT_CONFIGURED`                                                         |
| `removeMfaMethod(id, name, unless?)`           | Removes it. `unless(user)` is asked in the same write, and nothing is removed when it returns `true`. It can be called more than once                                                            |                                                                              |
| `setDefaultMfaMethod(id, name)`                | Which one to offer first. An empty text for none. Sets `autoSend` to `false`                                                                                                                     | `MFA_NOT_CONFIGURED`                                                         |
| `setMfaAutoSend(id, value)`                    | Whether the code goes out without a click                                                                                                                                                        |                                                                              |
| `getAvailableMfaMethods(user.mfa)`             | Not async. The confirmed ones as [`MfaMethodInfo`](#mfa-types), with a masked address                                                                                                            | nothing                                                                      |
| `createRecoveryCodes(id, { codes?, check? }?)` | Makes 10 new recovery codes in place of the old ones, and returns them. `codes`: a list of `generateRecoveryCodes()` that the user has seen already. `check(user)` may throw to refuse the write | `MFA_NOT_CONFIGURED` without a second factor                                 |

The first confirmed method of an account drops its trusted devices, and so does the first passkey. `setDefaultMfaMethod(id, "passkey")` offers the passkeys first.

The methods for recovery codes need the option `recoveryCodes`, else they throw an `Error`. The codes are removed with the last factor, and are no factor themselves.

### Passkeys {#passkeys}

They need the option `passkeys`; without it the first four throw an `Error`. Guide: [Passkeys](/user/passkeys). Types: [below](#passkey-types).

| Method                                                                         | Does                                                                                                                                         | Throws                                                                                 |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `passkeyAddOptions(id)`                                                        | Starts an add. Returns `{ options, challenge }`                                                                                              | `PASSKEY_LIMIT_REACHED`                                                                |
| `addPasskey(id, { response, challenge, uses, name })`                          | Checks the answer and adds the passkey. Returns a `PasskeyInfo`. For an invited account the request counts only while its invite is the same | `PASSKEY_INVALID`, `PASSKEY_EXPIRED`, `PASSKEY_ALREADY_ADDED`, `PASSKEY_LIMIT_REACHED` |
| `passkeyLoginOptions(id?)`                                                     | Starts a sign-in with any passkey, or with one of this user. Returns `{ options, challenge }`                                                | `PASSKEY_NOT_FOUND` when the user has none                                             |
| `loginWithPasskey({ response, challenge, uses }, { recordLogin?, lockout? }?)` | Checks the answer and the account, and notes the sign-in. Returns a `PasskeyLoginResult`. A refused passkey does not count towards the lock  | `PASSKEY_INVALID`, `PASSKEY_EXPIRED`, `INACTIVE`, `LOCKED`                             |
| `listPasskeys(id)`                                                             | The passkeys as `PasskeyInfo[]`, the oldest first                                                                                            |                                                                                        |
| `renamePasskey(id, passkeyId, name)`                                           | Gives it another name                                                                                                                        | `PASSKEY_NOT_FOUND`                                                                    |
| `removePasskey(id, passkeyId, { hasOtherSignIn?, unless? }?)`                  | Removes it. `false` when there is none, or when `unless(user)` returns `true` in the same write                                              | `LAST_SIGN_IN_METHOD`                                                                  |

`MAX_PASSKEYS` is 20, the most that an account can have.

### Devices {#devices}

| Trusted device                                  | Known device                                    | Does                                                                                                                                      |
| ----------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `issueTrustedDevice(id, { ttlMs, ip?, name? })` | `issueSeenDevice(id, { ttlMs, name? })`         | Not async. Makes a signed record. Does not save it. An `Error` without `deviceTrust.secret`                                               |
| `addTrustedDevice(id, record)`                  | `addSeenDevice(id, record, { cap? }?)`          | Saves it. `cap` is 5: the device that was not seen for the longest time goes first                                                        |
| `verifyTrustedDevice(id, token, ip?)`           | `verifySeenDevice(id, token, { slideTtlMs? }?)` | `true` or `false`, `false` also for an unknown user. `slideTtlMs` makes the record last that long from now. An `Error` without the secret |
| `listTrustedDevices(id)`                        | `listSeenDevices(id)`                           | The records, **with their tokens**                                                                                                        |
| `revokeTrustedDevice(id, token)`                | `revokeSeenDevices(id)`                         | Removes one, or all known ones. No error when there is nothing                                                                            |

`hasDeviceTrustSecret()` tells whether the secret is there. See [Trusted Devices](/user/trusted-devices).

### Invites

The [invite flow](/moost/invites) calls these. In your own code you need only the last one. `nonce` is the mark of the link, `account.inviteNonce`. Each writes in one step, and only while the invite is open.

| Method                                       | Does                                                                                             | Returns                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `claimInvitation(id, nonce, next, password)` | Sets the first password and the next mark, so that the link works once. Checks rules and history | the time, or `false` when the link was used or replaced |
| `updateInvitee(id, nonce, mutate)`           | Writes `mutate(user)`                                                                            | `false` when the link was replaced                      |
| `acceptInvitation(id, nonce)`                | Ends the invite                                                                                  | `false` when it was accepted or replaced before         |
| `refreshInvitation(id, patch)`               | For a new link. If the old one had set a password, everything starts over                        | `false` when it was accepted before                     |
| `revokeInvitation(id)`                       | [Withdraws the invite](/moost/invite-resend) and deletes the account                             | `false` when it was accepted before                     |

### The rest

| Member                | Is                                                        |
| --------------------- | --------------------------------------------------------- |
| `emailField`          | the name of the email column, or `undefined`              |
| `getPasswordHasher()` | the [`PasswordHasher`](#passwordhasher) with your options |
| `getConfig()`         | the options with all defaults                             |

## Options

### `UserServiceConfig` {#service-configuration}

| Option               | Type                                               | Default                                                                                                                   |
| -------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `password`           | `PasswordConfig`                                   | see below                                                                                                                 |
| `lockout`            | `LockoutConfig`: `{ threshold?, duration? }`       | 10 tries, 15 minutes. If you pass an object, each missing field is `0`: `threshold: 0` is off, `duration: 0` does not end |
| `deviceTrust.secret` | `string`                                           | not set. Signs the tokens of [devices](#devices)                                                                          |
| `passkeys`           | `{ rpId, rpName, origins }`                        | not set: no [passkeys](/moost/passkeys#set-up). A wrong value is an `Error` at the start                                  |
| `recoveryCodes`      | `true` for [recovery codes](/moost/recovery-codes) | off                                                                                                                       |
| `emailField`         | `string`                                           | the one that the store has found. Your [email column](/user/find-users#email-field)                                       |
| `clock`              | `() => number`                                     | `Date.now`                                                                                                                |

### `PasswordConfig`

| Option          | Type                  | Default                                          |
| --------------- | --------------------- | ------------------------------------------------ |
| `policies`      | `PasswordPolicyDef[]` | none                                             |
| `historyLength` | `number`              | `0`. The current password is refused in any case |
| `maxAgeMs`      | `number`              | `0`, a password does not expire                  |
| `pepper`        | `string`              | none. [Read this first](/user/password#pepper)   |
| `scryptN`       | `number`              | `16384`                                          |
| `scryptR`       | `number`              | `8`                                              |
| `scryptP`       | `number`              | `5`, and `1` when you set one of the three       |
| `keyLength`     | `number`              | `64` bytes                                       |

## Stores

### `UserStore<T>` {#userstore-t-extends-object-object-abstract}

```ts
abstract class UserStore<T extends object = object> {
  emailField?: string;
  abstract exists(handle: string): Promise<boolean>;
  abstract findById(id: string): Promise<(UserCredentials & T) | null>;
  abstract findByHandle(handle: string): Promise<(UserCredentials & T) | null>;
  abstract findByIdentifier(value: string): Promise<(UserCredentials & T) | null>;
  abstract create(data: UserCredentials & T): Promise<void>;
  abstract update(id: string, update: UserStoreUpdate): Promise<boolean>;
  abstract delete(id: string, opts?: { expectedVersion?: number }): Promise<boolean>;
  abstract withCas(
    id: string,
    mutator: (current: UserCredentials & T) => UserStoreUpdate | null,
    opts?: { maxAttempts?: number }, // default 2
  ): Promise<void>;
}
```

What each method must do is in [Write Your Own User Store](/user/store-custom).

### `UserStoreUpdate`, `DeepPartial` {#store-update-payload}

```ts
interface UserStoreUpdate {
  set?: DeepPartial<UserCredentials>;
  inc?: Record<string, number>;
  expectedVersion?: number;
}
```

- `set`: objects are merged, lists replaced, `null` removes the field.
- `inc`: numbers to add, by path: `{ "account.failedLoginAttempts": 1 }`.
- `expectedVersion`: write only while the row has this version, else return `false`.

`DeepPartial<T>` makes every field optional, at every level.

### `UserStoreMemory<T>` {#userstorememory-t}

```ts
new UserStoreMemory<T>(seed?: Record<string, UserCredentials & T>, opts?: { handleFields?: string[] });
```

For tests. `seed` has records to start with, its keys do not matter. `handleFields` are the [login names](/user/find-users) next to `username`.

### `setAtPath`

```ts
function setAtPath(obj: object, path: string, value: unknown): void;
```

Sets the field at a path such as `account.lockEnds`, for a store of your own.

## Password functions

### `PasswordHasher`

```ts
class PasswordHasher {
  constructor(config?: PasswordConfig);
  hash(password: string): Promise<string>;
  verify(password: string, encoded: string): Promise<boolean>;
  generatePassword(length?: number): string; // 16 characters, at least 8
  isWeaker(encoded: string): boolean;
  spendDifference(password: string, encoded: string): Promise<void>;
}
```

`verify()` returns `false` for a text that is no hash of this package. `isWeaker()` says whether a hash cost less than your options ask for, and `spendDifference()` takes the time that a check of such a hash has saved, so that the time of an answer tells nothing. See [Password Hashing](/user/password).

### `definePasswordPolicy`

```ts
function definePasswordPolicy<A extends readonly unknown[]>(opts: {
  rule: (v: string, ...args: A) => boolean | Promise<boolean>;
  args?: A;
  description?: string;
  errorMessage?: string;
  code?: string;
  params?: PasswordPolicyParams;
}): PasswordPolicyDef;
```

[Makes a rule](/user/policy#write-a-rule). With `args`, it can also run in the browser. Without, only on the server.

### `ppHasMinLength` and the others {#built-in-policy-factories}

```ts
function ppHasMinLength(min?: number): PasswordPolicyDef; // 8
function ppHasUpperCase(n?: number): PasswordPolicyDef; // 1
function ppHasLowerCase(n?: number): PasswordPolicyDef; // 1
function ppHasNumber(n?: number): PasswordPolicyDef; // 1
function ppHasSpecialChar(n?: number): PasswordPolicyDef; // 1
function ppMaxRepeatedChars(maxRepeated?: number): PasswordPolicyDef; // 2
```

[What each one asks for](/user/policy#rules-that-are-there).

### `PasswordPolicy`, `normalizePolicies` {#passwordpolicy}

```ts
class PasswordPolicy {
  constructor(config: PasswordPolicyDef);
  evaluate(password: string, context?: PasswordPolicyContext): boolean | Promise<boolean>;
  readonly transferable: boolean;
}
function normalizePolicies(
  policies?: (PasswordPolicyDef | PasswordPolicyInstance)[],
): PasswordPolicy[];
```

One rule, ready to run alone. The service does this with your list. `transferable` says whether the browser gets it.

### `PASSWORD_POLICY_MESSAGES`

The English texts of the rules above by code: `PP_MIN_LENGTH`, `PP_UPPERCASE`, `PP_LOWERCASE`, `PP_NUMBER`, `PP_SPECIAL_CHAR`, `PP_MAX_REPEATED`, and each with `_DESCRIPTION`. `PasswordPolicyMessageCode` is the type of the codes. For [translations](/moost/messages#password-policies).

## Codes and masks {#totp-mfa-primitives}

```ts
function generateTotpSecret(bytes?: number): string; // 20 bytes, as Base32
function generateTotpUri(
  secret: string,
  issuer: string,
  account: string,
  config?: Pick<TotpConfig, "period" | "digits">,
): string;
function generateTotpCode(secret: string, config?: TotpConfig): string;
function verifyTotpCode(secret: string, code: string, config?: TotpConfig): number | null;

function generateMfaCode(length?: number): string; // 6 digits
function hashMfaCode(code: string): string; // SHA-256
function generateRecoveryCodes(): string[]; // 10, such as 7K2M-QX4T-9B0R-HZ5E
function hashRecoveryCode(userId: string, code: unknown): string; // as in the column
function verifyMfaCode(submitted: string, expectedHash: string): boolean;

function maskEmail(email: string): string; // "a***a@shop.example"
function maskPhone(phone: string): string; // "+49***567"
function maskMfaValue(method: MfaMethod): string; // empty for "totp"
```

`verifyTotpCode()` returns the number of the time step, or `null` for a wrong code. `0` is a right answer, so compare with `!== null`. See [Authenticator Apps](/user/mfa) and [Codes by Email](/user/one-time-codes).

## Types

### The user {#core-record-shapes}

```ts
interface UserCredentials {
  id: string;
  username: string;
  version?: number;
  password: PasswordData;
  account: AccountData;
  mfa: MfaData;
  passkeys?: PasskeyRecord[];
  recoveryCodes?: string[]; // hashes
  trustedDevices?: TrustedDeviceRecord[];
  seenDevices?: TrustedDeviceRecord[];
}
interface PasswordData {
  hash: string;
  history: string[];
  lastChanged: number;
  isInitial: boolean;
}
interface AccountData {
  active: boolean;
  locked: boolean;
  lockReason: string;
  lockEnds: number;
  failedLoginAttempts: number;
  lastLogin: number;
  pendingInvitation?: boolean;
  pendingSignup?: boolean;
  invitedBy?: string;
  inviteContext?: string;
  inviteNonce?: string;
  verifiedEmail?: string;
}
```

Each field is explained in [The User Record](/user/credentials).

### Results {#login-lock-results}

```ts
interface LoginResult<T extends object = object> {
  user: UserCredentials & T;
  mfaRequired: boolean;
  firstLogin: boolean;
}
interface LockStatus {
  locked: boolean;
  expired: boolean; // the time is over, the next sign-in lifts the lock
  byAttempts: boolean; // too many wrong passwords or codes; false after lockAccount()
  reason: string;
  lockEnds: number; // 0: does not end
}
```

### Password rules {#policy-types}

```ts
interface PasswordPolicyDef {
  rule: PasswordPolicyEvalFn;
  serialized?: string; // the source text for the browser
  description?: string;
  errorMessage?: string; // default: the description
  code?: string;
  params?: PasswordPolicyParams;
}
type PasswordPolicyEvalFn = (
  password: string,
  context?: PasswordPolicyContext,
) => boolean | Promise<boolean>;
interface PasswordPolicyContext {
  passwordData?: PasswordData;
  passwordConfig?: PasswordConfig;
}
type PasswordPolicyParams = Readonly<Record<string, string | number>>;
interface PasswordPolicyInstance extends PasswordPolicyDef {
  evaluate(password: string, context?: PasswordPolicyContext): boolean | Promise<boolean>;
  transferable: boolean;
}

interface PolicyCheckResult {
  passed: boolean;
  policies: {
    description: string;
    passed: boolean;
    errorMessage?: string;
    code?: string;
    params?: PasswordPolicyParams;
  }[];
  errors: string[]; // the texts of the rules that failed
}
interface TransferablePolicy {
  rule: string; // "(v) => …"
  description?: string;
  errorMessage?: string;
  code?: string;
  params?: PasswordPolicyParams;
}
```

### Passkeys {#passkey-types}

```ts
interface PasskeyInfo {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt?: number;
  synced: boolean; // saved in an account, not only on one device
}
interface PasskeyRequest<TOptions> {
  options: TOptions; // for the browser: PasskeyAddOptions or PasskeyLoginOptions
  challenge: PasskeyChallenge; // stays on the server
}
interface PasskeyChallenge {
  value: string;
  purpose: "add" | "login";
  userId?: string; // missing: any account may answer
  inviteNonce?: string;
  expiresAt: number;
}
interface PasskeyUseCounter {
  hit(key: string, ttlMs: number): Promise<number>; // a RateLimitStore
}
interface PasskeyLoginResult<T extends object = object> extends LoginResult<T> {
  mfaRequired: false;
  passkey: PasskeyInfo;
  signCountWentBack: boolean; // may mean a copy. Also logged as a warning
}
```

`PasskeyRecord` is a [row of the column `passkeys`](/user/credentials). `PasskeyAnswer` is what `loginWithPasskey()` takes, `PasskeyConfig` the option, `PasskeyDescriptor` an entry of the lists in the options, and `PasskeyInvalidReason` the texts of `details.reason`.

### Second factors {#mfa-types}

```ts
interface MfaData {
  methods: MfaMethod[];
  defaultMethod: string;
  autoSend: boolean;
}
interface MfaMethod {
  name: string; // "totp", "email" or "sms" in the flows
  confirmed: boolean;
  value: string; // the address, the phone number, or the secret
  lastUsedWindow?: number; // written by verifyMfa()
}
interface MfaMethodInfo {
  name: string;
  isDefault: boolean;
  masked: string;
}
interface TotpConfig {
  period?: number; // seconds, default 30
  digits?: number; // default 6
  window?: number; // steps before and after, default 1
  clock?: () => number; // default: the clock of the service
}
interface TrustedDeviceRecord {
  token: string;
  ip?: string;
  issuedAt: number;
  expiresAt: number;
  name?: string;
}
```

`SEEN_DEVICES_DEFAULT_CAP` is `5`.

## Errors

### `UserAuthError` {#userautherror}

```ts
class UserAuthError extends Error {
  constructor(type: UserAuthErrorType, message?: string, details?: Record<string, unknown>);
  readonly name: "UserAuthError";
  readonly type: UserAuthErrorType;
  readonly code: UserAuthErrorCode;
  readonly details?: Record<string, unknown>;
}
```

`UserAuthErrorType` is one of the types in the table of [Errors](/user/errors), with the time and the `details` of each.

`USER_AUTH_ERROR_CODES` has the `code` of each type, and `USER_AUTH_ERROR_MESSAGES` the English text of each code. `UserAuthErrorCode` is the type of the codes.

## Connected accounts {#federated-identity-store}

The table that connects an account at Google or another provider with a user. [`FederatedLoginService`](/api/idp#federatedloginservice-t-extends-object-object) uses it. See [Which Account a Sign-In Gets](/idp/account-resolution).

### `FederatedIdentityStore`

```ts
abstract class FederatedIdentityStore {
  abstract find(provider: string, subject: string): Promise<FederatedIdentity | null>;
  abstract listForUser(userId: string): Promise<FederatedIdentity[]>;
  abstract link(rec: NewFederatedIdentity): Promise<FederatedIdentity>;
  abstract unlink(provider: string, subject: string): Promise<boolean>;
  abstract touchLogin(
    provider: string,
    subject: string,
    profile?: FederatedProfileSnapshot,
  ): Promise<void>;
  abstract deleteAllForUser(userId: string): Promise<number>;
}
```

- `provider` and `subject` together name the account there. `link()` throws `ALREADY_EXISTS` when it is connected already, with any user.
- `unlink()` returns `false` when there was nothing. It does not check that the user has another way to sign in.
- `touchLogin()` notes the time, and updates the fields of `profile` that are there.
- Call `deleteAllForUser()` when you delete a user. The database does not do it. It returns how many.

### `FederatedIdentityStoreMemory`

```ts
new FederatedIdentityStoreMemory(opts?: { clock?: () => number });
```

For tests. `FederatedIdentityStoreMemoryOptions` is the type of the options.

### Types {#federated-types}

```ts
interface FederatedProfileSnapshot {
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  avatarUrl?: string;
}
interface NewFederatedIdentity extends FederatedProfileSnapshot {
  provider: string;
  subject: string;
  userId: string;
}
interface FederatedIdentity extends FederatedProfileSnapshot {
  id: string;
  provider: string;
  subject: string;
  userId: string;
  linkedAt: number;
  lastLoginAt?: number;
}
function pickDefinedProfile(src: FederatedProfileSnapshot): FederatedProfileSnapshot;
```

`pickDefinedProfile()` copies the fields that are not `undefined`, for a store of your own: a provider that leaves out the email the second time must not delete it.

## Stores for a database {#subpath-aooth-user-atscript-db}

From `@aooth/user/atscript-db`.

### `UsersStoreAtscriptDb<TUserCustom>` {#usersstoreatscriptdb-tusercustom}

```ts
new UsersStoreAtscriptDb<TUserCustom>(opts: {
  table: AuthUserTable<TUserCustom>;
  handleFields?: string[];
});
```

`table` is `db.getTable(User)`. Without `handleFields` the store reads `@aooth.user.email` and `@aooth.user.phone` from the model, and sets `emailField`. A column without a unique index is not used, with a warning. With `handleFields` it reads nothing, `[]` means the user name alone, and `emailField` is yours to set [in the options](#service-configuration). See [Where Users Are Stored](/user/stores).

### `getAoothUserHandleSpec`

```ts
function getAoothUserHandleSpec(userType: unknown): AoothUserHandleSpec;
interface AoothUserHandleSpec {
  emailField: string | undefined;
  phoneField: string | undefined;
  handleFields: string[];
  warnings: string[];
}
```

What the store reads from the model, for example to fill the `handleFields` of a `UserStoreMemory` in a test. Two columns with the same annotation throw an `Error`.

### `AuthUserTable`, `UserCredentialsRow` {#authusertable-tusercustom-usercredentialsrow-tusercustom}

The part of a table that the store needs, and the type of its rows, `UserCredentials & TUserCustom`. `db.getTable(User)` fits without a cast.

### `FederatedIdentityStoreAtscriptDb` {#federatedidentitystoreatscriptdb-federatedidentitytable}

```ts
new FederatedIdentityStoreAtscriptDb(opts: {
  table: FederatedIdentityTable;
  clock?: () => number;
});
```

`table` is `db.getTable(AoothFederatedIdentity)`, and `FederatedIdentityTable` the part of it that is needed.

## Models {#models}

| Model                    | From                                      | Is                                                                                                                                                                     |
| ------------------------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AoothUserCredentials`   | `@aooth/user/atscript-db/model`           | the columns of a user, without `@db.table`. [Extend it](/guide/atscript-db). With roles take [`AoothArbacUserCredentials`](/api/arbac-moost#aootharbacusercredentials) |
| `AoothFederatedIdentity` | `@aooth/user/atscript-db/federated-model` | the table `aooth_federated_identities`                                                                                                                                 |

In TypeScript, write the path with `.as` at the end.
