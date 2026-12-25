import type { TArbacRole } from "@aooth/arbac-moost";
import { type AuthContext, AuthCredential, AuthError, CredentialStoreMemory } from "@aooth/auth";
import { UserService } from "@aooth/user";
import { HttpError } from "@moostjs/event-http";
import { useRequest } from "@wooksjs/event-http";
import { Controller, getMoostMate, Inherit, Optional } from "moost";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AuthController, DEFAULT_AUTH_WORKFLOWS } from "../auth.controller";
import { WfTrigger } from "../wf-trigger/decorator";
import type { AuthLoginResponse } from "../auth.dto";
import type { TRateLimitMeta } from "../rate-limit/mate";
import { type MyClaims, parseCookieValue, prepareControllerApp } from "./controller-utils";
import { prepareFlowApp } from "./flow-utils";

// A consumer subclass — the real downstream shape (extend AuthController, add
// app workflows). Defined once at module scope so its moost/infact identity is
// stable across tests. Used to prove the `@MoostInit` refresh-route resolution
// is inherited and runs on a SUBCLASS mounted under a prefix.
@Inherit()
@Controller("auth")
class PortalAuthController extends AuthController {
  constructor(auth: AuthCredential, @Optional() users?: UserService) {
    super(auth, users);
  }
}

async function seedAndIssue(
  app: Awaited<ReturnType<typeof prepareControllerApp>>,
  username: string,
  password: string,
): Promise<{ userId: string; accessToken: string; refreshToken: string }> {
  // The session subject is the user's stable surrogate `id` (a uuid), NOT the
  // username. `createUser` mints + returns the id; activation + issuance key
  // off that id. The username stays the login HANDLE only.
  const user = await app.users.createUser(username, password);
  await app.users.activateAccount(user.id);
  const issue = await app.auth.issue(user.id);
  return {
    userId: user.id,
    accessToken: issue.accessToken,
    refreshToken: issue.refreshToken as string,
  };
}

/** A `POST /auth/refresh` request presenting `refreshToken` in the body. */
function junk(refreshToken: string): RequestInit & { json: unknown } {
  return { method: "POST", json: { refreshToken } };
}

/** A `POST /auth/trigger` request starting the login flow. */
function trigger(headers?: Record<string, string>): RequestInit & { json: unknown } {
  return { method: "POST", json: { wfid: "auth/login/flow" }, ...(headers && { headers }) };
}

/** Both auth cookies were cleared (`Max-Age=0`) on this response. */
function expectBothCleared(setCookies: string[]): void {
  expect(setCookies.some((c) => /^aooth_session=;.*Max-Age=0/i.test(c))).toBe(true);
  expect(setCookies.some((c) => /^aooth_refresh=;.*Max-Age=0/i.test(c))).toBe(true);
}

describe("AuthController", () => {
  // The historical `/auth/login` and `/auth/password` REST endpoints were
  // dropped in AUTH-MOOST-5. The login + recovery + invite flows now go
  // through the workflow trigger (`POST /auth/trigger`), which is exercised
  // end-to-end by the workflow specs and the e2e-demo. Token issuance is
  // simulated here via `app.auth.issue(...)` because the four endpoints kept
  // on this controller (logout / refresh / status / trigger) only need a
  // valid token pair to drive — not the full credential flow.

  describe("POST /auth/logout", () => {
    it("revokes the token and clears cookies", async () => {
      const app = await prepareControllerApp();
      const { accessToken } = await seedAndIssue(app, "alice", "Password123");

      const out = await app.request("/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}` },
        // `@Body()` requires a request body to parse — empty body would stall
        // the body composable. Real clients send `{}` (or a refreshToken).
        json: {},
      });
      expect(out.status).toBe(201);

      // The same token should no longer validate.
      expect(await app.auth.validate(accessToken)).toBeNull();

      // Cookies cleared (Max-Age=0).
      expect(out.setCookies.some((c) => /aooth_session=;.*Max-Age=0/i.test(c))).toBe(true);
      expect(out.setCookies.some((c) => /aooth_refresh=;.*Max-Age=0/i.test(c))).toBe(true);
    });

    it("returns 401 without auth (defence-in-depth on @Public() bypass)", async () => {
      const app = await prepareControllerApp();
      // `@Body()` needs a body to parse; previously the auth guard threw
      // before the body composable ran. Now logout is `@Public()` so the
      // guard sets a null AuthContext and the handler's own null-check 401s.
      const res = await app.request("/auth/logout", { method: "POST", json: {} });
      expect(res.status).toBe(401);
    });

    it("revokes the refresh token when supplied in the body", async () => {
      const app = await prepareControllerApp();
      const { accessToken, refreshToken } = await seedAndIssue(app, "alice", "Password123");

      const out = await app.request("/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}` },
        json: { refreshToken },
      });
      expect(out.status).toBe(201);

      // The refresh token can no longer be used to mint a new access token.
      const refreshed = await app.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken },
      });
      expect(refreshed.status).toBe(401);
    });

    it("with an expired access token, ends the session of the refresh token it carries", async () => {
      // WHY: a client that logs out after a pause has no valid access token
      // left. Its refresh token must not outlive the logout.
      const app = await prepareControllerApp();
      const byBody = await seedAndIssue(app, "alice", "Password123");
      await app.auth.revoke(byBody.accessToken);
      const out = await app.request("/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${byBody.accessToken}` },
        json: { refreshToken: byBody.refreshToken },
      });
      expect([out.status, out.body]).toEqual([201, { ok: true }]);
      expect(out.setCookies).toEqual([]); // a body token says nothing about the cookies
      const refresh = (refreshToken: string) =>
        app.request("/auth/refresh", { method: "POST", json: { refreshToken } });
      expect((await refresh(byBody.refreshToken)).status).toBe(401);

      // the refresh cookie, where its path covers /auth/logout
      const byCookie = await seedAndIssue(app, "bob", "Password123");
      const bye = await app.request("/auth/logout", {
        method: "POST",
        headers: { cookie: `aooth_refresh=${byCookie.refreshToken}` },
        json: {},
      });
      expect(bye.status).toBe(201);
      expect(bye.setCookies.some((c) => /aooth_refresh=;.*Max-Age=0/i.test(c))).toBe(true);
      expect((await refresh(byCookie.refreshToken)).status).toBe(401);
    });

    it.each(["current", "replaced"])(
      "a %s refresh token alone ends its whole session, and no other",
      async (which) => {
        // WHY: only that one token died, so the access token went on until it
        // expired, and after a refresh the newest pair went on for ever.
        const app = await prepareControllerApp();
        const first = await seedAndIssue(app, "alice", "Password123");
        const { userId } = (await app.auth.validate(first.accessToken))!;
        const other = await app.auth.issue(userId);
        const live = await app.auth.refresh(first.refreshToken);
        const { refreshToken } = which === "current" ? live : first;
        const out = await app.request("/auth/logout", { method: "POST", json: { refreshToken } });
        expect([out.status, out.body]).toEqual([201, { ok: true }]);
        expect(await app.auth.validate(live.accessToken)).toBeNull();
        await expect(app.auth.refresh(live.refreshToken!)).rejects.toBeInstanceOf(AuthError);
        expect(await app.auth.validate(other.accessToken)).not.toBeNull();
      },
    );

    it("ends THIS device's whole session family even with no refresh token in the body", async () => {
      // The real SPA footgun: the httpOnly refresh cookie sits on a narrow path
      // and never reaches /auth/logout, and the client can't read it to echo in
      // the body. Pre-family logout left that refresh credential alive for its
      // full TTL, so the "logged-out" session lingered in listSessions. Logout
      // now revokes the whole family by sessionId.
      const app = await prepareControllerApp();
      const alice = await app.users.createUser("alice", "Password123");
      await app.users.activateAccount(alice.id);
      const deviceA = await app.auth.issue(alice.id);
      const deviceB = await app.auth.issue(alice.id);
      expect(await app.auth.listSessions(alice.id)).toHaveLength(2);

      const out = await app.request("/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${deviceA.accessToken}` },
        json: {}, // no refreshToken — exactly the SPA case
      });
      expect(out.status).toBe(201);

      // Device A's whole family is gone: access dead AND refresh unusable.
      expect(await app.auth.validate(deviceA.accessToken)).toBeNull();
      const refreshed = await app.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken: deviceA.refreshToken as string },
      });
      expect(refreshed.status).toBe(401);

      // Only this device was logged out — device B keeps working and the
      // active-sessions list drops to one.
      const sessions = await app.auth.listSessions(alice.id);
      expect(sessions).toHaveLength(1);
      expect(await app.auth.validate(deviceB.accessToken)).not.toBeNull();
    });
  });

  describe("POST /auth/logout racing an in-flight refresh", () => {
    /** Memory store whose next `persist` waits until `release()` — the refresh's mint. */
    class HoldingStore extends CredentialStoreMemory<MyClaims> {
      private gate?: { reached: () => void; open: Promise<void> };
      holdNextPersist(): { reached: Promise<void>; release: () => void } {
        let reached!: () => void;
        let release!: () => void;
        const reachedP = new Promise<void>((r) => {
          reached = r;
        });
        const open = new Promise<void>((r) => {
          release = r;
        });
        this.gate = { reached, open };
        return { reached: reachedP, release };
      }
      override async persist(...args: Parameters<CredentialStoreMemory<MyClaims>["persist"]>) {
        const gate = this.gate;
        this.gate = undefined;
        if (gate) {
          gate.reached();
          await gate.open;
        }
        return super.persist(...args);
      }
    }

    it("a refresh that mints after the logout leaves no live session behind", async () => {
      const store = new HoldingStore();
      const app = await prepareControllerApp({ authOptions: { store } });
      const alice = await app.users.createUser("alice", "Password123");
      await app.users.activateAccount(alice.id);
      const device = await app.auth.issue(alice.id);

      const hold = store.holdNextPersist();
      const refreshing = app.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken: device.refreshToken as string },
      });
      await hold.reached;
      const out = await app.request("/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${device.accessToken}` },
        json: {},
      });
      expect(out.status).toBe(201);
      hold.release();

      const refreshed = await refreshing;
      expect(refreshed.status).toBe(401);
      expect(await app.auth.listSessions(alice.id)).toEqual([]);
    });
  });

  describe("POST /auth/refresh", () => {
    let app: Awaited<ReturnType<typeof prepareControllerApp>>;
    let refreshToken: string;
    let userId: string;
    beforeEach(async () => {
      app = await prepareControllerApp();
      const tokens = await seedAndIssue(app, "alice", "Password123");
      refreshToken = tokens.refreshToken;
      userId = tokens.userId;
    });

    it("rotates tokens when given a body refreshToken", async () => {
      // Token client (no cookie transport) → tokens come back in the body.
      const tokenApp = await prepareControllerApp({ enableCookie: false });
      ({ refreshToken, userId } = await seedAndIssue(tokenApp, "alice", "Password123"));
      app = tokenApp;
      const res = await app.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken },
      });
      expect(res.status).toBe(201);
      const body = res.body as AuthLoginResponse;
      expect(body.userId).toBe(userId);
      expect(typeof body.accessToken).toBe("string");
      expect(body.accessToken).not.toBe(refreshToken);
      // The new access token validates:
      const ctx = await app.auth.validate(body.accessToken as string);
      expect(ctx?.userId).toBe(userId);
    });

    const refresh = (token: string) =>
      app.request("/auth/refresh", { method: "POST", json: { refreshToken: token } });

    // WHY: deactivating (or deleting) an account must end its sessions with the
    // current access token. A LOCKED one keeps refreshing: failed sign-ins
    // lock, and anyone can cause those.
    it("refuses an inactive or deleted account; a locked one still refreshes", async () => {
      await app.users.lockAccount(userId, "test");
      const whileLocked = await refresh(refreshToken);
      expect(whileLocked.status).toBe(201);
      const next = (whileLocked.body as AuthLoginResponse).refreshToken!;

      await app.users.deactivateAccount(userId);
      const refused = await refresh(next);
      expect(refused.status).toBe(401);

      // Refused, not used up: it works again once the account is active.
      await app.users.activateAccount(userId);
      const reactivated = await refresh(next);
      expect(reactivated.status).toBe(201);

      await app.users.deleteUser(userId);
      const last = (reactivated.body as AuthLoginResponse).refreshToken!;
      expect((await refresh(last)).status).toBe(401);
    });

    // WHY: here nobody authenticates as the client, so a stolen refresh token
    // of a confidential client would redeem without its secret.
    it("refuses the refresh token of an OAuth client, and leaves it usable at /auth/token", async () => {
      const grant = await app.auth.issue(userId, {
        kind: "mcp-session",
        refresh: { ttl: 100_000 },
        metadata: { authzClientId: "client-1" },
      });
      expect((await refresh(grant.refreshToken!)).status).toBe(401);
      await expect(app.auth.refresh(grant.refreshToken!)).resolves.toBeDefined();
    });

    it("rotates tokens when given the refresh cookie", async () => {
      const res = await app.request("/auth/refresh", {
        method: "POST",
        headers: { cookie: `aooth_refresh=${refreshToken}` },
        json: {},
      });
      expect(res.status).toBe(201);
      const body = res.body as AuthLoginResponse;
      expect(body.userId).toBe(userId);
      const access = res.setCookies.find((c) => c.startsWith("aooth_session="));
      expect(access && parseCookieValue(access, "aooth_session")).toBeTruthy();
    });

    it("S3: cookie transport keeps tokens out of the refresh body by default", async () => {
      const cookieApp = await prepareControllerApp({ enableCookie: true });
      const seeded = await seedAndIssue(cookieApp, "bob", "Password123");
      const res = await cookieApp.request("/auth/refresh", {
        method: "POST",
        headers: { cookie: `aooth_refresh=${seeded.refreshToken}` },
        json: {},
      });
      expect(res.status).toBe(201);
      const body = res.body as AuthLoginResponse;
      expect(body.userId).toBe(seeded.userId);
      expect(body.accessToken).toBeUndefined();
      expect(body.refreshToken).toBeUndefined();
      expect(res.setCookies.some((c) => c.startsWith("aooth_session="))).toBe(true);
    });

    it("S3: exposeTokensInBody: true opts a cookie app back into body tokens", async () => {
      const both = await prepareControllerApp({ enableCookie: true, exposeTokensInBody: true });
      const seeded = await seedAndIssue(both, "carol", "Password123");
      const res = await both.request("/auth/refresh", {
        method: "POST",
        headers: { cookie: `aooth_refresh=${seeded.refreshToken}` },
        json: {},
      });
      const body = res.body as AuthLoginResponse;
      expect(typeof body.accessToken).toBe("string");
      expect(typeof body.refreshToken).toBe("string");
    });

    it("M2: a refresh token sent in the BODY gets the rotated pair back in the body", async () => {
      const cookieApp = await prepareControllerApp({ enableCookie: true });
      const seeded = await seedAndIssue(cookieApp, "dave", "Password123");
      const res = await cookieApp.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken: seeded.refreshToken },
      });
      expect(res.status).toBe(201);
      const body = res.body as AuthLoginResponse;
      expect(typeof body.accessToken).toBe("string");
      expect(typeof body.refreshToken).toBe("string");
      // ...and the client keeps its session: the new refresh token rotates again.
      const next = await cookieApp.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken: body.refreshToken },
      });
      expect(next.status).toBe(201);
    });

    it("does not read back the access token it just minted", async () => {
      // WHY: `refresh()` already reports whose token was redeemed; validating
      // the new access token just to learn the userId cost one store read per
      // refresh (and a `touch` write under `trackLastSeen: 'validate'`).
      const store = new CredentialStoreMemory<MyClaims>();
      const retrieve = vi.spyOn(store, "retrieve");
      const touch = vi.spyOn(store, "touch");
      const tokenApp = await prepareControllerApp({
        enableCookie: false,
        authOptions: { store, trackLastSeen: "validate" },
      });
      const seeded = await seedAndIssue(tokenApp, "erin", "Password123");
      const res = await tokenApp.request("/auth/refresh", junk(seeded.refreshToken));
      expect(res.status).toBe(201);
      const body = res.body as AuthLoginResponse;
      expect(body.userId).toBe(seeded.userId);
      expect(retrieve).not.toHaveBeenCalledWith(body.accessToken);
      expect(touch).not.toHaveBeenCalled();
    });

    it("a revocation landing right after the rotation: the body names the user, its pair is dead", async () => {
      // WHY: the body's userId now comes from `refresh()` (it was `""` when the
      // re-validation lost this race). Either way the pair was handed out, so
      // what must hold is that it cannot be used.
      const tokenApp = await prepareControllerApp({ enableCookie: false });
      const seeded = await seedAndIssue(tokenApp, "frank", "Password123");
      const realRefresh = tokenApp.auth.refresh.bind(tokenApp.auth);
      const spy = vi.spyOn(tokenApp.auth, "refresh").mockImplementation(async (token, opts) => {
        const rotated = await realRefresh(token, opts);
        await tokenApp.auth.revokeAllForUser(seeded.userId);
        return rotated;
      });
      const res = await tokenApp.request("/auth/refresh", junk(seeded.refreshToken));
      expect(res.status).toBe(201);
      const body = res.body as AuthLoginResponse;
      expect(body.userId).toBe(seeded.userId);
      expect(await tokenApp.auth.validate(body.accessToken as string)).toBeNull();
      const status = await tokenApp.request("/auth/status", {
        headers: { authorization: `Bearer ${body.accessToken}` },
      });
      expect(status.status).toBe(401);
      spy.mockRestore();
      const again = await tokenApp.request("/auth/refresh", junk(body.refreshToken as string));
      expect(again.status).toBe(401);
    });

    it("returns 401 on missing refresh token", async () => {
      const res = await app.request("/auth/refresh", { method: "POST", json: {} });
      expect(res.status).toBe(401);
    });

    it("returns 401 on bogus refresh token", async () => {
      const res = await app.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken: "not-a-real-token" },
      });
      expect(res.status).toBe(401);
    });

    // F119: a refused refresh must not leave a dead refresh cookie (or a stale
    // access cookie) behind in a persistent jar.
    it("clears both auth cookies when the refresh cookie is refused", async () => {
      await app.auth.revoke(refreshToken);
      const res = await app.request("/auth/refresh", {
        method: "POST",
        headers: { cookie: `aooth_refresh=${refreshToken}; aooth_session=stale` },
        json: {},
      });
      expect(res.status).toBe(401);
      expectBothCleared(res.setCookies);
    });

    it("leaves cookies alone when no refresh cookie arrived (a cross-site POST can't sign anyone out)", async () => {
      const res = await app.request("/auth/refresh", {
        method: "POST",
        headers: { cookie: "aooth_session=still-valid" },
        json: {},
      });
      expect(res.status).toBe(401);
      expect(res.setCookies).toEqual([]);
    });

    it("leaves the cookie pair alone when a BODY refresh token is refused", async () => {
      const res = await app.request("/auth/refresh", {
        method: "POST",
        headers: { cookie: `aooth_refresh=${refreshToken}` },
        json: { refreshToken: "not-a-real-token" },
      });
      expect(res.status).toBe(401);
      expect(res.setCookies).toEqual([]);
    });

    it("sets no cookies on a refused refresh when cookie transport is off", async () => {
      const tokenApp = await prepareControllerApp({ enableCookie: false });
      const res = await tokenApp.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken: "not-a-real-token" },
      });
      expect(res.status).toBe(401);
      expect(res.setCookies).toEqual([]);
    });
  });

  describe("POST /auth/refresh rate limits", () => {
    // WHY: refresh is @Public() and does a credential-store lookup per call;
    // without a limit any caller can force unbounded lookups, and one refresh
    // token can be re-presented without bound (in rotation 'none' each call
    // mints another access token).
    it("ships two default policies: 150/5m per IP and 10/1m per presented refresh token", () => {
      const meta = getMoostMate<TRateLimitMeta>().read(AuthController.prototype, "refresh");
      expect(
        meta?.rateLimitPolicies?.map((p) => ({
          id: p.options?.id,
          key: p.options?.key,
          rules: p.rules.map((r) => [r.limit, r.window]),
        })),
      ).toEqual([
        { id: "aooth.refresh", key: undefined, rules: [[150, 300_000]] },
        { id: "aooth.refresh-token", key: "refresh-token", rules: [[10, 60_000]] },
      ]);
    });

    it("caps re-presenting ONE refresh token (body or cookie) with the coded 429; other tokens are unaffected", async () => {
      const app = await prepareControllerApp({ rateLimit: {} });
      for (let i = 0; i < 10; i++) {
        const res = await app.request("/auth/refresh", junk("stolen"));
        expect(res.status).toBe(401);
        expect(res.response?.headers.get("ratelimit-policy")).toBe("150;w=300, 10;w=60");
      }
      const limited = await app.request("/auth/refresh", junk("stolen"));
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({
        code: "RATE_LIMITED",
        params: { policy: "aooth.refresh-token", limit: 10, window: 60 },
      });
      expect(Number(limited.response?.headers.get("retry-after"))).toBeGreaterThan(0);
      // The same token in the refresh cookie is the same subject.
      const viaCookie = await app.request("/auth/refresh", {
        method: "POST",
        headers: { cookie: "aooth_refresh=stolen" },
        json: {},
      });
      expect(viaCookie.status).toBe(429);
      // Another token has its own budget.
      expect((await app.request("/auth/refresh", junk("other"))).status).toBe(401);
    });

    it("never counts a request without a refresh token against a token budget", async () => {
      const app = await prepareControllerApp({ rateLimit: {} });
      for (let i = 0; i < 12; i++) {
        const res = await app.request("/auth/refresh", { method: "POST", json: {} });
        expect(res.status).toBe(401);
        expect((res.body as { code?: string }).code).toBe("MISSING_REFRESH_TOKEN");
      }
    });

    it("caps one IP across fresh tokens before the guard runs (re-tuned via policies)", async () => {
      const app = await prepareControllerApp({
        rateLimit: { policies: { "aooth.refresh": "3/5m" } },
      });
      for (let i = 0; i < 3; i++) {
        expect((await app.request("/auth/refresh", junk(`fresh-${i}`))).status).toBe(401);
      }
      const limited = await app.request("/auth/refresh", junk("fresh-3"));
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ params: { policy: "aooth.refresh", limit: 3 } });
    });

    it("a valid refresh still succeeds and carries the RateLimit-* headers", async () => {
      const app = await prepareControllerApp({ rateLimit: {} });
      const { refreshToken } = await seedAndIssue(app, "alice", "Password123");
      const res = await app.request("/auth/refresh", junk(refreshToken));
      expect(res.status).toBe(201);
      expect(res.response?.headers.get("ratelimit-remaining")).toBe("9");
    });

    it("policies: { 'aooth.refresh-token': false } switches the per-token limit off", async () => {
      const app = await prepareControllerApp({
        rateLimit: { policies: { "aooth.refresh-token": false } },
      });
      for (let i = 0; i < 12; i++) {
        expect((await app.request("/auth/refresh", junk("stolen"))).status).toBe(401);
      }
    });
  });

  describe("refresh cookie path (mount-prefix aware)", () => {
    function refreshCookieOf(setCookies: string[]): string | undefined {
      return setCookies.find((c) => c.startsWith("aooth_refresh="));
    }

    it("scopes the refresh cookie to the controller's mounted prefix", async () => {
      // Mounted under `api/auth` → real endpoint is /api/auth/refresh. The
      // cookie path must follow, not stay at the hardcoded /auth/refresh.
      const app = await prepareControllerApp({ controllerPrefix: "api/auth" });
      const { refreshToken } = await seedAndIssue(app, "alice", "Password123");
      const out = await app.request("/api/auth/refresh", {
        method: "POST",
        json: { refreshToken },
      });
      expect(out.status).toBe(201);
      expect(refreshCookieOf(out.setCookies)).toMatch(/;\s*Path=\/api\/auth\/refresh(;|$)/i);
    });

    it("lets an explicit refreshCookie.path win over derivation", async () => {
      const app = await prepareControllerApp({
        controllerPrefix: "api/auth",
        refreshCookie: { path: "/custom/refresh" },
      });
      const { refreshToken } = await seedAndIssue(app, "alice", "Password123");
      const out = await app.request("/api/auth/refresh", {
        method: "POST",
        json: { refreshToken },
      });
      expect(refreshCookieOf(out.setCookies)).toMatch(/;\s*Path=\/custom\/refresh(;|$)/i);
    });

    it("defaults to /auth/refresh at root mount", async () => {
      const app = await prepareControllerApp();
      const { refreshToken } = await seedAndIssue(app, "alice", "Password123");
      const out = await app.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken },
      });
      expect(refreshCookieOf(out.setCookies)).toMatch(/;\s*Path=\/auth\/refresh(;|$)/i);
    });

    it("never guesses when AuthController resolves to >1 refresh route — keeps the default", async () => {
      // Mount AuthController under TWO non-root prefixes (api/auth + v2/auth) so
      // `@HandlerPaths('refresh')` returns two paths. The boot `@MoostInit` hook
      // must take its ambiguity branch — warn (exercising the injected logger)
      // and leave the holder unset — so the cookie falls back to the configured
      // DEFAULT `/auth/refresh` rather than guessing one of the two mounts.
      // Both prefixes are non-root, so the default is distinct from either
      // resolved path: a Path of /auth/refresh can ONLY mean the holder stayed
      // unset. That `init()` resolves at all also proves `@InjectMoostLogger`
      // injects a usable logger inside `@MoostInit`.
      const app = await prepareControllerApp({
        controllerPrefix: "api/auth",
        // biome-ignore lint/suspicious/noExplicitAny: prefixed-tuple registration shape.
        extraControllers: [["v2/auth", AuthController] as any],
      });
      const { refreshToken } = await seedAndIssue(app, "alice", "Password123");
      const out = await app.request("/api/auth/refresh", {
        method: "POST",
        json: { refreshToken },
      });
      expect(out.status).toBe(201);
      expect(refreshCookieOf(out.setCookies)).toMatch(/;\s*Path=\/auth\/refresh(;|$)/i);
    });

    it("follows a SUBCLASSED AuthController mounted under a prefix (the consumer case)", async () => {
      // The motivating downstream scenario: a consumer subclasses AuthController
      // and mounts it under a prefix. The inherited `@MoostInit` hook must run on
      // the subclass and `@HandlerPaths('refresh')` must resolve the subclass's
      // own prefixed route → cookie Path follows, with no config.
      const app = await prepareControllerApp({
        controllerClass: PortalAuthController,
        controllerPrefix: "api/auth",
      });
      const { refreshToken } = await seedAndIssue(app, "alice", "Password123");
      const out = await app.request("/api/auth/refresh", {
        method: "POST",
        json: { refreshToken },
      });
      expect(out.status).toBe(201);
      expect(refreshCookieOf(out.setCookies)).toMatch(/;\s*Path=\/api\/auth\/refresh(;|$)/i);
    });
  });

  describe("GET /auth/status", () => {
    it("returns the AuthContext for an authenticated user", async () => {
      const app = await prepareControllerApp();
      const { userId, accessToken } = await seedAndIssue(app, "alice", "Password123");
      const res = await app.request("/auth/status", {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(res.status).toBe(200);
      const body = res.body as AuthContext;
      expect(body.userId).toBe(userId);
      expect(body.method).toBe("token");
      expect(typeof body.credentialId).toBe("string");
      expect(body.expiresAt).toBeGreaterThan(Date.now());
    });

    it("returns 401 without auth", async () => {
      const app = await prepareControllerApp();
      const res = await app.request("/auth/status", { method: "GET" });
      expect(res.status).toBe(401);
    });
  });

  describe("POST /auth/trigger", () => {
    // Smoke test: the bundled controller's `@WfTrigger` decorator + the
    // default `WfTriggerProvider` must wire correctly when `AuthController`
    // is registered. The full workflow behaviour is exercised by the
    // workflow specs (using their own test harness); here we only assert the
    // trigger endpoint exists, is `@Public()`, and rejects unknown
    // workflow ids (`allow` whitelist enforced).
    it("is reachable anonymously (no auth guard)", async () => {
      const app = await prepareControllerApp();
      // No wfid → the outlet trigger returns an error envelope, but the
      // request reaches the handler (not 401). The exact error shape is
      // owned by `@atscript/moost-wf`; we only assert "not 401, not 404".
      const res = await app.request("/auth/trigger", { method: "POST", json: {} });
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(404);
    });

    it("rejects unknown workflow ids (allow-list enforced)", async () => {
      const app = await prepareControllerApp();
      const res = await app.request("/auth/trigger", {
        method: "POST",
        json: { wfid: "not.a.real.workflow" },
      });
      // The outlet trigger throws when wfid is not in `allow`. The HTTP
      // adapter surfaces uncaught throws as 500.
      expect(res.status).toBeGreaterThanOrEqual(400);
    });
  });

  describe("workflow-trigger routes rate limit (aooth.trigger)", () => {
    // WHY: every password, TOTP and code submission of the bundled flows goes
    // through a trigger route; without a bundled limit one caller can guess
    // without bound unless the app subclasses the controller.

    it.each(["triggerWf", "changePassword", "addMfa"] as const)(
      "%s ships the one default policy: 150/5m, keyed like the other bundled route policies",
      (method) => {
        const meta = getMoostMate<TRateLimitMeta>().read(AuthController.prototype, method);
        expect(
          meta?.rateLimitPolicies?.map((p) => ({
            id: p.options?.id,
            key: p.options?.key,
            rules: p.rules.map((r) => [r.limit, r.window]),
          })),
        ).toEqual([{ id: "aooth.trigger", key: undefined, rules: [[150, 300_000]] }]);
      },
    );

    it("the three trigger routes share one budget per caller", async () => {
      const app = await prepareControllerApp({
        rateLimit: { policies: { "aooth.trigger": "2/5m" } },
      });
      // Counted before the auth guard: an anonymous call answers 401, still counted.
      expect((await app.request("/auth/change-password", trigger())).status).toBe(401);
      expect((await app.request("/auth/add-mfa", trigger())).status).toBe(401);
      const limited = await app.request("/auth/trigger", trigger());
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ params: { policy: "aooth.trigger", limit: 2 } });
    });

    it("caps one caller with the coded 429, re-tuned through policies", async () => {
      const app = await prepareControllerApp({
        rateLimit: { policies: { "aooth.trigger": "2/5m" } },
      });
      for (let i = 0; i < 2; i++) {
        const res = await app.request("/auth/trigger", trigger());
        expect(res.status).not.toBe(429);
        expect(res.response?.headers.get("ratelimit-policy")).toBe("2;w=300");
      }
      const limited = await app.request("/auth/trigger", trigger());
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({
        code: "RATE_LIMITED",
        params: { policy: "aooth.trigger", limit: 2, window: 300 },
      });
    });

    it("follows the interceptor's key", async () => {
      const app = await prepareControllerApp({
        rateLimit: {
          key: () => `client:${useRequest().headers["x-client"] as string}`,
          policies: { "aooth.trigger": "1/5m" },
        },
      });
      expect((await app.request("/auth/trigger", trigger({ "x-client": "a" }))).status).not.toBe(
        429,
      );
      expect((await app.request("/auth/trigger", trigger({ "x-client": "b" }))).status).not.toBe(
        429,
      );
      expect((await app.request("/auth/trigger", trigger({ "x-client": "a" }))).status).toBe(429);
    });

    it("a subclass that re-declares only @WfTrigger keeps the public route and the limit", async () => {
      @Inherit()
      @Controller("auth")
      class WiderAllow extends AuthController {
        @WfTrigger({ allow: [...DEFAULT_AUTH_WORKFLOWS, "app/extra"] })
        override triggerWf(): void {}
      }
      const app = await prepareControllerApp({
        controllerClass: WiderAllow,
        rateLimit: { policies: { "aooth.trigger": "1/5m" } },
      });
      const first = await app.request("/auth/trigger", trigger());
      expect(first.status).not.toBe(404);
      expect(first.status).not.toBe(401);
      expect((await app.request("/auth/trigger", trigger())).body).toMatchObject({
        params: { policy: "aooth.trigger" },
      });
    });

    // The documented "answer some requests yourself" override: no decorators,
    // a throw (or returned value) is the response, `undefined` falls through.
    it("an undecorated override keeps the route and the trigger; what it throws is the response", async () => {
      @Inherit()
      @Controller("auth")
      class TenantGate extends AuthController {
        override triggerWf(): unknown {
          if (useRequest().headers["x-tenant"] === undefined) {
            throw new HttpError(400, "Missing tenant");
          }
          return undefined;
        }
      }
      const app = await prepareFlowApp({ controllerClass: TenantGate });
      const refused = await app.start("auth/login/flow");
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ message: "Missing tenant" });
      const started = await app.start("auth/login/flow", { "x-tenant": "t-1" });
      expect(started.body.inputRequired?.payload?.id).toBe("LoginCredentialsForm");
    });

    it("policies: { 'aooth.trigger': false } switches it off", async () => {
      const app = await prepareControllerApp({
        rateLimit: { policies: { "aooth.trigger": false } },
      });
      for (let i = 0; i < 3; i++) {
        const res = await app.request("/auth/trigger", trigger());
        expect(res.status).not.toBe(429);
        expect(res.response?.headers.get("ratelimit-policy")).toBeNull();
      }
    });
  });

  // ISSUE-9 — auth + config deps split. After AUTH-MOOST-5 the controller
  // no longer touches `UserService` at all, so logout + refresh + status +
  // trigger all work with `UserService` unregistered.
  describe("UserService independence (ISSUE-9 follow-up)", () => {
    async function noUserAppWithToken(): Promise<{
      noUserApp: Awaited<ReturnType<typeof prepareControllerApp>>;
      userId: string;
      accessToken: string;
      refreshToken: string;
    }> {
      // Mint a valid token pair on a real-deps app, then re-bootstrap a
      // second app WITHOUT UserService but sharing the same in-memory token
      // store. Proves the controller doesn't require UserService. The session
      // subject is the minted `id`, not the username handle.
      const sharedStore = new CredentialStoreMemory<MyClaims>();
      const seedApp = await prepareControllerApp({
        authOptions: { store: sharedStore },
      });
      const alice = await seedApp.users.createUser("alice", "Password123");
      await seedApp.users.activateAccount(alice.id);
      const issue = await seedApp.auth.issue(alice.id);

      const noUserApp = await prepareControllerApp({
        withoutUserService: true,
        authOptions: { store: sharedStore },
      });

      return {
        noUserApp,
        userId: alice.id,
        accessToken: issue.accessToken,
        refreshToken: issue.refreshToken as string,
      };
    }

    it("/auth/logout succeeds when UserService is NOT provided", async () => {
      const { noUserApp, accessToken } = await noUserAppWithToken();
      const out = await noUserApp.request("/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}` },
        json: {},
      });
      expect(out.status).toBe(201);
      expect(await noUserApp.auth.validate(accessToken)).toBeNull();
    });

    it("/auth/refresh succeeds when UserService is NOT provided", async () => {
      const { noUserApp, userId, refreshToken } = await noUserAppWithToken();
      const res = await noUserApp.request("/auth/refresh", {
        method: "POST",
        json: { refreshToken },
      });
      expect(res.status).toBe(201);
      const body = res.body as AuthLoginResponse;
      expect(body.userId).toBe(userId);
    });
  });

  // ARBAC integration. The controller carries `@ArbacResource("auth")` at
  // class level, but `/auth/status`, `/auth/logout`, `/auth/refresh`, and
  // `/auth/trigger` are all `@Public()` — they bypass ARBAC because they are
  // self-scoped primitives (status = "tell me my principal"; logout = "kill
  // my session"; refresh = gated by the refresh token itself; trigger =
  // gated by the workflow interceptor). Authentication is still required for
  // status/logout via the auth guard's defence-in-depth null check.
  describe("ARBAC integration (status/logout/refresh are @Public())", () => {
    const ROLE_BARE: TArbacRole<object, object> = {
      id: "bare",
      rules: [{ resource: "other", action: "*" }],
    };

    async function loginAs(
      username: string,
      password: string,
      roles: string[],
    ): Promise<{
      app: Awaited<ReturnType<typeof prepareControllerApp>>;
      userId: string;
      accessToken: string;
    }> {
      // ARBAC roles are keyed by the SUBJECT = the user's `id` (what
      // getUserId() returns at request time), not the username. The
      // TestArbacUserProvider reads `userRoles` lazily BY REFERENCE, so the
      // pattern is: pass the (empty) Map into prepareControllerApp, create the
      // user to mint its id, then `.set(id, roles)` on that same Map ref before
      // issuing.
      const userRoles = new Map<string, string[]>();
      const app = await prepareControllerApp({
        arbac: {
          userRoles,
          roles: [ROLE_BARE],
        },
      });
      const user = await app.users.createUser(username, password);
      await app.users.activateAccount(user.id);
      userRoles.set(user.id, roles);
      const issue = await app.auth.issue(user.id);
      return { app, userId: user.id, accessToken: issue.accessToken };
    }

    it("/auth/trigger is reachable anonymously — @Public() bypasses BOTH guards", async () => {
      const userRoles = new Map<string, string[]>();
      const app = await prepareControllerApp({
        arbac: { userRoles, roles: [ROLE_BARE] },
      });
      const res = await app.request("/auth/trigger", { method: "POST", json: {} });
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });

    it("/auth/logout succeeds for an authenticated user with NO arbac grants", async () => {
      const { app, accessToken } = await loginAs("alice", "Password123", ["bare"]);
      const out = await app.request("/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}` },
        json: {},
      });
      expect(out.status).toBe(201);
    });

    it("/auth/status succeeds for an authenticated user with NO arbac grants", async () => {
      const { app, userId, accessToken } = await loginAs("alice", "Password123", ["bare"]);
      const res = await app.request("/auth/status", {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(res.status).toBe(200);
      expect((res.body as AuthContext).userId).toBe(userId);
    });

    it("/auth/logout returns 401 anonymously — defence-in-depth on the @Public() bypass", async () => {
      const app = await prepareControllerApp({
        arbac: { userRoles: new Map(), roles: [ROLE_BARE] },
      });
      const out = await app.request("/auth/logout", {
        method: "POST",
        json: {},
      });
      expect(out.status).toBe(401);
    });

    it("/auth/status returns 401 anonymously — defence-in-depth on the @Public() bypass", async () => {
      const app = await prepareControllerApp({
        arbac: { userRoles: new Map(), roles: [ROLE_BARE] },
      });
      const res = await app.request("/auth/status", { method: "GET" });
      expect(res.status).toBe(401);
    });
  });

  describe("GET /auth/invite/post-redemption (F45)", () => {
    async function seedInvitee(
      app: Awaited<ReturnType<typeof prepareControllerApp>>,
      pending: boolean,
    ): Promise<string> {
      // An invited row: created without a password (initial), as the invite flow does.
      const user = await app.users.createUser(`u${Math.random()}@x.test`);
      await app.users.update(user.id, { account: { pendingInvitation: pending } } as never);
      return user.id;
    }

    // WHY: once the invitee set the password, the emailed link no longer
    // continues the run — a re-click must say so instead of a bare 404.
    it("answers a pending invite whose link already set the password with the 'link used' envelope", async () => {
      const app = await prepareControllerApp();
      const used = await seedInvitee(app, true);
      await app.users.setPassword(used, "Password123");
      const res = await app.request(`/auth/invite/post-redemption?uid=${used}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        finished: true,
        message: {
          level: "warn",
          text: "This invitation link has already been used. Sign in, or ask for a new invitation.",
        },
        next: { primary: { action: { type: "redirect", target: "/login", reason: "link-used" } } },
      });
    });

    it("answers an unknown id and a pending invite identically", async () => {
      const app = await prepareControllerApp();
      const pending = await seedInvitee(app, true);
      const unknown = await app.request("/auth/invite/post-redemption?uid=no-such-user");
      const stillPending = await app.request(`/auth/invite/post-redemption?uid=${pending}`);
      expect(unknown.status).toBe(404);
      expect(stillPending.status).toBe(404);
      expect(stillPending.body).toEqual(unknown.body);
      const accepted = await seedInvitee(app, false);
      const ok = await app.request(`/auth/invite/post-redemption?uid=${accepted}`);
      expect(ok.status).toBe(200);
    });

    it("carries a default @RateLimit", () => {
      const meta = getMoostMate<TRateLimitMeta>().read(
        AuthController.prototype,
        "invitePostRedemption",
      );
      expect(meta?.rateLimitPolicies?.map((p) => p.rules.map((r) => r.limit))).toEqual([[30]]);
    });

    it("can be switched off by a subclass", async () => {
      @Inherit()
      @Controller("auth")
      class NoRedemption extends AuthController {
        protected override invitePostRedemptionEnabled(): boolean {
          return false;
        }
      }
      const app = await prepareControllerApp({ controllerClass: NoRedemption });
      const accepted = await seedInvitee(app, false);
      const res = await app.request(`/auth/invite/post-redemption?uid=${accepted}`);
      expect(res.status).toBe(404);
    });
  });
});
