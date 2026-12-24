// A write never changes a field its scope does not let the caller write: a PUT
// keeps the stored value of every field `allowedFields` leaves out, whatever
// kind of field it is and whether or not the body carries it.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { ArbacDbScope } from "../as-arbac-db-controller";
import { keptOnReplace } from "../write-fields";
import { WfDoc } from "./fixtures/write-fixtures.as";
import { KINDS, openWorld, VIEW_KINDS, type World } from "./write-harness";

/** A value for every field of a document, none of them the stored one. */
const EVIL = {
  owner: "evil",
  code: "evil",
  level: "evil",
  note: "evil",
  info: { a: "evil", b: "evil" },
  strict: { a: "evil", b: "evil" },
  def: { a: "evil", b: "evil" },
  settings: { theme: "evil", size: 9 },
  labels: ["evil"],
  secret: "evil",
  pin: "evil",
  token: "evil",
  origin: "evil",
  stage: "evil",
};

describe.each(KINDS)("PUT under a whitelist (%s)", (kind) => {
  let w: World;
  beforeEach(async () => {
    w = await openWorld(kind);
  });
  afterEach(() => w.close());

  const under = (write: ArbacDbScope, read: ArbacDbScope = {}) => w.boot({ docs: { read, write } });
  const put = async (body: unknown, path = "/docs") => {
    const res = await w.send("PUT", path, body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.changes;
  };

  it("writes the listed field and nothing else, sent or left out", async () => {
    await under({ allowedFields: ["name"] }, { projection: { secret: 0, version: 0 } });
    expect(await put({ id: 1, name: "X", ...EVIL })).toEqual({ "WfDoc#1": { name: "X" } });
    expect(await put({ id: 1, name: "Y" })).toEqual({ "WfDoc#1": { name: "Y" } });
    // A listed field without a value is reset, or refused when it must have one.
    expect((await w.send("PUT", "/docs", { id: 1 })).status).toBe(400);
  });

  it("in bulk too", async () => {
    await under({ allowedFields: ["name", "owner", "note"] });
    const changes = await put([
      { id: 1, name: "X", ...EVIL, owner: "boss", note: undefined },
      { id: 2, name: "Y", owner: "boss", note: "own" },
    ]);
    expect(changes).toEqual({
      "WfDoc#1": { name: "X", note: null },
      "WfDoc#2": { name: "Y", note: "own" },
    });
  });

  it("an update stamp and the version still move, a stale version is still refused", async () => {
    await under({ allowedFields: ["name"] });
    await w.table(WfDoc).updateOne({ id: 1, updatedAt: 5 });
    const { version } = await w.table(WfDoc).findById(1);
    expect((await w.send("PUT", "/docs", { id: 1, name: "X", version: 0 })).status).toBe(409);
    await put({ id: 1, name: "X", version });
    const row = await w.table(WfDoc).findById(1);
    expect(row.version).toBe(version + 1);
    expect(row.updatedAt).toBeGreaterThan(5);
  });

  it("a partly listed object: the listed part is written, the rest of it stays", async () => {
    await under({ allowedFields: ["name", "info.a", "strict.a"] });
    const evil = { ...EVIL, info: { a: "own", b: "evil" }, strict: { a: "own", b: "evil" } };
    expect(await put({ id: 1, name: "X", ...evil })).toEqual({
      "WfDoc#1": { name: "X", info: { a: "own", b: "B1" }, strict: { a: "own", b: "SB1" } },
    });
  });

  it("a partly listed object left out, or sent as no object, is kept whole", async () => {
    await under({ allowedFields: ["name", "info.a", "strict.a", "def.a"] });
    for (const value of [undefined, null, [], "x"]) {
      const body = { id: 1, name: "d1", info: value, strict: value, def: value };
      expect(await put(body), JSON.stringify(body)).toEqual({});
    }
  });

  it("sent without its listed part, that part is reset — or refused when it must have a value", async () => {
    await under({ allowedFields: ["name", "info.a", "strict.a", "def.a"] });
    // A form sending the row back with `info.a` and `def.a` cleared.
    expect(await put({ id: 1, name: "d1", info: { b: "B1" }, def: {} })).toEqual({
      "WfDoc#1": { info: { b: "B1" }, def: { b: "DB1" } },
    });
    const bad = await w.send("PUT", "/docs", { id: 1, name: "d1", strict: { b: "SB1" } });
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toMatchObject([{ path: "strict.a" }]);
    expect(bad.changes).toEqual({});
    // A PATCH leaves it alone.
    const patch = await w.send("PATCH", "/docs", { id: 1, info: { b: "evil" } });
    expect(patch.changes).toEqual({});
  });

  it("a value stored whole is written whole or not at all", async () => {
    await under({ allowedFields: ["name", "settings.theme"] });
    expect(await put({ id: 1, name: "X", settings: { theme: "light" } })).toEqual({
      "WfDoc#1": { name: "X" },
    });
  });

  it("`set` applies, also to a field outside the whitelist and by a dotted path", async () => {
    await under({
      allowedFields: ["name"],
      set: { level: "pinned", "info.a": "SET", "settings.theme": "SET", origin: "SET" },
    });
    expect(await put({ id: 1, name: "X", ...EVIL })).toEqual({
      "WfDoc#1": { name: "X", level: "pinned", info: { a: "SET", b: "B1" } },
    });
  });

  it("a pinned part of an object left out is written, its listed parts stay", async () => {
    await under({
      allowedFields: ["name", "info.a", "strict.a", "def"],
      set: { "info.b": "SET", "strict.b": "SET", "def.b": "SET" },
    });
    const kept = { info: { a: "A1", b: "SET" }, strict: { a: "SA1", b: "SET" } };
    // (`def` is listed whole, so leaving it out resets it)
    expect(await put({ id: 1, name: "X" })).toEqual({
      "WfDoc#1": { name: "X", ...kept, def: { b: "SET" } },
    });
    expect(await put({ id: 1, name: "X", info: null, def: { a: "own" } })).toEqual({
      "WfDoc#1": { def: { a: "own", b: "SET" } },
    });
    // Sent, the object is replaced: its listed part is written, or reset.
    expect(await put({ id: 2, name: "d2", info: { a: "own" }, def: { a: "DA2" } })).toEqual({
      "WfDoc#2": {
        info: { a: "own", b: "SET" },
        strict: { a: "SA2", b: "SET" },
        def: { a: "DA2", b: "SET" },
      },
    });
    expect(await put({ id: 2, name: "d2", info: { b: "B2" }, def: { a: "DA2" } })).toEqual({
      "WfDoc#2": { info: { b: "SET" } },
    });
  });

  it("the same in bulk, by row — refused where one row keeps the part another resets", async () => {
    await under({ allowedFields: ["name", "info.a"], set: { "info.b": "SET" } });
    const changes = await put([
      { id: 1, name: "X" },
      { id: 2, name: "Y", info: { a: "own" } },
    ]);
    expect(changes).toEqual({
      "WfDoc#1": { name: "X", info: { a: "A1", b: "SET" } },
      "WfDoc#2": { name: "Y", info: { a: "own", b: "SET" } },
    });
    const mixed = [
      { id: 1, name: "Z" },
      { id: 2, name: "Z", info: {} },
    ];
    const res = await w.send("PUT", "/docs", mixed);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "ARBAC_MIXED_REPLACE", params: { field: "info.a" } });
    expect(res.changes).toEqual({});
    expect(await put(mixed[0])).toEqual({ "WfDoc#1": { name: "Z" } });
    expect(await put([mixed[1]])).toEqual({ "WfDoc#2": { name: "Z", info: { b: "SET" } } });
  });

  it("an inner object listed by all of its parts stays like one listed by its name", async () => {
    const address = { city: "C1", zip: "Z1" };
    for (const listed of [["place.address"], ["place.address.city", "place.address.zip"]]) {
      await under({ allowedFields: ["name", ...listed], set: { "place.tenant": "SET" } });
      await w.table(WfDoc).updateOne({ id: 1, place: { tenant: "old", address } });
      expect(await put({ id: 1, name: listed.join() })).toEqual({
        "WfDoc#1": { name: listed.join(), place: { tenant: "SET", address } },
      });
      // Sent without it, the object loses it.
      expect(await put({ id: 1, name: listed.join(), place: {} })).toEqual({
        "WfDoc#1": { place: { tenant: "SET" } },
      });
    }
  });

  it("a `set` key the write skips, of a create-only object, makes no mix of rows", async () => {
    await under({ allowedFields: ["name", "made.y"], set: { "made.x": "SET" } });
    const rows = [
      { id: 1, name: "X" },
      { id: 2, name: "Y", made: { x: "q" } },
    ];
    expect(await put(rows)).toEqual({ "WfDoc#1": { name: "X" }, "WfDoc#2": { name: "Y" } });
  });

  it("the row check sees the kept values", async () => {
    await under({ allowedFields: ["name"], filter: { level: "gold", "info.b": "B1" } });
    expect(await put({ id: 1, name: "X" })).toEqual({ "WfDoc#1": { name: "X" } });
    const other = await w.send("PUT", "/docs", { id: 2, name: "X" });
    expect(other.status).toBe(404);
    expect(other.changes).toEqual({});
    await under({ allowedFields: ["name"], filter: { id: 1 }, check: { level: "silver" } });
    const failed = await w.send("PUT", "/docs", { id: 1, name: "Z", level: "silver" });
    expect(failed.status).toBe(403);
    expect(failed.changes).toEqual({});
  });

  it("names fields only to keep, never the row itself", () => {
    const { flatMap } = w.table(WfDoc);
    expect([...flatMap.keys()]).toContain("");
    const kept = keptOnReplace([{ allowedFields: ["name", "info.a"] }], flatMap)!;
    expect(kept).toEqual(expect.arrayContaining(["owner", "info.b", "settings"]));
    expect(kept.filter((path) => path === "" || path.startsWith("name"))).toEqual([]);
  });

  it("a missing row is not created", async () => {
    await under({ allowedFields: ["name"] });
    const res = await w.send("PUT", "/docs", { id: 77, name: "X" });
    expect(res.body).toEqual({ matchedCount: 0, modifiedCount: 0 });
    expect(res.changes).toEqual({});
  });

  it("a form sending the row back as read, fields it may not write included", async () => {
    await under({ allowedFields: ["name", "info.a"] }, { projection: { secret: 0 } });
    const row = (await w.send("GET", "/docs/one/1")).body;
    expect(await put({ ...row, name: "X" })).toEqual({ "WfDoc#1": { name: "X" } });
  });

  it("without a whitelist a PUT replaces the row", async () => {
    await under({});
    expect(await put({ id: 1, name: "X", owner: "me" })).toEqual({
      "WfDoc#1": {
        name: "X",
        owner: "me",
        code: null,
        level: "std",
        note: null,
        info: null,
        strict: null,
        def: { a: "da", b: "db" },
        settings: null,
        labels: null,
        secret: null,
        pin: null,
        token: null,
        stage: null,
      },
    });
  });

  it("a PATCH writes the listed fields", async () => {
    await under({ allowedFields: ["name"] });
    const res = await w.send("PATCH", "/docs", { id: 1, name: "X", ...EVIL });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.changes).toEqual({ "WfDoc#1": { name: "X" } });
  });
});

describe.each(VIEW_KINDS)("PUT under a whitelist through a writable view (%s)", (kind) => {
  it("keeps what the view's scope does not list", async () => {
    const w = await openWorld(kind);
    try {
      await w.boot({ "doc-rows": { write: { allowedFields: ["name", "info.a"] } } });
      const res = await w.send("PUT", "/doc-rows", { id: 1, name: "X", ...EVIL, extra: "evil" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.changes).toEqual({ "WfDoc#1": { name: "X", info: { a: "evil", b: "B1" } } });
      const bulk = await w.send("PUT", "/doc-rows", [
        { id: 1, name: "Y", info: { a: "own" } },
        { id: 2, name: "Z" },
      ]);
      expect(bulk.status, JSON.stringify(bulk.body)).toBe(200);
      expect(bulk.changes).toEqual({
        "WfDoc#1": { name: "Y", info: { a: "own", b: "B1" } },
        "WfDoc#2": { name: "Z" },
      });
    } finally {
      w.close();
    }
  });
});
