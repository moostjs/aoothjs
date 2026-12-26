import { type IssueOptions } from "@aooth/auth";
import { tokenPolicyToIssueOptions } from "@aooth/auth/authz";
import { InsufficientScopeError } from "@modelcontextprotocol/client";
import { All, Get, HttpError } from "@moostjs/event-http";
import { McpTool, MoostMcp } from "@moostjs/event-mcp";
import { useRequest, useResponse } from "@wooksjs/event-http";
import {
  Controller,
  defineBeforeInterceptor,
  defineErrorInterceptor,
  Intercept,
  TInterceptorPriority,
} from "moost";
import { describe, expect, it } from "vite-plus/test";

import { useAuth } from "../auth.composables";
import { requireGrantedScope } from "../authz/granted-scope";
import { buildWwwAuthenticateBearerChallenge } from "../index";
import { bearer, OpenMcpRoute, startTools, textOf } from "./mcp-utils";

const resourceMetadataUrl = "https://shop.test/.well-known/oauth-protected-resource/mcp";
const mcp = { requireScope: requireGrantedScope({ resourceMetadataUrl }) };

@Controller()
class Tools {
  @Get("other")
  @McpTool("free")
  free() {
    return useAuth().getUserId();
  }
  @McpTool("write", { scope: "orders:write" })
  write() {
    return useAuth().getUserId();
  }
}

type App = Awaited<ReturnType<typeof startTools>>;
const headersOf = async (app: App, options?: IssueOptions) =>
  bearer((await app.auth.issue("ana", options)).accessToken);
const connector = (scope?: string) =>
  tokenPolicyToIssueOptions({ kind: "mcp-session" }, "client-1", scope);

describe("the scope of a tool", () => {
  it("is open to the person and to a connection that has it", async () => {
    const app = await startTools([Tools], { mcp });
    for (const options of [undefined, connector("orders:read orders:write")]) {
      const client = await app.connect(await headersOf(app, options));
      expect(textOf(await client.callTool({ name: "write" }))).toBe("ana");
    }
  });

  it.each([
    ["orders:read", "orders:read orders:write"],
    ["", "orders:write"],
  ])("granted %j: the client learns which scopes to ask for", async (scope, requiredScope) => {
    const app = await startTools([Tools], { mcp });
    const client = await app.connect(await headersOf(app, connector(scope)));
    expect(textOf(await client.callTool({ name: "free" }))).toBe("ana");
    const error = await client.callTool({ name: "write" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InsufficientScopeError);
    expect(error).toMatchObject({ requiredScope });
    expect(String((error as InsufficientScopeError).resourceMetadataUrl)).toBe(resourceMetadataUrl);
  });

  it("nobody signed in, on a public route: 401 with the challenge", async () => {
    const app = await startTools([Tools, OpenMcpRoute], { mcp });
    const { response } = await app.callOnce("write");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${resourceMetadataUrl}", scope="orders:write"`,
    );
  });
});

// The code of the pages about connected apps, with the route of the adapter.
const challenge = buildWwwAuthenticateBearerChallenge({ resourceMetadataUrl });
const sayWhereToSignIn = defineErrorInterceptor((error) => {
  if (error instanceof HttpError && error.body.statusCode === 401) {
    useResponse().setHeader("www-authenticate", challenge);
  }
}, TInterceptorPriority.BEFORE_ALL);
const connectorsOnlyOnMcp = defineBeforeInterceptor(() => {
  if (useAuth().getAuthContext()?.kind !== "mcp-session") return;
  if (useRequest().url?.split("?")[0] !== "/mcp") {
    throw new HttpError(403, "This token works on /mcp only");
  }
}, TInterceptorPriority.AFTER_GUARD);

describe("the route of the tools", () => {
  @Controller()
  class McpRoute {
    constructor(private readonly tools: MoostMcp) {}
    @All("mcp")
    @Intercept(sayWhereToSignIn)
    handle() {
      return this.tools.handle();
    }
  }

  it.each([undefined, "Bearer wrong"])("the 401 names the sign-in, with %s", async (header) => {
    const app = await startTools([Tools, McpRoute], { mcp: { ...mcp, path: undefined } });
    const headers: Record<string, string> = header ? { authorization: header } : {};
    for (const method of ["POST", "GET"]) {
      const response = await fetch(app.url, { method, headers });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(challenge);
    }
  });

  it("a token that works only there reaches the tools, on both kinds of routes", async () => {
    for (const own of [true, false]) {
      const app = await startTools(own ? [Tools, McpRoute] : [Tools], {
        mcp: own ? { ...mcp, path: undefined } : mcp,
        setup: (moost) => void moost.applyGlobalInterceptors(connectorsOnlyOnMcp),
      });
      const headers = await headersOf(app, connector("orders:write"));
      const client = await app.connect(headers);
      expect(textOf(await client.callTool({ name: "write" }))).toBe("ana");
      expect((await app.request("/other", { headers })).status).toBe(403);
    }
  });
});
