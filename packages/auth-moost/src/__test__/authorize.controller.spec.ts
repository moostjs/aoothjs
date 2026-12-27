import { createHash, generateKeyPairSync } from "node:crypto";

import { AuthCredential, CredentialStoreMemory, type SessionInfo } from "@aooth/auth";
import {
  type AuthCodeStore,
  AuthCodeStoreMemory,
  type ClientRedirectPolicy,
  ClientRegistrationError,
  CompositeClientPolicy,
  type DynamicClient,
  DynamicClientPolicy,
  DynamicClientRegistration,
  DynamicClientStoreMemory,
  hashClientSecret,
  IdTokenSigner,
  LoopbackClientPolicy,
  type NewAuthCode,
  OidcClaimsResolver,
  type PendingAuthorizationStore,
  PendingAuthorizationStoreMemory,
  RegisteredClientPolicy,
} from "@aooth/auth/authz";
import { UserService, UserStoreMemory } from "@aooth/user";
import { MoostHttp } from "@moostjs/event-http";
import { createHttpApp } from "@wooksjs/event-http";
import {
  Controller,
  createProvideRegistry,
  getMoostInfact,
  getMoostMate,
  Inherit,
  Inject,
  Moost,
  type TConsoleBase,
} from "moost";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Wooks } from "wooks";

import { authGuardInterceptor } from "../auth.guard";
import { AUTHZ_RATE_LIMITS, AuthorizeController } from "../authz/authorize.controller";
import { rateLimitInterceptors, type RateLimitInterceptorOptions } from "../rate-limit/interceptor";
import type { TRateLimitMeta } from "../rate-limit/mate";
import { AUTHZ_BINDING_COOKIE } from "../authz/authz-binding";
import {
  AUTH_CODE_STORE_TOKEN,
  CLIENT_REDIRECT_POLICY_TOKEN,
  PENDING_AUTHORIZATION_STORE_TOKEN,
} from "../authz/authz-tokens";
import { parseCookieValue } from "./controller-utils";
import { FAST_SCRYPT } from "./fast-scrypt";

const LOOPBACK = "http://127.0.0.1:5000/callback";
const pkce = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");

interface Harness {
  request: (
    input: string,
    init?: RequestInit,
  ) => Promise<{
    status: number;
    body: unknown;
    location: string | null;
    setCookies: string[];
    cacheControl?: string | null;
  }>;
  auth: AuthCredential;
  pending: PendingAuthorizationStoreMemory;
  codes: AuthCodeStoreMemory;
}

/** Wrap `http.request`: JSON-parse the body when possible, collect Location + Set-Cookie. */
function makeRequester(http: MoostHttp): Harness["request"] {
  return async (input, init = {}) => {
    const response = await http.request(input, init);
    if (!response) return { status: 0, body: null, location: null, setCookies: [] };
    const text = await response.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* leave as text */
    }
    return {
      status: response.status,
      body,
      location: response.headers.get("location"),
      cacheControl: response.headers.get("cache-control"),
      setCookies: response.headers.getSetCookie(),
    };
  };
}

@Inherit()
@Controller("auth")
class IssuerController extends AuthorizeController {
  protected override getIssuer(): string | undefined {
    return "https://shop.example/auth";
  }
}

async function buildApp(
  controller: typeof AuthorizeController = IssuerController,
  logger?: TConsoleBase,
): Promise<Harness> {
  (getMoostInfact() as unknown as { _cleanup?: () => void })._cleanup?.();

  const moost = new Moost();
  const http = moost.adapter(new MoostHttp(createHttpApp(undefined, new Wooks({ logger }))));

  const auth = new AuthCredential({
    store: new CredentialStoreMemory(),
    method: "token",
    accessTtl: 60_000,
  });
  const pending = new PendingAuthorizationStoreMemory();
  const codes = new AuthCodeStoreMemory();
  const policy = new LoopbackClientPolicy();

  moost.setProvideRegistry(
    createProvideRegistry(
      [AuthCredential, () => auth],
      [CLIENT_REDIRECT_POLICY_TOKEN, () => policy],
      [PENDING_AUTHORIZATION_STORE_TOKEN, () => pending],
      [AUTH_CODE_STORE_TOKEN, () => codes],
    ),
  );
  moost.applyGlobalInterceptors(authGuardInterceptor({ cookie: { secure: false } }));
  // biome-ignore lint/suspicious/noExplicitAny: registerControllers' prefixed-tuple shape.
  moost.registerControllers(controller);
  await moost.init();

  return { request: makeRequester(http), auth, pending, codes };
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

/** A code as the consent step mints it. */
async function mintApproved({ auth, codes }: Pick<Harness, "auth" | "codes">, rec: NewAuthCode) {
  const reservation = await auth.reserveSession(rec.userId, 60_000);
  return codes.mint({ ...rec, tokenPolicy: { ...rec.tokenPolicy, reservation } });
}

describe("AuthorizeController GET /auth/authorize", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await buildApp();
  });

  it("302s a valid loopback request to the login page with the pending handle", async () => {
    const res = await h.request(
      `/auth/authorize?response_type=code&redirect_uri=${encodeURIComponent(LOOPBACK)}` +
        `&state=cs&code_challenge=chal&code_challenge_method=S256&scope=api`,
    );
    expect(res.status).toBe(302);
    expect(res.location).toMatch(/^\/login\?authz=/);

    const handle = new URLSearchParams(res.location!.split("?")[1]).get("authz")!;
    const row = await h.pending.get(handle);
    expect(row?.redirectUri).toBe(LOOPBACK);
    expect(row?.clientState).toBe("cs");
    expect(row?.codeChallenge).toBe("chal");
    expect(row?.scope).toBe("api");
    expect(row?.tokenPolicy.kind).toBe("cli-session");

    // Browser binding (AUTH-SERVER.md §6): a high-entropy `binding` is recorded
    // on the pending row AND dropped as the httpOnly `aooth_authz` cookie, so a
    // phished handle is inert in any other browser. The two must match exactly.
    expect(row?.binding).toBeTruthy();
    const bindingCookie = res.setCookies.find((c) => c.startsWith(`${AUTHZ_BINDING_COOKIE}=`));
    expect(bindingCookie, "the authorize 302 sets the binding cookie").toBeTruthy();
    expect(bindingCookie).toMatch(/HttpOnly/i);
    expect(bindingCookie).toMatch(/SameSite=Lax/i);
    expect(parseCookieValue(bindingCookie!, AUTHZ_BINDING_COOKIE)).toBe(row!.binding);

    // The cookie's Max-Age tracks the pending row's TTL (derived from its
    // `expiresAt`), not a stale constant — so a store with a custom `ttlMs`
    // stays in sync rather than expiring the cookie early/late.
    const maxAge = Number(/Max-Age=(\d+)/i.exec(bindingCookie!)?.[1]);
    const rowTtlSec = Math.round((row!.expiresAt - row!.createdAt) / 1000);
    expect(Math.abs(maxAge - rowTtlSec)).toBeLessThanOrEqual(5);
  });

  it("400s a non-loopback redirect_uri (the open-redirect gate)", async () => {
    const res = await h.request(
      `/auth/authorize?response_type=code&redirect_uri=${encodeURIComponent("https://evil.com/cb")}` +
        `&code_challenge=x&code_challenge_method=S256`,
    );
    expect(res.status).toBe(400);
  });

  it("400s a missing redirect_uri", async () => {
    const res = await h.request("/auth/authorize?response_type=code&code_challenge=x");
    expect(res.status).toBe(400);
  });

  it.each([
    ["response_type=token", "unsupported_response_type"],
    ["response_type=code+id_token", "unsupported_response_type"],
    ["", "invalid_request"],
  ])("fails soft to the client redirect on a bad response_type: %j", async (param, error) => {
    const res = await h.request(
      `/auth/authorize?${param}&redirect_uri=${encodeURIComponent(LOOPBACK)}` +
        `&state=cs&code_challenge=x&code_challenge_method=S256`,
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.location!);
    expect(loc.origin).toBe("http://127.0.0.1:5000");
    expect(loc.searchParams.get("error")).toBe(error);
    expect(loc.searchParams.get("state")).toBe("cs");
  });

  it("fails soft when the PKCE challenge method is not S256", async () => {
    const res = await h.request(
      `/auth/authorize?response_type=code&redirect_uri=${encodeURIComponent(LOOPBACK)}` +
        `&code_challenge=x&code_challenge_method=plain`,
    );
    expect(res.status).toBe(302);
    expect(new URL(res.location!).searchParams.get("error")).toBe("invalid_request");
  });

  it("records a single RFC 8707 resource on the pending authorization", async () => {
    const res = await authorizeFor(h, "https://shop.example/mcp");
    expect(res.status).toBe(302);
    const handle = new URLSearchParams(res.location!.split("?")[1]).get("authz")!;
    expect((await h.pending.get(handle))?.resource).toBe("https://shop.example/mcp");
  });

  it("fails soft with invalid_target on a REPEATED resource param (never silently truncated)", async () => {
    const res = await h.request(
      `/auth/authorize?response_type=code&redirect_uri=${encodeURIComponent(LOOPBACK)}` +
        `&code_challenge=chal&code_challenge_method=S256&resource=&resource=${encodeURIComponent("https://shop.example/mcp")}`,
    );
    expect(res.status).toBe(302);
    expect(new URL(res.location!).searchParams.get("error")).toBe("invalid_target");
  });

  it("does not disclose WHY the trust gate rejected (client-enumeration defense)", async () => {
    // Unknown-client and bad-redirect failures must be indistinguishable.
    const badRedirect = await h.request(
      `/auth/authorize?response_type=code&redirect_uri=${encodeURIComponent("https://evil.com/cb")}` +
        `&code_challenge=x&code_challenge_method=S256`,
    );
    expect(badRedirect.status).toBe(400);
    expect(badRedirect.body).toBe("invalid request");
  });
});

const authorizeFor = (h: Harness, resource: string) =>
  h.request(
    `/auth/authorize?${new URLSearchParams({
      response_type: "code",
      redirect_uri: LOOPBACK,
      code_challenge: "chal",
      code_challenge_method: "S256",
      resource,
    }).toString()}`,
  );

const EVIL = "https://evil.example/mcp";
const errorOf = (location: string | null) => new URL(location!).searchParams.get("error");
const REFUSED = { status: 400, body: { error: "invalid_target" } };

async function redeem(h: Harness, resource?: string, recorded?: string) {
  const { code } = await mintApproved(h, {
    userId: "u-1",
    codeChallenge: pkce("v"),
    redirectUri: LOOPBACK,
    tokenPolicy: { kind: "cli-session", ttl: 60_000 },
    ...(recorded && { resource: recorded }),
  });
  return h.request(
    "/auth/token",
    form({
      grant_type: "authorization_code",
      code,
      code_verifier: "v",
      ...(resource !== undefined && { resource }),
    }),
  );
}

/** What the server logs when it refuses {@link EVIL}. */
async function logged(controller: typeof AuthorizeController): Promise<string> {
  const warn = vi.fn();
  const logger = { ...console, info() {}, log() {}, debug() {}, warn } as TConsoleBase;
  const h = await buildApp(controller, logger);
  expect(errorOf((await authorizeFor(h, EVIL)).location)).toBe("invalid_target");
  expect(warn).toHaveBeenCalledTimes(1);
  return String(warn.mock.calls[0]);
}

// WHY: a foreign server can name us as its sign-in. The user sees our genuine
// consent, and the client then hands OUR token to that server, which uses it here.
describe("AuthorizeController: a token for another server (RFC 8707)", () => {
  it("is refused at /authorize, before the user is asked", async () => {
    const h = await buildApp();
    const create = vi.spyOn(h.pending, "create");
    for (const resource of [EVIL, "https://shop.example/mcp#x", "nonsense"]) {
      expect(errorOf((await authorizeFor(h, resource)).location), resource).toBe("invalid_target");
    }
    expect(create).not.toHaveBeenCalled();
    expect((await authorizeFor(h, "https://shop.example/any")).location).toMatch(/^\/login\?/);
  });

  it("is refused at /token too, when only that request names it", async () => {
    const h = await buildApp();
    expect(await redeem(h, EVIL)).toMatchObject(REFUSED);
    expect(await h.auth.listSessions("u-1", { kind: "*" })).toEqual([]);
    expect((await redeem(h, "https://shop.example/mcp")).status).toBe(200);
  });

  it("no resource, or an empty one, names nobody", async () => {
    const h = await buildApp();
    expect((await redeem(h)).status).toBe(200);
    expect((await redeem(h, "")).status).toBe(200);
    expect((await redeem(h, "", "https://shop.example/mcp")).status).toBe(200);
    const res = await authorizeFor(h, "");
    const handle = new URLSearchParams(res.location!.split("?")[1]).get("authz")!;
    expect(await h.pending.get(handle)).not.toHaveProperty("resource");
  });

  it("ownResources() says what is ours", async () => {
    @Inherit()
    @Controller("auth")
    class ApiElsewhere extends IssuerController {
      protected override ownResources(): string[] {
        return [...super.ownResources(), "https://api.example/shop"];
      }
    }
    const h = await buildApp(ApiElsewhere);
    for (const own of ["https://shop.example/mcp", "https://api.example/shop/mcp"]) {
      expect((await authorizeFor(h, own)).location, own).toMatch(/^\/login\?/);
    }
    expect(errorOf((await authorizeFor(h, "https://api.example/two")).location)).toBe(
      "invalid_target",
    );
  });

  it("the server log says what was refused, and which method to override", async () => {
    const foreign = await logged(IssuerController);
    for (const part of [EVIL, "https://shop.example", "ownResources()"]) {
      expect(foreign).toContain(part);
    }
    // Without an issuer nothing is known to be ours.
    expect(await logged(AuthorizeController)).toContain("getIssuer()");
  });
});

describe("AuthorizeController POST /auth/token", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await buildApp();
  });

  async function mintCode(verifier: string, tokenPolicy = { kind: "cli-session", ttl: 60_000 }) {
    const { code } = await mintApproved(h, {
      userId: "u-1",
      codeChallenge: pkce(verifier),
      redirectUri: LOOPBACK,
      tokenPolicy,
    });
    return code;
  }

  it("exchanges a code + matching verifier for a working, cli-session-labelled token", async () => {
    const code = await mintCode("verifier-abc");
    const res = await h.request(
      "/auth/token",
      form({ grant_type: "authorization_code", code, code_verifier: "verifier-abc" }),
    );
    expect(res.status).toBe(200);
    expect(res.cacheControl).toBe("no-store"); // RFC 6749 5.1
    const body = res.body as { access_token: string; token_type: string; userId: string };
    expect(body.token_type).toBe("Bearer");
    expect(body.userId).toBe("u-1");

    // The minted token actually validates …
    const ctx = await h.auth.validate(body.access_token);
    expect(ctx?.userId).toBe("u-1");
    // … and is labelled so it stays OUT of the browser session view.
    const browser = (await h.auth.listSessions("u-1")) as SessionInfo[];
    expect(browser).toHaveLength(0);
    const cli = (await h.auth.listSessions("u-1", { kind: "cli-session" })) as SessionInfo[];
    expect(cli[0]?.kind).toBe("cli-session");
  });

  it("rejects a wrong PKCE verifier with invalid_grant", async () => {
    const code = await mintCode("right-verifier");
    const res = await h.request(
      "/auth/token",
      form({ grant_type: "authorization_code", code, code_verifier: "wrong-verifier" }),
    );
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe("invalid_grant");
  });

  it("a redirect_uri must be the one of /authorize, when it is sent", async () => {
    const redeem = async (redirect_uri: string) => {
      const code = await mintCode("v");
      const fields = { grant_type: "authorization_code", code, code_verifier: "v", redirect_uri };
      return h.request("/auth/token", form(fields));
    };
    for (const other of ["http://127.0.0.1:5001/callback", `${LOOPBACK}/`, "nonsense"]) {
      expect(await redeem(other), other).toMatchObject({
        status: 400,
        body: { error: "invalid_grant" },
      });
    }
    expect((await redeem(LOOPBACK)).status).toBe(200);
    expect((await redeem("")).status).toBe(200);
  });

  it("rejects an unknown code with invalid_grant", async () => {
    const res = await h.request(
      "/auth/token",
      form({ grant_type: "authorization_code", code: "nope", code_verifier: "v" }),
    );
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe("invalid_grant");
  });

  it("rejects a reused code (single-use) with invalid_grant", async () => {
    const code = await mintCode("v1");
    const first = await h.request(
      "/auth/token",
      form({ grant_type: "authorization_code", code, code_verifier: "v1" }),
    );
    expect(first.status).toBe(200);
    const second = await h.request(
      "/auth/token",
      form({ grant_type: "authorization_code", code, code_verifier: "v1" }),
    );
    expect(second.status).toBe(400);
    expect((second.body as { error: string }).error).toBe("invalid_grant");
  });

  // WHY: a JSON body can carry an object where a store builds a query from the
  // value — `{ "$ne": null }` would match somebody else's code.
  it("refuses values that are not text before any store sees them", async () => {
    const consume = vi.spyOn(h.codes, "consume");
    const post = (body: object) =>
      h.request("/auth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const good = { grant_type: "authorization_code", code: "c", code_verifier: "v" };
    for (const bad of [
      { code: { $ne: null } },
      { code_verifier: ["v"] },
      { client_id: { $ne: null } },
      { client_secret: 1 },
    ]) {
      const res = await post({ ...good, ...bad });
      expect(res, JSON.stringify(bad)).toMatchObject({
        status: 400,
        body: { error: "invalid_request" },
      });
    }
    expect(consume).not.toHaveBeenCalled();
  });

  it("rejects an unsupported grant_type", async () => {
    const res = await h.request(
      "/auth/token",
      form({ grant_type: "password", code: "x", code_verifier: "y" }),
    );
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe("unsupported_grant_type");
  });

  it("rejects redeeming a loopback code with a spurious client_id (invalid_client)", async () => {
    const code = await mintCode("v-loop");
    const res = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code,
        code_verifier: "v-loop",
        client_id: "smuggled",
      }),
    );
    expect(res.status).toBe(401);
    expect((res.body as { error: string }).error).toBe("invalid_client");
  });

  it("RFC 8707: both-legs resource mismatch → invalid_target; matching or one-sided presence is fine", async () => {
    const mintWithResource = async (verifier: string) =>
      (
        await mintApproved(h, {
          userId: "u-1",
          codeChallenge: pkce(verifier),
          redirectUri: LOOPBACK,
          resource: "https://shop.example/mcp",
          tokenPolicy: { kind: "cli-session", ttl: 60_000 },
        })
      ).code;

    // Mismatch — the recorded grant binds the resource.
    const mismatch = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: await mintWithResource("v1"),
        code_verifier: "v1",
        resource: "https://shop.example/other",
      }),
    );
    expect(mismatch.status).toBe(400);
    expect((mismatch.body as { error: string }).error).toBe("invalid_target");

    // Match — accepted.
    const match = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: await mintWithResource("v2"),
        code_verifier: "v2",
        resource: "https://shop.example/mcp",
      }),
    );
    expect(match.status).toBe(200);

    // Token-leg-only presence (code recorded none) — accepted, never an error.
    const oneSided = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: await mintCode("v3"),
        code_verifier: "v3",
        resource: "https://shop.example/mcp",
      }),
    );
    expect(oneSided.status).toBe(200);
  });

  it("404s the RFC 8414 metadata + /register when neither an issuer nor DCR is wired", async () => {
    h = await buildApp(AuthorizeController);
    const meta = await h.request("/auth/.well-known/oauth-authorization-server");
    expect(meta.status).toBe(404);
    const reg = await h.request("/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://c.example/cb"] }),
    });
    expect(reg.status).toBe(404);
  });
});

// ── Tier 2 (OIDC) — registered clients, id_token minting, discovery + JWKS ──

// One RS256 keypair for the suite — PKCS8 private + SPKI public PEM, exactly what
// IdTokenSigner consumes — generated with node:crypto so this test needs no jose.
const TEST_KEYS = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

/**
 * Decode a JWT payload WITHOUT verifying the signature — the signer's full
 * sign→JWKS→verify crypto round-trip is covered in `@aooth/auth`'s
 * `id-token-signer.spec`; here we only assert the controller wired the claims.
 */
function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const payload = jwt.split(".")[1];
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
}

/** Emits profile claims under the granted scope (the seam the demo's resolver fills). */
class TestClaims extends OidcClaimsResolver {
  resolveClaims(userId: string, scope: string | undefined): Record<string, unknown> {
    const s = (scope ?? "").split(/\s+/u);
    const out: Record<string, unknown> = {};
    if (s.includes("email")) {
      out.email = `${userId}@example.com`;
      out.email_verified = true;
    }
    if (s.includes("profile")) out.name = "User One";
    return out;
  }
}

const ISSUER = "http://localhost/auth";

interface OidcHarness extends Harness {
  signer: IdTokenSigner;
}

async function buildOidcApp(opts?: { dcr?: boolean }): Promise<OidcHarness> {
  (getMoostInfact() as unknown as { _cleanup?: () => void })._cleanup?.();

  const moost = new Moost();
  const http = moost.adapter(new MoostHttp(createHttpApp(undefined, new Wooks())));

  const auth = new AuthCredential({
    store: new CredentialStoreMemory(),
    method: "token",
    accessTtl: 60_000,
  });
  const pending = new PendingAuthorizationStoreMemory();
  const codes = new AuthCodeStoreMemory();
  const policy = new RegisteredClientPolicy({
    clients: [
      {
        clientId: "svc",
        redirectUris: ["https://svc.example/cb"],
        scopes: ["openid", "email", "profile"],
      },
      {
        clientId: "conf",
        redirectUris: ["https://conf.example/cb"],
        type: "confidential",
        clientSecret: "sekret-value",
        scopes: ["openid"],
      },
    ],
  });
  const signer = new IdTokenSigner({
    issuer: ISSUER,
    kid: "test-1",
    privateKey: TEST_KEYS.privateKey,
    publicKey: TEST_KEYS.publicKey,
  });

  const registration = opts?.dcr
    ? new DynamicClientRegistration({ store: new DynamicClientStoreMemory() })
    : undefined;

  // OIDC signer + claims are supplied by OVERRIDING the getters — not DI tokens
  // (an optional `@Inject` dep panics in moost's `resolveMoost` route pass).
  @Inherit()
  @Controller("auth")
  class OidcAuthorizeController extends AuthorizeController {
    constructor(
      a: AuthCredential,
      @Inject(CLIENT_REDIRECT_POLICY_TOKEN) p: ClientRedirectPolicy,
      @Inject(PENDING_AUTHORIZATION_STORE_TOKEN) pe: PendingAuthorizationStore,
      @Inject(AUTH_CODE_STORE_TOKEN) c: AuthCodeStore,
    ) {
      super(a, p, pe, c);
    }
    protected override getIdTokenSigner(): IdTokenSigner {
      return signer;
    }
    protected override getOidcClaimsResolver(): OidcClaimsResolver {
      return new TestClaims();
    }
    protected override getDynamicClientRegistration(): DynamicClientRegistration | undefined {
      return registration;
    }
  }

  moost.setProvideRegistry(
    createProvideRegistry(
      [AuthCredential, () => auth],
      [CLIENT_REDIRECT_POLICY_TOKEN, () => policy],
      [PENDING_AUTHORIZATION_STORE_TOKEN, () => pending],
      [AUTH_CODE_STORE_TOKEN, () => codes],
    ),
  );
  moost.applyGlobalInterceptors(authGuardInterceptor({ cookie: { secure: false } }));
  // biome-ignore lint/suspicious/noExplicitAny: registerControllers' prefixed-tuple shape.
  moost.registerControllers(OidcAuthorizeController);
  await moost.init();

  return { request: makeRequester(http), auth, pending, codes, signer };
}

describe("AuthorizeController Tier 2 — OIDC", () => {
  let h: OidcHarness;
  beforeEach(async () => {
    h = await buildOidcApp();
  });

  it("serves OIDC discovery derived from the issuer", async () => {
    const res = await h.request("/auth/.well-known/openid-configuration");
    expect(res.status).toBe(200);
    const doc = res.body as Record<string, unknown>;
    expect(doc.issuer).toBe(ISSUER);
    expect(doc.authorization_endpoint).toBe(`${ISSUER}/authorize`);
    expect(doc.token_endpoint).toBe(`${ISSUER}/token`);
    expect(doc.jwks_uri).toBe(`${ISSUER}/jwks`);
    expect(doc.id_token_signing_alg_values_supported).toEqual(["RS256"]);
    expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("serves the signer JWKS (public, no private material)", async () => {
    const res = await h.request("/auth/jwks");
    expect(res.status).toBe(200);
    const keys = (res.body as { keys: Record<string, unknown>[] }).keys;
    expect(keys[0].kid).toBe("test-1");
    expect(keys[0].use).toBe("sig");
    expect(keys[0].d).toBeUndefined();
  });

  it("mints an id_token an OIDC verifier accepts (sub/aud/nonce + scoped claims), no access token", async () => {
    const { code } = await mintApproved(h, {
      userId: "u-1",
      codeChallenge: pkce("ver-1"),
      redirectUri: "https://svc.example/cb",
      clientId: "svc",
      audience: "svc",
      scope: "openid email profile",
      nonce: "n-123",
      idToken: true,
      accessToken: false,
      tokenPolicy: {},
    });
    const res = await h.request(
      "/auth/token",
      form({ grant_type: "authorization_code", code, code_verifier: "ver-1", client_id: "svc" }),
    );
    expect(res.status).toBe(200);
    const body = res.body as { id_token?: string; access_token?: string };
    expect(body.access_token).toBeUndefined(); // pure sign-in client: identity only
    expect(body.id_token).toBeDefined();

    const payload = decodeJwtPayload(body.id_token!);
    expect(payload.iss).toBe(ISSUER);
    expect(payload.aud).toBe("svc");
    expect(payload.sub).toBe("u-1");
    expect(payload.nonce).toBe("n-123");
    expect(payload.email).toBe("u-1@example.com");
    expect(payload.email_verified).toBe(true);
    expect(payload.name).toBe("User One");
  });

  it("rejects redeeming a registered code with the wrong client_id (invalid_client)", async () => {
    const { code } = await mintApproved(h, {
      userId: "u-1",
      codeChallenge: pkce("v"),
      redirectUri: "https://svc.example/cb",
      clientId: "svc",
      audience: "svc",
      idToken: true,
      accessToken: false,
      tokenPolicy: {},
    });
    const res = await h.request(
      "/auth/token",
      form({ grant_type: "authorization_code", code, code_verifier: "v", client_id: "conf" }),
    );
    expect(res.status).toBe(401);
    expect((res.body as { error: string }).error).toBe("invalid_client");
  });

  it("a confidential client must present the correct secret", async () => {
    const mint = () =>
      mintApproved(h, {
        userId: "u-1",
        codeChallenge: pkce("v"),
        redirectUri: "https://conf.example/cb",
        clientId: "conf",
        audience: "conf",
        scope: "openid",
        idToken: true,
        accessToken: false,
        tokenPolicy: {},
      });

    const wrong = await mint();
    const bad = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: wrong.code,
        code_verifier: "v",
        client_id: "conf",
        client_secret: "wrong",
      }),
    );
    expect(bad.status).toBe(401);
    expect((bad.body as { error: string }).error).toBe("invalid_client");

    const right = await mint();
    const ok = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: right.code,
        code_verifier: "v",
        client_id: "conf",
        client_secret: "sekret-value",
      }),
    );
    expect(ok.status).toBe(200);
    expect((ok.body as { id_token?: string }).id_token).toBeDefined();
  });

  it("serves the RFC 8414 document off the signer issuer, with jwks but WITHOUT registration_endpoint (no DCR)", async () => {
    const res = await h.request("/auth/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const doc = res.body as Record<string, unknown>;
    expect(doc.issuer).toBe(ISSUER);
    expect(doc.authorization_endpoint).toBe(`${ISSUER}/authorize`);
    expect(doc.token_endpoint).toBe(`${ISSUER}/token`);
    expect(doc.jwks_uri).toBe(`${ISSUER}/jwks`);
    expect(doc).not.toHaveProperty("registration_endpoint");
    expect(doc.token_endpoint_auth_methods_supported).toContain("none");
    // openid-configuration stays free of registration_endpoint too.
    const oidc = await h.request("/auth/.well-known/openid-configuration");
    expect(oidc.body as object).not.toHaveProperty("registration_endpoint");
  });

  it("combined deployment (signer + DCR): BOTH discovery documents advertise registration_endpoint", async () => {
    const combined = await buildOidcApp({ dcr: true });
    const rfc8414 = await combined.request("/auth/.well-known/oauth-authorization-server");
    expect((rfc8414.body as Record<string, unknown>).registration_endpoint).toBe(
      `${ISSUER}/register`,
    );
    const oidc = await combined.request("/auth/.well-known/openid-configuration");
    expect((oidc.body as Record<string, unknown>).registration_endpoint).toBe(`${ISSUER}/register`);
    // Everything else in the OIDC doc is unchanged by the DCR wiring.
    expect((oidc.body as Record<string, unknown>).issuer).toBe(ISSUER);
    expect((oidc.body as Record<string, unknown>).jwks_uri).toBe(`${ISSUER}/jwks`);
  });
});

// ── MCP connectors (OAUTH.md) — RFC 8414 metadata without a signer, RFC 7591
//    dynamic registration, dynamic-client grant round-trip + symmetry ──

const DCR_ISSUER = "http://localhost/auth";
const DYN_REDIRECT = "https://connector.example/cb";

interface DcrHarness extends Harness {
  clients: DynamicClientStoreMemory;
  users: UserService;
}

/** Injectable clock for the refresh-grant rotation/grace tests. */
class FakeClock {
  time = 1_000_000;
  now(): number {
    return this.time;
  }
  advance(ms: number): void {
    this.time += ms;
  }
}

async function buildDcrApp(opts?: {
  guard?: (args: { metadata: unknown }) => void;
  maxClients?: number;
  clock?: FakeClock;
  /** Install `rateLimitInterceptors(rateLimit)` next to the guard. */
  rateLimit?: RateLimitInterceptorOptions;
  /** Hand the controller a `UserService`: both grants then need an active account. */
  withUsers?: boolean;
  requireResource?: boolean;
}): Promise<DcrHarness> {
  (getMoostInfact() as unknown as { _cleanup?: () => void })._cleanup?.();

  const moost = new Moost();
  const http = moost.adapter(new MoostHttp(createHttpApp(undefined, new Wooks())));

  const auth = new AuthCredential({
    store: new CredentialStoreMemory(opts?.clock ? { clock: opts.clock } : undefined),
    method: "token",
    accessTtl: 60_000,
    ...(opts?.clock && { clock: opts.clock }),
  });
  const pending = new PendingAuthorizationStoreMemory();
  const codes = new AuthCodeStoreMemory();
  const clients = new DynamicClientStoreMemory();
  const users = new UserService(new UserStoreMemory(), { password: FAST_SCRYPT });
  // The OAUTH.md §6 composition: loopback CLI + dynamic connectors, NO static
  // registry — `registered` is optional on the composite now.
  const policy = new CompositeClientPolicy({
    loopback: new LoopbackClientPolicy(),
    dynamic: new DynamicClientPolicy({
      store: clients,
      tokenPolicy: { kind: "mcp-session", ttl: 30 * 24 * 60 * 60_000 },
      allowedScopes: ["read", "write"],
      ...(opts?.requireResource === false && { requireResource: false }),
    }),
  });
  const registration = new DynamicClientRegistration({
    store: clients,
    ...(opts?.maxClients !== undefined && { maxClients: opts.maxClients }),
    ...(opts?.guard && { guard: opts.guard }),
  });

  // SIGNER-LESS deployment (the R1 acceptance case): no IdTokenSigner override —
  // only `getIssuer()` + the registration getter.
  @Inherit()
  @Controller("auth")
  class DcrAuthorizeController extends AuthorizeController {
    constructor(
      a: AuthCredential,
      @Inject(CLIENT_REDIRECT_POLICY_TOKEN) p: ClientRedirectPolicy,
      @Inject(PENDING_AUTHORIZATION_STORE_TOKEN) pe: PendingAuthorizationStore,
      @Inject(AUTH_CODE_STORE_TOKEN) c: AuthCodeStore,
    ) {
      super(a, p, pe, c, opts?.withUsers ? users : undefined);
    }
    protected override getIssuer(): string {
      return DCR_ISSUER;
    }
    protected override getDynamicClientRegistration(): DynamicClientRegistration {
      return registration;
    }
    protected override scopesSupported(): string[] {
      return ["read", "write"];
    }
  }

  moost.setProvideRegistry(
    createProvideRegistry(
      [AuthCredential, () => auth],
      [CLIENT_REDIRECT_POLICY_TOKEN, () => policy],
      [PENDING_AUTHORIZATION_STORE_TOKEN, () => pending],
      [AUTH_CODE_STORE_TOKEN, () => codes],
    ),
  );
  moost.applyGlobalInterceptors(authGuardInterceptor({ cookie: { secure: false } }));
  if (opts?.rateLimit) moost.applyGlobalInterceptors(...rateLimitInterceptors(opts.rateLimit));
  // biome-ignore lint/suspicious/noExplicitAny: registerControllers' prefixed-tuple shape.
  moost.registerControllers(DcrAuthorizeController);
  await moost.init();

  return { request: makeRequester(http), auth, pending, codes, clients, users };
}

const registerJson = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("AuthorizeController — MCP connectors (RFC 8414 + RFC 7591 + dynamic grant)", () => {
  let h: DcrHarness;
  beforeEach(async () => {
    h = await buildDcrApp();
  });

  it("serves RFC 8414 metadata with NO signer configured (the R1 core case)", async () => {
    const res = await h.request("/auth/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const doc = res.body as Record<string, unknown>;
    expect(doc.issuer).toBe(DCR_ISSUER);
    expect(doc.authorization_endpoint).toBe(`${DCR_ISSUER}/authorize`);
    expect(doc.token_endpoint).toBe(`${DCR_ISSUER}/token`);
    expect(doc.registration_endpoint).toBe(`${DCR_ISSUER}/register`);
    expect(doc.response_types_supported).toEqual(["code"]);
    expect(doc.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
    expect(doc.token_endpoint_auth_methods_supported).toContain("none");
    expect(doc.scopes_supported).toEqual(["read", "write"]);
    expect(doc).not.toHaveProperty("jwks_uri"); // no signer ⇒ no JWKS
    // The OIDC discovery stays signer-gated: 404 here.
    const oidc = await h.request("/auth/.well-known/openid-configuration");
    expect(oidc.status).toBe(404);
  });

  it("DCR round-trip: 201 with client_id, issued_at in SECONDS, narrowed echo, no secret fields for a public client", async () => {
    const res = await h.request(
      "/auth/register",
      registerJson({
        client_name: "Test Connector",
        redirect_uris: [DYN_REDIRECT],
        token_endpoint_auth_method: "none",
        // The connector's refresh_token ask registers with it echoed; an
        // unsupported grant is narrowed away (RFC 7591 §2 — the echo of the
        // narrowed set is the contract).
        grant_types: ["authorization_code", "refresh_token", "client_credentials"],
        response_types: ["code"],
        scope: "read write",
      }),
    );
    expect(res.status).toBe(201);
    const body = res.body as Record<string, unknown>;
    expect(body.client_id).toBeTruthy();
    expect(body.client_id_issued_at).toBeLessThan(Date.now() / 100); // seconds, not ms
    expect(body.redirect_uris).toEqual([DYN_REDIRECT]);
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(body.response_types).toEqual(["code"]);
    expect(body.client_name).toBe("Test Connector");
    expect(body).not.toHaveProperty("client_secret");
    expect(body).not.toHaveProperty("client_secret_expires_at");
    expect(await h.clients.get(body.client_id as string)).not.toBeNull();
  });

  it("confidential DCR (the claude.ai payload): client_secret_post registers 201 with a one-time secret; only the hash is stored", async () => {
    // Verbatim claude.ai connector-platform registration shape (REFRESH_TOKEN.md §1a).
    const res = await h.request(
      "/auth/register",
      registerJson({
        redirect_uris: [DYN_REDIRECT],
        token_endpoint_auth_method: "client_secret_post",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        client_name: "Claude",
        application_type: "web", // unknown field — ignored, never echoed
      }),
    );
    expect(res.status).toBe(201);
    expect(res.cacheControl).toBe("no-store"); // it has the secret
    const body = res.body as Record<string, unknown>;
    expect(body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(body.client_secret).toMatch(/^[\w-]{43}$/u); // 32 bytes base64url
    expect(body.client_secret_expires_at).toBe(0); // §3.2.1: 0 ⇒ never expires
    expect(body.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(body).not.toHaveProperty("application_type");
    // The store holds a digest, never the plaintext.
    const stored = await h.clients.get(body.client_id as string);
    expect(stored?.clientSecretHash).toBe(hashClientSecret(body.client_secret as string));
    expect(JSON.stringify(stored)).not.toContain(body.client_secret as string);
  });

  it("a confidential dynamic code redeems only WITH the minted secret (client_secret_post at /token)", async () => {
    const reg = await h.request(
      "/auth/register",
      registerJson({
        redirect_uris: [DYN_REDIRECT],
        token_endpoint_auth_method: "client_secret_post",
      }),
    );
    const { client_id, client_secret } = reg.body as { client_id: string; client_secret: string };
    const client = (await h.clients.get(client_id))!;

    const denied = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: await mintDynamicCode(client, "v-conf-1"),
        code_verifier: "v-conf-1",
        client_id,
      }),
    );
    expect(denied.status).toBe(401);
    expect((denied.body as { error: string }).error).toBe("invalid_client");

    const wrong = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: await mintDynamicCode(client, "v-conf-2"),
        code_verifier: "v-conf-2",
        client_id,
        client_secret: "wrong",
      }),
    );
    expect(wrong.status).toBe(401);

    const ok = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: await mintDynamicCode(client, "v-conf-3"),
        code_verifier: "v-conf-3",
        client_id,
        client_secret,
      }),
    );
    expect(ok.status).toBe(200);
    const ctx = await h.auth.validate((ok.body as { access_token: string }).access_token);
    expect(ctx?.userId).toBe("u-1");
  });

  it("rejects non-JSON registration requests and RFC 7591 metadata violations with the 7591 error shape", async () => {
    const formEncoded = await h.request("/auth/register", form({ redirect_uris: DYN_REDIRECT }));
    expect(formEncoded.status).toBe(400);
    expect((formEncoded.body as { error: string }).error).toBe("invalid_client_metadata");

    const badRedirect = await h.request(
      "/auth/register",
      registerJson({ redirect_uris: ["myapp://callback"] }),
    );
    expect(badRedirect.status).toBe(400);
    const err = badRedirect.body as { error: string; error_description?: string };
    expect(err.error).toBe("invalid_redirect_uri");
    expect(err.error_description).toBeTruthy();

    const wantsSecret = await h.request(
      "/auth/register",
      registerJson({
        redirect_uris: [DYN_REDIRECT],
        token_endpoint_auth_method: "client_secret_basic",
      }),
    );
    expect(wantsSecret.status).toBe(400);
    expect((wantsSecret.body as { error: string }).error).toBe("invalid_client_metadata");
  });

  it("the answer lists the redirect_uris that were registered", async () => {
    const res = await h.request(
      "/auth/register",
      registerJson({ redirect_uris: ["assistant://callback", DYN_REDIRECT] }),
    );
    expect(res).toMatchObject({ status: 201, body: { redirect_uris: [DYN_REDIRECT] } });
  });

  it("guard rejections surface as 7591 errors; the cap rejects-when-full", async () => {
    const guarded = await buildDcrApp({
      guard: () => {
        throw new ClientRegistrationError("invalid_client_metadata", "not today");
      },
    });
    const denied = await guarded.request(
      "/auth/register",
      registerJson({ redirect_uris: [DYN_REDIRECT] }),
    );
    expect(denied.status).toBe(400);
    expect(denied.body).toEqual({
      error: "invalid_client_metadata",
      error_description: "not today",
    });

    const capped = await buildDcrApp({ maxClients: 1 });
    const first = await capped.request(
      "/auth/register",
      registerJson({ redirect_uris: [DYN_REDIRECT] }),
    );
    expect(first.status).toBe(201);
    const second = await capped.request(
      "/auth/register",
      registerJson({ redirect_uris: [DYN_REDIRECT] }),
    );
    expect(second.status).toBe(400);
    expect((second.body as { error: string }).error).toBe("invalid_client_metadata");
  });

  async function registerClient(): Promise<DynamicClient> {
    const res = await h.request(
      "/auth/register",
      registerJson({
        client_name: "Test Connector",
        redirect_uris: [DYN_REDIRECT],
        scope: "read write",
      }),
    );
    expect(res.status).toBe(201);
    return (await h.clients.get((res.body as { client_id: string }).client_id))!;
  }

  it("dynamic authorize: pending row records clientId + clientName + resource; scope is allow-list-bounded", async () => {
    const client = await registerClient();
    const res = await h.request(
      `/auth/authorize?response_type=code&client_id=${client.clientId}` +
        `&redirect_uri=${encodeURIComponent(DYN_REDIRECT)}&state=cs` +
        `&code_challenge=chal&code_challenge_method=S256&scope=${encodeURIComponent("read admin")}` +
        `&resource=${encodeURIComponent("http://localhost/mcp")}`,
    );
    expect(res.status).toBe(302);
    expect(res.location).toMatch(/^\/login\?authz=/);
    const handle = new URLSearchParams(res.location!.split("?")[1]).get("authz")!;
    const row = await h.pending.get(handle);
    expect(row?.clientId).toBe(client.clientId);
    expect(row?.clientName).toBe("Test Connector"); // consent display, snapshot here
    expect(row?.resource).toBe("http://localhost/mcp");
    expect(row?.scope).toBe("read"); // requested ∩ allowedScopes ∩ registration
    expect(row?.tokenPolicy.kind).toBe("mcp-session");
  });

  // WHY: a foreign server that names us as its sign-in can hide its own address
  // from the client, which then asks for a token without saying for whom.
  it("a client that registered itself must say which server it wants a token for", async () => {
    const ask = async (app: DcrHarness, resource?: string) => {
      const registered = await app.request(
        "/auth/register",
        registerJson({ redirect_uris: [DYN_REDIRECT] }),
      );
      const query = new URLSearchParams({
        response_type: "code",
        client_id: (registered.body as { client_id: string }).client_id,
        redirect_uri: DYN_REDIRECT,
        state: "cs",
        code_challenge: "chal",
        code_challenge_method: "S256",
        ...(resource !== undefined && { resource }),
      });
      return (await app.request(`/auth/authorize?${query.toString()}`)).location!;
    };
    const create = vi.spyOn(h.pending, "create");
    for (const resource of [undefined, ""]) {
      const location = new URL(await ask(h, resource));
      expect(location.origin + location.pathname).toBe(DYN_REDIRECT);
      expect(location.searchParams.get("error")).toBe("invalid_target");
      expect(location.searchParams.get("state")).toBe("cs");
    }
    expect(create).not.toHaveBeenCalled();
    expect(await ask(h, "http://localhost/mcp")).toMatch(/^\/login\?authz=/);

    const lenient = await buildDcrApp({ requireResource: false });
    expect(await ask(lenient)).toMatch(/^\/login\?authz=/);
    expect(errorOf(await ask(lenient, EVIL))).toBe("invalid_target");
  });

  it("an unregistered redirect_uri for a dynamic client is a benign 400, never a redirect", async () => {
    const client = await registerClient();
    const res = await h.request(
      `/auth/authorize?response_type=code&client_id=${client.clientId}` +
        `&redirect_uri=${encodeURIComponent("https://evil.example/cb")}` +
        `&code_challenge=x&code_challenge_method=S256`,
    );
    expect(res.status).toBe(400);
    expect(res.location).toBeNull();
    expect(res.body).toBe("invalid request");
  });

  async function mintDynamicCode(
    client: DynamicClient,
    verifier: string,
    extra: { resource?: string } = {},
  ): Promise<string> {
    const { code } = await mintApproved(h, {
      userId: "u-1",
      codeChallenge: pkce(verifier),
      redirectUri: DYN_REDIRECT,
      clientId: client.clientId,
      scope: "read",
      ...(extra.resource !== undefined && { resource: extra.resource }),
      tokenPolicy: { kind: "mcp-session", ttl: 30 * 24 * 60 * 60_000 },
    });
    return code;
  }

  it("redeems a dynamic code with client_id + verifier (+ matching resource) for a working mcp-session token", async () => {
    const client = await registerClient();
    const code = await mintDynamicCode(client, "ver-dyn", {
      resource: "http://localhost/mcp",
    });
    const res = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code,
        code_verifier: "ver-dyn",
        client_id: client.clientId,
        resource: "http://localhost/mcp",
      }),
    );
    expect(res.status).toBe(200);
    const body = res.body as { access_token: string; id_token?: string };
    expect(body.id_token).toBeUndefined(); // NO id_token for dynamic clients (v1)
    const ctx = await h.auth.validate(body.access_token);
    expect(ctx?.userId).toBe("u-1");
    const sessions = (await h.auth.listSessions("u-1", { kind: "mcp-session" })) as SessionInfo[];
    expect(sessions[0]?.kind).toBe("mcp-session");
  });

  it("a registration counts as used once a code is redeemed, not before", async () => {
    const client = await registerClient();
    const lastUsedAt = async () => (await h.clients.get(client.clientId))?.lastUsedAt;
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: DYN_REDIRECT,
      code_challenge: "chal",
      code_challenge_method: "S256",
    });
    expect((await h.request(`/auth/authorize?${query.toString()}`)).status).toBe(302);
    const redeem = (grant: Record<string, string>) =>
      h.request("/auth/token", form({ client_id: client.clientId, ...grant }));
    // Nor by a request anybody can make with the public client_id.
    await redeem({ grant_type: "refresh_token", refresh_token: "junk" });
    await redeem({ grant_type: "authorization_code", code: "junk", code_verifier: "v" });
    const wrongVerifier = await mintDynamicCode(client, "right");
    await redeem({ grant_type: "authorization_code", code: wrongVerifier, code_verifier: "v" });
    expect(await lastUsedAt()).toBeUndefined();

    const code = await mintDynamicCode(client, "v");
    const res = await redeem({ grant_type: "authorization_code", code, code_verifier: "v" });
    expect(res.status).toBe(200);
    expect(await lastUsedAt()).toBeDefined();
  });

  it("SYMMETRY: a dynamic code without client_id, or with another client's id, is 401 invalid_client", async () => {
    const client = await registerClient();

    const missing = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: await mintDynamicCode(client, "v1"),
        code_verifier: "v1",
      }),
    );
    expect(missing.status).toBe(401);
    expect((missing.body as { error: string }).error).toBe("invalid_client");

    const other = await registerClient();
    const swapped = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code: await mintDynamicCode(client, "v2"),
        code_verifier: "v2",
        client_id: other.clientId,
      }),
    );
    expect(swapped.status).toBe(401);
    expect((swapped.body as { error: string }).error).toBe("invalid_client");
  });

  it("fails closed when the registration was deleted between authorize and redemption (GC race)", async () => {
    const client = await registerClient();
    const code = await mintDynamicCode(client, "v-gone");
    await h.clients.delete(client.clientId);
    const res = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code,
        code_verifier: "v-gone",
        client_id: client.clientId,
      }),
    );
    expect(res.status).toBe(401);
    expect((res.body as { error: string }).error).toBe("invalid_client");
  });
});

// ── refresh_token grant (OAuth 2.1 §4.3) — mint on code redemption (opt-in per
//    TokenPolicy), rotate on redemption, family revocation on replay ──

const down = () => Promise.reject(new Error("store down"));

describe("AuthorizeController — refresh_token grant", () => {
  let h: DcrHarness;
  let clock: FakeClock;
  beforeEach(async () => {
    clock = new FakeClock();
    h = await buildDcrApp({ clock });
  });

  async function registerClient(): Promise<DynamicClient> {
    const res = await h.request(
      "/auth/register",
      registerJson({ client_name: "Refresh Connector", redirect_uris: [DYN_REDIRECT] }),
    );
    expect(res.status).toBe(201);
    return (await h.clients.get((res.body as { client_id: string }).client_id))!;
  }

  /** Mint a code whose policy opts into refresh (unless `refresh` is null). */
  async function mintCode(
    client: DynamicClient | undefined,
    verifier: string,
    refresh: { ttl?: number; graceMs?: number } | null = { ttl: 100_000 },
    userId = "u-1",
  ): Promise<string> {
    const { code } = await mintApproved(h, {
      userId,
      codeChallenge: pkce(verifier),
      redirectUri: client ? DYN_REDIRECT : LOOPBACK,
      ...(client && { clientId: client.clientId }),
      tokenPolicy: {
        kind: "mcp-session",
        ttl: 60_000,
        ...(refresh !== null && { refresh }),
      },
    });
    return code;
  }

  async function redeemCode(client: DynamicClient | undefined, verifier: string, code: string) {
    const res = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        ...(client && { client_id: client.clientId }),
      }),
    );
    expect(res.status).toBe(200);
    return res.body as { access_token: string; refresh_token?: string };
  }

  it("policy.refresh mints a refresh_token on code redemption; a policy WITHOUT it behaves exactly as today", async () => {
    const client = await registerClient();

    const withRefresh = await redeemCode(client, "v-r1", await mintCode(client, "v-r1"));
    expect(withRefresh.refresh_token).toBeTruthy();
    expect(await h.auth.validate(withRefresh.access_token)).toMatchObject({ userId: "u-1" });

    // Policy-off: no refresh_token even though the client registered the grant.
    const without = await redeemCode(client, "v-r2", await mintCode(client, "v-r2", null));
    expect(without.refresh_token).toBeUndefined();
  });

  /** `/authorize`, then the code that the sign-in workflow mints from what it recorded. */
  async function codeOf(query: Record<string, string>, verifier: string): Promise<string> {
    const params = new URLSearchParams({
      response_type: "code",
      code_challenge: pkce(verifier),
      code_challenge_method: "S256",
      ...query,
    });
    const res = await h.request(`/auth/authorize?${params.toString()}`);
    const handle = new URLSearchParams(res.location!.split("?")[1]).get("authz")!;
    const { redirectUri, clientId, tokenPolicy } = (await h.pending.get(handle))!;
    const { code } = await mintApproved(h, {
      userId: "u-1",
      codeChallenge: pkce(verifier),
      redirectUri,
      ...(clientId !== undefined && { clientId }),
      tokenPolicy: { ...tokenPolicy, refresh: { ttl: 100_000 } },
    });
    return code;
  }

  it("keeps the name of the client, and the host that got the code, in its session", async () => {
    const client = await registerClient();
    const query = { client_id: client.clientId, redirect_uri: DYN_REDIRECT };
    const code = await codeOf({ ...query, resource: "http://localhost/mcp" }, "v-n");
    const first = await redeemCode(client, "v-n", code);
    const next = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token!,
        client_id: client.clientId,
      }),
    );
    expect(next.status).toBe(200);
    expect(next.cacheControl).toBe("no-store"); // RFC 6749 5.1
    // Nothing is looked up for the list: the registration may be gone.
    await h.clients.delete(client.clientId);
    expect(await h.auth.listSessions("u-1", { kind: "*" })).toMatchObject([
      {
        kind: "mcp-session",
        metadata: {
          authzClientId: client.clientId,
          authzClientName: "Refresh Connector",
          authzClientHost: "connector.example",
        },
      },
    ]);
    // Whatever name a stranger registers: it is no sign-in of the user.
    expect(await h.auth.listSessions("u-1")).toEqual([]);
  });

  it("a client without a registration has no name", async () => {
    const code = await codeOf({ redirect_uri: LOOPBACK }, "v-cli");
    await redeemCode(undefined, "v-cli", code);
    const [session] = await h.auth.listSessions("u-1", { kind: "*" });
    expect(session.kind).toBe("cli-session");
    expect(session.metadata).not.toHaveProperty("authzClientName");
    expect(session.metadata).not.toHaveProperty("authzClientHost");
  });

  it("names the granted scope in every answer, never an empty one, and keeps it on the token over a refresh", async () => {
    // WHY: RFC 6749 5.1 — a client must learn that it got less than it asked for;
    // and the app can only limit a token whose grant it can read. But 3.3 knows no empty
    // scope: assistants read "" as "no access" and ask the person to connect again, for ever.
    const client = await registerClient();
    const scopeOf = async (body: { access_token: string }) =>
      (await h.auth.validate(body.access_token))?.scope;
    for (const [scope, granted] of [
      ["read", "read"],
      [undefined, ""],
    ]) {
      const { code } = await mintApproved(h, {
        userId: "u-1",
        codeChallenge: pkce("v-scope"),
        redirectUri: DYN_REDIRECT,
        clientId: client.clientId,
        ...(scope && { scope }),
        tokenPolicy: { ttl: 60_000, refresh: { ttl: 100_000 } },
      });
      const first = await redeemCode(client, "v-scope", code);
      expect((first as { scope?: string }).scope).toBe(scope);
      expect("scope" in first).toBe(scope !== undefined);
      expect(await scopeOf(first)).toBe(granted);
      const next = await h.request(
        "/auth/token",
        form({
          grant_type: "refresh_token",
          refresh_token: first.refresh_token!,
          client_id: client.clientId,
        }),
      );
      expect((next.body as { scope?: string }).scope).toBe(scope);
      expect("scope" in (next.body as object)).toBe(scope !== undefined);
      expect(await scopeOf(next.body as { access_token: string })).toBe(granted);
    }
    expect(
      await scopeOf({ access_token: (await h.auth.issue("u-1")).accessToken }),
    ).toBeUndefined();
  });

  it("a clientless (loopback) grant IGNORES policy.refresh — nothing to bind the family to", async () => {
    const body = await redeemCode(undefined, "v-loop", await mintCode(undefined, "v-loop"));
    expect(body.refresh_token).toBeUndefined();
    expect(await h.auth.validate(body.access_token)).toMatchObject({ userId: "u-1" });
  });

  it("redeems grant_type=refresh_token with rotation; the grant's authority (kind, per-mint ttl) rides the family", async () => {
    const client = await registerClient();
    const first = await redeemCode(client, "v-rot", await mintCode(client, "v-rot"));

    clock.advance(5_000);
    const res = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token!,
        client_id: client.clientId,
      }),
    );
    expect(res.status).toBe(200);
    const body = res.body as {
      token_type: string;
      access_token: string;
      refresh_token?: string;
      userId: string;
    };
    expect(body.token_type).toBe("Bearer");
    expect(body.userId).toBe("u-1");
    expect(body.refresh_token).toBeTruthy();
    expect(body.refresh_token).not.toBe(first.refresh_token);

    const ctx = await h.auth.validate(body.access_token);
    expect(ctx?.userId).toBe("u-1");
    // Authority fixed at authorize time: the policy's 60s access ttl (stamped
    // as metadata.accessTtl), never the instance default.
    expect(ctx?.expiresAt).toBe(clock.now() + 60_000);
    const sessions = (await h.auth.listSessions("u-1", { kind: "mcp-session" })) as SessionInfo[];
    expect(sessions[0]?.kind).toBe("mcp-session");
  });

  it("an access token ends with the connection, and expires_in says so", async () => {
    h = await buildDcrApp(); // `expires_in` counts from the time of the computer
    const client = await registerClient();
    const first = await redeemCode(client, "v", await mintCode(client, "v", { ttl: 30_000 }));
    const next = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token!,
        client_id: client.clientId,
      }),
    );
    for (const { expires_in } of [first, next.body] as Array<{ expires_in?: number }>) {
      expect(expires_in).toBeGreaterThan(20);
      expect(expires_in).toBeLessThanOrEqual(30); // not the 60 s of the policy
    }
  });

  it("replaying a rotated refresh token beyond grace revokes the whole family (theft response)", async () => {
    const client = await registerClient();
    const first = await redeemCode(client, "v-theft", await mintCode(client, "v-theft"));

    const rotated = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token!,
        client_id: client.clientId,
      }),
    );
    expect(rotated.status).toBe(200);
    const fresh = rotated.body as { access_token: string; refresh_token: string };

    clock.advance(31_000); // beyond the 30s rotation grace
    const replay = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token!,
        client_id: client.clientId,
      }),
    );
    expect(replay.status).toBe(400);
    expect((replay.body as { error: string }).error).toBe("invalid_grant");
    // The whole family died with it — rotated access AND refresh included.
    expect(await h.auth.validate(fresh.access_token)).toBeNull();
    const reuse = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: fresh.refresh_token,
        client_id: client.clientId,
      }),
    );
    expect(reuse.status).toBe(400);
    expect((reuse.body as { error: string }).error).toBe("invalid_grant");
  });

  it("tokenPolicy.refresh.graceMs rides the family: a within-grace re-presentation re-delivers the SAME pair; graceMs 0 is strict", async () => {
    // Lost-response resilience for connectors: the policy's own grace window
    // (60s here) wins over the instance default (30s), so a retry landing
    // between the two still succeeds — idempotently, with the identical pair.
    const client = await registerClient();
    const refreshCall = (token: string) =>
      h.request(
        "/auth/token",
        form({ grant_type: "refresh_token", refresh_token: token, client_id: client.clientId }),
      );

    const first = await redeemCode(
      client,
      "v-grace",
      await mintCode(client, "v-grace", { ttl: 100_000, graceMs: 60_000 }),
    );
    const rotated = await refreshCall(first.refresh_token!);
    expect(rotated.status).toBe(200);
    const pair = rotated.body as { access_token: string; refresh_token: string };

    clock.advance(45_000); // beyond the 30s default, inside the policy's 60s window
    const retry = await refreshCall(first.refresh_token!);
    expect(retry.status).toBe(200);
    const retried = retry.body as { access_token: string; refresh_token: string };
    expect(retried.refresh_token).toBe(pair.refresh_token);
    expect(retried.access_token).toBe(pair.access_token);
    // The family is alive and converged — the successor still rotates normally.
    expect((await refreshCall(pair.refresh_token)).status).toBe(200);

    // graceMs: 0 — strict single-use: an immediate replay is already theft.
    const strict = await redeemCode(
      client,
      "v-grace0",
      await mintCode(client, "v-grace0", { ttl: 100_000, graceMs: 0 }),
    );
    expect((await refreshCall(strict.refresh_token!)).status).toBe(200);
    const replay = await refreshCall(strict.refresh_token!);
    expect(replay.status).toBe(400);
    expect((replay.body as { error: string }).error).toBe("invalid_grant");
  });

  it("a refresh for another server is refused, and the refresh token still works after it", async () => {
    const client = await registerClient();
    const { refresh_token } = await redeemCode(client, "v", await mintCode(client, "v"));
    const refresh = (extra: Record<string, string>) =>
      h.request(
        "/auth/token",
        form({
          grant_type: "refresh_token",
          refresh_token: refresh_token!,
          client_id: client.clientId,
          ...extra,
        }),
      );
    expect(await refresh({ resource: "https://evil.example/mcp" })).toMatchObject({
      status: 400,
      body: { error: "invalid_target" },
    });
    expect((await refresh({ resource: "http://localhost/mcp" })).status).toBe(200);
  });

  it("client binding: another client's id ⇒ invalid_grant; unknown client ⇒ invalid_client; missing params rejected", async () => {
    const client = await registerClient();
    const other = await registerClient();
    const first = await redeemCode(client, "v-bind", await mintCode(client, "v-bind"));

    const swapped = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token!,
        client_id: other.clientId,
      }),
    );
    expect(swapped.status).toBe(400);
    expect((swapped.body as { error: string }).error).toBe("invalid_grant");
    // The mismatch left the family untouched — the rightful client still refreshes.
    const rightful = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token!,
        client_id: client.clientId,
      }),
    );
    expect(rightful.status).toBe(200);

    const unknown = await h.request(
      "/auth/token",
      form({ grant_type: "refresh_token", refresh_token: "whatever", client_id: "nope" }),
    );
    expect(unknown.status).toBe(401);
    expect((unknown.body as { error: string }).error).toBe("invalid_client");

    const noClient = await h.request(
      "/auth/token",
      form({ grant_type: "refresh_token", refresh_token: first.refresh_token! }),
    );
    expect(noClient.status).toBe(401);
    expect((noClient.body as { error: string }).error).toBe("invalid_client");

    const noToken = await h.request(
      "/auth/token",
      form({ grant_type: "refresh_token", client_id: client.clientId }),
    );
    expect(noToken.status).toBe(400);
    expect((noToken.body as { error: string }).error).toBe("invalid_request");
  });

  it("a session-tier refresh token (no authz stamp) is NOT redeemable at the OAuth token endpoint", async () => {
    const client = await registerClient();
    // Minted by the session tier directly — no metadata.authzClientId.
    const session = await h.auth.issue("u-1", { refresh: { ttl: 100_000 } });
    const res = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: session.refreshToken!,
        client_id: client.clientId,
      }),
    );
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe("invalid_grant");
    // And it was NOT rotated/revoked by the attempt.
    const still = await h.auth.refresh(session.refreshToken!);
    expect(still.accessToken).toBeTruthy();
  });

  it("a confidential client must authenticate to refresh (client_secret_post)", async () => {
    const reg = await h.request(
      "/auth/register",
      registerJson({
        redirect_uris: [DYN_REDIRECT],
        token_endpoint_auth_method: "client_secret_post",
      }),
    );
    const { client_id, client_secret } = reg.body as { client_id: string; client_secret: string };
    const client = (await h.clients.get(client_id))!;

    const code = await mintCode(client, "v-conf-r");
    const first = await h.request(
      "/auth/token",
      form({
        grant_type: "authorization_code",
        code,
        code_verifier: "v-conf-r",
        client_id,
        client_secret,
      }),
    );
    expect(first.status).toBe(200);
    const refreshToken = (first.body as { refresh_token: string }).refresh_token;
    expect(refreshToken).toBeTruthy();

    const noSecret = await h.request(
      "/auth/token",
      form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id }),
    );
    expect(noSecret.status).toBe(401);
    expect((noSecret.body as { error: string }).error).toBe("invalid_client");

    const ok = await h.request(
      "/auth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id,
        client_secret,
      }),
    );
    expect(ok.status).toBe(200);
    expect((ok.body as { refresh_token?: string }).refresh_token).toBeTruthy();
  });

  // WHY: a connector keeps its grant only as long as the account lives — but a
  // LOCKED account keeps it (failed sign-ins lock, and anyone can cause those).
  it("needs an account that exists and is active; a locked one still refreshes", async () => {
    h = await buildDcrApp({ clock, withUsers: true });
    const client = await registerClient();
    const alice = await h.users.createUser("alice", "Password123!");
    await h.users.activateAccount(alice.id);
    const { refreshToken } = await h.auth.issue(alice.id, {
      kind: "mcp-session",
      refresh: { ttl: 100_000 },
      metadata: { authzClientId: client.clientId },
    });
    const refresh = (token: string) =>
      h.request(
        "/auth/token",
        form({ grant_type: "refresh_token", refresh_token: token, client_id: client.clientId }),
      );

    await h.users.lockAccount(alice.id, "test");
    const whileLocked = await refresh(refreshToken!);
    expect(whileLocked.status).toBe(200);
    const { refresh_token: next } = whileLocked.body as { refresh_token: string };

    await h.users.deactivateAccount(alice.id);
    expect(await refresh(next)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });

    // Refused, not used up: it works again once the account is active.
    await h.users.activateAccount(alice.id);
    const reactivated = await refresh(next);
    expect(reactivated.status).toBe(200);

    await h.users.deleteUser(alice.id);
    const { refresh_token: last } = reactivated.body as { refresh_token: string };
    expect(await refresh(last)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
  });

  // WHY: an account deactivated between the consent and the redemption must
  // not get a token that lives for its whole ttl.
  it("the code grant needs an account that exists and is active, too", async () => {
    h = await buildDcrApp({ clock, withUsers: true });
    const client = await registerClient();
    const alice = await h.users.createUser("alice", "Password123!");
    const redeem = async (verifier: string, userId = alice.id) =>
      h.request(
        "/auth/token",
        form({
          grant_type: "authorization_code",
          code: await mintCode(client, verifier, undefined, userId),
          code_verifier: verifier,
          client_id: client.clientId,
        }),
      );
    const refused = { status: 400, body: { error: "invalid_grant" } };
    expect(await redeem("v-inactive")).toMatchObject(refused);
    expect(await redeem("v-gone-user", "no-such-user")).toMatchObject(refused);
    expect(await h.auth.listSessions(alice.id, { kind: "*" })).toEqual([]);
    await h.users.activateAccount(alice.id);
    expect((await redeem("v-active")).status).toBe(200);
  });

  // WHY: a lock stops new sign-ins, and a code redeemed after an operator locked the account and
  // ended its sessions opened a new one.
  it("the code grant is refused under a lock set by hand, not under one of failed attempts", async () => {
    h = await buildDcrApp({ clock, withUsers: true });
    const client = await registerClient();
    const { id } = await h.users.createUser("alice", "Password123!");
    await h.users.activateAccount(id);
    const redeem = async (verifier: string) =>
      (
        await h.request(
          "/auth/token",
          form({
            grant_type: "authorization_code",
            code: await mintCode(client, verifier, undefined, id),
            code_verifier: verifier,
            client_id: client.clientId,
          }),
        )
      ).status;
    await h.users.lockAccount(id, "Unusual payments");
    expect(await redeem("v-locked")).toBe(400);
    expect(await h.auth.listSessions(id, { kind: "*" })).toEqual([]);
    await h.users.unlockAccount(id);
    await h.users.lockAccount(id, "For a moment", -1);
    expect(await redeem("v-lock-over")).toBe(200);
    await h.users.unlockAccount(id);
    for (let i = 0; i < 12; i++) await h.users.login("alice", "wrong").catch(() => undefined);
    expect((await h.users.getUser(id)).account.locked).toBe(true);
    expect(await redeem("v-attempts")).toBe(200);
  });

  // WHY: a client drops its grant on `invalid_grant` / `invalid_client`. A
  // database that is down for a minute must not cost every user their consent.
  it("a store failure is a server error, and the refresh token still works after it", async () => {
    h = await buildDcrApp({ clock, withUsers: true });
    const client = await registerClient();
    const alice = await h.users.createUser("alice", "Password123!");
    await h.users.activateAccount(alice.id);
    const { refreshToken } = await h.auth.issue(alice.id, {
      refresh: { ttl: 100_000 },
      metadata: { authzClientId: client.clientId },
    });
    const refresh = () =>
      h.request(
        "/auth/token",
        form({
          grant_type: "refresh_token",
          refresh_token: refreshToken!,
          client_id: client.clientId,
        }),
      );
    const failures = [
      vi.spyOn(h.auth, "refresh").mockImplementationOnce(down),
      vi.spyOn(h.users, "getUser").mockImplementationOnce(down),
      vi.spyOn(h.clients, "get").mockImplementationOnce(down),
    ];
    for (const _ of failures) expect((await refresh()).status).toBe(500);
    expect((await refresh()).status).toBe(200);
  });

  it("unknown grant_type still answers unsupported_grant_type", async () => {
    const res = await h.request("/auth/token", form({ grant_type: "client_credentials" }));
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe("unsupported_grant_type");
  });
});

// ── Bundled rate limits on the public token endpoints ──
// WHY: /auth/token and /auth/register are anonymous and do store work per call;
// without a limit any caller forces unbounded lookups / registrations, and one
// leaked refresh_token can be replayed from any number of IPs.
describe("AuthorizeController — bundled rate limits", () => {
  const read = (method: string) =>
    getMoostMate<TRateLimitMeta>().read(AuthorizeController.prototype, method);

  it("declares aooth.token (150/5m per IP), aooth.token-refresh (10/1m per refresh_token) and aooth.register (20/1h per IP)", () => {
    const ids = (method: string) =>
      read(method)?.rateLimitPolicies?.map((p) => [p.options?.id, p.rules.map((r) => r.limit)]);
    expect(ids("token")).toEqual([
      ["aooth.token", [150]],
      ["aooth.token-refresh", [10]],
    ]);
    expect(ids("register")).toEqual([["aooth.register", [20]]]);
    expect(AUTHZ_RATE_LIMITS).toEqual({
      "aooth.token": "150/5m",
      "aooth.token-refresh": "10/1m",
      "aooth.register": "20/1h",
    });
  });

  it("caps one refresh_token across requests with the coded 429; another token and code grants are unaffected", async () => {
    const h = await buildDcrApp({ rateLimit: {} });
    const refresh = (token: string) =>
      h.request("/auth/token", form({ grant_type: "refresh_token", refresh_token: token }));
    for (let i = 0; i < 10; i++) expect((await refresh("stolen")).status).toBe(401);
    const limited = await refresh("stolen");
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({
      code: "RATE_LIMITED",
      params: { policy: "aooth.token-refresh", limit: 10, window: 60 },
    });
    expect((await refresh("other")).status).toBe(401);
    // An authorization_code grant carries no refresh_token: not counted per token.
    const code = await h.request(
      "/auth/token",
      form({ grant_type: "authorization_code", code: "x", code_verifier: "y" }),
    );
    expect(code.status).toBe(400);
  });

  it("caps one IP on /auth/token and /auth/register (re-tuned via policies)", async () => {
    const h = await buildDcrApp({
      rateLimit: { policies: { "aooth.token": "2/5m", "aooth.register": "1/1h" } },
    });
    const token = () =>
      h.request("/auth/token", form({ grant_type: "authorization_code", code: "x" }));
    await token();
    await token();
    const limited = await token();
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ params: { policy: "aooth.token", limit: 2 } });

    const reg = () =>
      h.request(
        "/auth/register",
        registerJson({ client_name: "C", redirect_uris: [DYN_REDIRECT] }),
      );
    expect((await reg()).status).toBe(201);
    const regLimited = await reg();
    expect(regLimited.status).toBe(429);
    expect(regLimited.body).toMatchObject({ params: { policy: "aooth.register", limit: 1 } });
  });

  it("policies: false switches a limit off", async () => {
    const h = await buildDcrApp({ rateLimit: { policies: { "aooth.token-refresh": false } } });
    for (let i = 0; i < 12; i++) {
      const res = await h.request(
        "/auth/token",
        form({ grant_type: "refresh_token", refresh_token: "stolen" }),
      );
      expect(res.status).toBe(401);
    }
  });
});
