import { generateTotpCode, generateTotpSecret } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import { CLICK, type FlowResponse, FlowWorkflow, prepareFlowApp } from "./flow-utils";

// The two flows a signed-in user runs on their own account — change password
// and manage MFA — pause between requests, while the account changes in another
// window or another person signs in at the browser.

@Inherit()
@Injectable()
@Controller()
class RequiredMfaWorkflow extends FlowWorkflow {
  protected override resolveMfaPolicy() {
    return {
      mode: "required" as const,
      availableTransports: ["email" as const, "sms" as const, "totp" as const],
      issuer: "Test",
    };
  }
}

const PASSWORD = "Password123!";
const TOTP = generateTotpSecret();
const MANAGE = "/auth/add-mfa";
const CHANGE = "/auth/change-password";
const NEW_PASSWORD = {
  formData: {
    currentPassword: PASSWORD,
    newPassword: "Another123!",
    confirmPassword: "Another123!",
  },
};

const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;
const bodyOf = (res: FlowResponse) => JSON.stringify(res.body).slice(0, 400);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

async function boot() {
  const app = await prepareFlowApp({ workflowClass: RequiredMfaWorkflow });
  const id = await app.seedUser("alice", PASSWORD);
  await app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
  await app.users.addMfaMethod(id, { name: "email", value: "a@example.test", confirmed: true });
  await app.users.setDefaultMfaMethod(id, "totp");
  const bearer = async (userId: string, kind?: string) => ({
    authorization: `Bearer ${(await app.auth.issue(userId, { kind, ttl: 3_600_000 })).accessToken}`,
  });
  const alice = await bearer(id);
  const factors = async () => (await app.users.getUser(id)).mfa.methods.map((m) => m.name);
  /** A manage-MFA window past its step-up, on the menu. */
  const openMenu = async () => {
    const opened = await app.post(MANAGE, { wfid: "auth/add-mfa/flow" }, alice);
    vi.setSystemTime(Date.now() + 60_000); // a TOTP code counts once
    const input = { formData: { code: generateTotpCode(TOTP), rememberDevice: false } };
    const menu = await app.post(MANAGE, { wfs: opened.body.wfs, input }, alice);
    expect(formOf(menu), bodyOf(menu)).toBe("ManageMfaForm");
    return menu;
  };
  const submit = (at: FlowResponse, formData: object) =>
    app.post(MANAGE, { wfs: at.body.wfs, input: { formData } }, alice);
  return { app, id, alice, bearer, factors, openMenu, submit };
}

describe("manage MFA under a required policy: the last factor stays", () => {
  it("two windows on the confirmation, one after the other: the second removes nothing", async () => {
    const { factors, openMenu, submit } = await boot();
    const one = await submit(await openMenu(), { operation: "remove:email" });
    const two = await submit(await openMenu(), { operation: "remove:totp" });
    expect(formOf(two), bodyOf(two)).toBe("RemoveMfaConfirmForm");

    expect((await submit(one, CLICK.formData)).body.data).toMatchObject({
      removed: true,
      method: "email",
    });
    expect((await submit(two, CLICK.formData)).body.data).toEqual({
      added: false,
      reason: "last-required-factor",
    });
    expect(await factors()).toEqual(["totp"]);
  });

  it("two windows confirming at the same moment: one removes, one is refused", async () => {
    const { factors, openMenu, submit } = await boot();
    const one = await submit(await openMenu(), { operation: "remove:email" });
    const two = await submit(await openMenu(), { operation: "remove:totp" });
    const done = await Promise.all([submit(one, CLICK.formData), submit(two, CLICK.formData)]);
    expect(done.filter((res) => res.body.data?.removed)).toHaveLength(1);
    expect(done.filter((res) => res.body.data?.reason === "last-required-factor")).toHaveLength(1);
    expect(await factors()).toHaveLength(1);
  });

  it("the menu offers what the account has now", async () => {
    const { app, id, factors, openMenu, submit } = await boot();
    const menu = await openMenu();
    await app.users.removeMfaMethod(id, "email");
    const again = await submit(menu, { operation: "remove:totp" });
    expect(formOf(again), bodyOf(again)).toBe("ManageMfaForm");
    expect(JSON.stringify(again.body)).toContain("at least one two-factor method");
    // The removed factor can be added again.
    const adding = await submit(again, { operation: "add:email" });
    expect(formOf(adding), bodyOf(adding)).toBe("EnrollAddressForm");
    expect(await factors()).toEqual(["totp"]);
  });
});

describe("a run goes on for the person who started it only", () => {
  const flows = {
    "change password": { path: CHANGE, wfid: "auth/change-password/flow", input: NEW_PASSWORD },
    "manage MFA": {
      path: MANAGE,
      wfid: "auth/add-mfa/flow",
      input: { formData: { code: "000000", rememberDevice: false } },
    },
  };
  for (const [name, { path, wfid, input }] of Object.entries(flows)) {
    it(`${name}: another user, or a token of the same user that is no session, gets 403`, async () => {
      const { app, id, alice, bearer } = await boot();
      const bob = await app.seedUser("bob", PASSWORD);
      const opened = await app.post(path, { wfid }, alice);
      for (const other of [await bearer(bob), await bearer(id, "pat")]) {
        const res = await app.post(path, { wfs: opened.body.wfs, input }, other);
        expect(res.status, bodyOf(res)).toBe(403);
        expect(res.body.code).toBe("AOOTH_SESSION_REQUIRED");
      }
      expect(await app.users.verifyPassword(id, PASSWORD)).toBe(true);
      // The same person goes on, also from a session of their own that is newer.
      const own = await app.post(path, { wfs: opened.body.wfs, input }, await bearer(id));
      expect(own.status, bodyOf(own)).toBeLessThan(300);
    });
  }

  it("manage MFA past the step-up: another user changes nothing", async () => {
    const { app, bearer, factors, openMenu } = await boot();
    const bob = await bearer(await app.seedUser("bob", PASSWORD));
    const menu = await openMenu();
    const input = { formData: { operation: "remove:email" } };
    const res = await app.post(MANAGE, { wfs: menu.body.wfs, input }, bob);
    expect(res.status, bodyOf(res)).toBe(403);
    expect(await factors()).toEqual(["totp", "email"]);
  });
});

// WHY: a session can be borrowed — a shared computer, a stolen token. Whoever
// holds it must not get to add THEIR factor to an account that has none: it
// would be the default at the next sign-in, and an email factor would take over
// the address sign-in links and notices go to.
describe("manage MFA of a user without a factor asks who is there first", () => {
  const delivered: Array<{ kind: string; recipient: string; code?: string }> = [];

  @Inherit()
  @Injectable()
  @Controller()
  class OptionalMfaWorkflow extends FlowWorkflow {
    protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
      delivered.push(payload);
    }
  }

  async function bootUser(account: { password?: boolean; verifiedEmail?: string }) {
    delivered.length = 0;
    const app = await prepareFlowApp({ workflowClass: OptionalMfaWorkflow });
    const created = await app.users.createUser(
      "alice",
      account.password === false ? undefined : PASSWORD,
    );
    await app.users.activateAccount(created.id, { verifiedEmail: account.verifiedEmail });
    const token = (await app.auth.issue(created.id, { ttl: 3_600_000 })).accessToken;
    const post = (json: object) => app.post(MANAGE, json, { authorization: `Bearer ${token}` });
    const opened = await post({ wfid: "auth/add-mfa/flow" });
    const submit = (at: FlowResponse, input: object) => post({ wfs: at.body.wfs, input });
    return { app, opened, submit, user: () => app.users.getUser(created.id) };
  }
  const code = () => ({ formData: { code: delivered.at(-1)!.code, rememberDevice: false } });

  it("their password, then the enrolment — no menu", async () => {
    const { opened, submit, user } = await bootUser({ verifiedEmail: "alice@example.test" });
    expect(formOf(opened), bodyOf(opened)).toBe("PasswordReauthForm");
    const wrong = await submit(opened, { formData: { password: "nope" } });
    expect(wrong.body.inputRequired.context.errors).toEqual({ password: "Incorrect password" });
    const picker = await submit(wrong, { formData: { password: PASSWORD } });
    expect(formOf(picker), bodyOf(picker)).toBe("EnrollPickMethodForm");

    const address = await submit(picker, { formData: { method: "email" } });
    const atCode = await submit(address, { formData: { address: "new@example.test" } });
    expect((await submit(atCode, code())).body.data).toEqual({ added: true, method: "email" });
    expect((await user()).account.verifiedEmail).toBe("new@example.test");
  });

  it("without a password: a code to the address the account has proven", async () => {
    const { opened, submit, user } = await bootUser({
      password: false,
      verifiedEmail: "alice@example.test",
    });
    expect(formOf(opened), bodyOf(opened)).toBe("StepUpConfirmForm");
    expect(delivered).toEqual([]);
    const atCode = await submit(opened, CLICK);
    expect(delivered.map((d) => [d.kind, d.recipient])).toEqual([
      ["mfa-pincode", "alice@example.test"],
    ]);
    const wrong = await submit(atCode, { formData: { code: "nope", rememberDevice: false } });
    expect(formOf(wrong)).toBe("PincodeForm");
    const picker = await submit(wrong, code());
    expect(formOf(picker), bodyOf(picker)).toBe("EnrollPickMethodForm");
    expect((await user()).mfa.methods).toEqual([]);
  });

  it("without either: nothing is added, the next sign-in offers it", async () => {
    const { opened, user } = await bootUser({ password: false });
    expect(opened.body).toMatchObject({
      finished: true,
      data: { added: false, reason: "sign-in-again" },
      message: { level: "info", text: "Please sign in again." },
    });
    expect((await user()).mfa.methods).toEqual([]);
  });
});
