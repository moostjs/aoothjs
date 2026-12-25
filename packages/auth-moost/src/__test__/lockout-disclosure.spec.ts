import { type RateLimitStore, RateLimitStoreMemory } from "@aooth/auth";
import { describe, expect, it } from "vite-plus/test";

import type { AuthWorkflowOpts } from "../workflow/auth-workflow.opts";
import { prepareFlowApp } from "./flow-utils";

// S5 (W6): the lock message must not reveal which handles exist.

async function messagesFor(
  lockoutDisclosure: AuthWorkflowOpts["lockoutDisclosure"],
  handle: "alice" | "ghost",
  attempts: number,
): Promise<string[]> {
  const app = await prepareFlowApp({
    userConfig: { lockout: { threshold: 3, duration: 60_000 } },
    workflowOpts: {
      ...(lockoutDisclosure && { lockoutDisclosure }),
      lockoutShadowStore: new RateLimitStoreMemory(),
    },
  });
  await app.seedUser("alice", "Password123!");
  const out: string[] = [];
  for (let i = 0; i < attempts; i++) {
    const res = await app.login(handle, "wrong-password");
    out.push(res.body.inputRequired.context.errors.__form);
  }
  return out;
}

const INVALID = "Invalid credentials";
const LOCKED = "Account locked, please try again later";

// Each sign-in hashes a password (scrypt): generous timeouts for a loaded machine.
describe("lockoutDisclosure", { timeout: 30_000 }, () => {
  it("'uniform' (default): an unknown handle locks after the same number of failures", async () => {
    const real = await messagesFor(undefined, "alice", 5);
    const unknown = await messagesFor(undefined, "ghost", 5);
    expect(real).toEqual([INVALID, INVALID, INVALID, LOCKED, LOCKED]);
    expect(unknown).toEqual(real);
  });

  it("'generic': a locked account reads like any failure", async () => {
    expect(await messagesFor("generic", "alice", 5)).toEqual(Array(5).fill(INVALID));
  });

  it("'reveal': only real accounts read as locked", async () => {
    expect(await messagesFor("reveal", "alice", 4)).toEqual([INVALID, INVALID, INVALID, LOCKED]);
    expect(await messagesFor("reveal", "ghost", 4)).toEqual(Array(4).fill(INVALID));
  });
});

/**
 * Everything a client sees of each of `threshold + 3` failed sign-ins for
 * `handle` (default `'uniform'` disclosure): status, the form it lands on, the
 * error code (if any) and the form context — messages included.
 */
async function responses(handle: "alice" | "ghost", threshold: number): Promise<unknown[]> {
  const app = await prepareFlowApp({
    userConfig: { lockout: { threshold, duration: 60_000 } },
    workflowOpts: { lockoutShadowStore: new RateLimitStoreMemory() },
  });
  await app.seedUser("alice", "Password123!");
  const out: unknown[] = [];
  for (let i = 0; i < threshold + 3; i++) {
    const res = await app.login(handle, "wrong-password");
    const body = res.body as {
      code?: string;
      inputRequired?: { payload?: { id?: string }; context?: unknown };
    };
    out.push({
      status: res.status,
      code: body.code,
      form: body.inputRequired?.payload?.id,
      context: body.inputRequired?.context,
    });
  }
  return out;
}

describe("lockoutDisclosure 'uniform' — property: unknown ≡ real", { timeout: 60_000 }, () => {
  it.each([1, 2, 3, 5])(
    "threshold %i: an unknown handle answers threshold + 3 attempts exactly like a real account",
    async (threshold) => {
      const real = await responses("alice", threshold);
      // The real account does lock within the window (the property is not vacuous).
      expect(JSON.stringify(real.at(-1))).toContain(LOCKED);
      expect(await responses("ghost", threshold)).toEqual(real);
    },
  );
});

async function sequence(
  handle: string,
  shadowStore: (store: RateLimitStoreMemory) => RateLimitStore = (store) => store,
): Promise<string[]> {
  // One injected clock for the account lock and the shadow store: with the
  // wall clock, a slow machine let the 300 ms lock lapse between attempts.
  let now = 1_700_000_000_000;
  const clock = () => now;
  const app = await prepareFlowApp({
    userConfig: { lockout: { threshold: 3, duration: 300 }, clock },
    workflowOpts: {
      lockoutShadowStore: shadowStore(new RateLimitStoreMemory({ clock: { now: clock } })),
    },
  });
  await app.seedUser("alice", "Password123!");
  const attempt = async () => {
    const res = await app.login(handle, "wrong-password");
    return res.body.inputRequired.context.errors.__form as string;
  };
  const out: string[] = [];
  for (let i = 0; i < 4; i++) out.push(await attempt());
  now += 400; // the lock expires
  for (let i = 0; i < 4; i++) out.push(await attempt());
  return out;
}

describe(
  "lockoutDisclosure 'uniform' — exact mirror and bounded store (H4/M1)",
  { timeout: 30_000 },
  () => {
    // WHY: a lapsed lock starts the count over — one wrong password must not
    // lock the account again — and an unknown handle must read the same.
    it("an unknown handle reads exactly like a real account after its lock expires", async () => {
      const real = await sequence("alice");
      const period = [INVALID, INVALID, INVALID, LOCKED];
      expect(real).toEqual([...period, ...period]);
      expect(await sequence("ghost")).toEqual(real);
    });

    it("a shadow store without `reset` keeps the count through a lapsed lock (the documented limit)", async () => {
      const withoutReset = (store: RateLimitStoreMemory): RateLimitStore => ({
        hit: (key, ttl) => store.hit(key, ttl),
        get: (key) => store.get(key),
        expire: (key, ttl) => store.expire(key, ttl),
      });
      const first = [INVALID, INVALID, INVALID, LOCKED];
      const afterLapse = [INVALID, LOCKED, LOCKED, LOCKED];
      expect(await sequence("ghost", withoutReset)).toEqual([...first, ...afterLapse]);
    });

    it("keys are fixed-size hashes and an oversized handle never reaches the store", async () => {
      const keys: string[] = [];
      class Spy extends RateLimitStoreMemory {
        override async hit(key: string, ttl: number) {
          keys.push(key);
          return super.hit(key, ttl);
        }
      }
      const app = await prepareFlowApp({
        userConfig: { lockout: { threshold: 5, duration: 60_000 } },
        workflowOpts: { lockoutShadowStore: new Spy() },
      });
      const login = async (username: string) => {
        return app.login(username, "p");
      };
      const huge = await login("x".repeat(64 * 1024));
      expect(huge.body.inputRequired.context.errors.username).toBeTruthy();
      expect(keys).toEqual([]);
      await login("y".repeat(256));
      expect(keys).toHaveLength(1);
      expect(keys[0].length).toBeLessThan(64);
    });

    it("RateLimitStoreMemory({ maxEntries }) bounds the counters it keeps", async () => {
      const store = new RateLimitStoreMemory({ maxEntries: 3 });
      for (const k of ["a", "b", "c", "d", "e"]) await store.hit(k, 60_000);
      expect(await store.get("a")).toBe(0);
      expect(await store.get("b")).toBe(0);
      expect(await store.get("e")).toBe(1);
      await store.expire("c", 60_000); // touched → evicted last
      await store.hit("f", 60_000);
      expect(await store.get("c")).toBe(1);
      expect(await store.get("d")).toBe(0);
    });
  },
);

// WHY: the shadow counter folds case and outer space, the user store may not.
// Failures under a spelling only the shadow counter takes for the handle must
// not tell a real account ("invalid": its own count is untouched) from nobody
// ("locked").
describe("lockoutDisclosure 'uniform' — other spellings of the handle", { timeout: 60_000 }, () => {
  const THRESHOLD = 3;
  const boot = async () => {
    const app = await prepareFlowApp({
      userConfig: { lockout: { threshold: THRESHOLD, duration: 60_000 } },
      workflowOpts: { lockoutShadowStore: new RateLimitStoreMemory() },
    });
    await app.seedUser("alice", "Password123!");
    const failWith = async (handle: string) =>
      (await app.login(handle, "wrong-password")).body.inputRequired.context.errors.__form;
    return { app, failWith };
  };

  it.each([
    ["alice", " alice"],
    ["alice", "ALICE"],
    ["ghost", " ghost"],
    ["ghost", "GHOST"],
  ])("%s, after as many failures as lock it on '%s'", async (handle, spelling) => {
    const { failWith } = await boot();
    const read: string[] = [];
    for (let i = 0; i < THRESHOLD; i++) read.push(await failWith(spelling));
    read.push(await failWith(handle));
    expect(read).toEqual([INVALID, INVALID, INVALID, LOCKED]);
  });

  it("the right password still signs in, and the shadow count starts over with it", async () => {
    const { app, failWith } = await boot();
    for (let i = 0; i < THRESHOLD; i++) await failWith(" alice");
    expect(await failWith("alice")).toBe(LOCKED);
    const signedIn = await app.login("alice", "Password123!");
    expect(signedIn.body.inputRequired?.payload?.id).toBe("EnrollPickMethodForm");
    // not locked, and an earlier failure is not held against a user who signs in
    expect(await failWith("alice")).toBe(INVALID);
  });
});

describe("an account locked with `lockAccount()`", { timeout: 60_000 }, () => {
  const T = 3;
  const DURATION = 60_000;

  async function boot(lockoutDisclosure?: AuthWorkflowOpts["lockoutDisclosure"]) {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const app = await prepareFlowApp({
      userConfig: { lockout: { threshold: T, duration: DURATION }, clock },
      workflowOpts: {
        ...(lockoutDisclosure && { lockoutDisclosure }),
        lockoutShadowStore: new RateLimitStoreMemory({ clock: { now: clock } }),
      },
    });
    await app.seedUser("alice", "Password123!");
    const userId = await app.seedUser("mallory", "Password123!");
    await app.users.lockAccount(userId, "Unusual payments");
    const attempt = async (handle: string, password = "wrong-password") => {
      const { status, body } = await app.login(handle, password);
      const { payload, context } = body.inputRequired;
      return { status, form: payload?.id, errors: context.errors };
    };
    /** `threshold + 2` wrong passwords, the time of a lock, and as many again. */
    const series = async (handle: string) => {
      const out = [];
      for (let i = 0; i < T + 2; i++) out.push(await attempt(handle));
      now += DURATION + 1;
      for (let i = 0; i < T + 2; i++) out.push(await attempt(handle));
      return out;
    };
    return { attempt, series };
  }
  const texts = (series: { errors: { __form?: string } }[]) => series.map((r) => r.errors.__form);

  // WHY: "Account locked" to the first wrong password tells a stranger that the
  // name exists, and that somebody locked it.
  it("answers wrong passwords like an unknown name and like a normal account", async () => {
    const { series } = await boot();
    const byHand = await series("mallory");
    const period = [INVALID, INVALID, INVALID, LOCKED, LOCKED];
    expect(texts(byHand)).toEqual([...period, ...period]);
    expect(byHand).toEqual(await series("ghost"));
    expect(byHand).toEqual(await series("alice"));
  });

  it("tells the lock to the right password", async () => {
    const { attempt } = await boot();
    expect((await attempt("mallory", "Password123!")).errors.__form).toBe(LOCKED);
  });

  it("'generic' never tells it, 'reveal' only to the right password", async () => {
    const generic = await boot("generic");
    expect((await generic.attempt("mallory", "Password123!")).errors.__form).toBe(INVALID);
    const reveal = await boot("reveal");
    expect((await reveal.attempt("mallory")).errors.__form).toBe(INVALID);
    expect((await reveal.attempt("mallory", "Password123!")).errors.__form).toBe(LOCKED);
  });
});
