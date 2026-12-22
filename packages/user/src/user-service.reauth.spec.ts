import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { UserStoreMemory } from "./store/memory";
import type { PasswordConfig } from "./types";
import { UserService } from "./user-service";

const OLD: PasswordConfig = { scryptN: 1024, scryptR: 1, scryptP: 1, keyLength: 32 };
const NEW: PasswordConfig = { ...OLD, scryptP: 2 };
const PASSWORD = "Password1!";

let store: UserStoreMemory;
let now: number;
let id: string;

const service = (password: PasswordConfig, threshold = 3) =>
  new UserService(store, { password, lockout: { threshold, duration: 60_000 }, clock: () => now });
const row = async () => (await store.findById(id))!;
const wrong = (promise: Promise<unknown>) => expect(promise).rejects;

beforeEach(async () => {
  store = new UserStoreMemory();
  now = 1_000_000;
  const users = service(OLD);
  id = (await users.createUser("alice", PASSWORD)).id;
  await users.activateAccount(id);
});

describe("a stored hash weaker than the configured cost", () => {
  it("is hashed again at the next right password, and nothing else changes", async () => {
    const users = service({ ...NEW, historyLength: 2 });
    await users.addTrustedDevice(id, { token: "t", issuedAt: 1, expiresAt: now + 1 });
    const before = await row();
    now += 5_000;
    await users.login("alice", PASSWORD);
    const after = await row();
    expect(after.password.hash).toContain("N=1024,r=1,p=2");
    expect({ ...after.password, hash: "" }).toEqual({ ...before.password, hash: "" });
    expect(after.trustedDevices).toEqual(before.trustedDevices);
    expect((await users.login("alice", PASSWORD)).user.id).toBe(id);
    expect((await row()).password.hash).toBe(after.password.hash);
  });

  it("stays after a wrong password, and when the configured cost is lower", async () => {
    const { hash } = (await row()).password;
    await wrong(service(NEW).login("alice", "nope")).toMatchObject({ type: "INVALID_CREDENTIALS" });
    expect((await row()).password.hash).toBe(hash);
    await service(NEW).login("alice", PASSWORD);
    const strong = (await row()).password.hash;
    await service(OLD).login("alice", PASSWORD);
    expect((await row()).password.hash).toBe(strong);
  });

  it("does not undo a password changed while it was hashed", async () => {
    const users = service(NEW);
    const hasher = users.getPasswordHasher();
    const hash = hasher.hash.bind(hasher);
    vi.spyOn(hasher, "hash").mockImplementationOnce(async (password) => {
      await service(NEW).setPassword(id, "Another1!");
      return hash(password);
    });
    await users.login("alice", PASSWORD);
    expect(await users.verifyPassword(id, "Another1!")).toBe(true);
    expect(await users.verifyPassword(id, PASSWORD)).toBe(false);
  });

  it("a failing re-hash does not fail the sign-in", async () => {
    const users = service(NEW);
    vi.spyOn(users.getPasswordHasher(), "hash").mockRejectedValueOnce(new Error("no memory"));
    expect((await users.login("alice", PASSWORD)).user.id).toBe(id);
  });
});

describe("reauthenticate and changePassword share the sign-in's failed count", () => {
  it("wrong passwords add up over all three and lock the account", async () => {
    const users = service(OLD);
    await wrong(users.login("alice", "nope")).toMatchObject({ type: "INVALID_CREDENTIALS" });
    await wrong(users.reauthenticate(id, "nope")).toMatchObject({ type: "INVALID_CREDENTIALS" });
    expect((await row()).account.failedLoginAttempts).toBe(2);
    await wrong(users.changePassword(id, "nope", "Another1!")).toMatchObject({
      type: "INVALID_CREDENTIALS",
      details: { lockEnds: now + 60_000 },
    });
    // Locked: not even the right password is checked, and nothing changes.
    for (const attempt of [
      () => users.reauthenticate(id, PASSWORD),
      () => users.changePassword(id, PASSWORD, "Another1!"),
      () => users.login("alice", PASSWORD),
    ]) {
      await wrong(attempt()).toMatchObject({ type: "LOCKED" });
    }
    expect(await users.verifyPassword(id, PASSWORD)).toBe(true);
    now += 60_001;
    expect((await users.reauthenticate(id, PASSWORD)).id).toBe(id);
  });

  it("a right password counts nothing and records no login", async () => {
    const users = service(OLD);
    await wrong(users.reauthenticate(id, "nope")).toMatchObject({ type: "INVALID_CREDENTIALS" });
    const { account } = await row();
    await users.reauthenticate(id, PASSWORD);
    expect((await row()).account).toEqual(account);
    await users.changePassword(id, PASSWORD, "Another1!", "Another1!");
    expect(await users.verifyPassword(id, "Another1!")).toBe(true);
  });

  it("parallel guesses check no more than the threshold; duration 0 locks for good", async () => {
    const users = service(OLD);
    const verify = vi.spyOn(users.getPasswordHasher(), "verify");
    await Promise.allSettled(
      Array.from({ length: 12 }, () => users.reauthenticate(id, "nope", { duration: 0 })),
    );
    expect(verify).toHaveBeenCalledTimes(3);
    expect((await row()).account).toMatchObject({ locked: true, lockEnds: 0 });
  });

  it("an inactive or unknown account", async () => {
    const users = service(OLD);
    await users.deactivateAccount(id);
    await wrong(users.reauthenticate(id, PASSWORD)).toMatchObject({ type: "INACTIVE" });
    await wrong(users.reauthenticate("nobody", PASSWORD)).toMatchObject({ type: "NOT_FOUND" });
  });
});
