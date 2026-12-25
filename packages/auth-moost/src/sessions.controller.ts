import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { AuthCredential, type EnrichedSession, type SessionInfo } from "@aooth/auth";
import { Delete, Get, Query } from "@moostjs/event-http";
import { Controller, Injectable, Param } from "moost";

import { appArbac } from "./app-arbac";
import { useAuth } from "./auth.composables";
import { aoothHttpError } from "./http-messages";

/**
 * Injectable read-time session enricher. Default is identity — aooth ships NO
 * UA-parser or GeoIP dependency. Consumers who want `device` / `browser` / `os`
 * / `location` columns subclass this, override `enrich`, and register the
 * replacement via moost's `createReplaceRegistry([SessionEnricherProvider, MyEnricher])`:
 *
 * ```ts
 * @Injectable() // SINGLETON
 * class MyEnricher extends SessionEnricherProvider {
 *   override enrich(s: SessionInfo): EnrichedSession {
 *     const ua = parseUserAgent(s.metadata?.userAgent);
 *     return { ...s, device: ua.device, browser: ua.browser, os: ua.os,
 *              location: geoLookup(s.metadata?.ip) };
 *   }
 * }
 * ```
 *
 * Singleton scope is required — `@Injectable()` (no scope arg) → SINGLETON.
 */
@Injectable()
export class SessionEnricherProvider {
  enrich(session: SessionInfo): EnrichedSession | Promise<EnrichedSession> {
    return session;
  }
}

/**
 * `?kind=` as the `listSessions` filter: a comma list, values trimmed, empty
 * ones dropped (none left = the default browser-safe set). A comma list is
 * the list form — a repeated query key is refused by the HTTP layer.
 */
function parseKindFilter(kind: string | undefined): string[] | undefined {
  const kinds = kind
    ?.split(",")
    .map((k) => k.trim())
    .filter((k) => k !== "");
  return kinds?.length ? kinds : undefined;
}

/**
 * Optional, mountable controller exposing a user's active sessions for the
 * "Active sessions" UI. Register it (or a subclass) alongside `AuthController`
 * to enable the endpoints — registration IS the opt-in; aooth never mounts it
 * implicitly.
 *
 * Routes (all under the `auth.sessions` ARBAC resource):
 *
 * | Method + path                      | Action     | Effect                              |
 * | ---------------------------------- | ---------- | ----------------------------------- |
 * | `GET    /auth/sessions`            | `read`     | the caller's own sessions           |
 * | `GET    /auth/sessions/of/:userId` | `readAny`  | another user's sessions (admin)     |
 * | `DELETE /auth/sessions/:sessionId` | `revoke`   | revoke one of the caller's sessions |
 * | `DELETE /auth/sessions?others=true`| `revoke`   | revoke all but the caller's current |
 *
 * Each `SessionInfo` is mapped through the injectable {@link SessionEnricherProvider}
 * before returning, and the caller's own session is flagged `current: true`.
 * Both reads default to the browser-safe set (ordinary interactive sessions);
 * `?kind=<kind>` segments a non-browser bucket (e.g. `?kind=cli-session`), a
 * comma list takes several (`?kind=session,cli-session`) and `?kind=*` returns
 * every kind.
 * NOT `@Public()` — the auth guard rejects unauthenticated callers with 401 and
 * ARBAC gates each action; an app opens a user's own sessions with
 * `allow("auth.sessions", "read")` and `"revoke"`. Not with `"*"`: that also opens
 * the sessions of every user (`readAny`).
 * In an app without ARBAC everybody reads and revokes their own sessions, and
 * nobody reads another user's ({@link SessionsController.resolveReadAnyPermission}).
 */
@Controller("auth")
@ArbacResource("auth.sessions")
export class SessionsController {
  constructor(
    protected readonly auth: AuthCredential,
    protected readonly enricher: SessionEnricherProvider,
  ) {}

  @Get("sessions")
  @ArbacAction("read")
  async listSessions(@Query("kind") kind?: string): Promise<EnrichedSession[]> {
    const auth = useAuth();
    const kinds = parseKindFilter(kind);
    const sessions = (await this.auth.listSessions(auth.getUserId(), {
      enrich: (s) => this.enricher.enrich(s),
      ...(kinds && { kind: kinds }),
    })) as EnrichedSession[];
    const current = auth.getSessionId();
    // Flag the caller's own session in place — the enricher already produced
    // fresh objects, so no spread/copy is needed.
    for (const s of sessions) s.current = s.sessionId === current;
    return sessions;
  }

  /**
   * Whether the signed-in caller may read the sessions of `userId`. Default: the
   * ARBAC grant of the route (`auth.sessions`, action `readAny`); an app without
   * ARBAC lets nobody, until it overrides this with a rule of its own:
   *
   * ```ts
   * protected override resolveReadAnyPermission() {
   *   return isAdmin(useAuth().getUserId());
   * }
   * ```
   */
  protected resolveReadAnyPermission(_userId: string): boolean | Promise<boolean> {
    return appArbac().then(
      async (arbac) => arbac !== undefined && (await arbac.evaluate()).allowed,
    );
  }

  /**
   * Admin read of another user's sessions. Gated by the separate `readAny`
   * action so a customer can grant ordinary users `read` (own sessions) without
   * granting cross-user visibility. 403 `AOOTH_SESSIONS_NOT_ALLOWED` for a
   * caller {@link resolveReadAnyPermission} refuses.
   */
  @Get("sessions/of/:userId")
  @ArbacAction("readAny")
  async listSessionsOf(
    @Param("userId") userId: string,
    @Query("kind") kind?: string,
  ): Promise<EnrichedSession[]> {
    if (!(await this.resolveReadAnyPermission(userId))) {
      throw aoothHttpError(403, "AOOTH_SESSIONS_NOT_ALLOWED");
    }
    const kinds = parseKindFilter(kind);
    const sessions = await this.auth.listSessions(userId, {
      enrich: (s) => this.enricher.enrich(s),
      ...(kinds && { kind: kinds }),
    });
    // No `current` flag — these are not the admin's own sessions.
    return sessions;
  }

  @Delete("sessions/:sessionId")
  @ArbacAction("revoke")
  async revokeSession(@Param("sessionId") sessionId: string): Promise<{ ok: true }> {
    await this.auth.revokeSession(useAuth().getUserId(), sessionId);
    return { ok: true };
  }

  /**
   * `DELETE /auth/sessions?others=true` — log out everywhere else, keeping the
   * caller's current session. Returns the number of sessions revoked. A bare
   * `DELETE /auth/sessions` (no `others`) is a 400 — revoking ALL of one's own
   * sessions (including the current one) is what `POST /auth/logout` is for.
   */
  @Delete("sessions")
  @ArbacAction("revoke")
  async revokeOthers(@Query("others") others: string | undefined): Promise<{ revoked: number }> {
    if (others !== "true") {
      throw aoothHttpError(400, "LOGOUT_OTHERS_REQUIRED");
    }
    const auth = useAuth();
    const current = auth.getSessionId();
    if (!current) throw aoothHttpError(401, "NO_CURRENT_SESSION");
    const revoked = await this.auth.revokeOtherSessions(auth.getUserId(), current);
    return { revoked };
  }
}
