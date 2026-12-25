---
description: Build links that work once - a random token, a store of its own, a safe address, and what a sign-in link still has to check.
---

# One-Time Links

A link in a mail that works once and only for some minutes: to sign in without a password, to confirm an address, to reset a password. This page is for apps that build it themselves. In a Moost app [Sign-In and Recovery by Link](/moost/magic-link-flow) has it ready.

```ts
// src/links.ts
import { createHash } from "node:crypto";
import { CredentialStoreMemory, generateMagicLinkToken } from "@aooth/auth";

const links = new CredentialStoreMemory(); // its own store, not the one of `auth`
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createLink(kind: string, userId: string, ttl: number) {
  const token = generateMagicLinkToken(); // 43 random characters, safe in a URL
  const now = Date.now();
  await links.persistAs(hash(token), { kind, userId, issuedAt: now, expiresAt: now + ttl }, ttl);
  return token;
}

/** The user of the link, once. After that, and for a link of another kind, `null`. */
export async function useLink(kind: string, token: string) {
  const link = await links.consume(hash(token));
  return link?.kind === kind ? link.userId : null;
}
```

- `consume()` reads and deletes in one step: of two requests with the same link one gets the user.
- Only the hash is stored, so a copy of the store opens nothing.
- `kind` keeps a link that confirms an address from being used to sign in.

::: danger Give links a store of their own
What is in the store of `AuthCredential` without a `kind` is a session: the token from the mail would work as a sign-in for every request, without being used up. And a user who signs out everywhere would lose their links. Take another table, another Redis `prefix`, or another memory store.
:::

In production take [Redis](./store-redis) with `prefix: "shop:links"`, or a [table](./store-database) [of its own](https://db.atscript.dev/api/tables#declaring-a-table):

```atscript
// src/link.as
import { AoothAuthCredential } from '@aooth/auth/atscript-db/model'

@db.table 'links'
export interface Link extends AoothAuthCredential {}
```

With JWT and encrypted tokens a link would need a denylist to work only once. Do not use them here.

## A link that signs in

```ts
// src/sign-in-link.ts
import { auth, users } from "./auth.ts";
import { createLink, useLink } from "./links.ts";
import { sendMail } from "./mail.ts"; // yours: sends a text to an address

export async function sendSignInLink(name: string) {
  const user = await users.findByHandle(name);
  const email = user?.account.verifiedEmail;
  if (!user?.account.active || !email) return; // the page says the same in every case
  const token = await createLink("sign-in", user.id, 10 * 60_000);
  await sendMail(email, `https://shop.example/sign-in#token=${token}`);
}

export async function signInByLink(token: string) {
  const userId = await useLink("sign-in", token);
  if (!userId) return { error: "This link has expired" };
  const user = await users.assertCanSignIn(userId); // throws when locked or deactivated
  if (user.passkeys?.length || user.mfa.methods.some((method) => method.confirmed)) {
    return { error: "Second factor needed" };
  }
  await users.recordLogin(user.id);
  return { tokens: await auth.issue(user.id) };
}
```

- **Send only to an address of the account that the user has proved**, never to the one that was typed. A database that compares texts loosely can find `ana@example.com` for `ana@éxample.com`.
- **Show the same text** for a known and an unknown name, and let `sendMail()` only [put the mail in a queue](./delivery#do-not-wait-for-the-provider). Otherwise the time of the answer tells who has an account.
- **[Limit](./rate-limit) the requests**, per address and per name.
- **The link is only the first factor.** Whoever reads the mail has it.

## The address in the mail

- **Do not use up the link when the page opens.** Mail programs and scanners open links by themselves. Show a button, and send the token with `POST` when the user presses it.
- Put the token after `#`, as above. The browser then sends it neither to your server log nor to other sites. A script of the page reads `location.hash`.
- If it must be in the query, answer the page with `Referrer-Policy: no-referrer`, and do not log the address.
- Build the address from your settings, never from the `Host` header of the request. A stranger can choose that one, and would get the token.

## How long

| Link                                 | Lifetime         |
| ------------------------------------ | ---------------- |
| Sign in                              | 5 to 10 minutes  |
| [Reset a password](./password-reset) | 10 to 15 minutes |
| Confirm an address                   | 1 to 24 hours    |
| Invitation                           | 1 to 3 days      |

Asking for a new link does not end the older ones.

## Next steps

- [Password Reset](./password-reset)
- [Send Email and SMS](./delivery)
