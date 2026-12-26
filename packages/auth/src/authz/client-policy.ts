import { AuthorizeError } from "./authz-errors";
import type { TokenPolicy } from "./token-policy";

/**
 * The client + redirect resolved at `GET /auth/authorize` — what the grant is
 * allowed to deliver and where.
 */
export interface ResolvedClient {
  /** Registered client id (Tier 2), absent for a public/loopback client. */
  clientId?: string;
  /**
   * Display name for the consent prompt. For a dynamically-registered client
   * this is the (sanitized) DCR `client_name` — UNTRUSTED text supplied by the
   * registrant: render it as a text node, never as markup/links, and show the
   * validated redirect host next to it as the trustworthy identity.
   */
  clientName?: string;
  /** The validated `redirect_uri` the code will be delivered to. */
  redirectUri: string;
  /** What the grant mints (fixed here, recorded on the pending authorization). */
  tokenPolicy: TokenPolicy;
  /**
   * Tier 2 (OIDC): mint an `id_token` with `aud` = {@link audience}. Omitted ⇒
   * no `id_token` (Tier-1 loopback).
   */
  idToken?: boolean;
  /**
   * Mint an access token. **Omitted ⇒ minted** (preserves Tier-1 loopback,
   * where the CLI gets an access token); set `false` for a pure-OIDC sign-in
   * client that should receive identity only.
   */
  accessToken?: boolean;
  /** The `id_token` `aud` (the registered `client_id`). */
  audience?: string;
  /**
   * Granted scope (space-joined) — `requested ∩ allowed`; drives the `id_token`
   * profile claims, and is readable as `AuthContext.scope` of the access token.
   * The library does not enforce it on the app's routes.
   */
  scope?: string;
  /**
   * This client must name the server that it wants a token for (`resource`, RFC
   * 8707), else `/auth/authorize` refuses it with `invalid_target`. Set by the
   * policies for clients that describe themselves.
   */
  requireResource?: boolean;
}

/** What the token endpoint gives {@link ClientRedirectPolicy.authenticateClient}. */
export interface AuthenticateClientArgs {
  clientId?: string;
  clientSecret?: string;
  /** A code of this client is being redeemed. */
  codeRedeemed?: true;
}

/**
 * The pluggable trust boundary of the authorization server (AUTH-SERVER.md §4.5):
 * decide whether a client + `redirect_uri` may start a grant and what it may
 * receive. The flow is otherwise identical across tiers — only this policy
 * varies. Tier 1 ships {@link LoopbackClientPolicy}; a `RegisteredClientPolicy`
 * (static client registry, exact/prefix redirect allowlist, `id_token`) is the
 * Tier-2 addition.
 */
export interface ClientRedirectPolicy {
  /**
   * Authorize the client + `redirect_uri` and resolve the token policy; THROW
   * an {@link AuthorizeError} on a miss (`invalid_redirect` / `invalid_client`).
   * This is THE open-redirect / token-theft gate — never reflect an unvalidated
   * `redirect_uri`.
   */
  resolveClient(args: {
    clientId?: string;
    redirectUri: string;
    scope?: string;
  }): ResolvedClient | Promise<ResolvedClient>;
  /**
   * Tier 2: authenticate the client at `POST /auth/token` — verify the
   * `client_secret` of a confidential client (PKCE is the binding for a public
   * one). THROW an {@link AuthorizeError} (`invalid_client`) on failure. Optional:
   * a public-only policy (loopback) omits it.
   *
   * `codeRedeemed` is set when a code of the client is redeemed, not for a
   * refresh: a user signed in and agreed, which nobody can cause alone. A policy
   * that wraps another one passes all arguments on.
   */
  authenticateClient?(args: AuthenticateClientArgs): void | Promise<void>;
  /**
   * Known-ness probe: does this policy recognize `clientId`? Optional in
   * general, but REQUIRED on the `registered` slot when a
   * `CompositeClientPolicy` composes it WITH a `dynamic` slot — the composite
   * dispatches a presented `client_id` to whichever policy owns it (static
   * registry first), for `resolveClient` and `authenticateClient` alike.
   */
  hasClient?(clientId: string): boolean | Promise<boolean>;
  /**
   * This policy takes the address of a document as `client_id`
   * (`DocumentClientPolicy`): the discovery documents then say so. A policy that
   * wraps another one passes it on.
   */
  readonly clientIdMetadataDocuments?: boolean;
}

/**
 * `true` when `uri` is a syntactically valid http(s) URL whose host is a
 * **loopback literal** — `127.0.0.1`, `::1`, or `localhost` — on any port (RFC
 * 8252 §7.3). Rejects everything else, including the classic bypasses: a
 * host-suffix (`127.0.0.1.evil.com`, `localhost.evil.com`), embedded credentials
 * (`http://127.0.0.1@evil.com` → host `evil.com`), a non-http scheme, and a bare
 * `0.0.0.0`. Only a local process can receive a loopback redirect, which is why
 * an arbitrary port is safe — the binding is the loopback host + PKCE.
 */
export function isLoopbackRedirectUri(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  // Embedded credentials shift the real host after `@`; reject outright.
  if (url.username !== "" || url.password !== "") return false;
  // `hostname` excludes port + userinfo but KEEPS the brackets on an IPv6 literal
  // (`[::1]`), so strip them before the loopback comparison.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export interface LoopbackClientPolicyOptions {
  /**
   * What a loopback grant mints. Default: a full-authority `cli-session` with a
   * 30-day TTL (un-attenuated — see {@link TokenPolicy}). Override to scope or
   * re-label CLI tokens.
   */
  tokenPolicy?: TokenPolicy;
}

const DEFAULT_CLI_TOKEN_POLICY: TokenPolicy = {
  kind: "cli-session",
  ttl: 30 * 24 * 60 * 60_000, // 30 days
};

/**
 * Tier-1 policy: accept any **loopback** `redirect_uri`, treat the client as a
 * public client (no `client_id` / secret — PKCE is the binding), and mint the
 * configured CLI token policy. Rejects every non-loopback redirect.
 */
export class LoopbackClientPolicy implements ClientRedirectPolicy {
  private readonly tokenPolicy: TokenPolicy;

  constructor(opts?: LoopbackClientPolicyOptions) {
    this.tokenPolicy = opts?.tokenPolicy ?? DEFAULT_CLI_TOKEN_POLICY;
  }

  resolveClient(args: { clientId?: string; redirectUri: string; scope?: string }): ResolvedClient {
    if (!isLoopbackRedirectUri(args.redirectUri)) {
      throw new AuthorizeError("invalid_redirect", "redirect_uri must be a loopback address");
    }
    // A loopback grant is full-authority (no id_token, access token minted); pass
    // the requested scope through informationally.
    return {
      redirectUri: args.redirectUri,
      tokenPolicy: structuredClone(this.tokenPolicy),
      ...(args.scope !== undefined && { scope: args.scope }),
    };
  }
}
