import { generateTotpSecret } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, expect, it } from "vite-plus/test";

import type { AuthWfLockoutMode } from "../workflow/auth-workflow.ctx";
import { type FlowResponse, FlowWorkflow, prepareFlowApp } from "./flow-utils";

// WHY: whoever holds an open session must not get unlimited tries at the
// account's password through the screens that ask for it again.

let mode: AuthWfLockoutMode;

@Inherit()
@Injectable()
@Controller()
class ReentryWorkflow extends FlowWorkflow {
  protected override resolveLockout() {
    return { mode };
  }
  protected override resolveMfaPolicy() {
    // The user's authenticator is not offered: manage-MFA asks for the password.
    return { mode: "optional" as const, availableTransports: ["email" as const], issuer: "Test" };
  }
}

const PASSWORD = "Password123!";
const NEXT = "Another123!";
const formOf = (res: FlowResponse): string | undefined => res.body.inputRequired?.payload?.id;

beforeEach(() => {
  mode = "temporary";
});

async function boot() {
  const app = await prepareFlowApp({
    workflowClass: ReentryWorkflow,
    userConfig: { lockout: { threshold: 3, duration: 60_000 } },
  });
  const id = await app.seedUser("alice", PASSWORD);
  await app.users.addMfaMethod(id, { name: "totp", value: generateTotpSecret(), confirmed: true });
  const { accessToken } = await app.auth.issue(id, { ttl: 600_000 });
  const step = (path: string, body: object) =>
    app.post(path, body, { authorization: `Bearer ${accessToken}` });
  return { app, id, step };
}

const screens = {
  "change password": {
    path: "/auth/change-password",
    wfid: "auth/change-password/flow",
    form: "ChangePasswordForm",
    field: "currentPassword",
    input: (password: string) => ({
      formData: { currentPassword: password, newPassword: NEXT, confirmPassword: NEXT },
    }),
  },
  "manage MFA": {
    path: "/auth/add-mfa",
    wfid: "auth/add-mfa/flow",
    form: "PasswordReauthForm",
    field: "password",
    input: (password: string) => ({ formData: { password } }),
  },
};

for (const [name, s] of Object.entries(screens)) {
  it(`${name}: wrong passwords count with failed sign-ins and lock the account`, async () => {
    const { app, id, step } = await boot();
    await app.login("alice", "nope");
    let res = await step(s.path, { wfid: s.wfid });
    expect(formOf(res), JSON.stringify(res.body).slice(0, 300)).toBe(s.form);
    for (let i = 0; i < 2; i++) {
      res = await step(s.path, { wfs: res.body.wfs, input: s.input("nope") });
      expect(formOf(res)).toBe(s.form);
      expect(res.body.inputRequired?.context?.errors).toEqual({ [s.field]: "Incorrect password" });
    }
    expect((await app.users.getUser(id)).account.locked).toBe(true);
    // The right password is not even checked now.
    res = await step(s.path, { wfs: res.body.wfs, input: s.input(PASSWORD) });
    expect(formOf(res)).toBe(s.form);
    expect(JSON.stringify(res.body)).toContain("locked");
    expect(await app.users.verifyPassword(id, PASSWORD)).toBe(true);
  });

  it(`${name}: the right password goes on and leaves the count alone`, async () => {
    const { app, id, step } = await boot();
    await app.login("alice", "nope");
    const open = await step(s.path, { wfid: s.wfid });
    const res = await step(s.path, { wfs: open.body.wfs, input: s.input(PASSWORD) });
    expect(formOf(res)).not.toBe(s.form);
    expect((await app.users.getUser(id)).account).toMatchObject({
      failedLoginAttempts: 1,
      locked: false,
    });
  });

  it(`${name}: the lock follows resolveLockout`, async () => {
    mode = "admin-only";
    const { app, id, step } = await boot();
    let res = await step(s.path, { wfid: s.wfid });
    for (let i = 0; i < 3; i++) {
      res = await step(s.path, { wfs: res.body.wfs, input: s.input("nope") });
    }
    expect((await app.users.getUser(id)).account).toMatchObject({ locked: true, lockEnds: 0 });
  });
}

it("manage MFA on an account deactivated meanwhile: 403, not a server error", async () => {
  const { app, id, step } = await boot();
  const s = screens["manage MFA"];
  const open = await step(s.path, { wfid: s.wfid });
  await app.users.deactivateAccount(id);
  const res = await step(s.path, { wfs: open.body.wfs, input: s.input(PASSWORD) });
  expect(res.status, JSON.stringify(res.body)).toBe(403);
});
