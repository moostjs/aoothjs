---
description: Allow a user only so many devices at once - refuse the next sign-in, end the oldest, or let the user choose.
---

# Limit Sessions per User

`maxConcurrent` is the number of sessions that a user may have at once:

```ts
import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";

const auth = new AuthCredential({
  store: new CredentialStoreMemory(),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  maxConcurrent: 3,
  onLimit: "evict-oldest",
});
```

| `onLimit`            | At the fourth sign-in                                                               | What counts                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `"reject"` (default) | `issue()` throws `MAX_CONCURRENT_REACHED` with `details: { userId, limit, active }` | Sessions with a valid access token. One that can only still refresh does not count, so a lost phone locks nobody out |
| `"evict-oldest"`     | the session that signed in first ends, and the new one starts                       | Every session that can still be used, also by its refresh token                                                      |

- With `"reject"` a session that did not count can come back by a refresh. The user then has more than three.
- Only sign-ins count. [Personal access tokens](./api-tokens) and the tokens of other apps take no place and are never ended by the limit.
- Two sign-ins at the same moment can both pass. The next sign-in counts them all. Do not use the limit where the number must be exact, such as for paid seats.
- JWT and encrypted tokens cannot be counted: there the option does nothing, and no error tells you.

In a Moost app the sign-in flow has [a limit of its own](/moost/login), which asks the user in a form. Set only that one.

## Let the user choose

Refuse, and send the list of sessions. The client asks which one to end, and signs in again with the password and the choice:

```ts
import { AuthError } from "@aooth/auth";
import { auth, users } from "./auth.ts";

export async function signIn(name: string, password: string, endSession?: string) {
  const { user, mfaRequired } = await users.login(name, password);
  if (mfaRequired) throw new Error("Ask for the second factor first");
  if (endSession) await auth.revokeSession(user.id, endSession);
  try {
    return { status: 200, tokens: await auth.issue(user.id) };
  } catch (error) {
    if (!(error instanceof AuthError) || error.type !== "MAX_CONCURRENT_REACHED") throw error;
    return { status: 409, sessions: await auth.listSessions(user.id) };
  }
}
```

The list goes only to somebody who has just proved who they are, and `revokeSession()` with `user.id` cannot end the session of another user.

## Next steps

- [List and End Sessions](./sessions): the fields of the list
- [Errors](./errors)
