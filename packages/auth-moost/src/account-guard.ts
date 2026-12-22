import { AuthError } from "@aooth/auth";
import { UserAuthError, type UserCredentials, type UserService } from "@aooth/user";

/**
 * Refuse (`AuthError("INVALID_TOKEN")`) to mint tokens — a refresh, an
 * authorization code — for an account that is gone or inactive, so the sessions
 * of a deactivated user end with their current access token. A LOCKED account
 * passes: failed sign-ins lock it, and anyone can cause those. Without a
 * `UserService` there is no account to check.
 */
export async function assertAccountActive(
  users: UserService | undefined,
  userId: string,
): Promise<void> {
  if (!users) return;
  let user: UserCredentials | undefined;
  try {
    user = await users.getUser(userId);
  } catch (err) {
    if (!(err instanceof UserAuthError && err.type === "NOT_FOUND")) throw err;
  }
  if (!user?.account.active) throw new AuthError("INVALID_TOKEN");
}
