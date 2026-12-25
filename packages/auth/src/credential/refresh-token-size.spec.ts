import { createHash } from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { fakeClock } from "../__test__/fake-clock";
import type { Clock } from "../utils/clock";
import { DenylistStoreMemory } from "../stores/denylist-memory";
import { CredentialStoreEncapsulated } from "../stores/encapsulated";
import { CredentialStoreJwt } from "../stores/jwt";
import { CredentialStoreMemory } from "../stores/memory";
import type { CredentialStore } from "../stores/store";
import { AuthCredential } from "./auth-credential";

const secret = "a-secret-of-at-least-32-characters!!";
const HOUR = 3_600_000;
const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

const stateless: Array<[string, (clock: Clock) => CredentialStore]> = [
  [
    "JWT",
    (clock) =>
      new CredentialStoreJwt({ secret, denylist: new DenylistStoreMemory({ clock }), clock }),
  ],
  [
    "encapsulated",
    (clock) =>
      new CredentialStoreEncapsulated({
        secret,
        denylist: new DenylistStoreMemory({ clock }),
        clock,
      }),
  ],
];

// WHY: a stateless token IS its state. With the token before it inside, it
// doubles in size per refresh and soon passes the 4 KB a cookie may have.
describe.each(stateless)("size of a refresh token (%s store)", (_, create) => {
  it.each(["sliding", "always"] as const)(
    "is the same over 20 refreshes (%s)",
    async (rotation) => {
      const clock = fakeClock();
      const auth = new AuthCredential({
        store: create(clock),
        refresh: { ttl: 1000 * HOUR, rotation },
        clock,
      });
      const issued = await auth.issue("u1");
      const sizes: number[] = [];
      let token = issued.refreshToken!;
      for (let i = 0; i < 20; i++) {
        clock.advance(HOUR);
        token = (await auth.refresh(token)).refreshToken!;
        sizes.push(token.length);
      }
      expect(new Set(sizes).size).toBe(1);
    },
  );

  it("refreshes a token of an earlier version, which holds its predecessor", async () => {
    const clock = fakeClock();
    const store = create(clock);
    const auth = new AuthCredential({ store, refresh: { ttl: 1000 * HOUR }, clock });
    const before = await store.persist({
      userId: "u1",
      issuedAt: clock.now(),
      expiresAt: clock.now() + HOUR,
      kind: "refresh",
      parentCredentialId: "x".repeat(2000),
    });
    const { refreshToken } = await auth.refresh(before);
    expect(refreshToken!.length).toBeLessThan(1000);
    expect((await store.retrieve(refreshToken!))?.parentCredentialId).toBe(sha256(before));
  });
});

it("a row of a stateful store holds no earlier refresh token in clear", async () => {
  const store = new CredentialStoreMemory();
  const auth = new AuthCredential({ store, refresh: { ttl: HOUR } });
  const issued = await auth.issue("u1");
  const { refreshToken } = await auth.refresh(issued.refreshToken!);
  expect((await store.retrieve(refreshToken!))?.parentCredentialId).toBe(
    sha256(issued.refreshToken!),
  );
});
