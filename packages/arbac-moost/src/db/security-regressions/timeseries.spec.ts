// A time series cannot read a written row back, so the write check is decided
// from the submitted rows alone: what they leave open is refused.
import { TableController } from "@atscript/moost-db";
import { Body, Post } from "@moostjs/event-http";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { ArbacAction, ArbacResource } from "../../arbac.decorator";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import { useArbacDbScope } from "../use-arbac-db-scope";
import { WfReading } from "./fixtures/write-fixtures.as";
import { KINDS, openWorld, type World } from "./write-harness";

const row = (id: number, site: string, extra: object = {}) => ({
  at: 1_700_000_000_000 + id,
  site,
  id,
  value: id,
  ...extra,
});

@TableController(WfReading as never, "readings")
@ArbacResource("readings")
class OwnRouteController extends AsArbacDbController<any> {
  @Post("own")
  @ArbacAction("insert")
  async own(@Body() rows: any[]) {
    const scope = await useArbacDbScope<any>();
    return this.table.insertMany(rows, scope.writeOptions(this.table) as never);
  }
}

describe.each(KINDS)("inserts into a time series (%s)", (kind) => {
  let w: World;
  beforeEach(async () => {
    w = await openWorld(kind);
  });
  afterEach(() => w.close());

  const under = (write: ArbacDbScope, controllers?: unknown[]) =>
    w.boot({ readings: { write } }, controllers);

  it("rows inside the scope are stored", async () => {
    await under({ filter: { site: "mine" } });
    const one = await w.send("POST", "/readings", row(1, "mine"));
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    expect(one.changes).toEqual({ "WfReading#1": "new" });
    const many = await w.send("POST", "/readings", [row(2, "mine"), row(3, "mine")]);
    expect(many.status, JSON.stringify(many.body)).toBe(201);
    expect(many.changes).toEqual({ "WfReading#2": "new", "WfReading#3": "new" });
  });

  it("a row outside refuses the whole call, nothing is stored", async () => {
    await under({ filter: { site: "mine" } });
    for (const body of [row(1, "theirs"), [row(1, "mine"), row(2, "theirs")]]) {
      const res = await w.send("POST", "/readings", body);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.changes).toEqual({});
    }
  });

  it("a check only the database can decide refuses every row", async () => {
    await under({ check: { site: { $regex: "^mi" } } });
    const res = await w.send("POST", "/readings", row(1, "mine"));
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.changes).toEqual({});
  });

  it("an optional field left out counts as empty", async () => {
    await under({ check: { note: "seen" } });
    expect((await w.send("POST", "/readings", row(1, "mine"))).status).toBe(403);
    await under({ check: { note: { $ne: "hidden" } } });
    const res = await w.send("POST", "/readings", row(1, "mine"));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it("a pinned field is written, whatever the row says", async () => {
    await under({ filter: { site: "mine" }, set: { site: "mine" } });
    const res = await w.send("POST", "/readings", row(1, "theirs"));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await w.table(WfReading).findMany({ filter: {}, controls: {} })).toMatchObject([
      { id: 1, site: "mine" },
    ]);
  });

  it("a stored row cannot be changed or removed over HTTP", async () => {
    await w.table(WfReading).insertOne(row(1, "mine"));
    await under({});
    for (const [method, path] of [
      ["PATCH", "/readings"],
      ["PUT", "/readings"],
      ["DELETE", "/readings?site=mine"],
    ]) {
      const res = await w.send(method, path, method === "DELETE" ? undefined : row(1, "mine"));
      expect(res.status, `${method} ${JSON.stringify(res.body)}`).toBe(400);
      expect(res.changes).toEqual({});
    }
  });

  it("writeOptions() in a route of your own keeps the same rule", async () => {
    await under({ filter: { site: "mine" }, check: { site: "mine", note: "seen" } }, [
      OwnRouteController,
    ]);
    const seen = { note: "seen" };
    for (const second of [row(2, "theirs", seen), row(2, "mine")]) {
      const res = await w.send("POST", "/readings/own", [row(1, "mine", seen), second]);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.changes).toEqual({});
    }
    const ok = await w.send("POST", "/readings/own", [row(1, "mine", seen)]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.changes).toEqual({ "WfReading#1": "new" });
  });
});
