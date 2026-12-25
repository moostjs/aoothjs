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

/**
 * The settings in a provider's options, checked, with `emailDomains` in their
 * one written form; `undefined` when there are none.
 */
export function readAccountPolicy(opts: ProviderAccountPolicy): ProviderAccountPolicy | undefined {
  const { emailDomains, allowSignup, emailMatch } = opts;
  if (!emailDomains && allowSignup === undefined && !emailMatch) return undefined;
  if (emailDomains?.length === 0) {
    throw new OAuthError(
      "INVALID_CONFIG",
      "'emailDomains' is empty: name a domain or leave it out",
    );
  }
  return {
    ...(allowSignup !== undefined && { allowSignup }),
    ...(emailMatch && { emailMatch }),
    ...(emailDomains && {
      emailDomains: emailDomains.map((domain) => {
        const normalized = normalizeDomain(domain);
        if (normalized) return normalized;
        throw new OAuthError(
          "INVALID_CONFIG",
          `'${domain}' in 'emailDomains' is no domain: write it like 'acme.example'`,
        );
      }),
    }),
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
