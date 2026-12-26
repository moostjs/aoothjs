import { findAncestorInSet, isPlainObject } from "@atscript/db";
import type { TDbWriteAction } from "@atscript/db";
import { walkFilter } from "@uniqu/core";
import type { FilterExpr } from "@uniqu/core";

/** `map.get(key)`, created with `create()` and stored on a miss. */
export function getOrCreate<K, V>(
  map: { get(key: K): V | undefined; set(key: K, value: V): unknown },
  key: K,
  create: () => V,
): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

/**
 * `name` is a method on the prototype chain from `proto` (Object.prototype
 * excluded) — read from property descriptors, never invoking an accessor.
 */
export function isClassMethod(proto: object | null, name: string): boolean {
  for (let p = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
    const desc = Object.getOwnPropertyDescriptor(p, name);
    if (desc) return typeof desc.value === "function";
  }
  return false;
}

/** `path` or one of its dotted ancestors is in `set`. */
export function hasSelfOrAncestor(set: ReadonlySet<string>, path: string): boolean {
  return set.has(path) || findAncestorInSet(path, set) !== undefined;
}

/**
 * The field paths a filter names, as written: every compared field and every
 * relational predicate's relation — not the predicate's operand (a filter on
 * the related table's fields).
 */
export function filterFieldPaths(filter: object): Set<string> {
  const out = new Set<string>();
  const add = (field: string): void => {
    out.add(field);
  };
  walkFilter(filter as FilterExpr, {
    comparison: add,
    relation: add,
    and: noop,
    or: noop,
    not: noop,
  });
  return out;
}

function noop(): void {}

/**
 * A key object (a composite id, read by `getOneComposite`) — a plain object.
 * A class instance such as a MongoDB `ObjectId` is a scalar id: `String(id)`.
 */
export function isKeyObject(id: unknown): id is object {
  if (id === null || typeof id !== "object") return false;
  const proto = Object.getPrototypeOf(id);
  return proto === Object.prototype || proto === null;
}

/** A patch (`update` / `updateMany`) — only the keys it carries are written. */
export function isPatchAction(action: TDbWriteAction): boolean {
  return action === "update" || action === "updateMany";
}

/** An update / replace — a write whose target row has a pre-image to scope (USING). */
export function hasPreImage(action: TDbWriteAction): boolean {
  return action !== "insert" && action !== "insertMany";
}

/**
 * A value written as-is to one column: a primitive, `null`, or a class
 * instance (`Date`, a Mongo `ObjectId`, a `Buffer`, …) — never a plain object
 * or an array (a nested patch / an operator shape).
 */
export function isScalar(v: unknown): boolean {
  if (v === null) return true;
  if (typeof v === "function") return false;
  return typeof v !== "object" || (!Array.isArray(v) && !isPlainObject(v));
}

/**
 * What caches per table are keyed by. A table bound to the owner of its rows
 * (`table.of(owner)`) is a new object for every request, over the same schema.
 */
export function schemaKey(table: { flatMap?: object }): object {
  return table.flatMap ?? table;
}

interface NavSource {
  flatMap?: object;
  navFields?: ReadonlySet<string>;
  relations?: ReadonlyMap<string, unknown>;
}

const navFieldsCache = new WeakMap<object, ReadonlySet<string>>();

/** The table's navigation fields (`navFields`, else its relation names), cached per table. */
export function navFieldsOf(table: NavSource): ReadonlySet<string> {
  return (
    table.navFields ??
    getOrCreate(navFieldsCache, schemaKey(table), () => new Set(table.relations?.keys()))
  );
}
