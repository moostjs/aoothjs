import { AtscriptDbTable } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { Authenticator, ORIGIN, RP_ID } from "../../passkey/__test__/authenticator";
import type { PasskeyUseCounter } from "../../passkey/types";
import { UserService } from "../../user-service";
import { UsersStoreAtscriptDb } from "../index";
// The SHIPPED model (not a fixture copy): its optional `account.*` leaves are
// nullable columns, which SQLite reads back as `null` when unset.
import { AoothUserCredentials } from "../user-credentials.as";
import { ShopUser } from "./fixtures/shop-user.as";

/**
 * SQL engines read an unset column back as `null` (Mongo omits the key). The
 * store drops `null` from aooth's optional paths, so a pre-0.2 pending invite
 * (no `account.inviteNonce`) reads as "no marker", not as a different one.
 */
describe("UsersStoreAtscriptDb — integration against real SQLite", () => {
  let driver: BetterSqlite3Driver;
  let store: UsersStoreAtscriptDb;
  let users: UserService;

  beforeEach(async () => {
    driver = new BetterSqlite3Driver(":memory:");
    const table = new AtscriptDbTable(AoothUserCredentials, new SqliteAdapter(driver));
    await table.ensureTable();
    await table.syncIndexes();
    store = new UsersStoreAtscriptDb({ table });
    users = new UserService(store);
  });

  afterEach(() => {
    driver.close();
  });

  /** A pending invite as written before 0.2 — no `inviteNonce` on the row. */
  async function legacyInvite(username: string): Promise<string> {
    const created = await users.createUser(username);
    await store.update(created.id, { set: { account: { pendingInvitation: true } } });
    return created.id;
  }

  // WHY: a JSON body can hold `{ "$ne": "" }` where a name or an id is expected. In a
  // filter it is a condition: it signed in a user nobody named and deleted all accounts.
  it.each([{ $ne: "zz" }, { $regex: "." }, ["ana"], null, undefined, 0] as unknown as string[])(
    "a key that is no text finds no account: %j",
    async (key) => {
      const { id } = await users.createUser("ana", "Password1");
      await users.activateAccount(id);
      expect(await store.exists(key)).toBe(false);
      expect(await store.findById(key)).toBeNull();
      expect(await store.findByHandle(key)).toBeNull();
      expect(await store.findByIdentifier(key)).toBeNull();
      await expect(users.login(key, "Password1")).rejects.toMatchObject({ type: "NOT_FOUND" });
      expect(await store.update(key, { set: { username: "eve" } })).toBe(false);
      expect(await store.delete(key)).toBe(false);
      expect((await store.findById(id))?.username).toBe("ana");
    },
  );

  it("reads unset optional paths back as absent, not null", async () => {
    const id = await legacyInvite("legacy@x.test");
    for (const user of [
      await store.findById(id),
      await store.findByHandle("legacy@x.test"),
      await store.findByIdentifier(id),
    ]) {
      expect(user?.account.pendingInvitation).toBe(true);
      for (const field of ["invitedBy", "inviteContext", "inviteNonce", "verifiedEmail"]) {
        expect(user?.account).not.toHaveProperty(field);
      }
      expect(user).not.toHaveProperty("trustedDevices");
      expect(user).not.toHaveProperty("seenDevices");
      expect(user).not.toHaveProperty("passkeys");
      expect(user).not.toHaveProperty("recoveryCodes");
    }
  });

  it("a pre-0.2 pending invite (NULL inviteNonce) accepts from a run without a marker", async () => {
    const id = await legacyInvite("legacy@x.test");
    expect(await users.acceptInvitation(id, undefined)).toBe(true);
    expect((await store.findById(id))?.account.pendingInvitation).toBe(false);
  });

  // WHY: the invite flow hands `account.inviteContext` back to
  // `duplicateInviteCheck` as `pending.app` — the SQL column must carry the
  // JSON text verbatim, unset it on `null` (a re-invite without app context)
  // and drop it with `invitedBy` when the invite is accepted.
  it("round-trips account.inviteContext; null and acceptance unset it", async () => {
    const id = await legacyInvite("ctx@x.test");
    const context = JSON.stringify({ householdId: "h-1", scope: { team: "t-1" } });
    await store.update(id, {
      set: { account: { inviteNonce: "n-1", invitedBy: "issuer-1", inviteContext: context } },
    });
    expect((await store.findById(id))?.account.inviteContext).toBe(context);

    await store.update(id, { set: { account: { inviteContext: null as unknown as string } } });
    expect((await store.findById(id))?.account).not.toHaveProperty("inviteContext");

    await store.update(id, { set: { account: { inviteContext: context } } });
    expect(await users.acceptInvitation(id, "n-1")).toBe(true);
    const accepted = (await store.findById(id))!;
    expect(accepted.account.pendingInvitation).toBe(false);
    expect(accepted.account.inviteNonce).toBe("n-1");
    expect(accepted.account).not.toHaveProperty("inviteContext");
    expect(accepted.account).not.toHaveProperty("invitedBy");
  });

  it("a re-invite (a real marker) still refuses an older or unmarked link", async () => {
    const id = await legacyInvite("legacy@x.test");
    await store.update(id, { set: { account: { inviteNonce: "newer" } } });
    expect(await users.acceptInvitation(id, undefined)).toBe(false);
    expect(await users.acceptInvitation(id, "older")).toBe(false);
    expect(await users.acceptInvitation(id, "newer")).toBe(true);
  });

  it("round-trips recovery codes: make, use up, drop with the last factor", async () => {
    users = new UserService(store, { recoveryCodes: true });
    const { id } = await users.createUser("ana", "Password1");
    await users.activateAccount(id);
    await users.addMfaMethod(id, { name: "totp", value: "secret", confirmed: true });
    const [one, two] = await users.createRecoveryCodes(id);
    const tries = [one, one, two].map((code) => users.verifyRecoveryCode(id, code));
    const done = await Promise.allSettled(tries);
    expect(done.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect((await store.findById(id))!.recoveryCodes).toHaveLength(8);
    await users.removeMfaMethod(id, "totp");
    expect((await store.findById(id))!.recoveryCodes).toEqual([]);
  });

  // WHY: the passkeys are a JSON column with optional members, written under
  // compare-and-set: what was added must come back as it was, also from adds at once.
  it("round-trips passkeys: add at once, sign in, rename, remove", async () => {
    let now = 1_700_000_000_000;
    users = new UserService(store, {
      clock: () => now,
      passkeys: { rpId: RP_ID, rpName: "Shop", origins: [ORIGIN] },
    });
    const { id } = await users.createUser("ana", "Password1");
    await users.activateAccount(id);
    const used = new Map<string, number>();
    const uses: PasskeyUseCounter = {
      hit: async (key) => {
        used.set(key, (used.get(key) ?? 0) + 1);
        return used.get(key)!;
      },
    };
    const devices = [new Authenticator(-7), new Authenticator(-8), new Authenticator(-257)];
    await Promise.all(
      devices.map(async (device, i) => {
        const { options, challenge } = await users.passkeyAddOptions(id);
        const response = device.create(options);
        if (i === 0) delete response.response.transports;
        await users.addPasskey(id, { response, challenge, uses, name: `Key ${i}` });
      }),
    );
    const added = (await store.findById(id))!.passkeys!;
    expect(added.map((p) => p.id).toSorted()).toEqual(devices.map((d) => d.id).toSorted());
    const plain = added.find((p) => p.id === devices[0].id)!;
    expect(plain).toEqual({
      id: devices[0].id,
      publicKey: devices[0].publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
      alg: -7,
      signCount: 0,
      backedUp: true,
      name: "Key 0",
      createdAt: now,
    });

    now += 1000;
    for (const device of devices) {
      const { options, challenge } = await users.passkeyLoginOptions();
      device.signCount = 4_294_967_295;
      const result = await users.loginWithPasskey({
        response: device.get(options),
        challenge,
        uses,
      });
      expect(result.user.id).toBe(id);
    }
    const after = (await store.findById(id))!;
    expect(after.account.lastLogin).toBe(now);
    expect(after.passkeys!.find((p) => p.id === plain.id)).toEqual({
      ...plain,
      signCount: 4_294_967_295,
      lastUsedAt: now,
    });

    await users.renamePasskey(id, devices[1].id, "Laptop");
    expect(await users.removePasskey(id, devices[0].id)).toBe(true);
    const names = (await users.listPasskeys(id)).map((p) => p.name);
    expect(names.toSorted()).toEqual(["Key 2", "Laptop"]);
  });
});

// WHY: apps wrapped the store to write and look up names in lower case; the model says it.
it("names marked @normalize.lowercase are one account, however they are typed", async () => {
  const driver = new BetterSqlite3Driver(":memory:");
  const table = new AtscriptDbTable(ShopUser, new SqliteAdapter(driver));
  await table.ensureTable();
  await table.syncIndexes();
  const store = new UsersStoreAtscriptDb<{ email?: string }>({ table, handleFields: ["email"] });
  const users = new UserService<{ email?: string }>(store, {
    password: { scryptN: 1024, scryptR: 1, scryptP: 1 },
  });
  const { id } = await users.createUser("Ana", "Password1", { email: "Ana@Shop.example" });
  await users.activateAccount(id);
  expect(await users.getUser(id)).toMatchObject({ username: "ana", email: "ana@shop.example" });
  for (const typed of ["ANA", " ana ", "ANA@shop.example"]) {
    expect((await users.login(typed, "Password1")).user.id).toBe(id);
    expect((await users.findByIdentifier(typed))?.id).toBe(id);
  }
  expect(await store.exists("ANA")).toBe(true);
  await expect(users.createUser("aNa")).rejects.toMatchObject({ type: "ALREADY_EXISTS" });
  await expect(
    users.createUser("ben", undefined, { email: "ANA@shop.example" }),
  ).rejects.toMatchObject({ type: "ALREADY_EXISTS" });
  // the shipped model itself keeps its rules
  expect(AoothUserCredentials.type.props.get("username")?.metadata.has("normalize.trim")).toBe(
    false,
  );
  driver.close();
});
