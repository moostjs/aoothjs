import {
  FakeIdentityProvider,
  FederatedLoginService,
  type FetchLike,
  type FederatedLoginServiceDeps,
  type NormalizedProfile,
  OidcProvider,
  type ResolveUserOptions,
  verifyState,
} from "@aooth/idp";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import {
  discoveryDoc,
  makeRs256Signer,
  signIdToken,
  type TestSigner,
} from "../../../idp/src/providers/oidc-test-utils";
import {
  type FederatedApp,
  type Leg1,
  OAUTH_STATE_SECRET,
  prepareFederatedApp,
} from "./federated-utils";

// WHY: the administrator of company A controls its provider, and every page it
// sends a browser to. None of that may lead into an account of company B.

const FAILED = { type: "redirect", target: "/login?error=oauth", reason: "oauth-failed" };
const BOSS = "boss@globex.example";

const cookiesOf = (setCookies: string[]) => setCookies.map((c) => c.split(";")[0]).join("; ");
const stateIn = (location: string) =>
  verifyState(new URL(location).searchParams.get("state")!, OAUTH_STATE_SECRET);
const userOf = async (app: FederatedApp, setCookies: string[]) =>
  ((await app.get("/auth/status", { cookie: cookiesOf(setCookies) })).body as { userId?: string })
    .userId;

describe("mix-up: a code of one provider, made for the state of another (RFC 9700, 4.4)", () => {
  let signer: TestSigner;
  beforeAll(async () => {
    signer = await makeRs256Signer();
  });

  async function boot() {
    /** What the token endpoint of Acme receives. */
    const atAcme: URLSearchParams[] = [];
    const codes = new Map<string, URLSearchParams>();
    const json = (body: unknown, status = 200) => ({
      ok: status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
    const provider = (id: string, fetch: FetchLike) =>
      new OidcProvider({
        id,
        issuer: `https://idp.${id}.example`,
        clientId: `shop-at-${id}`,
        clientSecret: id,
        emailDomains: [`${id}.example`],
        discovery: discoveryDoc(`https://idp.${id}.example`),
        jwks: signer.jwks,
        fetch,
      });
    const acme = provider("acme", async (_url, init) => {
      atAcme.push(new URLSearchParams(init!.body));
      return json({ error: "x" }, 400);
    });
    // An honest, strict server: one-time code, client secret, PKCE, redirect_uri.
    const globex = provider("globex", async (_url, init) => {
      const sent = new URLSearchParams(init!.body);
      const request = codes.get(sent.get("code")!);
      codes.delete(sent.get("code")!);
      const challenge = createHash("sha256").update(sent.get("code_verifier")!).digest("base64url");
      if (
        sent.get("client_secret") !== "globex" ||
        request?.get("code_challenge") !== challenge ||
        request.get("redirect_uri") !== sent.get("redirect_uri")
      ) {
        return json({ error: "invalid_grant" }, 400);
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const claims = {
        iss: "https://idp.globex.example",
        aud: "shop-at-globex",
        sub: "boss",
        email: BOSS,
        nonce: request.get("nonce")!,
      };
      return json({ id_token: await signIdToken(signer, claims, { nowSec }) });
    });
    /** Globex signs in the boss: the browser lands on the callback page of Globex. */
    const authorizeAtGlobex = (query: URLSearchParams) => {
      expect(query.get("redirect_uri")).toBe("https://app.test/auth/oauth/globex/callback");
      const code = `code-${codes.size}`;
      codes.set(code, query);
      return code;
    };
    const app = await prepareFederatedApp({ enableCookie: true, providers: [acme, globex] });
    const start = (id: string) => app.beginAt(`/start?domain=${id}.example`);
    return { app, atAcme, authorizeAtGlobex, start };
  }

  it("the sign-in at Globex works", async () => {
    const { app, authorizeAtGlobex, start } = await boot();
    const leg = await start("globex");
    const res = await app.callback(leg, authorizeAtGlobex(leg.query));
    expect(res.body.next.action).toMatchObject({ target: "/" });
  });

  it.each(["the page names its provider", "an old page does not"])(
    "Acme gets no code of Globex (%s)",
    async (page) => {
      const { app, atAcme, authorizeAtGlobex, start } = await boot();
      const attacker = await start("globex");
      const victim = await start("acme");
      // Acme sends the browser of the boss on to Globex, with the challenge and
      // the nonce of the attacker, and with the state of the boss.
      const mixed = new URLSearchParams(attacker.query);
      mixed.set("state", victim.state);
      const provider = page.startsWith("the") ? "globex" : undefined;
      const res = await app.callback({ ...victim, provider }, authorizeAtGlobex(mixed));
      expect(atAcme).toEqual([]);
      expect(res.body.next.action).toEqual(FAILED);
      expect(app.reasons).toEqual(["provider-mismatch"]);
    },
  );

  it("an old page still works for a provider without `emailDomains`", async () => {
    const app = await prepareFederatedApp({ enableCookie: true });
    app.idp.setProfile("code", { subject: "s1", email: "ann@example.com", raw: {} });
    const res = await app.callback({ ...(await app.beginSignIn()), provider: undefined }, "code");
    expect(res.body.next.action).toMatchObject({ target: "/" });
  });
});

const company = (id: string, opts: object = {}) =>
  new FakeIdentityProvider({ id, emailDomains: [`${id}.example`], ...opts });

describe("connecting an account of Acme to the account of somebody else", () => {
  async function boot() {
    const acme = company("acme");
    const globex = company("globex");
    const app = await prepareFederatedApp({ enableCookie: true, providers: [acme, globex] });
    acme.setProfile("code", { subject: "mallory", email: "m@acme.example", raw: {} });
    globex.setProfile("code", { subject: "boss", email: BOSS, raw: {} });
    const connect = async (leg: Leg1, session: string) =>
      app.callback({ ...leg, cookie: `${session}; ${leg.cookie}` }, "code");
    return { app, acme, connect };
  }

  it("does not work by an address that a signed-in user opens", async () => {
    const { app, connect } = await boot();
    const boss = await app.seedUser(BOSS, "Password123!");
    const session = cookiesOf((await app.login(BOSS, "Password123!")).setCookies);
    const leg = await app.beginAt("/acme/link", { cookie: session });
    expect((await connect(leg, session)).body.next.action).toEqual(FAILED);
    expect(app.reasons).toEqual(["email-not-trusted"]);
    expect(await app.federated.listForUser(boss)).toEqual([]);
  });

  it("works for the user who has the address", async () => {
    const { app, connect } = await boot();
    const id = await app.seedUser("m@acme.example", "Password123!");
    const session = cookiesOf((await app.login("m@acme.example", "Password123!")).setCookies);
    const leg = await app.beginAt("/acme/link?redirect=/settings", { cookie: session });
    expect((await connect(leg, session)).body.next.action).toMatchObject({ target: "/settings" });
    expect(await app.federated.listForUser(id)).toHaveLength(1);
  });

  it.each([
    "/auth/oauth/acme/link",
    "/auth/oauth/start?domain=acme.example",
    "/x/../auth/oauth/acme/link",
    "/auth//oauth/acme/link",
    "/auth/%6Fauth/acme/link",
    "/AUTH/oauth/acme/link",
    "/api/auth/oauth/acme/link",
  ])("no sign-in leads on to %s", async (redirect) => {
    const { app } = await boot();
    const target = encodeURIComponent(redirect);
    const leg = await app.beginAt(`/start?domain=globex.example&redirect=${target}`);
    expect((await app.callback(leg, "code")).body.next.action).toMatchObject({ target: "/" });
  });
});

describe("GET /auth/oauth/start from a page of somebody else", () => {
  it("does not replace a live session", async () => {
    const acme = company("acme");
    const app = await prepareFederatedApp({ enableCookie: true, providers: [acme] });
    await app.seedUser(BOSS, "Password123!");
    const cookie = cookiesOf((await app.login(BOSS, "Password123!")).setCookies);
    for (const [redirect, target] of [
      ["/orders", "/orders"],
      ["//evil.example", "/"],
    ]) {
      const path = `/auth/oauth/start?domain=acme.example&redirect=${redirect}`;
      const res = await app.get(path, { cookie });
      expect(res.response!.headers.get("location")).toBe(target);
      expect(res.setCookies).toEqual([]);
    }
  });

  // WHY: only a real socket refuses a header with letters outside of Latin-1.
  it("goes to a path in any language, with and without a session", async () => {
    const app = await prepareFederatedApp({ enableCookie: true, providers: [company("acme")] });
    await app.seedUser(BOSS, "Password123!");
    const cookie = cookiesOf((await app.login(BOSS, "Password123!")).setCookies);
    await app.http.listen(0, "127.0.0.1");
    const server = app.http.getHttpApp().getServer()!;
    try {
      const { port } = server.address() as AddressInfo;
      for (const [redirect, target] of [
        ["/заказы?q=ü&x=1", "/%D0%B7%D0%B0%D0%BA%D0%B0%D0%B7%D1%8B?q=%C3%BC&x=1"],
        ["/bücher/%C3%BC", "/b%C3%BCcher/%C3%BC"],
        ["/..//evil.example", "/..//evil.example"], // a path of this host
      ]) {
        const query = `domain=acme.example&redirect=${encodeURIComponent(redirect)}`;
        const url = `http://127.0.0.1:${port}/auth/oauth/start?${query}`;
        const signedIn = await fetch(url, { headers: { cookie }, redirect: "manual" });
        expect(signedIn.status).toBe(302);
        expect(signedIn.headers.get("location")).toBe(target);
        const anonymous = await fetch(url, { redirect: "manual" });
        expect((await stateIn(anonymous.headers.get("location")!)).redirect).toBe(redirect);
      }
    } finally {
      server.close();
    }
  });

  it.each([
    "/%09/evil.example",
    "/%0d%0aSet-Cookie:x",
    "javascript:alert(1)",
    "/%5c/evil.example",
    "@evil.example",
    ".evil.example",
  ])("%s is no target", async (redirect) => {
    const app = await prepareFederatedApp({ providers: [company("acme")] });
    const res = await app.get(`/auth/oauth/start?domain=acme.example&redirect=${redirect}`);
    const state = await stateIn(res.response!.headers.get("location")!);
    expect(state.redirect).toBe("/");
  });

  it.each([
    "acme.example%00",
    "acme.example%0d%0aX:1",
    "a".repeat(8000),
    "__proto__",
    "constructor",
    "ann@acme.example",
  ])("%s is no domain of a customer", async (domain) => {
    const app = await prepareFederatedApp({ providers: [company("acme")] });
    const res = await app.get(`/auth/oauth/start?domain=${domain}`);
    expect(res.response!.status).toBe(302);
    expect(res.response!.headers.get("location")).toBe("/login?error=oauth");
  });
});

// The class of docs/moost/company-sign-in.md, without the roles.
class CompanyLogin extends FederatedLoginService {
  constructor(private readonly deps: FederatedLoginServiceDeps) {
    super(deps);
  }
  override async resolveUser(profile: NormalizedProfile, options?: ResolveUserOptions) {
    if (!profile.accountPolicy?.emailDomains) return super.resolveUser(profile, options);
    const company = profile.provider;
    const outcome = await super.resolveUser(profile, {
      prepare: async () => ({ ...(await options?.prepare?.()), company }),
    });
    if (outcome.kind === "denied") return outcome;
    const id = outcome.kind === "needs-link" ? outcome.candidateUserId : outcome.userId;
    const user = (await this.deps.users.getUser(id)) as { company?: string };
    if (user.company !== company) {
      return { kind: "denied" as const, reason: "signup-disabled" as const };
    }
    return outcome;
  }
}

describe("the class CompanyLogin of the docs", () => {
  async function signIn(extras?: Record<string, unknown>) {
    const acme = company("acme");
    acme.setProfile("code", { subject: "ann", email: "ann@acme.example", raw: {} });
    const app = await prepareFederatedApp({
      enableCookie: true,
      providers: [acme],
      loginClass: CompanyLogin,
    });
    const id = await app.seedUser("ann@acme.example", "Password123!", extras);
    const leg = await app.beginSignIn("acme");
    return { app, id, leg, res: await app.callback(leg, "code") };
  }

  it("does not even ask for the proof of an account without `company`", async () => {
    const { app, res } = await signIn();
    expect(res.body.next?.action).toEqual(FAILED);
    expect(app.reasons).toEqual(["denied"]);
  });

  it("lets an account of the company in after the proof", async () => {
    const { app, id, leg, res } = await signIn({ company: "acme" });
    const input = { formData: { password: "Password123!" } };
    const done = await app.submit(res.body.wfs, input, { cookie: leg.cookie });
    expect(await userOf(app, done.setCookies)).toBe(id);
  });
});
