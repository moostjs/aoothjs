import { AuthCredential, type AuthContext } from "@aooth/auth";
import { current, eventTypeKey, key } from "@wooksjs/event-core";
import type { EventContext } from "@wooksjs/event-core";
import { httpKind, useRequest } from "@wooksjs/event-http";
import {
  defineBeforeInterceptor,
  getConstructor,
  getControllerContext,
  Intercept,
  type TInterceptorDef,
  TInterceptorPriority,
  type TMoostMetadata,
  useControllerContext,
} from "moost";

import { type AuthOptions, resolveAuthOptions } from "./auth.config";
import {
  authOptionsKey,
  moveOldAccessCookie,
  setAuthContext,
  setAuthCredential,
  useAuth,
} from "./auth.composables";
import type { TAuthMeta } from "./auth.mate";
import { RefreshCookiePathHolder } from "./auth.route";
import { aoothHttpError } from "./http-messages";
import { isToolCall, setInEvent } from "./tool-call";

/** The guards that were given options: attached to a route, such a guard is the one that counts. */
const configuredGuards = new WeakMap<object, AuthOptions>();

/** The guard of the route that a guard before it already ran in its place. */
const ranInPlaceKey = key<object>("auth.guard.inPlace");

/** A token of this request and what its `AuthCredential` said about it. */
interface CheckedToken {
  credential: AuthCredential;
  token: string;
  auth: Promise<AuthContext | null>;
}
const checkedTokensKey = key<CheckedToken[]>("auth.guard.checkedTokens");

/** What the decorators of a route tell the guard. */
interface RouteGuard {
  /**
   * The guard with options attached to the route (`@AuthGuarded(opts)`), else to
   * its controller. Read from the interceptors the route runs, so a guard found
   * here does run.
   */
  nearest: TInterceptorDef | undefined;
  isPublic: boolean;
}

// Decorators are static, so they are read once per controller class and method: one that is
// applied after the first request to the route has no effect.
// Nothing of a request is kept here.
const routeGuards = new WeakMap<object, Map<string, RouteGuard>>();

function routeGuardOf(ctx: EventContext): RouteGuard {
  const record = getControllerContext<object>(ctx);
  // No controller context: the error `useControllerContext().getController()` throws.
  if (!record) throw new Error('Key "controller.instance" is not set');
  const ctor = getConstructor(record.instance);
  let byMethod = routeGuards.get(ctor);
  if (!byMethod) routeGuards.set(ctor, (byMethod = new Map()));
  let route = byMethod.get(record.method);
  if (!route) {
    const cc = useControllerContext(ctx);
    const cMeta = cc.getControllerMeta<TAuthMeta>();
    const mMeta = cc.getMethodMeta<TAuthMeta>();
    route = {
      nearest: attachedGuard(mMeta) ?? attachedGuard(cMeta),
      isPublic: mMeta?.authPublic ?? cMeta?.authPublic ?? false,
    };
    byMethod.set(record.method, route);
  }
  return route;
}

function attachedGuard(meta: TMoostMetadata | undefined): TInterceptorDef | undefined {
  return meta?.interceptors?.findLast(({ handler }) => configuredGuards.has(handler))?.handler as
    | TInterceptorDef
    | undefined;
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
 * The call of a tool of an AI assistant (`@moostjs/event-mcp`) is guarded like a
 * route, with the headers and cookies of its request. Without guard options of
 * its own it takes those of the guard that ran for the request. A token that the
 * request has validated already is not validated again.
 *
 * No-ops on all other events (workflow steps, CLI, WS messages). The
 * guard reads tokens from HTTP headers/cookies; nothing to read elsewhere.
 * Authorization for workflow steps is the step's own responsibility (e.g.
 * an admin-only invite endpoint protects its outlet HTTP route, not the
 * step handler).
 */
export function authGuardInterceptor(opts?: AuthOptions): TInterceptorDef {
  const run = guardRunner(opts);
  // The guards of routes, with what they leave out filled from this one.
  const inPlace = new WeakMap<object, ReturnType<typeof guardRunner>>();

  // No Promise on an event without a guard or on a `@Public()` route without a token —
  // moost keeps a sync interceptor chain sync. Everything else (the first-
  // request merge, the credential validation, the 401s) stays async.
  const guard = defineBeforeInterceptor(() => {
    const ctx = current();
    const toolCall = isToolCall(ctx);
    if (!toolCall && ctx.get(eventTypeKey) !== "http") return undefined;
    const { nearest, isPublic } = routeGuardOf(ctx);
    if (nearest === undefined) {
      // A tool keeps the options of the guard that ran for its request.
      return toolCall && ctx.has(authOptionsKey) ? authenticate(ctx, isPublic) : run(ctx, isPublic);
    }
    if (nearest === guard) {
      return ctx.hasOwn(ranInPlaceKey) && ctx.getOwn(ranInPlaceKey) === guard
        ? undefined
        : run(ctx, isPublic);
    }
    // In its place, now: other global interceptors (ARBAC) need the user before
    // the route's own ones run.
    let runNearest = inPlace.get(nearest);
    if (!runNearest) {
      runNearest = guardRunner(fillAuthOptions(configuredGuards.get(nearest)!, opts));
      inPlace.set(nearest, runNearest);
    }
    ctx.setOwn(ranInPlaceKey, nearest);
    return runNearest(ctx, isPublic);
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

  const mergeRefreshPath = async (ctx: EventContext): Promise<void> => {
    const holder = await useControllerContext(ctx).instantiate(RefreshCookiePathHolder);
    if (holder.path) {
      // A `__Host-` cookie has the path `/`; the route is the one of the old cookie.
      const configured = resolved.hostCookies ?? resolved;
      configured.refreshCookie = { ...configured.refreshCookie, path: holder.path };
    }
    refreshPathMerged = true;
  };

  return (ctx: EventContext, isPublic: boolean): Promise<void> | undefined => {
    // Stash resolved options into the event slot BEFORE doing anything that
    // might call `useAuth()` (including ours below). Child events started via
    // `start({ eventContext: current() })` inherit this slot through the
    // parent-context chain. A guard without options keeps those of the guard before it.
    if (opts !== undefined || !ctx.has(authOptionsKey)) setInEvent(ctx, authOptionsKey, resolved);

    if (!refreshPathMerged) return mergeRefreshPath(ctx).then(() => authenticate(ctx, isPublic));
    return authenticate(ctx, isPublic);
  };
}

function authenticate(ctx: EventContext, isPublic: boolean): Promise<void> | undefined {
  // Extract the token BEFORE instantiating AuthCredential — public routes
  // with no token (e.g. health checks) avoid the DI lookup entirely.
  // A tool call gets bindings of its own here: those of the request read the
  // options and the user of the request.
  const auth = isToolCall(ctx) ? ctx.getOwn(useAuth._slot) : useAuth(ctx);
  const token = auth.extractToken();

  if (!token && isPublic) {
    setAuthContext(ctx, null);
    return undefined;
  }
  return validateToken(ctx, token, isPublic);
}

async function validateToken(
  ctx: EventContext,
  token: string | undefined,
  isPublic: boolean,
): Promise<void> {
  // Thrown inside the async function on purpose: a sync 401 through moost's
  // sync interceptor chain measured no faster.
  if (!token) throw aoothHttpError(401, "AOOTH_AUTH_REQUIRED");
  const credential = await useControllerContext(ctx).instantiate(AuthCredential);
  // Stash the instance so the `useAuth()` session facade (listSessions /
  // revokeSession / revokeOtherSessions) can reach the configured store.
  setAuthCredential(ctx, credential);
  const check = async () => {
    const authContext = await checkToken(ctx, credential, token);
    if (!authContext && !isPublic) throw aoothHttpError(401, "AOOTH_CREDENTIAL_INVALID");
    setAuthContext(ctx, authContext);
    return authContext;
  };
  const authContext = await check();
  // The request of a tool call has done it. The answer of a public route may be
  // kept by a cache for everybody: no token goes there.
  if (authContext && !isPublic && !isToolCall(ctx)) {
    moveOldAccessCookie(ctx, ctx.get(authOptionsKey), token, authContext.expiresAt);
  }
  // A client may hold its body back for minutes: the session at the moment the
  // body is in counts. wooks does nothing for a request that is complete: most
  // are, and are spared the bindings of `useRequest()`.
  if (!ctx.get(httpKind.keys.req).complete) useRequest(ctx).onLateBody(check);
}

/**
 * Validates `token`. In a tool call, what this request already knows about the
 * token counts.
 */
function checkToken(
  ctx: EventContext,
  credential: AuthCredential,
  token: string,
): Promise<AuthContext | null> {
  const toolCall = isToolCall(ctx);
  const request = toolCall && ctx.parent ? ctx.parent : ctx;
  const checked = request.has(checkedTokensKey) ? request.get(checkedTokensKey) : [];
  const known = checked.find((c) => c.token === token && c.credential === credential);
  if (known && toolCall) return known.auth;
  const auth = credential.validate(token);
  if (known) known.auth = auth;
  else request.set(checkedTokensKey, [...checked, { credential, token, auth }]);
  return auth;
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
