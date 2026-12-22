import { describe, expect, it } from "vite-plus/test";

import { tokenPolicyToIssueOptions } from "../authz/token-policy";
import { CredentialStoreJwt } from "../stores/jwt";
import { CredentialStoreMemory } from "../stores/memory";
import type { CredentialStore } from "../stores/store";
import { DenylistStoreMemory } from "../stores/denylist-memory";
import { AuthCredential } from "./auth-credential";

const SECRET = "0123456789abcdef0123456789abcdef";
const stores: Array<[string, () => CredentialStore]> = [
  ["memory", () => new CredentialStoreMemory()],
  ["JWT", () => new CredentialStoreJwt({ secret: SECRET, denylist: new DenylistStoreMemory() })],
];

describe.each(stores)("AuthContext.kind (%s store)", (_name, store) => {
  const boot = () => new AuthCredential({ store: store(), refresh: { ttl: 600_000 } });

  // WHY: an action meant for the signed-in person must tell an interactive
  // session from any other token that acts for them — on every store, so on
  // one that cannot list sessions too.
  it("is `session` for an ordinary sign-in and the issued kind otherwise, across refreshes", async () => {
    const auth = boot();
    const session = await auth.issue("u1");
    expect(await auth.validate(session.accessToken)).toMatchObject({ kind: "session" });
    const cli = await auth.issue("u1", { kind: "cli-session" });
    expect(await auth.validate(cli.accessToken)).toMatchObject({ kind: "cli-session" });
    const rotated = await auth.refresh(cli.refreshToken!);
    expect(await auth.validate(rotated.accessToken)).toMatchObject({ kind: "cli-session" });
  });

  // WHY: a token the authorization server mints acts for a client. Read as a
  // person's own session it would open the actions meant for that person.
  for (const [name, policy, clientId, kind] of [
    ["with a refresh grant", { refresh: { ttl: 600_000 } }, "connector", "oauth-client"],
    ["access token only", { payload: { roles: ["reader"] } }, "connector", "oauth-client"],
    ["for no client id", {}, undefined, "oauth-client"],
    ["whose policy names a kind", { kind: "mcp-session" }, "connector", "mcp-session"],
  ] as const) {
    it(`of an authorization-server mint ${name}: \`${kind}\``, async () => {
      const auth = boot();
      const issued = await auth.issue("u1", tokenPolicyToIssueOptions(policy, clientId));
      const context = await auth.validate(issued.accessToken);
      expect(context).toMatchObject({ kind });
      if (issued.refreshToken) {
        const rotated = await auth.refresh(issued.refreshToken);
        expect(await auth.validate(rotated.accessToken)).toMatchObject({ kind });
      }
    });
  }
});

describe("AuthContext.kind in listForUser", () => {
  it("carries each credential's kind", async () => {
    const auth = new AuthCredential({ store: new CredentialStoreMemory() });
    await auth.issue("u1");
    await auth.issue("u1", { kind: "pat" });
    const kinds = (await auth.listForUser("u1")).map((c) => c.kind);
    expect(kinds.toSorted((a, b) => a.localeCompare(b))).toEqual(["pat", "session"]);
  });
});

describe("listSessions", () => {
  // WHY: the default list is the person's own sign-ins (it also counts them
  // for a concurrency limit) — a connector's token is not one of them.
  it("lists an OAuth client's token under its kind, not by default", async () => {
    const auth = new AuthCredential({ store: new CredentialStoreMemory() });
    await auth.issue("u1");
    await auth.issue("u1", tokenPolicyToIssueOptions({}, "connector"));
    // A token stored with the client binding alone.
    await auth.issue("u1", { metadata: { authzClientId: "connector" } });
    expect((await auth.listSessions("u1")).map((s) => s.kind)).toEqual([undefined]);
    const clients = await auth.listSessions("u1", { kind: "oauth-client" });
    expect(clients.map((s) => [s.kind, s.metadata?.authzClientId])).toEqual([
      ["oauth-client", "connector"],
      ["oauth-client", "connector"],
    ]);
  });
});

const bootJwt = (denylist = new DenylistStoreMemory()) =>
  new AuthCredential({
    store: new CredentialStoreJwt({ secret: SECRET, denylist }),
    refresh: { ttl: 600_000, rotation: "always" },
  });

describe("stateless store (JWT)", () => {
  it("keeps the session id across refreshes", async () => {
    const auth = bootJwt();
    const issued = await auth.issue("u1", { sessionId: "s-1" });
    const before = await auth.validate(issued.accessToken);
    const rotated = await auth.refresh(issued.refreshToken!);
    const after = await auth.validate(rotated.accessToken);
    expect(before?.sessionId).toBe("s-1");
    expect(after?.sessionId).toBe("s-1");
  });

  it("mints one pair from concurrent refreshes with the same token", async () => {
    const auth = bootJwt();
    const { refreshToken } = await auth.issue("u1");
    const results = await Promise.allSettled([1, 2, 3].map(() => auth.refresh(refreshToken!)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("refuses a token another instance consumed after this one read it", async () => {
    const denylist = new DenylistStoreMemory();
    const [here, there] = [bootJwt(denylist), bootJwt(denylist)];
    const { refreshToken } = await here.issue("u1");
    await expect(
      here.refresh(refreshToken!, {
        // Between this instance's read and its rotation, the other one redeems it.
        guard: async () => void (await there.refresh(refreshToken!)),
      }),
    ).rejects.toMatchObject({ type: "INVALID_TOKEN" });
  });

  it("a refresh that could not consume the token leaves it unused", async () => {
    const denylist = new DenylistStoreMemory();
    const auth = bootJwt(denylist);
    const { refreshToken } = await auth.issue("u1");
    const add = denylist.add.bind(denylist);
    denylist.add = () => Promise.reject(new Error("store down"));
    await expect(auth.refresh(refreshToken!)).rejects.toThrow("store down");
    denylist.add = add;
    await expect(auth.refresh(refreshToken!)).resolves.toMatchObject({ userId: "u1" });
  });
});
