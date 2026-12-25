# Second factor, codes, trusted devices

Functions of `@aooth/user` for code of your own. In a Moost app the flows have all of it (policy per user, codes by mail and SMS, "Manage MFA", trusted devices): [workflows.md](workflows.md). Passkeys: [passkeys.md](passkeys.md).

## Authenticator app (TOTP)

```ts
import { generateTotpSecret, generateTotpUri } from "@aooth/user";
import { users } from "./users";

/** `id` comes from the session. Show the result as a QR code, drawn in your own page. */
export async function startTotp(id: string, password: string) {
  const user = await users.reauthenticate(id, password);
  if (user.mfa.methods.some((m) => m.name === "totp" && m.confirmed)) {
    throw new Error("Remove the old app first");
  }
  const secret = generateTotpSecret();
  await users.addMfaMethod(id, { name: "totp", value: secret, confirmed: false });
  return generateTotpUri(secret, "Tea Shop", user.username);
}

export async function confirmTotp(id: string, code: string) {
  await users.verifyTotpSetupCode(id, code); // checks the first code and confirms the method
}

export async function removeTotp(id: string, password: string, code: string) {
  await users.reauthenticate(id, password);
  await users.verifyMfa(id, code);
  await users.removeMfaMethod(id, "totp");
}
```

- **`addMfaMethod()` replaces the method of the same name at once**, a confirmed one too: the account then has no second factor. Keep both checks of `startTotp()`.
- `verifyTotpSetupCode()` a second time throws `MFA_NOT_CONFIGURED`: already done. No `confirmMfaMethod()` after it; that one is for methods that you check yourself.
- `verifyMfa(id, code, totp?, lockout?)` knows only `totp`. Each code works once; wrong ones count together with wrong passwords.
- After `login()` with `mfaRequired: true`, keep the user id on the server under a random ticket. With an id from the browser a code alone would be enough.
- Users may remove a factor but not the last one: `removeMfaMethod(id, name, (user) => …)` removes nothing when the function returns `true`, checked in the same write.
- `mfaRequired` counts every confirmed method and every passkey, so for `email` or `sms` the check is yours. `getAvailableMfaMethods()` does not list passkeys.
- Never send the `otpauth://` address or the secret to a web service that draws QR codes.
- `{ window: 2 }` accepts older codes (default 1 step before and after). Leave `digits` 6 and `period` 30.
- `getAvailableMfaMethods(user.mfa)` gives `{ name, isDefault, masked }[]` for the page. `setDefaultMfaMethod()` sets `autoSend` to `false`.
- `verifyTotpCode(secret, code)` returns a number or `null`; `0` is right, so compare with `!== null`. It does not notice a second use.

## Codes by mail or SMS

`generateMfaCode()` (6 digits), `hashMfaCode(code)`, `verifyMfaCode(code, hash)`. Storing, sending and counting are yours:

- Keep `{ address, hash, until, tries, sent }` per user. Count a try before you compare. A new code and a right code do not start the counts over (for example 10 tries and 5 mails an hour). Five minutes of life, one use.
- **A code belongs to one address.** Store the address with it, and let the check return it. As a second factor compare it with the address of the account; for a new address write the returned one, not one from the second request.
- With several instances count in a table or Redis, in one step.

## Backup codes

Not built in. Column `backupCodes?: string[]` in the user model:

```ts
import { randomBytes } from "node:crypto";
import { hashMfaCode, UserService, UserStoreMemory, verifyMfaCode } from "@aooth/user";

const store = new UserStoreMemory<{ backupCodes?: string[] }>();
const users = new UserService(store);

export async function newBackupCodes(id: string) {
  const codes = Array.from({ length: 10 }, () => randomBytes(10).toString("hex"));
  await users.update(id, { backupCodes: codes.map(hashMfaCode) });
  return codes; // show them once
}

export async function useBackupCode(id: string, code: string) {
  let used = false;
  await store.withCas(id, (user) => {
    const stored = user.backupCodes ?? [];
    const rest = stored.filter((hash) => !verifyMfaCode(code, hash));
    used = rest.length < stored.length;
    const set: object = { backupCodes: rest };
    return used ? { set } : null;
  });
  return used;
}
```

`withCas()` makes each code work once, also for two requests at the same moment. Ask for one only after the right password, and for the password before you show new ones.

## Trusted devices

Skip the second factor on a device. Needs `deviceTrust: { secret }` in `UserService` (without it these calls throw an `Error`; `hasDeviceTrustSecret()` tells).

```ts
const device = users.issueTrustedDevice(id, { ttlMs, name }); // only after a checked second factor
await users.addTrustedDevice(id, device);
// cookie: device.token; HttpOnly; Secure; SameSite=Lax; Path=<sign-in route>
const trusted = await users.verifyTrustedDevice(id, token); // after the right password
```

- Ends with `ttlMs`, with every new password, with the first confirmed factor of the account, with another secret, with `revokeTrustedDevice(id, token)`; for all: `users.update(id, { trustedDevices: [] })`. **Not** with a sign-out or `revokeAllForUser()`: for a lost computer do both.
- `listTrustedDevices()` returns the tokens too: do not send them to the page. Expired ones stay in the list until the next is added.
- With `ip` at issue and at check, another address ends the trust.
- Known devices (`issueSeenDevice`, `addSeenDevice`, `verifySeenDevice`, `revokeSeenDevices`) only answer "was it here before", for a mail about a new device. They never skip a factor.

Docs: https://aooth.moost.org/user/mfa · https://aooth.moost.org/user/one-time-codes · https://aooth.moost.org/user/trusted-devices
