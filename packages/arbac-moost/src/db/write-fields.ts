import { effectiveScope } from "@aooth/arbac";
import { isPlainObject, isStoredByField, storedObjectType } from "@atscript/db";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import type { ArbacDbScope } from "./as-arbac-db-controller";
import { getOrCreate, hasSelfOrAncestor } from "./helpers";

/** How a write changes the object at a path — see {@link applyAllowedFieldsAndSet}. */
type WritesByField = (objectPath: string) => boolean | "reset";

/**
 * Test-friendly internal helper — exported for unit tests and helper
 * composition; regular consumers should not call this directly.
 *
 * Apply the union of `allowedFields` whitelists (with `preserveFields`
 * always preserved) and overlay each scope's `set` overrides. Returns a
 * copy; the original `data` is not mutated.
 *
 * Path-aware: a top-level entry (`profile`) keeps the whole subtree; a
 * dotted entry (`profile.name`) keeps only that branch of a nested object
 * payload (`profile: { name, tenant }` → `profile: { name }`) — a non-object
 * value under a partially whitelisted key is dropped, never kept whole. A
 * dotted `set` key sets the nested path, merging into the payload's nested
 * object.
 *
 * Patches and replaces (`writesByField` given): whether a write changes the
 * object at a path field by field, leaving its other fields as stored — in a
 * patch a `@db.patch.strategy 'merge'` block, in a replace an object
 * {@link keptOnReplace} keeps parts of. Any other object is written whole, so
 * a partially whitelisted one is dropped (a partial object would clear the
 * non-whitelisted leaves), and a dotted `set` under one the payload does not
 * carry is skipped (adding the object would clear its other leaves).
 * `"reset"`: field by field, and the write resets the fields the object does
 * not carry — so one the whitelist leaves nothing of is kept, empty.
 *
 * Updates / replaces (`rowLocator` given): the fields that locate each row
 * (the write's own resolution — the primary key, else a unique index) are
 * kept for that row like `preserveFields`. Any other identification follows
 * the whitelist like every field, so a whitelist never lets a write rewrite
 * a unique key it does not list.
 *
 * `canSet` given: a `set` key it rejects is skipped — a field the write may
 * not set (`@db.writable.create` on an update, `.update` on an insert).
 */
export function applyAllowedFieldsAndSet(
  data: unknown,
  scopes: ArbacDbScope[],
  preserveFields: readonly string[] = [],
  writesByField?: WritesByField,
  rowLocator?: (row: Record<string, unknown>) => readonly string[],
  canSet?: (path: string) => boolean,
): unknown {
  if (scopes.length === 0) return data;
  // Computed once per call, reused across every row of a batch.
  const prepared = prepareScopeOverlay(scopes, preserveFields, writesByField, rowLocator, canSet);
  return applyPreparedOverlay(data, prepared);
}

/**
 * The fields a replace under `scopes` keeps as stored where the row carries no
 * value: everything neither `allowedFields` nor `set` covers, a partly covered
 * object by field ({@link writesByFieldOnReplace}). `undefined` without a
 * whitelist.
 */
export function keptOnReplace(
  scopes: readonly ArbacDbScope[],
  flatMap: ReadonlyMap<string, TAtscriptAnnotatedType>,
): string[] | undefined {
  const { allowedFields, set = {} } = effectiveScope(scopes);
  if (!allowedFields) return undefined;
  const forced = Object.entries(set).flatMap(([path, value]) =>
    value === undefined ? [] : [path],
  );
  const kept: string[] = [];
  const visit = (path: string, name: string, tree: FieldTree) => {
    const node = tree.children.get(name);
    if (node?.all) return;
    const type = flatMap.get(path);
    if (!node || !type || !isStoredByField(type)) {
      if (type) kept.push(path);
      return;
    }
    for (const child of storedObjectType(type)!.type.props.keys()) {
      visit(`${path}.${child}`, child, node);
    }
  };
  const tree = buildTree([...allowedFields, ...forced]);
  // (`""` is the row itself)
  for (const path of flatMap.keys()) {
    if (path !== "" && !path.includes(".")) visit(path, path, tree);
  }
  return kept;
}

/** The listed fields next to a dotted `set` key that replaced rows carry no value for. */
export interface UnsentFields {
  /** Of an object the row leaves out: they stay as stored. */
  readonly keep: Set<string>;
  /** Of an object the row sends: they are reset. */
  readonly reset: Set<string>;
}

/**
 * Adds to `out` what a dotted `set` key makes of the objects it writes into: a
 * partly listed object the client leaves out is kept whole, but the pinned
 * value puts it into the row ({@link applyAllowedFieldsAndSet}), so its listed
 * fields have to be kept by name next to {@link keptOnReplace}'s. `data`: the
 * rows as the client sent them; `canSet`: whether the write applies a `set` key.
 */
export function collectUnsentFields(
  data: unknown,
  scopes: readonly ArbacDbScope[],
  flatMap: ReadonlyMap<string, TAtscriptAnnotatedType>,
  { out, canSet }: { out: UnsentFields; canSet: (path: string) => boolean },
): void {
  const { allowedFields, set } = effectiveScope(scopes);
  const pins = Object.keys(set ?? {}).filter((path) => path.includes(".") && canSet(path));
  if (!allowedFields || pins.length === 0) return;
  // Listed by its own name (or a parent's), or by the names of all its parts.
  const covered = (path: string): boolean => {
    if (hasSelfOrAncestor(allowedFields, path)) return true;
    const type = flatMap.get(path);
    if (!type || !isStoredByField(type)) return false;
    return [...storedObjectType(type)!.type.props.keys()].every((c) => covered(`${path}.${c}`));
  };
  const visit = (path: string, value: unknown, leftOut: boolean): void => {
    const type = flatMap.get(path);
    if (!type || pins.includes(path)) return;
    const listed = hasSelfOrAncestor(allowedFields, path);
    if (!pins.some((pin) => pin.startsWith(`${path}.`))) {
      // (listed by its parts, a value that is no object is dropped like a missing one)
      const unsent = listed ? value === undefined : !isPlainObject(value);
      if (unsent && covered(path)) (leftOut ? out.keep : out.reset).add(path);
      return;
    }
    if (!isStoredByField(type)) return;
    const sent = isPlainObject(value) ? value : undefined;
    for (const child of storedObjectType(type)!.type.props.keys()) {
      visit(`${path}.${child}`, sent?.[child], leftOut || (!listed && !sent));
    }
  };
  const heads = new Set(pins.map((path) => path.split(".", 1)[0]));
  for (const row of Array.isArray(data) ? data : [data]) {
    if (isPlainObject(row)) for (const head of heads) visit(head, row[head], false);
  }
}

/**
 * `writesByField` of a replace under `scopes` ({@link applyAllowedFieldsAndSet}):
 * an object stored field by field, or one the caller may write whole.
 */
export function writesByFieldOnReplace(
  scopes: readonly ArbacDbScope[],
  flatMap: ReadonlyMap<string, TAtscriptAnnotatedType>,
): WritesByField {
  const { allowedFields } = effectiveScope(scopes);
  return (path) => {
    if (!allowedFields || hasSelfOrAncestor(allowedFields, path)) return true;
    const type = flatMap.get(path);
    return !!type && isStoredByField(type) && "reset";
  };
}

/** A whitelist as a path tree: `all` = the whole subtree is writable. */
interface FieldTree {
  all: boolean;
  children: Map<string, FieldTree>;
}

interface PreparedScopeOverlay {
  /** The whitelist tree a row is pruned by (`null`: no whitelist). */
  treeFor: (row: Record<string, unknown>) => FieldTree | null;
  setOverrides: Array<[path: string[], value: unknown]> | null;
  writesByField?: WritesByField;
}

function prepareScopeOverlay(
  scopes: ArbacDbScope[],
  preserveFields: readonly string[],
  writesByField?: WritesByField,
  rowLocator?: (row: Record<string, unknown>) => readonly string[],
  canSet?: (path: string) => boolean,
): PreparedScopeOverlay {
  const { allowedFields, set } = effectiveScope(scopes);
  const setOverrides = set
    ? Object.entries(set)
        .filter(([k]) => !canSet || canSet(k))
        .map(([k, v]): [string[], unknown] => [k.split("."), v])
    : null;
  if (!allowedFields) return { treeFor: () => null, setOverrides, writesByField };
  const kept = [...allowedFields, ...preserveFields];
  const tree = buildTree(kept);
  if (!rowLocator) return { treeFor: () => tree, setOverrides, writesByField };
  // One tree per locator shape (the PK, or one unique index) — a handful per table.
  const byLocator = new Map<string, FieldTree>();
  const treeFor = (row: Record<string, unknown>): FieldTree => {
    const locator = rowLocator(row);
    if (locator.length === 0) return tree;
    return getOrCreate(byLocator, locator.join("\n"), () => buildTree([...kept, ...locator]));
  };
  return { treeFor, setOverrides, writesByField };
}

function buildTree(paths: readonly string[]): FieldTree {
  const tree = newNode();
  for (const path of paths) addPath(tree, path);
  return tree;
}

function newNode(): FieldTree {
  return { all: false, children: new Map() };
}

function addPath(tree: FieldTree, path: string): void {
  let node = tree;
  for (const seg of path.split(".")) {
    if (node.all) return;
    let next = node.children.get(seg);
    if (!next) {
      next = newNode();
      node.children.set(seg, next);
    }
    node = next;
  }
  node.all = true;
}

/** `true` when `path` (dotted) is whitelisted by itself or an ancestor. */
function coversPath(tree: FieldTree, path: string): boolean {
  let node: FieldTree | undefined = tree;
  for (const seg of path.split(".")) {
    node = node.children.get(seg);
    if (!node) return false;
    if (node.all) return true;
  }
  return false;
}

function pruneByTree(
  obj: Record<string, unknown>,
  tree: FieldTree,
  prefix: string,
  writesByField: PreparedScopeOverlay["writesByField"],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k.includes(".")) {
      if (coversPath(tree, k)) out[k] = v;
      continue;
    }
    const node = tree.children.get(k);
    if (!node) continue;
    if (node.all) {
      out[k] = v;
      continue;
    }
    // Only descendants are whitelisted: keep just those branches of a nested
    // object. Any other value — or a part of an object the write replaces
    // whole — would write the non-whitelisted siblings too.
    const path = prefix + k;
    const byField = writesByField?.(path);
    if (!isPlainObject(v) || byField === false) continue;
    const pruned = pruneByTree(v, node, `${path}.`, writesByField);
    if (Object.keys(pruned).length > 0 || byField === "reset") out[k] = pruned;
  }
  return out;
}

/**
 * Set `path` in `target` (copy-on-write for nested objects). A missing
 * intermediate object the write would replace whole is not created — returns
 * without setting (the stored object stays as it is).
 */
function setPath(
  target: Record<string, unknown>,
  path: string[],
  value: unknown,
  writesByField: PreparedScopeOverlay["writesByField"],
  prefix = "",
): void {
  if (path.length === 1) {
    target[path[0]] = value;
    return;
  }
  // A literal dotted payload key naming the same path must not survive next
  // to (or instead of) the nested value.
  delete target[path.join(".")];
  const [head, ...rest] = path;
  const existing = target[head];
  const objectPath = prefix + head;
  if (!isPlainObject(existing) && writesByField && !writesByField(objectPath)) return;
  const child = isPlainObject(existing) ? { ...existing } : {};
  target[head] = child;
  setPath(child, rest, value, writesByField, `${objectPath}.`);
}

function applyPreparedOverlay(data: unknown, prepared: PreparedScopeOverlay): unknown {
  if (Array.isArray(data)) return data.map((row) => applyPreparedOverlay(row, prepared));
  if (!data || typeof data !== "object") return data;
  const source = data as Record<string, unknown>;
  const tree = prepared.treeFor(source);
  const merged = tree ? pruneByTree(source, tree, "", prepared.writesByField) : { ...source };
  if (prepared.setOverrides) {
    for (const [path, value] of prepared.setOverrides) {
      setPath(merged, path, value, prepared.writesByField);
    }
  }
  return merged;
}
