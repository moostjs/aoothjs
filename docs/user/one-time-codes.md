---
description: Send a six-digit code by mail or SMS and check it safely, and give users recovery codes for a lost phone.
---

# Codes by Email and Recovery Codes

`@aooth/user` has three small functions for codes: one makes a code, one hashes it, one compares. It does not keep the code, send it, or count wrong tries. This page has recipes for that.

In a Moost app take the [one-time codes](/moost/codes) of the flows. They have more limits than these recipes, and need no code.

## A code by mail

```ts
// src/codes.ts
import { generateMfaCode, hashMfaCode, verifyMfaCode } from "@aooth/user";
import { sendMail } from "./mail.ts";

const HOUR = 60 * 60_000;
type Limits = { tries: number; sent: number; reset: number };
type Entry = Limits & { email: string; hash: string; until: number };
const codes = new Map<string, Entry>();

export async function sendCode(id: string, email: string) {
  const now = Date.now();
  const old = codes.get(id);
  const { tries, sent, reset }: Limits =
    old && old.reset > now ? old : { tries: 0, sent: 0, reset: now + HOUR };
  if (sent >= 5) return false; // 5 mails an hour
  const code = generateMfaCode(); // "402817"
  const until = now + 5 * 60_000;
  codes.set(id, { email, hash: hashMfaCode(code), until, tries, sent: sent + 1, reset });
  await sendMail(email, `Your code is ${code}. It works for 5 minutes.`);
  return true;
}

/** The address that got the code, or `undefined` for a wrong code. */
export function checkCode(id: string, code: string) {
  const entry = codes.get(id);
  if (!entry || entry.until < Date.now() || entry.tries >= 10) return undefined;
  entry.tries++; // count first, compare then
  if (!verifyMfaCode(code, entry.hash)) return undefined;
  entry.until = 0; // works once. The limits stay
  return entry.email;
}
```

What each part is for:

- **Six digits can be guessed.** So 10 tries an hour for each user, and neither a new code nor a right one starts the count over. Otherwise an attacker asks for a new code after every few tries.
- **Look at the address that `checkCode()` returns.** A code proves that somebody can read that mailbox, and nothing else.
  - As a second factor, take `email` from the account, and compare the result with it. Otherwise a code that went to the mailbox of an attacker is good for the sign-in.
  - When a user wants a new address, write the one that `checkCode()` returns, not one from the second request. Otherwise a code from the own mailbox confirms the address of somebody else.
- As a second factor, ask for it only after the password, and remember the user as in [the sign-in with an app](./mfa#sign-in). Never take the `id` from the browser.
- The hash keeps the code out of a log or an error report. It does not protect against somebody who can read the store: a million hashes are quickly made. That is why a code is short-lived.
- The `Map` belongs to one process, and grows with each user who asks. With several instances use a table or Redis, and do the counting there in one step.

SMS works the same way. The network of phones is the weaker one: numbers can be taken over.

## Recovery codes {#recovery-codes}

A recovery code replaces the second factor when the phone is lost. `UserService` makes the codes and checks them. In a Moost app the flows have all of it: [Recovery Codes](/moost/recovery-codes).

```ts
// src/recovery-codes.ts
import { UserService, UserStoreMemory } from "@aooth/user";

export const users = new UserService(new UserStoreMemory(), { recoveryCodes: true });

/** After a factor was set up, or on demand. Show the 10 codes once. */
export async function newCodes(id: string) {
  return users.createRecoveryCodes(id); // the old ones stop working
}

/** In place of the second factor, after the password. */
export async function enterRecoveryCode(id: string, code: string) {
  const left = await users.verifyRecoveryCode(id, code); // throws MFA_INVALID, LOCKED or INACTIVE
  await users.recordLogin(id);
  return { userId: id, left };
}
```

- **Take the `id` from your server**, as for [the code of an app](./mfa#sign-in): from the ticket of the password, or from the session.
- **Ask for a proof before you make a new list**: the [password](./change-password#confirm) and the second factor, or another recovery code.
- Each code works once, also when two requests come at the same moment. Wrong ones count [for the lock](./lockout#what-counts).
- Both methods throw `MFA_NOT_CONFIGURED` for an account without a second factor. The codes are removed with the last one. If your [own store](./store-custom) does not save the column, `createRecoveryCodes()` throws an `Error`.
- They have 80 random bits, so nobody can guess them, and a plain hash in the column `recoveryCodes` is enough.
- Tell the user by mail when a code was used, and how many are left. `(await users.getUser(id)).recoveryCodes?.length` is the number.
- After a sign-in with a code, let the user replace the lost factor.

## Next steps

- [Authenticator Apps (TOTP)](./mfa)
- [Send Email and SMS](/auth/delivery)
