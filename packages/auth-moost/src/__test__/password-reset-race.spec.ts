import { UserService, UserStoreMemory } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { FAST_SCRYPT } from "./fast-scrypt";
import { FlowWorkflow, prepareFlowApp, type PreparedFlowApp } from "./flow-utils";

// WHY: a reset is how an owner throws out someone who knows the old password.
// A request with that password already on its way must not come out with a live
// session, nor write its own password over the new one.

const OLD = "Password123!";
const RESET = "ResetByOwner1!";
const MINE = "Intruder456!";

/** Runs while the sign-in / change is between its last check and its tokens. */
let meanwhile: (() => Promise<void>) | undefined;
const runMeanwhile = async () => {
  const run = meanwhile;
  meanwhile = undefined;
  await run?.();
};

@Inherit()
@Injectable()
@Controller()
class RaceWorkflow extends FlowWorkflow {
  protected override resolveMfaPolicy() {
    return { mode: "disabled" as const, availableTransports: [], issuer: "Test" };
  }
}

beforeEach(() => {
  meanwhile = undefined;
});

async function boot() {
  const app = await prepareFlowApp({ workflowClass: RaceWorkflow });
  const id = await app.seedUser("alice", OLD);
  const issue = app.auth.issue.bind(app.auth);
  app.auth.issue = async (...args: Parameters<typeof issue>) => {
    await runMeanwhile();
    return issue(...args);
  };
  const reset = async () => {
    await new Promise((r) => setTimeout(r, 2)); // `lastChanged` moves on
    await app.users.setPassword(id, RESET);
    await app.auth.revokeAllForUser(id);
  };
  return { app, id, reset };
}

const forced = { formData: { newPassword: MINE, confirmPassword: MINE, consents: [] } };
const GONE = { status: 410, body: { code: "PASSWORD_CHANGED_SIGN_IN_AGAIN" } };

async function change(app: PreparedFlowApp, accessToken: string) {
  const headers = { authorization: `Bearer ${accessToken}` };
  const post = (json: object) => app.post("/auth/change-password", json, headers);
  const { wfs } = (await post({ wfid: "auth/change-password/flow" })).body;
  return post({
    wfs,
    input: { formData: { currentPassword: OLD, newPassword: MINE, confirmPassword: MINE } },
  });
}

describe("a password reset while a request with the old password is under way", () => {
  it("a sign-in past its last check gets no session", async () => {
    const { app, id, reset } = await boot();
    meanwhile = reset;
    expect(await app.login("alice", OLD)).toMatchObject(GONE);
    expect(await app.auth.listSessions(id)).toEqual([]);
  });

  it("a password change that was already written gets no session either", async () => {
    const { app, id, reset } = await boot();
    const { accessToken } = await app.auth.issue(id);
    meanwhile = reset;
    expect(await change(app, accessToken)).toMatchObject(GONE);
    expect(await app.auth.listSessions(id)).toEqual([]);
    expect(await app.users.verifyPassword(id, RESET)).toBe(true);
  });

  it("a forced change does not write over a reset that lands while it hashes", async () => {
    const { app, id, reset } = await boot();
    await app.users.update(id, { password: { isInitial: true } } as never);
    const { wfs } = (await app.login("alice", OLD)).body;
    const check = app.users.checkPolicies.bind(app.users);
    app.users.checkPolicies = async (...args) => {
      await runMeanwhile();
      return check(...args);
    };
    meanwhile = reset;
    expect(await app.submit(wfs, forced)).toMatchObject(GONE);
    expect(await app.users.verifyPassword(id, RESET)).toBe(true);
    expect(await app.auth.listSessions(id)).toEqual([]);
  });

  // WHY: the run stands on the password it wrote, not on the one it finds next.
  it.each(["setPassword", "changePassword"] as const)(
    "a reset right after the write of %s ends the run",
    async (method) => {
      const { app, id, reset } = await boot();
      const { accessToken } = await app.auth.issue(id);
      if (method === "setPassword") {
        await app.users.update(id, { password: { isInitial: true } } as never);
      }
      const { wfs } = method === "setPassword" ? (await app.login("alice", OLD)).body : {};
      const users = app.users as unknown as Record<string, (...args: unknown[]) => unknown>;
      const write = users[method].bind(app.users);
      users[method] = async (...args) => {
        const out = await write(...args);
        await runMeanwhile();
        return out;
      };
      meanwhile = reset;
      const res = wfs ? await app.submit(wfs, forced) : await change(app, accessToken);
      // A sign-in finishes with the message, a password change answers 410.
      expect(JSON.stringify(res.body)).toContain(
        "Your password was changed. Please sign in again.",
      );
      expect(await app.auth.listSessions(id)).toEqual([]);
      expect(await app.users.verifyPassword(id, RESET)).toBe(true);
    },
  );

  it("changePassword does not write over a password set since it checked the current one", async () => {
    let onHash: (() => Promise<void>) | undefined;
    class SlowUsers extends UserService {
      override async checkPolicies(...args: Parameters<UserService["checkPolicies"]>) {
        const run = onHash;
        onHash = undefined;
        await run?.();
        return super.checkPolicies(...args);
      }
    }
    const users = new SlowUsers(new UserStoreMemory(), { password: FAST_SCRYPT });
    const { id } = await users.createUser("alice", OLD);
    await users.activateAccount(id);
    onHash = async () => {
      await new Promise((r) => setTimeout(r, 2));
      await users.setPassword(id, RESET);
    };
    await expect(users.changePassword(id, OLD, MINE)).rejects.toMatchObject({
      type: "INVALID_CREDENTIALS",
    });
    expect(await users.verifyPassword(id, RESET)).toBe(true);
  });
});
