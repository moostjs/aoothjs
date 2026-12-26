import { AuthError } from "@aooth/auth";
import { UserAuthError, type UserCredentials, type UserService } from "@aooth/user";

/**
 * Refuse (`AuthError("INVALID_TOKEN")`) to mint tokens — a refresh, an
 * authorization code — for an account that is gone or inactive, so the sessions
 * of a deactivated user end with their current access token. A LOCKED account
 * passes: failed sign-ins lock it, and anyone can cause those. With
 * `newSession` (an authorization code opens one) a lock set by hand
 * (`lockAccount()`) refuses while it holds, as at a sign-in. Without a
 * `UserService` there is no account to check.
 */
export async function assertAccountActive(
  users: UserService | undefined,
  userId: string,
  opts?: { newSession?: boolean },
): Promise<void> {
  if (!users) return;
  const user = await findUser(users, userId);
  const allowed = opts?.newSession ? mayOpenSession(users, user) : user?.account.active;
  if (!allowed) throw new AuthError("INVALID_TOKEN");
}

/** The user as stored now, `undefined` when it is gone. */
export async function findUser(
  users: UserService,
  userId: string,
): Promise<UserCredentials | undefined> {
  try {
    return await users.getUser(userId);
  } catch (err) {
    if (err instanceof UserAuthError && err.type === "NOT_FOUND") return undefined;
    throw err;
  }
}

/** An active account that nobody has locked by hand. */
export function mayOpenSession(
  users: UserService,
  user: UserCredentials | undefined,
): user is UserCredentials {
  if (!user?.account.active) return false;
  const lock = users.getLockStatus(user.account);
  return !lock.locked || lock.expired || lock.byAttempts;
}
