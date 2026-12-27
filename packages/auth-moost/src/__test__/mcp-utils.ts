import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Mcp, MoostMcp } from "@moostjs/event-mcp";
import { Controller } from "moost";
import type { AddressInfo } from "node:net";
import { afterEach, vi } from "vite-plus/test";

import { Public } from "../auth.decorator";
import { prepareControllerApp, type PrepareControllerOpts } from "./controller-utils";

type McpOptions = ConstructorParameters<typeof MoostMcp>[0];

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  vi.restoreAllMocks();
});

/** A route for the tools that nobody has to sign in for. */
@Controller()
export class OpenMcpRoute {
  @Mcp()
  @Public()
  mcp() {}
}

/** The route for the tools, with the guards of the app. */
@Controller()
class McpRoute {
  @Mcp()
  mcp() {}
}

/** An app on a real port that serves `tools` at `/mcp`. `ownRoute`: one of them is the route. */
export async function startTools(
  tools: Array<new (...args: never[]) => unknown>,
  {
    mcp,
    ownRoute = tools.includes(OpenMcpRoute),
    ...opts
  }: PrepareControllerOpts & { mcp?: Partial<McpOptions>; ownRoute?: boolean } = {},
) {
  const app = await prepareControllerApp({
    endpoints: false,
    ...opts,
    extraControllers: ownRoute ? tools : [McpRoute, ...tools],
    setup: (moost) => {
      moost.adapter(new MoostMcp({ name: "Shop", ...mcp }));
      opts.setup?.(moost);
    },
  });
  await app.http.listen(0, "127.0.0.1");
  const server = app.http.getHttpApp().getServer()!;
  cleanups.push(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const validate = vi.spyOn(app.auth, "validate");
  const tokenOf = async (userId: string) => (await app.auth.issue(userId)).accessToken;

  /** The official client. */
  const connect = async (headers: Record<string, string> = {}) => {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }),
    );
    cleanups.push(() => client.close());
    return client;
  };
  /**
   * One request with one call, without a client around it. In process, so its
   * body is never late and no guard asks again.
   */
  const callOnce = async (name: string, headers: Record<string, string> = {}) => {
    const response = (await app.http.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: {} },
      }),
    }))!;
    const body = await response.text();
    const message = body.split("\n").find((line) => line.startsWith("data: {"));
    const { result } = JSON.parse(message?.slice(6) ?? body) as { result?: unknown };
    return { response, text: result ? textOf(result) : undefined };
  };
  return { ...app, url, validate, tokenOf, connect, callOnce };
}

/** What the assistant reads; an error starts with "! ". */
export function textOf(result: unknown): string {
  const { content, isError } = result as {
    content: Array<{ text?: string }>;
    isError?: boolean;
  };
  return (isError ? "! " : "") + content.map(({ text }) => text).join("\n");
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
