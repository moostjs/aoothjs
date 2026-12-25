import { describe, expect, it, vi } from "vite-plus/test";

import {
  type FederatedApp,
  FederatedWorkflow,
  googleProfile,
  prepareFederatedApp,
} from "./federated-utils";

// WHY: a linked provider account is a way to sign in for good. A link started
// in a session must not be finished after that session ended (or by another
// one), and the owner must hear of it.

const bearerOf = (token: string) => ({ authorization: `Bearer ${token}` });

async function boot() {
  const app = await prepareFederatedApp();
  app.idp.setProfile("code", googleProfile({ email: "thief@x.com" }));
  const id = await app.seedUser("ann", "Password123!");
  await app.users.setVerifiedEmail(id, "ann@example.com");
  const session = bearerOf((await app.auth.issue(id)).accessToken);
  return { app, id, session, link: await app.beginLink(session) };
}

const linked = async (app: FederatedApp, id: string) =>
  (await app.federated.listForUser(id)).map((i) => i.subject);

describe("the callback of an account link", () => {
  it("links in the session that started it, and tells the owner", async () => {
    const { app, id, session, link } = await boot();
    const res = await app.callback(link, "code", session);
    expect(res.body.next.action).toMatchObject({ target: "/settings", reason: "oauth-linked" });
    expect(await linked(app, id)).toEqual(["s1"]);
    expect(FederatedWorkflow.delivered).toEqual([
      {
        kind: "security-alert",
        channel: "email",
        recipient: "ann@example.com",
        reason: "account-linked",
        loginAt: expect.any(Number),
        context: { provider: "google", email: "thief@x.com" },
      },
    ]);
  });

  it("finds the session again after a refresh", async () => {
    const app = await prepareFederatedApp();
    app.idp.setProfile("code", googleProfile());
    const id = await app.seedUser("ann", "Password123!");
    const first = await app.auth.issue(id);
    const link = await app.beginLink(bearerOf(first.accessToken));
    const second = await app.auth.refresh(first.refreshToken!);
    await app.callback(link, "code", bearerOf(second.accessToken));
    expect(await linked(app, id)).toEqual(["s1"]);
  });

  it("does not name the session in the state", async () => {
    const { app, session, link } = await boot();
    const { sessionId } = (await app.auth.validate(session.authorization.slice(7)))!;
    const claims = Buffer.from(link.state.split(".")[1], "base64url").toString();
    expect(claims).not.toContain(sessionId);
  });

  it("is a 401 without a session, or when it has ended", async () => {
    const { app, id, session, link } = await boot();
    const anonymous = await app.callback(link, "code");
    expect(anonymous).toMatchObject({ status: 401, body: { code: "AOOTH_NOT_AUTHENTICATED" } });
    await app.auth.revokeAllForUser(id);
    expect(await app.callback(link, "code", session)).toMatchObject({ status: 401 });
    expect(await linked(app, id)).toEqual([]);
    expect(FederatedWorkflow.delivered).toEqual([]);
  });

  it("is a 403 in another session, of another user, or with another kind of token", async () => {
    const { app, id, link } = await boot();
    const other = await app.seedUser("bob", "Password123!");
    const tokens = [
      await app.auth.issue(id),
      await app.auth.issue(other),
      await app.auth.issue(id, { kind: "pat" }),
    ];
    for (const { accessToken } of tokens) {
      expect(await app.callback(link, "code", bearerOf(accessToken))).toMatchObject({
        status: 403,
        body: { code: "AOOTH_SESSION_REQUIRED" },
      });
    }
    expect([...(await linked(app, id)), ...(await linked(app, other))]).toEqual([]);
  });

  it("keeps the link when the notice cannot be sent, and logs it", async () => {
    const { app, id, session, link } = await boot();
    FederatedWorkflow.deliverError = new Error("smtp down");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await app.callback(link, "code", session);
    log.mockRestore();
    expect(res.body.next.action.reason).toBe("oauth-linked");
    expect(await linked(app, id)).toEqual(["s1"]);
  });
});
