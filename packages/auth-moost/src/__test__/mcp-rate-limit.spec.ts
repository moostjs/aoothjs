import { Get } from "@moostjs/event-http";
import { McpPrompt, McpTool, useMcpCall } from "@moostjs/event-mcp";
import { Controller, defineBeforeInterceptor, Intercept, TInterceptorPriority } from "moost";
import { describe, expect, it, vi } from "vite-plus/test";

import { setRateLimitSubject, useRateLimit } from "../rate-limit/composables";
import { RateLimit, RateLimited } from "../rate-limit/decorator";
import { warnUnenforcedRateLimits } from "../rate-limit/start-check";
import { bearer, startTools, textOf } from "./mcp-utils";

// WHY: the rate limit ran on HTTP events only: `@RateLimit` on a tool of an AI
// assistant did nothing, and nobody was told.

const REFUSED = expect.stringMatching(/^! RATE_LIMITED: \S/);

const byTenant = defineBeforeInterceptor(
  () => setRateLimitSubject("tenant", useMcpCall().tool),
  TInterceptorPriority.GUARD,
);

@Controller()
class Tools {
  @McpTool("limited")
  @RateLimit("2/1m | Wait {{delta}}")
  limited() {
    return "ok";
  }
  @McpTool("per_user")
  @RateLimit("1/1m", { key: "user" })
  perUser() {
    return "ok";
  }
  @McpTool("free")
  free() {
    return String(useRateLimit().decision?.limit ?? "none");
  }
  @McpTool("tenant_a")
  @Intercept(byTenant)
  @RateLimit("1/1m", { key: "tenant", id: "test.tenant" })
  tenantA() {
    return "ok";
  }
  @McpTool("tenant_b")
  @Intercept(byTenant)
  @RateLimit("1/1m", { key: "tenant", id: "test.tenant" })
  tenantB() {
    return "ok";
  }
  @Get("both")
  @McpTool("both")
  both() {
    return "ok";
  }
}

@Controller()
@RateLimit("1/1m")
class LimitedTools {
  @McpTool("of_class")
  ofClass() {
    return "ok";
  }
}

const start = async (opts: Parameters<typeof startTools>[1] = {}) => {
  const app = await startTools([Tools, LimitedTools], { rateLimit: {}, ...opts });
  return { ...app, ana: bearer(await app.tokenOf("ana")), bob: bearer(await app.tokenOf("bob")) };
};

describe("@RateLimit on a tool", () => {
  it("counts each call, and the assistant reads the message", async () => {
    const { connect, ana } = await start();
    const client = await connect(ana);
    const call = async (name: string) => textOf(await client.callTool({ name }));
    expect(await call("limited")).toBe("ok");
    expect(await call("limited")).toBe("ok");
    expect(await call("limited")).toMatch(/^! RATE_LIMITED: Wait \d+/);
    expect(await call("free")).toBe("none");
    expect(await call("of_class")).toBe("ok");
    expect(await call("of_class")).toEqual(REFUSED);
  });

  it("leaves the response of the request alone", async () => {
    const { callOnce, ana } = await start();
    expect((await callOnce("of_class", ana)).text).toBe("ok");
    const { text, response } = await callOnce("of_class", ana);
    expect(text).toEqual(REFUSED);
    expect(response.status).toBe(200);
    expect(response.headers.get("ratelimit-limit")).toBeNull();
    expect(response.headers.get("retry-after")).toBeNull();
  });

  it("knows the user, also the subject that each call sets for itself", async () => {
    const { callOnce, ana, bob } = await start();
    const call = async (name: string, headers = ana) => (await callOnce(name, headers)).text;
    expect(await call("per_user")).toBe("ok");
    expect(await call("per_user")).toEqual(REFUSED);
    expect(await call("per_user", bob)).toBe("ok");
    expect(await call("tenant_a")).toBe("ok");
    expect(await call("tenant_b")).toBe("ok");
    expect(await call("tenant_a")).toEqual(REFUSED);
  });

  it("works with @RateLimited() on the tool alone", async () => {
    @Controller()
    class OwnTools {
      @McpTool("own")
      @RateLimit("1/1m")
      @RateLimited()
      own() {
        return "ok";
      }
    }
    const app = await startTools([OwnTools]);
    const headers = bearer(await app.tokenOf("ana"));
    expect((await app.callOnce("own", headers)).text).toBe("ok");
    expect((await app.callOnce("own", headers)).text).toEqual(REFUSED);
  });
});

describe("the default rules of the app", () => {
  it("count the request, and not the call again", async () => {
    const { callOnce, request, ana } = await start({
      rateLimit: { rules: ["3/1m"], id: "test.app" },
    });
    for (const left of ["2", "1"]) {
      const { text, response } = await callOnce(left === "2" ? "free" : "both", ana);
      expect(text).toBe(left === "2" ? "3" : "ok");
      expect(response.headers.get("ratelimit-remaining")).toBe(left);
      expect(response.headers.get("ratelimit-policy")).toBe("3;w=60");
    }
    expect((await request("/both", { headers: ana })).status).toBe(200);
    expect((await request("/both", { headers: ana })).status).toBe(429);
    expect((await callOnce("free", ana)).response.status).toBe(429);
  });
});

it("a tool whose @RateLimit nothing enforces is named at the start", async () => {
  const { moost } = await startTools([Tools, LimitedTools]);
  const warn = vi.fn();
  warnUnenforcedRateLimits(moost, { warn } as never);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain(
    "@RateLimit of 5 routes (limited, per_user, tenant_a, tenant_b, of_class)",
  );
});

it("a prompt counts like a tool: limited when it is used, named at the start", async () => {
  @Controller()
  class Prompts {
    @McpPrompt("plan")
    @RateLimit("1/1m")
    plan() {
      return "Plan my day";
    }
  }
  const { moost } = await startTools([Prompts]);
  const warn = vi.fn();
  warnUnenforcedRateLimits(moost, { warn } as never);
  expect(warn.mock.calls[0]?.[0]).toContain("@RateLimit of 1 route (plan)");

  const app = await startTools([Prompts], { rateLimit: {} });
  const client = await app.connect(bearer(await app.tokenOf("ana")));
  await client.getPrompt({ name: "plan" });
  await expect(client.getPrompt({ name: "plan" })).rejects.toThrow("RATE_LIMITED");
});
