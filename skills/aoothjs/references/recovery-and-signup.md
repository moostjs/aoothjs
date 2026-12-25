# Recovery, links, phone login, sign-up, consents

Methods of the sign-in class. The set-up (table, outlet, `deliver()`) is in [workflows.md](workflows.md#trigger-and-state).

## Forgotten password

`auth/recovery/flow`: address → code (`recovery-pincode`) → new password. On by default; needs `deliver()` and a column for the address, unless people sign in with it. After it all sessions end and trusted devices are forgotten; passkeys, recovery codes and connected accounts stay.

- The code goes to the **typed** address if it belongs to the account. So only proven addresses may be in the column, and no user may write it through your API.
- `autoLoginOnRecover: true` signs in after the reset, but not when the account has or needs a second factor, or is locked.
- `resolvePostReset(ctx)`: `loginUrl` for the end. `revokeAllSessions: false` keeps the old sessions: do not use it.
- Not active or unknown: nothing is sent. Locked: the code is sent, and what happens to the lock depends on the [mode](workflows.md#locks).
- **Known and unknown addresses get the same forms, texts and tokens.** Keep it so in your overrides: never look up the account and answer differently. Queue the messages and do the same work in `deliverSkipped()`.

## Sign-in and recovery by link

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
    const other = await super.resolveAlternateCredentials(ctx);
    return { ...other, magicLink: true, magicLinkSameBrowser: true };
  }

  protected override resolveRecoveryDeliveryMode() {
    return "choice" as const; // or "otp" (default), "magicLink"
  }
}
```

- Without the mail outlet each request is a `500`. Keep the links in a table: `magicLinkStore()`.
- The answer is always `{ "sent": true, "outlet": "email" }`. The link opens your page, which sends `wfs` and gets the form "Continue as a***a@…". Only its button uses up the link, because mail scanners open links.
- A link works once, for `magicLinkTtlMs` (15 min); one a minute and 10 an hour for each account. A new link does not end an older one.
- A sign-in link replaces the password, not the second factor.
- It goes only to a **proven** address: `account.verifiedEmail`, else the `email` factor. Accounts that you create have none: `users.setVerifiedEmail(id, address)` if you know that it is theirs. Another rule: `magicLinkAddress(ctx, link)`, which must give the same answer when the link is used.
- **Who presses the button is in the account of the link.** `magicLinkSameBrowser: true` ties a sign-in link to the browser that asked (not for a recovery).
- The page of the link: header `Referrer-Policy: no-referrer`, and take `wfs` out of the address after the first answer.

Without the flows: [magic-links.md](magic-links.md).

## Phone numbers

`@aooth.user.phone` with `@db.index.unique` on a column is enough to sign in with the number in the field for the user name. It must be typed as stored: keep `+` and digits, and clean the input in the store:

```ts
import { UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import type { User } from "./shop.as";

export class ShopUserStore extends UsersStoreAtscriptDb<User> {
  override findByHandle(typed: string) {
    const phone = typed.replace(/[\s().-]/g, "");
    return super.findByHandle(/^\+\d{6,15}$/.test(phone) ? phone : typed);
  }
}
```

| Want                                         | Override                                                                       | Also                                                                                                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| recovery by SMS to the typed number          | `resolveRecoveryChannel(ctx)` → `ctx.email?.startsWith("+") ? "sms" : "email"` | own form in `forms.recoveryEmailIdentifier` whose field is still named `email`, with a pattern that allows one spelling only (the limits belong to the typed text)                       |
| recovery through the confirmed second factor | `resolveRecoveryDeliverySource()` → `"registered"`                             | own form that accepts a user name. The factor is then the only thing that counts. `selectRecoveryRegisteredMethod(user)` picks it (SMS first)                                            |
| a confirmed factor becomes a login name      | `resolvePromoteHandleField(ctx, channel)` → your column, `undefined` for none  | not while the [first factor needs only the password](workflows.md#second-factor): a thief's address would become a login name. An address of another account is skipped without an error |

## Self-signup

Off by default. The account is written after the right code, and becomes active with the password.

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  protected override resolveSignupPolicy() {
    return { allowSignup: true, collectUsername: false };
  }

  // the button on the login form
  protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
    return { ...(await super.resolveAlternateCredentials(ctx)), signup: true };
  }

  protected override prepareUser(user: { invitedBy?: string; form?: Record<string, unknown> }) {
    if (user.invitedBy) return { region: user.form?.region, roles: [] };
    return { region: "North", roles: ["customer"] };
  }
}
```

**`prepareUser()` serves every new account**: sign-up, [invite](invites.md), first sign-in with a [provider](oauth.md). It runs before the row is written and must return every required column, `roles` too. If it throws, there is no account.

| It gets                    | Sign-up   | Invite          | Provider                                 |
| -------------------------- | --------- | --------------- | ---------------------------------------- |
| `email`                    | yes       | yes             | perhaps                                  |
| `emailVerified`            | `true`    | not set         | what `resolveFederatedEmailTrust()` says |
| `username`                 | if picked | –               | –                                        |
| `roles`                    | `[]`      | the picked ones | `[]`                                     |
| `invitedBy`, `app`, `form` | –         | yes             | –                                        |

- Give strangers the role with the fewest rights. Check `emailVerified` before a role or a shop follows from the address. Throw an `HttpError` to refuse a person.
- `Ana@…` and `ana@…` are two accounts. Mark the columns of the user model with `@normalize.lowercase` ([user.md](user.md)), and all forms are right. With a store of your own, lower-case the field with `annotate SignupForm as … { @normalize.lowercase email }`; the same for `InviteForm`, `EmailIdentifierForm`, and `username` of `LoginCredentialsForm`.
- `collectUsername: true` needs an `@aooth.user.email` column, or the address belongs to no account. "This username is taken" tells strangers which names exist. Own rules: `validateChosenUsername(ctx, name)` returns `"USERNAME_NOT_ALLOWED"`, else `super`.
- A taken address gets a code too; "You already have an account" comes only after the right one.
- With a required second factor the new user goes to the login page and sets it up there.
- Each sign-up sends a mail: install the [rate limit](rate-limit.md).

## Terms and consents

Extend `ConsentStore`, and register it: `createReplaceRegistry([ConsentStore, ShopConsents], …)`.

```ts
import { type ConsentDescriptor, type ConsentEvent, ConsentStore } from "@aooth/auth-moost";
import { Injectable } from "moost";
import { Consent } from "./consent.as"; // your model: userId, consentId, version, accepted, at
import { db } from "./db";

const QUESTIONS: ConsentDescriptor[] = [
  {
    id: "terms",
    version: "2", // another version asks everybody again
    text: "I accept the [terms](https://shop.example/terms)",
    required: "Please accept the terms to go on", // the error text; without it: optional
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
    await this.table.insertMany(
      events.map((e) => ({
        userId,
        consentId: e.id,
        version: e.version ?? "",
        accepted: e.accepted,
        at: e.at,
      })),
    );
  }
}
```

- Both methods get the **id** of the user (the types say `_username`). An optional consent that was left empty is saved with `accepted: false`.
- Asked at each sign-in, sign-up, invite and reset, not of people who are signed in. The list must not depend on the flow or the request.
- Text below a field for a phone or address: `resolveOtpDisclosure(ctx, channel)`; the store gets it in `recordOtpChannelConsent(userId, channel, address, text)`. Not shown when a second factor is set up.

Docs: https://aooth.moost.org/moost/recovery · https://aooth.moost.org/moost/magic-link-flow · https://aooth.moost.org/moost/signup · https://aooth.moost.org/moost/consents
