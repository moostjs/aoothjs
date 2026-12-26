import type { RateLimitDecision, RateLimiter, RateLimitRule } from "@aooth/auth";
import type { EventContext } from "@wooksjs/event-core";
import { current, key } from "@wooksjs/event-core";

import { hasInEvent, setInEvent } from "../tool-call";

/**
 * Internal: the governing decision for this event (across every policy
 * evaluated so far), written by `rateLimitInterceptors`.
 */
export const rateLimitDecisionKey = key<RateLimitDecision>("aooth.rateLimit.decision");

/** Internal: what `rateLimitInterceptors` was configured with, for `enforceRateLimit`. */
export interface RateLimitRuntime {
  limiter: RateLimiter;
  overrides: Map<string, RateLimitRule[] | false>;
  /** The deprecated `rateLimitInterceptors({ trustProxy })` — one-hop client IP when `true`. */
  trustProxy: boolean;
  emitHeaders: boolean;
  /** The app-wide 429 message (`rateLimitInterceptors({ message })`), for rules without their own. */
  message?: string;
}

/** Internal: the installed interceptors' runtime, published on every HTTP event and tool call. */
export const rateLimitRuntimeKey = key<RateLimitRuntime>("aooth.rateLimit.runtime");

// Per limiter, by `<phase>:<scope>`: keyed by limiter so another app's limiter (or
// its overrides of the same scope id) never reads this limiter's verdict.
const rateLimitCheckedKey =
  key<Map<RateLimiter, Map<string, RateLimitDecision>>>("aooth.rateLimit.checked");

/**
 * Internal: the decision of every policy already checked on `limiter` during
 * this event, by `<phase>:<scope>` — the double-count guard (a policy registered
 * twice on the same limiter counts once) and what a later chain on the same
 * event re-answers. Each tool call of a request has its own.
 */
export function checkedPolicies(
  ctx: EventContext,
  limiter: RateLimiter,
): Map<string, RateLimitDecision> {
  let byLimiter = hasInEvent(ctx, rateLimitCheckedKey) ? ctx.get(rateLimitCheckedKey) : undefined;
  if (!byLimiter) setInEvent(ctx, rateLimitCheckedKey, (byLimiter = new Map()));
  let checked = byLimiter.get(limiter);
  if (!checked) byLimiter.set(limiter, (checked = new Map()));
  return checked;
}

/**
 * Internal: named rate-limit subjects for this event — subject kind
 * (`'user'`, `'tenant'`, …) → resolved caller identity, written via
 * {@link setRateLimitSubject} and read by the post-guard rate-limit phase.
 */
export const rateLimitSubjectsKey = key<Record<string, string>>("aooth.rateLimit.subjects");

/**
 * Supply the rate-limit subject for a named key strategy — the seam for
 * custom IAMs / tenant resolvers. Call from GUARD-priority (or earlier)
 * code; the value is used VERBATIM as the counter subject (include your own
 * prefix, e.g. `iam:<sub>`) and always wins over the built-in `user` /
 * `session` derivations. Full contract: docs `/moost/rate-limit`.
 */
export function setRateLimitSubject(
  kind: string,
  subject: string,
  ctx: EventContext = current(),
): void {
  const subjects = ctx.has(rateLimitSubjectsKey) ? ctx.get(rateLimitSubjectsKey) : undefined;
  setInEvent(ctx, rateLimitSubjectsKey, { ...subjects, [kind]: subject });
}

/** Read a named rate-limit subject set for this event (or `undefined`). */
export function getRateLimitSubject(
  kind: string,
  ctx: EventContext = current(),
): string | undefined {
  return ctx.has(rateLimitSubjectsKey) ? ctx.get(rateLimitSubjectsKey)[kind] : undefined;
}

export interface RateLimitBindings {
  /**
   * The decision the interceptor computed for this event, or `null` when the
   * route has no rules (or the interceptors are not installed).
   */
  decision: RateLimitDecision | null;
}

/**
 * Read the current event's rate-limit state. A plain function (not a cached
 * wook) — it's a single slot read, and workflow child events inherit the
 * HTTP parent's slot transparently.
 */
export function useRateLimit(ctx: EventContext = current()): RateLimitBindings {
  return {
    decision: ctx.has(rateLimitDecisionKey) ? ctx.get(rateLimitDecisionKey) : null,
  };
}
