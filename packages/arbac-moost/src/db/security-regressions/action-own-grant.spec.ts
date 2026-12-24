// Every row action is judged by its OWN grant: its rule and the reason it gives
// see the fields that grant shows — not what another action or a read shows —
// and never run on a row that grant's filter leaves out.
import { allowTableAction, allowTableRead, defineRole } from "@aooth/arbac";
import { DbAction, DbActionID, DbActionRow, TableController } from "@atscript/moost-db";
import type { MoostHttp } from "@moostjs/event-http";
import { Post } from "@moostjs/event-http";
import { getMoostInfact } from "moost";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { ArbacResource } from "../../arbac.decorator";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import { WfDoc } from "./fixtures/write-fixtures.as";
import { boot, send } from "./relations-harness";
import { KINDS, openWorld, type World } from "./write-harness";

/** The rows each rule was run on. */
let judged: Record<string, Array<Record<string, unknown>>>;

const rule = (name: string) => ({
  label: name,
  requiredFields: ["secret", "info", "level"],
  disabled: (rows: Array<{ secret?: string }>) => {
    (judged[name] ??= []).push(...rows);
    return rows.map((row) => (row.secret ? `secret is ${row.secret}` : false));
  },
});

@TableController(WfDoc as never, "docs")
@ArbacResource("docs")
class Docs extends AsArbacDbController<any> {
  @Post("actions/close")
  @DbAction("close", rule("close") as never)
  close(@DbActionID() id: unknown, @DbActionRow() row: unknown) {
    return { id, row };
  }

  @Post("actions/open")
  @DbAction("open", rule("open") as never)
  open(@DbActionID() id: unknown) {
    return { id };
  }

  @Post("actions/edit")
  @DbAction("edit", {
    label: "edit",
    requiredFields: ["info.a"],
    disabled: (rows: Array<{ info?: { a?: string } }>) =>
      rows.map((row) => (row.info?.a ? `a is ${row.info.a}` : false)),
  })
  edit(@DbActionID() id: unknown) {
    return { id };
  }
}

const HIDES: ArbacDbScope = { projection: { secret: 0, "info.b": 0 } };
const REASON = "secret is s1";

describe.each(KINDS)("row actions (%s)", (kind) => {
  let w: World;
  let http: MoostHttp;
  beforeEach(async () => {
    judged = {};
    w = await openWorld(kind);
  });
  afterEach(() => w.close());

  const grant = async (actions: Record<string, ArbacDbScope>, read?: ArbacDbScope) => {
    getMoostInfact()._cleanup();
    let role = defineRole<object, ArbacDbScope>().id("r");
    for (const [name, scope] of Object.entries(actions)) {
      role = role.use(allowTableAction("docs", [name], { scope: () => scope }));
    }
    if (read) role = role.use(allowTableRead("docs", { scope: () => read }));
    ({ http } = await boot([role.build()], [Docs] as never, ["r"]));
  };
  const get = async (path: string) => {
    const res = await send(http, "GET", path);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };

  it("/meta/actions/:id: another action's grant shows nothing to this one", async () => {
    await grant({ close: HIDES, open: {} });
    expect(await get("/docs/meta/actions/1")).toEqual({
      actions: ["close"],
      disabledReasons: { open: REASON },
    });
    for (const row of judged.close) {
      expect(row).toMatchObject({ level: "gold", info: { a: "A1" } });
      expect(JSON.stringify(row)).not.toMatch(/\b(s1|B1)\b/);
    }
    expect(judged.open[0]).toMatchObject({ secret: "s1", info: { a: "A1", b: "B1" } });
  });

  it("/meta/actions/:id: nor does a read grant", async () => {
    await grant({ close: HIDES }, {});
    expect(await get("/docs/meta/actions/1")).toEqual({ actions: ["close"] });
    expect(JSON.stringify(judged)).not.toMatch(/\b(s1|B1)\b/);
  });

  it.each(["/docs/query?id=1", "/docs/one/1?", "/docs/pages?id=1"])(
    "%s$actions: each action on the read's fields its own grant shows too",
    async (path) => {
      await grant({ close: HIDES, open: {} }, {});
      for (const select of ["", "&$select=id,secret,info"]) {
        const body = await get(`${path}&$actions=true${select}`);
        const row = Array.isArray(body) ? body[0] : (body.data?.[0] ?? body);
        expect(row).toMatchObject({ $actions: ["close"], $disabledReasons: { open: REASON } });
      }
      expect(JSON.stringify(judged.close)).not.toMatch(/\b(s1|B1)\b/);
      // What the read hides stays hidden, whatever the action's grant shows.
      judged = {};
      await grant({ close: {}, open: {} }, HIDES);
      const body = await get(`${path}&$actions=true`);
      const row = Array.isArray(body) ? body[0] : (body.data?.[0] ?? body);
      expect(row.$actions).toEqual(["close", "open"]);
      expect(JSON.stringify([row, judged])).not.toMatch(/\b(s1|B1)\b/);
    },
  );

  it("a row outside the action's filter: not listed, its rule not run", async () => {
    await grant({ close: { filter: { id: 2 } }, open: {} }, {});
    expect(await get("/docs/meta/actions/1")).toEqual({
      actions: [],
      disabledReasons: { open: REASON },
    });
    expect(judged.close).toBeUndefined();
    const rows = await get("/docs/query?$actions=true&$sort=id");
    expect(rows[0].$disabledReasons).toEqual({ open: REASON });
    expect(rows[1].$disabledReasons).toEqual({ open: "secret is s2", close: "secret is s2" });
    expect(judged.close.map((row) => row.secret)).toEqual(["s2"]);
  });

  it("/meta/actions/:id answers what each action's route does, however the grants' projections combine", async () => {
    // (merged, an exclusion of `info` and an inclusion of `info.a` show neither's part)
    await grant({ close: { projection: { info: 0 } }, edit: { projection: { "info.a": 1 } } });
    const listed = await get("/docs/meta/actions/1");
    expect(listed).toEqual({ actions: [], disabledReasons: { close: REASON, edit: "a is A1" } });
    for (const action of ["close", "edit"]) {
      const res = await send(http, "POST", `/docs/actions/${action}`, { ids: { id: 1 } });
      expect(res.status).toBe(409);
      expect(JSON.stringify(res.body)).toContain(listed.disabledReasons[action]);
    }
  });

  it("a unique key the action's grant hides names no row: on its route, nor in a listing", async () => {
    const act = async (action: string, ids: object) => {
      const res = await send(http, "POST", `/docs/actions/${action}`, { ids });
      return { status: res.status, body: res.body };
    };
    await grant({ close: { projection: { code: 0, secret: 0 } } });
    const stored = await act("close", { code: "c1" });
    expect(stored.status).toBe(400);
    expect(JSON.stringify(stored.body)).not.toContain("code]");
    expect(await act("close", { code: "nope" })).toEqual(stored);
    expect(await act("close", { zz: "c1" })).toEqual(stored);
    expect((await act("close", { id: 1 })).status).toBe(201);
    const asked = await send(http, "GET", "/docs/meta/actions?code=c1");
    expect(asked.status).toBe(400);
    expect(asked.body).toEqual((await send(http, "GET", "/docs/meta/actions?zz=c1")).body);
    // Another action's grant shows it: that action only is listed by it.
    await grant({
      close: { projection: { code: 0, secret: 0 } },
      edit: { projection: { code: 1 } },
    });
    expect(await get("/docs/meta/actions?code=c1")).toEqual({ actions: ["edit"] });
    expect(await get("/docs/meta/actions?code=nope")).toEqual({ actions: [] });
    expect(await get("/docs/meta/actions/1")).toEqual({ actions: ["close", "edit"] });
    expect((await act("close", { code: "c1" })).status).toBe(400);
    expect((await act("edit", { code: "c1" })).status).toBe(201);
  });

  it("the action's own route judges the row by the same fields", async () => {
    await grant({ close: HIDES, open: {} }, {});
    const res = await send(http, "POST", "/docs/actions/close", { ids: { id: 1 } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.row).toMatchObject({ level: "gold", info: { a: "A1" } });
    expect(JSON.stringify([res.body, judged])).not.toMatch(/\b(s1|B1)\b/);
    const open = await send(http, "POST", "/docs/actions/open", { ids: { id: 1 } });
    expect(open.status).toBe(409);
    expect(JSON.stringify(open.body)).toContain(REASON);
    await grant({ close: { filter: { id: 2 } } }, {});
    judged = {};
    const outside = await send(http, "POST", "/docs/actions/close", { ids: { id: 1 } });
    const missing = await send(http, "POST", "/docs/actions/close", { ids: { id: 77 } });
    expect(outside.status).toBe(404);
    expect(outside.body).toEqual(missing.body);
    expect(judged).toEqual({});
  });
});
