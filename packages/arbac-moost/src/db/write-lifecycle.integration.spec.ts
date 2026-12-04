import {
  allowTableAction,
  allowTableOps,
  allowTableRead,
  allowTableWrite,
  defineRole,
} from "@aooth/arbac";
import type { TPrivilegeFunction } from "@aooth/arbac";
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { clearDbSpaces, provideDbSpace, TableController } from "@atscript/moost-db";
import { Body, type MoostHttp, Patch } from "@moostjs/event-http";
import { clearGlobalWooks } from "moost";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { bootArbacHttp } from "../__testing__/arbac-http";
import { request } from "../__testing__/http";
import { FakeUserProvider } from "../__testing__/user-provider";
import { ArbacResource } from "../arbac.decorator";
import { MoostArbac } from "../moost-arbac";
import { LcDoc } from "./__test__/fixtures/lifecycle-doc.as";
import { type ArbacDbScope, AsArbacDbController } from "./as-arbac-db-controller";
import { useArbacDbScope } from "./use-arbac-db-scope";

/**
 * `@db.writable.create` (`tenant`) / `@db.writable.update` (`approvedBy`) under
 * ARBAC, on a space that refuses an unwritable field (`unwritable: "reject"`):
 * a `set` pin skips the field in a write that may not set it, and `/meta`
 * marks a field read-only when the caller writes it only through such writes.
 */

const role = (id: string, ...privileges: TPrivilegeFunction<object, ArbacDbScope>[]) =>
  defineRole<object, ArbacDbScope>()
    .id(id)
    .use(...privileges)
    .build();

const ROLES = [
  role(
    "tenant-pinned",
    allowTableWrite("lc-docs", {
      scope: () => ({ filter: { tenant: "a" }, set: { tenant: "a" } }),
    }),
  ),
  role(
    "approver-pinned",
    allowTableWrite("lc-docs", { scope: () => ({ set: { approvedBy: "u1" } }) }),
  ),
  role(
    "tenant-renamer",
    allowTableAction("lc-docs", "rename", {
      scope: () => ({ filter: { tenant: "a" }, set: { tenant: "a" } }),
    }),
  ),
  role("writer", allowTableWrite("lc-docs")),
  role("inserter", allowTableRead("lc-docs"), allowTableOps("lc-docs", ["insert"])),
  role("updater", allowTableRead("lc-docs"), allowTableOps("lc-docs", ["update", "replace"])),
  role(
    "insert-pinned",
    allowTableRead("lc-docs"),
    allowTableOps("lc-docs", ["insert"], { scope: () => ({ set: { tenant: "a" } }) }),
    allowTableOps("lc-docs", ["update"]),
  ),
  role(
    "narrow-inserter",
    allowTableRead("lc-docs"),
    allowTableOps("lc-docs", ["insert"], { scope: () => ({ allowedFields: ["title"] }) }),
    allowTableOps("lc-docs", ["update", "replace", "remove"]),
  ),
];

@TableController(LcDoc, "lc-docs")
@ArbacResource("lc-docs")
class LcDocsController extends AsArbacDbController<typeof LcDoc> {
  // A handler-side patch spreading the scope's pins.
  @Patch("rename")
  async rename(@Body() body: { id: number; title: string }) {
    const scope = await useArbacDbScope<typeof LcDoc>();
    await this.table.updateOne({ ...body, ...scope.set(this.table, "update") });
    return { ok: true };
  }
}

let driver: BetterSqlite3Driver;
let space: DbSpace;
let user: FakeUserProvider;
let http: MoostHttp;

beforeAll(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver), { unwritable: "reject" });
  await space.getTable(LcDoc).ensureTable();
  provideDbSpace(space);
  clearGlobalWooks();
  const arbac = new MoostArbac<object, ArbacDbScope>();
  for (const r of ROLES) arbac.registerRole(r);
  user = new FakeUserProvider("u1", []);
  http = await bootArbacHttp({ arbac, user, controllers: [LcDocsController], authorize: true });
});

afterAll(() => {
  clearDbSpaces();
  driver.close();
});

beforeEach(() => {
  driver.exec('DELETE FROM "lc_docs"');
});

const doc = (id: number) => space.getTable(LcDoc).findOne({ filter: { id }, controls: {} });

function send(roles: string[], method: string, body?: unknown, path = "/lc-docs") {
  user.roles = roles;
  return request(http, method, path, body);
}

/** The `/meta` fields marked `readOnly` for `roles`. */
async function readOnly(roles: string[]): Promise<string[]> {
  user.roles = roles;
  const res = await request(http, "GET", "/lc-docs/meta");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const fields = res.body.fields as Record<string, { readOnly?: true }>;
  return Object.keys(fields)
    .filter((path) => fields[path].readOnly)
    .toSorted();
}

describe("`set` and the write lifecycle", () => {
  // WHY: a `set` pin is the request's value — written into a patch / replace of a create-only
  // field, a reject space refused every PATCH / PUT of a tenant-pinned role with a 400.
  it("pins a create-only field on insert; PATCH / PUT succeed and keep it", async () => {
    const roles = ["tenant-pinned"];
    expect((await send(roles, "POST", { id: 1, title: "t" })).status).toBe(201);
    expect(await doc(1)).toMatchObject({ title: "t", tenant: "a" });
    const patch = await send(roles, "PATCH", { id: 1, title: "t2" });
    expect(patch.status, JSON.stringify(patch.body)).toBeLessThan(300);
    const put = await send(roles, "PUT", { id: 1, title: "t3" });
    expect(put.status, JSON.stringify(put.body)).toBeLessThan(300);
    expect(await doc(1)).toMatchObject({ title: "t3", tenant: "a" });
    // The caller's own value still follows the space's mode.
    const forged = await send(roles, "PATCH", { id: 1, tenant: "b" });
    expect(forged.status).toBe(400);
    expect(forged.body.errors[0]).toMatchObject({ path: "tenant", code: "FIELD_NOT_WRITABLE" });
    expect(await doc(1)).toMatchObject({ tenant: "a" });
  });

  // WHY: `useArbacDbScope().set()` knew no flags — a handler spreading it into a patch of the
  // tenant-pinned (create-only) field was refused with a 400 on a reject space.
  it('`set(table, "update")` leaves a create-only pin out of a handler\'s patch', async () => {
    await space.getTable(LcDoc).insertOne({ id: 3, title: "t", tenant: "a" });
    const res = await send(["tenant-renamer"], "PATCH", { id: 3, title: "t2" }, "/lc-docs/rename");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await doc(3)).toMatchObject({ title: "t2", tenant: "a" });
  });

  // WHY: the same for an update-only field — its pin refused every insert.
  it("pins an update-only field on update, never on insert", async () => {
    const roles = ["approver-pinned"];
    const created = await send(roles, "POST", { id: 2, title: "t", tenant: "a" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await send(roles, "PATCH", { id: 2, title: "t2" })).status).toBeLessThan(300);
    expect(await doc(2)).toMatchObject({ title: "t2", approvedBy: "u1" });
  });
});

describe("/meta readOnly marks", () => {
  // WHY: write permission was unioned across the ops without the flags — a field the caller
  // writes only through an op the flag forbids was offered as editable (and the write refused).
  it("marks a field the caller writes only through an op its flag forbids", async () => {
    expect(await readOnly(["inserter"])).toEqual(["approvedBy"]);
    expect(await readOnly(["updater"])).toEqual(["tenant"]);
    // An op that may write each: nothing is marked — the served flags let a form decide per mode.
    expect(await readOnly(["writer"])).toEqual([]);
  });

  // WHY: the update cannot write `tenant`, so the insert's pin is the only value it ever gets.
  it("a pin on the only op that writes the field marks it", async () => {
    expect(await readOnly(["insert-pinned"])).toEqual(["tenant"]);
    expect(await readOnly(["tenant-pinned"])).toEqual(["tenant"]);
  });

  // WHY: the locked fields belong in the `/meta` memo key — without them a principal whose only
  // op writing `tenant` is barred is served the envelope memoized for one with a free insert.
  it("keeps principals that differ only in their locked fields apart (memo)", async () => {
    // Memoized from the second sight on.
    expect([await readOnly(["writer"]), await readOnly(["writer"])]).toEqual([[], []]);
    expect(await readOnly(["narrow-inserter"])).toEqual(["tenant"]);
  });
});
