import { buildWwwAuthenticateBearerChallenge } from "@aooth/auth/authz";
import { useResponse } from "@wooksjs/event-http";

import { useAuth } from "../auth.composables";
import { aoothHttpError } from "../http-messages";

export interface RequireGrantedScopeOptions {
  /**
   * URL of the protected-resource document (RFC 9728), so that the client finds
   * the sign-in: `https://…/.well-known/oauth-protected-resource/mcp`. A function is
   * asked for each refusal, for a setting that is read after this file is loaded.
   */
  resourceMetadataUrl: string | (() => string);
}

/**
 * Makes the check of an OAuth scope for the current request, for example the
 * option `requireScope` of `MoostMcp` (`@moostjs/event-mcp`):
 *
 * ```ts
 * new MoostMcp({ name: "Shop", requireScope: requireGrantedScope({ resourceMetadataUrl }) })
 * ```
 *
 * - The person's own session (`kind === "session"`) carries no scope and has all
 *   rights of the person.
 * - Every other token needs the scope it was granted. One without any scope is
 *   refused: a connector that asked for none, a personal access token made
 *   without `metadata.scope`.
 * - A missing scope is a 403 with an `insufficient_scope` challenge. It names the
 *   granted scopes too: a client that asks for exactly this list keeps them.
 * - Nobody signed in is a 401 with a challenge.
 *
 * `authGuardInterceptor` must have run for the request. Several scopes in one
 * text, with spaces between them, are all needed.
 */
export function requireGrantedScope(opts: RequireGrantedScopeOptions): (scope: string) => void {
  const challenge = (scope: string, error?: string) =>
    useResponse().setHeader(
      "www-authenticate",
      buildWwwAuthenticateBearerChallenge({
        resourceMetadataUrl: metadataUrlOf(opts),
        scope,
        ...(error !== undefined && { error }),
      }),
    );

  return (scope) => {
    const auth = useAuth();
    const token = auth.getAuthContext();
    if (!token) {
      // Throws a 500 when no guard ran for this request.
      void auth.options;
      challenge(scope);
      throw aoothHttpError(401, "AOOTH_AUTH_REQUIRED");
    }
    // A credential model may have a field `scope` of its own: `null` when it is not set.
    const own = token.scope as unknown;
    if ((own === undefined || own === null) && token.kind === "session") return;

    const granted = typeof own === "string" ? scopesOf(own) : [];
    const needed = scopesOf(scope);
    if (needed.length > 0 && needed.every((s) => granted.includes(s))) return;
    // A server should not ask for `offline_access` (MCP, "Refresh Tokens").
    const wanted = new Set([...granted, ...needed].filter((s) => s !== "offline_access"));
    challenge([...wanted].join(" "), "insufficient_scope");
    throw aoothHttpError(403, "AOOTH_SCOPE_REQUIRED", { scope });
  };
}

export function metadataUrlOf({ resourceMetadataUrl: url }: RequireGrantedScopeOptions): string {
  return typeof url === "function" ? url() : url;
}

function scopesOf(text: string): string[] {
  return text.split(/\s+/u).filter(Boolean);
}
