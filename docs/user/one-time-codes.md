---
description: Send a six-digit code by mail or SMS and check it safely, and give users backup codes for a lost phone - two complete recipes.
---

# Codes by Email and Backup Codes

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

## Backup codes {#backup-codes}

A backup code replaces the app on a lost phone. Make ten long ones, show them once, and store only the hashes, in a column of your own:

```ts
// src/backup-codes.ts
import { randomBytes } from "node:crypto";
import { hashMfaCode, UserService, UserStoreMemory, verifyMfaCode } from "@aooth/user";

type ShopUser = { backupCodes?: string[] };
export const store = new UserStoreMemory<ShopUser>();
export const users = new UserService<ShopUser>(store);

/** Shows the codes once. The old ones stop working. */
export async function newBackupCodes(id: string) {
  const codes = Array.from({ length: 10 }, () => randomBytes(10).toString("hex"));
  await users.update(id, { backupCodes: codes.map(hashMfaCode) });
  return codes;
}

export async function useBackupCode(id: string, code: string) {
  let used = false;
  await store.withCas(id, (user) => {
    const stored = user.backupCodes ?? [];
    const rest = stored.filter((hash) => !verifyMfaCode(code, hash));
    used = rest.length < stored.length;
    const set: object = { backupCodes: rest };
    return used ? { set } : null;
  });
  return used;
}
```

In a database the column is `backupCodes?: string[]` in [your user model](/guide/atscript-db).

- `withCas()` reads and writes in one step, and tries again when somebody else has written. With `getUser()` and `update()` two requests at the same moment could use one code twice.
- These codes have 80 random bits, so nobody can guess them, and a plain hash is enough. Do not make them shorter.
- Ask for a backup code only after the right password, like for the code of the app. Afterwards remove the lost app with `removeMfaMethod(id, "totp")`, and let the user set up a new one.
- Ask for the password before you show new ones, with [`reauthenticate()`](./change-password#confirm).
- They are secrets for a sign-in. Do not send the column to a browser.

## Next steps

- [Authenticator Apps (TOTP)](./mfa)
- [Send Email and SMS](/auth/delivery)
