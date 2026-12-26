import type { AuthCredential, AuthEmailEvent, AuthSmsEvent } from "@aooth/auth";
import { type AuditEvent, AuthGuarded, type ConsentEvent, Public, UserId } from "@aooth/auth-moost";
import type { UserService } from "@aooth/user";
import { Body, Delete, Get, Post } from "@moostjs/event-http";
import { Controller, Param } from "moost";

import type { AppDb } from "./db";
import type { WfStoreClock } from "./wf-store";
import { TEST_CLIENT_ID } from "./test-client-document";

/**
 * Shape captured by `DemoConsentStore.recordOtpChannelConsent` (a sibling
 * audit-record to `ConsentEvent` — `channel`/`target`/`disclosure` are
 * OTP-specific fields that don't belong on the published `ConsentEvent`).
 */
export type OtpConsentRecord = {
  channel: "email" | "sms";
  target: string;
  disclosure: string;
  at: number;
};

export interface TestMailboxDeps {
  /** Live reference to the captured-email buffer (mutated in place). */
  emails: AuthEmailEvent[];
  /** Live reference to the captured-SMS buffer (mutated in place). */
  sms: AuthSmsEvent[];
  /**
   * Truncates every app DB table and re-runs the demo seed. Returns the
   * number of seeded users so Playwright specs can assert the reset
   * actually re-populated fixtures (vs. silently failing).
   */
  reseed: () => Promise<number>;
  /**
   * Look-up handle for `GET /__test/totp-secret/:username`. Playwright specs
   * need the TOTP secret to compute a current code for users like `t1_grace`
   * / `t1_multi_mfa` — secrets are randomized each seed cycle so they can't
   * be hard-coded in test code.
   */
  userService: UserService;
  /**
   * The auth credential orchestrator — used by `POST /__test/token-attenuated`
   * to mint a down-scoped (restrict-only, via the credential's typed
   * `@arbac.attenuate.*` fields) token for the ARBAC attenuation specs,
   * exercising the real credential → guard → ARBAC path.
   */
  authCredential: AuthCredential;
  /**
   * Captured `RecoveryWorkflow.audit(event)` payloads. The demo's recovery
   * subclass pushes here; `/__test/audit` returns the array; `__test/reset`
   * clears it via `length = 0`.
   */
  auditEvents: AuditEvent[];
  /**
   * Consent events captured by `DemoConsentStore.save`, keyed by username.
   * `/__test/consent-log/:username` returns the array for a user; Playwright
   * specs assert end-to-end that a stale-terms-bump login appends a
   * `kind:'terms'` event with the new `version`. Cleared on
   * `POST /__test/reset` via `reseed()` so a prior run doesn't bleed across
   * tests.
   */
  consentLog: Map<string, ConsentEvent[]>;
  /**
   * OTP-channel disclosure records captured by
   * `DemoConsentStore.recordOtpChannelConsent`, keyed by username. Separate
   * from `consentLog` because the record shape carries the literal
   * `target`/`disclosure` the user saw — fields that don't belong on
   * `ConsentEvent`. Drives WF-LOGIN-OTP-DISCLOSURE-01.
   */
  otpConsentLog: Map<string, OtpConsentRecord[]>;
  /**
   * Ordered `{event,userId}` rows recorded by `DemoAuthWorkflow`'s lifecycle
   * hook overrides. `GET /__test/lifecycle` returns the array so the suite can
   * prove each `after*` hook fired (and `afterLogin` fired for the right flows).
   * Cleared by `reseed()` on `POST /__test/reset`.
   */
  lifecycle: { event: string; userId?: string }[];
  /**
   * The `wf_states` table (the durable store `AsWfStore` wraps). Drives the
   * workflow state-strategy spec: `GET /__test/wf-states/count` proves the
   * encapsulated START persists ZERO server rows and that a post-validation
   * pause swaps to `store` (≥ 1 row); `DELETE /__test/wf-states` truncates it
   * to simulate row eviction / a server restart while the user idles on the
   * login form. `POST /__test/reset` already truncates this table (it's in the
   * `reseed()` dropOrder in `app.ts`), but the spec deletes explicitly where it
   * needs a known-zero baseline regardless of reset ordering.
   */
  wfStates: AppDb["tables"]["wfStates"];
  /**
   * The durable wf-state store's clock. `POST /__test/wf-states/advance-clock`
   * shifts it forward so a spec can expire a paused state deterministically
   * (WF-RECOVERY-004) instead of racing a tiny TTL; `POST /__test/reset`
   * rewinds it to real time.
   */
  wfStoreClock: WfStoreClock;
}

/**
 * Factory returns a `@Controller('__test')` class that exposes the captured
 * mailboxes + a reset endpoint to Playwright specs. Mounted ONLY when
 * `process.env.DEMO_MODE === 'test'`. Closure-over-controller pattern mirrors
 * `makeHandoverWorkflow` in `src/workflows/handover.workflow.ts` and the
 * `make<Resource>Controller` factories in `src/controllers/` — the live
 * mailbox refs and the reseed closure are captured by ctor-less methods.
 */
export function createTestMailboxController(
  deps: TestMailboxDeps,
): new (...args: never[]) => unknown {
  const {
    emails,
    sms,
    reseed,
    userService,
    authCredential,
    auditEvents,
    consentLog,
    otpConsentLog,
    lifecycle,
    wfStates,
    wfStoreClock,
  } = deps;

  // Test endpoints take a user-visible handle (`t1_grace`); internals are
  // id-keyed. Resolve-or-throw once so the callers stay one-liners.
  const resolveUser = async (handle: string) => {
    const user = await userService.findByHandle(handle);
    if (!user) throw new Error(`No user ${handle}`);
    return user;
  };

  // `@Public()` bypasses the global auth guard — these endpoints are the
  // entry point used BY tests, before any login has happened.
  @Controller("__test")
  @Public()
  class TestMailboxController {
    @Get("emails")
    listEmails(): AuthEmailEvent[] {
      return emails;
    }

    @Get("sms")
    listSms(): AuthSmsEvent[] {
      return sms;
    }

    @Delete("mailbox")
    clearMailbox(): { ok: true } {
      emails.length = 0;
      sms.length = 0;
      return { ok: true };
    }

    @Post("reset")
    async reset(): Promise<{ ok: true; seeded: number }> {
      emails.length = 0;
      sms.length = 0;
      auditEvents.length = 0;
      wfStoreClock.offsetMs = 0;
      const seeded = await reseed();
      return { ok: true, seeded };
    }

    /**
     * Tier-2 OIDC self-federation landing (OIDC-SELF-01). The demo's own
     * `/auth/authorize` grant 302s the registered `demo-oidc` `redirect_uri`
     * here with `?code&state`; the Playwright spec reads them off `page.url()`
     * and hands the code to a REAL `OidcProvider`. A plain 200 so the browser
     * lands deterministically (not the SPA history-fallback catch-all).
     */
    @Get("oidc-callback")
    oidcCallback(): string {
      return "<!doctype html><title>oidc-callback</title>ok";
    }

    /** The document of a client that is known by its address, see `serveTestClientDocument`. */
    @Get("client-document")
    clientDocument(): object {
      return {
        client_id: TEST_CLIENT_ID,
        client_name: "Order helper",
        redirect_uris: ["http://localhost/__test/oidc-callback"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      };
    }

    /**
     * Mint an access token for a user, optionally down-scoped via the typed
     * `@arbac.attenuate.*` root fields on `DemoAuthCredential` (restrict-only
     * ARBAC attenuation). An empty body mints a FULL-authority token (no
     * attenuate fields set); passing `roles`/`attrs` mints a narrowed PAT-style
     * token. Drives the arbac-attenuation specs end-to-end (credential → auth
     * guard → ARBAC). The test API's `attrs` keys are user-attribute names; the
     * endpoint maps them onto the credential's narrowing columns.
     */
    @Post("token-attenuated/:username")
    async issueAttenuatedToken(
      @Param("username") username: string,
      @Body() body: { roles?: string[]; attrs?: Record<string, unknown> },
    ): Promise<{ accessToken: string }> {
      const user = await resolveUser(username);
      const narrow = body.roles !== undefined || body.attrs !== undefined;
      // Build the typed attenuation payload (flat root fields on the credential
      // model). The atscript-db store persists them as real columns.
      const payload: {
        assumedRoles?: string[];
        scopedTenant?: string;
        scopedDepartment?: string;
      } = {};
      if (body.roles !== undefined) payload.assumedRoles = body.roles;
      if (typeof body.attrs?.tenantId === "string") payload.scopedTenant = body.attrs.tenantId;
      if (typeof body.attrs?.departmentId === "string") {
        payload.scopedDepartment = body.attrs.departmentId;
      }
      const issued = await authCredential.issue(user.id, narrow ? payload : undefined);
      return { accessToken: issued.accessToken };
    }

    /**
     * Returns the live captured-audit buffer (populated by
     * `DemoRecoveryWorkflow.audit()`). Cleared on `POST /__test/reset` and on
     * boot-time `reseed()`.
     */
    @Get("audit")
    listAudit(): AuditEvent[] {
      return auditEvents;
    }

    /**
     * Lifecycle-hook firings recorded by `DemoAuthWorkflow`'s `after*`
     * overrides — drives the WF-HOOKS specs proving each hook fires once at its
     * single uniform point (and that `afterLogin` fires for the right flows).
     */
    @Get("lifecycle")
    listLifecycle(): { event: string; userId?: string }[] {
      return lifecycle;
    }

    /**
     * Auth-guarded probe so Playwright specs can prove that a previously
     * issued access token has been invalidated by a password reset
     * (WF-RECOVERY old-token rejection). Returns the resolved `userId` from
     * the guard — `useAuth()` throws HTTP 401 when the token is missing /
     * expired / revoked. Uses method-level `@AuthGuarded()` to override the
     * class-level `@Public()`.
     */
    @AuthGuarded()
    @Get("whoami")
    whoami(@UserId() userId: string): { userId: string } {
      return { userId };
    }

    /**
     * Surfaces the TOTP secret seeded for `:username`. Used by Playwright
     * specs that exercise the TOTP branch — seed-time secrets rotate per
     * boot so specs can't hard-code. Returns 404 if user lacks a confirmed
     * TOTP method.
     */
    @Get("totp-secret/:username")
    async totpSecret(@Param("username") username: string): Promise<{ secret: string }> {
      const user = await resolveUser(username);
      const method = user.mfa.methods.find((m) => m.name === "totp" && m.confirmed);
      if (!method) throw new Error(`No confirmed TOTP method for ${username}`);
      return { secret: method.value };
    }

    /**
     * Read a user record (mfa.methods + account flags) for Playwright specs
     * that need to assert post-flow store state — e.g. the MFA-enrolment
     * coverage tests pin "skip leaves no unconfirmed method" and
     * "useDifferentMethod cleanup removes the row". Read-only; auth-bypassed
     * since the whole controller is `@Public()` in test mode only.
     */
    @Get("user/:username")
    async readUser(@Param("username") username: string): Promise<{
      id: string;
      username: string;
      roles: string[];
      email?: string;
      phone?: string;
      mfa: {
        methods: Array<{ name: string; confirmed: boolean; value: string }>;
        defaultMethod: string;
      };
      passkeys: { id: string; name: string }[];
      /** How many recovery codes are unused. */
      recoveryCodes: number;
      account: {
        active: boolean;
        locked: boolean;
        lockEnds: number;
        lastLogin: number;
        pendingInvitation?: boolean;
        verifiedEmail?: string;
      };
    }> {
      const user = await resolveUser(username);
      // Surface provisioned roles so e2e can prove federated `created` accounts
      // run `prepareUser` (a present array passes through the DemoUser read
      // model; an absent one would default to `[]`).
      const rawRoles = (user as { roles?: unknown }).roles;
      const roles = Array.isArray(rawRoles) ? (rawRoles as string[]) : [];
      // The `@aooth.user.email` / `@aooth.user.phone` handle columns live on
      // the DemoUser custom shape, not base `UserCredentials` — surface them so
      // promote-to-handle e2e can assert a confirmed channel was written.
      const handles = user as { email?: unknown; phone?: unknown };
      const email = typeof handles.email === "string" ? handles.email : undefined;
      const phone = typeof handles.phone === "string" ? handles.phone : undefined;
      return {
        id: user.id,
        username: user.username,
        roles,
        email,
        phone,
        mfa: {
          methods: user.mfa.methods.map((m) => ({
            name: m.name,
            confirmed: m.confirmed,
            value: m.value,
          })),
          defaultMethod: user.mfa.defaultMethod,
        },
        passkeys: (user.passkeys ?? []).map(({ id, name }) => ({ id, name })),
        recoveryCodes: user.recoveryCodes?.length ?? 0,
        account: {
          active: user.account.active,
          locked: user.account.locked,
          // lockEnds === 0 ⇒ permanent (admin-only / self-service); > 0 ⇒ timed
          // (temporary). Lets lockout specs distinguish the modes without
          // waiting out a timeout.
          lockEnds: user.account.lockEnds,
          // Stamped by `UserService.recordLogin` — written by `login()` AND the
          // passwordless auto-login terminals (invite-accept / signup). Surfaced
          // so the invite / signup specs can prove the first login is recorded
          // (else the first credentialed sign-in re-derives `isFirstLogin`).
          lastLogin: user.account.lastLogin,
          ...(user.account.pendingInvitation !== undefined && {
            pendingInvitation: user.account.pendingInvitation,
          }),
          // Auth-proven correspondence address (invite magic-link click,
          // signup/recovery OTP, federated trusted claim). Surfaced so the
          // verified-correspondence-email e2e (WF-LOGIN-040) can pin the
          // `activate-user` write directly on the record.
          ...(user.account.verifiedEmail !== undefined && {
            verifiedEmail: user.account.verifiedEmail,
          }),
        },
      };
    }

    /**
     * Clear every MFA method on `:username` so an existing seeded user can
     * stand in as a freshly-unenrolled account for the MFA-enrolment
     * Playwright coverage. Avoids polluting `seed.ts` with a one-off
     * `t1_enroll_target` seed user — re-runs reset each test via the existing
     * `__test/reset` hook and selectively zap MFA in the test body. Returns
     * the post-clear method count (always 0 on success) so the caller can
     * assert.
     */
    /**
     * Record the user's `email` handle as its PROVEN inbox
     * (`account.verifiedEmail`) — the precondition of a magic-link sign-in for
     * a seeded user without email MFA (seeded rows prove no inbox).
     */
    @Post("verified-email/:username")
    async verifiedEmail(@Param("username") username: string): Promise<{ ok: true; email: string }> {
      const user = await resolveUser(username);
      const email = (user as { email?: string }).email;
      if (!email) throw new Error(`${username} has no email`);
      await userService.setVerifiedEmail(user.id, email);
      return { ok: true, email };
    }

    @Post("reset-mfa/:username")
    async resetMfa(@Param("username") username: string): Promise<{ ok: true; methods: number }> {
      const user = await resolveUser(username);
      // Iterate names rather than calling a bulk-clear (no such helper today).
      // Snapshot first because `removeMfaMethod` re-reads + filters per call.
      const names = user.mfa.methods.map((m) => m.name);
      for (const name of names) {
        await userService.removeMfaMethod(user.id, name);
      }
      const after = await userService.getUser(user.id);
      return { ok: true, methods: after.mfa.methods.length };
    }

    /**
     * Flip the globalThis flag that drives
     * `DemoInviteWorkflow.duplicateCheck()` into the `'allow'` branch for
     * WF-INVITE-018. Reset to `false` by `__test/reset` (via `reseed()`).
     */
    @Post("allow-duplicate-invites")
    allowDuplicateInvites(): { ok: true } {
      /* eslint-disable no-underscore-dangle -- intentional `__`-prefix marks internal globalThis slot */
      (
        globalThis as { __aoothE2eAllowDuplicateInvites?: boolean }
      ).__aoothE2eAllowDuplicateInvites = true;
      /* eslint-enable no-underscore-dangle */
      return { ok: true };
    }

    /**
     * Return consent events captured for `:username` by
     * `DemoConsentStore.save`. Returns `[]` when the user has never been
     * through a persist-consents step on this app instance.
     */
    @Get("consent-log/:username")
    async consentLogFor(@Param("username") username: string): Promise<ConsentEvent[]> {
      // Consents are keyed by the stable subject id now — resolve the handle.
      const user = await userService.findByHandle(username);
      return user ? (consentLog.get(user.id) ?? []) : [];
    }

    /**
     * Return OTP-channel disclosure records captured for `:username` by
     * `DemoConsentStore.recordOtpChannelConsent`. Returns `[]` when the user
     * has never been through a verify/:channel step on this app instance.
     * Drives WF-LOGIN-OTP-DISCLOSURE-01.
     */
    @Get("otp-consent-log/:username")
    async otpConsentLogFor(@Param("username") username: string): Promise<OtpConsentRecord[]> {
      // OTP-channel consent records are keyed by the stable subject id now.
      const user = await userService.findByHandle(username);
      return user ? (otpConsentLog.get(user.id) ?? []) : [];
    }

    /**
     * Count the durable `wf_states` rows. The workflow state-strategy spec
     * asserts `count === 0` right after an encapsulated START (no server row
     * persisted pre-validation) and `count >= 1` after a step swaps to `store`
     * on first validated input. Empty filter (`{}`) counts every row.
     */
    @Get("wf-states/count")
    async wfStatesCount(): Promise<{ count: number }> {
      const count = await wfStates.count();
      return { count };
    }

    /**
     * Truncate the `wf_states` table — simulates the durable row being evicted
     * or the server restarting while a user idles on the login form. The
     * headline state-strategy fix is that the encapsulated START rides in the
     * `wfs` token, so wiping this table mid-flow must NOT 410 the login. Returns
     * the pre-truncate count as `deleted` so the spec can assert it actually
     * cleared rows (vs. silently no-op'ing). `{}` matches every row.
     */
    /**
     * Durable wf-state rows' expiry stamps, plus the store clock's `now` —
     * lets a spec prove a pause carries the TTL it expects before
     * fast-forwarding past it.
     */
    /**
     * The stored handles (row keys) of the `wf_states` table — what an attacker
     * with read access to the database (a backup, an injection) would see. The
     * magic-link spec proves such a key cannot be redeemed.
     */
    @Get("wf-states/handles")
    async wfStatesHandles(): Promise<{ handles: string[] }> {
      const rows = await wfStates.findMany({ filter: {}, controls: { $select: ["handle"] } });
      return { handles: rows.map((r) => String(r.handle)) };
    }

    @Get("wf-states/expiries")
    async wfStatesExpiries(): Promise<{ now: number; expiresAt: (number | null)[] }> {
      const rows = await wfStates.findMany({ filter: {}, controls: { $select: ["expiresAt"] } });
      return { now: wfStoreClock.now(), expiresAt: rows.map((r) => r.expiresAt ?? null) };
    }

    /**
     * Fast-forward the wf-state store's clock by `ms` so every paused state
     * whose `expiresAt` falls inside the window reads as expired on its next
     * resume. Only the store's expiry check moves — the rest of the app keeps
     * real time. Rewound by `POST /__test/reset`.
     */
    @Post("wf-states/advance-clock")
    advanceWfStoreClock(@Body() body: { ms: number }): { ok: true; offsetMs: number } {
      wfStoreClock.offsetMs += Number(body.ms);
      return { ok: true, offsetMs: wfStoreClock.offsetMs };
    }

    @Delete("wf-states")
    async clearWfStates(): Promise<{ ok: true; deleted: number }> {
      const deleted = await wfStates.count();
      await wfStates.deleteMany({});
      return { ok: true, deleted };
    }
  }

  return TestMailboxController;
}
