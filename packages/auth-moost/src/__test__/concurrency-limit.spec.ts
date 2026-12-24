import { Controller, Inherit, Injectable } from "moost";
import { expect, it } from "vite-plus/test";

import { type FlowResponse, FlowWorkflow, prepareFlowApp } from "./flow-utils";

@Inherit()
@Injectable()
@Controller()
class RejectWorkflow extends FlowWorkflow {
  protected override resolveSessionPolicy() {
    return { concurrencyLimit: { max: 1, onLimit: "reject" as const } };
  }
  protected override resolveMfaPolicy() {
    return { mode: "disabled" as const, availableTransports: [], issuer: "Test" };
  }
}

const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;

it("onLimit 'reject': the refused sign-in goes on once the other session ended", async () => {
  // WHY: the form resumed with the count of its first arrival and refused for ever.
  const app = await prepareFlowApp({ workflowClass: RejectWorkflow });
  const id = await app.seedUser("alice", "Password123!");
  await app.auth.issue(id, { sessionId: "other" });

  const started = await app.start("auth/login/flow");
  const refused = await app.submit(started.body.wfs, {
    formData: { username: "alice", password: "Password123!" },
  });
  expect(formOf(refused), JSON.stringify(refused.body).slice(0, 300)).toBe("ConcurrencyLimitForm");
  const still = await app.submit(refused.body.wfs, { formData: {} });
  expect(formOf(still)).toBe("ConcurrencyLimitForm");

  await app.auth.revokeSession(id, "other");
  const done = await app.submit(still.body.wfs, { formData: {} });
  expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
  expect(await app.auth.listSessions(id)).toHaveLength(1);
});
