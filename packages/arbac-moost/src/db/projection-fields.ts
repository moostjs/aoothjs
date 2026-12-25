import { useLogger } from "moost";

import type { ArbacDbScope } from "./as-arbac-db-controller";
import { getOrCreate, navFieldsOf } from "./helpers";
import { identifierSet } from "./visibility";
import type { VisibilityTableSource } from "./visibility";

/** Per table: the projection names already warned about. */
const warned = new WeakMap<VisibilityTableSource, Set<string>>();

/**
 * Warn, once per table and field, about a name in the `projection` of a scope
 * (or of a `with` sub-scope, over the related table) that the table does not
 * have: a misspelled `{ secrt: 0 }` hides nothing. Not refused — a rule for
 * several tables may name a field only some of them have.
 */
export function warnUnknownProjectionFields(
  scopes: readonly ArbacDbScope[] | undefined,
  table: VisibilityTableSource | undefined,
): void {
  if (!table) return;
  for (const scope of scopes ?? []) {
    for (const field of Object.keys(scope.projection ?? {})) {
      if (hasFieldPath(table, field)) continue;
      const names = getOrCreate(warned, table, () => new Set());
      if (names.has(field)) continue;
      names.add(field);
      const name = (table as { tableName?: string }).tableName ?? "the value-help source";
      useLogger("arbac").warn(
        `A scope's projection names "${field}", which is no field of "${name}". Check the spelling: ` +
          "a misspelled exclusion hides nothing. (Fine for a rule of several tables.)",
      );
    }
    for (const [relation, sub] of Object.entries(scope.with ?? {})) {
      warnUnknownProjectionFields([sub], table.relatedTable?.(relation));
    }
  }
}

/** Whether `path` may name a field of `table`; `true` as well where its schema cannot tell. */
function hasFieldPath(table: VisibilityTableSource, path: string): boolean {
  const { flatMap } = table;
  const relations = navFieldsOf(table);
  if (!flatMap || flatMap.has(path) || relations.has(path) || identifierSet(table).has(path)) {
    return true;
  }
  let dot = path.length;
  while ((dot = path.lastIndexOf(".", dot - 1)) > 0) {
    const parent = path.slice(0, dot);
    if (relations.has(parent)) {
      const related = table.relatedTable?.(parent);
      return !related || hasFieldPath(related, path.slice(dot + 1));
    }
    const type = (flatMap.get(parent) as { type?: ObjectType } | undefined)?.type;
    // An object of declared keys only; any other (JSON of any shape, a list) may have more.
    if (type) return type.kind !== "object" || !!type.propsPatterns?.length;
  }
  return false;
}

interface ObjectType {
  kind?: string;
  propsPatterns?: readonly unknown[];
}
