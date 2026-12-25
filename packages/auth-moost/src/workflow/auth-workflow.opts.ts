/**
 * `AuthWorkflowOpts` — infrastructure-only nested-pojo configuration for the
 * unified `AuthWorkflow` class. Replaces the prior trio
 * (`LoginWorkflowOpts` + `InviteWorkflowOpts` + `RecoveryWorkflowOpts`).
 *
 * Cross-workflow infrastructure defaults that used to live on a separate
 * `AuthOpts` DI singleton (pincode timers, magic-link TTL, loginUrl,
 * totpIssuer) have been merged in. Policy continues to live on
 * `protected resolveXxx(ctx)` methods on `AuthWorkflow`.
 */
import type { RateLimitStore } from "@aooth/auth";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import type { AoothMessages } from "./auth-messages";

export interface AuthWorkflowOpts {
  // ── Finalize behavior (cross-flow) ──
  autoLoginOnInvite?: boolean;
  autoLoginOnRecover?: boolean;

  // ── Invite admin ──
  /**
   * Closed universe of role ids the admin invite form may assign. NOT policy
   * (it does not vary per request) — it is static configuration, like `forms`.
   * The base `getAvailableRoles()` intersects this list with the CURRENT
   * inviter's ARBAC grants (`auth.invite` / `assign:<role>`) at request time,
   * so each inviter is offered — and server-side limited to — only the roles
   * they may actually delegate. If ARBAC is unreachable the list is used
   * verbatim (still a CLOSED whitelist, never fail-open).
   *
   * Unset or empty: no role can be given at an invite (unset also logs one
   * warning, the first time the admin invite flow runs). Roles the server gives
   * itself (`prepareUser`, `inferAdminRoles`) are not limited by this list, but
   * whoever resends such an invite, or repeats it without a role, must be allowed
   * to give every role it has when the list is not empty: name those roles too.
   */
  invitableRoles?: string[];
  /**
   * Let whoever may invite give ANY role, an administrator's included. Applies
   * only when there is no list: `invitableRoles` is unset and
   * `getAvailableRoles` is not overridden (or returns `undefined`). Default `false`.
   */
  allowAnyInviteRole?: boolean;
  /**
   * How the invite link reaches the invitee:
   * - `'outlet-email'` (default) — the workflow pauses on the `email` outlet
   *   (`invite.magicLink` template); register an email outlet on the trigger
   *   provider (`createAuthEmailOutlet`).
   * - `'deliver'` — the link is handed to `deliver({ kind: 'invite-link', … })`,
   *   the same seam as every other notice.
   * - `'return-link'` — nothing is sent; the issuer's trigger response carries
   *   `data.inviteLink` to share by hand. A click then does not prove the
   *   invitee's inbox, so accepting does not record `account.verifiedEmail`.
   * `'deliver'` and `'return-link'` need {@link inviteLinkUrl}.
   */
  inviteDelivery?: "outlet-email" | "deliver" | "return-link";
  /**
   * Builds the invite link from the resume token for `inviteDelivery:
   * 'deliver' | 'return-link'` (the `email` outlet builds its own). Put the
   * token in the `wfs` query parameter of the SPA page that renders the
   * invite workflow; `userId` lets that page resolve a re-click after
   * acceptance (`GET auth/invite/post-redemption?uid=`).
   */
  inviteLinkUrl?: (token: string, info: { userId?: string }) => string;
  /**
   * Who picks the login handle of an invited account:
   * - `'email'` (default) — the invited email address is the username.
   * - `'choose'` — the invitee picks a username on the accept page (the
   *   `InviteChooseUsernameForm` step, before the password); the email stays
   *   the correspondence address.
   */
  inviteUsername?: "email" | "choose";

  // ── Messages ──
  /**
   * Overrides for the user-facing texts (`AOOTH_MESSAGES`, keyed by code): a
   * partial map of templates, or a resolver `(code, params) => text` (return
   * `undefined` to keep the English default). The resolver runs inside the
   * request, so it can read the caller's locale.
   */
  messages?: AoothMessages;

  // ── Login lockout disclosure ──
  /**
   * What a failed sign-in tells the caller about locked accounts:
   * - `'uniform'` (default) — a locked account answers "Account locked", and
   *   so does an unknown (or inactive) handle after the same number of failed
   *   attempts (a shadow counter, see `lockoutShadowStore`) — so the lock
   *   message does not reveal which accounts exist. A lock set with
   *   `lockAccount()` is told to the right password only.
   * - `'generic'` — every failure, locked or not, answers "Invalid credentials".
   * - `'reveal'` — only real locked accounts answer "Account locked" (the
   *   pre-0.2 behaviour; reveals which handles exist).
   * The threshold and duration come from `UserService`'s `lockout` config; with
   * lockout disabled (`threshold: 0`) all three behave like `'generic'`.
   */
  lockoutDisclosure?: "uniform" | "generic" | "reveal";
  /**
   * Counter store for the `'uniform'` shadow lockout of typed handles, for the
   * failed attempts of known devices (`deviceRecognition.passLockout`) and
   * for the magic-link send cooldown (one link per account and purpose per
   * `mfa.pincodeResendTimeoutMs`). Default: one process-wide in-memory store —
   * pass a shared store (e.g. `RateLimitStoreRedis`) when several instances
   * serve sign-ins. A store of your own needs `get`, `expire` and `reset` for
   * the shadow lockout to read exactly like a real account (both bundled
   * stores have them). `createShadowStore(maxEntries)` makes the default store
   * in another size.
   */
  lockoutShadowStore?: RateLimitStore;

  // ── Cross-workflow infra ──
  /** Pincode infrastructure shared by login MFA, invite MFA, and recovery OTP. */
  mfa?: {
    pincodeLength?: number;
    pincodeTtlMs?: number;
    pincodeResendTimeoutMs?: number;
    /** Max wrong-code submissions per minted pincode before the code is invalidated and the user must request a fresh one. Defaults to 5. */
    pincodeMaxAttempts?: number;
    /**
     * Wrong codes allowed per destination (an account's address, or a typed
     * recovery / signup identifier) and client IP, across all its codes within
     * `pincodeFailureWindowMs`; past it every send and check for that
     * destination from that IP answers `429 AOOTH_CODE_LIMIT_REACHED`.
     * Defaults to 10.
     */
    pincodeMaxFailures?: number;
    /** Window of `pincodeMaxFailures`, from the first wrong code. Defaults to 1 hour. */
    pincodeFailureWindowMs?: number;
    /**
     * Backstop over `pincodeMaxFailures`: wrong codes per destination from all
     * client IPs together within `pincodeFailureWindowMs`. Defaults to 100.
     */
    pincodeMaxFailuresGlobal?: number;
    /**
     * Codes sent per destination from all client IPs together within
     * `pincodeFailureWindowMs` (magic links: per account and purpose); past it
     * a request sends nothing (the resend wait of codes is per client IP). Defaults to 10 — a
     * person needs a few codes an hour; this caps mail-bombing and SMS
     * pumping spread over many IPs at 10 messages per destination per hour.
     */
    pincodeMaxSendsGlobal?: number;
  };
  /** Persisted-state TTL of each recovery step: the mode picker, the code form and the password form each live this long from when they are shown (a resend shows the code form again); retrying on the same step (a wrong code, the resend wait, a refused password or pick) does not extend it. */
  recoveryStateTtlMs?: number;
  /**
   * Lifetime of a magic link (recovery and sign-in links), from the moment it
   * is sent. Default 15 minutes. The link is single-use either way.
   */
  magicLinkTtlMs?: number;
  /** Canonical login URL — used by invite (post-accept redirect) and recovery (abort-to-login + post-reset redirect) as the resolver-default loginUrl. */
  loginUrl?: string;
  /** TOTP provisioning issuer — used by login MFA and invite MFA enrollment. */
  totpIssuer?: string;

  // ── Login-specific infra ──
  deviceTrust?: {
    cookieName?: string;
    ttlMs?: number;
    bindsTo?: "cookie" | "cookie+ip";
  };
  /**
   * Device RECOGNITION infra — the always-on `seenDevices` ledger + cookie
   * that suppress the "new sign-in" notification on devices the user has
   * already logged in from. NOT an MFA bypass (that is `deviceTrust`, which
   * stays opt-in and strict). Cookie-only binding by design: it never binds to
   * IP (IP churn must not re-trigger the email).
   *
   * `cookieName` defaults to `<deviceTrust.cookieName>_seen` so a consumer
   * renaming the trust cookie gets a matching recognition name for free.
   * The on/off gate of the notification is the existing
   * `resolveFinalize().notifyNewDevice` policy.
   */
  deviceRecognition?: {
    cookieName?: string;
    ttlMs?: number;
    /** Cap on the per-user `seenDevices` ledger — LRU-evicted beyond it. */
    maxDevices?: number;
    /**
     * `true`: on a device the user has signed in from before, the right password
     * is accepted although failed attempts of others have locked the account.
     * Wrong passwords, authenticator codes and recovery codes there count per
     * device (in `lockoutShadowStore`: the account's `threshold` per
     * `duration`), not on the account; past that limit the device is treated
     * like any other. A sign-in there leaves the account's lock and count as they are. Locks set
     * with `lockAccount()`, and locks without an end (the modes `admin-only` and
     * `self-service`), hold as ever. The same goes for a signed-in user who
     * enters the password again (change password, manage MFA). Needs
     * `deviceTrust.secret` of `UserService`, else a warning at the start says
     * that it does nothing. Default `false`.
     */
    passLockout?: boolean;
  };

  // ── Form schemas ──
  forms?: {
    // Authentication entry
    loginCredentials?: TAtscriptAnnotatedType;
    invite?: TAtscriptAnnotatedType;
    recoveryEmailIdentifier?: TAtscriptAnnotatedType;

    // Channel enrolment (login Phase 3)
    askEmail?: TAtscriptAnnotatedType;
    askPhone?: TAtscriptAnnotatedType;

    // MFA enrolment
    enrollPickMethod?: TAtscriptAnnotatedType;
    enrollAddress?: TAtscriptAnnotatedType;
    /** TOTP QR step — shown before the code-entry pause (manage + opt-in). */
    enrollTotpQr?: TAtscriptAnnotatedType;
    enrollConfirm?: TAtscriptAnnotatedType;
    /** Adding a passkey, in every place where a factor is set up. */
    enrollPasskey?: TAtscriptAnnotatedType;
    /** The offer to add a passkey after a sign-in (`resolvePasskeyOffer`). */
    offerPasskey?: TAtscriptAnnotatedType;

    // Recovery codes
    /** A recovery code in place of the second factor. */
    recoveryCode?: TAtscriptAnnotatedType;
    /** The new codes, shown once. */
    saveRecoveryCodes?: TAtscriptAnnotatedType;
    /** Said at a sign-in with a code when few are left. */
    recoveryCodesLeft?: TAtscriptAnnotatedType;

    // Manage-MFA (standalone authenticated flow)
    /** Manage-MFA menu (Add / Change / Remove) shown after step-up. */
    manageMfa?: TAtscriptAnnotatedType;
    /** Confirm-removal pause for the manage-MFA "Remove" action. */
    removeMfaConfirm?: TAtscriptAnnotatedType;
    /** Password re-auth — step-up fallback when no factor is MFA-challengeable. */
    passwordReauth?: TAtscriptAnnotatedType;
    /** Step-up dispatch consent — "we'll send a code to ma•••@x" notice before the step-up pincode send. */
    stepUpConfirm?: TAtscriptAnnotatedType;

    // MFA challenge
    select2fa?: TAtscriptAnnotatedType;
    mfaCode?: TAtscriptAnnotatedType;
    pincode?: TAtscriptAnnotatedType;
    /** A passkey as the second factor. */
    passkeyCheck?: TAtscriptAnnotatedType;

    // Password
    setPassword?: TAtscriptAnnotatedType;
    /** Authenticated self-service "change my password" form (current + new + confirm). */
    changePassword?: TAtscriptAnnotatedType;

    // Invite accept
    /**
     * Username picker shown at invite accept when `inviteUsername: 'choose'`, and
     * at signup when the username picked there was taken meanwhile.
     */
    inviteChooseUsername?: TAtscriptAnnotatedType;

    // Federated needs-link proof-of-control (interactive completion)
    /** Password-proof form rendered by `prove-control` when the matched account has a real password. */
    proveControl?: TAtscriptAnnotatedType;
    /** OTP-proof form rendered by `prove-control` when the matched account is passwordless. */
    proveControlOtp?: TAtscriptAnnotatedType;

    // Profile + consents
    termsBump?: TAtscriptAnnotatedType;

    // Session policy
    concurrencyLimit?: TAtscriptAnnotatedType;

    // Recovery
    recoveryPincode?: TAtscriptAnnotatedType;
    /** Recovery delivery picker (magic link vs one-time code) — `resolveRecoveryDeliveryMode` → `'choice'`. */
    recoveryModeSelect?: TAtscriptAnnotatedType;

    // Magic-link sign-in
    /** Identifier form of the login flow's `magicLink` alt-action. */
    magicLinkRequest?: TAtscriptAnnotatedType;
    /** Landing step of a clicked magic link ("Continue as …") — the link is used up on submit. */
    magicLinkConfirm?: TAtscriptAnnotatedType;

    // Signup
    /** Self-signup identifier form (`auth/signup/flow` entry pause). */
    signup?: TAtscriptAnnotatedType;

    // Authorization server
    /** Consent prompt shown before `mint-authz-code` mints an auth code (AUTH-SERVER.md §6). */
    authzConsent?: TAtscriptAnnotatedType;
  };
}

/**
 * Fully-resolved view used by the workflow at runtime — every nested group
 * is populated by the (future) `mergeAuthOpts` so step bodies can read
 * `this.opts.<group>.<field>` without optional chaining. The two
 * auto-login booleans become required after defaults are applied.
 */
export interface ResolvedAuthWorkflowOpts {
  autoLoginOnInvite: boolean;
  autoLoginOnRecover: boolean;
  invitableRoles: string[] | undefined;
  allowAnyInviteRole: boolean;
  inviteDelivery: "outlet-email" | "deliver" | "return-link";
  inviteLinkUrl?: (token: string, info: { userId?: string }) => string;
  inviteUsername: "email" | "choose";
  messages?: AoothMessages;
  lockoutDisclosure: "uniform" | "generic" | "reveal";
  lockoutShadowStore: RateLimitStore;
  mfa: {
    pincodeLength: number;
    pincodeTtlMs: number;
    pincodeResendTimeoutMs: number;
    pincodeMaxAttempts: number;
    pincodeMaxFailures: number;
    pincodeFailureWindowMs: number;
    pincodeMaxFailuresGlobal: number;
    pincodeMaxSendsGlobal: number;
  };
  recoveryStateTtlMs: number;
  magicLinkTtlMs: number;
  loginUrl: string;
  totpIssuer: string;
  deviceTrust: {
    cookieName: string;
    ttlMs: number;
    bindsTo: "cookie" | "cookie+ip";
  };
  deviceRecognition: {
    cookieName: string;
    ttlMs: number;
    maxDevices: number;
    passLockout: boolean;
  };
  forms: {
    loginCredentials: TAtscriptAnnotatedType;
    invite: TAtscriptAnnotatedType;
    recoveryEmailIdentifier: TAtscriptAnnotatedType;
    askEmail: TAtscriptAnnotatedType;
    askPhone: TAtscriptAnnotatedType;
    enrollPickMethod: TAtscriptAnnotatedType;
    enrollAddress: TAtscriptAnnotatedType;
    enrollTotpQr: TAtscriptAnnotatedType;
    enrollConfirm: TAtscriptAnnotatedType;
    enrollPasskey: TAtscriptAnnotatedType;
    offerPasskey: TAtscriptAnnotatedType;
    recoveryCode: TAtscriptAnnotatedType;
    saveRecoveryCodes: TAtscriptAnnotatedType;
    recoveryCodesLeft: TAtscriptAnnotatedType;
    manageMfa: TAtscriptAnnotatedType;
    removeMfaConfirm: TAtscriptAnnotatedType;
    passwordReauth: TAtscriptAnnotatedType;
    stepUpConfirm: TAtscriptAnnotatedType;
    select2fa: TAtscriptAnnotatedType;
    mfaCode: TAtscriptAnnotatedType;
    pincode: TAtscriptAnnotatedType;
    passkeyCheck: TAtscriptAnnotatedType;
    setPassword: TAtscriptAnnotatedType;
    changePassword: TAtscriptAnnotatedType;
    inviteChooseUsername: TAtscriptAnnotatedType;
    proveControl: TAtscriptAnnotatedType;
    proveControlOtp: TAtscriptAnnotatedType;
    termsBump: TAtscriptAnnotatedType;
    concurrencyLimit: TAtscriptAnnotatedType;
    recoveryPincode: TAtscriptAnnotatedType;
    recoveryModeSelect: TAtscriptAnnotatedType;
    magicLinkRequest: TAtscriptAnnotatedType;
    magicLinkConfirm: TAtscriptAnnotatedType;
    signup: TAtscriptAnnotatedType;
    authzConsent: TAtscriptAnnotatedType;
  };
}
