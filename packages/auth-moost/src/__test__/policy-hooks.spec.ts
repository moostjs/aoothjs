import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx, MfaTransport } from "../workflow/auth-workflow.ctx";
import {
  type FlowResponse,
  FlowWorkflow,
  issueInvite,
  prepareFlowApp,
  setPasswordInput,
} from "./flow-utils";

// WHY: what an app's policy hook leaves out, or answers without knowing the
// whole situation, must not open anything the default keeps shut.

const EMAIL = "user@example.test";
const PASSWORD = "Password123!";

let postReset: NonNullable<AuthWfCtx["postReset"]>;
let vouchedFor: string[];
const delivered: AuthDeliveryPayload[] = [];

@Inherit()
@Injectable()
@Controller()
class PolicyWorkflow extends FlowWorkflow {
  protected override deliver(payload: AuthDeliveryPayload): void {
    delivered.push(payload);
  }
  protected override resolvePostReset() {
    return postReset;
  }
  protected override resolveMfaPolicy() {
    return { mode: "required" as const, availableTransports: ["email" as const], issuer: "Test" };
  }
  protected override async resolveEnrollAddress(ctx: AuthWfCtx) {
    return ctx.email ?? "collect";
  }
  // The recipe of the docs.
  protected override resolveEnrollPreConfirmed(ctx: AuthWfCtx, method: MfaTransport, to: string) {
    vouchedFor.push(to);
    return !!ctx.accept && method === "email" && to === ctx.email;
  }
}

beforeEach(() => {
  postReset = {};
  vouchedFor = [];
  delivered.length = 0;
});

const formOf = (res: FlowResponse): string | undefined => res.body.inputRequired?.payload?.id;
const code = () => ({
  formData: { code: (delivered.at(-1) as { code: string }).code, rememberDevice: false },
});

describe("resolvePostReset() and the user's sessions", () => {
  async function reset(): Promise<number> {
    const app = await prepareFlowApp({ workflowClass: PolicyWorkflow });
    const id = await app.seedUser(EMAIL, PASSWORD);
    await app.auth.issue(id);
    const started = await app.start("auth/recovery/flow");
    const atCode = await app.submit(started.body.wfs, { formData: { email: EMAIL } });
    const atPassword = await app.submit(atCode.body.wfs, code());
    expect(formOf(atPassword)).toBe("SetPasswordForm");
    const done = await app.submit(atPassword.body.wfs, setPasswordInput);
    expect(done.body.finished, JSON.stringify(done.body)).toBe(true);
    return (await app.auth.listSessions(id)).length;
  }

  it("an override that names only the login page still ends them", async () => {
    postReset = { loginUrl: "/sign-in" };
    expect(await reset()).toBe(0);
  });

  it("only an explicit `false` keeps them", async () => {
    postReset = { loginUrl: "/sign-in", revokeAllSessions: false };
    expect(await reset()).toBe(1);
  });
});

describe("resolveEnrollPreConfirmed() and how the invite travelled", () => {
  const inviteLinkUrl = (token: string) => `https://app.test/invite?wfs=${token}`;

  async function accept(inviteDelivery: "deliver" | "return-link"): Promise<FlowResponse> {
    const app = await prepareFlowApp({
      workflowClass: PolicyWorkflow,
      workflowOpts: { inviteDelivery, inviteLinkUrl },
    });
    const issued = await issueInvite(app, EMAIL);
    const url = issued.body.data?.inviteLink ?? (delivered.at(-1) as { url?: string }).url;
    const opened = await app.submit(new URL(url).searchParams.get("wfs")!);
    return app.submit(opened.body.wfs, setPasswordInput);
  }

  it("a link sent to the inbox proves it: the hook is asked and no code goes out", async () => {
    const res = await accept("deliver");
    expect(formOf(res)).toBeUndefined();
    expect(vouchedFor).toEqual([EMAIL]);
  });

  it("a link handed to the issuer proves nothing: the hook is not asked, a code goes out", async () => {
    const res = await accept("return-link");
    expect(formOf(res)).toBe("EnrollConfirmForm");
    expect(vouchedFor).toEqual([]);
    expect(delivered.at(-1)).toMatchObject({ kind: "enroll-pincode", recipient: EMAIL });
  });
});
