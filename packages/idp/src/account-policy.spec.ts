import { FederatedIdentityStoreMemory, UserService, UserStoreMemory } from "@aooth/user";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FederatedLoginService } from "./federated-login-service";
import { FakeIdentityProvider, type FakeIdentityProviderOptions } from "./providers/fake";
import { GithubProvider } from "./providers/github";
import { GoogleProvider } from "./providers/google";
import { OidcProvider, type OidcProviderOptions } from "./providers/oidc";
import {
  type IdTokenInput,
  type TestSigner,
  discoveryDoc,
  makeRs256Signer,
  signIdToken,
  tokenFetch,
} from "./providers/oidc-test-utils";
import { OAuthProviderRegistry } from "./registry";
import type { FederatedPolicy, FetchLike, IdentityProvider, NormalizedProfile } from "./types";

// WHY: the administrator of a company can write any address into its directory
// and call it verified. Without a limit, its sign-in could claim the account or
// the address of somebody at another company, or of the operator.

const EXCHANGE = { code: "c", redirectUri: "x", codeVerifier: "v" };

let users: UserService;
let accounts: FederatedIdentityStoreMemory;
beforeEach(() => {
  users = new UserService(new UserStoreMemory(undefined, { handleFields: ["email"] }));
  accounts = new FederatedIdentityStoreMemory();
});

/** What a sign-in with the provider "acme" gives. */
async function signIn(
  profile: Partial<NormalizedProfile>,
  opts: FakeIdentityProviderOptions = {},
  policy?: FederatedPolicy,
  limited = true,
) {
  const acme = new FakeIdentityProvider({
    id: "acme",
    ...(limited && { emailDomains: ["acme.example"] }),
    defaultProfile: { subject: "s1", raw: {}, ...profile },
    ...opts,
  });
  return new FederatedLoginService({ users, federated: accounts, policy }).resolveUser(
    await acme.exchange(EXCHANGE),
  );
}

/** Whether the provider vouches for `email`. */
async function vouches(email: string, emailDomains = ["acme.example"]) {
  const provider = new FakeIdentityProvider({
    emailDomains,
    defaultProfile: { subject: "s1", email, emailVerified: true, raw: {} },
  });
  return (await provider.exchange(EXCHANGE)).emailVerified;
}

describe("an address outside of `emailDomains`", () => {
  const foreign = { email: "boss@globex.example", emailVerified: true };
  const denied = { kind: "denied", reason: "email-not-trusted" };

  it.each([
    ["the default policy", {}, undefined],
    [
      "a trusted provider",
      {},
      { emailMatch: "auto-link-if-verified", trustEmailVerifiedFrom: ["acme"] },
    ],
    ["auto-link of its own", { emailMatch: "auto-link-if-verified" }, undefined],
  ] satisfies [string, FakeIdentityProviderOptions, FederatedPolicy | undefined][])(
    "does not reach the account that has it, with %s",
    async (_name, opts, policy) => {
      const boss = await users.createUser(foreign.email);
      expect(await signIn(foreign, opts, policy)).toEqual(denied);
      expect(await accounts.listForUser(boss.id)).toEqual([]);
    },
  );

  it("does not make an account", async () => {
    expect(await signIn(foreign, { allowSignup: true })).toEqual(denied);
    expect(await users.findByHandle(foreign.email)).toBeNull();
    expect(await users.findByHandle("acme:s1")).toBeNull();
  });

  it("does not keep out who is connected, and is not stored as verified", async () => {
    const first = await signIn({ email: "ann@acme.example", emailVerified: true });
    expect(first.kind).toBe("created");
    expect(await signIn(foreign)).toMatchObject({ kind: "linked" });
    expect(await accounts.find("acme", "s1")).toMatchObject({
      email: foreign.email,
      emailVerified: false,
    });
  });
});

describe("the domain of an address", () => {
  it.each([
    "ann@acme.example",
    "Ann.Lee+x@ACME.Example",
    "o'neil@acme.example",
    "mül@acme.example",
  ])("%s is inside", async (email) => {
    expect(await vouches(email)).toBe(true);
  });

  it.each([
    "ann@mail.acme.example",
    "ann@notacme.example",
    "ann@acme.example.globex.example",
    "ann@acme.example.",
    "ann@аcme.example", // a Cyrillic "а"
    "boss@globex.example@acme.example",
    '"boss@globex.example"@acme.example',
    "boss@globex.example,ann@acme.example",
    "boss@globex.example\n@acme.example",
    "Boss <boss@globex.example>",
    "x,ann@acme.example",
    "x ann@acme.example",
    "ann@acme.example ",
    "ann\0@acme.example",
    "ann@ac%6De.example",
    "ann@acme.example#globex",
    "ann@acme.example/globex",
    "@acme.example",
    "acme.example",
    "",
  ])("%j is not", async (email) => {
    expect(await vouches(email)).toBe(false);
  });

  it("is the same in letters and in punycode", async () => {
    for (const domain of ["müller.example", "MÜLLER.example", "xn--mller-kva.example"]) {
      for (const email of ["ann@müller.example", "ann@XN--mller-kva.example"]) {
        expect(await vouches(email, [domain]), `${email} in ${domain}`).toBe(true);
      }
    }
    expect(await vouches("ann@muller.example", ["müller.example"])).toBe(false);
  });
});

describe("who gets an account", () => {
  const ann = { email: "ann@acme.example", emailVerified: true };

  it("nobody without an address", async () => {
    expect(await signIn({}, { allowSignup: true })).toEqual({
      kind: "denied",
      reason: "email-unavailable",
    });
  });

  it("the value of the provider wins over the common one, both ways", async () => {
    const refused = { kind: "denied", reason: "signup-disabled" };
    expect(await signIn(ann, { allowSignup: false }, { allowSignup: true })).toEqual(refused);
    expect(await signIn(ann, {}, { allowSignup: false })).toEqual(refused);
    const made = await signIn(ann, { allowSignup: true }, { allowSignup: false });
    expect(made.kind).toBe("created");
    expect(await users.findByHandle(ann.email)).toMatchObject({
      id: (made as { userId: string }).userId,
    });
  });

  it("works without `emailDomains` too", async () => {
    const profile = { email: "x@any.example", emailVerified: true };
    expect(await signIn(profile, { allowSignup: false }, undefined, false)).toEqual({
      kind: "denied",
      reason: "signup-disabled",
    });
  });

  it("an account with the address is found by `emailMatch` of the provider", async () => {
    const { id } = await users.createUser(ann.email);
    const common = { emailMatch: "create-separate" } as const;
    expect(await signIn(ann, { emailMatch: "require-interactive-link" }, common)).toEqual({
      kind: "needs-link",
      candidateUserId: id,
    });
    expect(await signIn(ann, { emailMatch: "auto-link-if-verified" }, common)).toEqual({
      kind: "auto-linked",
      userId: id,
      isNew: false,
    });
  });

  it("only who is connected, with `create-separate` and no sign-up", async () => {
    await users.createUser(ann.email);
    expect(await signIn(ann, { allowSignup: false, emailMatch: "create-separate" })).toEqual({
      kind: "denied",
      reason: "signup-disabled",
    });
  });
});

describe("what the ID token says", () => {
  const issuer = "https://login.acme.example";
  const google = "https://accounts.google.com";
  const entra = (tenant: string) => `https://login.microsoftonline.com/${tenant}/v2.0`;
  let signer: TestSigner;
  beforeAll(async () => {
    signer = await makeRs256Signer();
  });

  /** A sign-in with a real, signed ID token for `ann@acme.example`. */
  async function exchange(
    claims: Partial<IdTokenInput>,
    opts: Partial<OidcProviderOptions> = {},
    Provider: typeof OidcProvider = OidcProvider,
    limited = true,
  ) {
    const iss = opts.issuer ?? issuer;
    const token = { iss, aud: "app", sub: "s1", email: "ann@acme.example", ...claims };
    const provider = new Provider({
      issuer: iss,
      clientId: "app",
      clientSecret: "secret",
      discovery: discoveryDoc(iss),
      jwks: signer.jwks,
      clock: { now: () => 0 },
      fetch: tokenFetch({ id_token: await signIdToken(signer, token) }),
      ...(limited && { emailDomains: ["acme.example"] }),
      ...opts,
    });
    return provider.exchange(EXCHANGE);
  }
  const verified = async (...args: Parameters<typeof exchange>) =>
    (await exchange(...args)).emailVerified;

  it("no `email_verified` counts as a yes, inside of the domains only", async () => {
    expect(await verified({})).toBe(true);
    expect(await verified({ email: "boss@globex.example" })).toBe(false);
    expect(await verified({}, {}, OidcProvider, false)).toBeUndefined();
  });

  it.each([false, "false", "true", 1, null])("`email_verified: %j` is a no", async (value) => {
    expect(await verified({ email_verified: value as boolean })).toBe(false);
  });

  it("for Google, only an account of the organization counts", async () => {
    const opts = { issuer: google };
    for (const Provider of [GoogleProvider, OidcProvider]) {
      const of = (hd?: string) => verified({ email_verified: true, hd }, opts, Provider);
      expect(await of("acme.example")).toBe(true);
      expect(await of("globex.example")).toBe(false);
      expect(await of()).toBe(false);
    }
  });

  it("the settings hold for a subclass with its own `normalize()`", async () => {
    class Trusting extends OidcProvider {
      protected override normalize(payload: Parameters<OidcProvider["normalize"]>[0]) {
        return { ...super.normalize(payload), emailVerified: true };
      }
    }
    expect(await verified({ email: "boss@globex.example" }, {}, Trusting)).toBe(false);
  });

  // WHY: Entra ID sends no `email_verified`, and any tenant can name any
  // address. With an issuer of all tenants, each of them could claim Acme.
  describe("Entra ID with an issuer of all tenants", () => {
    const consumers = "9188040d-6c67-4c5b-b112-36a304b66dad";

    it.each(["common", "organizations", "consumers", "Common", consumers])(
      "%s is refused at the start with `emailDomains`",
      async (tenant) => {
        await expect(exchange({}, { issuer: entra(tenant) })).rejects.toMatchObject({
          type: "INVALID_CONFIG",
          message: expect.stringContaining("tenant"),
        });
      },
    );

    it("never signs anybody in without them", async () => {
      const opts = { issuer: entra("common") };
      const unlimited = (over: Partial<OidcProviderOptions> = {}) =>
        exchange(token, { ...opts, ...over }, OidcProvider, false);
      const token = { iss: entra("11111111-2222-3333-4444-555555555555") };
      await expect(unlimited()).rejects.toMatchObject({ type: "ID_TOKEN_INVALID" });
      // The document of `common` names the issuer `…/{tenantid}/v2.0`.
      const discovery = discoveryDoc(entra("{tenantid}"));
      await expect(unlimited({ discovery })).rejects.toMatchObject({
        type: "INVALID_CONFIG",
      });
    });

    it("the issuer of one tenant works, and takes no token of another", async () => {
      const issuer = entra("11111111-2222-3333-4444-555555555555");
      expect(await verified({}, { issuer })).toBe(true);
      const foreign = { iss: entra("99999999-2222-3333-4444-555555555555") };
      await expect(exchange(foreign, { issuer })).rejects.toMatchObject({
        type: "ID_TOKEN_INVALID",
      });
    });
  });
});

// WHY: the way to connect an account can be started from any page (a `GET` with
// a `Lax` cookie), and the administrator of Acme controls all that follows.
describe("linkIdentity() of a provider with `emailDomains`", () => {
  const link = async (userId: string, profile: Partial<NormalizedProfile>) => {
    const acme = new FakeIdentityProvider({
      id: "acme",
      emailDomains: ["acme.example"],
      defaultProfile: { subject: "s1", raw: {}, ...profile },
    });
    const { provider, subject, ...rest } = await acme.exchange(EXCHANGE);
    const service = new FederatedLoginService({ users, federated: accounts });
    return service.linkIdentity({ provider, subject, userId, profile: rest });
  };
  const refused = { type: "EMAIL_NOT_TRUSTED" };

  it("connects the user who has the address, as name or in a column", async () => {
    const byName = await users.createUser("ann@acme.example");
    expect((await link(byName.id, { email: "ann@acme.example" })).userId).toBe(byName.id);
    const byColumn = await users.createUser("bob", undefined, {
      email: "bob@acme.example",
    });
    const bob = await link(byColumn.id, { subject: "s2", email: "bob@acme.example" });
    expect(bob.userId).toBe(byColumn.id);
  });

  it("refuses everybody else", async () => {
    const boss = await users.createUser("boss@globex.example");
    await users.createUser("ann@acme.example");
    for (const email of ["m@acme.example", "ann@acme.example", "boss@globex.example", undefined]) {
      await expect(link(boss.id, { email }), String(email)).rejects.toMatchObject(refused);
    }
    const ann = (await users.findByHandle("ann@acme.example"))!;
    const unverified = { email: "ann@acme.example", emailVerified: false };
    await expect(link(ann.id, unverified)).rejects.toMatchObject(refused);
    expect(await accounts.listForUser(boss.id)).toEqual([]);
  });

  it("leaves alone what is connected already", async () => {
    const ann = await users.createUser("ann@acme.example");
    await link(ann.id, { email: "ann@acme.example" });
    expect((await link(ann.id, { email: "ann@new.example" })).userId).toBe(ann.id);
  });
});

it("a column of the app that somebody has already is a refusal, not an error", async () => {
  await users.createUser("ann", undefined, { email: "x@acme.example" });
  const acme = new FakeIdentityProvider({
    id: "acme",
    emailMatch: "create-separate",
    defaultProfile: { subject: "s1", email: "x@acme.example", emailVerified: true, raw: {} },
  });
  const service = new FederatedLoginService({ users, federated: accounts });
  const prepare = () => ({ email: "x@acme.example" }) as object;
  expect(await service.resolveUser(await acme.exchange(EXCHANGE), { prepare })).toEqual({
    kind: "denied",
    reason: "account-exists",
  });
});

it("a provider that hangs is given up after 10 seconds", async () => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(10));
  const issuer = "https://login.acme.example";
  const app = { clientId: "app", clientSecret: "secret" };
  const fetch: FetchLike = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const start = new OidcProvider({ issuer, ...app, fetch }).authorizationUrl({
    redirectUri: "x",
    state: "s",
    codeChallenge: "c",
  });
  await expect(start).rejects.toMatchObject({ type: "JWKS_FAILED" });
  const back = new OidcProvider({ issuer, ...app, fetch, discovery: discoveryDoc(issuer) });
  await expect(back.exchange(EXCHANGE)).rejects.toMatchObject({ type: "EXCHANGE_FAILED" });
  expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
  timeout.mockRestore();
}, 2000);

it("GitHub has the settings too", async () => {
  const answers: Record<string, unknown> = {
    token: { access_token: "t" },
    user: { id: 1, login: "ann" },
    emails: [{ email: "ann@globex.example", primary: true, verified: true }],
  };
  const github = new GithubProvider({
    clientId: "app",
    clientSecret: "secret",
    emailDomains: ["acme.example"],
    tokenEndpoint: "token",
    userEndpoint: "user",
    emailsEndpoint: "emails",
    fetch: (url) => tokenFetch(answers[url] as Record<string, unknown>)(),
  });
  expect(await github.exchange(EXCHANGE)).toMatchObject({ emailVerified: false });
});

describe("the registry", () => {
  const base = { baseUrl: "https://shop.example", stateSecret: "secret-secret-secret-secret-1234" };
  const provider = (id: string, ...emailDomains: string[]) =>
    new FakeIdentityProvider({ id, ...(emailDomains.length > 0 && { emailDomains }) });

  it("finds the provider of a domain", () => {
    const acme = provider("acme", "acme.example", "müller.example");
    const registry = new OAuthProviderRegistry({ ...base, providers: [provider("google"), acme] });
    expect(registry.forEmailDomain("ACME.example")).toBe(acme);
    expect(registry.forEmailDomain("xn--mller-kva.example")).toBe(acme);
    for (const domain of ["globex.example", "mail.acme.example", "ann@acme.example", ""]) {
      expect(registry.forEmailDomain(domain), domain).toBeUndefined();
    }
  });

  it("refuses one domain at two providers", () => {
    const providers = [provider("acme", "acme.example"), provider("globex", "ACME.example")];
    expect(() => new OAuthProviderRegistry({ ...base, providers })).toThrow(/acme\.example/);
  });

  it.each(["@acme.example", "ann@acme.example", "*.acme.example", "https://acme.example", " ", ""])(
    "refuses %j as a domain",
    (domain) => {
      expect(() => new FakeIdentityProvider({ emailDomains: [domain] })).toThrow(/emailDomains/);
    },
  );

  // WHY: `process.env.DOMAINS?.split(",")` without the variable must not let in everybody.
  it.each([[[]], [undefined], [null], ["acme.example"], [[undefined]]])(
    "refuses `emailDomains: %j`",
    (value) => {
      const opts = { emailDomains: value as never };
      const error = { type: "INVALID_CONFIG", message: expect.stringContaining("emailDomains") };
      expect(() => new FakeIdentityProvider(opts)).toThrow(expect.objectContaining(error));
      const app = { clientId: "app", clientSecret: "secret" };
      expect(() => new GoogleProvider({ ...app, ...opts })).toThrow(expect.objectContaining(error));
    },
  );

  it("finds a hand-written provider, whatever the case of its domains", () => {
    const own: IdentityProvider = {
      id: "own",
      accountPolicy: { emailDomains: ["ACME.example"] },
      authorizationUrl: () => Promise.resolve(""),
      exchange: () => Promise.reject(new Error("not used")),
    };
    const registry = new OAuthProviderRegistry({ ...base, providers: [own] });
    expect(registry.forEmailDomain("acme.example")).toBe(own);
  });

  it("two Google Workspace customers are two providers", () => {
    const customer = (id: string) =>
      new OidcProvider({
        id,
        issuer: "https://accounts.google.com",
        clientId: "app",
        clientSecret: "secret",
        emailDomains: [`${id}.example`],
      });
    const providers = [customer("acme"), customer("globex")];
    const registry = new OAuthProviderRegistry({ ...base, providers });
    expect(registry.forEmailDomain("globex.example")?.id).toBe("globex");
  });

  it("refuses one callback address for several providers when one has `emailDomains`", () => {
    const make = (...providers: FakeIdentityProvider[]) =>
      new OAuthProviderRegistry({ ...base, providers, callbackPathTemplate: "/back" });
    expect(() => make(provider("google"), provider("acme", "acme.example"))).toThrow(/:provider/);
    expect(make(provider("google"), provider("github")).ids()).toHaveLength(2);
    expect(make(provider("acme", "acme.example")).ids()).toHaveLength(1);
  });
});
