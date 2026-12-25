import { Controller, Inherit } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { SessionsController } from "../sessions.controller";
import { AuthWorkflow } from "../workflow/auth-workflow";
import { type FlowWorkflow, prepareFlowApp, quietLogger } from "./flow-utils";

/** An app's subclass that overrides hooks only. */
@Inherit()
@Controller()
class HooksOnly extends AuthWorkflow {}

// WHY: the pages register the bundled classes as they are. The specs use a
// workflow subclass with a constructor of its own, so nothing saw that the
// container could not create `AuthWorkflow` itself: the app did not start.
describe("the bundled controllers registered without a subclass", () => {
  it.each([AuthWorkflow, HooksOnly])("start without a warning (%o)", async (workflowClass) => {
    const warnings: string[] = [];
    const app = await prepareFlowApp({
      logger: { ...quietLogger, trace() {}, warn: (text: unknown) => warnings.push(String(text)) },
      workflowClass: workflowClass as unknown as typeof FlowWorkflow,
      extraControllers: [SessionsController],
      authorizationServer: true,
      rateLimit: {},
    });
    await app.seedUser("ana", "Password123!");
    const res = await app.login("ana", "Password123!");
    // The password is accepted; the default options offer a second factor next.
    expect(res.body.inputRequired.context.public.mfaEnroll.mode).toBe("optional");
    expect(warnings).toEqual([]);
  });
});
