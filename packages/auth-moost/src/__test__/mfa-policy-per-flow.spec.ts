import { generateTotpCode, generateTotpSecret } from "@aooth/user";
import { normalizeWfId, useWfState } from "@moostjs/event-wf";
import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, expect, it } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import { type FlowResponse, FlowWorkflow, prepareFlowApp } from "./flow-utils";

// WHY: the docs' "one MFA policy per user and flow" recipe. The sign-in takes
// an authenticator app its owner has, but never offers one to someone who has
// only entered a password; manage MFA offers it to everybody.

const HANDLE = "admin@corp.example";
const PASSWORD = "Password123!";
const TOTP = generateTotpSecret();
const delivered: AuthDeliveryPayload[] = [];

@Inherit()
@Injectable()
@Controller()
class PerFlowWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload);
  }
  protected override async resolveMfaPolicy(ctx: AuthWfCtx) {
    const base = { mode: "required" as const, issuer: "My App" };
    if (normalizeWfId(useWfState().schemaId) === "auth/add-mfa/flow") {
      return { ...base, availableTransports: ["email" as const, "totp" as const] };
    }
    const user = ctx.subject ? await this.users.getUser(ctx.subject) : undefined;
    const hasApp = user?.mfa.methods.some((m) => m.name === "totp" && m.confirmed);
    return {
      ...base,
      availableTransports: hasApp ? ["totp" as const, "email" as const] : ["email" as const],
      droppedFactorProof: "pinned-address" as const,
    };
  }
  protected override resolveEnrollAddress(_ctx: AuthWfCtx, method: string) {
    return method === "email" ? HANDLE : "collect";
  }
}

const formOf = (res: FlowResponse): string | undefined => res.body.inputRequired?.payload?.id;
const shown = (res: FlowResponse) => res.body.inputRequired?.context?.public;
const code = () => ({
  formData: { code: (delivered.at(-1) as { code?: string }).code!, rememberDevice: false },
});

async function boot() {
  const app = await prepareFlowApp({ workflowClass: PerFlowWorkflow });
  const id = await app.seedUser(HANDLE, PASSWORD);
  return { app, id };
}

beforeEach(() => {
  delivered.length = 0;
});

it("sign-in without an app: the pinned address is enrolled, an app is never offered", async () => {
  const { app } = await boot();
  const res = await app.login(HANDLE, PASSWORD);
  expect(formOf(res)).toBe("EnrollConfirmForm");
  expect(shown(res)?.mfaEnroll?.availableTransports ?? ["email"]).toEqual(["email"]);
  expect((await app.submit(res.body.wfs, code())).body.finished).toBe(true);
});

it("sign-in without an app: a crafted change of method leads to no app either", async () => {
  const { app } = await boot();
  const res = await app.login(HANDLE, PASSWORD);
  const other = await app.submit(res.body.wfs, { action: "useDifferentMethod" });
  expect(formOf(other)).toBe("EnrollConfirmForm");
  expect(shown(other)?.mfaEnroll?.method).toBe("email");
});

it("sign-in with an app: the app is asked for", async () => {
  const { app, id } = await boot();
  await app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
  const res = await app.login(HANDLE, PASSWORD);
  expect(formOf(res)).toBe("MfaCodeForm");
  const input = { formData: { code: generateTotpCode(TOTP), rememberDevice: false } };
  expect((await app.submit(res.body.wfs, input)).body.finished).toBe(true);
  expect(delivered).toHaveLength(0);
});

it("manage MFA offers the app to a user without one", async () => {
  const { app, id } = await boot();
  const { accessToken } = await app.auth.issue(id, { ttl: 600_000 });
  const step = (body: object) =>
    app.post("/auth/add-mfa", body, { authorization: `Bearer ${accessToken}` });
  const opened = await step({ wfid: "auth/add-mfa/flow" });
  const res = await step({
    wfs: opened.body.wfs,
    input: { formData: { password: PASSWORD } },
  });
  expect(formOf(res)).toBe("EnrollPickMethodForm");
  expect(shown(res)?.mfaEnroll?.availableTransports).toEqual(["email", "totp"]);
});
