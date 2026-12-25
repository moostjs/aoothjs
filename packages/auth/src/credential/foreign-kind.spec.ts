import { describe, expect, it } from "vite-plus/test";

import { MockTable } from "../atscript-db/__test__/mock-table";
import { CredentialStoreAtscriptDb } from "../atscript-db/index";
import { CredentialStoreRedis } from "../redis/index";
import { MockRedis } from "../redis/__test__/mock-redis";
import { DenylistStoreMemory } from "../stores/denylist-memory";
import { CredentialStoreEncapsulated } from "../stores/encapsulated";
import { CredentialStoreJwt } from "../stores/jwt";
import { CredentialStoreMemory } from "../stores/memory";
import type { CredentialStore } from "../stores/store";
import { AuthCredential } from "./auth-credential";
import type { CredentialState } from "./types";

const secret = "0123456789abcdef0123456789abcdef";
const stores: Array<[string, () => CredentialStore]> = [
  ["memory", () => new CredentialStoreMemory()],
  ["Redis", () => new CredentialStoreRedis({ redis: new MockRedis() })],
  ["database", () => new CredentialStoreAtscriptDb({ table: new MockTable() })],
  ["JWT", () => new CredentialStoreJwt({ secret, denylist: new DenylistStoreMemory() })],
  [
    "encapsulated",
    () => new CredentialStoreEncapsulated({ secret, denylist: new DenylistStoreMemory() }),
  ],
];

const state = (kind?: CredentialState["kind"]): CredentialState => ({
  userId: "alice",
  issuedAt: Date.now(),
  expiresAt: Date.now() + 60_000,
  ...(kind !== undefined && { kind }),
});

// WHY: an app may keep its one-time links in the credential store. Such a token
// arrives by mail; taken as a bearer token it would be a sign-in.
describe.each(stores)("a stored credential of the app's own kind (%s store)", (_, create) => {
  it("is no session: neither valid, nor refreshable, nor listed", async () => {
    const store = create();
    const auth = new AuthCredential({ store, refresh: { ttl: 600_000 }, maxConcurrent: 1 });
    const link = await store.persist(state("magic.recovery"));
    expect(await auth.validate(link)).toBeNull();
    await expect(auth.refresh(link)).rejects.toMatchObject({ type: "INVALID_TOKEN" });
    expect(await auth.listForUser("alice")).toEqual([]);
    expect(await auth.listSessions("alice", { kind: "*" })).toEqual([]);
    // Nor does it take the place of a sign-in.
    const { accessToken } = await auth.issue("alice");
    expect(await auth.validate(accessToken)).toMatchObject({ userId: "alice" });
  });

  it("comes back with its kind from retrieve() and consume()", async () => {
    const store = create();
    const link = await store.persist(state("magic.recovery"));
    expect(await store.retrieve(link)).toMatchObject({ kind: "magic.recovery" });
    expect(await store.consume(link)).toMatchObject({ kind: "magic.recovery" });
    expect(await store.consume(link)).toBeNull();
  });

  it("without a kind it is an access token, as before", async () => {
    const store = create();
    const auth = new AuthCredential({ store });
    expect(await auth.validate(await store.persist(state()))).toMatchObject({ userId: "alice" });
  });
});

it("a store that reads an unset kind back as null keeps its access tokens", async () => {
  const store = new CredentialStoreMemory();
  const token = await store.persist({ ...state(), kind: null as never });
  expect(await new AuthCredential({ store }).validate(token)).toMatchObject({ userId: "alice" });
});
