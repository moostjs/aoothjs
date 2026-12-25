/** Longer ones are refused: the value is stored with the request. */
const MAX_RESOURCE_LENGTH = 2000;

function httpUrl(value: string): URL | undefined {
  // RFC 8707 forbids a fragment. `URL` does not tell an empty one from none.
  if (value.includes("#") || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  const isHttp = url.protocol === "https:" || url.protocol === "http:";
  return isHttp && url.username === "" && url.password === "" ? url : undefined;
}

/**
 * Whether `resource` (RFC 8707: the server that a client wants a token for) is
 * one of `addresses`, or below one: the same origin, and a path that begins
 * with the segments of the address. `https://shop.example` covers all of that
 * origin, `https://apps.example/shop` covers `/shop/mcp` and not `/shop-two`.
 * Anything but an http(s) address without user name and fragment is refused.
 *
 * Without this check a foreign server gets tokens of this one: it names us as
 * its sign-in, the client asks here for a token, and hands it over there.
 */
export function isResourceBelow(resource: unknown, addresses: readonly string[]): boolean {
  if (typeof resource !== "string" || resource.length > MAX_RESOURCE_LENGTH) return false;
  const asked = httpUrl(resource);
  if (!asked) return false;
  return addresses.some((address) => {
    const own = httpUrl(address);
    return (
      own?.origin === asked.origin &&
      `${asked.pathname}/`.startsWith(`${own.pathname.replace(/\/$/u, "")}/`)
    );
  });
}
