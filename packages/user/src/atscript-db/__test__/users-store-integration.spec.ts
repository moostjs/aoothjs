import { AtscriptDbTable } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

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
