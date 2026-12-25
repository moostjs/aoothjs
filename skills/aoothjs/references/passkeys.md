# Passkeys

Sign-in by fingerprint, face, screen lock or security key. One passkey counts as both factors.

## With the flows

One option switches them on:

```ts
// src/users.ts
import { UserService } from "@aooth/user";
import { UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import { db } from "./db";
import { User } from "./shop.as";

export const users = new UserService(new UsersStoreAtscriptDb<User>({ table: db.getTable(User) }), {
  passkeys: {
    rpId: "shop.example", // your domain, without https:// and port. Also covers subdomains
    rpName: "Shop",
    origins: ["https://shop.example"], // compared exactly, with the port if there is one
  },
});
```

- **`rpId` can never change:** with another one all passkeys of all users stop working. Take the main domain, not `login.shop.example`. Local: `rpId: "localhost"`, `origins: ["http://localhost:3000"]`. Passkeys need `https`, except on `localhost`.
- **Keep the option while accounts have passkeys.** Without it, a user whose only factor is a passkey gets a `500`.
- The column `passkeys` comes with the user model; run `syncSchema()`.
- In the browser add the component `AsPasskey` to `components` of the page ([forms.md](forms.md#the-page)).
- Several instances: share `lockoutShadowStore` ([workflows.md](workflows.md#trigger-and-state)); it remembers which answers were used.

The option changes two defaults: `resolveAlternateCredentials()` returns `passkey: true` (the button), and `resolveMfaPolicy()` has `"passkey"` in `availableTransports`.

```ts
// in the sign-in class. Each one is optional
protected override async resolveAlternateCredentials(ctx: AuthWfCtx) {
  // no button: passkeys are a second factor only
  return { ...(await super.resolveAlternateCredentials(ctx)), passkey: false };
}

protected override resolveMfaPolicy() {
  // a policy of your own has to name "passkey", or nobody can add one as a factor
  return {
    mode: "optional" as const,
    availableTransports: ["passkey" as const, "totp" as const],
    issuer: "Shop",
  };
}

protected override resolvePasskeyOffer() {
  return true; // ask at the end of a sign-in with a password or a link; "Not now" rests for 30 days
}
```

- After a sign-in with a passkey no second factor is asked and no expired password; `resolveRiskStepUp()` still works. `ctx.passkey.signIn` has its `id` and `name`, also in `afterLogin()`.
- With the password the user needs the passkey or another factor too. **So the password stays a way in.** Only `["passkey"]` with `"required"` closes it, and then each lost passkey is a case for a [recovery code](mfa.md#recovery-codes), or for an administrator.
- The offer is not shown to who has a passkey, after a sign-in by provider or for another app, or when the second factor was not shown (trusted device, set-up skipped). A recovery code in its place counts.
- Users add, name and remove passkeys under "Manage MFA" (`auth/add-mfa/flow`). At most 20.
- A new one sends a `security-alert` with `reason: "passkey-added"` and `context.name` through `deliver()`. The name is free text of whoever added it: escape it, and show it in quotes.
- After a removal the other sessions end, and a sign-in that was started with this passkey cannot be finished: `410 SIGN_IN_AGAIN`.
- **The last way in stays:** the last passkey cannot be removed without a chosen password or a connected provider account, and the last provider account not without a passkey or a password. A passkey counts there also when you took the button away.
- Every failure shows the text of `PASSKEY_INVALID`. The log has the reason; `origin` or `rp-id` means that the options do not fit the address of the page.

## A device is lost

With [recovery codes](mfa.md#recovery-codes) the user signs in with the password and a code, and removes the passkey under "Manage MFA". A password reset does **not** remove passkeys. Without a code an administrator does, after making sure who is asking:

```ts
import { auth } from "./auth";
import { users } from "./users";

export async function removeAllPasskeys(id: string) {
  for (const { id: passkeyId } of await users.listPasskeys(id)) {
    await users.removePasskey(id, passkeyId, { hasOtherSignIn: true });
  }
  await auth.revokeAllForUser(id);
}
```

After a theft of an account look at its passkeys and make new recovery codes: the thief may have added one, or seen the list.

## In your own code

Without the flows. `UserService` needs no other package.

```ts
import { RateLimitStoreMemory } from "@aooth/auth";
import type { PasskeyChallenge } from "@aooth/user";
import { users } from "./users";

const uses = new RateLimitStoreMemory(); // RateLimitStoreRedis with several instances

/** Send `options` to the browser, keep `challenge` on the server under a random ticket. */
export const startAdd = (id: string) => users.passkeyAddOptions(id);
export function finishAdd(id: string, challenge: PasskeyChallenge, response: unknown) {
  return users.addPasskey(id, { response, challenge, uses, name: "Phone" });
}

/** `userId`: a second factor after the password. Without it: a sign-in form, any account. */
export const startCheck = (userId?: string) => users.passkeyLoginOptions(userId);
export async function finishCheck(challenge: PasskeyChallenge, response: unknown) {
  const { user } = await users.loginWithPasskey({ response, challenge, uses });
  return user.id; // now auth.issue(user.id)
}
```

Browser: `navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) })` and `.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) })`; send `credential.toJSON()` as `response`.

- Before `startAdd()` ask for the password or a factor: a session alone can be borrowed, and a passkey stays after a new password. Take `id` from the session in both requests.
- **As a second factor, make sure that `userId` is set, and compare it with the returned id.** Without an id the passkey of any account passes.
- The challenge never goes to the browser as something that it can change. Good for 10 minutes (adding) or an hour (sign-in), once.
- Do not send the options of a named user to somebody who only typed a name: they tell that the account exists.
- One text for every failed sign-in. `loginWithPasskey()` throws `INACTIVE` and `LOCKED` too; a refused passkey does not count towards the lock.
- `listPasskeys(id)`: `{ id, name, createdAt, lastUsedAt?, synced }[]`. `renamePasskey(id, passkeyId, name)`. `removePasskey(id, passkeyId, { hasOtherSignIn? })` ends no sessions.

| `type`                                           | Status | Meaning                                                                      |
| ------------------------------------------------ | ------ | ---------------------------------------------------------------------------- |
| `PASSKEY_INVALID`                                | 400    | `details.reason` is for your log                                             |
| `PASSKEY_EXPIRED`                                | 400    | too old or used before: start again with new options                         |
| `PASSKEY_NOT_FOUND`                              | 404    |                                                                              |
| `PASSKEY_ALREADY_ADDED`, `PASSKEY_LIMIT_REACHED` | 409    |                                                                              |
| `LAST_SIGN_IN_METHOD`                            | 409    | the last passkey, no chosen password. Another way in: `hasOtherSignIn: true` |

Docs: https://aooth.moost.org/moost/passkeys · https://aooth.moost.org/user/passkeys
