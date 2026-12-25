import { describe, expect, it } from "vite-plus/test";

import { fakeClock } from "../__test__/fake-clock";
import { MockTable } from "../atscript-db/__test__/mock-table";
import { CredentialStoreAtscriptDb } from "../atscript-db/index";
import { AuthCredential } from "../credential/auth-credential";
import type { CredentialState } from "../credential/types";
import { MockRedis } from "../redis/__test__/mock-redis";
import { CredentialStoreRedis, DenylistStoreRedis } from "../redis/index";
import type { Clock } from "../utils/clock";
import type { CredentialStore } from "./store";

const HOUR = 3_600_000;
const stores: Array<[string, (clock?: Clock) => CredentialStore]> = [
  ["Redis", (clock) => new CredentialStoreRedis({ redis: new MockRedis(), clock })],
  ["database", (clock) => new CredentialStoreAtscriptDb({ table: new MockTable(), clock })],
];

// WHY: a test of an app moves one clock. The store has to follow it, or every
// token of the injected time is already expired there (the clock starts in 2001).
describe.each(stores)("CredentialStore with an injected clock (%s)", (_, create) => {
  const state = (clock: Clock): CredentialState => ({
    userId: "alice",
    issuedAt: clock.now(),
    expiresAt: clock.now() + HOUR,
  });

  it("expires by that clock, in every method that looks at the time", async () => {
    const clock = fakeClock();
    const store = create(clock);
    const byTtl = await store.persist(state(clock), HOUR);
    const byState = await store.persist(state(clock));
    await store.update(byState, { ...state(clock), rotatedAt: undefined });
    await store.touch!(byState, clock.now());
    await store.touch!(byState, clock.now() + 1, (await store.retrieve(byState))!);
    expect(await store.retrieve(byTtl)).toMatchObject({ expiresAt: clock.now() + HOUR });
    expect(await store.retrieve(byState)).toMatchObject({ lastSeenAt: clock.now() + 1 });
    expect(await store.markRotated!(byState, { ...state(clock), rotatedAt: clock.now() })).toBe(
      true,
    );
    expect(await store.listForUser!("alice")).toHaveLength(2);
    clock.advance(HOUR);
    expect(await store.listForUser!("alice")).toEqual([]);
    expect(await store.retrieve(byTtl)).toBeNull();
  });

  it("carries a whole session of an AuthCredential with the same clock", async () => {
    const clock = fakeClock();
    const auth = new AuthCredential({
      store: create(clock),
      clock,
      accessTtl: HOUR,
      refresh: { ttl: 2 * HOUR },
    });
    const first = await auth.issue("alice");
    expect(await auth.validate(first.accessToken)).toMatchObject({ userId: "alice" });
    clock.advance(HOUR);
    expect(await auth.validate(first.accessToken)).toBeNull();
    const second = await auth.refresh(first.refreshToken!);
    expect(await auth.validate(second.accessToken)).toMatchObject({ userId: "alice" });
  });

  it("without one it goes by the system time", async () => {
    const store = create();
    const now = { now: () => Date.now() };
    expect(await store.retrieve(await store.persist(state(now)))).not.toBeNull();
    const past = await store.persist(state(now), 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await store.retrieve(past)).toBeNull();
  });
});

it("DenylistStoreRedis keeps an entry for the time left on the injected clock", async () => {
  const clock = fakeClock();
  const redis = new MockRedis();
  const denylist = new DenylistStoreRedis({ redis, clock });
  await denylist.add("jti", clock.now() + HOUR);
  expect(await denylist.has("jti")).toBe(true);
  expect(redis.ttls.get("aooth:dl:jti")).toBe(HOUR);
});
