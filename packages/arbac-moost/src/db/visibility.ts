import {
  effectiveScope,
  getProjectionMode,
  isFieldAllowed,
  needsInheritedConjunction,
} from "@aooth/arbac";
import type { TProjection } from "@aooth/arbac";
import { findAncestorInSet, writableIn, writableViewReadOnlyFields } from "@atscript/db";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import type { ArbacDbScope } from "./as-arbac-db-controller";
import { getOrCreate, hasSelfOrAncestor } from "./helpers";

/**
 * The slice of an atscript-db readable (table / view) the visibility walk
 * reads — a moost-db controller's `this.readable` satisfies it: identifiers
 * (always visible), nav relations (to reach the joined table), the
 * flattened schema (to split `$select` parents by scope) and the field
 * descriptors (atomic JSON columns, the sources of derived, computed and
 * host-computed fields).
 */
export interface VisibilityTableSource {
  primaryKeys: readonly string[];
  preferredId: readonly string[];
  relations?: ReadonlyMap<string, unknown>;
  /**
   * The target table of nav relation `navField` (atscript-db's
   * `readable.relatedTable`); absent / `undefined` → the joined table's
   * identifiers are not exempted.
   */
  relatedTable?(navField: string): VisibilityTableSource | undefined;
  /** Flattened schema (dot-paths) — used to split `$select` parents by scope. */
  flatMap?: ReadonlyMap<string, unknown>;
  /** Navigation field paths — their joined descendants are not own columns. */
  navFields?: ReadonlySet<string>;
  /**
   * The readable's annotated type — the `$with` target registry key and the
   * owner a self-`ref` points at.
   */
  type?: object;
  /**
   * Field descriptors — the fields visible only while their sources are:
   * `derived` marks a `@db.column.derived` field (its source), `computed` a
   * view's `@db.compute` column (its operands and the computed fields it
   * reads through), `hostComputed` a view's `@db.compute.host` field (its
   * inputs — an object input with every path below it).
   */
  fieldDescriptors?: ReadonlyArray<{
    path: string;
    derived?: { sourcePath: string };
    computed?: { operands: readonly string[]; via: readonly string[] };
    hostComputed?: { inputs: readonly string[] };
  }>;
  /**
   * `true` for a `@db.view.writable` view (a table's read model): the fields
   * the view declares itself — join columns, computed and host-computed
   * fields — are never writable.
   */
  isWritable?: boolean;
  /**
   * Paths stored as ONE JSON column (atscript-db's `readable.jsonParents`,
   * relational adapters): visible whole or not at all.
   */
  jsonParents?: ReadonlySet<string>;
}

/** Relation name → the visibility its joined rows obey, or `null` when hidden. */
export type ArbacRelationResolution = ReadonlyMap<string, MetaVisibility | null>;

/**
 * The principal's field-visibility verdict set, assembled once per request
 * (or per `/meta` overlay) and threaded through the pruning walk.
 */
export interface MetaVisibility {
  /**
   * Projection union for this level's own fields. `{}` (the universe) means
   * unrestricted — possible when only a `with` sub-scope restricts anything.
   */
  allowed: TProjection;
  /**
   * Identifier fields reads ALWAYS return regardless of projection (the read
   * path widens `preferredId` back in, and PK addressing requires the key) —
   * hiding them would advertise less than reads deliver and break `/one/:id`.
   */
  alwaysVisible: ReadonlySet<string>;
  /** Relation names declared via `with.<name>` (see {@link collectWithGrantNames}). */
  withGrants: ReadonlySet<string>;
  /**
   * Visibility of a relation's JOINED fields: for a declared relation, the
   * union of its `with.<name>` sub-scopes; for an undeclared one, the
   * caller's own read scopes on the related table (resolved per request —
   * `undefined` when the relation is hidden). The related table's own
   * identifiers are always visible. A path `rel.x.y` is checked as `x.y`
   * against it, recursively. A hand-built visibility without it lets
   * declared paths through unchecked (legacy behavior).
   */
  relation?: (name: string) => MetaVisibility | undefined;
  /**
   * Relations of this level's table. An undeclared one is visible only when
   * the projection union allows its name AND {@link relation} resolves it
   * (the `$with` inherit-target policy); absent → relation names are
   * ordinary projection paths (legacy).
   */
  relationNames?: ReadonlySet<string>;
  /**
   * Precompiled `isFieldAllowed(path, allowed)` — plus the derived-field
   * rule (a `@db.column.derived`, `@db.compute` or `@db.compute.host` field
   * is visible only while every source is).
   * Supplied by {@link buildScopeVisibility}; a hand-built visibility falls
   * back to `isFieldAllowed`.
   */
  isAllowed?: (path: string) => boolean;
  /** The scopes this level was built from (set by {@link buildScopeVisibility}). */
  scopes?: ArbacDbScope[];
  /** The table this level describes, when known (set by {@link buildScopeVisibility}). */
  table?: VisibilityTableSource;
  /**
   * Fields the principal's WRITE ops write (the union of each op's
   * `allowedFields`, or `"all"` when one op is unrestricted — see
   * {@link collectWriteVisibility}). A field that is writable but not
   * read-visible is NOT pruned from `/meta` — it survives with a `db.writeOnly`
   * stamp (type only; rows/projections never carry it), so generic forms and
   * client preflight validators can still SET sealed fields (e.g. credentials
   * behind a read projection). A read-visible field it does not cover is
   * marked `readOnly` in `fields` (see `pruneMetaByVisibility`). Absent (no
   * write grant) → nothing extra survives and nothing is marked `readOnly`.
   */
  writable?: ReadonlySet<string> | "all";
  /**
   * Fields the WRITE scopes pin via `set` (the keys every op that writes
   * them pins — see {@link collectWriteVisibility}). The server overwrites
   * whatever a client sends there, so a forced field is never a write
   * affordance: hidden → pruned from `/meta`; visible → kept, marked
   * `readOnly` in `fields` and stamped `meta.readonly` in the type. A path
   * under a forced key is forced too.
   */
  forced?: ReadonlySet<string>;
  /**
   * Nav relations the WRITE scopes opt into nested writes (union of
   * `nestedWrites`), by path (`books.editor`). A path through relations is
   * writable only when each of them is listed here (and the first
   * covered by {@link writable}) — mirroring the 403 the write endpoints
   * answer for any other nav key. Absent → no relation is writable.
   */
  nestedWrites?: ReadonlySet<string>;
  /**
   * `@db.writable.create` / `.update` fields (top level) no write op of the
   * principal may write: every op that writes one is a write its flag
   * forbids (see {@link collectWriteVisibility}). Never writable — marked
   * `readOnly` when visible, pruned when hidden. A flagged field some op may
   * write is not listed: the served flags let a form decide per mode.
   */
  lifecycleLocked?: ReadonlySet<string>;
}

/**
 * Union the per-scope `projection` whitelists into the single access-control
 * projection used for FIELD-EXISTENCE decisions (`hasField` parity + `/meta`
 * pruning). Returns `undefined` when the union imposes no restriction — no
 * scopes at all, or any scope without a `projection` (a universal grant makes
 * `unionProjections` collapse to the universe `{}`).
 */
export function unionScopeProjection(scopes: ArbacDbScope[]): TProjection | undefined {
  const allowed = effectiveScope(scopes).projection;
  return Object.keys(allowed).length === 0 ? undefined : allowed;
}

/**
 * Relation names any scope explicitly declares via `with.<name>` — those
 * relations are governed by the declared sub-scopes alone (parent authority),
 * and the declaration implies the relation EXISTS for this principal even
 * when the projection union does not name it (see {@link ArbacDbScope.with}).
 */
export function collectWithGrantNames(scopes: ArbacDbScope[]): ReadonlySet<string> {
  return effectiveScope(scopes).withNames;
}

/**
 * The write half of a {@link MetaVisibility} — `writable`, `nestedWrites`,
 * `forced`, `lifecycleLocked` — for the caller's field-writing ops (insert /
 * update / replace; one scopes list per allowed op, never `remove`, which
 * writes no field). A field is writable when ANY op writes it: the union of
 * each op's `allowedFields` (`"all"` absorbs) and `nestedWrites`. A `set` key
 * is forced only when every op that writes it pins it (or an ancestor): an
 * op that writes it freely keeps it writable. No op → no write grant (all
 * absent).
 *
 * `barred[i]`: the top-level fields op `i` never writes — its
 * `@db.writable.*` fields for another write ({@link TablePolicy.unwritableIn}).
 * That op neither writes nor pins them (its `set` skips them); one no op
 * writes is `lifecycleLocked`.
 */
export function collectWriteVisibility(
  ops: ReadonlyArray<ArbacDbScope[]>,
  barred: ReadonlyArray<ReadonlySet<string>> = [],
): Pick<MetaVisibility, "writable" | "nestedWrites" | "forced" | "lifecycleLocked"> {
  if (ops.length === 0) return {};
  const perOp = ops.map((scopes, i) => {
    const { allowedFields, set, nestedWrites } = effectiveScope(scopes);
    const unwritable = barred[i] ?? NO_NAMES;
    const bars = (path: string) => unwritable.size > 0 && hasSelfOrAncestor(unwritable, path);
    const keep = (names: ReadonlySet<string>) =>
      unwritable.size > 0 ? new Set([...names].filter((n) => !bars(n))) : names;
    return {
      bars,
      writable: allowedFields ? keep(allowedFields) : ("all" as const),
      forced: set ? keep(new Set(Object.keys(set))) : NO_NAMES,
      nestedWrites,
    };
  });
  const fields = new Set<string>();
  for (const op of perOp) if (op.writable !== "all") for (const f of op.writable) fields.add(f);
  const writable = perOp.some((op) => op.writable === "all") ? "all" : fields;
  // An op that never writes `path` (no part of it, or its flag bars it).
  const skips = (op: (typeof perOp)[number], path: string) =>
    op.bars(path) || !writesPath(op.writable, path);
  const forced = new Set<string>();
  for (const { forced: keys } of perOp) {
    for (const key of keys) {
      const pinned = perOp.every((op) => hasSelfOrAncestor(op.forced, key) || skips(op, key));
      if (pinned) forced.add(key);
    }
  }
  const locked = new Set<string>();
  for (const set of barred) {
    for (const field of set) if (perOp.every((op) => skips(op, field))) locked.add(field);
  }
  return {
    writable,
    nestedWrites: new Set(perOp.flatMap((op) => [...op.nestedWrites])),
    forced: forced.size > 0 ? forced : undefined,
    lifecycleLocked: locked.size > 0 ? locked : undefined,
  };
}

/** `writable` covers `path`, an ancestor or a descendant of it (any part of it is written). */
function writesPath(writable: ReadonlySet<string> | "all", path: string): boolean {
  if (writable === "all" || hasSelfOrAncestor(writable, path)) return true;
  const prefix = `${path}.`;
  for (const field of writable) if (field.startsWith(prefix)) return true;
  return false;
}

/**
 * Union of write-scope `allowedFields`; `"all"` for field-unrestricted write
 * access; `undefined` without write scopes (no write grant). The whitelist
 * exists only when at least one scope carries an `allowedFields` array —
 * scoped-but-unlisted writes are field-unrestricted. An empty union is an
 * empty set: a write grant that writes no field (beyond the identifiers,
 * the version column and `set`).
 */
export function collectWritableFields(
  scopes: ArbacDbScope[],
  unrestricted: boolean,
): ReadonlySet<string> | "all" | undefined {
  if (unrestricted) return "all";
  if (scopes.length === 0) return undefined;
  return effectiveScope(scopes).allowedFields ?? "all";
}

/**
 * Whether a flattened dot-path field exists for this principal.
 *
 * - A relation declared via `with.<name>` is visible; a path under it
 *   (`rel.x.y`) is checked as `x.y` against its sub-scope visibility.
 * - An undeclared relation of the table (see {@link MetaVisibility.relationNames})
 *   is visible only when the projection allows its name and the caller's own
 *   grant on the related table resolved ({@link MetaVisibility.relation});
 *   paths under it are checked against that grant.
 * - Anything else follows the projection union (and the derived-field rule).
 *
 * So a field a joined table hides is as unknown in a `$with` sub-query as a
 * top-level hidden column is in the main query (no filter/sort value oracle).
 */
export function isMetaFieldVisible(path: string, vis: MetaVisibility): boolean {
  if (vis.alwaysVisible.has(path)) return true;
  const dot = path.indexOf(".");
  const head = dot === -1 ? path : path.slice(0, dot);
  if (vis.withGrants.has(head)) {
    if (dot === -1) return true;
    const sub = vis.relation?.(head);
    return sub ? isMetaFieldVisible(path.slice(dot + 1), sub) : true;
  }
  const allowed = (p: string) =>
    vis.isAllowed ? vis.isAllowed(p) : isFieldAllowed(p, vis.allowed);
  if (vis.relationNames?.has(head)) {
    if (!allowed(head)) return false;
    const sub = vis.relation?.(head);
    if (!sub) return false;
    return dot === -1 || isMetaFieldVisible(path.slice(dot + 1), sub);
  }
  return allowed(path);
}

/** The level of relation `name` when it is visible at `vis` (see {@link isMetaFieldVisible}). */
export function visibleRelation(name: string, vis: MetaVisibility): MetaVisibility | undefined {
  return isMetaFieldVisible(name, vis) ? vis.relation?.(name) : undefined;
}

const NO_NAMES: ReadonlySet<string> = new Set();

// Identifiers per table object (model-derived, stable for its lifetime).
const identifierSetCache = new WeakMap<VisibilityTableSource, ReadonlySet<string>>();

/** PK + `preferredId` of a table — the identifiers reads always return. */
export function identifierSet(table: VisibilityTableSource | undefined): ReadonlySet<string> {
  if (!table) return NO_NAMES;
  return getOrCreate(
    identifierSetCache,
    table,
    () => new Set([...table.primaryKeys, ...table.preferredId]),
  );
}

/** The projection showing only `identifiers`; `undefined` without any (never the universe `{}`). */
export function identifierProjection(identifiers: ReadonlySet<string>): TProjection | undefined {
  if (identifiers.size === 0) return undefined;
  return Object.fromEntries([...identifiers].map((id) => [id, 1 as const]));
}

/**
 * PK + `preferredId` for a controller's table/readable — the
 * {@link MetaVisibility.alwaysVisible} set. Kept for compatibility: the
 * controllers now pass `this.readable` and it is derived there.
 */
export function metaAlwaysVisibleFields(
  _controller: object,
  source: { primaryKeys: readonly string[]; preferredId: readonly string[] },
): ReadonlySet<string> {
  return identifierSet(source);
}

/** What the visibility rules read from a table's schema, derived once per table. */
interface TablePolicy {
  /** Atomic JSON columns (`readable.jsonParents`). */
  json: ReadonlySet<string>;
  /**
   * Derived field → the source paths that must all be visible for it to be
   * (see {@link VisibilityTableSource.fieldDescriptors}).
   */
  derived: ReadonlyMap<string, readonly string[]>;
  /**
   * Fields a write never carries: the {@link derived} ones and a writable
   * view's own fields (`writableViewReadOnlyFields`).
   */
  readOnly: ReadonlySet<string>;
  /**
   * Per write, the top-level fields its `@db.writable.*` flag bars from it
   * (`writableIn`): `.update` ones from an insert, `.create` ones from an
   * update / replace.
   */
  unwritableIn: Readonly<Record<"insert" | "update", ReadonlySet<string>>>;
  /** The table's relation names (`undefined` without a table: legacy). */
  relations: ReadonlySet<string> | undefined;
}

const NO_POLICY: TablePolicy = {
  json: NO_NAMES,
  derived: new Map(),
  readOnly: NO_NAMES,
  unwritableIn: { insert: NO_NAMES, update: NO_NAMES },
  relations: undefined,
};
const tablePolicyCache = new WeakMap<VisibilityTableSource, TablePolicy>();

export function tablePolicy(table: VisibilityTableSource | undefined): TablePolicy {
  if (!table) return NO_POLICY;
  return getOrCreate(tablePolicyCache, table, () => {
    const derived = new Map<string, readonly string[]>();
    for (const fd of table.fieldDescriptors ?? []) {
      if (fd.derived?.sourcePath) derived.set(fd.path, [fd.derived.sourcePath]);
      if (fd.computed) derived.set(fd.path, [...fd.computed.operands, ...fd.computed.via]);
      if (fd.hostComputed) derived.set(fd.path, inputPaths(table, fd.hostComputed.inputs));
    }
    const readOnly = new Set(derived.keys());
    if (table.isWritable === true && table.type) {
      for (const f of writableViewReadOnlyFields(table.type as TAtscriptAnnotatedType)) {
        readOnly.add(f);
      }
    }
    const unwritableIn = { insert: new Set<string>(), update: new Set<string>() };
    for (const [path, entry] of table.flatMap ?? []) {
      const metadata = (entry as Partial<TAtscriptAnnotatedType> | undefined)?.metadata;
      if (path.includes(".") || typeof metadata?.has !== "function") continue;
      if (!writableIn(metadata, "insert")) unwritableIn.insert.add(path);
      if (!writableIn(metadata, "update")) unwritableIn.update.add(path);
    }
    return {
      json: table.jsonParents ?? NO_NAMES,
      derived,
      readOnly,
      unwritableIn,
      relations: table.relations ? new Set(table.relations.keys()) : undefined,
    };
  });
}

/** Whether `write` may set `path` on `table`: no `@db.writable.*` flag bars it ({@link TablePolicy.unwritableIn}). */
export function canSetIn(
  table: VisibilityTableSource | undefined,
  write: "insert" | "update",
): (path: string) => boolean {
  const unwritable = tablePolicy(table).unwritableIn[write];
  return (path) => !hasSelfOrAncestor(unwritable, path);
}

/** Host-field inputs with every path below an object input (its whole subtree must be visible). */
function inputPaths(table: VisibilityTableSource, inputs: readonly string[]): string[] {
  const out = [...inputs];
  if (inputs.length === 0 || !table.flatMap) return out;
  for (const path of table.flatMap.keys()) {
    if (inputs.some((input) => path.startsWith(`${input}.`))) out.push(path);
  }
  return out;
}

/**
 * Precompiled {@link isFieldAllowed} for one projection: `hasField` asks it
 * for every referenced path, so the mode and key sets are computed once.
 * Inclusion: the path, an ancestor, or a descendant is listed. Exclusion: no
 * listed key is the path or an ancestor.
 */
function compileProjection(projection: TProjection): (path: string) => boolean {
  const keys = Object.keys(projection);
  if (keys.length === 0) return () => true;
  const listed = new Set(keys);
  if (getProjectionMode(projection) === "exclude") {
    return (path) => !hasSelfOrAncestor(listed, path);
  }
  // Every proper prefix of a listed key: a parent of an included child.
  const parents = new Set<string>();
  for (const key of keys) {
    let pos = key.length;
    while ((pos = key.lastIndexOf(".", pos - 1)) !== -1) parents.add(key.slice(0, pos));
  }
  return (path) => parents.has(path) || hasSelfOrAncestor(listed, path);
}

/**
 * The projection union made executable and consistent for the table:
 *
 * - **atomic JSON** — a scope key inside an atomic JSON column (relational
 *   adapters) is folded onto the column: an excluded leaf hides the whole
 *   column (`{ "settings.apiKey": 0 }` → `{ settings: 0 }`), a whitelisted
 *   leaf alone does not reveal it (the key is dropped — fail closed);
 * - **derived fields** — a `@db.column.derived`, `@db.compute` or
 *   `@db.compute.host` field one of whose sources the projection hides is
 *   excluded too (or dropped from a whitelist): a computed value would give
 *   the hidden column back.
 *
 * An include projection the rewrite emptied would read as the universe: it
 * falls back to the table's identifiers (reads return them anyway), else
 * keeps the original (unexecutable → fails closed rather than widening).
 */
function normalizeAllowed(
  allowed: TProjection,
  policy: TablePolicy,
  identifiers: ReadonlySet<string>,
): TProjection {
  const keys = Object.keys(allowed);
  if (keys.length === 0) return allowed;
  const exclude = getProjectionMode(allowed) === "exclude";
  let out: TProjection | undefined;
  if (policy.json.size > 0) {
    for (const key of keys) {
      const column = findAncestorInSet(key, policy.json);
      if (column === undefined) continue;
      out ??= { ...allowed };
      delete out[key];
      if (exclude) out[column] = 0;
    }
  }
  if (policy.derived.size > 0) {
    const visible = compileProjection(out ?? allowed);
    for (const [path, sources] of policy.derived) {
      if (sources.every((source) => identifiers.has(source) || visible(source))) continue;
      if (exclude) {
        if (!visible(path)) continue;
        out ??= { ...allowed };
        out[path] = 0;
      } else if ((out ?? allowed)[path] !== undefined) {
        out ??= { ...allowed };
        delete out[path];
      }
    }
  }
  if (!out || exclude || Object.keys(out).length > 0) return out ?? allowed;
  return identifierProjection(identifiers) ?? allowed;
}

/**
 * The declared relations governed by their `with` sub-scopes alone. A
 * sub-scope a credential conjunction marked `INHERITED_CONJUNCTION` (declared
 * by one side only) is not: such a relation follows the undeclared-relation
 * rule — visible only once resolved (conjoined with the caller's own grant
 * on the related table).
 */
function parentAuthorityGrants(eff: ReturnType<typeof effectiveScope>): ReadonlySet<string> {
  const names = eff.withNames;
  for (const name of names) {
    if (eff.withScopes(name).some(needsInheritedConjunction)) {
      return new Set([...names].filter((n) => !eff.withScopes(n).some(needsInheritedConjunction)));
    }
  }
  return names;
}

/** Options of {@link buildScopeVisibility}. */
export interface ScopeVisibilityOptions {
  /** Identifiers exempt from the projection; default: the table's PK + `preferredId`. */
  alwaysVisible?: ReadonlySet<string>;
  /**
   * The undeclared relations resolved for this level (the caller's own grant
   * on each related table — see `resolveRelationTree`); an undeclared
   * relation missing here is hidden.
   */
  relations?: ArbacRelationResolution;
}

/**
 * Build the {@link MetaVisibility} a set of read scopes implies — the single
 * structure behind `hasField`, `/meta` pruning, `$select` value stripping
 * and the `$with` overlay, so they cannot drift. Own fields: the projection
 * union (`{}` when unrestricted), normalized for atomic JSON columns and
 * the sources of derived fields, precompiled into `isAllowed`. Relations: an
 * undeclared one → its node in `relations` (none → hidden); a declared
 * `with.<name>` → the union of its sub-scopes (lazily built when `relations`
 * has no node for it). The related table's own PK / `preferredId` stay
 * visible.
 *
 * @param opts - {@link ScopeVisibilityOptions}; a bare identifier set is read
 *   as `alwaysVisible`
 */
export function buildScopeVisibility(
  scopes: ArbacDbScope[],
  table: VisibilityTableSource | undefined,
  opts: ScopeVisibilityOptions | ReadonlySet<string> = {},
): MetaVisibility {
  const { alwaysVisible = identifierSet(table), relations } =
    opts instanceof Set ? { alwaysVisible: opts } : (opts as ScopeVisibilityOptions);
  const eff = effectiveScope(scopes);
  const withGrants = parentAuthorityGrants(eff);
  const policy = tablePolicy(table);
  const allowed = normalizeAllowed(unionScopeProjection(scopes) ?? {}, policy, alwaysVisible);
  const base = compileProjection(allowed);
  const isAllowed =
    policy.derived.size === 0
      ? base
      : (path: string) => {
          if (!base(path)) return false;
          const sources = policy.derived.get(path);
          return sources === undefined || sources.every((s) => alwaysVisible.has(s) || base(s));
        };
  const declared = new Map<string, MetaVisibility>();
  return tagBuilt({
    allowed,
    alwaysVisible,
    withGrants,
    relationNames: policy.relations,
    scopes,
    table,
    isAllowed,
    relation(name) {
      const resolved = relations?.get(name);
      if (resolved || !withGrants.has(name)) return resolved ?? undefined;
      return getOrCreate(declared, name, () =>
        buildScopeVisibility(eff.withScopes(name) as ArbacDbScope[], table?.relatedTable?.(name)),
      );
    },
  });
}

// Marks visibilities built by `buildScopeVisibility` (the value is the object
// itself, so a spread copy — whose fields may have been replaced — is not
// marked): their `isAllowed` / `relation` are pure functions of their data
// (`allowed`, `alwaysVisible`, `withGrants`, `table`, the resolved relations)
// — what the `/meta` memo keys on.
const BUILT = Symbol("arbac.builtVisibility");

function tagBuilt(vis: MetaVisibility): MetaVisibility {
  (vis as { [BUILT]?: unknown })[BUILT] = vis;
  return vis;
}

/** `vis` came from {@link buildScopeVisibility} as is (not hand-built, not a copy). */
export function isBuiltVisibility(vis: MetaVisibility): boolean {
  return (vis as { [BUILT]?: unknown })[BUILT] === vis;
}

// The scopes array is identity-stable for an event once resolved — memoize
// the visibility per (scopes array, source) instead of rebuilding the unions
// per field. A bare identifier set (the 0.1.67 argument) keys its own entry;
// `NO_TABLE` keys the table-less one.
const scopeVisibilityCache = new WeakMap<
  ArbacDbScope[],
  WeakMap<VisibilityTableSource | ReadonlySet<string>, MetaVisibility>
>();
const NO_TABLE: VisibilityTableSource = { primaryKeys: [], preferredId: [] };

/** `source` is an identifier set (the 0.1.67 signatures), not a readable. */
export function isIdentifierSet(
  source: VisibilityTableSource | ReadonlySet<string>,
): source is ReadonlySet<string> {
  return !("primaryKeys" in source);
}

/**
 * The memoized {@link MetaVisibility} for `scopes` over `source` (a
 * readable, or an `alwaysVisible` identifier set), without relation
 * resolution (undeclared relations hidden).
 */
export function scopeVisibility(
  scopes: ArbacDbScope[],
  source: VisibilityTableSource | ReadonlySet<string> = NO_TABLE,
): MetaVisibility {
  const perSource = getOrCreate(scopeVisibilityCache, scopes, () => new WeakMap());
  return getOrCreate(perSource, source, () =>
    isIdentifierSet(source)
      ? buildScopeVisibility(scopes, undefined, source)
      : buildScopeVisibility(scopes, source === NO_TABLE ? undefined : source),
  );
}
