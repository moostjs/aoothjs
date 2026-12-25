import { useAtscriptWf } from "@atscript/moost-wf";
import { Post } from "@moostjs/event-http";
import { Step, Workflow, WorkflowParam, WorkflowSchema } from "@moostjs/event-wf";
import { Controller } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { MagicLinkConfirmForm } from "../atscript/models/forms.as";
import { Public } from "../auth.decorator";
import { WfTrigger } from "../wf-trigger/decorator";
import { WfTriggerProvider } from "../wf-trigger/provider";
import { CLICK, prepareFlowApp } from "./flow-utils";

type Setup = { shop: string; skip?: boolean };

const opened: string[] = [];
let trigger: WfTriggerProvider;

@Public()
@Controller()
class SetupLinks {
  constructor(provider: WfTriggerProvider) {
    trigger = provider;
  }

  @Post("setup")
  @WfTrigger({ allow: [], resumeOnly: ["shop/setup"] })
  route() {}

  @Workflow("shop/setup")
  @WorkflowSchema<Setup>([{ condition: (ctx) => !ctx.skip, id: "shop/setup/confirm" }])
  flow() {}

  @Step("shop/setup/confirm")
  confirm(@WorkflowParam("context") setup: Setup) {
    useAtscriptWf(MagicLinkConfirmForm).resolveInput();
    opened.push(setup.shop);
  }
}

const boot = async () => {
  opened.length = 0;
  return prepareFlowApp({ extraControllers: [SetupLinks] });
};

describe("WfTriggerProvider.mint()", () => {
  it("makes a link without a request that works once, on a route that cannot start the flow", async () => {
    const app = await boot();
    const { token, expiresAt } = await trigger.mint({
      wfid: "shop/setup",
      context: { shop: "north" },
      ttl: 60_000,
    });
    expect(token).toMatch(/^store\./);
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
    expect((await trigger.peek(token!))?.context).toMatchObject({ shop: "north" });

    expect((await app.post("/setup", { wfid: "shop/setup" })).status).toBe(403);
    expect((await app.post("/setup", { wfs: token, input: CLICK })).status).toBe(201);
    expect(opened).toEqual(["north"]);
    expect((await app.post("/setup", { wfs: token, input: CLICK })).status).toBe(410);
    expect(opened).toEqual(["north"]);
  });

  it("gives no token when the flow ends without a form", async () => {
    await boot();
    const done = await trigger.mint({ wfid: "shop/setup", context: { shop: "north", skip: true } });
    expect(done.token).toBeUndefined();
  });
});
