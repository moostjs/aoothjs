import { AuthCredential } from "@aooth/auth";
import { current, eventTypeKey, key } from "@wooksjs/event-core";
import type { EventContext } from "@wooksjs/event-core";
import { useRequest } from "@wooksjs/event-http";
import {
  defineBeforeInterceptor,
  Intercept,
  type TInterceptorDef,
  TInterceptorPriority,
  type TMoostMetadata,
  useControllerContext,
} from "moost";

import { type AuthOptions, resolveAuthOptions } from "./auth.config";
import { authOptionsKey, setAuthContext, setAuthCredential, useAuth } from "./auth.composables";
import type { TAuthMeta } from "./auth.mate";
import { RefreshCookiePathHolder } from "./auth.route";
import { aoothHttpError } from "./http-messages";

/** The guards that were given options: attached to a route, such a guard is the one that counts. */
const configuredGuards = new WeakMap<object, AuthOptions>();

/** The guard of the route that a guard before it already ran in its place. */
const ranInPlaceKey = key<object>("auth.guard.inPlace");

/**
 * The guard with options attached to the route (`@AuthGuarded(opts)`), else to
 * its controller. Read from the interceptors the route runs, so a guard found
 * here does run.
 */
function guardOfRoute(cc: ControllerContext): TInterceptorDef | undefined {
  const attached = (meta: TMoostMetadata | undefined) =>
    meta?.interceptors?.findLast(({ handler }) => configuredGuards.has(handler))?.handler as
      | TInterceptorDef
      | undefined;
  return attached(cc.getMethodMeta()) ?? attached(cc.getControllerMeta());
}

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
 * Of several guards on one route the nearest one with options counts: that of
 * the method, of the controller, then the global one ({@link AuthGuarded}).
 *
 * A request whose body is still on its way is checked again once the body is
 * in, before the handler gets it (not when the handler reads it as a stream).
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
  const run = guardRunner(opts);
  // The guards of routes, with what they leave out filled from this one.
  const inPlace = new WeakMap<object, ReturnType<typeof guardRunner>>();

  // No Promise on a non-HTTP event or on a `@Public()` route without a token —
  // moost keeps a sync interceptor chain sync. Everything else (the first-
  // request merge, the credential validation, the 401s) stays async.
  const guard = defineBeforeInterceptor(() => {
    const ctx = current();
    if (ctx.get(eventTypeKey) !== "http") return undefined;
    const cc = useControllerContext(ctx);
    const nearest = guardOfRoute(cc);
    if (nearest === undefined) return run(ctx, cc);
    if (nearest === guard) {
      return ctx.has(ranInPlaceKey) && ctx.get(ranInPlaceKey) === guard ? undefined : run(ctx, cc);
    }
    // In its place, now: other global interceptors (ARBAC) need the user before
    // the route's own ones run.
    let runNearest = inPlace.get(nearest);
    if (!runNearest) {
      runNearest = guardRunner(fillAuthOptions(configuredGuards.get(nearest)!, opts));
      inPlace.set(nearest, runNearest);
    }
    ctx.set(ranInPlaceKey, nearest);
    return runNearest(ctx, cc);
  }, TInterceptorPriority.GUARD);
  if (opts !== undefined) configuredGuards.set(guard, opts);
  return guard;
}

/** What `opts` leaves out comes from `base`, field by field, also inside the cookies. */
function fillAuthOptions(opts: AuthOptions, base: AuthOptions = {}): AuthOptions {
  return {
    ...base,
    ...opts,
    cookie: { ...base.cookie, ...opts.cookie },
    refreshCookie: { ...base.refreshCookie, ...opts.refreshCookie },
  };
}

/** Authenticates a request with `opts`. */
function guardRunner(opts: AuthOptions | undefined) {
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

  return (ctx: EventContext, cc: ControllerContext): Promise<void> | undefined => {
    // Stash resolved options into the event slot BEFORE doing anything that
    // might call `useAuth()` (including ours below). Child events started via
    // `start({ eventContext: current() })` inherit this slot through the
    // parent-context chain. A guard without options keeps those of the guard before it.
    if (opts !== undefined || !ctx.has(authOptionsKey)) ctx.set(authOptionsKey, resolved);

    if (!refreshPathMerged) return mergeRefreshPath(cc).then(() => authenticate(ctx, cc));
    return authenticate(ctx, cc);
  };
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
  const check = async () => {
    const authContext = await credential.validate(token);
    if (!authContext && !isPublic) throw aoothHttpError(401, "AOOTH_CREDENTIAL_INVALID");
    setAuthContext(ctx, authContext);
  };
  await check();
  // A client may hold its body back for minutes: the session at the moment the
  // body is in counts.
  useRequest(ctx).onLateBody(check);
}

/**
 * Decorator-factory sugar for attaching `authGuardInterceptor(opts)` to a
 * specific controller or method instead of globally. Equivalent to
 * `@Intercept(authGuardInterceptor(opts))`.
 *
 * Under a global guard the options here win on this route, and what they leave
 * out comes from the global ones (without a global guard, from those of the
 * controller). Only a token that this guard finds opens the route.
 * A cookie name of its own is no permission: any valid token of the app is
 * accepted in it, and the bundled sign-in does not set it.
 */
export function AuthGuarded(opts?: AuthOptions): ClassDecorator & MethodDecorator {
  return Intercept(authGuardInterceptor(opts));
}
