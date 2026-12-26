import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AuthError } from "../errors";
import { AuthorizeError } from "./authz-errors";
import { fetchClientDocument } from "./client-document-fetch";
import type { ClientRedirectPolicy } from "./client-policy";
import { CompositeClientPolicy } from "./composite-client-policy";
import { DocumentClientPolicy } from "./document-client-policy";
import { DynamicClientPolicy } from "./dynamic-client-policy";
import { DynamicClientStoreMemory } from "./dynamic-client-store";
import { LoopbackClientPolicy } from "./client-policy";
import { RegisteredClientPolicy } from "./registered-client-policy";

// The fetch itself, with its limits, has a spec of its own over a real server.
vi.mock("./client-document-fetch", () => ({ fetchClientDocument: vi.fn() }));
const fetched = vi.mocked(fetchClientDocument);

const ID = "https://assistant.example/client.json";
const CALLBACK = "https://assistant.example/callback";
const DOCUMENT = {
  client_id: ID,
  client_name: "Order helper",
  redirect_uris: [CALLBACK],
  grant_types: ["authorization_code", "refresh_token"],
  token_endpoint_auth_method: "none",
};
/** Answers every address with a document of its own. */
const answer = (change: object = {}) =>
  fetched.mockImplementation(async (url) => ({ ...DOCUMENT, client_id: url, ...change }));

const MINUTE = 60_000;
beforeEach(() => {
  vi.useFakeTimers({ now: 1_000 * MINUTE, toFake: ["Date"] });
  fetched.mockReset();
  answer();
});
afterEach(() => vi.useRealTimers());

const policyOf = (opts: object = {}) =>
  new DocumentClientPolicy({ hosts: ["assistant.example"], ...opts });
const resolve = (policy: ClientRedirectPolicy, clientId = ID, redirectUri = CALLBACK) =>
  Promise.resolve(policy.resolveClient({ clientId, redirectUri, scope: "read admin" }));
const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AuthorizeError);
  return error as AuthorizeError;
};

describe("DocumentClientPolicy", () => {
  it("knows the client from its document, and gives what the server decides", async () => {
    const tokenPolicy = { kind: "mcp-session", ttl: 1, refresh: { ttl: 2 }, payload: {} };
    const policy = policyOf({ tokenPolicy, allowedScopes: ["read"] });
    expect(await resolve(policy)).toEqual({
      clientId: ID,
      clientName: "Order helper",
      redirectUri: CALLBACK,
      accessToken: true,
      scope: "read",
      tokenPolicy,
      requireResource: true,
    });
    expect(fetched.mock.calls).toEqual([[ID]]);
    expect(await resolve(policyOf({ requireResource: false }))).toMatchObject({
      requireResource: false,
    });
  });

  it("has the defaults of a registered connector, and no refresh token without its grant type", async () => {
    expect((await resolve(policyOf())).tokenPolicy).toEqual({
      kind: "dynamic-session",
      ttl: 30 * 24 * 60 * MINUTE,
    });
    answer({ grant_types: ["authorization_code"] });
    const { tokenPolicy } = await resolve(policyOf({ tokenPolicy: { refresh: {} } }));
    expect(tokenPolicy).toEqual({});
  });

  it.each([
    "assistant.example/client.json",
    "http://assistant.example/client.json",
    "ftp://assistant.example/client.json",
    "https://other.example/client.json",
    "https://sub.assistant.example/client.json",
    "https://assistant.example.evil.example/client.json",
    "https://assistant.example@evil.example/client.json",
    "https://user@assistant.example/client.json",
    "https://assistant.example:8443/client.json",
    "https://assistant.example:443/client.json",
    "https://ASSISTANT.example/client.json",
    "https://assistant.example./client.json",
    "https://assistant.example",
    "https://assistant.example/",
    "https://assistant.example/a/../client.json",
    "https://assistant.example/a/%2e%2e/client.json",
    "https://assistant.example\\client.json",
    "https://assistant.example\\@evil.example/client.json",
    "https://assistant.example/a/..%2fclient.json",
    "https://assistant.example//client.json",
    "https:/assistant.example/client.json",
    "https://assistant。example/client.json",
    "https://assistant.example/client.json?a=1",
    "https://assistant.example/client.json?",
    "https://assistant.example/client.json#a",
    "https://assistant.example/client.json#",
    " https://assistant.example/client.json",
    "https://assistant.example/cli\nent.json",
    "https://127.0.0.1/client.json",
    "https://[::1]/client.json",
    `https://assistant.example/${"a".repeat(500)}`,
    "",
  ])("fetches nothing for %j", async (clientId) => {
    const policy = policyOf();
    expect(policy.hasClient(clientId)).toBe(false);
    expect((await refusal(resolve(policy, clientId))).code).toBe("invalid_client");
    expect(() => policy.authenticateClient({ clientId })).toThrow(AuthorizeError);
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each([
    ["no object", "text"],
    ["null", null],
    ["a list", [DOCUMENT]],
    ["another client_id", { ...DOCUMENT, client_id: `${ID}2` }],
    ["no client_id", { ...DOCUMENT, client_id: undefined }],
    ["a secret", { ...DOCUMENT, client_secret: "x" }],
    ["no redirect_uris", { ...DOCUMENT, redirect_uris: undefined }],
    ["no good redirect_uri", { ...DOCUMENT, redirect_uris: ["app://x", "http://a.example/"] }],
    ["no authorization_code", { ...DOCUMENT, grant_types: ["client_credentials"] }],
    ["another response type", { ...DOCUMENT, response_types: ["token"] }],
    ["a key as its only method", { ...DOCUMENT, token_endpoint_auth_method: "private_key_jwt" }],
    ["a secret as its method", { ...DOCUMENT, token_endpoint_auth_method: "client_secret_post" }],
    ["a list without none", { ...DOCUMENT, token_endpoint_auth_methods_supported: ["x"] }],
  ])("refuses a document with %s", async (_name, document) => {
    fetched.mockResolvedValue(document);
    expect((await refusal(resolve(policyOf()))).code).toBe("invalid_client");
  });

  it("takes a client that lists none beside a key", async () => {
    answer({
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_methods_supported: ["private_key_jwt", "none"],
    });
    expect((await resolve(policyOf())).clientId).toBe(ID);
  });

  it("sends the user only to an address in the document, a loopback one on any port", async () => {
    answer({ redirect_uris: [CALLBACK, "http://localhost/callback", "app://x"] });
    const policy = policyOf();
    const local = "http://localhost:8787/callback";
    expect((await resolve(policy, ID, local)).redirectUri).toBe(local);
    for (const other of [`${CALLBACK}/`, "http://localhost:8787/other", "app://x"]) {
      expect((await refusal(resolve(policy, ID, other))).code, other).toBe("invalid_redirect");
    }
  });

  it("the scope of the document counts for nothing: it was not written for this server", async () => {
    answer({ scope: "unrelated" });
    expect((await resolve(policyOf({ allowedScopes: ["read"] }))).scope).toBe("read");
  });

  it("fetches once for 5 minutes, and once for many at the same moment", async () => {
    const policy = policyOf();
    await Promise.all([resolve(policy), resolve(policy), resolve(policy)]);
    vi.setSystemTime(1_005 * MINUTE - 1);
    await resolve(policy);
    expect(fetched).toHaveBeenCalledTimes(1);
    vi.setSystemTime(1_005 * MINUTE);
    await resolve(policy);
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  // WHY: what the document said once must not outlive it.
  it("a document that is gone, or lists the address no more, stops new sign-ins and no refresh", async () => {
    const policy = policyOf();
    await resolve(policy);
    vi.setSystemTime(1_005 * MINUTE);
    fetched.mockRejectedValue(new Error("the answer is 404"));
    expect((await refusal(resolve(policy))).message).toContain("the answer is 404");
    expect(() => policy.authenticateClient({ clientId: ID })).not.toThrow();
    answer({ redirect_uris: ["https://assistant.example/new"] });
    expect((await refusal(resolve(policy))).code).toBe("invalid_redirect");
    expect(() => policy.authenticateClient({ clientId: ID, codeRedeemed: true })).not.toThrow();
    answer();
    vi.setSystemTime(1_010 * MINUTE);
    expect((await resolve(policy)).clientId).toBe(ID); // and is back as soon as the document is
  });

  it("the token endpoint fetches nothing, and refuses a secret", async () => {
    const policy = policyOf();
    policy.authenticateClient({ clientId: ID, clientSecret: "" });
    expect(() => policy.authenticateClient({ clientId: ID, clientSecret: "x" })).toThrow(
      AuthorizeError,
    );
    expect(fetched).not.toHaveBeenCalled();
  });

  it("60 fetches a minute for unknown clients of a host; a known one has its own", async () => {
    const policy = policyOf({ hosts: ["assistant.example", "other.example"] });
    await resolve(policy);
    vi.setSystemTime(1_005 * MINUTE);
    fetched.mockRejectedValue(new Error("the answer is 404"));
    for (let i = 0; i < 100; i++) await refusal(resolve(policy, `${ID}${i}`));
    expect(fetched).toHaveBeenCalledTimes(1 + 60);
    answer();
    await resolve(policy);
    await resolve(policy, "https://other.example/client.json");
    expect((await refusal(resolve(policy, `${ID}x`))).message).toContain("too many");
    vi.setSystemTime(1_006 * MINUTE);
    await resolve(policy, `${ID}x`);
  });

  it("a known client that cannot be reached is asked 60 times a minute at most", async () => {
    const policy = policyOf();
    await resolve(policy);
    vi.setSystemTime(1_005 * MINUTE);
    fetched.mockRejectedValue(new Error("down"));
    for (let i = 0; i < 100; i++) await refusal(resolve(policy));
    expect(fetched).toHaveBeenCalledTimes(1 + 60);
  });

  it("keeps 100 documents", async () => {
    const policy = policyOf();
    for (let i = 0; i <= 100; i++) {
      vi.setSystemTime(1_000 * MINUTE + i * 2_000);
      await resolve(policy, `${ID}${i}`);
    }
    fetched.mockClear();
    await resolve(policy, `${ID}100`);
    await resolve(policy, `${ID}1`);
    expect(fetched).not.toHaveBeenCalled();
    await resolve(policy, `${ID}0`);
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it.each([
    "https://assistant.example",
    "assistant.example/",
    "assistant.example:443",
    "*.assistant.example",
    ".assistant.example",
    "assistant.example.",
    "Assistant.example",
    "localhost",
    "127.0.0.1",
    "127.1",
    "[::1]",
    "::1",
    "",
  ])("does not start with the host %j", (host) => {
    expect(() => policyOf({ hosts: [host] })).toThrow(AuthError);
  });

  it("without a host it accepts nobody, and does not offer it", async () => {
    const policy = policyOf({ hosts: [] });
    expect(policy.clientIdMetadataDocuments).toBe(false);
    await refusal(resolve(policy));
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("CompositeClientPolicy with `document`", () => {
  const registered = new RegisteredClientPolicy({
    clients: [{ clientId: "https://assistant.example/own", redirectUris: [CALLBACK] }],
  });
  const loopback = new LoopbackClientPolicy();
  const setup = async () => {
    const store = new DynamicClientStoreMemory();
    const { clientId } = await store.create({
      redirectUris: [CALLBACK],
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
    });
    const dynamic = new DynamicClientPolicy({ store });
    const composite = new CompositeClientPolicy({
      loopback,
      registered,
      document: policyOf({ tokenPolicy: { kind: "document" } }),
      dynamic,
    });
    return { composite, clientId };
  };

  it("asks the policy that knows the client, and the last one for a stranger", async () => {
    const { composite, clientId } = await setup();
    const own = await resolve(composite, "https://assistant.example/own");
    expect(own.audience).toBe("https://assistant.example/own"); // the registered one
    expect(fetched).not.toHaveBeenCalled();
    expect((await resolve(composite)).tokenPolicy.kind).toBe("document");
    expect((await resolve(composite, clientId)).tokenPolicy.kind).toBe("dynamic-session");
    await refusal(resolve(composite, "https://other.example/client.json"));
    expect(fetched).toHaveBeenCalledTimes(1);

    await composite.authenticateClient({ clientId: ID });
    await composite.authenticateClient({ clientId });
    const stranger = { clientId: "https://other.example/client.json" };
    await refusal(Promise.resolve(composite.authenticateClient(stranger)));
  });

  it("alone beside loopback, or with one of the others", async () => {
    for (const others of [{}, { registered }]) {
      const composite = new CompositeClientPolicy({ loopback, document: policyOf(), ...others });
      expect((await resolve(composite)).clientId).toBe(ID);
      await refusal(resolve(composite, "nobody"));
    }
  });

  it("says that documents are taken, only when they are", async () => {
    const offers = (opts: object) =>
      new CompositeClientPolicy({ loopback, registered, ...opts }).clientIdMetadataDocuments;
    expect(offers({ document: policyOf() })).toBe(true);
    expect(offers({ document: policyOf({ hosts: [] }) })).toBe(false);
    expect(offers({})).toBe(false);
  });

  it("does not start with a policy that cannot tell its clients", () => {
    const blind: ClientRedirectPolicy = { resolveClient: () => ({}) as never };
    expect(() => new CompositeClientPolicy({ loopback, document: blind })).toThrow("hasClient");
    expect(
      () => new CompositeClientPolicy({ loopback, registered: blind, document: policyOf() }),
    ).toThrow("hasClient");
  });
});
