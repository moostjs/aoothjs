// `nestedWrites` names each relation by its path: a payload may go through a
// listed one only, at every level and in every form — never on from it to a
// relation behind it, least of all back to the caller's own row.
import { TableController } from "@atscript/moost-db";
import { Body, Post } from "@moostjs/event-http";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { ArbacAction, ArbacResource } from "../../arbac.decorator";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import { useArbacDbScope } from "../use-arbac-db-scope";
import { WfAuthor } from "./fixtures/write-fixtures.as";
import { KINDS, openWorld, VIEW_KINDS, type World } from "./write-harness";

const ADMIN = { id: 3, name: "pwned", role: "pwned" };

/** The caller edits its own author row, `name` only, plus what it may write through. */
const own = (...nestedWrites: string[]): ArbacDbScope => ({
  filter: { id: 1 },
  allowedFields: ["name", ...nestedWrites.filter((path) => !path.includes("."))],
  nestedWrites,
});

describe.each(KINDS)("nested writes go through listed relations only (%s)", (kind) => {
  let w: World;
  beforeEach(async () => {
    w = await openWorld(kind);
  });
  afterEach(() => w.close());

  const books = (op: string, ...rows: object[]) => ({ id: 1, books: { [op]: rows } });

  it.each<[relation: string, scope: ArbacDbScope, method: string, body: unknown]>([
    // Back to the caller's own row, its forbidden field.
    ["books.author", own("books"), "PATCH", books("$update", { id: 1, author: { role: "admin" } })],
    ["books.author", own("books"), "PATCH", books("$upsert", { id: 1, author: { role: "admin" } })],
    [
      "books.author",
      own("books"),
      "PATCH",
      books("$replace", { id: 1, title: "t", author: { id: 1, name: "me", role: "admin" } }),
    ],
    ["books.author", own("books"), "PATCH", books("$insert", { id: 9, title: "t", author: ADMIN })],
    ["books.author", own("books"), "PATCH", books("$remove", { id: 1, author: { id: 1 } })],
    // On to any other row of any other table.
    ["books.editor", own("books"), "PATCH", books("$update", { id: 1, editor: { role: "x" } })],
    [
      "books.editor",
      own("books"),
      "PATCH",
      { id: 1, books: [{ id: 1, title: "t", editor: ADMIN }] },
    ],
    [
      "books.editor",
      own("books"),
      "PATCH",
      [{ id: 1, books: { $update: [{ id: 1 }, { id: 3, editor: null }] } }],
    ],
    [
      "books.editor",
      own("books", "books.author"),
      "PATCH",
      { id: 1, "books.$update": [{ id: 1, editor: { role: "x" } }] },
    ],
    [
      "books.editor.country",
      own("books", "books.editor"),
      "PATCH",
      books("$update", { id: 1, editor: { country: { name: "pwned" } } }),
    ],
    [
      "books.editor.books",
      own("books", "books.editor"),
      "PATCH",
      books("$update", { id: 1, editor: { books: { $remove: [{ id: 2 }] } } }),
    ],
    // The relation of a relation is not the relation itself.
    ["books", own("books.editor"), "PATCH", books("$update", { id: 1, editor: { role: "x" } })],
    [
      "mentees.mentor",
      own("mentees"),
      "PATCH",
      { id: 1, mentees: { $update: [{ id: 2, mentor: { role: "admin" } }] } },
    ],
    [
      "groups.members",
      own("groups"),
      "PATCH",
      { id: 1, groups: { $update: [{ id: 1, members: { $update: [{ id: 1, role: "admin" }] } }] } },
    ],
    [
      "groups.members",
      own("groups"),
      "PATCH",
      { id: 1, groups: { $replace: [{ id: 2, title: "pwned", members: [ADMIN] }] } },
    ],
    [
      "books.editor",
      own("books"),
      "PUT",
      { id: 1, name: "me", books: [{ id: 1, title: "t", editor: ADMIN }] },
    ],
    [
      "books.editor",
      own("books"),
      "PUT",
      [{ id: 1, name: "me", books: [{ id: 1, title: "t", editor: ADMIN }] }],
    ],
    [
      "books.editor",
      { nestedWrites: ["books"], set: { role: "user" } },
      "POST",
      { id: 50, name: "n", books: [{ id: 60, title: "t", editor: ADMIN }] },
    ],
    [
      "books.editor",
      { nestedWrites: ["books"] },
      "POST",
      [
        { id: 50, name: "n", role: "u" },
        { id: 51, name: "n", role: "u", books: [{ id: 60, title: "t", editor: ADMIN }] },
      ],
    ],
  ])("%s: %j, %s %j", async (relation, write, method, body) => {
    await w.boot({ authors: { write } });
    const res = await w.send(method, "/authors", body);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body).toMatchObject({
      message: `Nested writes through "${relation}" are not allowed`,
      code: "ARBAC_NESTED_WRITE_NOT_ALLOWED",
      params: { relation },
    });
    expect(res.changes).toEqual({});
  });

  it("a name that is no relation is not reported as one", async () => {
    await w.boot({ authors: { write: own("books") } });
    const res = await w.send("PATCH", "/authors", books("$update", { id: 1, nope: { a: 1 } }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("Nested writes");
    expect(res.changes).toEqual({});
  });

  it("a listed relation is written in every form", async () => {
    await w.boot({ authors: { write: own("books") } });
    const cases: Array<[string, unknown, object]> = [
      ["PATCH", books("$update", { id: 1, title: "edited" }), { "WfBook#1": { title: "edited" } }],
      ["PATCH", books("$insert", { id: 9, title: "new", editorId: 3 }), { "WfBook#9": "new" }],
      [
        "PATCH",
        books("$upsert", { id: 9, title: "again" }, { id: 10, title: "ten" }),
        { "WfBook#9": { title: "again" }, "WfBook#10": "new" },
      ],
      ["PATCH", books("$remove", { id: 9 }), { "WfBook#9": "gone" }],
      [
        "PATCH",
        books("$replace", { id: 1, title: "only" }),
        {
          "WfBook#1": { title: "only", editorId: null },
          "WfBook#3": "gone",
          "WfBook#10": "gone",
        },
      ],
      [
        "PUT",
        { id: 1, name: "X", role: "evil", books: [{ id: 1, title: "put" }] },
        { "WfAuthor#1": { name: "X" }, "WfBook#1": { title: "put" } },
      ],
    ];
    for (const [method, body, changes] of cases) {
      const res = await w.send(method, "/authors", body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.changes).toEqual(changes);
    }
    const created = await w.send("POST", "/authors", { id: 50, name: "n", role: "u", books: [] });
    // (`role` is required and not on the whitelist)
    expect(created.status).toBe(400);
    await w.boot({ authors: { write: { nestedWrites: ["books"] } } });
    const post = { id: 50, name: "n", role: "u", books: [{ id: 60, title: "t" }] };
    const res = await w.send("POST", "/authors", post);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.changes).toEqual({ "WfAuthor#50": "new", "WfBook#60": "new" });
  });

  it("a listed deeper relation is written, by any scope of the caller", async () => {
    await w.boot({ authors: { write: own("books", "books.editor", "books.editor.country") } });
    const res = await w.send(
      "PATCH",
      "/authors",
      books("$update", { id: 1, editor: { name: "ed", country: { name: "FRA" } } }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.changes).toEqual({ "WfAuthor#2": { name: "ed" }, "WfCountry#2": { name: "FRA" } });
  });

  it("being listed is the permission: `allowedFields` need not name the relation, but may narrow it", async () => {
    await w.boot({ books: { write: { allowedFields: ["title"], nestedWrites: ["author"] } } });
    const patch = { id: 1, title: "T", editorId: 3, author: { name: "N", role: "R" } };
    expect((await w.send("PATCH", "/books", patch)).changes).toEqual({
      "WfBook#1": { title: "T" },
      "WfAuthor#1": { name: "N", role: "R" },
    });
    await w.boot({
      books: { write: { allowedFields: ["title", "author.name"], nestedWrites: ["author"] } },
    });
    const again = { ...patch, author: { name: "N2", role: "evil" } };
    expect((await w.send("PATCH", "/books", again)).changes).toEqual({
      "WfAuthor#1": { name: "N2" },
    });
  });

  it("a replace writes the related row whole: refused when only a part of the relation is listed", async () => {
    const partly = (...fields: string[]): ArbacDbScope => ({
      allowedFields: ["title", "authorId", ...fields],
      nestedWrites: ["author"],
    });
    const row = { id: 1, title: "T", author: { id: 1, name: "N", role: "R", countryId: 2 } };
    await w.boot({ books: { write: partly("author.id", "author.name", "author.role") } });
    for (const body of [row, [row], { ...row, author: null }]) {
      const res = await w.send("PUT", "/books", body);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body).toMatchObject({
        code: "ARBAC_NESTED_WRITE_NOT_ALLOWED",
        params: { relation: "author" },
      });
      expect(res.changes).toEqual({});
    }
    // Without the relation the PUT is an ordinary one; a new row takes the listed fields.
    expect((await w.send("PUT", "/books", { id: 1, title: "T", authorId: 1 })).changes).toEqual({
      "WfBook#1": { title: "T" },
    });
    const post = await w.send("POST", "/books", {
      ...row,
      id: 9,
      author: { ...row.author, id: 8 },
    });
    expect(post.changes).toEqual({ "WfBook#9": "new", "WfAuthor#8": "new" });
    expect((await w.table(WfAuthor).findById(8)).countryId ?? null).toBeNull();
    // Listed whole, by this scope or another one of the caller.
    await w.boot({ books: { write: partly("author.name", "author") } });
    expect((await w.send("PUT", "/books", row)).changes).toMatchObject({
      "WfAuthor#1": { name: "N", role: "R", countryId: 2 },
    });
  });

  it("/meta offers a hidden relation with the listed relations behind it only", async () => {
    const props = (node: any): Record<string, any> => (node.type.of ?? node).type.props;
    const offered = async (...nestedWrites: string[]) => {
      const read = { projection: { author: 0, editor: 0 } } as const;
      await w.boot({ books: { read, write: { nestedWrites } } });
      const res = await w.send("GET", "/books/meta");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return props(res.body.type);
    };
    const own = ["id", "name", "role", "countryId", "mentorId"];
    const { author, editor } = await offered("author", "editor.country");
    expect(author.metadata["db.writeOnly"]).toBe(true);
    expect(Object.keys(props(author))).toEqual(own);
    expect(editor).toBeUndefined();
    const deeper = props((await offered("author", "author.country")).author);
    expect(Object.keys(deeper).toSorted()).toEqual([...own, "country"].toSorted());
    expect(Object.keys(props(deeper.country))).toEqual(["id", "name"]);
  });

  it("the helper's write options refuse the same payloads", async () => {
    @TableController(WfAuthor as never, "authors")
    @ArbacResource("authors")
    class Authors extends AsArbacDbController<any> {
      @Post("app/save")
      @ArbacAction("update")
      async save(@Body() body: any) {
        const scope = await useArbacDbScope<any>();
        return this.table.updateOne(body, scope.writeOptions(this.table as never) as never);
      }
    }
    await w.boot({ authors: { write: own("books") } }, [Authors]);
    const bad = await w.send(
      "POST",
      "/authors/app/save",
      books("$update", { id: 1, author: { role: "admin" } }),
    );
    expect(bad.status, JSON.stringify(bad.body)).toBe(403);
    expect(bad.body.message).toBe('Nested writes through "books.author" are not allowed');
    expect(bad.changes).toEqual({});
    const ok = await w.send("POST", "/authors/app/save", books("$update", { id: 1, title: "T" }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.changes).toEqual({ "WfBook#1": { title: "T" } });
  });
});

describe.each(VIEW_KINDS)("through a writable view (%s)", (kind) => {
  it("the same relations, by the same paths", async () => {
    const w = await openWorld(kind);
    try {
      const write = {
        filter: { id: 1 },
        allowedFields: ["title", "author"],
        nestedWrites: ["author"],
      };
      await w.boot({ "book-rows": { write } });
      const bad = await w.send("PATCH", "/book-rows", {
        id: 1,
        author: { books: { $update: [{ id: 1, editorId: 3 }] } },
      });
      expect(bad.status).toBe(403);
      expect(bad.body.message).toBe('Nested writes through "author.books" are not allowed');
      expect(bad.changes).toEqual({});
      const ok = await w.send("PATCH", "/book-rows", { id: 1, author: { name: "N" } });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.changes).toEqual({ "WfAuthor#1": { name: "N" } });
    } finally {
      w.close();
    }
  });
});
