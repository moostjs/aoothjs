import { describe, expect, it } from "vite-plus/test";

import { fakeClock } from "../__test__/fake-clock";
import { MockTable } from "../atscript-db/__test__/mock-table";
import { CredentialStoreAtscriptDb } from "../atscript-db";
import { CredentialStoreRedis } from "../redis";
import { MockRedis } from "../redis/__test__/mock-redis";
import { DenylistStoreMemory } from "../stores/denylist-memory";
import { CredentialStoreJwt } from "../stores/jwt";
import { CredentialStoreMemory } from "../stores/memory";
import type { CredentialStore } from "../stores/store";
import type { Clock } from "../utils/clock";
import { AuthCredential } from "./auth-credential";
import type { RefreshConfig } from "./types";

// WHY: "ends 90 days after the sign-in" has to hold for the access token too.
// One made on the last day used to live its whole life, past the end.

const secret = "0123456789abcdef0123456789abcdef";
const stores: Array<[string, (clock: Clock) => CredentialStore]> = [
  ["memory", (clock) => new CredentialStoreMemory({ clock })],
  ["Redis", (clock) => new CredentialStoreRedis({ redis: new MockRedis(), clock })],
  [
    "database",
    (clock) =>
      new CredentialStoreAtscriptDb({ table: new MockTable(), metadataField: "metadata", clock }),
  ],
  [
    "JWT",
    (clock) =>
      new CredentialStoreJwt({ secret, clock, denylist: new DenylistStoreMemory({ clock }) }),
  ],
];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe.each(stores)("the end of a session (%s store)", (_, create) => {
  function setup(refresh?: RefreshConfig) {
    const clock = fakeClock();
    const auth = new AuthCredential({ store: create(clock), clock, accessTtl: DAY, refresh });
    return { auth, clock, start: clock.now() };
  }

  const fixed: Array<[string, RefreshConfig | undefined, object | undefined]> = [
    ["always", { ttl: 90 * DAY, rotation: "always" }, undefined],
    ["none", { ttl: 90 * DAY, rotation: "none" }, undefined],
    ["per mint", undefined, { ttl: DAY, refresh: { ttl: 90 * DAY } }],
    ["per mint, beside sliding sessions", { ttl: 5 * DAY }, { refresh: { ttl: 90 * DAY } }],
  ];
  it.each(fixed)("%s: no access token outlives it", async (_name, refresh, options) => {
    const { auth, clock, start } = setup(refresh);
    const first = await auth.issue("alice", options);
    expect(first.accessExpiresAt).toBe(start + DAY);
    clock.advance(50 * DAY);
    const mid = await auth.refresh(first.refreshToken!);
    expect(mid.accessExpiresAt).toBe(start + 51 * DAY);
    clock.advance(40 * DAY - HOUR);
    const last = await auth.refresh(mid.refreshToken!);
    expect(last).toMatchObject({
      accessExpiresAt: start + 90 * DAY,
      refreshExpiresAt: start + 90 * DAY,
    });
    expect((await auth.validate(last.accessToken))?.expiresAt).toBe(start + 90 * DAY);
    clock.advance(HOUR);
    expect(await auth.validate(last.accessToken)).toBeNull();
  });

  it("nor does the first one", async () => {
    const { auth, start } = setup();
    const { accessExpiresAt } = await auth.issue("alice", {
      ttl: 30 * DAY,
      refresh: { ttl: 7 * DAY },
    });
    expect(accessExpiresAt).toBe(start + 7 * DAY);
    const at = await auth.issue("alice", {
      expiresAt: start + 30 * DAY,
      refresh: { ttl: 7 * DAY },
    });
    expect(at.accessExpiresAt).toBe(start + 7 * DAY);
  });

  it("sliding: each access token has its full life, also a longer one", async () => {
    const { auth, clock, start } = setup({ ttl: HOUR });
    const first = await auth.issue("alice");
    expect(first.accessExpiresAt).toBe(start + DAY);
    clock.advance(HOUR - 1);
    const next = await auth.refresh(first.refreshToken!);
    expect(next.accessExpiresAt).toBe(start + HOUR - 1 + DAY);
  });

  it("the first one of the configuration", async () => {
    const { auth, start } = setup({ ttl: HOUR, rotation: "always" });
    expect((await auth.issue("alice")).accessExpiresAt).toBe(start + HOUR);
  });

  // WHY: a token for a script, made by the instance that signs people in.
  it("a lifetime that the caller names stands beside the refresh of the configuration", async () => {
    const { auth, start } = setup({ ttl: HOUR, rotation: "always" });
    for (const options of [{ ttl: 30 * DAY, refresh: false as const }, { ttl: 30 * DAY }]) {
      expect((await auth.issue("alice", options)).accessExpiresAt).toBe(start + 30 * DAY);
    }
  });
});
