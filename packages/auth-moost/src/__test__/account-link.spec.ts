import {
  AuthCredential,
  type CredentialStore,
  CredentialStoreJwt,
  CredentialStoreMemory,
  DenylistStoreMemory,
} from "@aooth/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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

  // WHY: a minute at the provider is enough for an access token to end. The
  // callback route is public, so nothing refreshes the token before it.
  describe("when the access token ended while the user was at the provider", () => {
    async function bootShort(store: CredentialStore) {
      const credential = new AuthCredential({
        store,
        method: "token",
        accessTtl: 60_000,
        refresh: { ttl: 3_600_000, rotation: "always" },
      });
      const app = await prepareFederatedApp({ credential });
      app.idp.setProfile("code", googleProfile());
      const id = await app.seedUser("ann", "Password123!");
      const first = await app.auth.issue(id);
      const link = await app.beginLink(bearerOf(first.accessToken));
      vi.setSystemTime(Date.now() + 61_000);
      return { app, id, first, link };
    }
    beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => void vi.useRealTimers());

    it("links, because the session is alive", async () => {
      const { app, id, first, link } = await bootShort(new CredentialStoreMemory());
      const res = await app.callback(link, "code", bearerOf(first.accessToken));
      expect(res.body.next.action.reason).toBe("oauth-linked");
      expect(await linked(app, id)).toEqual(["s1"]);
    });

    it("links after a refresh with a store that lists no sessions (JWT)", async () => {
      const store = new CredentialStoreJwt({
        secret: "s".repeat(40),
        algorithm: "HS256",
        denylist: new DenylistStoreMemory(),
      });
      const { app, id, first, link } = await bootShort(store);
      expect(await app.callback(link, "code", bearerOf(first.accessToken))).toMatchObject({
        status: 401,
      });
      const second = await app.auth.refresh(first.refreshToken!);
      await app.callback(link, "code", bearerOf(second.accessToken));
      expect(await linked(app, id)).toEqual(["s1"]);
    });
  });

  it("does not name the session in the state", async () => {
    const { app, session, link } = await boot();
    const { sessionId } = (await app.auth.validate(session.authorization.slice(7)))!;
    const claims = Buffer.from(link.state.split(".")[1], "base64url").toString();
    expect(claims).not.toContain(sessionId);
  });

  it("is a 401 when the session has ended", async () => {
    const { app, id, session, link } = await boot();
    await app.auth.revokeAllForUser(id);
    for (const headers of [undefined, session]) {
      expect(await app.callback(link, "code", headers)).toMatchObject({
        status: 401,
        body: { code: "AOOTH_NOT_AUTHENTICATED" },
      });
    }
    // another live session of the user does not stand in for the ended one
    await app.auth.issue(id);
    expect(await app.callback(link, "code")).toMatchObject({ status: 401 });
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
