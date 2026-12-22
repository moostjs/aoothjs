import { UserStoreMemory } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx, AuthWfRecoveryDeliveryMode } from "../workflow/auth-workflow.ctx";
import { FlowWorkflow, issueInvite, prepareFlowApp } from "./flow-utils";

// WHY: a store may compare handles loosely (a case- and accent-insensitive SQL
// collation), so a look-alike address finds someone else's account. A code or
// link goes to the address the ACCOUNT holds, never to the text typed.

const VICTIM = "victim@example.test";
const LOOKALIKE = "victim@ex\u00e1mple.test";

const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

/** Compares handles like an accent- and case-insensitive column. */
class LooseStore extends UserStoreMemory {
  override findByHandle(handle: string) {
    return super.findByHandle(fold(handle));
  }
}

let mode: AuthWfRecoveryDeliveryMode;
const delivered: Array<AuthDeliveryPayload & { recipient?: string }> = [];

@Inherit()
@Injectable()
@Controller()
class LooseWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload);
  }
  protected override resolveRecoveryDeliveryMode(_ctx: AuthWfCtx) {
    return mode;
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  mode = "otp";
  delivered.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

async function boot() {
  const app = await prepareFlowApp({ workflowClass: LooseWorkflow, userStore: new LooseStore() });
  const id = await app.seedUser(VICTIM, "Password123!");
  const recover = async (email: string) => {
    const started = await app.start("auth/recovery/flow");
    return app.submit(started.body.wfs, { formData: { email } });
  };
  return { app, id, recover };
}

/** What the requester sees, without the per-run token and times. */
const screen = (res: {
  status: number;
  body: { inputRequired?: { payload?: { id?: string } } };
}) => [res.status, res.body.inputRequired?.payload?.id];

describe("a look-alike of someone else's address", () => {
  it("recovery sends no code to it, and answers as for an unknown address", async () => {
    const { recover } = await boot();
    const lookalike = await recover(LOOKALIKE);
    expect(delivered).toEqual([]);
    expect(screen(lookalike)).toEqual(screen(await recover("nobody@example.test")));
  });

  it("recovery sends no link to it", async () => {
    const { app, recover } = await boot();
    mode = "magicLink";
    const lookalike = await recover(LOOKALIKE);
    expect(app.emails).toEqual([]);
    expect(lookalike.body).toEqual((await recover("nobody@example.test")).body);
  });

  it("an invite to it does not re-invite the account behind it", async () => {
    const { app, id } = await boot();
    await app.users.update(id, { account: { active: false, pendingInvitation: true } } as never);
    const admin = await app.seedUser("admin@example.test", "Password123!");
    const { accessToken } = await app.auth.issue(admin);
    const res = await issueInvite(app, LOOKALIKE, {}, { authorization: `Bearer ${accessToken}` });
    expect(app.emails).toEqual([]);
    expect(JSON.stringify(res.body)).toContain("already exists");
    expect((await app.users.getUser(id)).account.pendingInvitation).toBe(true);
  });
});

describe("the account's own address in another letter case", () => {
  it("recovery sends the code to the address as stored", async () => {
    const { recover } = await boot();
    await recover("Victim@Example.TEST");
    expect(delivered.map((d) => d.recipient)).toEqual([VICTIM]);
  });

  it("recovery sends the link to the address as stored", async () => {
    const { app, recover } = await boot();
    mode = "magicLink";
    await recover("Victim@Example.TEST");
    expect(app.emails.map((e) => e.target)).toEqual([VICTIM]);
  });
});
