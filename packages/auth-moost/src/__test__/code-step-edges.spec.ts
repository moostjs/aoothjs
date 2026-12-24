import { generateTotpCode, generateTotpSecret } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import {
  completeAccept,
  type FlowResponse,
  FlowWorkflow,
  issueInvite,
  prepareFlowApp,
} from "./flow-utils";

const PASSWORD = "Password123!";
const ALICE = "alice@example.test";
const TOTP = generateTotpSecret();

const codes: string[] = [];

@Inherit()
@Injectable()
@Controller()
class EdgeWorkflow extends FlowWorkflow {
  protected override deliver(payload: AuthDeliveryPayload): void {
    if ("code" in payload) codes.push(String(payload.code));
  }
  protected override resolveSignupPolicy() {
    return { allowSignup: true, collectUsername: false };
  }
  protected override getAvailableRoles() {
    return ["viewer", "auditor"];
  }
}

const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;
const code = (value: string) => ({ formData: { code: value, rememberDevice: false } });
const boot = () => prepareFlowApp({ workflowClass: EdgeWorkflow });

beforeEach(() => {
  codes.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("'use a different method' where the code has no other method", () => {
  // WHY: it dropped the code just sent and asked for another one, which the
  // resend wait then held back: the user had a code that opened nothing.
  it.each(["recovery", "signup"])("%s: shows the form again, the sent code works", async (flow) => {
    const app = await boot();
    if (flow === "recovery") await app.seedUser(ALICE, PASSWORD);
    const start = await app.start(`auth/${flow}/flow`);
    const sent = await app.submit(start.body.wfs, { formData: { email: ALICE } });
    expect(formOf(sent), JSON.stringify(sent.body)).toBe("PincodeForm");
    const same = await app.submit(sent.body.wfs, { action: "useDifferentMethod" });
    expect(formOf(same), JSON.stringify(same.body)).toBe("PincodeForm");
    expect(codes).toHaveLength(1);
    const next = await app.submit(same.body.wfs, code(codes[0]));
    expect(formOf(next), JSON.stringify(next.body)).toBe("SetPasswordForm");
  });
});

describe("an account deleted while its sign-in is under way", () => {
  const GONE = { status: 410, body: { code: "SIGN_IN_AGAIN" } };

  it.each(["totp", "email"])("answers the %s code with 410, not 500", async (kind) => {
    const app = await boot();
    const id = await app.seedUser(ALICE, PASSWORD);
    await app.users.addMfaMethod(id, {
      name: kind,
      confirmed: true,
      value: kind === "totp" ? TOTP : ALICE,
    });
    const paused = await app.login(ALICE, PASSWORD);
    expect(formOf(paused)).toBe(kind === "totp" ? "MfaCodeForm" : "PincodeForm");
    await app.users.deleteUser(id);
    const value = kind === "totp" ? generateTotpCode(TOTP) : codes[0];
    expect(await app.submit(paused.body.wfs, code(value))).toMatchObject(GONE);
  });

  it("a store error of an account that exists stays a server error", async () => {
    const app = await boot();
    const id = await app.seedUser(ALICE, PASSWORD);
    await app.users.addMfaMethod(id, { name: "totp", confirmed: true, value: TOTP });
    const paused = await app.login(ALICE, PASSWORD);
    const { UserAuthError } = await import("@aooth/user");
    vi.spyOn(app.users, "verifyMfa").mockRejectedValueOnce(new UserAuthError("NOT_FOUND"));
    const res = await app.submit(paused.body.wfs, code(generateTotpCode(TOTP)));
    expect(res.status).toBe(500);
  });
});

describe("the roles an issuer may grant", () => {
  it("are shown on the invite form, never to the invitee", async () => {
    const app = await boot();
    await issueInvite(app, "new@example.test");
    const opened = await app.submit(app.emails[0].token, {});
    expect(formOf(opened)).toBe("SetPasswordForm");
    expect(JSON.stringify(opened.body)).not.toContain("auditor");
    await completeAccept(app, opened.body.wfs);
  });
});
