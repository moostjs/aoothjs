import { UserAuthError } from "../errors";
import type { PasskeyInvalidReason } from "./types";

/**
 * The error of a refused passkey answer. All refusals share one type, code and
 * text; `details.reason` says why, for the log of the server.
 */
export function passkeyInvalid(reason: PasskeyInvalidReason): UserAuthError {
  return new UserAuthError("PASSKEY_INVALID", undefined, { reason });
}
