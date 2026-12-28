import { AtscriptDbTable } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AuthCredential } from "../../credential/auth-credential";
import type { CredentialState } from "../../credential/types";
import { type AuthCredentialTable, CredentialStoreAtscriptDb } from "../index";
import { prepareFixtures } from "./test-utils";

// Late-binds the compiled fixture class — populated in beforeAll once
// `prepareFixtures()` has written `auth-credential.as.js` to disk.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let AoothAuthCredential: any;

// Typed credential payload — the flat root fields a consumer adds when they
// `extends AoothAuthCredential`. Mirrors the fixture model's payload columns:
// a scalar (`scope`) and a structured `@db.json` column (`grants`). Optional,
// since a normal token carries none. Replaces the dropped free-form `claims`.
interface DemoClaims {
  scope?: string;
  grants?: { roles?: string[]; tenantId?: string };
}

function makeState(
  userId: string,
  overrides?: Partial<CredentialState & DemoClaims>,
): CredentialState & DemoClaims {
  return {
    userId,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    kind: "refresh",
    ...overrides,
  };
}

// Intent: the shipped `AoothAuthCredential` .as model + the runtime
// `CredentialStoreAtscriptDb` adapter must work together against a real
// `@atscript/db` table. The mock-table spec covers adapter logic; this
// spec proves the .as schema compiles, the JSON columns round-trip
// through SQLite, and the wiring seam (`table as unknown as
// AuthCredentialTable<…>`) holds up — none of which the mock can
// validate.
describe("CredentialStoreAtscriptDb — integration against real SQLite", () => {
  let driver: BetterSqlite3Driver;
  let adapter: SqliteAdapter;
  let table: AtscriptDbTable;
  let store: CredentialStoreAtscriptDb<DemoClaims>;

  beforeAll(async () => {
    await prepareFixtures();
    const fixtures = await import("./fixtures/auth-credential.as");
    AoothAuthCredential = fixtures.AoothAuthCredential;
  });

  beforeEach(async () => {
    driver = new BetterSqlite3Driver(":memory:");
    adapter = new SqliteAdapter(driver);
    table = new AtscriptDbTable(AoothAuthCredential, adapter);
    await table.ensureTable();
    await table.syncIndexes();
    // Same wiring-seam cast pattern as e2e-demo's `wf-store.ts` and
    // user's spec: AtscriptDbTable returns Record<string, unknown> from
    // structural reads; the adapter's typed surface needs an explicit
    // cast at the boundary.
    // `metadataField` maps the envelope's `metadata` through the fixture's
    // consumer-declared `@db.json metadata` column (the shipped model has no
    // metadata column anymore). Real apps resolve the name at boot via
    // `getAoothCredentialMetadataSpec` (`@aooth/arbac-moost/atscript`).
    store = new CredentialStoreAtscriptDb<DemoClaims>({
      table: table as unknown as AuthCredentialTable<DemoClaims>,
      metadataField: "metadata",
    });
  });

  afterEach(() => {
    driver.close();
  });

  // WHY: a JSON body can hold `{ "$ne": "" }` where a token is expected. In a filter it is a
  // condition: `validate()` answered with the session of somebody else.
  it.each([{ $ne: "zz" }, { $regex: "." }, ["alice"], undefined] as unknown as string[])(
    "a key that is no text finds no credential: %j",
    async (key) => {
      const state = makeState("alice");
      const token = await store.persist(state);
      expect(await store.retrieve(key)).toBeNull();
      expect(await store.consume(key)).toBeNull();
      expect(await store.listForUser(key)).toEqual([]);
      expect(await store.revokeAllForUser(key)).toBe(0);
      expect(await store.markRotated(key, { ...state, rotatedAt: 1 })).toBe(false);
      await store.update(key, { ...state, userId: "eve" });
      await store.touch(key, 5, state);
      await store.revoke(key);
      const kept = await store.retrieve(token);
      expect(kept).toMatchObject({ userId: "alice", kind: "refresh" });
      expect(kept?.rotatedAt ?? kept?.lastSeenAt).toBeUndefined();
      await expect(new AuthCredential({ store }).validate(key)).resolves.toBeNull();
    },
  );

  it("persist + retrieve round-trips userId/kind/expiresAt through SQLite", async () => {
    const token = await store.persist(makeState("alice"));
    expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const got = await store.retrieve(token);
    expect(got?.userId).toBe("alice");
    expect(got?.kind).toBe("refresh");
  });

  // The load-bearing assertion. A consumer's typed payload fields persist as
  // REAL columns — a scalar (`scope`) and a `@db.json` structured column
  // (`grants`) — alongside the `@db.json` `metadata`. If `@db.json` is ever
  // dropped from a structured column, this fails at table.ensureTable() OR
  // returns junk on retrieve.
  it("typed payload columns + metadata round-trip through SQLite", async () => {
    const metadata = {
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      fingerprint: "fp-abc-123",
      label: "MacBook Pro",
    };
    const token = await store.persist(
      makeState("alice", { scope: "read:tasks write:tasks", metadata }),
    );
    const got = await store.retrieve(token);
    expect(got?.scope).toBe("read:tasks write:tasks");
    expect(got?.metadata).toEqual(metadata);
  });

  // STRUCTURED typed payload round-trip — a payload field can be a structured
  // object (e.g. the `grants` column), not just a scalar, and the `@db.json`
  // column must load it back IDENTICALLY (not flatten/null it). This is the
  // typed-field replacement for the old free-form nested-claims test.
  it("@db.json round-trips a STRUCTURED typed payload column through SQLite", async () => {
    const grants = { roles: ["doc-reader"], tenantId: "t1" };
    const token = await store.persist(makeState("alice", { grants }));
    const got = await store.retrieve(token);
    expect(got?.grants).toEqual(grants);
    expect(got?.grants?.roles).toEqual(["doc-reader"]);
    expect(got?.grants?.tenantId).toBe("t1");
  });

  it("an unset optional column reads back as absent, never as null", async () => {
    // WHY: SQL engines read an unset column back as `null`; the envelope's
    // `field?` contract (and the memory store) leaves the key out. (Typed
    // payload columns are the consumer's own shape and pass through as read.)
    const token = await store.persist(makeState("alice"));
    const got = (await store.retrieve(token)) as unknown as Record<string, unknown>;
    for (const field of [
      "metadata",
      "parentCredentialId",
      "rotatedAt",
      "successor",
      "sessionId",
      "lastSeenAt",
    ]) {
      expect(got).not.toHaveProperty(field);
    }
  });

  it("refresh reuse on a legacy row with a NULL sessionId revokes every session of the user", async () => {
    // WHY: `revokeSession(userId, null)` matches nothing — the theft response
    // must fall back to the user-wide revoke.
    const auth = new AuthCredential<DemoClaims>({
      store,
      accessTtl: 60_000,
      refresh: { ttl: 600_000, rotation: "always", rotationGraceMs: 1000 },
    });
    const sibling = await auth.issue("alice");
    const other = await auth.issue("bob");
    // A rotated refresh row written before session ids existed.
    const now = Date.now();
    await table.insertOne({
      token: "legacy-rt",
      userId: "alice",
      issuedAt: now - 10_000,
      expiresAt: now + 600_000,
      kind: "refresh",
      rotatedAt: now - 5_000,
    });
    await expect(auth.refresh("legacy-rt")).rejects.toMatchObject({
      type: "REFRESH_REUSE_DETECTED",
    });
    expect(await auth.validate(sibling.accessToken)).toBeNull();
    expect(await auth.validate(other.accessToken)).not.toBeNull();
  });

  const connectorToken = {
    kind: "mcp-session",
    refresh: { ttl: 600_000 },
    metadata: {
      authzClientId: "c1",
      authzClientName: "Test Connector",
      authzClientHost: "connector.example",
      scope: "read",
    },
  };

  it("keeps the scope and the client of an OAuth grant, over a refresh too", async () => {
    // The fixture's own `scope` column is unset (`null`): it must not hide the grant's.
    const auth = new AuthCredential<DemoClaims>({ store, accessTtl: 60_000 });
    const issued = await auth.issue("alice", connectorToken);
    expect((await auth.validate(issued.accessToken))?.scope).toBe("read");
    const next = await auth.refresh(issued.refreshToken!);
    expect((await auth.validate(next.accessToken))?.scope).toBe("read");
    const [session] = await auth.listSessions("alice", { kind: "*" });
    expect(session.metadata).toMatchObject(connectorToken.metadata);
  });

  it("goes on without what the metadata column has no field for, and warns once", async () => {
    const { OwnMetadataCredential } = await import("./fixtures/own-metadata-credential.as");
    const own = new AtscriptDbTable(OwnMetadataCredential as never, adapter);
    await own.ensureTable();
    const warnings: string[] = [];
    const auth = new AuthCredential({
      store: new CredentialStoreAtscriptDb({
        table: own as unknown as AuthCredentialTable,
        metadataField: "metadata",
        onWarning: (message) => warnings.push(message),
      }),
      accessTtl: 60_000,
    });
    const issued = await auth.issue("alice", connectorToken);
    const next = await auth.refresh(issued.refreshToken!);
    const context = await auth.validate(next.accessToken);
    expect(context).toMatchObject({ userId: "alice", kind: "mcp-session" });
    expect(context).not.toHaveProperty("scope");
    const [session] = await auth.listSessions("alice", { kind: "*" });
    expect(session.metadata).toMatchObject({ authzClientId: "c1" });
    expect(session.metadata).not.toHaveProperty("authzClientName");
    expect(warnings).toEqual([
      expect.stringContaining('has no field "scope", "authzClientName", "authzClientHost"'),
    ]);
  });

  it("listForUser returns the persisted rows with tokens attached", async () => {
    const t1 = await store.persist(makeState("alice", { issuedAt: 1 }));
    const t2 = await store.persist(makeState("alice", { issuedAt: 2 }));
    await store.persist(makeState("bob"));
    const list = await store.listForUser("alice");
    expect(list).toHaveLength(2);
    expect(list.map((e) => e.token).toSorted()).toEqual([t1, t2].toSorted());
    for (const e of list) expect(e.userId).toBe("alice");
  });

  it("update replaces without a read, and never re-creates a revoked row", async () => {
    // WHY: since 0.2.49 `update` relies on atscript-db's `replaceOne` being an
    // UPDATE that never inserts (no pre-read) — proven here on the real
    // SQLite adapter: a live row is replaced, a revoked one stays gone.
    const findOne = vi.spyOn(table, "findOne");
    const live = await store.persist(makeState("alice"));
    const revoked = await store.persist(makeState("alice"));
    await store.revoke(revoked);
    findOne.mockClear();
    expect(await store.update(live, makeState("alice", { rotatedAt: 7 }))).toBe(live);
    expect(await store.update(revoked, makeState("alice", { rotatedAt: 7 }))).toBe(revoked);
    expect(findOne).not.toHaveBeenCalled();
    expect((await store.retrieve(live))?.rotatedAt).toBe(7);
    expect(await store.retrieve(revoked)).toBeNull();
    expect((await store.listForUser("alice")).map((e) => e.token)).toEqual([live]);
  });

  it("revoke deletes the row by its PK and retrieve returns null after", async () => {
    const token = await store.persist(makeState("alice"));
    await store.revoke(token);
    expect(await store.retrieve(token)).toBeNull();
  });

  it("revokeAllForUser deletes every row for the user and leaves others intact", async () => {
    await store.persist(makeState("alice"));
    await store.persist(makeState("alice"));
    const bobToken = await store.persist(makeState("bob"));
    const count = await store.revokeAllForUser("alice");
    expect(count).toBe(2);
    expect(await store.listForUser("alice")).toEqual([]);
    expect((await store.listForUser("bob")).map((e) => e.token)).toEqual([bobToken]);
  });

  it("retrieve evicts a row whose expiresAt is past (lazy GC contract)", async () => {
    // Mirrors the mock-table contract test — exercising it against real
    // SQLite proves the delete-on-read path actually fires the DELETE.
    const token = await store.persist(makeState("alice", { expiresAt: Date.now() + 50 }));
    await new Promise((r) => setTimeout(r, 80));
    expect(await store.retrieve(token)).toBeNull();
    // Probe the table directly — the row must be gone, not just hidden.
    const raw = await table.findOne({ filter: { token } });
    expect(raw).toBeNull();
  });

  // WHY: rows of people who never come back stayed for ever, with address and browser.
  describe("expired rows nobody came back for", () => {
    const HOUR = 60 * 60_000;
    const NOW = Date.UTC(2026, 0, 10);
    const clock = { now: () => NOW };
    const at = (expiresAt: number, more?: Partial<CredentialState>) =>
      makeState("alice", { issuedAt: NOW - 90 * 24 * HOUR, expiresAt, ...more });
    const open = (opts?: {
      deleteExpiredAfterMs?: number | false;
      clock?: { now: () => number };
    }) =>
      new CredentialStoreAtscriptDb<DemoClaims>({
        table: table as unknown as AuthCredentialTable<DemoClaims>,
        metadataField: false,
        clock,
        ...opts,
      });
    const tokens = async () =>
      ((await table.findMany({ controls: { $sort: { token: 1 } } })) as { token: string }[]).map(
        (row) => row.token,
      );
    const fill = async () => {
      const quiet = open({ deleteExpiredAfterMs: false });
      await quiet.persistAs("1 long ago", at(NOW - 30 * 24 * HOUR));
      await quiet.persistAs("2 a day ago", at(NOW - 24 * HOUR));
      await quiet.persistAs("3 less than a day ago", at(NOW - 24 * HOUR + 1));
      await quiet.persistAs("4 used, not ended", at(NOW + 1, { rotatedAt: NOW - 80 * 24 * HOUR }));
      await quiet.persistAs("5 live", at(NOW + HOUR, { lastSeenAt: NOW - 80 * 24 * HOUR }));
    };
    const LEFT = ["3 less than a day ago", "4 used, not ended", "5 live"];

    it("go 24 hours after their end, with the first new row and every hundredth", async () => {
      await fill();
      const opened = open();
      await opened.persistAs("new 1", at(NOW + HOUR));
      expect(await tokens()).toEqual([...LEFT, "new 1"]);

      await open({ deleteExpiredAfterMs: false }).persistAs("0 old", at(NOW - 48 * HOUR));
      for (let i = 2; i <= 100; i++) await opened.persistAs(`new ${i}`, at(NOW + HOUR));
      expect(await tokens()).toContain("0 old");
      await opened.persist(at(NOW + HOUR));
      expect(await tokens()).not.toContain("0 old");
      expect(await tokens()).toHaveLength(LEFT.length + 101);
    });

    it("another time, and none at all", async () => {
      await fill();
      await open({ deleteExpiredAfterMs: false }).persistAs("new 1", at(NOW + HOUR));
      expect(await tokens()).toHaveLength(6);
      await open({ deleteExpiredAfterMs: 7 * 24 * HOUR }).persistAs("new 2", at(NOW + HOUR));
      expect(await tokens()).toEqual(["2 a day ago", ...LEFT, "new 1", "new 2"]);
      await open({ deleteExpiredAfterMs: 0 }).persistAs("new 3", at(NOW + HOUR));
      expect(await tokens()).toEqual([...LEFT.slice(1), "new 1", "new 2", "new 3"]);
    });

    it("500 at most at a time", async () => {
      const quiet = open({ deleteExpiredAfterMs: false });
      for (let i = 0; i < 520; i++) await quiet.persist(at(NOW - 48 * HOUR));
      await open().persist(at(NOW + HOUR));
      expect(await table.count()).toBe(21);
    });

    // WHY: PostgreSQL aborts the whole transaction when the delete is refused, and the sign-in in it.
    it("waits while the app has a transaction open", async () => {
      await fill();
      const opened = open();
      const deleteMany = vi.spyOn(table, "deleteMany");
      await adapter.withTransaction(() => opened.persistAs("new 1", at(NOW + HOUR)));
      expect(deleteMany).not.toHaveBeenCalled();
      await opened.persistAs("new 2", at(NOW + HOUR));
      expect(await tokens()).toEqual([...LEFT, "new 1", "new 2"]);
    });

    it("a table written by hand that ignores the filter loses no live row", async () => {
      await fill();
      const findMany = table.findMany.bind(table);
      vi.spyOn(table, "findMany").mockImplementationOnce(
        async () => (await findMany({ controls: {} })) as never,
      );
      vi.spyOn(table, "deleteMany").mockImplementationOnce(async (filter) => {
        const { $in } = (filter as unknown as { token: { $in: string[] } }).token;
        for (const token of $in) await table.deleteOne(token);
        return { deletedCount: $in.length };
      });
      await open().persistAs("new 1", at(NOW + HOUR));
      expect(await tokens()).toEqual([...LEFT, "new 1"]);
    });

    it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("refuses %s as the time", (ms) => {
      expect(() => open({ deleteExpiredAfterMs: ms })).toThrow(
        expect.objectContaining({ type: "INVALID_CONFIG" }) as Error,
      );
    });

    it("a row that gets a later end meanwhile stays, and a delete that fails stops no sign-in", async () => {
      await fill();
      const findMany = table.findMany.bind(table);
      const found = vi.spyOn(table, "findMany").mockImplementationOnce(async (query) => {
        const rows = await findMany(query as never);
        await table.updateOne({ token: "1 long ago", expiresAt: NOW + HOUR });
        return rows;
      });
      await open().persistAs("new 1", at(NOW + HOUR));
      expect(found).toHaveBeenCalled();
      expect(await tokens()).toEqual(["1 long ago", ...LEFT, "new 1"]);

      await table.updateOne({ token: "1 long ago", expiresAt: NOW - 48 * HOUR });
      vi.spyOn(table, "deleteMany").mockRejectedValueOnce(new Error("refused"));
      await open().persistAs("new 2", at(NOW + HOUR));
      expect(await tokens()).toEqual(["1 long ago", ...LEFT, "new 1", "new 2"]);
    });

    it("a session that is refreshed goes on until its end, while its old tokens go", async () => {
      let now = NOW;
      const shared = { clock: { now: () => now }, deleteExpiredAfterMs: 0 };
      const auth = new AuthCredential<DemoClaims>({
        store: new CredentialStoreAtscriptDb<DemoClaims>({
          table: table as unknown as AuthCredentialTable<DemoClaims>,
          metadataField: false,
          ...shared,
        }),
        clock: shared.clock,
        accessTtl: HOUR,
        refresh: { ttl: 30 * 24 * HOUR, rotation: "always" },
      });
      let pair = await auth.issue("alice");
      const bob = await auth.issue("bob");
      for (let day = 1; day <= 29; day++) {
        now += 24 * HOUR;
        pair = await auth.refresh(pair.refreshToken!);
        await open(shared).persist(makeState("carol", { issuedAt: now, expiresAt: now + HOUR }));
        expect((await auth.validate(pair.accessToken))?.userId).toBe("alice");
      }
      expect(await auth.listSessions("alice")).toHaveLength(1);
      expect(await auth.validate(bob.accessToken)).toBeNull();
      const rows = (await table.findMany({ controls: {} })) as { userId: string; kind: string }[];
      expect(rows.filter((row) => row.userId === "bob" && row.kind === "access")).toEqual([]);
      expect(rows.filter((row) => row.userId === "alice" && row.kind === "access")).toHaveLength(1);
    });
  });
});
