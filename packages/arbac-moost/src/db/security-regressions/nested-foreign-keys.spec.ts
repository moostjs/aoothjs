// A nested to-one object of an insert or replace writes the foreign key of the
// row it is nested in: refused where the scope does not let the caller write
// that key, and checked by the key it will set where the scope checks it.
import { TableController } from "@atscript/moost-db";
import { Body, Post } from "@moostjs/event-http";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { ArbacAction, ArbacResource } from "../../arbac.decorator";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import { useArbacDbScope } from "../use-arbac-db-scope";
import { WfBook } from "./fixtures/write-fixtures.as";
import { type Grants, KINDS, openWorld, VIEW_KINDS, type World } from "./write-harness";

const FORGED = { id: 70, name: "forged", role: "admin" };
const OTHER = { id: 3, name: "pwned", role: "pwned" };
const post = (extra: object) => ({ id: 9, title: "t", ...extra });
const put = (extra: object) => ({ id: 1, title: "t", ...extra });
/** The caller reads its own author row only. */
const READS_OWN: Grants = { authors: { read: { filter: { id: 1 } } } };

describe.each(KINDS)("a nested to-one object sets a foreign key (%s)", (kind) => {
  let w: World;
  beforeEach(async () => {
    w = await openWorld(kind);
  });
  afterEach(() => w.close());

  const books = (write: ArbacDbScope, more: Grants = {}) => w.boot({ books: { write }, ...more });
  const refused = async (method: string, body: unknown, code: string, path = "/books") => {
    const res = await w.send(method, path, body);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.code).toBe(code);
    expect(res.changes).toEqual({});
  };
  const passes = async (method: string, body: unknown, changes: object, path = "/books") => {
    const res = await w.send(method, path, body);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(res.changes).toEqual(changes);
  };

  it.each<[string, ArbacDbScope]>([
    ["`set` pins it", { set: { authorId: 1 }, nestedWrites: ["author"] }],
    [
      "`set` pins it, every other rule in place",
      {
        filter: { authorId: 1 },
        set: { authorId: 1 },
        allowedFields: ["title", "authorId", "author"],
        nestedWrites: ["author"],
      },
    ],
    [
      "`allowedFields` leaves it out",
      { allowedFields: ["title", "author"], nestedWrites: ["author"] },
    ],
  ])("refused when %s", async (_label, scope) => {
    await books(scope);
    const code = "ARBAC_NESTED_WRITE_NOT_ALLOWED";
    await refused("POST", post({ author: FORGED }), code);
    await refused("POST", post({ author: { id: 3 } }), code);
    await refused("POST", [post({}), { ...post({ author: FORGED }), id: 10 }], code);
    await refused("PUT", put({ author: OTHER }), code);
    await refused("PUT", [put({ author: OTHER })], code);
  });

  it("a dotted key into the relation is no way around it", async () => {
    await books({ set: { authorId: 1 }, nestedWrites: ["author"] });
    for (const extra of [{ "author.id": 3 }, { "author.name": "pwned" }]) {
      for (const [method, body] of [
        ["PUT", put(extra)],
        ["POST", post(extra)],
      ] as const) {
        const res = await w.send(method, "/books", body);
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(res.changes).toEqual({});
      }
    }
  });

  it("the relation of another key is not concerned, nor a PATCH", async () => {
    await books({ set: { authorId: 1 }, nestedWrites: ["author", "editor"] });
    await passes("POST", post({ editor: FORGED }), { "WfBook#9": "new", "WfAuthor#70": "new" });
    await passes("PATCH", { id: 1, author: { name: "me2" } }, { "WfAuthor#1": { name: "me2" } });
    await books({ allowedFields: ["title", "authorId", "author"], nestedWrites: ["author"] });
    await passes("PUT", put({ author: { id: 1, name: "me3", role: "user" } }), {
      "WfBook#1": { title: "t" },
      "WfAuthor#1": expect.objectContaining({ name: "me3" }),
    });
  });

  it("the row check runs on the key the nested object sets", async () => {
    const scope: ArbacDbScope = { filter: { authorId: 1 }, nestedWrites: ["author", "shelf"] };
    const code = "ARBAC_ROW_OUT_OF_SCOPE";
    await books(scope);
    await refused("POST", post({ author: FORGED }), code);
    // A foreign key next to the object does not hide the one that is set.
    await refused("POST", post({ authorId: 1, author: FORGED }), code);
    await refused("PUT", put({ authorId: 1, author: OTHER }), code);
    await passes("PUT", put({ author: { id: 1, name: "me2", role: "user", countryId: 1 } }), {
      "WfBook#1": { title: "t", editorId: null },
      "WfAuthor#1": { name: "me2" },
    });
  });

  it("a key the database generates is refused where it cannot be judged", async () => {
    await books({ check: { shelfId: 1 }, nestedWrites: ["shelf"] });
    await refused("POST", post({ shelf: { label: "new" } }), "ARBAC_ROW_OUT_OF_SCOPE");
    await refused("POST", post({ shelfId: 1, shelf: { label: "new" } }), "ARBAC_ROW_OUT_OF_SCOPE");
    await books({ check: { title: "t" }, nestedWrites: ["shelf"] });
    await passes("POST", post({ shelf: { label: "new" } }), {
      "WfBook#9": "new",
      "WfShelf#2": "new",
    });
  });

  it("`checkRefs` runs on it", async () => {
    const code = "ARBAC_REFERENCE_OUT_OF_SCOPE";
    await books({ nestedWrites: ["author", "editor"], checkRefs: true }, READS_OWN);
    await refused("POST", post({ editor: FORGED }), code);
    await refused("PUT", put({ editor: OTHER }), code);
    await refused("PUT", put({ authorId: 1, editorId: 1, editor: OTHER }), code);
    await refused("PUT", put({ authorId: 1, editorId: 3 }), code);
    await passes("PUT", put({ editor: { id: 1, name: "me", role: "user" } }), {
      "WfBook#1": { title: "t", authorId: null, editorId: 1 },
      "WfAuthor#1": { countryId: null },
    });
    await books({ nestedWrites: ["shelf"], checkRefs: ["shelfId"] }, READS_OWN);
    await refused("POST", post({ shelf: { label: "new" } }), code);
  });

  it("the helper's write options apply the same rules", async () => {
    @TableController(WfBook as never, "books")
    @ArbacResource("books")
    class Books extends AsArbacDbController<any> {
      @Post("app/add")
      @ArbacAction("insert")
      async add(@Body() body: any) {
        const scope = await useArbacDbScope<any>();
        return this.table.insertOne(body, scope.writeOptions(this.table as never) as never);
      }
    }
    const boot = (write: ArbacDbScope) => w.boot({ books: { write } }, [Books]);
    const add = "/books/app/add";
    await boot({ set: { authorId: 1 }, nestedWrites: ["author"] });
    await refused("POST", post({ author: FORGED }), "ARBAC_NESTED_WRITE_NOT_ALLOWED", add);
    await boot({ filter: { authorId: 1 }, nestedWrites: ["author"] });
    await refused("POST", post({ author: FORGED }), "ARBAC_ROW_OUT_OF_SCOPE", add);
    await passes("POST", post({ authorId: 1 }), { "WfBook#9": "new" }, add);
  });
});

describe.each(VIEW_KINDS)("through a writable view (%s)", (kind) => {
  it("a nested to-one object may not set a pinned key", async () => {
    const w = await openWorld(kind);
    try {
      await w.boot({
        "book-rows": { write: { set: { authorId: 1 }, nestedWrites: ["author"] } },
      });
      for (const [method, body] of [
        ["POST", post({ author: FORGED })],
        ["PUT", put({ author: OTHER })],
      ] as const) {
        const res = await w.send(method, "/book-rows", body);
        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(res.changes).toEqual({});
      }
    } finally {
      w.close();
    }
  });
});
