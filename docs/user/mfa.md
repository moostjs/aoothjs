---
description: Add a second factor with an authenticator app - show the QR code, confirm it, ask for the code at the sign-in, and avoid the mistakes that switch it off.
---

# Authenticator Apps (TOTP)

An authenticator app shows a new six-digit code every 30 seconds. Your server and the app share a secret, and both work out the same code. You add three things to your app: set it up, ask for the code at the sign-in, and remove it.

In a Moost app the flows have all of it: [Two-Factor Sign-In](/moost/mfa-policy) and [Let Users Manage MFA](/moost/manage-mfa).

## Set it up

```ts
// src/totp.ts
import { generateTotpSecret, generateTotpUri } from "@aooth/user";
import { users } from "./users.ts";

const isTotp = (method: { name: string; confirmed: boolean }) =>
  method.name === "totp" && method.confirmed;

/** `id` comes from the session. Show the result as a QR code. */
export async function startTotp(id: string, password: string) {
  const user = await users.reauthenticate(id, password); // throws when it is wrong
  if (user.mfa.methods.some(isTotp)) throw new Error("Remove the old app first");
  const secret = generateTotpSecret();
  await users.addMfaMethod(id, { name: "totp", value: secret, confirmed: false });
  return generateTotpUri(secret, "Tea Shop", user.username);
}

export async function confirmTotp(id: string, code: string) {
  await users.verifyTotpSetupCode(id, code); // throws MFA_INVALID for a wrong code
}

export async function removeTotp(id: string, password: string, code: string) {
  await users.reauthenticate(id, password);
  await users.verifyMfa(id, code);
  await users.removeMfaMethod(id, "totp");
}
```

1. `startTotp()` returns an address that starts with `otpauth://`. Turn it into a QR code in your own page, with a package such as [`qrcode`](https://github.com/soldair/node-qrcode). **Never send it to a service on the web that draws QR codes**: the secret is in it. Show the secret as text too, for people who cannot scan.
2. The user types the first code. `verifyTotpSetupCode()` confirms the method. Before that, no sign-in asks for a code.

A second call after the right code throws `MFA_NOT_CONFIGURED`. When somebody clicks twice, it means "already done".

::: danger A new secret replaces the old one at once
`addMfaMethod()` with the name `totp` overwrites the method of that name, a confirmed one too. The account then has no second factor until the new one is confirmed. So the code above asks for the password, and refuses while there is a confirmed one. Without these two checks, whoever has a stolen session can switch off the second factor.
:::

## Ask for the code at the sign-in {#sign-in}

`login()` returns `mfaRequired: true` when the account has a confirmed method or a [passkey](./passkeys#second-factor). Between the two forms your server must remember who has given the right password:

```ts
// src/sign-in.ts
import { randomBytes } from "node:crypto";
import { users } from "./users.ts";

const waiting = new Map<string, string>(); // ticket → user id

export async function enterPassword(name: string, password: string) {
  const { user, mfaRequired } = await users.login(name, password, undefined, {
    recordLogin: false,
  });
  if (!mfaRequired) {
    await users.recordLogin(user.id);
    return { userId: user.id };
  }
  const ticket = randomBytes(32).toString("base64url");
  waiting.set(ticket, user.id);
  setTimeout(() => waiting.delete(ticket), 5 * 60_000).unref();
  return { ticket }; // send it to the browser, with the form for the code
}

export async function enterCode(ticket: string, code: string) {
  const id = waiting.get(ticket);
  if (!id) return { error: "Please sign in again" };
  await users.verifyMfa(id, code); // throws MFA_INVALID, LOCKED or INACTIVE
  waiting.delete(ticket);
  await users.recordLogin(id);
  return { userId: id };
}
```

Make the [session](/auth/credentials#sign-in) only when there is a `userId`.

- **Do not take the user id from the browser** in the second step. Then a code alone would be enough, without the password.
- A wrong code counts [together with wrong passwords](./lockout#what-counts). Tell the user "Wrong code" for each of these errors.
- Each code works once. The same code a second time is `MFA_INVALID`, also when both requests come at the same moment.
- The `Map` belongs to one process. With several instances, keep the tickets in your database or in Redis.

`verifyMfa()` knows only `totp`. If you confirm methods of other names, such as `email`, `mfaRequired` is `true` for them too, and [the check is yours](./one-time-codes).

## Clocks that differ {#window}

A code is good for its own 30 seconds, and for those directly before and after. A larger `window` accepts older codes, and helps when the clocks of the users are wrong: `users.verifyMfa(id, code, { window: 2 })`. It also gives somebody who guesses more codes that are right.

Leave `digits` at 6 and `period` at 30: many apps ignore other values. If you do change them, pass the same values to `generateTotpUri()` and to every check.

## Show the methods {#show}

```ts
const user = await users.getUser(id);
users.getAvailableMfaMethods(user.mfa);
// [{ name: "email", isDefault: false, masked: "a***a@shop.example" }, { name: "totp", … }]
```

It lists the confirmed methods, and hides most of the address or phone number. For `totp` the text is empty. Never send `user.mfa` itself to a browser: the `value` of `totp` is the secret.

`maskEmail()` and `maskPhone()` do the same for other texts. A part of one or two letters becomes `***`.

When a user has several methods, `setDefaultMfaMethod(id, name)` keeps the one to offer first. It also sets `autoSend` to `false`, the mark that a code goes out without a click. So call `setMfaAutoSend(id, true)` after it.

## Without the service {#functions}

`generateTotpCode(secret)` and `verifyTotpCode(secret, code)` work on their own, for example in a test. The second one returns a number for a right code and `null` for a wrong one. The number can be `0`, so compare with `!== null`. It does not notice that a code is used twice.

## Recovery codes {#recovery-codes}

A user who loses the phone needs another way in. `createRecoveryCodes()` makes [one-time codes](./one-time-codes#recovery-codes) to keep.

## Trusted devices {#trusted-devices}

How to skip the code on a device that the user trusts is on [Trusted Devices](./trusted-devices).
