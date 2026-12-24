import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { AuthWorkflow } from "../workflow/auth-workflow";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import { FlowWorkflow, issueInvite, prepareFlowApp, type PrepareFlowOpts } from "./flow-utils";

// WHY: `auth/invite/start` is on the public trigger, for the invitee's link.
// Its ARBAC marks protect nothing in an app without ARBAC: anyone could create
// accounts, with any role, and have the app send the mail.

let allowed: boolean | undefined;
const asked: Array<string | undefined> = [];

/** The bundled permission rule, or the app's own answer (`allowed`). */
@Inherit()
@Injectable()
@Controller()
class InviteWorkflow extends FlowWorkflow {
  protected override async resolveInvitePermission(ctx: AuthWfCtx): Promise<boolean> {
    if (allowed === undefined) {
      return AuthWorkflow.prototype["resolveInvitePermission"].call(this, ctx);
    }
    asked.push(ctx.email);
    return allowed;
  }
}

beforeEach(() => {
  allowed = undefined;
  asked.length = 0;
});

async function boot(opts: PrepareFlowOpts = {}) {
  const app = await prepareFlowApp({ workflowClass: InviteWorkflow, ...opts });
  const id = await app.seedUser("issuer@example.test", "Password123!");
  const { accessToken } = await app.auth.issue(id);
  return { app, id, headers: { authorization: `Bearer ${accessToken}` } };
}

const REFUSED = { status: 403, body: { code: "AOOTH_INVITE_NOT_ALLOWED" } };
const ANONYMOUS = { status: 401, body: { code: "AOOTH_NOT_AUTHENTICATED" } };

describe("who may issue an invite in an app without ARBAC", () => {
  it("nobody, until the app says so", async () => {
    const { app, headers } = await boot();
    expect(await app.start("auth/invite/start")).toMatchObject(ANONYMOUS);
    expect(await app.start("auth/invite/start", headers)).toMatchObject(REFUSED);
  });

  it("whom resolveInvitePermission allows, never an anonymous caller", async () => {
    allowed = true;
    const { app, headers } = await boot();
    expect(await app.start("auth/invite/start")).toMatchObject(ANONYMOUS);
    const sent = await issueInvite(app, "new@example.test", {}, headers);
    expect(sent.body).toEqual({ sent: true });
    expect(app.emails.map((e) => e.target)).toEqual(["new@example.test"]);
  });

  it("the form of a permitted issuer is no use to anyone else", async () => {
    allowed = true;
    const { app, headers } = await boot();
    const { wfs } = (await app.start("auth/invite/start", headers)).body;
    const form = { formData: { email: "new@example.test", roles: [] } };
    expect(await app.submit(wfs, form)).toMatchObject(ANONYMOUS);
    allowed = false;
    expect(await app.submit(wfs, form, headers)).toMatchObject(REFUSED);
    expect(app.emails).toEqual([]);
    expect(await app.users.findByHandle("new@example.test")).toBeNull();
  });

  it("the invitee's link needs neither", async () => {
    allowed = true;
    const { app, headers } = await boot();
    await issueInvite(app, "new@example.test", {}, headers);
    allowed = false;
    const opened = await app.submit(app.emails[0].token, {});
    expect(opened.body.inputRequired?.payload?.id).toBe("SetPasswordForm");
  });
});
