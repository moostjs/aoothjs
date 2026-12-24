import { DbError, DbSpace } from "@atscript/db";
import { clearDbSpaces, provideDbSpace, TableController } from "@atscript/moost-db";
import { ValidatorError } from "@atscript/typescript/utils";
import { clearGlobalWooks, createLogger } from "moost";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { bootArbacHttp } from "../__testing__/arbac-http";
import { loadMemoryAdapter, request } from "../__testing__/http";
import { FakeUserProvider } from "../__testing__/user-provider";
import { ArbacResource } from "../arbac.decorator";
import { MoostArbac } from "../moost-arbac";
import { PolOrg, PolTask, PolUser } from "./__test__/fixtures/read-policy.as";
import { AsArbacDbController } from "./as-arbac-db-controller";

// WHY: moost-db answers a `DbError` / `ValidatorError` with its own status and text. One that
// comes from loading the CALLER's roles says nothing about the request, and its text (tables,
// fields, keys of the user store) is not the client's.

@TableController(PolTask, "guarded-tasks")
@ArbacResource("tasks")
class TasksController extends AsArbacDbController<typeof PolTask> {}

beforeAll(async () => {
  const MemoryAdapter = await loadMemoryAdapter();
  const space = new DbSpace(() => new MemoryAdapter());
  for (const table of [PolOrg, PolUser, PolTask]) {
    await space.getTable(table as never).ensureTable();
  }
  provideDbSpace(space);
});
beforeEach(() => clearGlobalWooks());
afterAll(() => clearDbSpaces());

const entry = (message: string) => [{ path: "secretField", message }];
const errors: Array<[string, () => Error]> = [
  ["INVALID_QUERY", () => new DbError("INVALID_QUERY", entry("unknown field in app_users"))],
  ["LOCK_TIMEOUT", () => new DbError("LOCK_TIMEOUT", entry("lock on app_users"))],
  ["a ValidatorError", () => new ValidatorError(entry("bad app_users row"))],
  ["a plain error", () => new Error("app_users: ECONNREFUSED")],
];

describe.each([
  ["with the authorize interceptor", true],
  ["with the controller's own check alone", false],
])("a failing role load on a DB controller, %s", (_, authorize) => {
  it.each(errors)("%s is a neutral 500, its cause logged", async (_name, error) => {
    const logs: string[] = [];
    const arbac = new MoostArbac<object, object>();
    arbac.registerRole({ id: "r", rules: [{ resource: "tasks", action: "*" }] });
    const http = await bootArbacHttp({
      arbac,
      user: Object.assign(new FakeUserProvider("u1", ["r"]), {
        getRoles: () => Promise.reject(error()),
      }),
      controllers: [TasksController],
      authorize,
      logger: createLogger({
        level: 99,
        transports: [({ messages }) => void logs.push(messages.join(" "))],
      }),
    });
    for (const path of ["/guarded-tasks/query", "/guarded-tasks/meta"]) {
      logs.length = 0;
      const res = await request(http, "GET", path);
      expect(res.status, res.text).toBe(500);
      expect(res.body).toMatchObject({ statusCode: 500, message: "Internal Server Error" });
      expect(res.text).not.toMatch(/app_users|secretField/);
      expect(logs.join("\n")).toContain("app_users");
    }
  });
});
