import { type AuthUserTable, UsersStoreAtscriptDb } from "@aooth/user/atscript-db";
import { AtscriptDbTable } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import { FederatedWorkflow, googleProfile, prepareFederatedApp } from "./federated-utils";
import { FederatedUser } from "./fixtures/federated-user.as";

// WHY: a memory store takes an account without its required columns. The first
// sign-in with a provider wrote them after the account, so on a real table it
// was a 500 for every new person.

let driver: BetterSqlite3Driver;
let table: AtscriptDbTable;
let down: boolean;
const asked: unknown[] = [];
const verified: unknown[] = [];

type Input = { email?: string; emailVerified?: boolean };

@Inherit()
@Injectable()
@Controller()
class TenantWorkflow extends FederatedWorkflow {
  protected override resolveFederatedEmailTrust(ctx: AuthWfCtx) {
    asked.push(ctx.oauth?.provider);
    return ctx.oauth?.provider !== "google"; // a deny list: it must know the provider
  }
  protected override prepareUser({ email, emailVerified }: Input) {
    if (down) throw new Error("tenant service down");
    verified.push(emailVerified);
    return { roles: ["sales"], tenantId: email!.split("@")[1] };
  }
}

beforeEach(async () => {
  down = false;
  driver = new BetterSqlite3Driver(":memory:");
  table = new AtscriptDbTable(FederatedUser, new SqliteAdapter(driver));
  await table.ensureTable();
  await table.syncIndexes();
});
afterEach(() => driver.close());

it("the first sign-in with a provider fills the required columns of the user table", async () => {
  const app = await prepareFederatedApp({
    workflowClass: TenantWorkflow,
    userStore: new UsersStoreAtscriptDb({ table: table as unknown as AuthUserTable }),
  });
  app.idp.setProfile("code", googleProfile({ email: "ana@shop.test" }));

  down = true;
  expect((await app.callback(await app.beginSignIn(), "code")).status).toBe(500);
  expect(await table.count()).toBe(0);

  down = false;
  const res = await app.callback(await app.beginSignIn(), "code");
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
  expect(await table.findMany({})).toMatchObject([{ roles: ["sales"], tenantId: "shop.test" }]);
  expect(new Set(asked)).toEqual(new Set(["google"]));
  expect(verified).toEqual([false]);
});
