---
description: Give scripts and command line tools their own tokens - with a kind, a lifetime, a list for the user, and an end for each one.
---

# Personal Access Tokens and CLI Sessions

A script or a command line tool cannot fill in your sign-in form. Give it a token of its own, which the user can see in a list and end without signing out anywhere else.

```ts
import { randomBytes } from "node:crypto";
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

const DAY = 24 * 60 * 60_000;

const auth = new AuthCredential({
  store: new CredentialStoreMemory(),
  refresh: { ttl: 30 * DAY },
  tokens: {
    hashAtRest: true,
    generate: () => `shop_${randomBytes(32).toString("base64url")}`,
  },
});

// Ana, signed in, asks for a token for her export script
const { accessToken } = await auth.issue("ana-id", {
  kind: "pat",
  ttl: 90 * DAY,
  refresh: false, // a script cannot replace its token
  metadata: { label: "Export script" },
});
```

- Show the token once. With `hashAtRest` you cannot show it again.
- `kind` is a name of your own. It says what the token is, stays over every refresh, and keeps it out of the list of sessions.
- `ttl` is the lifetime of this one access token. Or pass the moment, `expiresAt`; not both.
- `generate` is optional. The prefix lets secret scanners find a token that somebody has committed. It counts for all tokens of this `AuthCredential`. Return at least 128 random bits.
- On a database store the kind needs the [metadata column](./store-database#metadata-column-options-and-the-fail-closed-rule). Without it `issue()` throws `INVALID_CONFIG`.

::: danger The token can do everything that Ana can do
The kind limits nothing by itself. Before an action that only the person may do, such as changing the password or making another token, check it:

```ts
if (session.kind !== "session") throw new Error("Sign in to do this");
```

To give a token fewer rights than its user, see [Tokens with Fewer Rights](/arbac/attenuation). A route or a tool that [asks for a scope](/moost/authz-connector-access#scope) refuses it, unless you give it one: `metadata: { scope: "orders:read" }`.
:::

## Kinds of tokens

| Kind                             | Where it comes from                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------ |
| `"session"`                      | A sign-in: `issue()` without a kind                                                        |
| a text of yours, such as `"pat"` | `issue()` with a kind                                                                      |
| `"cli-session"`                  | [Sign In from a CLI](/moost/authz-cli), 30 days by default                                 |
| `"dynamic-session"`              | [MCP connectors](/moost/authz-connectors), 30 days by default                              |
| `"oauth-client"`                 | Another app that [signs in with yours](/moost/authorization-server), when you name no kind |

What they may do on the routes and flows of `@aooth/auth-moost`:

|                                                                                                     | `"session"` | every other kind             |
| --------------------------------------------------------------------------------------------------- | ----------- | ---------------------------- |
| Change the password, manage the second factor, connect and disconnect provider accounts             | yes         | `403 AOOTH_SESSION_REQUIRED` |
| See the status, list and **end the sessions of the user**, and all your own routes behind the guard | yes         | yes                          |

## List and end them

```ts
const tokens = await auth.listSessions("ana-id", { kind: "pat" });
// [{ sessionId, createdAt, expiresAt, kind: "pat", metadata: { label: "Export script" }, … }]

await auth.revokeSession("ana-id", tokens[0].sessionId);
```

`kind` takes one name, a list, or `"*"` for all. Without it you get only the sign-ins.

::: warning "Sign out everywhere else" ends these tokens too
`revokeOtherSessions()` and `revokeAllForUser()` end tokens of every kind, also those that `listSessions()` does not show without `kind`. After a stolen password this is right. For an ordinary "sign out my other devices" it breaks the scripts of the user. End only the sign-ins then:

```ts
for (const session of await auth.listSessions(userId)) {
  if (session.sessionId !== current) await auth.revokeSession(userId, session.sessionId);
}
```

:::

JWT and encrypted tokens cannot be listed, and ended only by somebody who has the token. Use a database or Redis for long-lived tokens.

## A command line tool that stays signed in {#per-mint-refresh-control-issueoptions-refresh}

`refresh` sets the refresh token of this one sign-in. The access token stays short, and the session ends after 90 days:

```ts
const cli = await auth.issue("ana-id", {
  kind: "cli-session",
  ttl: 60 * 60_000,
  refresh: { ttl: 90 * DAY },
});
```

| `refresh`          | Effect                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| left out           | as the options of the `AuthCredential` say                                                                |
| `false`            | no refresh token                                                                                          |
| `{ ttl, graceMs }` | a refresh token with this lifetime, also when the `AuthCredential` has no `refresh`. `ttl` is needed then |

- The end is fixed at the sign-in: a refresh never moves it, also when other sessions slide.
- After each refresh the access token gets the same `ttl` again.
- `graceMs` is how long [an old refresh token gets the same pair again](./refresh#the-grace-window-and-concurrency).
- On a database store these values need the metadata column too.

To sign in from a terminal over the browser, see [Sign In from a CLI](/moost/authz-cli).

## Next steps

- [List and End Sessions](./sessions)
- [Tokens with Fewer Rights](/arbac/attenuation)
- [Protect Stored Tokens](./store-security)
