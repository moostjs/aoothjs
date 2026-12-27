// Shared harness for the write-permission regressions: every table of
// fixtures/write-fixtures.as on SQLite, the in-memory document adapter or a
// real MongoDB, one role `r` with the grants of a test, and what each request changed in the
// WHOLE database — not only in the row it names.
import { allowTableOps, allowTableRead, defineRole } from "@aooth/arbac";
import { DbSpace } from "@atscript/db";
import type { BaseDbAdapter } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { MongoAdapter } from "@atscript/db-mongo";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { clearDbSpaces, provideDbSpace, TableController } from "@atscript/moost-db";
import type { MoostHttp } from "@moostjs/event-http";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import { getMoostInfact } from "moost";
import { afterAll, beforeAll } from "vite-plus/test";

import { loadMemoryAdapter } from "../../__testing__/http";
import { ArbacResource } from "../../arbac.decorator";
import { type ArbacDbScope, AsArbacDbController } from "../as-arbac-db-controller";
import {
  WfAuthor,
  WfBook,
  WfBookRow,
  WfCountry,
  WfDoc,
  WfDocRow,
  WfGroup,
  WfMember,
  WfReading,
  WfShelf,
} from "./fixtures/write-fixtures.as";
import { boot, send } from "./relations-harness";

export type Kind = "sqlite" | "memory" | "mongo";
export const KINDS: Kind[] = ["sqlite", "memory", "mongo"];
/** The adapters with views. */
export const VIEW_KINDS: Kind[] = ["sqlite", "mongo"];

let mongo: { server: MongoMemoryServer; client: MongoClient } | undefined;
beforeAll(async () => {
  const server = await MongoMemoryServer.create();
  mongo = { server, client: new MongoClient(server.getUri()) };
}, 60_000);
afterAll(async () => {
  await mongo?.client.close();
  await mongo?.server.stop();
}, 60_000);

const TABLES: Record<string, unknown> = {
  WfDoc,
  WfCountry,
  WfAuthor,
  WfShelf,
  WfBook,
  WfGroup,
  WfMember,
  WfReading,
};
const VIEWS = [WfDocRow, WfBookRow];

const SEED: Record<string, object[]> = {
  WfDoc: [1, 2].map((id) => ({
    id,
    name: `d${id}`,
    owner: "boss",
    code: `c${id}`,
    level: "gold",
    note: `n${id}`,
    info: { a: `A${id}`, b: `B${id}` },
    strict: { a: `SA${id}`, b: `SB${id}` },
    def: { a: `DA${id}`, b: `DB${id}` },
    settings: { theme: "dark", size: id },
    labels: ["x", "y"],
    secret: `s${id}`,
    pin: `pin${id}`,
    token: `tok${id}`,
    origin: "web",
  })),
  WfCountry: [
    { id: 1, name: "NL" },
    { id: 2, name: "FR" },
  ],
  WfAuthor: [
    { id: 1, name: "me", role: "user", countryId: 1 },
    { id: 2, name: "other", role: "admin", countryId: 2, mentorId: 1 },
    { id: 3, name: "third", role: "admin" },
  ],
  WfShelf: [{ id: 1, label: "top" }],
  WfBook: [
    { id: 1, title: "mine", authorId: 1, editorId: 2 },
    { id: 2, title: "theirs", authorId: 2, editorId: 1 },
    { id: 3, title: "loose", authorId: 1 },
  ],
  WfGroup: [
    { id: 1, title: "g1" },
    { id: 2, title: "g2" },
  ],
  WfMember: [
    { authorId: 1, groupId: 1 },
    { authorId: 2, groupId: 1 },
    { authorId: 3, groupId: 2 },
  ],
};

function controller(type: unknown, name: string) {
  @TableController(type as never, name)
  @ArbacResource(name)
  class WriteController extends AsArbacDbController<any> {}
  return WriteController;
}

const TABLE_CONTROLLERS = [
  controller(WfDoc, "docs"),
  controller(WfAuthor, "authors"),
  controller(WfBook, "books"),
  controller(WfGroup, "groups"),
  controller(WfReading, "readings"),
];
const VIEW_CONTROLLERS = [controller(WfDocRow, "doc-rows"), controller(WfBookRow, "book-rows")];

/** Per resource: the scope of its reads (`false` = no read grant) and of every write op. */
export type Grants = Record<string, { read?: ArbacDbScope | false; write?: ArbacDbScope }>;

/** What a request changed: per row `Table#id`, the changed fields' new values, `"new"` or `"gone"`. */
export type Changes = Record<string, Record<string, unknown> | "new" | "gone">;

export interface World {
  table: (type: unknown) => any;
  boot: (grants: Grants, controllers?: unknown[]) => Promise<void>;
  send: (
    method: string,
    path: string,
    body?: unknown,
  ) => Promise<{ status: number; body: any; changes: Changes }>;
  close: () => void;
}

export async function openWorld(kind: Kind): Promise<World> {
  clearDbSpaces();
  const encryption = { defaultKeyId: "k", keys: { k: Buffer.alloc(32, 7).toString("base64") } };
  let driver: BetterSqlite3Driver | undefined;
  let create: () => BaseDbAdapter;
  if (kind === "sqlite") {
    const db = new BetterSqlite3Driver(":memory:");
    driver = db;
    create = () => new SqliteAdapter(db);
  } else if (kind === "mongo") {
    const { client } = mongo!;
    const db = client.db("write_harness");
    await db.dropDatabase();
    create = () => new MongoAdapter(db, client);
  } else {
    const MemoryAdapter = await loadMemoryAdapter();
    create = () => new MemoryAdapter();
  }
  const space = new DbSpace(create, { encryption });
  const table = (type: unknown) => space.getTable(type as never) as any;
  if (kind === "mongo") {
    await new SchemaSync(space).run([...Object.values(TABLES), ...VIEWS] as never);
  } else {
    for (const type of Object.values(TABLES)) await table(type).ensureTable();
    if (kind === "sqlite") await new SchemaSync(space).run(VIEWS);
  }
  provideDbSpace(space);
  for (const [name, rows] of Object.entries(SEED)) {
    for (const row of rows) await table(TABLES[name]).insertOne(structuredClone(row));
  }
  for (const id of [1, 2]) await table(WfDoc).updateOne({ id, stage: "live" });

  const snapshot = async () => {
    const out = new Map<string, Record<string, unknown>>();
    for (const [name, type] of Object.entries(TABLES)) {
      for (const row of await table(type).findMany({ filter: {}, controls: {} })) {
        out.set(`${name}#${row.id}`, plain(row));
      }
    }
    return out;
  };
  let http: MoostHttp;
  return {
    table,
    close: () => {
      clearDbSpaces();
      driver?.close();
    },
    boot: async (grants, controllers) => {
      getMoostInfact()._cleanup();
      let role = defineRole<object, ArbacDbScope>().id("r");
      for (const [resource, { read, write }] of Object.entries(grants)) {
        if (read !== false) role = role.use(allowTableRead(resource, { scope: () => read ?? {} }));
        if (write) {
          role = role.use(
            allowTableOps(resource, ["insert", "update", "replace", "remove", "meta"], {
              scope: () => write,
            }),
          );
        }
      }
      const all = VIEW_KINDS.includes(kind)
        ? [...TABLE_CONTROLLERS, ...VIEW_CONTROLLERS]
        : TABLE_CONTROLLERS;
      ({ http } = await boot([role.build()], (controllers ?? all) as never, ["r"]));
    },
    send: async (method, path, body) => {
      const before = await snapshot();
      const res = await send(http, method, path, body);
      return { ...res, changes: changesOf(before, await snapshot()) };
    },
  };
}

/** A row without its empty fields (adapters store them as `null` or not at all) and without what every write moves. */
function plain(row: Record<string, unknown>): Record<string, unknown> {
  const { _id, version: _version, updatedAt: _updatedAt, ...rest } = row;
  return JSON.parse(JSON.stringify(rest, (_key, value) => value ?? undefined));
}

function changesOf(
  before: Map<string, Record<string, unknown>>,
  after: Map<string, Record<string, unknown>>,
): Changes {
  const out: Changes = {};
  for (const [key, old] of before) {
    const now = after.get(key);
    if (!now) {
      out[key] = "gone";
      continue;
    }
    const fields = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter(
      (field) => JSON.stringify(old[field]) !== JSON.stringify(now[field]),
    );
    if (fields.length > 0) {
      out[key] = Object.fromEntries(fields.map((field) => [field, now[field] ?? null]));
    }
  }
  for (const key of after.keys()) if (!before.has(key)) out[key] = "new";
  return out;
}
