import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { once } from "node:events";
import { type IncomingMessage, request } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Body, HttpError, MoostHttp, Post } from "@moostjs/event-http";
import { useRequest } from "@wooksjs/event-http";
import {
  clearGlobalWooks,
  Controller,
  defineBeforeInterceptor,
  Moost,
  TInterceptorPriority,
} from "moost";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { AtscriptArbacUserProvider } from "../../atscript/auto-provider";
import { ArbacUserProvider } from "../../user.provider";
import {
  bootIssues,
  createIssueSpace,
  type IssueApp,
  type IssueSpace,
} from "./issue-actions-harness";

// WHY: a client can hold the body of its request back for minutes. The roles
// that count are those of the moment the body is in, also where a handler
// authorizes by itself (`prepareRequest`) and calls another one.

const field = (name: string) => ({ metadata: new Map([[name, true]]), type: {} });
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

let roles: string[];

/** The bundled provider: one read of the user per request. */
class UserProvider extends AtscriptArbacUserProvider<{ id: string; roles: string[] }> {
  constructor() {
    super(UserType, { findOne: () => Promise.resolve({ id: "u1", roles }) });
  }
  override getUserId() {
    return "u1";
  }
}

let reads = 0;

/** A provider of an app's own, with its read shared by `once()`. */
class OwnProvider extends ArbacUserProvider {
  private user(id: string) {
    return this.once(id, () => {
      reads++;
      return Promise.resolve({ id, roles });
    });
  }
  override getUserId() {
    return "u1";
  }
  override async getRoles(id: string) {
    return (await this.user(id)).roles;
  }
  override async getAttrs(id: string) {
    return this.user(id);
  }
}

let space: IssueSpace;
let app: IssueApp;
beforeAll(async () => {
  space = await createIssueSpace();
});
afterAll(() => space.close());
beforeEach(() => space.seed());
afterEach(() => app.http.getHttpApp().getServer()!.close());

/** Runs `change` while the body of the request is on its way. */
async function whileHeld(
  path: string,
  body: unknown,
  change: () => void,
  user: ArbacUserProvider = new UserProvider(),
) {
  app = await bootIssues([], { user });
  await app.http.listen(0, "127.0.0.1");
  return hold(path, body, change);
}

/** Sends `body` to `app` and runs `change` before its end is sent. */
async function hold(path: string, body: unknown, change: () => void) {
  const { port } = app.http.getHttpApp().getServer()!.address() as AddressInfo;
  const headers = { "content-type": "application/json" };
  const req = request({ host: "127.0.0.1", port, path, method: "POST", headers });
  const answer = once(req, "response") as Promise<[IncomingMessage]>;
  const json = JSON.stringify(body);
  req.write(json.slice(0, 3));
  await sleep(60);
  change();
  req.end(json.slice(3));
  const [res] = await answer;
  await res.toArray();
  return res.statusCode;
}

const closed = async () =>
  Object.entries(await space.statuses())
    .filter(([, status]) => status === "closed")
    .map(([id]) => Number(id));

describe("roles that change while the body is on its way", () => {
  const CLOSE_ALL = { query: { q: "" } };

  it("an action of the view's source: goes through while nothing changes", async () => {
    roles = ["board-reader", "triage-eu"];
    expect(await whileHeld("/board/delegated-actions/close", CLOSE_ALL, () => {})).toBe(201);
    expect(await closed()).toEqual([1, 2, 4]);
  });

  it("an action of the view's source: takes the rows of the new scope only", async () => {
    roles = ["board-reader", "triage-eu"];
    const status = await whileHeld("/board/delegated-actions/close", CLOSE_ALL, () => {
      roles = ["board-reader", "triage-us"];
    });
    expect(status).toBe(201);
    expect(await closed()).toEqual([3, 4, 5]);
  });

  it("an action of the view's source: refused once the role is gone", async () => {
    roles = ["board-reader", "triage-eu"];
    const status = await whileHeld("/board/delegated-actions/close", CLOSE_ALL, () => {
      roles = ["board-reader"];
    });
    expect(status).toBe(403);
    expect(await closed()).toEqual([4]);
  });

  it("an action of the view's source: refused once the view is out of reach", async () => {
    roles = ["board-reader", "triage-eu"];
    const status = await whileHeld("/board/delegated-actions/close", CLOSE_ALL, () => {
      roles = ["triage-eu"];
    });
    expect(status).toBe(403);
    expect(await closed()).toEqual([4]);
  });

  it("an action takes the rows of the new scope only", async () => {
    roles = ["triage-eu"];
    const body = { ids: [{ id: 1 }] };
    const status = await whileHeld("/issues/actions/close", body, () => {
      roles = ["triage-us"];
    });
    expect(status).toBeGreaterThanOrEqual(400);
    expect(await closed()).toEqual([4]);
  });

  it("a provider of the app's own with once() reads the user again, and only then", async () => {
    roles = ["triage-eu"];
    const body = { ids: [{ id: 1 }] };
    reads = 0;
    const lost = () => {
      roles = [];
    };
    expect(await whileHeld("/issues/actions/close", body, lost, new OwnProvider())).toBe(403);
    expect(reads).toBe(2);
    expect(await closed()).toEqual([4]);
  });
});

// WHY: `once()` was emptied by the permission check only. A guard of the app that
// runs before it, or on a route without one, looked again and got the old record.
it("a guard of the app that looks again gets a new read of once()", async () => {
  roles = ["member"];
  const provider = new OwnProvider();
  const members = defineBeforeInterceptor(async () => {
    const check = async () => {
      if (!(await provider.getRoles("u1")).includes("member")) throw new HttpError(403);
    };
    await check();
    useRequest().onLateBody(check);
  }, TInterceptorPriority.BEFORE_GUARD);
  @Controller("plain")
  class PlainController {
    @Post("")
    save(@Body() body: unknown) {
      return body;
    }
  }
  clearGlobalWooks();
  const moost = new Moost();
  const http = new MoostHttp();
  moost.adapter(http);
  moost.applyGlobalInterceptors(members);
  moost.registerControllers(PlainController);
  await moost.init();
  await http.listen(0, "127.0.0.1");
  app = { http } as IssueApp;
  expect(await hold("/plain", { a: 1 }, () => {})).toBe(201);
  expect(await hold("/plain", { a: 1 }, () => (roles = []))).toBe(403);
});
