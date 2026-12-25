import type { PasskeyConfig } from "./types";

/**
 * Check `UserServiceConfig.passkeys`: a value that could never match what a
 * browser sends is an error at the start, not a refused passkey later.
 */
export function checkPasskeyConfig(config: PasskeyConfig): PasskeyConfig {
  const { rpId, rpName, origins } = config;
  // A URL also takes these: an empty label, `*`, a port, and an IP address.
  const other = /^\.|\.\.|\.$|[*:]|(^|\.)\d+$/;
  if (!rpId || originOf(`https://${rpId}`) !== `https://${rpId}` || other.test(rpId)) {
    throw new Error(
      `UserService: passkeys.rpId must be a domain such as "shop.example", not "${rpId}"`,
    );
  }
  if (!rpName) throw new Error("UserService: passkeys.rpName is required");
  if (!origins?.length) throw new Error("UserService: passkeys.origins is required");
  for (const origin of origins) {
    const web = /^https?:/i.test(origin);
    if (!origin.includes(":") || /[*\s]/.test(origin) || (web && originOf(origin) !== origin)) {
      throw new Error(
        `UserService: passkeys.origins must be exact origins such as "https://shop.example", not "${origin}"`,
      );
    }
  }
  return config;
}

/** The origin of `url` as browsers write it. */
function originOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).origin : undefined;
}
