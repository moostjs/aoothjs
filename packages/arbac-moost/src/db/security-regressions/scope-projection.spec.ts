// A scope's `projection` is policy, not a client `$select`: it never trips a
// control gate, the relations it names never reach the `$select`, a requested
// identifier survives it, and nothing it hides comes back in rows or error
// texts. Every rule at the top level and in `$with`, on SQLite and memory.
//
// The join key of a related row is left out of the row assertions where a
// scope hides it: the relation loader reads it, not the scope overlay.
import { DbSpace } from "@atscript/db";
import {
  clearDbSpaces,
  provideDbSpace,
  ReadableController,
  TableController,
} from "@atscript/moost-db";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { loadMemoryAdapter, readerRole } from "../../__testing__/http";
import { ArbacResource } from "../../arbac.decorator";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import { AsArbacDbReadableController } from "../as-arbac-db-readable-controller";
import { RpNote, RpOrg, RpProject, RpTag, RpTask, RpUser } from "./fixtures/rel-fixtures.as";
import { boot, createSpace, type Harness, insertRows, send, TYPES } from "./relations-harness";

type Row = Record<string, any>;
type Grants = Record<string, ArbacDbScope | undefined>;
type Get = (path: string) => Promise<{ status: number; body: any }>;

async function createMemorySpace(): Promise<Pick<Harness, "table" | "close">> {
  const MemoryAdapter = await loadMemoryAdapter();
  const space = new DbSpace(() => new MemoryAdapter());
  for (const t of TYPES) await space.getTable(t as never).ensureTable();
  provideDbSpace(space);
  return { table: (t) => space.getTable(t as never), close: clearDbSpaces };
}

/** Fresh classes per adapter: a controller instance keeps the space it was built in. */
function controllers() {
  @TableController(RpTask, "tasks")
  @ArbacResource("tasks")
  class TasksController extends AsArbacDbController<typeof RpTask> {}

  @ReadableController(RpTask, "tasks-ro")
  @ArbacResource("tasks")
  class TasksReadOnlyController extends AsArbacDbReadableController<typeof RpTask> {}

  @TableController(RpUser, "users")
  @ArbacResource("users")
  class UsersController extends AsArbacDbController<typeof RpUser> {}

  @TableController(RpOrg, "orgs")
  @ArbacResource("orgs")
  class OrgsController extends AsArbacDbController<typeof RpOrg> {}

  @TableController(RpTag, "tags")
  @ArbacResource("tags")
  class TagsController extends AsArbacDbController<typeof RpTag> {}

  @TableController(RpProject, "projects")
  @ArbacResource("projects")
  class ProjectsController extends AsArbacDbController<typeof RpProject> {}

  @TableController(RpNote, "notes")
  @ArbacResource("notes")
  class NotesController extends AsArbacDbController<typeof RpNote> {}

  return [
    TasksController,
    TasksReadOnlyController,
    UsersController,
    OrgsController,
    TagsController,
    ProjectsController,
    NotesController,
  ];
}

const OPEN: Grants = {
  tasks: undefined,
  users: undefined,
  orgs: undefined,
  tags: undefined,
  projects: undefined,
  notes: undefined,
};

/** The same related scope, inherited (the related table's own grant) and declared (`with.<rel>`). */
const bothWays = (
  parent: string,
  rel: string,
  target: string,
  scope: ArbacDbScope,
): Array<[string, Grants]> => [
  ["inherited", { ...OPEN, [target]: scope }],
  ["declared", { ...OPEN, [parent]: { with: { [rel]: scope } }, [target]: undefined }],
];

/** `path` answers 200; the body. */
async function ok(get: Get, path: string): Promise<any> {
  const r = await get(path);
  expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
}

const byId = (rows: Row[], id: number) => rows.find((r) => r.id === id)!;
/** The top-level field names of a row, sorted, without `ignored`. */
const keys = (row: Row, ...ignored: string[]) =>
  Object.keys(row)
    .filter((k) => !ignored.includes(k))
    .toSorted();

describe.each([
  ["sqlite", createSpace],
  ["memory", createMemorySpace],
])("a scope projection is not a client $select (%s)", (_adapter, create) => {
  let h: Pick<Harness, "table" | "close">;
  let classes: ReturnType<typeof controllers>;
  beforeAll(async () => {
    h = await create();
    await insertRows(h);
    classes = controllers();
  });
  afterAll(() => h.close());

  async function bootGet(grants: Grants): Promise<Get> {
    const { http } = await boot([readerRole<ArbacDbScope>("r", grants)], classes, ["r"]);
    return (path) => send(http, "GET", path);
  }

  describe("an exclusion of the join key", () => {
    describe.each([
      ["to-one", "/tasks", "tasks", "owner", "users", "id", ["name", "orgId", "salary", "tenant"]],
      ["to-many", "/projects", "projects", "notes", "notes", "projectId", ["body", "id", "tenant"]],
      ["via", "/tasks", "tasks", "tags", "tags", "id", ["name", "tenant"]],
    ] as const)("%s", (_kind, path, parent, rel, target, key, visible) => {
      const cases = bothWays(parent, rel, target, { projection: { [key]: 0 } });
      it.each(cases)("%s: the relation loads, rows come without the key", async (_l, grants) => {
        const get = await bootGet(grants);
        const loaded = [
          byId(await ok(get, `${path}/query?$with=${rel}`), 1),
          byId((await ok(get, `${path}/pages?$with=${rel}`)).data, 1),
          await ok(get, `${path}/one/1?$with=${rel}`),
        ];
        for (const row of loaded) {
          const related: Row[] = [row[rel]].flat();
          expect(related).toHaveLength(1);
          expect(keys(related[0])).toEqual(visible);
        }
      });
    });
  });

  describe("an inclusion naming a relation", () => {
    const NAMES = [
      { title: 1, owner: 1 },
      { title: 1, "owner.name": 1 },
    ] as const;

    it.each(NAMES)("top level %j: reads work, the relation loads", async (projection) => {
      const get = await bootGet({ ...OPEN, tasks: { projection } });
      for (const base of ["/tasks", "/tasks-ro"]) {
        for (const query of ["", "$select=title", "$select=-id"]) {
          for (const row of await ok(get, `${base}/query?${query}`)) {
            expect(keys(row), query).toEqual(["id", "title"]);
          }
        }
        expect(keys(await ok(get, `${base}/one/1`))).toEqual(["id", "title"]);
        expect((await get(`${base}/one/99`)).status).toBe(404);
        expect(await ok(get, `${base}/query?$count`)).toBe(3);
        expect((await ok(get, `${base}/pages`)).count).toBe(3);
        const row = byId(await ok(get, `${base}/query?$with=owner`), 1);
        expect(keys(row)).toEqual(["id", "owner", "title"]);
        expect(row.owner).toMatchObject({ id: 1, name: "alice" });
      }
    });

    it.each([
      ["inherited", { ...OPEN, users: { projection: { name: 1, org: 1 } } }],
      ["inherited, a path below", { ...OPEN, users: { projection: { name: 1, "org.name": 1 } } }],
      ["declared", { ...OPEN, tasks: { with: { owner: { projection: { name: 1, org: 1 } } } } }],
    ] satisfies Array<[string, Grants]>)(
      "in $with, %s: the related rows and the next level load",
      async (_label, grants) => {
        const get = await bootGet(grants);
        const flat = byId(await ok(get, "/tasks/query?$with=owner"), 1);
        expect(keys(flat.owner, "id")).toEqual(["name"]);
        const deep = byId(await ok(get, "/tasks/query?$with=owner($with=org)"), 1);
        expect(keys(deep.owner, "id", "orgId")).toEqual(["name", "org"]);
        expect(deep.owner.org).toMatchObject({ id: 1, name: "orgA" });
        expect((await get("/tasks/one/99?$with=owner")).status).toBe(404);
      },
    );

    it("naming only relations shows the identifiers, never every field", async () => {
      const top = await bootGet({ ...OPEN, tasks: { projection: { owner: 1 } } });
      for (const row of await ok(top, "/tasks/query")) expect(keys(row)).toEqual(["id"]);
      expect(await ok(top, "/tasks/one/1")).toEqual({ id: 1 });
      const joined = byId(await ok(top, "/tasks/query?$with=owner"), 1);
      expect(keys(joined)).toEqual(["id", "owner"]);
      expect(joined.owner).toMatchObject({ name: "alice" });
      for (const [label, grants] of [
        ...bothWays("tasks", "owner", "users", { projection: { org: 1 } }),
        ...bothWays("tasks", "owner", "users", { projection: { "org.name": 1 } }),
      ]) {
        const get = await bootGet(grants);
        const { owner } = byId(await ok(get, "/tasks/query?$with=owner"), 1);
        expect(owner, label).toEqual({ id: 1 });
      }
    });

    it("an exclusion naming a relation hides it, and only it", async () => {
      const get = await bootGet({ ...OPEN, users: { projection: { org: 0 } } });
      const { owner } = byId(await ok(get, "/tasks/query?$with=owner"), 1);
      expect(keys(owner)).toEqual(["id", "name", "orgId", "salary", "tenant"]);
      const hidden = await get("/tasks/query?$with=owner($with=org)");
      const unknown = await get("/tasks/query?$with=owner($with=zzz)");
      expect(hidden.status).toBe(400);
      expect(JSON.stringify(hidden.body).replaceAll("org", "zzz")).toBe(
        JSON.stringify(unknown.body),
      );
    });

    it("hidden fields and relations answer like nonexistent ones", async () => {
      const get = await bootGet({
        ...OPEN,
        tasks: { projection: { title: 1, owner: 1 } },
        users: { projection: { name: 1 } },
      });
      for (const [hidden, query] of [
        ["tenant", (n: string) => `$select=${n}`],
        ["tenant", (n: string) => `$select=title,${n}`],
        ["tenant", (n: string) => `$select=-${n}`],
        ["profile", (n: string) => `$select=${n}`],
        ["tags", (n: string) => `$select=${n}`],
        ["tags", (n: string) => `$with=${n}`],
        ["salary", (n: string) => `$with=owner($select=${n})`],
        ["salary", (n: string) => `$with=owner($select=name,${n})`],
        ["salary", (n: string) => `$with=owner($select=-${n})`],
        ["org", (n: string) => `$with=owner($select=${n})`],
        ["org", (n: string) => `$with=owner($with=${n})`],
        ["org", (n: string) => `$with=owner($with=${n}($select=budget))`],
      ] as const) {
        const path = `/tasks/query?${query(hidden)}`;
        const r = await get(path);
        const none = await get(`/tasks/query?${query("zzz")}`);
        expect(r.status, path).toBe(400);
        expect(JSON.stringify(r.body).replaceAll(hidden, "zzz"), path).toBe(
          JSON.stringify(none.body),
        );
      }
    });
  });

  describe("control gates judge what the client sent", () => {
    const GATED: ArbacDbScope = {
      projection: { name: 1, tenant: 1 },
      controls: { $select: false, $sort: false, $limit: false, $skip: false },
    };

    it.each(bothWays("tasks", "owner", "users", GATED))(
      "%s: $with loads; a client control is still a 403",
      async (_label, grants) => {
        const get = await bootGet(grants);
        const { owner } = byId(await ok(get, "/tasks/query?$with=owner"), 1);
        expect(keys(owner, "id")).toEqual(["name", "tenant"]);
        for (const [control, query] of [
          ["$select", "$select=name"],
          ["$select", "$select=id"],
          ["$select", "$select=-name"],
          ["$select", "$select=name,-tenant"],
          ["$sort", "$sort=name"],
          ["$limit", "$limit=1"],
          ["$skip", "$skip=1"],
        ]) {
          const r = await get(`/tasks/query?$with=owner(${query})`);
          expect(r.status, query).toBe(403);
          expect(r.body.params, query).toEqual({ control });
        }
      },
    );

    it("a nested level", async () => {
      const get = await bootGet({
        ...OPEN,
        orgs: { projection: { name: 1 }, controls: { $select: false } },
      });
      const { owner } = byId(await ok(get, "/tasks/query?$with=owner($with=org)"), 1);
      expect(keys(owner.org, "id")).toEqual(["name"]);
      const r = await get("/tasks/query?$with=owner($with=org($select=name))");
      expect(r.status).toBe(403);
    });

    it("the top level", async () => {
      const get = await bootGet({ ...OPEN, users: GATED });
      for (const path of ["/users/query", "/users/pages", "/users/one/1"]) {
        await ok(get, path);
        expect((await get(`${path}?$select=name`)).status, path).toBe(403);
      }
      expect((await get("/users/query?$limit=1")).status).toBe(403);
    });
  });

  describe("a client $select under a projection", () => {
    it.each([
      ["an inclusion", { title: 1, owner: 1 }],
      ["an exclusion", { id: 0, title: 0 }],
    ] satisfies Array<[string, ArbacDbScope["projection"]]>)(
      "$select=id reads only the identifier (%s)",
      async (_label, projection) => {
        const get = await bootGet({ ...OPEN, tasks: { projection } });
        for (const row of await ok(get, "/tasks/query?$select=id"))
          expect(keys(row)).toEqual(["id"]);
        expect(await ok(get, "/tasks/one/1?$select=id")).toEqual({ id: 1 });
        expect((await ok(get, "/tasks/pages?$select=id")).data[0]).toEqual({ id: 1 });
      },
    );

    it.each([
      ...bothWays("tasks", "owner", "users", { projection: { name: 1 } }),
      ...bothWays("tasks", "owner", "users", { projection: { id: 0, salary: 0 } }),
    ])("%s: $with=owner($select=id) reads only the identifier", async (_label, grants) => {
      const get = await bootGet(grants);
      const owner = async (query: string) =>
        byId(await ok(get, `/tasks/query?$with=owner(${query})`), 1).owner;
      expect(await owner("$select=id")).toEqual({ id: 1 });
      expect(await owner("$select=id,name")).toEqual({ id: 1, name: "alice" });
    });

    it("a $select that leaves no field reads the identifiers, not the whole scope", async () => {
      const top = await bootGet({ ...OPEN, tasks: { projection: { title: 1, tenant: 1 } } });
      expect(await ok(top, "/tasks/one/1?$select=-title,-tenant")).toEqual({ id: 1 });
      // A visible object whose every child is hidden.
      const hollow = await bootGet({
        ...OPEN,
        tasks: { projection: { "profile.name": 0, "profile.tenant": 0 } },
      });
      expect(await ok(hollow, "/tasks/one/1?$select=profile")).toEqual({ id: 1 });
      const related = await bootGet({ ...OPEN, users: { projection: { name: 1 } } });
      const row = await ok(related, "/tasks/one/1?$with=owner($select=-name)");
      expect(row.owner).toEqual({ id: 1 });
    });

    it("mixing include and exclude is the 400 a caller without a projection gets", async () => {
      const paths = [
        "/tasks/query?$with=owner($select=name,-id)",
        "/tasks/query?$with=owner($select=-id,name)",
        "/tasks/one/1?$with=owner($select=name,-id)",
        "/tasks/query?$with=owner($with=org($select=name,-id))",
        "/tasks/query?$select=title,-id",
        "/tasks/one/1?$select=title,-id",
      ];
      const open = await bootGet(OPEN);
      const expected = await Promise.all(paths.map(open));
      const get = await bootGet({
        ...OPEN,
        tasks: { projection: { title: 1, owner: 1 } },
        users: { projection: { name: 1, org: 1 } },
        orgs: { projection: { name: 1 } },
      });
      for (const [i, path] of paths.entries()) {
        expect(expected[i].status, path).toBe(400);
        expect(await get(path), path).toEqual(expected[i]);
      }
      // Naming a hidden field changes nothing.
      const hidden = await get("/tasks/query?$with=owner($select=salary,-id)");
      const unknown = await get("/tasks/query?$with=owner($select=nope,-id)");
      expect(hidden).toEqual(unknown);
      expect(hidden.status).toBe(400);
    });
  });
});
