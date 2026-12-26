import { getProjectionMode, ScopeFieldConfigError } from "@aooth/arbac";
import { findAncestorInSet } from "@atscript/db";
import { useLogger } from "moost";

import { asServerError } from "../arbac.evaluate";
import type { ArbacDbScope } from "./as-arbac-db-controller";
import { getOrCreate, navFieldsOf, schemaKey } from "./helpers";
import { identifierSet } from "./visibility";
import type { VisibilityTableSource } from "./visibility";

/** Per table: the projection names already warned about. */
const warned = new WeakMap<object, Set<string>>();

/**
 * Check the names in the `projection` of the scopes of a grant (and of their
 * `with` sub-scopes, over the related tables):
 *
 * - an exclusion below a relation (`{ "author.salary": 0 }`) is refused with a
 *   neutral 500: it reads as a rule, but joined rows follow `with` or the grant
 *   on their own table, so it would hide nothing;
 * - a name the table does not have is warned about, once per table and field: a
 *   misspelled `{ secrt: 0 }` hides nothing. Not refused — a rule for several
 *   tables may name a field only some of them have.
 */
export function checkProjectionFields(
  scopes: readonly ArbacDbScope[] | undefined,
  table: VisibilityTableSource | undefined,
  resource: string,
  action: string,
): void {
  if (!table) return;
  for (const scope of scopes ?? []) {
    const projection = scope.projection ?? {};
    const excludes = getProjectionMode(projection) === "exclude";
    for (const field of Object.keys(projection)) {
      const relation = excludes ? findAncestorInSet(field, navFieldsOf(table)) : undefined;
      if (relation !== undefined) refuseExclusion(field, relation, table, resource, action);
      if (hasFieldPath(table, field)) continue;
      const names = getOrCreate(warned, schemaKey(table), () => new Set());
      if (names.has(field)) continue;
      names.add(field);
      const name = (table as { tableName?: string }).tableName ?? "the value-help source";
      useLogger("arbac").warn(
        `A scope's projection names "${field}", which is no field of "${name}". Check the spelling: ` +
          "a misspelled exclusion hides nothing. (Fine for a rule of several tables.)",
      );
    }
    for (const [relation, sub] of Object.entries(scope.with ?? {})) {
      checkProjectionFields([sub], table.relatedTable?.(relation), resource, action);
    }
  }
}

function refuseExclusion(
  field: string,
  relation: string,
  table: VisibilityTableSource,
  resource: string,
  action: string,
): never {
  return asServerError(() => {
    throw new ScopeFieldConfigError(
      field,
      `The scope for resource "${resource}", action "${action}" excludes "${field}" in a projection, ` +
        `but "${relation}" is a relation: this hides nothing in its rows. Write ` +
        `\`${exclusionAsWith(table, field)}\`, or exclude the field in the grant on the related table.`,
    );
  });
}

/** How to write the exclusion of `path`: a `with` per relation on the way. */
function exclusionAsWith(table: VisibilityTableSource | undefined, path: string): string {
  const relation = table && findAncestorInSet(path, navFieldsOf(table));
  if (!relation) return `projection: { ${path.includes(".") ? `"${path}"` : path}: 0 }`;
  const rest = path.slice(relation.length + 1);
  return `with: { ${relation}: { ${exclusionAsWith(table.relatedTable?.(relation), rest)} } }`;
}

/** Whether `path` may name a field of `table`; `true` as well where its schema cannot tell. */
export function hasFieldPath(table: VisibilityTableSource, path: string): boolean {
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
