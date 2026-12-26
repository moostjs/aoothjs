import { UserAuthError } from "@aooth/user";
import { DbSpace } from "@atscript/db";
import { clearDbSpaces, provideDbSpace, TableController } from "@atscript/moost-db";
import { Get, HttpError, MoostHttp } from "@moostjs/event-http";
import { createEventContext, current, defineEventKind } from "@wooksjs/event-core";
import {
  clearGlobalWooks,
  Controller,
  createProvideRegistry,
  createReplaceRegistry,
  Injectable,
  Moost,
  Provide,
  setControllerContext,
  useControllerContext,
  withControllerContext,
} from "moost";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { bootArbacHttp } from "../__testing__/arbac-http";
import { loadMemoryAdapter, readerRole, request } from "../__testing__/http";
import { FakeUserProvider } from "../__testing__/user-provider";
import { useArbac } from "../arbac.composables";
import { ArbacAction, arbacAuthorizeInterceptor, ArbacResource } from "../arbac.decorator";
import { evaluateArbac, evaluateArbacCached } from "../arbac.evaluate";
import { getArbacMate } from "../arbac.mate";
import { MoostArbac } from "../moost-arbac";
import { ArbacUserProviderToken } from "../user.provider";
import { PolOrg, PolTask, PolUser } from "./__test__/fixtures/read-policy.as";
import { type ArbacDbScope, AsArbacDbController } from "./as-arbac-db-controller";

/** Counts principal loads: `loadPrincipal` calls `getUserId` once per load. */
class CountingUserProvider extends FakeUserProvider {
  loads = 0;
  failNextLoad: Error | undefined;
  signedIn: string | undefined;
  override getUserId(): string {
    this.loads++;
    return this.signedIn ?? super.getUserId();
  }
  override getRoles(): string[] {
    const error = this.failNextLoad;
    if (error) {
      this.failNextLoad = undefined;
      throw error;
    }
    return super.getRoles();
  }
}

@TableController(PolTask, "pm-tasks")
@ArbacResource("tasks")
class TasksController extends AsArbacDbController<typeof PolTask> {}

@TableController(PolUser, "pm-users")
@ArbacResource("users")
class UsersController extends AsArbacDbController<typeof PolUser> {}

let provider: CountingUserProvider;
// The provider `OtherController` resolves: user u2, no `users` grant. One
// instance for every boot (DI keeps what a class-level `@Provide` returned).
const other = new CountingUserProvider("u2", ["r2"]);

/** The DB layer's verdict on the `users` grant, with the principal it used. */
async function usersVerdict(): Promise<{ userId: string; allowed: boolean }> {
  const { userId, allowed } = await evaluateArbacCached("users", "query");
  return { userId, allowed };
}

const wfKind = defineEventKind("WF", {});
const mcpKind = defineEventKind("mcp", {});
const gate = arbacAuthorizeInterceptor.before as (
  reply: (v: unknown) => void,
) => Promise<void> | undefined;

@Controller("pm-other")
@ArbacResource("tasks")
@Provide(CountingUserProvider, () => other)
class OtherController {
  @Get("check")
  @ArbacAction("query")
  check() {
    return usersVerdict();
  }
}

// Two handler chains for one route: the first passes its gate, has the DB
// layer evaluate `users`, then declines; the second resolves another provider.
@Controller("pm-chain")
@ArbacResource("tasks")
class FirstChainController {
  @Get("route")
  @ArbacAction("query")
  async route() {
    await usersVerdict();
    throw new HttpError(404, "not this chain");
  }

  @Get("to-public")
  @ArbacAction("query")
  async toPublic() {
    await usersVerdict();
    throw new HttpError(404, "not this chain");
  }
}

@Controller("pm-chain")
@ArbacResource("tasks")
@Provide(CountingUserProvider, () => other)
class SecondChainController {
  @Get("route")
  @ArbacAction("query")
  route() {
    return usersVerdict();
  }
}

// A second chain without a gate of its own (`arbacPublic`, as auth-moost's
// `@Public()` writes it) that still evaluates through the DB layer.
@Controller("pm-chain")
@ArbacResource("tasks")
@(getArbacMate().decorate("arbacPublic", true))
@Provide(CountingUserProvider, () => other)
class PublicChainController {
  @Get("to-public")
  @ArbacAction("query")
  route() {
    return usersVerdict();
  }
}

@Controller("pm-probe")
@ArbacResource("tasks")
class ProbeController {
  @Get("revoke-then-evaluate")
  @ArbacAction("query")
  async revokeThenEvaluate() {
    provider.roles = [];
    const loadsBefore = provider.loads;
    const dbLayer = await evaluateArbacCached("users", "query");
    const loadsAfterDbLayer = provider.loads;
    const publicEval = await useArbac().evaluate({ resource: "users", action: "query" });
    const principal = await useArbac().principal();
    return {
      loadsBefore,
      loadsAfterDbLayer,
      loadsAfterPublic: provider.loads,
      dbLayerAllowed: dbLayer.allowed,
      publicAllowed: publicEval.allowed,
      principalRoles: principal.roles,
    };
  }

  // Served by `boot(false)` (no interceptor), so the memo starts empty.
  @Get("failed-seed")
  async failedSeed() {
    provider.failNextLoad = new Error("user lookup failed");
    const seeded = await evaluateArbac(
      current(),
      { resource: "tasks", action: "query" },
      "seed",
    ).then(
      () => "loaded",
      (error: Error) => error.message,
    );
    const { allowed } = await evaluateArbacCached("users", "query");
    return { seeded, allowed, loads: provider.loads };
  }

  // A routed child event (`MoostHttp.invoke`) on a controller with its own provider.
  @Get("invoke-other")
  @ArbacAction("query")
  async invokeOther() {
    const http = await useControllerContext().instantiate(MoostHttp);
    const child = await http.invoke("GET", "/pm-other/check");
    const { userId, allowed } = await evaluateArbacCached("tasks", "query");
    return { child, parentGatePair: { userId, allowed } };
  }

  // A child without a gate of its own (`withControllerContext`, as moost-db's
  // delegations run one) on a controller with its own provider.
  @Get("gateless-other")
  @ArbacAction("query")
  async gatelessOther() {
    const otherCtl = await useControllerContext().instantiate(OtherController);
    const child = await withControllerContext(otherCtl, "check", usersVerdict);
    return { child, mainLoads: provider.loads, otherLoads: other.loads };
  }

  // A WF event nested in this HTTP event, on a controller with its own provider.
  @Get("nested-wf")
  @ArbacAction("query")
  async nestedWf() {
    const parent = current();
    const otherCtl = await useControllerContext().instantiate(OtherController);
    const wf = await createEventContext({ logger: parent.logger, parent }, wfKind, {}, async () => {
      setControllerContext(otherCtl, "check", "");
      await gate(() => undefined);
      return usersVerdict();
    });
    return { wf, parent: await usersVerdict() };
  }

  // Calls of tools of an AI assistant: events inside this one. The guard of a
  // tool may find another user than the guard of the request.
  @Get("tool-calls")
  @ArbacAction("query")
  async toolCalls() {
    const parent = current();
    const call = (withGate: boolean) =>
      createEventContext({ logger: parent.logger, parent }, mcpKind, {}, async () => {
        setControllerContext(this, "toolCalls", "");
        if (withGate) await gate(() => undefined);
        const loads = provider.loads;
        const { userId } = await usersVerdict();
        return { userId, loadsOfDbLayer: provider.loads - loads };
      });
    provider.signedIn = "u3";
    const calls = [await call(true), await call(false)];
    return { calls, parent: (await usersVerdict()).userId };
  }
}

beforeAll(async () => {
  const MemoryAdapter = await loadMemoryAdapter();
  const space = new DbSpace(() => new MemoryAdapter());
  for (const t of [PolOrg, PolUser, PolTask]) await space.getTable(t as never).ensureTable();
  await space.getTable(PolUser).insertMany([{ id: 1, name: "alice", tenant: "a", salary: 10 }]);
  await space.getTable(PolTask).insertMany([
    {
      id: 1,
      title: "t1",
      secretNote: "zebra",
      tenant: "a",
      ownerId: 1,
      settings: { apiKey: "K1", theme: "dark" },
      home: [2.35, 48.85],
    },
  ] as never);
  provideDbSpace(space);
});

afterAll(() => clearDbSpaces());

async function boot(authorize = true) {
  clearGlobalWooks();
  const arbac = new MoostArbac<object, ArbacDbScope>();
  arbac.registerRole(readerRole("r", { tasks: undefined, users: { filter: { tenant: "a" } } }));
  arbac.registerRole(readerRole("r2", { tasks: undefined }));
  provider = new CountingUserProvider("u1", ["r"]);
  other.loads = 0;
  const http = await bootArbacHttp({
    arbac,
    user: provider,
    controllers: [
      TasksController,
      UsersController,
      ProbeController,
      OtherController,
      FirstChainController,
      SecondChainController,
      PublicChainController,
    ],
    authorize,
  });
  return (path: string) => request(http, "GET", path);
}

describe("per-event principal memo", () => {
  it("GET /meta loads the principal once per request (interceptor + every DB-layer evaluation)", async () => {
    // WHY: `/meta` evaluates every crud op, action and relation through the
    // DB layer after the interceptor already loaded the principal; that
    // second load (one user-record read with a non-memoizing provider) is
    // what the seeded memo saves (the old code loaded it twice). The memo
    // never outlives its event: the next request reads the user again.
    const get = await boot();
    expect((await get("/pm-tasks/meta")).status).toBe(200);
    expect(provider.loads).toBe(1);
    await get("/pm-tasks/meta");
    expect(provider.loads).toBe(2);
  });

  it("a $with relation's grant reuses the interceptor's principal", async () => {
    // WHY: `$with` evaluates the related table's grant (`users`/`query`) in
    // the DB layer — a pair the interceptor did not evaluate, so it used to
    // load the principal a second time.
    const get = await boot();
    const res = await get("/pm-tasks/query?$with=owner");
    expect(res.status).toBe(200);
    expect(res.body[0].owner).toMatchObject({ id: 1 });
    expect(provider.loads).toBe(1);
  });

  it("DB-layer evaluations use the interceptor's principal; the public API reads fresh", async () => {
    // WHY: the documented trade-off: a mid-request role change reaches the
    // public API, not the DB layer (the old code loaded again and denied).
    const get = await boot();
    const res = await get("/pm-probe/revoke-then-evaluate");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      loadsBefore: 1,
      loadsAfterDbLayer: 1,
      loadsAfterPublic: 3,
      dbLayerAllowed: true,
      publicAllowed: false,
      principalRoles: [],
    });
  });

  it("a failed seed load is not memoized: the DB layer loads again", async () => {
    // WHY: the gate answers a failed user lookup itself. A rejection
    // stored as the event's principal would fail every later evaluation in
    // the event that reads the memo, instead of letting it load again. The
    // `memo` path stores the load it starts (rejection included); `seed`
    // stores only a loaded principal.
    const get = await boot(false);
    const res = await get("/pm-probe/failed-seed");
    expect(res.body).toEqual({ seeded: "Internal Server Error", allowed: true, loads: 2 });
  });

  it("without the interceptor, a DB route answers a failed load like the interceptor", async () => {
    // WHY: `prepareRequest` authorizes on its own (delegated and gateless
    // routes): an unknown user is 401 there too, a database error a neutral 500.
    const get = await boot(false);
    provider.failNextLoad = new UserAuthError("NOT_FOUND");
    const unknown = await get("/pm-tasks/query");
    expect(unknown.status).toBe(401);
    expect(unknown.body.code).toBe("ARBAC_NOT_AUTHORIZED");
    provider.failNextLoad = new Error("connection refused");
    const down = await get("/pm-tasks/query");
    expect(down.status).toBe(500);
    expect(down.text).not.toContain("connection refused");
  });

  it("an invoked child event's DB layer uses the child's principal", async () => {
    // WHY: an invoke child's gate loads its own principal (its controller may
    // resolve another provider). It must be the child's memo, not hidden by
    // the parent's that the child reads through: the DB layer gates delegated
    // endpoints and read-backs on it.
    const get = await boot();
    const res = await get("/pm-probe/invoke-other");
    expect(res.status).toBe(200);
    expect(res.body.child).toEqual({ userId: "u2", allowed: false });
    // The child's DB layer reuses its gate's load (storing it only into an
    // empty memo would leave the parent's there and load again).
    expect(other.loads).toBe(1);
  });

  it("after an invoked child, the parent's DB layer keeps its own outcomes", async () => {
    // WHY: outcomes are memoized per event context. The child evaluated the
    // same pair (`tasks`/`query`) for u2; writing into the parent's memo
    // would hand the parent the child's verdict.
    const get = await boot();
    const res = await get("/pm-probe/invoke-other");
    expect(res.body.parentGatePair).toEqual({ userId: "u1", allowed: true });
  });

  it("a second handler chain uses its own principal and outcomes", async () => {
    // WHY: when the first chain's handler declines (wooks runs the next
    // chain in the same event), the second chain's gate replaces the first
    // chain's principal and outcomes: they were the first chain's provider's.
    const get = await boot();
    const res = await get("/pm-chain/route");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: "u2", allowed: false });
    // The second chain's DB layer reuses its gate's load.
    expect(other.loads).toBe(1);
  });

  it("a second handler chain without a gate does not reuse the first chain's outcomes", async () => {
    // WHY: a public (or delegated) second chain evaluates only through the DB
    // layer. The first chain's outcomes were evaluated for its own provider's
    // user (u1 may read `users`), so the second chain must not be served them.
    const get = await boot();
    const res = await get("/pm-chain/to-public");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: "u2", allowed: false });
  });

  it("a child without a gate loads its own principal when its provider differs", async () => {
    // WHY: a gateless child reads the parent's memo through; that principal
    // belongs to the provider that loaded it, so another provider loads its own.
    const get = await boot();
    const res = await get("/pm-probe/gateless-other");
    expect(res.body).toEqual({
      child: { userId: "u2", allowed: false },
      mainLoads: 1,
      otherLoads: 1,
    });
  });

  it("a WF event nested in an HTTP event leaves the HTTP event's memos alone", async () => {
    // WHY: a WF event evaluates fresh (its steps' principal may change), but
    // its outcomes used to land in the enclosing HTTP event's memo, so the
    // HTTP handler's DB layer got the WF user's verdict.
    const get = await boot();
    const res = await get("/pm-probe/nested-wf");
    expect(res.body).toEqual({
      wf: { userId: "u2", allowed: false },
      parent: { userId: "u1", allowed: true },
    });
  });
});

describe("the call of a tool of an AI assistant", () => {
  it("has a principal of its own, loaded once, and never that of its request", async () => {
    // WHY: the tool may have a guard with another cookie: with the principal of
    // the request, its DB layer decided for another user than its gate.
    const get = await boot();
    const res = await get("/pm-probe/tool-calls");
    expect(res.body).toEqual({
      calls: [
        { userId: "u3", loadsOfDbLayer: 0 },
        { userId: "u3", loadsOfDbLayer: 1 },
      ],
      parent: "u1",
    });
  });
});

let forEventSeq = 0;
/** A `FOR_EVENT` provider: each DI scope gets its own instance, user `fe-<n>`. */
@Injectable("FOR_EVENT")
class ForEventUserProvider extends FakeUserProvider {
  constructor() {
    super(`fe-${++forEventSeq}`, ["r"]);
  }
}

@Controller("fe-child")
@ArbacResource("tasks")
class ForEventChildController {
  @Get("check")
  @ArbacAction("query")
  async check() {
    return (await usersVerdict()).userId;
  }
}

@Controller("fe-parent")
@ArbacResource("tasks")
class ForEventParentController {
  @Get("go")
  @ArbacAction("query")
  async go() {
    const http = await useControllerContext().instantiate(MoostHttp);
    const first = await http.invoke("GET", "/fe-child/check");
    const second = await http.invoke("GET", "/fe-child/check");
    return { parent: (await usersVerdict()).userId, first, second };
  }
}

describe("arbac DI resolution per event context", () => {
  it("invoke children on one controller each use their own FOR_EVENT provider", async () => {
    // WHY: an invoke child runs in its own FOR_EVENT DI scope. Its resolved
    // provider used to land in the parent's per-controller cache, so a later
    // invoke of the same (singleton) controller was served the first child's
    // provider instance — and its user.
    clearGlobalWooks();
    const arbac = new MoostArbac<object, ArbacDbScope>();
    arbac.registerRole(readerRole("r", { tasks: undefined, users: undefined }));
    const app = new Moost();
    app.setReplaceRegistry(createReplaceRegistry([ArbacUserProviderToken, ForEventUserProvider]));
    app.setProvideRegistry(createProvideRegistry([MoostArbac, () => arbac]));
    app.applyGlobalInterceptors(arbacAuthorizeInterceptor);
    const http = new MoostHttp();
    app.adapter(http);
    app.registerControllers(ForEventParentController, ForEventChildController);
    await app.init();
    const res = await request(http, "GET", "/fe-parent/go");
    expect(res.status).toBe(200);
    const { parent, first, second } = res.body as Record<string, string>;
    expect(new Set([parent, first, second]).size).toBe(3);
  });
});
