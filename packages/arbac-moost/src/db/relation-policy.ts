import {
  effectiveScope,
  getProjectionMode,
  needsInheritedConjunction,
  unionOutcomes,
} from "@aooth/arbac";
import {
  hasRelationOp,
  isRelationOp,
  viewEntryType,
  writableViewReadOnlyFields,
} from "@atscript/db";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { current, key, tryGetCurrent } from "@wooksjs/event-core";
import { getConstructor, getControllerContext } from "moost";

import {
  conjoinForTable,
  currentScopeFields,
  evaluateArbacCached,
  handlerArbacIds,
  markDbController,
  refuseUnknownScopeKeys,
  requireControllerContext,
} from "../arbac.evaluate";
import type { ArbacDbScope } from "./as-arbac-db-controller";
import { filterFieldPaths, getOrCreate, hasSelfOrAncestor } from "./helpers";
import { warnUnknownProjectionFields } from "./projection-fields";
import {
  buildScopeVisibility,
  identifierProjection,
  identifierSet,
  isMetaFieldVisible,
} from "./visibility";
import type { ArbacRelationResolution, MetaVisibility, VisibilityTableSource } from "./visibility";

/*
 * `$with` inherit-target policy.
 *
 * A relation some read scope declares `with.<name>` for is governed by the
 * declared sub-scopes only (parent authority; roles silent on it contribute
 * nothing). Any other relation inherits the caller's OWN `query` grant on the
 * related table's ARBAC resource, found through the controllers registered
 * with {@link registerArbacDbTarget}. No registered controller, or no grant →
 * the relation is hidden (`hasField` answers `false`, moost-db 400s
 * `Unknown relation`).
 */

/** Relation names to resolve, per level (`$with=a($with=b),c` → `a → { b }`, `c`). */
export type RelationNameTree = Map<string, RelationNameTree>;

// ── Registry: table → ARBAC DB controllers ──────────────────────────────────

/** Registry bucket for controllers without an `app`. */
const NO_APP = {};
type Registry = WeakMap<object, WeakMap<object, Map<Function, object>>>;
/** Controllers by the annotated type they are bound to. */
const registry: Registry = new WeakMap();
/** Controllers over a `@db.view.writable` view, by the view's entry table type (read models). */
const readModels: Registry = new WeakMap();

function register(into: Registry, app: object, target: object, controller: object): void {
  const perApp = getOrCreate(into, app, () => new WeakMap());
  getOrCreate(perApp, target, () => new Map()).set(getConstructor(controller), controller);
}

/**
 * Register an ARBAC DB controller as an owner of its readable's ARBAC
 * resource, so a `$with` from another controller can evaluate the caller's
 * own grant on the joined table. Called once per controller instance (a
 * field initializer of the ARBAC DB controllers). Scoped per moost app and
 * keyed by the readable's annotated type; a newer instance of the same class
 * replaces the older one.
 *
 * A controller over a `@db.view.writable` view is also registered as a
 * read model of the view's entry table: it answers for the table (a `$with`
 * into it, a `ref` / `checkRefs` target) only when no ARBAC controller of the
 * app is registered for the table itself (moost-db's `canonical` flag is not
 * consulted). A `$with` joins the table, so the read model's scopes are
 * narrowed to it there (`narrowToTable`).
 *
 * @returns `true` (so it can initialize a field)
 */
export function registerArbacDbTarget(controller: object): true {
  markDbController(controller);
  const c = controller as { readable?: { type?: object; isWritable?: boolean }; app?: object };
  const target = valueHelpTargets.get(controller)?.source.type ?? c.readable?.type ?? c.readable;
  if (!target) return true;
  const app = c.app ?? NO_APP;
  register(registry, app, target, controller);
  const entry =
    c.readable?.isWritable === true && c.readable.type
      ? viewEntryType(c.readable.type as TAtscriptAnnotatedType)
      : undefined;
  if (entry) register(readModels, app, entry, controller);
  return true;
}

/** Value-help controllers have no `readable`: their visibility source and read handler method. */
const valueHelpTargets = new WeakMap<object, { source: VisibilityTableSource; method: string }>();

/**
 * Register an ARBAC value-help controller as an owner of its bound type's
 * ARBAC resource, so a `ui.valueHelp` binding (or `ref`) from another
 * controller's `/meta` is kept for a caller who can read the dictionary
 * through it (its `runQuery` grant, evaluated against `source`).
 *
 * @returns `true` (so it can initialize a field)
 */
export function registerArbacValueHelpTarget(
  controller: object,
  source: VisibilityTableSource,
): true {
  valueHelpTargets.set(controller, { source, method: "runQuery" });
  return registerArbacDbTarget(controller);
}

/** What the scopes of `controller` are about: its readable, or its value-help source. */
export function readableOf(controller: object): VisibilityTableSource | undefined {
  return (
    valueHelpTargets.get(controller)?.source ??
    (controller as { readable?: VisibilityTableSource }).readable
  );
}

/** The controllers answering for `target`: its own, else its read models. */
function registeredControllers(target: object): object[] {
  const ctx = tryGetCurrent();
  // No event or controller context: the app-less bucket.
  const app =
    (ctx && (getControllerContext(ctx)?.instance as { app?: object } | undefined)?.app) ?? NO_APP;
  const perTarget = registry.get(app)?.get(target) ?? readModels.get(app)?.get(target);
  return perTarget ? [...perTarget.values()] : [];
}

/**
 * Whether an ARBAC DB / value-help controller of the current app serves
 * `type` — stable per-app registration, unlike runtime metadata.
 */
export function isArbacServedType(type: object): boolean {
  return registeredControllers(type).length > 0;
}

/**
 * The ARBAC resource + action a controller's handler is authorized as — the
 * precedence `useArbac()` applies while that handler serves a request.
 * Resource: method `@ArbacResource` → class `@ArbacResource` → controller id
 * → class name. Action: method `@ArbacAction` → `@DbAction` name → class
 * `@ArbacAction` → method `@Id` → method name.
 */
export function resolveHandlerArbacIds(
  instance: object,
  methodName: string,
): { resource: string; action: string } {
  const { resource, action } = handlerArbacIds(instance, methodName);
  return { resource, action };
}

/** A handler to evaluate: its ARBAC ids, plus the readable it serves when not the current controller's. */
export interface ArbacHandlerIds {
  resource: string;
  action: string;
  table?: VisibilityTableSource;
}

/**
 * Evaluate several handlers as ONE surface (memoized per event): the scopes
 * of every allowing handler concatenated (`unionOutcomes`); `undefined` when
 * none allows.
 */
export async function evaluateHandlers(
  ids: ReadonlyArray<ArbacHandlerIds>,
): Promise<ArbacDbScope[] | undefined> {
  return unionOutcomes(await evaluateHandlerOutcomes(ids));
}

/**
 * The raw per-handler outcomes behind {@link evaluateHandlers} (memoized per
 * event). A grant with an unknown scope key is refused ({@link refuseUnknownScopeKeys}),
 * an unknown field in its projection warned about ({@link warnUnknownProjectionFields}).
 */
export function evaluateHandlerOutcomes(
  ids: ReadonlyArray<ArbacHandlerIds>,
): Promise<Array<{ allowed: boolean; scopes?: ArbacDbScope[] }>> {
  const own = readableOf(requireControllerContext().instance);
  return Promise.all(
    ids.map(async (id) => {
      const outcome = await evaluateArbacCached(id.resource, id.action, id.table);
      await refuseUnknownScopeKeys(outcome.scopes, id.resource, id.action);
      warnUnknownProjectionFields(outcome.scopes, id.table ?? own);
      return outcome;
    }),
  );
}

/** The caller's read grant on a type, as {@link evaluateTypeRead} answers it. */
export interface TypeReadGrant {
  scopes: ArbacDbScope[];
  /** The readable the scopes were evaluated against (a registered controller's). */
  table: VisibilityTableSource | undefined;
  /**
   * Set when read models answered (writable views over the type): the fields
   * those views declare themselves — names the scopes may use that the type
   * itself does not have.
   */
  viewFields?: ReadonlySet<string>;
}

/**
 * The caller's read scopes on the readable of annotated type `type` (a
 * `$with` / `ref` target) through its registered ARBAC DB controllers (their
 * `query` handler, each evaluated against ITS table's schema), plus a
 * registered controller's readable — `null` when none is registered or none
 * allows.
 */
export async function evaluateTypeRead(type: object): Promise<TypeReadGrant | null> {
  const controllers = registeredControllers(type) as Array<{ readable?: VisibilityTableSource }>;
  if (controllers.length === 0) return null;
  const scopes = await evaluateHandlers(
    controllers.map((c) => ({
      ...resolveHandlerArbacIds(c, valueHelpTargets.get(c)?.method ?? "query"),
      table: readableOf(c),
    })),
  );
  if (!scopes) return null;
  let viewFields: Set<string> | undefined;
  for (const c of controllers) {
    const view = c.readable?.isWritable === true ? c.readable.type : undefined;
    if (!view || view === type) continue;
    viewFields ??= new Set();
    for (const f of writableViewReadOnlyFields(view as TAtscriptAnnotatedType)) viewFields.add(f);
  }
  return { scopes, table: readableOf(controllers[0]), viewFields };
}

/**
 * Read-model scopes (evaluated against writable views) narrowed to the
 * views' entry table, where a `$with` joins: a projection key naming a
 * view's own field (or a path below one) is dropped — an include list left
 * empty keeps the table's identifiers; a scope whose `filter` names one
 * contributes nothing (it cannot be evaluated on the table). `undefined`
 * when no scope is left — the relation is hidden, as without a grant.
 */
function narrowToTable(
  scopes: readonly ArbacDbScope[],
  viewFields: ReadonlySet<string>,
  identifiers: ReadonlySet<string>,
): ArbacDbScope[] | undefined {
  const viewOwn = (path: string) => hasSelfOrAncestor(viewFields, path);
  const out: ArbacDbScope[] = [];
  for (const scope of scopes) {
    if (scope.filter && [...filterFieldPaths(scope.filter)].some(viewOwn)) continue;
    const projection = scope.projection;
    if (!projection || !Object.keys(projection).some(viewOwn)) {
      out.push(scope);
      continue;
    }
    const kept = Object.entries(projection).filter(([path]) => !viewOwn(path));
    const { projection: _dropped, ...rest } = scope;
    if (kept.length > 0) {
      out.push({ ...rest, projection: Object.fromEntries(kept) });
    } else if (getProjectionMode(projection) === "exclude") {
      out.push(rest);
    } else {
      const ids = identifierProjection(identifiers);
      if (ids) out.push({ ...rest, projection: ids });
    }
  }
  return out.length > 0 ? out : undefined;
}

// ── Resolution ──────────────────────────────────────────────────────────────

/**
 * Deepest `$with` nesting resolved: the request controls the depth, and each
 * level may evaluate grants. A deeper relation stays unresolved (hidden).
 */
const MAX_WITH_DEPTH = 16;

/**
 * Relation names a parsed `$with` control reaches, per level. A dotted
 * name (`a.b`) nests like `a($with=b)`. The relational predicates of each
 * entry's sub-filter (`$with=a(b=$some(…))`) join the entry's level
 * ({@link relationFilterNameTree}).
 */
export function withNameTree(
  withArr: unknown,
  into: RelationNameTree = new Map(),
  depth = 0,
): RelationNameTree {
  if (!Array.isArray(withArr) || depth >= MAX_WITH_DEPTH) return into;
  for (const raw of withArr) {
    const entry = raw as {
      name?: unknown;
      filter?: unknown;
      controls?: { $with?: unknown };
      $with?: unknown;
    } | null;
    const name = typeof raw === "string" ? raw : entry?.name;
    if (typeof name !== "string" || !name) continue;
    const segments = name.split(".");
    if (depth + segments.length > MAX_WITH_DEPTH) continue;
    let level = into;
    for (const segment of segments) level = getOrCreate(level, segment, () => new Map());
    if (entry && typeof entry === "object") {
      withNameTree(entry.controls?.$with ?? entry.$with, level, depth + segments.length);
      relationFilterNameTree(entry.filter, level, depth + segments.length);
    }
  }
  return into;
}

/**
 * Relation names the relational predicates of a filter reach, per level
 * (`ticket=$some(team=$some(…))` → `ticket → { team }`), through
 * `$and` / `$or` / `$not` and nested predicate operands. Only reads
 * `filter` (moost-db hands `prepareRequest` a deep-frozen copy).
 */
export function relationFilterNameTree(
  filter: unknown,
  into: RelationNameTree = new Map(),
  depth = 0,
): RelationNameTree {
  if (!filter || typeof filter !== "object" || depth >= MAX_WITH_DEPTH) return into;
  for (const [k, value] of Object.entries(filter as Record<string, unknown>)) {
    if (k === "$and" || k === "$or") {
      if (Array.isArray(value)) for (const c of value) relationFilterNameTree(c, into, depth);
    } else if (k === "$not") {
      relationFilterNameTree(value, into, depth);
    } else if (!k.startsWith("$") && hasRelationOp(value)) {
      const level = getOrCreate(into, k, () => new Map());
      for (const [op, operand] of Object.entries(value)) {
        if (isRelationOp(op)) relationFilterNameTree(operand, level, depth + 1);
      }
    }
  }
  return into;
}

/**
 * Whether `resolved` names a relation the caller cannot load: nonexistent,
 * without a grant, or left out by the scopes' projection.
 */
function namesHidden(
  resolved: ArbacRelationResolution,
  scopes: readonly ArbacDbScope[],
  table: VisibilityTableSource,
): boolean {
  const vis = buildScopeVisibility(scopes as ArbacDbScope[], table, { relations: resolved });
  return [...resolved].some(([name, node]) => !node || !isMetaFieldVisible(name, vis));
}

/**
 * Resolve every relation in `names` against `scopes` over `table` into the
 * visibility its joined rows obey: a declared `with.<name>` → its
 * sub-scopes; otherwise the caller's own read grant on the related table
 * (`null` = hidden) — a read model's grant narrowed to the table
 * ({@link narrowToTable}). Recurses into nested names — the decision is made
 * here once; `MetaVisibility.relation()` only reads it.
 *
 * When a level names a hidden or nonexistent relation, the level's OTHER
 * relations are resolved too (one level deep — `listSiblings: false` skips
 * it), so the `Unknown relation` 400 can list the relations the caller may
 * use — never the hidden ones.
 */
export async function resolveRelationTree(
  scopes: readonly ArbacDbScope[],
  table: VisibilityTableSource | undefined,
  names: RelationNameTree,
  opts: { listSiblings?: boolean } = {},
): Promise<ArbacRelationResolution> {
  const out = new Map<string, MetaVisibility | null>();
  const resolveOne = async (name: string, nested: RelationNameTree): Promise<void> => {
    const target = table?.relatedTable?.(name);
    const declared = effectiveScope(scopes).withScopes(name) as ArbacDbScope[];
    // A declared sub-scope governs alone (parent authority) — unless a
    // credential conjunction marked it one-sided: then it is conjoined with
    // the caller's own grant on the related table (none → hidden).
    const inherits = declared.length === 0 || declared.some(needsInheritedConjunction);
    const read = inherits && target ? await evaluateTypeRead(target.type ?? target) : null;
    // Read models' scopes speak the views' terms; the join reads the table.
    const own = read?.viewFields
      ? narrowToTable(read.scopes, read.viewFields, identifierSet(target))
      : read?.scopes;
    let nodeScopes: ArbacDbScope[] | undefined = inherits ? own : declared;
    if (nodeScopes && declared.length > 0 && inherits) {
      nodeScopes = [conjoinForTable(declared, nodeScopes, target, await currentScopeFields())];
    }
    if (!nodeScopes) {
      out.set(name, null);
      return;
    }
    const relations =
      nested.size > 0 ? await resolveRelationTree(nodeScopes, target, nested, opts) : undefined;
    out.set(name, buildScopeVisibility(nodeScopes, target, { relations }));
  };
  await Promise.all([...names].map(([name, nested]) => resolveOne(name, nested)));
  if (opts.listSiblings !== false && table?.relations && namesHidden(out, scopes, table)) {
    const siblings = [...table.relations.keys()].filter((name) => !out.has(name));
    await Promise.all(siblings.map((name) => resolveOne(name, new Map())));
  }
  return out;
}

// The current request's `$with` resolution (set by `prepareRequest`), with
// the readable it was resolved for.
const requestRelationsKey = key<
  { readable: VisibilityTableSource | undefined; relations: ArbacRelationResolution } | undefined
>("arbac.db.relations");

/**
 * Per-request `$with` policy for the ARBAC DB controllers' `prepareRequest`:
 * resolves every relation `controls.$with` names (recursively) and every
 * relation the client `filter`'s relational predicates name
 * (`ticket=$some(…)`, also inside `$with` sub-filters), and stores the
 * resolution the request's visibility reads.
 *
 * @returns the relation names resolved, per level
 */
export async function resolveRequestRelations(
  scopes: readonly ArbacDbScope[],
  controls: Record<string, unknown> | undefined,
  readable: VisibilityTableSource | undefined,
  filter?: unknown,
): Promise<RelationNameTree> {
  const names = withNameTree(controls?.$with);
  // Siblings are listed only for `$with`'s `Unknown relation` message.
  const listSiblings = names.size > 0;
  relationFilterNameTree(filter, names);
  if (names.size === 0) return names;
  const relations = await resolveRelationTree(scopes, readable, names, { listSiblings });
  current().set(requestRelationsKey, { readable, relations });
  return names;
}

/**
 * The resolution {@link resolveRequestRelations} stored for the current
 * event, if any — only for the readable it was resolved for: another
 * controller evaluated in the same event (a `@DbActionsFrom` source) never
 * sees the delegating request's `$with` resolution.
 */
export function requestRelations(
  readable: VisibilityTableSource | undefined,
): ArbacRelationResolution | undefined {
  const ctx = current();
  const stored = ctx.has(requestRelationsKey) ? ctx.get(requestRelationsKey) : undefined;
  return stored && stored.readable === readable ? stored.relations : undefined;
}
