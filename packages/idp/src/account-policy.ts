import { domainToASCII } from "node:url";
import { OAuthError } from "./errors";
import type { NormalizedProfile, ProviderAccountPolicy } from "./types";

/** The one written form of a domain (lower case, punycode), or `undefined` when it is none. */
export function normalizeDomain(domain: string): string | undefined {
  // Checked first: `domainToASCII` decodes `%6D` and cuts at `/` and `#`.
  if (!/^[\p{L}\p{M}\p{N}-]+(\.[\p{L}\p{M}\p{N}-]+)*$/u.test(domain)) return undefined;
  return domainToASCII(domain) || undefined;
}

/**
 * The domain of a plain address, or `undefined`. A quoted name, a list or a
 * second `@` is refused: what is read here as `@acme.example` could be
 * delivered to somebody else.
 */
function domainOfAddress(email: string): string | undefined {
  const domain = /^[^\s\p{C}@"(),:;<>[\]\\]+@([^@]+)$/u.exec(email)?.[1];
  return domain === undefined ? undefined : normalizeDomain(domain);
}

/** `emailDomains` in their one written form. Anything but a list of domains is an error. */
export function normalizeDomains(emailDomains: unknown): string[] {
  if (!Array.isArray(emailDomains) || emailDomains.length === 0) {
    throw new OAuthError(
      "INVALID_CONFIG",
      "'emailDomains' is no list of domains: name one, or leave the key out",
    );
  }
  return emailDomains.map((domain: unknown) => {
    const normalized = typeof domain === "string" ? normalizeDomain(domain) : undefined;
    if (normalized) return normalized;
    throw new OAuthError(
      "INVALID_CONFIG",
      `'${String(domain)}' in 'emailDomains' is no domain: write it like 'acme.example'`,
    );
  });
}

/** The settings in a provider's options, checked; `undefined` when there are none. */
export function readAccountPolicy(opts: ProviderAccountPolicy): ProviderAccountPolicy | undefined {
  const { allowSignup, emailMatch } = opts;
  // The key counts, not the value: a list from an environment variable that is
  // not set must not mean "every domain".
  const limited = "emailDomains" in opts;
  if (!limited && allowSignup === undefined && !emailMatch) return undefined;
  return {
    ...(allowSignup !== undefined && { allowSignup }),
    ...(emailMatch && { emailMatch }),
    ...(limited && { emailDomains: normalizeDomains(opts.emailDomains) }),
  };
}

/**
 * Put the settings of its provider on a profile, and decide `emailVerified` by
 * them: with `emailDomains` it is `true` only for an address inside, unless the
 * provider itself says otherwise. The settings travel with the profile, so
 * they hold wherever it goes.
 */
export function applyAccountPolicy(
  profile: NormalizedProfile,
  accountPolicy: ProviderAccountPolicy | undefined,
): NormalizedProfile {
  if (!accountPolicy) return profile;
  const { emailDomains } = accountPolicy;
  if (!emailDomains) return { ...profile, accountPolicy };
  const domain = profile.email === undefined ? undefined : domainOfAddress(profile.email);
  const inside = domain !== undefined && emailDomains.includes(domain);
  return { ...profile, accountPolicy, emailVerified: inside && profile.emailVerified !== false };
}
