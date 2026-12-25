import { FakeIdentityProvider, type NormalizedProfile, verifyState } from "@aooth/idp";
import { describe, expect, it, vi } from "vite-plus/test";

import { OAUTH_STATE_SECRET, prepareFederatedApp } from "./federated-utils";

// WHY: each business customer runs its own provider, and its administrator can
// give a user there any address. It must not lead to the account, or to the
// address, of somebody at another customer.

const BOSS = "boss@globex.example";
const FAILED = { type: "redirect", target: "/login?error=oauth", reason: "oauth-failed" };

async function boot(over: Partial<NormalizedProfile> = {}) {
  const acme = new FakeIdentityProvider({
    id: "acme",
    emailDomains: ["acme.example"],
    emailMatch: "auto-link-if-verified",
  });
  const app = await prepareFederatedApp({ enableCookie: true, providers: [acme] });
  const names = (email: string) =>
    acme.setProfile("code", { subject: "s1", email, emailVerified: true, raw: {}, ...over });
  const signIn = async () => app.callback(await app.beginSignIn("acme"), "code");
  return { app, acme, names, signIn };
}

describe("the provider of one company names an address of another", () => {
  it("does not get into the account that has it", async () => {
    const { app, names, signIn } = await boot();
    const id = await app.seedUser(BOSS, "Password123!");
    names(BOSS);
    const res = await signIn();
    expect(res.body.next.action).toEqual(FAILED);
    expect(res.body.data).toBeUndefined();
    expect(await app.federated.listForUser(id)).toEqual([]);
    expect(app.reasons).toEqual(["email-not-trusted"]);
  });

  it("gets no account with it", async () => {
    const { app, names, signIn } = await boot();
    names(BOSS);
    expect((await signIn()).body.next.action).toEqual(FAILED);
    expect(await app.users.findByHandle(BOSS)).toBeNull();
    expect(await app.users.findByHandle("acme:s1")).toBeNull();
  });

  it("does not make it the proven address of a connected account", async () => {
    const { app, names, signIn } = await boot();
    names("ann@acme.example");
    await signIn();
    const ann = (await app.users.findByHandle("ann@acme.example"))!;
    expect(ann.account.verifiedEmail).toBe("ann@acme.example");

    names(BOSS);
    expect((await signIn()).body.next.action).toMatchObject({ target: "/" });
    const after = await app.users.getUser(ann.id);
    expect(after.username).toBe("ann@acme.example");
    expect(after.account.verifiedEmail).toBe("ann@acme.example");
  });

  it("does not store it as verified when a user connects the account", async () => {
    const { app, names } = await boot();
    const id = await app.seedUser("ann", "Password123!");
    names(BOSS);
    const session = { authorization: `Bearer ${(await app.auth.issue(id)).accessToken}` };
    await app.callback(await app.beginAt("/acme/link", session), "code", session);
    expect(await app.federated.listForUser(id)).toMatchObject([
      { email: BOSS, emailVerified: false },
    ]);
    expect((await app.users.getUser(id)).account.verifiedEmail).toBeUndefined();
  });
});

it("inside of its domains, an existing account is connected and signed in", async () => {
  const { app, names, signIn } = await boot();
  const id = await app.seedUser("ann@acme.example", "Password123!");
  names("ann@acme.example");
  expect((await signIn()).body.next.action).toMatchObject({ target: "/" });
  expect(await app.federated.listForUser(id)).toHaveLength(1);
});

describe("GET /auth/oauth/start", () => {
  const to = async (query: string) => {
    const { app, acme } = await boot();
    const res = await app.get(`/auth/oauth/start${query}`);
    return { app, acme, res, location: res.response!.headers.get("location")! };
  };
  const stateOf = (location: string) =>
    verifyState(new URL(location).searchParams.get("state")!, OAUTH_STATE_SECRET);

  it("leads into the account", async () => {
    const { app, names } = await boot();
    names("ann@acme.example");
    const leg = await app.beginAt("/start?domain=acme.example&redirect=/orders");
    expect((await app.callback(leg, "code")).body.next.action).toMatchObject({ target: "/orders" });
    expect(await app.users.findByHandle("ann@acme.example")).toBeTruthy();
  });

  it("sends the browser to the provider of the domain", async () => {
    const { res, location } = await to("?domain=ACME.example&redirect=/orders");
    expect(res.response!.status).toBe(302);
    const state = await stateOf(location);
    expect(state).toMatchObject({ provider: "acme", redirect: "/orders" });
    expect(state.userId).toBeUndefined();
    expect(res.setCookies.join()).toContain(`aooth_oauth=${state.random}`);
  });

  it.each(["https://evil.example", "//evil.example", "/%5Cevil.example"])(
    "does not lead to %s afterwards",
    async (target) => {
      const { location } = await to(`?domain=acme.example&redirect=${target}`);
      expect((await stateOf(location)).redirect).toBe("/");
    },
  );

  it("carries the sign-in for another app through", async () => {
    const { location } = await to("?domain=acme.example&authz=handle-1");
    expect((await stateOf(location)).handle).toBe("handle-1");
  });

  it.each(["", "?domain=globex.example", "?domain=mail.acme.example", "?domain=google"])(
    "%j ends at the sign-in page",
    async (query) => {
      const { res, location } = await to(query);
      expect(res.response!.status).toBe(302);
      expect(location).toBe("/login?error=oauth");
      expect(res.setCookies).toEqual([]);
    },
  );

  it("gives the same answer when the provider cannot be reached", async () => {
    const { app, acme } = await boot();
    vi.spyOn(acme, "authorizationUrl").mockRejectedValue(new Error("down"));
    const res = await app.get("/auth/oauth/start?domain=acme.example");
    expect(res.response!.status).toBe(302);
    expect(res.response!.headers.get("location")).toBe("/login?error=oauth");
  });
});
