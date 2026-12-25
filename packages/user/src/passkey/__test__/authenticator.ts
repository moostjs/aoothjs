import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign as signData,
} from "node:crypto";

export const RP_ID = "shop.example";
export const ORIGIN = "https://shop.example";

export const b64 = (data: Uint8Array | string): string => Buffer.from(data).toString("base64url");
export const unb64 = (text: string): Buffer => Buffer.from(text, "base64url");
export const sha256 = (data: Uint8Array | string): Buffer =>
  createHash("sha256").update(data).digest();

/** Flag bits of the authenticator data. */
export const UP = 0x01;
export const UV = 0x04;
export const BE = 0x08;
export const BS = 0x10;
export const AT = 0x40;
export const ED = 0x80;

type Encodable = number | string | boolean | null | Uint8Array | Encodable[] | Map<any, any>;

function head(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 0x100) return Buffer.from([(major << 5) | 24, value]);
  return Buffer.from([(major << 5) | 25, value >> 8, value & 0xff]);
}

/** A small CBOR writer, on its own: the tests must not use the reader's rules. */
export function cbor(value: Encodable): Buffer {
  if (value === null) return Buffer.from([0xf6]);
  if (typeof value === "boolean") return Buffer.from([value ? 0xf5 : 0xf4]);
  if (typeof value === "number") return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === "string") {
    const text = Buffer.from(value);
    return Buffer.concat([head(3, text.length), text]);
  }
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const entries = [...value].flatMap(([k, v]) => [cbor(k), cbor(v)]);
  return Buffer.concat([head(5, value.size), ...entries]);
}

export type Alg = -7 | -8 | -257;

/** What the browser returns as JSON: registration and sign-in in one loose shape. */
export interface TestResponse {
  id: string;
  rawId: string;
  type: string;
  clientExtensionResults: object;
  response: Record<string, any>;
}

/** Changes to one answer, applied BEFORE it is signed. */
export interface Tweaks {
  origin?: string;
  rpId?: string;
  flags?: number;
  signCount?: number;
  client?: Record<string, unknown>;
  coseKey?: (key: Map<number, any>) => void;
  /** Bytes after the credential / after the counter. */
  extra?: Uint8Array;
  /** The attestation object itself. */
  object?: (map: Map<any, any>) => void;
  userHandle?: string | null;
}

/** An authenticator with one credential, on `node:crypto`. */
export class Authenticator {
  readonly credentialId: Buffer;
  readonly alg: Alg;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  signCount = 0;
  flags = UP | UV | BE | BS;
  userHandle?: string;

  constructor(alg: Alg = -7, credentialId: Buffer = randomBytes(32)) {
    this.alg = alg;
    this.credentialId = credentialId;
    const pair =
      alg === -7
        ? generateKeyPairSync("ec", { namedCurve: "P-256" })
        : alg === -8
          ? generateKeyPairSync("ed25519")
          : generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;
  }

  get id(): string {
    return b64(this.credentialId);
  }

  coseKey(): Map<number, any> {
    const jwk = this.publicKey.export({ format: "jwk" });
    if (this.alg === -7) {
      return new Map<number, any>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, unb64(jwk.x!)],
        [-3, unb64(jwk.y!)],
      ]);
    }
    if (this.alg === -8) {
      return new Map<number, any>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, unb64(jwk.x!)],
      ]);
    }
    return new Map<number, any>([
      [1, 3],
      [3, -257],
      [-1, unb64(jwk.n!)],
      [-2, unb64(jwk.e!)],
    ]);
  }

  private authData(tweaks: Tweaks, flags: number, signCount: number, tail: Uint8Array): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount);
    return Buffer.concat([
      sha256(tweaks.rpId ?? RP_ID),
      Buffer.from([flags]),
      counter,
      tail,
      tweaks.extra ?? Buffer.alloc(0),
    ]);
  }

  private clientData(type: string, challenge: string, tweaks: Tweaks): Buffer {
    return Buffer.from(
      JSON.stringify({
        type,
        challenge,
        origin: tweaks.origin ?? ORIGIN,
        crossOrigin: false,
        ...tweaks.client,
      }),
    );
  }

  /** `navigator.credentials.create()`. */
  create(options: { challenge: string; user: { id: string } }, tweaks: Tweaks = {}): TestResponse {
    this.userHandle = options.user.id;
    const key = this.coseKey();
    tweaks.coseKey?.(key);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(this.credentialId.length);
    const credential = Buffer.concat([Buffer.alloc(16), length, this.credentialId, cbor(key)]);
    const authData = this.authData(
      tweaks,
      tweaks.flags ?? this.flags | AT,
      tweaks.signCount ?? this.signCount,
      credential,
    );
    const object = new Map<any, any>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]);
    tweaks.object?.(object);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(this.clientData("webauthn.create", options.challenge, tweaks)),
        attestationObject: b64(cbor(object)),
        transports: ["internal", "hybrid"],
      },
    };
  }

  /** `navigator.credentials.get()`. */
  get(options: { challenge: string }, tweaks: Tweaks = {}): TestResponse {
    const authData = this.authData(
      tweaks,
      tweaks.flags ?? this.flags,
      tweaks.signCount ?? this.signCount,
      Buffer.alloc(0),
    );
    const clientData = this.clientData("webauthn.get", options.challenge, tweaks);
    const signature = signData(
      this.alg === -8 ? null : "sha256",
      Buffer.concat([authData, sha256(clientData)]),
      this.privateKey,
    );
    const userHandle = tweaks.userHandle === undefined ? this.userHandle : tweaks.userHandle;
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        authenticatorData: b64(authData),
        signature: b64(signature),
        ...(userHandle !== null && { userHandle }),
      },
    };
  }
}

/** A deterministic random generator (mulberry32) for the fuzz loops. */
export function seeded(seed: number): (below: number) => number {
  let a = seed;
  return (below) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}
