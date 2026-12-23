// A field a scope excludes goes whole — the elements of an array and the
// undeclared keys of an object too — and a join key it hides is never brought
// along. At the top level and in `$with`, on SQLite and memory.
import { DbSpace } from "@atscript/db";
import { clearDbSpaces, provideDbSpace, TableController } from "@atscript/moost-db";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { loadMemoryAdapter, readerRole } from "../../__testing__/http";
import { ArbacResource } from "../../arbac.decorator";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import { SsBox, SsLog, SsShelf } from "./fixtures/scope-shapes.as";
import { boot, createSpace, type Harness, send } from "./relations-harness";

const TYPES = [SsShelf, SsBox, SsLog] as const;

async function createMemorySpace(): Promise<Pick<Harness, "table" | "close">> {
  const MemoryAdapter = await loadMemoryAdapter();
  const space = new DbSpace(() => new MemoryAdapter());
  for (const t of TYPES) await space.getTable(t as never).ensureTable();
  provideDbSpace(space);
  return { table: (t) => space.getTable(t as never), close: clearDbSpaces };
}

function controllers() {
  @TableController(SsShelf, "shelves")
  @ArbacResource("shelves")
  class ShelvesController extends AsArbacDbController<typeof SsShelf> {}

  @TableController(SsBox, "boxes")
  @ArbacResource("boxes")
  class BoxesController extends AsArbacDbController<typeof SsBox> {}

  @TableController(SsLog, "logs")
  @ArbacResource("logs")
  class LogsController extends AsArbacDbController<typeof SsLog> {}

  return [ShelvesController, BoxesController, LogsController];
}

describe.each([
  ["sqlite", () => createSpace(TYPES)],
  ["memory", createMemorySpace],
])("what a scope projection hides stays hidden (%s)", (_adapter, create) => {
  let h: Pick<Harness, "table" | "close">;
  let classes: ReturnType<typeof controllers>;
  beforeAll(async () => {
    h = await create();
    await h.table(SsShelf).insertOne({ id: 1, title: "s" });
    await h.table(SsBox).insertOne({
      id: 1,
      label: "b",
      lines: [{ p: "p", q: "q" }],
      extra: { known: "k", x_free: "f" },
      shelfId: 1,
    });
    await h.table(SsLog).insertOne({ line: "l", items: [{ p: "p", q: "q" }] });
    classes = controllers();
  });
  afterAll(() => h.close());

  /** The body of `path` for a caller with `box` on the boxes and `log` on the logs. */
  async function read(path: string, box?: ArbacDbScope, log?: ArbacDbScope): Promise<any> {
    const role = readerRole<ArbacDbScope>("r", { shelves: undefined, boxes: box, logs: log });
    const { http } = await boot([role], classes, ["r"]);
    const { status, body } = await send(http, "GET", path);
    return status === 200 ? body : { status, message: body.message };
  }
  const boxes = async (scope: ArbacDbScope, sub = "") =>
    (await read(`/shelves/one/1?$with=boxes${sub}`, scope)).boxes;

  it("an excluded array or open object: no element, no undeclared key", async () => {
    const scope = { projection: { lines: 0, extra: 0 } } as const;
    const box = { id: 1, label: "b", shelfId: 1 };
    expect(await boxes(scope)).toEqual([box]);
    expect((await read("/boxes/query", scope))[0]).toEqual(box);
    expect(await boxes(scope, "($select=-label)")).toEqual([{ id: 1, shelfId: 1 }]);
    expect(await read("/logs/query", undefined, { projection: { items: 0 } })).toEqual([
      { line: "l" },
    ]);
  });

  it("a hidden join key is not brought along by a $select, the scope's or the client's", async () => {
    for (const [projection, sub, row] of [
      [{ label: 1 }, "", { label: "b" }],
      [{ label: 1 }, "($select=label)", { label: "b" }],
      [{ shelfId: 0 }, "($select=label)", { label: "b" }],
      // a requested identifier survives a projection that does not list it
      [{ label: 1 }, "($select=id,label)", { id: 1, label: "b" }],
      [{ label: 1, shelfId: 1 }, "", { label: "b", shelfId: 1 }],
    ] as const)
      expect(await boxes({ projection }, sub), sub).toEqual([row]);
  });

  it("without identifiers a $select that leaves nothing visible is a 400", async () => {
    const scope = { projection: { line: 1 } } as const;
    expect(await read("/logs/query?$select=-line", undefined, scope)).toMatchObject({
      status: 400,
    });
    expect(await read("/logs/query", undefined, scope)).toEqual([{ line: "l" }]);
  });
});
