import type { TArbacRole } from "@aooth/arbac-moost";
import { Injectable } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { type FlowResponse, prepareFlowApp } from "./flow-utils";

// A rule scope returning null/undefined grants nothing — on ARBAC-guarded
// workflow steps too (the authorize interceptor runs for every event kind).

async function issueAs(scope: () => object | null) {
  const userRoles = new Map<string, string[]>();
  const app = await prepareFlowApp({
    arbac: {
      roles: [
        {
          id: "inviter",
          rules: [{ resource: "auth.invite", action: "*", scope }],
        } satisfies TArbacRole<object, object>,
      ],
      userRoles,
    },
  });
  const admin = await app.seedUser("admin", "Password123!");
  userRoles.set(admin, ["inviter"]);
  const { accessToken } = await app.auth.issue(admin);
  const start = await app.start("auth/invite/start", { authorization: `Bearer ${accessToken}` });
  return { app, start };
}

describe("nullish scope on an ARBAC-guarded workflow step", () => {
  it("denies the invite issue phase with 403", async () => {
    const { app, start } = await issueAs(() => null);
    expect(start.status).toBe(403);
    expect(app.emails).toEqual([]);
  });

  it("a non-null scope still lets the issue phase start", async () => {
    const { start } = await issueAs(() => ({}));
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    expect(start.body.inputRequired?.payload?.id).toBe("InviteForm");
  });
});

// WHY: the roles an inviter may grant come from evaluating `assign:<role>`. An
// evaluation that fails says nothing about the grant, so it must not end in
// "every role".
describe("the roles an inviter may grant", () => {
  async function invite(assignScope: () => object) {
    const userRoles = new Map<string, string[]>();
    const app = await prepareFlowApp({
      workflowOpts: { invitableRoles: ["admin", "editor"] },
      arbac: {
        roles: [
          {
            id: "inviter",
            rules: [
              { resource: "auth.invite", action: "start" },
              { resource: "auth.invite", action: "assign:editor", scope: assignScope },
            ],
          } satisfies TArbacRole<object, object>,
        ],
        userRoles,
      },
    });
    const admin = await app.seedUser("admin", "Password123!");
    userRoles.set(admin, ["inviter"]);
    const { accessToken } = await app.auth.issue(admin);
    return app.start("auth/invite/start", { authorization: `Bearer ${accessToken}` });
  }

  const offered = (res: FlowResponse) =>
    res.body.inputRequired?.context?.public?.admin?.availableRoles;

  it("are the granted ones", async () => {
    const res = await invite(() => ({}));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(offered(res)).toEqual(["editor"]);
  });

  it("fail the invite when they cannot be evaluated", async () => {
    const res = await invite(() => {
      throw new Error("attributes unavailable");
    });
    expect(res.status).toBe(500);
    expect(res.body.inputRequired).toBeUndefined();
  });

  it("fail the invite when the user provider cannot be created", async () => {
    @Injectable()
    class BrokenProvider {
      constructor() {
        throw new Error("no connection");
      }
      getUserId() {}
    }
    const app = await prepareFlowApp({
      workflowOpts: { invitableRoles: ["admin", "editor"] },
      arbacUserProvider: BrokenProvider,
    });
    const admin = await app.seedUser("admin", "Password123!");
    const { accessToken } = await app.auth.issue(admin);
    const res = await app.start("auth/invite/start", { authorization: `Bearer ${accessToken}` });
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.inputRequired).toBeUndefined();
  });

  it("are the configured ones in an app without ARBAC", async () => {
    const app = await prepareFlowApp({ workflowOpts: { invitableRoles: ["admin", "editor"] } });
    const admin = await app.seedUser("admin", "Password123!");
    const { accessToken } = await app.auth.issue(admin);
    const res = await app.start("auth/invite/start", { authorization: `Bearer ${accessToken}` });
    expect(offered(res)).toEqual(["admin", "editor"]);
  });
});
