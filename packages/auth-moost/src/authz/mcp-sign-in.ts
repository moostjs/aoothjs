import { buildWwwAuthenticateBearerChallenge } from "@aooth/auth/authz";
import { HttpError } from "@moostjs/event-http";
import { current } from "@wooksjs/event-core";
import { useAuthorization, useResponse } from "@wooksjs/event-http";
import { defineErrorInterceptor, getMoostMate, Intercept, TInterceptorPriority } from "moost";

import { AuthGuarded } from "../auth.guard";
import { isToolCall } from "../tool-call";
import { metadataUrlOf } from "./granted-scope";

export interface McpSignInOptions {
  /**
   * URL of the protected-resource document (RFC 9728), so that an assistant finds
   * the sign-in: `https://…/.well-known/oauth-protected-resource/mcp`. A function is
   * asked for each refusal, for a setting that is read after this file is loaded.
   */
  resourceMetadataUrl: string | (() => string);
}

/**
 * The sign-in for the route of the tools for AI assistants (`@moostjs/event-mcp`).
 * It stands beside `@Mcp()`: `@Mcp() @McpSignIn({ resourceMetadataUrl }) mcp() {}`
 *
 * - Only a token in the `Authorization` header opens the route, never a cookie:
 *   a page of a stranger cannot call the tools with the session of its visitor.
 * - A `401` names the document that leads to the sign-in.
 *
 * It is `@AuthGuarded({ enableBearer: true, enableCookie: false })` with that
 * header. The other options come from the global guard. Not together with `@Public()`.
 */
export function McpSignIn(opts: McpSignInOptions): ClassDecorator & MethodDecorator {
  const sayWhereToSignIn = defineErrorInterceptor((error) => {
    // On a controller it also runs for its tools: their refusal is a text, not a 401.
    if (isToolCall(current())) return;
    if (!(error instanceof HttpError) || error.body.statusCode !== 401) return;
    const response = useResponse();
    // `requireGrantedScope` says more: it names the scope too.
    if (response.getHeader("www-authenticate") !== undefined) return;
    const challenge = buildWwwAuthenticateBearerChallenge({
      resourceMetadataUrl: metadataUrlOf(opts),
      // RFC 6750, 3.1: no error code for a request without a token.
      ...(useAuthorization().is("bearer") && { error: "invalid_token" }),
    });
    response.setHeader("www-authenticate", challenge);
    // Before the guard, so that it sees what the guard throws.
  }, TInterceptorPriority.BEFORE_ALL);
  return getMoostMate().apply(
    AuthGuarded({ enableBearer: true, enableCookie: false }),
    Intercept(sayWhereToSignIn),
  );
}
