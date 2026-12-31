/**
 * Unified `AuthWfCtx` — context shape for the consolidated `AuthWorkflow`
 * class. One ctx interface covers all three `@Workflow` schemas
 * (`login.flow`, `invite.start`, `recovery.flow`); per-flow slots are
 * optional and discriminated by ctx-slot presence.
 *
 * Replaces the prior `LoginWfCtx` / `InviteWfCtx` / `RecoveryWfCtx` trio.
 */
import type {
  FederatedProfileSnapshot,
  PasskeyAddOptions,
  PasskeyChallenge,
  PasskeyLoginOptions,
  TransferablePolicy,
} from "@aooth/user";

import type { PendingAuthorization } from "@aooth/auth/authz";
import type { useAtscriptWf } from "@atscript/moost-wf";

import type { AoothMessageCode } from "./auth-messages";

/** `"passkey"` stands for all passkeys of an account (`user.passkeys`); the others are MFA methods. */
export type MfaTransport = "sms" | "email" | "totp" | "passkey";

/** Per-user MFA method summary surfaced to forms via `@wf.context.pass 'mfa'`. */
export interface MfaSummary {
  kind: MfaTransport;
  methodName: string;
  masked: string;
  isDefault: boolean;
}

export type LoginRedirect = "referer" | "home" | false | null;

export interface SsoProvider {
  /** Provider id — matches an `OAuthProviderRegistry` entry; sent as `ssoProvider` data on the `sso` action. */
  id: string;
  /** Provider display name — the bundled `AsSsoProviders` renders "Continue with {label}". */
  label: string;
  /** Optional icon hint for the button (e.g. an icon-class key the renderer maps). */
  icon?: string;
}

export interface ConcurrencyLimitOptions {
  max: number;
  onLimit: "reject" | "kickPrompt";
}

/**
 * Consent descriptor wire shape — mirrors `ConsentDescriptor` from the
 * consent store without importing the runtime module (avoids cycles).
 */
export interface ConsentDescriptorLike {
  id: string;
  text: string;
  required?: string;
  version?: string;
}

/**
 * Consents — both server state (`accepted` / `decidedAt`) and the
 * UI-visible descriptor list (`pending`). Shipped via
 * `@wf.context.pass 'consents'`.
 */
export interface AuthWfConsentsState {
  pending?: ConsentDescriptorLike[];
  accepted?: string[];
  decidedAt?: number;
}

/**
 * UI hints for pincode entry — FORM-FACING via `@wf.context.pass 'pincode'`.
 * All three flows (login MFA SMS/email, recovery OTP, invite MFA
 * enrol-confirm) write here.
 *
 * `channelCooldowns` is the anti-ping-pong gate for the MFA-challenge loop:
 * a single `resendAllowedAt` is cleared on every `useDifferentMethod` so the
 * user's first attempt at the new channel isn't gated for the WRONG
 * channel's reason, BUT the per-channel timestamps in `channelCooldowns`
 * survive method-switching so ping-ponging (SMS → Email → SMS → …) cannot
 * be used to bypass the per-channel rate limit. `pincode-send` enforces the
 * per-channel gate before delivering; `select-2fa` enforces it BEFORE the
 * send to surface a per-channel error string on the form.
 */
export interface AuthWfPincodeUiState {
  sentTo?: string;
  /** The last code was held back (resend wait, send cap): nothing to enter until a resend. */
  notSent?: boolean;
  codeLength?: number;
  resendAllowedAt?: number;
  channelCooldowns?: Partial<Record<MfaTransport, number>>;
}

/**
 * MFA enrolment running state. `pincodeCooldown` removed — enrol-confirm
 * uses the same `ctx.pincode.resendAllowedAt` slot as the challenge path.
 */
export interface AuthWfMfaEnrollState {
  method?: MfaTransport;
  address?: string;
  secret?: string;
  uri?: string;
  availableTransports?: MfaTransport[];
  /**
   * Drives skip / cancel visibility on the enrolment forms:
   * - `'optional'` — login/invite first-time opt-in: "Skip for now" shows.
   * - `'required'` — forced enrolment, by the policy or by a demanded risk
   *   step-up: neither skip nor cancel.
   * - `'manage'` — the standalone manage-MFA flow (user opened it on purpose):
   *   "Skip for now" is hidden, a "Cancel" action shows instead.
   */
  mode?: "required" | "optional" | "manage";
  done?: boolean;
  /**
   * Set by `enroll-send` when `resolveEnrollPreConfirmed` vouches that the
   * staged sms/email address is verified-by-construction (e.g. the invited
   * email the user just proved by redeeming the magic link delivered to it).
   * `enroll-send` then skips the pincode dispatch and `enroll-confirm` runs
   * its write-on-confirm tail with no code-entry pause. Server-only (decided
   * by the resolver, never read from the wire); never set for TOTP —
   * possession of an authenticator cannot be proven by construction.
   */
  preConfirmed?: boolean;
  /**
   * Gates the standalone `enroll-totp-qr` step (TOTP only). Set once the user
   * has been shown the QR/secret and clicked Continue, so the QR pause fires
   * before — not alongside — the code-entry step. Shared by both surfaces.
   */
  qrSeen?: boolean;
  /**
   * When set, `enroll-confirm` does NOT make the freshly-confirmed method the
   * user's default. Set by `init-add-mfa` (the standalone add-MFA flow) when the
   * user already has a default — adding a secondary factor must not silently
   * change which method is challenged first. Unset on the login/invite forced-
   * enrolment path (the user has no default yet), so the first method still
   * becomes the default there — behaviour-preserving.
   */
  keepExistingDefault?: boolean;
}

/** FORM-FACING via `@wf.context.pass 'password'`. Read by `SetPasswordForm`. */
export interface AuthWfPasswordUiState {
  policies?: TransferablePolicy[];
  changeReason?: "initial" | "expired" | "reset";
  /** The app's own heading (`resolveSetPasswordCopy`), shown as is; wins over `headingCode`. */
  heading?: string;
  /** The app's own intro, shown as is; wins over `introCode`. */
  intro?: string;
  /** The default heading's message code — rendered through `msg()` in each request's language. */
  headingCode?: AoothMessageCode;
  /** The default intro's message code. */
  introCode?: AoothMessageCode;
}

/**
 * Completion outcome — carries data set by terminal steps. Step-completion
 * is encoded by the wf engine's cursor, NOT by ctx flags; only fields that
 * carry actual data (read downstream) live here.
 */
export interface AuthWfCompletionState {
  redirectUrl?: string;
}

/** Unified MFA policy — replaces login's hardcoded defaults + invite's `{issuer}` resolver. */
export interface AuthWfMfaPolicy {
  mode: "required" | "optional" | "disabled";
  /**
   * What users may enrol, and what the sign-in asks for: a user with a
   * confirmed factor of one of these proves such a factor. A user who only has
   * factors of other (dropped) transports proves one of those and, under
   * `'required'`, then enrols one of these before the session is issued. A
   * factor on another address than `resolveEnrollAddress` pins counts as dropped.
   */
  availableTransports: MfaTransport[];
  issuer: string;
  /**
   * What a user proves whose confirmed factors are all of dropped transports:
   * - `'factor'` (default) — one of those factors;
   * - `'pinned-address'` — nothing of the old: the enrolment of an available
   *   transport starts right away, and its code to the address
   *   `resolveEnrollAddress` pins is the proof (for users who lost the old
   *   device). Whoever reads that inbox and has the password is in; where the
   *   inbox also receives password resets, it alone is enough. Applies
   *   under `mode: 'required'` and only when EVERY available transport is
   *   sms / email with a pinned address, else as `'factor'`: a typed address or
   *   an authenticator would let the password alone enrol a factor. A sign-in
   *   by magic link also asks for the old factor.
   */
  droppedFactorProof?: "factor" | "pinned-address";
}

/**
 * MFA verification state. Verification result migrated to `AuthWfOtpState`;
 * cooldown migrated to `AuthWfPincodeUiState`.
 */
export interface AuthWfMfaState {
  /**
   * Login: whether the account had a confirmed factor when the run bound it
   * (`check-confirmed-factor`). Such a user proves a factor before anything
   * changes the account's credentials; unset on a run that skipped the step.
   */
  hadFactor?: boolean;
  /**
   * Login: every confirmed factor of the account is one the policy does not
   * offer (a dropped transport, or not the pinned address). Under
   * `mode: 'required'` the user enrols an offered one after proving the old
   * (`enrolmentOwed`).
   */
  onlyDropped?: boolean;
  /** Login: `verify/*` confirmed a channel the policy offers as a factor, so no enrolment is owed. */
  offeredProven?: boolean;
  /**
   * Login: the enrolment's code to a pinned address stands in for the dropped
   * factors (`AuthWfMfaPolicy.droppedFactorProof`).
   */
  pinnedProof?: boolean;
  /**
   * The factors this run has shown or set up, hashed (name and value).
   * One of them must still be on the account when the run goes on.
   */
  shown?: string[];
  enrolledMethods?: MfaSummary[];
  current?: MfaTransport;
  method?: MfaTransport;
  saveAsDefault?: boolean;
  ignoreDefault?: boolean;
  runsRemaining?: number;
  methodCount?: number;
}
// Note: `mfa.checked` REMOVED — replaced by `ctx.otp.verified`.
// Note: `mfa.pincodeCooldowns` REMOVED — replaced by `ctx.pincode.resendAllowedAt`.

/** Channel-onboarding state (login Phase 3). */
export interface AuthWfChannelState {
  /**
   * The email address `ask/email` collected and sent the enrollment code to —
   * the sole enrollment ask→verify target, mirroring `phone`. The enrollment
   * gates key on it. Deliberately SEPARATE from `notice.email` (the
   * security-notice recipient): that slot may be seeded from
   * `getCorrespondenceEmail` / a federated profile without any code ever
   * being sent, so the enrollment gates must never key on it.
   */
  email?: string;
  emailConfirmed?: boolean;
  phone?: string;
  phoneConfirmed?: boolean;
  otpDisclosure?: string;
}

/**
 * Security-notice recipient state (login flow). `email` is the address
 * `notify-new-device` (and any future security notice) delivers to — owned
 * by the `credentials` / `seedChannelState` seeding (confirmed email-MFA →
 * `getCorrespondenceEmail` → provider display email) and refreshed by
 * `verify/email` once a freshly-proven inbox confirms. Server-only — never
 * `@wf.context.pass`'d, not mirrored into `ctx.public`. Deliberately
 * distinct from `channel.email` (the enrollment ask→verify target) and from
 * the flow-subject `ctx.email` that recovery / invite / signup use.
 */
export interface AuthWfNoticeState {
  email?: string;
}

/** Device-trust state (login). */
export interface AuthWfTrustState {
  deviceTrustToken?: string;
  newDevice?: boolean;
  rememberDevice?: boolean;
  optIn?: boolean;
  /**
   * The ARRIVING request presented a valid recognition cookie (stamped by
   * `device-recognition` BEFORE any mint — pre-mint arrival state). This is
   * what the notify-new-device gate reads: recognition suppresses the
   * notification; it never affects MFA (that's `newDevice` / trust).
   */
  recognized?: boolean;
  /**
   * Recognition token `issue` must set as a cookie on the finish envelope —
   * either the re-validated arriving cookie (re-issued with a fresh maxAge)
   * or a freshly minted one.
   */
  seenDeviceToken?: string;
  /**
   * The password was entered on a known device within the device's own limit of
   * failed attempts (`deviceRecognition.passLockout`): a lock from failed
   * attempts does not hold this run up, and it leaves that lock and the
   * account's count as they are.
   */
  passesLockout?: boolean;
}

/** Session-policy state (login). */
export interface AuthWfSessionState {
  riskStepUpReason?: string;
  activeSessions?: number;
  riskStepUpEvaluated?: boolean;
}

/** How recovery delivers its proof of inbox: a one-time code, a magic link, or the user's pick. */
export type AuthWfRecoveryDeliveryMode = "otp" | "magicLink" | "choice";

/** Server-only state of a magic link (recovery or sign-in). */
export interface AuthWfMagicLinkState {
  /** What the link may do: reset the password, or sign in (first factor only). */
  purpose: "recovery" | "login";
  /** The account the identifier resolved to — unset for an unknown identifier. */
  subject?: string;
  /** The typed identifier, normalised (also the cooldown key of an unknown one). */
  identifier?: string;
  /** Where the link went (an inbox the account proved) — unset when nothing was sent. */
  address?: string;
  /** Set when the link pause was persisted; the resume (the click) skips the send. */
  sentAt?: number;
  /** When the link stops working. */
  expiresAt?: number;
  /** Set once the landing step ("Continue as …") was submitted — the link is then used up. */
  confirmed?: boolean;
  /** Sign-in links bound to the requesting browser: a hash of the binding cookie's nonce. */
  browser?: string;
}

/** Alt-credential mirror flags (login). */
export interface AuthWfAltActionsState {
  forgotPassword?: boolean;
  signup?: boolean;
  magicLink?: boolean;
  /** SSO providers offered on the login form — each renders a `sso-<id>` button. */
  ssoProviders?: SsoProvider[];
}

/** Alternate-credential policy (login). */
export interface AuthWfAltCredsPolicy {
  forgotPassword: boolean;
  signup: boolean;
  magicLink: boolean;
  /**
   * Bind sign-in links to the browser that asked for them (a cookie nonce):
   * the link then works only there. Default `false` — opening the email on
   * another device is legitimate.
   */
  magicLinkSameBrowser?: boolean;
  /**
   * Sign-in with a passkey on the login form. Default: on once
   * `UserServiceConfig.passkeys` is set; without that it stays off.
   */
  passkey?: boolean;
  ssoProviders: SsoProvider[];
  recoveryUrl: string;
  signupUrl: string;
}

/** One request to the browser for a passkey, open until it is answered. */
export interface AuthWfPasskeyRequest {
  /** The server's half: checks the answer, good for one. */
  challenge: PasskeyChallenge;
  options: PasskeyAddOptions | PasskeyLoginOptions;
}

/** Passkey state. */
export interface AuthWfPasskeyState {
  /** The open request; its options are on the form as `ctx.public.passkey`. */
  request?: AuthWfPasskeyRequest;
  /**
   * The passkey this login came in with. It counts as both factors, so no
   * second one is asked for (`resolveRiskStepUp` still can). Read it in
   * `afterLogin`.
   */
  signIn?: { id: string; name: string };
  /** What came of the offer to add one after the sign-in. */
  offered?: "added" | "declined";
}

/** Recovery codes: one-time codes for a user who lost the second factor (`UserServiceConfig.recoveryCodes`). */
export interface AuthWfRecoveryCodesState {
  /** The account has unused codes, so the challenge can be answered with one. */
  available?: boolean;
  /** The user answers the challenge with a code, in place of `ctx.mfa.method`. */
  use?: boolean;
  /** Set once the run was proven with a code: how many are left. Read it in `afterLogin`. */
  left?: number;
  /** The user has been told that few are left. */
  told?: boolean;
  /** The new list on the form. Its hashes are written when the user has saved it; until then no code of it works. */
  list?: string[];
  /** The codes of the account when `list` was made: only these are replaced. */
  replaces?: string;
  /** This run has shown its list, or the account needs none. */
  done?: boolean;
}

/** Device-trust policy (login). */
export interface AuthWfDeviceTrustPolicy {
  enabled: boolean;
  optIn: boolean;
  skipsMfa: boolean;
}

/** Channel-enrolment policy (login). */
export interface AuthWfEnrollmentPolicy {
  ensureEmail: boolean;
  ensurePhone: boolean;
}

/** Finalize policy (login). `auditLogin` REMOVED — audit moved to interceptors. */
export interface AuthWfFinalizePolicy {
  notifyNewDevice: boolean;
  redirect: LoginRedirect;
}

/** What the user has allowed: the argument of `AuthWorkflow.resolveAuthzGrant()`. */
export interface AuthzConsentAnswer {
  /** The request of the app, with its `clientId` (a program has none), `scope` and `tokenPolicy`. */
  request: PendingAuthorization;
  /** The fields of the consent form. */
  input: Record<string, unknown>;
  /** For `throwPublic(ctx, wf, { errors })`. */
  wf: ReturnType<typeof useAtscriptWf>;
}

/** The answer of `AuthWorkflow.resolveAuthzGrant()`; what is missing stays as requested. */
export interface AuthzGrant {
  /**
   * The own fields of the token, in place of `tokenPolicy.payload`: also for each
   * renewed one. Stored as JSON.
   */
  payload?: Record<string, unknown>;
  /** The granted scope, names with spaces between them; `""` for none. */
  scope?: string;
}

/**
 * Re-authentication policy for authorization-server logins (`ctx.authz` runs
 * only — a plain login visit never consults it). Resolved by
 * `resolveAuthzReauthPolicy(ctx)` and consumed once, inline in `init-login`
 * (which runs BEFORE the prepare-* block, like `credentials`' inline
 * resolver calls).
 *
 * - `'always-reauth'` (default) — today's behavior: every authorize leg
 *   re-collects credentials, even with a live browser session.
 * - `'consent-only'` — with a live session on the trigger route, `init-login`
 *   binds `ctx.subject` from it and the run skips the credentials form,
 *   pausing straight on the authorize-consent screen (browser binding +
 *   explicit approval still apply — see `authz-consent`). No session ⇒
 *   unchanged credentials path. Requires the flow trigger route to see the
 *   session credential (true for cookie-carried sessions on a same-origin
 *   SPA).
 */
export interface AuthzReauthPolicy {
  mode: "consent-only" | "always-reauth";
  /**
   * `'consent-only'` only: maximum age of the SESSION ORIGIN (the
   * `SessionInfo.createdAt` of the live session's family) for the silent
   * path. An older session — or one whose origin can't be established
   * (legacy token without a `sessionId`) — falls back to the credentials
   * form (GitHub sudo-style freshness). Omit for no ceiling.
   */
  maxSessionAgeMs?: number;
  /**
   * `'consent-only'` only: when `true`, a silently-bound subject still runs
   * the MFA challenge loop before consent (the session skips only the
   * password form). Default (`false`/omitted) pre-sets `otp.verified` — the
   * session already proved its factors at login time, so the whole loop
   * (including `risk-step-up`) is skipped.
   */
  requireMfa?: boolean;
}

/** Login-time guards policy. */
export interface AuthWfGuardsPolicy {
  passwordInitial: boolean;
  passwordExpiry: boolean;
  emailVerifiedRequired: boolean;
}

/** Session-policy (login). */
export interface AuthWfSessionPolicy {
  concurrencyLimit?: ConcurrencyLimitOptions;
}

/**
 * Authenticated change-password policy (change-password.flow). Resolved by
 * `resolveChangePasswordPolicy`, written to `ctx.changePassword` by
 * `prepare-change-password`. The flow's whole purpose is gated on this slot's
 * presence (it's also the per-flow discriminator — see the package CLAUDE.md
 * flow-discrimination table).
 *
 * Primary protection is current-password re-entry (enforced by
 * `UserService.changePassword`), NOT rate limiting — so `rateLimit` is
 * optional and off by default.
 *
 * - `revokeOtherSessions` — on success, revoke the user's OTHER sessions (OWASP
 *   Session Management: kill ghost sessions after a credential change). Default
 *   `true`. Either way the acting device moves onto a fresh session and the
 *   session the change was made from is revoked; when that session can't be
 *   targeted (stateless JWT / encapsulated store, legacy pre-sessionId
 *   credential) every session is revoked.
 * - `rateLimit.minIntervalMs` — minimum gap between successive password changes
 *   (Okta "minimum password age"). Enforced against `password.lastChanged` with
 *   ZERO extra storage. Omit to disable.
 */
export interface AuthWfChangePasswordPolicy {
  revokeOtherSessions: boolean;
  rateLimit?: { minIntervalMs: number };
}

/**
 * Failed-login lockout posture. Picks HOW a tripped account lockout is lifted:
 * - `admin-only`   — permanent lock; only an admin (UserService.unlockAccount)
 *                    lifts it. The recovery flow may still reset the password
 *                    but does NOT unlock.
 * - `self-service` — permanent lock; completing the recovery (password-reset)
 *                    flow lifts it (`unlock-account` step).
 * - `temporary`    — timed lock; auto-expires after the configured duration
 *                    (UserService `lockout.duration`). Recovery does NOT
 *                    unlock early. This is the default (preserves prior behavior).
 *
 * The mode governs the lock DURATION the workflow asks UserService to apply on
 * the threshold trip (`temporary` → configured duration; the two permanent
 * modes → `0`) and whether recovery runs `unlock-account`. The attempt
 * THRESHOLD and the temporary DURATION themselves remain UserService config.
 */
export type AuthWfLockoutMode = "admin-only" | "self-service" | "temporary";

/** Lockout policy (login + recovery). */
export interface AuthWfLockoutPolicy {
  mode: AuthWfLockoutMode;
}

/** Admin-form policy (invite admin phase). */
export interface AuthWfAdminFormPolicy {
  collectRoles: boolean;
}

/**
 * Invite-accept state (merged policy + state). No `freshLoginRequired` —
 * the auto-login choice is the static `AuthWorkflowOpts.autoLoginOnInvite`.
 */
export interface AuthWfAcceptState {
  alreadyAcceptedRedirectUrl?: string;
  loginUrl?: string;
  showConfirmation?: boolean;
  /** The app's own confirmation text, shown as is; default: `AOOTH_ACCOUNT_CREATED`, rendered per request. */
  confirmationMessage?: string;
  alreadyAccepted?: boolean;
  /** `inviteUsername: 'choose'` — the invitee picks their username at accept. */
  chooseUsername?: boolean;
  /** Set once `choose-username` stored the invitee's pick. */
  usernameChosen?: boolean;
}

/**
 * Recovery post-reset state. `freshLoginRequired` removed — the choice is
 * the static `AuthWorkflowOpts.autoLoginOnRecover`.
 */
export interface AuthWfPostResetState {
  /** End all sessions of the user after the reset. Default: `true`, also when left out. */
  revokeAllSessions?: boolean;
  loginUrl?: string;
}

/** Recovery alt-actions policy. */
export interface AuthWfRecoveryAltActions {
  backToLogin: boolean;
}

/**
 * OTP verification flag — SERVER-ONLY (NOT form-facing). Set true by any
 * of: pincode-check, totp-check, enroll-confirm. Loop-exit signal.
 */
export interface AuthWfOtpState {
  verified?: boolean;
  /**
   * The address the last `pincode-send` ACTUALLY delivered to — login MFA
   * email/SMS challenge, recovery M1 (typed identifier) / M2 (registered
   * method), and signup's reuse of the recovery pair. Server-only — never
   * `@wf.context.pass`'d. The email-channel case is consumed by
   * `pincode-check` as inbox proof (`users.setVerifiedEmail`).
   */
  deliveredTo?: string;
  /** Wire channel of that delivery — only `email` constitutes an inbox proof. */
  deliveredChannel?: "email" | "sms";
  /** The second factor that code was sent to, hashed: shown with the right code (`ctx.mfa.shown`). */
  factor?: string;
}

/** Invite admin-side (Phase A) state. */
export interface AuthWfAdminState {
  availableRoles?: string[];
  roles?: string[];
  userExtras?: Record<string, unknown>;
  /**
   * Re-invite decision stamp — set by `admin-form` when `duplicateInviteCheck`
   * returns `'reuse'` (the default for a row still parked on
   * `account.pendingInvitation`). `create-user` then refreshes the existing
   * row (fresh roles + extras, a rotated link marker) instead of creating,
   * and `send-email` mints a fresh magic link. The refresh is one
   * compare-and-set write applied only while the row is pending
   * (`UserService.refreshInvitation`): accepted → 409, vanished row → normal
   * create path.
   */
  reuseExisting?: boolean;
  /**
   * Resend decision stamp — set by `admin-form` (with `reuseExisting`) when
   * `duplicateInviteCheck` returns `'resend'`. `infer-roles` and
   * `build-user-extras` then leave the row alone and `create-user` rotates only
   * the link marker; a vanished row answers 410 `INVITE_CANCELLED`.
   */
  resend?: boolean;
  /**
   * Outlet-pause idempotency marker for `send-email`. Flipped to `true`
   * after the first dispatch so the invitee's magic-link resume — which
   * re-executes the step body — short-circuits instead of dispatching a
   * second email and re-pausing. See `sendInviteEmail` for the why.
   */
  emailDispatched?: boolean;
  /**
   * App context for this invite, from `resolveInviteContext(ctx, startFormData)`
   * at `init-invite-admin` (e.g. a tenant / household id). Server-only; stored
   * on the pending account as `account.inviteContext` (JSON text).
   */
  app?: Record<string, unknown>;
  /** Admin-form fields beyond `email` / `roles` (a consumer's extended invite form). Server-only. */
  form?: Record<string, unknown>;
  /** User id of the issuer (from the session at `build-user-extras`). */
  invitedBy?: string;
  /**
   * Marker of THIS invite link, mirrored on `account.inviteNonce`. A re-invite
   * rotates the account's nonce, so this run's link then answers 410.
   */
  inviteNonce?: string;
  /** How the link was delivered (`AuthWorkflowOpts.inviteDelivery`), read at accept. */
  inviteDelivery?: "outlet-email" | "deliver" | "return-link";
  /**
   * When the emailed link stops working (ms since epoch), recorded by
   * `send-email` from its `@StepTTL`. Every accept-phase pause before the
   * password is set carries this expiry. Absent when `send-email` has no
   * `@StepTTL`, and on invites issued by an older release.
   */
  linkExpiresAt?: number;
}

/**
 * Pre-fill values, projected as `ctx.public.defaults` (recovery: `email` from
 * the trigger URL's `?username=` — see `EmailIdentifierForm`).
 */
export interface AuthWfDefaults {
  email?: string;
}

/**
 * Federated-login (OAuth2 / OIDC) flow state. Populated by the `sso-callback`
 * @Step after a verified provider profile resolves to a user. The login flow
 * runs `sso-callback` (instead of `credentials`) when the start input carries
 * an OAuth callback (`ctx.idpInbound`); `ctx.oauth` set ⇒ this login run came
 * in through the federated leg (a discriminator usable by `resolveXxx` hooks,
 * alongside `ctx.accept` / `ctx.postReset` / `ctx.signup`).
 *
 * Carries NO secret material — the PKCE verifier / nonce / authorization `code`
 * are consumed inside `sso-callback`. The verifier + nonce are RE-DERIVED there
 * from the signed-state seed (HMAC, stateless — no server-side flow store),
 * never stored and never on ctx. Only the post-resolve audit/UX fields land here.
 */
export interface AuthWfOAuthState {
  /** The provider id (`google`, `oidc:<issuer>`, …) the subject authenticated with. */
  provider: string;
  /** The user's id at the provider: the run ends when this link is gone. */
  subject?: string;
  /**
   * The `FederatedLoginService.resolveUser` outcome that set `ctx.subject`.
   * `interactively-linked` is the `prove-control` completion of a `needs-link`
   * (the user proved control of an existing account, after which the verified
   * identity was attached) — recorded distinctly from a returning `linked` for
   * audit fidelity.
   */
  outcome?: "linked" | "created" | "auto-linked" | "interactively-linked";
  /** `true` only for the `created` outcome (a brand-new federated account). */
  isNew?: boolean;
  /**
   * The validated post-login app redirect target carried across the OAuth
   * bounce (signed into `state`, re-validated against the allow-list in
   * `oauth-exchange`). Read by `resolveRedirect` so the `redirect` tail step
   * sends the SPA to the originating page. Same-origin relative path only.
   */
  redirect?: string;
}

/**
 * Pending interactive identity-link state — set by `sso-callback` when
 * `FederatedLoginService.resolveUser` returns `needs-link` (a verified
 * federated profile whose email matches an EXISTING local account under the
 * default `require-interactive-link` policy). The `prove-control` @Step reads
 * this to challenge the user for control of `candidateUserId`; on success it
 * calls `linkIdentity` and only THEN sets `ctx.subject`. Cleared
 * (`delete ctx.pendingLink`) once the link completes, the user cancels, or a
 * terminal failure fires.
 *
 * SECURITY: `candidateUserId` is UNTRUSTED until the proof passes — it must
 * NEVER be copied to `ctx.subject` before then, because `{ break: !ctx.subject }`
 * (the schema gate right after `sso-callback`) is what keeps an unproven user
 * out of the token-issuing tail. The `snapshot` has `profile.raw` stripped (raw
 * claims are never persisted — RFC §7). The OTP-proof code lives HERE, not on the
 * shared top-level code fields (`ctx.pinNonce` …), so it cannot collide with the post-link MFA loop's
 * own pincode in the same run.
 */
export interface AuthWfPendingLinkState {
  /** The existing local account the verified identity attaches to once control is proven. UNTRUSTED until then. */
  candidateUserId: string;
  /** Provider id (`google`, `oidc:<issuer>`, …) of the verified identity awaiting link. */
  provider: string;
  /** The IdP subject (`sub`) of the verified identity awaiting link. */
  subject: string;
  /** Display snapshot stamped onto the federated row on link (`profile.raw` stripped). */
  snapshot?: FederatedProfileSnapshot;
  /** Validated post-link app redirect, carried from the signed `state`. Same-origin relative path. */
  redirect?: string;
  /** Proof channel: `password` (account has a real password) or `otp` (passwordless → code to the account's OWN confirmed channel). */
  mode: "password" | "otp";
  /** OTP mode only — the candidate's confirmed channel the proof code is delivered to. */
  otpChannel?: "email" | "sms";
  /** OTP mode only — flipped `true` after the first code dispatch so a re-pause doesn't re-send. */
  sent?: boolean;
  /** OTP mode only — epoch ms before which a `resend` is refused (same per-pincode cooldown the MFA loop uses). Armed on every dispatch. */
  resendAllowedAt?: number;
  /** Hash of the sign-in cookie of the browser the provider sent back; the proof is refused in any other. */
  browser?: string;
  /** Masked candidate identifier shown on the prove-control form ("an account for a***@x.com exists"). Safe to expose. */
  hint?: string;
  /** OTP mode only — masked delivery target for the "code sent to …" copy. Safe to expose. */
  sentTo?: string;
  /** OTP mode only — the last code was held back, see `AuthWfPincodeUiState.notSent`. */
  notSent?: boolean;
  // ── OTP proof code — isolated from the MFA-loop's top-level code fields ──
  pinNonce?: string;
  pinDigest?: string;
  pinExpire?: number;
}

/**
 * Standalone add-MFA flow state (`auth/add-mfa/flow`). Populated by
 * `init-add-mfa`; its presence on ctx is the flow discriminator (§ per-flow
 * discrimination — mirrors `ctx.changePassword` / `ctx.signup`). The flow
 * REUSES the login/invite enrolment trio (`enroll-pick-method` /
 * `enroll-address` / `enroll-confirm`), driving it via `ctx.mfaPolicy`
 * narrowed to the un-enrolled transports — so a logged-in user adds exactly the
 * methods they don't already have (single remaining transport auto-picks).
 */
export interface AuthWfAddMfaState {
  /**
   * Transports the user has NOT yet confirmed = resolved
   * `availableTransports` minus already-enrolled. The manage menu offers these
   * as "Add" options (a zero-MFA user goes straight to the enrol picker over
   * the same list). `finish-add-mfa` reads it to distinguish "nothing to add"
   * from "user cancelled".
   */
  candidates?: MfaTransport[];
  /**
   * Transports the user may NOT change or remove via this flow — resolved by
   * `resolveLockedMfaTransports` (default: none). A customer locks a factor
   * whose value IS a login handle (e.g. the MFA email equals the
   * `@aooth.user.email` handle) so the user can't silently desync it here.
   * Locked transports are omitted from the menu's Change/Remove options and
   * re-checked server-side in `manage-menu` / `confirm-remove-mfa`.
   */
  locked?: MfaTransport[];
  /**
   * The flow must step-up (re-verify identity) BEFORE it changes a factor or
   * adds the first one. The METHOD of step-up is `stepUpMode`. `false` when
   * there is nothing to manage or no way to step up (`blocked`).
   */
  stepUpRequired?: boolean;
  /**
   * The user has no confirmed method yet: the step-up leads to the first-time
   * enrol picker, not to the management menu.
   */
  firstFactor?: boolean;
  /**
   * How the step-up is performed (set by `init-add-mfa` when `stepUpRequired`):
   * - `'mfa'` — the user has ≥1 confirmed factor whose kind is still in the
   *   policy's `availableTransports`, so `mfaStepUpLoop` challenges it.
   * - `'password'` — no factor can be challenged (the user has none, or only
   *   ones of kinds the policy no longer allows), so `manage-password-reauth`
   *   re-verifies via the account password instead.
   * - `'email'` — nor does the account have a password (a federated sign-in,
   *   say): `mfaStepUpLoop` sends a code to its `account.verifiedEmail`.
   */
  stepUpMode?: "mfa" | "password" | "email";
  /**
   * Set once the step-up factor verifies AND the flow has swapped off the
   * encapsulated start onto the durable `store` strategy (server-anchored,
   * replay-resistant). Gates the one-time swap + the management menu.
   */
  stepUpDone?: boolean;
  /**
   * The user has explicitly consented to the step-up pincode dispatch —
   * either by submitting `manage-stepup-confirm`'s "we'll send a code to
   * ma•••@x" notice, or by picking a factor on `select-2fa` (choosing
   * "Email (ma•••@x)" and submitting IS the consent). Gates the
   * `manage-stepup-confirm` pause so opening the manage dialog never
   * dispatches a code as a side effect. Also set when
   * `resolveStepUpConfirmBeforeSend` opts the deployment out of the pause.
   * Server-only; sms/email step-up only (TOTP dispatches nothing).
   */
  stepUpConfirmed?: boolean;
  /**
   * The `operation` that the start of the flow asked for, until `manage-menu`
   * takes it in place of its form. Unchecked: it is input of the client.
   */
  operation?: string;
  /** The management action the user picked on the menu. */
  action?: "add" | "replace" | "remove" | "recovery-codes";
  /** The transport the chosen `action` applies to. */
  target?: MfaTransport;
  /** Set by `confirm-remove-mfa` so `finish-add-mfa` can report which factor was removed. */
  removed?: MfaTransport;
  /** How many unused recovery codes the account has, for the menu; absent when they are off. */
  recoveryCodes?: number;
  /** The user has a new list of recovery codes (`action: "recovery-codes"`). */
  recoveryCodesMade?: boolean;
  /**
   * The account's passkeys, for the menu: one Remove each. `manage-menu` reads
   * them anew each time.
   */
  passkeys?: { id: string; name: string }[];
  /** The id of the passkey to remove, with `target: "passkey"`. */
  passkeyId?: string;
  /**
   * Removing a factor is currently impossible: the user has exactly one
   * confirmed (policy-allowed) factor and `mfaPolicy.mode === 'required'`.
   * Computed by `manage-menu` before its pause and mirrored to
   * `public.manage.removeBlocked` so `ManageMfaForm` omits the Remove option
   * (and explains why) instead of offering an operation that can never
   * succeed. Re-checked server-side in `manage-menu` + `confirm-remove-mfa`.
   */
  removeBlocked?: boolean;
  /**
   * Set by `confirm-remove-mfa` when it arrives in an un-removable state
   * (stale/crafted route — the menu filters these): the step aborts to the
   * `finish-add-mfa` terminal with a reason-specific message instead of
   * pausing on a form whose only submit re-throws the same guard error
   * (a dead-end loop, since the manage forms hide their built-in cancel).
   * `'sign-in-again'` is set by `init-add-mfa` for a user with no factor,
   * password or proven address to step up with: the next sign-in offers the
   * enrolment.
   */
  blocked?: "last-required-factor" | "method-locked" | "sign-in-again";
}

/**
 * Self-signup flow state. Populated by `init-signup` (policy from
 * `resolveSignupPolicy`) and `signup-form` (the `submitted` marker). Its
 * presence on ctx is the signup-flow discriminator (§ per-flow discrimination):
 * `ctx.signup` set ⇒ `auth/signup/flow` is running (mirrors `ctx.accept` /
 * `ctx.postReset` / `ctx.changePassword` for the other flows).
 */
export interface AuthWfSignupState {
  /** Resolved gate — `false` (the default) disables self-signup; `init-signup` emits a terminal "signups are disabled" finish. */
  allowSignup?: boolean;
  /** When `true`, the signup form collects a `username` distinct from the email; otherwise `username := email`. */
  collectUsername?: boolean;
  /** Set by `signup-form` once a valid email (+ optional username) is submitted — gates the OTP loop. */
  submitted?: boolean;
  /** `collectUsername`: the picked username, normalised. Unset when it is the email itself. */
  username?: string;
  /** Set while `signup-create-user` asks for another username: the picked one was taken meanwhile. */
  usernameTaken?: boolean;
}

/**
 * Public-facing context surface — the **only** group form schemas may read
 * from via `@wf.context.pass 'public'`. Every other top-level key
 * (`ctx.mfa`, `ctx.pincode`, `ctx.trust`, etc.) is server-only and must
 * never be whitelisted on a form.
 *
 * Population is centralized in `AuthWorkflow.populatePublic(ctx)` which is
 * invoked by the `throwPublic` helper immediately before any
 * `requireInput`-style pause. Adding a new FE-consumed field has three
 * touch points: add it to a subgroup here, copy it in `populatePublic`,
 * and reference it in the form schema as `ctx.public.<group>.<field>`.
 *
 * Subgroups mirror the internal `ctx.<group>` shape one-for-one but only
 * carry the subset of fields that forms actually read. Internal-only
 * fields (e.g., `pincode.channelCooldowns`, `mfa.saveAsDefault`,
 * `mfa.current`, `mfa.ignoreDefault`, `trust.deviceTrustToken`,
 * `channel.phone`, `mfaEnroll.address`, …) are deliberately omitted so
 * they cannot leak to the wire.
 */
export interface AuthWfPublicState {
  /** Mirrors `ctx.consents` — pending descriptor list + decision marker. */
  consents?: { pending?: ConsentDescriptorLike[]; decidedAt?: number };
  /** The account a clicked magic link signs into / resets, masked (`MagicLinkConfirmForm`). */
  magicLink?: { account?: string };
  /** Mirrors `ctx.altActions` — which alt-action buttons render on login (incl. SSO providers). */
  altActions?: {
    forgotPassword?: boolean;
    signup?: boolean;
    magicLink?: boolean;
    ssoProviders?: SsoProvider[];
  };
  /**
   * Mirrors `ctx.mfa` — only the fields forms read (method picker /
   * useDifferentMethod gating / transport-hint copy). Internal fields like
   * `saveAsDefault`, `ignoreDefault`, `current` stay on `ctx.mfa`. `method` and
   * `methodCount` are there only until the challenge is passed.
   */
  mfa?: { method?: MfaTransport; methodCount?: number; enrolledMethods?: MfaSummary[] };
  /**
   * Mirrors `ctx.pincode` — masked recipient + code length + resend
   * timestamp. `channelCooldowns` (the per-channel anti-ping-pong ledger)
   * is deliberately omitted so the FE cannot see which other channels are
   * currently rate-limited.
   */
  pincode?: { sentTo?: string; notSent?: boolean; codeLength?: number; resendAllowedAt?: number };
  /** Mirrors `ctx.trust.optIn` — gates the "Remember this device" checkbox; absent once the challenge is passed. */
  trust?: { optIn?: boolean };
  /**
   * Mirrors `ctx.password` — policy ruleset for the live-rules renderer
   * plus the per-flow title / intro copy. `changeReason` stays internal —
   * the user-facing copy is already pre-rendered into `heading`/`intro`.
   */
  password?: { heading?: string; intro?: string; policies?: TransferablePolicy[] };
  /** Mirrors `ctx.admin.availableRoles` — the role picker for invites. */
  admin?: { availableRoles?: string[] };
  /** Mirrors `ctx.channel.otpDisclosure` — TCPA/PECR disclosure paragraph. */
  channel?: { otpDisclosure?: string };
  /**
   * Mirrors `ctx.mfaEnroll` — only what the enrolment forms display.
   * `address` stays internal (user-typed, no need to bounce it back).
   */
  mfaEnroll?: Pick<
    AuthWfMfaEnrollState,
    "method" | "mode" | "availableTransports" | "secret" | "uri"
  >;
  /**
   * Mirrors the manage-MFA menu inputs — the un-enrolled transports the user
   * can Add, the locked transports to omit from Change/Remove, and the
   * `removeBlocked` flag that omits the Remove option for the last confirmed
   * factor under a `required` policy. The enrolled method list the menu
   * cross-references is `public.mfa.enrolledMethods`.
   */
  manage?: {
    candidates?: MfaTransport[];
    locked?: MfaTransport[];
    removeBlocked?: boolean;
    /** The account's passkeys: each has its own Remove option. */
    passkeys?: { id: string; name: string }[];
    /** The name of the passkey that `RemoveMfaConfirmForm` asks about. */
    removingPasskey?: string;
    /** How many unused recovery codes the account has; absent when they are off. */
    recoveryCodes?: number;
  };
  /**
   * Recovery codes: `available` on the forms of the challenge that offer them,
   * `list` on the one that shows a new list, `left` after a sign-in with one.
   */
  recoveryCodes?: { available?: boolean; list?: string[]; left?: number };
  /**
   * The open passkey request, for the `AsPasskey` component: `add` →
   * `navigator.credentials.create()`, `login` → `navigator.credentials.get()`,
   * with `options` in the JSON form of WebAuthn.
   */
  passkey?:
    | { kind: "add"; options: PasskeyAddOptions }
    | { kind: "login"; options: PasskeyLoginOptions };
  /** Mirrors `ctx.defaults` — prefill source for the recovery email field. */
  defaults?: { email?: string };
  /**
   * Client-side form texts overridden through `AuthWorkflowOpts.messages`
   * (only codes a form validator reads; present only when overridden).
   */
  messages?: { PASSWORDS_DO_NOT_MATCH?: string };
  /**
   * Mirrors `ctx.pendingLink` display fields — the proof `mode`, the masked
   * account `hint` ("an account for a***@x.com exists"), the masked delivery
   * `sentTo` (OTP mode), and the `resendAllowedAt` cooldown the resend button
   * reads to disable/count-down. Only masked/UX fields are projected — the
   * `candidateUserId` / provider `subject` / proof `pin` stay server-only.
   */
  proveControl?: {
    mode?: "password" | "otp";
    hint?: string;
    sentTo?: string;
    notSent?: boolean;
    resendAllowedAt?: number;
  };
  /**
   * Mirrors `ctx.newPasswordRequired` — hides "Remember this device" on
   * verify forms when a forced password change will follow.
   */
  newPasswordRequired?: boolean;
  /**
   * Mirrors the display-only fields of `ctx.authz` — the requesting client's
   * id/name, granted scope, the VALIDATED redirect host (the trustworthy
   * identity shown next to the attacker-choosable `clientName`), and — on a
   * silent (consent-only) run — the acting identity (`signedInAs`), all shown
   * on the authorize-consent form. The `handle` and the `approved` gate stay
   * server-only (never whitelisted onto the wire).
   */
  authz?: {
    clientName?: string;
    scope?: string;
    /** Only of a client that is known by the address of its document (`DocumentClientPolicy`). */
    clientHost?: string;
    redirectHost?: string;
    signedInAs?: string;
  };
}

/** Unified workflow context shape — one type for all three flows. */
export interface AuthWfCtx {
  // ── Identity ── `subject` is the stable user id (the token subject), set by
  // the credentials/change-password/invite steps and passed to `auth.issue`.
  subject?: string;
  /**
   * Flow-subject address — the typed recovery identifier, the invite target,
   * or the signup email. The LOGIN flow does NOT use this slot: its
   * security-notice recipient is `notice.email` and its enrollment
   * ask→verify target is `channel.email`.
   */
  email?: string;
  defaults?: AuthWfDefaults;

  // ── Server-only secrets (never @wf.context.pass) ──
  /** Random id of the code currently in flight — keys its server-side attempt counter and single-use marker. Set by `mintPin`. */
  pinNonce?: string;
  /** Keyed digest of the code in flight, bound to who it was sent for — never the code itself. */
  pinDigest?: string;
  pinExpire?: number;
  aborted?: boolean;

  // ── Semantic flags ──
  /**
   * The account had never completed a sign-in before this login (its
   * `account.lastLogin`, stamped when a sign-in completes, was unset), whatever
   * the credential: password, magic link, federated, invite accept, signup,
   * recovery auto-login. Gates `extra-step` on login and suppresses the
   * new-device notice. Always `false` on a silent consent-only authorize run
   * (not a login).
   */
  isFirstLogin?: boolean;
  newPasswordRequired?: boolean;
  /**
   * Set by `create-password-form` once it stored a new password. In login.flow
   * it gates the `revoke-sessions` step that follows (sessions opened with the
   * old password end), which clears it. Server-only flow control.
   */
  passwordChanged?: boolean;
  /**
   * `password.lastChanged` of the account as the `credentials` step verified
   * it, or as `create-password-form` / `change-password-form` then set it.
   * `check-password-unchanged` compares it before the login is recorded, and
   * every session is checked against it once issued, so a run can't finish on
   * a password replaced meanwhile. Server-only flow control.
   */
  passwordStamp?: number;
  /**
   * `password.lastChanged` when a password form was first reached; a replay
   * after the password changed answers 410 `PASSWORD_CHANGED_SIGN_IN_AGAIN`.
   * Cleared once the password is stored. Server-only flow control.
   */
  passwordFormStamp?: number;
  /**
   * Idempotency latch for the single `record-login` funnel step: set once it
   * stamped the login, so the funnel never double-writes `account.lastLogin`.
   * (A run paused by an older release, whose `credentials` step stamped via
   * `users.login()`, may already carry it.) Server-only flow
   * control; never `@wf.context.pass`-ed to the client.
   */
  loginRecorded?: boolean;
  /**
   * Only on a run paused by an older release, whose password step
   * stamped the login but kept the failed sign-in count (a second factor was
   * due): `record-login` resets the count once the sign-in completes.
   * Server-only.
   */
  failedCountKept?: boolean;
  /**
   * The latest moment (ms since epoch) any paused state of this run may live:
   * a pause whose expiry would be later — or that would never expire — is
   * persisted with this one. Set by an invite accept once the password is set
   * (the link's own expiry), else 24 hours after the first proof (a password, a
   * code, a passkey, a provider). Server-only; read by `WfTriggerProvider`.
   */
  expiresBy?: number;
  // Mirrors `AuthWorkflowOpts.autoLoginOn{Invite|Recover}` onto ctx so the
  // finalize-* schema conditions can read it — wf engine invokes condition
  // closures as plain functions, so `this.opts` is not reachable from inside
  // the schema literal. Populated by `init-invite-admin` / `init-invite-accept`
  // (from `autoLoginOnInvite`) and `init-recovery` (from `autoLoginOnRecover`).
  autoLogin?: boolean;

  // ── Shared state groups (passed via @wf.context.pass) ──
  consents?: AuthWfConsentsState;
  pincode?: AuthWfPincodeUiState;
  mfaEnroll?: AuthWfMfaEnrollState;
  password?: AuthWfPasswordUiState;
  completion?: AuthWfCompletionState;
  /**
   * Marks that the `promote-to-handle` @Step has already run for this flow, so
   * it fires once after a channel is confirmed and is skipped on every later
   * resume (the store write is idempotent, but re-running it each resume would
   * be wasteful). Server-only — never `@wf.context.pass`'d.
   */
  promoteToHandleDone?: boolean;

  // ── Resolved policy groups (set by prepare-* @Steps) ──
  alternateCredentials?: AuthWfAltCredsPolicy; // [login]
  deviceTrust?: AuthWfDeviceTrustPolicy; // [login]
  enrollment?: AuthWfEnrollmentPolicy; // [login]
  finalize?: AuthWfFinalizePolicy; // [login]
  guards?: AuthWfGuardsPolicy; // [login]
  lockout?: AuthWfLockoutPolicy; // [login + recovery]
  sessionPolicy?: AuthWfSessionPolicy; // [login]
  changePassword?: AuthWfChangePasswordPolicy; // [change-password] — also the flow discriminator
  signup?: AuthWfSignupState; // [signup] — also the flow discriminator
  addMfa?: AuthWfAddMfaState; // [add-mfa] — also the flow discriminator
  oauth?: AuthWfOAuthState; // [oauth] — also the flow discriminator
  passkey?: AuthWfPasskeyState; // [login + add-mfa + invite]
  recoveryCodes?: AuthWfRecoveryCodesState; // [login + add-mfa + invite]
  pendingLink?: AuthWfPendingLinkState; // [login — federated needs-link, gates the prove-control step]
  mfaPolicy?: AuthWfMfaPolicy; // [login + invite]
  adminForm?: AuthWfAdminFormPolicy; // [invite admin]
  accept?: AuthWfAcceptState; // [invite accept]
  postReset?: AuthWfPostResetState; // [recovery]
  recoveryAltActions?: AuthWfRecoveryAltActions; // [recovery]
  /** How the recovery code goes out: `'choice'` until the user picks on `RecoveryModeSelectForm`. [recovery] */
  recoveryDelivery?: AuthWfRecoveryDeliveryMode;
  /**
   * When the current recovery step's paused state stops working (ms since
   * epoch): `recoveryStateTtlMs` after the step was shown. Its retries (a wrong
   * code, the resend wait, a refused password or pick) keep it; the next step
   * shown starts a new one. [recovery]
   */
  recoveryStepExpiresAt?: number;
  /** Server-only state of a recovery or sign-in magic link — never projected to the wire. [recovery, login] */
  magicLink?: AuthWfMagicLinkState;
  // Note: `ctx.audit` REMOVED — audit handled at interceptor level.

  // ── Per-event state groups ──
  mfa?: AuthWfMfaState; // [login + invite]
  channel?: AuthWfChannelState; // [login]
  notice?: AuthWfNoticeState; // [login] — server-only security-notice recipient
  trust?: AuthWfTrustState; // [login]
  session?: AuthWfSessionState; // [login]
  altActions?: AuthWfAltActionsState; // [login]
  admin?: AuthWfAdminState; // [invite admin]
  otp?: AuthWfOtpState; // [all flows]

  // ── Low-cardinality top-level flags ──
  isPasswordInitial?: boolean; // [login]
  isPasswordExpired?: boolean; // [login]
  /**
   * Captured by `init-login` when the START input is an OAuth callback (signed
   * `state` present). Presence routes the login schema to `sso-callback` and
   * skips `credentials`; `sso-callback` reads the callback inputs from HERE (not
   * the step input) because the wf engine clears the step input after
   * `init-login` runs — before `sso-callback` (the next step) executes.
   * `provider` is the one in the address of the callback page.
   */
  idpInbound?: { code?: string; state: string; error?: string; provider?: string }; // [login — federated leg]

  /**
   * Authorization-server marker (AUTH-SERVER.md §4.4). Set when this login was
   * started from `GET /auth/authorize` — `init-login` raises it from the START
   * input `authz` (the opaque pending-authorization handle), and `sso-callback`
   * re-raises it from the federated `state.handle` when the user took a
   * "Continue with <provider>" detour mid-authorize. Presence routes the login
   * tail to the `authz-consent` → `mint-authz-code` terminal (deliver an auth
   * code to the client) INSTEAD of `issue`/`redirect` — no browser session is
   * minted. `clientName`/`scope`/`redirectHost` are staged by `authz-consent`
   * for the consent form's display copy (`redirectHost` is parsed from the
   * VALIDATED redirect — the trustworthy identity next to the registrant-chosen
   * name); `approved` is the explicit user-consent gate the `mint-authz-code`
   * terminal requires before it will mint a code.
   */
  authz?: {
    handle: string;
    clientName?: string;
    scope?: string;
    /** Host of a `client_id` that is the address of a document (`DocumentClientPolicy`). */
    clientHost?: string;
    redirectHost?: string;
    approved?: boolean;
    /** What `resolveAuthzGrant()` answered to that click. */
    grant?: AuthzGrant;
    /**
     * Consent-only marker: `init-login` bound `ctx.subject` from a live
     * browser session (per {@link AuthzReauthPolicy} `mode: 'consent-only'`)
     * instead of the credentials form. Gates `record-login` off (a silent
     * consent is not a login event — no `lastLogin` stamp, no `afterLogin`,
     * and `isFirstLogin`-gated steps never fire for it).
     */
    silent?: boolean;
    /** That browser session: a silent run ends with it. */
    silentSession?: string;
    /**
     * `AuthCredential.reserveSession` of the connection, made when the consent
     * form first shows: ending the user's sign-ins ends the run, and later the code.
     */
    reservation?: string;
    /**
     * Acting identity shown on the consent form when the run is silent
     * ("Signed in as …") so the user can catch a wrong-account grant.
     * Display-only; mirrored to `public.authz.signedInAs`.
     */
    signedInAs?: string;
  }; // [login — authorization-server grant]

  /**
   * FE-facing surface — the ONLY top-level ctx key whitelisted on form
   * schemas. Populated by `AuthWorkflow.populatePublic(ctx)` at every pause
   * boundary; see `AuthWfPublicState` for the exact mirror shape. Never
   * write to other `ctx.<group>` slots from form schemas — they're internal.
   */
  public?: AuthWfPublicState;
}
