import type { IssueOptions } from "@aooth/auth";
import { tokenPolicyToIssueOptions } from "@aooth/auth/authz";
import { Post } from "@moostjs/event-http";
import { Controller } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { Public } from "../auth.decorator";
import { requireGrantedScope } from "../authz/granted-scope";
import { prepareControllerApp } from "./controller-utils";

const resourceMetadataUrl = "https://shop.test/.well-known/oauth-protected-resource/mcp";
// (a function here, a text in `mcp-scope.spec.ts`)
const requireScope = requireGrantedScope({ resourceMetadataUrl: () => resourceMetadataUrl });

@Controller("orders")
class OrdersController {
  @Post("write")
  write() {
    requireScope("orders:write");
    return "ok";
  }
  @Post("both")
  both() {
    requireScope("orders:read orders:write");
    return "ok";
  }
  @Post("open")
  @Public()
  open() {
    requireScope("orders:write");
    return "ok";
  }
}

const connector = (scope?: string, kind?: string) =>
  tokenPolicyToIssueOptions({ ...(kind && { kind }) }, "client-1", scope);

const pat = (scope: string) => ({ kind: "pat", metadata: { scope } });

async function boot(globalGuard = true) {
  const app = await prepareControllerApp({ extraControllers: [OrdersController], globalGuard });
  return async (path: string, options?: IssueOptions | null, cookie = false) => {
    const headers: Record<string, string> = {};
    if (options !== undefined) {
      const { accessToken } = await app.auth.issue("ana", options ?? undefined);
      if (cookie) headers.cookie = `aooth_session=${accessToken}`;
      else headers.authorization = `Bearer ${accessToken}`;
    }
    const { status, body, response } = await app.request(`/orders/${path}`, {
      method: "POST",
      headers,
    });
    const challenge = response?.headers.get("www-authenticate");
    return { status, code: (body as { code?: string }).code, challenge };
  };
}

const refused = (scope: string) => ({
  status: 403,
  code: "AOOTH_SCOPE_REQUIRED",
  challenge: `Bearer error="insufficient_scope", resource_metadata="${resourceMetadataUrl}", scope="${scope}"`,
});

describe("requireGrantedScope()", () => {
  it("the own session of a person has all rights, in a cookie or a header", async () => {
    const call = await boot();
    expect(await call("write", null)).toMatchObject({ status: 201 });
    expect(await call("write", null, true)).toMatchObject({ status: 201 });
  });

  it("a connected app needs the scope that the user granted", async () => {
    const call = await boot();
    expect(await call("write", connector("orders:write"))).toMatchObject({ status: 201 });
    expect(await call("write", connector("orders:read orders:write"))).toMatchObject({
      status: 201,
    });
    expect(await call("both", connector("orders:write orders:read"))).toMatchObject({
      status: 201,
    });
  });

  // WHY: an older client asks for exactly the scopes it is told, and loses the
  // others with its new token.
  it("asks for the missing scope together with those it has", async () => {
    const call = await boot();
    expect(await call("write", connector("orders:read"))).toEqual(
      refused("orders:read orders:write"),
    );
    expect(await call("both", connector("orders:read"))).toEqual(
      refused("orders:read orders:write"),
    );
    // MCP: a server should not ask for `offline_access`.
    expect(await call("write", connector("offline_access orders:read"))).toEqual(
      refused("orders:read orders:write"),
    );
    expect(await call("write", connector("orders:write-all"))).toMatchObject({ status: 403 });
  });

  // WHY: "no scope" must never read as "all scopes". Only a session of the person
  // has none by nature.
  it.each<[string, IssueOptions]>([
    ["that asked for none", connector()],
    ["that asked for none, with a kind of its own", connector("", "mcp-session")],
    ["whose policy calls it a session", connector("", "session")],
    ["whose store lost the scope", { kind: "mcp-session" }],
    ["known only by its client id", { metadata: { authzClientId: "client-1" } }],
    ["made as a personal access token", { kind: "pat" }],
    ["of a command line tool", { kind: "cli-session" }],
    ["with a list of its own called scope", { scope: ["orders:write"] } as IssueOptions],
  ])("a token %s is refused", async (_, options) => {
    const call = await boot();
    expect(await call("write", options)).toEqual(refused("orders:write"));
  });

  it("a personal access token has the scopes it was made with", async () => {
    const call = await boot();
    expect(await call("write", pat("orders:write"))).toMatchObject({ status: 201 });
    expect(await call("write", pat("orders:read"))).toMatchObject({ status: 403 });
  });

  it("nobody signed in is a 401 that names the sign-in", async () => {
    const call = await boot();
    expect(await call("open")).toEqual({
      status: 401,
      code: "AOOTH_AUTH_REQUIRED",
      challenge: `Bearer resource_metadata="${resourceMetadataUrl}", scope="orders:write"`,
    });
  });

  // WHY: a 401 would send the user to a sign-in that can never help.
  it("without a guard for the request it is a mistake of the app", async () => {
    const call = await boot(false);
    expect(await call("write", null)).toMatchObject({ status: 500, challenge: null });
  });
});
