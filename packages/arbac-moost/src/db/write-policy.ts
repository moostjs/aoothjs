import { effectiveScope, stableKey } from "@aooth/arbac";
import type { TScopeFilter } from "@aooth/arbac";
import { isPlainObject } from "@atscript/db";
import type {
  TDbRemoveGuardContext,
  TDbWriteAction,
  TDbWriteCheckContext,
  TDbWriteGuardContext,
} from "@atscript/db";
import { notFoundError } from "@atscript/moost-db";

import type { ArbacDbScope } from "./as-arbac-db-controller";
import {
  filterFieldPaths,
  hasPreImage,
  hasSelfOrAncestor,
  isPatchAction,
  navFieldsOf,
} from "./helpers";
import { identifierSet } from "./visibility";
import type { VisibilityTableSource } from "./visibility";
import {
  checkFields,
  compileScopeCheck,
  insertRowsVerdict,
  patchPostImage,
  replacePostImage,
  UnsupportedCheckError,
  withPaths,
} from "./write-check";
import { assertRefsInScope, nestedForeignKeys } from "./write-refs";
import type { RefTableSource } from "./write-refs";
import { arbacHttpError } from "../messages";

/** The table surface {@link assertNestedWritesAllowed} finds the relations of a payload by. */
export type NestedWriteTable = VisibilityTableSource & RefTableSource;

/**
 * Nested writes through nav props are denied unless a write scope opts the
 * relation in via `nestedWrites` (an unrestricted scope does not) — by its
 * path, at every level of the payload and in every form: plain objects and
 * arrays, and the rows of each patch operator (`$insert`, `$update`, …). A
 * dotted key whose head is a nav prop counts as that relation.
 *
 * On an insert / replace a nested to-one object of the written row also
 * writes its foreign key: refused when `set` pins the key, or a part of it, or
 * `allowedFields` leaves it out. A replace writes the related rows whole, so a
 * relation `allowedFields` lists a part of (`author.name`) is refused there.
 */
export function assertNestedWritesAllowed(
  data: unknown,
  scopes: readonly ArbacDbScope[],
  table: NestedWriteTable,
  action: TDbWriteAction,
): void {
  if (navFieldsOf(table).size === 0) return;
  const eff = effectiveScope(scopes);
  const walk = (value: unknown, at: VisibilityTableSource, prefix: string): void => {
    if (Array.isArray(value)) {
      for (const row of value) walk(row, at, prefix);
      return;
    }
    if (!isPlainObject(value)) return;
    for (const [key, nested] of Object.entries(value)) {
      if (nested === undefined) continue;
      if (key.startsWith("$")) {
        // A patch operator: its rows are rows of the same relation.
        walk(nested, at, prefix);
        continue;
      }
      const dot = key.indexOf(".");
      const rel = dot === -1 ? key : key.slice(0, dot);
      if (!navFieldsOf(at).has(rel)) continue;
      const path = prefix + rel;
      if (!eff.nestedWrites.has(path)) throw nestedWriteRefused(path);
      // (no table to resolve the relation by: the write cannot go through it either)
      const target = at.relatedTable?.(rel);
      if (target) {
        walk(dot === -1 ? nested : { [key.slice(dot + 1)]: nested }, target, `${path}.`);
      }
    }
  };
  walk(data, table, "");
  if (isPatchAction(action) || (!eff.set && !eff.allowedFields)) return;
  const replaces = hasPreImage(action);
  const pinned = Object.keys(eff.set ?? {});
  const kept = replaces ? NO_NAMES : identifierSet(table);
  const canWrite = (field: string) =>
    !pinned.some((key) => overlaps(key, field)) &&
    (!eff.allowedFields || hasSelfOrAncestor(eff.allowedFields, field) || kept.has(field));
  for (const row of Array.isArray(data) ? data : [data]) {
    if (replaces && eff.allowedFields) {
      const partly = carriedRelations(row, table).find((rel) => !eff.allowedFields!.has(rel));
      if (partly !== undefined) throw nestedWriteRefused(partly);
    }
    for (const [rel, fk] of nestedForeignKeys(row, table)) {
      if (!fk.fields.every(canWrite)) throw nestedWriteRefused(rel);
    }
  }
}

/** The nav relations `row` carries a value for. */
function carriedRelations(row: unknown, table: NestedWriteTable): string[] {
  if (!isPlainObject(row)) return [];
  return [...navFieldsOf(table)].filter((rel) => row[rel] !== undefined);
}

const NO_NAMES: ReadonlySet<string> = new Set();

function nestedWriteRefused(relation: string): Error {
  return arbacHttpError(403, "ARBAC_NESTED_WRITE_NOT_ALLOWED", { relation });
}

/** One dotted path is the other, or lies in it. */
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

/** The table surface the write guards need (`AtscriptDbTable` satisfies it). */
export interface ArbacWriteTable {
  count(query: { filter: TScopeFilter; controls?: Record<string, never> }): Promise<number>;
  getAdapter(): { isInTransaction(): boolean; supportsReadLocks?(): boolean };
  /** With both of these, rows are locked when they are checked: see {@link countForWrite}. */
  // (`never`: the query type of a table names the columns of its rows)
  findMany?(query: never, opts: { lock: "update" }): Promise<unknown[]>;
  readonly primaryKeys?: readonly string[];
  /**
   * Flattened schema (dot-paths): a write scope's `filter` / `check` naming a
   * path outside it is refused (403) before the write. Absent → not checked.
   */
  readonly flatMap?: ReadonlyMap<string, unknown>;
  /** Set for a time series: its inserted rows cannot be read back, so they are decided up front. */
  readonly timeSeries?: unknown;
}

/**
 * A write scope's `filter` / `check` must name only fields of the table the
 * write goes to — e.g. not a field only a `@db.view.writable` view over it
 * has (a join column). Else 403 before the write: the database would reject
 * the policy's field by name, and the in-memory WITH CHECK (adapters without
 * transactions) would read the missing field as `null` — a negated operator
 * passing.
 */
function assertScopeFieldsOnTable(
  filters: ReadonlyArray<TScopeFilter | undefined>,
  table: Pick<ArbacWriteTable, "flatMap">,
): void {
  const flatMap = table.flatMap;
  if (!flatMap) return;
  for (const filter of filters) {
    if (!filter) continue;
    for (const path of filterFieldPaths(filter)) {
      if (!flatMap.has(path)) throw arbacHttpError(403, "ARBAC_ROW_OUT_OF_SCOPE");
    }
  }
}

/** The parts of a table that {@link countForWrite} reads the rows with. */
type CheckedTable = Pick<ArbacWriteTable, "count"> &
  Partial<Pick<ArbacWriteTable, "getAdapter" | "findMany" | "primaryKeys">>;

/**
 * How many rows match, before they are written by their key alone. In the
 * transaction of the write they are locked too: else somebody could move a row
 * out of the filter between this look and the write, which would still hit it.
 */
async function countForWrite(table: CheckedTable, filter: TScopeFilter): Promise<number> {
  const { primaryKeys } = table;
  const adapter = table.getAdapter?.();
  if (
    table.findMany &&
    primaryKeys?.length &&
    adapter?.isInTransaction() &&
    adapter.supportsReadLocks?.()
  ) {
    // (always in the same order, so that two writers do not wait for each other)
    const $sort = Object.fromEntries(primaryKeys.map((key) => [key, 1 as const]));
    const query = { filter, controls: { $select: [...primaryKeys], $sort } };
    return (await table.findMany(query as never, { lock: "update" })).length;
  }
  return table.count({ filter, controls: {} });
}

/**
 * Every exact id filter (one row each, duplicates counted once) must match
 * a row inside `filter` — ONE read; else the same 404 a missing row gets
 * (no existence leak).
 */
export async function assertIdFiltersInScope(
  table: CheckedTable,
  idFilters: ReadonlyArray<object>,
  filter: TScopeFilter | undefined,
): Promise<void> {
  const unique = new Map<string, object>();
  for (const f of idFilters) unique.set(stableKey(f), f);
  if (unique.size === 0) return;
  const ids = [...unique.values()];
  const idFilter = (ids.length === 1 ? ids[0] : { $or: ids }) as TScopeFilter;
  const n = await countForWrite(table, filter ? { $and: [idFilter, filter] } : idFilter);
  if (n < ids.length) throw notFoundError();
}

/**
 * WITH CHECK before the write (adapters without real transactions): insert /
 * replace rows are full rows, evaluated as-is; an update patch is evaluated
 * over its pre-image when every check-referenced field is untouched or a
 * plain scalar SET, a replace row with the stored values of the fields it
 * keeps. Anything the in-memory evaluator cannot decide (an unsupported
 * operator, an operator / nested patch over a checked field, a missing
 * pre-image, a field of `unknown` — see {@link withNestedKeys}) is rejected —
 * fail closed.
 */
export async function assertCheckBeforeWrite(
  ctx: TDbWriteGuardContext,
  check: TScopeFilter,
  unknown: ReadonlySet<string> = NO_NAMES,
): Promise<void> {
  let predicate: (row: Record<string, unknown>) => boolean;
  let fields: Set<string>;
  try {
    predicate = compileScopeCheck(check);
    fields = checkFields(check);
  } catch (error) {
    if (error instanceof UnsupportedCheckError) throw arbacHttpError(403, "ARBAC_ROW_OUT_OF_SCOPE");
    throw error;
  }
  if ([...fields].some((field) => unknown.has(field))) {
    throw arbacHttpError(403, "ARBAC_ROW_OUT_OF_SCOPE");
  }
  const images = await postImages(ctx, fields);
  for (const image of images) {
    if (!image || !predicate(image)) throw arbacHttpError(403, "ARBAC_ROW_OUT_OF_SCOPE");
  }
}

/**
 * The rows as the write leaves them, for the paths `fields`; `undefined` where
 * that cannot be told. Reads the pre-images only when the write leaves one of
 * the fields as stored.
 */
async function postImages(
  ctx: TDbWriteGuardContext,
  fields: ReadonlySet<string>,
): Promise<Array<Record<string, unknown> | undefined>> {
  if (isPatchAction(ctx.action)) {
    return (await ctx.currentAll()).map((current, i) =>
      current ? patchPostImage(current, ctx.rows[i], fields) : undefined,
    );
  }
  const kept = ctx.rows.map((_row, i) =>
    ctx.keptFields(i).filter((path) => [...fields].some((f) => overlaps(f, path))),
  );
  if (kept.every((paths) => paths.length === 0)) return ctx.rows;
  const current = await ctx.currentAll();
  return ctx.rows.map((row, i) => {
    if (kept[i].length === 0) return row;
    const stored = current[i];
    return stored ? replacePostImage(stored, row, kept[i]) : undefined;
  });
}

/**
 * The guard's context with each foreign key a nested to-one object of an
 * insert / replace row will set in place of what the row says (the nested row
 * wins), and the keys nobody knows yet — a key the database generates.
 */
function withNestedKeys(
  ctx: TDbWriteGuardContext,
  refs: RefTableSource,
): { ctx: TDbWriteGuardContext; unknown: ReadonlySet<string> } {
  if (isPatchAction(ctx.action)) return { ctx, unknown: NO_NAMES };
  const unknown = new Set<string>();
  const nestedKeys = ctx.rows.map((row) => {
    const keys: Record<string, unknown> = {};
    for (const [rel, fk] of nestedForeignKeys(row, refs)) {
      const nested = row[rel] as Record<string, unknown>;
      fk.fields.forEach((field, i) => {
        keys[field] = nested[fk.targetFields[i]];
        if (keys[field] === undefined || keys[field] === null) unknown.add(field);
      });
    }
    return keys;
  });
  if (nestedKeys.every((keys) => Object.keys(keys).length === 0)) return { ctx, unknown };
  const rows = ctx.rows.map((row, i) => withPaths(row, nestedKeys[i]));
  return {
    unknown,
    ctx: {
      action: ctx.action,
      rows,
      expectedVersions: ctx.expectedVersions,
      current: (i) => ctx.current(i),
      currentAll: () => ctx.currentAll(),
      filterFor: (i) => ctx.filterFor(i),
      keptFields: (i) => ctx.keptFields(i),
    },
  };
}

/** WITH CHECK after the write (inside the transaction — a throw rolls back). */
export async function assertWrittenRowsInCheck(
  ctx: TDbWriteCheckContext,
  check: TScopeFilter,
): Promise<void> {
  if (ctx.filters.length === 0) return;
  const written = ctx.filters.length === 1 ? ctx.filters[0] : { $or: [...ctx.filters] };
  const n = await ctx.count({ $and: [written, check] });
  if (n !== ctx.filters.length) throw arbacHttpError(403, "ARBAC_ROW_OUT_OF_SCOPE");
}

/**
 * The in-transaction write guard of the ARBAC DB layer — the body of
 * `AsArbacDbController.guardWrite` and of `useArbacDbScope().writeOptions()`'s
 * `guard`:
 *
 * - a scope `filter` / `check` naming a field the table does not have (one
 *   only a writable view over it has) → 403 before anything else;
 * - USING — every update / replace target (the exact record filter the
 *   write uses) must match the scope filter — one count, no pre-image read
 *   (missing or out of scope → 404);
 * - `checkRefs` — every enforced FK the write sets, a nested to-one object's
 *   key included, must reference rows the caller can read on the target table
 *   (→ 403);
 * - WITH CHECK when the adapter cannot roll back — validated here, before
 *   the write (see {@link checkArbacWrite} for the transactional path);
 * - WITH CHECK of an insert, even on a transactional adapter, evaluated on
 *   the submitted rows before the write when the in-memory evaluator can
 *   model it (a forbidden row → 403, never a duplicate-key 409) — and,
 *   with `ignoreConflicts` (`?$onConflict=ignore`), refused
 *   whenever it cannot, since the post-write check never sees skipped rows.
 */
export async function guardArbacWrite(
  ctx: TDbWriteGuardContext,
  scopes: readonly ArbacDbScope[],
  table: ArbacWriteTable,
  refs: RefTableSource,
  ignoreConflicts = false,
): Promise<void> {
  const eff = effectiveScope(scopes);
  assertScopeFieldsOnTable([eff.filter, eff.check], table);
  if (eff.filter && hasPreImage(ctx.action)) {
    const targets = ctx.rows.map((_row, i) => {
      const filter = ctx.filterFor(i);
      if (!filter) throw notFoundError();
      return filter;
    });
    await assertIdFiltersInScope(table, targets, eff.filter);
  }
  const { ctx: written, unknown } = withNestedKeys(ctx, refs);
  await assertRefsInScope(written, scopes, refs, unknown);
  if (!eff.check) return;
  if (!table.getAdapter().isInTransaction()) {
    await assertCheckBeforeWrite(written, eff.check, unknown);
  } else if (!hasPreImage(ctx.action)) {
    // An insert: refuse a forbidden row BEFORE the write, so a duplicate
    // never answers 409 where the same fresh row answers 403 (no existence
    // probe). What cannot be decided in memory is left to the post-write
    // check — except in ignore mode, which skips conflicting rows and so
    // hides them from it, and for a time series, whose rows cannot be read
    // back: fail closed.
    const verdict = insertRowsVerdict(written.rows, eff.check);
    const unchecked = ignoreConflicts || table.timeSeries !== undefined;
    if (verdict === false || (verdict === undefined && unchecked)) {
      throw arbacHttpError(403, "ARBAC_ROW_OUT_OF_SCOPE");
    }
  }
}

/**
 * WITH CHECK after the write, inside its transaction: every written row must
 * match the scopes' `check` (default `filter`) — else 403 and the write rolls
 * back. Non-transactional adapters were checked in {@link guardArbacWrite}.
 */
export async function checkArbacWrite(
  ctx: TDbWriteCheckContext,
  scopes: readonly ArbacDbScope[],
): Promise<void> {
  if (!ctx.transactional) return;
  const check = effectiveScope(scopes).check;
  if (check) await assertWrittenRowsInCheck(ctx, check);
}

/**
 * USING for deletes: the exact row the delete targets must match the scope
 * filter (else 404); a filter naming a field the table does not have → 403.
 */
export async function guardArbacRemove(
  ctx: TDbRemoveGuardContext,
  scopes: readonly ArbacDbScope[],
  table: CheckedTable & Pick<ArbacWriteTable, "flatMap">,
): Promise<void> {
  const filter = effectiveScope(scopes).filter;
  if (!filter) return;
  assertScopeFieldsOnTable([filter], table);
  const n = await countForWrite(table, { $and: [ctx.filter as TScopeFilter, filter] });
  if (n === 0) throw notFoundError();
}
