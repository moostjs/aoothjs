---
description: Tokens that carry the session themselves - signing keys, what cannot be ended, how another service checks them, and when to encrypt.
---

# JWT and Encrypted Tokens

With these two stores the token itself holds the session. Any service with the key can check it without asking your database. The price: you cannot list sessions, and you can end them only in part. If all requests come to your own server, [a database or Redis](./stores) is the better choice.

```ts
import { AuthCredential, CredentialStoreJwt } from "@aooth/auth";
import { DenylistStoreRedis } from "@aooth/auth/redis";
import { importPKCS8, importSPKI } from "jose";
import { redis } from "./redis.ts";

export const auth = new AuthCredential({
  store: new CredentialStoreJwt({
    algorithm: "EdDSA",
    privateKey: await importPKCS8(process.env.JWT_PRIVATE_KEY!, "EdDSA"),
    publicKey: await importSPKI(process.env.JWT_PUBLIC_KEY!, "EdDSA"),
    issuer: "https://shop.example",
    audience: "https://shop.example",
    denylist: new DenylistStoreRedis({ redis }),
  }),
  accessTtl: 5 * 60_000, // short, because it can hardly be ended
  refresh: { ttl: 7 * 24 * 60 * 60_000 },
});
```

## Keys

Make them once, and give every instance the same ones through the environment. A key that is made at the start signs everybody out at each restart. A key has several lines: in an `.env` file, put it in quotes.

```bash
npm install jose
node -e 'const k = crypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" } });
  console.log(k.privateKey + k.publicKey)'
```

| `algorithm`                                                             | Key                                                  | Take it when                                                         |
| ----------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------- |
| `HS256` (default), `HS384`, `HS512`                                     | `secret`: a text or bytes                            | only your own server checks tokens. Who can check can also make them |
| `EdDSA` (Ed25519), `ES256`, `ES384`, `ES512`, `RS256`, `RS384`, `RS512` | `privateKey` and `publicKey`. RSA: 2048 bits or more | others check them with the public key                                |

::: danger The secret of `HS256`
- Use at least 32 random bytes: `openssl rand -base64 32`. Aooth refuses an empty secret only. It takes a short one, and somebody with one token can guess that at home.
- `String(process.env.JWT_SECRET)` of a missing variable is the text `"undefined"`, and it is accepted. Check the variable at the start.
- Use it for nothing else. Without `issuer` and `audience`, any JWT with `sub`, `iat` and `exp` that you sign with the same secret, an unsubscribe link for example, is a sign-in.
:::

A store accepts only its one algorithm. A new key or another algorithm signs everybody out.

## Everybody can read a JWT

It is signed, not encrypted. Whoever has the token reads the user id, your own fields and the metadata, with the IP address of the sign-in. Keep the fields few and small too: a browser drops a cookie of more than 4,096 bytes.

## End a session {#revocation}

::: danger A new password does not end the sessions
`revokeAllForUser()` notes the time in the memory of one process. Another instance does not know it, and after a restart nobody does. There the access token works until it expires, and the refresh token goes on making new ones.
:::

What a **denylist** gives you: one token can be ended, on all instances, and refresh tokens can be replaced.

| Option `denylist` of the store      |                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| none                                | `revoke()` and `refresh()` throw `STATELESS_OPERATION_UNSUPPORTED`. Only `rotation: "none"` works |
| `new DenylistStoreMemory()`         | One instance. After a restart, ended tokens work again                                            |
| `new DenylistStoreRedis({ redis })` | All instances, and it survives a restart                                                          |

- With a denylist every `validate()` asks it. So the choice is one read for each request, or no way to end a token.
- To sign out, end both tokens with `revoke()`, because `revokeSession()` does nothing here. Access tokens from before the last refresh live on, so keep `accessTtl` at a few minutes.
- The denylist belongs to the store. `AuthCredential` has an option of the same name, a list of whole tokens that you fill yourself; it does not make `revoke()` work.

All calls in one table: [What ends when](./stores#what-ends-when). How refreshes behave: [With JWT and encrypted tokens](./refresh#stateless-stores-the-window-is-per-instance).

## Check a token in another service

```ts
import { importSPKI, jwtVerify } from "jose";

const key = await importSPKI(process.env.JWT_PUBLIC_KEY!, "EdDSA");

export async function userOf(token: string) {
  const { payload } = await jwtVerify<{ state: { kind?: string } }>(token, key, {
    algorithms: ["EdDSA"],
    issuer: "https://shop.example",
    audience: "https://shop.example",
  });
  if (payload.state.kind !== "access") throw new Error("Not an access token");
  return payload.sub;
}
```

::: danger Check `state.kind`
Access and refresh tokens have the same key, issuer and audience. Without this line the other service accepts a refresh token for weeks.
:::

The other service does not see ended tokens at all, so the lifetime of the access token is the only limit.

| Claim        | Holds                                                                |
| ------------ | -------------------------------------------------------------------- |
| `sub`        | The user id                                                          |
| `iat`, `exp` | Sign-in or refresh, and end, in **seconds**, rounded down            |
| `jti`        | The id of the token, the key in the denylist                         |
| `iss`, `aud` | Your `issuer` and `audience`, if you set them. One `audience` only   |
| `state`      | `kind`, `sessionId`, `metadata`, and your own fields under `payload` |

## Encrypted tokens

`CredentialStoreEncapsulated` encrypts the token with AES-256-GCM. Nobody but your server can read or check it. Everything about ending sessions is as with JWT.

```ts
import { AuthCredential, CredentialStoreEncapsulated } from "@aooth/auth";
import { DenylistStoreRedis } from "@aooth/auth/redis";
import { redis } from "./redis.ts";

const secret = Buffer.from(process.env.TOKEN_KEY ?? "", "base64"); // openssl rand -base64 32
if (secret.length !== 32) throw new Error("Set TOKEN_KEY to 32 bytes in base64");

export const auth = new AuthCredential({
  store: new CredentialStoreEncapsulated({ secret, denylist: new DenylistStoreRedis({ redis }) }),
  accessTtl: 5 * 60_000,
  refresh: { ttl: 7 * 24 * 60 * 60_000 },
});
```

32 bytes are used as they are. From a text, or another length, a key is made with scrypt and a fixed salt: the same text gives the same key everywhere, so a short one can be guessed.

## Next steps

- [Choose a Store](./stores)
- [Refresh Tokens](./refresh)
- [API: JWT options](/api/auth#credentialstorejwt-tpayload)
