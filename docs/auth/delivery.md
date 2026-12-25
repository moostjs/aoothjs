---
description: Connect your mail and SMS provider - what you implement, which messages arrive there, safe templates, and a queue.
---

# Send Email and SMS

Aooth sends nothing by itself. It hands each message to your code, and you give it to the provider of your choice. For mails with links you write an `EmailSender`, a class with one method:

```ts
// src/mail.ts
import type { AuthEmailEvent, EmailSender } from "@aooth/auth";
import { createTransport } from "nodemailer";

const smtp = createTransport(process.env.SMTP_URL);

const SUBJECTS: Partial<Record<AuthEmailEvent["kind"], string>> = {
  "recovery.magicLink": "Set a new password",
  "login.magicLink": "Your sign-in link",
  "invite.magicLink": "You are invited",
};

export class ShopMail implements EmailSender {
  async send(event: AuthEmailEvent) {
    const subject = SUBJECTS[event.kind];
    if (!subject || !event.url) throw new Error(`No mail for ${event.kind}`);
    const until = new Date(event.expiresAt).toUTCString();
    await smtp.sendMail({
      from: "Shop <hello@shop.example>",
      to: event.recipient,
      subject,
      text: `${subject}: ${event.url}\n\nThe link works until ${until}.`,
    });
  }
}
```

## Which messages arrive where

In a Moost app you connect the messages in two places. [Set Up the Flows](/moost/flow-setup) shows both.

| Message                                                                                                            | Goes to                                                                                  |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Links to sign in, to reset a password, and to accept an invitation                                                 | `EmailSender`, with the kind `login.magicLink`, `recovery.magicLink`, `invite.magicLink` |
| Codes by mail and SMS, "new sign-in" and other notices, and invitation links [if you want](/moost/invite-delivery) | the method `deliver()` of your sign-in workflow                                          |

::: danger Without `deliver()` no code is sent
The method does nothing until you override it, and no error tells you. The user sees "We have sent you a code" and waits. Test every message once before you publish.
:::

Your `deliver()` can call the same `EmailSender`, and a `SmsSender` that you write in the same way. Its event has `kind`, `recipient` (a number such as `+351912345678`), `code`, `ttlMs`, and sometimes `userId` and `locale`. Aooth itself never calls a `SmsSender`. The type has more kinds, such as `mfa.code` or `securityAlert`: they are names for your own messages.

## What a mail event has

| Field       |                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------ |
| `kind`      | Which message. Choose the text by it                                                       |
| `recipient` | The address. Nobody has checked its form                                                   |
| `url`       | The link, made by your [`buildMagicLinkUrl`](/moost/flow-setup)                            |
| `expiresAt` | When it ends, in milliseconds                                                              |
| `username`  | The login name, if known                                                                   |
| `metadata`  | More data. An invitation has `roles`                                                       |
| `locale`    | The language of the request, such as `"de"`. See [Messages and Languages](/moost/messages) |
| `code`      | Only in events that you make yourself                                                      |

::: warning Escape everything in HTML mails
A user chooses their own name, and a stranger can start a sign-up with any address. Text such as `<a href="https://evil.example">` in a name becomes a link in a mail from your domain. Escape `username`, everything in `metadata` and the browser name, or send plain text as above.
:::

## Do not wait for the provider

The flow waits for `send()`. If the provider is slow, the user waits. If it fails, the request fails. And only a request for an existing account sends a mail, so a slow answer tells a stranger that there is one.

Put the message in a queue, and send it in the background:

```ts
import type { AuthEmailEvent, EmailSender } from "@aooth/auth";

type Queue = { add(name: string, data: AuthEmailEvent): Promise<unknown> };

export const queuedMail = (queue: Queue): EmailSender => ({
  async send(event) {
    await queue.add("mail", event);
  },
});
```

A queue of [BullMQ](https://docs.bullmq.io) fits as it is. Nobody sees a failed mail now, so watch the failed jobs. The jobs hold links and codes that work: delete them when they are done, and keep them out of your logs.

## Next steps

- [Set Up the Flows](/moost/flow-setup)
- [Messages and Languages](/moost/messages)
- [One-Time Links](./magic-links)
