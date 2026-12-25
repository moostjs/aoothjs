import { FederatedIdentityStoreMemory, UserService, UserStoreMemory } from "@aooth/user";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FederatedLoginService } from "./federated-login-service";
import type { FederatedPolicy, NormalizedProfile } from "./types";

function profile(over: Partial<NormalizedProfile> = {}): NormalizedProfile {
  return { provider: "google", subject: "sub-1", raw: { sub: "sub-1" }, ...over };
}

let users: UserService;
let fed: FederatedIdentityStoreMemory;
let clockMs: number;

beforeEach(() => {
  clockMs = 1000;
  // This suite uses `email` as the secondary login handle (the email-match
  // branch resolves a federated identity to an existing account via
  // `findByHandle(profile.email)`), so configure the store's resolved handle
  // field — mirroring what the wiring layer derives from `@aooth.user.email`.
  users = new UserService(new UserStoreMemory(undefined, { handleFields: ["email"] }), {
    clock: () => clockMs,
  });
  fed = new FederatedIdentityStoreMemory({ clock: () => clockMs });
});

function svc(policy?: FederatedPolicy): FederatedLoginService {
  return new FederatedLoginService({ users, federated: fed, policy });
}

describe("resolveUser — new account (branch 3)", () => {
  it("creates + activates + links a fresh user", async () => {
    const out = await svc().resolveUser(profile({ email: "new@x.com", displayName: "New" }));
    if (out.kind !== "created") throw new Error(`expected created, got ${out.kind}`);
    expect(out.isNew).toBe(true);

    const user = await users.getUser(out.userId);
    expect(user.account.active).toBe(true); // federated signup IS the activation

    const row = await fed.find("google", "sub-1");
    expect(row?.userId).toBe(out.userId);
    expect(row?.email).toBe("new@x.com");
    expect(row?.displayName).toBe("New");
    expect(row?.lastLoginAt).toBe(1000);
  });

  it("two first sign-ins at once end in one account, one of them as `linked`", async () => {
    const created: string[] = [];
    const createUser = users.createUser.bind(users);
    users.createUser = async (...args) => {
      const user = await createUser(...args);
      created.push(user.id);
      return user;
    };
    const p = profile({ email: "new@x.com", emailVerified: true });
    const outcomes = await Promise.all([svc().resolveUser(p), svc().resolveUser(p)]);

    const owner = (await fed.find("google", "sub-1"))!.userId;
    // Either may win.
    expect(outcomes.toSorted((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      { kind: "created", userId: owner, isNew: true },
      { kind: "linked", userId: owner, isNew: false },
    ]);
    const [other] = created.filter((id) => id !== owner);
    expect(created).toHaveLength(2);
    await expect(users.getUser(other)).rejects.toMatchObject({ type: "NOT_FOUND" });
  });

  it("does not promote the provider email to the account login handle", async () => {
    const out = await svc().resolveUser(profile({ email: "new@x.com" }));
    if (out.kind !== "created") throw new Error("expected created");
    const user = await users.getUser(out.userId);
    // `email` is a consumer-declared handle column, not on the base credential
    // type — read it structurally. The provider email must NOT be written to the
    // account login handle (it lives on the federated identity row only).
    expect((user as Record<string, unknown>).email).toBeUndefined();
  });

  // WHY: the username is a sign-in and recovery handle. An address nobody
  // proved must not become one — its real owner would later "recover" an
  // account the provider login that typed it still opens.
  it.each([
    [true, "ana@corp.test"],
    [false, "google:sub-1"],
    [undefined, "google:sub-1"],
  ])("default username with emailVerified %s is %s", async (emailVerified, username) => {
    const out = await svc().resolveUser(profile({ email: "ana@corp.test", emailVerified }));
    if (out.kind !== "created") throw new Error("expected created");
    expect((await users.getUser(out.userId)).username).toBe(username);
  });

  it("denies signup when allowSignup is false", async () => {
    const out = await svc({ allowSignup: false }).resolveUser(profile());
    expect(out).toEqual({ kind: "denied", reason: "signup-disabled" });
    expect(await fed.find("google", "sub-1")).toBeNull();
  });

  it("falls back to provider:subject when the strategy username is taken", async () => {
    await users.createUser("taken"); // occupy the desired username
    const out = await svc({ usernameStrategy: () => "taken" }).resolveUser(profile());
    if (out.kind !== "created") throw new Error("expected created");
    const user = await users.getUser(out.userId);
    expect(user.username).toBe("google:sub-1");
  });
});

// WHY: a user name wins over the email column in `findByHandle`. A new account
// named like the address of another one takes over its sign-in and its "forgot
// password": the owner sets a password on the stranger's account.
describe("resolveUser — a name by which somebody else can be found", () => {
  const stranger = profile({ email: "ana@x.com", emailVerified: true });

  it.each([
    ["the default name", { emailMatch: "create-separate" }, stranger],
    [
      "a `usernameStrategy`",
      { usernameStrategy: () => "ana@x.com" },
      profile({ email: "other@x.com" }),
    ],
  ] satisfies [string, FederatedPolicy, NormalizedProfile][])(
    "is not given to the new account (%s)",
    async (_name, policy, from) => {
      const ana = await users.createUser("ana", "Password123!", { email: "ana@x.com" });
      const out = await svc(policy).resolveUser(from);
      if (out.kind !== "created") throw new Error(`expected created, got ${out.kind}`);
      expect((await users.getUser(out.userId)).username).toBe("google:sub-1");
      expect((await users.findByHandle("ana@x.com"))?.id).toBe(ana.id);
    },
  );
});

describe("resolveUser — the app's fields of a new account", () => {
  // WHY: written afterwards, a table with a required column refused the account.
  it("are written with the account, also under the fallback username", async () => {
    await users.createUser("taken");
    vi.spyOn(users, "findByHandle").mockResolvedValue(null); // taken after the look-up
    const create = vi.spyOn(users, "createUser");
    const prepare = vi.fn(() => ({ tenantId: "t1" }));
    const out = await svc({ usernameStrategy: () => "taken" }).resolveUser(profile(), { prepare });
    if (out.kind !== "created") throw new Error(`expected created, got ${out.kind}`);
    expect(await users.getUser(out.userId)).toMatchObject({ tenantId: "t1" });
    expect(create.mock.calls.map(([, , extras]) => extras)).toEqual([
      { tenantId: "t1" },
      { tenantId: "t1" },
    ]);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("are asked for a new account only; an error leaves nothing behind", async () => {
    const create = vi.spyOn(users, "createUser");
    const prepare = vi.fn(() => Promise.reject(new Error("tenant service down")));
    await expect(svc().resolveUser(profile(), { prepare })).rejects.toThrow("tenant service down");
    expect(create).not.toHaveBeenCalled();
    expect(await fed.find("google", "sub-1")).toBeNull();

    await svc().resolveUser(profile());
    expect((await svc().resolveUser(profile(), { prepare })).kind).toBe("linked");
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});

describe("resolveUser — known identity (branch 1)", () => {
  it("returns the linked user and refreshes the snapshot on each login", async () => {
    const first = await svc().resolveUser(profile({ displayName: "Old" }));
    if (first.kind !== "created") throw new Error("expected created");

    clockMs = 2000;
    const second = await svc().resolveUser(profile({ displayName: "New", subject: "sub-1" }));
    expect(second).toEqual({ kind: "linked", userId: first.userId, isNew: false });

    const row = await fed.find("google", "sub-1");
    expect(row?.displayName).toBe("New"); // snapshot refreshed
    expect(row?.lastLoginAt).toBe(2000); // lastLoginAt advanced
  });
});

describe("resolveUser — email match (branch 2)", () => {
  async function existingUserWithEmail(email: string): Promise<string> {
    const u = await users.createUser("alice", undefined, { email });
    return u.id;
  }

  it("require-interactive-link (default) surfaces the candidate, never silently merges", async () => {
    const candidateId = await existingUserWithEmail("shared@x.com");
    const out = await svc().resolveUser(profile({ email: "shared@x.com", emailVerified: true }));
    expect(out).toEqual({ kind: "needs-link", candidateUserId: candidateId });
    expect(await fed.find("google", "sub-1")).toBeNull(); // nothing linked yet
  });

  it("auto-links when verified + trusted under auto-link-if-verified", async () => {
    const candidateId = await existingUserWithEmail("shared@x.com");
    const out = await svc({
      emailMatch: "auto-link-if-verified",
      trustEmailVerifiedFrom: ["google"],
    }).resolveUser(profile({ email: "shared@x.com", emailVerified: true }));
    expect(out).toEqual({ kind: "auto-linked", userId: candidateId, isNew: false });
    expect((await fed.find("google", "sub-1"))?.userId).toBe(candidateId);
  });

  it("falls back to needs-link when the email is not verified", async () => {
    const candidateId = await existingUserWithEmail("shared@x.com");
    const out = await svc({
      emailMatch: "auto-link-if-verified",
      trustEmailVerifiedFrom: ["google"],
    }).resolveUser(profile({ email: "shared@x.com", emailVerified: false }));
    expect(out).toEqual({ kind: "needs-link", candidateUserId: candidateId });
  });

  it("falls back to needs-link when the provider is not trusted", async () => {
    const candidateId = await existingUserWithEmail("shared@x.com");
    const out = await svc({
      emailMatch: "auto-link-if-verified",
      trustEmailVerifiedFrom: [], // google NOT trusted
    }).resolveUser(profile({ email: "shared@x.com", emailVerified: true }));
    expect(out).toEqual({ kind: "needs-link", candidateUserId: candidateId });
  });

  it("create-separate ignores the email match and creates a new account", async () => {
    const candidateId = await existingUserWithEmail("shared@x.com");
    const out = await svc({ emailMatch: "create-separate" }).resolveUser(
      profile({ email: "shared@x.com", emailVerified: true }),
    );
    if (out.kind !== "created") throw new Error("expected created");
    expect(out.userId).not.toBe(candidateId);
  });
});

// WHY: a SQL column may compare text accent-insensitively (MySQL's default
// collation), so looking up a look-alike address anyone can register and verify
// finds the account of the real one.
describe("resolveUser — a store that matches handles loosely", () => {
  const fold = (s: string) =>
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  class LooseStore extends UserStoreMemory {
    override findByHandle(handle: string) {
      return super.findByHandle(fold(handle));
    }
  }

  beforeEach(() => {
    users = new UserService(new LooseStore(), { clock: () => clockMs });
  });

  it.each([
    { emailMatch: "auto-link-if-verified", trustEmailVerifiedFrom: ["google"] },
    { emailMatch: "require-interactive-link" },
  ] satisfies FederatedPolicy[])("a look-alike email is no match ($emailMatch)", async (policy) => {
    const victim = await users.createUser("ana@example.com");
    const out = await svc(policy).resolveUser(
      profile({ email: "ana@éxample.com", emailVerified: true }),
    );
    if (out.kind !== "created") throw new Error(`expected created, got ${out.kind}`);
    expect(out.userId).not.toBe(victim.id);
  });

  it("an email that differs only in case still matches", async () => {
    const { id } = await users.createUser("ana@example.com");
    const out = await svc({
      emailMatch: "auto-link-if-verified",
      trustEmailVerifiedFrom: ["google"],
    }).resolveUser(profile({ email: "Ana@Example.com", emailVerified: true }));
    expect(out).toEqual({ kind: "auto-linked", userId: id, isNew: false });
  });
});

describe("linkIdentity — interactive link completion (§4)", () => {
  it("links a fresh identity to the authenticated user", async () => {
    const u = await users.createUser("bob");
    const row = await svc().linkIdentity({
      provider: "google",
      subject: "sub-9",
      userId: u.id,
      profile: { email: "bob@x.com" },
    });
    expect(row.userId).toBe(u.id);
    expect((await fed.find("google", "sub-9"))?.email).toBe("bob@x.com");
  });

  it("is idempotent when already linked to the same user", async () => {
    const u = await users.createUser("bob");
    const s = svc();
    await s.linkIdentity({ provider: "google", subject: "sub-9", userId: u.id });
    const again = await s.linkIdentity({ provider: "google", subject: "sub-9", userId: u.id });
    expect(again.userId).toBe(u.id);
  });

  it("rejects re-pointing an identity to a different user (confused-deputy guard)", async () => {
    const a = await users.createUser("a");
    const b = await users.createUser("b");
    const s = svc();
    await s.linkIdentity({ provider: "google", subject: "sub-9", userId: a.id });
    await expect(
      s.linkIdentity({ provider: "google", subject: "sub-9", userId: b.id }),
    ).rejects.toMatchObject({ name: "UserAuthError", type: "ALREADY_EXISTS" });
  });
});

describe("hasIdentity, isLinked", () => {
  it("follow the row: linked, another user, unlinked", async () => {
    const a = await users.createUser("a");
    const b = await users.createUser("b");
    const s = svc();
    const link = { provider: "google", subject: "sub-9", userId: a.id };
    expect(await s.isLinked(link)).toBe(false);
    await s.linkIdentity(link);
    expect(await s.isLinked(link)).toBe(true);
    expect(await s.isLinked({ ...link, userId: b.id })).toBe(false);
    expect([await s.hasIdentity(a.id), await s.hasIdentity(b.id)]).toEqual([true, false]);
    await fed.unlink("google", "sub-9");
    expect(await s.isLinked(link)).toBe(false);
    expect(await s.hasIdentity(a.id)).toBe(false);
  });
});
