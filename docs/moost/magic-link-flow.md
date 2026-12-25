---
description: Let users sign in or set a new password with a link from an email - turn it on, what the link proves, where it goes, and how to tie it to one browser.
---

# Sign-In and Recovery by Link

In place of a password or a code, the user gets an email with a link that works once. Both the sign-in and the [password recovery](./recovery) can do that. This class turns on both:

```ts
// src/sign-in.ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  // a button on the login form: "Sign in with a magic link"
  protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
    return { ...(await super.resolveAlternateCredentials(ctx)), magicLink: true };
  }

  // a forgotten password: "magicLink", "otp" (a code), or "choice"
  protected override resolveRecoveryDeliveryMode() {
    return "choice" as const;
  }
}
```

The mails go through the outlet from [Set Up the Flows](./flow-setup#trigger), with the kinds `login.magicLink` and `recovery.magicLink`. Without the outlet each request for a link is a `500`. Without Moost, [One-Time Links](/auth/magic-links) shows how to build the same yourself.

## What the user sees {#steps}

1. They type a name or address. The answer is always the same, whether a mail goes out or not: `{ "sent": true, "outlet": "email" }`.
2. The link opens your page, for example `/login?wfs=…`. The page sends the token to `/auth/trigger`, and gets a form: "Continue as a***a@shop.example."
3. The button on this form uses up the link. The flow goes on with a new token.

Opening the link does not use it up, because mail scanners open links too. The masked address shows people whose account it is.

After a **sign-in link** comes everything that comes after a password: the second factor, an expired password, the terms. The link takes the place of the password, not of the second factor. After a **recovery link** the user sets a new password.

## The rules {#rules}

| Rule                      | Default                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------- |
| A link works for          | 15 minutes, [`magicLinkTtlMs`](./config#codes-and-links). The form "Continue as …" is part of that time |
| It works                  | once. After that: `410 WF_EXPIRED`                                                                      |
| Links to one account      | one a minute and 10 an hour, for each of the two purposes                                               |
| Requests from one address | [`aooth.send`](./rate-limit-bundled), 20 in 15 minutes, if the rate limit is installed                  |

A new link does not end an older one. An account that was deactivated in the meantime, or whose address has changed, gets "This link is invalid or has expired. Please request a new one." The same goes for a sign-in link to a locked account.

## Where the link goes {#address}

Only to an inbox that the user has proven: `account.verifiedEmail`, else the email address that is a second factor. For a recovery it is the typed address, if it belongs to the account. An account without a proven address gets no sign-in link, and nobody is told. Accounts that you create yourself have none at first: call `users.setVerifiedEmail(id, address)` if you know that it is theirs.

To choose another address, override `magicLinkAddress()`. It is asked again when the link is used, and must give the same answer:

```ts
import { type AuthWfCtx, AuthWorkflow } from "@aooth/auth-moost";
import { Controller, Inherit } from "moost";

@Inherit()
@Controller()
export class SignIn extends AuthWorkflow {
  // links only to our own mailboxes
  protected override async magicLinkAddress(
    ctx: AuthWfCtx,
    link: NonNullable<AuthWfCtx["magicLink"]>,
  ) {
    const address = await super.magicLinkAddress(ctx, link);
    return address?.endsWith("@shop.example") ? address : undefined;
  }
}
```

## A link in the wrong hands {#same-browser}

::: warning Whoever presses "Continue" is in the account of the link
If Ana forwards her mail, the other person signs in as Ana. It works the other way round too: somebody sends you **their** link, you continue, and what you type then lands in their account. The form names the account, but few people read it.
:::

If your users ask for the link and open it on the same device, tie it to the browser:

```ts
protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
  const other = await super.resolveAlternateCredentials(ctx);
  return { ...other, magicLink: true, magicLinkSameBrowser: true };
}
```

The request then sets a cookie, and the link works only together with it. Anywhere else the button uses up the link and shows an error. This is for sign-in links, not for a recovery.

## Your page and your mail {#page}

- **Answer the page of the link with `Referrer-Policy: no-referrer`.** The token is in the address. Without this header it can reach other sites whose images or scripts you load.
- **Take the token out of the address** after the first answer. The components [do that](./spa-components).
- **[Queue the mails](/auth/delivery#do-not-wait-for-the-provider).** Else a request for a known address takes longer, and tells a stranger that there is an account. For the last bit of difference see [Same work for every request](./recovery#same-work).
- **A failed mail is only in the log.** The user reads "sent" in any case.

::: warning Keep the links in a table
By default they are in the memory of one process, 10,000 at most, and requests for unknown addresses take a place too. After a restart, or on another instance, no link works. [`magicLinkStore()`](./flow-setup#trigger) puts them into your table. There only a hash is stored: a copy of the table opens nothing.
:::

## Next steps

- [Password Recovery](./recovery)
- [Set Up the Flows](./flow-setup): the outlet and the table
- [Render the Forms](./spa-components): the page of the link
