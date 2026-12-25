/**
 * Whether `key` may go into a filter that must match by equality. An object
 * from a JSON body, such as `{ "$ne": "" }`, is a condition there and matches
 * other rows; such a key finds nothing.
 */
export function isText(key: unknown): key is string {
  return typeof key === "string";
}
