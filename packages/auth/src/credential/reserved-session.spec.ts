import { describe, expect, it, vi } from "vite-plus/test";

import { fakeClock } from "../__test__/fake-clock";
import { MockTable } from "../atscript-db/__test__/mock-table";
import { CredentialStoreAtscriptDb } from "../atscript-db";
import { CredentialStoreRedis } from "../redis";
import { MockRedis } from "../redis/__test__/mock-redis";
import { CredentialStoreEncapsulated } from "../stores/encapsulated";
import { CredentialStoreJwt } from "../stores/jwt";
import { CredentialStoreMemory } from "../stores/memory";
import type { CredentialStore } from "../stores/store";
import type { Clock } from "../utils/clock";
import { AuthCredential } from "./auth-credential";

const secret = "0123456789abcdef0123456789abcdef";
const stores: Array<[string, (clock: Clock) => CredentialStore]> = [
  ["memory", (clock) => new CredentialStoreMemory({ clock })],
  ["Redis", (clock) => new CredentialStoreRedis({ redis: new MockRedis(), clock })],
  ["database", (clock) => new CredentialStoreAtscriptDb({ table: new MockTable(), clock })],
  ["JWT", (clock) => new CredentialStoreJwt({ secret, clock })],
  ["encapsulated", (clock) => new CredentialStoreEncapsulated({ secret, clock })],
];

describe.each(stores)("a reserved session (%s store)", (_, create) => {
  function setup() {
    const clock = fakeClock();
    const ended = vi.fn();
    const auth = new AuthCredential({
      store: create(clock),
      clock,
      refresh: { ttl: 600_000 },
      onSessionsEnded: ended,
    });
    return { auth, clock, ended };
  }

  it("becomes the session of the tokens issued with it, until it expires", async () => {
    const { auth, clock } = setup();
    const reservation = await auth.reserveSession("alice", 60_000);
    const sessionId = await auth.reservedSession(reservation);
    const { accessToken } = await auth.issue("alice", { sessionId });
    expect((await auth.validate(accessToken))?.sessionId).toBe(sessionId);
    expect(await auth.reservedSession(reservation)).toBe(sessionId);
    clock.advance(60_001);
    expect(await auth.reservedSession(reservation)).toBeUndefined();
    expect(await auth.validate(accessToken)).not.toBeNull();
  });

  it("ends with all sessions of its user", async () => {
    const { auth, clock } = setup();
    const reservation = await auth.reserveSession("alice", 60_000);
    clock.advance(1);
    await auth.revokeAllForUser("bob");
    expect(await auth.reservedSession(reservation)).toBeDefined();
    await auth.revokeAllForUser("alice");
    expect(await auth.reservedSession(reservation)).toBeUndefined();
  });

  it("can be redeemed until it ends", async () => {
    const { auth, clock } = setup();
    const [first, second, third] = [
      await auth.reserveSession("alice", 60_000),
      await auth.reserveSession("alice", 60_000),
      await auth.reserveSession("bob", 60_000),
    ];
    expect(await auth.redeemReservation(first)).toBe(true);
    clock.advance(1);
    await auth.revokeAllForUser("alice");
    expect(await auth.redeemReservation(first)).toBe(false);
    expect(await auth.redeemReservation(second)).toBe(false);
    expect(await auth.redeemReservation((await auth.issue("bob")).accessToken)).toBe(false);
    clock.advance(60_000);
    expect(await auth.redeemReservation(third)).toBe(false);
  });

  it("is no token, and no token is a reservation", async () => {
    const { auth } = setup();
    const reservation = await auth.reserveSession("alice", 60_000);
    expect(await auth.validate(reservation)).toBeNull();
    await expect(auth.refresh(reservation)).rejects.toMatchObject({ type: "INVALID_TOKEN" });
    const { accessToken, refreshToken } = await auth.issue("alice");
    for (const token of [accessToken, refreshToken!, "", "nonsense"]) {
      expect(await auth.reservedSession(token)).toBeUndefined();
    }
  });
});

describe.each(stores.slice(0, 3))("a reserved session beside others (%s store)", (_, create) => {
  it("ends with revokeOtherSessions(), which neither counts nor reports it", async () => {
    const ended = vi.fn();
    const clock = fakeClock();
    const auth = new AuthCredential({ store: create(clock), clock, onSessionsEnded: ended });
    await auth.issue("alice", { sessionId: "mine" });
    const reservation = await auth.reserveSession("alice", 60_000);
    expect(await auth.listSessions("alice", { kind: "*" })).toHaveLength(1);
    expect(await auth.revokeOtherSessions("alice", "mine")).toBe(0);
    expect(await auth.reservedSession(reservation)).toBeUndefined();
    expect(ended).not.toHaveBeenCalled();
  });

  it("ends by a secret linked to it, with its tokens and nothing else", async () => {
    const clock = fakeClock();
    const ended = vi.fn();
    const auth = new AuthCredential({
      store: create(clock),
      clock,
      refresh: { ttl: 600_000 },
      onSessionsEnded: ended,
    });
    const other = await auth.issue("alice");
    const reservation = await auth.reserveSession("alice", 60_000);
    const sessionId = await auth.reservedSession(reservation);
    await auth.linkReservation(reservation, "secret");
    await auth.linkReservation(other.accessToken, "no reservation");
    const mine = await auth.issue("alice", { sessionId });
    const { accessToken } = await auth.refresh(mine.refreshToken!);

    expect(await auth.validate("secret")).toBeNull();
    await expect(auth.refresh("secret")).rejects.toMatchObject({ type: "INVALID_TOKEN" });
    expect(await auth.listSessions("alice", { kind: "*" })).toHaveLength(2);

    await auth.revokeSessionOf("another secret");
    await auth.revokeSessionOf("no reservation");
    expect(ended).not.toHaveBeenCalled();
    await auth.revokeSessionOf("secret");
    expect(ended.mock.calls).toEqual([[{ userId: "alice", sessionId }]]);
    expect(await auth.validate(accessToken)).toBeNull();
    expect(await auth.reservedSession(reservation)).toBeUndefined();
    expect(await auth.validate(other.accessToken)).not.toBeNull();
  });

  // WHY: in a transaction of the app, a read can still show a row that somebody else has
  // deleted meanwhile, and nobody sees the tokens before it commits. A write to the row
  // makes one side wait for the other.
  it("is redeemed by a write that has to find it, once", async () => {
    const clock = fakeClock();
    const store = create(clock);
    const auth = new AuthCredential({ store, clock });
    const once = await auth.reserveSession("alice", 60_000);
    expect(await auth.redeemReservation(once)).toBe(true);
    expect(await auth.redeemReservation(once)).toBe(false);

    const reservation = await auth.reserveSession("alice", 60_000);
    const stale = new Map((await store.listForUser!("alice")).map((row) => [row.token, row]));
    vi.spyOn(store, "retrieve").mockImplementation(async (key) => stale.get(key) ?? null);
    await store.revokeAllForUser("alice");
    expect(await auth.reservedSession(reservation)).toBeDefined(); // what the read shows
    expect(await auth.redeemReservation(reservation)).toBe(false);
  });

  // WHY: the revocation may list the user's rows before the tokens are written, and delete them
  // after. The reservation is still there then, so it looks again.
  it("tokens written while everything ends are gone, or their reservation is", async () => {
    const clock = fakeClock();
    const store = create(clock);
    const auth = new AuthCredential({ store, clock });
    const reservation = await auth.reserveSession("alice", 60_000);
    const sessionId = await auth.reservedSession(reservation);
    const revokeAll = store.revokeAllForUser.bind(store);
    let token = "";
    vi.spyOn(store, "revokeAllForUser").mockImplementationOnce(async (userId) => {
      const revoked = await revokeAll(userId);
      token = (await auth.issue("alice", { sessionId })).accessToken;
      return revoked;
    });
    await auth.revokeAllForUser("alice");
    expect(await auth.validate(token)).toBeNull();
    expect(await auth.reservedSession(reservation)).toBeUndefined();
  });
});

// WHY: an app may have made the `metadata` column of its session table required.
it("a reservation is stored with `metadata`, as a token is", async () => {
  const table = new MockTable();
  const store = new CredentialStoreAtscriptDb({ table, metadataField: "meta" });
  const auth = new AuthCredential({ store });
  await auth.reserveSession("alice", 60_000);
  expect([...table.rows.values()]).toMatchObject([{ meta: {} }]);
});
