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

  it.each(["sliding", "always"] as const)(
    "'%s', after a logout that knew the access token only: refused, the other sessions go on",
    async (rotation) => {
      const { auth, hooks, phone, laptop, pair } = await setup({ rotation });
      await auth.revoke(pair.accessToken);
      await expect(auth.refresh(laptop.refreshToken!)).rejects.toEqual(refusal("INVALID_TOKEN"));
      expect(hooks.onRotationReuse).not.toHaveBeenCalled();
      await auth.refresh(phone.refreshToken!);
    },
  );

  it("a logout holds in a window longer than the access token lives", async () => {
    const { auth, clock, laptop, pair } = await setup({ rotationGraceMs: 7_000_000 });
    await auth.revoke(pair.accessToken);
    clock.advance(3_600_000);
    await expect(auth.refresh(laptop.refreshToken!)).rejects.toEqual(refusal("INVALID_TOKEN"));
  });

  it("'always': a stale tab after a password change does not end the new session", async () => {
    const { auth, clock, hooks, laptop } = await setup({ rotation: "always" });
    clock.advance(1);
    await auth.revokeAllForUser("alice");
    const fresh = await auth.issue("alice");
    clock.advance(1);
    await expect(auth.refresh(laptop.refreshToken!)).rejects.toEqual(refusal("INVALID_TOKEN"));
    expect(hooks.onRotationReuse).not.toHaveBeenCalled();
    expect(await auth.validate(fresh.accessToken)).not.toBeNull();
    await auth.refresh(fresh.refreshToken!);
  });

  it.each([
    ["sliding", 0],
    ["always", 1],
  ] as const)(
    "'%s': the pair leaves the memory with its window, on the next refresh",
    async (rotation, records) => {
      const { auth, clock, laptop, pair } = await setup({ rotation });
      const { consumedRefreshes, graceWindows } = auth as unknown as {
        consumedRefreshes: Map<string, { pair?: unknown }>;
        graceWindows: Map<string, unknown>;
      };
      expect([...graceWindows.keys()]).toEqual([laptop.refreshToken]);
      clock.advance(GRACE);
      const last = await auth.refresh(pair.refreshToken!);
      expect([...graceWindows.keys()]).toEqual([laptop.refreshToken, pair.refreshToken]);

      clock.advance(1);
      await auth.refresh(last.refreshToken!);
      expect([...graceWindows.keys()]).toEqual([pair.refreshToken, last.refreshToken]);
      // Under 'always' the reuse signal stays, without the live tokens.
      expect(consumedRefreshes.size).toBe(2 + records);
      expect(consumedRefreshes.get(laptop.refreshToken!)?.pair).toBeUndefined();
    },
  );
});
