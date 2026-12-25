import type { IssueOptions } from "../credential/auth-credential";

/**
 * What the authorization server mints for a completed grant — forwarded verbatim
 * into `AuthCredential.issue(userId, …)` at the token endpoint. Decided by the
 * {@link import("./client-policy").ClientRedirectPolicy} (per client / scope),
 * never by the client request, and recorded on the pending-authorization + the
 * issued auth-code so the grant's authority is fixed at `/authorize` time, not
 * `/token` time.
 *
 * Tier 1 (CLI / loopback) → a full-authority `cli-session` (`{ kind, ttl }`, no
 * `payload`). A scoped service token (Tier 2) additionally sets `payload` with
 * the consumer's attenuation root fields.
 */
export interface TokenPolicy {
  /**
   * Semantic credential kind stamped on the token (e.g. `"cli-session"`), see
   * `IssueOptions.kind`. Default `"oauth-client"` — a token this server mints
   * is never an interactive session.
   */
  kind?: string;
  /** Per-mint access-token lifetime in ms (forwarded to `IssueOptions.ttl`). */
  ttl?: number;
  /**
   * Extra root payload merged into `issue()` — e.g. `@arbac.attenuate.*` fields
   * for a SCOPED token. Omit for a full-authority token. MUST be JSON-safe: it
   * is persisted on the pending-authorization + auth-code records.
   */
  payload?: Record<string, unknown>;
  /**
   * Opt-in refresh dimension (OAuth 2.1 `refresh_token` grant): when set, the
   * token endpoint mints a rotating refresh token alongside the access token
   * and redeems `grant_type=refresh_token` for the family. `ttl` is the
   * refresh-token (i.e. grant) lifetime in ms — defaults to
   * {@link DEFAULT_AUTHZ_REFRESH_TTL_MS} (30 days). Absent ⇒ today's behavior:
   * access token only, re-consent at expiry.
   *
   * Honored only for grants bound to a registered `client_id` (Tier-2 /
   * dynamic clients) — a refresh token redeems only for the client its family is
   * stamped with (`metadata.authzClientId`). A clientless (Tier-1
   * loopback) grant has nothing to bind to, so the flag is IGNORED there.
   *
   * `graceMs` (ms, ≥ 0) fixes the family's rotation grace window — the window
   * within which re-presenting a just-rotated refresh token idempotently
   * re-delivers the same successor pair instead of tripping theft detection
   * (a connector refreshing against a redeploying server survives the lost
   * response instead of bricking until re-consent). Stamped at mint
   * (`metadata.rotationGraceMs`) and honored over the credential instance's
   * `rotationGraceMs`; `0` is strict single-use. Absent ⇒ the instance window
   * (or its 30 s default).
   */
  refresh?: { ttl?: number; graceMs?: number };
  /**
   * Who the token is for, kept in the metadata of its session
   * (`authzClientName`, `authzClientHost`). Written at `/authorize` for a client
   * with a `client_id`, from what the {@link
   * import("./client-policy").ClientRedirectPolicy} resolved: a policy leaves it out.
   */
  client?: { name?: string; host: string };
  /**
   * The issuer of this server, sent back to the client as `iss` (RFC 9207), so
   * that it notices an answer from another server than it asked. Written at
   * `/authorize`, a policy leaves it out.
   */
  issuer?: string;
  /**
   * The session this grant becomes (`AuthCredential.reserveSession`). Written
   * when the code is minted, a policy leaves it out: ending all sign-ins of the
   * user voids the code through it. A store of codes must keep it.
   */
  reservation?: string;
}

/**
 * Default refresh-token (grant) lifetime for {@link TokenPolicy.refresh} when
 * no `ttl` is given: 30 days. Deliberately independent of the session tier's
 * `AuthCredentialOptions.refresh.ttl` — an authz grant's lifetime is the
 * policy's decision, never inherited from browser-session posture.
 */
export const DEFAULT_AUTHZ_REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;

/**
 * Flatten a {@link TokenPolicy} into the `AuthCredential.issue()` options a
 * token endpoint forwards. Every mint carries a kind (`"oauth-client"` unless
 * the policy names one) and, for a registered client, its id
 * (`metadata.authzClientId`): a token acting for a client never reads as the
 * user's own session. The refresh dimension applies only to client-bound
 * grants — `authzClientId` is the binding the `refresh_token` grant enforces —
 * so a clientless (loopback) grant ignores `policy.refresh`. `refresh: false` otherwise: an authz mint never
 * rides the instance-level session refresh config (no orphaned refresh row
 * for a policy that didn't opt in). Lives HERE, next to the policy type and
 * its default ttl, so every HTTP adapter applies the same semantics.
 *
 * `scope` is the granted one: it is kept on the credential
 * (`AuthContext.scope`), `""` when nothing was granted. It limits nothing by
 * itself: the app checks it.
 */
export function tokenPolicyToIssueOptions(
  policy: TokenPolicy,
  clientId: string | undefined,
  scope = "",
): IssueOptions {
  const withRefresh = policy.refresh !== undefined && clientId !== undefined;
  const { client } = policy;
  return {
    ...policy.payload,
    kind: policy.kind ?? "oauth-client",
    ...(policy.ttl !== undefined && { ttl: policy.ttl }),
    refresh: withRefresh
      ? {
          ttl: policy.refresh?.ttl ?? DEFAULT_AUTHZ_REFRESH_TTL_MS,
          ...(policy.refresh?.graceMs !== undefined && { graceMs: policy.refresh.graceMs }),
        }
      : false,
    metadata: {
      ...(clientId !== undefined && { authzClientId: clientId }),
      ...(client?.name !== undefined && { authzClientName: client.name }),
      ...(client !== undefined && { authzClientHost: client.host }),
      scope,
    },
  };
}
