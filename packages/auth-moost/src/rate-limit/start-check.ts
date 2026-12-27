import type { Moost, TConsoleBase, TInterceptorData } from "moost";

import { isRateLimitInterceptor } from "./interceptor";
import type { TRateLimitMeta } from "./mate";

const checkedApps = new WeakSet<Moost>();
const MAX_PATHS = 5;
/** Handlers that a limit can stop: routes, and tools and prompts for AI assistants. */
const LIMITED_TYPES = new Set(["HTTP", "MCP", "MCP_PROMPT"]);

/** Whether a handler with this metadata is limited (the method's own declaration wins). */
function isLimited(method: TRateLimitMeta, controller: TRateLimitMeta): boolean {
  if (method.rateLimitPolicies || method.rateLimitDisabled) return !!method.rateLimitPolicies;
  return !!controller.rateLimitPolicies && !controller.rateLimitDisabled;
}

/**
 * Internal: warn once per app, at its start, when HTTP routes, or tools and prompts for AI
 * assistants (listed by their names) carry a `@RateLimit` that nothing enforces:
 * `rateLimitInterceptors()` is installed neither for the app nor on the
 * controller or the method.
 */
export function warnUnenforcedRateLimits(app: Moost, logger: TConsoleBase): void {
  if (checkedApps.has(app)) return;
  checkedApps.add(app);
  const enforces = (list?: TInterceptorData[]) =>
    !!list?.some(({ handler }) => isRateLimitInterceptor(handler));
  if (enforces(app["interceptors"])) return;
  const paths = app.getControllersOverview().flatMap(({ meta, handlers }) =>
    enforces(meta.interceptors)
      ? []
      : handlers
          .filter((h) => LIMITED_TYPES.has(h.type) && isLimited(h.meta, meta))
          .filter((h) => !enforces(h.meta.interceptors))
          .flatMap((h) => h.registeredAs.map((r) => r.path)),
  );
  if (paths.length === 0) return;
  const listed = paths.slice(0, MAX_PATHS).join(", ") + (paths.length > MAX_PATHS ? ", …" : "");
  logger.warn(
    `[aooth] Nothing enforces the @RateLimit of ${paths.length} route${paths.length === 1 ? "" : "s"} ` +
      `(${listed}): no rate limit interceptor is installed. Install it: ` +
      `app.applyGlobalInterceptors(...rateLimitInterceptors()).`,
  );
}
