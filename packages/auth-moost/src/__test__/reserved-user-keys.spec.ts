import type { UserCredentials } from "@aooth/user";
import { expect, it } from "vite-plus/test";

import { stripReservedUserKeys } from "../index";

// WHY: a profile form that carried one of these would write it: a passkey, a
// second factor or a trusted device that somebody else holds. The type makes a
// new column of `UserCredentials` an error here until it is on the list.
it("no column that only UserService writes gets through a profile form", () => {
  const credentials = {
    id: 1,
    username: 1,
    version: 1,
    password: 1,
    account: 1,
    mfa: 1,
    trustedDevices: 1,
    seenDevices: 1,
    passkeys: 1,
    recoveryCodes: 1,
  } satisfies Record<keyof UserCredentials, 1>;
  expect(stripReservedUserKeys({ ...credentials, nickname: "Ana" })).toEqual({ nickname: "Ana" });
});
