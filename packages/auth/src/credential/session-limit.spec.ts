import { describe, expect, it } from "vite-plus/test";

import { fakeClock } from "../__test__/fake-clock";
import { CredentialStoreMemory } from "../stores/memory";
import { AuthCredential, type AuthCredentialOptions } from "./auth-credential";

const HOUR = 3_600_000;

function setup(opts: Partial<AuthCredentialOptions>) {
  const clock = fakeClock();
  const store = new CredentialStoreMemory({ clock });
  const auth = new AuthCredential({
    store,
    clock,
    accessTtl: HOUR,
    refresh: { ttl: 24 * HOUR },
    ...opts,
  });
  const sessionIds = async () => (await auth.listSessions("alice")).map((s) => s.sessionId);
  return { auth, clock, sessionIds };
}

describe("maxConcurrent counts sessions", () => {
  it("a refreshed session takes one place", async () => {
    const { auth, clock } = setup({ maxConcurrent: 2 });
    const first = await auth.issue("alice");
    clock.advance(1);
    await auth.refresh(first.refreshToken!);
    await auth.issue("alice");
    await expect(auth.issue("alice")).rejects.toMatchObject({
      type: "MAX_CONCURRENT_REACHED",
      details: { userId: "alice", limit: 2, active: 2 },
    });
  });

  it("a session that can only still refresh: 'reject' lets it pass, 'evict-oldest' ends it", async () => {
    const lost = setup({ maxConcurrent: 1 });
    await lost.auth.issue("alice");
    await expect(lost.auth.issue("alice")).rejects.toMatchObject({
      type: "MAX_CONCURRENT_REACHED",
    });
    lost.clock.advance(2 * HOUR);
    await lost.auth.issue("alice");
    expect(await lost.sessionIds()).toHaveLength(2);

    const kicked = setup({ maxConcurrent: 1, onLimit: "evict-oldest" });
    await kicked.auth.issue("alice");
    kicked.clock.advance(2 * HOUR);
    await kicked.auth.issue("alice", { sessionId: "new" });
    expect(await kicked.sessionIds()).toEqual(["new"]);
  });

  it("a credential of another kind takes no place and is never refused or evicted", async () => {
    for (const onLimit of ["reject", "evict-oldest"] as const) {
      const { auth, clock, sessionIds } = setup({ maxConcurrent: 1, onLimit });
      const pat = await auth.issue("alice", { kind: "pat" });
      const client = await auth.issue("alice", { metadata: { authzClientId: "c1" } });
      clock.advance(1);
      const person = await auth.issue("alice");
      // The limit is reached: another kind is still minted and evicts nobody.
      await auth.issue("alice", { kind: "cli-session" });
      expect(await sessionIds()).toHaveLength(1);
      for (const { accessToken } of [pat, client, person]) {
        expect(await auth.validate(accessToken)).not.toBeNull();
      }
    }
  });

  it("a credential added to an existing session takes no further place", async () => {
    const { auth, sessionIds } = setup({ maxConcurrent: 1 });
    await auth.issue("alice", { sessionId: "s1" });
    await auth.issue("alice", { sessionId: "s1" });
    expect(await sessionIds()).toEqual(["s1"]);
  });

  it("a session whose current tokens were revoked one by one is over", async () => {
    // The rotated refresh row stays stored until it expires, but opens nothing.
    const { auth, clock, sessionIds } = setup({ maxConcurrent: 1 });
    const first = await auth.issue("alice");
    clock.advance(1);
    const second = await auth.refresh(first.refreshToken!);
    for (const token of [first.accessToken, second.accessToken, second.refreshToken!]) {
      await auth.revoke(token);
    }
    expect(await sessionIds()).toEqual([]);
    await auth.issue("alice");
  });

  it("a refused call evicts nobody", async () => {
    const { auth, sessionIds } = setup({ maxConcurrent: 1, onLimit: "evict-oldest" });
    const { accessToken } = await auth.issue("alice", { sessionId: "s1" });
    await expect(auth.issue("alice", { ttl: 0 })).rejects.toMatchObject({ type: "INVALID_CONFIG" });
    expect(await sessionIds()).toEqual(["s1"]);
    expect(await auth.validate(accessToken)).not.toBeNull();
  });
});

describe("'evict-oldest' ends the whole session", () => {
  it("the evicted session can neither be used nor refreshed", async () => {
    const { auth, clock, sessionIds } = setup({ maxConcurrent: 1, onLimit: "evict-oldest" });
    const issued = await auth.issue("alice", { sessionId: "old" });
    clock.advance(1);
    const rotated = await auth.refresh(issued.refreshToken!);
    clock.advance(1);
    await auth.issue("alice", { sessionId: "new" });

    expect(await sessionIds()).toEqual(["new"]);
    for (const token of [issued.refreshToken!, rotated.refreshToken!]) {
      await expect(auth.refresh(token)).rejects.toMatchObject({ type: "INVALID_TOKEN" });
    }
    for (const token of [issued.accessToken, rotated.accessToken]) {
      expect(await auth.validate(token)).toBeNull();
    }
  });

  it("evicts the session that signed in first, however recently it refreshed", async () => {
    const { auth, clock, sessionIds } = setup({ maxConcurrent: 2, onLimit: "evict-oldest" });
    const first = await auth.issue("alice", { sessionId: "s1" });
    clock.advance(1);
    await auth.issue("alice", { sessionId: "s2" });
    clock.advance(1);
    await auth.refresh(first.refreshToken!);
    clock.advance(1);
    await auth.issue("alice", { sessionId: "s3" });
    expect((await sessionIds()).toSorted()).toEqual(["s2", "s3"]);
  });

  it("still the first one after its sign-in credentials expired", async () => {
    // `first` refreshes late: its oldest stored row is younger than `second`'s.
    const { auth, clock, sessionIds } = setup({ maxConcurrent: 2, onLimit: "evict-oldest" });
    const first = await auth.issue("alice");
    clock.advance(20 * HOUR);
    const second = await auth.issue("alice");
    clock.advance(3 * HOUR);
    await auth.refresh(first.refreshToken!);
    clock.advance(2 * HOUR);
    const third = await auth.issue("alice");
    const kept = await Promise.all(
      [second, third].map(async (r) => (await auth.refresh(r.refreshToken!)).accessToken),
    );
    const ids = await Promise.all(kept.map(async (t) => (await auth.validate(t))!.sessionId!));
    expect((await sessionIds()).toSorted()).toEqual(ids.toSorted());
  });
});

describe("createdAt of a session", () => {
  const createdAt = async (auth: AuthCredential) => (await auth.listSessions("alice"))[0].createdAt;

  it("stays the sign-in time however long a sliding session goes on", async () => {
    const { auth, clock } = setup({});
    const signedInAt = clock.now();
    let { refreshToken } = await auth.issue("alice");
    for (let i = 0; i < 5; i++) {
      clock.advance(20 * HOUR);
      ({ refreshToken } = await auth.refresh(refreshToken!));
      expect(await createdAt(auth)).toBe(signedInAt);
    }
  });

  it("an id of the app's own without a usable time: the oldest stored credential", async () => {
    // A UUIDv4, and a UUIDv7 of a time after the sign-in.
    for (const sessionId of [
      "00000000-0000-4000-8000-000000000000",
      "ffffffff-ffff-7000-8000-000000000000",
    ]) {
      const { auth, clock } = setup({});
      const signedInAt = clock.now();
      await auth.issue("alice", { sessionId });
      expect(await createdAt(auth)).toBe(signedInAt);
    }
  });
});
