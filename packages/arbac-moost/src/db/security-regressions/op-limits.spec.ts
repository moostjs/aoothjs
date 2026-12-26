// `$inc` on a field with a limit is refused or not, depending on the stored
// number. So a caller whose grants to READ hide the field may not use it: the
// grant to write shows every field, unless it has a projection of its own.
import { allowTableAction, allowTableOps, allowTableRead, defineRole } from "@aooth/arbac";
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { clearDbSpaces, provideDbSpace, TableController } from "@atscript/moost-db";
import { getMoostInfact } from "moost";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { ArbacResource } from "../../arbac.decorator";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import { OaDoc, OaLine } from "./fixtures/op-limits.as";
import { boot, send } from "./relations-harness";

@TableController(OaDoc, "docs")
@ArbacResource("docs")
class DocsController extends AsArbacDbController<typeof OaDoc> {}

@TableController(OaLine, "lines")
@ArbacResource("lines")
class LinesController extends AsArbacDbController<typeof OaLine> {}

let driver: BetterSqlite3Driver;
let table: any;

beforeEach(async () => {
  clearDbSpaces();
  driver = new BetterSqlite3Driver(":memory:");
  const space = new DbSpace(() => new SqliteAdapter(driver));
  table = space.getTable(OaDoc);
  await table.ensureTable();
  await space.getTable(OaLine).ensureTable();
  await table.insertOne({ id: 1, margin: 60, lines: [{ id: 5, qty: 60 }] });
  provideDbSpace(space);
});
afterEach(() => {
  clearDbSpaces();
  driver.close();
});

/** Boots the role: `docs` / `lines` = the scope of its reads, `false` = no grant to read. */
async function as(docs: ArbacDbScope | false, lines: ArbacDbScope | false = {}, op = "read") {
  getMoostInfact()._cleanup();
  let role = defineRole<object, ArbacDbScope>()
    .id("r")
    .use(allowTableOps("docs", ["update"], { scope: () => ({ nestedWrites: ["lines"] }) }));
  if (docs) {
    role = role.use(
      op === "read"
        ? allowTableRead("docs", { scope: () => docs })
        : allowTableAction("docs", op, { scope: () => docs }),
    );
  }
  if (lines) role = role.use(allowTableRead("lines", { scope: () => lines }));
  const { http } = await boot([role.build()], [DocsController, LinesController] as never, ["r"]);
  return (body: unknown) => send(http, "PATCH", "/docs", body);
}

const blind = (field: string) => ({
  status: 400,
  body: { errors: [{ path: field, code: "FIELD_OP_UNREADABLE" }] },
});
const both = [1, 90];

describe("$inc on a field with a limit, under the grants to read", () => {
  it("hidden from every read: the same 400 inside and past the limit", async () => {
    for (const docs of [{ projection: { margin: 0 } }, false] as const) {
      const patch = await as(docs);
      for (const by of both) {
        expect(await patch({ id: 1, margin: { $inc: by } })).toMatchObject(blind("margin"));
      }
      expect((await patch({ id: 1, margin: 60 })).status).toBe(200);
    }
    expect((await table.findById(1)).margin).toBe(60);
  });

  it("shown by one way to read: the limit answers", async () => {
    for (const op of ["read", "query"]) {
      const patch = await as({}, {}, op);
      expect((await patch({ id: 1, margin: { $inc: 1 } })).status).toBe(200);
      expect(await patch({ id: 1, margin: { $inc: 90 } })).toMatchObject({
        status: 400,
        body: { errors: [{ path: "margin", code: "FIELD_OP_MAX", params: { max: 100 } }] },
      });
    }
  });

  it("a field of a related row, by the grant on its table", async () => {
    const body = (by: number) => ({ id: 1, lines: { $update: [{ id: 5, qty: { $inc: by } }] } });
    for (const lines of [{ projection: { qty: 0 } }, false] as const) {
      const patch = await as({}, lines);
      for (const by of both) expect(await patch(body(by))).toMatchObject(blind("lines.qty"));
    }
    const patch = await as({});
    expect((await patch(body(1))).status).toBe(200);
    expect(await patch(body(90))).toMatchObject({
      status: 400,
      body: { errors: [{ code: "FIELD_OP_MAX" }] },
    });
  });
});
