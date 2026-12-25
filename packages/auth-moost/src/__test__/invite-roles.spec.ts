import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { FlowWorkflow, issueInvite, issuerHeaders, prepareFlowApp } from "./flow-utils";

// WHY: whoever may invite could give any role by a hand-made request, an
// administrator's too, in an app that never said which roles an invite gives.

const INVALID = { inputRequired: { context: { errors: { roles: "Invalid role" } } } };

let ownRoles: string[] | undefined;

/** Its own list, which may be none. */
@Inherit()
@Injectable()
@Controller()
class OwnList extends FlowWorkflow {
  protected override getAvailableRoles() {
    return ownRoles;
  }
}

/** The server gives the role of every new account. */
@Inherit()
@Injectable()
@Controller()
class ServerRoles extends FlowWorkflow {
  protected override prepareUser(): Record<string, unknown> {
    return { roles: ["member"] };
  }
}

@Inherit()
@Injectable()
@Controller()
class ServerOnly extends ServerRoles {
  protected override resolveAdminForm() {
    return { collectRoles: false };
  }
}

@Inherit()
@Injectable()
@Controller()
class NoList extends FlowWorkflow {
  override async prepareAvailableRoles(): Promise<undefined> {
    return undefined;
  }
}

beforeEach(() => {
  ownRoles = undefined;
});

describe("roles at an invite", () => {
  it.each([
    ["no list", {}],
    ["an empty list", { invitableRoles: [] }],
    [
      "an empty list wins over allowAnyInviteRole",
      { invitableRoles: [], allowAnyInviteRole: true },
    ],
  ])("%s: none can be given, and the form has no picker", async (_, workflowOpts) => {
    const app = await prepareFlowApp({ workflowOpts });
    const headers = await issuerHeaders(app);
    const { body } = await app.start("auth/invite/start", headers);
    expect(body.inputRequired.context.public.admin.availableRoles).toEqual([]);
    const refused = await issueInvite(app, "a@x.test", { roles: ["admin"] }, headers);
    expect(refused.body).toMatchObject(INVALID);
    expect(await app.users.findByHandle("a@x.test")).toBeNull();
    const sent = await issueInvite(app, "a@x.test", {}, headers);
    expect(sent.body).toEqual({ sent: true });
  });

  it("allowAnyInviteRole: every role can be given", async () => {
    const app = await prepareFlowApp({ workflowOpts: { allowAnyInviteRole: true } });
    const sent = await issueInvite(app, "a@x.test", { roles: ["admin"] });
    expect(sent.body).toEqual({ sent: true });
    expect(await app.users.findByHandle("a@x.test")).toMatchObject({ roles: ["admin"] });
  });

  it("an own getAvailableRoles() that finds no list gives none, unless any is allowed", async () => {
    const app = await prepareFlowApp({ workflowClass: OwnList });
    const refused = await issueInvite(app, "a@x.test", { roles: ["admin"] });
    expect(refused.body).toMatchObject(INVALID);
    const open = await prepareFlowApp({
      workflowClass: OwnList,
      workflowOpts: { allowAnyInviteRole: true },
    });
    const sent = await issueInvite(open, "a@x.test", { roles: ["admin"] });
    expect(sent.body).toEqual({ sent: true });
  });

  // WHY: nobody picked these roles, so there is nothing to refuse.
  it.each([{}, { invitableRoles: [] }])(
    "a resend keeps the roles that the server gave (%j)",
    async (workflowOpts) => {
      const app = await prepareFlowApp({ workflowClass: ServerRoles, workflowOpts });
      const headers = await issuerHeaders(app);
      await issueInvite(app, "a@x.test", {}, headers);
      const { body } = await app.start("auth/invite/start", headers);
      const resend = { action: "resend", formData: { email: "a@x.test" } };
      expect((await app.submit(body.wfs, resend, headers)).body).toEqual({ sent: true });
      // An admin page may send the whole row: its roles are ignored.
      const again = (await app.start("auth/invite/start", headers)).body;
      const row = { action: "resend", formData: { email: "a@x.test", roles: ["admin"] } };
      expect((await app.submit(again.wfs, row, headers)).body).toEqual({ sent: true });
      expect(await app.users.findByHandle("a@x.test")).toMatchObject({ roles: ["member"] });
      expect(app.emails).toHaveLength(3);
    },
  );

  it("collectRoles: false: the form has no picker, submitted roles are ignored", async () => {
    const app = await prepareFlowApp({ workflowClass: ServerOnly });
    const headers = await issuerHeaders(app);
    const { body } = await app.start("auth/invite/start", headers);
    expect(body.inputRequired.context.public.admin.availableRoles).toEqual([]);
    const form = { formData: { email: "a@x.test", roles: ["admin"] } };
    expect((await app.submit(body.wfs, form, headers)).body).toEqual({ sent: true });
    const again = (await app.start("auth/invite/start", headers)).body;
    const resend = { action: "resend", formData: { email: "a@x.test" } };
    expect((await app.submit(again.wfs, resend, headers)).body).toEqual({ sent: true });
    expect(await app.users.findByHandle("a@x.test")).toMatchObject({ roles: ["member"] });
  });

  it("an app whose own prepare step sets no list gives none", async () => {
    const app = await prepareFlowApp({ workflowClass: NoList });
    const refused = await issueInvite(app, "a@x.test", { roles: ["admin"] });
    expect(refused.body).toMatchObject(INVALID);
  });
});
