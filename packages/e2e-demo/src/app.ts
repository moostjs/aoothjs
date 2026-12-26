import {
  type AoothArbacClaims,
  ArbacAction,
  ArbacResource,
  arbacAuthorizeInterceptor,
  type ArbacDbScope,
  ArbacUserProviderToken,
  MoostArbac,
} from "@aooth/arbac-moost";
import {
  AtscriptArbacUserProvider,
  extractAttenuation,
  validateAttenuationTargets,
} from "@aooth/arbac-moost/atscript";
import {
  AuthCredential,
  type AuthEmailEvent,
  type AuthSmsEvent,
  type CredentialMetadata,
  type EmailSender,
  type SessionInfo,
  type SmsSender,
} from "@aooth/auth";
import {
  type AuthCodeStore,
  type ClientRedirectPolicy,
  CompositeClientPolicy,
  DocumentClientPolicy,
  DynamicClientPolicy,
  DynamicClientRegistration,
  IdTokenSigner,
  LoopbackClientPolicy,
  OidcClaimsResolver,
  type PendingAuthorizationStore,
  RegisteredClientPolicy,
  scopeGrants,
} from "@aooth/auth/authz";
import {
  AuthCodeStoreAtscriptDb,
  DynamicClientStoreAtscriptDb,
  PendingAuthorizationStoreAtscriptDb,
} from "@aooth/auth/atscript-db";
import {
  type AuditEvent,
  type AuthDeliveryPayload,
  AuthController,
  authGuardInterceptor,
  type AuthWfCtx,
  AuthWorkflow,
  type AuthWorkflowOpts,
  type AuthzReauthPolicy,
  type ConsentDescriptor,
  type ConsentEvent,
  ConsentStore,
  createAuthEmailOutlet,
  DEFAULT_AUTH_WORKFLOWS,
  deriveWfStateSecret,
  haversineKm,
  type MfaTransport,
  type AuthWfRecoveryDeliveryMode,
  AUTH_CODE_STORE_TOKEN,
  AuthorizeController,
  CLIENT_REDIRECT_POLICY_TOKEN,
  DYNAMIC_CLIENT_STORE_TOKEN,
  FEDERATED_IDENTITY_STORE_TOKEN,
  OAuthController,
  PENDING_AUTHORIZATION_STORE_TOKEN,
  Public,
  RateLimit,
  RateLimiter,
  rateLimitInterceptors,
  RateLimitStoreMemory,
  SessionsController,
  useAuth,
  UserId,
  WfTrigger,
  WfTriggerProvider,
} from "@aooth/auth-moost";
import { FakeIdentityProvider, FederatedLoginService, OAuthProviderRegistry } from "@aooth/idp";
import {
  HandleStateStrategy,
  Step,
  type WfStateStore,
  type WfStateStrategy,
  WorkflowParam,
} from "@moostjs/event-wf";
import { type UserCredentials, UserService } from "@aooth/user";
import { FederatedIdentityStoreAtscriptDb } from "@aooth/user/atscript-db";
import { Get, MoostHttp, Post } from "@moostjs/event-http";
import { useHeaders } from "@wooksjs/event-http";
import { MoostWf } from "@moostjs/event-wf";
import {
  Controller,
  createProvideRegistry,
  createReplaceRegistry,
  getMoostInfact,
  Inherit,
  Inject,
  Injectable,
  Moost,
} from "moost";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";

import { provideDbSpace } from "@atscript/moost-db";

import { type AppAuth, createAooth } from "./aooth";
import { type AppDb, createAppDb, syncAppSchema } from "./db";
import { ConsoleEmailSender } from "./email/console-email-sender";
import { ConsoleSmsSender } from "./sms/console-sms-sender";
import { type AppEnv, ENV } from "./env";
import { installDemoTranslator } from "./i18n";
import {
  AuditController,
  CommentsController,
  DepartmentsController,
  DocumentsController,
  HealthController,
  makeMcpDemoController,
  ProjectsController,
  PublicDocumentsController,
  TaskDictController,
  TasksController,
  TenantsController,
  UsersController,
} from "./controllers";
import { DemoAuthCredential } from "./models/auth-credential.as";
import { DemoUser } from "./models/user.as";
import { allRoles, type UserAttrs } from "./roles";
import { seedAll } from "./seed";
import { createTestMailboxController, type OtpConsentRecord } from "./test-mailbox";
import {
  INVITE_VARIANTS,
  type InviteMfaCtxOverrides,
  LOGIN_VARIANTS,
  type LoginMfaCtxOverrides,
  pickVariant,
  RECOVERY_VARIANTS,
} from "./variants";
import { readVariantHeader } from "./variants-server";
import { createFakeIdpController } from "./oauth-fake-idp";
import { serveTestClientDocument, TEST_CLIENT_HOST } from "./test-client-document";
import { createWfStore, createWfStoreClock } from "./wf-store";
import { makeHandoverWorkflow } from "./workflows/handover.workflow";

export interface BuildAppOptions {
  emailSender?: EmailSender;
  dbPath?: string;
  port?: number;
  envOverrides?: Partial<AppEnv>;
}

// Test-mode mailbox buffers anchored on `globalThis` so they survive vite's
// HMR re-evaluations of this module. Without this, every HMR cycle produces a
// fresh `CaptureEmailSender` instance with its own `.events` array; the
// `__test` controller (registered at boot) keeps reading the FIRST array
// while the workflow's `forwardDeliver` writes to the LATEST. globalThis is
// process-scoped, not module-scoped → both references converge.
/* eslint-disable no-underscore-dangle -- intentional `__`-prefix marks internal globalThis slots */
const g = globalThis as {
  __aoothE2eEmails?: AuthEmailEvent[];
  __aoothE2eSms?: AuthSmsEvent[];
  __aoothE2eActiveSessions?: Map<string, number>;
  // Captured audit-event payloads. Plain array so the `/__test/audit`
  // endpoint can return + the `__test/reset` flow can clear (length = 0)
  // without breaking the shared reference. The unified workflow moved audit
  // off the workflow surface onto interceptors; this buffer stays so the
  // existing test-mailbox endpoint shape is preserved.
  __aoothE2eAuditEvents?: AuditEvent[];
  // When `true`, `DemoAuthWorkflow.duplicateInviteCheck()` returns `'allow'`
  // for every email so the store-level uniqueness branch in
  // `invitePreCreateUser` gets exercised (WF-INVITE-018). Flipped via
  // POST /__test/allow-duplicate-invites and reset to `false` by
  // `reseed()` / `__test/reset`.
  __aoothE2eAllowDuplicateInvites?: boolean;
  // username → ordered list of consent events captured by
  // `DemoConsentStore.save`. Drives WF-LOGIN-BUMP-01 etc.
  __aoothE2eConsentLog?: Map<string, ConsentEvent[]>;
  // username → ordered list of OTP-channel disclosure records captured by
  // `DemoConsentStore.recordOtpChannelConsent`. Separate buffer from
  // `__aoothE2eConsentLog` because the record shape doesn't fit
  // `ConsentEvent`. Drives WF-LOGIN-OTP-DISCLOSURE-01.
  __aoothE2eOtpConsentLog?: Map<string, OtpConsentRecord[]>;
  // Ordered list of `{event,userId}` rows pushed by `DemoAuthWorkflow`'s
  // lifecycle-hook overrides (afterLogin / afterInvitationAccepted / afterSignup
  // / afterPasswordReset / afterPasswordChanged / afterMfaChanged). Proves each
  // hook fires at its single uniform point in real flows. Cleared on reset.
  __aoothE2eLifecycle?: { event: string; userId?: string }[];
};
g.__aoothE2eEmails ??= [];
g.__aoothE2eSms ??= [];
g.__aoothE2eActiveSessions ??= new Map();
g.__aoothE2eAuditEvents ??= [];
g.__aoothE2eAllowDuplicateInvites ??= false;
g.__aoothE2eConsentLog ??= new Map();
g.__aoothE2eOtpConsentLog ??= new Map();
g.__aoothE2eLifecycle ??= [];
const sharedEmailsBuffer: AuthEmailEvent[] = g.__aoothE2eEmails;
const sharedSmsBuffer: AuthSmsEvent[] = g.__aoothE2eSms;
const sharedActiveSessionsBuffer: Map<string, number> = g.__aoothE2eActiveSessions;
const sharedAuditEventsBuffer: AuditEvent[] = g.__aoothE2eAuditEvents;
const sharedConsentLogBuffer: Map<string, ConsentEvent[]> = g.__aoothE2eConsentLog;
const sharedOtpConsentLogBuffer: Map<string, OtpConsentRecord[]> = g.__aoothE2eOtpConsentLog;
const sharedLifecycleBuffer: { event: string; userId?: string }[] = g.__aoothE2eLifecycle;
/* eslint-enable no-underscore-dangle */

/** Two-level deep merge — sufficient for the nested-pojo workflow opts. */
function mergeWfOpts<T>(base: T, over?: T): T {
  if (!over) return base;
  const baseRec = base as unknown as Record<string, unknown>;
  const overRec = over as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...baseRec };
  for (const [k, v] of Object.entries(overRec)) {
    const prev = out[k];
    if (
      prev &&
      typeof prev === "object" &&
      !Array.isArray(prev) &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      out[k] = { ...(prev as Record<string, unknown>), ...(v as Record<string, unknown>) };
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

// ── Per-session geo metadata (impossible-travel detection, WF-LOGIN-041) ──
//
// `CredentialMetadata` is declaration-merge extensible: the demo adds the geo
// fields its `resolveIssueMetadata` override captures from the CloudFront
// viewer-location headers. This merge is the COMPILE-TIME half; the runtime
// half is the demo's own `@aooth.auth.metadata @db.json metadata` column on
// `DemoAuthCredential` (`models/auth-credential.as`) — the base model ships
// NO metadata column, and the consumer-declared one is CLOSED-schema
// validated, so the geo fields must be declared there too or `issue()` 500s
// with "Unexpected property".
declare module "@aooth/auth" {
  interface CredentialMetadata {
    geoLat?: number;
    geoLon?: number;
    geoCity?: string;
  }
}

/**
 * Parse the real CloudFront viewer-location headers off the active request.
 * Numbers are parsed defensively (non-numeric → field omitted); absent
 * headers → fields omitted; no HTTP context (or no geo headers at all) →
 * `undefined`. This is the demo's stand-in for whatever geo source a real
 * deployment has at the edge — aooth itself ships NO geo resolution.
 */
const firstHeader = (v: string | string[] | undefined): string | undefined =>
  Array.isArray(v) ? v[0] : v;
const numHeader = (v: string | string[] | undefined): number | undefined => {
  const s = firstHeader(v);
  if (s === undefined || s.trim() === "") return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};

function readViewerGeo(): Pick<CredentialMetadata, "geoLat" | "geoLon" | "geoCity"> | undefined {
  let headers: Record<string, string | string[] | undefined>;
  try {
    headers = useHeaders();
  } catch {
    return undefined;
  }
  const geoLat = numHeader(headers["cloudfront-viewer-latitude"]);
  const geoLon = numHeader(headers["cloudfront-viewer-longitude"]);
  const city = firstHeader(headers["cloudfront-viewer-city"]);
  const out = {
    ...(geoLat !== undefined && { geoLat }),
    ...(geoLon !== undefined && { geoLon }),
    ...(typeof city === "string" && city.length > 0 && { geoCity: city }),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

// Map the workflow-side payload `kind` discriminator to the demo's
// EmailSender / SmsSender union. The workflow side uses purpose-grained
// kinds (`mfa-pincode` / `enroll-pincode` / …); the senders use
// delivery-grained kinds (`login.pincode` / `invite.magicLink` / …).
function toEmailKind(kind: AuthDeliveryPayload["kind"]): import("@aooth/auth").AuthEmailKind {
  switch (kind) {
    case "invite-link":
      return "invite.magicLink";
    case "recovery-pincode":
    case "signup-pincode":
      return "recovery.pincode";
    case "new-device-notice":
      return "notifyNewDevice";
    case "security-alert":
      return "securityAlert";
    default:
      return "login.pincode";
  }
}

// SMS counterpart of `toEmailKind`. Only pincode kinds reach the SMS branch at
// runtime (channel `"sms"` is carried by mfa / enroll / recovery pincodes), so
// recovery is audited as `recovery.pincode` rather than mislabeled as a login
// code; everything else collapses to `login.pincode`.
function toSmsKind(kind: AuthDeliveryPayload["kind"]): import("@aooth/auth").AuthSmsKind {
  switch (kind) {
    case "recovery-pincode":
      return "recovery.pincode";
    case "invite-link":
      return "invite.pincode";
    default:
      return "login.pincode";
  }
}

export interface AppHandle {
  app: Moost;
  appDb: AppDb;
  baseUrl: string;
  emailSender: EmailSender;
  aooth: AppAuth;
  /**
   * Truncates every app DB table and re-runs `seedAll(handle)`. Returns the
   * number of seeded user records — used by the `__test/reset` endpoint and by
   * `src/main.ts` so the dev-entry seed path and the test-reset path share
   * exactly one implementation.
   */
  reseed: () => Promise<number>;
  close: () => Promise<void>;
}

/**
 * Per-variant `pendingConsents` map for the playwright SPA — read by
 * `DemoConsentStore.getPendingConsents` via the `x-wf-variant` header. Keeps
 * the consent-universe choice colocated with the rest of the per-variant
 * config. Used by WF-CONSENT-ARRAY-01.
 */
const VARIANT_PENDING_CONSENTS: Record<string, ConsentDescriptor[]> = {
  "consent-array": [
    {
      id: "terms",
      text: "I accept the Terms of Service",
      required: "Terms are mandatory",
      version: "v2",
    },
    { id: "marketing", text: "Send me product updates" },
  ],
  // Phase-5 reshape of the prior `recovery-terms-bump` / `invite-terms`
  // variants — the static `acceptance.termsVersion` driver retired; the
  // customer ConsentStore now declares the pending universe per variant.
  // Mirrors the prior test scenarios: a single required terms descriptor
  // captured on `SetPasswordForm` during recovery / invite accept-tail.
  "recovery-terms-bump": [
    {
      id: "terms",
      text: "I accept the updated Terms",
      required: "Terms are mandatory",
      version: "v2",
    },
  ],
  "invite-terms": [
    {
      id: "terms",
      text: "I accept the Terms",
      required: "Terms are mandatory",
      version: "v1",
    },
  ],
  // The prior `acceptance` login variant relied on `acceptance.termsVersion`
  // driving the standalone bump-prompt; Phase 5 moves that driver to the
  // customer ConsentStore. Keep the variant exercising the same scenario
  // (required-terms bump + optional marketing) so WF-LOGIN-024/025/HACK-01
  // still pin the standalone-bump path under the new shape.
  acceptance: [
    {
      id: "terms",
      text: "I accept the Terms and Conditions",
      required: "You must accept the terms",
      version: "v1",
    },
    { id: "marketing", text: "I would like to receive marketing emails" },
  ],
  // Same shape for the `terms-bump` variant — drives the WF-LOGIN-BUMP-01
  // standalone-bump scenario with the bumped `v3` version. Terms-only here
  // (matches the pre-Phase-5 `consentMarketing: false` variant intent).
  "terms-bump": [
    {
      id: "terms",
      text: "I accept the updated Terms",
      required: "You must accept the terms",
      version: "v3",
    },
  ],
  // The `full` variant exercises every optional step in one login (WF-LOGIN-032).
  // Required terms + optional marketing — mirrors the prior
  // `acceptance: { termsVersion: 'v1', consentMarketing: true }` intent now
  // that those static fields don't drive consent anymore.
  full: [
    {
      id: "terms",
      text: "I accept the Terms",
      required: "You must accept the terms",
      version: "v1",
    },
    { id: "marketing", text: "I would like to receive marketing emails" },
  ],
};

/**
 * Demo `ConsentStore` — appends every persisted batch into the
 * globalThis-anchored buffer the `/__test/consent-log/:username` endpoint
 * reads from. One writer shared across all three flows of `DemoAuthWorkflow`.
 *
 * `getPendingConsents` keys off the per-request `x-wf-variant` header so
 * playwright specs can opt a single workflow run into a non-empty consent
 * universe without rebooting the dev server.
 *
 * `recordOtpChannelConsent` writes to a sibling buffer
 * (`sharedOtpConsentLogBuffer`) read by `/__test/otp-consent-log/:username`.
 */
@Injectable() // SINGLETON
class DemoConsentStore extends ConsentStore {
  override async getPendingConsents(_username: string | undefined): Promise<ConsentDescriptor[]> {
    const variant = readVariantHeader();
    if (!variant) return [];
    const pending = VARIANT_PENDING_CONSENTS[variant];
    return pending ? [...pending] : [];
  }
  override async save(username: string, events: ConsentEvent[]): Promise<void> {
    const prior = sharedConsentLogBuffer.get(username) ?? [];
    sharedConsentLogBuffer.set(username, [...prior, ...events]);
  }
  override async recordOtpChannelConsent(
    username: string,
    channel: "email" | "sms",
    target: string,
    disclosure: string,
  ): Promise<void> {
    const prior = sharedOtpConsentLogBuffer.get(username) ?? [];
    sharedOtpConsentLogBuffer.set(username, [
      ...prior,
      { channel, target, disclosure, at: Date.now() },
    ]);
  }
}

/**
 * Identify which flow is firing on the current `AuthWfCtx`. Drives the
 * variant-policy lookup in `DemoAuthWorkflow`'s resolvers: each flow consults
 * its own `LOGIN_VARIANTS` / `INVITE_VARIANTS` / `RECOVERY_VARIANTS` map.
 *
 * Discrimination is by ctx-slot presence (no `ctx.flow` field exists — the
 * unified ctx has shared slots populated by the prepare-* steps).
 */
type FlowKind = "login" | "invite-admin" | "invite-accept" | "recovery";

function detectFlow(ctx: AuthWfCtx): FlowKind {
  if (ctx.admin) return "invite-admin";
  if (ctx.accept) return "invite-accept";
  if (ctx.postReset) return "recovery";
  return "login";
}

export async function buildApp(opts: BuildAppOptions = {}): Promise<AppHandle> {
  const env: AppEnv = { ...ENV, ...opts.envOverrides };
  const dbPath = opts.dbPath ?? env.DB_PATH;
  const port = opts.port ?? env.PORT;
  // Single-source DEMO_MODE check. `'test'` swaps in capturing senders and
  // mounts the `__test/*` controller. NEVER read this variable elsewhere —
  // the rest of the app gets test capability via the explicit refs below.
  const isTestMode = process.env.DEMO_MODE === "test";

  const appDb = createAppDb(dbPath);
  await syncAppSchema(appDb);
  // Token-bound controllers (@TableController(Model)) resolve their tables
  // from this ambient registry lazily during app.init() — no import-order
  // coupling between controller modules and the DbSpace.
  provideDbSpace(appDb.db);

  // In test mode, route every outgoing email through the globalThis-anchored
  // shared buffer so the `__test/emails` controller and the workflow outlet
  // see the same array even across HMR module-reloads. The buffer survives
  // module re-eval; the sender is a thin adapter that pushes to it.
  // An explicit `opts.emailSender` still wins (vitest harness passes its own).
  const testCaptureSender: EmailSender | undefined = isTestMode
    ? {
        send(event) {
          sharedEmailsBuffer.push(event);
          return Promise.resolve();
        },
      }
    : undefined;
  const emailSender: EmailSender =
    opts.emailSender ?? testCaptureSender ?? new ConsoleEmailSender();
  const aooth = createAooth({ tables: appDb.tables, env });
  // Test mode hands the store a controllable clock so specs can fast-forward
  // past a paused state's TTL (`POST /__test/wf-states/advance-clock`).
  const wfStoreClock = createWfStoreClock();
  const wfStateStore = createWfStore(appDb, isTestMode ? wfStoreClock : undefined);

  // ── Federated login (OAuth2 / OIDC) wiring ──────────────────────────────
  // A network-free fake Google provider whose authorize endpoint is the
  // test-only `/__fake-idp/authorize` route; the account-link table is the
  // real SQLite-backed `aooth_federated_identities`. The state secret reuses
  // the app JWT secret. The OAuth round-trip is STATELESS (no flow store): the
  // PKCE verifier + OIDC nonce are re-derived from the signed-state seed, so
  // any pod can complete a callback another started.
  const fakeGoogle = new FakeIdentityProvider({
    id: "google",
    authorizationEndpoint: `${env.PUBLIC_URL}/__fake-idp/authorize`,
  });
  // GitHub fits the GET-callback path identically to Google. Apple uses
  // `response_mode=form_post` (a cross-site POST callback) — the fake authorize
  // endpoint returns an auto-submitting form for `mode=form_post`, which the
  // `OAuthController` POST→GET bounce converts back to the shared GET SPA bridge.
  const fakeGithub = new FakeIdentityProvider({
    id: "github",
    authorizationEndpoint: `${env.PUBLIC_URL}/__fake-idp/authorize`,
  });
  const fakeApple = new FakeIdentityProvider({
    id: "apple",
    authorizationEndpoint: `${env.PUBLIC_URL}/__fake-idp/authorize?mode=form_post`,
  });
  const oauthRegistry = new OAuthProviderRegistry({
    baseUrl: env.PUBLIC_URL,
    stateSecret: env.JWT_SECRET,
    providers: [fakeGoogle, fakeGithub, fakeApple],
    // `require-interactive-link` (the safe default) + trust Google's verified
    // email for the auto-link path; open self-signup so a first-time federated
    // login creates the account.
    policy: {
      emailMatch: "require-interactive-link",
      allowSignup: true,
      trustEmailVerifiedFrom: ["google"],
    },
  });
  const federatedStore = new FederatedIdentityStoreAtscriptDb({
    table: appDb.tables.federatedIdentities,
  });
  const federatedLogin = new FederatedLoginService<DemoUser>({
    users: aooth.userService,
    federated: federatedStore,
    policy: oauthRegistry.policy,
  });

  // Before `MoostHttp`: its default locale negotiation reads the translator's locales.
  installDemoTranslator();
  const app = new Moost();
  const moostHttp = new MoostHttp();
  app.adapter(moostHttp);
  app.adapter(new MoostWf());

  // Demo's base `AuthWorkflowOpts`. Cross-workflow infrastructure
  // (pincode timers, loginUrl, totpIssuer) lives on this single surface.
  // Link lifetimes: an invite link's is `@StepTTL` on the workflow's
  // `send-email` @Step, and the email outlet's per-kind `deps.magicLinkTtlMs`
  // (below) drives its email-body "expires at" line. Recovery and sign-in links
  // expire after `magicLinkTtlMs`, which they also hand the outlet.
  // The per-handle counter store (uniform-lockout shadow counters, magic-link
  // send cooldown) — held so `reseed()` can clear it between e2e tests.
  const demoCounterStore = new RateLimitStoreMemory();
  const demoBaseOpts: Partial<AuthWorkflowOpts> = { lockoutShadowStore: demoCounterStore };

  const consentStore = new DemoConsentStore();

  // Shared `deliver()` body for `DemoAuthWorkflow`. The discriminated
  // `AuthDeliveryPayload` narrows `kind` to the matching transport type, so
  // no casts are needed when forwarding to EmailSender / SmsSender.
  const consoleSmsSender = new ConsoleSmsSender();
  const demoSmsSender: SmsSender = {
    async send(event) {
      if (isTestMode) {
        sharedSmsBuffer.push(event);
        return;
      }
      await consoleSmsSender.send(event);
    },
  };

  const forwardDeliver = async (payload: AuthDeliveryPayload): Promise<void> => {
    if (payload.channel === "email") {
      const expiresInMs = "expiresInMs" in payload ? payload.expiresInMs : undefined;
      await emailSender.send({
        kind: toEmailKind(payload.kind),
        recipient: payload.recipient,
        ...("code" in payload && { code: payload.code }),
        ...("url" in payload && { url: payload.url }),
        // Surface the security-alert trigger + template data on the event's
        // free-form metadata so the test mailbox (and a real templated
        // mailer) can read the reason / distance / cities.
        ...(payload.kind === "security-alert" && {
          metadata: { reason: payload.reason, ...payload.context },
        }),
        expiresAt: expiresInMs !== undefined ? Date.now() + expiresInMs : Date.now(),
        ...(payload.locale && { locale: payload.locale }),
      });
      return;
    }
    // SMS carries the pincode kinds (mfa / enroll / recovery). Map each to its
    // delivery-grained AuthSmsKind so the audit/test sees `recovery.pincode`.
    await demoSmsSender.send({
      kind: toSmsKind(payload.kind),
      recipient: payload.recipient,
      code: payload.code,
      ttlMs: payload.expiresInMs ?? 0,
      ...(payload.locale && { locale: payload.locale }),
    });
  };

  // Unified consumer subclass — one `AuthWorkflow` extension covers all three
  // flows (login / invite / recovery). The single class carries the prior
  // `DemoLoginWorkflow` + `DemoInviteWorkflow` + `DemoRecoveryWorkflow`
  // overrides; per-resolver flow discrimination is via `detectFlow(ctx)`.
  //
  // FOR_EVENT scope is REQUIRED here: the ctor reads per-request HTTP
  // headers via `readVariantHeader()` to pick a variant config; SINGLETON
  // would freeze the variant decision at app boot.
  @Inherit()
  @Injectable("FOR_EVENT")
  @Controller()
  class DemoAuthWorkflow extends AuthWorkflow {
    constructor(users: UserService, authCred: AuthCredential, demoConsentStore: ConsentStore) {
      // Each of the three variant maps may carry an `opts` overlay (cookie
      // TTL, etc.) and an `authOpts` overlay (cross-workflow infra: pincode
      // cooldown, magic-link TTL). We don't yet know which flow is firing
      // (the wf engine dispatches AFTER ctor), so probe ALL three maps and
      // merge any matches. Variants are keyed by unique names per map, so
      // collisions don't happen in practice; if they did, the last merge
      // wins (recovery > invite > login).
      const header = readVariantHeader();
      const loginV = pickVariant(LOGIN_VARIANTS, header);
      const inviteV = pickVariant(INVITE_VARIANTS, header);
      const recoveryV = pickVariant(RECOVERY_VARIANTS, header);
      let merged: Partial<AuthWorkflowOpts> = demoBaseOpts;
      for (const v of [loginV, inviteV, recoveryV]) {
        if (!v) continue;
        if (v.opts) merged = mergeWfOpts(merged, v.opts);
        if (v.authOpts) merged = mergeWfOpts(merged, v.authOpts);
      }
      const service = loginV?.recoveryCodes ? aooth.userServiceWithCodes : users;
      super(merged, service, authCred, demoConsentStore);
    }

    protected override deliver(payload: AuthDeliveryPayload): Promise<void> {
      return forwardDeliver(payload);
    }

    // Lifecycle-hook overrides — record each firing into the shared buffer so the
    // e2e suite can prove every `after*` hook fires at its single uniform point
    // (and that `afterLogin` fires for interactive / federated / auto-login but
    // NOT for the no-session fresh-login or for rotation-only change-password).
    protected override afterLogin(ctx: AuthWfCtx): void {
      sharedLifecycleBuffer.push({ event: "afterLogin", userId: ctx.subject });
    }
    protected override afterInvitationAccepted(ctx: AuthWfCtx): void {
      sharedLifecycleBuffer.push({ event: "afterInvitationAccepted", userId: ctx.subject });
    }
    protected override afterSignup(ctx: AuthWfCtx): void {
      sharedLifecycleBuffer.push({ event: "afterSignup", userId: ctx.subject });
    }
    protected override afterPasswordReset(ctx: AuthWfCtx): void {
      sharedLifecycleBuffer.push({ event: "afterPasswordReset", userId: ctx.subject });
    }
    protected override afterPasswordChanged(ctx: AuthWfCtx): void {
      sharedLifecycleBuffer.push({ event: "afterPasswordChanged", userId: ctx.subject });
    }
    protected override afterMfaChanged(ctx: AuthWfCtx): void {
      sharedLifecycleBuffer.push({ event: "afterMfaChanged", userId: ctx.subject });
    }

    // Consent-only authorize: a live browser session on the trigger route
    // (the SPA replays the stashed access token as `Authorization: Bearer`
    // on every flow trigger — see WfPage's `fetchOptions`) skips the
    // credentials form and pauses straight on the authorize-consent screen.
    // Anonymous authorize legs (fresh Playwright contexts) still run the
    // full credentials path, so the pre-existing AUTHZ-CLI / AUTHZ-DCR specs
    // double as the always-reauth regression coverage.
    protected override resolveAuthzReauthPolicy(_ctx: AuthWfCtx): AuthzReauthPolicy {
      return { mode: "consent-only" };
    }

    // Recovery channel inference (M1): the address is always the typed
    // identifier (`ctx.email`) — the handle that resolved the account — so we
    // pick the channel from its shape. A phone-shaped value routes the OTP via
    // SMS; anything else stays email. Only meaningful for the `recovery-via-sms`
    // variant, whose `RecoveryIdentifierForm` lets a phone through; the default
    // `EmailIdentifierForm` only ever yields an email, so this returns "email".
    protected override resolveRecoveryChannel(ctx: AuthWfCtx): "email" | "sms" {
      const identifier = ctx.email ?? "";
      return /^\+?[0-9][0-9\s().-]{6,}$/.test(identifier) ? "sms" : "email";
    }

    // Recovery delivery model (M1 vs M2), keyed off the recovery variant header.
    // The `recovery-registered` variant sets `policy.deliverySource: "registered"`
    // to arm M2 — the user types only an account identifier and the OTP goes to a
    // channel already verified on the row (the base `selectRecoveryRegisteredMethod`
    // picks it, SMS-first). Every other variant (and the no-variant default) leaves
    // M1 in force: the OTP goes to the typed identifier.
    protected override resolveRecoveryDeliverySource(_ctx: AuthWfCtx): "typed" | "registered" {
      return pickVariant(RECOVERY_VARIANTS, readVariantHeader())?.policy?.deliverySource ?? "typed";
    }

    // Recovery delivery mode (code / magic link / user's pick), from the variant header.
    protected override resolveRecoveryDeliveryMode(_ctx: AuthWfCtx): AuthWfRecoveryDeliveryMode {
      return pickVariant(RECOVERY_VARIANTS, readVariantHeader())?.policy?.deliveryMode ?? "otp";
    }

    // Turn channel→handle promotion ON for the demo: after a user confirms an
    // email/SMS factor, write the verified value into its `@aooth.user.*`
    // handle column (`email` / `phone` on DemoUser) so it becomes a login +
    // recovery handle. The field names come from `getAoothUserHandleSpec`
    // (resolved once at boot, surfaced on `aooth`); `undefined` leaves the
    // base no-op in force, so a model without that annotated+unique handle
    // simply isn't promoted. The store enforces the unique index — a value
    // already owned by another account stays MFA-only (best-effort).
    protected override resolvePromoteHandleField(
      _ctx: AuthWfCtx,
      channel: "email" | "sms",
    ): string | undefined {
      return channel === "email" ? aooth.emailField : aooth.phoneField;
    }

    // Forbid changing/removing a factor whose value IS a login handle — the MFA
    // email equals the `@aooth.user.email` column, or the MFA phone equals
    // `@aooth.user.phone`. The user signs in with it, so swapping it via the
    // manage-MFA flow would desync identity (and removing it would orphan a
    // login handle). The manage menu omits these from Change/Remove and re-checks
    // server-side. Demo policy — a customer decides their own lock rule.
    protected override async resolveLockedMfaTransports(ctx: AuthWfCtx): Promise<MfaTransport[]> {
      if (!ctx.subject) return [];
      const user = await aooth.userService.getUser(ctx.subject);
      const rec = user as unknown as Record<string, unknown>;
      const methods = user.mfa?.methods ?? [];
      const locked: MfaTransport[] = [];
      const lockIfHandle = (field: string | undefined, name: string, transport: MfaTransport) => {
        if (!field) return;
        const hv = rec[field];
        const handle = typeof hv === "string" ? hv.trim().toLowerCase() : "";
        const m = methods.find((x) => x.name === name && x.confirmed);
        const mv = typeof m?.value === "string" ? m.value.trim().toLowerCase() : "";
        if (handle && mv === handle) locked.push(transport);
      };
      lockIfHandle(aooth.emailField, "email", "email");
      lockIfHandle(aooth.phoneField, "sms", "sms");
      return locked;
    }

    // The demo is cookieless — it replays `data.accessToken` from sessionStorage
    // as a Bearer — so an OAuth login must FINISH with the token in `data`
    // rather than have it replaced by a redirect-only envelope. Opt the OAuth
    // flow out of the server-driven `redirect` step; the SPA callback page
    // navigates client-side after stashing the token. A cookie-transport
    // deployment keeps the library default (the redirect carries the session
    // via Set-Cookie, so no `data` token is needed).
    protected override resolveRedirect(ctx: AuthWfCtx): string | undefined {
      if (ctx.oauth) return undefined;
      return super.resolveRedirect(ctx);
    }

    // ── Variant-driven resolveXxx policy overrides ──
    //
    // Precedence (high → low):
    //   1. variant `policy.<group>` (via `x-wf-variant` header).
    //   2. demo per-group default (tweaks on top of base).
    //   3. library default (`super.resolveXxx(ctx)`).
    //
    // The unified ctx means each resolver can fire on multiple flows. We
    // dispatch by `detectFlow(ctx)` to pick the right variant map.

    protected override resolveAlternateCredentials(
      ctx: AuthWfCtx,
    ):
      | NonNullable<AuthWfCtx["alternateCredentials"]>
      | Promise<NonNullable<AuthWfCtx["alternateCredentials"]>> {
      const variant = pickVariant(LOGIN_VARIANTS, readVariantHeader());
      if (variant?.policy?.alternateCredentials) return variant.policy.alternateCredentials;
      // Demo default: forgotPassword + signup ON (dev UI dropdown surfaces them).
      // Offer the fake Google provider on the login form — `AsSsoProviders`
      // renders it from `ctx.public.altActions.ssoProviders`. The `icon` is a
      // `i-simple-icons:*` class (colon form, parsed unambiguously) wired +
      // safelisted in `uno.config.ts` — see the note there.
      const ssoProviders = [
        { id: "google", label: "Google", icon: "i-simple-icons:google" },
        { id: "github", label: "GitHub", icon: "i-simple-icons:github" },
        { id: "apple", label: "Apple", icon: "i-simple-icons:apple" },
      ];
      const base = super.resolveAlternateCredentials(ctx);
      if (base instanceof Promise) {
        return base.then((b) => ({ ...b, forgotPassword: true, signup: true, ssoProviders }));
      }
      return { ...base, forgotPassword: true, signup: true, ssoProviders };
    }

    // Demo enables open self-signup so `auth/signup/flow` is reachable. The
    // library default is `allowSignup: false` (invite-only); a real deployment
    // opts in here (and typically gates it behind a captcha / rate limiter).
    protected override resolveSignupPolicy(_ctx: AuthWfCtx): NonNullable<AuthWfCtx["signup"]> {
      return { allowSignup: true, collectUsername: false };
    }

    protected override resolveDeviceTrust(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["deviceTrust"]> | Promise<NonNullable<AuthWfCtx["deviceTrust"]>> {
      const variant = pickVariant(LOGIN_VARIANTS, readVariantHeader());
      if (variant?.policy?.deviceTrust) return variant.policy.deviceTrust;
      return super.resolveDeviceTrust(ctx);
    }

    // Stamp the CloudFront viewer geo onto every issued credential's
    // metadata, on top of the base IP + User-Agent capture. The geo fields
    // are declaration-merged onto `CredentialMetadata` above AND declared on
    // the `metadata` sub-shape in `models/auth-credential.as` (closed-schema
    // `@db.json` column). Feeds the impossible-travel check below.
    protected override resolveIssueMetadata(ctx: AuthWfCtx): CredentialMetadata | undefined {
      const base = super.resolveIssueMetadata(ctx);
      const geo = readViewerGeo();
      if (!geo) return base;
      return { ...base, ...geo };
    }

    // Impossible-travel risk step-up (WF-LOGIN-041) — demo policy gated on
    // the `geo-risk` variant. Compares the request's viewer geo against the
    // most recent PRIOR session's persisted geo metadata; past the threshold
    // it emits the blessed `sendSecurityAlert` and asks the MFA loop to
    // re-arm. `risk-step-up` runs inside login's MFA loop, BEFORE `issue`
    // mints the current session, so every listed session is a prior login.
    // `listSessions` (NOT `listForUser` — that strips envelope metadata)
    // returns rows newest-first by lastSeenAt/createdAt.
    protected override async resolveRiskStepUp(
      ctx: AuthWfCtx,
    ): Promise<{ require: boolean; reason?: string }> {
      const geoPolicy = pickVariant(LOGIN_VARIANTS, readVariantHeader())?.policy?.geoRisk;
      if (!geoPolicy?.enabled || !ctx.subject) return super.resolveRiskStepUp(ctx);
      const here = readViewerGeo();
      if (here?.geoLat === undefined || here.geoLon === undefined) return { require: false };
      const sessions = (await this.auth.listSessions(ctx.subject)) as SessionInfo[];
      const prior = sessions.find(
        (s) => s.metadata?.geoLat !== undefined && s.metadata.geoLon !== undefined,
      )?.metadata;
      if (prior?.geoLat === undefined || prior.geoLon === undefined) return { require: false };
      const distanceKm = haversineKm(
        { lat: prior.geoLat, lon: prior.geoLon },
        { lat: here.geoLat, lon: here.geoLon },
      );
      if (distanceKm <= (geoPolicy.thresholdKm ?? 500)) return { require: false };
      await this.sendSecurityAlert(ctx, "impossible-travel", {
        distanceKm: Math.round(distanceKm),
        ...(prior.geoCity && { fromCity: prior.geoCity }),
        ...(here.geoCity && { toCity: here.geoCity }),
      });
      return { require: true, reason: "impossible-travel" };
    }

    protected override resolvePasskeyOffer(_ctx: AuthWfCtx): boolean {
      return pickVariant(LOGIN_VARIANTS, readVariantHeader())?.policy?.passkeyOffer ?? false;
    }

    protected override resolveEnrollment(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["enrollment"]> | Promise<NonNullable<AuthWfCtx["enrollment"]>> {
      const variant = pickVariant(LOGIN_VARIANTS, readVariantHeader());
      if (variant?.policy?.enrollment) return variant.policy.enrollment;
      return super.resolveEnrollment(ctx);
    }

    protected override resolveFinalize(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["finalize"]> | Promise<NonNullable<AuthWfCtx["finalize"]>> {
      const variant = pickVariant(LOGIN_VARIANTS, readVariantHeader());
      if (variant?.policy?.finalize) return variant.policy.finalize;
      return super.resolveFinalize(ctx);
    }

    protected override resolveGuards(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["guards"]> | Promise<NonNullable<AuthWfCtx["guards"]>> {
      const variant = pickVariant(LOGIN_VARIANTS, readVariantHeader());
      if (variant?.policy?.guards) return variant.policy.guards;
      // Demo default: passwordInitial ON (seed users land on the
      // create-password-form on first login).
      const base = super.resolveGuards(ctx);
      if (base instanceof Promise) return base.then((b) => ({ ...b, passwordInitial: true }));
      return { ...base, passwordInitial: true };
    }

    protected override resolveSessionPolicy(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["sessionPolicy"]> | Promise<NonNullable<AuthWfCtx["sessionPolicy"]>> {
      const variant = pickVariant(LOGIN_VARIANTS, readVariantHeader());
      if (variant?.policy?.sessionPolicy) return variant.policy.sessionPolicy;
      return super.resolveSessionPolicy(ctx);
    }

    // Flow-aware (like resolveMfaPolicy): the lock is SET during login but
    // LIFTED during recovery, so each flow reads the mode from its own variant
    // map. Same variant key in both LOGIN_VARIANTS + RECOVERY_VARIANTS drives
    // one end-to-end mode across the lock→reset→unlock journey.
    protected override resolveLockout(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["lockout"]> | Promise<NonNullable<AuthWfCtx["lockout"]>> {
      const variantMap = detectFlow(ctx) === "recovery" ? RECOVERY_VARIANTS : LOGIN_VARIANTS;
      const fromVariant = pickVariant(variantMap, readVariantHeader())?.policy?.lockout;
      return fromVariant ?? super.resolveLockout(ctx);
    }

    protected override resolveMfaPolicy(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["mfaPolicy"]> | Promise<NonNullable<AuthWfCtx["mfaPolicy"]>> {
      const flow = detectFlow(ctx);
      const isInvite = flow === "invite-admin" || flow === "invite-accept";
      const variantMap = isInvite
        ? INVITE_VARIANTS
        : flow === "recovery"
          ? RECOVERY_VARIANTS
          : LOGIN_VARIANTS;
      const fromVariant = pickVariant(variantMap, readVariantHeader())?.policy?.mfaPolicy;
      return fromVariant ?? super.resolveMfaPolicy(ctx);
    }

    protected override resolveAdminForm(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["adminForm"]> | Promise<NonNullable<AuthWfCtx["adminForm"]>> {
      const variant = pickVariant(INVITE_VARIANTS, readVariantHeader());
      if (variant?.policy?.adminForm) return variant.policy.adminForm;
      return super.resolveAdminForm(ctx);
    }

    protected override resolveAccept(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["accept"]> | Promise<NonNullable<AuthWfCtx["accept"]>> {
      const variant = pickVariant(INVITE_VARIANTS, readVariantHeader());
      if (variant?.policy?.accept) return variant.policy.accept;
      // Demo default: existing tests assert the auto-login response payload —
      // pre-dating the BIG 3.3 confirmation pause. Off here so the demo
      // matches today's behaviour; production should keep the default ON.
      const base = super.resolveAccept(ctx);
      if (base instanceof Promise) return base.then((r) => ({ ...r, showConfirmation: false }));
      return { ...base, showConfirmation: false };
    }

    protected override resolvePostReset(
      ctx: AuthWfCtx,
    ): NonNullable<AuthWfCtx["postReset"]> | Promise<NonNullable<AuthWfCtx["postReset"]>> {
      const variant = pickVariant(RECOVERY_VARIANTS, readVariantHeader());
      if (variant?.policy?.postReset) return variant.policy.postReset;
      return super.resolvePostReset(ctx);
    }

    protected override resolveRecoveryAltActions(
      ctx: AuthWfCtx,
    ):
      | NonNullable<AuthWfCtx["recoveryAltActions"]>
      | Promise<NonNullable<AuthWfCtx["recoveryAltActions"]>> {
      const variant = pickVariant(RECOVERY_VARIANTS, readVariantHeader());
      if (variant?.policy?.recoveryAltActions) return variant.policy.recoveryAltActions;
      return super.resolveRecoveryAltActions(ctx);
    }

    // The credential store is JWT-based (stateless) so the demo can't query
    // "how many sessions for user X" from `authCredential`. The seed counts
    // its own `issue()` calls into a globalThis map; reading it here wires
    // `ctx.session.activeSessions` for the `concurrency-limit` step.
    protected override async loadActiveSessionsCount(username: string): Promise<number> {
      return sharedActiveSessionsBuffer.get(username) ?? 0;
    }

    // The ONE provisioning hook for every new-account path — password-signup,
    // invite-accept, AND first-time federated login all run it (federated via
    // `sso-callback`'s post-create pass). Seeds the consumer-required `tenantId`
    // plus a baseline role set, so a brand-new account (however created) lands
    // usable instead of bare. Ignores its input — the demo's defaults are
    // request-independent (and a federated profile may carry no email).
    protected override async prepareUser(): Promise<Record<string, unknown>> {
      return { tenantId: "_global", roles: ["member", "viewer"] };
    }

    protected override async getAvailableRoles(): Promise<string[]> {
      // Includes "member" because existing vitest specs submit it; the
      // returned set is the workflow's whitelist, so anything tests pass
      // through has to appear here.
      return ["admin", "editor", "viewer", "member"];
    }

    // WF-INVITE-018: when the test-only flag is flipped (via
    // POST /__test/allow-duplicate-invites), bypass the workflow-level
    // duplicate handling (incl. the base's 'reuse' verdict for pending rows)
    // so the create-user step's store-level 409 catch becomes reachable.
    // Default behaviour (delegates to base) otherwise.
    protected override duplicateInviteCheck(input: {
      email: string;
      existingUser: UserCredentials | null;
    }): Promise<"allow" | "reject" | "reuse" | "resend"> | "allow" | "reject" | "reuse" | "resend" {
      if (g.__aoothE2eAllowDuplicateInvites) return "allow";
      return super.duplicateInviteCheck(input);
    }

    // Variant-driven mfa-ctx setter override. Base step (called via super)
    // writes `ctx.mfaPolicy` from `resolveMfaPolicy` and pre-picks
    // `ctx.mfa.current` / `ctx.mfaEnroll.method`. Demo default forces
    // `mode: 'disabled'` so seeded users skip MFA unless a variant opts in.
    @Step("prepare-mfa")
    @Public()
    override prepareMfa(@WorkflowParam("context") ctx: AuthWfCtx): undefined | Promise<undefined> {
      const baseResult = super.prepareMfa(ctx);
      const apply = (): undefined => {
        const flow = detectFlow(ctx);
        const variantMap =
          flow === "invite-admin" || flow === "invite-accept"
            ? INVITE_VARIANTS
            : flow === "login"
              ? LOGIN_VARIANTS
              : undefined;
        const v = variantMap ? pickVariant(variantMap, readVariantHeader())?.mfaCtx : undefined;
        // `super.prepareMfa` always assigned `ctx.mfaPolicy` from `resolveMfaPolicy`.
        const mfaPolicy = ctx.mfaPolicy!;
        if (!v) {
          mfaPolicy.mode = "disabled";
          return undefined;
        }
        if (v.mfaMode !== undefined) mfaPolicy.mode = v.mfaMode;
        if (v.availableMfaTransports !== undefined) {
          mfaPolicy.availableTransports = [...v.availableMfaTransports];
        }
        const mfa = (ctx.mfa ??= {});
        const m = v as LoginMfaCtxOverrides & InviteMfaCtxOverrides;
        if (m.currentMfa !== undefined) mfa.current = m.currentMfa;
        if (m.enrollMethod !== undefined) (ctx.mfaEnroll ??= {}).method = m.enrollMethod;
        return undefined;
      };
      return baseResult instanceof Promise ? baseResult.then(apply) : apply();
    }
  }

  // Authorization server (AUTH-SERVER.md) — Tier 1 CLI loopback grant AND Tier 2
  // first-party OIDC ("Sign in with the demo"). The two short-lived stores are
  // backed by atscript-db (the durable, multi-pod-safe adapters) on the same
  // SQLite DB as the rest of the demo, wired under the standard DI tokens —
  // exercising the durable path end-to-end (the auth-code consume is a real
  // atomic check-and-delete against SQLite).
  const pendingAuthStore = new PendingAuthorizationStoreAtscriptDb({
    table: appDb.tables.pendingAuthorizations,
  });
  const authCodeStore = new AuthCodeStoreAtscriptDb({
    table: appDb.tables.authCodes,
  });

  // Tier 2: a fresh RSA keypair signs `id_token`s; its public half is published
  // at `GET /auth/jwks` and described by `GET /auth/.well-known/openid-configuration`.
  // The `issuer` is `{origin}/auth` — the exact value a relying `OidcProvider`
  // is configured with, so `id_token.iss` / `doc.issuer` match byte-for-byte.
  const oidcIssuer = `http://localhost:${port}/auth`;
  const { publicKey: oidcPublicKey, privateKey: oidcPrivateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const idTokenSigner = new IdTokenSigner({
    issuer: oidcIssuer,
    kid: "demo-1",
    alg: "RS256",
    publicKey: oidcPublicKey,
    privateKey: oidcPrivateKey,
  });

  // Profile claims for the `id_token`, read from the REAL user record and gated
  // by the granted scope (`email`/`email_verified` under `email`, `name` under
  // `profile`). The registered claims (`iss`/`aud`/`sub`/`iat`/`exp`/`nonce`) are
  // owned by the controller; this only supplies the consumer-shaped profile.
  class DemoOidcClaimsResolver extends OidcClaimsResolver {
    async resolveClaims(
      userId: string,
      scope: string | undefined,
    ): Promise<Record<string, unknown>> {
      const user = await aooth.userService.getUser(userId);
      const claims: Record<string, unknown> = {};
      if (scopeGrants(scope, "email") && user.email !== undefined) {
        claims.email = user.email;
        claims.email_verified = true; // first-party: the account email is verified
      }
      if (scopeGrants(scope, "profile") && user.displayName !== undefined) {
        claims.name = user.displayName;
      }
      return claims;
    }
  }
  const oidcClaimsResolver = new DemoOidcClaimsResolver();

  // The Tier-1 loopback policy (any localhost redirect → full-authority CLI
  // session), a Tier-2 registry of ONE first-party OIDC client, and the dynamic
  // (RFC 7591) connector policy run side by side via CompositeClientPolicy —
  // no `client_id` → loopback; a `client_id` → the static registry when it
  // KNOWS the id, else the dynamic store. `demo-oidc` is a PUBLIC client
  // (PKCE-bound, no secret), sign-in only (`id_token`, no access token),
  // redirecting to the test-harness landing.
  // RFC 7591 dynamic registrations (MCP connector clients) — durable store on
  // the same SQLite DB, a registration op with small demo knobs (cap + a short
  // never-used GC TTL so the abuse posture is exercised end-to-end), and the
  // DynamicClientPolicy minting 30-day `mcp-session` tokens bounded by the
  // server-side scope allow-list, PAIRED with a 60-day rotating refresh token
  // (the OAuth 2.1 refresh_token grant — a connector silently refreshes at
  // access expiry instead of re-running browser consent).
  const dynamicClientStore = new DynamicClientStoreAtscriptDb({
    table: appDb.tables.dynamicClients,
  });
  const dynamicClientRegistration = new DynamicClientRegistration({
    store: dynamicClientStore,
    maxClients: 100,
    unusedClientTtlMs: 60 * 60_000, // 1 h — never-used spam registrations get GC'd
  });
  const MCP_SCOPES = ["read", "write"];
  const mcpTokenPolicy = {
    kind: "mcp-session",
    ttl: 30 * 24 * 60 * 60_000,
    refresh: { ttl: 60 * 24 * 60 * 60_000 },
  };
  if (isTestMode) serveTestClientDocument(port);
  const clientRedirectPolicy = new CompositeClientPolicy({
    loopback: new LoopbackClientPolicy(),
    registered: new RegisteredClientPolicy({
      clients: [
        {
          clientId: "demo-oidc",
          redirectUris: [`http://localhost:${port}/__test/oidc-callback`],
          scopes: ["openid", "email", "profile"],
        },
      ],
    }),
    // Connectors that do not register: a document about them is their client_id.
    document: new DocumentClientPolicy({
      hosts: isTestMode ? [TEST_CLIENT_HOST] : [],
      tokenPolicy: mcpTokenPolicy,
      allowedScopes: MCP_SCOPES,
    }),
    dynamic: new DynamicClientPolicy({
      store: dynamicClientStore,
      tokenPolicy: mcpTokenPolicy,
      allowedScopes: MCP_SCOPES,
    }),
  });

  // Canonical REST + guard wiring + per-workflow providers registered via DI.
  const authProviders: Parameters<typeof createProvideRegistry> = [
    [AuthCredential, () => aooth.authCredential],
    [UserService, () => aooth.userService],
    [ConsentStore, () => consentStore],
    // `EmailSender` is still consumed by `createAuthEmailOutlet` (the
    // trigger-side mailer for magic-link outlets). The unified auth workflow
    // itself no longer consumes DI for senders/audit/trust/rate-limit —
    // those use `protected` method overrides on `DemoAuthWorkflow`.
    ["EmailSender", () => emailSender],
    // Federated login. The two concrete services bind by class reference; the
    // ABSTRACT `FederatedIdentityStore` binds under an explicit string token
    // (see oauth-tokens.ts — an abstract class can't be a class-reference DI token).
    [OAuthProviderRegistry, () => oauthRegistry],
    [FederatedLoginService, () => federatedLogin],
    [FEDERATED_IDENTITY_STORE_TOKEN, () => federatedStore],
    // Authorization server (CLI loopback grant). All three are abstract /
    // interface deps, so they bind under explicit string tokens.
    [CLIENT_REDIRECT_POLICY_TOKEN, () => clientRedirectPolicy],
    [PENDING_AUTHORIZATION_STORE_TOKEN, () => pendingAuthStore],
    [AUTH_CODE_STORE_TOKEN, () => authCodeStore],
    [DYNAMIC_CLIENT_STORE_TOKEN, () => dynamicClientStore],
  ];
  app.setProvideRegistry(createProvideRegistry(...authProviders));
  // Rate limiting (RL.spec.md): the memory store keeps the demo dependency-free
  // (a real deployment passes `RateLimitStoreRedis` from `@aooth/auth/redis`).
  // The store reference is held so `reseed()` can wipe counters between e2e
  // tests. No app-wide defaults: only the `/rl-demo/*` routes and the routes
  // aooth limits itself (`/auth/refresh`, `/auth/invite/post-redemption`)
  // declare rules.
  const rateLimitStore = new RateLimitStoreMemory();
  const rateLimiter = new RateLimiter({ store: rateLimitStore });
  app.applyGlobalInterceptors(
    // The SPA replays `data.accessToken` as a Bearer (see `ui/demoToken.ts`), so
    // the demo opts back into body tokens — a cookie app hides them by default.
    authGuardInterceptor({ cookie: { secure: false }, exposeTokensInBody: true }),
    ...rateLimitInterceptors({ limiter: rateLimiter }),
  );

  // AUTH-MOOST-5: `DemoWfTriggerProvider` is the consumer subclass of
  // `WfTriggerProvider` that wires this app's DB-backed wf state store and
  // adds the magic-link email outlet. Bound to `WfTriggerProvider` via the
  // replace registry so `AuthController.triggerWf()` (and the subclass
  // `DemoAuthController.triggerWf()`) picks it up automatically.
  const demoEmailOutletDeps = {
    emailSender,
    buildMagicLinkUrl: aooth.buildMagicLinkUrl,
    magicLinkTtlMs: (kind: import("@aooth/auth").AuthEmailKind) =>
      kind === "invite.magicLink" ? env.INVITE_TTL_MS : env.RECOVERY_TTL_MS,
  };
  @Injectable()
  class DemoWfTriggerProvider extends WfTriggerProvider {
    constructor(wf: MoostWf, auth: AuthCredential) {
      super(wf, auth);
      this.outlets = [...this.outlets, createAuthEmailOutlet(demoEmailOutletDeps)];
    }
    // The credential store is now atscript-db (stateful, no `deriveSubkey`), so
    // the base `wfStateSecret()` (which HKDF-derives from the auth secret) would
    // throw. Supply the encapsulated-start key explicitly — `deriveWfStateSecret`
    // turns the app secret into the exact 32 bytes the strategy needs.
    protected override wfStateSecret(): Buffer {
      return deriveWfStateSecret(env.JWT_SECRET);
    }
    // Durable strategy a workflow swaps to after first validated input — the
    // app's DB-backed AsWfStore. Handles are stored hashed, so a read of the
    // table yields no redeemable invite link or paused run.
    protected override storeStrategy(): WfStateStrategy {
      return new HandleStateStrategy({ store: wfStateStore, hashHandles: true });
    }
    // Magic links (recovery + sign-in) live in the same durable table; aooth
    // stores their handles hashed and consumes each on first use.
    protected override magicLinkStore(): WfStateStore {
      return wfStateStore;
    }
  }

  // Extend the bundled `AuthController.triggerWf()` allow-list with the
  // demo-only `project.handover` workflow — the spec's recommended consumer
  // subclass pattern for adding app-specific workflows to the single trigger.
  // `@Inherit()` carries the parent's `@Get('status')` / `@Post('logout')` /
  // `@Post('refresh')` metadata; without it moost re-scans method decorators
  // only on the subclass and the unoverridden endpoints disappear.
  @Inherit()
  @Controller("auth")
  class DemoAuthController extends AuthController {
    constructor(auth: AuthCredential, users: UserService) {
      super(auth, users);
    }
    @Post("trigger")
    @Public()
    @WfTrigger({
      allow: [...DEFAULT_AUTH_WORKFLOWS, "project.handover"],
    })
    override triggerWf(): void {
      // see AuthController.triggerWf — body intentionally empty.
    }
  }

  // Authorization server: the `/auth/authorize` grant bounces to the SPA login
  // page. `AuthorizeController.loginPath()` already defaults to `/login` — the
  // demo's actual login route. No-variant login is a clean username + password
  // round trip for a non-MFA seeded user (the demo ConsentStore returns no
  // pending consents without an `x-wf-variant` header) AND it offers the
  // "Continue with <provider>" SSO button, so the CLI grant exercises both the
  // password path and the mid-login SSO detour (the `ctx.authz` handle carry).
  //
  // The Tier-2 OIDC `id_token` signer + claims resolver are supplied by
  // OVERRIDING the controller's `getIdTokenSigner()` / `getOidcClaimsResolver()`
  // getters (NOT DI tokens — an optional `@Inject`/`@Optional` dependency panics
  // in moost's `resolveMoost` route-table pass; see the controller). moost@0.6.x
  // does NOT inherit `@Inject` / `design:paramtypes` across `extends`, so the
  // ctor is re-declared with the same three tokens and forwards to `super()`.
  @Inherit()
  @Controller("auth")
  class DemoAuthorizeController extends AuthorizeController {
    constructor(
      auth: AuthCredential,
      @Inject(CLIENT_REDIRECT_POLICY_TOKEN) policy: ClientRedirectPolicy,
      @Inject(PENDING_AUTHORIZATION_STORE_TOKEN) pending: PendingAuthorizationStore,
      @Inject(AUTH_CODE_STORE_TOKEN) codes: AuthCodeStore,
      users: UserService,
    ) {
      super(auth, policy, pending, codes, users);
    }
    protected override getIdTokenSigner(): IdTokenSigner {
      return idTokenSigner;
    }
    protected override getOidcClaimsResolver(): OidcClaimsResolver {
      return oidcClaimsResolver;
    }
    // DCR for MCP connector clients (OAUTH.md): enables `POST /auth/register`
    // and advertises `registration_endpoint` in BOTH discovery documents.
    // The issuer comes from the signer (combined Tier-2 + DCR deployment) —
    // a signer-less deployment would override `getIssuer()` instead.
    protected override getDynamicClientRegistration(): DynamicClientRegistration {
      return dynamicClientRegistration;
    }
    protected override scopesSupported(): string[] {
      return MCP_SCOPES;
    }
  }

  app.setReplaceRegistry(createReplaceRegistry([WfTriggerProvider, DemoWfTriggerProvider]));

  // Acceptance proof for RL.spec.md — one public IP-keyed route (the primary
  // use case) and one guarded user-keyed route. Exercised by
  // `test-e2e/rate-limit.spec.ts`. Registered ONLY in test mode (below, next
  // to the `__test` controller) — a dev poking /rl-demo/ping 4× would
  // otherwise lock themselves out for a minute.
  @Controller("rl-demo")
  class RateLimitDemoController {
    @Public()
    @RateLimit("3/1m | Demo limit hit, wait {{delta}}")
    @Get("ping")
    ping(): { ok: boolean } {
      return { ok: true };
    }

    @RateLimit("2/1m", { key: "user" })
    @ArbacResource("rl-demo")
    @ArbacAction("quota")
    @Get("quota")
    quota(@UserId() userId: string): { userId: string } {
      return { userId };
    }

    // Named-subject keying beyond 'user': one budget per LOGIN — 'session'
    // derives from the auth context when the subjects map is empty (the
    // same map a custom IAM would write via `setRateLimitSubject`).
    @RateLimit("1/1m", { key: "session" })
    @ArbacResource("rl-demo")
    @ArbacAction("quota")
    @Get("per-session")
    perSession(@UserId() userId: string): { userId: string } {
      return { userId };
    }
  }

  // Mount the bundled sessions endpoints (`GET/DELETE /auth/sessions`). The
  // default `SessionEnricherProvider` (identity) is auto-resolved by DI; the
  // SPA's portal parses the raw `metadata.userAgent` client-side, so no
  // server-side enricher is wired here.
  app.registerControllers(
    DemoAuthController,
    DemoAuthWorkflow,
    SessionsController,
    OAuthController,
    DemoAuthorizeController,
    // ROOT-mounted well-knowns + the /mcp-shaped protected resource — the
    // acceptance proof for the exported builders (R1 path-insertion form, R3
    // PRM + WWW-Authenticate challenge). A prefix-mounted AuthorizeController
    // cannot register these itself.
    makeMcpDemoController({
      issuer: oidcIssuer,
      resource: `http://localhost:${port}/mcp`,
      scopes: MCP_SCOPES,
      clientIdMetadataDocuments: clientRedirectPolicy.clientIdMetadataDocuments,
      auth: aooth.authCredential,
    }),
  );

  // `@Injectable()` (SINGLETON) — moost@0.6.x does NOT inherit injectable
  // metadata across `extends`, so each consumer subclass must re-apply it.
  // Per-event memoization happens via a wooks-slot cache inside
  // `AtscriptArbacUserProvider`.
  @Injectable()
  class DemoArbacUserProvider extends AtscriptArbacUserProvider<DemoUser> {
    constructor() {
      // The session subject is now the stable surrogate `id`, so the provider
      // can query the REAL users table directly — its default
      // `findOne({ filter: { id } })` resolves the row by primary key.
      // `extraSelect` adds `username` to that single fetch (read below).
      super(DemoUser, appDb.tables.users, { extraSelect: ["username"] });
      // Boot-time: every @arbac.attenuate.attr target on the credential model
      // must name a real @arbac.attribute on the user model — fail loud on a typo.
      validateAttenuationTargets(DemoAuthCredential, ["tenantId", "departmentId"]);
    }
    override getUserId(): string {
      return useAuth().getUserId();
    }
    // The session subject (`userId` in scope fns) is the surrogate `id`, but
    // the ownership columns (creatorUsername, assigneeUsername, authorUsername,
    // ownerUsername) hold usernames — so owner-scoped roles read
    // `attrs.username`. `username` is inherited from the credentials base
    // model, which is why it can't carry `@arbac.attribute` itself.
    protected override extractAttrs(record: DemoUser): object {
      return { ...super.extractAttrs(record), username: record.username };
    }
    // Source the credential's restrict-only ARBAC attenuation from its TYPED
    // @arbac.attenuate.* root fields (surfaced flat on the auth context).
    // arbac-moost stays auth-agnostic, so the consumer wires the auth read here;
    // `extractAttenuation` walks the model's annotations and the engine does the
    // safe intersection. A normal token (no attenuate fields set) → undefined →
    // full user authority.
    override getAttenuation(): AoothArbacClaims | undefined {
      return extractAttenuation(DemoAuthCredential, useAuth().getAuthContext());
    }
  }
  app.setReplaceRegistry(createReplaceRegistry([ArbacUserProviderToken, DemoArbacUserProvider]));

  app.applyGlobalInterceptors(arbacAuthorizeInterceptor);

  app.registerControllers(...buildAppControllers(appDb));

  // `reseed()` truncates every app DB table and re-runs `seedAll`. Defined
  // up here so both `main.ts` (dev-entry seed) and the `__test/reset`
  // endpoint go through ONE implementation — there is no other way to drop
  // back to a known-good fixture set.
  const reseed = async (): Promise<number> => {
    // Same lifecycle for active-session counts (used by `loadActiveSessionsCount`
    // override below to drive the `concurrency-limit` step).
    sharedActiveSessionsBuffer.clear();
    // Captured audit events — cleared so the next test starts clean.
    sharedAuditEventsBuffer.length = 0;
    // Captured consent events — cleared so a prior login's events don't bleed
    // into the next test's assertions.
    sharedConsentLogBuffer.clear();
    // Captured OTP-channel disclosure records — same lifecycle as
    // `sharedConsentLogBuffer`.
    sharedOtpConsentLogBuffer.clear();
    // Captured lifecycle-hook firings — cleared so each test asserts only its
    // own flow's events.
    sharedLifecycleBuffer.length = 0;
    // WF-INVITE-018 toggle — reset between tests so a flipped flag in one
    // spec doesn't leak into the next.
    g.__aoothE2eAllowDuplicateInvites = false;
    // Rate-limit counters — wiped so one spec's 429s don't bleed into the next.
    rateLimitStore.clear();
    // Lockout shadow counters + magic-link send cooldowns.
    demoCounterStore.clear();
    // Order matters for FKs: drop dependent rows first. The model-typed
    // `AtscriptDbTable<T>` overloads produce a TS2590 union when combined in
    // one array — widen the whole array once to a plain `deleteMany` shape
    // (the runtime is identical; `{}` matches every row in atscript-db).
    type AnyDeletable = { deleteMany: (filter: Record<string, unknown>) => Promise<unknown> };
    const t = appDb.tables;
    const dropOrder = [
      t.documents,
      t.comments,
      t.tasks,
      t.projects,
      t.audit,
      t.wfStates,
      t.federatedIdentities,
      t.credentials,
      t.authCodes,
      t.pendingAuthorizations,
      t.dynamicClients,
      t.users,
      t.departments,
      t.tenants,
    ] as unknown as AnyDeletable[];
    for (const tbl of dropOrder) {
      await tbl.deleteMany({});
    }
    const fixtures = await seedAll({
      app,
      appDb,
      baseUrl: "",
      emailSender,
      aooth,
      reseed: async () => 0,
      close: async () => {},
    });
    return Object.keys(fixtures.users).length;
  };

  // Test-only mailbox/reset endpoints. The `__test` controller is mounted ONLY
  // when DEMO_MODE='test' — never in dev, never in CI prod boots.
  if (isTestMode) {
    const TestMailboxController = createTestMailboxController({
      emails: sharedEmailsBuffer,
      sms: sharedSmsBuffer,
      reseed,
      userService: aooth.userService,
      authCredential: aooth.authCredential,
      auditEvents: sharedAuditEventsBuffer,
      consentLog: sharedConsentLogBuffer,
      otpConsentLog: sharedOtpConsentLogBuffer,
      lifecycle: sharedLifecycleBuffer,
      wfStates: appDb.tables.wfStates,
      wfStoreClock,
    });
    app.registerControllers(TestMailboxController, RateLimitDemoController);
    // The fake OAuth provider's authorize endpoint — only meaningful in test
    // mode (it's the bounce target baked into `fakeGoogle`'s authorize URL).
    app.registerControllers(createFakeIdpController([fakeGoogle, fakeGithub, fakeApple]));
  }

  await app.init();
  await moostHttp.listen(port);

  const arbac = (await getMoostInfact().get(MoostArbac)) as MoostArbac<UserAttrs, ArbacDbScope>;
  for (const role of allRoles) arbac.registerRole(role);

  const baseUrl = `http://localhost:${resolveListeningPort(moostHttp, port)}`;
  const close = async (): Promise<void> => {
    const server = moostHttp.getHttpApp().getServer();
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
    appDb.close();
  };

  return { app, appDb, baseUrl, emailSender, aooth, reseed, close };
}

function buildAppControllers(appDb: AppDb): ReadonlyArray<new (...args: never[]) => unknown> {
  const t = appDb.tables;
  return [
    HealthController,
    // Token-bound (@TableController(Model)) — each resolves its table lazily
    // at init() from the DbSpace registered via provideDbSpace() in buildApp.
    TenantsController,
    UsersController,
    DepartmentsController,
    ProjectsController,
    TasksController,
    // View-bound (@ReadableController over a @db.view), read-only ARBAC controller.
    TaskDictController,
    CommentsController,
    DocumentsController,
    // `@Public()` over the same table — regression surface: an ARBAC DB
    // controller fails closed even when the auth guard is skipped.
    PublicDocumentsController,
    AuditController,
    makeHandoverWorkflow({
      projectsTable: t.projects,
      usersTable: t.users,
      auditTable: t.audit,
    }),
  ];
}

function resolveListeningPort(moostHttp: MoostHttp, fallback: number): number {
  const addr = moostHttp.getHttpApp().getServer()?.address() as AddressInfo | string | null;
  return addr && typeof addr === "object" && "port" in addr ? addr.port : fallback;
}
