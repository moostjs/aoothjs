import type { LoginResult } from "../types";

/** One passkey as it is stored in the user's `passkeys` column. */
export interface PasskeyRecord {
  /** Credential id, base64url. */
  id: string;
  /** Public key: SPKI (DER), base64url. */
  publicKey: string;
  /** COSE number of its algorithm: `-7` (ES256), `-8` (Ed25519) or `-257` (RS256). */
  alg: number;
  /** The authenticator's signature counter at the last use. Synced passkeys always say `0`. */
  signCount: number;
  /** Whether it was synced (backed up) at the last use. Display only. */
  backedUp: boolean;
  /** How a browser can reach the authenticator, as it said (`"internal"`, `"hybrid"`, …). */
  transports?: string[];
  name: string;
  createdAt: number;
  /** Time of the last sign-in or check with it; absent before the first. */
  lastUsedAt?: number;
}

/** A passkey for a list on a profile page. Holds no key. */
export interface PasskeyInfo {
  /** Credential id, base64url. Names the passkey in `renamePasskey` and `removePasskey`. */
  id: string;
  name: string;
  createdAt: number;
  /** Absent until it is used for the first time. */
  lastUsedAt?: number;
  /** Whether it is synced between devices (as of its last use), else it lives on one device. */
  synced: boolean;
}

/** `UserServiceConfig.passkeys`: who this site is, for passkeys. */
export interface PasskeyConfig {
  /**
   * The domain that passkeys are made for, e.g. `"shop.example"`: no scheme, no
   * port. It also covers its subdomains (`login.shop.example`), never its
   * parent. It cannot change later: every existing passkey would stop working.
   */
  rpId: string;
  /** Name of the site, which some browsers and devices show. */
  rpName: string;
  /**
   * Where answers may come from, each compared exactly:
   *
   * - your pages: `"https://shop.example"`, with the port when it is not the default one;
   * - "related" domains that share `rpId` (your app also serves
   *   `https://<rpId>/.well-known/webauthn` with their list);
   * - native apps: Android sends `"android:apk-key-hash:…"`.
   *
   * There are no patterns, on purpose: a subdomain with foreign code on it
   * could ask for a passkey, too.
   */
  origins: string[];
}

/**
 * The server's half of one passkey request. Keep it on the server until the
 * answer comes: in a session, or in a sealed (encrypted or signed) state. Plain
 * JSON. Never take it back from the browser as readable, changeable data.
 */
export interface PasskeyChallenge {
  /** 32 random bytes, base64url. */
  value: string;
  /** What it was made for; an answer cannot be used for the other. */
  purpose: "add" | "login";
  /** The account it was made for. Absent: a sign-in with any account's passkey. */
  userId?: string;
  /**
   * With `"add"`, while the account's invitation is pending: the marker of its
   * current link (`account.inviteNonce`, `""` when it has none).
   */
  inviteNonce?: string;
  expiresAt: number;
}

/**
 * Remembers used challenges, so that each is good for one answer. It must be
 * shared by all instances of the server, and count atomically. The
 * `RateLimitStore` classes of `@aooth/auth` fit; one with a maximum of entries
 * must drop the keys that start with `passkey:` last (`evictLast`), or a flood
 * of other keys makes a used challenge good again.
 */
export interface PasskeyUseCounter {
  /** Add one to the count of `key`, which is kept for `ttlMs`; returns the new count. */
  hit(key: string, ttlMs: number): Promise<number>;
}

/** What `addPasskey` and `loginWithPasskey` check. */
export interface PasskeyAnswer {
  /**
   * What the browser returned, as JSON text or parsed:
   * `credential.toJSON()` of a `PublicKeyCredential`. Untrusted.
   */
  response: unknown;
  /** The challenge that was made with the options. `undefined` (a lost state) counts as expired. */
  challenge: PasskeyChallenge | undefined;
  /** Where used challenges are counted. */
  uses: PasskeyUseCounter;
}

/** Names a passkey to the browser. */
export interface PasskeyDescriptor {
  type: "public-key";
  id: string;
  transports?: string[];
}

/**
 * `PublicKeyCredentialCreationOptionsJSON`, for
 * `PublicKeyCredential.parseCreationOptionsFromJSON()` in the browser.
 */
export interface PasskeyAddOptions {
  rp: { id: string; name: string };
  /** `id`: the user id, base64url. */
  user: { id: string; name: string; displayName: string };
  challenge: string;
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  timeout: number;
  /** The user's passkeys: their devices do not make a second one. */
  excludeCredentials: PasskeyDescriptor[];
  authenticatorSelection: {
    residentKey: "required";
    requireResidentKey: true;
    userVerification: "required";
  };
  attestation: "none";
}

/**
 * `PublicKeyCredentialRequestOptionsJSON`, for
 * `PublicKeyCredential.parseRequestOptionsFromJSON()` in the browser.
 */
export interface PasskeyLoginOptions {
  challenge: string;
  timeout: number;
  rpId: string;
  /** The user's passkeys; empty without a known user: the browser offers what it has. */
  allowCredentials: PasskeyDescriptor[];
  userVerification: "required";
}

/** `options` goes to the browser, `challenge` stays on the server. */
export interface PasskeyRequest<TOptions> {
  options: TOptions;
  challenge: PasskeyChallenge;
}

/** Result of `UserService.loginWithPasskey`. */
export interface PasskeyLoginResult<T extends object = object> extends LoginResult<T> {
  /** Always `false`: a passkey with user verification is two factors. */
  mfaRequired: false;
  /** The passkey that was used. */
  passkey: PasskeyInfo;
  /**
   * The authenticator's counter did not go up. It MAY mean that the passkey was
   * copied, and is no proof (parallel sign-ins do it, too). The sign-in is not
   * refused; a warning is logged.
   */
  signCountWentBack: boolean;
}

/**
 * `details.reason` of a `PASSKEY_INVALID` error, for your log. `"origin"` and
 * `"rp-id"` mostly mean a wrong `UserServiceConfig.passkeys`. Do not send it to
 * the browser: `"unknown"` tells whether an account has a passkey.
 */
export type PasskeyInvalidReason =
  /** Not a passkey answer: a missing field, broken encoding, too large. */
  | "format"
  /** An answer to the other kind of request (added instead of signed in, or the reverse). */
  | "type"
  /** An answer to another challenge, or a challenge for another purpose or account. */
  | "challenge"
  | "origin"
  /** Made in a frame of another site. */
  | "cross-origin"
  | "rp-id"
  | "user-present"
  /** The device did not ask for a fingerprint, face or PIN. */
  | "user-verified"
  /** Says that it is synced and that it cannot be. */
  | "backup-state"
  | "algorithm"
  /** A public key that is not well formed. */
  | "key"
  | "credential-id"
  | "signature"
  /** No such account, or it has no such passkey (any more). */
  | "unknown";
