import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { describe, expect, it } from "vite-plus/test";

import { UserAuthError } from "../errors";
import {
  type Alg,
  AT,
  Authenticator,
  b64,
  BE,
  BS,
  cbor,
  ED,
  ORIGIN,
  RP_ID,
  seeded,
  type TestResponse,
  type Tweaks,
  unb64,
  UP,
  UV,
} from "./__test__/authenticator";
import { W3C_VECTORS } from "./__test__/w3c-vectors";
import { checkPasskeySignature, readPasskeyAssertion, verifyPasskeyRegistration } from "./verify";

const RP = { rpId: RP_ID, rpName: "Shop", origins: [ORIGIN] };
const CHALLENGE = b64(Buffer.alloc(32, 9));
const USER = b64("user-1");

const hexToB64 = (hex: string) => Buffer.from(hex, "hex").toString("base64url");

/** Both checks of a sign-in, as `loginWithPasskey` runs them. */
function verifyLogin(
  key: { publicKey: string; alg: number },
  response: unknown,
  challenge = CHALLENGE,
  rp = RP,
) {
  const assertion = readPasskeyAssertion(response, challenge, rp);
  checkPasskeySignature(key, assertion);
  return assertion;
}

/** The reason a check refuses with, or `undefined` when it accepts. Any other error fails the test. */
function refusal(run: () => unknown): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    if (!(error instanceof UserAuthError) || error.type !== "PASSKEY_INVALID") throw error;
    return error.details?.reason;
  }
}

const create = (a: Authenticator, tweaks?: Tweaks) =>
  a.create({ challenge: CHALLENGE, user: { id: USER } }, tweaks);
const register = (a: Authenticator, tweaks?: Tweaks) =>
  verifyPasskeyRegistration(create(a, tweaks), CHALLENGE, RP);
const refuseCreate = (a: Authenticator, tweaks?: Tweaks) => refusal(() => register(a, tweaks));

describe("test vectors of the WebAuthn specification", () => {
  const rp = { rpId: "example.org", rpName: "Example", origins: ["https://example.org"] };
  const flagsOf = (hex: string) => Buffer.from(hex, "hex")[32];

  it.each(W3C_VECTORS)("$title", (vector) => {
    const { title, create: reg, get } = vector;
    const registration = {
      id: hexToB64(reg.credentialId),
      type: "public-key",
      response: {
        clientDataJSON: hexToB64(reg.clientDataJSON),
        attestationObject: hexToB64(reg.attestationObject),
      },
    };
    const login = {
      id: registration.id,
      type: "public-key",
      response: {
        clientDataJSON: hexToB64(get.clientDataJSON),
        authenticatorData: hexToB64(get.authenticatorData),
        signature: hexToB64(get.signature),
      },
    };
    const created = () => verifyPasskeyRegistration(registration, hexToB64(reg.challenge), rp);
    const crossOrigin = /crossOrigin|topOrigin/.test(title);
    const algorithm = /ES384|ES512|Ed448/.test(title);
    if (crossOrigin || algorithm) {
      expect(refusal(created)).toBe(crossOrigin ? "cross-origin" : "algorithm");
      return;
    }

    // User verification is asked last: that reason says that everything before it was right.
    const object = Buffer.from(reg.attestationObject, "hex");
    const authData = object.subarray(object.indexOf(Buffer.from(reg.credentialId, "hex")) - 55);
    const verified = Boolean(authData[32] & UV);
    expect(refusal(created)).toBe(verified ? undefined : "user-verified");

    // The key without the registration's answer, for the vectors registered without verification.
    const key = verified ? created() : withUserVerified(registration, reg.challenge, authData);
    const signIn = () => verifyLogin(key, login, hexToB64(get.challenge), rp);
    expect(refusal(signIn)).toBe(flagsOf(get.authenticatorData) & UV ? undefined : "user-verified");
    // And one changed bit of the signed data is a wrong signature, not a later refusal.
    const other = structuredClone(login);
    const data = unb64(other.response.authenticatorData);
    data[36] ^= 1;
    other.response.authenticatorData = b64(data);
    expect(refusal(() => verifyLogin(key, other, hexToB64(get.challenge), rp))).toBe("signature");
  });

  /** The registration with the "user verified" bit set: nothing signs it (attestation "none"). */
  function withUserVerified(registration: any, challenge: string, authData: Buffer) {
    const copy = structuredClone(registration);
    const object = unb64(copy.response.attestationObject);
    object[object.indexOf(authData.subarray(0, 37)) + 32] |= UV;
    copy.response.attestationObject = b64(object);
    return verifyPasskeyRegistration(copy, hexToB64(challenge), rp);
  }
});

describe.each<[string, Alg]>([
  ["ES256", -7],
  ["Ed25519", -8],
  ["RS256", -257],
])("a passkey with %s", (_name, alg) => {
  it("registers and signs in, with the same answers as @simplewebauthn/server", async () => {
    const device = new Authenticator(alg);
    device.signCount = 3;
    const response = create(device);
    const key = verifyPasskeyRegistration(response, CHALLENGE, RP);
    expect(key).toEqual({
      id: device.id,
      publicKey: b64(device.publicKey.export({ type: "spki", format: "der" })),
      alg,
      signCount: 3,
      backedUp: true,
      transports: ["internal", "hybrid"],
    });
    const common = { expectedChallenge: CHALLENGE, expectedOrigin: ORIGIN, expectedRPID: RP_ID };
    const theirs = await verifyRegistrationResponse({ response: response as any, ...common });
    const credential = theirs.registrationInfo!.credential;
    expect(theirs.verified).toBe(true);
    expect([credential.id, credential.counter]).toEqual([key.id, key.signCount]);

    device.signCount = 4;
    const signed = device.get({ challenge: CHALLENGE });
    expect(verifyLogin(key, signed)).toMatchObject({
      id: device.id,
      userHandle: "user-1",
      signCount: 4,
      backedUp: true,
    });
    const result = await verifyAuthenticationResponse({
      response: signed as any,
      credential,
      ...common,
    });
    expect(result.verified).toBe(true);
    expect(result.authenticationInfo.newCounter).toBe(4);

    // Another key of the same kind.
    const other = register(new Authenticator(alg));
    expect(refusal(() => verifyLogin(other, signed))).toBe("signature");
  });
});

describe("one field changed at a time", () => {
  const device = new Authenticator();
  const key = register(device);
  const good = device.get({ challenge: CHALLENGE });
  /** The good answer with one unsigned change. */
  const changed = (change: (response: TestResponse) => void) => {
    const copy = structuredClone(good);
    change(copy);
    return refusal(() => verifyLogin(key, copy));
  };
  const refuseGet = (tweaks: Tweaks) =>
    refusal(() => verifyLogin(key, device.get({ challenge: CHALLENGE }, tweaks)));

  it("the good answer passes", () => {
    expect(changed(() => {})).toBeUndefined();
    expect(verifyLogin(key, JSON.stringify(good)).id).toBe(device.id);
  });

  // `create` and `get` alike: what the browser wrote down.
  it.each<[string, Tweaks, string]>([
    ["another challenge", { client: { challenge: b64(Buffer.alloc(32, 8)) } }, "challenge"],
    ["no challenge", { client: { challenge: undefined } }, "challenge"],
    ["a list as challenge", { client: { challenge: [CHALLENGE] } }, "challenge"],
    ["the challenge padded", { client: { challenge: `${CHALLENGE}=` } }, "challenge"],
    ["another type", { client: { type: "payment.get" } }, "type"],
    ["another origin", { origin: "https://shop.example.evil.example" }, "origin"],
    ["a subdomain", { origin: "https://login.shop.example" }, "origin"],
    ["http", { origin: "http://shop.example" }, "origin"],
    ["another port", { origin: "https://shop.example:444" }, "origin"],
    ["a slash after the origin", { origin: `${ORIGIN}/` }, "origin"],
    ["capital letters in the origin", { origin: "https://SHOP.example" }, "origin"],
    ["no origin", { client: { origin: undefined } }, "origin"],
    ["a foreign frame", { client: { crossOrigin: true } }, "cross-origin"],
    ["a foreign frame, not a boolean", { client: { crossOrigin: "false" } }, "cross-origin"],
    ["a top origin", { client: { topOrigin: ORIGIN } }, "cross-origin"],
    ["another RP ID", { rpId: "example" }, "rp-id"],
  ])("%s", (_name, tweaks, reason) => {
    expect(refuseGet(tweaks)).toBe(reason);
    expect(refuseCreate(device, tweaks)).toBe(reason);
  });

  it.each<[string, number, string | undefined]>([
    ["user not present", UV, "user-present"],
    ["user not verified", UP, "user-verified"],
    ["neither", 0, "user-present"],
    ["synced, but it cannot be", UP | UV | BS, "backup-state"],
    ["not synced yet", UP | UV | BE, undefined],
    ["bound to the device", UP | UV, undefined],
  ])("flags: %s", (_name, flags, reason) => {
    expect(refuseGet({ flags })).toBe(reason);
    expect(refuseCreate(device, { flags: flags | AT })).toBe(reason);
  });

  it("an answer of the other ceremony", () => {
    expect(refusal(() => verifyLogin(key, create(device)))).toBe("type");
    expect(refusal(() => verifyPasskeyRegistration(good, CHALLENGE, RP))).toBe("type");
  });

  it("every byte of the signed data", () => {
    const data = unb64(good.response.authenticatorData);
    for (let i = 0; i < data.length; i++) {
      expect(
        changed((r) => {
          const copy = Buffer.from(data);
          copy[i] ^= i === 32 ? BE | BS : 1;
          r.response.authenticatorData = b64(copy);
        }),
      ).toBe(i < 32 ? "rp-id" : "signature");
    }
    // A member the checks do not read is signed too.
    expect(
      changed((r) => {
        const client = JSON.parse(unb64(r.response.clientDataJSON).toString());
        r.response.clientDataJSON = b64(JSON.stringify({ ...client, more: 1 }));
      }),
    ).toBe("signature");
  });

  it("the signature", () => {
    const signature = unb64(good.response.signature);
    for (const wrong of [
      signature.subarray(1),
      Buffer.concat([signature, Buffer.from([0])]),
      Buffer.from("3006020100020100", "hex"),
      Buffer.alloc(64),
      Buffer.from([0]),
    ]) {
      expect(changed((r) => (r.response.signature = b64(wrong)))).toBe("signature");
    }
  });

  it.each<[string, (r: any) => void]>([
    ["no response", (r) => delete r.response],
    ["a list as response", (r) => (r.response = [])],
    ["another credential type", (r) => (r.type = "password")],
    ["no id", (r) => delete r.id],
    ["an empty id", (r) => (r.id = "")],
    ["a padded id", (r) => (r.id = `${r.id}=`)],
    ["an id that is an object", (r) => (r.id = { $ne: "" })],
    ["no client data", (r) => delete r.response.clientDataJSON],
    ["client data that is no JSON", (r) => (r.response.clientDataJSON = b64("{"))],
    ["client data that is null", (r) => (r.response.clientDataJSON = b64("null"))],
    ["client data that is not UTF-8", (r) => (r.response.clientDataJSON = "_w")],
    ["characters that are not base64url", (r) => (r.response.signature += "*")],
    ["no signature", (r) => delete r.response.signature],
    ["short authenticator data", (r) => (r.response.authenticatorData = b64("short"))],
    ["a field beyond the size limit", (r) => (r.response.signature = "A".repeat(100_000))],
    ["a user handle that is not text", (r) => (r.response.userHandle = 5)],
    ["a user handle that is not UTF-8", (r) => (r.response.userHandle = "_w")],
  ])("%s", (_name, change) => {
    expect(changed(change)).toBe("format");
  });

  it.each([undefined, null, 5, "", "{", "null", "[]", [], {}])(
    "%j instead of an answer",
    (answer) => {
      expect(refusal(() => verifyLogin(key, answer))).toBe("format");
      expect(refusal(() => verifyPasskeyRegistration(answer, CHALLENGE, RP))).toBe("format");
    },
  );

  it("extension data must be one CBOR map, and nothing may follow", () => {
    const flags = UP | UV | ED;
    expect(refuseGet({ flags, extra: cbor(new Map([["x", 1]])) })).toBeUndefined();
    expect(refuseGet({ flags })).toBe("format");
    expect(refuseGet({ flags, extra: cbor([]) })).toBe("format");
    expect(refuseGet({ flags, extra: Buffer.from("a000", "hex") })).toBe("format");
    expect(refuseGet({ extra: Buffer.from([0]) })).toBe("format");
    const at = UP | UV | ED | AT;
    expect(refuseCreate(device, { flags: at, extra: cbor(new Map([["x", true]])) })).toBe(
      undefined,
    );
    expect(refuseCreate(device, { extra: Buffer.from([0]) })).toBe("format");
  });

  it("native apps: an origin that is listed is accepted, its neighbour is not", () => {
    const android = "android:apk-key-hash:7d1043473d55bfa90e8530d35801d4e381bc69f0";
    const rp = { ...RP, origins: [ORIGIN, android, "https://shop.other"] };
    const from = (origin: string) =>
      refusal(() =>
        verifyLogin(key, device.get({ challenge: CHALLENGE }, { origin }), CHALLENGE, rp),
      );
    expect(from(android)).toBeUndefined();
    expect(from("https://shop.other")).toBeUndefined();
    expect(from(`${android}0`)).toBe("origin");
    expect(from("https://a.shop.other")).toBe("origin");
  });
});

describe("the new credential", () => {
  const keyRefusal = (alg: Alg, coseKey: (key: Map<number, any>) => void) =>
    refuseCreate(new Authenticator(alg), { coseKey });

  it.each<[string, Alg, (key: Map<number, any>) => void, string]>([
    ["an algorithm we do not offer (ES384)", -7, (k) => k.set(3, -35), "algorithm"],
    ["no algorithm", -7, (k) => k.delete(3), "algorithm"],
    ["another key type", -7, (k) => k.set(1, 3), "key"],
    ["another curve", -7, (k) => k.set(-1, 2), "key"],
    ["a compressed point", -7, (k) => k.set(-3, true), "key"],
    ["a short coordinate", -7, (k) => k.set(-2, k.get(-2).subarray(1)), "key"],
    ["a point that is not on the curve", -7, (k) => k.set(-2, Buffer.alloc(32, 1)), "key"],
    ["a member too many", -7, (k) => k.set(4, 1), "key"],
    ["a private key inside", -7, (k) => k.set(-4, Buffer.alloc(32, 1)), "key"],
    ["Ed25519 with a short key", -8, (k) => k.set(-2, Buffer.alloc(31)), "key"],
    ["Ed25519 on another curve", -8, (k) => k.set(-1, 7), "key"],
    ["RSA with 1024 bits", -257, (k) => k.set(-1, k.get(-1).subarray(0, 128)), "key"],
    ["RSA with zeros in front", -257, (k) => k.get(-1).fill(0, 0, 129), "key"],
    ["RSA with the exponent 1", -257, (k) => k.set(-2, Buffer.from([1])), "key"],
    ["the RSA algorithm with an EC key", -7, (k) => k.set(3, -257), "key"],
  ])("%s", (_name, alg, change, reason) => {
    expect(keyRefusal(alg, change)).toBe(reason);
  });

  it("accepts any attestation without reading it, in an object of exactly three members", () => {
    const device = new Authenticator();
    const object = (change: (map: Map<any, any>) => void) =>
      refuseCreate(device, { object: change });
    expect(
      object((m) =>
        m.set("fmt", "packed").set("attStmt", new Map<any, any>([["x5c", [b64("x")]]])),
      ),
    ).toBeUndefined();
    expect(object((m) => m.delete("fmt"))).toBe("format");
    expect(object((m) => m.delete("authData"))).toBe("format");
    expect(object((m) => m.set("authData", "text"))).toBe("format");
    expect(object((m) => m.set("more", 1))).toBe("format");
  });

  it("needs a credential, with the id that the browser named", () => {
    const device = new Authenticator();
    expect(refuseCreate(device, { flags: UP | UV, object: cutCredential })).toBe("format");
    const response = create(device);
    response.id = new Authenticator().id;
    expect(refusal(() => verifyPasskeyRegistration(response, CHALLENGE, RP))).toBe("credential-id");
    expect(refuseCreate(new Authenticator(-7, Buffer.alloc(0)))).toBe("format");
    expect(refuseCreate(new Authenticator(-7, Buffer.alloc(1023, 1)))).toBeUndefined();
    expect(refuseCreate(new Authenticator(-7, Buffer.alloc(1024, 1)))).toBe("format");
  });

  it("keeps only transports that look like one", () => {
    const response = create(new Authenticator());
    const of = (transports: unknown) => {
      response.response.transports = transports;
      return verifyPasskeyRegistration(response, CHALLENGE, RP).transports;
    };
    expect(of(["usb", 5, "smart-card", "<b>", "x".repeat(99)])).toEqual(["usb", "smart-card"]);
    expect(of(Array.from({ length: 50 }, () => "usb"))).toHaveLength(10);
    expect(of("usb")).toBeUndefined();
    expect(of([])).toBeUndefined();
  });

  function cutCredential(map: Map<any, any>) {
    map.set("authData", map.get("authData").subarray(0, 37));
  }
});

// WHY: an answer comes from anybody. Whatever is in it, the check ends with the
// coded refusal, never with a TypeError or RangeError (a 500), and never accepts.
it("damaged answers are refused with the coded error only", () => {
  const random = seeded(3);
  const device = new Authenticator();
  const key = register(device);
  const answers = [create(device), device.get({ challenge: CHALLENGE })];
  for (let i = 0; i < 4000; i++) {
    const answer = answers[i % 2];
    const copy = structuredClone(answer);
    const fields = Object.keys(copy.response).filter(
      (f) => f !== "transports" && f !== "userHandle",
    );
    const field = fields[random(fields.length)];
    const bytes = unb64(copy.response[field]);
    const at = random(bytes.length);
    const cut = random(8) === 0;
    if (!cut) bytes[at] ^= 1 + random(255);
    copy.response[field] = b64(cut ? bytes.subarray(0, at) : bytes);
    const reason = refusal(() =>
      i % 2 ? verifyLogin(key, copy) : verifyPasskeyRegistration(copy, CHALLENGE, RP),
    );
    // Nothing signs a registration without attestation: a changed AAGUID, counter or key may pass.
    if (i % 2) expect(reason).toBeTypeOf("string");
  }
});
