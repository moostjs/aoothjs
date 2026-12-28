import { randomUUID } from "node:crypto";
import { credentialPayloadOf } from "../credential/payload";
import { AuthError } from "../errors";
import type {
  CredentialMetadata,
  CredentialState,
  CredentialSuccessorRef,
} from "../credential/types";
import type { CredentialStore } from "../stores/store";
import { type Clock, defaultClock } from "../utils/clock";
import { ExpiredRowSweeper } from "./expired-rows";
import { isText } from "./is-text";

// Durable authorization-server stores (AUTH-SERVER.md §4.3) — same atscript-db
// adapter pattern as `CredentialStoreAtscriptDb` below.
export * from "./authz-stores";

/**
 * Persisted row shape — mirrors `AoothAuthCredential` from
 * `./auth-credential.as`. Re-declared here as a plain TS type so consumers can
 * use the adapter without running the atscript build (and so `@aooth/auth`
 * doesn't need to depend on `@atscript/typescript` at build time). When you DO
 * wire the `.as` model, the shapes match by construction.
 *
 * The consumer's typed payload `TPayload` (the root fields they add to their
 * `extends AoothAuthCredential` model) is intersected flat — those become real
 * typed columns, replacing the dropped free-form `claims` blob.
 *
 * There is NO `metadata` envelope column: credential metadata is
 * consumer-declared (a fully-typed `@db.json` field on the extending model,
 * marked `@aooth.auth.metadata`) and mapped dynamically through the
 * `metadataField` option below.
 */
export type AuthCredentialRow<TPayload extends object = object> = {
  token: string;
  userId: string;
  issuedAt: number;
  expiresAt: number;
  kind?: string;
  parentCredentialId?: string;
  rotatedAt?: number;
  successor?: CredentialSuccessorRef;
  sessionId?: string;
  lastSeenAt?: number;
} & TPayload;

/**
 * The row's own columns (what {@link stateToRow} writes) — never a metadata
 * column. A `Record` over the row's keys, so a new column must be listed here.
 */
const ROW_COLUMNS: Record<keyof AuthCredentialRow, true> = {
  token: true,
  userId: true,
  issuedAt: true,
  expiresAt: true,
  kind: true,
  parentCredentialId: true,
  rotatedAt: true,
  successor: true,
  sessionId: true,
  lastSeenAt: true,
};

/**
 * Structural surface of `AtscriptDbTable` covering exactly the methods this
 * adapter calls. Kept loose to avoid pulling `@atscript/db` types into the
 * `@aooth/auth` public surface — consumers pass `db.getTable(AoothAuthCredential)`
 * directly and TypeScript matches by-shape.
 */
export interface AuthCredentialTable<TPayload extends object = object> {
  insertOne(row: AuthCredentialRow<TPayload>): Promise<{ insertedId: unknown }>;
  findOne(query: { filter: Record<string, unknown> }): Promise<AuthCredentialRow<TPayload> | null>;
  findMany(query: {
    filter?: Record<string, unknown>;
    controls?: Record<string, unknown>;
  }): Promise<AuthCredentialRow<TPayload>[]>;
  /**
   * Replace the row whose `token` (PK) matches. Never inserts: `update` relies
   * on an unknown token matching nothing, so a revoked token is not
   * resurrected (atscript-db's `replaceOne` is an UPDATE on every engine).
   */
  replaceOne(
    row: AuthCredentialRow<TPayload>,
  ): Promise<{ matchedCount: number; modifiedCount: number }>;
  deleteOne(idOrPk: unknown): Promise<{ deletedCount: number }>;
  deleteMany(filter: Record<string, unknown>): Promise<{ deletedCount: number }>;
  /**
   * Optional PK-addressed patch (atscript-db's `updateOne`): lets `touch`
   * stamp `lastSeenAt` without re-reading the row. Never inserts.
   */
  updateOne?(patch: { token: string; lastSeenAt: number }): Promise<unknown>;
  /**
   * Conditional patch (atscript-db's `updateMany`), one atomic statement:
   * `markRotated` patches the row only while its `rotatedAt` is `null` / unset.
   * Optional for hand-rolled tables — without it `markRotated` reads the row
   * and then replaces it, and two refreshes of one token at the same moment can
   * both pass the read.
   */
  updateMany?(
    filter: Record<string, unknown>,
    patch: { rotatedAt?: number; successor?: CredentialSuccessorRef },
  ): Promise<{ matchedCount: number }>;
  /**
   * The table's annotated model (atscript-db's `table.type`). Read once to
   * find the `@aooth.auth.metadata` column when `metadataField` is not given.
   */
  readonly type?: unknown;
}

/** How long an expired row stays without a setting: servers whose clocks differ agree by then. */
const DEFAULT_KEEP_EXPIRED_MS = 24 * 60 * 60_000;

interface CredentialStoreAtscriptDbOptions<TPayload extends object> {
  table: AuthCredentialTable<TPayload>;
  /**
   * Column that persists the envelope's `metadata` — the consumer's
   * `@aooth.auth.metadata` + `@db.json` field on their `extends
   * AoothAuthCredential` model. Default: resolved automatically from
   * `table.type` (see {@link getAoothCredentialMetadataSpec}). `false` = no
   * metadata column (explicit opt-out).
   *
   * Without a column the store FAILS CLOSED: persisting a credential whose
   * metadata carries a per-token restriction (`accessTtl`, `refreshRotation`,
   * `rotationGraceMs`, `credentialKind`, `authzClientId`) throws `AuthError('INVALID_CONFIG')` — dropping
   * it would let e.g. a fixed-lifetime token family slide forever. Other
   * metadata (ip, user agent, label…) is dropped with a one-time warning.
   *
   * A column the row already uses (`token`, `userId`, `issuedAt`, `expiresAt`,
   * `kind`, `parentCredentialId`, `rotatedAt`, `successor`, `sessionId`,
   * `lastSeenAt`) — given here or resolved from `table.type` — throws
   * `AuthError('INVALID_CONFIG')` in the constructor.
   */
  metadataField?: string | false;
  /**
   * How long an expired row stays (ms) before the store deletes it: a few with
   * every hundredth new row. Default: 24 hours. `false` = the store deletes a
   * row only when its token is presented or the sessions of its user are listed.
   * Not a finite number of 0 or more: `AuthError('INVALID_CONFIG')`.
   */
  deleteExpiredAfterMs?: number | false;
  /** Receives configuration warnings. Default: `console.warn`. */
  onWarning?: (message: string) => void;
  /** Optional clock for testability; give it the one of `AuthCredential`. */
  clock?: Clock;
}

/**
 * Metadata keys that carry per-token authority — losing them on a store
 * without a metadata column would silently widen what the token can do.
 */
export const AUTHORITY_METADATA_KEYS = [
  "accessTtl",
  "refreshRotation",
  "rotationGraceMs",
  "credentialKind",
  "authzClientId",
] as const satisfies readonly (keyof CredentialMetadata)[];

/**
 * What an OAuth grant adds to the metadata without need: a column typed by hand
 * may have no field for it, and would refuse the whole row.
 */
const GRANT_METADATA_KEYS = [
  "scope",
  "authzClientName",
  "authzClientHost",
] as const satisfies readonly (keyof CredentialMetadata)[];
type GrantMetadataKey = (typeof GRANT_METADATA_KEYS)[number];

/** Resolved credential-metadata column of a credential model (see {@link getAoothCredentialMetadataSpec}). */
export interface AoothCredentialMetadataSpec {
  /** The `@aooth.auth.metadata` + `@db.json` field, or `undefined`. */
  metadataField: string | undefined;
  /** Non-fatal misconfiguration notes (an annotated field without `@db.json`). */
  warnings: string[];
}

interface StructuralAnnotatedType {
  type?: {
    kind?: string;
    props?: Map<string, StructuralAnnotatedType & { metadata?: { get(key: string): unknown } }>;
    propsPatterns?: unknown[];
    /** Members of an intersection or a union. */
    items?: StructuralAnnotatedType[];
  };
}

/** Whether a JSON column of this type may hold `key`; `true` when that cannot be told. */
function mayHoldKey(annotated: StructuralAnnotatedType | undefined, key: string): boolean {
  const def = annotated?.type;
  if (def?.kind === "intersection" || def?.kind === "union") {
    return !def.items || def.items.some((item) => mayHoldKey(item, key));
  }
  if (def?.kind !== "object" || !def.props) return true;
  return def.props.has(key) || (def.propsPatterns?.length ?? 0) > 0;
}

const specCache = new WeakMap<object, AoothCredentialMetadataSpec>();

/**
 * Find the credential-metadata column of a credential model: the field
 * annotated `@aooth.auth.metadata` (registered by `arbacPlugin`) that also
 * carries `@db.json`. An annotated field without `@db.json` resolves to
 * `undefined` with a warning; more than one annotated field throws. Cached
 * per model.
 */
export function getAoothCredentialMetadataSpec(
  credentialType: unknown,
): AoothCredentialMetadataSpec {
  const typed = credentialType as StructuralAnnotatedType | null;
  const cacheable = typed !== null && typeof typed === "object";
  if (cacheable) {
    const cached = specCache.get(typed);
    if (cached) return cached;
  }
  const spec: AoothCredentialMetadataSpec = { metadataField: undefined, warnings: [] };
  const def = typed?.type;
  if (def?.kind === "object" && def.props) {
    const candidates: Array<{ field: string; json: boolean }> = [];
    for (const [field, prop] of def.props) {
      if (prop.metadata?.get("aooth.auth.metadata")) {
        candidates.push({ field, json: Boolean(prop.metadata.get("db.json")) });
      }
    }
    if (candidates.length > 1) {
      throw new Error(
        `getAoothCredentialMetadataSpec: multiple @aooth.auth.metadata fields declared (${candidates
          .map((c) => c.field)
          .join(", ")}) — keep the annotation on exactly one field.`,
      );
    }
    const [only] = candidates;
    if (only?.json) spec.metadataField = only.field;
    else if (only) {
      spec.warnings.push(
        `@aooth.auth.metadata on field "${only.field}" has no @db.json — credential metadata will not be persisted. Add @db.json to the field.`,
      );
    }
  }
  if (cacheable) specCache.set(typed, spec);
  return spec;
}

/**
 * atscript-db-backed `CredentialStore`.
 *
 * - `persist` generates a random UUID token id, inserts a row. Every hundredth
 *   one also deletes rows that expired long ago (`deleteExpiredAfterMs`).
 * - `retrieve` filters by `{ token }` and rejects rows past `expiresAt`,
 *   deleting the dead row opportunistically.
 * - `revokeAllForUser` uses `deleteMany({ userId })` — one round trip.
 * - `listForUser` uses `findMany({ filter: { userId } })` — native.
 *
 * The store assumes the table is keyed on `token` (matches the shipped
 * `.as` model). Custom tables must keep `token` as PK or override the
 * adapter.
 */
export class CredentialStoreAtscriptDb<
  TPayload extends object = object,
> implements CredentialStore<TPayload> {
  private readonly table: AuthCredentialTable<TPayload>;
  private readonly metadataField: string | undefined;
  private readonly optedOut: boolean;
  private readonly warn: (message: string) => void;
  private readonly clock: Clock;
  private readonly sweeper: ExpiredRowSweeper | undefined;
  private warnedDroppedMetadata = false;
  /** The metadata column is typed without these, and would refuse them. */
  private readonly unkeptKeys: readonly GrantMetadataKey[];
  private warnedUnkeptKeys = false;

  constructor(opts: CredentialStoreAtscriptDbOptions<TPayload>) {
    this.table = opts.table;
    this.clock = opts.clock ?? defaultClock;
    this.warn = opts.onWarning ?? ((message) => console.warn(`[aooth] ${message}`));
    this.optedOut = opts.metadataField === false;
    const keepMs = opts.deleteExpiredAfterMs ?? DEFAULT_KEEP_EXPIRED_MS;
    if (keepMs !== false) {
      // Fail closed: with a negative number live rows would be deleted.
      if (!Number.isFinite(keepMs) || keepMs < 0) {
        throw new AuthError(
          "INVALID_CONFIG",
          `CredentialStoreAtscriptDb: deleteExpiredAfterMs is ${String(keepMs)}. Give a number of milliseconds, 0 or more, or false to delete nothing.`,
        );
      }
      this.sweeper = new ExpiredRowSweeper(opts.table, "token", keepMs);
    }
    if (typeof opts.metadataField === "string") {
      this.metadataField = opts.metadataField;
    } else if (!this.optedOut && opts.table.type !== undefined) {
      const spec = getAoothCredentialMetadataSpec(opts.table.type);
      for (const warning of spec.warnings) this.warn(warning);
      this.metadataField = spec.metadataField;
    }
    // Fail closed: the metadata would be written over that column of every row.
    if (this.metadataField !== undefined && Object.hasOwn(ROW_COLUMNS, this.metadataField)) {
      throw new AuthError(
        "INVALID_CONFIG",
        `CredentialStoreAtscriptDb: metadataField "${this.metadataField}" names a column the credential row already uses (${Object.keys(
          ROW_COLUMNS,
        ).join(", ")}), so the metadata would overwrite it. Give the metadata a column of its own.`,
      );
    }
    const props = (opts.table.type as StructuralAnnotatedType | undefined)?.type?.props;
    const column = this.metadataField === undefined ? undefined : props?.get(this.metadataField);
    this.unkeptKeys = GRANT_METADATA_KEYS.filter((key) => !mayHoldKey(column, key));
  }

  /**
   * No metadata column: refuse a state whose metadata carries per-token
   * authority (fail closed); drop the rest with a one-time warning. A column
   * typed without one of {@link GRANT_METADATA_KEYS} keeps the rest: that one is
   * dropped, with a warning.
   */
  private checkMetadata(state: CredentialState): void {
    if (state.metadata === undefined) return;
    if (this.metadataField !== undefined) {
      const { metadata } = state;
      if (this.warnedUnkeptKeys || !this.unkeptKeys.some((k) => metadata[k] !== undefined)) return;
      this.warnedUnkeptKeys = true;
      this.warn(
        `The metadata column "${this.metadataField}" of the credential model has no field ${this.unkeptKeys
          .map((k) => `"${k}"`)
          .join(
            ", ",
          )}, so what an OAuth grant writes there is not kept: useAuth().getAuthContext()?.scope and the client's name in the list of sessions need these fields. Build the column's type on AoothCredentialMetadataBase, or add them to it, each as an optional string.`,
      );
      return;
    }
    const meta = state.metadata as Record<string, unknown>;
    const lost = AUTHORITY_METADATA_KEYS.filter((k) => meta[k] !== undefined);
    if (lost.length > 0) {
      throw new AuthError(
        "INVALID_CONFIG",
        `CredentialStoreAtscriptDb has no metadata column, so this credential's restrictions (${lost.join(
          ", ",
        )}) would be lost. Declare an @aooth.auth.metadata @db.json field on the credential model (or pass metadataField).`,
      );
    }
    if (!this.optedOut && !this.warnedDroppedMetadata) {
      this.warnedDroppedMetadata = true;
      this.warn(
        "CredentialStoreAtscriptDb has no metadata column — credential metadata (ip, user agent, label…) is not persisted. Declare an @aooth.auth.metadata @db.json field on the credential model, or pass metadataField: false to silence this.",
      );
    }
  }

  async persist(state: CredentialState & TPayload, ttl?: number): Promise<string> {
    const token = randomUUID();
    await this.persistAs(token, state, ttl);
    return token;
  }

  async persistAs(id: string, state: CredentialState & TPayload, ttl?: number): Promise<void> {
    this.checkMetadata(state);
    const expiresAt = typeof ttl === "number" ? this.clock.now() + ttl : state.expiresAt;
    await this.table.insertOne(
      stateToRow(state, id, expiresAt, this.metadataField, this.unkeptKeys),
    );
    await this.sweeper?.afterWrite(this.clock.now());
  }

  async retrieve(token: string): Promise<(CredentialState & TPayload) | null> {
    if (!isText(token)) return null;
    const row = await this.table.findOne({ filter: { token } });
    if (!row) return null;
    if (row.expiresAt <= this.clock.now()) {
      // Lazy GC of an expired row — keeps the table tidy on read.
      await this.table.deleteOne(token).catch(() => {});
      return null;
    }
    return rowToState(row, this.metadataField);
  }

  async consume(token: string): Promise<(CredentialState & TPayload) | null> {
    const state = await this.retrieve(token);
    if (!state) return null;
    // Of concurrent calls only one deletes the row.
    const { deletedCount } = await this.table.deleteOne(token);
    return deletedCount > 0 ? state : null;
  }

  async update(token: string, state: CredentialState & TPayload): Promise<string> {
    if (!isText(token)) return token;
    this.checkMetadata(state);
    if (state.expiresAt <= this.clock.now()) {
      // Parity with the Redis adapter: an update that pushes the credential
      // past expiry is treated as a revoke, not a write of a dead row.
      await this.revoke(token);
      return token;
    }
    // `replaceOne` updates the row keyed by `token` and never inserts, so an
    // unknown (or concurrently revoked) token stays absent — the memory/Redis
    // stores' no-op, without reading the row first.
    await this.table.replaceOne(
      stateToRow(state, token, state.expiresAt, this.metadataField, this.unkeptKeys),
    );
    return token;
  }

  async markRotated(token: string, state: CredentialState & TPayload): Promise<boolean> {
    if (!isText(token)) return false;
    const { rotatedAt, successor } = state;
    if (this.table.updateMany) {
      const { matchedCount } = await this.table.updateMany(
        { token, rotatedAt: null },
        { rotatedAt, successor },
      );
      return matchedCount > 0;
    }
    const row = await this.table.findOne({ filter: { token } });
    if (!row || row.rotatedAt != null) return false;
    const { matchedCount } = await this.table.replaceOne({ ...row, rotatedAt, successor });
    return matchedCount > 0;
  }

  async revoke(token: string): Promise<void> {
    if (isText(token)) await this.table.deleteOne(token);
  }

  async touch(token: string, at: number, state?: CredentialState & TPayload): Promise<void> {
    if (!isText(token)) return;
    if (state && this.table.updateOne) {
      // The caller just read the row: patch the one column (a missing row
      // matches nothing — never resurrected).
      if (state.expiresAt <= this.clock.now()) return;
      await this.table.updateOne({ token, lastSeenAt: at });
      return;
    }
    const row = await this.table.findOne({ filter: { token } });
    if (!row) return;
    if (row.expiresAt <= this.clock.now()) return;
    // replaceOne keeps the adapter portable across engines without a patch op.
    await this.table.replaceOne({ ...row, lastSeenAt: at });
  }

  async revokeAllForUser(userId: string): Promise<number> {
    if (!isText(userId)) return 0;
    const result = await this.table.deleteMany({ userId });
    return result.deletedCount;
  }

  async listForUser(
    userId: string,
  ): Promise<Array<CredentialState & TPayload & { token: string }>> {
    if (!isText(userId)) return [];
    const now = this.clock.now();
    const rows = await this.table.findMany({ filter: { userId } });
    const out: Array<CredentialState & TPayload & { token: string }> = [];
    const expired: string[] = [];
    for (const row of rows) {
      if (row.expiresAt <= now) {
        expired.push(row.token);
        continue;
      }
      out.push({ ...rowToState(row, this.metadataField), token: row.token });
    }
    if (expired.length > 0) {
      await this.table.deleteMany({ token: { $in: expired } }).catch(() => {});
    }
    return out;
  }
}

/**
 * Build the persisted row from a credential state: typed payload columns first
 * (so an envelope field wins a name clash), then the fixed envelope fields and
 * the resolved `token` + `expiresAt`. Shared by `persist` and `update`, which
 * differ only in the `expiresAt` they resolve.
 *
 * The envelope's `metadata` is written to the consumer's `metadataField`
 * column (a dynamic key the static row type can't carry) — only when the
 * field is configured; otherwise metadata is silently not persisted.
 */
function stateToRow<TPayload extends object>(
  state: CredentialState & TPayload,
  token: string,
  expiresAt: number,
  metadataField: string | undefined,
  unkeptKeys: readonly GrantMetadataKey[],
): AuthCredentialRow<TPayload> {
  const row = {
    ...credentialPayloadOf<TPayload>(state),
    token,
    userId: state.userId,
    issuedAt: state.issuedAt,
    expiresAt,
    kind: state.kind,
    parentCredentialId: state.parentCredentialId,
    rotatedAt: state.rotatedAt,
    successor: state.successor,
    sessionId: state.sessionId,
    lastSeenAt: state.lastSeenAt,
  } as AuthCredentialRow<TPayload>;
  if (metadataField !== undefined && state.metadata !== undefined) {
    const metadata = { ...state.metadata };
    for (const key of unkeptKeys) delete metadata[key];
    (row as Record<string, unknown>)[metadataField] = metadata;
  }
  return row;
}

/**
 * Inverse of {@link stateToRow}. The consumer's `metadataField` column maps
 * back onto the envelope's `metadata` — and is excluded from the extracted
 * payload (it is envelope data riding under a consumer-chosen name, not a
 * typed payload field).
 */
function rowToState<TPayload extends object>(
  row: AuthCredentialRow<TPayload>,
  metadataField: string | undefined,
): CredentialState & TPayload {
  // Typed payload columns first (excludes envelope keys + `token`, and the
  // metadata column — skipped, not deleted, which would make the state a slow
  // dictionary-mode object); the explicit envelope assignments below win any
  // clash.
  const state = credentialPayloadOf<CredentialState>(row, metadataField);
  state.userId = row.userId;
  state.issuedAt = row.issuedAt;
  state.expiresAt = row.expiresAt;
  // The DB returns an unset optional column as `null` on SQL engines; treat
  // null as absent (omit it) so the state matches the `field?` contract.
  if (metadataField !== undefined) {
    const metadata = (row as Record<string, unknown>)[metadataField];
    if (metadata != null) state.metadata = metadata as CredentialState["metadata"];
  }
  if (row.kind != null) state.kind = row.kind;
  if (row.parentCredentialId != null) state.parentCredentialId = row.parentCredentialId;
  if (row.rotatedAt != null) state.rotatedAt = row.rotatedAt;
  if (row.successor != null) state.successor = row.successor;
  if (row.sessionId != null) state.sessionId = row.sessionId;
  if (row.lastSeenAt != null) state.lastSeenAt = row.lastSeenAt;
  return state as CredentialState & TPayload;
}
