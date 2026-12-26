import { effectiveScope } from "@aooth/arbac";
import type { ControlGate } from "@aooth/arbac";
import { NAV_PROP_ANNOTATIONS } from "@atscript/core/nav";
import { soleUnionMember } from "@atscript/db";
import type { AtscriptQueryNode, TCrudOp, TMetaResponse } from "@atscript/db";
import { DB_CRUD_HANDLERS, resolveTerminalRef, VALUE_HELP_CRUD_HANDLERS } from "@atscript/moost-db";
import type { TDbIndexFieldPaths } from "@atscript/moost-db";
import type {
  TAtscriptAnnotatedType,
  TSerializedAnnotatedType,
  TSerializedAnnotatedTypeInner,
} from "@atscript/typescript/utils";
import { getConstructor, getMoostMate } from "moost";

import { arbacIdsFromMeta, currentMoostArbac, requireControllerContext } from "../arbac.evaluate";
import type { TArbacMeta } from "../arbac.mate";
import type { ArbacDbScope } from "./as-arbac-db-controller";
import { getOrCreate, hasSelfOrAncestor, navFieldsOf, schemaKey } from "./helpers";
import { memoMetaProjection, metaDecisionKey } from "./meta-memo";
import type { MetaRecordContext } from "./meta-memo";
import {
  evaluateHandlers,
  evaluateTypeRead,
  isArbacServedType,
  resolveHandlerArbacIds,
  resolveRelationTree,
} from "./relation-policy";
import type { ArbacHandlerIds, RelationNameTree } from "./relation-policy";
import {
  buildScopeVisibility,
  collectWriteVisibility,
  identifierSet,
  isIdentifierSet,
  isMetaFieldVisible,
  tablePolicy,
  visibleRelation,
} from "./visibility";
import type { MetaVisibility, VisibilityTableSource } from "./visibility";

/**
 * Exact-or-ancestor membership in the write whitelist: `credit.credentials.user`
 * matches a `credit.credentials` grant. A path through nav relations is
 * writable only when each of them is opted into nested writes
 * ({@link MetaVisibility.nestedWrites}); a field a write never carries never
 * is — a `@db.column.derived` / `@db.compute` / `@db.compute.host` field, a
 * writable view's own field (a join column): its payload value is dropped —
 * nor is one only the ops its `@db.writable.*` flag bars would write
 * ({@link MetaVisibility.lifecycleLocked}).
 */
function isPathWritable(path: string, vis: MetaVisibility): boolean {
  const writable = vis.writable;
  if (!writable) return false;
  const readOnly = tablePolicy(vis.table).readOnly;
  if (readOnly.size > 0 && hasSelfOrAncestor(readOnly, path)) return false;
  if (vis.lifecycleLocked && hasSelfOrAncestor(vis.lifecycleLocked, path)) return false;
  if (isForced(path, vis)) return false;
  if (!relationsListed(path, vis)) return false;
  return writable === "all" || hasSelfOrAncestor(writable, path);
}

/** Every nav relation `path` goes through is in {@link MetaVisibility.nestedWrites}, by its own path. */
function relationsListed(path: string, vis: MetaVisibility): boolean {
  let table = vis.table;
  let names = vis.relationNames;
  let prefix = "";
  for (const name of path.split(".")) {
    if (!names?.has(name) && !table?.navFields?.has(name)) return true;
    if (!vis.nestedWrites?.has(prefix + name)) return false;
    prefix += `${name}.`;
    table = table?.relatedTable?.(name);
    names = undefined;
  }
  return true;
}

/** `path` (or an ancestor) is pinned by the write scopes' `set` — see {@link MetaVisibility.forced}. */
function isForced(path: string, vis: MetaVisibility): boolean {
  return !!vis.forced?.size && hasSelfOrAncestor(vis.forced, path);
}

/**
 * A visible `path` the caller's write grant cannot write — pinned by `set`,
 * or neither it nor a part of it is in `allowedFields` — so `/meta` marks it
 * `readOnly` and forms never send it. No write grant → never. Not pinned, the
 * PK / `preferredId` (`alwaysVisible`, what forms address rows by) and the
 * version column every write keeps → never.
 */
function isWriteLocked(path: string, vis: MetaVisibility, versionColumn?: string): boolean {
  if (!vis.writable) return false;
  // The row locators (PK, `preferredId`) and the version column are never marked, even when `set`
  // pins them: an edit form addresses the row with them, and the server overwrites a pinned value anyway.
  if (path === versionColumn || hasSelfOrAncestor(vis.alwaysVisible, path)) return false;
  if (isForced(path, vis)) return true;
  return !isPathWritable(path, vis) && !hasWritableDescendant(path, vis.writable);
}

/**
 * Foreign `ref` targets for `/meta` pruning: annotated type → the caller's
 * visibility on it, or `null` when the caller cannot read it.
 */
export type MetaRefTargets = ReadonlyMap<object, MetaVisibility | null>;

/**
 * Prune a `/meta` envelope down to the fields the principal's read scopes can
 * ever surface, so a scoped UI cannot even OFFER an out-of-scope column (the
 * designed contract: the projection removes fields from the META entirely,
 * not just from row payloads). Pruned facets:
 *
 * - `fields` — the flat capability map (sortable/filterable flags). With a
 *   write grant ({@link MetaVisibility.writable}), a hidden field the caller
 *   may write is kept as `writeOnly`, and a visible one it may not write is
 *   marked `readOnly` (see `isWriteLocked`).
 * - `type` — the serialized annotated type (what dynamic clients build
 *   tables/forms from); nested object props prune by dot-path. A visible
 *   relation's nav prop is pruned by that relation's visibility (declared
 *   sub-scope or the caller's own grant on the target), recursively. A
 *   `ref` whose target field is hidden (own table) or whose target table the
 *   caller cannot read (`refTargets`) is stripped.
 * - `relations` — hidden relations dropped.
 * - `versionColumn` — dropped when the OCC column itself is hidden.
 *
 * NEVER mutates the input — the base controller caches the static envelope
 * (`applyMetaOverlay` contract); every pruned branch is a fresh object.
 */
export function pruneMetaByVisibility(
  meta: TMetaResponse,
  vis: MetaVisibility,
  refTargets?: MetaRefTargets,
): TMetaResponse {
  const fields: TMetaResponse["fields"] = {};
  for (const [path, fieldMeta] of Object.entries(meta.fields)) {
    if (isMetaFieldVisible(path, vis)) {
      fields[path] =
        !fieldMeta.readOnly && isWriteLocked(path, vis, meta.versionColumn)
          ? { ...fieldMeta, readOnly: true }
          : fieldMeta;
    } else if (isPathWritable(path, vis)) {
      // Writable-but-unreadable: keep the descriptor as write-only. Reads
      // still never surface it (the read projection stands); everything that
      // reads the value is off, so it can't be probed.
      const entry = { ...fieldMeta, writeOnly: true as const, filterable: false, sortable: false };
      delete entry.groupable;
      delete entry.bucketable;
      delete entry.numeric;
      delete entry.geo;
      fields[path] = entry;
    }
  }

  // A top-level relation name IS its own path head.
  const relationNames = new Set(meta.relations.map((r) => r.name));
  const relations = meta.relations.filter((r) => isMetaFieldVisible(r.name, vis));

  const out: TMetaResponse = {
    ...meta,
    fields,
    relations,
    type: pruneSerializedType(inlineTypeRefs(meta.type), {
      basePath: "",
      vis,
      relationNames,
      refTargets,
    }) as TSerializedAnnotatedType,
  };
  if (out.versionColumn !== undefined && !isMetaFieldVisible(out.versionColumn, vis)) {
    delete out.versionColumn;
  }
  return out;
}

/**
 * Replace every `$ref` entry with a copy of the body serialized under its `id`
 * (the first node carrying that id), so each use is pruned by ITS OWN path's
 * visibility. A shared body pruned once would resolve, on the client, to the
 * first use's shape at every other use: hidden fields leak through a later
 * `$ref`, and a hidden first use leaves later `$ref`s dangling. An `own`
 * entry keeps its own metadata / optional / `ref`. Unknown ids and recursive
 * back-references stay `$ref`s (a recursive one points at an ancestor that is
 * itself retained). Never mutates the (cached) input.
 */
function inlineTypeRefs<T extends TSerializedAnnotatedTypeInner>(root: T): T {
  return getOrCreate(inlinedCache, root, () => {
    const bodies = new Map<string, TSerializedAnnotatedTypeInner>();
    collectBodies(root, bodies);
    if (bodies.size === 0) return root;
    const ctx: InlineCtx = { bodies, budget: MAX_INLINED_NODES, n: 0 };
    return inlineNode(root, ctx, new Map(), false) ?? root;
  }) as T;
}

// Per static envelope type (identity-stable): the relation names / ref targets
// and the pruning must all walk the SAME inlined tree.
const inlinedCache = new WeakMap<object, TSerializedAnnotatedTypeInner>();

type TypeNode = TSerializedAnnotatedTypeInner;

/**
 * Total nodes that may be materialised by inlining `$ref` bodies. A DAG schema
 * that reuses a type at several levels inlines exponentially; past the budget
 * the affected fields are dropped (fail closed), never left unpruned.
 */
export const MAX_INLINED_NODES = 20_000;

interface InlineCtx {
  bodies: Map<string, TypeNode>;
  budget: number;
  n: number;
}

function childNodes(node: TypeNode): TypeNode[] {
  const def = node.type as unknown as Record<string, unknown>;
  const out: TypeNode[] = [];
  if (def.kind === "object") {
    out.push(...Object.values(def.props as Record<string, TypeNode>));
    for (const p of (def.propsPatterns as Array<{ def: TypeNode }> | undefined) ?? []) {
      out.push(p.def);
    }
  } else if (def.kind === "array") out.push(def.of as TypeNode);
  else if (Array.isArray(def.items)) out.push(...(def.items as TypeNode[]));
  const refType = node.ref?.type as TypeNode | undefined;
  if (refType && (refType as { type?: unknown }).type) out.push(refType);
  return out;
}

function collectBodies(node: TypeNode, bodies: Map<string, TypeNode>): void {
  if (node.type.kind === "$ref") return;
  if (node.id !== undefined && !bodies.has(node.id)) bodies.set(node.id, node);
  for (const child of childNodes(node)) collectBodies(child, bodies);
}

function inlineNode(
  node: TypeNode,
  ctx: InlineCtx,
  stack: ReadonlyMap<string, string>,
  inlining: boolean,
): TypeNode | undefined {
  const def = node.type;
  if (def.kind === "$ref") {
    const ancestor = stack.get(def.id);
    // Recursive back-reference: point it at THIS copy's own ancestor id.
    if (ancestor !== undefined) return { ...node, type: { ...def, id: ancestor } };
    const body = ctx.bodies.get(def.id);
    if (!body) return node;
    const inlined = inlineNode(body, ctx, stack, true);
    if (!inlined) return undefined;
    if (!def.own) return inlined;
    const { ref: _ref, optional: _optional, ...rest } = inlined;
    return {
      ...rest,
      metadata: node.metadata,
      ...(node.optional === undefined ? {} : { optional: node.optional }),
      ...(node.ref ? { ref: node.ref } : {}),
    };
  }
  if (inlining && --ctx.budget < 0) return undefined; // fail closed: drop, never keep unpruned
  // Every id-bearing node gets a unique id, so a copy pruned for one path can
  // never be what another copy's back-reference resolves to client-side.
  let nextStack = stack;
  let out: TypeNode = node;
  if (node.id !== undefined) {
    const copyId = `${node.id}#${++ctx.n}`;
    nextStack = new Map(stack).set(node.id, copyId);
    out = { ...node, id: copyId };
  }
  const d = def as unknown as Record<string, unknown>;
  if (d.kind === "object") {
    const props: Record<string, TypeNode> = {};
    for (const [k, v] of Object.entries(d.props as Record<string, TypeNode>)) {
      const r = inlineNode(v, ctx, nextStack, inlining);
      if (r) props[k] = r;
    }
    const propsPatterns: Array<{ def: TypeNode }> = [];
    for (const p of (d.propsPatterns as Array<{ def: TypeNode }> | undefined) ?? []) {
      const r = inlineNode(p.def, ctx, nextStack, inlining);
      if (r) propsPatterns.push({ ...p, def: r });
    }
    out = { ...out, type: { ...def, props, propsPatterns } as typeof def };
  } else if (d.kind === "array") {
    const of = inlineNode(d.of as TypeNode, ctx, nextStack, inlining) ?? emptyStub();
    out = { ...out, type: { ...def, of } as typeof def };
  } else if (Array.isArray(d.items)) {
    const items = (d.items as TypeNode[]).map(
      (i) => inlineNode(i, ctx, nextStack, inlining) ?? emptyStub(),
    );
    out = { ...out, type: { ...def, items } as typeof def };
  }
  const refType = out.ref?.type as TypeNode | undefined;
  if (out.ref && refType && (refType as { type?: unknown }).type) {
    const r = inlineNode(refType, ctx, nextStack, inlining);
    if (r) out = { ...out, ref: { ...out.ref, type: r } };
    else {
      const { ref: _r, ...noRef } = out;
      out = noRef;
    }
  }
  return out;
}

/** A body-less placeholder for a positional child dropped by the inline budget. */
function emptyStub(): TypeNode {
  return {
    $v: 2,
    type: { kind: "object", props: {}, propsPatterns: [], tags: [] },
    metadata: {},
  } as unknown as TypeNode;
}

/**
 * Copy-on-prune walk over a serialized type node. `basePath` is the flattened
 * dot-path prefix ("" at the root). Relation props (nav props named in
 * `meta.relations` at the root, or carrying a `db.rel.*` annotation inside a
 * joined type) are dropped when invisible and pruned by the relation's
 * visibility otherwise (a hand-built visibility without one keeps them
 * whole). Own-field subtrees prune recursively so an include-mode union like
 * `{ "password.hash": 1 }` keeps `password` with only `hash` inside.
 */
interface PruneLevel {
  /** The flattened dot-path prefix (`""` at a table root). */
  basePath: string;
  vis: MetaVisibility;
  /** The relation names of the level's table (nav props at its root). */
  relationNames: ReadonlySet<string>;
  refTargets: MetaRefTargets | undefined;
  /** Inside a union / intersection / tuple branch (flat-map entries are merged across branches). */
  inBranch?: boolean;
}

function pruneSerializedType(
  node: TSerializedAnnotatedTypeInner,
  level: PruneLevel,
): TSerializedAnnotatedTypeInner {
  const { basePath, vis, relationNames, refTargets } = level;
  const def = node.type;
  if (def.kind === "object") {
    const props: Record<string, TSerializedAnnotatedTypeInner> = {};
    for (const [name, prop] of Object.entries(def.props)) {
      const path = basePath ? `${basePath}.${name}` : name;
      if (basePath === "" && (relationNames.has(name) || isNavProp(prop))) {
        if (!isMetaFieldVisible(name, vis)) {
          // Unreadable but opted into nested writes (`nestedWrites`): keep
          // the shape, stamped write-only, with the relations behind it that
          // are listed too. Any other relation is no write affordance — its
          // nested writes answer 403.
          if (vis.nestedWrites?.has(name) && isPathWritable(name, vis)) {
            props[name] = stampWriteOnly(withListedRelations(prop, name, vis.nestedWrites));
          }
          continue;
        }
        const sub = vis.relation?.(name);
        props[name] = sub
          ? pruneSerializedType(prop, {
              basePath: "",
              vis: sub,
              relationNames: sub.relationNames ?? NO_NAMES,
              refTargets,
            })
          : prop;
        continue;
      }
      const child = { ...level, basePath: path };
      const own = withFillTargets(prop, basePath, vis);
      if (!isMetaFieldVisible(path, vis)) {
        if (isPathWritable(path, vis)) {
          // Keep the whole subtree (clients need the full shape to WRITE it),
          // stamped write-only so forms render set-only inputs.
          props[name] = withVisibleTargets(
            stampWriteOnly(own),
            path,
            vis,
            refTargets,
            level.inBranch,
          );
        } else if (hasWritableDescendant(path, vis.writable)) {
          // A hidden parent of writable leaves: keep only those (the walk
          // below drops every other hidden child), stamped write-only.
          props[name] = withVisibleTargets(
            stampWriteOnly(pruneSerializedType(own, child)),
            path,
            vis,
            refTargets,
            level.inBranch,
          );
        }
        continue;
      }
      const pruned = pruneSerializedType(own, child);
      props[name] = withVisibleTargets(
        isForced(path, vis) ? stampReadOnly(pruned) : pruned,
        path,
        vis,
        refTargets,
        level.inBranch,
      );
    }
    const pruned = { ...node, type: { ...def, props } };
    // Wildcard props of a table-level object (a nested object's patterns are gated with its prop).
    if (basePath !== "" || !def.propsPatterns?.length || !vis.table?.flatMap || !refTargets) {
      return pruned;
    }
    const runtime = level.inBranch ? undefined : (vis.table?.type as TAtscriptAnnotatedType);
    return gateChildren(pruned, runtime, vis, refTargets, false);
  }
  if (def.kind === "array") {
    return { ...node, type: { ...def, of: pruneSerializedType(def.of, level) } };
  }
  if (def.kind === "union" || def.kind === "intersection" || def.kind === "tuple") {
    return {
      ...node,
      type: {
        ...def,
        items: def.items.map((item) => pruneSerializedType(item, { ...level, inBranch: true })),
      },
    };
  }
  return node;
}

/** The nav type `node` at relation path `at` without the relations behind it that are not `listed`. */
function withListedRelations(
  node: TSerializedAnnotatedTypeInner,
  at: string,
  listed: ReadonlySet<string>,
): TSerializedAnnotatedTypeInner {
  const def = node.type;
  if (def.kind === "object") {
    const props: Record<string, TSerializedAnnotatedTypeInner> = {};
    for (const [name, prop] of Object.entries(def.props)) {
      if (!isNavProp(prop)) props[name] = prop;
      else if (listed.has(`${at}.${name}`)) {
        props[name] = withListedRelations(prop, `${at}.${name}`, listed);
      }
    }
    return { ...node, type: { ...def, props } };
  }
  if (def.kind === "array") {
    return { ...node, type: { ...def, of: withListedRelations(def.of, at, listed) } };
  }
  if (def.kind === "union" || def.kind === "intersection") {
    const items = def.items.map((item) => withListedRelations(item, at, listed));
    return { ...node, type: { ...def, items } };
  }
  return node;
}

function stampWriteOnly(node: TSerializedAnnotatedTypeInner): TSerializedAnnotatedTypeInner {
  return { ...node, metadata: { ...node.metadata, "db.writeOnly": true } };
}

function stampReadOnly(node: TSerializedAnnotatedTypeInner): TSerializedAnnotatedTypeInner {
  return { ...node, metadata: { ...node.metadata, "meta.readonly": true } };
}

/** A strict descendant of `path` is in the write whitelist. */
function hasWritableDescendant(path: string, writable: MetaVisibility["writable"]): boolean {
  if (!writable || writable === "all") return false;
  const prefix = `${path}.`;
  for (const f of writable) if (f.startsWith(prefix)) return true;
  return false;
}

function withoutRef(node: TSerializedAnnotatedTypeInner): TSerializedAnnotatedTypeInner {
  const { ref: _ref, ...rest } = node;
  // Without a `ui.valueHelp` of its own the `ref` was the field's picker binding: its fills,
  // columns and label go with it
  return rest.metadata && rest.metadata[UI_VALUE_HELP] === undefined
    ? { ...rest, metadata: withoutBindingKeys(rest.metadata) }
    : rest;
}

/** The `/meta` annotation key of a dictionary value-help binding (`@ui.valueHelp`); a string constant — arbac-moost does not import `@atscript/ui`. */
const UI_VALUE_HELP = "ui.valueHelp";

/**
 * `@ui.valueHelp.fill` / `@ui.valueHelp.column` (@atscript/ui): they name fields of the
 * field's own binding (`ui.valueHelp`, else its `ref`) — fill sources and picker-dialog columns.
 */
const UI_VALUE_HELP_FILL = "ui.valueHelp.fill";
const UI_VALUE_HELP_COLUMN = "ui.valueHelp.column";
/**
 * `@ui.valueHelp.label` (@atscript/ui): the binding's field the bound field shows as its
 * text. Not a picker field ({@link pickerFieldsOf}): hidden, only the key goes — the UI falls back
 * to the dictionary's `@ui.dict.label`, else the code.
 */
const UI_VALUE_HELP_LABEL = "ui.valueHelp.label";

/** Drop the keys naming fields of the field's own binding (fills, columns, label): they go with it. */
function withoutBindingKeys(metadata: Record<string, unknown>): Record<string, unknown> {
  const {
    [UI_VALUE_HELP_FILL]: _fill,
    [UI_VALUE_HELP_COLUMN]: _column,
    [UI_VALUE_HELP_LABEL]: _label,
    ...rest
  } = metadata;
  return rest;
}

/** The dictionary fields a flat-map entry's fills read and its picker dialog shows. */
function pickerFieldsOf(entry: TAtscriptAnnotatedType | undefined): string[] {
  const fills = entry?.metadata?.get?.(UI_VALUE_HELP_FILL) as
    | Array<{ targetField?: unknown }>
    | undefined;
  const columns = entry?.metadata?.get?.(UI_VALUE_HELP_COLUMN) as unknown[] | undefined;
  return [...(fills ?? []).map((f) => f?.targetField), ...(columns ?? [])].filter(
    (f): f is string => typeof f === "string",
  );
}

/** A table a field points at, and the fields it names there. */
interface Target {
  type: object;
  fields: string[];
}

/**
 * Drop the `ui.valueHelp.fill` entries whose `local` (a sibling of the bound field) is no input
 * here: pinned by `set` (a pick writes a `meta.readonly` field, and
 * the server overwrites it) or not served.
 */
function withFillTargets(
  node: TSerializedAnnotatedTypeInner,
  basePath: string,
  vis: MetaVisibility,
): TSerializedAnnotatedTypeInner {
  const fills = node.metadata?.[UI_VALUE_HELP_FILL] as Array<{ local?: unknown }> | undefined;
  if (!Array.isArray(fills)) return node;
  const kept = fills.filter(({ local }) => {
    if (typeof local !== "string") return false;
    const path = basePath ? `${basePath}.${local}` : local;
    return !isForced(path, vis) && (isMetaFieldVisible(path, vis) || isPathWritable(path, vis));
  });
  if (kept.length === fills.length) return node;
  const { [UI_VALUE_HELP_FILL]: _fill, ...metadata } = node.metadata;
  return {
    ...node,
    metadata: kept.length > 0 ? { ...metadata, [UI_VALUE_HELP_FILL]: kept } : metadata,
  };
}

function withoutBinding(node: TSerializedAnnotatedTypeInner): TSerializedAnnotatedTypeInner {
  const { [UI_VALUE_HELP]: _binding, ...metadata } = node.metadata;
  return { ...node, metadata: withoutBindingKeys(metadata) };
}

// Per runtime flat-map entry: static, so resolved once (`null` = no binding).
const bindingCache = new WeakMap<object, Target | null>();

/**
 * The runtime `ui.valueHelp` binding of a flat-map entry — the dictionary and
 * the fields it names there: the committed `field`, every field its static
 * filter reads, its fill sources and dialog columns. `undefined` = no binding; `null` = a binding that
 * cannot be resolved (callers fail closed and strip it).
 */
function bindingOf(entry: unknown): Target | null | undefined {
  const raw = (entry as TAtscriptAnnotatedType | undefined)?.metadata?.get?.(UI_VALUE_HELP) as
    | { target?: unknown; field?: unknown; filter?: AtscriptQueryNode }
    | undefined;
  if (!raw) return undefined;
  let binding = bindingCache.get(entry as object);
  if (binding === undefined) {
    binding = resolveBinding(raw, pickerFieldsOf(entry as TAtscriptAnnotatedType));
    bindingCache.set(entry as object, binding);
  }
  return binding;
}

function resolveBinding(
  raw: { target?: unknown; field?: unknown; filter?: AtscriptQueryNode },
  pickerFields: string[],
): Target | null {
  try {
    const t = raw.target as (() => object) | { type: () => object } | undefined;
    const type = typeof t === "function" ? t() : t?.type();
    if (!type) return null;
    const fields = typeof raw.field === "string" ? [raw.field] : [];
    if (raw.filter) collectLeftFields(raw.filter, fields);
    return { type, fields: [...fields, ...pickerFields] };
  } catch {
    return null;
  }
}

/**
 * The dictionary fields a value-help filter reads: the left side of each
 * comparison. A right-hand field reference names a field of the form the
 * picker opens in (a host reference), not of the dictionary.
 */
function collectLeftFields(node: AtscriptQueryNode, out: string[]): void {
  if ("$and" in node) for (const child of node.$and) collectLeftFields(child, out);
  else if ("$or" in node) for (const child of node.$or) collectLeftFields(child, out);
  else if ("$not" in node) collectLeftFields(node.$not, out);
  else out.push(node.left.field);
}

/** Every table a flat-map entry points at: its `ref` target and its value-help binding. */
function targetsOf(entry: unknown): Target[] {
  const ref = refTargetOf(entry);
  const binding = bindingOf(entry);
  return [ref, binding].filter((t): t is Target => !!t);
}

/**
 * The `ref` atscript-db serves on a runtime prop (`applyTerminalRefs`): its own, else, for a
 * nullable `X.id | null`, the one value member's `ref` when it names a field. The prop (and its
 * flat-map entry) is then the union itself, without a `ref`.
 */
function servedRefOf(def: TAtscriptAnnotatedType): TAtscriptAnnotatedType["ref"] {
  if (def.ref) return def.ref;
  const member = def.type?.kind === "union" ? soleUnionMember(def) : undefined;
  return member?.ref?.field ? member.ref : undefined;
}

/** The field a runtime prop's `ref` finally points at (the same terminal `/meta` serializes). */
function refTargetOf(entry: unknown): Target | undefined {
  const def = entry as TAtscriptAnnotatedType | undefined;
  const ref = def && servedRefOf(def);
  if (!ref) return undefined;
  // Without a `ui.valueHelp` of its own the `ref` (an FK) is the field's picker binding
  const picker = def.metadata?.get?.(UI_VALUE_HELP) === undefined ? pickerFieldsOf(def) : [];
  const terminal = resolveTerminalRef(ref === def.ref ? def : { ...def, ref });
  if (terminal) {
    return {
      type: terminal.type,
      fields: [...(terminal.field ? [terminal.field] : []), ...picker],
    };
  }
  try {
    const { type, field } = ref;
    return { type: type(), fields: [...(field ? [field] : []), ...picker] };
  } catch {
    return undefined;
  }
}

/**
 * Whether a no-field target type is table-served (so its read visibility must
 * be checked). Decided from STABLE information only, never from the runtime
 * `db.http.path` metadata: moost-db mirrors it after init, deletes it for an
 * ambiguous model and rewrites it when another app publishes, so a pure
 * value-help dictionary whose only `db.*` key is that mirror would flip.
 * Served when (1) an ARBAC controller of THIS app is registered for the type
 * (fail closed: guarded here => readability is checked), or (2) the schema
 * declares a `db.*` annotation other than `db.http.path` (`db.table`,
 * `db.view`, ...).
 */
function isDbServed(type: object): boolean {
  if (isArbacServedType(type)) return true;
  const meta = (type as TAtscriptAnnotatedType).metadata as
    | ReadonlyMap<string, unknown>
    | undefined;
  if (!meta || typeof meta.keys !== "function") return false;
  for (const key of meta.keys()) if (key.startsWith("db.") && key !== "db.http.path") return true;
  return false;
}

/**
 * A target survives when the caller can read its table AND see every field it
 * names: a self-target against this level's visibility, a foreign one against
 * the caller's visibility on that table (`refTargets`; unreadable → hidden). A
 * target naming no field (a prop typed as a table interface, `@db.json snap?:
 * Dict`) still needs the table readable, unless the type is not table-served.
 */
function isTargetVisible(target: Target, vis: MetaVisibility, refTargets: MetaRefTargets): boolean {
  if (target.fields.length === 0 && !isDbServed(target.type)) return true;
  const targetVis = target.type === vis.table?.type ? vis : refTargets.get(target.type);
  return !!targetVis && target.fields.every((f) => isMetaFieldVisible(f, targetVis));
}

/** The binding on the TYPE a `ref` points at (an alias such as `@ui.valueHelp X type Code = string`). */
function refTypeBindingOf(entry: unknown): Target | null | undefined {
  try {
    const type = (entry as TAtscriptAnnotatedType | undefined)?.ref?.type?.();
    return type ? bindingOf(type) : null;
  } catch {
    return null;
  }
}

/** Both targets of one node: stripped = hidden. The serialized `ref.type` carries its own metadata. */
function gateOwn(
  node: TSerializedAnnotatedTypeInner,
  entry: unknown,
  visible: (target: Target) => boolean,
): TSerializedAnnotatedTypeInner {
  let out = node;
  // The field's own binding (`ui.valueHelp`, else its `ref`): what `ui.valueHelp.label` names a field of.
  let own: Target | null | undefined;
  if (out.ref) {
    own = refTargetOf(entry);
    if (!own || !visible(own)) out = withoutRef(out);
  }
  if (out.metadata?.[UI_VALUE_HELP] !== undefined) {
    own = bindingOf(entry);
    // `undefined` (miss) / `null` (unresolvable target): strip.
    if (!own || !visible(own)) out = withoutBinding(out);
  }
  // The served label, against the binding left: none (stripped, or never there) → it goes.
  const label = out.metadata?.[UI_VALUE_HELP_LABEL] as { field?: unknown } | null | undefined;
  if (label !== undefined) {
    const field = label?.field;
    if (!own || typeof field !== "string" || !visible({ ...own, fields: [field] })) {
      const { [UI_VALUE_HELP_LABEL]: _label, ...metadata } = out.metadata;
      out = { ...out, metadata };
    }
  }
  const refMeta = out.ref?.type?.metadata;
  if (out.ref && refMeta?.[UI_VALUE_HELP] !== undefined) {
    const binding = refTypeBindingOf(entry);
    if (!binding || !visible(binding)) {
      const { [UI_VALUE_HELP]: _b, ...metadata } = refMeta;
      out = { ...out, ref: { ...out.ref, type: { ...out.ref.type, metadata } } };
    }
  }
  return out;
}

/**
 * Gate the children of `node` a prop walk does not reach by flat path: array
 * elements, union / intersection / tuple members and wildcard props — each
 * paired with its runtime counterpart under `runtime` (a missing one fails
 * closed). `deep` also descends object props (own-field subtrees only; a nav
 * prop belongs to its own level).
 */
function gateChildren(
  node: TSerializedAnnotatedTypeInner,
  runtime: TAtscriptAnnotatedType | undefined,
  vis: MetaVisibility,
  refTargets: MetaRefTargets,
  deep: boolean,
): TSerializedAnnotatedTypeInner {
  const visible = (t: Target) => isTargetVisible(t, vis, refTargets);
  const gate = (child: TSerializedAnnotatedTypeInner, rt: TAtscriptAnnotatedType | undefined) =>
    gateChildren(gateOwn(child, rt, visible), rt, vis, refTargets, true);
  const rtType = runtime?.type as
    | {
        props?: Map<string, TAtscriptAnnotatedType>;
        propsPatterns?: Array<{ pattern: RegExp; def: TAtscriptAnnotatedType }>;
        of?: TAtscriptAnnotatedType;
        items?: TAtscriptAnnotatedType[];
      }
    | undefined;
  const def = node.type as any;
  if (def.kind === "object") {
    let next = def;
    if (deep && def.props) {
      const props: Record<string, TSerializedAnnotatedTypeInner> = {};
      for (const [name, prop] of Object.entries(def.props as Record<string, any>)) {
        props[name] = isNavProp(prop) ? prop : gate(prop, rtType?.props?.get?.(name));
      }
      next = { ...next, props };
    }
    if (def.propsPatterns?.length) {
      const patterns = def.propsPatterns.map((p: any) => {
        const rt = rtType?.propsPatterns?.find(
          (r) => r.pattern?.source === p.pattern?.source && r.pattern?.flags === p.pattern?.flags,
        )?.def;
        return { ...p, def: gate(p.def, rt) };
      });
      next = { ...next, propsPatterns: patterns };
    }
    return next === def ? node : { ...node, type: next };
  }
  if (def.kind === "array") {
    return { ...node, type: { ...def, of: gate(def.of, rtType?.of) } };
  }
  if (Array.isArray(def.items)) {
    const items = def.items.map((item: any, i: number) => gate(item, rtType?.items?.[i]));
    return { ...node, type: { ...def, items } };
  }
  return node;
}

/**
 * Strip a serialized `ref` / `ui.valueHelp` binding at `path` — on the prop
 * itself, on a `ref` target's own metadata, and on every array element, union
 * / intersection / tuple member and wildcard prop below it — whose target is
 * hidden from the caller. Without runtime schema info (`vis.table.flatMap`) or
 * `refTargets`, all are kept.
 */
function withVisibleTargets(
  node: TSerializedAnnotatedTypeInner,
  path: string,
  vis: MetaVisibility,
  refTargets: MetaRefTargets | undefined,
  ambiguous = false,
): TSerializedAnnotatedTypeInner {
  const flatMap = vis.table?.flatMap;
  if (!flatMap || !refTargets || !serializedHasTarget(node)) return node;
  // Fail closed: a union/intersection/tuple branch shares one merged flat
  // entry with same-named props of its sibling branches, so the entry cannot
  // be trusted to describe THIS node; and a flat-map miss describes nothing.
  const entry = ambiguous ? undefined : (flatMap.get(path) as TAtscriptAnnotatedType | undefined);
  const out = gateOwn(node, entry, (t) => isTargetVisible(t, vis, refTargets));
  return gateChildren(out, entry, vis, refTargets, false);
}

const NO_NAMES: ReadonlySet<string> = new Set();

/** A nav prop inside a joined type: it carries one of atscript-db's navigation annotations. */
function isNavProp(prop: TSerializedAnnotatedTypeInner): boolean {
  const meta = prop.metadata as Record<string, unknown> | undefined;
  return !!meta && NAV_PROP_ANNOTATIONS.some((key) => key in meta);
}

/**
 * The write CRUD ops. Everything else in `meta.crud` is row-returning read
 * surface whose scopes govern field VISIBILITY in `/meta` — classified by
 * complement so a read op added upstream defaults to READ and the pruning
 * fails closed (a principal whose only read grant is the new op still gets
 * a pruned envelope rather than the full field map).
 */
export const WRITE_CRUD_OPS: ReadonlySet<TCrudOp> = new Set<TCrudOp>([
  "insert",
  "update",
  "replace",
  "remove",
]);

/**
 * The handler methods serving a `/meta` crud op on this controller (a DB or
 * value-help controller — moost-db's handler maps); an op is allowed when
 * ANY of them is. An op no map lists is its own method name.
 */
function crudHandlers(op: TCrudOp, methods: ReadonlySet<string>): readonly string[] {
  const found = [...(DB_CRUD_HANDLERS[op] ?? []), ...(VALUE_HELP_CRUD_HANDLERS[op] ?? [])].filter(
    (m) => methods.has(m),
  );
  return found.length > 0 ? found : [op];
}

/**
 * The full ARBAC `/meta` overlay, shared by the ARBAC DB and value-help
 * controllers.
 *
 * 1. `actions` and `crud` are filtered by evaluating each one exactly as its
 *    handler is authorized (`useArbac` precedence): a crud op through its
 *    handler method(s) — `one` via `getOne` / `getOneComposite`, `remove`
 *    via `remove` / `removeComposite` (allowed when any is) — and an action
 *    through its method (`@ArbacAction` → `@DbAction` name → …).
 * 2. The FIELD surface (`fields`, serialized `type`, `relations`,
 *    `versionColumn`) is pruned by the read scopes' visibility: the
 *    projection union, the sources of derived fields, atomic JSON columns, and the
 *    `$with` relation policy (declared `with` sub-scopes, else the caller's
 *    own grant on the related table — no grant → relation and nav type
 *    dropped). `ref`s to hidden targets are stripped. An allowed read op
 *    without scopes is an unscoped grant (no field restriction; relations
 *    still follow the relation policy). No read op allowed → no pruning
 *    (only the write stamps below apply, and fills into `set`-pinned fields
 *    are dropped): `crud` already advertises no read surface, and write-only
 *    principals still need `type` for their insert/update forms. PK +
 *    `preferredId` are never pruned.
 *
 *    With a write grant, a visible field no field-writing op (insert /
 *    update / replace — `remove` writes no field) writes is marked
 *    `fields[path].readOnly` (see `collectWriteVisibility`, `isWriteLocked`);
 *    a `set`-pinned one is also stamped `meta.readonly` in the type. An op
 *    never writes a field its `@db.writable.create` / `.update` flag bars
 *    from it (an update / replace, an insert): one only such ops would write
 *    is marked; one some op may write is not (the served flags let a form
 *    decide per mode).
 *
 * 3. The capabilities (`crud[op]` control lists, field `groupable` /
 *    `bucketable` / `numeric` / `sortable`, relation `filterable`, the
 *    aggregate and search envelope keys) and the `relations` list (only the
 *    ones some read op may `$with`) follow each read op's `controls` policy
 *    ({@link gateMetaControls}).
 *
 * The search surface (`searchIndexes`, `searchable`, `vectorSearchable`,
 * `geoSearchable`) is also narrowed by moost-db itself (under the overridden
 * `hasField`), after this overlay.
 *
 * @param source - the controller's `this.readable` (identifiers, relations
 *   and schema rules are derived from it); an `alwaysVisible` identifier set
 *   is also accepted, without them
 * @param _indexes - @deprecated ignored (moost-db prunes the search surface)
 */
export async function applyArbacMetaOverlay(
  meta: TMetaResponse,
  source: VisibilityTableSource | ReadonlySet<string>,
  _indexes?: readonly TDbIndexFieldPaths[],
): Promise<TMetaResponse> {
  const { instance } = requireControllerContext();
  const { methods } = controllerMethodIndex(instance);

  const crudKeys = Object.keys(meta.crud) as TCrudOp[];
  const [allowedActions, crudScopes, arbac] = await Promise.all([
    grantedActions(
      instance,
      meta.actions.map((entry) => entry.name),
    ),
    Promise.all(crudKeys.map((op) => evaluateHandlers(crudHandlerIds(instance, op, methods)))),
    currentMoostArbac(),
  ]);
  const memoMax = arbac.getMetaMemoMax();

  const allowed = new Set(allowedActions);
  const actionBits = meta.actions.map((entry) => allowed.has(entry.name));
  const crudBits = crudScopes.map((scopes) => scopes !== undefined);
  const readScopes: ArbacDbScope[] = [];
  // Per field-writing op (`remove` writes no field): see `collectWriteVisibility`.
  const fieldWrites: ArbacDbScope[][] = [];
  // Per such op, the fields its `@db.writable.*` flag bars.
  const { unwritableIn } = tablePolicy(isIdentifierSet(source) ? undefined : source);
  const barred: ReadonlySet<string>[] = [];
  // Each read op's own policy: `validateControls` enforces the op's scopes, not the union.
  const controls: Partial<Record<TCrudOp, Record<string, ControlGate>>> = {};
  for (let i = 0; i < crudKeys.length; i++) {
    const scopes = crudScopes[i];
    if (!scopes) continue;
    if (WRITE_CRUD_OPS.has(crudKeys[i])) {
      if (crudKeys[i] !== "remove") {
        fieldWrites.push(scopes);
        barred.push(unwritableIn[crudKeys[i] === "insert" ? "insert" : "update"]);
      }
    } else {
      readScopes.push(...scopes);
      controls[crudKeys[i]] = effectiveScope(scopes).controls;
    }
  }
  const overlay = (): TMetaResponse => {
    const crud: TMetaResponse["crud"] = {};
    for (let i = 0; i < crudKeys.length; i++) {
      if (crudBits[i]) crud[crudKeys[i]] = meta.crud[crudKeys[i]];
    }
    return { ...meta, actions: meta.actions.filter((_, i) => actionBits[i]), crud };
  };
  // The write half of every branch's visibility and memo key (`forced` implies `writable`).
  const writeVis = collectWriteVisibility(fieldWrites, barred);
  const writeScopes = fieldWrites.flat();
  const decision = { actions: actionBits, crud: crudBits, readScopes, writeScopes, ...writeVis };
  if (readScopes.length === 0) {
    const key = memoMax > 0 ? metaDecisionKey(decision, RECORD_CTX) : undefined;
    // Every field visible (empty projection), no relation level: only the write marks apply.
    const build = writeVis.writable
      ? () =>
          pruneMetaByVisibility(overlay(), {
            allowed: {},
            withGrants: NO_NAMES,
            ...(isIdentifierSet(source)
              ? { alwaysVisible: source }
              : { alwaysVisible: identifierSet(source), table: source }),
            ...writeVis,
          })
      : overlay;
    return memoMetaProjection(meta, key, memoMax, build);
  }
  if (isIdentifierSet(source)) {
    // The 0.1.67 identifier-set signature: no table to key on — not memoized.
    const vis = buildScopeVisibility(readScopes, undefined, source);
    const prune =
      Object.keys(vis.allowed).length > 0 || vis.withGrants.size > 0 || !!writeVis.writable;
    const overlaid = overlay();
    return gateMetaControls(
      prune ? pruneMetaByVisibility(overlaid, { ...vis, ...writeVis }) : overlaid,
      controls,
    );
  }

  const relations = await resolveRelationTree(readScopes, source, metaRelationNames(meta), {
    listSiblings: false,
  });
  const vis = buildScopeVisibility(readScopes, source, { relations });
  const refTargets = await resolveRefTargets(vis, meta);
  const key =
    memoMax > 0
      ? metaDecisionKey(
          {
            ...decision,
            projection: { vis, tree: metaRelationNames(meta), controls, refTargets },
          },
          RECORD_CTX,
        )
      : undefined;
  return memoMetaProjection(meta, key, memoMax, () =>
    gateMetaControls(
      pruneMetaByVisibility(overlay(), { ...vis, ...writeVis }, refTargets),
      controls,
    ),
  );
}

/** What the `/meta` memo's decision record reads from the pruning rules. */
const RECORD_CTX: MetaRecordContext = { isServed: isDbServed, identifiers: identifierSet };

/**
 * The `/meta/form/:name` overlay: a form is a plain annotated type (no table),
 * so only its cross-table pointers are projected. Every prop's `ref` and
 * `ui.valueHelp` binding is stripped when the caller cannot read the target
 * table, or cannot see a field the pointer names there (the same rule as the
 * `/meta` type); an unresolvable binding is stripped too, and a
 * `ui.valueHelp.label` naming a hidden field goes alone. Never mutates
 * `serialized` (the base controller caches it); returns it itself when
 * nothing is stripped.
 *
 * @param serialized - the form's serialized schema as moost-db served it
 * @param formType - the runtime form type the schema was serialized from
 */
export async function applyArbacFormOverlay(
  serialized: TSerializedAnnotatedType,
  formType: TAtscriptAnnotatedType | undefined,
): Promise<TSerializedAnnotatedType> {
  // Nothing gated anywhere (no `ref`, binding or label): served as is.
  if (!formType || !serializedHasTarget(serialized)) return serialized;
  const types = new Set<object>();
  collectFormTargets(formType, serialized, types, 0);
  const readable = new Map<object, MetaVisibility | null>();
  await Promise.all(
    [...types].map(async (type) => {
      const read = await evaluateTypeRead(type);
      readable.set(type, read ? buildScopeVisibility(read.scopes, read.table) : null);
    }),
  );
  return stripFormTargets(formType, serialized, readable, 0) as TSerializedAnnotatedType;
}

const formTargetsOf = (entry: TAtscriptAnnotatedType, node: TSerializedAnnotatedTypeInner) => {
  const out: Array<Target | null> = [];
  if (node.ref) {
    const ref = refTargetOf(entry);
    out.push(ref ?? null);
  }
  if (node.metadata?.[UI_VALUE_HELP] !== undefined) {
    const binding = bindingOf(entry);
    if (binding !== undefined) out.push(binding);
  }
  if (node.ref && node.ref.type?.metadata?.[UI_VALUE_HELP] !== undefined) {
    out.push(refTypeBindingOf(entry) ?? null);
  }
  return out;
};

/** Where a child sits in its parent: an object prop, the array element, or a union/intersection/tuple item. */
type FormChildKey = { prop: string } | { of: true } | { item: number } | { pattern: number };
type FormChild = [TAtscriptAnnotatedType, TSerializedAnnotatedTypeInner, FormChildKey];

/** Pairs the runtime and serialized trees over EVERY child container (props, of, items). */
function formChildren(
  runtime: TAtscriptAnnotatedType,
  node: TSerializedAnnotatedTypeInner,
): FormChild[] {
  const rt = runtime.type as {
    kind: string;
    props?: Map<string, TAtscriptAnnotatedType>;
    of?: TAtscriptAnnotatedType | TAtscriptAnnotatedType[];
    items?: TAtscriptAnnotatedType[];
    propsPatterns?: Array<{ pattern: RegExp; def: TAtscriptAnnotatedType }>;
  };
  const def = node.type as {
    props?: Record<string, TSerializedAnnotatedTypeInner>;
    of?: TSerializedAnnotatedTypeInner | TSerializedAnnotatedTypeInner[];
    items?: TSerializedAnnotatedTypeInner[];
    propsPatterns?: Array<{
      pattern: { source: string; flags: string };
      def: TSerializedAnnotatedTypeInner;
    }>;
  };
  const out: FormChild[] = [];
  if (rt.props && def.props) {
    for (const [name, child] of rt.props) {
      if (def.props[name]) out.push([child, def.props[name], { prop: name }]);
    }
  }
  if (rt.of && !Array.isArray(rt.of) && def.of && !Array.isArray(def.of)) {
    out.push([rt.of, def.of, { of: true }]);
  }
  if (Array.isArray(rt.items) && Array.isArray(def.items)) {
    rt.items.forEach((child, i) => def.items![i] && out.push([child, def.items![i], { item: i }]));
  }
  def.propsPatterns?.forEach((p, i) => {
    const match = rt.propsPatterns?.find(
      (r) => r.pattern?.source === p.pattern?.source && r.pattern?.flags === p.pattern?.flags,
    );
    if (match) out.push([match.def, p.def, { pattern: i }]);
  });
  return out;
}

/** Nested-relation walk bound — serialized nav bodies are finite, this only guards pathological input. */
const MAX_NAV_DEPTH = 8;

/** The form walk bound; past it every `ref`, binding and label is stripped (fail closed). */
const MAX_FORM_DEPTH = MAX_NAV_DEPTH * 2;

function serializedChildren(node: TSerializedAnnotatedTypeInner): TSerializedAnnotatedTypeInner[] {
  const def = node.type as unknown as {
    props?: Record<string, TSerializedAnnotatedTypeInner>;
    of?: TSerializedAnnotatedTypeInner;
    items?: TSerializedAnnotatedTypeInner[];
    propsPatterns?: Array<{ def: TSerializedAnnotatedTypeInner }>;
  };
  return [
    ...Object.values(def.props ?? {}),
    ...(def.of ? [def.of] : []),
    ...(def.items ?? []),
    ...(def.propsPatterns ?? []).map((p) => p.def),
  ];
}

/** `node` or a node below it carries what {@link gateOwn} gates: a `ref`, a binding, a label. */
function serializedHasTarget(node: TSerializedAnnotatedTypeInner): boolean {
  return (
    !!node.ref ||
    node.metadata?.[UI_VALUE_HELP] !== undefined ||
    node.metadata?.[UI_VALUE_HELP_LABEL] !== undefined ||
    serializedChildren(node).some(serializedHasTarget)
  );
}

function stripAllTargets(node: TSerializedAnnotatedTypeInner): TSerializedAnnotatedTypeInner {
  if (!serializedHasTarget(node)) return node;
  // No runtime entry: nothing resolves, every target goes.
  const out = gateOwn(node, undefined, () => false);
  const def = out.type as any;
  const next: any = { ...def };
  if (def.props) {
    next.props = Object.fromEntries(
      Object.entries(def.props).map(([k, v]) => [k, stripAllTargets(v as never)]),
    );
  }
  if (def.of) next.of = stripAllTargets(def.of);
  if (def.items) next.items = def.items.map((i: never) => stripAllTargets(i));
  if (def.propsPatterns) {
    next.propsPatterns = def.propsPatterns.map((p: any) => ({ ...p, def: stripAllTargets(p.def) }));
  }
  return { ...out, type: next };
}

function collectFormTargets(
  runtime: TAtscriptAnnotatedType,
  node: TSerializedAnnotatedTypeInner,
  into: Set<object>,
  depth: number,
): void {
  if (depth >= MAX_FORM_DEPTH) return;
  for (const t of formTargetsOf(runtime, node)) if (t) into.add(t.type);
  for (const [child, childNode] of formChildren(runtime, node)) {
    collectFormTargets(child, childNode, into, depth + 1);
  }
}

function stripFormTargets(
  runtime: TAtscriptAnnotatedType,
  node: TSerializedAnnotatedTypeInner,
  readable: ReadonlyMap<object, MetaVisibility | null>,
  depth: number,
): TSerializedAnnotatedTypeInner {
  if (depth >= MAX_FORM_DEPTH) return stripAllTargets(node);
  const visible = (t: Target | null | undefined) => {
    if (!t) return false;
    const targetVis = readable.get(t.type);
    return !!targetVis && t.fields.every((f) => isMetaFieldVisible(f, targetVis));
  };
  const out = gateOwn(node, runtime, (t) => visible(t));
  // Rebuild only the children that changed.
  const children = formChildren(runtime, node);
  let changed: TSerializedAnnotatedTypeInner["type"] | undefined;
  for (const [child, childNode, key] of children) {
    const next = stripFormTargets(child, childNode, readable, depth + 1);
    if (next === childNode) continue;
    const base = (changed ?? out.type) as any;
    if ("prop" in key) {
      changed = { ...base, props: { ...base.props, [key.prop]: next } };
    } else if ("pattern" in key) {
      changed = {
        ...base,
        propsPatterns: base.propsPatterns.map((o: any, i: number) =>
          i === key.pattern ? { ...o, def: next } : o,
        ),
      };
    } else if ("item" in key) {
      changed = {
        ...base,
        items: base.items.map((o: unknown, i: number) => (i === key.item ? next : o)),
      };
    } else {
      changed = { ...base, of: next };
    }
  }
  return changed ? { ...out, type: changed } : out;
}

/** A role's effective `controls` policy (`false` / whitelist per `$control`; absent ≡ allowed). */
type ControlsPolicy = Readonly<Record<string, ControlGate>>;

const NO_POLICY: ControlsPolicy = {};

/** `crud[op]` entries that are query parts of their own, never seen by the controls gate. */
const NOT_CONTROLS: ReadonlySet<string> = new Set(["filter", "insights"]);

/**
 * Whether `control` is unusable in an op listing `list` under `policy`: its
 * gate is `false`, or everything it qualifies is unusable (`$index` /
 * `$fuzzy` / `$rank` / `$vector` name how `$search` runs, `$threshold` bounds
 * `$vector`, `$rowOrder` orders `first()` / `last()` in an aggregate
 * `$select`, `$nulls` places NULLs in `$sort` and `$rowOrder` keys, `$from`
 * is the inner level of an aggregate `$select`).
 */
function isControlOff(control: string, list: readonly string[], policy: ControlsPolicy): boolean {
  if (!NOT_CONTROLS.has(control) && policy[`$${control}`] === false) return true;
  const off = (c: string) => isControlOff(c, list, policy);
  switch (control) {
    case "index":
    case "fuzzy":
    case "rank":
      return list.includes("search") && off("search");
    case "vector":
      return off("search");
    case "threshold":
      return off("vector");
    case "rowOrder":
    case "from":
      return off("groupBy") || off("select");
    case "nulls":
      return off("sort") && (!list.includes("rowOrder") || off("rowOrder"));
    default:
      return false;
  }
}

/** Envelope keys that advertise aggregate queries (`$groupBy`, aggregate / bucket `$select`). */
const AGGREGATE_ENVELOPE_KEYS = [
  "aggregateFns",
  "aggregateExpressions",
  "bucketUnits",
  "conditionalAggregates",
  "distinctFieldLists",
  "nestedAggregates",
] as const;

/**
 * The `/meta` capabilities follow each read op's `controls` policy (`policies`;
 * an op without one is unrestricted), mirroring the 403 `applyArbacControls`
 * raises on that op's requests:
 *
 * - `crud[op]` loses every control the op's policy makes unusable
 *   ({@link isControlOff});
 * - a capability flag stays when SOME op listing its controls keeps them
 *   (no op lists them → left as built): `groupable` (`groupBy`, and the
 *   field on that op's `$groupBy` whitelist, if any), `bucketable` (the same
 *   plus `select` — a bucket is checked as the field it buckets), `numeric`
 *   and the aggregate envelope keys (`groupBy` + `select`: every aggregate,
 *   calendar bucket or arithmetic `$select` is `$groupBy` use — conditional
 *   aggregates and field lists included), `nestedAggregates` (those plus
 *   `from`), `sortable`
 *   (`sort`), `nullsPlacement` (`nulls`), `searchable` + `searchIndexes`
 *   (`search`), `vectorSearchable` + the vector indexes (`search` +
 *   `vector`), the non-default text indexes (`search` + `index`), a
 *   relation's `filterable` (`filter` + `with`, and the relation on that
 *   op's `$with` whitelist, if any);
 * - `relations` lists only the loadable ones: a relation stays when SOME op
 *   listing `with` keeps it and its `$with` whitelist, if any, names it.
 *
 * Returns `meta` itself when nothing changes.
 */
export function gateMetaControls(
  meta: TMetaResponse,
  policies: Readonly<Partial<Record<TCrudOp, ControlsPolicy>>>,
): TMetaResponse {
  if (!Object.values(policies).some((p) => p && Object.keys(p).length > 0)) return meta;
  let changed = false;
  const crud: TMetaResponse["crud"] = {};
  const ops: Array<{ list: readonly string[]; kept: readonly string[]; policy: ControlsPolicy }> =
    [];
  for (const [op, list] of Object.entries(meta.crud) as [TCrudOp, string[]][]) {
    const policy = policies[op] ?? NO_POLICY;
    const kept = list.filter((c) => !isControlOff(c, list, policy));
    if (kept.length !== list.length) changed = true;
    crud[op] = kept;
    ops.push({ list, kept, policy });
  }
  /** Some op listing `controls` keeps them all (and `name` passes its `whitelist` gate). */
  const served = (controls: readonly string[], name?: string, whitelist = "$groupBy") => {
    const listing = ops.filter((o) => controls.every((c) => o.list.includes(c)));
    return (
      listing.length === 0 ||
      listing.some(({ kept, policy }) => {
        const gate = policy[whitelist];
        return (
          controls.every((c) => kept.includes(c)) &&
          (name === undefined || !Array.isArray(gate) || gate.includes(name))
        );
      })
    );
  };
  const aggregates = served(["groupBy", "select"]);
  const sortable = served(["sort"]);

  const fields: TMetaResponse["fields"] = {};
  for (const [path, field] of Object.entries(meta.fields)) {
    let next = field;
    const strip = (flag: "groupable" | "bucketable" | "numeric", keep: () => boolean) => {
      if (!next[flag] || keep()) return;
      const { [flag]: _dropped, ...rest } = next;
      next = rest;
    };
    strip("groupable", () => served(["groupBy"], path));
    strip("bucketable", () => served(["groupBy", "select"], path));
    strip("numeric", () => aggregates);
    if (!sortable && next.sortable) next = { ...next, sortable: false };
    if (next !== field) changed = true;
    fields[path] = next;
  }

  const out: TMetaResponse = { ...meta, fields, crud };
  // `relations` lists what the caller can load: a relation no read op may `$with` answers 403.
  const loadable = (r: TMetaResponse["relations"][number]) => served(["with"], r.name, "$with");
  // A relation filter (`$some` / `$none`) is `$with` use of the relation (`enforceRelationGates`).
  const unfilterable = (r: TMetaResponse["relations"][number]) =>
    r.filterable && !served(["filter", "with"], r.name, "$with");
  if (out.relations.some((r) => !loadable(r) || unfilterable(r))) {
    out.relations = out.relations.filter(loadable).map((r) => {
      if (!unfilterable(r)) return r;
      const { filterable: _filterable, ...rest } = r;
      return rest;
    });
    changed = true;
  }
  if (!aggregates) {
    for (const key of AGGREGATE_ENVELOPE_KEYS) {
      if (out[key] === undefined) continue;
      delete out[key];
      changed = true;
    }
  }
  if (out.nestedAggregates !== undefined && !served(["from"])) {
    delete out.nestedAggregates;
    changed = true;
  }
  if (out.nullsPlacement && !served(["nulls"])) {
    delete out.nullsPlacement;
    changed = true;
  }
  const search = served(["search"]);
  const vector = search && served(["search", "vector"]);
  const named = served(["search", "index"]);
  const all = out.searchIndexes ?? [];
  const indexes = all.filter((i) =>
    i.type === "vector" ? vector : search && (named || !!i.isDefault),
  );
  if (indexes.length !== all.length) {
    out.searchIndexes = indexes;
    changed = true;
  }
  if (out.searchable && !search) {
    out.searchable = false;
    changed = true;
  }
  if (out.vectorSearchable && !vector) {
    out.vectorSearchable = false;
    changed = true;
  }
  return changed ? out : meta;
}

// Per static envelope (the base controller caches it — identity-stable).
const metaNamesCache = new WeakMap<TMetaResponse, RelationNameTree>();

/** The relation names `/meta`'s serialized type reaches: root relations, then nav props of each nav body. */
function metaRelationNames(meta: TMetaResponse): RelationNameTree {
  return getOrCreate(metaNamesCache, meta, () => buildMetaRelationNames(meta));
}

function buildMetaRelationNames(meta: TMetaResponse): RelationNameTree {
  const tree: RelationNameTree = new Map();
  const rootProps = objectProps(inlineTypeRefs(meta.type));
  for (const r of meta.relations) {
    const nested = new Map() as RelationNameTree;
    tree.set(r.name, nested);
    const prop = rootProps?.[r.name];
    if (prop) collectNavNames(prop, nested, 0);
  }
  return tree;
}

function collectNavNames(
  node: TSerializedAnnotatedTypeInner,
  into: RelationNameTree,
  depth: number,
): void {
  if (depth >= MAX_NAV_DEPTH) return;
  const props = objectProps(node);
  if (!props) return;
  for (const [name, prop] of Object.entries(props)) {
    if (!isNavProp(prop)) continue;
    collectNavNames(
      prop,
      getOrCreate(into, name, () => new Map()),
      depth + 1,
    );
  }
}

/** The props of an object node (through arrays). */
function objectProps(
  node: TSerializedAnnotatedTypeInner,
): Record<string, TSerializedAnnotatedTypeInner> | undefined {
  const def = node.type;
  if (def.kind === "object") return def.props;
  if (def.kind === "array") return objectProps(def.of);
  return undefined;
}

/**
 * Foreign `ref` targets of every level the pruned `/meta` shows (the root
 * table and each visible relation's table): the caller's visibility on each
 * target table, or `null` when they cannot read it.
 */
async function resolveRefTargets(
  root: MetaVisibility,
  meta: TMetaResponse,
): Promise<MetaRefTargets> {
  const types = new Set<object>();
  const visit = (vis: MetaVisibility, node: TSerializedAnnotatedTypeInner, depth: number) => {
    if (vis.table) for (const type of foreignRefTypes(vis.table)) types.add(type);
    const props = objectProps(node);
    if (!props || depth >= MAX_NAV_DEPTH) return;
    for (const name of new Set([...(vis.relationNames ?? NO_NAMES), ...vis.withGrants])) {
      const prop = props[name];
      if (!prop) continue;
      const sub = visibleRelation(name, vis);
      if (sub) visit(sub, prop, depth + 1);
    }
  };
  visit(root, inlineTypeRefs(meta.type), 0);
  const out = new Map<object, MetaVisibility | null>();
  await Promise.all(
    [...types].map(async (type) => {
      const read = await evaluateTypeRead(type);
      out.set(type, read ? buildScopeVisibility(read.scopes, read.table) : null);
    }),
  );
  return out;
}

// Per table: the annotated types its own (non-nav) fields `ref` into or bind value help to.
const refTypesCache = new WeakMap<object, ReadonlySet<object>>();

function foreignRefTypes(table: VisibilityTableSource): ReadonlySet<object> {
  const flatMap = table.flatMap;
  if (!flatMap) return NO_TYPES;
  return getOrCreate(refTypesCache, schemaKey(table), () => {
    const nav = navFieldsOf(table);
    const out = new Set<object>();
    for (const [path, entry] of flatMap) {
      if (hasSelfOrAncestor(nav, path)) continue;
      for (const target of targetsOf(entry)) {
        if (target.type !== table.type) out.add(target.type);
      }
    }
    return out;
  });
}

const NO_TYPES: ReadonlySet<object> = new Set();

interface ControllerMethodIndex {
  /** `@DbAction` name → the methods declaring it (absent for class-level action entries). */
  actionMethods: ReadonlyMap<string, readonly string[]>;
  /** Every method name on the instance's prototype chain. */
  methods: ReadonlySet<string>;
}

// Per-class memoization: controller and method decorator metadata are bound to
// the class at registration time and never mutate per-request.
const methodIndexCache = new WeakMap<Function, ControllerMethodIndex>();

/**
 * THE ARBAC ids an action is authorized as — used by the `/meta` overlay,
 * `authorizeForm`, `GET meta/actions` and `actionRowScope` alike: every
 * method declaring the `@DbAction` (allowed when ANY is — a union), each
 * with `useArbac()` precedence; a class-level `@DbActions` entry (no handler
 * method) → `{ resource: defaultResource, action: name }`. `defaultResource`
 * defaults to the controller's class-level resource.
 */
export function actionArbacIds(
  instance: object,
  name: string,
  defaultResource: string = controllerArbacResource(instance),
): ArbacHandlerIds[] {
  const methods = controllerMethodIndex(instance).actionMethods.get(name);
  return methods?.length
    ? methods.map((m) => resolveHandlerArbacIds(instance, m))
    : [{ resource: defaultResource, action: name }];
}

/**
 * The action `names` the caller holds a grant on — each evaluated as
 * {@link actionArbacIds} names it (memoized per event). THE action rule of
 * the `/meta` overlay, `allowedActions` (`$actions`, `GET meta/actions`).
 */
export async function grantedActions(
  instance: object,
  names: readonly string[],
): Promise<string[]> {
  const granted = await Promise.all(
    names.map((name) => evaluateHandlers(actionArbacIds(instance, name))),
  );
  return names.filter((_, i) => granted[i] !== undefined);
}

/** The controller's class-level ARBAC resource (`@ArbacResource` → controller id → class name). */
function controllerArbacResource(instance: object): string {
  return arbacIdsFromMeta(getMoostMate().read(instance), undefined, instance, "").resource;
}

/**
 * A controller class's methods and `@DbAction` name → methods map (memoized
 * per class). The method metadata is read from `instance` itself — never from
 * the event's current controller, which differs whenever another
 * controller's actions are evaluated in this event (a view's
 * `@DbActionsFrom` delegation).
 */
export function controllerMethodIndex(instance: object): ControllerMethodIndex {
  return getOrCreate(methodIndexCache, getConstructor(instance), () => {
    const mate = getMoostMate<TArbacMeta, TArbacMeta>();
    const methods = new Set(collectMethodNames(instance));
    const actionMethods = new Map<string, string[]>();
    for (const methodName of methods) {
      const name = mate.read(instance, methodName)?.atscript_db_action?.name;
      if (name) getOrCreate(actionMethods, name, () => []).push(methodName);
    }
    return { actionMethods, methods };
  });
}

/** The ARBAC ids of the handler method(s) serving crud op `op` on `instance` (`useArbac()` precedence). */
function crudHandlerIds(
  instance: object,
  op: TCrudOp,
  methods: ReadonlySet<string> = controllerMethodIndex(instance).methods,
): ArbacHandlerIds[] {
  return crudHandlers(op, methods).map((m) => resolveHandlerArbacIds(instance, m));
}

/**
 * The ARBAC ids of `instance`'s READ handler — the `query` crud op's
 * handler method(s), exactly what the `/meta` overlay evaluates for
 * `crud.query`.
 */
export function readHandlerIds(instance: object): ArbacHandlerIds[] {
  return crudHandlerIds(instance, "query");
}

/** {@link readHandlerIds} for every crud op that reads (`query`, `pages`, `one`, …). */
export function anyReadHandlerIds(instance: object): ArbacHandlerIds[] {
  const { methods } = controllerMethodIndex(instance);
  return (Object.keys(DB_CRUD_HANDLERS) as TCrudOp[])
    .filter((op) => !WRITE_CRUD_OPS.has(op))
    .flatMap((op) => crudHandlerIds(instance, op, methods));
}

/**
 * Test-friendly internal helper — exported for unit tests and helper
 * composition; regular consumers should not call this directly.
 *
 * Method names of an instance, walking the full prototype chain via property
 * DESCRIPTORS. Deliberately NOT moost's `getInstanceOwnMethods`: that helper
 * evaluates `instance[name]` for every property to test "is it a function",
 * which fires accessors — and moost-db's inherited `.table` getter THROWS for
 * view-bound controllers, turning every `/meta` request into a 500. Accessor
 * properties are skipped entirely (a getter-valued property is not a method
 * and can never carry `@DbAction` metadata).
 */
export function collectMethodNames(instance: object): string[] {
  const names = new Set<string>();
  let obj: object | null = instance;
  while (obj && obj !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(obj)) {
      if (name === "constructor") continue;
      const desc = Object.getOwnPropertyDescriptor(obj, name);
      if (desc && typeof desc.value === "function") names.add(name);
    }
    obj = Object.getPrototypeOf(obj) as object | null;
  }
  return [...names];
}
