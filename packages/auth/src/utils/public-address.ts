import { BlockList, isIP } from "node:net";

/** IPv4 ranges that are not on the public internet (IANA special-purpose registry). */
const SPECIAL_IPV4: Array<[net: string, bits: number]> = [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // behind a carrier's NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, the metadata services of clouds
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarks
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

/** Public IPv6: global unicast, and NAT64, which carries an IPv4 address. */
const publicIpv6 = new BlockList();
publicIpv6.addSubnet("2000::", 3, "ipv6");
publicIpv6.addSubnet("64:ff9b::", 96, "ipv6");

const special = new BlockList();
for (const [net, bits] of SPECIAL_IPV4) {
  special.addSubnet(net, bits, "ipv4");
  special.addSubnet(`64:ff9b::${net}`, 96 + bits, "ipv6");
}
special.addSubnet("2001::", 23, "ipv6"); // protocol assignments, Teredo
special.addSubnet("2001:db8::", 32, "ipv6"); // documentation
special.addSubnet("2002::", 16, "ipv6"); // 6to4, carries an IPv4 address
special.addSubnet("3fff::", 20, "ipv6"); // documentation

/**
 * Whether `address` is an IP address on the public internet. Anything else is
 * `false`: loopback, private, link-local and reserved ranges, an IPv4 address
 * wrapped in IPv6 (`::ffff:…`), and text that is no address.
 */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !special.check(address, "ipv4");
    case 6:
      return publicIpv6.check(address, "ipv6") && !special.check(address, "ipv6");
    default:
      return false;
  }
}
