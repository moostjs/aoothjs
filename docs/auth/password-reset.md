---
description: Let users who forgot their password set a new one over a link - complete code, what it must not do, and what the Moost flow adds.
---

# Password Reset

The user asks for a link, opens it from the mail, and sets a new password. In a Moost app take [Password Recovery](/moost/recovery), which has it ready, with codes or links. This page is for apps that build it themselves.

```ts
// src/reset.ts
import { createHash } from "node:crypto";
import { CredentialStoreMemory, generateMagicLinkToken } from "@aooth/auth";
import { UserAuthError } from "@aooth/user";
import { auth, users } from "./auth.ts";
import { sendMail } from "./mail.ts"; // yours: sends a text to an address

const TTL = 15 * 60_000;
const links = new CredentialStoreMemory<{ lastChanged: number }>(); // not the store of `auth`
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function requestReset(name: string) {
  const user = await users.findByHandle(name);
  const email = user?.account.active ? await users.getCorrespondenceEmail(user) : undefined;
  if (!user || !email) return; // the page says the same in every case
  const token = generateMagicLinkToken();
  const now = Date.now();
  const { lastChanged } = user.password;
  const link = { kind: "reset", userId: user.id, issuedAt: now, expiresAt: now + TTL, lastChanged };
  await links.persistAs(hash(token), link, TTL);
  await sendMail(email, `https://shop.example/reset#token=${token}`);
}

export async function resetPassword(token: string, password: string) {
  const link = await links.retrieve(hash(token));
  if (!link) return { error: "This link has expired" };
  try {
    await users.setPassword(link.userId, password, link.lastChanged);
  } catch (error) {
    if (!(error instanceof UserAuthError)) throw error;
    const used = error.type === "INVALID_CREDENTIALS" || error.type === "NOT_FOUND";
    return { error: used ? "This link has expired" : error.message };
  }
  await links.revokeAllForUser(link.userId);
  await auth.revokeAllForUser(link.userId);
  return { ok: "Sign in with your new password" };
}
```

`getCorrespondenceEmail()` returns the address that the user has proved, or the email column of your user table. How the login name can be an email address is on [Login Names](/user/find-users).

## Why it works once

`setPassword()` with a third argument writes only while the password is still the one from the moment of the request. After the first use, the same link and every older one do nothing, also when two requests come at the same moment. If the new password is refused, too short or used before, nothing has changed, and the user can try again with the same link.

The rules for the token, its store and the address in the mail are those of all [One-Time Links](./magic-links). In a database table this link needs one more column, otherwise the request fails with `lastChanged: Unexpected property`:

```atscript
// src/reset-link.as
import { AoothAuthCredential } from '@aooth/auth/atscript-db/model'

@db.table 'reset_links'
export interface ResetLink extends AoothAuthCredential {
    lastChanged: number
}
```

## What it must not do

- **Do not sign the user in at the end.** The link proves that somebody can read the mail, not the second factor, and `issue()` does not look at the account. Send them to the sign-in page.
- **Do not leave the old sessions alive.** Whoever knew the old password may be signed in. `revokeAllForUser()` ends the refresh tokens too. With JWT and encrypted tokens it does [not do that reliably](./tokens#revocation).
- **Do not tell if there is an account.** Show one text, "If there is an account, we have sent a mail", and [queue the mail](./delivery#do-not-wait-for-the-provider), so that the time of the answer is the same too.
- **Do not allow it without a limit.** [Limit](./rate-limit) it per address, and per name, or somebody fills Ana's mailbox.

A reset does not lift a [lock](/user/lockout) of the account. It drops the [trusted devices](/user/trusted-devices), so the next sign-in asks for the second factor again.

## What the Moost flow adds {#no-enumeration}

[Password Recovery](/moost/recovery) in `@aooth/auth-moost` works with a code or a link, has the forms, the limits per address and the texts, gives the same answers whether there is an account or not, and can sign the user in at the end when no second factor is due.

## Next steps

- [One-Time Links](./magic-links)
- [Password Rules](/user/policy)
