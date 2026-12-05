import { current } from "@wooksjs/event-core";
import type { EventContext } from "@wooksjs/event-core";
import type { TAuthGuardDef } from "@moostjs/event-http";
import { Authenticate, HttpError } from "@moostjs/event-http";
import {
  defineBeforeInterceptor,
  TInterceptorPriority,
  useControllerContext,
  useLogger,
} from "moost";

import {
  evaluateArbac,
  handlerArbacIds,
  insufficientPrivileges,
  setArbacScopes,
  startArbacHandlerChain,
} from "./arbac.evaluate";
import { ARBAC_DELEGATED_AUTH, getArbacMate } from "./arbac.mate";
import type { ArbacDelegatedAuth } from "./arbac.mate";
import { arbacHttpError } from "./messages";

/**
 * ARBAC checks authorization, not authentication, so the transport
 * declaration is empty — pair with an upstream auth guard (e.g. JWT
 * bearer) that publishes the principal.
 *
 * Runs for every event kind (HTTP, WF, CLI, WS). The `arbacPublic` mate
 * flag (written by auth-moost's combined `@Public()`) is the only bypass —
 * apply it to controllers/handlers that should remain reachable without an
 * evaluated rule (e.g. login/recovery workflows, health probes).
 */
export const arbacAuthorizeInterceptor: TAuthGuardDef = Object.assign(
  // Sync until the evaluation: a public or delegated handler returns at once,
  // without a Promise (moost keeps a sync interceptor chain sync).
  defineBeforeInterceptor(() => {
    const ctx = current();
    // Before the early returns: a public or delegated chain must not see an
    // earlier chain's principal or outcomes either.
    startArbacHandlerChain(ctx);
    const cc = useControllerContext(ctx);
    const controller = cc.getController();
    const method = cc.getMethod();
    const { resource, action, isPublic } = handlerArbacIds(controller, method);

    if (!action || !resource || isPublic) {
      return undefined;
    }
    // A moost-db handler that delegates its authorization to the controller's
    // ARBAC `prepareRequest` (no grant of its own) — it authorizes there.
    if (delegatesToArbacPrepareRequest(controller, method)) return undefined;

    return authorize(ctx, resource, action);
  }, TInterceptorPriority.GUARD),
  { __authTransports: {} },
);

/** Evaluate the ids the interceptor resolved (principal source `seed`); on allow, set the scopes. */
async function authorize(ctx: EventContext, resource: string, action: string): Promise<void> {
  const logger = useLogger("arbac", ctx);
  try {
    const { allowed, scopes, userId } = await evaluateArbac(ctx, { resource, action }, "seed");
    logger.debug(`[${userId}] ${allowed ? "Authorized" : "Blocked"} "${resource}" : "${action}"`);
    if (!allowed) throw insufficientPrivileges(resource, action);
    setArbacScopes(ctx, scopes, resource, action);
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    // The cause is logged, never echoed: internal error text (a failing
    // user lookup, a scope bug) must not reach an unauthenticated caller.
    logger.warn(String(error));
    throw arbacHttpError(401, "ARBAC_NOT_AUTHORIZED");
  }
}

function delegatesToArbacPrepareRequest(controller: object, method: string | undefined): boolean {
  const check = (controller as Partial<ArbacDelegatedAuth>)[ARBAC_DELEGATED_AUTH];
  return (
    typeof method === "string" && typeof check === "function" && check.call(controller, method)
  );
}

/** Wrapped via `Authenticate` so `@moostjs/swagger` picks up the auth-guard metadata. */
export const ArbacAuthorize = () => Authenticate(arbacAuthorizeInterceptor);

/**
 * Decorator to specify a resource id for ARBAC evaluation. Apply to a
 * controller class or a handler method.
 */
export const ArbacResource = (name: string) => getArbacMate().decorate("arbacResourceId", name);

/**
 * Decorator to specify an action id for ARBAC evaluation. Typically applied
 * at the method level.
 */
export const ArbacAction = (name: string) => getArbacMate().decorate("arbacActionId", name);
