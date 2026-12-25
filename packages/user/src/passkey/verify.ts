import {
  createHash,
  createPublicKey,
  type JsonWebKey,
  type KeyObject,
  verify as verifySignature,
} from "node:crypto";

import { type CborValue, decodeCbor, decodeUtf8, readCbor } from "./cbor";
import { passkeyInvalid } from "./refusal";
import type { PasskeyConfig, PasskeyRecord } from "./types";

// The checks of a WebAuthn answer (W3C Level 3, 7.1 and 7.2) with attestation
// "none": the make of the device is neither asked for nor looked at. Every
// refusal is a `UserAuthError` `PASSKEY_INVALID` with a `details.reason`.

const ES256 = -7;
const ED25519 = -8;
const RS256 = -257;

/** The algorithms we offer, best first. Every browser and device has one of them. */
export const PASSKEY_ALGORITHMS: readonly number[] = [ED25519, ES256, RS256];

/** Characters of one base64url field. Real ones are far below, also with an attestation. */
const MAX_FIELD_LENGTH = 32_768;

const FLAG = {
  userPresent: 0x01,
  userVerified: 0x04,
  backupEligible: 0x08,
  backedUp: 0x10,
  credential: 0x40,
  extensions: 0x80,
} as const;

/** What a registration adds to the user's passkeys. */
export type NewPasskey = Pick<
  PasskeyRecord,
  "id" | "publicKey" | "alg" | "signCount" | "backedUp" | "transports"
>;

/** A sign-in answer whose signature is still to be checked. */
export interface PasskeyAssertion {
  /** Credential id, base64url. */
  id: string;
  /** The user id that the authenticator keeps with the passkey; some send it only when asked without a list. */
  userHandle?: string;
  signCount: number;
  backedUp: boolean;
  userVerified: boolean;
  signedData: Buffer;
  signature: Buffer;
}

/** Check the answer of `navigator.credentials.create()` to `challenge`. */
export function verifyPasskeyRegistration(
  response: unknown,
  challenge: string,
  rp: PasskeyConfig,
): NewPasskey {
  const { id, fields } = readResponse(response);
  readClientData(bytesOf(fields.clientDataJSON), "webauthn.create", challenge, rp);

  // `fmt` and `attStmt` are not looked at: a statement may come unasked.
  const object = decodeCbor(bytesOf(fields.attestationObject));
  if (
    !(object instanceof Map) ||
    object.size !== 3 ||
    !object.has("fmt") ||
    !object.has("attStmt")
  ) {
    throw passkeyInvalid("format");
  }
  const authData = object.get("authData");
  if (!Buffer.isBuffer(authData)) throw passkeyInvalid("format");
  const data = readAuthenticatorData(authData, rp);
  if (!data.credential) throw passkeyInvalid("format");
  if (data.credential.id !== id) throw passkeyInvalid("credential-id");
  const { alg, key } = readCoseKey(data.credential.key);
  if (!data.userVerified) throw passkeyInvalid("user-verified");

  const transports = readTransports(fields.transports);
  return {
    id,
    publicKey: key.export({ type: "spki", format: "der" }).toString("base64url"),
    alg,
    signCount: data.signCount,
    backedUp: data.backedUp,
    ...(transports && { transports }),
  };
}

/**
 * Check everything of an answer of `navigator.credentials.get()` that needs no
 * key. Its `id` and `userHandle` are claims until
 * {@link checkPasskeySignature} has passed.
 */
export function readPasskeyAssertion(
  response: unknown,
  challenge: string,
  rp: PasskeyConfig,
): PasskeyAssertion {
  const { id, fields } = readResponse(response);
  const clientData = bytesOf(fields.clientDataJSON);
  readClientData(clientData, "webauthn.get", challenge, rp);
  const authData = bytesOf(fields.authenticatorData);
  const { signCount, backedUp, userVerified } = readAuthenticatorData(authData, rp);
  return {
    id,
    ...(fields.userHandle != null && { userHandle: readUserHandle(fields.userHandle) }),
    signCount,
    backedUp,
    userVerified,
    signedData: Buffer.concat([authData, sha256(clientData)]),
    signature: bytesOf(fields.signature),
  };
}

/** Check that `assertion` was signed with `passkey`, by a device that verified its user. */
export function checkPasskeySignature(
  passkey: Pick<PasskeyRecord, "publicKey" | "alg">,
  assertion: PasskeyAssertion,
): void {
  let key: KeyObject;
  try {
    key = createPublicKey({
      key: Buffer.from(passkey.publicKey, "base64url"),
      format: "der",
      type: "spki",
    });
  } catch {
    throw passkeyInvalid("key");
  }
  let right = false;
  try {
    const hash = passkey.alg === ED25519 ? null : "sha256";
    right = verifySignature(hash, assertion.signedData, key, assertion.signature);
  } catch {
    // a signature that cannot be read
  }
  if (!right) throw passkeyInvalid("signature");
  // Last, so that this reason says that all the rest was right.
  if (!assertion.userVerified) throw passkeyInvalid("user-verified");
}

/** The credential id and the fields of a `PublicKeyCredential` as JSON. */
function readResponse(input: unknown): { id: string; fields: Record<string, unknown> } {
  let json = input;
  if (typeof input === "string") json = parseJson(input);
  if (!isObject(json) || json.type !== "public-key" || !isObject(json.response)) {
    throw passkeyInvalid("format");
  }
  bytesOf(json.id);
  return { id: json.id as string, fields: json.response };
}

function readClientData(bytes: Buffer, type: string, challenge: string, rp: PasskeyConfig): void {
  const client = parseJson(decodeUtf8(bytes));
  if (!isObject(client)) throw passkeyInvalid("format");
  if (client.type !== type) throw passkeyInvalid("type");
  if (client.challenge !== challenge) throw passkeyInvalid("challenge");
  if (!rp.origins.includes(client.origin as string)) throw passkeyInvalid("origin");
  if ((client.crossOrigin ?? false) !== false || client.topOrigin !== undefined) {
    throw passkeyInvalid("cross-origin");
  }
}

/** The authenticator data (W3C Level 3, 6.1). `userVerified` is left to the caller. */
function readAuthenticatorData(bytes: Buffer, rp: PasskeyConfig) {
  if (bytes.length < 37) throw passkeyInvalid("format");
  if (!bytes.subarray(0, 32).equals(sha256(rp.rpId))) throw passkeyInvalid("rp-id");
  const flags = bytes[32];
  const has = (flag: number) => (flags & flag) !== 0;
  if (!has(FLAG.userPresent)) throw passkeyInvalid("user-present");
  if (has(FLAG.backedUp) && !has(FLAG.backupEligible)) throw passkeyInvalid("backup-state");

  let end = 37;
  let credential: { id: string; key: CborValue } | undefined;
  if (has(FLAG.credential)) {
    // 16 bytes AAGUID (the make of the device), 2 bytes length, the id, the key.
    if (bytes.length < 55) throw passkeyInvalid("format");
    const idEnd = 55 + bytes.readUInt16BE(53);
    if (idEnd === 55 || idEnd > 55 + 1023 || idEnd > bytes.length) throw passkeyInvalid("format");
    const key = readCbor(bytes, idEnd);
    credential = { id: bytes.toString("base64url", 55, idEnd), key: key.value };
    end = key.end;
  }
  if (has(FLAG.extensions)) {
    // Read only to find its end: we ask for no extensions, a device may add some.
    const extensions = readCbor(bytes, end);
    if (!(extensions.value instanceof Map)) throw passkeyInvalid("format");
    end = extensions.end;
  }
  if (end !== bytes.length) throw passkeyInvalid("format");
  return {
    signCount: bytes.readUInt32BE(33),
    backedUp: has(FLAG.backedUp),
    userVerified: has(FLAG.userVerified),
    credential,
  };
}

/** The user id: at most 64 bytes by the specification, and some databases fail on a NUL character. */
function readUserHandle(value: unknown): string {
  const bytes = bytesOf(value);
  if (bytes.length > 64 || bytes.includes(0)) throw passkeyInvalid("format");
  return decodeUtf8(bytes);
}

/**
 * A COSE key of one of {@link PASSKEY_ALGORITHMS}, with exactly the members of
 * its kind (the specification forbids others).
 */
function readCoseKey(cose: CborValue): { alg: number; key: KeyObject } {
  if (!(cose instanceof Map)) throw passkeyInvalid("format");
  const alg = cose.get(3);
  let jwk: JsonWebKey | undefined;
  if (alg === ES256) {
    const x = bytesIn(cose, -2, 32);
    const y = bytesIn(cose, -3, 32);
    if (cose.size === 5 && cose.get(1) === 2 && cose.get(-1) === 1 && x && y) {
      jwk = { kty: "EC", crv: "P-256", x: x.toString("base64url"), y: y.toString("base64url") };
    }
  } else if (alg === ED25519) {
    const x = bytesIn(cose, -2, 32);
    if (cose.size === 4 && cose.get(1) === 1 && cose.get(-1) === 6 && x) {
      jwk = { kty: "OKP", crv: "Ed25519", x: x.toString("base64url") };
    }
  } else if (alg === RS256) {
    // 256 to 1024 bytes without a leading zero (the specification's own example
    // does not set the highest bit), and the exponent 65537 that every device uses.
    const n = bytesIn(cose, -1, 256, 1024);
    const e = bytesIn(cose, -2, 3);
    if (cose.size === 4 && cose.get(1) === 3 && n && n[0] !== 0 && e?.readUIntBE(0, 3) === 65_537) {
      jwk = { kty: "RSA", n: n.toString("base64url"), e: e.toString("base64url") };
    }
  } else {
    throw passkeyInvalid("algorithm");
  }
  if (!jwk) throw passkeyInvalid("key");
  try {
    // Refuses a point that is not on the curve.
    return { alg, key: createPublicKey({ key: jwk, format: "jwk" }) };
  } catch {
    throw passkeyInvalid("key");
  }
}

function bytesIn(
  map: Map<number | string, CborValue>,
  label: number,
  min: number,
  max = min,
): Buffer | undefined {
  const value = map.get(label);
  if (!Buffer.isBuffer(value) || value.length < min || value.length > max) return undefined;
  return value;
}

/** Hints of the browser, stored to be sent back to it: only what looks like one. */
function readTransports(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const transports = value
    .filter((t): t is string => typeof t === "string" && /^[a-z-]{1,32}$/.test(t))
    .slice(0, 10);
  return transports.length > 0 ? transports : undefined;
}

/** The bytes of a base64url text in its one normal form: no padding, not empty, not too long. */
function bytesOf(value: unknown): Buffer {
  if (typeof value === "string" && value !== "" && value.length <= MAX_FIELD_LENGTH) {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") === value) return bytes;
  }
  throw passkeyInvalid("format");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw passkeyInvalid("format");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(data: Uint8Array | string): Buffer {
  return createHash("sha256").update(data).digest();
}
