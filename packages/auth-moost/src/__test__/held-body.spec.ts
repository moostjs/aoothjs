import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { type ArbacUserTable, AtscriptArbacUserProvider } from "@aooth/arbac-moost/atscript";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { Body, BodyStream, Post } from "@moostjs/event-http";
import { Controller, Inherit, Injectable } from "moost";
import { once } from "node:events";
import { type IncomingMessage, request } from "node:http";
import type { AddressInfo } from "node:net";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useAuth } from "../auth.composables";
import { type PreparedFlowApp, prepareFlowApp, quietLogger } from "./flow-utils";

// WHY: a client that sent the headers and held its body back kept the session
// and the roles of that moment, for minutes: a dismissed administrator could
// still write.

const written: unknown[] = [];

@ArbacResource("orders")
@Controller("orders")
class OrdersController {
  @Post("")
  @ArbacAction("write")
  write(@Body() body: unknown) {
    written.push(body);
    return { ok: true };
  }

  @Post("import")
  @ArbacAction("write")
  async import(@BodyStream() rows: Readable) {
    written.push(Buffer.concat(await rows.toArray()).toString());
    return { ok: true };
  }
}

const field = (...names: string[]) => ({
  metadata: new Map(names.map((n) => [n, true])),
  type: {},
});
const UserType = {
  metadata: new Map(),
  type: {
    kind: "object",
    props: new Map([
      ["id", field("meta.id")],
      ["roles", field("arbac.role")],
    ]),
  },
} as never as TAtscriptAnnotatedType;

interface User {
  id: string;
  roles: string[];
}
const userRoles = new Map<string, string[]>();
const userTable: ArbacUserTable<User> = {
  findOne: ({ filter }) => {
    const id = filter.id as string;
    return Promise.resolve({ id, roles: userRoles.get(id) ?? [] });
  },
};

/** The bundled provider: reads the user once per request. */
@Inherit()
@Injectable()
class UserProvider extends AtscriptArbacUserProvider<User> {
  constructor() {
    super(UserType, userTable);
  }
  override getUserId() {
    return useAuth().getUserId();
  }
}

let app: PreparedFlowApp;
let userId: string;
let token: string;

/** Sends the headers and the first bytes; the returned function sends the rest. */
async function hold(path: string, headers: Record<string, string>, body: string) {
  const { port } = app.http.getHttpApp().getServer()!.address() as AddressInfo;
  const validate = vi.spyOn(app.auth, "validate");
  const req = request({
    host: "127.0.0.1",
    port,
    path,
    method: "POST",
    headers: { authorization: `Bearer ${token}`, ...headers },
  });
  const answer = once(req, "response") as Promise<[IncomingMessage]>;
  req.write(body.slice(0, 5));
  await vi.waitFor(() => expect(validate).toHaveBeenCalled());
  await validate.mock.results[0].value;
  await sleep(20); // the permission check
  return async () => {
    req.end(body.slice(5));
    const [res] = await answer;
    await res.toArray();
    return res.statusCode;
  };
}

const FORM = '--b\r\ncontent-disposition: form-data; name="total"\r\n\r\n1\r\n--b--\r\n';
const JSON_BODY = '{"total":"1"}';
const CHUNKED = { "transfer-encoding": "chunked" };
const JSON_TYPE = { "content-type": "application/json" };
const BODIES: Array<[string, Record<string, string>, string]> = [
  ["JSON", { ...JSON_TYPE, "content-length": `${JSON_BODY.length}` }, JSON_BODY],
  ["JSON of unknown length", { ...JSON_TYPE, ...CHUNKED }, JSON_BODY],
  ["a form", { "content-type": "multipart/form-data; boundary=b", ...CHUNKED }, FORM],
];

beforeEach(async () => {
  written.length = 0;
  app = await prepareFlowApp({
    logger: quietLogger as never,
    arbacUserProvider: UserProvider,
    extraControllers: [OrdersController],
    arbac: {
      roles: [{ id: "admin", rules: [{ resource: "orders", action: "*" }] }],
      userRoles,
    },
  });
  userId = await app.seedUser("boss@x.test", "Password123!");
  userRoles.set(userId, ["admin"]);
  token = (await app.auth.issue(userId)).accessToken;
  await app.http.listen(0, "127.0.0.1");
});

afterEach(() => {
  vi.restoreAllMocks();
  app.http.getHttpApp().getServer()!.close();
});

describe("a request that holds its body back", () => {
  it.each(BODIES)("%s: goes through while the user keeps the rights", async (_, headers, body) => {
    const send = await hold("/orders", headers, body);
    expect(await send()).toBe(201);
    expect(written).toEqual([{ total: "1" }]);
  });

  it.each(BODIES)("%s: refused after the sessions were ended", async (_, headers, body) => {
    const send = await hold("/orders", headers, body);
    await app.auth.revokeAllForUser(userId);
    expect(await send()).toBe(401);
    expect(written).toEqual([]);
  });

  it.each(BODIES)("%s: refused after the role was taken away", async (_, headers, body) => {
    const send = await hold("/orders", headers, body);
    userRoles.set(userId, []);
    expect(await send()).toBe(403);
    expect(written).toEqual([]);
  });

  it("a stream reaches its handler as it arrives", async () => {
    const send = await hold("/orders/import", CHUNKED, "hello world");
    expect(await send()).toBe(201);
    expect(written).toEqual(["hello world"]);
  });
});
