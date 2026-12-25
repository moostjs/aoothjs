import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  Authenticator,
  b64,
  ORIGIN,
  RP_ID,
  type TestResponse,
  type Tweaks,
  UP,
} from "./passkey/__test__/authenticator";
import type { PasskeyChallenge, PasskeyConfig, PasskeyUseCounter } from "./passkey/types";
import { UserStoreMemory } from "./store/memory";
import type { UserCredentials } from "./types";
import { UserService } from "./user-service";

const passkeys: PasskeyConfig = { rpId: RP_ID, rpName: "Shop", origins: [ORIGIN] };
const password = { scryptN: 1024, scryptR: 1, scryptP: 1, keyLength: 32 };
const PASSWORD = "Password1!";
const MINUTE = 60_000;

let store: UserStoreMemory;
let users: UserService;
let uses: PasskeyUseCounter;
let now: number;
/** `alice`: active, with a password. */
let id: string;

const service = (over: object = {}) =>
  new UserService(store, { password, passkeys, clock: () => now, ...over });
const row = async (of = id) => (await store.findById(of))!;
const patch = (set: object, of = id) => store.update(of, { set });

async function account(username: string, secret?: string): Promise<string> {
  const user = await users.createUser(username, secret);
  await users.activateAccount(user.id);
  return user.id;
}

/** Add `device` to an account through the public API. */
async function add(device: Authenticator, to = id, name = "Phone", tweaks?: Tweaks) {
  const { options, challenge } = await users.passkeyAddOptions(to);
  return users.addPasskey(to, { response: device.create(options, tweaks), challenge, uses, name });
}

async function signIn(device: Authenticator, userId?: string, tweaks?: Tweaks) {
  const { options, challenge } = await users.passkeyLoginOptions(userId);
  return users.loginWithPasskey({ response: device.get(options, tweaks), challenge, uses });
}

const invalid = (reason: string) => ({
  name: "UserAuthError",
  type: "PASSKEY_INVALID",
  code: "PASSKEY_INVALID",
  details: { reason },
});

beforeEach(async () => {
  store = new UserStoreMemory();
  now = 1_000_000_000;
  const counts = new Map<string, number>();
  uses = {
    hit: async (key) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts.get(key)!;
    },
  };
  users = service();
  id = await account("alice", PASSWORD);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("config", () => {
  it.each<[string, Partial<PasskeyConfig>]>([
    ["a scheme in rpId", { rpId: "https://shop.example" }],
    ["a port in rpId", { rpId: "shop.example:3000" }],
    ["an empty rpId", { rpId: "" }],
    ["a pattern in rpId", { rpId: "*.shop.example" }],
    ["an IP address as rpId", { rpId: "192.168.1.10" }],
    ["a dot at the end of rpId", { rpId: "shop.example." }],
    ["an empty label in rpId", { rpId: "shop..example" }],
    ["no name", { rpName: "" }],
    ["no origins", { origins: [] }],
    ["an origin with a path", { origins: ["https://shop.example/"] }],
    ["an origin in capitals", { origins: ["https://Shop.example"] }],
    ["the default port written down", { origins: ["https://shop.example:443"] }],
    ["a pattern", { origins: ["https://*.shop.example"] }],
    ["no scheme", { origins: ["shop.example"] }],
    ["white space in an app's origin", { origins: ["android:apk-key-hash:7d10 "] }],
  ])("the service does not start with %s", (_name, over) => {
    expect(() => service({ passkeys: { ...passkeys, ...over } })).toThrow(/passkeys/);
  });

  it("accepts localhost, related domains and apps", () => {
    const origins = [
      "http://localhost:3000",
      "https://shop.other",
      "android:apk-key-hash:7d1043473d55bfa90e8530d35801d4e381bc69f0",
    ];
    expect(() =>
      service({ passkeys: { rpId: "localhost", rpName: "Dev", origins } }),
    ).not.toThrow();
  });

  it("without it, only the passkey methods refuse", async () => {
    users = service({ passkeys: undefined });
    await users.login("alice", PASSWORD);
    await expect(users.passkeyAddOptions(id)).rejects.toThrow(/passkeys is required/);
    await expect(users.passkeyLoginOptions()).rejects.toThrow(/passkeys is required/);
    expect(await users.listPasskeys(id)).toEqual([]);
  });
});

describe("options", () => {
  it("for adding", async () => {
    const device = new Authenticator();
    await add(device);
    const { options, challenge } = await users.passkeyAddOptions(id);
    expect(options).toEqual({
      rp: { id: RP_ID, name: "Shop" },
      user: { id: b64(id), name: "alice", displayName: "alice" },
      challenge: expect.stringMatching(/^[\w-]{43}$/),
      pubKeyCredParams: [
        { type: "public-key", alg: -8 },
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      timeout: 10 * MINUTE,
      excludeCredentials: [
        { type: "public-key", id: device.id, transports: ["internal", "hybrid"] },
      ],
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
      attestation: "none",
    });
    expect(challenge).toEqual({
      value: options.challenge,
      purpose: "add",
      userId: id,
      expiresAt: now + 10 * MINUTE,
    });
    expect(JSON.parse(JSON.stringify(challenge))).toEqual(challenge);
    await expect(users.passkeyAddOptions("nobody")).rejects.toMatchObject({ type: "NOT_FOUND" });
  });

  it("for signing in, without and with a known user", async () => {
    const device = new Authenticator();
    await add(device);
    const open = await users.passkeyLoginOptions();
    expect(open.options).toEqual({
      challenge: open.challenge.value,
      timeout: 60 * MINUTE,
      rpId: RP_ID,
      allowCredentials: [],
      userVerification: "required",
    });
    expect(open.challenge).toEqual({
      value: expect.any(String),
      purpose: "login",
      expiresAt: now + 60 * MINUTE,
    });
    const known = await users.passkeyLoginOptions(id);
    expect(known.options.allowCredentials.map((c) => c.id)).toEqual([device.id]);
    expect(known.challenge).toMatchObject({ userId: id, expiresAt: now + 10 * MINUTE });
    expect(known.challenge.value).not.toBe(open.challenge.value);
  });

  it("a known user without a passkey gets none: an empty list would mean any passkey", async () => {
    await expect(users.passkeyLoginOptions(id)).rejects.toMatchObject({
      type: "PASSKEY_NOT_FOUND",
    });
  });

  it("an id too long for a user handle is a clear error", async () => {
    const user = await users.createUser("long", PASSWORD, { id: "x".repeat(65) });
    await expect(users.passkeyAddOptions(user.id)).rejects.toThrow(/64 bytes/);
  });
});

describe("addPasskey", () => {
  it("stores the passkey, and answers without its key", async () => {
    const device = new Authenticator();
    const info = await add(device, id, "  My phone ");
    expect(info).toEqual({ id: device.id, name: "My phone", createdAt: now, synced: true });
    expect((await row()).passkeys).toEqual([
      {
        id: device.id,
        publicKey: b64(device.publicKey.export({ type: "spki", format: "der" })),
        alg: -7,
        signCount: 0,
        backedUp: true,
        transports: ["internal", "hybrid"],
        name: "My phone",
        createdAt: now,
      },
    ]);
    expect(await users.listPasskeys(id)).toEqual([info]);
  });

  it("takes the answer as JSON text, too", async () => {
    const device = new Authenticator();
    const { options, challenge } = await users.passkeyAddOptions(id);
    const response = JSON.stringify(device.create(options));
    await users.addPasskey(id, { response, challenge, uses, name: "Key" });
    expect((await users.listPasskeys(id)).map((p) => p.id)).toEqual([device.id]);
  });

  it("a challenge works once; a wrong answer does not use it up", async () => {
    const device = new Authenticator();
    const { options, challenge } = await users.passkeyAddOptions(id);
    const send = (response: TestResponse) =>
      users.addPasskey(id, { response, challenge, uses, name: "Key" });
    await expect(send(device.create(options, { flags: UP | 0x40 }))).rejects.toMatchObject(
      invalid("user-verified"),
    );
    const response = device.create(options);
    await send(response);
    await expect(send(response)).rejects.toMatchObject({ type: "PASSKEY_EXPIRED" });
    // Also not to bring back a passkey that was removed.
    await users.removePasskey(id, device.id);
    await expect(send(response)).rejects.toMatchObject({ type: "PASSKEY_EXPIRED" });
    expect(await users.listPasskeys(id)).toEqual([]);
  });

  it("refuses a challenge that is late, lost, of another account or for signing in", async () => {
    const bob = await account("bob", PASSWORD);
    const device = new Authenticator();
    const { options, challenge } = await users.passkeyAddOptions(id);
    const response = device.create(options);
    const send = (to: string, over?: PasskeyChallenge) =>
      users.addPasskey(to, { response, challenge: over, uses, name: "Key" });
    await expect(send(bob, challenge)).rejects.toMatchObject(invalid("challenge"));
    await expect(send(id, { ...challenge, purpose: "login" })).rejects.toMatchObject(
      invalid("challenge"),
    );
    const { userId: _, ...nobodys } = challenge;
    await expect(send(id, nobodys)).rejects.toMatchObject(invalid("challenge"));
    await expect(send(id, undefined)).rejects.toMatchObject({ type: "PASSKEY_EXPIRED" });
    await expect(send(id, { ...challenge, value: undefined as never })).rejects.toMatchObject({
      type: "PASSKEY_EXPIRED",
    });
    now += 10 * MINUTE;
    await expect(send(id, challenge)).rejects.toMatchObject({ type: "PASSKEY_EXPIRED" });
    now -= 1;
    await send(id, challenge);
  });

  // The holder of a link that no longer counts must not leave a way in behind.
  describe("an invited account", () => {
    const device = new Authenticator();
    let answer: { response: unknown; challenge: PasskeyChallenge; uses: PasskeyUseCounter };

    beforeEach(async () => {
      id = (await users.createUser("invited")).id;
      await patch({ account: { pendingInvitation: true, inviteNonce: "n1" } });
      const { options, challenge } = await users.passkeyAddOptions(id);
      answer = { response: device.create(options), challenge, uses };
    });

    it("can get one while its link is current", async () => {
      await users.addPasskey(id, { ...answer, name: "Phone" });
      expect(await users.listPasskeys(id)).toHaveLength(1);
    });

    it.each<[string, () => Promise<unknown>]>([
      ["re-issued", () => users.refreshInvitation(id, { account: { inviteNonce: "n2" } })],
      ["claimed by another run", () => users.claimInvitation(id, "n1", "c1", "Password2!")],
      ["accepted", () => users.acceptInvitation(id, "n1")],
    ])("gets none once the invite was %s in between", async (_name, change) => {
      await change();
      await expect(users.addPasskey(id, { ...answer, name: "Phone" })).rejects.toMatchObject(
        invalid("challenge"),
      );
      expect(await users.listPasskeys(id)).toEqual([]);
    });

    it("an invite of an old version, without a link marker, works too", async () => {
      await patch({ account: { inviteNonce: null as unknown as string } });
      const { options, challenge } = await users.passkeyAddOptions(id);
      const old = { response: new Authenticator().create(options), challenge, uses, name: "" };
      await users.addPasskey(id, old);
      expect(await users.listPasskeys(id)).toHaveLength(1);
    });
  });

  it("the same passkey twice, and more than 20", async () => {
    const device = new Authenticator();
    await add(device);
    await expect(add(device)).rejects.toMatchObject({ type: "PASSKEY_ALREADY_ADDED" });
    const [one] = (await row()).passkeys!;
    const many = Array.from({ length: 19 }, (_, i) => ({ ...one, id: `id-${i}` }));
    await patch({ passkeys: many });
    const late = await users.passkeyAddOptions(id);
    await add(device);
    await expect(users.passkeyAddOptions(id)).rejects.toMatchObject({
      type: "PASSKEY_LIMIT_REACHED",
    });
    const response = new Authenticator().create(late.options);
    await expect(
      users.addPasskey(id, { response, challenge: late.challenge, uses, name: "" }),
    ).rejects.toMatchObject({ type: "PASSKEY_LIMIT_REACHED" });
    expect((await row()).passkeys).toHaveLength(20);
  });

  it("adds at once, next to other writes of the row, lose nothing", async () => {
    const devices = Array.from({ length: 5 }, () => new Authenticator());
    await Promise.all([
      ...devices.map((device, i) => add(device, id, `Key ${i}`)),
      users.recordLogin(id),
      users.addMfaMethod(id, { name: "email", value: "a@x.test", confirmed: true }),
    ]);
    const user = await row();
    expect(user.passkeys!.map((p) => p.id).toSorted()).toEqual(devices.map((d) => d.id).toSorted());
    expect(user.account.lastLogin).toBe(now);
    expect(user.mfa.methods).toHaveLength(1);
  });

  it("the first factor empties the trusted devices, a later one does not", async () => {
    const device = { token: "t", issuedAt: now, expiresAt: now + 1 };
    await users.addTrustedDevice(id, device);
    await add(new Authenticator());
    expect(await users.listTrustedDevices(id)).toEqual([]);
    await users.addTrustedDevice(id, device);
    await add(new Authenticator());
    expect(await users.listTrustedDevices(id)).toEqual([device]);

    const bob = await account("bob", PASSWORD);
    await users.addMfaMethod(bob, { name: "email", value: "b@x.test", confirmed: true });
    await users.addTrustedDevice(bob, device);
    await add(new Authenticator(), bob);
    expect(await users.listTrustedDevices(bob)).toEqual([device]);
  });
});

describe("loginWithPasskey", () => {
  let device: Authenticator;
  beforeEach(async () => {
    device = new Authenticator();
    await add(device);
    now += MINUTE;
  });

  it("signs in without a name, stamps the sign-in and the passkey", async () => {
    await patch({ account: { failedLoginAttempts: 2 } });
    const result = await signIn(device);
    expect(result).toMatchObject({
      user: { id, username: "alice", account: { lastLogin: now, failedLoginAttempts: 0 } },
      mfaRequired: false,
      firstLogin: true,
      signCountWentBack: false,
      passkey: { id: device.id, name: "Phone", synced: true, lastUsedAt: now },
    });
    expect(result.user).toEqual({ ...(await row()), version: result.user.version });
    expect((await signIn(device)).firstLogin).toBe(false);
  });

  it("also counts as two factors for an account with other factors", async () => {
    await users.addMfaMethod(id, { name: "email", value: "a@x.test", confirmed: true });
    expect((await signIn(device)).mfaRequired).toBe(false);
  });

  it("recordLogin: false checks and saves the use, and records no sign-in", async () => {
    await patch({ account: { failedLoginAttempts: 2 } });
    const { options, challenge } = await users.passkeyLoginOptions(id);
    const response = device.get(options);
    const result = await users.loginWithPasskey(
      { response, challenge, uses },
      { recordLogin: false },
    );
    expect(result.firstLogin).toBe(true);
    const user = await row();
    expect(user.account).toMatchObject({ lastLogin: 0, failedLoginAttempts: 2 });
    expect(user.passkeys![0].lastUsedAt).toBe(now);
  });

  it("a known user: with the browser's user handle, without it, and not with another's", async () => {
    await signIn(device, id);
    await signIn(device, id, { userHandle: null });
    const bob = await account("bob", PASSWORD);
    const bobs = new Authenticator();
    await add(bobs, bob);
    await expect(signIn(bobs, id)).rejects.toMatchObject(invalid("challenge"));
    await expect(signIn(bobs, id, { userHandle: null })).rejects.toMatchObject(invalid("unknown"));
    await expect(signIn(device, id, { userHandle: b64(bob) })).rejects.toMatchObject(
      invalid("challenge"),
    );
  });

  it("without a known user the browser must name one, and the passkey must be that user's", async () => {
    const bob = await account("bob", PASSWORD);
    await expect(signIn(device, undefined, { userHandle: null })).rejects.toMatchObject(
      invalid("unknown"),
    );
    await expect(signIn(device, undefined, { userHandle: b64(bob) })).rejects.toMatchObject(
      invalid("unknown"),
    );
    await expect(signIn(device, undefined, { userHandle: b64("nobody") })).rejects.toMatchObject(
      invalid("unknown"),
    );
    // The handle of one user with the credential id of another's passkey.
    const bobs = new Authenticator();
    await add(bobs, bob);
    const forged = new Authenticator(-7, device.credentialId);
    forged.userHandle = b64(id);
    await expect(signIn(forged)).rejects.toMatchObject(invalid("signature"));
  });

  // WHY: a database may compare text loosely; the row it finds can be somebody else's.
  it.each([
    ["a NUL character", "a\0b"],
    ["more than 64 bytes", "ä".repeat(33)],
  ])("a user handle with %s is refused before the store is asked", async (_name, handle) => {
    const device = new Authenticator();
    const { options, challenge } = await users.passkeyLoginOptions();
    const response = device.get(options);
    response.response.userHandle = b64(Buffer.from(handle));
    const find = vi.spyOn(store, "findById");
    await expect(users.loginWithPasskey({ response, challenge, uses })).rejects.toMatchObject(
      invalid("format"),
    );
    expect(find).not.toHaveBeenCalled();
  });

  it("a user that the store finds for another id is not that user", async () => {
    const alice = await row();
    vi.spyOn(store, "findById").mockResolvedValue(alice);
    await expect(
      signIn(device, undefined, { userHandle: b64(id.toUpperCase() + " ") }),
    ).rejects.toMatchObject(invalid("unknown"));
  });

  it("an answer works once, also when sent twice at once", async () => {
    const { options, challenge } = await users.passkeyLoginOptions();
    const response = device.get(options);
    const send = () => users.loginWithPasskey({ response, challenge, uses });
    const results = await Promise.allSettled([send(), send(), send()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") expect(r.reason).toMatchObject({ type: "PASSKEY_EXPIRED" });
    }
    await expect(send()).rejects.toMatchObject({ type: "PASSKEY_EXPIRED" });
  });

  it("the used challenge is remembered for longer than it is valid, under a hashed key", async () => {
    const hit = vi.spyOn(uses, "hit");
    const { options, challenge } = await users.passkeyLoginOptions();
    now += 5 * MINUTE;
    await users.loginWithPasskey({ response: device.get(options), challenge, uses });
    expect(hit).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^passkey:[\w-]{43}$/),
      56 * MINUTE,
    );
    expect(hit.mock.calls[0][0]).not.toContain(challenge.value);
  });

  it("refuses a challenge that is late, or was made for adding", async () => {
    const { options, challenge } = await users.passkeyLoginOptions();
    const response = device.get(options);
    const send = (over: PasskeyChallenge) =>
      users.loginWithPasskey({ response, challenge: over, uses });
    await expect(send({ ...challenge, purpose: "add" })).rejects.toMatchObject(
      invalid("challenge"),
    );
    await expect(send({ ...challenge, expiresAt: Number.NaN })).rejects.toMatchObject({
      type: "PASSKEY_EXPIRED",
    });
    now += 60 * MINUTE;
    await expect(send(challenge)).rejects.toMatchObject({ type: "PASSKEY_EXPIRED" });
  });

  it("another origin or RP ID, no user verification", async () => {
    await expect(
      signIn(device, undefined, { origin: "https://evil.example" }),
    ).rejects.toMatchObject(invalid("origin"));
    await expect(signIn(device, undefined, { rpId: "evil.example" })).rejects.toMatchObject(
      invalid("rp-id"),
    );
    await expect(signIn(device, undefined, { flags: UP })).rejects.toMatchObject(
      invalid("user-verified"),
    );
  });

  // WHY: nobody can guess a passkey, and counting would let a stranger lock an account.
  it("a refused passkey counts nothing towards the lock", async () => {
    const before = await row();
    for (let i = 0; i < 15; i++) {
      await expect(signIn(device, undefined, { flags: UP })).rejects.toThrow();
    }
    expect(await row()).toEqual(before);
  });

  describe("accounts that may not sign in", () => {
    it.each<[string, object, object]>([
      ["inactive", { active: false }, { type: "INACTIVE" }],
      ["invited", { active: false, pendingInvitation: true }, { type: "INACTIVE" }],
      [
        "locked by an administrator",
        { locked: true, lockReason: "fraud", lockEnds: 0 },
        { type: "LOCKED", details: { reason: "fraud", lockEnds: 0 } },
      ],
      ["locked for some time", { locked: true, lockEnds: 2_000_000_000 }, { type: "LOCKED" }],
    ])("%s", async (_name, change, error) => {
      await patch({ account: change });
      const before = await row();
      await expect(signIn(device)).rejects.toMatchObject(error);
      expect(await row()).toEqual(before);
      // Only the owner of the passkey learns it.
      await expect(signIn(device, undefined, { flags: UP })).rejects.toMatchObject(
        invalid("user-verified"),
      );
    });

    it("a lock that has ended is lifted", async () => {
      const lock = { locked: true, lockReason: "x", lockEnds: now - 1, failedLoginAttempts: 10 };
      const lifted = { locked: false, lockReason: "", lockEnds: 0, failedLoginAttempts: 0 };
      await patch({ account: lock });
      const { options, challenge } = await users.passkeyLoginOptions();
      const answer = { response: device.get(options), challenge, uses };
      const result = await users.loginWithPasskey(answer, { recordLogin: false });
      expect((await row()).account).toMatchObject({ ...lifted, lastLogin: 0 });
      expect(result.user.account).toMatchObject(lifted);
      await patch({ account: lock });
      await signIn(device);
      expect((await row()).account).toMatchObject({ ...lifted, lastLogin: now });
    });

    // WHY: between the check of the signature and the write, somebody else may write.
    it("deactivated or removed while the sign-in runs", async () => {
      const interrupted = async (change: () => Promise<unknown>) => {
        const { options, challenge } = await users.passkeyLoginOptions();
        const slow: PasskeyUseCounter = {
          hit: async () => {
            await change();
            return 1;
          },
        };
        return users.loginWithPasskey({ response: device.get(options), challenge, uses: slow });
      };
      await expect(interrupted(() => users.removePasskey(id, device.id))).rejects.toMatchObject(
        invalid("unknown"),
      );
      await add(device);
      await expect(interrupted(() => users.deactivateAccount(id))).rejects.toMatchObject({
        type: "INACTIVE",
      });
    });
  });

  it("saves the counter and the sync state; a counter that goes back is a warning, no refusal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const use = async (signCount: number, tweaks: Tweaks = {}) =>
      (await signIn(device, undefined, { signCount, ...tweaks })).signCountWentBack;
    expect(await use(0)).toBe(false);
    expect(await use(7, { flags: 0x05 })).toBe(false);
    expect((await row()).passkeys![0]).toMatchObject({ signCount: 7, backedUp: false });
    expect(warn).not.toHaveBeenCalled();
    expect(await use(7)).toBe(true);
    expect(await use(3)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain(id);
    expect((await row()).passkeys![0].signCount).toBe(3);
    expect(await use(4)).toBe(false);
    expect(await use(0)).toBe(true);
  });

  it("sign-ins at once, with an add between them, lose nothing", async () => {
    const second = new Authenticator();
    await add(second);
    const third = new Authenticator();
    now += MINUTE;
    await Promise.all([signIn(device), signIn(second), signIn(device), add(third), signIn(second)]);
    const list = await users.listPasskeys(id);
    expect(list.map((p) => [p.id, p.lastUsedAt])).toEqual([
      [device.id, now],
      [second.id, now],
      [third.id, undefined],
    ]);
  });
});

describe("rename and remove", () => {
  it("renames one passkey", async () => {
    const [a, b] = [new Authenticator(), new Authenticator()];
    await add(a, id, "A");
    await add(b, id, "B");
    await users.renamePasskey(id, b.id, " Laptop\n");
    expect((await users.listPasskeys(id)).map((p) => p.name)).toEqual(["A", "Laptop"]);
    await expect(users.renamePasskey(id, "other", "X")).rejects.toMatchObject({
      type: "PASSKEY_NOT_FOUND",
    });
  });

  it("a name is at most 100 characters, and never empty", async () => {
    const device = new Authenticator();
    await add(device, id, "   ");
    const name = async () => (await users.listPasskeys(id))[0].name;
    expect(await name()).toBe("Passkey");
    await users.renamePasskey(id, device.id, "👩‍💻".repeat(100));
    expect(Array.from(await name())).toHaveLength(100);
    await users.renamePasskey(id, device.id, { $ne: "" } as never);
    expect(await name()).toBe("Passkey");
  });

  it("control characters and half characters are left out of a name", async () => {
    const { id: passkeyId } = await add(new Authenticator(), id, " My\u0000\u001b\n phone\ud83d ");
    expect((await users.listPasskeys(id))[0].name).toBe("My phone");
    await users.renamePasskey(id, passkeyId, "\u0007\udc00");
    expect((await users.listPasskeys(id))[0].name).toBe("Passkey");
  });

  it("can be the default factor while the account has one", async () => {
    await expect(users.setDefaultMfaMethod(id, "passkey")).rejects.toMatchObject({
      type: "MFA_NOT_CONFIGURED",
    });
    const first = await add(new Authenticator());
    const second = await add(new Authenticator());
    await users.setDefaultMfaMethod(id, "passkey");
    await users.removePasskey(id, first.id);
    expect((await row()).mfa.defaultMethod).toBe("passkey");
    await users.removePasskey(id, second.id);
    expect((await row()).mfa.defaultMethod).toBe("");
  });

  it("a rule of the caller decides on the row that is written", async () => {
    const first = await add(new Authenticator());
    const second = await add(new Authenticator());
    const unless = (user: UserCredentials) => user.passkeys!.length < 2;
    const both = [first, second].map((p) => users.removePasskey(id, p.id, { unless }));
    expect((await Promise.all(both)).filter(Boolean)).toHaveLength(1);
    expect(await users.listPasskeys(id)).toHaveLength(1);
  });

  it("removes one; the last one, too, when the account has a password", async () => {
    const [a, b] = [new Authenticator(), new Authenticator()];
    await add(a);
    await add(b);
    expect(await users.removePasskey(id, a.id)).toBe(true);
    expect(await users.removePasskey(id, a.id)).toBe(false);
    expect(await users.removePasskey(id, b.id)).toBe(true);
    expect((await row()).passkeys).toEqual([]);
    await expect(signIn(b)).rejects.toMatchObject(invalid("unknown"));
    await expect(users.removePasskey("nobody", a.id)).rejects.toMatchObject({ type: "NOT_FOUND" });
  });

  describe("an account without a password of its own", () => {
    let carol: string;
    let a: Authenticator;
    let b: Authenticator;
    beforeEach(async () => {
      carol = await account("carol");
      [a, b] = [new Authenticator(), new Authenticator()];
      await add(a, carol);
      await add(b, carol);
    });

    it("keeps its last passkey, unless the caller knows another way in", async () => {
      expect(await users.removePasskey(carol, a.id)).toBe(true);
      await expect(users.removePasskey(carol, b.id)).rejects.toMatchObject({
        type: "LAST_SIGN_IN_METHOD",
      });
      expect(await users.removePasskey(carol, "other")).toBe(false);
      expect(await users.listPasskeys(carol)).toHaveLength(1);
      expect(await users.removePasskey(carol, b.id, { hasOtherSignIn: true })).toBe(true);
    });

    it("two removals at once leave one", async () => {
      const results = await Promise.allSettled(
        [a, b].map((device) => users.removePasskey(carol, device.id)),
      );
      expect(results.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
      expect(await users.listPasskeys(carol)).toHaveLength(1);
    });
  });
});

describe("other changes of the account", () => {
  it("a password alone is not enough for an account whose only factor is a passkey", async () => {
    expect((await users.login("alice", PASSWORD)).mfaRequired).toBe(false);
    await add(new Authenticator());
    expect((await users.login("alice", PASSWORD)).mfaRequired).toBe(true);
  });

  it("a new password keeps the passkeys", async () => {
    const device = new Authenticator();
    await add(device);
    await users.setPassword(id, "Another1!");
    await users.changePassword(id, "Another1!", "Third1!");
    expect((await signIn(device)).user.id).toBe(id);
  });

  // WHY: whoever used the replaced link may have added a passkey of their own.
  it.each([true, false])("a re-issued invite drops them (password set: %s)", async (claimed) => {
    const { id: invited } = await users.createUser("dave");
    await patch({ account: { pendingInvitation: true, inviteNonce: "n1" } }, invited);
    if (claimed) await users.claimInvitation(invited, "n1", "n2", PASSWORD);
    await add(new Authenticator(), invited);
    await users.refreshInvitation(invited, { account: { inviteNonce: "n3" } });
    expect((await row(invited)).passkeys).toEqual([]);
  });

  it("an account without passkeys never gets the column", async () => {
    const seen: (keyof UserCredentials)[] = [];
    const update = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementation((of, change) => {
      seen.push(...(Object.keys(change.set ?? {}) as (keyof UserCredentials)[]));
      return update(of, change);
    });
    const { id: invited } = await users.createUser("dave");
    await patch({ account: { pendingInvitation: true } }, invited);
    await users.claimInvitation(invited, undefined, "n2", PASSWORD);
    await users.refreshInvitation(invited, {});
    await users.login("alice", PASSWORD);
    expect(await users.removePasskey(id, "none")).toBe(false);
    expect(seen).not.toContain("passkeys");
  });
});
