import { Controller, Inherit, Injectable } from "moost";
import { expect, it } from "vite-plus/test";

import { type FlowResponse, FlowWorkflow, prepareFlowApp } from "./flow-utils";

@Inherit()
@Injectable()
@Controller()
class RejectWorkflow extends FlowWorkflow {
  protected override resolveSessionPolicy() {
    return { concurrencyLimit: { max: 1, onLimit: "reject" as "reject" | "kickPrompt" } };
  }
  protected override resolveMfaPolicy() {
    return { mode: "disabled" as const, availableTransports: [], issuer: "Test" };
  }
}

@Inherit()
@Injectable()
@Controller()
class KickWorkflow extends RejectWorkflow {
  protected override resolveSessionPolicy() {
    return { concurrencyLimit: { max: 1, onLimit: "kickPrompt" as const } };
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

it("a session that can only still refresh: 'reject' lets the user in, 'kickPrompt' offers to end it", async () => {
  // WHY: a lost device keeps its refresh token for weeks; 'reject' would lock the user out.
  for (const [workflowClass, form] of [
    [RejectWorkflow, undefined],
    [KickWorkflow, "ConcurrencyLimitForm"],
  ] as const) {
    const app = await prepareFlowApp({ workflowClass });
    const id = await app.seedUser("alice", "Password123!");
    const lost = await app.auth.issue(id, { refresh: { ttl: 3_600_000 } });
    await app.auth.revoke(lost.accessToken);

    const started = await app.start("auth/login/flow");
    const res = await app.submit(started.body.wfs, {
      formData: { username: "alice", password: "Password123!" },
    });
    expect(formOf(res), JSON.stringify(res.body).slice(0, 300)).toBe(form);
    expect(res.body.finished === true).toBe(form === undefined);
  }
});
