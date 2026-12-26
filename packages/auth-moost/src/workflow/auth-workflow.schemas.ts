import type { TWorkflowSchema } from "@moostjs/event-wf";

import type { AuthWfCtx } from "./auth-workflow.ctx";

/**
 * Canonical OTP send-then-check pair. Used by:
 * - Login's MFA-loop SMS/email challenge sub-branch (the outer MFA while provides iteration)
 * - Recovery's OTP while-loop (provides its own iteration)
 *
 * The step bodies are flow-agnostic — they read `ctx.mfa?.method` to pick form / target / alt-actions.
 * The pair is intentionally tiny but worth extracting: it encodes the "send if no pin, then check"
 * sequencing as one canonical pattern; changes to the pattern propagate to both call sites.
 */
export const pincodeSendCheckPair: TWorkflowSchema<AuthWfCtx> = [
  { id: "pincode-send", condition: (ctx) => !ctx.pinNonce },
  // `!ctx.aborted` keeps `pincode-check` from running once the run has ended
  // (aborted, with a finish staged): it would overwrite that finish with a form
  // pause. `pincode-send` itself never aborts — a registered channel (M2)
  // deleted since `request` is "no account" on this send, like an unknown
  // identifier.
  { id: "pincode-check", condition: (ctx) => !ctx.aborted },
];

/**
 * Shared MFA loop — challenge OR enrol. Used by login.flow + invite.start.
 * Loop exits when `ctx.otp.verified` flips true — set by ANY of: pincode-check (SMS/email challenge),
 * totp-check (TOTP challenge), enroll-confirm (forced enrolment of a new method, since enrol-confirm
 * verifies control of the new factor via pincode or TOTP).
 *
 * For invite users (zero enrolled methods), the enrol trio fires and its confirm step sets
 * `otp.verified=true`. For login users with enrolled methods, the challenge branches set it directly.
 */
/**
 * The MFA enrolment trio — `enroll-pick-method` → `enroll-address` →
 * `enroll-confirm`. Shared verbatim by login/invite's forced first-time
 * enrolment (inside {@link mfaLoopSchema}) and the standalone add-mfa flow; the
 * only thing that differs between call sites is the OUTER gate (no-methods vs
 * un-enrolled-remainder), so the trio's own internal gating lives here once.
 */
export const enrollTrioSteps: TWorkflowSchema<AuthWfCtx> = [
  { id: "enroll-pick-method", condition: (ctx) => !ctx.mfaEnroll?.method },
  {
    id: "enroll-address",
    condition: (ctx) =>
      !!ctx.mfaEnroll?.method &&
      (ctx.mfaEnroll.method === "sms" || ctx.mfaEnroll.method === "email") &&
      !ctx.mfaEnroll.address,
  },
  // TOTP only — show the QR + manual secret on its OWN pause before code entry,
  // so the user scans first and types the code on the next screen. Shared by
  // both trio call sites (add-mfa AND login/invite first-time opt-in).
  {
    id: "enroll-totp-qr",
    condition: (ctx) => ctx.mfaEnroll?.method === "totp" && !ctx.mfaEnroll.qrSeen,
  },
  // The ONLY sms/email pincode dispatch of the trio — its own step (the
  // canonical "send if no pin" gate, mirroring `pincodeSendCheckPair`) so BOTH
  // address paths flow through it: collected by `enroll-address` on the previous
  // engine pass, or pre-seeded by a consumer (e.g. `resolveAccept` staging the
  // invited email), which skips `enroll-address` entirely — collection AND
  // dispatch — and previously stranded the user on a code form no code was ever
  // sent for. `!ctx.pinNonce` makes re-pauses send-once; `resolveEnrollPreConfirmed`
  // may skip the dispatch altogether (verified-by-construction address).
  {
    id: "enroll-send",
    condition: (ctx) =>
      (ctx.mfaEnroll?.method === "sms" || ctx.mfaEnroll?.method === "email") &&
      !!ctx.mfaEnroll.address &&
      !ctx.mfaEnroll.done &&
      !ctx.mfaEnroll.preConfirmed &&
      !ctx.pinNonce,
  },
  {
    id: "enroll-confirm",
    condition: (ctx) =>
      !!ctx.mfaEnroll?.method &&
      (ctx.mfaEnroll.method === "totp" ? !!ctx.mfaEnroll.qrSeen : !!ctx.mfaEnroll.address) &&
      !ctx.mfaEnroll.done,
  },
  // After a channel is confirmed (`mfaEnroll.done`), promote the verified
  // email/phone into its login handle. Default no-op; turns ON when the
  // consumer overrides `resolvePromoteHandleField`. Fires once per flow
  // (guarded by `promoteToHandleDone`). Shared by both trio call sites —
  // add-mfa AND login forced first-time enrolment. An invite accept promotes
  // only once its acceptance is final ({@link invitePromoteToHandle}): until
  // then a re-issue may hand the row to a new link.
  {
    id: "promote-to-handle",
    condition: (ctx) => !ctx.accept && !!ctx.mfaEnroll?.done && !ctx.promoteToHandleDone,
  },
  // A passkey is made and confirmed in one step. LAST: a paused run is stored
  // with the index of its step.
  {
    id: "enroll-passkey",
    condition: (ctx) => ctx.mfaEnroll?.method === "passkey" && !ctx.mfaEnroll.done,
  },
  // A factor was set up (not skipped): codes for the day when it is lost.
  {
    id: "save-recovery-codes",
    condition: (ctx) => !!ctx.mfaEnroll?.done && !!ctx.mfaEnroll.method && !ctx.recoveryCodes?.done,
  },
];

/** Whether the challenge is answered with a code that was sent. */
function byPincode(ctx: AuthWfCtx): boolean {
  return ctx.mfa?.method === "sms" || ctx.mfa?.method === "email";
}

/**
 * The challenges of an account's factor but the TOTP one: the code pair for
 * sms / email, a passkey, or a recovery code in place of the factor. One group,
 * so that the last two (at the END, a paused run is stored with the index of its
 * step) move no other step of the loops.
 */
const otherChallenges: TWorkflowSchema<AuthWfCtx>[number] = {
  condition: (ctx) =>
    !ctx.otp?.verified &&
    (!!ctx.recoveryCodes?.use || (!!ctx.mfa?.method && ctx.mfa.method !== "totp")),
  steps: [
    { id: "pincode-send", condition: (ctx) => byPincode(ctx) && !ctx.pinNonce },
    { id: "pincode-check", condition: (ctx) => byPincode(ctx) && !ctx.aborted },
    {
      id: "passkey-check",
      condition: (ctx) => ctx.mfa?.method === "passkey" && !ctx.otp?.verified && !ctx.aborted,
    },
    {
      id: "recovery-code-check",
      condition: (ctx) => !!ctx.recoveryCodes?.use && !ctx.otp?.verified,
    },
  ],
};

/**
 * The invite accept's `promote-to-handle` — placed after `activate-user`: a
 * channel confirmed through the link becomes a login handle only once the
 * acceptance is final (never on a row a re-issue may still start over), and a
 * promotion that fails or pauses leaves an active account behind.
 */
export const invitePromoteToHandle: TWorkflowSchema<AuthWfCtx> = [
  {
    id: "promote-to-handle",
    condition: (ctx) => !!ctx.mfaEnroll?.done && !ctx.promoteToHandleDone,
  },
];

/**
 * MFA step-up loop — challenge an EXISTING confirmed factor (no enrolment).
 * Reuses the login challenge steps verbatim, but DELIBERATELY omits
 * `check-trusted-device` and `risk-step-up`: in a management context a trusted
 * device must NOT be allowed to bypass the step-up (that is the whole point of
 * re-verifying before letting the user change/remove a factor). It ADDS one
 * manage-only step the login loop doesn't have: `manage-stepup-confirm`, the
 * explicit-consent notice before the sms/email pincode dispatch (login is
 * mid-authentication, so its zero-click dispatch stays). Loop exits when
 * a challenge step flips `ctx.otp.verified`. Used by the standalone add/manage-
 * MFA flow, guarded by `ctx.addMfa.stepUpRequired` and `stepUpMode`.
 *
 * The `while` also breaks on `ctx.aborted` so a cancel/exit on the challenge
 * form (the `manage-stepup-confirm` consent cancel, `pincode-check`'s `exit`
 * alt-action, or a customer-added Back on the MFA challenge) terminates the
 * loop. Every
 * `addMfaFlow` step after this sub-schema is gated off `ctx.aborted` (or on
 * `otp.verified`, which an aborted step-up never set), so the run falls
 * through to `finish-add-mfa` (the cancelled terminal) — fail CLOSED: the
 * user reaches no management write without a fresh challenge. Login's
 * `mfaLoopSchema` never sees `aborted`: an `exit` there answers 410, so no
 * session can follow. For any other round without a pause see
 * `load-enrolled-mfa-methods`.
 */
export const mfaStepUpLoop: TWorkflowSchema<AuthWfCtx> = [
  {
    while: (ctx) => !ctx.otp?.verified && !ctx.aborted,
    steps: [
      { id: "load-enrolled-mfa-methods", condition: (ctx) => !ctx.otp?.verified },
      { id: "select-mfa-method", condition: (ctx) => !ctx.otp?.verified },
      {
        id: "select-2fa",
        condition: (ctx) =>
          !ctx.otp?.verified &&
          !ctx.mfa?.method &&
          !ctx.recoveryCodes?.use &&
          (ctx.mfa?.enrolledMethods?.length ?? 0) > 1,
      },
      // Explicit-consent pause BEFORE the sms/email dispatch — opening the
      // manage dialog must not email/text the user as a side effect (the
      // auto-picked single-factor / default-factor paths reach `pincode-send`
      // with zero user interaction otherwise). Skipped once consent exists:
      // a `select-2fa` pick counts (choosing "Email (ma•••@x)" IS consent),
      // and `resolveStepUpConfirmBeforeSend` can opt the deployment out.
      // `!ctx.pinNonce` keeps it from re-firing once a code is already in flight.
      // TOTP needs no consent — its challenge dispatches nothing.
      {
        id: "manage-stepup-confirm",
        condition: (ctx) =>
          !ctx.otp?.verified &&
          (ctx.mfa?.method === "sms" || ctx.mfa?.method === "email") &&
          !ctx.addMfa?.stepUpConfirmed &&
          !ctx.pinNonce,
      },
      // A consent-form `cancel` sets `aborted` with `mfa.method` still bound —
      // without this break the pincode pair below would dispatch the very code
      // the user just declined, in the same engine pass.
      { break: (ctx) => !!ctx.aborted },
      otherChallenges,
      { id: "totp-check", condition: (ctx) => !ctx.otp?.verified && ctx.mfa?.method === "totp" },
    ],
  },
];

export const mfaLoopSchema: TWorkflowSchema<AuthWfCtx> = [
  { id: "prepare-mfa" },
  {
    while: (ctx) =>
      ctx.mfaPolicy?.mode !== "disabled" && (!ctx.otp?.verified || enrolmentOwed(ctx)),
    steps: [
      {
        id: "check-trusted-device",
        condition: (ctx) =>
          !ctx.otp?.verified && !!ctx.deviceTrust?.enabled && ctx.deviceTrust.skipsMfa,
      },
      { id: "load-enrolled-mfa-methods", condition: (ctx) => !ctx.otp?.verified },
      { id: "select-mfa-method", condition: (ctx) => !ctx.otp?.verified },
      {
        id: "select-2fa",
        condition: (ctx) =>
          !ctx.otp?.verified &&
          !ctx.mfa?.method &&
          !ctx.recoveryCodes?.use &&
          (ctx.mfa?.enrolledMethods?.length ?? 0) > 1,
      },
      // SMS/email challenge pair — UNIFIED step bodies (also used by recovery's OTP loop).
      // `ctx.mfa.method` set → step body picks MFA-context form (`opts.forms.pincode`) —
      // or the passkey challenge, or a recovery code.
      otherChallenges,
      // TOTP challenge
      { id: "totp-check", condition: (ctx) => !ctx.otp?.verified && ctx.mfa?.method === "totp" },
      // Forced enrolment trio (fires when user has no enrolled methods). Also
      // with no transport available: `enroll-pick-method` then ends the loop.
      {
        condition: (ctx) => !ctx.otp?.verified && (ctx.mfa?.enrolledMethods?.length ?? 0) === 0,
        steps: enrollTrioSteps,
      },
      // Risk step-up — may clear otp.verified to re-arm the loop
      {
        id: "risk-step-up",
        condition: (ctx) => !!ctx.otp?.verified && !ctx.session?.riskStepUpEvaluated,
      },
      // A user who proved a factor of a dropped transport enrols an available
      // one. LAST in the loop: a paused run is stored with the index of its step.
      { condition: enrolmentOwed, steps: enrollTrioSteps },
    ],
  },
];

/**
 * Whether the sign-in, its second factor proven, still has to enrol a factor of
 * an available transport: the policy requires one, and the account only has
 * factors of dropped ones. Waits for a due password change or channel
 * enrolment (the channel it confirms may be the factor), so the factor-first
 * loop leaves it to the loop after those.
 */
export function enrolmentOwed(ctx: AuthWfCtx): boolean {
  const available = ctx.mfaPolicy?.availableTransports ?? [];
  return (
    ctx.mfaPolicy?.mode === "required" &&
    available.length > 0 &&
    !!ctx.mfa?.onlyDropped &&
    !ctx.mfa.offeredProven &&
    !!ctx.otp?.verified &&
    !ctx.mfaEnroll?.done &&
    !changesCredentials(ctx)
  );
}

/** Whether this sign-in still has to confirm an email (or phone) channel. */
export function channelDue(ctx: AuthWfCtx, channel: "email" | "phone"): boolean {
  if (channel === "phone") return !!ctx.enrollment?.ensurePhone && !ctx.channel?.phoneConfirmed;
  return (
    (!!ctx.enrollment?.ensureEmail || !!ctx.guards?.emailVerifiedRequired) &&
    !ctx.channel?.emailConfirmed
  );
}

/**
 * login.flow's forced enrolment of one channel: `ask/*` collects the address
 * and sends the code, `verify/*` shows the code form and checks it. Each step
 * pauses on its OWN form only — the engine resumes exactly the step that
 * paused, so a step that showed the next one's form would get its answer.
 *
 * Both key on `ctx.channel.email` / `.phone`, the address `ask/*` stored —
 * never on `notice.email` (the security-notice recipient, may be seeded
 * without any code sent) nor on `ctx.email` (the address of recovery / invite /
 * signup): either would open a code form for a code nobody sent.
 *
 * The pair is one item, `verify/*` alone the next: a run paused on the code
 * form by a version whose two steps were two items is stored at either
 * position. In both the submitted code reaches `verify/*` — through the group
 * the `ask/*` condition is asked, and fails as the address is stored. A run
 * verified in the group passes the second item by.
 */
export function channelEnrolSchema(channel: "email" | "phone"): TWorkflowSchema<AuthWfCtx> {
  const verify: TWorkflowSchema<AuthWfCtx>[number] = {
    id: `verify/${channel}`,
    condition: (ctx) => channelDue(ctx, channel) && !!ctx.channel?.[channel],
  };
  return [
    {
      steps: [
        {
          id: `ask/${channel}`,
          condition: (ctx) => channelDue(ctx, channel) && !ctx.channel?.[channel],
        },
        verify,
      ],
    },
    verify,
  ];
}

/**
 * Whether this sign-in goes on to change the account's credentials: a forced
 * password change or a forced channel enrolment. A remembered device does not
 * stand in for the second factor then (`check-trusted-device`).
 */
export function changesCredentials(ctx: AuthWfCtx): boolean {
  return !!ctx.newPasswordRequired || channelDue(ctx, "email") || channelDue(ctx, "phone");
}

/**
 * login.flow, right after the policies are resolved: a user who already has a
 * confirmed factor proves it HERE — before the forced password change and the
 * forced channel enrolment, which would otherwise let the password alone
 * replace the password or confirm a channel that then answers the challenge.
 * A user without a factor passes through; the {@link mfaLoopSchema} after the
 * enrolment is theirs (and a no-op for whoever proved a factor here).
 *
 * ONE schema item, with `prepare-semantic-flags` inside: a paused run is
 * stored with the indexes of its step, so every later step keeps its index and
 * a sign-in paused before this item existed resumes where it was —
 * `AuthWorkflow.requireFactorFirst` then refuses the steps it guards.
 */
export const factorFirstSchema: TWorkflowSchema<AuthWfCtx> = [
  {
    steps: [
      // AFTER prepare-guards so it can read ctx.guards.* + ctx.isPasswordInitial/Expired
      // (which credentials sets inline). Idempotent on re-entry.
      { id: "prepare-semantic-flags" },
      { id: "check-confirmed-factor" },
      { condition: (ctx) => !!ctx.mfa?.hadFactor, steps: mfaLoopSchema },
    ],
  },
];

/**
 * Forced password change — used by login.flow + invite.start (NOT recovery — recovery's
 * gating differs: gated directly on `otp.verified`, NOT `newPasswordRequired`).
 * At a login the user's existing sessions end with the change: a user who has a
 * factor proved it before ({@link factorFirstSchema}). An invite or signup sets
 * the account's first password — there are none.
 */
export const passwordPhaseSchema: TWorkflowSchema<AuthWfCtx> = [
  {
    condition: (ctx) => !!ctx.newPasswordRequired,
    steps: [
      { id: "prepare-password-rules" },
      { id: "create-password-form" },
      {
        id: "revoke-sessions",
        condition: (ctx) => !!ctx.passwordChanged && !ctx.accept && !ctx.signup,
      },
    ],
  },
];

/**
 * login.flow: the consents still to be asked for, the offer to add a passkey,
 * and what there is to say about recovery codes. ONE item, where the consents
 * alone were: a run paused on them is stored at this index, and goes on in the
 * group.
 */
export const consentsAndOfferSchema: TWorkflowSchema<AuthWfCtx> = [
  {
    steps: [
      {
        id: "terms-bump-prompt",
        condition: (ctx) => (ctx.consents?.pending?.length ?? 0) > 0 && !ctx.consents?.decidedAt,
      },
      {
        // After a password (or a link), at the browser that gets the session.
        id: "offer-passkey",
        condition: (ctx) => ctx.passwordStamp !== undefined && !ctx.authz && !ctx.passkey?.offered,
      },
      {
        id: "save-recovery-codes",
        condition: (ctx) => ctx.passkey?.offered === "added" && !ctx.recoveryCodes?.done,
      },
      {
        id: "recovery-codes-left",
        condition: (ctx) => ctx.recoveryCodes?.left !== undefined && !ctx.recoveryCodes.told,
      },
    ],
  },
];

/**
 * Batched consent persistence tail — used by all three flows.
 */
export const consentsPersistTailSchema: TWorkflowSchema<AuthWfCtx> = [
  {
    id: "persist-consents",
    condition: (ctx) => (ctx.consents?.pending?.length ?? 0) > 0 && !!ctx.consents?.decidedAt,
  },
];
