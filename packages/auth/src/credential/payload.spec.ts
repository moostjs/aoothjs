import { describe, expect, it } from "vite-plus/test";

import { credentialPayloadOf } from "./payload";

describe("credentialPayloadOf", () => {
  // WHY: the atscript-db row adapter builds its state on the result (skipping
  // the metadata column via `exclude`) instead of deleting the column after a
  // spread — the payload must be exactly the input's non-envelope keys, in
  // order, minus `exclude`.
  it("keeps the non-envelope keys in order, minus `exclude`", () => {
    const state = {
      tier: 2,
      userId: "u",
      roles: ["a"],
      token: "t",
      metadata: { ip: "1" },
      sessionMeta: { ip: "2" },
      kind: "access",
      7: "numeric",
    };
    expect(Object.entries(credentialPayloadOf(state))).toEqual([
      ["7", "numeric"],
      ["tier", 2],
      ["roles", ["a"]],
      ["sessionMeta", { ip: "2" }],
    ]);
    expect(Object.entries(credentialPayloadOf(state, "sessionMeta"))).toEqual([
      ["7", "numeric"],
      ["tier", 2],
      ["roles", ["a"]],
    ]);
  });

  // WHY: assigning an own `__proto__` key onto the result would set its
  // prototype; the key is dropped instead (every caller spreads the result or
  // reads its own keys, which never carried it).
  it("drops an own `__proto__` key", () => {
    const state = JSON.parse('{"__proto__": {"polluted": true}, "a": 1, "userId": "u"}') as object;
    const payload = credentialPayloadOf<Record<string, unknown>>(state);
    expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
    expect(Object.entries(payload)).toEqual([["a", 1]]);
    expect(payload.polluted).toBeUndefined();
  });
});
