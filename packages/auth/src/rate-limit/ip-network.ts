import { isIPv6 } from "node:net";

/**
 * The client a per-IP limit should count for `ip`: the /64 of an IPv6 address
 * (`2001:db8:1:2::/64`), because one connection has all 2^64 addresses of it;
 * an IPv4 address as it is, an IPv4-mapped one (`::ffff:203.0.113.9`) as IPv4.
 * Anything else comes back unchanged. The bundled limits use it; so should a
 * key function of your own:
 *
 * ```ts
 * @RateLimit("5/1m", { key: () => `ip:${ipNetwork(useRequest().getIp())}` })
 * ```
 */
export function ipNetwork(ip: string): string {
  const address = ip.split("%")[0];
  if (!isIPv6(address)) return ip;
  const hex = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_all, a, b, c, d) =>
    [+a * 256 + +b, +c * 256 + +d].map((n) => n.toString(16)).join(":"),
  );
  const [head, tail] = hex.split("::").map((side) => (side ? side.split(":") : []));
  const zeros = tail ? Array.from({ length: 8 - head.length - tail.length }, () => "0") : [];
  const groups = [...head, ...zeros, ...(tail ?? [])].map((group) => Number.parseInt(group, 16));
  if (groups[5] === 0xffff && groups.slice(0, 5).every((group) => group === 0)) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}
