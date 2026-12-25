import { allowTableOps, allowTableRead, defineRole } from "@aooth/arbac";
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { clearDbSpaces, provideDbSpace, TableController } from "@atscript/moost-db";
import type { MoostHttp } from "@moostjs/event-http";
import { clearGlobalWooks } from "moost";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { bootArbacHttp } from "../__testing__/arbac-http";
import { request } from "../__testing__/http";
import { FakeUserProvider } from "../__testing__/user-provider";
import { ArbacResource } from "../arbac.decorator";
import { MoostArbac } from "../moost-arbac";
import { type ArbacDbScope, AsArbacDbController } from "./as-arbac-db-controller";
import { KrDoc, KrUser } from "./check-refs-fixtures.as";

/**
 * `checkRefs` lets an update keep a stored reference the caller can read. Here:
 * what a batch must not get out of it — another row attached to a hidden parent,
 * or an answer that tells a right guess of a hidden value from a wrong one.
 */

const TENANT_A = { filter: { tenant: "a" } };
const role = (id: string, write: ArbacDbScope, read: ArbacDbScope) =>
  defineRole<object, ArbacDbScope>()
    .id(id)
    .use(
      allowTableOps("kr-docs", ["update", "replace"], {
        scope: () => ({ checkRefs: true, ...write }),
      }),
      allowTableRead("kr-docs", { scope: () => read }),
      allowTableRead("kr-users", { scope: () => TENANT_A }),
    )
    .build();

const ROLES = [
  role("no-filter", { check: { tenant: "a" } }, TENANT_A),
  role("reads-drafts", TENANT_A, { filter: { tenant: "a", status: "draft" } }),
  role("nested", { ...TENANT_A, nestedWrites: ["owner"] }, TENANT_A),
];

@TableController(KrDoc, "kr-docs")
@ArbacResource("kr-docs")
class DocsController extends AsArbacDbController<typeof KrDoc> {}

@TableController(KrUser, "kr-users")
@ArbacResource("kr-users")
class UsersController extends AsArbacDbController<typeof KrUser> {}

let driver: BetterSqlite3Driver;
let space: DbSpace;
let http: MoostHttp;

async function boot(id: string): Promise<void> {
  clearGlobalWooks();
  const arbac = new MoostArbac<object, ArbacDbScope>();
  for (const r of ROLES) arbac.registerRole(r);
  http = await bootArbacHttp({
    arbac,
    user: new FakeUserProvider("u1", [id]),
    controllers: [DocsController, UsersController],
    authorize: true,
  });
}

const send = (method: string, body: unknown): Promise<{ status: number; body: any }> =>
  request(http, method, "/kr-docs", body);
const doc = (id: number) => space.getTable(KrDoc).findOne({ filter: { id }, controls: {} });

beforeAll(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver));
  for (const t of [KrUser, KrDoc]) {
    await space.getTable(t as never).ensureTable();
    await space.getTable(t as never).syncIndexes();
  }
  provideDbSpace(space);
});

afterAll(() => {
  clearDbSpaces();
  driver.close();
});

beforeEach(async () => {
  driver.exec('DELETE FROM "kr_docs"');
  driver.exec('DELETE FROM "kr_users"');
  await space.getTable(KrUser).insertMany([
    { id: 1, name: "alice", tenant: "a" },
    { id: 2, name: "bob", tenant: "b" },
    { id: 3, name: "carol", tenant: "a" },
    { id: 4, name: "dan", tenant: "b" },
  ]);
  await space.getTable(KrDoc).insertMany([
    { id: 1, slug: "s1", tenant: "a", status: "draft", ownerId: 1 },
    // Points to a user the caller cannot read.
    { id: 3, slug: "s3", tenant: "a", status: "draft", ownerId: 2 },
    // Not readable for `reads-drafts`, which may write it.
    { id: 5, slug: "s5", tenant: "a", status: "final", ownerId: 3, reviewerId: 4 },
  ]);
});

describe("checkRefs — a kept reference in a batch", () => {
  it("a row found by its unique key keeps its reference", async () => {
    await boot("no-filter");
    expect((await send("PATCH", { slug: "s3", ownerId: 2 })).status).toBeLessThan(300);
  });

  it("a unique key moved to another row by the same batch attaches nothing", async () => {
    await boot("no-filter");
    const res = await send("PATCH", [
      { id: 3, slug: "tmp" },
      { id: 1, slug: "s3" },
      { slug: "s3", ownerId: 2 },
    ]);
    expect(res.status).toBe(403);
    expect(await doc(1)).toMatchObject({ slug: "s1", ownerId: 1 });
  });

  it("a guess about an unreadable row reads the same, right or wrong", async () => {
    await boot("reads-drafts");
    // The last entry conflicts, so that a passing guess would not even be written.
    const owner = (guess: number) =>
      send("PATCH", [
        { id: 3, ownerId: 2 },
        { id: 5, ownerId: guess },
        { id: 1, slug: "s5" },
      ]);
    const reviewer = (guess: number) =>
      send("PATCH", [
        { id: 3, ownerId: 2 },
        { id: 5, reviewerId: guess },
      ]);
    for (const [guess, right, wrong] of [
      [owner, 3, 1],
      [reviewer, 4, 2],
      [reviewer, 4, 77],
    ] as const) {
      const answer = await guess(right);
      expect(answer.status).toBe(403);
      expect(await guess(wrong)).toEqual(answer);
    }
  });

  it("a nested object does not reach a hidden parent through the stored key", async () => {
    await boot("nested");
    const owner = { id: 2, name: "changed", tenant: "b" };
    const res = await send("PUT", { id: 3, slug: "s3", tenant: "a", status: "draft", owner });
    expect(res.status).toBe(403);
    const bob = await space.getTable(KrUser).findOne({ filter: { id: 2 }, controls: {} });
    expect(bob).toMatchObject({ name: "bob" });
  });
});
