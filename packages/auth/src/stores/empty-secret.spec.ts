import { describe, expect, it } from "vite-plus/test";

import { CredentialStoreEncapsulated } from "./encapsulated";
import { CredentialStoreJwt } from "./jwt";

// WHY: `secret: process.env.SECRET ?? ""` must fail at the start. With an empty
// secret everybody can make a token.
describe.each([
  ["an empty text", ""],
  ["an empty Buffer", Buffer.alloc(0)],
  ["an empty Uint8Array", new Uint8Array()],
])("%s as the secret", (_, secret) => {
  it("is refused by CredentialStoreEncapsulated", () => {
    expect(() => new CredentialStoreEncapsulated({ secret })).toThrow(
      expect.objectContaining({
        type: "INVALID_CONFIG",
        message: "CredentialStoreEncapsulated requires a non-empty 'secret'",
      }),
    );
  });

  it.each(["HS256", "HS384", "HS512"] as const)(
    "is refused by CredentialStoreJwt (%s)",
    (algorithm) => {
      expect(() => new CredentialStoreJwt({ algorithm, secret })).toThrow(
        expect.objectContaining({
          type: "INVALID_CONFIG",
          message: `Algorithm ${algorithm} requires a non-empty 'secret' option`,
        }),
      );
    },
  );
});
