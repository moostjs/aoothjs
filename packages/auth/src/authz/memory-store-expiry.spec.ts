import { describe, expect, it } from "vite-plus/test";

import { fakeClock } from "../__test__/fake-clock";
import { AuthCodeStoreMemory } from "./auth-code-store";
import { PendingAuthorizationStoreMemory } from "./pending-authorization-store";

/** Rows a memory store currently holds. */
function held(store: object): number {
  return (store as { store: Map<string, unknown> }).store.size;
}

// WHY: `GET /auth/authorize` is anonymous and nobody ever reads an abandoned
// handle again, so expiry on read alone let anyone grow the map without end.
describe("in-memory authorization stores drop expired rows as new ones arrive", () => {
  it("PendingAuthorizationStoreMemory", async () => {
    const clock = fakeClock();
    const store = new PendingAuthorizationStoreMemory({ clock, ttlMs: 1000 });
    const rec = { redirectUri: "http://127.0.0.1/cb", codeChallenge: "c", tokenPolicy: {} };
    for (let i = 0; i < 5000; i++) {
      await store.create({ ...rec, binding: "b" });
      clock.advance(10);
    }
    expect(held(store)).toBeLessThanOrEqual(1024);
    const live = await store.create({ ...rec, binding: "live" });
    expect((await store.get(live.handle))?.binding).toBe("live");
  });

  it("AuthCodeStoreMemory", async () => {
    const clock = fakeClock();
    const store = new AuthCodeStoreMemory({ clock, ttlMs: 1000 });
    const rec = { userId: "u", codeChallenge: "c", redirectUri: "x", tokenPolicy: {} };
    for (let i = 0; i < 5000; i++) {
      await store.mint(rec);
      clock.advance(10);
    }
    expect(held(store)).toBeLessThanOrEqual(1024);
    const { code } = await store.mint(rec);
    expect((await store.consume(code))?.userId).toBe("u");
  });
});
