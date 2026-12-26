import { allowTableRead, allowTableWrite, defineRole } from "@aooth/arbac";
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { clearDbSpaces, provideDbSpace, TableController } from "@atscript/moost-db";
import type { MoostHttp } from "@moostjs/event-http";
import { useRequest } from "@wooksjs/event-http";
import { clearGlobalWooks } from "moost";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { bootArbacHttp } from "../__testing__/arbac-http";
import { FakeUserProvider } from "../__testing__/user-provider";
import { useArbac } from "../arbac.composables";
import { ArbacResource } from "../arbac.decorator";
import { MoostArbac } from "../moost-arbac";
import { type ArbacDbScope, AsArbacDbController } from "./as-arbac-db-controller";
import { RoAuthor, RoBook } from "./owner-fixtures.as";

/**
 * The rights of a caller over tables whose rows have an owner
 * (`@db.table.ownedBy`): the controller names the owner of the request
 * (`rowOwner()`), the scopes narrow what is left. No scope here names a tenant.
 */

const tenant = () => String(useRequest().headers["x-tenant"] ?? "");

@TableController(RoAuthor, "authors")
@ArbacResource("authors")
class AuthorsController extends AsArbacDbController<typeof RoAuthor> {
  protected override rowOwner() {
    return tenant();
  }
}

@TableController(RoBook, "books")
@ArbacResource("books")
class BooksController extends AsArbacDbController<typeof RoBook> {
  protected override async rowOwner() {
    const caller = await useArbac().principal<{ tenantId: string }>();
    return (await caller.attrs()).tenantId;
  }
}

class Members extends FakeUserProvider<{ tenantId: string }> {
  override getAttrs() {
    return { tenantId: tenant() };
  }
}

const scope: ArbacDbScope = { checkRefs: ["authorId"], projection: { price: 0 } };
const role = defineRole<object, ArbacDbScope>()
  .id("member")
  .use(
    allowTableWrite("books", { scope: () => scope }),
    allowTableRead("books", { scope: () => ({ projection: { price: 0, prise: 0 } }) }),
    allowTableRead("authors", {
      scope: () => ({ projection: { secret: 0 }, filter: { name: { $ne: "hidden" } } }),
    }),
  )
  .build();

let driver: BetterSqlite3Driver;
let space: DbSpace;
let http: MoostHttp;

beforeAll(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver));
  for (const t of [RoAuthor, RoBook]) await space.getTable(t as never).ensureTable();
  provideDbSpace(space);
});

afterAll(() => {
  clearDbSpaces();
  driver.close();
});

const books = () => space.getTable(RoBook).ofAll();

const logger = { ...console, warn: vi.fn() };

beforeEach(async () => {
  driver.exec(`DELETE FROM "ro_books"`);
  driver.exec(`DELETE FROM "ro_authors"`);
  await space
    .getTable(RoAuthor)
    .ofAll()
    .insertMany([
      { id: 1, tenant: "a", name: "anna", secret: "s" },
      { id: 2, tenant: "b", name: "ben", secret: "s" },
      { id: 3, tenant: "a", name: "hidden" },
    ]);
  await books().insertMany([
    { id: 1, tenant: "a", title: "a1", price: 5, authorId: 1 },
    { id: 2, tenant: "b", title: "b1", price: 6, authorId: 2 },
  ]);
  clearGlobalWooks();
  const arbac = new MoostArbac<object, ArbacDbScope>();
  arbac.registerRole(role);
  http = await bootArbacHttp({
    arbac,
    user: new Members("u1", ["member"]),
    controllers: [AuthorsController, BooksController],
    authorize: true,
    logger,
  });
});

async function send(owner: string, method: string, path: string, body?: unknown) {
  const res = (await http.request(path, {
    method,
    headers: { "x-tenant": owner, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))!;
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined, headers: res.headers };
}

describe("rights over rows of an owner", () => {
  it("reads: the rows of the owner, without the fields the scopes hide", async () => {
    const res = await send("a", "GET", "/books/query?$with=author");
    expect(res.body).toEqual([
      {
        id: 1,
        tenant: "a",
        title: "a1",
        authorId: 1,
        author: { id: 1, tenant: "a", name: "anna" },
      },
    ]);
    expect((await send("b", "GET", "/books/query?price=6")).status).toBe(400);
    expect((await send("b", "GET", "/books/one/1")).status).toBe(404);
  });

  it("a relation filter counts only related rows of the owner", async () => {
    expect((await send("a", "GET", "/books/query?author=$some(name=anna)")).body).toHaveLength(1);
    expect((await send("a", "GET", "/books/query?author=$some(name=ben)")).body).toEqual([]);
  });

  it("checkRefs: a row of the owner passes, one of somebody else is like a missing one", async () => {
    const add = (id: number, authorId: number) =>
      send("a", "POST", "/books", { id, title: "x", authorId });
    expect((await add(10, 1)).status).toBeLessThan(300);
    const [other, missing, hidden] = [await add(11, 2), await add(12, 99), await add(13, 3)];
    expect(other.status).toBe(403);
    expect(other.body.message).toBe('Referenced row "authorId" is outside your scope');
    expect(missing).toMatchObject({ status: 403, body: other.body });
    expect(hidden).toMatchObject({ status: 403, body: other.body });
    expect((await books().findOne({ filter: { id: 10 }, controls: {} }))?.tenant).toBe("a");
    expect(await books().count({ filter: {}, controls: {} })).toBe(3);
  });

  it("checkRefs on an update: a reference that stays passes, a new foreign one does not", async () => {
    const patch = (body: object) => send("a", "PATCH", "/books", body);
    expect((await patch({ id: 1, title: "y", authorId: 1 })).status).toBeLessThan(300);
    expect((await patch({ id: 1, authorId: 2 })).status).toBe(403);
    const foreign = await patch({ id: 2, title: "taken" });
    const missing = await patch({ id: 77, title: "taken" });
    expect(foreign.status).toBe(missing.status);
    expect((await books().findOne({ filter: { id: 2 }, controls: {} }))?.title).toBe("b1");
  });

  it("a caller without an owner gets an error, never all rows", async () => {
    const res = await send("", "GET", "/books/query");
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).not.toContain("a1");
  });

  it("nobody moves a row to another owner", async () => {
    const insert = await send("a", "POST", "/books", { id: 20, tenant: "b", title: "x" });
    const patch = await send("a", "PATCH", "/books", { id: 1, tenant: "b" });
    expect([insert.status, patch.status]).toEqual([400, 400]);
    expect(await books().count({ filter: { tenant: "b" }, controls: {} })).toBe(1);
  });

  it("deletes only a row of the owner", async () => {
    await send("a", "DELETE", "/books/2");
    expect(await books().count({ filter: {}, controls: {} })).toBe(2);
    expect((await send("a", "DELETE", "/books/1")).status).toBeLessThan(300);
    expect(await books().count({ filter: {}, controls: {} })).toBe(1);
  });

  it("what is kept per table holds across requests", async () => {
    // One warning for the misspelled name, however many requests there are.
    logger.warn.mockClear();
    for (const owner of ["a", "b", "a"]) await send(owner, "GET", "/books/query");
    const spelled = logger.warn.mock.calls.filter((c) => c.join(" ").includes('"prise"'));
    expect(spelled.length).toBeLessThanOrEqual(1);
    const tags = [];
    for (const owner of ["a", "b", "a", "b"]) {
      tags.push((await send(owner, "GET", "/books/meta")).headers.get("etag"));
    }
    expect(tags[2]).toBeTruthy();
    expect(tags[3]).toBe(tags[2]);
  });
});
