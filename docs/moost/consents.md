---
description: Ask users to accept your terms, keep who accepted which version, ask again when the text changes, and show optional consents and the hint about messages to a phone or mailbox.
---

# Terms and Consents

New terms, a newsletter, an age: you say what a user still has to answer, and the flows ask for it. A `ConsentStore` has two methods: one returns the open questions, the other saves the answers.

Keep them in a table:

```atscript
// src/consent.as
@db.table 'consents'
export interface Consent {
    @meta.id
    @db.default.increment
    id: number

    @db.index.plain 'user'
    userId: string

    consentId: string
    version: string
    accepted: boolean
    at: number.timestamp
}
```

```ts
// src/consents.ts
import { type ConsentDescriptor, type ConsentEvent, ConsentStore } from "@aooth/auth-moost";
import { Injectable } from "moost";
import { Consent } from "./consent.as";
import { db } from "./db";

const QUESTIONS: ConsentDescriptor[] = [
  {
    id: "terms",
    version: "2",
    text: "I accept the [terms](https://shop.example/terms)",
    required: "Please accept the terms to go on",
  },
  { id: "news", version: "1", text: "Send me offers by email" },
];

@Injectable()
export class ShopConsents extends ConsentStore {
  private readonly table = db.getTable(Consent);

  override async getPendingConsents(userId?: string) {
    if (!userId) return [];
    const answers = await this.table.findMany({ filter: { userId } });
    return QUESTIONS.filter(
      (q) =>
        !answers.some(
          (a) => a.consentId === q.id && a.version === q.version && (a.accepted || !q.required),
        ),
    );
  }

  override async save(userId: string, events: ConsentEvent[]) {
    const rows = events.map((e) => ({
      userId,
      consentId: e.id,
      version: e.version ?? "",
      accepted: e.accepted,
      at: e.at,
    }));
    await this.table.insertMany(rows);
  }
}
```

Two more places, then it works. Add the model to the one list of `syncSchema()`, with all your other models: a table that is missing in the list [is deleted](/guide/atscript-db).

```ts
// src/db.ts
await syncSchema(db, [User, Order, AoothAuthCredential, WfState, Consent]);
```

```ts
// src/main.ts
app.setReplaceRegistry(
  createReplaceRegistry(
    [ConsentStore, ShopConsents],
    [WfTriggerProvider, Trigger],
    [ArbacUserProviderToken, CurrentUser],
  ),
);
```

## The question {#question}

| Field      | Meaning                                                                  |
| ---------- | ------------------------------------------------------------------------ |
| `id`       | your name for it                                                         |
| `text`     | what the user reads next to the box. Links as in Markdown                |
| `required` | the error text when the box is empty. Without it the consent is optional |
| `version`  | stored with the answer. Change it, and everybody is asked again          |

An optional consent is saved too when the user leaves the box empty, with `accepted: false`. So you can show that you have asked, and do not ask at each sign-in. Saved is only what was on the form: other ids that a client sends are ignored.

## When it is asked {#when}

- **At each sign-in** the store is asked once. Open questions appear on the form for a new password or a new address, if one is due, else on a form of their own, before the session starts.
- **In a sign-up, an invite and a password reset** on the form for the password.

People who are signed in already are not interrupted: they are asked at the next sign-in. A session that is only [renewed](/auth/refresh) counts as signed in. If everybody has to answer today, [end the sessions](/auth/sessions#revoking-sessions).

The answers are saved after all other forms, just before the session. A sign-in that stops halfway saves nothing.

::: warning The id, not the name
Both methods get the **id** of the user. The types call the first parameter `_username`. If you save under one and search under the other, the terms come at every sign-in, for ever.
:::

`getPendingConsents()` must give the same answer in every flow: it does not learn which one is running. Take the list from the user, not from the request.

## Before a phone or mailbox gets codes {#channel}

If you [require a confirmed address](./login#confirmed-address), a sentence stands under the field: "By providing your phone number, you consent to receive one-time security codes from us via SMS. Message and data rates may apply." In some countries you need that. Change the text, and keep a record of it:

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveOtpDisclosure(ctx: AuthWfCtx, channel: "email" | "phone") {
    if (channel === "email") return super.resolveOtpDisclosure(ctx, channel);
    return "We send security codes to this number, and nothing else.";
  }
}
```

After the right code the store gets the text that the user has read. Save it there, if you need the proof:

```ts
// in ShopConsents
override async recordOtpChannelConsent(
  userId: string,
  channel: "email" | "sms",
  address: string,
  text: string,
) {
  console.log("consent", { userId, channel, address, text }); // your table
}
```

The setup of a [second factor](./mfa-policy) does not show this text.

## Next steps

- [Render the Forms](./spa-components): the component with the boxes, `AsConsentArray`
- [Messages and Languages](./messages): the texts in the language of the user
- [Self-Signup](./signup) and [Invites](./invites)
