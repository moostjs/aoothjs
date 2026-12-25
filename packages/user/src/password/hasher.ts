import { scrypt, randomBytes, timingSafeEqual } from "node:crypto";
import type { PasswordConfig } from "../types";

const DEFAULTS = { N: 16384, r: 8, p: 5, keyLength: 64, saltLength: 32 };
const PREFIX = "$scrypt$";

interface ParsedHash {
  N: number;
  r: number;
  p: number;
  keyLength: number;
  salt: Buffer;
  hash: Buffer;
}

/** Node's default scrypt memory cap (32 MiB) — kept as the floor. */
const DEFAULT_MAXMEM = 32 * 1024 * 1024;
/** Upper bound for the memory a (possibly stored, untrusted) parameter set may ask for. */
const MAX_MAXMEM = 1024 * 1024 * 1024;

function scryptAsync(
  password: string,
  salt: Buffer,
  keyLength: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  // scrypt needs ~128·N·r bytes; Node rejects anything at or above `maxmem`
  // (default 32 MiB), which made N ≥ 2^15 (r = 8) unusable. Size the cap to
  // the parameters, with headroom, bounded so a stored hash cannot demand
  // unbounded memory.
  const maxmem = Math.min(
    MAX_MAXMEM,
    Math.max(DEFAULT_MAXMEM, 2 * 128 * options.N * options.r + 1024 * 1024),
  );
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, { ...options, maxmem }, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

function parseHash(encoded: string): ParsedHash | null {
  if (!encoded.startsWith(PREFIX)) return null;
  const parts = encoded.slice(PREFIX.length).split("$");
  if (parts.length !== 3) return null;

  const params: Record<string, number> = {};
  for (const kv of parts[0].split(",")) {
    const [k, v] = kv.split("=");
    params[k] = Number(v);
  }
  if (!params.N || !params.r || !params.p || !params.l) return null;

  return {
    N: params.N,
    r: params.r,
    p: params.p,
    keyLength: params.l,
    salt: Buffer.from(parts[1], "base64url"),
    hash: Buffer.from(parts[2], "base64url"),
  };
}

/**
 * The scrypt cost of `config`. With none of the three parameters set it is the
 * default (N = 16384, r = 8, p = 5: OWASP's minimum at 16 MiB per hash). A cost
 * the app set itself is taken as set: what it leaves out is r = 8, p = 1.
 */
export function scryptCost(config?: PasswordConfig): { N: number; r: number; p: number } {
  const { scryptN, scryptR, scryptP } = config ?? {};
  const own = scryptN !== undefined || scryptR !== undefined || scryptP !== undefined;
  return {
    N: scryptN ?? DEFAULTS.N,
    r: scryptR ?? DEFAULTS.r,
    p: scryptP ?? (own ? 1 : DEFAULTS.p),
  };
}

export class PasswordHasher {
  private readonly pepper: string;
  private readonly N: number;
  private readonly r: number;
  private readonly p: number;
  private readonly keyLength: number;

  constructor(config?: PasswordConfig) {
    this.pepper = config?.pepper ?? "";
    ({ N: this.N, r: this.r, p: this.p } = scryptCost(config));
    this.keyLength = config?.keyLength ?? DEFAULTS.keyLength;
  }

  async hash(password: string): Promise<string> {
    const salt = randomBytes(DEFAULTS.saltLength);
    const derived = await scryptAsync(this.pepper + password, salt, this.keyLength, {
      N: this.N,
      r: this.r,
      p: this.p,
    });
    const params = `N=${this.N},r=${this.r},p=${this.p},l=${this.keyLength}`;
    return `${PREFIX}${params}$${salt.toString("base64url")}$${derived.toString("base64url")}`;
  }

  async verify(password: string, encoded: string): Promise<boolean> {
    const parsed = parseHash(encoded);
    if (!parsed) return false;
    const derived = await this.derive(password, parsed);
    if (derived?.length !== parsed.hash.length) return false;
    return timingSafeEqual(derived, parsed.hash);
  }

  /**
   * Whether `encoded` was made with less work (N · r · p) than this hasher
   * spends. A stronger hash is no reason to re-hash, so two apps on one user
   * table with different costs do not rewrite each other's hashes.
   */
  isWeaker(encoded: string): boolean {
    const parsed = parseHash(encoded);
    return !!parsed && parsed.N * parsed.r * parsed.p < this.N * this.r * this.p;
  }

  /**
   * Spend the work `encoded`'s verification saved against a hash of this
   * hasher's cost, so the answer to a wrong password takes as long for a
   * weaker stored hash, or one that cannot be read at all, as for any other.
   * No-op for a hash that is not weaker.
   */
  async spendDifference(password: string, encoded: string): Promise<void> {
    const parsed = parseHash(encoded);
    if (!parsed) {
      await this.hash(password);
      return;
    }
    if (!this.isWeaker(encoded)) return;
    // Work is linear in p, so the rest is more lanes of the stored N and r.
    const p = Math.round((this.N * this.r * this.p) / (parsed.N * parsed.r)) - parsed.p;
    if (p > 0 && !(await this.derive(password, { ...parsed, p }))) await this.hash(password);
  }

  /** The key of `password` with the numbers of a stored hash; `null` when scrypt refuses them. */
  private async derive(password: string, stored: ParsedHash): Promise<Buffer | null> {
    const { N, r, p, salt, keyLength } = stored;
    try {
      return await scryptAsync(this.pepper + password, salt, keyLength, { N, r, p });
    } catch (error) {
      if (error instanceof RangeError) return null;
      throw error;
    }
  }

  generatePassword(length = 16): string {
    const minLen = Math.max(length, 8);
    const lower = "abcdefghijklmnopqrstuvwxyz";
    const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const digits = "0123456789";
    const special = "!@#$%^&*()-_=+";
    const all = lower + upper + digits + special;

    // Ensure at least one char from each category
    const bytes = randomBytes(minLen);
    const result: string[] = Array.from({ length: minLen });
    result[0] = lower[bytes[0] % lower.length];
    result[1] = upper[bytes[1] % upper.length];
    result[2] = digits[bytes[2] % digits.length];
    result[3] = special[bytes[3] % special.length];
    for (let i = 4; i < minLen; i++) {
      result[i] = all[bytes[i] % all.length];
    }

    // Fisher-Yates shuffle using secure random bytes
    const shuffleBytes = randomBytes(minLen);
    for (let i = minLen - 1; i > 0; i--) {
      const j = shuffleBytes[i] % (i + 1);
      [result[i], result[j]] = [result[j], result[i]];
    }

    return result.join("");
  }
}
