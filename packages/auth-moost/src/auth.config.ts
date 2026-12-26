/** Resolved cookie attributes. Same shape is used for both access + refresh. */
export interface ResolvedAuthCookieConfig {
  name: string;
  secure: boolean;
  sameSite: "lax" | "strict" | "none";
  httpOnly: boolean;
  path: string;
  domain?: string;
  /**
   * Keep the cookie across browser restarts: `Max-Age` follows the token it
   * carries (access / refresh expiry) and is renewed on every rotation.
   * Default `false` — a session cookie (gone when the browser closes). Not
   * inherited by the refresh cookie: set it on `refreshCookie` for a
   * "stay signed in" device (the access cookie can stay session-only — a
   * missing one is silently refreshed).
   */
  persistent: boolean;
}

export interface AuthOptions {
  cookie?: Partial<ResolvedAuthCookieConfig>;
  /**
   * Refresh-cookie attribute overrides. Defaults to `name='aooth_refresh'`,
   * `path='/auth/refresh'`; inherits `secure/sameSite/httpOnly/domain` from
   * the access cookie unless overridden here.
   */
  refreshCookie?: Partial<ResolvedAuthCookieConfig>;
  /** Read the session token from a cookie. Default: `true`. */
  enableCookie?: boolean;
  /** Read the session token from `Authorization: Bearer ...`. Default: `true`. */
  enableBearer?: boolean;
  /**
   * Return `accessToken` / `refreshToken` in JSON bodies (login finish,
   * `POST /auth/refresh`). Default: `!enableCookie` — a cookie app keeps token
   * material out of reach of page scripts, so an XSS cannot read a fresh
   * refresh token from `/auth/refresh`. Set `true` for token clients (CLI,
   * mobile) that share the cookie deployment; accepting `Authorization: Bearer`
   * on requests is controlled separately by {@link enableBearer}.
   */
  exposeTokensInBody?: boolean;
  /**
   * Names with the prefix `__Host-` for the sign-in cookies, so that a page on
   * another subdomain cannot plant one of its own: a browser keeps such a cookie
   * only from its own host (`secure`, path `/`, no `domain`). Default `false`.
   *
   * {@link cookie} and {@link refreshCookie} stay as they are; the new cookies
   * are made from them. The short-lived cookies of a sign-in (provider,
   * authorization server, sign-in link) get the prefix too.
   *
   * With `acceptOldUntil`, visitors who have the cookies without the prefix stay
   * signed in: until that time the old ones are read and replaced.
   */
  hostCookies?: boolean | { acceptOldUntil: string | Date };
}

/**
 * Fully-resolved options carried by `authGuardInterceptor(opts)` through the
 * HTTP event slot. `useAuth().options` returns this shape so consumers can type
 * variables without re-resolving defaults.
 */
export interface ResolvedAuthOptions {
  cookie: ResolvedAuthCookieConfig;
  /**
   * Narrow `path: '/auth/refresh'` ensures the refresh token only travels to
   * the refresh endpoint. Transport attrs (`secure/sameSite/httpOnly/domain`)
   * are inherited from {@link cookie} unless overridden.
   */
  refreshCookie: ResolvedAuthCookieConfig;
  enableCookie: boolean;
  enableBearer: boolean;
  exposeTokensInBody: boolean;
  /**
   * Set when `hostCookies` is on: {@link cookie} and {@link refreshCookie} are
   * then the ones with the prefix, and these are the ones as configured.
   */
  hostCookies?: {
    cookie: ResolvedAuthCookieConfig;
    refreshCookie: ResolvedAuthCookieConfig;
    /** Until when (ms) the cookies without the prefix are read. */
    acceptOldUntil?: number;
  };
}

/** `name` with the prefix a browser protects; not doubled. */
export function hostCookieName(name: string): string {
  return name.startsWith("__Host-") ? name : `__Host-${name}`;
}

function toHostCookie(configured: ResolvedAuthCookieConfig): ResolvedAuthCookieConfig {
  const cookie = { ...configured, name: hostCookieName(configured.name), path: "/" };
  delete cookie.domain;
  return cookie;
}

/** @throws when a browser would refuse the cookies, or when the date cannot be read. */
function resolveHostCookies(
  option: Exclude<AuthOptions["hostCookies"], false | undefined>,
  configured: Pick<ResolvedAuthOptions, "cookie" | "refreshCookie">,
): ResolvedAuthOptions["hostCookies"] {
  for (const which of ["cookie", "refreshCookie"] as const) {
    if (!configured[which].secure) {
      throw new Error(
        `hostCookies needs secure cookies: remove ${which}.secure = false, or switch hostCookies off for plain http`,
      );
    }
    if (option === true && configured[which].domain !== undefined) {
      throw new Error(
        `hostCookies: true cannot be used with ${which}.domain, a "__Host-" cookie belongs to one host. ` +
          `Remove the domain, or name the time until which the old cookies count: hostCookies: { acceptOldUntil }`,
      );
    }
  }
  if (option === true) return configured;
  const { acceptOldUntil: date } = option;
  const until = typeof date === "string" || date instanceof Date ? new Date(date).getTime() : NaN;
  if (Number.isNaN(until)) {
    throw new Error(`hostCookies.acceptOldUntil is not a date: ${String(date)}`);
  }
  return { ...configured, acceptOldUntil: until };
}

/**
 * Resolve `AuthOptions` to its `ResolvedAuthOptions` form, applying the same
 * defaults the legacy `MoostAuthConfig` constructor did. Pure — call once per
 * `authGuardInterceptor` factory invocation; the resolved value is stashed in
 * a wook slot for the event chain.
 */
export function resolveAuthOptions(opts: AuthOptions = {}): ResolvedAuthOptions {
  const cookie: ResolvedAuthCookieConfig = {
    name: "aooth_session",
    secure: true,
    sameSite: "lax",
    httpOnly: true,
    path: "/",
    persistent: false,
    ...opts.cookie,
  };
  const refreshCookie: ResolvedAuthCookieConfig = {
    name: "aooth_refresh",
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    httpOnly: cookie.httpOnly,
    ...(cookie.domain !== undefined && { domain: cookie.domain }),
    path: "/auth/refresh",
    persistent: false,
    ...opts.refreshCookie,
  };
  const enableCookie = opts.enableCookie ?? true;
  const hostCookies =
    opts.hostCookies && resolveHostCookies(opts.hostCookies, { cookie, refreshCookie });
  return {
    cookie: hostCookies ? toHostCookie(cookie) : cookie,
    refreshCookie: hostCookies ? toHostCookie(refreshCookie) : refreshCookie,
    enableCookie,
    enableBearer: opts.enableBearer ?? true,
    exposeTokensInBody: opts.exposeTokensInBody ?? !enableCookie,
    ...(hostCookies && { hostCookies }),
  };
}
