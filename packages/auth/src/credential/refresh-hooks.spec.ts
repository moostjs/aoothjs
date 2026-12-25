import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { fakeClock } from "../__test__/fake-clock";
import { DenylistStoreMemory } from "../stores/denylist-memory";
import { CredentialStoreJwt } from "../stores/jwt";
import { CredentialStoreMemory } from "../stores/memory";
import type { CredentialStore } from "../stores/store";
import type { Clock } from "../utils/clock";
import { AuthCredential } from "./auth-credential";

const secret = "0123456789abcdef0123456789abcdef";
const stores: Array<[string, (clock: Clock) => CredentialStore]> = [
  ["memory", (clock) => new CredentialStoreMemory({ clock })],
  [
    "JWT",
    (clock) =>
      new CredentialStoreJwt({ secret, clock, denylist: new DenylistStoreMemory({ clock }) }),
  ],
];
const down = new Error("audit log is down");
const failing: Array<[string, () => void]> = [
  [
    "throws",
    () => {
      throw down;
    },
  ],
  ["rejects", async () => Promise.reject(down)],
];

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => logged.mockRestore());

// WHY: the hooks notify. An audit log that is down must not keep a stolen
// session alive, nor sign a person out who only sent a refresh twice.
describe.each(stores)("%s store", (_store, create) => {
  describe.each(failing)("a hook that %s", (_how, hook) => {
    async function setup() {
      const clock = fakeClock();
      const auth = new AuthCredential({
        store: create(clock),
        clock,
        refresh: {
          ttl: 7_200_000,
          rotation: "always",
          onRotationReuse: hook,
          onRotationGraceHit: hook,
        },
      });
      const first = await auth.issue("alice");
      clock.advance(1);
      return { auth, clock, first, pair: await auth.refresh(first.refreshToken!) };
    }

    it("onRotationReuse: the session still ends, the error is logged", async () => {
      const { auth, clock, first, pair } = await setup();
      clock.advance(30_001);
      await expect(auth.refresh(first.refreshToken!)).rejects.toMatchObject({
        type: "REFRESH_REUSE_DETECTED",
      });
      expect(await auth.validate(pair.accessToken)).toBeNull();
      await expect(auth.refresh(pair.refreshToken!)).rejects.toMatchObject({
        type: "INVALID_TOKEN",
      });
      await vi.waitFor(() =>
        expect(logged).toHaveBeenCalledWith("[aooth] refresh.onRotationReuse failed:", down),
      );
    });

    it("onRotationGraceHit: the refresh still answers the pair, the error is logged", async () => {
      const { auth, first, pair } = await setup();
      expect(await auth.refresh(first.refreshToken!)).toEqual(pair);
      await vi.waitFor(() =>
        expect(logged).toHaveBeenCalledWith("[aooth] refresh.onRotationGraceHit failed:", down),
      );
    });
  });
});
