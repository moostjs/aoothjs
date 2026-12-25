import { describe, expect, it } from "vite-plus/test";

import { ipNetwork } from "./ip-network";

describe("ipNetwork", () => {
  it.each([
    // One home connection has the whole /64: every spelling and host of it is one client.
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:db8:1:2::1", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002::ffff", "2001:db8:1:2::/64"],
    ["2001:db8:1:3::1", "2001:db8:1:3::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["fe80::1%en0", "fe80:0:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["1:2:3:4:5:6:7::", "1:2:3:4::/64"],
    // IPv4, also as a dual-stack socket shows it.
    ["203.0.113.9", "203.0.113.9"],
    ["::ffff:203.0.113.9", "203.0.113.9"],
    ["::FFFF:cb00:7109", "203.0.113.9"],
    ["0:0:0:0:0:ffff:203.0.113.9", "203.0.113.9"],
    // No address.
    ["", ""],
    ["unknown", "unknown"],
    ["1::2::3", "1::2::3"],
  ])("%s → %s", (ip, network) => {
    expect(ipNetwork(ip)).toBe(network);
  });
});
