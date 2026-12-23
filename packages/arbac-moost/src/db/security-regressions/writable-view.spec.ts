// The combined controller (atscript-db 0.1.205) under ARBAC: an
// `AsArbacDbController` bound to a `@db.view.writable` view reads through the
// view and writes to its entry table. Read grants govern the view's rows and
// fields — joined, computed and host-computed columns included; every
// write-side rule (USING / WITH CHECK, nested-write gate, `checkRefs`,
// merge-patch detection, preserved identifiers) runs against the table.
import { allowTableOps, allowTableRead, defineRole } from "@aooth/arbac";
import type { TArbacRole } from "@aooth/arbac-core";
import { TableController } from "@atscript/moost-db";
import type { TDbComputeHostContext } from "@atscript/moost-db";
import type { MoostHttp } from "@moostjs/event-http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { request } from "../../__testing__/http";
import { ArbacResource } from "../../arbac.decorator";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import { WvNote, WvTicket, WvTicketRow, WvUser } from "./fixtures/writable-view.as";
import { boot as bootRoles, createSpace, type Harness, one, wipe } from "./relations-harness";

/**
 * The controllers, as fresh classes: moost keeps controller singletons across
 * apps, and the ARBAC registry is per app — a test that needs the table's own
 * controller registered (or not) in ITS app boots a fresh set.
 */
function controllers(opts: { tableController?: boolean } = {}) {
  @TableController(WvTicketRow as never, "tickets")
  @ArbacResource("tickets")
  class TicketRowsController extends AsArbacDbController<typeof WvTicketRow> {
    protected computeHost(rows: Array<Record<string, unknown>>, ctx: TDbComputeHostContext) {
      if (!ctx.fields.has("badge")) return;
      for (const row of rows) row.badge = `${String(row.tenant)}:${String(row.title)}`;
    }

    protected returnRepresentation(): boolean {
      return true;
    }
  }

  // The table's own controller.
  @TableController(WvTicket as never, "raw-tickets")
  @ArbacResource("raw-tickets")
  class TicketsController extends AsArbacDbController<typeof WvTicket> {}

  @TableController(WvNote as never, "notes")
  @ArbacResource("notes")
  class NotesController extends AsArbacDbController<typeof WvNote> {}

  @TableController(WvUser as never, "users")
  @ArbacResource("users")
  class UsersController extends AsArbacDbController<typeof WvUser> {}

  return [
    TicketRowsController,
    NotesController,
    UsersController,
    ...(opts.tableController ? [TicketsController] : []),
  ];
}

const SHARED = controllers();

let h: Harness;
let http: MoostHttp;

beforeAll(async () => {
  h = await createSpace([WvUser, WvTicket, WvNote, WvTicketRow]);
});

afterAll(() => h.close());

const ticket = (id: number) => one(h, WvTicket, { id });

beforeEach(async () => {
  wipe(h, [WvNote, WvTicket, WvUser]);
  await h.table(WvUser).insertMany([
    { id: 1, name: "alice", tenant: "a" },
    { id: 2, name: "bob", tenant: "b" },
  ]);
  await h.table(WvTicket).insertMany([
    {
      id: 1,
      code: "T-1",
      title: "a1",
      tenant: "a",
      estimate: 10,
      spent: 4,
      ownerId: 1,
      settings: { theme: "dark", locked: "no" },
    },
    { id: 2, code: "T-2", title: "b1", tenant: "b", estimate: 20, spent: 5, ownerId: 2 },
  ]);
  await h.table(WvNote).insertMany([
    { id: 1, body: "n1", tenant: "a", ticketId: 1 },
    { id: 2, body: "n2", tenant: "b", ticketId: 2 },
  ]);
});

const WRITE_OPS = ["insert", "update", "replace", "remove"] as const;

/** One role: per resource, a read scope (`null` = no read grant) and an optional write scope. */
interface Grant {
  read?: ArbacDbScope | null;
  write?: ArbacDbScope;
}

function role(grants: Record<string, Grant>, id = "r"): TArbacRole<object, ArbacDbScope> {
  let b = defineRole<object, ArbacDbScope>().id(id);
  for (const [resource, g] of Object.entries(grants)) {
    if (g.read !== null) {
      const read = g.read;
      b = b.use(allowTableRead(resource, read ? { scope: () => read } : undefined));
    }
    if (g.write) {
      const write = g.write;
      b = b.use(allowTableOps(resource, [...WRITE_OPS, "meta"], { scope: () => write }));
    }
  }
  return b.build();
}

async function boot(grants: Record<string, Grant>, ctrls = SHARED) {
  ({ http } = await bootRoles([role(grants)], ctrls, ["r"]));
}

const send = (method: string, path: string, body?: unknown) => request(http, method, path, body);
const get = (path: string) => send("GET", path);

/** `POST /tickets` with `Prefer: return=representation`. */
async function insertReturning(body: unknown): Promise<{ status: number; body: any }> {
  const res = await http.request("/tickets", {
    method: "POST",
    headers: { "content-type": "application/json", prefer: "return=representation" },
    body: JSON.stringify(body),
  });
  return { status: res!.status, body: JSON.parse(await res!.text()) };
}

const postNote = (id: number, ticketId: number) =>
  send("POST", "/notes", { id, body: "x", tenant: "a", ticketId });

/** A hidden `field` answers each query like a nonexistent one: the same 400, byte for byte. */
async function expectHiddenLikeMissing(field: string, queries: readonly string[]) {
  for (const query of queries) {
    const hidden = await get(`/tickets/query?${query}`);
    const missing = await get(`/tickets/query?${query.replace(field, "nope")}`);
    expect(hidden.status, query).toBe(400);
    expect(hidden.text.replaceAll(field, "nope"), query).toBe(missing.text);
  }
}

const ROW_9 = { id: 9, code: "T-9", title: "a9", tenant: "a", estimate: 3 };
const NOTES_CHECK_REFS: Grant = { write: { checkRefs: ["ticketId"] } };

describe("reads go through the view", () => {
  it("an unscoped read grant serves the view's rows: join, computed and host fields", async () => {
    await boot({ tickets: {} });
    const rows = (await get("/tickets/query?$sort=id")).body;
    expect(rows[0]).toMatchObject({
      id: 1,
      ownerName: "alice",
      remaining: 6,
      badge: "a:a1",
      estimate: 10,
    });
    const meta = (await get("/tickets/meta")).body;
    expect(meta.fields.remaining).toMatchObject({ computed: true });
    expect(meta.fields.badge).toEqual({
      sortable: false,
      filterable: false,
      hostComputed: true,
      readOnly: true,
    });
    expect(meta.versionColumn).toBe("version");
  });

  it("a read filter may name a view-only field (a join column)", async () => {
    await boot({ tickets: { read: { filter: { ownerName: "alice" } } } });
    const rows = (await get("/tickets/query")).body;
    expect(rows.map((r: { id: number }) => r.id)).toEqual([1]);
    expect((await get("/tickets/one/2")).status).toBe(404);
  });

  it("a projection hiding a join column hides it like a nonexistent field", async () => {
    await boot({ tickets: { read: { projection: { ownerName: 0 } } } });
    const meta = (await get("/tickets/meta")).body;
    expect(meta.fields.ownerName).toBeUndefined();
    expect(meta.type.type.props.ownerName).toBeUndefined();
    for (const row of (await get("/tickets/query")).body)
      expect(row).not.toHaveProperty("ownerName");
    await expectHiddenLikeMissing("ownerName", [
      "$select=ownerName",
      "ownerName=alice",
      "$sort=ownerName",
    ]);
  });

  it("a $with into an inherited relation follows the related table's grant", async () => {
    await boot({
      tickets: {},
      users: { read: { filter: { tenant: "a" }, projection: { tenant: 0 } } },
    });
    const rows = await get("/tickets/query?$with=owner&$sort=id");
    expect(rows.status, rows.text).toBe(200);
    expect(rows.body[0].owner).toEqual({ id: 1, name: "alice" });
    expect(rows.body[1].owner).toBeNull();
    // no grant on users → the relation is hidden
    await boot({ tickets: {} });
    const hidden = await get("/tickets/query?$with=owner");
    expect(hidden.status).toBe(400);
    expect(hidden.text).toContain("owner");
  });
});

describe("a @db.compute column follows its operands", () => {
  it("a hidden operand prunes the computed column from /meta and seals it in reads", async () => {
    await boot({ tickets: { read: { projection: { estimate: 0 } } } });
    const meta = (await get("/tickets/meta")).body;
    expect(meta.fields.estimate).toBeUndefined();
    expect(meta.fields.remaining).toBeUndefined();
    expect(meta.type.type.props.remaining).toBeUndefined();
    const rows = (await get("/tickets/query")).body;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).not.toHaveProperty("estimate");
      expect(row).not.toHaveProperty("remaining");
    }
    expect((await get("/tickets/one/1")).body).not.toHaveProperty("remaining");
    await expectHiddenLikeMissing("remaining", [
      "$select=remaining",
      "remaining>1",
      "$sort=remaining",
    ]);
  });

  it("a whitelist naming the computed column but not its operands does not reveal it", async () => {
    await boot({ tickets: { read: { projection: { id: 1, title: 1, remaining: 1 } } } });
    const meta = (await get("/tickets/meta")).body;
    expect(Object.keys(meta.fields).toSorted()).toEqual(["id", "title"]);
    const rows = (await get("/tickets/query?$sort=id")).body;
    expect(rows[0]).toEqual({ id: 1, title: "a1" });
  });

  it("visible operands serve the computed column", async () => {
    await boot({ tickets: { read: { projection: { ownerName: 0 } } } });
    expect((await get("/tickets/meta")).body.fields.remaining).toMatchObject({ computed: true });
    const rows = (await get("/tickets/query?$select=id,remaining&$sort=-remaining")).body;
    expect(rows).toEqual([
      { id: 2, remaining: 15, version: 0 },
      { id: 1, remaining: 6, version: 0 },
    ]);
  });
});

describe("a @db.compute.host field follows its inputs", () => {
  it("a hidden input prunes the host field from /meta and never serves it", async () => {
    await boot({ tickets: { read: { projection: { title: 0 } } } });
    const meta = (await get("/tickets/meta")).body;
    expect(meta.fields.badge).toBeUndefined();
    expect(meta.type.type.props.badge).toBeUndefined();
    for (const row of (await get("/tickets/query")).body) expect(row).not.toHaveProperty("badge");
    const sel = await get("/tickets/query?$select=badge");
    expect(sel.status).toBe(400);
    expect(sel.body).toMatchObject({ message: 'Unknown field "badge"' });
  });

  it("visible inputs serve it; it is selectable only (FIELD_HOST_COMPUTED)", async () => {
    await boot({ tickets: { read: { filter: { tenant: "a" } } } });
    const rows = (await get("/tickets/query?$select=id,badge")).body;
    expect(rows).toEqual([{ id: 1, badge: "a:a1", version: 0 }]);
    const filtered = await get("/tickets/query?badge=x");
    expect(filtered.status).toBe(400);
    expect(filtered.text).toContain("FIELD_HOST_COMPUTED");
  });
});

describe("writes go to the table", () => {
  it("a write grant's filter / check on table fields: USING and WITH CHECK", async () => {
    await boot({ tickets: { write: { filter: { tenant: "a" } } } });
    expect((await send("PATCH", "/tickets", { id: 1, title: "a1x" })).status).toBeLessThan(300);
    expect(await ticket(1)).toMatchObject({ title: "a1x" });
    expect((await send("PATCH", "/tickets", { id: 2, title: "b1x" })).status).toBe(404);
    expect((await send("POST", "/tickets", { ...ROW_9, tenant: "b" })).status).toBe(403);
    // A full view row writes back as is: the view's own keys are dropped.
    const row = { ...ROW_9, ownerName: "mallory", remaining: 99, badge: "x" };
    expect((await send("POST", "/tickets", row)).status).toBeLessThan(300);
    expect(await ticket(9)).toMatchObject({ code: "T-9", tenant: "a" });
    expect((await send("DELETE", "/tickets/2")).status).toBe(404);
    expect((await send("DELETE", "/tickets/9")).status).toBeLessThan(300);
    expect(await ticket(2)).toMatchObject({ title: "b1" });
  });

  it.each<[string, ArbacDbScope]>([
    ["filter", { filter: { ownerName: "alice" } }],
    ["check", { filter: { tenant: "a" }, check: { ownerName: "alice" } }],
  ])("a write grant whose %s names a view-only field fails closed (403)", async (_label, write) => {
    await boot({ tickets: { write } });
    const patch = await send("PATCH", "/tickets", { id: 1, title: "x" });
    expect(patch.status).toBe(403);
    // the policy's field is never named back
    expect(patch.text).not.toContain("ownerName");
    expect((await send("POST", "/tickets", { ...ROW_9, ownerId: 1 })).status).toBe(403);
    expect(await ticket(1)).toMatchObject({ title: "a1" });
    expect(await ticket(9)).toBeNull();
    if (write.check === undefined) {
      expect((await send("DELETE", "/tickets/1")).status).toBe(403);
      expect(await ticket(1)).not.toBeNull();
    }
  });

  it.each<[string, ArbacDbScope["check"]]>([
    ["$ne", { ownerName: { $ne: "mallory" } }],
    ["$nin", { ownerName: { $nin: ["mallory"] } }],
    ["$exists: false", { ownerName: { $exists: false } }],
    ["$not", { $not: { ownerName: "mallory" } }],
  ])(
    "without transactions, a negated check (%s) on a view-only field still refuses the write",
    async (_label, check) => {
      // The in-memory WITH CHECK reads a field the table lacks as null — a
      // negated operator would pass, and no post-write check runs.
      const adapter = h.table(WvTicket).getAdapter();
      const spy = vi.spyOn(adapter, "isInTransaction").mockReturnValue(false);
      try {
        await boot({ tickets: { write: { filter: { tenant: "a" }, check } } });
        expect((await send("PATCH", "/tickets", { id: 1, title: "x" })).status).toBe(403);
        expect((await send("POST", "/tickets", ROW_9)).status).toBe(403);
      } finally {
        spy.mockRestore();
      }
      expect(await ticket(1)).toMatchObject({ title: "a1" });
      expect(await ticket(9)).toBeNull();
    },
  );

  it("a bulk PATCH with one out-of-scope item answers 404 and writes nothing", async () => {
    await boot({ tickets: { write: { filter: { tenant: "a" } } } });
    const res = await send("PATCH", "/tickets", [
      { id: 1, title: "a1x" },
      { id: 2, title: "b1x" },
    ]);
    expect(res.status).toBe(404);
    expect(await ticket(1)).toMatchObject({ title: "a1" });
    expect(await ticket(2)).toMatchObject({ title: "b1" });
  });

  it("an insert returning its representation reads it back under the read grant", async () => {
    await boot({
      tickets: {
        read: { filter: { tenant: "a" }, projection: { ownerName: 0, title: 0 } },
        write: {},
      },
    });
    const own = await insertReturning({ ...ROW_9, ownerId: 1 });
    expect(own.status).toBe(201);
    // hidden fields (and the host field fed by one) are absent; the computed column is served
    expect(own.body.row).toMatchObject({ id: 9, code: "T-9", estimate: 3, remaining: 3 });
    for (const field of ["title", "ownerName", "badge"])
      expect(own.body.row).not.toHaveProperty(field);
    // a row the caller cannot read back yields no `row`
    const foreign = await insertReturning({ ...ROW_9, id: 10, code: "T-10", tenant: "b" });
    expect(foreign.status).toBe(201);
    expect(foreign.body).not.toHaveProperty("row");
    expect(await ticket(10)).toMatchObject({ tenant: "b" });
  });

  it("nested writes are gated by the table's relations", async () => {
    const body = { ...ROW_9, notes: [{ id: 7, body: "n7", tenant: "a" }] };
    await boot({ tickets: { write: { filter: { tenant: "a" } } } });
    const denied = await send("POST", "/tickets", body);
    expect(denied.status).toBe(403);
    expect(denied.text).toContain("notes");
    expect(await ticket(9)).toBeNull();
    await boot({ tickets: { write: { filter: { tenant: "a" }, nestedWrites: ["notes"] } } });
    expect((await send("POST", "/tickets", body)).status).toBeLessThan(300);
    expect(await one(h, WvNote, { id: 7 })).toMatchObject({ ticketId: 9 });
  });

  it.each([["ownerId"], ["owner"]])(
    "checkRefs resolves the table's foreign keys (%s)",
    async (name) => {
      await boot({
        tickets: { write: { filter: { tenant: "a" }, checkRefs: [name] } },
        users: { read: { filter: { tenant: "a" } } },
      });
      const out = await send("PATCH", "/tickets", { id: 1, ownerId: 2 });
      expect(out.status).toBe(403);
      expect(out.text).toContain("ownerId");
      expect(await ticket(1)).toMatchObject({ ownerId: 1 });
      expect((await send("POST", "/tickets", { ...ROW_9, ownerId: 1 })).status).toBeLessThan(300);
    },
  );

  it("a merge patch through the view is whitelisted leaf by leaf", async () => {
    await boot({
      tickets: { write: { filter: { tenant: "a" }, allowedFields: ["title", "settings.theme"] } },
    });
    const res = await send("PATCH", "/tickets", {
      id: 1,
      settings: { theme: "light", locked: "yes" },
    });
    expect(res.status).toBeLessThan(300);
    expect((await ticket(1))!.settings).toEqual({ theme: "light", locked: "no" });
  });

  it("identifiers and the version column survive a whitelist through the view", async () => {
    await boot({ tickets: { write: { filter: { tenant: "a" }, allowedFields: ["title"] } } });
    // addressed by the unique `code` — kept although not whitelisted
    expect(
      (await send("PATCH", "/tickets", { code: "T-1", title: "by-code" })).status,
    ).toBeLessThan(300);
    expect(await ticket(1)).toMatchObject({ title: "by-code" });
    const stale = await send("PATCH", "/tickets", { id: 1, version: 999, title: "lost" });
    expect(stale.status).toBe(409);
    const current = (await ticket(1))!.version;
    const ok = await send("PATCH", "/tickets", { id: 1, version: current, title: "won" });
    expect(ok.status).toBeLessThan(300);
    expect(await ticket(1)).toMatchObject({ title: "won" });
  });

  it("a whitelist never rewrites a unique key it does not list: only the row's locator is kept", async () => {
    await boot({ tickets: { write: { filter: { tenant: "a" }, allowedFields: ["title"] } } });
    // located by the PK: `code` is not the locator, so it is dropped like any field
    const patch = await send("PATCH", "/tickets", { id: 1, code: "HACKED", title: "t2" });
    expect(patch.status, patch.text).toBeLessThan(300);
    expect(await ticket(1)).toMatchObject({ code: "T-1", title: "t2" });
    // a replace drops it the same way
    await send("PUT", "/tickets", { id: 1, code: "HACKED", title: "t3", tenant: "a", estimate: 1 });
    expect((await ticket(1))!.code).toBe("T-1");
    // a bulk patch locates each row on its own: by the PK, by the unique `code`
    await h
      .table(WvTicket)
      .insertOne({ id: 3, code: "T-3", title: "a3", tenant: "a", estimate: 1 });
    const bulk = await send("PATCH", "/tickets", [
      { id: 1, code: "X-1", title: "t4" },
      { code: "T-3", title: "t5" },
    ]);
    expect(bulk.status, bulk.text).toBeLessThan(300);
    expect(await ticket(1)).toMatchObject({ code: "T-1", title: "t4" });
    expect(await ticket(3)).toMatchObject({ code: "T-3", title: "t5" });
  });

  it("/meta marks a unique key pinned by `set` readOnly, with or without a read grant", async () => {
    for (const read of [{}, null]) {
      await boot({ tickets: { read, write: { set: { code: "FORCED" } } } });
      const { fields, type } = (await get("/tickets/meta")).body;
      expect(fields.code, JSON.stringify(read)).toMatchObject({ readOnly: true });
      expect(type.type.props.code.metadata["meta.readonly"]).toBe(true);
      expect(fields.id.readOnly).toBeUndefined();
    }
  });

  it("/meta never offers a view's own field as write-only", async () => {
    await boot({ tickets: { read: { projection: { ownerName: 0, spent: 0 } }, write: {} } });
    const meta = (await get("/tickets/meta")).body;
    // a hidden table field stays writable (write-only); a hidden join column is gone
    expect(meta.fields.spent).toMatchObject({ writeOnly: true });
    expect(meta.fields.ownerName).toBeUndefined();
    expect(meta.type.type.props.ownerName).toBeUndefined();
    // the computed column follows its (hidden) operand and is never writable either
    expect(meta.fields.remaining).toBeUndefined();
  });

  it("/meta: the view's own fields keep the server's readOnly; a whitelist adds the table's others", async () => {
    await boot({ tickets: { read: {}, write: { allowedFields: ["title"] } } });
    const { fields } = (await get("/tickets/meta")).body;
    // join, computed and host-computed fields: marked by the server, kept by the overlay
    for (const own of ["ownerName", "remaining", "badge"]) {
      expect(fields[own], own).toMatchObject({ readOnly: true });
    }
    // outside the whitelist → readOnly, the unique `code` included (a write keeps it
    // only to locate the row); the PK and the version column every write keeps → not
    for (const path of ["tenant", "estimate", "spent", "ownerId", "code"]) {
      expect(fields[path], path).toMatchObject({ readOnly: true });
    }
    for (const path of ["title", "id", "version"]) {
      expect(fields[path].readOnly, path).toBeUndefined();
    }
    // an unrestricted write grant: only the view's own fields
    await boot({ tickets: { read: {}, write: {} } });
    const all = (await get("/tickets/meta")).body.fields as Record<string, { readOnly?: true }>;
    const readOnly = Object.keys(all).filter((path) => all[path].readOnly);
    expect(readOnly.toSorted()).toEqual(["badge", "ownerName", "remaining"]);
  });
});

describe("the read model answers for its entry table", () => {
  it("without a table controller: $with and checkRefs into the table follow the read model's grant", async () => {
    await boot(
      {
        tickets: { read: { filter: { tenant: "a" }, projection: { estimate: 0 } } },
        notes: NOTES_CHECK_REFS,
      },
      controllers(),
    );
    const notes = await get("/notes/query?$with=ticket&$sort=id");
    expect(notes.status, notes.text).toBe(200);
    expect(notes.body[0].ticket).toMatchObject({ id: 1, title: "a1" });
    expect(notes.body[0].ticket).not.toHaveProperty("estimate");
    expect(notes.body[1].ticket).toBeNull();
    expect((await postNote(3, 2)).status).toBe(403);
    expect((await postNote(4, 1)).status).toBeLessThan(300);
  });

  // The read grant speaks the view's terms; a $with joins the table — a
  // projection key naming a view-only field is dropped there.
  it.each<[string, ArbacDbScope, Record<string, unknown>, "exact" | "partial"]>([
    ["hiding a join column", { projection: { ownerName: 0 } }, { id: 1, estimate: 10 }, "partial"],
    ["hiding a computed column", { projection: { remaining: 0 } }, { estimate: 10 }, "partial"],
    ["hiding a host-computed field", { projection: { badge: 0 } }, { title: "a1" }, "partial"],
    [
      "listing a join column",
      { projection: { id: 1, title: 1, ownerName: 1 } },
      { id: 1, title: "a1" },
      "exact",
    ],
    [
      "listing only view-only fields",
      { projection: { ownerName: 1, badge: 1 } },
      { id: 1 },
      "exact",
    ],
  ])("a read-model grant %s joins the table's rows", async (_label, read, expected, mode) => {
    await boot({ tickets: { read }, notes: {} }, controllers());
    const notes = await get("/notes/query?$with=ticket&$sort=id");
    expect(notes.status, notes.text).toBe(200);
    if (mode === "exact") expect(notes.body[0].ticket).toEqual(expected);
    else expect(notes.body[0].ticket).toMatchObject(expected);
    const meta = (await get("/notes/meta")).body;
    expect(meta.type.type.props.ticket).toBeDefined();
  });

  it("a read-model filter naming a view-only field hides the relation, like no grant", async () => {
    await boot({ tickets: { read: null }, notes: {} }, controllers());
    const noGrant = await get("/notes/query?$with=ticket");
    expect(noGrant.status).toBe(400);
    expect(noGrant.text).toContain("ticket");

    await boot(
      {
        tickets: { read: { filter: { ownerName: "alice" }, projection: { estimate: 0 } } },
        notes: NOTES_CHECK_REFS,
      },
      controllers(),
    );
    const hidden = await get("/notes/query?$with=ticket");
    expect(hidden.status).toBe(400);
    expect(hidden.text).toBe(noGrant.text);
    expect(hidden.text).not.toContain("ownerName");
    expect((await get("/notes/meta")).body.type.type.props.ticket).toBeUndefined();
    // checkRefs counts through the read model, where the filter applies
    expect((await postNote(3, 2)).status).toBe(403);
    expect((await postNote(4, 1)).status).toBeLessThan(300);
  });

  it("such a scope contributes nothing; another role's grant still joins", async () => {
    ({ http } = await bootRoles(
      [
        role({ tickets: { read: { filter: { ownerName: "alice" } } }, notes: {} }),
        role({ tickets: { read: { filter: { tenant: "b" } } } }, "r2"),
      ],
      controllers(),
      ["r", "r2"],
    ));
    const notes = await get("/notes/query?$with=ticket&$sort=id");
    expect(notes.status, notes.text).toBe(200);
    expect(notes.body[0].ticket).toBeNull();
    expect(notes.body[1].ticket).toMatchObject({ id: 2, title: "b1" });
  });

  it("the table's own controller wins over the read model", async () => {
    await boot(
      {
        tickets: { read: { filter: { tenant: "a" }, projection: { estimate: 0 } } },
        "raw-tickets": { read: { filter: { tenant: "b" }, projection: { title: 0 } } },
        notes: NOTES_CHECK_REFS,
      },
      controllers({ tableController: true }),
    );
    // the table controller's grant: tenant "b" rows, `title` hidden
    const notes = await get("/notes/query?$with=ticket&$sort=id");
    expect(notes.status, notes.text).toBe(200);
    expect(notes.body[0].ticket).toBeNull();
    expect(notes.body[1].ticket).toMatchObject({ id: 2, estimate: 20 });
    expect(notes.body[1].ticket).not.toHaveProperty("title");
    expect((await postNote(3, 1)).status).toBe(403);
    expect((await postNote(4, 2)).status).toBeLessThan(300);
  });
});
