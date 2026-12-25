---
description: Let users change their password, ask for it again before something important, reset it as an administrator, and end the sessions that were opened with the old one.
---

# Change and Confirm a Password

There are three calls. All of them take the `id` of the user.

| Method                         | Asks for the old password | For                                                        |
| ------------------------------ | ------------------------- | ---------------------------------------------------------- |
| `changePassword(id, old, new)` | yes                       | the user, on the settings page                             |
| `setPassword(id, new)`         | no                        | an administrator, or after a [reset](/auth/password-reset) |
| `reauthenticate(id, password)` | it is the check           | before something important                                 |

In a Moost app, the flow [Change Password](/moost/change-password) does the first one completely.

## Let users change their own

```ts
// src/change-password.ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";
import { UserAuthError } from "@aooth/user";
import { users } from "./users.ts";

export const auth = new AuthCredential({ store: new CredentialStoreMemory() });

/** `id` comes from the session, never from the request body. */
export async function changePassword(id: string, old: string, next: string, repeated: string) {
  try {
    await users.changePassword(id, old, next, repeated);
  } catch (error) {
    if (error instanceof UserAuthError) return { error: error.message, type: error.type };
    throw error;
  }
  await auth.revokeAllForUser(id); // every device has to sign in again
  return { tokens: await auth.issue(id) }; // except this one
}
```

::: danger The old sessions go on
Whoever knew the old password may be signed in. `UserService` does not know about sessions, so end them with `revokeAllForUser()`, and only then make the new one. With [JWT and encrypted tokens](/auth/tokens#revocation) this does not reach every device.
:::

A refused change writes nothing. The checks come in this order:

| Error                             | When                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PASSWORDS_MISMATCH`              | the fourth argument is there and differs from the third                                                                                          |
| `NOT_FOUND`, `INACTIVE`, `LOCKED` | there is no such account, or it may not sign in                                                                                                  |
| `INVALID_CREDENTIALS`             | the old password is wrong. This [counts as a wrong try](./lockout). It also comes when the password was changed by somebody else in the meantime |
| `POLICY_VIOLATION`                | a [rule](./policy) refuses the new one, or it is empty or no text                                                                                |
| `PASSWORD_IN_HISTORY`             | it is the current one, or [one of the last](./password#history)                                                                                  |

Both methods return the time of the change, and drop all [trusted devices](./trusted-devices). The next sign-in asks for the second factor again.

## Ask for the password again {#confirm}

A session can be stolen, or a computer left open. Before you delete an account or change its address, let the user type the password:

```ts
import { auth } from "./change-password.ts";
import { users } from "./users.ts";

export async function deleteMyAccount(id: string, password: string) {
  await users.reauthenticate(id, password); // throws when it is wrong
  await users.deleteUser(id);
  await auth.revokeAllForUser(id); // or the session goes on without the account
}
```

It returns the user. A wrong password counts together with those of the sign-in, so nobody can go on guessing here. If a stranger has locked the account at the sign-in, the owner has to wait here too.

## Reset it as an administrator {#admin}

`setPassword()` checks the rules and the history, but not who is calling. In a Moost app, protect the route with a [permission](/moost/arbac-authorize):

```ts
// src/admin-users.ts
import { AuthCredential } from "@aooth/auth";
import { userAuthErrorInterceptor } from "@aooth/auth-moost";
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { UserService } from "@aooth/user";
import { Body, HttpError, Post } from "@moostjs/event-http";
import { Controller, Intercept, Param } from "moost";

@Controller("admin/users")
@ArbacResource("admin.users")
@Intercept(userAuthErrorInterceptor)
export class AdminUsers {
  constructor(
    private readonly users: UserService,
    private readonly auth: AuthCredential,
  ) {}

  @Post(":id/password")
  @ArbacAction("setPassword")
  async setPassword(@Param("id") id: string, @Body() body: { password?: unknown }) {
    if (typeof body.password !== "string") throw new HttpError(400, "A password is missing");
    await this.users.setPassword(id, body.password);
    await this.auth.revokeAllForUser(id);
    return { ok: true };
  }
}
```

- Only roles with `.allow("admin.users", "setPassword")` get in. With the auth guard alone, every signed-in user could take over every account.
- Whoever may call it can also take over the account of another administrator. If that is too much, check the roles of the target.
- [`userAuthErrorInterceptor`](./errors#http-mapping) turns a refused password into a `422`, and an unknown id into a `404`.
- A reset does not lift a [lock](./lockout). Call `unlockAccount(id)` if it should.

Better than a password that the administrator knows is a [link](/moost/recovery) that the user opens.

## Do not overwrite a newer password {#expected}

Between your check and `setPassword()` the user can have set another password. Pass the time of the one that you have seen as third argument:

```ts
const { password } = await users.getUser(id);
// … later
await users.setPassword(id, next, password.lastChanged);
```

If it has changed since then, this throws `INVALID_CREDENTIALS` and writes nothing. [Password Reset](/auth/password-reset) uses it to make a link work once.

## Next steps

- [Password Rules](./policy)
- [Lock Accounts](./lockout)
