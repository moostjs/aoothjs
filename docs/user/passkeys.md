---
description: Add, check, list and remove passkeys with UserService in any Node.js server - the two steps of each request, the code for the browser, and what the server must remember.
---

# Passkeys

A passkey lets a user sign in by fingerprint, face or screen lock. `UserService` makes the requests for the browser and checks the answers. It needs no other package.

In a Moost app the flows have all of it: [Passkeys](/moost/passkeys). Read [what `rpId` means](/moost/passkeys#set-up) there first: **it can never change**.

## How it works

Adding and signing in both take two requests. First your server makes `options` for the browser, and a `challenge` that it keeps. Then the browser sends its answer, and the server checks it with the challenge.

```ts
// src/passkeys.ts
import { RateLimitStoreMemory } from "@aooth/auth";
import { type PasskeyChallenge, UserService, UserStoreMemory } from "@aooth/user";
import { randomBytes } from "node:crypto";

export const users = new UserService(new UserStoreMemory(), {
  passkeys: { rpId: "localhost", rpName: "Tea Shop", origins: ["http://localhost:3000"] },
});
const uses = new RateLimitStoreMemory(); // remembers used challenges

const waiting = new Map<string, PasskeyChallenge>();
function keep(challenge: PasskeyChallenge) {
  const ticket = randomBytes(32).toString("base64url");
  waiting.set(ticket, challenge);
  setTimeout(() => waiting.delete(ticket), challenge.expiresAt - Date.now()).unref();
  return ticket;
}

/** `id` comes from the session. */
export async function startAdd(id: string) {
  const { options, challenge } = await users.passkeyAddOptions(id);
  return { options, ticket: keep(challenge) };
}
export async function finishAdd(id: string, ticket: string, response: unknown, name: string) {
  return users.addPasskey(id, { response, challenge: waiting.get(ticket), uses, name });
}

export async function startSignIn() {
  const { options, challenge } = await users.passkeyLoginOptions();
  return { options, ticket: keep(challenge) };
}
export async function finishSignIn(ticket: string, response: unknown) {
  const result = await users.loginWithPasskey({ response, challenge: waiting.get(ticket), uses });
  return { userId: result.user.id };
}
```

`options` and `ticket` go to the browser. It asks the user, and returns the answer:

```ts
// in the browser
export async function add(options: PublicKeyCredentialCreationOptionsJSON) {
  const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
  const made = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential;
  return made.toJSON(); // send it as `response`
}
export async function signIn(options: PublicKeyCredentialRequestOptionsJSON) {
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  const used = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential;
  return used.toJSON();
}
```

Both calls throw `NotAllowedError` when the user cancels. Safari wants them to start with a click.

Make the [session](/auth/credentials#sign-in) with the `userId` of `finishSignIn()`. A passkey is two factors, so nothing else is asked. The account is checked as in [`login()`](./service#check-a-password), and the sign-in is recorded.

## Rules {#rules}

- **Ask who it is before you add one.** A passkey stays after a new password. So ask for the [password](./change-password#confirm), or for a factor, right before `startAdd()`. A session alone can be borrowed.
- **Check the session again in the second request**, and take the `id` from there.
- **Keep the challenge on the server.** If the browser could change it, an old answer would work again.
- **Share `uses` and the tickets between your instances.** Use `RateLimitStoreRedis` of [`@aooth/auth`](/auth/rate-limit). If your store has a maximum of entries, the keys that start with `passkey:` must go last (`evictLast`).
- **One text for every failure of a sign-in.** `INACTIVE` and `LOCKED` tell that the account exists, though only to somebody with the right passkey.

A challenge for adding is good for 10 minutes. The one for a sign-in form is good for an hour, because the form waits. Each is good for one answer.

## As a second factor {#second-factor}

[`login()`](./mfa#sign-in) returns `mfaRequired: true` for an account with a passkey. Pass the id of the user who gave the right password. Then only the passkeys of this user are accepted:

```ts
export async function startCheck(userId: string) {
  const { options, challenge } = await users.passkeyLoginOptions(userId);
  return { options, ticket: keep(challenge) };
}

export async function finishCheck(userId: string, ticket: string, response: unknown) {
  const answer = { response, challenge: waiting.get(ticket), uses };
  const { user } = await users.loginWithPasskey(answer);
  if (user.id !== userId) throw new Error("Wrong user");
  return { userId };
}
```

::: danger Without an id, any passkey is right
`passkeyLoginOptions(undefined)` is the request of a sign-in form: it takes the passkey of **any** account. If your `userId` can be missing, a stranger's passkey passes as the second factor. So check that you have one, and compare `user.id` at the end.
:::

For a user who has lost the device, take a [recovery code](./one-time-codes#recovery-codes) in place of the passkey.

Do not send these options for a name that somebody typed. They list the passkeys of the account, and so tell that it exists.

## List, rename and remove {#manage}

```ts
await users.listPasskeys(id);
// [{ id: "mZ3x…", name: "Phone", createdAt: 1798174610747, lastUsedAt: 1798174710747, synced: true }]
await users.renamePasskey(id, passkeyId, "Old phone");
await users.removePasskey(id, passkeyId); // false when there is no such passkey
```

- An account can have 20. A name has at most 100 characters, and an empty one becomes "Passkey".
- `synced` is `true` when the passkey is saved in an account of Apple, Google or a password manager.
- `removePasskey()` keeps the last one of an account without a password that the user chose, and throws `LAST_SIGN_IN_METHOD`. If there is another way in, such as a [provider account](/idp/without-moost), pass `{ hasOtherSignIn: true }`.
- With the last factor of the account it also removes the [recovery codes](./one-time-codes#recovery-codes).
- It does not end sessions. After a lost device call `auth.revokeAllForUser(id)`.

## When it fails {#errors}

| `type`                                           | What to do                                         |
| ------------------------------------------------ | -------------------------------------------------- |
| `PASSKEY_INVALID`                                | show the message. `details.reason` is for your log |
| `PASSKEY_EXPIRED`                                | start again with new options                       |
| `PASSKEY_ALREADY_ADDED`, `PASSKEY_LIMIT_REACHED` | show the message                                   |

The reasons `origin` and `rp-id` mean that your options do not fit the address of the page.

## Next steps

- [Authenticator Apps](./mfa): the second factor without a passkey
- [API: UserService](/api/user#passkeys)
