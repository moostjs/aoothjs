import { Get } from "@moostjs/event-http";
import { Controller, Inherit } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { AuthController } from "../auth.controller";
import { RateLimit, RateLimited } from "../rate-limit/decorator";
import { prepareFlowApp, type PrepareFlowOpts, quietLogger } from "./flow-utils";

@Controller("reports")
@RateLimit("5/1m")
class ReportsController {
  @Get("heavy")
  heavy() {
    return "ok";
  }
  @Get("free")
  @RateLimit(false)
  free() {
    return "ok";
  }
}

@Inherit()
@Controller("auth")
@RateLimited()
class LimitedAuthController extends AuthController {}

/** The `@RateLimit` warnings of one start. */
async function startWarnings(opts: PrepareFlowOpts): Promise<string[]> {
  const warnings: string[] = [];
  const warn = (text: unknown) => void warnings.push(String(text));
  await prepareFlowApp({ logger: { ...quietLogger, trace() {}, warn }, ...opts });
  return warnings.filter((text) => text.includes("@RateLimit"));
}

// WHY: `@RateLimit` alone does nothing. An app without the interceptors took any
// number of sign-in attempts from one caller, and nothing told its author.
describe("an app that starts without rateLimitInterceptors()", () => {
  it("is warned once, about the bundled routes and its own", async () => {
    const warnings = await startWarnings({ extraControllers: [ReportsController] });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^\[aooth\] Nothing enforces the @RateLimit of \d+ routes \(/);
    expect(warnings[0]).toContain("applyGlobalInterceptors(...rateLimitInterceptors())");
    expect(warnings[0]).toContain("/reports/heavy");
    expect(warnings[0]).not.toContain("/reports/free");
  });

  it("is warned once also when AuthController is mounted twice", async () => {
    const extraControllers = [["v2", AuthController]];
    expect(await startWarnings({ extraControllers })).toHaveLength(1);
  });

  it("is not warned with the interceptors, installed for the app or on the controller", async () => {
    expect(await startWarnings({ rateLimit: {} })).toEqual([]);
    expect(await startWarnings({ controllerClass: LimitedAuthController })).toEqual([]);
  });
});
