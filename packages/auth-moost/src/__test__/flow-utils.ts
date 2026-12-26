import { expect } from "vite-plus/test";

import {
  type Arbac,
  arbacAuthorizeInterceptor,
  ArbacUserProviderToken,
  MoostArbac,
  type TArbacRole,
} from "@aooth/arbac-moost";
import { AuthCredential, CredentialStoreMemory, RateLimitStoreMemory } from "@aooth/auth";
import {
  AuthCodeStoreMemory,
  type ClientRedirectPolicy,
  LoopbackClientPolicy,
  PendingAuthorizationStoreMemory,
} from "@aooth/auth/authz";
import { UserService, UserStoreMemory } from "@aooth/user";
import type { UserServiceConfig, UserStore } from "@aooth/user";
import { MoostHttp } from "@moostjs/event-http";
import {
  HandleStateStrategy,
  MoostWf,
  type WfOutlet,
  type WfStateStore,
  type WfStateStrategy,
  WfStateStoreMemory,
} from "@moostjs/event-wf";
import { createEventContext, useLocale } from "@wooksjs/event-core";
import { createHttpApp, type TWooksHttpOptions, useAcceptLanguage } from "@wooksjs/event-http";
import {
  clearGlobalWooks,
  Controller,
  createProvideRegistry,
  createReplaceRegistry,
  getMoostInfact,
  Inherit,
  Injectable,
  Moost,
  type TConsoleBase,
  translateErrorBody,
} from "moost";
import { Wooks } from "wooks";

import type { AuthOptions } from "../auth.config";
import { AuthController } from "../auth.controller";
import { authGuardInterceptor } from "../auth.guard";
import { rateLimitInterceptors, type RateLimitInterceptorOptions } from "../rate-limit/interceptor";
import { AuthorizeController } from "../authz/authorize.controller";
import {
  AUTH_CODE_STORE_TOKEN,
  CLIENT_REDIRECT_POLICY_TOKEN,
  PENDING_AUTHORIZATION_STORE_TOKEN,
} from "../authz/authz-tokens";
import { ConsentStore } from "../consent.store";
import {
  deriveWfStateSecret,
  WfTriggerProvider,
  type WfTriggerHooks,
} from "../wf-trigger/provider";
import { AuthWorkflow } from "../workflow/auth-workflow";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import type { AuthWorkflowOpts } from "../workflow/auth-workflow.opts";
import {
  type HarnessResponse,
  requestVia,
  setTestArbacUserRoles,
  TestArbacUserProvider,
} from "./test-harness";
import { FAST_SCRYPT } from "./fast-scrypt";

/**
 * In-process full-stack harness: `AuthController` triggers + a real
 * `AuthWorkflow` on `MoostWf`, memory user/credential stores and a durable
 * memory wf-state store. Drives flows through `POST /auth/trigger` exactly as
 * the SPA does (`{ wfid }` to start, `{ wfs, input }` to resume).
 */

export const quietLogger = { info() {}, warn() {}, error() {}, debug() {}, log() {} };

/** Runs `fn` in a bare event context whose locale is `locale`. */
export function inLocale<R>(locale: string | undefined, fn: () => R): R {
  return createEventContext({ logger: quietLogger }, () => {
    useLocale().set(locale);
    return fn();
  });
}

/** The HTTP app options `MoostHttp` installs when it creates the app itself (`en` / `de`). */
export const localizedHttpApp: TWooksHttpOptions = {
  resolveLocale: () => useAcceptLanguage().negotiate(["en", "de"], "en"),
  transformErrorBody: (body, _error, ctx) => translateErrorBody(body, ctx),
};

/** A memory wf-state store that also keeps a copy of every state it persists. */
class RecordingStateStore extends WfStateStoreMemory {
  readonly saved: unknown[] = [];
  /** The `expiresAt` of every persisted state, in step with `saved`. */
  readonly expiries: Array<number | undefined> = [];
  override set(...args: Parameters<WfStateStoreMemory["set"]>): Promise<void> {
    this.saved.push(structuredClone(args[1]));
    this.expiries.push(args[2]);
    return super.set(...args);
  }
}

// Per-boot workflow opts, read by the workflow subclass constructor.
let activeOpts: Partial<AuthWorkflowOpts> = {};

/** One `outletEmail(...)` pause captured by the harness's email outlet. */
export interface CapturedEmail {
  target?: string;
  template?: string;
  context?: Record<string, unknown>;
  /** The resume token a real mailer would embed in the link. */
  token: string;
}

@Injectable()
class FlowTriggerProvider extends WfTriggerProvider {
  static store = new RecordingStateStore();
  static magicLinkStore = new WfStateStoreMemory();
  static emails: CapturedEmail[] = [];
  static hooks: WfTriggerHooks = {};
  constructor(wf: MoostWf, auth: AuthCredential) {
    super(wf, auth);
    const outbox: WfOutlet = {
      name: "email",
      tokenDelivery: "out-of-band",
      deliver: async (request, token) => {
        FlowTriggerProvider.emails.push({
          target: request.target,
          template: request.template,
          context: request.context,
          token,
        });
        return { response: { sent: true } };
      },
    };
    this.outlets = [...this.outlets, outbox];
  }
  protected override wfStateSecret(): Buffer {
    return deriveWfStateSecret("flow-utils-secret");
  }
  /** `encapsulated`: keep the bundled default `store` strategy (client-held state). */
  static storeMode: "durable" | "encapsulated" = "durable";
  /** Back the magic-link strategy with the durable store (one shared table). */
  static sharedStore = false;
  /** `defaultTtl` of the durable `store` strategy (`undefined` = never expires). */
  static storeDefaultTtl: number | undefined = undefined;
  protected override storeStrategy(): WfStateStrategy {
    return FlowTriggerProvider.storeMode === "encapsulated"
      ? super.storeStrategy()
      : new HandleStateStrategy({
          store: FlowTriggerProvider.store,
          defaultTtl: FlowTriggerProvider.storeDefaultTtl,
        });
  }
  /** `true`: runs start in the durable `store` strategy, not in client-held state. */
  static durableStart = false;
  protected override stateRegistry() {
    const registry = super.stateRegistry();
    return FlowTriggerProvider.durableStart ? { ...registry, default: "store" } : registry;
  }
  protected override magicLinkStore(): WfStateStore {
    return FlowTriggerProvider.sharedStore
      ? FlowTriggerProvider.store
      : FlowTriggerProvider.magicLinkStore;
  }
  protected override triggerHooks(): WfTriggerHooks {
    return FlowTriggerProvider.hooks;
  }
}

/**
 * The harness's `AuthWorkflow` subclass, bound to each boot's `workflowOpts`.
 * Tests extend it (with `@Inherit() @Injectable() @Controller()`) to override
 * hooks and pass the subclass as `workflowClass`.
 */
@Inherit()
@Injectable()
@Controller()
export class FlowWorkflow extends AuthWorkflow {
  /** Whether the app has ARBAC: it decides who may invite. Without it, any signed-in user. */
  static arbac = false;
  constructor(users: UserService, auth: AuthCredential, consentStore: ConsentStore) {
    super(activeOpts, users, auth, consentStore);
  }
  protected override async resolveInvitePermission(ctx: AuthWfCtx): Promise<boolean> {
    return FlowWorkflow.arbac ? super.resolveInvitePermission(ctx) : true;
  }
}

/**
 * Invites whose start input is their app context (none → no context).
 * Records what every `duplicateInviteCheck` receives; the verdict is the
 * default one.
 */
@Inherit()
@Injectable()
@Controller()
export class InviteContextWorkflow extends FlowWorkflow {
  static checks: Array<{ app?: unknown; pending?: unknown; invitedBy?: string }> = [];
  protected override resolveInviteContext(_ctx: AuthWfCtx, start?: Record<string, unknown>) {
    return start;
  }
  protected override duplicateInviteCheck(input: {
    app?: unknown;
    pending?: unknown;
    invitedBy?: string;
  }) {
    InviteContextWorkflow.checks.push({
      app: input.app,
      pending: input.pending,
      invitedBy: input.invitedBy,
    });
    return super.duplicateInviteCheck(input as never);
  }
}

export interface PrepareFlowOpts extends AuthOptions {
  workflowOpts?: Partial<AuthWorkflowOpts>;
  workflowClass?: typeof FlowWorkflow;
  userConfig?: UserServiceConfig;
  /** Use this user store instead of a fresh username-only memory store. */
  userStore?: UserStore;
  controllerClass?: typeof AuthController;
  /** Use this credential orchestrator instead of the default memory-store one. */
  credential?: AuthCredential;
  /** Also mount `AuthorizeController` (memory pending/code stores) — with this policy, or `true`: loopback clients. */
  authorizationServer?: true | ClientRedirectPolicy;
  /** Mount this subclass of `AuthorizeController` instead. */
  authorizeController?: typeof AuthorizeController;
  /** App-wide workflow-trigger hooks (`WfTriggerProvider.triggerHooks()`). */
  triggerHooks?: WfTriggerHooks;
  /** Wire ARBAC (the authorize interceptor runs on every event, workflow steps included). */
  arbac?: { roles: TArbacRole<object, object>[]; userRoles: Map<string, string[]> };
  /** Register this ARBAC user provider alone, without the authorize interceptor. */
  arbacUserProvider?: new () => object;
  /** Options of the HTTP app (e.g. `resolveLocale`, `transformErrorBody`). */
  httpApp?: TWooksHttpOptions;
  /** The app's logger, e.g. one that collects the start warnings. */
  logger?: TConsoleBase;
  /** `'encapsulated'`: the bundled default `store` strategy instead of the durable memory one. */
  storeMode?: "durable" | "encapsulated";
  /** Start runs in the durable `store` strategy (a `stateRegistry()` with that default). */
  durableStart?: boolean;
  /** Back the magic-link strategy with the durable store (one shared table). */
  sharedStore?: boolean;
  /** `defaultTtl` (ms) of the durable `store` strategy. Default: none (never expires). */
  storeDefaultTtl?: number;
  /** Install `rateLimitInterceptors(rateLimit)` globally. */
  rateLimit?: RateLimitInterceptorOptions;
  /** Options of the workflow app (e.g. `onNotFound`). */
  wfOptions?: Exclude<ConstructorParameters<typeof MoostWf>[0], { start: unknown }>;
  /** Extra controllers registered BEFORE the auth ones (extra workflows, first match wins). */
  extraControllers?: object[];
  /** Before the app starts: more adapters. */
  setup?: (moost: Moost) => void;
  /** More entries of the provide registry, made with the app's user service. */
  provide?: (users: UserService) => Parameters<typeof createProvideRegistry>;
}

export type FlowResponse = HarnessResponse;

export interface PreparedFlowApp {
  /** For the tests that need a real socket. */
  http: MoostHttp;
  moost: Moost;
  /** Emails the workflow paused on (`outletEmail`), oldest first. */
  emails: CapturedEmail[];
  /** Every workflow state the durable store persisted, oldest first (copies). */
  savedStates: unknown[];
  /** The `expiresAt` of every state the durable store persisted, in step with `savedStates`. */
  savedExpiries: Array<number | undefined>;
  /** The store behind the `magic-link` strategy (recovery and sign-in links). */
  magicLinkStore: WfStateStoreMemory;
  /** The durable store behind the `store` strategy (and the links, with `sharedStore`). */
  durableStore: WfStateStoreMemory;
  users: UserService;
  auth: AuthCredential;
  /** Create an ACTIVE user with a password; returns its id. */
  seedUser: (
    username: string,
    password: string,
    extras?: Record<string, unknown>,
  ) => Promise<string>;
  post: (path: string, json: unknown, headers?: Record<string, string>) => Promise<FlowResponse>;
  get: (path: string, headers?: Record<string, string>) => Promise<FlowResponse>;
  /** Start a workflow on `/auth/trigger` (`{ wfid, input? }`). */
  start: (wfid: string, headers?: Record<string, string>, input?: unknown) => Promise<FlowResponse>;
  /** Resume a workflow on `/auth/trigger` (`{ wfs, input }`). */
  submit: (wfs: string, input?: unknown, headers?: Record<string, string>) => Promise<FlowResponse>;
  /** Start `auth/login/flow` and submit the credentials form. */
  login: (username: string, password: string) => Promise<FlowResponse>;
}

export async function prepareFlowApp(opts: PrepareFlowOpts = {}): Promise<PreparedFlowApp> {
  (getMoostInfact() as unknown as { _cleanup?: () => void })._cleanup?.();
  // MoostWf registers steps on the global Wooks router, where the first
  // registration wins — reset it so each boot runs its own workflow instance.
  clearGlobalWooks();
  FlowTriggerProvider.store = new RecordingStateStore();
  FlowTriggerProvider.magicLinkStore = new WfStateStoreMemory();
  FlowTriggerProvider.emails = [];
  FlowTriggerProvider.hooks = opts.triggerHooks ?? {};
  FlowTriggerProvider.storeMode = opts.storeMode ?? "durable";
  FlowTriggerProvider.durableStart = opts.durableStart ?? false;
  FlowTriggerProvider.sharedStore = opts.sharedStore ?? false;
  FlowTriggerProvider.storeDefaultTtl = opts.storeDefaultTtl;
  // A fresh counter store per boot (code cooldowns and budgets, shadow
  // lockouts) unless the test passes one — the default is process-wide.
  activeOpts = { lockoutShadowStore: new RateLimitStoreMemory(), ...opts.workflowOpts };
  const {
    workflowOpts: _w,
    workflowClass,
    userConfig,
    userStore,
    controllerClass,
    arbac: arbacOpts,
    arbacUserProvider = arbacOpts && TestArbacUserProvider,
    credential,
    authorizationServer,
    authorizeController = AuthorizeController,
    triggerHooks: _h,
    httpApp,
    logger,
    storeMode: _m,
    durableStart: _d,
    sharedStore: _s,
    storeDefaultTtl: _t,
    rateLimit,
    wfOptions,
    extraControllers,
    setup,
    provide,
    ...authOptions
  } = opts;
  FlowWorkflow.arbac = arbacOpts !== undefined;

  const moost = new Moost({ logger });
  const http = moost.adapter(new MoostHttp(createHttpApp(httpApp, new Wooks())));
  moost.adapter(new MoostWf(wfOptions));

  const auth =
    credential ??
    new AuthCredential({
      store: new CredentialStoreMemory(),
      method: "token",
      accessTtl: 60_000,
      refresh: { ttl: 600_000, rotation: "always" },
    });
  const users = new UserService(userStore ?? new UserStoreMemory(), {
    ...userConfig,
    password: { ...FAST_SCRYPT, ...userConfig?.password },
  });
  const consentStore = new ConsentStore();
  const pending = new PendingAuthorizationStoreMemory();
  const codes = new AuthCodeStoreMemory();
  const clientPolicy =
    typeof authorizationServer === "object" ? authorizationServer : new LoopbackClientPolicy();
  moost.setProvideRegistry(
    createProvideRegistry(
      [AuthCredential, () => auth],
      [UserService, () => users],
      [ConsentStore, () => consentStore],
      [CLIENT_REDIRECT_POLICY_TOKEN, () => clientPolicy],
      [PENDING_AUTHORIZATION_STORE_TOKEN, () => pending],
      [AUTH_CODE_STORE_TOKEN, () => codes],
      ...(provide?.(users) ?? []),
    ),
  );
  moost.setReplaceRegistry(
    arbacUserProvider
      ? createReplaceRegistry(
          [WfTriggerProvider, FlowTriggerProvider],
          [ArbacUserProviderToken, arbacUserProvider],
        )
      : createReplaceRegistry([WfTriggerProvider, FlowTriggerProvider]),
  );
  moost.applyGlobalInterceptors(authGuardInterceptor({ enableCookie: false, ...authOptions }));
  if (rateLimit) moost.applyGlobalInterceptors(...rateLimitInterceptors(rateLimit));
  if (arbacOpts) {
    setTestArbacUserRoles(arbacOpts.userRoles);
    moost.applyGlobalInterceptors(arbacAuthorizeInterceptor);
  }
  moost.registerControllers(
    ...(extraControllers ?? []),
    controllerClass ?? AuthController,
    workflowClass ?? FlowWorkflow,
    ...(authorizationServer ? [authorizeController] : []),
  );
  setup?.(moost);
  await moost.init();
  if (arbacOpts) {
    const arbac = (await getMoostInfact().get(MoostArbac)) as Arbac<object, object>;
    for (const role of arbacOpts.roles) arbac.registerRole(role);
  }

  const request = requestVia(http);
  const post = (path: string, json: unknown, headers?: Record<string, string>) =>
    request(path, { method: "POST", json, headers });
  const start = (wfid: string, headers?: Record<string, string>, input?: unknown) =>
    post("/auth/trigger", input === undefined ? { wfid } : { wfid, input }, headers);
  const submit = (wfs: string, input: unknown = {}, headers?: Record<string, string>) =>
    post("/auth/trigger", { wfs, input }, headers);

  return {
    http,
    moost,
    emails: FlowTriggerProvider.emails,
    savedStates: FlowTriggerProvider.store.saved,
    savedExpiries: FlowTriggerProvider.store.expiries,
    magicLinkStore: FlowTriggerProvider.magicLinkStore,
    durableStore: FlowTriggerProvider.store,
    users,
    auth,
    seedUser: async (username, password, extras) => {
      const user = await users.createUser(username, password, extras);
      await users.activateAccount(user.id);
      return user.id;
    },
    post,
    get: (path, headers) => request(path, { method: "GET", headers }),
    start,
    submit,
    login: async (username, password) => {
      const started = await start("auth/login/flow");
      return submit(started.body.wfs, { formData: { username, password } });
    },
  };
}

/**
 * Seed `username` with an initial (must-change) password and sign in: returns
 * the durable (`store.`) token paused at the set-password form.
 */
export async function pauseOnForcedPasswordChange(
  app: PreparedFlowApp,
  username = "alice",
  password = "Password123!",
): Promise<string> {
  const userId = await app.seedUser(username, password);
  await app.users.update(userId, { password: { isInitial: true } } as never);
  const atForm = await app.login(username, password);
  expect(atForm.status).toBe(201);
  expect(atForm.body.inputRequired).toBeDefined();
  expect(atForm.body.wfs).toMatch(/^store\./);
  return atForm.body.wfs as string;
}

/** Valid input for the set-password form (new password `NewPassword456!`). */
/** What the submit button of a form that only asks to go on sends (`ConfirmForm`). */
export const CLICK = { formData: { confirmed: "yes" } };

export const setPasswordInput = {
  formData: { newPassword: "NewPassword456!", confirmPassword: "NewPassword456!", consents: [] },
};

/** Password the invite helpers set when an invitee accepts. */
export const INVITEE_PASSWORD = "Str0ng!Passw0rd";

/** A signed-in issuer (`issuer`, created on first use). */
export async function issuerHeaders(app: PreparedFlowApp): Promise<Record<string, string>> {
  const known = await app.users.findByHandle("issuer");
  const id = known?.id ?? (await app.seedUser("issuer", "Password123!"));
  return { authorization: `Bearer ${(await app.auth.issue(id)).accessToken}` };
}

/**
 * Run the admin phase of `auth/invite/start` for `email` (`start`: the start
 * input's `formData`, the invite's app context); returns the response.
 */
export async function issueInvite(
  app: PreparedFlowApp,
  email: string,
  extra: object = {},
  headers?: Record<string, string>,
  start?: Record<string, unknown>,
): Promise<FlowResponse> {
  headers ??= await issuerHeaders(app);
  const started = await app.start("auth/invite/start", headers, start && { formData: start });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  return app.submit(started.body.wfs, { formData: { email, roles: [], ...extra } }, headers);
}

/** From the set-password pause: set {@link INVITEE_PASSWORD} and skip optional MFA enrolment. */
export async function completeAccept(app: PreparedFlowApp, wfs: string): Promise<FlowResponse> {
  let res = await app.submit(wfs, {
    formData: { newPassword: INVITEE_PASSWORD, confirmPassword: INVITEE_PASSWORD, consents: [] },
  });
  if (res.body.inputRequired?.payload?.id === "EnrollPickMethodForm") {
    res = await app.submit(res.body.wfs, { action: "skip" });
  }
  expect(res.body.inputRequired, JSON.stringify(res.body).slice(0, 300)).toBeUndefined();
  return res;
}
