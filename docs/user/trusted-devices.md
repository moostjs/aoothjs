---
description: Skip the second factor on a device that the user trusts - the signed token, the cookie, the list of devices, and what ends the trust.
---

# Trusted Devices

After a sign-in with a second factor, the user can say "remember this device". The next sign-in on it needs only the password. The device keeps a signed token in a cookie, and the user row keeps a copy.

In a Moost app the sign-in does this: [Trusted and Known Devices](/moost/devices) turns it on. This page is for your own sign-in, and for a page that shows the devices.

```ts
// src/devices.ts
import { UserService, UserStoreMemory } from "@aooth/user";

const secret = process.env.DEVICE_SECRET; // openssl rand -base64 32
if (!secret) throw new Error("DEVICE_SECRET is not set");

export const users = new UserService(new UserStoreMemory(), { deviceTrust: { secret } });

const TTL = 30 * 24 * 60 * 60_000; // 30 days

/** Call it only when the second factor was checked in this sign-in. Returns the cookie. */
export async function trustDevice(id: string, name: string) {
  const device = users.issueTrustedDevice(id, { ttlMs: TTL, name });
  await users.addTrustedDevice(id, device);
  return `device=${device.token}; Path=/auth; Max-Age=${TTL / 1000}; HttpOnly; Secure; SameSite=Lax`;
}

/** Call it after the right password, with the value of the cookie, if there is one. */
export async function isTrusted(id: string, token: string | undefined) {
  return token !== undefined && (await users.verifyTrustedDevice(id, token));
}
```

- The token is signed for one user. The cookie of Ana does nothing for Ben.
- The password is still needed. `isTrusted()` only replaces the second factor.
- `Path=/auth` stands for the path of your sign-in route.

::: warning Keep all flags of the cookie
Whoever copies the token skips the second factor. `HttpOnly` keeps it from scripts, `Secure` from networks without encryption.
:::

## What ends the trust

- the time in `ttlMs`
- `changePassword()` and `setPassword()`. Every device is forgotten
- the first confirmed second factor of the account. The devices from before were never checked with one
- another `secret`, for all users
- `revokeTrustedDevice(id, token)` for one device, and `users.update(id, { trustedDevices: [] })` for all

Signing out does not end it, nor does `revokeAllForUser()`. If a user has lost a computer, end the sessions **and** the trust.

## Show the devices

The records have the tokens in them. Do not send these to the page. Take the time of the start as the name of a device:

```ts
import { users } from "./devices.ts";

export async function listDevices(id: string) {
  const devices = await users.listTrustedDevices(id);
  return devices.map(({ name, issuedAt, expiresAt }) => ({ name, issuedAt, expiresAt }));
}

export async function forgetDevice(id: string, issuedAt: number) {
  for (const device of await users.listTrustedDevices(id)) {
    if (device.issuedAt === issuedAt) await users.revokeTrustedDevice(id, device.token);
  }
}
```

Devices whose time is over stay in the list until the next one is added. Compare `expiresAt` with the clock before you show them.

The `name` often comes from the browser, which can send any text. Escape it in HTML.

## Bind it to the address

Pass the IP address when you make the token and when you check it, and the trust ends when the address changes:

```ts
const device = users.issueTrustedDevice(id, { ttlMs: TTL, ip });
await users.verifyTrustedDevice(id, device.token, ip);
```

On a phone the address changes many times a day, so this suits offices more than customers. Behind a proxy, take care that `ip` is the address of the client: [Client IP Behind a Proxy](/moost/client-ip).

## Without the secret

`issueTrustedDevice()` and `verifyTrustedDevice()` throw an `Error`. `hasDeviceTrustSecret()` tells if it is there.

## Known devices {#seen-devices}

A second list, `seenDevices`, answers another question: was this device here before? Use it to send a mail about a sign-in on a new device. It never skips anything, and its tokens do not work as trusted ones. The methods have the same names with `Seen`: `issueSeenDevice()`, `addSeenDevice()`, `verifySeenDevice()`. See the [API](/api/user#devices).

## Next steps

- [Authenticator Apps (TOTP)](./mfa)
- [List and End Sessions](/auth/sessions)
