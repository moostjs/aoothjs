import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";
import { All, Get } from "@moostjs/event-http";
import { McpTool, MoostMcp } from "@moostjs/event-mcp";
import { createEventContext, current, defineEventKind } from "@wooksjs/event-core";
import { Controller, Intercept, Provide, setControllerContext } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { useAuth } from "../auth.composables";
import { Public, UserId } from "../auth.decorator";
import { AuthGuarded, authGuardInterceptor } from "../auth.guard";
import { bearer, OpenMcpRoute, startTools, textOf } from "./mcp-utils";

// WHY: the guard ran on HTTP events only, so `@AuthGuarded()` on a tool of an
// AI assistant was read by nobody: anybody could call the tool.

const who = () => useAuth().getAuthContext()?.userId ?? "nobody";
const mcpEvent = defineEventKind("mcp", {});
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

const NO_LOGIN = "! AOOTH_AUTH_REQUIRED: Unauthorized";
const BAD_LOGIN = "! AOOTH_CREDENTIAL_INVALID: Invalid credential";

@Controller()
class Tools {
  @McpTool("plain")
  plain() {
    return who();
  }
  @McpTool("open")
  @Public()
  open() {
    return who();
  }
  @McpTool("guarded")
  @AuthGuarded()
  guarded(@UserId() userId: string) {
    return userId;
  }
  @McpTool("bearer")
  @AuthGuarded({ enableCookie: false })
  async bearer() {
    await pause();
    return who();
  }
  @McpTool("admin")
  @AuthGuarded({ cookie: { name: "admin_session" } })
  async admin() {
    await pause();
    return `${who()} ${useAuth().options.cookie.name} ${useAuth().getSessionId() !== undefined}`;
  }
  @McpTool("admin_status")
  @Public()
  @AuthGuarded({ cookie: { name: "admin_session" } })
  adminStatus() {
    return who();
  }
}

@Controller()
@AuthGuarded()
class GuardedTools {
  @McpTool("of_class")
  ofClass() {
    return who();
  }
  @McpTool("of_class_open")
  @Public()
  ofClassOpen() {
    return who();
  }
}

const startWithoutGuard = () => startTools([Tools, GuardedTools], { globalGuard: false });

type App = Awaited<ReturnType<typeof startTools>>;
async function call(app: App, name: string, headers?: Record<string, string>) {
  const client = await app.connect(headers);
  return textOf(await client.callTool({ name }));
}
/** The same in one request, with the number of tokens it validated. */
async function callOnce(app: App, name: string, headers?: Record<string, string>) {
  app.validate.mockClear();
  const { text } = await app.callOnce(name, headers);
  return [text, app.validate.mock.calls.length];
}

describe("a guard on a tool, without a guard for the request", () => {
  it.each(["guarded", "of_class"])("%s refuses who is not signed in", async (name) => {
    const app = await startWithoutGuard();
    expect(await call(app, name)).toBe(NO_LOGIN);
    expect(await call(app, name, bearer("wrong"))).toBe(BAD_LOGIN);
    expect(await call(app, name, bearer(await app.tokenOf("ana")))).toBe("ana");
  });

  it("reads the cookie too", async () => {
    const app = await startWithoutGuard();
    const cookie = `aooth_session=${await app.tokenOf("ana")}`;
    expect(await call(app, "guarded", { cookie })).toBe("ana");
    expect(await call(app, "bearer", { cookie })).toBe(NO_LOGIN);
  });

  it("leaves the other tools and @Public() ones open", async () => {
    const app = await startWithoutGuard();
    expect(await call(app, "plain")).toBe("nobody");
    expect(await call(app, "of_class_open")).toBe("nobody");
    expect(await call(app, "of_class_open", bearer(await app.tokenOf("ana")))).toBe("ana");
  });

  it("checks the token once", async () => {
    const app = await startWithoutGuard();
    const headers = bearer(await app.tokenOf("ana"));
    expect(await callOnce(app, "of_class", headers)).toEqual(["ana", 1]);
  });
});

describe("a tool under a guard for the request", () => {
  it.each(["plain", "open", "guarded", "bearer", "of_class"])(
    "%s: the token is checked once, by the request",
    async (name) => {
      const app = await startTools([Tools, GuardedTools]);
      const headers = bearer(await app.tokenOf("ana"));
      expect(await call(app, name, headers)).toBe("ana");
      expect(await callOnce(app, name, headers)).toEqual(["ana", 1]);
    },
  );

  it("@Public() on a tool does not open the route", async () => {
    const app = await startTools([Tools]);
    const { response } = await app.callOnce("open");
    expect(response.status).toBe(401);
  });

  it("on a public route only the public tools are open", async () => {
    const app = await startTools([Tools, OpenMcpRoute]);
    expect(await call(app, "open")).toBe("nobody");
    expect(await call(app, "plain")).toBe(NO_LOGIN);
    expect(await callOnce(app, "plain", bearer("wrong"))).toEqual([BAD_LOGIN, 1]);
    expect(await callOnce(app, "plain", bearer(await app.tokenOf("ana")))).toEqual(["ana", 1]);
  });

  it("accepts who the guard of the route accepted", async () => {
    @Controller()
    class CookieRoute {
      constructor(private readonly mcp: MoostMcp) {}
      @All("mcp")
      @AuthGuarded({ cookie: { name: "tools_session" } })
      handle() {
        return this.mcp.handle();
      }
    }
    const app = await startTools([Tools, CookieRoute], { mcp: { path: undefined } });
    const cookie = `tools_session=${await app.tokenOf("ana")}`;
    expect(await call(app, "plain", { cookie })).toBe("ana");
    expect(await callOnce(app, "guarded", { cookie })).toEqual(["ana", 1]);
  });
});

describe("a tool whose guard has options of its own", () => {
  it("takes its own cookie, and refuses the login of the request", async () => {
    const app = await startTools([Tools]);
    const [ana, boss] = [await app.tokenOf("ana"), await app.tokenOf("boss")];
    const cookie = `aooth_session=${ana}`;
    expect(await call(app, "admin", { cookie })).toBe(NO_LOGIN);
    expect(await call(app, "admin", { cookie: `${cookie}; admin_session=${boss}` })).toBe(
      "boss admin_session true",
    );
    expect(await call(app, "admin_status", { cookie })).toBe("nobody");
  });

  it("what it leaves out comes from the global guard", async () => {
    const app = await startTools([Tools], { cookie: { name: "my_session" } });
    const headers = { cookie: `my_session=${await app.tokenOf("ana")}` };
    expect(await call(app, "bearer", headers)).toBe(NO_LOGIN);
    expect(await call(app, "guarded", headers)).toBe("ana");
  });

  // WHY: a call that wrote its user into the request changed it for whoever
  // reads the request, and for a call beside it.
  it("the user of a call stays in the call", async () => {
    @Controller()
    class SideBySide {
      constructor(private readonly tools: Tools) {}
      @Get("calls")
      async calls() {
        const parent = current();
        const guard = authGuardInterceptor().before!;
        const call = (method: "admin" | "bearer" | "plain") =>
          createEventContext({ logger: parent.logger, parent }, mcpEvent, {}, async () => {
            setControllerContext(this.tools, method, "");
            await guard(() => undefined);
            await pause();
            return who();
          });
        return [...(await Promise.all([call("admin"), call("plain"), call("admin")])), who()];
      }
    }
    const app = await startTools([Tools, SideBySide]);
    const cookie = `aooth_session=${await app.tokenOf("ana")}; admin_session=${await app.tokenOf("boss")}`;
    const { body } = await app.request("/calls", { headers: { cookie } });
    expect(body).toEqual(["boss", "ana", "boss", "ana"]);
    expect(app.validate).toHaveBeenCalledTimes(2);
  });

  it("of several guards the nearest one counts", async () => {
    @Controller()
    @AuthGuarded({ cookie: { name: "admin_session" } })
    class NestedTools {
      @McpTool("root")
      @Intercept(authGuardInterceptor({ cookie: { name: "root_session" } }))
      root() {
        return who();
      }
      @McpTool("bare")
      @AuthGuarded()
      bare() {
        return who();
      }
    }
    for (const globalGuard of [true, false]) {
      const app = await startTools([NestedTools, OpenMcpRoute], { globalGuard });
      const token = await app.tokenOf("ana");
      expect(await call(app, "root", { cookie: `root_session=${token}` })).toBe("ana");
      expect(await call(app, "root", { cookie: `admin_session=${token}` })).toBe(NO_LOGIN);
      expect(await call(app, "bare", { cookie: `admin_session=${token}` })).toBe("ana");
      expect(await call(app, "bare", { cookie: `aooth_session=${token}` })).toBe(NO_LOGIN);
    }
  });

  // WHY: "this token is good" was said by one store; another one never saw the token.
  it("a controller with a token store of its own asks that store", async () => {
    const own = new AuthCredential({ store: new CredentialStoreMemory(), method: "token" });
    @Controller()
    @Provide(AuthCredential, () => own)
    class OwnStoreTools {
      @McpTool("own_store")
      @AuthGuarded({ cookie: { name: "own_session" } })
      ownStore() {
        return who();
      }
      @McpTool("own_store_plain")
      ownStorePlain() {
        return who();
      }
    }
    const app = await startTools([OwnStoreTools, OpenMcpRoute]);
    const foreign = await app.tokenOf("ana");
    const { accessToken } = await own.issue("eve");
    for (const name of ["own_store", "own_store_plain"]) {
      expect(await call(app, name, bearer(foreign))).toBe(BAD_LOGIN);
      expect(await call(app, name, bearer(accessToken))).toBe("eve");
    }
  });
});

it("a method that is a route and a tool is guarded as both", async () => {
  @Controller()
  class Both {
    @Get("report")
    @McpTool("report")
    @AuthGuarded()
    report() {
      return who();
    }
  }
  const app = await startTools([Both], { globalGuard: false });
  const headers = bearer(await app.tokenOf("ana"));
  expect((await app.request("/report")).status).toBe(401);
  expect((await app.request("/report", { headers })).body).toBe("ana");
  expect(await call(app, "report")).toBe(NO_LOGIN);
  expect(await call(app, "report", headers)).toBe("ana");
});
