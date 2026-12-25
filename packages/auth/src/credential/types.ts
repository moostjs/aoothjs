/**
 * The read-time envelope a successful auth check always produces — the fixed
 * fields, before the credential's typed payload is merged in. See
 * {@link AuthContext}.
 */
export interface AuthContextBase {
  userId: string;
  method: "session" | "token";
  /**
   * What the credential is, fixed when it was minted: `"session"` for an
   * ordinary interactive sign-in, else the kind it was issued with
   * (`IssueOptions.kind`, e.g. `"pat"` / `"cli-session"`), or
   * `"oauth-client"` for a token the authorization server minted under a policy
   * that names no kind. Check it (`kind === "session"`) before an action meant for the
   * signed-in person rather than for any token that acts for them.
   */
  kind: string;
  credentialId: string;
  /**
   * Stable id of the session (token family) that authenticated this request.
   * Survives refresh-token rotation (see {@link CredentialState.sessionId}).
   * Legacy tokens issued before sessionId existed fall back to the token
   * fingerprint, so a session is always identifiable. Lets a consumer match
   * "this device" against {@link SessionInfo} and pass `keepSessionId` to
   * `revokeOtherSessions`.
   */
  sessionId?: string;
  /**
   * What the authorization server granted the client this token was minted for:
   * space-joined scopes as in OAuth, `""` when it granted none. Absent on every
   * other credential, an ordinary session for one. **The library enforces no
   * scope**: the token carries the full authority of its user on every route,
   * unless the app checks this (or attenuates the token).
   */
  scope?: string;
  expiresAt: number;
}

/**
 * What a successful auth check produces: the {@link AuthContextBase} envelope
 * intersected with the credential's **typed payload** `TPayload` — the root
 * fields a consumer adds to their credential model (e.g. an
 * `@arbac.attenuate.*`-annotated field read by `@aooth/arbac-moost`). There is
 * no free-form `claims` container; per-token data is typed, validated root
 * fields that round-trip through the store and surface here by name.
 */
export type AuthContext<TPayload extends object = object> = AuthContextBase & TPayload;

/**
 * Display metadata for stateful credentials.
 * Extensible via TypeScript declaration merging:
 *   declare module '@aooth/auth' {
 *     interface CredentialMetadata { geoCountry?: string }
 *   }
 */
export interface CredentialMetadata {
  ip?: string;
  userAgent?: string;
  fingerprint?: string;
  label?: string;
  /**
   * Semantic credential kind — e.g. `"cli-session"` / `"pat"` — distinct from
   * the internal {@link CredentialState.kind} (`access`/`refresh`) discriminator.
   * Set from `IssueOptions.kind` at mint time and carried forward across
   * rotation with the rest of `metadata`, so the whole session family shares it.
   * Stored here (not as a top-level envelope column) so it round-trips through
   * every store with no schema change; surfaced as {@link SessionInfo.kind} and
   * the `listSessions({ kind })` filter. Absent ⇒ an ordinary interactive session.
   */
  credentialKind?: string;
  /**
   * OAuth `client_id` this token family was minted for by the authorization
   * server's token endpoint (`@aooth/auth-moost`'s `AuthorizeController`) —
   * the binding the `refresh_token` grant enforces: a refresh token redeems
   * only for the client it was issued to, and a family WITHOUT this stamp
   * (e.g. a browser session) is never redeemable at the OAuth token endpoint.
   * Written by the authz tier, carried across rotation like all metadata.
   */
  authzClientId?: string;
  /**
   * Name of that client as the user read it on the consent screen; absent when
   * it has none. UNTRUSTED for a client that registered itself: any text of its
   * own choice. Show it as text, marked as an app and next to
   * {@link authzClientHost}, never in the place of a device. A client renamed or
   * deleted later keeps it here.
   */
  authzClientName?: string;
  /** Host of the `redirect_uri` the grant was delivered to: the identity the name cannot fake. */
  authzClientHost?: string;
  /**
   * The scope the authorization server granted ({@link AuthContextBase.scope}).
   * Written by its token endpoint, carried across rotation like all metadata.
   */
  scope?: string;
  /**
   * Per-family access-token lifetime in ms — stamped by `issue()` when a
   * refresh token is minted with a per-mint `ttl` override, and consulted on
   * every refresh so rotated access tokens keep the authority fixed at mint
   * time (a 15-min-policy token must not come back as the instance default
   * after a refresh). Absent ⇒ refresh mints with the instance `accessTtl`.
   */
  accessTtl?: number;
  /**
   * Per-family rotation semantics — stamped `"always"` by `issue()` whenever a
   * refresh token is minted via the per-mint `IssueOptions.refresh` object, and
   * honored by `refresh()` OVER the instance config. Same mint-time-authority
   * mechanism as {@link accessTtl}: a per-mint family (e.g. an OAuth grant with
   * a 60-day ceiling) keeps its fixed ceiling even on an instance whose
   * browser sessions rotate `'sliding'` — rotation must never extend the
   * grant's lifetime. Absent ⇒ the instance rotation applies (ordinary
   * sessions are unaffected).
   */
  refreshRotation?: "none" | "always" | "sliding";
  /**
   * Per-family rotation grace window in ms — stamped by `issue()` when a
   * refresh token is minted with a per-mint `graceMs` (e.g. an authz grant's
   * `TokenPolicy.refresh.graceMs`), and honored by `refresh()` OVER the
   * instance {@link RefreshConfig.rotationGraceMs}. Same mint-time-authority
   * mechanism as {@link accessTtl} / {@link refreshRotation}. Absent ⇒ the
   * instance window (or its 30 s default) applies.
   */
  rotationGraceMs?: number;
}

/**
 * The successor pair persisted on a rotated refresh row (see
 * {@link CredentialState.successor}) so a within-grace re-presentation of the
 * consumed token re-delivers the SAME tokens the original rotation produced.
 * Raw token material in a store column matches the store contract's existing
 * posture: stateful stores already key rows on the raw token.
 */
export interface CredentialSuccessorRef {
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string;
  refreshExpiresAt: number;
}

/**
 * Persisted state of a credential — the fixed **envelope**. A consumer's
 * per-token payload is NOT a field here; it is carried as additional typed
 * root fields intersected via `CredentialState & TPayload` (the orchestrator,
 * stores, and atscript-db adapter are generic over that payload). Reserved
 * envelope keys (see {@link credentialPayloadOf}) must not be reused as
 * payload field names.
 */
export interface CredentialState {
  userId: string;
  issuedAt: number;
  expiresAt: number;
  metadata?: CredentialMetadata;
  /**
   * Discriminant between access and refresh credentials persisted in the same store.
   * Defaults to "access" when omitted. A text of your own (`"magic.recovery"`)
   * marks a token that is neither: stores keep it, and `AuthCredential` never
   * takes such a token for a session.
   */
  kind?: "access" | "refresh" | (string & {});
  /** For rotated refresh tokens — SHA-256 fingerprint of the token this one replaced */
  parentCredentialId?: string;
  /** Timestamp of rotation; used by the sliding/always rotation grace window */
  rotatedAt?: number;
  /**
   * Set alongside {@link rotatedAt} on the OLD refresh row when it is rotated:
   * the successor pair the rotation produced, re-delivered VERBATIM on a
   * within-grace re-presentation of this token (idempotent re-delivery — a
   * grace hit mints nothing, so it grants an attacker no capability beyond
   * capturing the original rotation response). Dies with the row; only the
   * family's latest rotation carries a live grace record.
   */
  successor?: CredentialSuccessorRef;
  /**
   * Stable id of the session (token family) this credential belongs to. Minted
   * once by `issue()` and copied forward onto every rotation (access + refresh),
   * so a single login = one `sessionId` for its whole lifetime. The keystone for
   * grouping access/refresh/rotations into one row in {@link SessionInfo} and for
   * per-session revoke. A UUIDv7 unless the caller supplied one: random, with the
   * sign-in time in it; never derived from token material.
   */
  sessionId?: string;
  /**
   * Last activity timestamp for the session. Only written when
   * `AuthCredential` is configured with `trackLastSeen`; otherwise undefined and
   * consumers fall back to `issuedAt`. See {@link SessionInfo.lastSeenAt}.
   */
  lastSeenAt?: number;
}

/**
 * One logical session — a token family collapsed into a single row. Returned by
 * `AuthCredential.listSessions`; the public surface the "active sessions" UI
 * reads (richer than {@link AuthContext}, additive). Stores only raw facts;
 * device/browser/os/location are derived at read time via {@link SessionEnricher}.
 */
export interface SessionInfo {
  /** Stable across rotation; see {@link CredentialState.sessionId}. */
  sessionId: string;
  userId: string;
  /**
   * When the session signed in, read from its session id. An app-supplied id
   * that is no UUIDv7 carries no time: then `issuedAt` of the oldest credential
   * still stored, which moves forward as those of a sliding session expire.
   */
  createdAt: number;
  /** Newest activity time across the family; falls back to `createdAt` when untracked. */
  lastSeenAt?: number;
  /** Expiry of the session's live refresh token (or access token when no refresh). */
  expiresAt: number;
  /** Set by the caller (e.g. `SessionsController`) when this is the caller's own session. */
  current?: boolean;
  metadata?: CredentialMetadata;
  /**
   * Semantic credential kind of the family (see {@link AuthContextBase.kind}) —
   * e.g. `"cli-session"` / `"pat"` / `"oauth-client"`. Omitted for ordinary
   * interactive sessions. Lets a
   * UI segment non-browser credentials into their own bucket; the matching
   * filter is `listSessions({ kind })`.
   */
  kind?: string;
}

/**
 * A {@link SessionInfo} enriched with derived, non-stored fields. Produced by a
 * consumer-supplied {@link SessionEnricher} at read time so aooth ships no
 * UA-parser or geo dependency and stores no derived data.
 */
export interface EnrichedSession extends SessionInfo {
  device?: string;
  browser?: string;
  os?: string;
  location?: string;
  geo?: { country?: string; city?: string };
}

/**
 * Read-time enrichment hook. Maps a raw {@link SessionInfo} to an
 * {@link EnrichedSession} (e.g. parse `metadata.userAgent`, GeoIP-lookup
 * `metadata.ip`). Plugged in via `listSessions(userId, { enrich })`.
 */
export type SessionEnricher = (s: SessionInfo) => EnrichedSession | Promise<EnrichedSession>;

/**
 * What `AuthCredentialOptions.onSessionsEnded` is told: which sessions of
 * `userId` ended. Plain data, so an app of several instances can pass it on.
 *
 * - `sessionId`: this one.
 * - `keptSessionId`: all but this one.
 * - neither: all.
 */
export interface SessionsEnded {
  userId: string;
  sessionId?: string;
  keptSessionId?: string;
}

/**
 * Result of issuing a credential or refreshing it.
 */
export interface IssueResult {
  accessToken: string;
  refreshToken?: string;
  accessExpiresAt: number;
  refreshExpiresAt?: number;
}

/**
 * Result of redeeming a refresh token: the fresh pair plus the id of the user
 * whose family was rotated — the caller (e.g. the OAuth `refresh_token` grant)
 * presented only an opaque token, so this is where it learns the subject.
 */
export interface RefreshResult extends IssueResult {
  userId: string;
}

/**
 * Refresh token configuration.
 */
export interface RefreshConfig {
  /** Refresh token lifetime in milliseconds. */
  ttl: number;
  /**
   * Rotation strategy. Defaults to 'sliding'.
   *
   * - `'none'` — issue a new access token only; the refresh token stays in place.
   * - `'sliding'` — rotate the refresh token on every use and **slide** its
   *   expiry forward (`now + ttl`); a rolling session that lives as long as it
   *   keeps being used.
   * - `'always'` — rotate the refresh token on every use but keep a **fixed**
   *   session ceiling: each rotated token inherits the family's original
   *   `expiresAt`, so the session has an absolute maximum lifetime regardless of
   *   activity.
   *
   * Under `'none'` and `'always'` no access token outlives the refresh token,
   * unless `issue()` got a lifetime for it and none for the refresh token.
   *
   * Both `'sliding'` and `'always'` are **grace-tolerant** on stateful stores:
   * a benign re-presentation of the just-rotated token (multi-tab race, a
   * rotation response lost to a rolling deploy) within {@link rotationGraceMs}
   * **re-delivers the SAME successor pair the rotation produced** — idempotent,
   * minting nothing — instead of being mistaken for token theft. A grace hit
   * has no liveness side effects: it never slides the refresh expiry and never
   * stamps `lastSeenAt`, so a captured stale token cannot be used as a
   * keep-alive. Because the grace window is tracked in the store (via
   * {@link CredentialState.rotatedAt} + {@link CredentialState.successor}), it
   * is correct across multiple app instances — and the moment the successor is
   * itself rotated (or revoked), the old token is dead regardless of the
   * window (superseded ⇒ the strict theft path).
   *
   * A store without `listForUser` (JWT, Encapsulated) cannot keep the grace
   * window, so the instance that rotated the token does, in memory: it
   * re-delivers the same pair within the window, while its access token is
   * alive (a logout may have revoked no other token). After it, `'sliding'` refuses
   * the token with `INVALID_TOKEN` and leaves the user's sessions alone;
   * `'always'` treats it as reuse until the token expires. Another instance, or
   * the same one after a restart, answers `INVALID_TOKEN`.
   */
  rotation?: "none" | "always" | "sliding";
  /**
   * Grace window for sliding/always rotation, in milliseconds. Defaults to
   * 30_000. Size it to survive a rolling-deploy drain + client retry (30–60 s);
   * it stays meaningless for offline token theft. An explicit `0` is strict
   * mode: no pair is ever re-delivered.
   * Overridden per family by a per-mint `graceMs`
   * ({@link CredentialMetadata.rotationGraceMs}).
   */
  rotationGraceMs?: number;
  /**
   * Revocation scope when refresh-token reuse is detected (see
   * {@link rotation} for when that is on a stateless store). Defaults to
   * `'session'`: revoke only the compromised token family
   * ({@link AuthCredential.revokeSession}), the OAuth-best-practice response.
   * `'user'` revokes every session for the user
   * ({@link AuthCredential.revokeAllForUser}) — more aggressive, opt-in. On
   * stateless stores that cannot enumerate sessions, `'session'` falls back to
   * the user-wide revocation epoch regardless.
   */
  reuseResponse?: "session" | "user";
  /**
   * Theft detection hook — invoked when a previously-rotated refresh is reused.
   * A notification: an error in it is logged, and the tokens are revoked anyway.
   */
  onRotationReuse?: (state: CredentialState) => void;
  /**
   * Audit hook for within-grace re-presentations — invoked with the OLD
   * (rotated) refresh credential's envelope just before its successor pair is
   * re-delivered. The benign twin of {@link onRotationReuse}: a trickle of
   * grace hits correlated with deploys is expected (a rotation response died
   * with a drained task and the client retried); a spike is someone replaying
   * tokens. Wire it to the same sink as `onRotationReuse` (e.g. a
   * `refresh-grace-hit` audit event) to tell the two apart. An error in it is
   * logged, and the refresh goes on.
   */
  onRotationGraceHit?: (state: CredentialState) => void;
}
