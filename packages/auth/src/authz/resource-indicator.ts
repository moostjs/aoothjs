/** Longer ones are refused: the value is stored with the request. */
const MAX_RESOURCE_LENGTH = 2000;

/** Scheme, two slashes and a host without user name; group 1 is the path. No fragment (RFC 8707). */
const PLAIN_ADDRESS = /^https?:\/\/[^/?#\\@]+((?:\/[^?#\\]*)?)(?:\?[^#\\]*)?$/iu;
/** What a server or proxy may decode or merge into another path than the one compared here. */
const UNCLEAR_PATH = /%(?:2f|5c|2e)|\/\/|\/\.\.?(?:\/|$)/iu;

/**
 * `URL` reads more than an address: it takes `https://ours\@evil` as `ours`, where `curl` goes to
 * `evil`, and drops line breaks. Only what every program reads alike may pass.
 */
export function isPlainAddress(value: string): boolean {
  const path = PLAIN_ADDRESS.exec(value)?.[1];
  return path !== undefined && !UNCLEAR_PATH.test(path) && !/[^!-~]/u.test(value);
}

function httpUrl(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  const isHttp = url.protocol === "https:" || url.protocol === "http:";
  return isHttp ? url : undefined;
}

/**
 * Whether `resource` (RFC 8707: the server that a client wants a token for) is
 * one of `addresses`, or below one: the same origin, and a path that begins
 * with the segments of the address. `https://shop.example` covers all of that
 * origin, `https://apps.example/shop` covers `/shop/mcp` and not `/shop-two`.
 * Refused is anything but a plain http(s) address: with a user name, a fragment, a backslash,
 * white space, characters outside ASCII, `..`, `//` or an encoded slash or dot in the path.
 *
 * Without this check a foreign server gets tokens of this one: it names us as
 * its sign-in, the client asks here for a token, and hands it over there.
 */
export function isResourceBelow(resource: unknown, addresses: readonly string[]): boolean {
  if (typeof resource !== "string" || resource.length > MAX_RESOURCE_LENGTH) return false;
  const asked = isPlainAddress(resource) ? httpUrl(resource) : undefined;
  if (!asked) return false;
  return addresses.some((address) => {
    const own = httpUrl(address);
    return (
      own?.origin === asked.origin &&
      `${asked.pathname}/`.startsWith(`${own.pathname.replace(/\/$/u, "")}/`)
    );
  });
}
