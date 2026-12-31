import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { AuthError } from "../errors";
import type { CredentialStore, DenylistStore } from "../stores/store";
import { type Clock, defaultClock } from "../utils/clock";
import { credentialPayloadOf } from "./payload";
import type {
  AuthContext,
  CredentialMetadata,
  CredentialState,
  CredentialSuccessorRef,
  EnrichedSession,
  IssueResult,
  RefreshConfig,
  RefreshResult,
  SessionEnricher,
  SessionInfo,
  SessionsEnded,
} from "./types";

// Re-exported so existing import sites continue to compile.
export type { Clock } from "../utils/clock";

const DEFAULT_ACCESS_TTL = 60 * 60 * 1000; // 1 hour
/** `trackLastSeen: 'validate'`: the age in ms at which a request renews the stamp. */
const DEFAULT_SEEN_EVERY = 5 * 60_000;
const DEFAULT_ROTATION_GRACE_MS = 30_000;

/**
 * Upper bound on list-then-delete passes in one revocation. Two is the norm;
 * more only while refreshes keep minting off the session being revoked.
 */
const MAX_REVOKE_PASSES = 8;

function revocationDidNotConverge(): Error {
  return new Error(
    `aooth: revocation did not converge after ${MAX_REVOKE_PASSES} passes (refreshes kept minting); retry it`,
  );
}

/**
 * Stable, non-reversible fingerprint of a token used as `credentialId` in
 * {@link AuthContext}. Hashing avoids leaking a live bearer token whenever
 * downstream consumers log or persist `ctx.credentialId`.
 */
function fingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Turn `ctx.credentialId` (already in place, so key order is kept) into a
 * lazily computed, memoized, still writable property.
 */
function lazyCredentialId(ctx: { credentialId: string }, token: string): void {
  let value: string | undefined;
  Object.defineProperty(ctx, "credentialId", {
    enumerable: true,
    configurable: true,
    get: () => (value ??= fingerprint(token)),
    set: (next: string) => {
      value = next;
    },
  });
}

/** The stored `kind` of {@link AuthCredential.reserveSession}: neither an access nor a refresh token. */
const RESERVED = "reserved";

/** A session id: a UUIDv7 — random, with the sign-in time in its first 48 bits. */
function newSessionId(now: number): string {
  const ms = Math.floor(now).toString(16).padStart(12, "0");
  return `${ms.slice(0, 8)}-${ms.slice(8)}-7${randomUUID().slice(15)}`;
}

/** The time a UUIDv7 carries; `undefined` for any other id. */
function timeOfSessionId(sessionId: string): number | undefined {
  return UUID_V7.test(sessionId)
    ? Number.parseInt(sessionId.slice(0, 8) + sessionId.slice(9, 13), 16)
    : undefined;
}

const UUID_V7 = /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

/** Smallest map size an amortized expiry sweep runs at. */
const MIN_SWEEP_SIZE = 1024;

/** A store key that is the SHA-256 hex of a token (`tokens.hashAtRest`). */
const HASHED_KEY = /^[0-9a-f]{64}$/i;

/** The token shape the bundled stores minted before `hashAtRest` (`randomUUID`). */
const UUID_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Prefix of a successor token encrypted at rest (`tokens.hashAtRest`). */
const SEALED_PREFIX = "enc1.";

/** AES-256-GCM key for the successor pair, derived from the presented (old) refresh token. */
function successorKey(oldRefreshToken: string): Buffer {
  return Buffer.from(hkdfSync("sha256", oldRefreshToken, "", "aooth-refresh-successor", 32));
}

function sealToken(key: Buffer, token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `${SEALED_PREFIX}${iv.toString("base64url")}.${body.toString("base64url")}.${cipher
    .getAuthTag()
    .toString("base64url")}`;
}

/** Decrypt a sealed token; a plain (legacy) value passes through; `null` on a failed decrypt. */
function openToken(key: Buffer, value: string): string | null {
  if (!value.startsWith(SEALED_PREFIX)) return value;
  const [iv, body, tag] = value.slice(SEALED_PREFIX.length).split(".");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(body, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * The opt-in `validateCache`: token → validated state for `ttlMs`, bounded
 * (oldest dropped first). `epoch` moves on every eviction so a validation
 * racing a revocation never re-caches the revoked token.
 */
class ValidateCache<S extends CredentialState> {
  private readonly entries = new Map<string, { state: S; until: number }>();
  epoch = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly max: number,
  ) {}

  get(token: string, now: number): S | undefined {
    const entry = this.entries.get(token);
    if (!entry) return undefined;
    if (entry.until > now) return entry.state;
    this.entries.delete(token);
    return undefined;
  }

  set(token: string, state: S, now: number): void {
    this.entries.delete(token);
    if (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(token, { state, until: now + this.ttlMs });
  }

  delete(token: string): void {
    this.epoch++;
    this.entries.delete(token);
  }

  deleteUser(userId: string): void {
    this.epoch++;
    for (const [token, entry] of this.entries) {
      if (entry.state.userId === userId) this.entries.delete(token);
    }
  }
}

/** A refresh token this process consumed on a store that cannot mark it rotated. */
interface ConsumedRefresh<TPayload extends object> {
  state: CredentialState & TPayload;
  rotatedAt: number;
  /** The pair the token became, pending while it is being minted; gone with the window. */
  pair?: Promise<RefreshResult>;
  /** The pair is re-delivered before this time. */
  windowEnd: number;
}

/** A stored credential and the store key it was found under. */
interface Found<TPayload extends object> {
  key: string;
  state: CredentialState & TPayload;
}

/**
 * Merge a credential's typed payload under the fixed {@link CredentialState}
 * envelope, asserting the `CredentialState & TPayload` shape in ONE place. The
 * payload is spread first so an envelope field always wins a name clash. Every
 * issue / rotation state builder routes through here so the spread-order
 * invariant and the (irreducible, generic-spread) boundary cast live once.
 */
function stateWithPayload<TPayload extends object>(
  payload: object,
  envelope: CredentialState,
): CredentialState & TPayload {
  return { ...payload, ...envelope } as CredentialState & TPayload;
}

/**
 * Match a session family's semantic kind against a `listSessions({ kind })`
 * filter. No filter ⇒ only ordinary interactive sessions (`"session"`), keeping
 * `cli-session` / `pat` credentials out of the default "active sessions" view.
 * A `"*"` value (a bare string or anywhere in the array) matches every kind.
 */
function matchesSessionKind(kind: string, filter?: string | string[]): boolean {
  if (filter === undefined) return kind === "session";
  const wanted = Array.isArray(filter) ? filter : [filter];
  return wanted.includes("*") || wanted.includes(kind);
}

/**
 * Whether a stored credential is an access token. An unset kind counts as one
 * (a custom store may read it back as `null`), a kind of the app's own does not.
 */
function isAccess(state: CredentialState): boolean {
  return (state.kind ?? "access") === "access";
}

/** {@link AuthContext} `kind` of a credential, from the metadata stamped at mint. */
function credentialKindOf(metadata: CredentialMetadata | null | undefined): string {
  return (
    metadata?.credentialKind ?? (metadata?.authzClientId === undefined ? "session" : "oauth-client")
  );
}

export interface AuthCredentialOptions<TPayload extends object = object> {
  /** Pluggable credential store (Memory, JWT, Encapsulated, ...). */
  store: CredentialStore<TPayload>;
  /** Default 'token' — distinguishes session-style from token-style use. */
  method?: "session" | "token";
  /** Access token TTL in milliseconds. Defaults to 1 hour. Must be > 0. */
  accessTtl?: number;
  /** If provided, refresh tokens are enabled. */
  refresh?: RefreshConfig;
  /**
   * Optional denylist consulted by `validate` keyed on the raw token.
   *
   * Note: stateless stores (JWT, Encapsulated) maintain their own denylist
   * keyed on `jti` for `revoke`/`update`/`consume`. Sharing a single
   * `DenylistStore` instance across both is safe (the keyspaces are disjoint:
   * raw tokens vs UUID jti) but conceptually they serve different purposes.
   */
  denylist?: DenylistStore;
  /**
   * Maximum number of sessions a user may have at once, checked by `issue()`.
   * A session is a whole token family, however often it was refreshed. Which
   * sessions count depends on {@link onLimit}. Only ordinary sign-ins do: a
   * credential of another kind (PAT, CLI session, OAuth client token) takes no
   * place and is neither refused nor evicted. Needs a store with
   * `listForUser`; a no-op on stateless stores. The check and the mint are two
   * steps, so sign-ins at the same moment can exceed the limit.
   */
  maxConcurrent?: number;
  /**
   * Behavior when the limit is reached:
   * - `'reject'` (default) refuses the new sign-in. Counts the sessions with a
   *   live access token — one that can only still refresh holds no place, so a
   *   lost or forgotten device does not lock the user out.
   * - `'evict-oldest'` ends the sessions with the earliest sign-in (every token
   *   of them) until there is room. Counts every session that is still usable,
   *   by access or refresh token.
   */
  onLimit?: "reject" | "evict-oldest";
  /**
   * Track per-session activity time (`lastSeenAt`). Default `false` — no extra
   * writes; `listSessions` falls back to `createdAt`.
   * - `'refresh'` (free): stamp `lastSeenAt` on the newly-minted credentials
   *   during refresh — piggybacks the rotation write, no extra round-trip. A
   *   token that is never refreshed, such as a personal one, gets no stamp.
   * - `'validate'`: a successful `validate()` stamps too, with
   *   `store.touch(token, now)`, when the last stamp of the token is five
   *   minutes old or there is none — about one write per token in that time.
   *   Requires a store that implements `touch`; a no-op on stores that don't.
   * - `{ every }`: as `'validate'`, with your own time in milliseconds; `0`
   *   writes on every request.
   */
  trackLastSeen?: "refresh" | "validate" | { every: number } | false;
  /**
   * OPT-IN process-local cache of validated access-token state (token →
   * state), reused by `validate()` for `ttlMs` instead of a store / denylist
   * round trip. Off by default. A hit still re-checks expiry and kind; this
   * instance's `revoke`, `revokeAllForUser`, `revokeSession`,
   * `revokeOtherSessions`, the concurrency eviction and refresh-reuse
   * responses evict their tokens at once. A revocation made elsewhere (another
   * process / instance, or a direct store / denylist write) is seen within
   * `ttlMs` — keep it short (seconds).
   */
  validateCache?: { ttlMs: number; max?: number };
  /**
   * How tokens are minted and stored. Both options need a store with
   * `persistAs` (memory, Redis, atscript-db — not the stateless JWT /
   * encapsulated stores, whose token IS the state).
   */
  tokens?: {
    /**
     * Store a SHA-256 of each token instead of the token itself, so a
     * database / backup / replica read yields no usable session, refresh token
     * or PAT. The successor pair kept on a rotated refresh row is encrypted
     * with a key derived from that refresh token (only its holder can read it
     * back during the grace window), and `parentCredentialId` holds the hash.
     * Tokens become 256-bit random strings unless `generate` is given.
     * - `true` — hash every token; rows written before are not found (a
     *   one-time sign-out of existing sessions).
     * - `'migrate'` — also look up the token itself when its hash is not
     *   found, so existing sessions keep working; a legacy refresh token is
     *   re-issued hashed on its next rotation. Switch to `true` once the
     *   longest refresh lifetime has passed.
     * Default `false`.
     */
    hashAtRest?: boolean | "migrate";
    /**
     * Token generator (e.g. to add a recognisable prefix). Must return at
     * least 128 bits of randomness — the stored SHA-256 is only as strong as
     * the token it hashes. Default: 256 random bits, base64url.
     */
    generate?: () => string;
    /**
     * `'migrate'` only: which presented tokens may be looked up as-is (rows
     * written before hashing). Default: the `randomUUID` shape the bundled
     * stores minted. Pass a predicate when earlier tokens came from a custom
     * `generate`. A 64-hex string (the shape of a stored hash) is never looked
     * up as-is, so a value read from the database cannot be replayed as a token.
     */
    isLegacyToken?: (token: string) => boolean;
  };
  /**
   * Called when a call ended sessions, after their tokens are gone: to close
   * what still runs for them, such as an event stream or a WebSocket. It
   * follows `revokeSession`, `revokeSessionOf`, `revokeOtherSessions`,
   * `revokeAllForUser`, the eviction of `maxConcurrent`, and the answer to a
   * reused refresh token. Not when a session expires, for `revoke()` of a single
   * token, or when there was nothing to end. It speaks for this instance only: a
   * revocation made by another process is not seen.
   *
   * A notification: a promise is not awaited, and an error in it is logged.
   */
  onSessionsEnded?: (ended: SessionsEnded) => void;
  /** Optional clock for testability. */
  clock?: Clock;
}

/**
 * Options for {@link AuthCredential.issue}. The credential's typed payload
 * `TPayload` (the root fields a consumer added to their credential model — e.g.
 * `@arbac.attenuate.*`-annotated fields) is spread flat alongside the
 * framework-level hints below. Reserved keys `metadata`, `sessionId`, `ttl`,
 * `expiresAt`, `kind`, `refresh` (and the {@link CredentialState} envelope keys)
 * must not be reused as payload field names.
 */
export type IssueOptions<TPayload extends object = object> = TPayload & {
  metadata?: CredentialMetadata;
  /**
   * Pre-supply the session id. Omit to let `issue()` mint a random opaque one.
   * Both the access and refresh tokens of this login share it.
   */
  sessionId?: string;
  /**
   * Per-mint access-token lifetime in **milliseconds**, overriding the
   * instance-level `accessTtl` for THIS credential only — so one `AuthCredential`
   * can mint, say, a 30-minute browser session AND a long-lived PAT/CLI token
   * without a second instance/posture. Must be `> 0`. Mutually exclusive with
   * {@link expiresAt}. The refresh token (if any) is unaffected — it keeps
   * `refresh.ttl`. With a {@link refresh} `ttl` of its own, the access token
   * does not outlive that.
   */
  ttl?: number;
  /**
   * Absolute access-token expiry instant (ms since epoch), overriding both
   * `ttl` and the instance `accessTtl`. Mutually exclusive with {@link ttl}.
   * Use when the caller already holds the exact instant.
   */
  expiresAt?: number;
  /**
   * Semantic credential kind for THIS mint — e.g. `"cli-session"` / `"pat"`.
   * Distinct from the internal access/refresh discriminator
   * ({@link CredentialState.kind}): it is stored in `metadata.credentialKind`
   * and carried forward across rotation, so the whole session family is
   * labelled. Surfaced as {@link SessionInfo.kind} and consumed by the
   * `listSessions({ kind })` filter to keep non-browser credentials out of the
   * default "active sessions" view. Omit for an ordinary interactive session.
   */
  kind?: string;
  /**
   * Per-mint refresh-token control, overriding the instance-level
   * `AuthCredentialOptions.refresh` for THIS credential only:
   * - omitted — instance default: a refresh token is minted iff the instance
   *   `refresh` config exists (today's behavior).
   * - `false` — mint NO refresh token even when the instance config exists
   *   (e.g. the authz token endpoint suppressing the paired refresh for a
   *   policy that didn't opt in — no orphaned refresh row).
   * - `{ ttl?, graceMs? }` — mint a refresh token for this credential; `ttl`
   *   (ms) overrides the instance `refresh.ttl`. Works WITHOUT an instance
   *   config (then `ttl` is required). Per-mint families ALWAYS redeem with
   *   fixed-ceiling (`'always'`) rotation semantics — the family is stamped
   *   `metadata.refreshRotation: "always"` at mint, which `refresh()` honors
   *   over the instance rotation, so rotation never extends the family's
   *   lifetime even on an instance whose sessions rotate `'sliding'`.
   *   `graceMs` (ms, ≥ 0) fixes the family's rotation grace window the same
   *   mint-time-authority way (stamped `metadata.rotationGraceMs`, honored
   *   over the instance `rotationGraceMs`); `0` is strict single-use. Omit to
   *   inherit the instance window (or its 30 s default).
   */
  refresh?: false | { ttl?: number; graceMs?: number };
};

/** Options for {@link AuthCredential.refresh}. */
export interface RefreshCallOptions<TPayload extends object = object> {
  /**
   * Pre-rotation gate: invoked with the stored refresh credential AFTER it
   * resolved to a live refresh-kind row but BEFORE any rotation or state
   * change. Throwing aborts the refresh with nothing consumed or rotated —
   * the seam for caller-level binding checks (e.g. the OAuth token endpoint
   * verifying `metadata.authzClientId` against the presenting client).
   */
  guard?: (state: CredentialState & TPayload) => void | Promise<void>;
}

/**
 * Orchestrates credential issuance, validation, refresh, and revocation
 * on top of a pluggable {@link CredentialStore}.
 *
 * Design notes:
 * - `credentialId` returned in {@link AuthContext} is a SHA-256 fingerprint of
 *   the access token, never the token itself. The fingerprint is stable
 *   per-token, safe to log/persist, and cannot be replayed against the API.
 *   M3 will switch to a `jti` claim for JWT/encapsulated stores.
 * - `kind: 'access' | 'refresh'` on {@link CredentialState} discriminates
 *   tokens stored side-by-side in the same store.
 * - `listForUser` returns access-kind credentials only; `listSessions` and
 *   `maxConcurrent` work on whole token families.
 * - On detected refresh-reuse, the orchestrator best-effort revokes the
 *   compromised token family (the OAuth-best-practice theft response). Set
 *   `refresh.reuseResponse: 'user'` to escalate to revoking ALL of the user's
 *   sessions. See {@link RefreshConfig.reuseResponse}.
 */
export class AuthCredential<TPayload extends object = object> {
  private readonly store: CredentialStore<TPayload>;
  private readonly method: "session" | "token";
  private readonly accessTtl: number;
  private readonly refreshConfig?: RefreshConfig;
  private readonly denylist?: DenylistStore;
  private readonly maxConcurrent?: number;
  private readonly onLimit: "reject" | "evict-oldest";
  /** Whether a refresh stamps `lastSeenAt`. */
  private readonly trackLastSeen: boolean;
  /** Age in ms at which `validate()` renews `lastSeenAt`; `undefined`: never. */
  private readonly seenEvery?: number;
  /** The last stamp failed, and the log says so already. */
  private touchFailed = false;
  private readonly onSessionsEnded?: AuthCredentialOptions["onSessionsEnded"];
  private readonly clock: Clock;
  /**
   * Refresh tokens this process consumed on a store that cannot mark a token
   * rotated. An entry leaves with its grace window, under `'always'` (where it
   * is the reuse signal, without the pair) when the token expires.
   */
  private readonly consumedRefreshes = new Map<string, ConsumedRefresh<TPayload>>();
  /** The entries of `consumedRefreshes` that hold a minted pair, oldest first. */
  private readonly graceWindows = new Map<string, ConsumedRefresh<TPayload>>();
  /** Map size at which `consumedRefreshes` next sweeps its expired entries. */
  private consumedSweepAt = MIN_SWEEP_SIZE;
  /** Opt-in validated-state cache (`validateCache`), keyed by store key. */
  private readonly validated?: ValidateCache<CredentialState & TPayload>;
  private readonly hashAtRest: boolean | "migrate";
  private readonly generateToken?: () => string;
  private readonly isLegacyToken: (token: string) => boolean;

  constructor(opts: AuthCredentialOptions<TPayload>) {
    this.store = opts.store;
    this.method = opts.method ?? "token";
    this.accessTtl = opts.accessTtl ?? DEFAULT_ACCESS_TTL;
    this.refreshConfig = opts.refresh;
    this.denylist = opts.denylist;
    this.maxConcurrent = opts.maxConcurrent;
    this.onLimit = opts.onLimit ?? "reject";
    const seen = opts.trackLastSeen ?? false;
    this.trackLastSeen = seen !== false;
    if (seen === "validate") this.seenEvery = DEFAULT_SEEN_EVERY;
    else if (typeof seen === "object") this.seenEvery = seen.every;
    if (this.seenEvery !== undefined && !(this.seenEvery >= 0)) {
      throw new AuthError(
        "INVALID_CONFIG",
        `trackLastSeen.every must be >= 0 (got ${this.seenEvery})`,
      );
    }
    this.onSessionsEnded = opts.onSessionsEnded;
    this.clock = opts.clock ?? defaultClock;
    this.hashAtRest = opts.tokens?.hashAtRest ?? false;
    this.generateToken = opts.tokens?.generate;
    this.isLegacyToken = opts.tokens?.isLegacyToken ?? ((token) => UUID_TOKEN.test(token));
    if ((this.hashAtRest || this.generateToken) && !this.store.persistAs) {
      throw new AuthError(
        "INVALID_CONFIG",
        "tokens.hashAtRest / tokens.generate need a store that implements persistAs (memory, Redis, atscript-db)",
      );
    }
    if (opts.validateCache) {
      if (!(opts.validateCache.ttlMs > 0)) {
        throw new AuthError(
          "INVALID_CONFIG",
          `validateCache.ttlMs must be > 0 (got ${opts.validateCache.ttlMs})`,
        );
      }
      this.validated = new ValidateCache(
        opts.validateCache.ttlMs,
        opts.validateCache.max ?? 10_000,
      );
    }

    // Catch the misconfiguration at boot rather than producing tokens that
    // fail validate() the moment they are issued, or (`NaN`) that never expire.
    if (!(this.accessTtl > 0)) {
      throw new AuthError("INVALID_CONFIG", `accessTtl must be > 0 (got ${this.accessTtl})`);
    }
    if (this.refreshConfig && !(this.refreshConfig.ttl > 0)) {
      throw new AuthError(
        "INVALID_CONFIG",
        `refresh.ttl must be > 0 (got ${this.refreshConfig.ttl})`,
      );
    }
    // 0 is meaningful (strict single-use); only a negative window or `NaN` (endless) is nonsense.
    const graceMs = this.refreshConfig?.rotationGraceMs;
    if (graceMs !== undefined && !(graceMs >= 0)) {
      throw new AuthError(
        "INVALID_CONFIG",
        `refresh.rotationGraceMs must be >= 0 (got ${graceMs})`,
      );
    }
  }

  async issue(userId: string, options?: IssueOptions<TPayload>): Promise<IssueResult> {
    const now = this.clock.now();
    // Split the framework-level hints from the consumer's typed payload — the
    // remaining keys (`...payload`) are the credential's root fields and ride
    // flat on the persisted state (no `claims` container).
    const opts = options ?? ({} as IssueOptions<TPayload>);
    const {
      metadata,
      sessionId: providedSessionId,
      ttl,
      expiresAt,
      kind,
      refresh,
      ...payload
    } = opts;

    // Resolve THIS mint's refresh-token lifetime (undefined ⇒ no refresh):
    // per-mint `refresh` wins over the instance config; a per-mint object
    // without `ttl` falls back to the instance `refresh.ttl`.
    let refreshTtl: number | undefined;
    if (refresh === undefined) {
      refreshTtl = this.refreshConfig?.ttl;
    } else if (refresh !== false) {
      refreshTtl = refresh.ttl ?? this.refreshConfig?.ttl;
      if (refreshTtl === undefined) {
        throw new AuthError(
          "INVALID_CONFIG",
          "issue: per-mint refresh needs a ttl when no instance refresh config exists",
        );
      }
      if (!(refreshTtl > 0)) {
        throw new AuthError("INVALID_CONFIG", `issue: refresh.ttl must be > 0 (got ${refreshTtl})`);
      }
      // 0 is meaningful (strict single-use); only a negative window or `NaN` (endless) is nonsense.
      if (refresh.graceMs !== undefined && !(refresh.graceMs >= 0)) {
        throw new AuthError(
          "INVALID_CONFIG",
          `issue: refresh.graceMs must be >= 0 (got ${refresh.graceMs})`,
        );
      }
    }

    // Fold the semantic `kind` into the persisted metadata bag — it rides every
    // store losslessly and is carried forward across rotation with the rest of
    // `metadata`, so the whole session family is labelled. This keeps the
    // envelope `kind` free for the internal access/refresh discriminator.
    // A per-mint refresh family additionally stamps its mint-time authority:
    // the per-mint access `ttl` (so refreshes never revert to the instance
    // `accessTtl`), fixed-ceiling `"always"` rotation (so an instance-level
    // 'sliding' config can never extend the family's lifetime), and — when
    // given — the family's own rotation grace window.
    const perMintRefresh = refresh !== undefined && refresh !== false;
    const stampAccessTtl = refreshTtl !== undefined && ttl !== undefined;
    const effectiveMetadata: CredentialMetadata | undefined =
      kind !== undefined || stampAccessTtl || perMintRefresh
        ? {
            ...metadata,
            ...(kind !== undefined && { credentialKind: kind }),
            ...(stampAccessTtl && { accessTtl: ttl }),
            ...(perMintRefresh && { refreshRotation: "always" as const }),
            ...(perMintRefresh &&
              refresh.graceMs !== undefined && { rotationGraceMs: refresh.graceMs }),
          }
        : metadata;

    // Resolve THIS mint's access-token expiry: an explicit `expiresAt` wins, else
    // a per-mint `ttl` override, else the instance `accessTtl`. Omitting both
    // reproduces the prior behavior exactly. The two overrides are exclusive.
    if (ttl !== undefined && expiresAt !== undefined) {
      throw new AuthError("INVALID_CONFIG", "issue: pass either `ttl` or `expiresAt`, not both");
    }
    if (ttl !== undefined && !(ttl > 0)) {
      throw new AuthError("INVALID_CONFIG", `issue: ttl must be > 0 (got ${ttl})`);
    }
    if (Number.isNaN(expiresAt)) {
      throw new AuthError("INVALID_CONFIG", "issue: expiresAt must be a time in ms (got NaN)");
    }
    // Not past the end of the session (fixedEndOf), unless the caller
    // named a lifetime and left the refresh token to the instance config: a
    // script's token must not shrink to the length of a browser session.
    const named = expiresAt ?? (ttl === undefined ? undefined : now + ttl);
    const sessionEnd =
      refreshTtl !== undefined && (perMintRefresh || named === undefined)
        ? this.fixedEndOf({ metadata: effectiveMetadata, expiresAt: now + refreshTtl })
        : Infinity;
    const accessExpiresAt = Math.min(named ?? now + this.accessTtl, sessionEnd);
    // Persist with the remaining lifetime (`expiry - now`); the stores derive the
    // row/exp from `now + ttl`, so this keeps the stored expiry identical to the
    // resolved `accessExpiresAt`. A past `expiresAt` yields a non-positive ttl →
    // a born-expired credential (`validate()` rejects it), never a live token.
    const accessStoreTtl = accessExpiresAt - now;

    // Mint the session id once and stamp it on BOTH the access and refresh
    // tokens (and, via the rotation copies below, every future rotation), so a
    // single login is one stable, opaque session for its whole lifetime.
    const sessionId = providedSessionId ?? newSessionId(now);
    if (credentialKindOf(effectiveMetadata) === "session") {
      await this.enforceConcurrencyLimit(userId, sessionId);
    }
    const accessState = stateWithPayload<TPayload>(payload, {
      userId,
      issuedAt: now,
      expiresAt: accessExpiresAt,
      kind: "access",
      metadata: effectiveMetadata,
      sessionId,
    });

    // The two persists stay SEQUENTIAL on purpose: stores are not required to
    // support concurrent writes on one connection (the sqlite adapter runs
    // each insert in a transaction on a single connection — overlapping them
    // nests transactions and throws).
    const accessToken = await this.put(accessState, accessStoreTtl);

    let refreshToken: string | undefined;
    let refreshExpiresAt: number | undefined;
    if (refreshTtl !== undefined) {
      const refreshState = stateWithPayload<TPayload>(payload, {
        userId,
        issuedAt: now,
        expiresAt: now + refreshTtl,
        kind: "refresh",
        metadata: effectiveMetadata,
        sessionId,
      });
      refreshToken = await this.put(refreshState, refreshTtl);
      refreshExpiresAt = now + refreshTtl;
    }

    return {
      accessToken,
      refreshToken,
      accessExpiresAt,
      refreshExpiresAt,
    };
  }

  /**
   * Reserve a session that is issued later: an OAuth code waits for its app to
   * redeem it. A reservation ends with the sessions of the user
   * ({@link revokeAllForUser}, {@link revokeOtherSessions}), as the session
   * would. Returns a handle for {@link reservedSession}; it is no token, and no
   * list shows it. `payload` is that of the later {@link issue}, for a store
   * with required fields of the app's own.
   */
  async reserveSession(userId: string, ttl: number, payload?: TPayload): Promise<string> {
    const now = this.clock.now();
    const state = stateWithPayload<TPayload>(payload ?? {}, {
      userId,
      issuedAt: now,
      expiresAt: now + ttl,
      kind: RESERVED,
      metadata: {}, // a table may require the column
      sessionId: newSessionId(now),
    });
    return await this.put(state, ttl);
  }

  /**
   * The `sessionId` to {@link issue} a reserved session with; `undefined` once
   * the reservation has ended or expired. After `issue()` hand the tokens out only
   * if {@link redeemReservation} says so: a revocation that ran meanwhile may
   * not have seen them. The row stays until it expires, never deleted by
   * `issue()`: a revocation that lists the user's rows right then has to find
   * it, and so to look again (see {@link sweepUntilEmpty}).
   */
  async reservedSession(reservation: string): Promise<string | undefined> {
    const found = await this.find(reservation);
    if (found?.state.kind !== RESERVED || found.state.expiresAt <= this.clock.now()) {
      return undefined;
    }
    return this.sessionKeyOf({ ...found.state, token: found.key });
  }

  /**
   * Call it AFTER `issue()`, in the same transaction if there is one: `true` when
   * the reservation still stood, `false` when it has ended, and then nobody may
   * get the tokens. It answers `true` once. A write that has to find the row, not
   * a read: inside a transaction a read can miss that a revocation deletes it
   * right now, while the revocation cannot see tokens that are not committed.
   * With the write one of them waits for the other.
   */
  async redeemReservation(reservation: string): Promise<boolean> {
    const found = await this.find(reservation);
    const now = this.clock.now();
    if (found?.state.kind !== RESERVED || found.state.expiresAt <= now) return false;
    // A store without the conditional write has the read alone.
    if (!this.store.markRotated) return true;
    return await this.store.markRotated(found.key, { ...found.state, rotatedAt: now });
  }

  /**
   * Let `secret` stand for a reserved session too, until the reservation
   * expires: {@link revokeSessionOf} with it then ends what the reservation
   * became. An OAuth code that is presented twice ends its tokens this way. Call
   * it when the code is made, BEFORE `issue()`: a session ended in between takes its reservation along,
   * and {@link reservedSession} tells. Does nothing on a store that cannot list
   * sessions, where no session can be ended by itself.
   */
  async linkReservation(reservation: string, secret: string): Promise<void> {
    if (!this.store.listForUser || !this.store.persistAs) return;
    const state = (await this.find(reservation))?.state;
    if (state?.kind !== RESERVED) return;
    const ttl = state.expiresAt - this.clock.now();
    await this.store.persistAs(this.keyOf(secret), state, ttl);
  }

  async validate(accessToken: string): Promise<AuthContext<TPayload> | null> {
    let key = this.keyOf(accessToken);
    let state: (CredentialState & TPayload) | null | undefined = this.validated?.get(
      key,
      this.clock.now(),
    );
    // Only a state read by THIS call is handed to `touch`: a cached one may
    // predate a revocation made elsewhere, and a store writing it back whole
    // (Redis) would resurrect the token.
    let fresh = false;
    if (!state) {
      fresh = true;
      const epoch = this.validated?.epoch;
      const found = await this.retrieveUnlessDenied(accessToken, key);
      if (!found) return null;
      ({ key, state } = found);
      if (state.expiresAt <= this.clock.now()) return null;
      if (!isAccess(state)) return null;
      // Not when a revocation ran while this one was reading.
      if (this.validated && this.validated.epoch === epoch) {
        this.validated.set(key, state, this.clock.now());
      }
    } else if (state.expiresAt <= this.clock.now()) {
      this.validated!.delete(key);
      return null;
    }

    if (this.seenEvery !== undefined && this.store.touch) {
      const now = this.clock.now();
      if (state.lastSeenAt == null || now - state.lastSeenAt >= this.seenEvery) {
        // Before the write: `validateCache` holds this state for the next requests.
        state.lastSeenAt = now;
        // Awaited, as fire-and-forget would race the response. A state just
        // read is passed along so a store can skip re-reading it.
        try {
          await this.store.touch(key, now, fresh ? state : undefined);
          this.touchFailed = false;
        } catch (error) {
          // A database that cannot be written now still answers a valid sign-in.
          if (!this.touchFailed) console.error("[aooth] lastSeenAt could not be written:", error);
          this.touchFailed = true;
        }
      }
    }

    // Surface the credential's typed payload fields by name (excludes envelope
    // internals like parentCredentialId); the base read-fields win any clash.
    // `credentialId` (a SHA-256 of the token) is computed on first read.
    const ctx = {
      ...credentialPayloadOf<TPayload>(state),
      userId: state.userId,
      method: this.method,
      kind: credentialKindOf(state.metadata),
      credentialId: "",
      // Legacy tokens predating sessionId fall back to the token fingerprint —
      // the SAME fallback listSessions uses, so "this device" matching holds.
      sessionId: state.sessionId ?? this.fingerprintOfKey(key),
      expiresAt: state.expiresAt,
    } as AuthContext<TPayload>;
    const scope = state.metadata?.scope;
    // A payload field of that name wins (a column left unset reads as `null`).
    if (scope !== undefined) ctx.scope ??= scope;
    // A hashed row key IS the fingerprint; otherwise compute it on first read.
    if (key !== accessToken) ctx.credentialId = key;
    else lazyCredentialId(ctx, accessToken);
    return ctx;
  }

  /**
   * The stored state of `accessToken` unless the orchestrator's denylist has
   * it — both looked up concurrently (one round trip on remote stores).
   */
  private async retrieveUnlessDenied(
    accessToken: string,
    key: string,
  ): Promise<Found<TPayload> | null> {
    const retrieving = this.find(accessToken, key);
    if (!this.denylist) return await retrieving;
    // Handled at once: a store failure settling while the denylist is still
    // awaited must not surface as an unhandled rejection.
    retrieving.catch(() => {});
    if (await this.denylist.has(accessToken)) return null;
    return await retrieving;
  }

  // ── Token ↔ store key (`tokens.hashAtRest`) ──

  /**
   * The store key a token's row lives under: its SHA-256 when hashing, else the
   * token. What is no text (a JSON body can hold anything) is no token: `""`.
   */
  private keyOf(token: string): string {
    if (typeof token !== "string") return "";
    return this.hashAtRest ? fingerprint(token) : token;
  }

  /** `credentialId` (the token's SHA-256) of a stored row, from its store key. */
  private fingerprintOfKey(key: string): string {
    return this.hashAtRest && HASHED_KEY.test(key) ? key : fingerprint(key);
  }

  /** Persist a new credential; returns the token the client will hold. */
  private async put(state: CredentialState & TPayload, ttl: number | undefined): Promise<string> {
    if (!this.hashAtRest && !this.generateToken) return await this.store.persist(state, ttl);
    const token = this.generateToken?.() ?? randomBytes(32).toString("base64url");
    await this.store.persistAs!(this.keyOf(token), state, ttl);
    return token;
  }

  /**
   * Look a token up: by its store key, and — under `hashAtRest: 'migrate'` —
   * by the token itself for a row written before hashing was enabled.
   */
  private async find(token: string, key = this.keyOf(token)): Promise<Found<TPayload> | null> {
    const state = await this.store.retrieve(key);
    if (state) return { key, state };
    if (!this.mayBeLegacyKey(token)) return null;
    const legacy = await this.store.retrieve(token);
    return legacy ? { key: token, state: legacy } : null;
  }

  /**
   * `'migrate'`: may `token` be a row written before hashing, stored under
   * the token itself? Never for a hash-shaped value — that is what a database
   * read yields, and accepting it would turn a leaked row key into a session.
   */
  private mayBeLegacyKey(token: string): boolean {
    return (
      this.hashAtRest === "migrate" &&
      typeof token === "string" &&
      !HASHED_KEY.test(token) &&
      !/\s/.test(token) &&
      this.isLegacyToken(token)
    );
  }

  async refresh(refreshToken: string, opts?: RefreshCallOptions<TPayload>): Promise<RefreshResult> {
    const now = this.clock.now();

    this.closeGraceWindows(now);
    const found = await this.find(refreshToken);
    const oldState = found?.state;
    if (!found || !oldState) {
      // A single-use token is gone from the store (or denylisted) once redeemed;
      // this process may still know what became of it.
      const consumed = this.lookupConsumedRefresh(refreshToken);
      if (!consumed) throw new AuthError("INVALID_TOKEN");
      await opts?.guard?.(consumed.state);
      return await this.representConsumed(consumed, refreshToken, now);
    }
    if (oldState.kind !== "refresh") {
      throw new AuthError("INVALID_TOKEN", "Token is not a refresh credential");
    }

    // Caller-level gate (e.g. authz client binding) — before ANY rotation or
    // reuse response, so a rejected caller leaves the family untouched.
    await opts?.guard?.(oldState);

    const rotation = this.rotationOf(oldState);
    switch (rotation) {
      case "none":
        // Issue new access only; keep the refresh token in place.
        return await this.refreshNone(oldState, refreshToken, found.key, now);
      case "always":
      case "sliding": {
        // Fixed ceiling (`always`) keeps the family's expiry, `sliding` moves it.
        const preserveExpiry = rotation === "always";
        // A stateless store cannot mark an issued token: the token is
        // single-use there, with a grace window of this process only.
        return this.store.listForUser
          ? await this.rotateWithGrace(oldState, refreshToken, found.key, now, preserveExpiry)
          : await this.rotateSingleUse(oldState, refreshToken, found.key, now, preserveExpiry);
      }
      default: {
        // Exhaustiveness guard — surfaces an explicit error if a new rotation
        // mode is added to RefreshConfig without updating this switch.
        const _exhaustive: never = rotation;
        throw new AuthError("INVALID_CONFIG", `Unknown rotation: ${String(_exhaustive)}`);
      }
    }
  }

  private async refreshNone(
    oldState: CredentialState & TPayload,
    refreshToken: string,
    key: string,
    now: number,
  ): Promise<RefreshResult> {
    const newAccess = await this.issueAccessFromRefresh(oldState, now);
    await this.assertStillLive(key, [newAccess.token]);
    return {
      accessToken: newAccess.token,
      accessExpiresAt: newAccess.expiresAt,
      refreshToken,
      refreshExpiresAt: oldState.expiresAt,
      userId: oldState.userId,
    };
  }

  /**
   * The rotation of a credential's family. Its mint-time stamp wins over the
   * instance config (per-mint families are stamped `"always"` — their ceiling
   * must never slide). Without either, only per-mint families can exist in the
   * store, so the no-config fallback is the same fixed-ceiling semantics —
   * there is no instance ttl to slide by anyway.
   */
  private rotationOf(state: Pick<CredentialState, "metadata">): "none" | "always" | "sliding" {
    return (
      state.metadata?.refreshRotation ??
      (this.refreshConfig ? (this.refreshConfig.rotation ?? "sliding") : "always")
    );
  }

  /**
   * When the session of a refresh token is over, whatever its holder does: no
   * access token of it lives longer. `Infinity` under `sliding`, where the
   * refresh token only says when an unused session ends.
   */
  private fixedEndOf(refresh: Pick<CredentialState, "metadata" | "expiresAt">): number {
    return this.rotationOf(refresh) === "sliding" ? Infinity : refresh.expiresAt;
  }

  /** The family's grace window: its mint-time stamp, else the instance's, else the default. */
  private graceMsOf(state: CredentialState): number {
    return (
      state.metadata?.rotationGraceMs ??
      this.refreshConfig?.rotationGraceMs ??
      DEFAULT_ROTATION_GRACE_MS
    );
  }

  /**
   * Rotation on a store that cannot mark a token rotated, for `sliding` and
   * `always`: consume the old token, then mint. What it became is kept in this
   * process ({@link representConsumed}); another instance only finds the token
   * consumed and refuses it.
   */
  private async rotateSingleUse(
    oldState: CredentialState & TPayload,
    refreshToken: string,
    key: string,
    now: number,
    preserveExpiry: boolean,
  ): Promise<RefreshResult> {
    // Recorded BEFORE the first await: of concurrent refreshes with one token
    // only one goes on in this process, the others wait for its pair. Across
    // instances the denylist decides (`consume`).
    const earlier = this.lookupConsumedRefresh(refreshToken);
    if (earlier) return await this.representConsumed(earlier, refreshToken, now);
    this.sweepConsumedRefreshes();
    const entry: ConsumedRefresh<TPayload> = { state: oldState, rotatedAt: now, windowEnd: 0 };
    entry.pair = this.consumeAndMint(entry, refreshToken, key, preserveExpiry);
    this.consumedRefreshes.set(refreshToken, entry);
    return { ...(await entry.pair) };
  }

  private async consumeAndMint(
    entry: ConsumedRefresh<TPayload>,
    refreshToken: string,
    key: string,
    preserveExpiry: boolean,
  ): Promise<RefreshResult> {
    const { state, rotatedAt } = entry;
    try {
      if (!(await this.store.consume(key))) throw new AuthError("INVALID_TOKEN");
      const pair = await this.mintRotatedPair(state, refreshToken, rotatedAt, preserveExpiry);
      const graceMs = this.graceMsOf(state);
      // Not past the access token's life: see `representConsumed`.
      if (graceMs > 0) entry.windowEnd = Math.min(rotatedAt + graceMs + 1, pair.accessExpiresAt);
      this.graceWindows.set(refreshToken, entry);
      return pair;
    } catch (err) {
      this.consumedRefreshes.delete(refreshToken);
      throw err;
    }
  }

  /**
   * A token this process consumed is presented again. Within the grace window,
   * while the pair it became is alive: that same pair, as
   * {@link rotateWithGrace} answers. A revoked access token means the session
   * was ended (a logout may know no other token of it): refused. Otherwise
   * `always` treats it as reuse; `sliding` only refuses it: a store that cannot
   * list sessions would end all of the user's for one lost response.
   */
  private async representConsumed(
    consumed: ConsumedRefresh<TPayload>,
    refreshToken: string,
    now: number,
  ): Promise<RefreshResult> {
    const { state, rotatedAt } = consumed;
    const pair = await consumed.pair;
    if (pair && now < consumed.windowEnd) {
      if ((await this.find(pair.accessToken)) === null) throw new AuthError("INVALID_TOKEN");
      if ((await this.find(pair.refreshToken!)) !== null) {
        this.reportGraceHit(state, rotatedAt);
        return { ...pair };
      }
    }
    if (this.rotationOf(state) !== "always") throw new AuthError("INVALID_TOKEN");
    this.consumedRefreshes.delete(refreshToken);
    return await this.respondToRefreshReuse({
      userId: state.userId,
      sessionId: state.sessionId,
      issuedAt: state.issuedAt,
      expiresAt: state.expiresAt,
      rotatedAt,
    });
  }

  /**
   * Call a notification hook. One that fails (it may be async) is logged: it
   * must stop neither a revocation nor a refresh.
   */
  private notify(name: string, call: () => unknown): void {
    const failed = (error: unknown) => console.error(`[aooth] ${name} failed:`, error);
    try {
      Promise.resolve(call()).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  private reportEnded(ended: SessionsEnded): void {
    this.notify("onSessionsEnded", () => this.onSessionsEnded?.(ended));
  }

  private reportGraceHit(state: CredentialState, rotatedAt: number): void {
    const envelope: CredentialState = {
      userId: state.userId,
      issuedAt: state.issuedAt,
      expiresAt: state.expiresAt,
      kind: "refresh",
      rotatedAt,
      ...(state.sessionId != null && { sessionId: state.sessionId }),
    };
    this.notify("refresh.onRotationGraceHit", () =>
      this.refreshConfig?.onRotationGraceHit?.(envelope),
    );
  }

  /**
   * Shared rotation-with-grace mechanism for `sliding` and `always` on stateful
   * stores. The first rotation keeps the old refresh valid and stamps
   * `rotatedAt` + the {@link CredentialState.successor} pair on it — only while
   * it carries no stamp yet, so of several refreshes at the same moment one
   * goes on and the others are answered as re-presentations. Within the
   * grace window a re-presentation **re-delivers that same pair verbatim** —
   * idempotent, minting nothing, with no liveness side effects (no expiry
   * slide, no `lastSeenAt`) — so a captured stale token teaches an attacker
   * nothing beyond capturing the original rotation response, and a multi-tab
   * race converges on one successor. Beyond grace — or once the successor has
   * itself been rotated or revoked (superseded) — the re-presentation is
   * treated as theft. `preserveExpiry` selects fixed-ceiling (`always`) vs
   * sliding (`sliding`) expiry for the new refresh token; the family's
   * mint-time `metadata.rotationGraceMs` (when stamped) wins over the instance
   * window, and a window of `0` is strict single-use.
   */
  private async rotateWithGrace(
    oldState: CredentialState & TPayload,
    refreshToken: string,
    key: string,
    now: number,
    preserveExpiry: boolean,
  ): Promise<RefreshResult> {
    const graceMs = this.graceMsOf(oldState);

    // First rotation: nothing to validate against the grace window yet.
    if (typeof oldState.rotatedAt !== "number") {
      const pair = await this.mintRotatedPair(oldState, refreshToken, now, preserveExpiry);
      if (await this.markRotated(oldState, refreshToken, key, now, pair)) return pair;
      // Another refresh marked the row first, or a revocation deleted it: this
      // pair must not live on. A marked row answers by the grace window.
      await this.dropMinted([pair.accessToken, pair.refreshToken!]);
      const current = await this.find(refreshToken);
      if (typeof current?.state.rotatedAt !== "number") throw new AuthError("INVALID_TOKEN");
      return await this.rotateWithGrace(
        current.state,
        refreshToken,
        current.key,
        now,
        preserveExpiry,
      );
    }

    // Both theft paths below (out-of-window, and superseded successor) respond
    // to the same reuse of the same rotated token — one envelope, two guards.
    const reuse = {
      userId: oldState.userId,
      sessionId: oldState.sessionId,
      issuedAt: oldState.issuedAt,
      expiresAt: oldState.expiresAt,
      rotatedAt: oldState.rotatedAt,
    };

    // Re-presentation of an already-rotated refresh. Outside the window — or
    // under a strict `0` window — it is indistinguishable from an attacker
    // replay: theft suspected.
    if (graceMs <= 0 || now - oldState.rotatedAt > graceMs) {
      return await this.respondToRefreshReuse(reuse);
    }

    // Within grace — but only while the family is still parked on the
    // successor this rotation minted. A missing or itself-rotated successor
    // means the client already moved on (or the row predates successor
    // tracking): the presented token is superseded and dead regardless of the
    // window, so a re-presentation can only be a replay.
    // An encrypted (hashAtRest) pair opens only with the presented token.
    const successor =
      oldState.successor === undefined
        ? undefined
        : this.openSuccessor(oldState.successor, refreshToken);
    const successorState =
      successor === undefined ? null : ((await this.find(successor.refreshToken))?.state ?? null);
    if (
      successor === undefined ||
      successorState === null ||
      typeof successorState.rotatedAt === "number"
    ) {
      return await this.respondToRefreshReuse(reuse);
    }

    // Grace hit: idempotent re-delivery of the successor pair. A re-delivery
    // is not user activity — nothing is minted, no state changes, the sliding
    // window does not extend and `lastSeenAt` is not stamped.
    this.reportGraceHit(oldState, oldState.rotatedAt);
    return {
      accessToken: successor.accessToken,
      accessExpiresAt: successor.accessExpiresAt,
      refreshToken: successor.refreshToken,
      refreshExpiresAt: successor.refreshExpiresAt,
      userId: oldState.userId,
    };
  }

  // The validate cache is evicted before AND after the store write: a
  // validation that starts while the write is in flight can still read the
  // old state, and must neither stay cached nor be cached after it.
  async revoke(token: string): Promise<void> {
    await this.revokeKey(this.keyOf(token));
    // A row written before hashing was enabled lives under the token itself.
    if (this.mayBeLegacyKey(token)) await this.revokeKey(token);
  }

  /** Revoke the row stored under `key` (a store key, as `listForUser` returns it). */
  private async revokeKey(key: string): Promise<void> {
    this.validated?.delete(key);
    try {
      await this.store.revoke(key);
    } finally {
      this.validated?.delete(key);
    }
  }

  async revokeAllForUser(userId: string): Promise<number> {
    this.validated?.deleteUser(userId);
    let revoked = 0;
    try {
      const listForUser = this.store.listForUser?.bind(this.store);
      revoked = await this.store.revokeAllForUser(userId);
      // Stateless stores bump an epoch instead — repeating would only move it.
      // Stateful: repeat until a listing finds nothing, see {@link sweepUntilEmpty}.
      if (!listForUser) return revoked;
      for (let pass = 1; (await listForUser(userId)).length > 0; pass++) {
        revoked += await this.store.revokeAllForUser(userId);
        if (pass >= MAX_REVOKE_PASSES) throw revocationDidNotConverge();
      }
      return revoked;
    } finally {
      this.validated?.deleteUser(userId);
      if (revoked > 0) this.reportEnded({ userId });
    }
  }

  async listForUser(userId: string): Promise<Array<AuthContext<TPayload>>> {
    if (!this.store.listForUser) return [];
    const all = await this.store.listForUser(userId);
    return all.filter(isAccess).map((entry) => ({
      ...credentialPayloadOf<TPayload>(entry),
      userId: entry.userId,
      method: this.method,
      kind: credentialKindOf(entry.metadata),
      credentialId: this.fingerprintOfKey(entry.token),
      sessionId: this.sessionKeyOf(entry),
      expiresAt: entry.expiresAt,
    }));
  }

  /**
   * Session-grouping key for a stored credential entry (its store key
   * attached): its stored `sessionId`, or the token fingerprint for legacy
   * rows predating sessionId (so they surface as singleton sessions) — the
   * same fallback `validate()` applies, so "this device" matching holds.
   */
  private sessionKeyOf(entry: CredentialState & TPayload & { token: string }): string {
    return entry.sessionId ?? this.fingerprintOfKey(entry.token);
  }

  /**
   * List the user's active sessions, one row per token family (access +
   * refresh + every rotation collapsed by `sessionId`). Newest first by
   * `lastSeenAt` (or `createdAt` when activity isn't tracked). Returns `[]` for
   * stores that can't enumerate (stateless JWT/encapsulated). Pass `enrich` to
   * map each row through a {@link SessionEnricher} (device/location labels).
   */
  async listSessions(
    userId: string,
    opts?: { enrich?: SessionEnricher; kind?: string | string[] },
  ): Promise<SessionInfo[] | EnrichedSession[]> {
    if (!this.store.listForUser) return [];
    const all = await this.store.listForUser(userId);

    // Group every credential of the user into its session family.
    const families = new Map<string, Array<CredentialState & TPayload & { token: string }>>();
    for (const entry of all) {
      const key = this.sessionKeyOf(entry);
      const bucket = families.get(key);
      if (bucket) bucket.push(entry);
      else families.set(key, [entry]);
    }

    const sessions: SessionInfo[] = [];
    for (const [sessionId, entries] of families) {
      let createdAt = Infinity;
      let lastSeenAt: number | undefined;
      let refreshExpiresAt: number | undefined;
      let accessExpiresAt: number | undefined;
      let metadata: CredentialMetadata | undefined;
      for (const e of entries) {
        if (e.kind !== "refresh" && !isAccess(e)) continue;
        if (e.issuedAt < createdAt) createdAt = e.issuedAt;
        if (
          typeof e.lastSeenAt === "number" &&
          (lastSeenAt === undefined || e.lastSeenAt > lastSeenAt)
        ) {
          lastSeenAt = e.lastSeenAt;
        }
        if (e.kind === "refresh") {
          // A rotated-out token is no sign of life: its successor is.
          if (typeof e.rotatedAt === "number") continue;
          if (refreshExpiresAt === undefined || e.expiresAt > refreshExpiresAt) {
            refreshExpiresAt = e.expiresAt;
          }
        } else if (accessExpiresAt === undefined || e.expiresAt > accessExpiresAt) {
          accessExpiresAt = e.expiresAt;
        }
        // First non-empty metadata wins — all family members carry the same
        // login-time metadata (copied forward on rotation).
        if (!metadata && e.metadata) metadata = e.metadata;
      }
      // The rows of a sliding session expire one after the other, the sign-in's
      // among them: its time is in the session id. Not later than the oldest row
      // — such an id was not made at the sign-in (an app's own UUIDv7).
      const signedInAt = timeOfSessionId(sessionId);
      if (signedInAt !== undefined && signedInAt < createdAt) createdAt = signedInAt;
      // Only rotated-out rows left: the current tokens were revoked one by one.
      const expiresAt = refreshExpiresAt ?? accessExpiresAt;
      if (expiresAt === undefined) continue;
      // Semantic kind of the family (stamped at mint, carried in `metadata`).
      // Filter HERE, against the raw rows — the SessionInfo deliberately drops
      // payload/attenuation, so kind can't be recovered downstream.
      const kind = credentialKindOf(metadata);
      if (!matchesSessionKind(kind, opts?.kind)) continue;
      sessions.push({
        sessionId,
        userId,
        createdAt: createdAt === Infinity ? this.clock.now() : createdAt,
        // Refresh outlives access; prefer its expiry as the session's lifetime.
        expiresAt,
        ...(lastSeenAt !== undefined && { lastSeenAt }),
        ...(metadata && { metadata }),
        ...(kind !== "session" && { kind }),
      });
    }

    sessions.sort((a, b) => (b.lastSeenAt ?? b.createdAt) - (a.lastSeenAt ?? a.createdAt));

    if (!opts?.enrich) return sessions;
    const enrich = opts.enrich;
    // enrich may be sync or async — normalize so Promise.all is well-typed.
    return Promise.all(sessions.map((s) => Promise.resolve(enrich(s))));
  }

  /**
   * Whether the store can enumerate a user's credentials — i.e. whether
   * {@link listSessions}, {@link revokeSession} and {@link revokeOtherSessions}
   * act at all. `false` for stateless stores (JWT, encapsulated), where those
   * are no-ops and {@link revokeAllForUser} is the only bulk revocation.
   */
  get canEnumerateSessions(): boolean {
    return this.store.listForUser !== undefined;
  }

  /**
   * Revoke a single session — every token in its family (access + refresh +
   * rotations). No-op for stores that can't enumerate. Other sessions keep
   * validating.
   */
  async revokeSession(userId: string, sessionId: string): Promise<void> {
    await this.sweepUntilEmpty(userId, (key) => key === sessionId);
  }

  /**
   * Revoke the session that `token` belongs to: an access token, or a refresh
   * token, also one that was replaced while the store still has its row. An
   * unknown token is a no-op. On a store that can't enumerate only the token
   * itself is revoked.
   */
  async revokeSessionOf(token: string): Promise<void> {
    const found = await this.find(token);
    if (!found) return await this.revoke(token);
    const { userId } = found.state;
    const sessionId = this.sessionKeyOf({ ...found.state, token: found.key });
    await this.revokeSession(userId, sessionId);
    await this.revoke(token);
    if (!this.canEnumerateSessions) this.reportEnded({ userId, sessionId });
  }

  /**
   * Revoke every session for the user EXCEPT `keepSessionId` ("log out
   * everywhere else"). Returns the number of distinct sessions revoked. No-op
   * (returns 0) for stores that can't enumerate.
   */
  async revokeOtherSessions(userId: string, keepSessionId: string): Promise<number> {
    const matches = (key: string) => key !== keepSessionId;
    return (await this.sweepUntilEmpty(userId, matches, { userId, keptSessionId: keepSessionId }))
      .size;
  }

  /**
   * Revoke every credential of `userId` whose session key matches, repeating
   * list-then-delete until a listing finds no match; returns the distinct
   * session keys revoked. No-op on stores that can't enumerate.
   *
   * Paired with the post-mint check ({@link markRotated}, or
   * {@link assertStillLive}), this closes the race with refreshes in flight. A
   * refresh checks the row it was minted from AFTER persisting its new rows,
   * and revokes them if that row is gone. So a row surviving the final (empty)
   * listing would have to be minted after that listing off a parent still alive
   * after it — a parent that, not being listed, was itself minted after it, and
   * so on down a chain that must start at a row that existed before the
   * listing: a contradiction.
   * Typically two passes (the second finds nothing); capped, failing loudly
   * rather than spinning against a refresh loop.
   *
   * What was ended is reported as `ended`, or without it session by session —
   * also when a later pass fails: a logout does not repeat the call.
   */
  private async sweepUntilEmpty(
    userId: string,
    matches: (sessionKey: string) => boolean,
    ended?: SessionsEnded,
  ): Promise<Set<string>> {
    const revoked = new Set<string>();
    const listForUser = this.store.listForUser?.bind(this.store);
    if (!listForUser) return revoked;
    try {
      for (let pass = 0; ; pass++) {
        const revokes: Array<Promise<void>> = [];
        for (const entry of await listForUser(userId)) {
          // Computed once per entry: it hashes the token for legacy rows.
          const key = this.sessionKeyOf(entry);
          if (!matches(key)) continue;
          // Nobody was signed in with a reservation.
          if (entry.kind !== RESERVED) revoked.add(key);
          revokes.push(this.revokeKey(entry.token));
        }
        if (revokes.length === 0) return revoked;
        await Promise.all(revokes);
        if (pass >= MAX_REVOKE_PASSES) throw revocationDidNotConverge();
      }
    } finally {
      if (ended && revoked.size > 0) this.reportEnded(ended);
      if (!ended) for (const sessionId of revoked) this.reportEnded({ userId, sessionId });
    }
  }

  /**
   * Derive a stable 32-byte key from this credential's underlying store secret,
   * domain-separated by `label`. Lets adjacent subsystems (e.g. workflow-state
   * encryption) reuse the auth secret without managing a second one. Throws if
   * the store has no reusable symmetric secret (stateful/asymmetric) — callers
   * should then require an explicit secret.
   */
  deriveStateKey(label = "wf-state"): Buffer {
    if (!this.store.deriveSubkey) {
      throw new AuthError(
        "INVALID_CONFIG",
        "credential store has no reusable secret; provide an explicit wfStateSecret",
      );
    }
    return this.store.deriveSubkey(label);
  }

  /**
   * `maxConcurrent` for a sign-in into `sessionId`: counts the user's OTHER
   * ordinary sessions, so a credential added to a session the user already has
   * takes no further place. See {@link AuthCredentialOptions.onLimit} for which.
   */
  private async enforceConcurrencyLimit(userId: string, sessionId: string): Promise<void> {
    if (!this.store.listForUser || this.maxConcurrent === undefined) return;

    if (this.onLimit === "reject") {
      const active = new Set(
        (await this.listForUser(userId))
          .filter((c) => c.kind === "session")
          .map((c) => c.sessionId),
      );
      active.delete(sessionId);
      if (active.size < this.maxConcurrent) return;
      throw new AuthError("MAX_CONCURRENT_REACHED", undefined, {
        userId,
        limit: this.maxConcurrent,
        active: active.size,
      });
    }

    const others = (await this.listSessions(userId)).filter((s) => s.sessionId !== sessionId);
    if (others.length < this.maxConcurrent) return;
    // 'evict-oldest': end whole sessions, the earliest sign-in first.
    const oldest = others
      .toSorted((a, b) => a.createdAt - b.createdAt)
      .slice(0, others.length - this.maxConcurrent + 1);
    const evicted = new Set(oldest.map((s) => s.sessionId));
    await this.sweepUntilEmpty(userId, (key) => evicted.has(key));
  }

  private async issueAccessFromRefresh(
    refreshState: CredentialState & TPayload,
    now: number,
  ): Promise<{ token: string; expiresAt: number }> {
    // A family stamped with a per-mint access ttl (metadata.accessTtl) keeps
    // it across every refresh — the authority fixed at mint time, never the
    // instance default.
    const accessTtl = refreshState.metadata?.accessTtl ?? this.accessTtl;
    const expiresAt = Math.min(now + accessTtl, this.fixedEndOf(refreshState));
    // Carry the credential's typed payload + session forward across rotation
    // (`?? undefined`: a custom store may read an unset field back as `null`).
    const accessState = stateWithPayload<TPayload>(credentialPayloadOf<TPayload>(refreshState), {
      userId: refreshState.userId,
      issuedAt: now,
      expiresAt,
      kind: "access",
      metadata: refreshState.metadata ?? undefined,
      sessionId: refreshState.sessionId ?? undefined,
      ...(this.trackLastSeen && { lastSeenAt: now }),
    });
    const token = await this.put(accessState, expiresAt - now);
    return { token, expiresAt };
  }

  /**
   * Mint a fresh access + refresh pair off an existing refresh credential.
   * `preserveExpiry` keeps the family's original refresh `expiresAt` (a fixed
   * session ceiling, used by `always`); otherwise the new refresh slides to
   * `now + ttl` (used by `sliding`).
   */
  private async mintRotatedPair(
    oldRefreshState: CredentialState & TPayload,
    oldRefreshToken: string,
    now: number,
    preserveExpiry: boolean,
  ): Promise<RefreshResult> {
    // Sliding needs an instance ttl to slide by; fixed-ceiling (`always` — and
    // every no-instance-config redemption) derives everything from the family.
    const slidingTtl = this.refreshConfig?.ttl;
    if (!preserveExpiry && slidingTtl === undefined) {
      throw new AuthError("INVALID_CONFIG", "Refresh not enabled");
    }

    // Fixed-ceiling (`always`) carries the family's original expiry forward;
    // sliding extends to now + ttl. Persist with the *remaining* lifetime so a
    // TTL-evicting store (Redis PX) never resurrects the token past its ceiling.
    const refreshExpiresAt = preserveExpiry ? oldRefreshState.expiresAt : now + slidingTtl!;
    const refreshTtl = preserveExpiry ? Math.max(0, oldRefreshState.expiresAt - now) : slidingTtl!;

    // Carry the credential's typed payload + session forward across rotation.
    const newRefreshState = stateWithPayload<TPayload>(
      credentialPayloadOf<TPayload>(oldRefreshState),
      {
        userId: oldRefreshState.userId,
        issuedAt: now,
        expiresAt: refreshExpiresAt,
        kind: "refresh",
        metadata: oldRefreshState.metadata ?? undefined,
        // Never the token itself: a stateless token holds this state, so it
        // would hold every token before it and grow with each refresh.
        parentCredentialId: fingerprint(oldRefreshToken),
        sessionId: oldRefreshState.sessionId ?? undefined,
        ...(this.trackLastSeen && { lastSeenAt: now }),
      },
    );
    // SEQUENTIAL like issue(): stores need not support concurrent writes on
    // one connection (see the note there).
    const access = await this.issueAccessFromRefresh(oldRefreshState, now);
    const newRefreshToken = await this.put(newRefreshState, refreshTtl);
    return {
      accessToken: access.token,
      accessExpiresAt: access.expiresAt,
      refreshToken: newRefreshToken,
      refreshExpiresAt,
      userId: oldRefreshState.userId,
    };
  }

  /**
   * Mark the old refresh row as rotated and pin the successor pair on it; it
   * stays valid until grace expires (its `expiresAt` is unchanged; grace logic
   * uses `rotatedAt`) and a within-grace re-presentation re-delivers EXACTLY
   * this pair. Runs after the pair is persisted, so the new refresh is durable
   * before the old enters grace. `false` when the row was marked already or is
   * gone — the pair then belongs to nobody.
   */
  private async markRotated(
    oldState: CredentialState & TPayload,
    oldRefreshToken: string,
    oldKey: string,
    now: number,
    pair: RefreshResult,
  ): Promise<boolean> {
    const rotatedState: CredentialState & TPayload = {
      ...oldState,
      rotatedAt: now,
      successor: this.sealSuccessor(
        {
          accessToken: pair.accessToken,
          accessExpiresAt: pair.accessExpiresAt,
          refreshToken: pair.refreshToken!,
          refreshExpiresAt: pair.refreshExpiresAt!,
        },
        oldRefreshToken,
      ),
    };
    if (this.store.markRotated) return await this.store.markRotated(oldKey, rotatedState);
    // A custom store without the conditional write (see `CredentialStore.markRotated`).
    const liveKey = await this.store.update(oldKey, rotatedState);
    return (await this.store.retrieve(liveKey)) !== null;
  }

  /**
   * Post-mint half of the revocation protocol (see {@link sweepUntilEmpty}): after
   * a refresh persisted new credentials, the refresh row it was minted from
   * must still exist. If a revocation deleted it meanwhile, the new
   * credentials belong to a revoked session — revoke them and refuse.
   * (A rotation needs no such read when the store has `markRotated`: that
   * writes only a row that still exists.)
   * Stateful stores only: a stateless refresh consumed (or keeps) a
   * self-contained token, and its revocation epoch already rejects a mint
   * stamped before the revocation.
   */
  private async assertStillLive(oldKey: string, minted: string[]): Promise<void> {
    if (!this.store.listForUser || (await this.store.retrieve(oldKey))) return;
    await this.dropMinted(minted);
    throw new AuthError("INVALID_TOKEN");
  }

  /**
   * Revoke credentials a refresh minted but will not hand out. Best effort: a
   * row left by a failed revoke is unknown to any client, belongs to the same
   * session and goes with it.
   */
  private async dropMinted(minted: string[]): Promise<void> {
    await Promise.allSettled(minted.map((token) => this.revoke(token)));
  }

  /**
   * Under `hashAtRest` the successor pair is stored encrypted with a key
   * derived from the old refresh token — only a holder of that token (the
   * grace-window re-presentation) can read the pair back.
   */
  private sealSuccessor(
    successor: CredentialSuccessorRef,
    oldRefreshToken: string,
  ): CredentialSuccessorRef {
    if (!this.hashAtRest) return successor;
    const key = successorKey(oldRefreshToken);
    return {
      ...successor,
      accessToken: sealToken(key, successor.accessToken),
      refreshToken: sealToken(key, successor.refreshToken),
    };
  }

  /** Inverse of {@link sealSuccessor}; `undefined` when the pair cannot be opened. */
  private openSuccessor(
    successor: CredentialSuccessorRef,
    presentedToken: string,
  ): CredentialSuccessorRef | undefined {
    const sealed =
      successor.accessToken.startsWith(SEALED_PREFIX) ||
      successor.refreshToken.startsWith(SEALED_PREFIX);
    if (!sealed) return successor;
    const key = successorKey(presentedToken);
    const accessToken = openToken(key, successor.accessToken);
    const refreshToken = openToken(key, successor.refreshToken);
    if (accessToken === null || refreshToken === null) return undefined;
    return { ...successor, accessToken, refreshToken };
  }

  /** Drop the pairs whose grace window is over: they are live tokens. */
  private closeGraceWindows(now: number): void {
    for (const [token, entry] of this.graceWindows) {
      if (entry.windowEnd > now) return;
      this.graceWindows.delete(token);
      entry.pair = undefined;
      if (this.rotationOf(entry.state) !== "always") this.consumedRefreshes.delete(token);
    }
  }

  /** Amortized sweep of expired `consumedRefreshes` entries (each size doubling). */
  private sweepConsumedRefreshes(): void {
    if (this.consumedRefreshes.size < this.consumedSweepAt) return;
    const now = this.clock.now();
    for (const [token, entry] of this.consumedRefreshes) {
      if (entry.state.expiresAt <= now) this.consumedRefreshes.delete(token);
    }
    this.consumedSweepAt = Math.max(MIN_SWEEP_SIZE, this.consumedRefreshes.size * 2);
  }

  private lookupConsumedRefresh(token: string): ConsumedRefresh<TPayload> | null {
    const entry = this.consumedRefreshes.get(token);
    if (!entry) return null;
    if (entry.state.expiresAt <= this.clock.now()) {
      this.consumedRefreshes.delete(token);
      return null;
    }
    return entry;
  }

  /**
   * Best-effort theft response for a detected refresh-token reuse. Fires the
   * `onRotationReuse` hook, then revokes per {@link RefreshConfig.reuseResponse}:
   * the compromised token family (`'session'`, default) or every session for
   * the user (`'user'`). Falls back to user-wide revocation when the session
   * can't be targeted (no `sessionId`, or a store that can't enumerate
   * sessions). Always throws `REFRESH_REUSE_DETECTED`.
   */
  private async respondToRefreshReuse(reuse: {
    userId: string;
    sessionId?: string;
    issuedAt: number;
    expiresAt: number;
    rotatedAt?: number;
  }): Promise<never> {
    const envelope: CredentialState = {
      userId: reuse.userId,
      issuedAt: reuse.issuedAt,
      expiresAt: reuse.expiresAt,
      kind: "refresh",
      ...(reuse.sessionId != null && { sessionId: reuse.sessionId }),
      ...(reuse.rotatedAt != null && { rotatedAt: reuse.rotatedAt }),
    };
    this.notify("refresh.onRotationReuse", () => this.refreshConfig?.onRotationReuse?.(envelope));

    const scope = this.refreshConfig?.reuseResponse ?? "session";
    // `revokeSession` needs an enumerable store and a concrete sessionId;
    // without either, fall back to the user-wide cascade so theft never goes
    // un-revoked. `!= null`: a legacy SQL row reads its unset sessionId as `null`.
    if (scope === "session" && reuse.sessionId != null && this.store.listForUser) {
      await this.revokeSession(reuse.userId, reuse.sessionId);
    } else {
      await this.revokeAllForUser(reuse.userId);
    }

    throw new AuthError("REFRESH_REUSE_DETECTED", undefined, {
      userId: reuse.userId,
      ...(reuse.sessionId != null && { sessionId: reuse.sessionId }),
      ...(reuse.rotatedAt != null && { rotatedAt: reuse.rotatedAt }),
    });
  }
}
