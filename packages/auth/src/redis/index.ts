import { randomUUID } from "node:crypto";
import type { CredentialState } from "../credential/types";
import type { RateLimitStore } from "../rate-limit/store";
import type { CredentialStore, DenylistStore } from "../stores/store";
import { type Clock, defaultClock } from "../utils/clock";

/**
 * Structural Redis client. Covers the exact set of commands used by
 * `CredentialStoreRedis`, `DenylistStoreRedis`, and `RateLimitStoreRedis` —
 * no more.
 *
 * Compatible by-shape with `ioredis` and ad-hoc test doubles. Consumers are
 * free to wrap whatever client they ship; we deliberately do not declare a
 * peer dep on any specific package.
 *
 * ALL TTLs are MILLISECONDS. That is why the interface exposes `pexpire`
 * rather than `expire` — redis's `EXPIRE` takes seconds, and a raw client
 * passed by shape would otherwise satisfy the type while silently setting
 * a 1000× TTL (a 5-minute counter becomes a ~3.5-day one). With `pexpire`
 * a seconds-based double fails to typecheck instead of misbehaving.
 * `node-redis` (`redis@4+`) users adapt the camelCase methods, e.g.:
 *
 * ```ts
 * const redisLike: RedisLike = {
 *   set: (k, v, _px, ttlMs, xx) => client.set(k, v, { PX: ttlMs, ...(xx && { XX: true }) }),
 *   get: (k) => client.get(k),
 *   del: (...k) => client.del(k),
 *   exists: (k) => client.exists(k),
 *   pexpire: (k, ms) => client.pExpire(k, ms).then((ok) => (ok ? 1 : 0)),
 *   incr: (k) => client.incr(k),
 *   sadd: (k, ...m) => client.sAdd(k, m),
 *   srem: (k, ...m) => client.sRem(k, m),
 *   smembers: (k) => client.sMembers(k),
 *   eval: (script, _n, key, ...args) => client.eval(script, { keys: [key], arguments: args }),
 * }
 * ```
 *
 * Structural compatibility with `ioredis` hinges on three things, all load-
 * bearing — a real `import('ioredis').Redis` is assignable to `RedisLike`
 * with no cast (see `__test__/ioredis-compat.spec.ts`, which guards it):
 *
 *   1. Every member is declared as a **method shorthand**, not a
 *      property-style arrow. Method signatures are checked bivariantly in
 *      their parameters, so ioredis's overloaded, `Callback`-taking commands
 *      match; property-style arrows are contravariant and never would.
 *   2. `set`'s `mode`/`ttlMs` are a **required pair** (not independently
 *      optional). ioredis exposes the ms-TTL form as one overload,
 *      `set(key, value, "PX", ms, cb?)`, with `"PX"` and `ms` required
 *      together — a `mode?`/`ttlMs?` shape matches *no* single ioredis
 *      overload (it collides with the `set(key, value, cb?)` overload
 *      instead), which breaks structural assignment.
 *      Every adapter call site already passes all four arguments.
 *   3. The conditional `set(key, value, "PX", ms, "XX")` overload is REQUIRED:
 *      `CredentialStoreRedis` rewrites existing credentials
 *      (rotation stamp, `lastSeenAt`) only if the key still exists, so a write
 *      racing a revocation can never re-create a deleted credential. An
 *      adapter must forward `XX` and resolve `null` when the key is missing.
 *      ioredis exposes exactly this overload.
 *
 * Return types are chosen as a supertype of what real clients resolve, so an
 * ioredis client stays assignable while the types remain useful to callers:
 *   - `set` returns `string | null` (ioredis resolves `"OK"`, or `null` when
 *     an `XX` write found no key)
 *   - `del` / `pexpire` / `exists` / `incr` / `sadd` / `srem` return `number`
 *   - `get` returns `string | null`
 *   - `smembers` returns `string[]`
 */
export interface RedisLike {
  /** `SET key value PX ms` — `mode`/`ttlMs` are a required pair (see above). */
  set(key: string, value: string, mode: "PX", ttlMs: number): Promise<string | null>;
  /**
   * `SET key value PX ms XX` — write only if `key` exists; resolves `null`
   * (and writes nothing) when it doesn't.
   */
  set(
    key: string,
    value: string,
    mode: "PX",
    ttlMs: number,
    condition: "XX",
  ): Promise<string | null>;
  get(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
  exists(key: string): Promise<number>;
  /** `PEXPIRE key ttlMs` — ms TTL on an existing key. */
  pexpire(key: string, ttlMs: number): Promise<number>;
  /** `INCR key` — atomic increment-and-get; creates the key at 1. */
  incr(key: string): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<number>;
  srem(key: string, ...members: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  /**
   * `EVAL script 1 key ...args` — used by `CredentialStoreRedis` to mark a
   * refresh token rotated only if it is not yet, in one step. Optional for
   * adapters written without it: the store then reads the key and writes it in
   * two steps, and two refreshes of one token at the same moment can both pass
   * the read. ioredis has it; add it to a wrapper of your own.
   */
  eval?(script: string, numKeys: 1, key: string, ...args: string[]): Promise<unknown>;
}

/**
 * KEYS[1] = credential, ARGV = its rotated JSON, ttl in ms. Writes only while
 * the key exists and carries no `rotatedAt`; returns 1 when written.
 */
const MARK_ROTATED = `
local raw = redis.call('GET', KEYS[1])
if not raw or cjson.decode(raw).rotatedAt then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1`;

interface RedisCredentialStoreOptions {
  redis: RedisLike;
  /**
   * Key prefix for every stored entry. Defaults to `aooth:cred`. Combined
   * with the token id (`<prefix>:t:<token>`) and per-user index set
   * (`<prefix>:u:<userId>`).
   */
  prefix?: string;
  /**
   * Optional clock for testability; give it the one of `AuthCredential`. Redis
   * itself evicts the keys by its own time.
   */
  clock?: Clock;
}

/**
 * Redis-backed `CredentialStore`. Token id is a random UUID (the same
 * scheme as `CredentialStoreMemory`) — the token is opaque to the client.
 *
 * Storage shape:
 *   - `<prefix>:t:<token>` → JSON-serialised `CredentialState`
 *   - `<prefix>:u:<userId>` → SET of tokens for that user (for
 *     `revokeAllForUser` and `listForUser`)
 *
 * TTL: when `persist(state, ttl)` is called, the state key gets a `PX` TTL
 * so Redis evicts it on expiry. The user-index set is NOT TTL-bounded — we
 * lazily prune dead members on `listForUser` and `revokeAllForUser`.
 */
export class CredentialStoreRedis<
  TPayload extends object = object,
> implements CredentialStore<TPayload> {
  private readonly redis: RedisLike;
  private readonly prefix: string;
  private readonly clock: Clock;

  constructor(opts: RedisCredentialStoreOptions) {
    this.redis = opts.redis;
    this.prefix = opts.prefix ?? "aooth:cred";
    this.clock = opts.clock ?? defaultClock;
  }

  private tokenKey(token: string): string {
    return `${this.prefix}:t:${token}`;
  }

  private userKey(userId: string): string {
    return `${this.prefix}:u:${userId}`;
  }

  async persist(state: CredentialState & TPayload, ttl?: number): Promise<string> {
    const token = randomUUID();
    await this.persistAs(token, state, ttl);
    return token;
  }

  async persistAs(token: string, state: CredentialState & TPayload, ttl?: number): Promise<void> {
    const stored: CredentialState & TPayload = { ...state };
    if (typeof ttl === "number") {
      // Mirror the memory store: caller-supplied ttl overrides the state's
      // expiresAt. Always compute absolute expiry from the moment of write.
      stored.expiresAt = this.clock.now() + ttl;
    }
    const ttlMs = Math.max(0, stored.expiresAt - this.clock.now());
    if (ttlMs <= 0) {
      // Fail loud — caller asked us to persist an already-dead credential.
      // Returning a phantom token would silently corrupt downstream flows.
      throw new Error(
        "CredentialStoreRedis.persist: refusing to persist an already-expired credential",
      );
    }
    await this.redis.set(this.tokenKey(token), JSON.stringify(stored), "PX", ttlMs);
    await this.redis.sadd(this.userKey(state.userId), token);
  }

  async retrieve(token: string): Promise<(CredentialState & TPayload) | null> {
    const raw = await this.redis.get(this.tokenKey(token));
    if (raw === null) return null;
    const state = JSON.parse(raw) as CredentialState & TPayload;
    if (state.expiresAt <= this.clock.now()) {
      // Redis should have expired it, but guard against clock skew.
      await this.redis.del(this.tokenKey(token));
      await this.redis.srem(this.userKey(state.userId), token);
      return null;
    }
    return state;
  }

  async consume(token: string): Promise<(CredentialState & TPayload) | null> {
    const state = await this.retrieve(token);
    if (!state) return null;
    // Of concurrent calls only one deletes the key.
    const deleted = await this.redis.del(this.tokenKey(token));
    await this.redis.srem(this.userKey(state.userId), token);
    return deleted > 0 ? state : null;
  }

  async update(token: string, state: CredentialState & TPayload): Promise<string> {
    const existingRaw = await this.redis.get(this.tokenKey(token));
    if (existingRaw === null) {
      // Mirror memory store: unknown tokens are no-ops, not resurrections.
      return token;
    }
    const existing = JSON.parse(existingRaw) as CredentialState & TPayload;
    const ttlMs = Math.max(0, state.expiresAt - this.clock.now());
    if (ttlMs <= 0) {
      await this.revoke(token);
      return token;
    }
    // `XX`: a revoke that landed since the read above wins — never re-create.
    const written = await this.redis.set(
      this.tokenKey(token),
      JSON.stringify(state),
      "PX",
      ttlMs,
      "XX",
    );
    if (written !== null && existing.userId !== state.userId) {
      await this.redis.srem(this.userKey(existing.userId), token);
      await this.redis.sadd(this.userKey(state.userId), token);
    }
    return token;
  }

  async markRotated(token: string, state: CredentialState & TPayload): Promise<boolean> {
    const key = this.tokenKey(token);
    const ttlMs = state.expiresAt - this.clock.now();
    if (ttlMs <= 0) return false;
    const json = JSON.stringify(state);
    if (this.redis.eval) {
      return Number(await this.redis.eval(MARK_ROTATED, 1, key, json, String(ttlMs))) === 1;
    }
    const raw = await this.redis.get(key);
    if (raw === null || (JSON.parse(raw) as CredentialState).rotatedAt !== undefined) return false;
    return (await this.redis.set(key, json, "PX", ttlMs, "XX")) !== null;
  }

  async revoke(token: string): Promise<void> {
    const raw = await this.redis.get(this.tokenKey(token));
    if (raw === null) return;
    const state = JSON.parse(raw) as CredentialState & TPayload;
    await this.redis.del(this.tokenKey(token));
    await this.redis.srem(this.userKey(state.userId), token);
  }

  async touch(token: string, at: number, current?: CredentialState & TPayload): Promise<void> {
    // `current` is the state `retrieve` just read (no second GET); otherwise read it.
    let state: CredentialState & TPayload;
    if (current) {
      state = { ...current };
    } else {
      const raw = await this.redis.get(this.tokenKey(token));
      if (raw === null) return;
      state = JSON.parse(raw) as CredentialState & TPayload;
    }
    state.lastSeenAt = at;
    // Preserve the remaining TTL — re-derive from the (unchanged) expiresAt so
    // touching never resurrects or extends a credential past its expiry.
    const ttlMs = Math.max(0, state.expiresAt - this.clock.now());
    if (ttlMs <= 0) return;
    // `XX`: the state may have been read before a concurrent revoke — never
    // re-create a deleted credential.
    await this.redis.set(this.tokenKey(token), JSON.stringify(state), "PX", ttlMs, "XX");
  }

  async revokeAllForUser(userId: string): Promise<number> {
    const setKey = this.userKey(userId);
    const tokens = await this.redis.smembers(setKey);
    if (tokens.length === 0) return 0;
    // One `DEL` per key: on a Redis Cluster the keys of one command must share a slot.
    const removed = await Promise.all(tokens.map((t) => this.redis.del(this.tokenKey(t))));
    // Prune just the tokens we revoked rather than `del(setKey)` — a
    // concurrent `persist` may have added a fresh token to the set between
    // `smembers` and this point, and we don't want to orphan it.
    await this.redis.srem(setKey, ...tokens);
    return removed.reduce((sum, n) => sum + n, 0);
  }

  async listForUser(
    userId: string,
  ): Promise<Array<CredentialState & TPayload & { token: string }>> {
    const setKey = this.userKey(userId);
    const tokens = await this.redis.smembers(setKey);
    if (tokens.length === 0) return [];
    const now = this.clock.now();
    const out: Array<CredentialState & TPayload & { token: string }> = [];
    const dead: string[] = [];
    for (const token of tokens) {
      const raw = await this.redis.get(this.tokenKey(token));
      if (raw === null) {
        dead.push(token);
        continue;
      }
      const state = JSON.parse(raw) as CredentialState & TPayload;
      if (state.expiresAt <= now) {
        dead.push(token);
        continue;
      }
      out.push({ ...state, token });
    }
    if (dead.length > 0) {
      await this.redis.srem(setKey, ...dead);
    }
    return out;
  }
}

interface RedisDenylistStoreOptions {
  redis: RedisLike;
  /** Key prefix. Defaults to `aooth:dl`. Combined as `<prefix>:<jti>`. */
  prefix?: string;
  /** Optional clock for testability (see `CredentialStoreRedis`). */
  clock?: Clock;
}

/**
 * Redis-backed `DenylistStore`. Each entry is a counter (`INCR` — the call that
 * brings it to 1 is the one that listed the token) with a TTL of `expiresAt -
 * now`, so Redis self-evicts it once the underlying token would have expired
 * anyway. `cleanup` is a no-op for that reason.
 */
export class DenylistStoreRedis implements DenylistStore {
  private readonly redis: RedisLike;
  private readonly prefix: string;
  private readonly clock: Clock;

  constructor(opts: RedisDenylistStoreOptions) {
    this.redis = opts.redis;
    this.prefix = opts.prefix ?? "aooth:dl";
    this.clock = opts.clock ?? defaultClock;
  }

  private key(jti: string): string {
    return `${this.prefix}:${jti}`;
  }

  async add(jti: string, expiresAt: number): Promise<boolean> {
    const ttlMs = expiresAt - this.clock.now();
    if (ttlMs <= 0) return true;
    const added = (await this.redis.incr(this.key(jti))) === 1;
    await this.redis.pexpire(this.key(jti), ttlMs);
    return added;
  }

  async has(jti: string): Promise<boolean> {
    const n = await this.redis.exists(this.key(jti));
    return n > 0;
  }

  async cleanup(): Promise<number> {
    // Redis evicts expired keys automatically via PX TTL — nothing to do.
    return 0;
  }
}

interface RedisRateLimitStoreOptions {
  redis: RedisLike;
  /** Key prefix. Defaults to `aooth:rl`. Combined as `<prefix>:<limiter key>`. */
  prefix?: string;
}

/**
 * Redis-backed `RateLimitStore` (RL.spec.md §4.3) — one atomic `INCR` per
 * hit, `PEXPIRE` on first increment for garbage collection.
 *
 * Correctness never depends on the TTL: the limiter embeds the window start
 * in the key, so a new window is a new key. If the process dies between
 * `incr` and `pexpire`, the TTL-less key leaks a few bytes but is never
 * counted again.
 */
export class RateLimitStoreRedis implements RateLimitStore {
  private readonly redis: RedisLike;
  private readonly prefix: string;

  constructor(opts: RedisRateLimitStoreOptions) {
    this.redis = opts.redis;
    this.prefix = opts.prefix ?? "aooth:rl";
  }

  private key(key: string): string {
    return `${this.prefix}:${key}`;
  }

  async hit(key: string, ttlMs: number): Promise<number> {
    const k = this.key(key);
    const count = await this.redis.incr(k);
    if (count === 1) await this.redis.pexpire(k, ttlMs);
    return count;
  }

  async get(key: string): Promise<number> {
    const raw = await this.redis.get(this.key(key));
    return raw ? Number(raw) || 0 : 0;
  }

  async expire(key: string, ttlMs: number): Promise<void> {
    await this.redis.pexpire(this.key(key), ttlMs);
  }

  async reset(key: string): Promise<void> {
    await this.redis.del(this.key(key));
  }
}
