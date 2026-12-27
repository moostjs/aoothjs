import { AuthCredential, AuthError, generateOpaqueToken, type RefreshResult } from "@aooth/auth";
import {
  AuthorizeError,
  buildAuthorizationServerMetadata,
  canonicalizeIssuer,
  ClientRegistrationError,
  tokenPolicyToIssueOptions,
  type AuthCodeStore,
  type AuthorizationServerMetadata,
  type ClientRedirectPolicy,
  type DynamicClientRegistration,
  type IdTokenSigner,
  isResourceBelow,
  NoopOidcClaimsResolver,
  type OidcClaimsResolver,
  type PendingAuthorizationStore,
  type ResolvedClient,
} from "@aooth/auth/authz";
import { pkceChallengeFor } from "@aooth/idp";
import { UserService } from "@aooth/user";
import { Body, Get, Post, Query } from "@moostjs/event-http";
import { current } from "@wooksjs/event-core";
import { useHeaders, useResponse, useUrlParams } from "@wooksjs/event-http";
import { Controller, Inject, Optional, useLogger } from "moost";

import { useAuth } from "../auth.composables";
import { Public } from "../auth.decorator";
import { RateLimit } from "../rate-limit/decorator";
import { oauthRefreshTokenSubject } from "../rate-limit/subjects";
import { assertAccountActive } from "../account-guard";
import { AUTHZ_BINDING_COOKIE, authzBindingCookieAttrs } from "./authz-binding";
import { authzRedirectUrl } from "./authz-redirect";
import { codeProof } from "./code-proof";
import {
  AUTH_CODE_STORE_TOKEN,
  CLIENT_REDIRECT_POLICY_TOKEN,
  PENDING_AUTHORIZATION_STORE_TOKEN,
} from "./authz-tokens";

/** RFC-6749-shaped token-endpoint error response. */
interface TokenError {
  error: string;
}

/** OIDC token-endpoint success (RFC 6749 + OIDC Core). `id_token` for OIDC clients; `access_token` per registration. */
interface TokenSuccess {
  token_type: "Bearer";
  access_token?: string;
  id_token?: string;
  expires_in?: number;
  /** Rotating refresh token — minted iff the grant's `TokenPolicy.refresh` opted in. */
  refresh_token?: string;
  /**
   * What was granted (it may be less than the client asked for). Absent when that is
   * nothing: RFC 6749 3.3 knows no empty scope, and clients read one as "no access".
   */
  scope?: string;
  /** The authenticated user id (`sub`) — convenience for a CLI; not part of the OIDC token response. */
  userId: string;
}

/** The `POST /auth/token` request body (RFC 6749 §4.1.3 / §6, form- or JSON-shaped). */
interface TokenRequestBody {
  grant_type?: string;
  code?: string;
  code_verifier?: string;
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
  redirect_uri?: string;
  resource?: string | string[];
}

/**
 * Default rate limits of the authorization server's public token endpoints, by
 * policy id — re-tune or switch one off with `rateLimitInterceptors({ policies })`.
 */
export const AUTHZ_RATE_LIMITS = {
  /** `POST /auth/token`, per client IP — every grant. */
  "aooth.token": "150/5m",
  /** `POST /auth/token` with `grant_type=refresh_token`, per presented refresh token, from any IP. */
  "aooth.token-refresh": "10/1m",
  /** `POST /auth/register` (dynamic client registration), per client IP. */
  "aooth.register": "20/1h",
} as const;

/** A minimal OIDC discovery document (`/.well-known/openid-configuration`). */
interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  registration_endpoint?: string;
  response_types_supported: string[];
  grant_types_supported: string[];
  subject_types_supported: string[];
  id_token_signing_alg_values_supported: string[];
  scopes_supported: string[];
  code_challenge_methods_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  authorization_response_iss_parameter_supported: boolean;
  client_id_metadata_document_supported?: boolean;
}

/** RFC 7591 §3.2.1 registration response. Secret fields present iff a secret was issued. */
interface ClientRegistrationSuccess {
  client_id: string;
  /** Seconds since epoch (the RFC's unit — NOT ms). */
  client_id_issued_at: number;
  /** The minted secret (`client_secret_post` registrations) — disclosed HERE and only here. */
  client_secret?: string;
  /** REQUIRED when a secret is issued; `0` ⇒ the secret does not expire. */
  client_secret_expires_at?: number;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  grant_types: string[];
  response_types: string[];
  client_name?: string;
  scope?: string;
}

/** RFC 7591 §3.2.2 registration error response. */
interface ClientRegistrationFailure {
  error: string;
  error_description?: string;
}

/** Shared default claims resolver — stateless, so one instance is reused across requests. */
const NOOP_OIDC_CLAIMS_RESOLVER = new NoopOidcClaimsResolver();

/**
 * The authorization-server endpoints (AUTH-SERVER.md). Turns the existing login
 * workflow into an OAuth/OIDC authorization server for the app's OWN clients — a
 * local CLI on a loopback redirect (Tier 1) and registered first-party services
 * (Tier 2, `id_token` / "Sign in with <main app>"). One authorization-code + PKCE
 * flow; the only things that vary are the injected {@link ClientRedirectPolicy}
 * and whether an {@link IdTokenSigner} is wired.
 *
 * - `GET  /auth/authorize` — validate the client + `redirect_uri` (the policy),
 *   record a {@link PendingAuthorizationStore} entry (authority fixed HERE), and
 *   302 the browser to the login page carrying the opaque `handle`. The login
 *   workflow's `mint-authz-code` terminal delivers the code to the client.
 * - `POST /auth/token` — the back-channel: consume the single-use code, verify
 *   PKCE, authenticate the client (Tier 2), and mint the access token and/or the
 *   `id_token`. Minted HERE, off the browser, so nothing long-lived rides a URL.
 * - `GET /auth/.well-known/openid-configuration` + `GET /auth/jwks` — OIDC
 *   discovery + the signer's public JWKS (Tier 2 only; 404 without a signer).
 *
 * All routes are `@Public()`. The grant's authority (token policy, `id_token`
 * intent, audience, scope) is fixed at `/authorize` time and recorded on the
 * pending authorization + the issued code — never inferred at `/token`.
 *
 * The granted scope is in every `/auth/token` answer and on the access token
 * (`useAuth().getAuthContext()?.scope`). It is **not enforced**: an access token
 * has the full authority of its user until the app checks the scope.
 */
@Controller("auth")
export class AuthorizeController {
  constructor(
    protected readonly auth: AuthCredential,
    @Inject(CLIENT_REDIRECT_POLICY_TOKEN) protected readonly policy: ClientRedirectPolicy,
    @Inject(PENDING_AUTHORIZATION_STORE_TOKEN)
    protected readonly pending: PendingAuthorizationStore,
    @Inject(AUTH_CODE_STORE_TOKEN) protected readonly codes: AuthCodeStore,
    // Read by both grants of `/auth/token`: an inactive or missing account gets
    // no tokens. A subclass with its own constructor passes it on — without it
    // the account is not checked.
    @Optional() protected readonly users?: UserService,
  ) {}

  /**
   * The Tier-2 OIDC `id_token` signer, or `undefined` for a Tier-1-only (CLI)
   * deployment — then discovery / `/auth/jwks` 404 and no `id_token` is minted.
   * **Override** in a subclass to enable OIDC (return one `IdTokenSigner` whose
   * issuer is `{origin}/auth`). A plain getter rather than a DI token because an
   * OPTIONAL `@Inject`/`@Optional` dependency panics in moost's `resolveMoost`
   * route-table pass (`useHandlerPaths`); a method has nothing for it to resolve.
   */
  protected getIdTokenSigner(): IdTokenSigner | undefined {
    return undefined;
  }

  /**
   * The Tier-2 OIDC profile-claims resolver. Defaults to a no-op (`sub`-only
   * tokens); **override** to emit `email` / `name` / … from your user record.
   */
  protected getOidcClaimsResolver(): OidcClaimsResolver {
    return NOOP_OIDC_CLAIMS_RESOLVER;
  }

  /**
   * The SPA login route the authorize request bounces to. The opaque pending-auth
   * `handle` is appended as `?authz=`; the SPA forwards it into the login
   * workflow's START input so `init-login` raises `ctx.authz`. Override for a
   * custom login path.
   */
  protected loginPath(): string {
    return "/login";
  }

  /**
   * The issuer identifier for the RFC 8414 metadata document. Defaults to the
   * Tier-2 signer's issuer; a SIGNER-LESS deployment that serves MCP connector
   * clients must **override** this (return `{origin}/auth`-style, byte-exact —
   * never derived from the Host header, which would let a request inject its
   * host into a cacheable discovery document). It is also the `iss` of every
   * answer to a client (RFC 9207), so the documents that the app serves itself
   * must name the same one. `undefined` ⇒ the `oauth-authorization-server`
   * endpoint 404s, and answers have no `iss`.
   */
  protected getIssuer(): string | undefined {
    return this.getIdTokenSigner()?.issuer;
  }

  /**
   * The RFC 7591 dynamic-client-registration operation, or `undefined` (the
   * default) to disable DCR — then `POST /auth/register` 404s and neither
   * discovery document advertises a `registration_endpoint`. **Override** in a
   * subclass: inject a `DynamicClientStore` (the `DYNAMIC_CLIENT_STORE_TOKEN`
   * provider) as a required ctor param, build one `DynamicClientRegistration`
   * around it, and return it here. Same plain-getter pattern as
   * {@link getIdTokenSigner} (an optional `@Inject` panics in moost's
   * route-table pass).
   */
  protected getDynamicClientRegistration(): DynamicClientRegistration | undefined {
    return undefined;
  }

  /**
   * `scopes_supported` for the RFC 8414 document (optional per the RFC; omitted
   * by default — deliberately NOT inheriting the OIDC document's hardcoded
   * list, which describes Tier-2 sign-in scopes). Override to advertise what
   * connector clients may request.
   */
  protected scopesSupported(): string[] | undefined {
    return undefined;
  }

  /**
   * The addresses that a client may name as `resource` (RFC 8707): the servers
   * that take the tokens of this app. Each covers itself and all below it
   * (`isResourceBelow`). Any other `resource` is refused with
   * `invalid_target`: a foreign server that names this app as its sign-in would
   * get a token that works here. Default: the origin of {@link getIssuer}.
   * **Override** when your API has another address, or when other apps share the
   * origin.
   */
  protected ownResources(): string[] {
    const issuer = this.getIssuer();
    return issuer && URL.canParse(issuer) ? [new URL(issuer).origin] : [];
  }

  @Get("authorize")
  @Public()
  async authorize(
    @Query("response_type") responseType: string | undefined,
    @Query("redirect_uri") redirectUri: string | undefined,
    @Query("client_id") clientId: string | undefined,
    @Query("state") state: string | undefined,
    @Query("code_challenge") codeChallenge: string | undefined,
    @Query("code_challenge_method") codeChallengeMethod: string | undefined,
    @Query("scope") scope: string | undefined,
    @Query("nonce") nonce: string | undefined,
    @Query("resource") resource: string | undefined,
  ): Promise<string> {
    const res = useResponse(current());

    if (!redirectUri) {
      res.status = 400;
      return "missing redirect_uri";
    }

    // 1. The trust gate FIRST — resolve + authorize the client/redirect (+ scope).
    //    Until it passes we have no validated target to redirect errors to, so a
    //    failure is a benign 400 (never a reflected redirect). ONE generic body
    //    for every policy miss: with self-registered (DCR) clients, telling
    //    `invalid_client` apart from `invalid_redirect` is a client_id-existence
    //    oracle (AUTH-SERVER.md §7).
    let resolved;
    try {
      resolved = await this.policy.resolveClient({
        ...(clientId !== undefined && { clientId }),
        redirectUri,
        ...(scope !== undefined && { scope }),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      useLogger("aooth:auth", current()).warn(
        `Refused a sign-in for the client ${JSON.stringify(clientId?.slice(0, 200))}: ${reason}`,
      );
      res.status = 400;
      return "invalid request";
    }

    // 2. Param checks — now we CAN fail soft to the validated client redirect so
    //    the client fails fast instead of waiting out its timeout.
    if (responseType && responseType !== "code") {
      return this.redirectError(resolved.redirectUri, "unsupported_response_type", state);
    }
    if (!responseType || !codeChallenge || codeChallengeMethod !== "S256") {
      return this.redirectError(resolved.redirectUri, "invalid_request", state);
    }
    // RFC 8707: one `resource`, and one of ours. `@Query` gives the FIRST of
    // several, so they are counted on the raw params.
    if (
      useUrlParams(current()).params().getAll("resource").length > 1 ||
      this.refusesResource(resource) ||
      this.missesResource(resource, resolved)
    ) {
      return this.redirectError(resolved.redirectUri, "invalid_target", state);
    }

    // 3. Mint the browser-binding secret (AUTH-SERVER.md §6). It is recorded on
    //    the pending authorization AND dropped as the `aooth_authz` cookie below;
    //    the code-minting terminal redeems the handle only when the request
    //    carries a cookie that constant-time-matches this. So a handle phished
    //    into a VICTIM's browser is inert — the secret lives only in the browser
    //    that initiated this request (the attacker's, in the takeover scenario).
    const binding = generateOpaqueToken();

    const issuer = this.canonicalIssuer();

    // 4. Record the in-flight request; ALL authority (token policy, id_token
    //    intent, audience, granted scope) is fixed here, copied from the policy.
    const { handle, expiresAt } = await this.pending.create({
      ...(resolved.clientId !== undefined && { clientId: resolved.clientId }),
      ...(resolved.clientName !== undefined && { clientName: resolved.clientName }),
      redirectUri: resolved.redirectUri,
      codeChallenge,
      ...(state !== undefined && { clientState: state }),
      ...(resource && { resource }),
      ...(resolved.scope !== undefined && { scope: resolved.scope }),
      ...(nonce !== undefined && { nonce }),
      ...(resolved.idToken !== undefined && { idToken: resolved.idToken }),
      ...(resolved.accessToken !== undefined && { accessToken: resolved.accessToken }),
      ...(resolved.audience !== undefined && { audience: resolved.audience }),
      tokenPolicy: {
        ...resolved.tokenPolicy,
        // These two ride with the policy, which every store of grants and codes
        // keeps whole. `client` is shown in the list of sessions.
        ...(issuer !== undefined && { issuer }),
        ...(resolved.clientId !== undefined && {
          client: {
            ...(resolved.clientName !== undefined && { name: resolved.clientName }),
            host: new URL(resolved.redirectUri).host,
          },
        }),
      },
      binding,
    });

    // 5. Bind the request to this browser (httpOnly, SameSite=Lax so it survives
    //    a "Continue with <provider>" detour) and hand off to the login page
    //    (same-origin, server-controlled path). The cookie's lifetime is the
    //    pending row's remaining TTL, so the two stay in sync for any store
    //    `ttlMs` — never a stale constant.
    const maxAgeSec = Math.max(1, Math.round((expiresAt - Date.now()) / 1000));
    res.setCookie(
      useAuth().cookieName(AUTHZ_BINDING_COOKIE),
      binding,
      authzBindingCookieAttrs({ secure: useAuth().options.cookie.secure, maxAgeSec }),
    );
    const loginPath = this.loginPath();
    const target = `${loginPath}${loginPath.includes("?") ? "&" : "?"}authz=${encodeURIComponent(handle)}`;
    res.status = 302;
    res.setHeader("Location", target);
    return "";
  }

  /**
   * Rate limited when `rateLimitInterceptors` are installed
   * ({@link AUTHZ_RATE_LIMITS}): `aooth.token` per client IP, and
   * `aooth.token-refresh` per presented `refresh_token` of a refresh grant.
   * Both are checked before the auth guard; over the limit the endpoint
   * answers the coded `429` (`RATE_LIMITED`, `Retry-After`).
   */
  @Post("token")
  @Public()
  @RateLimit(AUTHZ_RATE_LIMITS["aooth.token"], { id: "aooth.token" })
  @RateLimit(AUTHZ_RATE_LIMITS["aooth.token-refresh"], {
    key: oauthRefreshTokenSubject,
    id: "aooth.token-refresh",
  })
  async token(@Body() body: TokenRequestBody | undefined): Promise<TokenSuccess | TokenError> {
    const res = useResponse(current());
    res.setHeader("Cache-Control", "no-store"); // RFC 6749 5.1
    if (body?.grant_type === "refresh_token") {
      return await this.refreshTokenGrant(body);
    }
    if (body?.grant_type !== "authorization_code") {
      res.status = 400;
      return { error: "unsupported_grant_type" };
    }
    const { code, code_verifier: codeVerifier, client_id: clientId, client_secret: secret } = body;
    // A JSON body may carry anything: only text goes on to the stores.
    if (
      !isText(code) ||
      !isText(codeVerifier) ||
      (clientId !== undefined && typeof clientId !== "string") ||
      (secret !== undefined && typeof secret !== "string")
    ) {
      res.status = 400;
      return { error: "invalid_request" };
    }

    // Single-use: consume atomically — a reuse / double-redeem misses here.
    const row = await this.codes.consume(code);
    if (!row) {
      // Used twice, so somebody has copied both: what the first use got ends
      // (OAuth 2.1). Not for the code alone: a stranger may have seen that.
      if (this.auth.canEnumerateSessions) {
        await this.auth.revokeSessionOf(codeProof(code, pkceChallengeFor(codeVerifier)));
      }
      res.status = 400;
      return { error: "invalid_grant" };
    }
    // PKCE: the verifier must hash to the challenge bound at authorize time.
    // OAuth 2.1: a `redirect_uri` is optional here, and never another one.
    if (
      pkceChallengeFor(codeVerifier) !== row.codeChallenge ||
      (body.redirect_uri && body.redirect_uri !== row.redirectUri)
    ) {
      res.status = 400;
      return { error: "invalid_grant" };
    }

    // Client authentication (Tier 2): a code minted for a registered client must
    // be redeemed BY that client — the presented `client_id` must match, and a
    // confidential client must authenticate (the policy verifies its secret).
    // A code minted for a loopback (public, no-`client_id`) CLI must conversely
    // carry NO `client_id` — reject a spurious one so the binding stays symmetric.
    if (row.clientId !== undefined) {
      if (clientId !== row.clientId) {
        res.status = 401;
        return { error: "invalid_client" };
      }
      if (!(await this.clientAuthenticates(row.clientId, secret, true))) {
        res.status = 401;
        return { error: "invalid_client" };
      }
    } else if (clientId !== undefined) {
      res.status = 401;
      return { error: "invalid_client" };
    }

    // RFC 8707: one of ours, as at /authorize, and the same when both name one.
    const { resource } = body;
    if (
      this.refusesResource(resource) ||
      (resource && row.resource !== undefined && resource !== row.resource)
    ) {
      res.status = 400;
      return { error: "invalid_target" };
    }

    const wantIdToken = row.idToken === true;
    const wantAccessToken = row.accessToken !== false; // omitted ⇒ minted (Tier-1 loopback)
    if (!wantIdToken && !wantAccessToken) {
      res.status = 400;
      return { error: "invalid_request" };
    }

    // Resolve + validate the id_token signing context up front, BEFORE minting
    // anything: a client registered for an id_token but no signer wired (or no
    // audience) is a server misconfiguration, not a client error — fail fast so
    // no access token is issued on the way out.
    let signing: { signer: IdTokenSigner; audience: string } | undefined;
    if (wantIdToken) {
      const signer = this.getIdTokenSigner();
      const audience = row.audience ?? row.clientId;
      if (!signer || audience === undefined) {
        res.status = 500;
        return { error: "server_error" };
      }
      signing = { signer, audience };
    }

    // The account may be gone, deactivated or locked by hand since it consented.
    try {
      await assertAccountActive(this.users, row.userId, { newSession: true });
    } catch (err) {
      return this.invalidGrant(err);
    }

    // Ended with the sign-ins of the user since the consent: the code is void.
    const { reservation } = row.tokenPolicy;
    if (!reservation) {
      useLogger("aooth:auth", current()).error(
        "This code has no `tokenPolicy.reservation`, so nobody could end it: an AuthCodeStore must return the whole `tokenPolicy` that it got, and a code has to come from the `authz-mint-code` step.",
      );
      res.status = 500;
      return { error: "server_error" };
    }
    const sessionId = await this.auth.reservedSession(reservation);
    if (sessionId === undefined) return this.invalidGrant(new AuthError("INVALID_TOKEN"));

    let accessToken: string | undefined;
    let expiresIn: number | undefined;
    let refreshToken: string | undefined;
    if (wantAccessToken) {
      const issued = await this.auth.issue(row.userId, {
        ...tokenPolicyToIssueOptions(row.tokenPolicy, row.clientId, row.scope),
        sessionId,
      });
      accessToken = issued.accessToken;
      expiresIn = expiresInSeconds(issued.accessExpiresAt);
      refreshToken = issued.refreshToken;
    }

    let idToken: string | undefined;
    if (signing) {
      const extra = await this.getOidcClaimsResolver().resolveClaims(row.userId, row.scope);
      idToken = await signing.signer.sign({
        sub: row.userId,
        aud: signing.audience,
        ...(row.nonce !== undefined && { nonce: row.nonce }),
        extra,
      });
    }

    // They ended while the tokens were made, or the code came twice: nobody gets these.
    if (!(await this.auth.redeemReservation(reservation))) {
      await this.auth.revokeSession(row.userId, sessionId);
      return this.invalidGrant(new AuthError("INVALID_TOKEN"));
    }

    res.status = 200; // a body-returning POST otherwise defaults to 201
    return {
      token_type: "Bearer",
      ...(accessToken !== undefined && { access_token: accessToken, expires_in: expiresIn }),
      ...(refreshToken !== undefined && { refresh_token: refreshToken }),
      ...(idToken !== undefined && { id_token: idToken }),
      ...(row.scope && { scope: row.scope }),
      userId: row.userId,
    };
  }

  /**
   * `grant_type=refresh_token` (OAuth 2.1 §4.3): rotate the presented refresh
   * token into a fresh access + refresh pair. Only a family minted BY this
   * token endpoint for a registered client redeems here — the
   * `metadata.authzClientId` stamp is the binding, checked BEFORE any rotation
   * (so a browser-session refresh token, or another client's, is a plain
   * `invalid_grant` with the family untouched — as is a token whose account is
   * inactive or gone). Client authentication mirrors
   * the code branch; the grant's authority (kind, payload, per-mint ttl) rides
   * the credential family — nothing is re-derived here. Reuse of an
   * already-rotated token revokes the whole family inside the session layer
   * (the standard theft response) and surfaces as `invalid_grant`.
   */
  protected async refreshTokenGrant(body: TokenRequestBody): Promise<TokenSuccess | TokenError> {
    const res = useResponse(current());

    const { client_secret: secret } = body;
    if (!isText(body.refresh_token) || (secret !== undefined && typeof secret !== "string")) {
      res.status = 400;
      return { error: "invalid_request" };
    }
    // Refresh families are always client-bound (TokenPolicy.refresh is ignored
    // for clientless loopback grants), so a request without a client_id has
    // nothing it could redeem.
    const clientId = body.client_id;
    if (!isText(clientId)) {
      res.status = 401;
      return { error: "invalid_client" };
    }
    if (!(await this.clientAuthenticates(clientId, secret))) {
      res.status = 401;
      return { error: "invalid_client" };
    }
    if (this.refusesResource(body.resource)) {
      res.status = 400;
      return { error: "invalid_target" };
    }

    let issued: RefreshResult;
    let scope: string | undefined;
    try {
      issued = await this.auth.refresh(body.refresh_token, {
        guard: async (state) => {
          // RFC 6749 §5.2: a refresh token issued to another client — or not
          // by this endpoint at all (no stamp) — is an invalid grant.
          if (state.metadata?.authzClientId !== clientId) throw new AuthError("INVALID_TOKEN");
          await assertAccountActive(this.users, state.userId);
          scope = state.metadata.scope;
        },
      });
    } catch (err) {
      return this.invalidGrant(err);
    }

    res.status = 200;
    return {
      token_type: "Bearer",
      access_token: issued.accessToken,
      expires_in: expiresInSeconds(issued.accessExpiresAt),
      ...(issued.refreshToken !== undefined && { refresh_token: issued.refreshToken }),
      ...(scope && { scope }),
      userId: issued.userId,
    };
  }

  /**
   * Whether `resource` names a server that is not ours ({@link ownResources}).
   * An empty parameter counts as missing (RFC 6749 3.1), and names nobody.
   */
  private refusesResource(resource: unknown): boolean {
    if (!resource) return false;
    const own = this.ownResources();
    if (isResourceBelow(resource, own)) return false;
    const refused = `Refused a token for the resource ${JSON.stringify(resource).slice(0, 200)}: `;
    useLogger("aooth:auth", current()).warn(
      refused +
        (own.length > 0
          ? `it is not below ${own.join(", ")}. If it is yours, add it in \`ownResources()\` of the AuthorizeController.`
          : "no address is known to be yours. Override `getIssuer()` of the AuthorizeController, or `ownResources()`."),
    );
    return true;
  }

  /**
   * Whether a client that must name its server (`ResolvedClient.requireResource`)
   * did not: a foreign server can hide its address from the client, and would
   * get a token that works here.
   */
  private missesResource(resource: string | undefined, client: ResolvedClient): boolean {
    if (resource || !client.requireResource) return false;
    useLogger("aooth:auth", current()).warn(
      `Refused a sign-in for the client ${JSON.stringify(client.clientId?.slice(0, 200))}: it did not say which server it wants a token for (\`resource\`). A client reads that from \`/.well-known/oauth-protected-resource\` of your server. \`requireResource: false\` of its client policy lets it in, and with it a foreign server that hides its address.`,
    );
    return true;
  }

  /**
   * A refused grant (`AuthError`) as `400 invalid_grant`. Any other error is
   * thrown on (a server error): a client drops its grant on `invalid_grant`, so
   * a store that is down must not answer it.
   */
  private invalidGrant(err: unknown): TokenError {
    if (!(err instanceof AuthError)) throw err;
    useResponse(current()).status = 400;
    return { error: "invalid_grant" };
  }

  /**
   * Client authentication shared by both grant branches (RFC 6749 §2.3):
   * `true` iff the policy accepts the presented credentials (or defines no
   * `authenticateClient` hook). Callers map `false` to `401 invalid_client`;
   * only the policy's `AuthorizeError` is one — any other error is thrown on.
   */
  protected async clientAuthenticates(
    clientId: string,
    clientSecret: string | undefined,
    codeRedeemed = false,
  ): Promise<boolean> {
    try {
      await this.policy.authenticateClient?.({
        clientId,
        ...(clientSecret !== undefined && { clientSecret }),
        ...(codeRedeemed && { codeRedeemed }),
      });
      return true;
    } catch (err) {
      if (!(err instanceof AuthorizeError)) throw err;
      return false;
    }
  }

  /**
   * OIDC discovery (Tier 2). Derives every endpoint from the signer's `issuer`
   * (configured as `{origin}/auth`), so a relying `OidcProvider` configured with
   * the same `issuer` resolves `/authorize`, `/token`, and `/jwks` automatically.
   * 404 when no signer is wired (Tier-1-only deployment). When DCR is also
   * wired, `registration_endpoint` is advertised here too — in a combined
   * deployment a client that prefers `openid-configuration` over the RFC 8414
   * document must see the same capability set.
   */
  @Get(".well-known/openid-configuration")
  @Public()
  discovery(): OidcDiscoveryDocument | TokenError {
    const res = useResponse(current());
    const signer = this.getIdTokenSigner();
    if (!signer) {
      res.status = 404;
      return { error: "not_found" };
    }
    // `signer.issuer` is already canonical (trailing slash stripped at construction).
    const iss = signer.issuer;
    return {
      issuer: iss,
      authorization_endpoint: `${iss}/authorize`,
      token_endpoint: `${iss}/token`,
      jwks_uri: `${iss}/jwks`,
      ...(this.getDynamicClientRegistration() && { registration_endpoint: `${iss}/register` }),
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: [signer.alg],
      scopes_supported: ["openid", "email", "profile"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      authorization_response_iss_parameter_supported: true,
      ...(this.policy.clientIdMetadataDocuments && {
        client_id_metadata_document_supported: true,
      }),
    };
  }

  /**
   * RFC 8414 Authorization Server Metadata — the OAuth-flavored discovery MCP
   * connector clients fetch (OAUTH.md R1). Served signer-INDEPENDENTLY: it
   * needs only an issuer ({@link getIssuer} — overridable for a Tier-1-style
   * deployment with no `IdTokenSigner`). Mounted under the controller this is
   * the suffix form `{issuer}/.well-known/oauth-authorization-server`; the
   * RFC-correct path-insertion form at the HTTP-server ROOT
   * (`/.well-known/oauth-authorization-server/<issuer-path>`) cannot be
   * registered by a prefix-mounted controller — consumers mount it themselves
   * from the exported `buildAuthorizationServerMetadata` (re-exported by this
   * package).
   */
  @Get(".well-known/oauth-authorization-server")
  @Public()
  oauthServerMetadata(): AuthorizationServerMetadata | TokenError {
    const res = useResponse(current());
    const issuer = this.canonicalIssuer();
    if (issuer === undefined) {
      res.status = 404;
      return { error: "not_found" };
    }
    return buildAuthorizationServerMetadata({
      issuer,
      ...(this.getDynamicClientRegistration() && {
        registrationEndpoint: `${issuer}/register`,
      }),
      ...(this.getIdTokenSigner() && { jwksUri: `${issuer}/jwks` }),
      ...(this.scopesSupported() && { scopesSupported: this.scopesSupported() }),
      clientIdMetadataDocuments: this.policy.clientIdMetadataDocuments,
    });
  }

  /**
   * RFC 7591 Dynamic Client Registration (OAUTH.md R2) — anonymous by spec;
   * 404 unless a registration operation is wired ({@link
   * getDynamicClientRegistration}). A thin HTTP adapter: validation, abuse
   * knobs (guard / cap / never-used GC), secret minting and persistence live
   * in `DynamicClientRegistration` (`@aooth/auth`). A `client_secret_post`
   * registration is echoed with its minted `client_secret` +
   * `client_secret_expires_at` — the ONE disclosure (only the hash is stored);
   * public (`"none"`) registrations carry neither field (RFC 7591 §3.2.1
   * requires them only when a secret is issued).
   */
  @Post("register")
  @Public()
  @RateLimit(AUTHZ_RATE_LIMITS["aooth.register"], { id: "aooth.register" })
  async register(
    @Body() body: unknown,
  ): Promise<ClientRegistrationSuccess | ClientRegistrationFailure | TokenError> {
    const res = useResponse(current());
    const registration = this.getDynamicClientRegistration();
    if (!registration) {
      res.status = 404;
      return { error: "not_found" };
    }
    // RFC 7591 §3.1: the registration request is a JSON document.
    const contentType = useHeaders(current())["content-type"] ?? "";
    if (!contentType.includes("application/json")) {
      res.status = 400;
      return {
        error: "invalid_client_metadata",
        error_description: "registration requests must be application/json",
      };
    }
    try {
      const client = await registration.register(body);
      res.setHeader("Cache-Control", "no-store"); // it can have a secret
      // §3.2.1: echo ALL registered metadata, including server-narrowed values
      // (e.g. an unsupported requested grant that was intersected away) — the
      // echo of the narrowed set IS the contract the client must honor.
      res.status = 201;
      return {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(client.createdAt / 1000),
        ...(client.clientSecret !== undefined && {
          client_secret: client.clientSecret,
          // §3.2.1: REQUIRED alongside client_secret — echoed from core, which
          // owns the secret's lifecycle (0 ⇒ never expires).
          client_secret_expires_at: client.clientSecretExpiresAt,
        }),
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: client.tokenEndpointAuthMethod,
        grant_types: client.grantTypes,
        response_types: client.responseTypes,
        ...(client.clientName !== undefined && { client_name: client.clientName }),
        ...(client.scope !== undefined && { scope: client.scope }),
      };
    } catch (e) {
      if (e instanceof ClientRegistrationError) {
        res.status = 400;
        return { error: e.code, error_description: e.message };
      }
      // A guard/store fault is a server problem, never a metadata problem.
      res.status = 500;
      return { error: "server_error" };
    }
  }

  /** The signer's public JWKS (Tier 2). 404 when no signer is wired. */
  @Get("jwks")
  @Public()
  jwks(): Promise<Awaited<ReturnType<IdTokenSigner["jwks"]>>> | TokenError {
    const res = useResponse(current());
    const signer = this.getIdTokenSigner();
    if (!signer) {
      res.status = 404;
      return { error: "not_found" };
    }
    return signer.jwks();
  }

  /** {@link getIssuer} as every document and answer spells it. */
  private canonicalIssuer(): string | undefined {
    const issuer = this.getIssuer();
    return issuer ? canonicalizeIssuer(issuer) : undefined;
  }

  /** Fail soft: 302 the validated client redirect with an `?error=` (+ echoed `state`, `iss`). */
  protected redirectError(redirectUri: string, error: string, state: string | undefined): string {
    const res = useResponse(current());
    res.status = 302;
    res.setHeader(
      "Location",
      authzRedirectUrl(redirectUri, { error, state, iss: this.canonicalIssuer() }),
    );
    return "";
  }
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** RFC 6749 `expires_in`: whole seconds from now until `expiresAt`, floored at 0. */
function expiresInSeconds(expiresAt: number): number {
  return Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
}
