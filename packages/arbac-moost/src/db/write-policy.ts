import { effectiveScope, stableKey } from "@aooth/arbac";
import type { TScopeFilter } from "@aooth/arbac";
import type {
  TDbRemoveGuardContext,
  TDbWriteCheckContext,
  TDbWriteGuardContext,
} from "@atscript/db";
import { notFoundError } from "@atscript/moost-db";

import type { ArbacDbScope } from "./as-arbac-db-controller";
import { filterFieldPaths, hasPreImage, isPatchAction } from "./helpers";
import {
  checkFields,
  compileScopeCheck,
  insertRowsVerdict,
  patchPostImage,
  UnsupportedCheckError,
} from "./write-check";
import { assertRefsInScope } from "./write-refs";
import type { RefTableSource } from "./write-refs";
import { arbacHttpError } from "../messages";

/**
 * Nested writes through nav props are denied unless a write scope opts the
 * relation in via `nestedWrites` (an unrestricted scope does not). A dotted
 * key whose head is a nav prop counts as that relation.
 */
export function assertNestedWritesAllowed(
  data: unknown,
  scopes: readonly ArbacDbScope[],
  navFields: ReadonlySet<string>,
): void {
  if (navFields.size === 0) return;
  const rows = Array.isArray(data) ? data : [data];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    for (const key of Object.keys(row)) {
      const dot = key.indexOf(".");
      const rel = dot === -1 ? key : key.slice(0, dot);
      if (navFields.has(rel) && !effectiveScope(scopes).nestedWrites.has(rel)) {
        throw arbacHttpError(403, "ARBAC_NESTED_WRITE_NOT_ALLOWED", { relation: rel });
      }
    }
  }
}

/** The table surface the write guards need (`AtscriptDbTable` satisfies it). */
export interface ArbacWriteTable {
  count(query: { filter: TScopeFilter; controls?: Record<string, never> }): Promise<number>;
  getAdapter(): { isInTransaction(): boolean };
  /**
   * Flattened schema (dot-paths): a write scope's `filter` / `check` naming a
   * path outside it is refused (403) before the write. Absent → not checked.
   *
   * @since 0.2.40
   */
  readonly flatMap?: ReadonlyMap<string, unknown>;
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

/**
 * Every exact id filter (one row each, duplicates counted once) must match
 * a row inside `filter` — ONE count; else the same 404 a missing row gets
 * (no existence leak).
 */
export async function assertIdFiltersInScope(
  table: Pick<ArbacWriteTable, "count">,
  idFilters: ReadonlyArray<object>,
  filter: TScopeFilter | undefined,
): Promise<void> {
  const unique = new Map<string, object>();
  for (const f of idFilters) unique.set(stableKey(f), f);
  if (unique.size === 0) return;
  const ids = [...unique.values()];
  const idFilter = (ids.length === 1 ? ids[0] : { $or: ids }) as TScopeFilter;
  const n = await table.count({
    filter: filter ? { $and: [idFilter, filter] } : idFilter,
    controls: {},
  });
  if (n < ids.length) throw notFoundError();
}

/**
 * WITH CHECK before the write (adapters without real transactions): insert /
 * replace rows are full rows, evaluated as-is; an update patch is evaluated
 * over its pre-image when every check-referenced field is untouched or a
 * plain scalar SET. Anything the in-memory evaluator cannot decide (an
 * unsupported operator, an operator / nested patch over a checked field, a
 * missing pre-image) is rejected — fail closed.
 */
export async function assertCheckBeforeWrite(
  ctx: TDbWriteGuardContext,
  check: TScopeFilter,
): Promise<void> {
  let predicate: (row: Record<string, unknown>) => boolean;
  try {
    predicate = compileScopeCheck(check);
  } catch (error) {
    if (error instanceof UnsupportedCheckError) throw arbacHttpError(403, "ARBAC_ROW_OUT_OF_SCOPE");
    throw error;
  }
  const fields = isPatchAction(ctx.action) ? checkFields(check) : undefined;
  const images = fields
    ? (await ctx.currentAll()).map((current, i) =>
        current ? patchPostImage(current, ctx.rows[i], fields) : undefined,
      )
    : ctx.rows;
  for (const image of images) {
    if (!image || !predicate(image)) throw arbacHttpError(403, "ARBAC_ROW_OUT_OF_SCOPE");
  }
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
 *   only a writable view over it has) → 403 before anything else (since
 *   0.2.40; before, the database's 400 named the policy's field);
 * - USING — every update / replace target (the exact record filter the
 *   write uses) must match the scope filter — one count, no pre-image read
 *   (missing or out of scope → 404);
 * - `checkRefs` — every enforced FK the write sets must reference rows the
 *   caller can read on the target table (→ 403);
 * - WITH CHECK when the adapter cannot roll back — validated here, before
 *   the write (see {@link checkArbacWrite} for the transactional path);
 * - WITH CHECK of an insert, even on a transactional adapter, evaluated on
 *   the submitted rows before the write when the in-memory evaluator can
 *   model it (a forbidden row → 403, never a duplicate-key 409; since
 *   0.1.75) — and, with `ignoreConflicts` (`?$onConflict=ignore`), refused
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
  await assertRefsInScope(ctx, scopes, refs);
  if (!eff.check) return;
  if (!table.getAdapter().isInTransaction()) {
    await assertCheckBeforeWrite(ctx, eff.check);
  } else if (!hasPreImage(ctx.action)) {
    // An insert: refuse a forbidden row BEFORE the write, so a duplicate
    // never answers 409 where the same fresh row answers 403 (no existence
    // probe). What cannot be decided in memory is left to the post-write
    // check — except in ignore mode, which skips conflicting rows and so
    // hides them from it: fail closed.
    const verdict = insertRowsVerdict(ctx.rows, eff.check);
    if (verdict === false || (verdict === undefined && ignoreConflicts)) {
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
  table: Pick<ArbacWriteTable, "count" | "flatMap">,
): Promise<void> {
  const filter = effectiveScope(scopes).filter;
  if (!filter) return;
  assertScopeFieldsOnTable([filter], table);
  const n = await table.count({
    filter: { $and: [ctx.filter as TScopeFilter, filter] },
    controls: {},
  });
  if (n === 0) throw notFoundError();
}
