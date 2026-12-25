// `projection: { secrt: 0 }` hides nothing. It is allowed (a rule for `*` may
// name a field only some tables have), so the log has to say it.
import { allowTableRead, defineRole } from "@aooth/arbac";
import type { TArbacRole } from "@aooth/arbac-core";
import { TableController } from "@atscript/moost-db";
import type { MoostHttp } from "@moostjs/event-http";
import { clearGlobalWooks, Controller, createLogger, Inherit, Moost } from "moost";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { bootArbacHttp } from "../../__testing__/arbac-http";
import { FakeUserProvider } from "../../__testing__/user-provider";
import { ArbacResource } from "../../arbac.decorator";
import { MoostArbac } from "../../moost-arbac";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import { AsArbacJsonValueHelpController } from "../as-arbac-value-help-controller";
import { RpTag, RpTask, RpUser } from "./fixtures/rel-fixtures.as";
import { createSpace, type Harness, seed, send } from "./relations-harness";

@TableController(RpTask, "tasks")
@ArbacResource("tasks")
class TasksController extends AsArbacDbController<typeof RpTask> {}

@TableController(RpUser, "users")
@ArbacResource("users")
class UsersController extends AsArbacDbController<typeof RpUser> {}

@TableController(RpTag, "tags")
@ArbacResource("tags")
class TagsController extends AsArbacDbController<typeof RpTag> {}

@Inherit()
@Controller("user-help")
@ArbacResource("user-help")
class UserHelpController extends AsArbacJsonValueHelpController {
  constructor(app: Moost) {
    super(RpUser, [{ id: 1, name: "alice" }] as never, app, "user-help");
  }
}

let h: Harness;
let logs: string[];
const warnings = () => logs.filter((l) => l.includes("projection"));

async function bootAs(role: TArbacRole<object, ArbacDbScope>): Promise<MoostHttp> {
  clearGlobalWooks();
  logs = [];
  const arbac = new MoostArbac<object, ArbacDbScope>();
  arbac.registerRole(role);
  return bootArbacHttp({
    arbac,
    user: new FakeUserProvider("u1", ["r"]),
    controllers: [TasksController, UsersController, TagsController, UserHelpController],
    authorize: true,
    logger: createLogger({
      level: 99,
      transports: [({ messages }) => void logs.push(messages.join(" "))],
    }),
  });
}

const reader = (resource: string, scope: ArbacDbScope) =>
  defineRole<object, ArbacDbScope>()
    .id("r")
    .use(allowTableRead<object, ArbacDbScope>(resource, { scope: () => scope }))
    .build();

beforeAll(async () => {
  h = await createSpace();
});
afterAll(() => h.close());
beforeEach(() => seed(h));

// One warning per table and field: each test misspells fields of its own.
describe("a projection field the table does not have", () => {
  it("is warned about once per table and field, and refuses nothing", async () => {
    const http = await bootAs(reader("tasks", { projection: { titel: 0, "profile.nmae": 0 } }));
    for (const path of ["query", "query", "one/1", "meta"]) {
      expect((await send(http, "GET", `/tasks/${path}`)).status, path).toBe(200);
    }
    expect(warnings()).toHaveLength(2);
    expect(warnings()[0]).toContain(
      'A scope\'s projection names "titel", which is no field of "rp_tasks"',
    );
    expect(warnings()[1]).toContain('"profile.nmae"');
  });

  it("is warned about per table for a rule of several tables", async () => {
    const http = await bootAs(reader("*", { projection: { salary: 0 } }));
    for (const path of ["/users/query", "/tasks/query", "/tags/query", "/tasks/query"]) {
      expect((await send(http, "GET", path)).status, path).toBe(200);
    }
    // `rp_users` has it.
    expect(warnings().map((w) => /"(rp_\w+)"/.exec(w)?.[1])).toEqual(["rp_tasks", "rp_tags"]);
  });

  it("below a relation, by a `with` sub-scope", async () => {
    const http = await bootAs(
      reader("tasks", {
        with: {
          owner: { projection: { pasword: 0 }, with: { org: { projection: { bugdet: 0 } } } },
        },
      }),
    );
    expect((await send(http, "GET", "/tasks/query")).status).toBe(200);
    expect(
      warnings().map((w) => /names "([\w.]+)", which is no field of "(\w+)"/.exec(w)?.slice(1)),
    ).toEqual([
      ["pasword", "rp_users"],
      ["bugdet", "rp_orgs"],
    ]);
  });

  it("on the grant of a related table that `$with` reads", async () => {
    const http = await bootAs(
      defineRole<object, ArbacDbScope>()
        .id("r")
        .use(
          allowTableRead("tasks"),
          allowTableRead<object, ArbacDbScope>("users", {
            scope: () => ({ projection: { salry: 0, salary: 0 } }),
          }),
        )
        .build(),
    );
    // WHY: the exclusion becomes the relation's `$select`, which moost-db checks:
    // the client got a 400 for a name it never sent.
    for (const path of ["query?$with=owner", "query?$with=owner", "one/1?$with=owner"]) {
      const res = await send(http, "GET", `/tasks/${path}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const { owner } = Array.isArray(res.body) ? res.body[0] : res.body;
      expect(owner).toHaveProperty("name");
      expect(owner).not.toHaveProperty("salary");
    }
    const asked = await send(http, "GET", "/tasks/query?$with=owner($select=salry)");
    expect(asked.status, "the client's own unknown name").toBe(400);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('"salry", which is no field of "rp_users"');
  });

  it("in a list of allowed fields of a related table: the rest of the list counts", async () => {
    const owner = async (projection: Record<string, 1>) => {
      const http = await bootAs(reader("tasks", { with: { owner: { projection } } }));
      const res = await send(http, "GET", "/tasks/one/1?$with=owner");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return Object.keys(res.body.owner).toSorted();
    };
    expect(await owner({ name: 1, nick1: 1 })).toEqual(["id", "name"]);
    // Nothing left: the identifiers, never the whole row.
    expect(await owner({ nick2: 1 })).toEqual(["id"]);
  });

  it("on a value-help controller", async () => {
    const http = await bootAs(reader("user-help", { projection: { slary: 0 } }));
    expect((await send(http, "GET", "/user-help/query")).status).toBe(200);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('"slary"');
  });

  it("no warning for the fields, parts and relations a table has", async () => {
    const http = await bootAs(
      reader("tasks", {
        projection: { tenant: 0, profile: 0, "profile.name": 0, tags: 0 },
        with: { owner: { projection: { password: 0, salary: 0 } } },
      }),
    );
    expect((await send(http, "GET", "/tasks/query?$with=owner")).status).toBe(200);
    expect(warnings()).toEqual([]);
  });
});

// `{ "owner.salary": 0 }` reads as "hide the owner's salary", but the rows of a
// relation follow `with` or the grant on their own table: it hid nothing.
describe("an exclusion below a relation", () => {
  const refused: Array<[string, ArbacDbScope, string]> = [
    [
      "one relation deep",
      { projection: { "owner.salary": 0 } },
      "with: { owner: { projection: { salary: 0 } } }",
    ],
    [
      "two relations deep",
      { projection: { "owner.org.budget": 0 } },
      "with: { owner: { with: { org: { projection: { budget: 0 } } } } }",
    ],
    [
      "in a sub-scope",
      { with: { owner: { projection: { "org.name": 0 } } } },
      "with: { org: { projection: { name: 0 } } }",
    ],
  ];
  it.each(refused)("%s is a neutral 500, the log says how to write it", async (_, scope, hint) => {
    const http = await bootAs(reader("tasks", scope));
    for (const path of ["query", "query?$with=owner", "one/1", "meta"]) {
      const res = await send(http, "GET", `/tasks/${path}`);
      expect(res.status, path).toBe(500);
      expect(res.body).toMatchObject({ message: "Internal Server Error" });
    }
    const log = logs.join("\n");
    expect(log).toContain('The scope for resource "tasks", action "query"');
    expect(log).toContain(hint);
  });

  it("on the grant of a related table: only what reads it", async () => {
    const http = await bootAs(
      defineRole<object, ArbacDbScope>()
        .id("r")
        .use(
          allowTableRead("tasks"),
          allowTableRead<object, ArbacDbScope>("users", {
            scope: () => ({ projection: { "org.name": 0 } }),
          }),
        )
        .build(),
    );
    expect((await send(http, "GET", "/tasks/query")).status).toBe(200);
    expect((await send(http, "GET", "/tasks/query?$with=owner")).status).toBe(500);
  });

  it("the relation itself may be excluded, and an allowed path below it lets it load", async () => {
    const scopes: ArbacDbScope[] = [
      { projection: { owner: 0 } },
      { projection: { id: 1, "owner.name": 1 } },
    ];
    for (const scope of scopes) {
      const http = await bootAs(reader("tasks", scope));
      expect((await send(http, "GET", "/tasks/query")).status).toBe(200);
      expect(warnings()).toEqual([]);
    }
  });
});
