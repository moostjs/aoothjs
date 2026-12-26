import { ArbacAction, ArbacResource, useArbac } from "@aooth/arbac-moost";
import { McpTool } from "@moostjs/event-mcp";
import { Controller, useControllerContext, withControllerContext } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { useAuth } from "../auth.composables";
import { Public } from "../auth.decorator";
import { AuthGuarded } from "../auth.guard";
import { bearer, OpenMcpRoute, startTools, textOf } from "./mcp-utils";

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
async function scopesTwice() {
  const before = useArbac().getScopes();
  await pause();
  // A fork of the call, as a delegation to another controller makes one.
  const inFork = withControllerContext(useControllerContext().getController(), "find", () =>
    useArbac().getScopes(),
  );
  return JSON.stringify([before, inFork]);
}
/** Hides a tool from a user without this right. */
const allowed = (resource: string, action: string) => async () =>
  (await useArbac().evaluate({ resource, action })).allowed;

@Controller()
@ArbacResource("orders")
class Tools {
  @McpTool("find")
  @ArbacAction("read")
  find() {
    return scopesTwice();
  }
  @McpTool("write")
  @ArbacAction("write")
  write() {
    return scopesTwice();
  }
  @McpTool("open")
  @Public()
  open() {
    return JSON.stringify(useArbac().getScopes() ?? "none");
  }
  @McpTool("remove", { visible: allowed("orders", "remove") })
  @ArbacAction("remove")
  remove() {
    return "ok";
  }
  @McpTool("boss_who")
  @ArbacAction("write")
  @AuthGuarded({ cookie: { name: "boss_session" } })
  async bossWho() {
    await pause();
    return (await useArbac().principal()).userId + useAuth().getUserId();
  }
}

const rule = (action: string) => ({
  resource: "orders",
  action,
  scope: () => ({ filter: { action } }),
});
const mcpRoute = { resource: "McpEndpoint", action: "mcpEndpoint", scope: () => ({ filter: {} }) };

async function start(tools: Array<new (...args: never[]) => unknown> = [Tools]) {
  const app = await startTools(tools, {
    arbac: {
      userRoles: new Map([
        ["ana", ["reader"]],
        ["boss", ["reader", "boss"]],
      ]),
      roles: [
        { id: "reader", rules: [mcpRoute, rule("read")] },
        { id: "boss", rules: [rule("write"), rule("remove")] },
      ],
    },
  });
  return { ...app, ana: await app.tokenOf("ana"), boss: await app.tokenOf("boss") };
}
const scopes = (action: string) => {
  const list = [{ filter: { action } }];
  return JSON.stringify([list, list]);
};

describe("ARBAC on a tool", () => {
  it("lets the user do what a role allows, and says what is missing", async () => {
    const { connect, ana } = await start();
    const client = await connect(bearer(ana));
    expect(textOf(await client.callTool({ name: "find" }))).toBe(scopes("read"));
    expect(textOf(await client.callTool({ name: "write" }))).toBe(
      '! ARBAC_INSUFFICIENT_PRIVILEGES: Insufficient privileges for action "write" on resource "orders"',
    );
  });

  // WHY: a tool without a permission check of its own read the scopes of its route.
  it("gives a tool its own scopes, never those of the route", async () => {
    const { callOnce, boss } = await start();
    expect((await callOnce("write", bearer(boss))).text).toBe(scopes("write"));
    expect((await callOnce("open", bearer(boss))).text).toBe('"none"');
  });

  it("asks for the user that the guard of the tool found", async () => {
    const { callOnce, ana, boss } = await start();
    const cookie = `aooth_session=${ana}; boss_session=${boss}`;
    expect((await callOnce("boss_who", { cookie })).text).toBe("bossboss");
    expect((await callOnce("write", { cookie })).text).toMatch(/^! ARBAC_INSUFFICIENT/);
  });

  it("nobody signed in, on a public route: a refusal, not an error of the server", async () => {
    const { callOnce } = await start([Tools, OpenMcpRoute]);
    expect((await callOnce("find")).text).toBe("! AOOTH_AUTH_REQUIRED: Unauthorized");
    expect((await callOnce("open")).text).toBe('"none"');
  });

  it("`visible` hides a tool that the user may not call", async () => {
    const { connect, ana, boss } = await start();
    const namesFor = async (token: string) =>
      (await (await connect(bearer(token))).listTools()).tools.map(({ name }) => name);
    expect(await namesFor(ana)).toEqual(["find", "write", "open", "boss_who"]);
    expect(await namesFor(boss)).toContain("remove");
    const client = await connect(bearer(ana));
    await expect(client.callTool({ name: "remove" })).rejects.toThrow("no tool");
  });
});
