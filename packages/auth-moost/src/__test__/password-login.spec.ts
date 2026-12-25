import { UserAuthError, UserStoreMemory, type UserStoreUpdate } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { OAUTH_CSRF_COOKIE } from "../oauth/oauth-csrf";
import type { OAuthRuntime } from "../oauth/oauth-runtime";
import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import type { AuthWorkflowOpts } from "../workflow/auth-workflow.opts";
import {
  completeAccept,
  FlowWorkflow,
  INVITEE_PASSWORD,
  issueInvite,
  prepareFlowApp,
  type PreparedFlowApp,
  setPasswordInput,
} from "./flow-utils";

// Code resend waits read `Date.now()`: a faked clock moves past them at once.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** The browser the provider sent back. */
const SSO_COOKIE = { cookie: `${OAUTH_CSRF_COOKIE}=seed` };
const PASSWORD = "Password123!";
const NEW_PASSWORD = "NewPassword456!";

/** `ctx.isFirstLogin` as each `afterLogin` saw it, in order. */
const firstLogins: Array<boolean | undefined> = [];
/** How many times the login / invite `extra-step` ran. */
const extraSteps = { n: 0 };
const delivered: AuthDeliveryPayload[] = [];
/** Store reads made while the two pre-sign-in checks ran. */
const checkReads = { on: false, n: 0 };
/** Writes of `account.lastLogin`. */
const stamps = { n: 0 };
/** Test seams of {@link Capturing}. */
const seams = {
  mfa: false,
  federatedCandidate: "",
  federatedOutcome: "needs-link" as "needs-link" | "linked",
  /** Called between `check-password-unchanged` and `check-can-sign-in`. */
  betweenChecks: undefined as ((subject: string) => Promise<void>) | undefined,
  /** Called at `extra-step`, the last step before those checks. */
  beforeChecks: undefined as ((subject: string) => Promise<void>) | undefined,
};

class CountingStore extends UserStoreMemory {
  override async findById(id: string) {
    if (checkReads.on) checkReads.n++;
    return super.findById(id);
  }
  override async update(id: string, update: UserStoreUpdate) {
    const account = update.set?.account;
    if (account?.lastLogin !== undefined) stamps.n++;
    return super.update(id, update);
  }
}

@Inherit()
@Injectable()
@Controller()
class Capturing extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload);
  }
  protected override afterLogin(ctx: AuthWfCtx): void {
    firstLogins.push(ctx.isFirstLogin);
  }
  override extraStep(ctx: AuthWfCtx): unknown {
    extraSteps.n++;
    return ctx.subject ? seams.beforeChecks?.(ctx.subject) : undefined;
  }
  protected override resolveFinalize(_ctx: AuthWfCtx): NonNullable<AuthWfCtx["finalize"]> {
    return { notifyNewDevice: true, redirect: false };
  }
  protected override resolveMfaPolicy(ctx: AuthWfCtx) {
    const base = super.resolveMfaPolicy(ctx) as NonNullable<AuthWfCtx["mfaPolicy"]>;
    return seams.mfa ? base : { ...base, mode: "disabled" as const };
  }
  protected override resolveSignupPolicy(_ctx: AuthWfCtx): NonNullable<AuthWfCtx["signup"]> {
    return { allowSignup: true, collectUsername: false };
  }
  override async checkPasswordUnchanged(ctx: AuthWfCtx): Promise<undefined> {
    checkReads.on = true;
    await super.checkPasswordUnchanged(ctx);
    if (seams.betweenChecks && ctx.subject && !ctx.aborted) await seams.betweenChecks(ctx.subject);
    return undefined;
  }
  override async checkCanSignIn(ctx: AuthWfCtx): Promise<undefined> {
    try {
      return await super.checkCanSignIn(ctx);
    } finally {
      checkReads.on = false;
    }
  }
  /** A provider whose verified profile matches an existing account. */
  protected override oauthRuntime(): Promise<OAuthRuntime> {
    const profile = { provider: "test", subject: "sub-1", email: "fed@example.test" };
    return Promise.resolve({
      registry: {
        verifyState: async () => ({ provider: "test", random: "seed" }),
        deriveSeededPkce: () => ({ verifier: "v", nonce: "n" }),
        require: () => ({ exchange: async () => profile }),
        redirectUri: () => "https://app.test/callback",
      },
      federated: {
        resolveUser: async () =>
          seams.federatedOutcome === "linked"
            ? { kind: "linked", userId: seams.federatedCandidate }
            : { kind: "needs-link", candidateUserId: seams.federatedCandidate },
        linkIdentity: async () => undefined,
        isLinked: async () => true,
        touchLogin: async () => undefined,
      },
    } as unknown as OAuthRuntime);
  }
}

async function boot(workflowOpts?: Partial<AuthWorkflowOpts>): Promise<PreparedFlowApp> {
  firstLogins.length = 0;
  extraSteps.n = 0;
  delivered.length = 0;
  checkReads.on = false;
  checkReads.n = 0;
  stamps.n = 0;
  seams.mfa = false;
  seams.federatedOutcome = "needs-link";
  seams.betweenChecks = undefined;
  seams.beforeChecks = undefined;
  return prepareFlowApp({
    workflowClass: Capturing,
    workflowOpts,
    userStore: new CountingStore(undefined, { handleFields: ["email"] }),
    // Recognition on: a sign-in without the cookie is from an unrecognized device.
    userConfig: { deviceTrust: { secret: "test-device-trust-secret" } },
  });
}

/** An account that has never signed in, with a confirmed email (the notice recipient). */
function seedNeverSignedIn(app: PreparedFlowApp, email: string): Promise<string> {
  return app.seedUser(email, PASSWORD, {
    mfa: { methods: [{ name: "email", value: email, confirmed: true }] },
  });
}

const notices = () => delivered.filter((d) => d.kind === "new-device-notice").length;
const lastCode = (kind: string) =>
  (delivered.findLast((d) => d.kind === kind) as { code: string }).code;
const later = () => vi.setSystemTime(Date.now() + 120_000);

/** The provider's callback landing on the login flow (outcome per `seams`). */
const federatedCallback = (app: PreparedFlowApp) =>
  app.post(
    "/auth/trigger",
    { wfid: "auth/login/flow", input: { formData: { state: "s", code: "c" } } },
    SSO_COOKIE,
  );

function expectFinished(res: Awaited<ReturnType<PreparedFlowApp["login"]>>): void {
  expect(res.body.finished, JSON.stringify(res.body).slice(0, 300)).toBe(true);
  expect(res.body.message?.level).not.toBe("error");
}

// WHY: `isFirstLogin` must be true exactly when the account had never
// completed a sign-in before this login, whatever the credential. A password
// sign-in read it AFTER `users.login()` had stamped `lastLogin`, so it was
// always `false` there: first-login steps never ran for it, and an account's
// very first sign-in got a "new sign-in" email. Signup and recovery
// auto-logins never set it at all.
describe("isFirstLogin", () => {
  it("password: the first sign-in is a first login (extra-step, no new-device mail); the second is not", async () => {
    const app = await boot();
    await seedNeverSignedIn(app, "alice@example.test");

    expectFinished(await app.login("alice@example.test", PASSWORD));
    expect(firstLogins).toEqual([true]);
    expect(extraSteps.n).toBe(1);
    expect(notices()).toBe(0);

    later();
    expectFinished(await app.login("alice@example.test", PASSWORD));
    expect(firstLogins).toEqual([true, false]);
    expect(extraSteps.n).toBe(1);
    expect(notices()).toBe(1);
  });

  it("the new-device mail names the browser and the system, when they are known", async () => {
    const app = await boot();
    await seedNeverSignedIn(app, "alice@example.test");
    const signIn = async (userAgent?: string) => {
      const started = await app.start("auth/login/flow");
      const res = await app.submit(
        started.body.wfs,
        { formData: { username: "alice@example.test", password: PASSWORD } },
        userAgent ? { "user-agent": userAgent } : {},
      );
      expectFinished(res);
      later();
    };
    await signIn(); // the first login sends none
    await signIn("Mozilla/5.0 (Windows NT 10.0) Firefox/130.0");
    await signIn();
    const labels = delivered
      .filter((d) => d.kind === "new-device-notice")
      .map((d) => "deviceLabel" in d && d.deviceLabel);
    expect(labels).toEqual(["Firefox on Windows", false]);
  });

  it("password + a second factor: still the first login once the code is entered", async () => {
    const app = await boot();
    seams.mfa = true;
    await seedNeverSignedIn(app, "mfa@example.test");

    const atCode = await app.login("mfa@example.test", PASSWORD);
    expect(atCode.body.inputRequired?.context?.public?.pincode).toBeDefined();
    const done = await app.submit(atCode.body.wfs, {
      formData: { code: lastCode("mfa-pincode"), rememberDevice: false },
    });
    expectFinished(done);
    expect(firstLogins).toEqual([true]);
    expect(extraSteps.n).toBe(1);
    expect(notices()).toBe(0);
  });

  it("invite: an auto-login accept is the first login, so the later password sign-in is not; a fresh-login accept leaves the first login to the password", async () => {
    const auto = await boot();
    await issueInvite(auto, "inv@example.test");
    const atPassword = await auto.submit(auto.emails[0].token, {});
    await completeAccept(auto, atPassword.body.wfs);
    expect(firstLogins).toEqual([true]);
    later();
    expectFinished(await auto.login("inv@example.test", INVITEE_PASSWORD));
    expect(firstLogins).toEqual([true, false]);
    expect(notices()).toBe(1);

    const fresh = await boot({ autoLoginOnInvite: false });
    await issueInvite(fresh, "inv2@example.test");
    const atPassword2 = await fresh.submit(fresh.emails[0].token, {});
    await completeAccept(fresh, atPassword2.body.wfs);
    expect(firstLogins).toEqual([]); // no session: not a login
    later();
    expectFinished(await fresh.login("inv2@example.test", INVITEE_PASSWORD));
    expect(firstLogins).toEqual([true]);
    expect(notices()).toBe(0);
  });

  it("federated: a first sign-in through a link proven with the password is a first login; the next one is not", async () => {
    const app = await boot();
    const id = await seedNeverSignedIn(app, "fed@example.test");
    seams.federatedCandidate = id;

    const atProof = await federatedCallback(app);
    expect(atProof.body.inputRequired, JSON.stringify(atProof.body).slice(0, 300)).toBeDefined();
    expectFinished(
      await app.submit(atProof.body.wfs, { formData: { password: PASSWORD } }, SSO_COOKIE),
    );
    expect(firstLogins).toEqual([true]);
    expect(extraSteps.n).toBe(1);
    expect(notices()).toBe(0);

    later();
    seams.federatedOutcome = "linked";
    expectFinished(await federatedCallback(app));
    expect(firstLogins).toEqual([true, false]);
    expect(extraSteps.n).toBe(1);
    expect(notices()).toBe(1);
  });

  it("signup and recovery auto-logins decide it too", async () => {
    const app = await boot({ autoLoginOnRecover: true });
    const started = await app.start("auth/signup/flow");
    const atCode = await app.submit(started.body.wfs, {
      formData: { email: "new@example.test" },
    });
    const atPassword = await app.submit(atCode.body.wfs, {
      formData: { code: lastCode("signup-pincode"), rememberDevice: false },
    });
    expectFinished(await app.submit(atPassword.body.wfs, setPasswordInput));
    expect(firstLogins).toEqual([true]);

    // A recovery by an account that never signed in is its first login.
    await seedNeverSignedIn(app, "rec@example.test");
    later();
    const recovery = await app.start("auth/recovery/flow");
    const atRecoveryCode = await app.submit(recovery.body.wfs, {
      formData: { email: "rec@example.test" },
    });
    const atNewPassword = await app.submit(atRecoveryCode.body.wfs, {
      formData: { code: lastCode("recovery-pincode"), rememberDevice: false },
    });
    expectFinished(await app.submit(atNewPassword.body.wfs, setPasswordInput));
    expect(firstLogins).toEqual([true, true]);
  });
});

// WHY: `users.login()` stamped `lastLogin` (and reset the failed count) the
// moment the password verified — before the run's later pauses — so a first
// attempt abandoned at the MFA code or a forced password change used up the
// first login, and a password sign-in with a second factor wrote `lastLogin`
// twice. The password steps now only verify; `record-login` stamps the login
// once the sign-in completes, as for every other credential.
describe("a password sign-in is recorded when it completes", () => {
  it("abandoned at the forced password change: the next sign-in is still the first login", async () => {
    const app = await boot();
    const id = await seedNeverSignedIn(app, "init@example.test");
    await app.users.update(id, { password: { isInitial: true } } as never);
    const abandoned = await app.login("init@example.test", PASSWORD);
    expect(abandoned.body.inputRequired?.payload?.id).toBe("SetPasswordForm");
    expect((await app.users.getUser(id)).account.lastLogin).toBe(0);

    later();
    const atForm = await app.login("init@example.test", PASSWORD);
    expect(atForm.body.inputRequired?.payload?.id).toBe("SetPasswordForm");
    expectFinished(await app.submit(atForm.body.wfs, setPasswordInput));
    expect(firstLogins).toEqual([true]);
    expect(extraSteps.n).toBe(1);
    expect(notices()).toBe(0);
  });

  it("abandoned at the MFA code form: the next sign-in is still the first login", async () => {
    const app = await boot();
    seams.mfa = true;
    const id = await seedNeverSignedIn(app, "code@example.test");
    const abandoned = await app.login("code@example.test", PASSWORD);
    expect(abandoned.body.inputRequired?.context?.public?.pincode).toBeDefined();
    expect((await app.users.getUser(id)).account.lastLogin).toBe(0);

    later();
    const atCode = await app.login("code@example.test", PASSWORD);
    const done = await app.submit(atCode.body.wfs, {
      formData: { code: lastCode("mfa-pincode"), rememberDevice: false },
    });
    expectFinished(done);
    expect(firstLogins).toEqual([true]);
    expect(extraSteps.n).toBe(1);
    expect(notices()).toBe(0);
  });

  it("writes lastLogin once per completed sign-in: password, password + code, password-proven link", async () => {
    const app = await boot();
    const id = await seedNeverSignedIn(app, "once@example.test");
    expectFinished(await app.login("once@example.test", PASSWORD));
    expect(stamps.n).toBe(1);

    later();
    seams.mfa = true;
    stamps.n = 0;
    const atCode = await app.login("once@example.test", PASSWORD);
    expect(stamps.n).toBe(0);
    expectFinished(
      await app.submit(atCode.body.wfs, {
        formData: { code: lastCode("mfa-pincode"), rememberDevice: false },
      }),
    );
    expect(stamps.n).toBe(1);

    later();
    seams.mfa = false;
    seams.federatedCandidate = id;
    stamps.n = 0;
    const atProof = await federatedCallback(app);
    expectFinished(
      await app.submit(atProof.body.wfs, { formData: { password: PASSWORD } }, SSO_COOKIE),
    );
    expect(stamps.n).toBe(1);
  });
});

// WHY: `check-password-unchanged` and `check-can-sign-in` ran back to back,
// each on its own fresh read of the account. They now share one fresh read —
// same checks, same order, same outcomes — and the second reads again if
// anything was written through `users` in between.
describe("pre-sign-in checks", () => {
  it("run on one fresh read, and read again after a write in between", async () => {
    const app = await boot();
    await seedNeverSignedIn(app, "chk@example.test");
    expectFinished(await app.login("chk@example.test", PASSWORD));
    expect(checkReads.n).toBe(1);

    // A lock written between the two checks is still caught by the second.
    seams.betweenChecks = (subject) => app.users.lockAccount(subject, "admin", 60_000);
    checkReads.n = 0;
    const locked = await app.login("chk@example.test", PASSWORD);
    expect(locked.body.message).toMatchObject({
      level: "error",
      text: "Account locked, please try again later",
    });
    expect(locked.body.data?.accessToken).toBeUndefined();
    expect(checkReads.n).toBe(2);

    // Same order: a password change AND a lock since the password was verified
    // answer with the password change.
    seams.betweenChecks = undefined;
    await app.seedUser("order@example.test", PASSWORD);
    seams.beforeChecks = async (subject) => {
      later(); // a new `password.lastChanged`
      await app.users.setPassword(subject, NEW_PASSWORD);
      await app.users.lockAccount(subject, "admin", 60_000);
    };
    const res = await app.login("order@example.test", PASSWORD);
    expect(res.body.message).toMatchObject({
      level: "error",
      text: "Your password was changed. Please sign in again.",
    });
  });

  it("also refuse a password replaced after the run's own forced change", async () => {
    const app = await boot();
    const id = await seedNeverSignedIn(app, "twice@example.test");
    await app.users.update(id, { password: { isInitial: true } } as never);
    const atForm = await app.login("twice@example.test", PASSWORD);
    expect(atForm.body.inputRequired?.payload?.id).toBe("SetPasswordForm");
    seams.beforeChecks = async (subject) => {
      later();
      await app.users.setPassword(subject, "Another123!");
    };
    const res = await app.submit(atForm.body.wfs, setPasswordInput);
    expect(extraSteps.n).toBe(1);
    expect(res.body.message).toMatchObject({
      level: "error",
      text: "Your password was changed. Please sign in again.",
    });
    expect(res.body.data?.accessToken).toBeUndefined();
  });

  it("consult the app's assertCanSignIn, handing it the shared fresh row", async () => {
    // WHY: `assertCanSignIn` is the override seam of the account check — an
    // app's `UserService` subclass (an app-level suspension, say) must still
    // be consulted at `check-can-sign-in`, not bypassed by the shared read.
    const app = await boot();
    const id = await seedNeverSignedIn(app, "seam@example.test");
    const calls: Array<[string, unknown]> = [];
    vi.spyOn(app.users, "assertCanSignIn").mockImplementation(async (userId, fresh) => {
      calls.push([userId, fresh]);
      throw new UserAuthError("INACTIVE");
    });
    const res = await app.login("seam@example.test", PASSWORD);
    expect(res.body.message).toMatchObject({ level: "error", text: "Invalid credentials" });
    expect(calls[0]?.[0]).toBe(id);
    expect(calls[0]?.[1]).toMatchObject({ id });
    expect(checkReads.n).toBe(1);
  });
});

// WHY: a paused run must not name an account whose sign-in did not go through:
// a later submit of the same form may be another person's.
describe("a password sign-in that fails after the password was right", () => {
  it("leaves nothing of the account in the paused run, and the form is asked again", async () => {
    const app = await boot();
    await app.seedUser("alice", PASSWORD);
    const mallory = await app.seedUser("mallory", NEW_PASSWORD);
    vi.spyOn(app.users, "getCorrespondenceEmail").mockRejectedValueOnce(
      new UserAuthError("NOT_FOUND"),
    );
    const refused = await app.login("alice", PASSWORD);
    expect(refused.body.inputRequired?.payload?.id).toBe("LoginCredentialsForm");
    const { context } = app.savedStates.at(-1) as { context: AuthWfCtx };
    expect(context.subject).toBeUndefined();
    expect(context.passwordStamp).toBeUndefined();
    expect(context.isFirstLogin).toBeUndefined();

    const res = await app.submit(refused.body.wfs, {
      formData: { username: "mallory", password: NEW_PASSWORD },
    });
    expect(res.body.finished, JSON.stringify(res.body).slice(0, 300)).toBe(true);
    expect((await app.auth.validate(res.body.data!.accessToken))?.userId).toBe(mallory);
  });
});
