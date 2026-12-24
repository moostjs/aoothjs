import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
} from "./flow-utils";

// WHY: the engine resumes exactly the step that paused. The step that asks for
// an address therefore must not be the one that shows the code form: the code
// would come back to it and read as a missing address. These runs go through
// the real engine, one HTTP request per form.

let enrollment: { ensureEmail: boolean; ensurePhone: boolean };
const delivered: Array<AuthDeliveryPayload & { code?: string; recipient?: string }> = [];

@Inherit()
@Injectable()
@Controller()
class ChannelWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload);
  }
  protected override resolveEnrollment() {
    return enrollment;
  }
  protected override resolveMfaPolicy(): NonNullable<AuthWfCtx["mfaPolicy"]> {
    return { mode: "disabled", availableTransports: [], issuer: "Test" };
  }
}

@Inherit()
@Injectable()
@Controller()
class AddMfaWorkflow extends ChannelWorkflow {
  protected override resolveMfaPolicy(): NonNullable<AuthWfCtx["mfaPolicy"]> {
    return { mode: "optional", availableTransports: ["email"], issuer: "Test" };
  }
}

const RESEND_WAIT = 60_000;
const PASSWORD = "Password123!";
const formOf = (res: FlowResponse): string | undefined => res.body.inputRequired?.payload?.id;
const contextOf = (res: FlowResponse) => res.body.inputRequired.context;
const code = (value = delivered.at(-1)!.code) => ({
  formData: { code: value, rememberDevice: false },
});
const later = () => vi.setSystemTime(Date.now() + 2 * RESEND_WAIT);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  delivered.length = 0;
  enrollment = { ensureEmail: false, ensurePhone: false };
});
afterEach(() => {
  vi.useRealTimers();
});

const channels = {
  email: {
    value: "alice@example.test",
    askForm: "AskEmailForm",
    method: "email",
    masked: /^a.*@example\.test$/,
  },
  phone: { value: "+15551234567", askForm: "AskPhoneForm", method: "sms", masked: /567$/ },
} as const;

for (const [channel, c] of Object.entries(channels) as Array<
  [keyof typeof channels, (typeof channels)[keyof typeof channels]]
>) {
  describe(`forced ${channel} enrolment at sign-in`, () => {
    const address = { formData: { [channel]: c.value, consents: [] } };

    async function toCodeForm(): Promise<{
      app: PreparedFlowApp;
      id: string;
      atCode: FlowResponse;
    }> {
      enrollment = { ensureEmail: channel === "email", ensurePhone: channel === "phone" };
      const app = await prepareFlowApp({ workflowClass: ChannelWorkflow });
      const id = await app.seedUser("alice", PASSWORD);
      const atAsk = await app.login("alice", PASSWORD);
      expect(formOf(atAsk)).toBe(c.askForm);
      return { app, id, atCode: await app.submit(atAsk.body.wfs, address) };
    }

    async function expectSignedIn(app: PreparedFlowApp, id: string, res: FlowResponse) {
      expect(res.body.finished, JSON.stringify(res.body).slice(0, 300)).toBe(true);
      expect(await app.auth.listSessions(id)).toHaveLength(1);
      const { methods } = (await app.users.getUser(id)).mfa;
      expect(methods).toEqual([
        expect.objectContaining({ name: c.method, value: c.value, confirmed: true }),
      ]);
    }

    it("address, code form, code, signed in", async () => {
      const { app, id, atCode } = await toCodeForm();
      expect(formOf(atCode)).toBe("PincodeForm");
      // One code, and what the form shows about it.
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ kind: "enroll-pincode", recipient: c.value });
      const { errors, public: shown } = contextOf(atCode);
      expect(errors).toBeUndefined();
      expect(shown.pincode.sentTo).toMatch(c.masked);
      expect(shown.pincode.resendAllowedAt).toBe(Date.now() + RESEND_WAIT);
      expect(shown.channel.otpDisclosure).toBeTruthy();
      await expectSignedIn(app, id, await app.submit(atCode.body.wfs, code()));
      expect(delivered).toHaveLength(1);
    });

    it("a wrong code is refused on the code form; the right one still works", async () => {
      const { app, id, atCode } = await toCodeForm();
      const wrong = delivered[0].code === "000000" ? "111111" : "000000";
      const refused = await app.submit(atCode.body.wfs, code(wrong));
      expect(formOf(refused)).toBe("PincodeForm");
      expect(contextOf(refused).errors).toHaveProperty("code");
      expect((await app.users.getUser(id)).mfa.methods[0].confirmed).toBe(false);
      await expectSignedIn(app, id, await app.submit(refused.body.wfs, code()));
    });

    it("resend: refused inside the wait, a new code after it", async () => {
      const { app, id, atCode } = await toCodeForm();
      const early = await app.submit(atCode.body.wfs, { action: "resend" });
      expect(formOf(early)).toBe("PincodeForm");
      expect(delivered).toHaveLength(1);
      later();
      const resent = await app.submit(early.body.wfs, { action: "resend" });
      expect(formOf(resent)).toBe("PincodeForm");
      expect(delivered).toHaveLength(2);
      await expectSignedIn(app, id, await app.submit(resent.body.wfs, code()));
    });

    it("an invalid address is refused on its own form, and nothing is sent", async () => {
      enrollment = { ensureEmail: channel === "email", ensurePhone: channel === "phone" };
      const app = await prepareFlowApp({ workflowClass: ChannelWorkflow });
      await app.seedUser("alice", PASSWORD);
      const atAsk = await app.login("alice", PASSWORD);
      const refused = await app.submit(atAsk.body.wfs, { formData: { [channel]: "" } });
      expect(formOf(refused)).toBe(c.askForm);
      expect(delivered).toHaveLength(0);
      expect(formOf(await app.submit(refused.body.wfs, address))).toBe("PincodeForm");
    });

    // A run stored on the code form while `ask/*` and `verify/*` were two items
    // of the login schema: `ask/*` still showed the form after sending the code,
    // `verify/*` after a wrong code or a resend.
    for (const [at, shift] of [
      ["ask", 0],
      ["verify", 1],
    ] as const) {
      it(`a run stored on the code form at the ${at} position continues with the submitted code`, async () => {
        const { app, id, atCode } = await toCodeForm();
        const states = (app.durableStore as unknown as { store: Map<string, unknown> }).store;
        const stored = [...states.values()].map(
          (entry) => (entry as { state: { indexes: number[] } }).state,
        );
        expect(stored).toHaveLength(1);
        expect(stored[0].indexes).toHaveLength(2);
        stored[0].indexes = [stored[0].indexes[0] + shift];

        const wrong = delivered[0].code === "000000" ? "111111" : "000000";
        const refused = await app.submit(atCode.body.wfs, code(wrong));
        expect(formOf(refused)).toBe("PincodeForm");
        expect(contextOf(refused).errors).toHaveProperty("code");
        await expectSignedIn(app, id, await app.submit(refused.body.wfs, code()));
        expect(delivered).toHaveLength(1);
      });
    }
  });
}

it("email and phone in one sign-in: each form follows the other's code", async () => {
  enrollment = { ensureEmail: true, ensurePhone: true };
  const app = await prepareFlowApp({ workflowClass: ChannelWorkflow });
  const id = await app.seedUser("alice", PASSWORD);
  let res = await app.login("alice", PASSWORD);
  for (const channel of ["email", "phone"] as const) {
    expect(formOf(res)).toBe(channels[channel].askForm);
    res = await app.submit(res.body.wfs, {
      formData: { [channel]: channels[channel].value, consents: [] },
    });
    expect(formOf(res)).toBe("PincodeForm");
    expect(delivered.at(-1)!.recipient).toBe(channels[channel].value);
    res = await app.submit(res.body.wfs, code());
  }
  expect(res.body.finished, JSON.stringify(res.body).slice(0, 300)).toBe(true);
  expect(delivered).toHaveLength(2);
  expect(await app.auth.listSessions(id)).toHaveLength(1);
});

it("adding a factor: a resent code still leads back to the code form", async () => {
  const app = await prepareFlowApp({ workflowClass: AddMfaWorkflow });
  const id = await app.seedUser("alice", PASSWORD);
  const { accessToken } = await app.auth.issue(id, { ttl: 600_000 });
  const step = (body: object) =>
    app.post("/auth/add-mfa", body, { authorization: `Bearer ${accessToken}` });
  const opened = await step({ wfid: "auth/add-mfa/flow" });
  const atAddress = await step({
    wfs: opened.body.wfs,
    input: { formData: { password: PASSWORD } },
  });
  expect(formOf(atAddress)).toBe("EnrollAddressForm");
  const atCode = await step({
    wfs: atAddress.body.wfs,
    input: { formData: { address: channels.email.value } },
  });
  expect(formOf(atCode)).toBe("EnrollConfirmForm");
  later();
  const resent = await step({ wfs: atCode.body.wfs, input: { action: "resend" } });
  expect(delivered).toHaveLength(2);
  expect(formOf(resent), JSON.stringify(resent.body).slice(0, 300)).toBe("EnrollConfirmForm");
  const done = await step({
    wfs: resent.body.wfs,
    input: { formData: { code: delivered[1].code } },
  });
  expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
  expect((await app.users.getUser(id)).mfa.methods).toEqual([
    expect.objectContaining({ name: "email", confirmed: true }),
  ]);
});
