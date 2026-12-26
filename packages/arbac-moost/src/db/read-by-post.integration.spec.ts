import { allowTableRead, defineRole } from "@aooth/arbac";
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import {
  AsJsonValueHelpController,
  clearDbSpaces,
  provideDbSpace,
  TableController,
} from "@atscript/moost-db";
import { type MoostHttp } from "@moostjs/event-http";
import { Controller, Inherit, Moost, clearGlobalWooks } from "moost";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { bootArbacHttp } from "../__testing__/arbac-http";
import { FakeUserProvider } from "../__testing__/user-provider";
import { ArbacResource } from "../arbac.decorator";
import { MoostArbac } from "../moost-arbac";
import { type ArbacDbScope, AsArbacDbController } from "./as-arbac-db-controller";
import { AsArbacJsonValueHelpController } from "./as-arbac-value-help-controller";
import { WrUser } from "./write-fixtures.as";

/**
 * A query too long for an address goes by `POST /query` and `/pages`
 * (moost-db): the rights are those of the GET, under the same names. Nobody
 * has to allow a new action, and nobody gets more by it.
 */

@TableController(WrUser, "users")
@ArbacResource("users")
class UsersController extends AsArbacDbController<typeof WrUser> {}

const ROWS = [
  { id: 1, name: "ana", tenant: "a" },
  { id: 2, name: "ben", tenant: "b" },
];

@Inherit()
@Controller("people")
@ArbacResource("people")
class PeopleController extends AsArbacJsonValueHelpController<typeof WrUser> {
  constructor(app: Moost) {
    super(WrUser, ROWS, app);
  }
}

/** The controller of moost-db as it is: a right is named after the handler of the GET route. */
@Inherit()
@Controller("words")
@ArbacResource("words")
class WordsController extends AsJsonValueHelpController<typeof WrUser> {
  constructor(app: Moost) {
    super(WrUser, ROWS, app);
  }
}

const reader = defineRole<object, ArbacDbScope>()
  .id("reader")
  .use(
    allowTableRead("users", {
      scope: () => ({ filter: { tenant: "a" }, projection: { name: 0 } }),
    }),
    allowTableRead("people", { scope: () => ({ filter: { tenant: "a" } }) }),
  )
  .allow("words", "runQuery")
  .build();

let driver: BetterSqlite3Driver;
let http: MoostHttp;

beforeAll(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  const space = new DbSpace(() => new SqliteAdapter(driver));
  await space.getTable(WrUser).ensureTable();
  await space.getTable(WrUser).insertMany(ROWS);
  provideDbSpace(space);
});

afterAll(() => {
  clearDbSpaces();
  driver.close();
});

async function boot(roles: string[]) {
  clearGlobalWooks();
  const arbac = new MoostArbac<object, ArbacDbScope>();
  arbac.registerRole(reader);
  http = await bootArbacHttp({
    arbac,
    user: new FakeUserProvider("u1", roles),
    controllers: [UsersController, PeopleController, WordsController],
    authorize: true,
  });
}

async function both(path: string, q: string) {
  const answer = async (res: Response | null) => ({ status: res!.status, body: await res!.json() });
  return {
    get: await answer(await http.request(`/${path}?${q}`)),
    post: await answer(
      await http.request(`/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ q }),
      }),
    ),
  };
}

const PATHS = ["users/query", "users/pages", "people/query", "people/pages"];

describe("reading by POST", () => {
  beforeEach(() => boot(["reader"]));

  it.each(PATHS)("%s: the rows and fields of the rights to read", async (path) => {
    const { get, post } = await both(path, "$sort=id");
    expect(post).toEqual(get);
    expect(post.status).toBe(200);
    expect(JSON.stringify(post.body)).toContain('"id":1');
    expect(JSON.stringify(post.body)).not.toContain('"id":2');
  });

  it("a hidden field is as unknown as by GET", async () => {
    const { get, post } = await both("users/query", "name=ana");
    expect(post).toEqual(get);
    expect(post.status).toBe(400);
  });

  it.each(PATHS)("%s: refused without the right to read", async (path) => {
    await boot(["stranger"]);
    const { get, post } = await both(path, "");
    expect(post).toEqual(get);
    expect(post.status).toBe(403);
  });

  it("without the controllers of Aooth: the right of the GET route is enough, and needed", async () => {
    const query = await both("words/query", "$sort=id");
    expect(query.post).toEqual(query.get);
    expect(query.post.status).toBe(200);
    const pages = await both("words/pages", "");
    expect(pages.post).toEqual(pages.get);
    expect(pages.post.status).toBe(403);
  });
});
