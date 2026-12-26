import { effectiveScope, intersectEnabled, stableKey } from "@aooth/arbac";
import type { TScopeFilter } from "@aooth/arbac";
import { getPath, isPlainObject } from "@atscript/db";
import type { TDbWriteGuardContext } from "@atscript/db";
import { HttpError } from "@moostjs/event-http";

import type { ArbacDbScope } from "./as-arbac-db-controller";
import { getOrCreate, hasPreImage, isPatchAction, isScalar, navFieldsOf } from "./helpers";
import { replacePostImage } from "./write-check";
import { evaluateTypeRead } from "./relation-policy";
import { buildScopeVisibility, isMetaFieldVisible } from "./visibility";
import { arbacHttpError } from "../messages";

/*
 * `checkRefs` — FK target checks (opt-in per write scope).
 *
 * A write that SETS a foreign key must reference a row the caller can READ on
 * the target table (its own `query` grant there, through the target's
 * registered ARBAC DB controller): otherwise a scoped writer could attach its
 * row to another tenant's parent, which the parent-table's scope never sees.
 * An update / replace that sets the value the row has already attaches nothing:
 * it passes when the caller can read that value.
 */

/** A `@db.rel.FK` entry as atscript-db's readable exposes it. */
export interface RefForeignKey {
  readonly fields: readonly string[];
  readonly targetFields: readonly string[];
  readonly targetTable?: string;
  readonly alias?: string;
  readonly targetTypeRef?: () => unknown;
}

/** The table surface `checkRefs` resolves names against (`AtscriptDbReadable` satisfies it). */
export interface RefTableSource {
  readonly foreignKeys?: ReadonlyMap<string, RefForeignKey>;
  /** The annotated type: finds the caller's read grant on this very table. */
  readonly type?: object;
  /** The FK a TO relation is backed by (atscript-db's `readable.foreignKeyOf`). */
  foreignKeyOf?(relationName: string): RefForeignKey | undefined;
  /** The table of a type with the rows this one leads to: of the same owner, or of all. */
  _tableOf?(type: object): object | undefined;
}

/** The target-table surface the check counts on. */
interface RefCountTable {
  readonly type?: object;
  /** Set on a table whose rows have an owner (`@db.table.ownedBy`). */
  readonly ownership?: object;
  count(query: { filter: TScopeFilter; controls: Record<string, never> }): Promise<number>;
}

/**
 * The FK a `checkRefs` entry designates: one of its local fields, or the TO
 * relation it backs (`readable.foreignKeyOf`). A name that is neither is a
 * configuration error.
 */
export function refForeignKeyOf(table: RefTableSource, name: string): RefForeignKey {
  const fk =
    [...(table.foreignKeys?.values() ?? [])].find((f) => f.fields.includes(name)) ??
    table.foreignKeyOf?.(name);
  if (fk) return fk;
  throw new Error(`checkRefs: "${name}" is not a foreign key field or TO relation of this table`);
}

/**
 * The FKs whose target check applies to a write under `scopes` — the union
 * rule: write scopes grant additively (more roles = more access), so a scope
 * WITHOUT the flag for an FK grants unconstrained writes of it; the check is
 * enforced only for the FKs EVERY scope enables (intersection).
 *
 * @example
 * ```ts
 * // role "member":  { filter: { tenant }, checkRefs: ["projectId"] }
 * // role "auditor": { filter: { tenant }, checkRefs: true }
 * // member + auditor → projectId checked (both enable it); assigneeId not
 * // role "importer": { filter: { tenant } }            // no checkRefs
 * // member + importer → nothing checked (importer grants unconstrained FK writes)
 * ```
 */
export function enforcedRefs(
  scopes: readonly ArbacDbScope[],
  table: RefTableSource,
): RefForeignKey[] {
  const all = table.foreignKeys;
  if (!all || all.size === 0 || scopes.length === 0) return [];
  const enforced = intersectEnabled(
    scopes.map((s) =>
      s.checkRefs === true
        ? true
        : new Set((s.checkRefs ?? []).map((name) => refForeignKeyOf(table, name))),
    ),
  );
  return enforced === true ? [...all.values()] : [...enforced];
}

/**
 * Canonical `checkRefs` of a conjunction (credential attenuation): the FKs
 * EITHER side enforces — each side resolved with {@link enforcedRefs} —
 * named by their first local field. `true` when that is every FK of the
 * table; `undefined` when none. Without the table's schema the names are
 * combined as written (per side: the entries every scope lists, `true`
 * matching any).
 */
export function conjoinCheckRefs(
  userScopes: readonly ArbacDbScope[],
  credScopes: readonly ArbacDbScope[],
  table?: RefTableSource,
): true | string[] | undefined {
  if (!table?.foreignKeys) {
    const u = effectiveScope(userScopes).checkRefs;
    const c = effectiveScope(credScopes).checkRefs;
    if (u === true || c === true) return true;
    const names = new Set([...u, ...c]);
    return names.size > 0 ? [...names].toSorted() : undefined;
  }
  const all = new Set([...enforcedRefs(userScopes, table), ...enforcedRefs(credScopes, table)]);
  if (all.size === 0) return undefined;
  if (all.size === table.foreignKeys.size) return true;
  return [...all].map((fk) => fk.fields[0]).toSorted();
}

/**
 * The to-one relations `row` carries an object for, each with the foreign key
 * that object sets on an insert / replace (its key becomes the row's).
 */
export function nestedForeignKeys(
  row: unknown,
  table: RefTableSource & { navFields?: ReadonlySet<string> },
): Array<[relation: string, fk: RefForeignKey]> {
  const out: Array<[string, RefForeignKey]> = [];
  if (!isPlainObject(row)) return out;
  for (const rel of navFieldsOf(table)) {
    if (!isPlainObject(row[rel])) continue;
    const fk = table.foreignKeyOf?.(rel);
    if (fk) out.push([rel, fk]);
  }
  return out;
}

/** A row value at `path`: a literal dotted key first, else the nested path. */
function readPath(row: Record<string, unknown>, path: string): unknown {
  return path in row ? row[path] : getPath(row, path);
}

function outOfScope(fk: RefForeignKey): HttpError {
  return arbacHttpError(403, "ARBAC_REFERENCE_OUT_OF_SCOPE", { fields: fk.fields.join(", ") });
}

type PreImages = ReadonlyArray<Record<string, unknown> | null | undefined>;

/** `ctx.rows[i]` sets `fk` in part only — its tuple is completed from the pre-image. */
function needsPreImage(ctx: TDbWriteGuardContext, i: number, fk: RefForeignKey): boolean {
  const missing = fk.fields.filter((f) => readPath(ctx.rows[i], f) === undefined);
  if (missing.length === 0 || missing.length === fk.fields.length) return false;
  // A replace leaves only the fields it keeps as stored; any other it resets.
  return isPatchAction(ctx.action) || missing.some((f) => ctx.keptFields(i).includes(f));
}

/**
 * The FK tuple `rows[i]` SETS, `undefined` for none: an insert / replace row
 * carries it in full; an update patch only when it touches the FK (a composite
 * FK set in part — by a patch, or a replace keeping the rest — is completed
 * from the pre-image). A null / absent part → no reference. A plain object /
 * array value (an operator shape) → 403 (fail closed); scalars and class
 * instances (a Mongo `ObjectId`, a `Date`) are FK values.
 */
function referencedTuple(
  ctx: TDbWriteGuardContext,
  i: number,
  fk: RefForeignKey,
  pre: PreImages,
): unknown[] | undefined {
  const row = ctx.rows[i];
  const isPatch = isPatchAction(ctx.action);
  if (isPatch && !fk.fields.some((f) => readPath(row, f) !== undefined)) return undefined;
  const stored = needsPreImage(ctx, i, fk) ? pre[i] : undefined;
  const source = !stored
    ? row
    : isPatch
      ? { ...stored, ...row }
      : replacePostImage(stored, row, ctx.keptFields(i));
  const tuple = fk.fields.map((f) => readPath(source, f));
  if (tuple.some((v) => v === null || v === undefined)) return undefined;
  if (!tuple.every(isScalar)) throw outOfScope(fk);
  return tuple;
}

/** The target-row filter of `tuples` over `fk.targetFields`. */
function targetFilter(fk: RefForeignKey, tuples: unknown[][]): TScopeFilter {
  if (fk.targetFields.length === 1)
    return { [fk.targetFields[0]]: { $in: tuples.map((t) => t[0]) } };
  return { $or: tuples.map((t) => Object.fromEntries(fk.targetFields.map((f, j) => [f, t[j]]))) };
}

async function countInScope(
  table: RefCountTable,
  ids: TScopeFilter,
  scope: TScopeFilter | undefined,
): Promise<number> {
  return table.count({ filter: scope ? { $and: [ids, scope] } : ids, controls: {} });
}

/**
 * What the references of a write to `written` are counted on. The controller
 * of the target table has no owner of its own in this request, so its table
 * gives no rows of an owner: they are the ones `written` leads to.
 */
function countTableOf(target: unknown, written: RefTableSource): RefCountTable | undefined {
  const table = target as Partial<RefCountTable> | undefined;
  const rows = (table?.ownership && table.type && written._tableOf?.(table.type)) || table;
  return typeof (rows as Partial<RefCountTable>)?.count === "function"
    ? (rows as RefCountTable)
    : undefined;
}

interface TargetRefs {
  fk: RefForeignKey;
  tuples: unknown[][];
}

/**
 * One target type's check: every referenced row must be readable by the
 * caller there — ONE count over all of its FKs' references; on a shortfall
 * (or two FKs naming one row through different keys) each FK is re-counted
 * exactly. Returns the offending FK.
 */
async function unreadableRef(
  type: object,
  refs: TargetRefs[],
  written: RefTableSource,
): Promise<RefForeignKey | undefined> {
  const target = await evaluateTypeRead(type);
  const table = countTableOf(target?.table, written);
  if (!target || !table) return refs[0].fk;
  const scope = effectiveScope(target.scopes).filter;
  if (refs.length > 1) {
    const keys = new Set<string>();
    for (const { fk, tuples } of refs) {
      for (const t of tuples) keys.add(`${fk.targetFields.join(",")}:${stableKey(t)}`);
    }
    const all = { $or: refs.map(({ fk, tuples }) => targetFilter(fk, tuples)) };
    if ((await countInScope(table, all, scope)) === keys.size) return undefined;
  }
  for (const { fk, tuples } of refs) {
    if ((await countInScope(table, targetFilter(fk, tuples), scope)) !== tuples.length) return fk;
  }
  return undefined;
}

/** What a write sets of one enforced FK: the tuple of each row that has one. */
interface SetRefs {
  fk: RefForeignKey;
  rows: Map<number, unknown[]>;
}

/** The first FK of `set` with a reference the caller cannot read — one check per target type. */
async function firstUnreadable(
  set: readonly SetRefs[],
  written: RefTableSource,
): Promise<RefForeignKey | undefined> {
  const byType = new Map<object, TargetRefs[]>();
  for (const { fk, rows } of set) {
    if (rows.size === 0) continue;
    const type = fk.targetTypeRef?.() as object | undefined;
    if (!type) return fk;
    const tuples = new Map([...rows.values()].map((t) => [stableKey(t), t]));
    getOrCreate(byType, type, () => []).push({ fk, tuples: [...tuples.values()] });
  }
  for (const [type, refs] of byType) {
    const fk = await unreadableRef(type, refs, written);
    if (fk) return fk;
  }
  return undefined;
}

/**
 * `set` without the references an update / replace leaves as they are stored,
 * where the caller can read them: the FK's fields are visible under its own
 * `query` grant on the written table, and that grant covers EVERY row of the
 * write — whatever the rows set, so a refusal says nothing about a guessed
 * value. Each row is named once: an earlier row of the batch could otherwise
 * move the key another one finds its row by.
 */
async function withoutKeptRefs(
  ctx: TDbWriteGuardContext,
  set: readonly SetRefs[],
  table: RefTableSource,
): Promise<readonly SetRefs[]> {
  const own = table.type && (await evaluateTypeRead(table.type));
  const ownTable = countTableOf(own?.table, table);
  if (!own || !ownTable) return set;
  const ids = new Map<string, TScopeFilter>();
  for (let i = 0; i < ctx.rows.length; i++) {
    const id = ctx.filterFor(i);
    if (!id) return set;
    ids.set(stableKey(id), id);
  }
  const all = { $or: [...ids.values()] };
  const scope = effectiveScope(own.scopes).filter;
  if ((await countInScope(ownTable, all, scope)) !== ids.size) return set;
  const visibility = buildScopeVisibility(own.scopes, own.table);
  const pre = await ctx.currentAll();
  // A key set by a nested object is not kept: that object writes the related row.
  const isKept = (fk: RefForeignKey, i: number, tuple: unknown[]) =>
    stableKey(fk.fields.map((f) => readPath(pre[i] ?? {}, f))) === stableKey(tuple) &&
    !nestedForeignKeys(ctx.rows[i], table).some(([, nested]) => nested === fk);
  return set.map(({ fk, rows }) =>
    fk.fields.every((f) => isMetaFieldVisible(f, visibility))
      ? { fk, rows: new Map([...rows].filter(([i, tuple]) => !isKept(fk, i, tuple))) }
      : { fk, rows },
  );
}

/**
 * `checkRefs` enforcement for a write (runs in `guardWrite`, inside the
 * write's transaction): every FK {@link enforcedRefs} returns that the write
 * sets must reference rows the caller can read on the target table (its own
 * `query` grant there) — one count per target table — else 403
 * `Referenced row "<field>" is outside your scope`. No registered ARBAC
 * controller on the target, or no read grant there → 403 as well. A reference
 * an update / replace leaves as it is stored passes when the caller can read
 * it ({@link withoutKeptRefs}, asked only before a refusal). A key
 * of `unknown` (set by a nested to-one object, not known before the write) → 403.
 */
export async function assertRefsInScope(
  ctx: TDbWriteGuardContext,
  scopes: readonly ArbacDbScope[],
  table: RefTableSource,
  unknown?: ReadonlySet<string>,
): Promise<void> {
  const fks = enforcedRefs(scopes, table);
  if (fks.length === 0) return;
  for (const fk of fks) if (fk.fields.some((f) => unknown?.has(f))) throw outOfScope(fk);
  // A composite FK set in part is completed from the pre-images.
  const pre = ctx.rows.some((_row, i) => fks.some((fk) => needsPreImage(ctx, i, fk)))
    ? await ctx.currentAll()
    : [];
  const set = fks.map((fk): SetRefs => {
    const rows = new Map<number, unknown[]>();
    for (let i = 0; i < ctx.rows.length; i++) {
      const tuple = referencedTuple(ctx, i, fk, pre);
      if (tuple) rows.set(i, tuple);
    }
    return { fk, rows };
  });
  let refused = await firstUnreadable(set, table);
  if (refused && hasPreImage(ctx.action)) {
    refused = await firstUnreadable(await withoutKeptRefs(ctx, set, table), table);
  }
  if (refused) throw outOfScope(refused);
}

/**
 * Start the target-table evaluations {@link assertRefsInScope} will need, so
 * the in-transaction guard finds them memoized (fire-and-forget: a failure
 * resurfaces where the guard awaits it).
 */
export function prefetchRefTargets(scopes: readonly ArbacDbScope[], table: RefTableSource): void {
  const types = new Set<object>();
  for (const fk of enforcedRefs(scopes, table)) {
    const type = fk.targetTypeRef?.() as object | undefined;
    if (type) types.add(type);
  }
  for (const type of types) evaluateTypeRead(type).catch(() => {});
}
