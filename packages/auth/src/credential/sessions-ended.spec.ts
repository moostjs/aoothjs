import { describe, expect, it, vi } from "vite-plus/test";

import { fakeClock } from "../__test__/fake-clock";
import { DenylistStoreMemory } from "../stores/denylist-memory";
import { CredentialStoreJwt } from "../stores/jwt";
import { CredentialStoreMemory } from "../stores/memory";
import { AuthCredential, type AuthCredentialOptions } from "./auth-credential";
import type { SessionsEnded } from "./types";

const HOUR = 3_600_000;

function setup(opts: Partial<AuthCredentialOptions> = {}) {
  const clock = fakeClock();
  const ended: SessionsEnded[] = [];
  const auth: AuthCredential = new AuthCredential({
    store: new CredentialStoreMemory({ clock }),
    clock,
    accessTtl: HOUR,
    refresh: { ttl: 24 * HOUR, rotation: "always" },
    onSessionsEnded: (event) => void ended.push(event),
    ...opts,
  });
  const signIn = async (sessionId: string, userId = "alice") => {
    const pair = await auth.issue(userId, { sessionId });
    clock.advance(1);
    return pair;
  };
  return { auth, clock, ended, signIn };
}

const jwtStore = () =>
  new CredentialStoreJwt({
    secret: "0123456789abcdef0123456789abcdef",
    denylist: new DenylistStoreMemory(),
  });

describe("onSessionsEnded", () => {
  it("names the one session that ended, once its tokens are refused", async () => {
    const valid: unknown[] = [];
    const h = setup({
      onSessionsEnded: async (event) => {
        valid.push(event, await h.auth.validate(a.accessToken));
      },
    });
    const a = await h.signIn("a");
    await h.signIn("b");
    await h.auth.revokeSession("alice", "a");
    await vi.waitFor(() => expect(valid).toEqual([{ userId: "alice", sessionId: "a" }, null]));
  });

  it("revokeSessionOf: the session of the token", async () => {
    const { auth, ended, signIn } = setup();
    const a = await signIn("a");
    await auth.revokeSessionOf(a.refreshToken!);
    expect(ended).toEqual([{ userId: "alice", sessionId: "a" }]);
  });

  it("revokeOtherSessions names the session that goes on, revokeAllForUser none", async () => {
    const { auth, ended, signIn } = setup();
    for (const id of ["a", "b", "c"]) await signIn(id);
    await auth.revokeOtherSessions("alice", "a");
    await auth.revokeAllForUser("alice");
    expect(ended).toEqual([{ userId: "alice", keptSessionId: "a" }, { userId: "alice" }]);
  });

  it("the session limit: each session that made room", async () => {
    const { ended, signIn } = setup({ maxConcurrent: 1, onLimit: "evict-oldest" });
    await signIn("a");
    await signIn("b");
    expect(ended).toEqual([{ userId: "alice", sessionId: "a" }]);
  });

  it.each([
    ["session", { userId: "alice", sessionId: "a" }],
    ["user", { userId: "alice" }],
  ] as const)("a reused refresh token, reuseResponse '%s'", async (reuseResponse, event) => {
    const { auth, clock, ended, signIn } = setup({
      refresh: { ttl: 24 * HOUR, rotation: "always", reuseResponse },
    });
    const a = await signIn("a");
    await auth.refresh(a.refreshToken!);
    expect(ended).toEqual([]);
    clock.advance(30_001);
    await expect(auth.refresh(a.refreshToken!)).rejects.toMatchObject({
      type: "REFRESH_REUSE_DETECTED",
    });
    expect(ended).toEqual([event]);
  });

  // WHY: session ids are no secret. With the id of somebody else's session in the
  // event, an app that finds its streams by session id would close theirs.
  it("is silent when nothing ended: a session of somebody else, an unknown or expired one", async () => {
    const { auth, clock, ended, signIn } = setup();
    await signIn("bobs", "bob");
    await auth.revokeSession("alice", "bobs");
    await auth.revokeSession("alice", "unknown");
    await auth.revokeOtherSessions("alice", "a");
    await auth.revokeAllForUser("alice");
    await signIn("a");
    clock.advance(25 * HOUR);
    expect(await auth.listSessions("alice")).toEqual([]);
    await auth.revokeSession("alice", "a");
    expect(ended).toEqual([]);
  });

  it("is silent for single tokens: revoke() and a refresh", async () => {
    const { auth, ended, signIn } = setup();
    const a = await signIn("a");
    const next = await auth.refresh(a.refreshToken!);
    await auth.revoke(next.accessToken);
    expect(ended).toEqual([]);
  });

  it("is told about tokens that were ended before the store failed", async () => {
    // WHY: a logout does not repeat a failed call; the live page must close anyway.
    const store = new CredentialStoreMemory();
    const { auth, ended, signIn } = setup({ store });
    const down = new Error("store down");
    for (const end of [
      () => auth.revokeSession("alice", "a"),
      () => auth.revokeAllForUser("alice"),
    ]) {
      await signIn("a");
      const list = store.listForUser.bind(store);
      const spy = vi.spyOn(store, "listForUser").mockImplementation(async (userId) => {
        const rows = await list(userId);
        if (rows.length === 0) throw down;
        return rows;
      });
      await expect(end()).rejects.toBe(down);
      spy.mockRestore();
    }
    expect(ended).toEqual([{ userId: "alice", sessionId: "a" }, { userId: "alice" }]);
  });

  it("JWT: the session of the revoked token, and all of the user", async () => {
    const { auth, ended } = setup({ store: jwtStore(), clock: undefined });
    const a = await auth.issue("alice", { sessionId: "a" });
    await auth.revokeSession("alice", "a"); // does nothing on this store
    expect(ended).toEqual([]);
    await auth.revokeSessionOf(a.accessToken);
    await auth.revokeSessionOf(a.accessToken); // no longer a token
    await auth.revokeAllForUser("alice");
    expect(ended).toEqual([{ userId: "alice", sessionId: "a" }, { userId: "alice" }]);
  });

  it.each([
    [
      "throws",
      (error: Error) => {
        throw error;
      },
    ],
    ["rejects", async (error: Error) => Promise.reject(error)],
    ["never answers", async () => new Promise<void>(() => {})],
  ])("a handler that %s does not stop the revocation", async (how, handler) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("streams are gone");
    const { auth, signIn } = setup({ onSessionsEnded: () => handler(error) });
    const a = await signIn("a");
    await auth.revokeSession("alice", "a");
    expect(await auth.validate(a.accessToken)).toBeNull();
    if (how !== "never answers") {
      await vi.waitFor(() =>
        expect(logged).toHaveBeenCalledWith("[aooth] onSessionsEnded failed:", error),
      );
    }
    logged.mockRestore();
  });
});
