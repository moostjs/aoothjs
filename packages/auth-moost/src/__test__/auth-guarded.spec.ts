import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { Get } from "@moostjs/event-http";
import { Controller, Inherit, Intercept } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { useAuth } from "../auth.composables";
import type { AuthOptions } from "../auth.config";
import { Public } from "../auth.decorator";
import { AuthGuarded, authGuardInterceptor } from "../auth.guard";
import { prepareControllerApp } from "./controller-utils";

// WHY: under a global guard the options of `@AuthGuarded(opts)` were read by
// nobody: the ordinary cookie opened the route, its own cookie gave a 401.

const who = () => ({
  userId: useAuth().getAuthContext()?.userId ?? null,
  cookie: useAuth().options.cookie.name,
});

@AuthGuarded({ cookie: { name: "admin_session" } })
@Controller("admin")
class AdminController {
  @Get("who")
  who() {
    return who();
  }
  @Get("status")
  @Public()
  status() {
    return who();
  }
  @Get("root")
  @Intercept(authGuardInterceptor({ cookie: { name: "root_session" } }))
  root() {
    return who();
  }
  @Get("plain")
  @AuthGuarded()
  plain() {
    return who();
  }
}

@Inherit()
@Controller("inherited")
class InheritedAdminController extends AdminController {
  @Get("who")
  override who() {
    return super.who();
  }
}

@Controller("app")
class AppController {
  @Get("who")
  who() {
    return who();
  }
  @Get("plain")
  @AuthGuarded()
  plain() {
    return who();
  }
  @Get("bearer")
  @AuthGuarded({ enableBearer: false })
  noBearer() {
    return who();
  }
}

@Controller("mixed")
class MixedController {
  @Get("open")
  @Public()
  open() {
    return who();
  }
  @Get("closed")
  closed() {
    return who();
  }
  @Get("same")
  same() {
    return who();
  }
}

/** The same method names as its parent, with other rules. */
@Inherit()
@Controller("opening")
class OpeningController extends MixedController {
  @Get("closed")
  @Public()
  override closed() {
    return who();
  }
  @Get("same")
  @AuthGuarded({ cookie: { name: "own_session" } })
  override same() {
    return who();
  }
}

async function boot(guard: AuthOptions = {}) {
  const app = await prepareControllerApp({
    ...guard,
    extraControllers: [
      AdminController,
      InheritedAdminController,
      AppController,
      MixedController,
      OpeningController,
    ],
  });
  const tokens = {
    ordinary: (await app.auth.issue("ordinary")).accessToken,
    admin: (await app.auth.issue("admin")).accessToken,
  };
  const get = async (path: string, cookies: Record<string, string>) => {
    const cookie = Object.entries(cookies)
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
    const res = await app.request(path, { headers: { cookie } });
    return res.status === 200 ? res.body : res.status;
  };
  return { get, tokens };
}

describe("@AuthGuarded(opts) under a global guard", () => {
  it.each(["/admin/who", "/inherited/who"])("%s takes its own cookie only", async (path) => {
    const { get, tokens } = await boot();
    const admin = { userId: "admin", cookie: "admin_session" };
    expect(await get(path, { admin_session: tokens.admin })).toEqual(admin);
    expect(
      await get(path, { aooth_session: tokens.ordinary, admin_session: tokens.admin }),
    ).toEqual(admin);
    expect(await get(path, { aooth_session: tokens.ordinary })).toBe(401);
    expect(await get(path, {})).toBe(401);
  });

  it("a public route of it is open, and reads its own cookie", async () => {
    const { get, tokens } = await boot();
    expect(await get("/admin/status", { aooth_session: tokens.ordinary })).toMatchObject({
      userId: null,
    });
    expect(await get("/admin/status", { admin_session: tokens.admin })).toMatchObject({
      userId: "admin",
    });
  });

  it("the options on the method win over those on the class", async () => {
    const { get, tokens } = await boot();
    expect(await get("/admin/root", { root_session: tokens.admin })).toMatchObject({
      cookie: "root_session",
    });
    expect(await get("/admin/root", { admin_session: tokens.admin })).toBe(401);
  });

  it("without options it keeps those of the guard before it", async () => {
    const { get, tokens } = await boot({ cookie: { name: "my_session" } });
    const app = { userId: "ordinary", cookie: "my_session" };
    expect(await get("/app/plain", { my_session: tokens.ordinary })).toEqual(app);
    expect(await get("/admin/plain", { admin_session: tokens.admin })).toMatchObject({
      cookie: "admin_session",
    });
    expect(await get("/admin/plain", { my_session: tokens.ordinary })).toBe(401);
  });

  // WHY: an option that has nothing to do with the cookie made the route look
  // for the default cookie: a 401 for everybody who was signed in.
  it("what its options leave out comes from the global guard", async () => {
    const { get, tokens } = await boot({ cookie: { name: "my_session", domain: "x.test" } });
    expect(await get("/app/bearer", { my_session: tokens.ordinary })).toEqual({
      userId: "ordinary",
      cookie: "my_session",
    });
    expect(await get("/app/bearer", { aooth_session: tokens.ordinary })).toBe(401);
  });

  it("works with a global ARBAC interceptor, which needs the user before the route's guard runs", async () => {
    @AuthGuarded({ cookie: { name: "admin_session" } })
    @ArbacResource("vault")
    @Controller("vault")
    class VaultController {
      @Get("who")
      @ArbacAction("read")
      who() {
        return who();
      }
    }
    const app = await prepareControllerApp({
      extraControllers: [VaultController],
      arbac: {
        userRoles: new Map([["admin", ["reader"]]]),
        roles: [{ id: "reader", rules: [{ resource: "vault", action: "read" }] }],
      },
    });
    const statusFor = async (name: string, userId: string) => {
      const { accessToken } = await app.auth.issue(userId);
      const res = await app.request("/vault/who", {
        headers: { cookie: `${name}=${accessToken}` },
      });
      return res.status;
    };
    expect(await statusFor("admin_session", "admin")).toBe(200);
    expect(await statusFor("admin_session", "bob")).toBe(403);
    expect(await statusFor("aooth_session", "admin")).toBe(401);
  });

  it("changes nothing on the other routes", async () => {
    const { get, tokens } = await boot();
    expect(await get("/app/who", { aooth_session: tokens.ordinary })).toMatchObject({
      userId: "ordinary",
    });
    expect(await get("/app/who", { admin_session: tokens.admin })).toBe(401);
  });

  // WHY: what the decorators say is read once per class and method. Kept per
  // class only, or per method name only, an open route would open a closed one:
  // whichever is asked first.
  it.each(["open first", "closed first"])("each route keeps its own rules (%s)", async (order) => {
    const { get, tokens } = await boot();
    const none = { userId: null, cookie: "aooth_session" };
    const routes: Array<[string, unknown]> = [
      ["/mixed/open", none],
      ["/opening/open", none],
      ["/opening/closed", none],
      ["/mixed/closed", 401],
      ["/mixed/same", 401],
      ["/opening/same", 401],
      ["/admin/who", 401],
      ["/app/who", 401],
    ];
    if (order === "closed first") routes.reverse();
    for (let round = 0; round < 2; round++) {
      for (const [path, expected] of routes) expect(await get(path, {})).toEqual(expected);
      expect(await get("/mixed/same", { aooth_session: tokens.ordinary })).toMatchObject({
        userId: "ordinary",
      });
      expect(await get("/opening/same", { aooth_session: tokens.ordinary })).toBe(401);
      expect(await get("/opening/same", { own_session: tokens.admin })).toEqual({
        userId: "admin",
        cookie: "own_session",
      });
    }
  });
});
