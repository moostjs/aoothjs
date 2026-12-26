---
description: How many wrong passwords lock an account and for how long, what counts, and how to lock and unlock an account yourself.
---

# Lock Accounts

After 10 wrong passwords an account is locked for 15 minutes. This works without any code. Choose your own numbers in the options:

```ts
import { UserService, UserStoreMemory } from "@aooth/user";

export const users = new UserService(new UserStoreMemory(), {
  lockout: { threshold: 5, duration: 30 * 60_000 }, // 5 tries, 30 minutes
});
```

::: warning Give both numbers
A field that you leave out is `0`. `{ threshold: 5 }` locks the account **for good**, and `threshold: 0` turns the lock off.
:::

In a Moost app, [Failed Sign-Ins and Locks](/moost/lockout) says what the sign-in tells a stranger about a lock, and who can lift it.

## What counts

One count for each account, for all of these together:

- `login()`, `reauthenticate()` and `changePassword()` with a wrong password
- `verifyMfa()` with a wrong code, `verifyRecoveryCode()` with a wrong recovery code

So whoever knows the password still has only 5 tries for the code. A try is counted before it is checked, and many requests at the same moment get no extra ones.

The count starts over when a sign-in is complete, that is after the password, or after the right code when there is a second factor. It also starts over when a lock ends.

`verifyPassword()` counts nothing. Codes that you send [by mail](./one-time-codes) need a limit of their own.

## While it is locked

After too many tries, every one of these calls throws `LOCKED`, also with the right password, and `details` has the `reason` and `lockEnds`. The try that caused the lock throws `INVALID_CREDENTIALS` or `MFA_INVALID` like the others, with `details.lockEnds`. The time is in milliseconds, and `0` means that the lock does not end.

Somebody who is signed in stays signed in. A lock stops new sign-ins, not [sessions](/auth/sessions).

::: warning A stranger can lock an account
A known name and 10 wrong passwords are enough. With a lock that ends by itself, the owner gets in again after 15 minutes. With one that does not end, somebody has to help every user. So keep a `duration`, and [limit attempts per address](/auth/rate-limit) too.
:::

## Lock and unlock yourself {#lock-by-hand}

```ts
import { users } from "./users.ts";

export async function lockForToday(id: string) {
  await users.lockAccount(id, "Unusual payments", 24 * 60 * 60_000);
}

export async function unlock(id: string) {
  await users.unlockAccount(id); // the count starts over too
}
```

Without the third argument the lock does not end. Whoever does not know the password learns nothing of it:

- With a wrong password, `login()`, `reauthenticate()` and `changePassword()` throw `INVALID_CREDENTIALS`, as without a lock. Only the right password gets `LOCKED`, with your reason in `details`.
- Wrong passwords neither change your lock nor end it. After as many as `threshold` allows, passwords are not checked any more until the lock ends, and the right one gets `INVALID_CREDENTIALS` too.

To end the sessions as well, call `auth.revokeAllForUser(id)`.

To show the state on a page for administrators, call `getLockStatus(user.account)`. It returns `{ locked, expired, byAttempts, reason, lockEnds }`. With `expired: true` the time is over, and the next sign-in lifts the lock. `byAttempts` is `true` after too many wrong passwords or codes, and `false` for `lockAccount()`.

To close an account for longer, call `deactivateAccount(id)` instead, and end the sessions too.

## Other numbers for some accounts {#per-call}

Each of the five methods takes a `lockout` for this one call: `login()`, `reauthenticate()` and `verifyRecoveryCode()` as third argument, `verifyMfa()` as fourth, `changePassword()` as fifth.

```ts
await users.login(name, password, { threshold: 3 }); // the duration stays that of the options
```

The count is the same as always, so pass the same numbers in every call for this account.

## Limit the tries yourself {#own-limit}

With `{ countedElsewhere: true }` as `lockout`, a call counts nothing on the account, and a lock after wrong tries does not refuse it. A lock that you set yourself does, and one that does not end.

The sign-in of a Moost app uses this for [browsers that the user knows](/moost/lockout#known-browsers). In your own code, count each try **before** the call, and refuse it when there are too many. Without that, somebody can try passwords for ever.

## Next steps

- [Limit Attempts](/auth/rate-limit): against one computer that tries many accounts
- [Authenticator Apps (TOTP)](./mfa)
