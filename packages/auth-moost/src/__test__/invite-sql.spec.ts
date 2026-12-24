import type { UserCredentials } from "@aooth/user";
import { type AuthUserTable, UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import { AoothUserCredentials } from "@aooth/user/atscript-db/model";
import { AtscriptDbTable } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import {
  completeAccept,
  FlowWorkflow,
  INVITEE_PASSWORD,
  InviteContextWorkflow,
  issueInvite,
  prepareFlowApp,
  type PreparedFlowApp,
} from "./flow-utils";

// A pending invite written before 0.2 has no `account.inviteNonce`; on a SQL
// store the column reads back as NULL. The invite accept gates must treat it
// like an absent marker — while a real re-invite still supersedes the link.

let driver: BetterSqlite3Driver;
let table: AtscriptDbTable;
/** Issue the next invite the way aooth did before 0.2 (no link marker). */
let issueLegacy = false;

@Inherit()
@Injectable()
@Controller()
class PreMarkerWorkflow extends FlowWorkflow {
  override async createUser(ctx: AuthWfCtx): Promise<undefined> {
    await super.createUser(ctx);
    if (issueLegacy) {
      delete ctx.admin!.inviteNonce;
      await table.updateOne({ id: ctx.subject, account: { inviteNonce: null } });
    }
    return undefined;
  }
}

/** Issue an invite to `email` (with `context` as its app context); the issue phase must succeed. */
async function invite(app: PreparedFlowApp, email: string, context?: Record<string, unknown>) {
  const res = await issueInvite(app, email, {}, undefined, context);
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
}

/** A fresh in-memory SQLite user table, and an invite app (`workflowClass`) on it. */
async function bootSql(workflowClass: typeof FlowWorkflow): Promise<PreparedFlowApp> {
  driver = new BetterSqlite3Driver(":memory:");
  table = new AtscriptDbTable(AoothUserCredentials, new SqliteAdapter(driver));
  await table.ensureTable();
  await table.syncIndexes();
  return prepareFlowApp({
    workflowClass,
    workflowOpts: { autoLoginOnInvite: false },
    userStore: new UsersStoreAtscriptDb({ table: table as unknown as AuthUserTable }),
  });
}

afterEach(() => {
  driver.close();
});

/** The stored row as SQLite holds it (bypassing the store's read mapping). */
async function rawAccount(email: string): Promise<Record<string, unknown>> {
  const row = (await table.findOne({ filter: { username: email } })) as UserCredentials | null;
  return row!.account as unknown as Record<string, unknown>;
}

describe("A1: pre-0.2 invites on a SQL user store", () => {
  let app: PreparedFlowApp;

  beforeEach(async () => {
    issueLegacy = false;
    app = await bootSql(PreMarkerWorkflow);
  });

  it("a pending invite with a NULL inviteNonce resumes and accepts", async () => {
    issueLegacy = true;
    await invite(app, "legacy@x.test");
    expect((await rawAccount("legacy@x.test")).inviteNonce).toBeNull();

    const opened = await app.submit(app.emails[0].token);
    expect(opened.status, JSON.stringify(opened.body)).toBeLessThan(300);
    expect(opened.body.inputRequired?.payload?.id).toBe("SetPasswordForm");
    const res = await completeAccept(app, opened.body.wfs);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);

    const user = (await app.users.findByHandle("legacy@x.test"))!;
    expect(user.account.pendingInvitation).toBe(false);
    expect(user.account.active).toBe(true);
    expect(await app.users.verifyPassword(user.id, INVITEE_PASSWORD)).toBe(true);
  });

  it("a re-invite still supersedes the pre-0.2 link with 410", async () => {
    issueLegacy = true;
    await invite(app, "legacy@x.test");
    issueLegacy = false;
    await invite(app, "legacy@x.test"); // 'reuse' — writes a real marker
    expect(app.emails).toHaveLength(2);

    const stale = await app.submit(app.emails[0].token);
    expect(stale.status).toBe(410);
    expect(stale.body).toMatchObject({ code: "INVITE_REPLACED" });
    const fresh = await app.submit(app.emails[1].token);
    expect(fresh.body.inputRequired?.payload?.id).toBe("SetPasswordForm");
  });

  // WHY: the start-over of a used link is one merge patch on the `account` /
  // `password` / `mfa` JSON columns — `verifiedEmail: null` must clear the
  // earlier holder's inbox on SQL, and read back as unset.
  it("a re-invite of a used link starts over on the SQL store", async () => {
    await invite(app, "used@x.test");
    const opened = await app.submit(app.emails[0].token);
    const after = await app.submit(opened.body.wfs, {
      formData: { newPassword: INVITEE_PASSWORD, confirmPassword: INVITEE_PASSWORD, consents: [] },
    });
    expect(after.body.inputRequired?.payload?.id).toBe("EnrollPickMethodForm");
    const id = (await app.users.findByHandle("used@x.test"))!.id;
    await app.users.addMfaMethod(id, { name: "email", value: "other@x.test", confirmed: true });
    await app.users.setVerifiedEmail(id, "other@x.test");

    await invite(app, "used@x.test");
    const reset = (await app.users.findByHandle("used@x.test"))!;
    expect(reset.password.isInitial).toBe(true);
    expect(reset.mfa.methods).toEqual([]);
    expect(reset.account.verifiedEmail).toBeUndefined();
    expect(await app.users.getCorrespondenceEmail(reset)).toBeUndefined();
    expect((await rawAccount("used@x.test")).pendingInvitation).toBe(true);

    const fresh = await app.submit(app.emails[1].token);
    expect(fresh.body.inputRequired?.payload?.id).toBe("SetPasswordForm");
    await completeAccept(app, fresh.body.wfs);
    expect((await app.users.findByHandle("used@x.test"))?.account.active).toBe(true);
  });
});

// WHY: on a SQL store the pending invite's app context lives in its own
// column (`account.inviteContext`, JSON text); a nested context must come back
// to `duplicateInviteCheck` intact, and an unset one (a re-invite without
// context, an acceptance) must read back absent rather than as `null`.
describe("the pending invite's app context on a SQL user store", () => {
  let app: PreparedFlowApp;

  beforeEach(async () => {
    InviteContextWorkflow.checks = [];
    app = await bootSql(InviteContextWorkflow);
  });

  it("round-trips through the column, unset by a re-invite without one and by acceptance", async () => {
    const context = { householdId: "h-1", scope: { team: "t-1", ids: [1, 2] } };
    await invite(app, "c@x.test", context);
    expect(JSON.parse((await rawAccount("c@x.test")).inviteContext as string)).toEqual(context);

    await invite(app, "c@x.test");
    expect(InviteContextWorkflow.checks[1]?.pending).toMatchObject({ app: context });
    expect((await rawAccount("c@x.test")).inviteContext).toBeNull();
    expect((await app.users.findByHandle("c@x.test"))?.account).not.toHaveProperty("inviteContext");

    await invite(app, "c@x.test", context);
    expect(InviteContextWorkflow.checks[2]?.pending).not.toHaveProperty("app");
    const opened = await app.submit(app.emails[2].token);
    await completeAccept(app, opened.body.wfs);
    const account = (await app.users.findByHandle("c@x.test"))!.account;
    expect(account.pendingInvitation).toBe(false);
    expect(account).not.toHaveProperty("inviteContext");
    expect((await rawAccount("c@x.test")).inviteContext).toBeNull();
  });
});
