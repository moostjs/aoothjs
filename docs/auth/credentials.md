---
description: Give a signed-in user a token, check it with each request, sign them out, and keep your own fields in the token.
---

# Sign In, Check, Sign Out

You make one `AuthCredential` for the whole app, and call it after a sign-in, with each request, and at the sign-out:

```ts
// src/auth.ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

export const auth = new AuthCredential({
  store: new CredentialStoreMemory(), // for production: a database or Redis
  accessTtl: 15 * 60_000, // 15 minutes, the default is an hour
  refresh: { ttl: 30 * 24 * 60 * 60_000 }, // stay signed in for 30 days
  tokens: { hashAtRest: true }, // the store never sees a usable token
});
```

```ts
import { auth } from "./auth.ts";
import { users } from "./users.ts"; // a UserService, see "Create Users and Check Passwords"

const { user, mfaRequired } = await users.login("ana", "correct horse");
if (mfaRequired) throw new Error("Ask for the second factor first");

const tokens = await auth.issue(user.id);
// { accessToken, accessExpiresAt, refreshToken, refreshExpiresAt }

const session = await auth.validate(tokens.accessToken);
if (session) await auth.revokeSession(session.userId, session.sessionId!);
```

- The **access token** goes with every request. It lives for a short time.
- The **refresh token** only gets a new pair of tokens when the access token has expired: [Refresh Tokens](./refresh). Without the `refresh` option there is none.
- A **session** is one sign-in on one device: both tokens, and all that replace them later. Its `sessionId` stays the same.

Which store to take in production is on [Choose a Store](./stores).

## Sign in

::: warning `issue()` checks nothing
It gives a working token to a deactivated, locked or unknown user, and to one with a second factor. `users.login()` checks the password, the account and the lock, and tells you in `mfaRequired` that a [second factor](/user/mfa) is due. When a user proves who they are in another way, call `users.assertCanSignIn(id)` and ask for the second factor before `issue()`.
:::

Pass the `id` of the user, not the name: a name can change.

## Check a request

`validate()` returns the session, or `null` when the token is expired, ended, unknown, changed, or a refresh token. It does not say which. Answer `401` for all of them.

It rejects when the store cannot be reached. Answer `500` then, not `401`: the user is still signed in.

| Field          | Meaning                                                                                                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userId`       | What you gave to `issue()`                                                                                                                                                   |
| `sessionId`    | The session. It survives a refresh, and may be shown and logged                                                                                                              |
| `kind`         | `"session"` for a person who signed in, else the [kind of the token](./api-tokens). Check it before an action that only the person may do                                    |
| `credentialId` | A hash of this one access token. It may be logged, and nobody can sign in with it. It changes with every refresh: use `userId` or `sessionId` as the key of a limit or a log |
| `expiresAt`    | When this access token ends                                                                                                                                                  |
| `method`       | The label from the option `method`, `"token"` by default. It changes nothing                                                                                                 |
| `scope`        | Only on tokens for [other apps](/moost/authz-connector-access). Nothing enforces it                                                                                          |

::: warning The account is not checked
`AuthCredential` does not know your users: `validate()` and `refresh()` go on working for a user you deactivated or deleted. End their sessions at that moment, and check the account in every refresh:

```ts
await users.deactivateAccount(ben.id);
await auth.revokeAllForUser(ben.id);
```

Keep this order, and end the sessions outside of a database transaction, or once more after it. Else a sign-in at the same moment can still see the active account, and its session stays.

The check in the refresh is on [Refresh Tokens](./refresh#check-the-account). The routes of `@aooth/auth-moost` have it.
:::

## Sign out

| To end                                    | Call                                                  |
| ----------------------------------------- | ----------------------------------------------------- |
| this session                              | `auth.revokeSession(userId, sessionId)`               |
| all others of the user                    | `auth.revokeOtherSessions(userId, sessionId)`         |
| everything, also after a password change  | `auth.revokeAllForUser(userId)`, then `issue()` again |
| one token, when you have nothing but that | `auth.revoke(token)`                                  |

`revoke(token)` is not a sign-out: the other tokens of the session go on working, also access tokens from before the last refresh.

With JWT and encrypted tokens there is no store to delete from, and most of these calls do nothing or only a part. [What ends when](./stores#what-ends-when) shows it.

## Keep your own fields

Fields that you pass to `issue()` come back from `validate()`, and stay over every refresh. Name their type once:

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

const auth = new AuthCredential<{ shopId: string }>({ store: new CredentialStoreMemory() });

const { accessToken } = await auth.issue("ana-id", { shopId: "berlin" });
const session = await auth.validate(accessToken);
session?.shopId; // "berlin"
```

- **They are a copy from the sign-in.** A role kept here still counts weeks after you took it away. Read roles from the user, and keep only what belongs to the session, such as the shop somebody chose.
- In a database each field needs a [column](./store-database#your-own-fields). Without it the sign-in fails.
- In a JWT everybody who has the token can read them.
- These names are taken: `metadata`, `sessionId`, `ttl`, `expiresAt`, `kind`, `refresh`, `userId`, `issuedAt`, `token`, `parentCredentialId`, `rotatedAt`, `successor`, `lastSeenAt`, `method`, `credentialId`.

## Keep where the sign-in came from

`metadata` is for the [list of sessions](./sessions). `validate()` does not return it.

```ts
await auth.issue("ana-id", {
  shopId: "berlin",
  metadata: { ip: "203.0.113.7", userAgent: "Mozilla/5.0 …", label: "Office laptop" },
});
```

It has `ip`, `userAgent`, `fingerprint` and `label`. Add keys of your own to the type:

```ts
declare module "@aooth/auth" {
  interface CredentialMetadata {
    country?: string;
  }
}
```

A database keeps metadata only in a [column that you add](./store-database#metadata-column-options-and-the-fail-closed-rule), and a new key must be in that column too. In a JWT the metadata is readable, the IP address included.

## Tokens at rest {#tokens-at-rest-tokens-hashatrest}

`tokens: { hashAtRest: true }` keeps only a hash of each token in the store. Without it, a copy of your database holds tokens that work. An app that already has sessions switches in two steps: [Protect Stored Tokens](./store-security).

## Tests

Give `AuthCredential` and the store the same `clock`, and move the time instead of waiting:

```ts
let now = Date.UTC(2030, 0, 1);
const clock = { now: () => now };
const auth = new AuthCredential({ store: new CredentialStoreMemory({ clock }), clock });

const { accessToken } = await auth.issue("ana-id");
now += 60 * 60_000; // an hour later
await auth.validate(accessToken); // null
```

## Next steps

- [Refresh Tokens](./refresh)
- [Use It Without Moost](./plain-node): the same as a server with cookies
- [Choose a Store](./stores)
- [All options](/api/auth#authcredential-tpayload-extends-object-object)
