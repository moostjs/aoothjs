import { AuthorizeError } from "./authz-errors";
import {
  type AuthenticateClientArgs,
  type ClientRedirectPolicy,
  type ResolvedClient,
} from "./client-policy";
import { verifyClientSecret } from "./client-secret";
import { type DynamicClient, type DynamicClientStore } from "./dynamic-client-store";
import { resolveSelfDescribedClient, type SelfDescribedClientGrant } from "./self-described-client";
import type { TokenPolicy } from "./token-policy";
import { type Clock, defaultClock } from "../utils/clock";

export interface DynamicClientPolicyOptions {
  store: DynamicClientStore;
  /**
   * What a dynamic-client grant mints. Default: a `dynamic-session` access
   * token with a 30-day TTL. Override to re-label or scope connector tokens
   * (e.g. `{ kind: "mcp-session", ttl: 30 * 24 * 60 * 60_000 }`). Its `refresh`
   * counts only for a client registered with the grant type `refresh_token`
   * (one that names no grant types is).
   */
  tokenPolicy?: TokenPolicy;
  /**
   * Server-side scope allow-list: the granted scope is
   * `requested ∩ allowedScopes`, whatever the client has registered: it may ask
   * its user for one more scope later. Omit to fall back to `requested ∩
   * registration scope`. NEVER treat the registration's self-declared `scope`
   * as the allow-set by itself — it is attacker-supplied and also feeds the
   * consent copy.
   *
   * The library does not enforce the granted scope: whatever it says, the token
   * has the full authority of the user, until the app checks
   * `useAuth().getAuthContext()?.scope` on its routes.
   */
  allowedScopes?: string[];
  /**
   * Refuse a client that does not name the server it wants a token for
   * (`resource`, RFC 8707). Default `true`: a foreign server that names this app
   * as its sign-in, and hides its own address, would else get a token that works
   * here. `false` lets in connectors that never send it.
   */
  requireResource?: boolean;
  /** Injectable clock for deterministic `lastUsedAt` stamps. Defaults to wall-clock. */
  clock?: Clock;
}

/**
 * Policy for RFC 7591 dynamically-registered clients (OAUTH.md R2) on the
 * `ClientRedirectPolicy` seam. `resolveClient` authorizes the client +
 * `redirect_uri` against ITS registered allowlist and resolves the granted
 * scope + token policy; `authenticateClient` re-checks existence at `/token`
 * (a registration garbage-collected mid-flight fails closed) and, for a
 * `client_secret_post` registration, validates the presented secret against
 * the stored digest (public `"none"` clients: PKCE is the binding). Dynamic
 * clients receive an access token only — NO `id_token` in v1 (OAUTH.md R6).
 *
 * INVARIANT: the returned {@link ResolvedClient} always carries `clientId`, so
 * the minted code records it and the token endpoint's symmetric client binding
 * applies — a dynamic code redeemed without (or with another) `client_id` is
 * rejected exactly like a Tier-2 code.
 */
export class DynamicClientPolicy implements ClientRedirectPolicy {
  private readonly store: DynamicClientStore;
  private readonly grant: SelfDescribedClientGrant;
  private readonly clock: Clock;

  constructor(opts: DynamicClientPolicyOptions) {
    this.store = opts.store;
    this.grant = opts;
    this.clock = opts.clock ?? defaultClock;
  }

  async resolveClient(args: {
    clientId?: string;
    redirectUri: string;
    scope?: string;
  }): Promise<ResolvedClient> {
    const client = await this.requireClient(args.clientId);
    return resolveSelfDescribedClient(client, args, this.grant);
  }

  /**
   * `/token`-side check: the client must still exist (fail closed when the
   * registration was deleted/GC'd between authorize and redemption). A client
   * registered with `token_endpoint_auth_method: "client_secret_post"` must
   * additionally present its minted `client_secret` (constant-time check
   * against the stored digest). For a public (`"none"`) client no secret is
   * checked — PKCE is the binding; a spurious `client_secret` is ignored.
   */
  async authenticateClient(args: AuthenticateClientArgs): Promise<void> {
    const client = await this.requireClient(args.clientId);
    if (
      client.tokenEndpointAuthMethod === "client_secret_post" &&
      (client.clientSecretHash === undefined ||
        args.clientSecret === undefined ||
        !verifyClientSecret(args.clientSecret, client.clientSecretHash))
    ) {
      throw new AuthorizeError("invalid_client", "client authentication failed");
    }
    if (args.codeRedeemed) await this.markUsed(client.clientId);
  }

  /**
   * Marks the registration as used (exempt from never-used GC). Not before a
   * code is redeemed: anybody can open `/auth/authorize`. Best effort: a failed
   * write must not fail the token request.
   */
  private async markUsed(clientId: string): Promise<void> {
    try {
      await this.store.touch(clientId, this.clock.now());
    } catch {
      /* best-effort */
    }
  }

  /** Known-ness probe for `CompositeClientPolicy` dispatch. */
  async hasClient(clientId: string): Promise<boolean> {
    return (await this.store.get(clientId)) !== null;
  }

  private async requireClient(clientId: string | undefined): Promise<DynamicClient> {
    const client = clientId ? await this.store.get(clientId) : null;
    if (!client) throw new AuthorizeError("invalid_client", "unknown client");
    return client;
  }
}
