import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { AtscriptDbTable } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";

import { type AuthCredentialTable, CredentialStoreAtscriptDb } from "../atscript-db";
import { MockTable } from "../atscript-db/__test__/mock-table";
import { prepareFixtures } from "../atscript-db/__test__/test-utils";
import { CredentialStoreRedis, DenylistStoreRedis } from "../redis";
import { MockRedis } from "../redis/__test__/mock-redis";
import { DenylistStoreMemory } from "../stores/denylist-memory";
import { CredentialStoreEncapsulated } from "../stores/encapsulated";
import { CredentialStoreJwt } from "../stores/jwt";
import { CredentialStoreMemory } from "../stores/memory";
import type { CredentialStore } from "../stores/store";
import { AuthCredential } from "./auth-credential";
import type { IssueResult, RefreshConfig } from "./types";

// Several refreshes with ONE refresh token at the same moment. All of them read
// the row before any has marked it rotated, so the mark itself has to pick the
// winner: one chain goes on, the others get the winner's pair (the grace-window
// answer) and leave nothing behind.

/** Every method of `target` takes a small round trip before it runs. */
function remote<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value = Reflect.get(t, prop, receiver) as unknown;
      if (typeof value !== "function" || prop === "constructor") return value;
      return async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return (value as (...a: unknown[]) => unknown).apply(receiver, args);
      };
    },
  });
}

let model: unknown;
const drivers: BetterSqlite3Driver[] = [];

beforeAll(async () => {
  await prepareFixtures();
  model = (await import("../atscript-db/__test__/fixtures/auth-credential.as")).AoothAuthCredential;
});

afterEach(() => {
  for (const driver of drivers.splice(0)) driver.close();
});

async function sqliteTable(): Promise<AuthCredentialTable> {
  const driver = new BetterSqlite3Driver(":memory:");
  drivers.push(driver);
  const table = new AtscriptDbTable(model as never, new SqliteAdapter(driver));
  await table.ensureTable();
  await table.syncIndexes();
  return table as unknown as AuthCredentialTable;
}

const stateful: Array<[string, () => CredentialStore | Promise<CredentialStore>]> = [
  ["memory", () => remote(new CredentialStoreMemory())],
  ["redis", () => new CredentialStoreRedis({ redis: remote(new MockRedis()) })],
  [
    "atscript-db (mock table)",
    () => remote(new CredentialStoreAtscriptDb({ table: new MockTable() })),
  ],
  [
    "atscript-db (SQLite)",
    async () => remote(new CredentialStoreAtscriptDb({ table: await sqliteTable() })),
  ],
];

const refreshConfig: RefreshConfig = { ttl: 600_000, rotation: "sliding" };

async function rowsOf(store: CredentialStore, userId: string) {
  const rows = await store.listForUser!(userId);
  return {
    access: rows.filter((r) => r.kind !== "refresh").length,
    liveRefresh: rows.filter((r) => r.kind === "refresh" && r.rotatedAt === undefined).length,
  };
}

describe.each(stateful)("refreshes with one token at the same moment — %s store", (_name, make) => {
  it.each(["sliding", "always"] as const)(
    "'%s': all get the same pair and exactly one chain remains, across instances",
    async (rotation) => {
      const store = await make();
      const onRotationGraceHit = vi.fn();
      const instance = () =>
        new AuthCredential({
          store,
          accessTtl: 60_000,
          refresh: { ...refreshConfig, rotation, onRotationGraceHit },
        });
      const [a, b] = [instance(), instance()];
      const { refreshToken } = await a.issue("alice");

      const results = await Promise.all([a, b, a].map((auth) => auth.refresh(refreshToken!)));

      expect(new Set(results.map((r) => r.refreshToken)).size).toBe(1);
      expect(new Set(results.map((r) => r.accessToken)).size).toBe(1);
      expect(onRotationGraceHit).toHaveBeenCalledTimes(2);
      // The sign-in's own access token and the winner's: the losers revoked theirs.
      expect(await rowsOf(store, "alice")).toEqual({ access: 2, liveRefresh: 1 });
      expect(await b.validate(results[0].accessToken)).not.toBeNull();
    },
  );

  it("hashAtRest: the loser reads the winner's pair with the token it presented", async () => {
    const store = await make();
    const auth = new AuthCredential({
      store,
      accessTtl: 60_000,
      refresh: refreshConfig,
      tokens: { hashAtRest: true },
    });
    const { refreshToken } = await auth.issue("alice");
    const [first, second] = await Promise.all([
      auth.refresh(refreshToken!),
      auth.refresh(refreshToken!),
    ]);
    expect(second.refreshToken).toBe(first.refreshToken);
    expect(await rowsOf(store, "alice")).toEqual({ access: 2, liveRefresh: 1 });
  });

  it("strict window (0): the loser is a reuse and ends the session", async () => {
    const store = await make();
    const auth = new AuthCredential({
      store,
      accessTtl: 60_000,
      refresh: { ...refreshConfig, rotationGraceMs: 0 },
    });
    const { refreshToken } = await auth.issue("alice");
    const results = await Promise.allSettled([
      auth.refresh(refreshToken!),
      auth.refresh(refreshToken!),
    ]);
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused.map((r) => (r.reason as { type: string }).type)).toContain(
      "REFRESH_REUSE_DETECTED",
    );
    expect(await rowsOf(store, "alice")).toEqual({ access: 0, liveRefresh: 0 });
  });

  it("markRotated writes once, and never re-creates a revoked row", async () => {
    const store = await make();
    const state = {
      userId: "alice",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      kind: "refresh" as const,
    };
    const successor = (n: number) => ({
      accessToken: `a${n}`,
      accessExpiresAt: 1,
      refreshToken: `r${n}`,
      refreshExpiresAt: 1,
    });
    const token = await store.persist(state);
    const marks = await Promise.all(
      [1, 2].map((n) =>
        store.markRotated!(token, { ...state, rotatedAt: n, successor: successor(n) }),
      ),
    );
    expect(marks.filter(Boolean)).toHaveLength(1);
    const winner = marks.indexOf(true) + 1;
    expect(await store.retrieve(token)).toMatchObject({
      ...state,
      rotatedAt: winner,
      successor: successor(winner),
    });

    await store.revoke(token);
    expect(await store.markRotated!(token, { ...state, rotatedAt: 3 })).toBe(false);
    expect(await store.retrieve(token)).toBeNull();
    expect(await store.listForUser!("alice")).toEqual([]);
  });

  it("consume is single-use under concurrency", async () => {
    const store = await make();
    const token = await store.persist({
      userId: "alice",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const taken = await Promise.all([store.consume(token), store.consume(token)]);
    expect(taken.filter((s) => s !== null)).toHaveLength(1);
  });
});

describe("a custom store without markRotated", () => {
  it("still rotates, with the grace window for a later re-presentation", async () => {
    const store: CredentialStore = new CredentialStoreMemory();
    store.markRotated = undefined;
    const auth = new AuthCredential({ store, accessTtl: 60_000, refresh: refreshConfig });
    const { refreshToken } = await auth.issue("alice");
    const first = await auth.refresh(refreshToken!);
    expect((await auth.refresh(refreshToken!)).refreshToken).toBe(first.refreshToken);
    expect((await auth.refresh(first.refreshToken!)).refreshToken).not.toBe(first.refreshToken);
  });
});

const secret = "0123456789abcdef0123456789abcdef";
const stateless: Array<[string, () => CredentialStore]> = [
  [
    "JWT + memory denylist",
    () => new CredentialStoreJwt({ secret, denylist: remote(new DenylistStoreMemory()) }),
  ],
  [
    "JWT + Redis denylist",
    () =>
      new CredentialStoreJwt({
        secret,
        denylist: new DenylistStoreRedis({ redis: remote(new MockRedis()) }),
      }),
  ],
  [
    "encapsulated + memory denylist",
    () => new CredentialStoreEncapsulated({ secret, denylist: remote(new DenylistStoreMemory()) }),
  ],
];

describe.each(stateless)("stateless single-use refresh — %s", (_name, make) => {
  it.each(["sliding", "always"] as const)(
    "'%s': of two refreshes at the same moment one is refused, in one process and across two",
    async (rotation) => {
      const store = make();
      const instance = () =>
        new AuthCredential({ store, accessTtl: 60_000, refresh: { ...refreshConfig, rotation } });
      const [a, b] = [instance(), instance()];
      for (const other of [a, b]) {
        const { refreshToken } = await a.issue("alice");
        const results = await Promise.allSettled([
          a.refresh(refreshToken!),
          other.refresh(refreshToken!),
        ]);
        const won = results.filter(
          (r): r is PromiseFulfilledResult<IssueResult & { userId: string }> =>
            r.status === "fulfilled",
        );
        expect(won).toHaveLength(1);
        expect(await b.validate(won[0].value.accessToken)).not.toBeNull();
      }
    },
  );

  it.each(["sliding", "always"] as const)(
    "'%s': a later replay in the same process is a reuse",
    async (rotation) => {
      const auth = new AuthCredential({
        store: make(),
        accessTtl: 60_000,
        refresh: { ...refreshConfig, rotation },
      });
      const { refreshToken } = await auth.issue("alice");
      await auth.refresh(refreshToken!);
      await expect(auth.refresh(refreshToken!)).rejects.toMatchObject({
        type: "REFRESH_REUSE_DETECTED",
      });
    },
  );
});
