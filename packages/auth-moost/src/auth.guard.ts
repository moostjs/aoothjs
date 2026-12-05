import { AuthCredential } from "@aooth/auth";
import { current, eventTypeKey } from "@wooksjs/event-core";
import type { EventContext } from "@wooksjs/event-core";
import {
  defineBeforeInterceptor,
  Intercept,
  type TInterceptorDef,
  TInterceptorPriority,
  useControllerContext,
} from "moost";

import { type AuthOptions, resolveAuthOptions } from "./auth.config";
import { authOptionsKey, setAuthContext, setAuthCredential, useAuth } from "./auth.composables";
import type { TAuthMeta } from "./auth.mate";
import { RefreshCookiePathHolder } from "./auth.route";
import { aoothHttpError } from "./http-messages";

/**
 * `GUARD`-priority interceptor factory that authenticates incoming requests.
 *
 * Returns a configured `TInterceptorDef`. Each invocation captures its own
 * resolved options and stashes them onto the HTTP event context's
 * `authOptionsKey` slot so `useAuth()` (and the workflows that depend on it)
 * can read the same transport config.
 *
 * Token extraction precedence: `Authorization: Bearer ...` wins over cookie
 * when both transports are enabled. On `@Public()` routes a missing or
 * invalid token leaves AuthContext as `null` and the handler runs anyway;
 * on protected routes it throws `HttpError(401)`.
 *
 * Never auto-refreshes — refresh is a separate REST endpoint.
 *
 * No-ops on non-HTTP event contexts (workflow steps, CLI, WS messages). The
 * guard reads tokens from HTTP headers/cookies; nothing to read elsewhere.
 * Authorization for workflow steps is the step's own responsibility (e.g.
 * an admin-only invite endpoint protects its outlet HTTP route, not the
 * step handler).
 */
export function authGuardInterceptor(opts?: AuthOptions): TInterceptorDef {
  const resolved = resolveAuthOptions(opts);
  // An explicit refresh-cookie path always wins. Otherwise adopt the path
  // `AuthController`'s `@MoostInit` resolved at boot from its real mounted route
  // ({@link RefreshCookiePathHolder}). Merged once on the first request — a cheap
  // singleton read of an already-populated value, with none of the old
  // per-request route introspection or shared in-flight async state.
  let refreshPathMerged = opts?.refreshCookie?.path !== undefined;

  const mergeRefreshPath = async (cc: ControllerContext): Promise<void> => {
    const holder = await cc.instantiate(RefreshCookiePathHolder);
    if (holder.path) {
      resolved.refreshCookie = { ...resolved.refreshCookie, path: holder.path };
    }
    refreshPathMerged = true;
  };

  // No Promise on a non-HTTP event or on a `@Public()` route without a token —
  // moost keeps a sync interceptor chain sync. Everything else (the first-
  // request merge, the credential validation, the 401s) stays async.
  return defineBeforeInterceptor(() => {
    const ctx = current();
    if (ctx.get(eventTypeKey) !== "http") return undefined;
    // Stash resolved options into the event slot BEFORE doing anything that
    // might call `useAuth()` (including ours below). Child events started via
    // `start({ eventContext: current() })` inherit this slot through the
    // parent-context chain.
    ctx.set(authOptionsKey, resolved);

    const cc = useControllerContext(ctx);

    if (!refreshPathMerged) return mergeRefreshPath(cc).then(() => authenticate(ctx, cc));
    return authenticate(ctx, cc);
  }, TInterceptorPriority.GUARD);
}

type ControllerContext = ReturnType<typeof useControllerContext>;

function authenticate(ctx: EventContext, cc: ControllerContext): Promise<void> | undefined {
  const cMeta = cc.getControllerMeta<TAuthMeta>();
  const mMeta = cc.getMethodMeta<TAuthMeta>();
  const isPublic = mMeta?.authPublic ?? cMeta?.authPublic ?? false;

  // Extract the token BEFORE instantiating AuthCredential — public routes
  // with no token (e.g. health checks) avoid the DI lookup entirely.
  const token = useAuth().extractToken();

  if (!token && isPublic) {
    setAuthContext(ctx, null);
    return undefined;
  }
  return validateToken(ctx, cc, token, isPublic);
}

async function validateToken(
  ctx: EventContext,
  cc: ControllerContext,
  token: string | undefined,
  isPublic: boolean,
): Promise<void> {
  // Thrown inside the async function on purpose: a sync 401 through moost's
  // sync interceptor chain measured no faster.
  if (!token) throw aoothHttpError(401, "AOOTH_AUTH_REQUIRED");
  const credential = await cc.instantiate(AuthCredential);
  // Stash the instance so the `useAuth()` session facade (listSessions /
  // revokeSession / revokeOtherSessions) can reach the configured store.
  setAuthCredential(ctx, credential);
  const authContext = await credential.validate(token);
  if (!authContext) {
    if (isPublic) {
      setAuthContext(ctx, null);
      return;
    }
    throw aoothHttpError(401, "AOOTH_CREDENTIAL_INVALID");
  }

  setAuthContext(ctx, authContext);
}

/**
 * Decorator-factory sugar for attaching `authGuardInterceptor(opts)` to a
 * specific controller or method instead of globally. Equivalent to
 * `@Intercept(authGuardInterceptor(opts))`.
 */
export function AuthGuarded(opts?: AuthOptions): ClassDecorator & MethodDecorator {
  return Intercept(authGuardInterceptor(opts));
}
