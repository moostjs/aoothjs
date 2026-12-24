import { describe, expect, it, vi } from "vite-plus/test";

import { fakeClock } from "../__test__/fake-clock";
import { DenylistStoreMemory } from "../stores/denylist-memory";
import { CredentialStoreEncapsulated } from "../stores/encapsulated";
import { CredentialStoreJwt } from "../stores/jwt";
import { CredentialStoreMemory } from "../stores/memory";
import type { CredentialStore } from "../stores/store";
import type { Clock } from "../utils/clock";
import { AuthCredential } from "./auth-credential";
import type { RefreshConfig } from "./types";

// A store without `listForUser` cannot mark a refresh token rotated, so the
// token is single-use there. What a second presentation of it gets — a second
// tab, a double click, SSR next to the browser, a retry after a lost response —
// comes from the process that rotated it.

const GRACE = 30_000;
const secret = "0123456789abcdef0123456789abcdef";

const stores: Array<[string, (clock: Clock) => CredentialStore]> = [
  [
    "JWT",
    (clock) =>
      new CredentialStoreJwt({ secret, clock, denylist: new DenylistStoreMemory({ clock }) }),
  ],
  [
    "encapsulated",
    (clock) =>
      new CredentialStoreEncapsulated({
        secret,
        clock,
        denylist: new DenylistStoreMemory({ clock }),
      }),
  ],
  [
    "custom stateful",
    (clock) => {
      const store: CredentialStore = new CredentialStoreMemory({ clock });
      store.listForUser = undefined;
      store.markRotated = undefined;
      return store;
    },
  ],
];

describe.each(stores)("a consumed refresh token presented again — %s store", (_name, make) => {
  async function setup(refresh: Partial<RefreshConfig> = {}) {
    const clock = fakeClock();
    const store = make(clock);
    const hooks = { onRotationReuse: vi.fn(), onRotationGraceHit: vi.fn() };
    const instance = () =>
      new AuthCredential({
        store,
        clock,
        accessTtl: 3_600_000,
        refresh: { ttl: 7_200_000, rotationGraceMs: GRACE, ...hooks, ...refresh },
      });
    const auth = instance();
    const phone = await auth.issue("alice");
    const laptop = await auth.issue("alice");
    clock.advance(1);
    const pair = await auth.refresh(laptop.refreshToken!);
    return { auth, instance, clock, hooks, phone, laptop, pair };
  }
  const refusal = (type: string) => expect.objectContaining({ type });

  it.each(["sliding", "always"] as const)(
    "'%s', within the grace window: the same pair, and no session ends",
    async (rotation) => {
      const { auth, clock, hooks, phone, laptop, pair } = await setup({ rotation });
      clock.advance(GRACE);
      expect(await auth.refresh(laptop.refreshToken!)).toEqual(pair);
      expect(hooks.onRotationGraceHit).toHaveBeenCalledOnce();
      expect(hooks.onRotationReuse).not.toHaveBeenCalled();
      for (const { accessToken, refreshToken } of [phone, pair]) {
        expect(await auth.validate(accessToken)).not.toBeNull();
        await auth.refresh(refreshToken!);
      }
    },
  );

  it("'sliding', after the window: refused, and the other sessions go on", async () => {
    const { auth, clock, hooks, phone, laptop, pair } = await setup();
    clock.advance(GRACE + 1);
    await expect(auth.refresh(laptop.refreshToken!)).rejects.toEqual(refusal("INVALID_TOKEN"));
    expect(hooks.onRotationReuse).not.toHaveBeenCalled();
    for (const { refreshToken } of [phone, pair]) await auth.refresh(refreshToken!);
  });

  it("'always', after the window: a reuse", async () => {
    const { auth, clock, hooks, laptop, pair } = await setup({ rotation: "always" });
    clock.advance(GRACE + 1);
    await expect(auth.refresh(laptop.refreshToken!)).rejects.toEqual(
      refusal("REFRESH_REUSE_DETECTED"),
    );
    expect(hooks.onRotationReuse).toHaveBeenCalledOnce();
    await expect(auth.refresh(pair.refreshToken!)).rejects.toEqual(refusal("INVALID_TOKEN"));
  });

  it.each(["sliding", "always"] as const)(
    "'%s', on another instance: refused, and the other sessions go on",
    async (rotation) => {
      const { instance, phone, laptop, pair } = await setup({ rotation });
      const other = instance();
      await expect(other.refresh(laptop.refreshToken!)).rejects.toEqual(refusal("INVALID_TOKEN"));
      for (const { refreshToken } of [phone, pair]) await other.refresh(refreshToken!);
    },
  );

  it("once the pair was refreshed itself or revoked, the old token gets nothing", async () => {
    const refreshed = await setup();
    await refreshed.auth.refresh(refreshed.pair.refreshToken!);
    const revoked = await setup();
    await revoked.auth.revoke(revoked.pair.refreshToken!);
    for (const { auth, laptop, phone } of [refreshed, revoked]) {
      await expect(auth.refresh(laptop.refreshToken!)).rejects.toEqual(refusal("INVALID_TOKEN"));
      await auth.refresh(phone.refreshToken!);
    }
  });

  it("a window of 0 never gives the pair again", async () => {
    const { auth, laptop, phone } = await setup({ rotationGraceMs: 0 });
    await expect(auth.refresh(laptop.refreshToken!)).rejects.toEqual(refusal("INVALID_TOKEN"));
    const at = phone.refreshToken!;
    const both = await Promise.allSettled([auth.refresh(at), auth.refresh(at)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("the guard decides about a re-presentation too", async () => {
    const { auth, laptop, pair } = await setup();
    const guard = vi.fn(() => {
      throw new Error("not this client");
    });
    await expect(auth.refresh(laptop.refreshToken!, { guard })).rejects.toThrow("not this client");
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ userId: "alice" }));
    expect(await auth.refresh(laptop.refreshToken!)).toEqual(pair);
  });

  it("keeps no token past the grace window", async () => {
    const { auth, clock } = await setup();
    const kept = (auth as unknown as { consumedRefreshes: Map<string, unknown> }).consumedRefreshes;
    for (let i = 0; i < 1100; i++) {
      const { refreshToken } = await auth.issue(`user-${i}`);
      await auth.refresh(refreshToken!);
      clock.advance(GRACE / 100);
    }
    expect(kept.size).toBeLessThan(200);
  });
});
