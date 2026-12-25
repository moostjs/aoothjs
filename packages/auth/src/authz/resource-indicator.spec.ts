import { describe, expect, it } from "vite-plus/test";

import { isResourceBelow } from "./resource-indicator";

const SHOP = ["https://shop.example"];

describe("isResourceBelow", () => {
  it.each([
    "https://shop.example",
    "https://shop.example/",
    "https://shop.example/mcp",
    "https://shop.example/mcp?tenant=1",
    "https://SHOP.example:443/mcp",
  ])("an origin covers all its addresses: %s", (resource) => {
    expect(isResourceBelow(resource, SHOP)).toBe(true);
  });

  it.each([
    "https://evil.example/mcp",
    "https://api.shop.example/mcp",
    "https://shop.example.evil.example/mcp",
    "http://shop.example/mcp",
    "https://shop.example:8443/mcp",
    "https://shop.example@evil.example/mcp",
    "https://evil.example/?https://shop.example/mcp",
  ])("and no other: %s", (resource) => {
    expect(isResourceBelow(resource, SHOP)).toBe(false);
  });

  it.each([
    "",
    "shop.example/mcp",
    "/mcp",
    "ftp://shop.example/mcp",
    "blob:https://shop.example/mcp",
    "https://user@shop.example/mcp",
    "https://:secret@shop.example/mcp",
    "https://shop.example/mcp#tools",
    "https://shop.example/mcp#",
    `https://shop.example/${"a".repeat(2000)}`,
    undefined,
    null,
    1,
    ["https://shop.example/mcp"],
    { href: "https://shop.example/mcp" },
  ])("refuses what is no address of a resource: %j", (resource) => {
    expect(isResourceBelow(resource, SHOP)).toBe(false);
  });

  // WHY: `new URL()` reads these as our origin, other programs go elsewhere (`curl` to `evil`).
  it.each([
    String.raw`https://shop.example\@evil.example/mcp`,
    String.raw`https:\\shop.example/mcp`,
    String.raw`https://shop.example/mcp\..\evil`,
    String.raw`https://shop.example/mcp?a=\b`,
    "https://sh\top.example/mcp",
    " https://shop.example/mcp",
    "https://shop.example/mcp\n",
    "https://shop。example/mcp",
    "https://ⓢhop.example/mcp",
    "https:shop.example/mcp",
    "https:/shop.example/mcp",
    "https:///shop.example/mcp",
    "https://@shop.example/mcp",
    "https://:@shop.example/mcp",
  ])("refuses what two programs can read as two servers: %j", (resource) => {
    expect(isResourceBelow(resource, SHOP)).toBe(false);
  });

  // WHY: a proxy that decodes or merges these leads them to the neighbour on the same host.
  it.each([
    "/shop/..%2Fevil",
    "/shop/%2e%2e%2fevil",
    "/shop/..%5Cevil",
    "/shop//../evil",
    "/shop//x",
  ])("refuses a path that is not plain: %s", (path) => {
    const own = ["https://apps.example/shop"];
    expect(isResourceBelow(`https://apps.example${path}`, own)).toBe(false);
    expect(isResourceBelow(`https://apps.example/shop?next=${path}`, own)).toBe(true);
  });

  it("an own address may be written with letters outside ASCII", () => {
    expect(isResourceBelow("https://xn--shp-tna.example/mcp", ["https://shöp.example"])).toBe(true);
  });

  // WHY: on a host with one app per path, `/shop` must not vouch for `/shop-two`.
  it.each(["https://apps.example/shop", "https://apps.example/shop/"])(
    "a path covers itself and what is below: %s",
    (address) => {
      const below = (path: string) => isResourceBelow(`https://apps.example${path}`, [address]);
      expect(["/shop", "/shop/", "/shop/mcp"].map(below)).toEqual([true, true, true]);
      const others = [
        "",
        "/",
        "/shop-two",
        "/Shop",
        "/other/shop",
        "/shop/../two",
        "/shop/%2e%2e/two",
      ];
      expect(others.map(below)).toEqual(others.map(() => false));
    },
  );

  it("asks every address of the list, and one that is no address covers nothing", () => {
    const own = ["shop.example", "localhost:3000", "*", "", "https://api.example"];
    expect(isResourceBelow("https://api.example/mcp", own)).toBe(true);
    expect(isResourceBelow("https://shop.example/mcp", own)).toBe(false);
    expect(isResourceBelow("http://localhost:3000/mcp", own)).toBe(false);
    expect(isResourceBelow("https://api.example/mcp", [])).toBe(false);
  });
});
