import type { AuthenticateClientArgs, ClientRedirectPolicy, ResolvedClient } from "./client-policy";

export interface CompositeClientPolicyOptions {
  /** Used when the request carries NO `client_id` (Tier-1 public/loopback CLI). */
  loopback: ClientRedirectPolicy;
  /** Used when the request carries a `client_id` it recognizes (Tier-2 registered service). */
  registered?: ClientRedirectPolicy;
  /**
   * Used when the request carries a `client_id` the `registered` policy does
   * NOT recognize (RFC 7591 dynamically-registered connector clients). When
   * both `registered` and `dynamic` are set, `registered` MUST implement
   * `hasClient` — it is the dispatch probe.
   */
  dynamic?: ClientRedirectPolicy;
  /**
   * Used when the `client_id` is the address of a document that this policy
   * accepts (`DocumentClientPolicy`), and `registered` does not know it. MUST
   * implement `hasClient`, and so must `registered` beside it.
   */
  document?: ClientRedirectPolicy;
}

/**
 * Runs the tiers side by side, dispatching on the **presence and ownership of
 * `client_id`** (AUTH-SERVER.md §10, OAUTH.md R2): a request without a
 * `client_id` is a loopback CLI; one with a `client_id` belongs to the static
 * registry when it knows the id (`hasClient`), then to the document policy when
 * the id is an address it accepts, else to the dynamic policy. The
 * split is the safety boundary — each sub-policy still enforces ITS OWN
 * redirect allowlist (so a registered client cannot smuggle a loopback
 * redirect and a no-`client_id` request cannot claim to be registered), and
 * static-first dispatch means a dynamic registration can never shadow a static
 * client id. `authenticateClient` routes through the SAME picker: a dynamic
 * `client_id` must be authenticated by the dynamic policy (existence check,
 * PKCE binds), never rejected by the static registry that doesn't know it.
 */
export class CompositeClientPolicy implements ClientRedirectPolicy {
  private readonly loopback: ClientRedirectPolicy;
  private readonly registered?: ClientRedirectPolicy;
  private readonly dynamic?: ClientRedirectPolicy;
  private readonly document?: ClientRedirectPolicy;

  constructor(opts: CompositeClientPolicyOptions) {
    const { registered, document, dynamic } = opts;
    if (!registered && !document && !dynamic) {
      throw new Error(
        "CompositeClientPolicy requires at least one of `registered` / `document` / `dynamic` — with only loopback there is nothing to compose",
      );
    }
    // Fail loud at construction, never per-request: with several slots present
    // the dispatch depends on the known-ness probe of all but the last.
    if (registered && (document || dynamic) && typeof registered.hasClient !== "function") {
      throw new Error(
        "CompositeClientPolicy: `registered` must implement hasClient() when composed with `document` or `dynamic`",
      );
    }
    if (document && typeof document.hasClient !== "function") {
      throw new Error("CompositeClientPolicy: `document` must implement hasClient()");
    }
    this.loopback = opts.loopback;
    this.registered = registered;
    this.document = document;
    this.dynamic = dynamic;
  }

  get clientIdMetadataDocuments(): boolean {
    return this.document?.clientIdMetadataDocuments === true;
  }

  resolveClient(args: {
    clientId?: string;
    redirectUri: string;
    scope?: string;
  }): ResolvedClient | Promise<ResolvedClient> {
    if (!args.clientId) return this.loopback.resolveClient(args);
    const picked = this.pickForClientId(args.clientId);
    return picked instanceof Promise
      ? picked.then((p) => p.resolveClient(args))
      : picked.resolveClient(args);
  }

  authenticateClient(args: AuthenticateClientArgs): void | Promise<void> {
    // Only identified clients authenticate at /token; a loopback client is
    // public (PKCE is its binding), so there is nothing to authenticate.
    if (!args.clientId) return;
    const picked = this.pickForClientId(args.clientId);
    return picked instanceof Promise
      ? picked.then((p) => p.authenticateClient?.(args))
      : picked.authenticateClient?.(args);
  }

  /**
   * Ownership dispatch for a presented `client_id`: the first policy that knows
   * it, and the last one there is for an id that nobody knows (it refuses).
   * Sync when the probes are (all but the dynamic policy's, which is never
   * asked), preserving the callers' sync fast path.
   */
  private pickForClientId(clientId: string): ClientRedirectPolicy | Promise<ClientRedirectPolicy> {
    const policies = [this.registered, this.document, this.dynamic].filter((p) => p !== undefined);
    const pickFrom = (at: number): ClientRedirectPolicy | Promise<ClientRedirectPolicy> => {
      const policy = policies[at];
      if (at === policies.length - 1) return policy;
      const known = policy.hasClient!(clientId);
      if (known instanceof Promise) return known.then((k) => (k ? policy : pickFrom(at + 1)));
      return known ? policy : pickFrom(at + 1);
    };
    return pickFrom(0);
  }
}
