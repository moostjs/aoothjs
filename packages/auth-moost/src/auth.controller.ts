import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { type AuthContext, AuthCredential, AuthError, type RefreshResult } from "@aooth/auth";
import { UserAuthError, type UserCredentials, UserService } from "@aooth/user";
import type { WfFinished } from "@atscript/moost-wf";
import { current } from "@wooksjs/event-core";
import { Body, Get, HttpError, Post, Query } from "@moostjs/event-http";
import {
  Controller,
  HandlerPaths,
  InjectMoost,
  InjectMoostLogger,
  Moost,
  MoostInit,
  Optional,
  type TConsoleBase,
  useControllerContext,
} from "moost";

import { clearRefusedCookies, resolveRefreshToken, useAuth } from "./auth.composables";
import { Public } from "./auth.decorator";
import { normalizeCookiePath, RefreshCookiePathHolder } from "./auth.route";
import { RateLimit } from "./rate-limit/decorator";
import { warnUnenforcedRateLimits } from "./rate-limit/start-check";
import { assertAccountActive } from "./account-guard";
import type {
  AuthLoginResponse,
  AuthLogoutBody,
  AuthOkResponse,
  AuthRefreshBody,
} from "./auth.dto";
import { WfTrigger } from "./wf-trigger/decorator";
import type { AoothMessages } from "./workflow/auth-messages";
import {
  AuthWorkflow,
  buildInviteAlreadyAcceptedEnvelope,
  buildInviteLinkUsedEnvelope,
} from "./workflow/auth-workflow";
import type { ResolvedAuthWorkflowOpts } from "./workflow/auth-workflow.opts";
import { aoothHttpError } from "./http-messages";

/** Workflows allowed by the bundled `/auth/trigger` endpoint. Subclasses override `triggerWf()` to extend. */
export const DEFAULT_AUTH_WORKFLOWS = [
  // Federated login is folded into `auth/login/flow`: an inbound OAuth callback
  // (signed `state` present) routes the login schema to `sso-callback`, which
  // gates on a signed state + CSRF cookie + verified ID token, so an attacker
  // can't forge a successful exchange via the trigger.
  "auth/login/flow",
  "auth/invite/start",
  "auth/recovery/flow",
  "auth/signup/flow",
] as const;

/**
 * Workflow id allowed by the GUARDED `/auth/change-password` trigger.
 * Deliberately NOT in `DEFAULT_AUTH_WORKFLOWS` — the authenticated
 * change-password flow must never be reachable from the public `/auth/trigger`.
 */
export const CHANGE_PASSWORD_WORKFLOW = "auth/change-password/flow";

/**
 * Workflow id allowed by the GUARDED `/auth/add-mfa` trigger — the authenticated
 * "add a second factor" flow. Like {@link CHANGE_PASSWORD_WORKFLOW}, deliberately
 * NOT in `DEFAULT_AUTH_WORKFLOWS`: it must never be reachable from the public
 * `/auth/trigger`.
 */
export const ADD_MFA_WORKFLOW = "auth/add-mfa/flow";

function isAuthWorkflowClass(type: unknown): boolean {
  return type === AuthWorkflow || (type as typeof AuthWorkflow).prototype instanceof AuthWorkflow;
}

/** The post-redemption route's single "not found" answer. */
function inviteNotFound(): HttpError {
  return aoothHttpError(404, "INVITE_NOT_FOUND");
}

/**
 * Default rate limits of `POST /auth/refresh` (see `refresh()`), by policy id —
 * re-tune or switch one off with `rateLimitInterceptors({ policies })`.
 */
export const REFRESH_RATE_LIMITS = {
  /** Per client IP — bounds the token lookups any one caller can force. */
  "aooth.refresh": "150/5m",
  /** Per presented refresh token, from any IP — bounds re-presenting one token. */
  "aooth.refresh-token": "10/1m",
} as const;

/**
 * Default rate limit of the bundled workflow-trigger routes — `POST
 * /auth/trigger`, `/auth/change-password` and `/auth/add-mfa` — by policy id;
 * the three share one budget per caller. Re-tune or switch it off with
 * `rateLimitInterceptors({ policies })`.
 */
export const TRIGGER_RATE_LIMITS = {
  /**
   * Per client IP (or the interceptor's `key`) — every step of every bundled
   * flow posts to a trigger route, so it is generous; it bounds password and
   * code guessing from one caller.
   */
  "aooth.trigger": "150/5m",
} as const;

/**
 * Public REST endpoints for credential management. Four endpoints total:
 *
 * - `POST /auth/logout` — best-effort token revocation + cookie clear.
 * - `POST /auth/refresh` — rotate access/refresh tokens.
 * - `GET /auth/status` — return the current `AuthContext`.
 * - `POST /auth/trigger` — single workflow trigger covering the unified
 *   `AuthWorkflow`'s three `@Workflow` schemas (`/login`, `/invite`, `/recover`).
 *
 * The historical `/auth/login` and `/auth/password` endpoints were dropped —
 * both flows go through the workflow trigger now (full MFA / SSO / etc.
 * surface lives in `AuthWorkflow`).
 *
 * Exported so consumers can subclass to add app-specific workflow ids to the
 * allow-list (override `triggerWf()` with a different `@WfTrigger({ allow })`)
 * or to inject custom outlets / state stores by subclassing `WfTriggerProvider`.
 */
@Controller("auth")
@ArbacResource("auth")
export class AuthController {
  constructor(
    protected readonly auth: AuthCredential,
    // `@Optional()` — an app without a `UserService` still wires the
    // endpoints: `refresh` then checks no account, and
    // `invitePostRedemption` returns 500.
    @Optional() protected readonly users?: UserService,
  ) {}

  /** Warn at the start of an app whose `@RateLimit` routes nothing limits. */
  @MoostInit()
  checkRateLimits(
    @InjectMoost() app: Moost,
    @InjectMoostLogger("aooth:auth") logger: TConsoleBase,
  ): void {
    warnUnenforcedRateLimits(app, logger);
  }

  /**
   * Scope the refresh cookie to this controller's REAL mounted route, resolved
   * once at application boot from Moost's post-bind route table. `@HandlerPaths`
   * defaults to the running controller, so a prefixed or subclassed mount (e.g.
   * `api/auth` → `/api/auth/refresh`) is handled with no config; the result
   * feeds {@link RefreshCookiePathHolder}, which `authGuardInterceptor` reads.
   * Leaves the holder unset — so the guard keeps its configured default — on 0
   * matches (no refresh route registered) or >1 (ambiguous; never guess),
   * warning at boot in the ambiguous case rather than on the first request.
   */
  @MoostInit()
  async initRefreshCookiePath(
    @HandlerPaths("refresh", { type: "HTTP" }) paths: string[],
    @InjectMoostLogger("aooth:auth") logger: TConsoleBase,
  ): Promise<void> {
    if (paths.length === 1) {
      // Same singleton the guard reads via `cc.instantiate`. The init hook runs
      // inside a controller context, so this resolves identically.
      const holder = await useControllerContext(current()).instantiate(RefreshCookiePathHolder);
      holder.path = normalizeCookiePath(paths[0]);
    } else if (paths.length > 1) {
      logger.warn(
        `[aooth] AuthController's refresh route resolved to ${paths.length} paths ` +
          `(${paths.join(", ")}); the refresh cookie stays at its default. Set ` +
          `refreshCookie.path explicitly on authGuardInterceptor(opts) to disambiguate.`,
      );
    }
  }

  /** The app's registered `AuthWorkflow` (sub)class. */
  private workflowClass?: typeof AuthWorkflow;

  /** Its options, read right before {@link resolveInvitePostRedemption} is asked. */
  private workflowOpts?: ResolvedAuthWorkflowOpts;

  /** Finds the workflow whose options `resolveInvitePostRedemption` answers with. */
  @MoostInit()
  initWorkflowClass(@InjectMoost() moost: Moost): void {
    this.workflowClass = moost
      .getControllersOverview()
      .map((c) => c.type as unknown)
      .find((c): c is typeof AuthWorkflow => isAuthWorkflowClass(c));
  }

  // `@Public()` bypasses ARBAC — logout is a self-scoped primitive ("kill
  // my own session"). Subclass + `@ArbacAction(...)` to gate it. The auth guard
  // still populates the AuthContext on a valid token, so a null below means no
  // (valid) access token.
  @Post("logout")
  @Public()
  async logout(@Body() body: AuthLogoutBody | undefined): Promise<AuthOkResponse> {
    const auth = useAuth();
    const signedIn = auth.getAuthContext() !== null;
    // The access token may have expired: the refresh token the request carries
    // then ends the session.
    const refreshToken = resolveRefreshToken(auth.options, body);
    if (!signedIn && !refreshToken) {
      throw aoothHttpError(401, "AOOTH_NOT_AUTHENTICATED");
    }
    // End THIS device's whole session — every token in the family (access +
    // refresh + all rotations), keyed by sessionId — on stores that can
    // enumerate. This is what a "log out" button wants now that aooth models a
    // session as a token family: the SPA can't read the httpOnly refresh
    // cookie, and that cookie's narrow path keeps it off `/auth/logout`, so the
    // token-level revokes below cannot reach the refresh credential on their
    // own. `revokeSession` closes that gap (and is a no-op on stateless stores,
    // where the token-level fallback remains the mechanism).
    const sessionId = signedIn ? auth.getSessionId() : undefined;
    if (sessionId) {
      try {
        await this.auth.revokeSession(auth.getUserId(), sessionId);
      } catch {
        /* best-effort — cookies still cleared below */
      }
    }
    // Token-level fallback for stateless stores (where revokeSession no-ops), and
    // the session of an explicit refresh token. Harmless no-ops once the family
    // is already gone.
    const accessToken = auth.extractToken();
    if (accessToken) {
      try {
        await this.auth.revokeSessionOf(accessToken);
      } catch {
        /* swallow — see comment */
      }
    }
    if (refreshToken) {
      try {
        await this.auth.revokeSessionOf(refreshToken);
      } catch {
        /* swallow — see comment */
      }
    }
    // Without a session, a token in the body says nothing about the cookies: a
    // cross-site form must not be able to clear them.
    if (signedIn || typeof body?.refreshToken !== "string") auth.clearCookies();
    return { ok: true };
  }

  /**
   * Rotate the access/refresh pair. Rate limited by two policies, enforced
   * when `rateLimitInterceptors` are installed ({@link REFRESH_RATE_LIMITS}):
   * `aooth.refresh` per client IP (checked before the auth guard, so a flood
   * of junk tokens costs no lookups), and `aooth.refresh-token` per presented
   * refresh token from any IP (a request without one skips it — the handler
   * answers 401).
   *
   * A token minted for an OAuth client is refused (it redeems at `/auth/token`,
   * by that client), and so is one whose account is inactive or gone; both
   * answer like an unknown token.
   *
   * The response's `userId` is the owner of the redeemed refresh token, as
   * `AuthCredential.refresh()` reports it — the minted access token is not
   * read back. If a revocation lands after the rotation, the body still names
   * that user, but the pair it carries is already dead: the revocation removed
   * its rows (or, on a stateless store, its epoch rejects them), so it cannot
   * be used.
   */
  @Post("refresh")
  @Public()
  @RateLimit(REFRESH_RATE_LIMITS["aooth.refresh"], { id: "aooth.refresh" })
  @RateLimit(REFRESH_RATE_LIMITS["aooth.refresh-token"], {
    key: "refresh-token",
    id: "aooth.refresh-token",
  })
  async refresh(@Body() body: AuthRefreshBody | undefined): Promise<AuthLoginResponse> {
    const auth = useAuth();
    const refreshToken = resolveRefreshToken(auth.options, body);
    if (!refreshToken) throw aoothHttpError(401, "MISSING_REFRESH_TOKEN");
    const fromBody = typeof body?.refreshToken === "string";

    let issue: RefreshResult;
    try {
      issue = await this.auth.refresh(refreshToken, {
        guard: async (state) => {
          // A token of an OAuth client redeems at `/auth/token` only, where
          // the client authenticates.
          if (state.metadata?.authzClientId !== undefined) throw new AuthError("INVALID_TOKEN");
          await assertAccountActive(this.users, state.userId);
        },
      });
    } catch (err) {
      if (!(err instanceof AuthError)) throw err;
      // A refused refresh COOKIE clears both auth cookies, so a dead refresh
      // cookie (and its stale access cookie) does not linger in a persistent
      // jar. Only when the cookie itself was refused: a refused body token says
      // nothing about the cookie pair, and a request that carried no refresh
      // cookie (e.g. a cross-site form POST) must not be able to sign anyone out.
      if (!fromBody) clearRefusedCookies(auth.options, refreshToken);
      throw aoothHttpError(401, "INVALID_REFRESH_TOKEN");
    }

    auth.writeCookies(issue);
    // A client that SENT its refresh token in the body already holds token
    // material (a CLI / mobile client on a cookie deployment): hand the
    // rotated pair back the same way, or it would lose its session.
    return auth.buildLoginResponse(
      issue.userId,
      issue,
      fromBody ? { exposeTokens: true } : undefined,
    );
  }

  // `@Public()` bypasses ARBAC — status is a self-scoped primitive ("tell
  // me my own principal"). See `logout` above for the defence-in-depth
  // rationale on the null check.
  @Get("status")
  @Public()
  status(): AuthContext {
    const auth = useAuth().getAuthContext();
    if (!auth) {
      throw aoothHttpError(401, "AOOTH_NOT_AUTHENTICATED");
    }
    return auth;
  }

  /**
   * The bundled workflows' single public entry point (start and resume). Rate
   * limited by `aooth.trigger` ({@link TRIGGER_RATE_LIMITS}, shared with the
   * other trigger routes), enforced when `rateLimitInterceptors` are installed.
   */
  @Post("trigger")
  @Public()
  @RateLimit(TRIGGER_RATE_LIMITS["aooth.trigger"], { id: "aooth.trigger" })
  @WfTrigger({ allow: [...DEFAULT_AUTH_WORKFLOWS] })
  triggerWf(): void {
    // Body intentionally empty — `@WfTrigger`'s after-interceptor writes the
    // response when the handler returns `undefined`. Subclasses that want to
    // short-circuit (e.g. emit a custom error) override this and return a
    // non-undefined value; the interceptor then skips.
  }

  /**
   * GUARDED trigger for the authenticated "change my password" flow. Unlike
   * `triggerWf`, this is NOT `@Public()` — the auth guard rejects an
   * unauthenticated caller with 401 before the flow starts. The method-level
   * `@ArbacResource("auth.change-password")` overrides the class `"auth"`
   * resource so the trigger, the `@Workflow` body, and every flow step all
   * resolve to the same `auth.change-password` resource / `self` action — a
   * customer enables the whole feature with a single
   * `allow("auth.change-password", "*")` grant and forbids it (SSO-only orgs)
   * by omitting that grant. The flow binds `ctx.subject` from the session in
   * `init-change-password`, so it is structurally "change MY password" — there
   * is no target-user parameter. Shares the `aooth.trigger` rate limit.
   */
  @Post("change-password")
  @ArbacResource("auth.change-password")
  @ArbacAction("self")
  @RateLimit(TRIGGER_RATE_LIMITS["aooth.trigger"], { id: "aooth.trigger" })
  @WfTrigger({ allow: [CHANGE_PASSWORD_WORKFLOW] })
  changePassword(): void {
    // Body intentionally empty — see `triggerWf`.
  }

  /**
   * GUARDED trigger for the authenticated "add an MFA method" flow — the
   * profile-maintenance twin of {@link changePassword}. NOT `@Public()`: the
   * auth guard rejects an unauthenticated caller with 401 before the flow
   * starts, and `@ArbacResource("auth.add-mfa")` / `@ArbacAction("self")` gate
   * the trigger, the `@Workflow` body, and the arbac-gated flow steps to one
   * resource/action — a customer enables it with a single
   * `allow("auth.add-mfa", "*")` grant and forbids it by omitting it. The flow
   * binds `ctx.subject` from the session in `init-add-mfa`, so it is
   * structurally "add a factor to MY account" with no target-user parameter.
   * Shares the `aooth.trigger` rate limit.
   */
  @Post("add-mfa")
  @ArbacResource("auth.add-mfa")
  @ArbacAction("self")
  @RateLimit(TRIGGER_RATE_LIMITS["aooth.trigger"], { id: "aooth.trigger" })
  @WfTrigger({ allow: [ADD_MFA_WORKFLOW] })
  addMfa(): void {
    // Body intentionally empty — see `triggerWf`.
  }

  /**
   * Side route mapping a redeemed-invite `uid` to the same idempotent
   * envelope the `inviteIdempotentRedirect` workflow step renders. The SPA
   * falls through to this when an invite magic-link is re-clicked after
   * redemption: the wf state store has already evicted the finished state
   * (returns 410) so the workflow can't re-enter `inviteCheckPendingInvitation`,
   * but the user-id baked into the magic-link URL by `buildMagicLinkUrl(…, {
   * userId })` lets the SPA resolve the "already accepted" condition itself.
   *
   * A still-pending invite whose password was already set through its link
   * (the run continues only in the browser that set it, the emailed link no
   * longer does) gets the "link already used" envelope instead.
   *
   * `@Public()` — invitees aren't signed in at this point. Rate limited
   * (`30/5m` per IP, enforced when `rateLimitInterceptors` are installed); an
   * unknown id and a still-pending, unused invite get the same 404.
   *
   * `loginUrl` and `messages` are those of the registered `AuthWorkflow`'s
   * options; `resolveInvitePostRedemption()` overrides them.
   */
  @Get("invite/post-redemption")
  @Public()
  @RateLimit("30/5m", { id: "aooth.invite-post-redemption" })
  async invitePostRedemption(@Query("uid") uid: string | undefined): Promise<WfFinished> {
    // One answer for "switched off", "unknown id" and "still pending": the
    // route must not tell an anonymous caller which ids exist.
    if (!this.invitePostRedemptionEnabled()) throw inviteNotFound();
    if (!uid) throw aoothHttpError(400, "AOOTH_MISSING_UID");
    if (!this.users) {
      throw new HttpError(500, "UserService not wired — cannot resolve post-redemption state");
    }
    let user: UserCredentials;
    try {
      user = await this.users.getUser(uid);
    } catch (err) {
      if (err instanceof UserAuthError && err.type === "NOT_FOUND") throw inviteNotFound();
      throw err;
    }
    if (this.workflowClass) {
      // A workflow registered as an instance may not be constructible by DI: the defaults then.
      const wf = await useControllerContext(current())
        .instantiate(this.workflowClass)
        .catch(() => undefined);
      // (`opts` is protected; set and read without an await between: the workflow may be event-scoped)
      this.workflowOpts = (wf as { opts?: ResolvedAuthWorkflowOpts } | undefined)?.opts;
    }
    // Wire shape parity with the workflow path: the SPA's `<AsWfFinish>`
    // expects a `WfFinished` (with `finished: true`); the workflow gets that
    // marker from `finishWf()`, the side route adds it directly.
    if (user.account?.pendingInvitation) {
      // Pending with an unused link → the link genuinely failed for some other
      // reason (wf state store eviction, etc.). Return 404 so the SPA keeps
      // showing the actual error rather than masking it with an envelope.
      if (user.password.isInitial) throw inviteNotFound();
      return {
        finished: true,
        ...buildInviteLinkUsedEnvelope(this.resolveInvitePostRedemption()),
      };
    }
    return {
      finished: true,
      ...buildInviteAlreadyAcceptedEnvelope(this.resolveInvitePostRedemption()),
    };
  }

  /**
   * Whether `GET auth/invite/post-redemption` is served. Default `true`.
   * Override to return `false` when the app does not use magic-link invites —
   * the route then answers 404 for every id (a subclass cannot unregister an
   * inherited route).
   */
  protected invitePostRedemptionEnabled(): boolean {
    return true;
  }

  /**
   * What `invitePostRedemption` answers with. Default: `loginUrl` (for both
   * URLs) and `messages` of the registered `AuthWorkflow`'s options. Override
   * it when `AuthWorkflow.resolveAccept()` names other pages.
   */
  protected resolveInvitePostRedemption(): {
    loginUrl: string;
    alreadyAcceptedRedirectUrl: string;
    /** Text overrides, as `AuthWorkflowOpts.messages`. */
    messages?: AoothMessages;
  } {
    const { loginUrl = "/login", messages } = this.workflowOpts ?? {};
    return { loginUrl, alreadyAcceptedRedirectUrl: loginUrl, ...(messages && { messages }) };
  }
}
