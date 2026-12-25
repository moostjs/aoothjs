# Mail sender, one-time links, password reset without the flows

## Mail sender

For every link, also those of the flows (`createAuthEmailOutlet` in [workflows.md](workflows.md#trigger-and-state)):

```ts
// src/mail.ts
import type { AuthEmailEvent, EmailSender } from "@aooth/auth";
import { queue } from "./queue"; // your jobs

const subjects: Partial<Record<AuthEmailEvent["kind"], string>> = {
  "login.magicLink": "Your sign-in link",
  "recovery.magicLink": "Set a new password",
  "invite.magicLink": "You are invited",
};

export const queueMail = (to: string, subject: string, text: string) =>
  queue.add("mail", { to, subject, text });

export class ShopMail implements EmailSender {
  async send(event: AuthEmailEvent) {
    const subject = subjects[event.kind];
    if (!subject || !event.url) throw new Error(`No mail for ${event.kind}`);
    await queueMail(event.recipient, subject, `${subject}: ${event.url}`);
  }
}
```

- Fields: `kind`, `recipient`, `url`, `expiresAt` (milliseconds), `username?`, `metadata?` (an invite has `roles`), `locale?`. The flows send only these three kinds here; codes and notices go to `deliver()`.
- The flow waits for `send()`, and an error is a `500`: only queue the mail. The jobs hold links and codes that work: delete them when done, keep them out of logs.
- **Escape everything in HTML mails**: user names, `metadata` and the name of a browser are text that a stranger can choose.

## One-time links

In a Moost app take the bundled flows ([workflows.md](workflows.md)): sign-in and recovery by link, with forms and limits. This page is for code of your own.

```ts
import { createHash } from "node:crypto";
import { CredentialStoreMemory, generateMagicLinkToken } from "@aooth/auth";

const links = new CredentialStoreMemory(); // its own store: another table, another Redis prefix
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createLink(kind: string, userId: string, ttl: number) {
  const token = generateMagicLinkToken();
  const now = Date.now();
  await links.persistAs(hash(token), { kind, userId, issuedAt: now, expiresAt: now + ttl }, ttl);
  return token;
}

/** The user of the link, once. */
export async function useLink(kind: string, token: string) {
  const link = await links.consume(hash(token)); // one of several requests wins
  return link?.kind === kind ? link.userId : null;
}
```

- **Never in the store of `auth`**, and always with a `kind`: without one the token from the mail is a session. Not with JWT or encrypted tokens.
- In the database: a model `@db.table 'links' export interface Link extends AoothAuthCredential {}`.
- Send to an address of the account that the user has proven (`account.verifiedEmail`), never to the typed one. Show the same text for unknown names, and put the mail into a queue, so that the time tells nothing. Limit requests per address and per name.
- Do not use up the link when the page opens (mail scanners do that): show a button and send the token with `POST`. Put it after `#` in the address. Build the address from your settings, never from the `Host` header.
- A sign-in link is only the first factor: `assertCanSignIn(userId)`, check `user.mfa.methods` for a confirmed one and `user.passkeys`, `recordLogin()`, then `issue()`.
- Lifetimes: sign-in 5 to 10 minutes, reset 10 to 15 minutes, confirm an address up to 24 hours.

## Password reset

Keep `lastChanged` with the link and do **not** consume it first: a refused password (rules, history) must leave the link alive.

```ts
import { createHash } from "node:crypto";
import { CredentialStoreMemory, generateMagicLinkToken } from "@aooth/auth";
import { UserAuthError } from "@aooth/user";
import { auth, users } from "./auth";
import { queueMail } from "./mail";

const TTL = 15 * 60_000;
const links = new CredentialStoreMemory<{ lastChanged: number }>();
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
  await queueMail(email, "Set a new password", `https://shop.example/reset#token=${token}`);
}

export async function resetPassword(token: string, password: string) {
  const link = await links.retrieve(hash(token));
  if (!link) return { error: "This link has expired" };
  try {
    // writes only over the password of the request: this and older links die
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

- Do not sign the user in at the end: the link does not prove the second factor.
- In a table the model of these links needs a column `lastChanged: number`, else `lastChanged: Unexpected property`.
- A reset does not lift a lock of the account, and drops trusted devices.

Docs: https://aooth.moost.org/auth/delivery · https://aooth.moost.org/auth/magic-links · https://aooth.moost.org/auth/password-reset
