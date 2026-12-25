// A scope that says nothing the DB layer understands must not read as "no
// restriction": `{ dept }` or a misspelled `{ filtr }` has no `filter`, and a
// promise has no keys at all.
import {
  allowTableAction,
  allowTableRead,
  allowTableWrite,
  defineRole,
  TABLE_READ_ACTIONS,
} from "@aooth/arbac";
import type { TArbacRole } from "@aooth/arbac-core";
import { DbAction, DbActionID, TableController } from "@atscript/moost-db";
import { Get, type MoostHttp, Post } from "@moostjs/event-http";
import { clearGlobalWooks, Controller, createLogger, Inherit, Moost } from "moost";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { bootArbacHttp } from "../../__testing__/arbac-http";
import { listFieldRule } from "../../__testing__/scope-fields";
import { FakeUserProvider } from "../../__testing__/user-provider";
import { useArbac } from "../../arbac.composables";
import { ArbacAction, ArbacResource } from "../../arbac.decorator";
import { MoostArbac } from "../../moost-arbac";
import { AsArbacDbController } from "../as-arbac-db-controller";
import { AsArbacJsonValueHelpController } from "../as-arbac-value-help-controller";
import { useArbacDbScope } from "../use-arbac-db-scope";
import { RpTask, RpUser } from "./fixtures/rel-fixtures.as";
import { createSpace, type Harness, one, seed, send } from "./relations-harness";

type AnyScope = Record<string, unknown>;

@TableController(RpTask, "tasks")
@ArbacResource("tasks")
class TasksController extends AsArbacDbController<typeof RpTask> {
  @Post("actions/touch")
  @DbAction("touch", { label: "Touch" })
  touch(@DbActionID() id: unknown) {
    return { id };
  }

  @Get("report")
  report() {
    return { scopes: useArbac().getScopes() };
  }
}

@TableController(RpUser, "users")
@ArbacResource("users")
class UsersController extends AsArbacDbController<typeof RpUser> {}

@Inherit()
@Controller("user-help")
@ArbacResource("user-help")
class UserHelpController extends AsArbacJsonValueHelpController {
  constructor(app: Moost) {
    super(RpUser, [{ id: 1, name: "alice" }] as never, app, "user-help");
  }
}

@Controller("app")
@ArbacResource("tasks")
class AppController {
  @Get("scopes")
  @ArbacAction("query")
  scopes() {
    return useArbac().getScopes();
  }

  @Get("filter")
  @ArbacAction("query")
  async filter() {
    return (await useArbacDbScope()).filter();
  }
}

let h: Harness;
let logs: string[];
async function bootAs(
  role: TArbacRole<object, AnyScope>,
  opts: { authorize?: boolean; arbac?: MoostArbac<object, AnyScope> } = {},
): Promise<MoostHttp> {
  clearGlobalWooks();
  logs = [];
  const arbac = opts.arbac ?? new MoostArbac<object, AnyScope>();
  arbac.registerRole(role);
  return bootArbacHttp({
    arbac,
    user: new FakeUserProvider("u1", ["r"]),
    controllers: [TasksController, UsersController, UserHelpController, AppController],
    authorize: opts.authorize ?? true,
    logger: createLogger({
      level: 99,
      transports: [({ messages }) => void logs.push(messages.join(" "))],
    }),
  });
}

const role = (...privileges: Array<ReturnType<typeof allowTableRead<object, AnyScope>>>) =>
  defineRole<object, AnyScope>()
    .id("r")
    .use(...privileges)
    .build();

async function expectNeutral500(http: MoostHttp, method: string, path: string, body?: unknown) {
  const res = await send(http, method, path, body);
  expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(500);
  expect(res.body).toMatchObject({ statusCode: 500, message: "Internal Server Error" });
}

beforeAll(async () => {
  h = await createSpace();
});
afterAll(() => h.close());
beforeEach(() => seed(h));

describe.each([
  ["with the authorize interceptor", true],
  ["with the controller's own check alone", false],
])("a scope key nobody registered, %s", (_, authorize) => {
  it("is a neutral 500 on every route, each time, and nothing is written", async () => {
    // One constant object: a memo per scope object must not let the second request through.
    const scope = { [`dept${authorize}`]: "sales" };
    const http = await bootAs(
      role(
        allowTableWrite("tasks", { scope: () => scope }),
        allowTableAction("tasks", "touch", { scope: () => scope }),
      ),
      { authorize },
    );
    for (const path of ["query", "query", "pages", "one/1", "meta"]) {
      await expectNeutral500(http, "GET", `/tasks/${path}`);
    }
    await expectNeutral500(http, "PATCH", "/tasks", { id: 2, title: "pwned" });
    await expectNeutral500(http, "DELETE", "/tasks/2");
    await expectNeutral500(http, "POST", "/tasks/actions/touch", { ids: { id: 2 } });
    expect((await one(h, RpTask, { id: 2 })).title).toBe("taskB");
    const log = logs.join("\n");
    expect(log).toContain(`"dept${authorize}"`);
    expect(log).toContain('resource "tasks", action "query"');
    expect(log).toContain("registerScopeFields");
  });
});

describe("where a scope of a DB controller is read", () => {
  it("next to a known key, and below `with`", async () => {
    for (const scope of [{ filter: {}, filtr: { id: 1 } }, { with: { owner: { filtr: {} } } }]) {
      await expectNeutral500(
        await bootAs(role(allowTableRead("tasks", { scope: () => scope }))),
        "GET",
        "/tasks/query",
      );
    }
  });

  it("a route of the app's own on a DB controller", async () => {
    const http = await bootAs(
      defineRole<object, AnyScope>()
        .id("r")
        .allow("tasks", "report", () => ({ dept: "sales" }))
        .build(),
    );
    await expectNeutral500(http, "GET", "/tasks/report");
  });

  it("the grant on a related table that `$with` reads", async () => {
    const http = await bootAs(
      role(allowTableRead("tasks"), allowTableRead("users", { scope: () => ({ dept: "sales" }) })),
    );
    expect((await send(http, "GET", "/tasks/query")).status).toBe(200);
    await expectNeutral500(http, "GET", "/tasks/query?$with=owner");
  });

  it("a value-help controller", async () => {
    const rule = (action: string, scope: AnyScope) =>
      defineRole<object, AnyScope>()
        .id("r")
        .allow("user-help", action, () => scope)
        .build();
    const open = await bootAs(rule("*", { filter: { id: 1 } }));
    expect((await send(open, "GET", "/user-help/query")).status).toBe(200);
    await expectNeutral500(await bootAs(rule("*", { dept: "sales" })), "GET", "/user-help/query");
  });
});

// WHY: `filter()` answered `{}` for `{ dept }` — "no restriction" for the query of the app's own.
describe.each([true, false])(
  "useArbacDbScope() on a plain controller, authorize %s",
  (authorize) => {
    it("refuses a key nobody registered, each time", async () => {
      const key = `team${authorize}`;
      const http = await bootAs(
        role(allowTableRead("tasks", { scope: () => ({ [key]: "sales" }) })),
        { authorize },
      );
      await expectNeutral500(http, "GET", "/app/filter");
      await expectNeutral500(http, "GET", "/app/filter");
      expect(logs.join("\n")).toContain(`has the key "${key}"`);
    });

    it("reads a registered key and a filter", async () => {
      const arbac = new MoostArbac<object, AnyScope>().registerScopeFields({
        teams: listFieldRule("teams", "tenant"),
      });
      const scope = () => ({ teams: ["a"], filter: { id: 1 } });
      const http = await bootAs(role(allowTableRead("tasks", { scope })), { arbac, authorize });
      const res = await send(http, "GET", "/app/filter");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ $and: [{ id: 1 }, { tenant: { $in: ["a"] } }] });
    });
  },
);

describe("what goes on", () => {
  it("a registered key, and a key without a value", async () => {
    const arbac = new MoostArbac<object, AnyScope>().registerScopeFields({
      teams: listFieldRule("teams", "tenant"),
    });
    const http = await bootAs(
      role(allowTableRead("tasks", { scope: () => ({ teams: ["a"], dept: undefined }) })),
      { arbac },
    );
    const res = await send(http, "GET", "/tasks/query?$sort=id");
    expect(res.body.map((r: { id: number }) => r.id)).toEqual([1, 3]);
  });

  it("any scope outside of the DB controllers that no DB helper reads", async () => {
    const http = await bootAs(role(allowTableRead("tasks", { scope: () => ({ dept: "sales" }) })));
    const res = await send(http, "GET", "/app/scopes");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ dept: "sales" }]);
  });
});

it("an async scope function is a neutral 500, its cause logged", async () => {
  const http = await bootAs(
    role(allowTableRead("tasks", { scope: (async () => ({ filter: { tenant: "a" } })) as never })),
  );
  for (const action of TABLE_READ_ACTIONS.slice(0, 2)) {
    await expectNeutral500(http, "GET", `/tasks/${action}`);
    expect(logs.join("\n")).toContain(
      `Scope for resource "tasks", action "${action}" is a promise: a scope function must not be async`,
    );
  }
});
