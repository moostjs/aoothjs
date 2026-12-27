import { allowTableRead, defineRole } from "@aooth/arbac";
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { clearDbSpaces, provideDbSpace, TableController } from "@atscript/moost-db";
import type { MoostHttp } from "@moostjs/event-http";
import { useRequest } from "@wooksjs/event-http";
import { clearGlobalWooks } from "moost";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { bootArbacHttp } from "../__testing__/arbac-http";
import { FakeUserProvider } from "../__testing__/user-provider";
import { ArbacResource } from "../arbac.decorator";
import { MoostArbac } from "../moost-arbac";
import { type ArbacDbScope, AsArbacDbController } from "./as-arbac-db-controller";
import { AsArbacDbReadableController } from "./as-arbac-db-readable-controller";
import { OfflineOrder, OfflineSalary } from "./offline-fixtures.as";

// Why: a browser keeps rows for the time without a network. The server says with each answer
// whose they are, so that the next user on the same computer never gets them.

const OWNER = "atscript-offline-owner";
const header = (name: string) => String(useRequest().headers[name] ?? "");

@TableController(OfflineOrder, "orders")
@ArbacResource("orders")
class OrdersController extends AsArbacDbController<typeof OfflineOrder> {}

@TableController(OfflineOrder, "list")
@ArbacResource("orders")
class ListController extends AsArbacDbReadableController<typeof OfflineOrder> {}

@TableController(OfflineOrder, "tenant-orders")
@ArbacResource("orders")
class TenantController extends AsArbacDbController<typeof OfflineOrder> {
  protected override async offlineOwner() {
    return `${header("x-tenant")}:${await super.offlineOwner()}`;
  }
}

@TableController(OfflineSalary, "salaries")
@ArbacResource("salaries")
class SalariesController extends AsArbacDbController<typeof OfflineSalary> {}

let lookups = 0;
class Users extends FakeUserProvider {
  override getRoles() {
    lookups++;
    return super.getRoles();
  }
  override getUserId() {
    const id = header("x-user");
    if (!id) throw new Error("nobody");
    return id;
  }
}

const role = defineRole<object, ArbacDbScope>()
  .id("sales")
  .use(allowTableRead("orders"), allowTableRead("salaries"))
  .build();

let driver: BetterSqlite3Driver;
let http: MoostHttp;

beforeAll(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  const space = new DbSpace(() => new SqliteAdapter(driver));
  for (const t of [OfflineOrder, OfflineSalary]) await space.getTable(t as never).ensureTable();
  await space.getTable(OfflineOrder).insertOne({ id: 1, region: "north" });
  provideDbSpace(space);
  clearGlobalWooks();
  const arbac = new MoostArbac<object, ArbacDbScope>();
  arbac.registerRole(role);
  http = await bootArbacHttp({
    arbac,
    user: new Users("", ["sales"]),
    controllers: [OrdersController, ListController, TenantController, SalariesController],
    authorize: true,
  });
});
afterAll(() => {
  clearDbSpaces();
  driver.close();
});

async function ownerOf(path: string, headers: Record<string, string>) {
  const res = (await http.request(path, { headers }))!;
  return { status: res.status, owner: res.headers.get(OWNER) };
}

describe("whose rows an answer has", () => {
  it.each(["/orders/query", "/orders/pages", "/orders/one/1", "/orders/meta", "/list/query"])(
    "GET %s names the user, not in plain text",
    async (path) => {
      const ada = await ownerOf(path, { "x-user": "ada" });
      const bob = await ownerOf(path, { "x-user": "bob" });
      expect(ada).toMatchObject({ status: 200, owner: expect.stringMatching(/^[\w-]{22}$/) });
      expect(bob.owner).not.toBe(ada.owner);
      expect((await ownerOf("/orders/query", { "x-user": "ada" })).owner).toBe(ada.owner);
    },
  );

  it.each(["/orders/query", "/orders/meta", "/salaries/meta"])(
    "GET %s looks the user up once",
    async (path) => {
      lookups = 0;
      expect((await ownerOf(path, { "x-user": "ada" })).status).toBe(200);
      expect(lookups).toBe(1);
    },
  );

  it("an app with tenants tells them apart", async () => {
    const of = (tenant: string) =>
      ownerOf("/tenant-orders/query", { "x-user": "ada", "x-tenant": tenant });
    expect((await of("a")).owner).not.toBe((await of("b")).owner);
  });

  it("nothing about rows that may not be kept, and none without a user", async () => {
    expect(await ownerOf("/salaries/query", { "x-user": "ada" })).toEqual({
      status: 200,
      owner: null,
    });
    expect(await ownerOf("/orders/query", {})).toEqual({ status: 401, owner: null });
  });
});
