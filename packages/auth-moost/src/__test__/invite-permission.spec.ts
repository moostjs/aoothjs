import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { type AuthDeliveryPayload, AuthWorkflow } from "../workflow/auth-workflow";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import { useAuth } from "../auth.composables";
import {
  FlowWorkflow,
  issueInvite,
  prepareFlowApp,
  type PrepareFlowOpts,
  setPasswordInput,
} from "./flow-utils";

// WHY: `auth/invite/start` is on the public trigger, for the invitee's link.
// Its ARBAC marks protect nothing in an app without ARBAC: anyone could create
// accounts, with any role, and have the app send the mail.

let allowed: boolean | undefined;
/** Forms are opened without the name of the opener in their state. */
let dropOpener = false;
/** The roles each user may give; `undefined`: the bundled rule. */
let grantable: Record<string, string[]> | undefined;
const codes: string[] = [];
const asked: Array<string | undefined> = [];

/** The bundled permission rule, or the app's own answer (`allowed`). */
@Inherit()
@Injectable()
@Controller()
class InviteWorkflow extends FlowWorkflow {
  protected override deliver(payload: AuthDeliveryPayload): void {
    if ("code" in payload) codes.push(String(payload.code));
  }
  override async initInviteAdmin(ctx: AuthWfCtx): Promise<undefined> {
    await super.initInviteAdmin(ctx);
    if (dropOpener) delete ctx.admin?.invitedBy;
  }
  protected override getAvailableRoles() {
    return grantable ? grantable[useAuth().getUserId()] : super.getAvailableRoles();
  }
  protected override async resolveInvitePermission(ctx: AuthWfCtx): Promise<boolean> {
    if (allowed === undefined) {
      return AuthWorkflow.prototype["resolveInvitePermission"].call(this, ctx);
    }
    asked.push(ctx.email);
    return allowed;
  }
}

beforeEach(() => {
  codes.length = 0;
  allowed = undefined;
  grantable = undefined;
  dropOpener = false;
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

  // WHY: the roles were read when the form was opened, and its token does not expire.
  it("an open form gives no roles that its submitter may not give now", async () => {
    allowed = true;
    const { app, id: boss, headers } = await boot();
    const manager = await app.seedUser("manager@example.test", "Password123!");
    const { accessToken } = await app.auth.issue(manager);
    grantable = { [boss]: ["sales", "finance"], [manager]: ["sales"] };
    const { wfs } = (await app.start("auth/invite/start", headers)).body;
    const form = { formData: { email: "new@example.test", roles: ["finance"] } };

    // another inviter with the boss's form
    const foreign = { authorization: `Bearer ${accessToken}` };
    expect(await app.submit(wfs, form, foreign)).toMatchObject(REFUSED);
    // the boss after losing the role
    const again = (await app.start("auth/invite/start", headers)).body.wfs;
    grantable[boss] = ["sales"];
    const later = await app.submit(again, form, headers);
    expect(JSON.stringify(later.body)).toContain("Invalid role");
    expect(await app.users.findByHandle("new@example.test")).toBeNull();

    grantable[boss] = ["finance"];
    expect((await app.submit(later.body.wfs, form, headers)).body).toEqual({ sent: true });
  });

  // WHY: a token that a client kept from an older server carries no opener.
  it("a form whose state does not name its opener is refused", async () => {
    allowed = true;
    dropOpener = true;
    const { app, headers } = await boot();
    const { wfs } = (await app.start("auth/invite/start", headers)).body;
    const form = { formData: { email: "new@example.test", roles: [] } };
    expect(await app.submit(wfs, form, headers)).toMatchObject(REFUSED);
  });

  it("the invitee's link needs neither", async () => {
    allowed = true;
    const { app, headers } = await boot();
    await issueInvite(app, "new@example.test", {}, headers);
    allowed = false;
    const opened = await app.submit(app.emails[0].token, {});
    expect(opened.body.inputRequired?.payload?.id).toBe("SetPasswordForm");
  });

  it("a user a script creates without an invite sets the password through recovery", async () => {
    const { app } = await boot();
    const user = await app.users.createUser("ann@example.test");
    await app.users.activateAccount(user.id);
    const start = await app.start("auth/recovery/flow");
    const sent = await app.submit(start.body.wfs, { formData: { email: "ann@example.test" } });
    const form = await app.submit(sent.body.wfs, {
      formData: { code: codes[0], rememberDevice: false },
    });
    expect(form.body.inputRequired?.payload?.id, JSON.stringify(form.body)).toBe("SetPasswordForm");
    await app.submit(form.body.wfs, setPasswordInput);
    const { newPassword } = setPasswordInput.formData;
    expect(await app.users.verifyPassword(user.id, newPassword)).toBe(true);
  });
});
