import { beforeEach, describe, expect, it } from "vite-plus/test";

import { hashRecoveryCode } from "./mfa/recovery-codes";
import { generateTotpSecret } from "./mfa/totp";
import { Authenticator, ORIGIN, RP_ID } from "./passkey/__test__/authenticator";
import { UserStoreMemory } from "./store/memory";
import { UserService } from "./user-service";

const passkeys = { rpId: RP_ID, rpName: "Shop", origins: [ORIGIN] };
const password = { scryptN: 1024, scryptR: 1, scryptP: 1, keyLength: 32 };
const PASSWORD = "Password1!";
const uses = { hit: async () => 1 };
const invalid = { type: "MFA_INVALID" };
const none = { type: "MFA_NOT_CONFIGURED" };

let store: UserStoreMemory;
let users: UserService;
let id: string;

const service = (over: object = {}) =>
  new UserService(store, { password, passkeys, recoveryCodes: true, ...over });
const row = async (of = id) => (await store.findById(of))!;
const totp = (confirmed = true) => ({ name: "totp", value: generateTotpSecret(), confirmed });
async function addPasskey(to = id) {
  const device = new Authenticator();
  const { options, challenge } = await users.passkeyAddOptions(to);
  await users.addPasskey(to, { response: device.create(options), challenge, uses, name: "" });
  return device.id;
}

beforeEach(async () => {
  store = new UserStoreMemory();
  users = service();
  id = (await users.createUser("alice", PASSWORD)).id;
  await users.activateAccount(id);
});

describe("a list", () => {
  beforeEach(() => users.addMfaMethod(id, totp()));

  it("has 10 different codes that are easy to type; the account keeps hashes only", async () => {
    const codes = await users.createRecoveryCodes(id);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes)
      expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/);
    const stored = (await row()).recoveryCodes!;
    expect(stored).toEqual(codes.map((code) => hashRecoveryCode(id, code)));
    for (const code of codes) expect(JSON.stringify(await row())).not.toContain(code);
  });

  it("the same code of another user has another hash", () => {
    expect(hashRecoveryCode("a", "0000")).not.toBe(hashRecoveryCode("b", "0000"));
  });

  it("each code works once, however it is typed", async () => {
    const codes = await users.createRecoveryCodes(id);
    expect(await users.verifyRecoveryCode(id, codes[0])).toBe(9);
    await expect(users.verifyRecoveryCode(id, codes[0])).rejects.toMatchObject(invalid);
    const typed = ` ${codes[1].toLowerCase().replaceAll("-", " ")}`;
    expect(await users.verifyRecoveryCode(id, typed)).toBe(8);
    const lookalikes = codes[2].replaceAll("0", "o").replaceAll("1", "l");
    expect(await users.verifyRecoveryCode(id, lookalikes)).toBe(7);
  });

  it("two at once with one code: one passes", async () => {
    const [code] = await users.createRecoveryCodes(id);
    const all = Array.from({ length: 5 }, () => users.verifyRecoveryCode(id, code));
    const done = await Promise.allSettled(all);
    expect(done.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await row()).recoveryCodes).toHaveLength(9);
  });

  it("two at once with two codes: both pass", async () => {
    const [one, two] = await users.createRecoveryCodes(id);
    const left = [users.verifyRecoveryCode(id, one), users.verifyRecoveryCode(id, two)];
    expect(new Set(await Promise.all(left))).toEqual(new Set([8, 9]));
  });

  it("a new list ends the old one", async () => {
    const [old] = await users.createRecoveryCodes(id);
    const [fresh] = await users.createRecoveryCodes(id);
    await expect(users.verifyRecoveryCode(id, old)).rejects.toMatchObject(invalid);
    expect(await users.verifyRecoveryCode(id, fresh)).toBe(9);
  });

  it("a code of another account does not work", async () => {
    const { id: bob } = await users.createUser("bob", PASSWORD);
    await users.activateAccount(bob);
    await users.addMfaMethod(bob, totp());
    const [code] = await users.createRecoveryCodes(bob);
    await users.createRecoveryCodes(id);
    await expect(users.verifyRecoveryCode(id, code)).rejects.toMatchObject(invalid);
  });

  it.each([undefined, null, 7, {}, [], ""])("%j is no code", async (value) => {
    await users.createRecoveryCodes(id);
    await expect(users.verifyRecoveryCode(id, value as never)).rejects.toMatchObject(invalid);
  });
});

describe("guessing", () => {
  it("counts together with wrong passwords, and locks", async () => {
    users = service({ lockout: { threshold: 4, duration: 60_000 } });
    await users.addMfaMethod(id, totp());
    const [code] = await users.createRecoveryCodes(id);
    await expect(users.login("alice", "wrong")).rejects.toThrow();
    const wrong = () => users.verifyRecoveryCode(id, "0000-0000-0000-0000");
    await expect(wrong()).rejects.toMatchObject(invalid);
    // The right password is no way to start the count over.
    await users.login("alice", PASSWORD);
    await expect(wrong()).rejects.toMatchObject(invalid);
    await expect(wrong()).rejects.toMatchObject({ details: { lockEnds: expect.any(Number) } });
    await expect(users.verifyRecoveryCode(id, code)).rejects.toMatchObject({ type: "LOCKED" });
    expect((await row()).recoveryCodes).toHaveLength(10);
  });

  it("many at once get no more tries than one after the other", async () => {
    users = service({ lockout: { threshold: 3, duration: 60_000 } });
    await users.addMfaMethod(id, totp());
    await users.createRecoveryCodes(id);
    const tries = Array.from({ length: 12 }, () => users.verifyRecoveryCode(id, "nope"));
    const types = (await Promise.allSettled(tries)).map((r) => (r as any).reason.type);
    expect(types.filter((t) => t === "MFA_INVALID")).toHaveLength(3);
  });

  it("a right one starts the count over", async () => {
    await users.addMfaMethod(id, totp());
    const [code] = await users.createRecoveryCodes(id);
    await expect(users.verifyRecoveryCode(id, "nope")).rejects.toThrow();
    await users.verifyRecoveryCode(id, code);
    expect((await row()).account.failedLoginAttempts).toBe(0);
  });
});

describe("codes are no second factor of their own", () => {
  it("an account without a factor cannot have or use any", async () => {
    await expect(users.createRecoveryCodes(id)).rejects.toMatchObject(none);
    await users.addMfaMethod(id, totp(false));
    await expect(users.createRecoveryCodes(id)).rejects.toMatchObject(none);
    // Put there past the service, or left by a write of the app's own.
    const code = "7K2M-QX4T-9B0R-HZ5E";
    await store.update(id, { set: { recoveryCodes: [hashRecoveryCode(id, code)] } });
    expect((await users.login("alice", PASSWORD)).mfaRequired).toBe(false);
    await expect(users.verifyRecoveryCode(id, code)).rejects.toMatchObject(none);
  });

  it("…nor revive old ones with a new first factor", async () => {
    const code = "7K2M-QX4T-9B0R-HZ5E";
    await store.update(id, { set: { recoveryCodes: [hashRecoveryCode(id, code)] } });
    await users.addMfaMethod(id, totp());
    expect((await row()).recoveryCodes).toEqual([]);
    await store.update(id, { set: { mfa: { methods: [] }, recoveryCodes: ["x"] } });
    await addPasskey();
    expect((await row()).recoveryCodes).toEqual([]);
  });

  it("they go with the last factor, not before", async () => {
    await users.addMfaMethod(id, totp());
    const passkey = await addPasskey();
    await users.createRecoveryCodes(id);
    await users.addMfaMethod(id, { name: "email", value: "a@x.example", confirmed: true });
    await users.removeMfaMethod(id, "email");
    await users.removeMfaMethod(id, "totp");
    expect((await row()).recoveryCodes).toHaveLength(10);
    await users.removePasskey(id, passkey);
    expect((await row()).recoveryCodes).toEqual([]);

    await users.addMfaMethod(id, totp());
    await users.createRecoveryCodes(id);
    await users.removeMfaMethod(id, "totp");
    expect((await row()).recoveryCodes).toEqual([]);
  });

  it("one added next to a passkey leaves them", async () => {
    await addPasskey();
    await users.createRecoveryCodes(id);
    await users.addMfaMethod(id, totp());
    expect((await row()).recoveryCodes).toHaveLength(10);
  });

  it("an invite sent again drops those of the earlier link", async () => {
    await store.update(id, { set: { account: { pendingInvitation: true } } });
    await users.addMfaMethod(id, totp());
    await users.createRecoveryCodes(id);
    await users.refreshInvitation(id, { account: { inviteNonce: "next" } });
    expect((await row()).recoveryCodes).toEqual([]);
  });

  it("a new password leaves them, as it does the factors", async () => {
    await users.addMfaMethod(id, totp());
    await users.createRecoveryCodes(id);
    await users.setPassword(id, "Another-Password1!");
    expect((await row()).recoveryCodes).toHaveLength(10);
  });
});

it("a user without codes gets no column written", async () => {
  await users.addMfaMethod(id, totp());
  await users.removeMfaMethod(id, "totp");
  expect(await row()).not.toHaveProperty("recoveryCodes");
});

it("without the option there are none, and existing ones are not accepted", async () => {
  await users.addMfaMethod(id, totp());
  const [code] = await users.createRecoveryCodes(id);
  users = service({ recoveryCodes: false });
  await expect(users.createRecoveryCodes(id)).rejects.toThrow("config.recoveryCodes");
  await expect(users.verifyRecoveryCode(id, code)).rejects.toThrow("config.recoveryCodes");
});
