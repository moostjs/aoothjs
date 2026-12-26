import { createHash, randomBytes } from "node:crypto";

/** How many recovery codes a list has. */
const RECOVERY_CODE_COUNT = 10;

/** 32 characters: no `I`, `L`, `O` (read as `1`, `1`, `0` when typed) and no `U`. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new list of recovery codes: `7K2M-QX4T-9B0R-HZ5E`, 80 random bits each. */
export function generateRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    Array.from(randomBytes(16), (byte) => ALPHABET[byte & 31])
      .join("")
      .replace(/.{4}(?=.)/g, "$&-"),
  );
}

/**
 * What the column `recoveryCodes` holds of a code. A plain SHA-256: 80 random
 * bits cannot be tried out, a slow hash would add nothing. The user id is part
 * of it, so that one guess is not checked against all accounts at once.
 *
 * Case, spaces and dashes do not count, nor does a letter that looks like a
 * digit (`O`, `I`, `L`).
 */
export function hashRecoveryCode(userId: string, code: unknown): string {
  const typed = typeof code === "string" ? code.toUpperCase() : "";
  const plain = typed
    .replace(/[^0-9A-Z]/g, "")
    .replaceAll("O", "0")
    .replace(/[IL]/g, "1");
  return createHash("sha256").update(`${userId}:${plain}`).digest("base64url");
}
