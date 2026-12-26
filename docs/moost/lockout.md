---
description: What happens after ten wrong passwords - how long a lock lasts, who can lift it, what a stranger learns from the messages, and why you need a rate limit too.
---

# Failed Sign-Ins and Locks

After 10 wrong passwords an account is locked for 15 minutes. During that time also the right password is refused. This works without any code. You decide three things: the numbers, who lifts a lock, and what the messages tell a stranger.

```ts
// src/db.ts
export const users = new UserService(new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }), {
  lockout: { threshold: 5, duration: 30 * 60_000 },
});
```

::: warning Give both numbers
A field that you leave out is `0`. Without `duration` a lock never ends. `threshold: 0` turns locks off.
:::

## What counts {#what-counts}

These count together, per account:

- wrong passwords at the sign-in, also when you call `users.login()` yourself
- wrong codes of an authenticator app, and wrong [recovery codes](./recovery-codes)
- a wrong password where a signed-in user types it again: [change password](./change-password), [Manage MFA](./manage-mfa), and to connect a [provider account](./oauth-linking)

Codes by email and SMS have [limits of their own](./codes). The count starts over when a sign-in is finished, or with a right code of the app or a right recovery code. A right password alone does not reset it.

## Who lifts a lock {#modes}

```ts
import { AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveLockout() {
    return { mode: "self-service" as const };
  }
}
```

| Mode                    | The lock ends                                            | After a [password reset](./recovery)                   |
| ----------------------- | -------------------------------------------------------- | ------------------------------------------------------ |
| `"temporary"` (default) | after `duration`                                         | it stays until then                                    |
| `"self-service"`        | only with a password reset, or `users.unlockAccount(id)` | it ends                                                |
| `"admin-only"`          | only with `users.unlockAccount(id)`                      | it stays, and the user is told to ask an administrator |

::: danger With the last two modes a stranger can lock every account
Ten wrong passwords for a known name are enough, and the owner cannot sign in any more. With `"admin-only"` your support has to help each of them. Choose these modes only for few accounts whose names are not public, and always together with a [rate limit](./rate-limit). With `"temporary"` the same trick works too, but the account opens again by itself, and [browsers that the user knows](#known-browsers) need not wait.
:::

With `"temporary"`, a user who has just set a new password may still be locked. The message says "Password updated. Redirecting to sign-in…", and then the sign-in refuses the new password. Lift the lock with the reset:

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async afterPasswordReset(ctx: AuthWfCtx) {
    await this.users.unlockAccount(ctx.subject!);
  }
}
```

## Keep strangers from locking a user out {#known-browsers}

Whoever knows a name can lock its account again and again. With `passLockout`, a browser in which the user has signed in before does not wait for such a lock:

```ts
// src/db.ts
export const users = new UserService(new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }), {
  deviceTrust: { secret: process.env.DEVICE_SECRET! }, // openssl rand -base64 32
});
```

```ts
// in the constructor of your sign-in class
super({ deviceRecognition: { passLockout: true } }, users, auth, consents);
```

Without the secret the option does nothing, and a warning at the start says so. It does nothing either without `duration` in `lockout`. Several instances must [share the counters](./flow-setup#several-instances).

| Who                                                    | A wrong password, code of an app or recovery code counts | While strangers keep the account locked                            |
| ------------------------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------ |
| a [known device](./devices)                            | for this device only                                     | the right password works, and the second factor is asked as always |
| a known device after `threshold` wrong tries           | for the account, like a stranger's                       | refused, until `duration` after its first wrong try                |
| everybody else, also the user in a browser that is new | for the account                                          | refused                                                            |

The same goes for a signed-in user who types the password again to [change it](./change-password) or to [manage the factors](./manage-mfa).

A sign-in on a known device leaves the lock and the count of the account as they are, so strangers get no new tries from it. They read the same messages as without the option.

What it does not do:

- **It does not lift other locks.** One that you set with `lockAccount()` holds, and so does one of `"self-service"` or `"admin-only"`.
- **A new browser waits.** Every browser is new after a password change or reset, until its next sign-in. After a reset, [lift the lock](#modes).
- **It is only for the password.** Sign-in links, providers and a [passkey](./passkeys) without a password are refused during a lock. "Manage MFA" too, when it asks for a code of an app, a recovery code or a passkey instead of the password.
- **It does not replace the second factor.** Somebody with a stolen cookie can try `threshold` passwords more per `duration`. Take the cookies of a user away with `users.revokeSeenDevices(id)`.

## What a stranger learns {#messages}

A wrong password is answered with "Invalid credentials". `lockoutDisclosure`, an [option](./config#authworkflowopts) of your sign-in class, says what a locked account reads. "Account locked" stands for the whole text, "Account locked, please try again later":

| Value                 | Locked account        | Name that does not exist                                                      |
| --------------------- | --------------------- | ----------------------------------------------------------------------------- |
| `"uniform"` (default) | "Account locked"      | "Account locked" too, after the same number of attempts and for the same time |
| `"generic"`           | "Invalid credentials" | "Invalid credentials"                                                         |
| `"reveal"`            | "Account locked"      | "Invalid credentials", so the message shows which accounts exist              |

What you should know about the default:

- **"Account locked" does not prove that the account is locked.** The message counts the attempts per typed name, and `unlockAccount()` does not reset that count. In support, look at the account, not at the message. The right password always works on an account that is not locked.
- **One case still tells something.** If a name reads "Account locked" at the very first wrong password, there is such an account, and it was locked by its other name or by wrong codes. If that matters to you, take `"generic"`. Then a user with a locked account does not know why the right password fails.
- **A lock that you set yourself** with [`lockAccount()`](/user/lockout#lock-by-hand) is told only to the right password. A wrong one reads the same as for a name that does not exist. With `"reveal"` too, a wrong password does not show such a lock.
- **Several instances** must [share the counters](./flow-setup#several-instances). Otherwise the messages differ from a real account, and give it away.

The time of the answer hardly tells either: a name that does not exist costs one password hash, like a real one.

## A lock is no rate limit {#rate-limit}

The lock protects one account from many attempts. It does not stop somebody who tries one password on a thousand accounts. The [rate limit](./rate-limit) of the routes does, but only if it is installed. Use both.

## Next steps

- [One-Time Codes](./codes): the limits of codes
- [Lock Accounts](/user/lockout): lock and unlock in your own code
- [Password Recovery](./recovery)
