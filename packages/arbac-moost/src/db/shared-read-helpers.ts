import { useArbac } from "../arbac.composables";
import {
  conjoinScopeFilters,
  effectiveScope,
  getProjectionMode,
  intersectProjections,
} from "@aooth/arbac";
import type { TProjection } from "@aooth/arbac";
import { badRequest } from "@atscript/moost-db";

import { enforceControlsPolicy } from "./as-arbac-db-controller";
import type { ArbacDbScope } from "./as-arbac-db-controller";
import { fieldChildrenOf } from "./field-children";
import { hasSelfOrAncestor, navFieldsOf } from "./helpers";
import { hasFieldPath } from "./projection-fields";
import type { RelationNameTree } from "./relation-policy";
import { visibilityFor } from "./request-scopes";
import { identifierProjection, isMetaFieldVisible, visibleRelation } from "./visibility";
import type { MetaVisibility, VisibilityTableSource } from "./visibility";

/**
 * Whom the answers of this request are for, for clients that keep rows on the
 * device (`offlineOwner()`): the user id of the `ArbacUserProvider`. The rights
 * were checked before, so somebody is signed in.
 */
export async function arbacOfflineOwner(): Promise<string> {
  return (await useArbac().principal()).userId;
}

/**
 * Restrict the user-supplied `$select` to the scopes' projection union.
 * Returns the original projection untouched when no scope declares a
 * projection (so caller sees the unrestricted shape). Reads the same cached
 * visibility (`vis.allowed`) `hasField` / `/meta` pruning use, so value
 * stripping and name hiding cannot drift.
 *
 * `projection` is the `$select` as moost-db parsed it: an inclusion is an
 * ARRAY of names, an exclusion an object — both are normalized first. A
 * requested parent (`$select=a`) narrows to what the scope shows: to the
 * whitelisted descendants (`a.b: 1`), or — for a hidden descendant
 * (`a.c: 0`) — to its visible children via `childrenOf` (without a schema
 * the parent is dropped). Never the whole object, and never the empty
 * (universe) projection: when nothing survives, only the table's identifiers
 * are read (a 400 without any). A requested identifier always survives,
 * whatever the scope lists.
 *
 * Relation names (and paths below them) in the scope's projection decide
 * visibility only: a relation is loaded by `$with`, never by `$select`.
 *
 * A `$select` map that both includes and excludes fields is moost-db's 400.
 *
 * An excluded parent stays named as one: its leaves would leave out neither
 * undeclared keys nor, on document storage, the elements of an array.
 */
export function applyArbacProjection(
  projection: unknown,
  scopes: ArbacDbScope[],
  readable?: VisibilityTableSource,
): TProjection | undefined {
  return restrictSelect(projection, visibilityFor(scopes, readable));
}

/** {@link applyArbacProjection} over an already-built visibility level. */
function restrictSelect(
  projection: unknown,
  vis: MetaVisibility,
  ceiling = ownFieldCeiling(vis),
): TProjection | undefined {
  if (Object.keys(ceiling).length === 0) return projection as TProjection | undefined;
  const childrenOf = fieldChildrenOf(vis.table);
  const requested = normalizeSelect(projection) ?? {};
  const out = intersectProjections(requested, ceiling, childrenOf) ?? {};
  if (getProjectionMode(requested) === "include") {
    const names = new Set(Object.keys(requested));
    for (const id of vis.alwaysVisible) if (hasSelfOrAncestor(names, id)) out[id] = 1;
  }
  if (Object.keys(out).length === 0) {
    const ids = identifierProjection(vis.alwaysVisible);
    if (!ids) throw badRequest("$select", "it names no readable field", "INVALID_QUERY");
    return ids;
  }
  return out;
}

/**
 * `vis.allowed` without the relations it names. An inclusion naming nothing
 * else shows the identifiers — `{}` would show every field; a table without
 * identifiers keeps it as is (not executable, so the read fails closed).
 *
 * `joined`: also without names the table does not have (`checkProjectionFields`
 * warned about them) — moost-db checks the `$select` of a `$with` entry and
 * would answer the client a 400 for a name it never sent.
 */
function ownFieldCeiling(vis: MetaVisibility, joined = false): TProjection {
  const { allowed, alwaysVisible, table } = vis;
  if (!table) return allowed;
  const nav = navFieldsOf(table);
  const own = Object.entries(allowed).filter(
    ([path]) => !hasSelfOrAncestor(nav, path) && (!joined || hasFieldPath(table, path)),
  );
  if (own.length > 0 || getProjectionMode(allowed) !== "include") return Object.fromEntries(own);
  return identifierProjection(alwaysVisible) ?? allowed;
}

/**
 * Enforce the union of per-scope `controls` gates against the parsed
 * Uniquery controls. Throws `HttpError(403)` on the first violation.
 */
export function applyArbacControls(
  controls: Record<string, unknown>,
  scopes: ArbacDbScope[],
): void {
  enforceControlsPolicy(effectiveScope(scopes).controls, controls);
}

/**
 * The per-role `controls.$with` gates over every relation a read reaches —
 * its `$with` entries and its client relational predicates alike (see
 * `prepareArbacRequest`) — each level against that level's scopes.
 * Overlaps `validateControls`' gate for the `$with` entries on purpose: one
 * rule for both. Throws `HttpError(403)` on the first violation; a hidden
 * relation's nested names are left to moost-db (`Unknown field`).
 */
export function enforceRelationGates(
  names: RelationNameTree,
  vis: MetaVisibility | undefined,
): void {
  if (!vis?.scopes || names.size === 0) return;
  enforceControlsPolicy(effectiveScope(vis.scopes).controls, { $with: withEntries(names) });
  for (const [name, nested] of names) {
    if (nested.size > 0) enforceRelationGates(nested, visibleRelation(name, vis));
  }
}

/** The names as `$with` entries, nested: a whitelist gate names a deeper relation by its path. */
function withEntries(names: RelationNameTree): WithEntry[] {
  return [...names].map(([name, nested]) => ({ name, controls: { $with: withEntries(nested) } }));
}

/** A `$with` entry as parsed by uniquery: `{ name, filter?, controls? }`. */
interface WithEntry {
  name: string;
  filter?: Record<string, unknown>;
  controls?: Record<string, unknown>;
}

/**
 * Walk the user-supplied `$with` items in `controls` and overlay each joined
 * relation with the policy of its rows (the `$with` inherit-target policy):
 * a relation some scope declares `with.<name>` for gets the union of those
 * sub-scopes (parent authority — silent roles contribute nothing); any other
 * gets the caller's OWN read scopes on the related table, as resolved in
 * `prepareRequest` (for the request's own scopes). Filter conjoined, `$select`
 * restricted, per-relation `controls` gates enforced, recursively.
 *
 * Mutates `controls` in place (matches the `validateControls` contract).
 * Throws `HttpError(403)` if a per-relation control policy is violated. A
 * hidden relation is skipped: moost-db rejects it at every
 * level through `hasField`, byte-for-byte like a nonexistent one.
 */
export function applyArbacRelationScopes(
  controls: Record<string, unknown>,
  scopes: ArbacDbScope[],
  readable?: VisibilityTableSource,
): void {
  const withArr = controls.$with;
  if (!Array.isArray(withArr) || withArr.length === 0) return;
  applyRelationLevel(controls, visibilityFor(scopes, readable));
}

/** One `$with` level of {@link applyArbacRelationScopes}. */
function applyRelationLevel(controls: Record<string, unknown>, vis: MetaVisibility): void {
  const withArr = controls.$with;
  if (!Array.isArray(withArr) || withArr.length === 0) return;

  for (const raw of withArr) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as WithEntry;
    // A dotted name is not loaded by the core — nothing to overlay.
    if (typeof entry.name !== "string" || entry.name.includes(".")) continue;
    // A hidden or nonexistent relation is left to moost-db, which answers
    // `Unknown relation` through `hasField` — identical for both.
    const known =
      (!vis.relationNames || vis.relationNames.has(entry.name)) &&
      isMetaFieldVisible(entry.name, vis);
    const level = known ? vis.relation?.(entry.name) : undefined;
    if (!level) continue;

    const sub = effectiveScope(level.scopes ?? []);
    // Filter overlay — same combiner as the row filter, so the two sites
    // cannot drift on the `$and`-never-spread invariant.
    const conjoined = conjoinScopeFilters(sub.filter, entry.filter);
    if (conjoined) entry.filter = conjoined;

    // Per-relation control gates (e.g. `with.X.controls.$with: false`) judge what
    // the client sent — before the scope's own projection becomes the `$select`.
    const entryControls = entry.controls ?? {};
    enforceControlsPolicy(sub.controls, entryControls);

    const restricted = restrictSelect(entryControls.$select, level, ownFieldCeiling(level, true));
    if (restricted !== undefined) {
      entryControls.$select = restricted;
      entry.controls = entryControls;
    }

    applyRelationLevel(entryControls, level);
  }
}

/**
 * `$select` may be an array of field names (uniquery inclusion list) or a
 * `TProjection` object. The projection algebra operates on the object form
 * (it would read `["a"]` as an exclusion keyed `"0"`), so normalize the array
 * to `{ field: 1 }` first. Returns undefined if the input is empty (caller
 * treats as "no projection set"). A map mixing both modes throws the 400
 * moost-db answers for it (not every source refuses one on its own).
 */
function normalizeSelect(value: unknown): TProjection | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    const out: TProjection = {};
    for (const item of value) {
      if (typeof item === "string") out[item] = 1;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  if (typeof value !== "object") return undefined;
  const flags = Object.values(value);
  if (flags.includes(1) && flags.includes(0)) {
    const message = "Mixed inclusion/exclusion $select maps are not supported";
    throw badRequest("$select", message, "INVALID_QUERY");
  }
  return value as TProjection;
}
