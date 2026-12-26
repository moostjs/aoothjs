import { AuthorizeError } from "./authz-errors";
import { isLoopbackRedirectUri, type ResolvedClient } from "./client-policy";
import type { DynamicClient } from "./dynamic-client-store";
import type { TokenPolicy } from "./token-policy";

/** A client as it describes itself, in a registration or in a document of its own. */
export type SelfDescribedClient = Pick<
  DynamicClient,
  "clientId" | "clientName" | "redirectUris" | "grantTypes" | "scope"
>;

/** What such a client may get: the server's word, never the client's. */
export interface SelfDescribedClientGrant {
  tokenPolicy?: TokenPolicy;
  allowedScopes?: string[];
  requireResource?: boolean;
}

const DEFAULT_TOKEN_POLICY: TokenPolicy = {
  kind: "dynamic-session",
  ttl: 30 * 24 * 60 * 60_000, // 30 days
};

/**
 * `resolveClient` for a client that describes itself: only to an address that
 * it has named, with the scopes and the token policy of the server, an access
 * token only.
 */
export function resolveSelfDescribedClient(
  client: SelfDescribedClient,
  args: { redirectUri: string; scope?: string },
  grant: SelfDescribedClientGrant,
): ResolvedClient {
  if (!redirectAllowed(client, args.redirectUri)) {
    throw new AuthorizeError("invalid_redirect", "redirect_uri is not registered for this client");
  }
  const scope = grantScope(client, args.scope, grant.allowedScopes);
  const tokenPolicy = structuredClone(grant.tokenPolicy ?? DEFAULT_TOKEN_POLICY);
  if (!client.grantTypes.includes("refresh_token")) delete tokenPolicy.refresh;
  return {
    clientId: client.clientId,
    redirectUri: args.redirectUri,
    accessToken: true,
    tokenPolicy,
    requireResource: grant.requireResource ?? true,
    ...(client.clientName !== undefined && { clientName: client.clientName }),
    ...(scope !== undefined && { scope }),
  };
}

function grantScope(
  client: SelfDescribedClient,
  requested: string | undefined,
  allowed: string[] | undefined,
): string | undefined {
  if (!requested) return undefined;
  // The registered scopes are the client's own claim: they count only where the
  // server has no list. Else a client could never ask its user for one more.
  const limit = allowed ?? client.scope?.split(/\s+/u);
  const granted = requested
    .split(/\s+/u)
    .filter((s) => s !== "" && (limit === undefined || limit.includes(s)));
  return granted.length > 0 ? granted.join(" ") : undefined;
}

/**
 * Exact match against the registered allowlist, with ONE relaxation: for a
 * loopback redirect the PORT is ignored (RFC 8252 §7.3 — native/CLI clients
 * bind an ephemeral port per run, so the AS MUST allow a variable port).
 * Scheme, host, path and query still must match a registered loopback entry
 * exactly; `https` entries never get the relaxation.
 */
function redirectAllowed(client: SelfDescribedClient, uri: string): boolean {
  if (client.redirectUris.includes(uri)) return true;
  if (!isLoopbackRedirectUri(uri)) return false;
  let presented: URL;
  try {
    presented = new URL(uri);
  } catch {
    return false;
  }
  if (uri.includes("#")) return false;
  return client.redirectUris.some((registered) => {
    if (!isLoopbackRedirectUri(registered)) return false;
    const reg = new URL(registered);
    return (
      reg.protocol === presented.protocol &&
      reg.hostname === presented.hostname &&
      reg.pathname === presented.pathname &&
      reg.search === presented.search
    );
  });
}
