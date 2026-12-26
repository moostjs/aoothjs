import { isIP } from "node:net";

import { AuthError } from "../errors";
import { AuthorizeError } from "./authz-errors";
import { fetchClientDocument } from "./client-document-fetch";
import type { AuthenticateClientArgs, ClientRedirectPolicy, ResolvedClient } from "./client-policy";
import { validateClientRegistration } from "./client-registration";
import { isPlainAddress } from "./resource-indicator";
import {
  resolveSelfDescribedClient,
  type SelfDescribedClient,
  type SelfDescribedClientGrant,
} from "./self-described-client";
import type { TokenPolicy } from "./token-policy";

export interface DocumentClientPolicyOptions {
  /**
   * The hosts whose clients are accepted: exact names (`"assistant.example"`),
   * no port and no wildcard. A `client_id` on any other host is refused, and
   * nothing is fetched from there. List only hosts where strangers cannot put a
   * file of their own: whoever can is a client of that host.
   */
  hosts: string[];
  /**
   * What a grant mints. Default: a `dynamic-session` access token with a 30-day
   * TTL. Its `refresh` counts only for a client whose document has the grant
   * type `refresh_token`, or no grant types.
   */
  tokenPolicy?: TokenPolicy;
  /**
   * Server-side scope allow-list: the granted scope is `requested ∩
   * allowedScopes`. Omit to grant what is asked for. Not enforced by the
   * library, see `DynamicClientPolicyOptions.allowedScopes`.
   */
  allowedScopes?: string[];
  /**
   * Refuse a client that does not name the server it wants a token for. Default
   * `true`, see `DynamicClientPolicyOptions.requireResource`.
   */
  requireResource?: boolean;
}

/** A document is used again for this long, then fetched anew. */
const FRESH_MS = 5 * 60_000;
/** Documents kept, the oldest leaves first. */
const MAX_DOCUMENTS = 100;
/** Requests per minute for one known client, and per host for all unknown ones. */
const MAX_FETCHES_PER_MINUTE = 60;
const MAX_CLIENT_ID_LENGTH = 512;

const refused = (message: string) => new AuthorizeError("invalid_client", message);

/**
 * Policy for clients whose `client_id` is the https address of a document that
 * describes them (OAuth Client ID Metadata Documents): `client_name`,
 * `redirect_uris` and `grant_types` come from there, nobody registers. Off
 * unless composed, and only for the {@link DocumentClientPolicyOptions.hosts}.
 *
 * The address comes from an anonymous request, so the fetch is confined: a
 * listed host, a public IP address, no redirect, a few seconds, a few KB, and a
 * bounded number per minute. See `fetchClientDocument`.
 *
 * Only `/authorize` reads the document. The token endpoint asks no more than
 * whether the host is still listed: a document that cannot be reached, or that
 * has changed, stops new grants and never an existing one.
 */
export class DocumentClientPolicy implements ClientRedirectPolicy {
  private readonly hosts: ReadonlySet<string>;
  private readonly grant: SelfDescribedClientGrant;
  /** Kept in this process only: whoever does not have a document fetches it. */
  private readonly documents = new Map<string, { client: SelfDescribedClient; until: number }>();
  private readonly fetching = new Map<string, Promise<SelfDescribedClient>>();
  private minute = 0;
  private readonly fetches = new Map<string, number>();

  constructor(opts: DocumentClientPolicyOptions) {
    for (const host of opts.hosts) assertHostName(host);
    this.hosts = new Set(opts.hosts);
    this.grant = opts;
  }

  /** Read by the discovery documents. */
  get clientIdMetadataDocuments(): boolean {
    return this.hosts.size > 0;
  }

  /** Whether `clientId` is the address of a document on a listed host. */
  hasClient(clientId: string): boolean {
    return this.listedHost(clientId) !== undefined;
  }

  async resolveClient(args: {
    clientId?: string;
    redirectUri: string;
    scope?: string;
  }): Promise<ResolvedClient> {
    const { clientId = "" } = args;
    const host = this.listedHost(clientId);
    if (host === undefined) throw refused("unknown client");
    return resolveSelfDescribedClient(await this.clientOf(clientId, host), args, this.grant);
  }

  /** All these clients are public: PKCE and the refresh token are the binding. */
  authenticateClient({ clientId = "", clientSecret }: AuthenticateClientArgs): void {
    if (!this.hasClient(clientId)) throw refused("unknown client");
    if (clientSecret) throw refused("this client has no secret");
  }

  private listedHost(clientId: string): string | undefined {
    if (clientId.length > MAX_CLIENT_ID_LENGTH || clientId.includes("?")) return undefined;
    if (!isPlainAddress(clientId) || !URL.canParse(clientId)) return undefined;
    // Compared as text everywhere, so only the one normal spelling counts: no
    // capitals in the host, no default port. `host` has any other port.
    const { href, protocol, host, pathname } = new URL(clientId);
    if (href !== clientId || protocol !== "https:" || pathname === "/") return undefined;
    return this.hosts.has(host) ? host : undefined;
  }

  private async clientOf(clientId: string, host: string): Promise<SelfDescribedClient> {
    const known = this.documents.get(clientId);
    if (known && known.until > Date.now()) return known.client;
    const running = this.fetching.get(clientId);
    if (running) return await running;
    // A known client has a budget of its own: a stranger who asks for made-up
    // addresses of its host does not use it up.
    this.spend(known ? clientId : host);
    const fetching = this.load(clientId).finally(() => this.fetching.delete(clientId));
    this.fetching.set(clientId, fetching);
    return await fetching;
  }

  private async load(clientId: string): Promise<SelfDescribedClient> {
    let client: SelfDescribedClient;
    try {
      client = readClientDocument(await fetchClientDocument(clientId), clientId);
    } catch (error) {
      throw refused(`document of the client: ${(error as Error).message}`);
    }
    this.documents.delete(clientId); // to the end of the line
    this.documents.set(clientId, { client, until: Date.now() + FRESH_MS });
    if (this.documents.size > MAX_DOCUMENTS) {
      this.documents.delete(this.documents.keys().next().value!);
    }
    return client;
  }

  private spend(budget: string): void {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.fetches.clear();
    }
    const count = (this.fetches.get(budget) ?? 0) + 1;
    if (count > MAX_FETCHES_PER_MINUTE) throw refused("too many documents fetched this minute");
    this.fetches.set(budget, count);
  }
}

/** A mistake in the list must not turn into a host that nobody meant. */
function assertHostName(host: string): void {
  const isName = /^[a-z\d-]+(\.[a-z\d-]+)+$/u.test(host) && URL.canParse(`https://${host}`);
  // `1.2.3` is an IP address too, which the URL spells out.
  if (!isName || new URL(`https://${host}`).host !== host || isIP(host) !== 0) {
    throw new AuthError(
      "INVALID_CONFIG",
      `DocumentClientPolicy: "${host}" is no host name such as "assistant.example" (no scheme, port, path or wildcard)`,
    );
  }
}

/** What the document says, checked like a registration. Throws for one that will not do. */
function readClientDocument(body: unknown, clientId: string): SelfDescribedClient {
  const document = (typeof body === "object" ? body : null) as Record<string, unknown> | null;
  // It speaks for this address only: a file that somebody uploaded there does not.
  if (document?.client_id !== clientId) throw new Error("its client_id is not its address");
  if ("client_secret" in document) throw new Error("it has a client_secret, for all to read");
  const { token_endpoint_auth_methods_supported: methods } = document;
  const { redirectUris, grantTypes, clientName } = validateClientRegistration(
    {
      redirect_uris: document.redirect_uris,
      grant_types: document.grant_types,
      response_types: document.response_types,
      client_name: document.client_name,
      // The list counts before the single one: a client that can prove itself by
      // a key lists "none" for servers that do not ask for it.
      token_endpoint_auth_method: Array.isArray(methods)
        ? (methods.find((method) => method === "none") ?? "unsupported")
        : document.token_endpoint_auth_method,
    },
    { allowedTokenEndpointAuthMethods: ["none"], maxRedirectUris: Infinity },
  );
  return { clientId, redirectUris, grantTypes, ...(clientName !== undefined && { clientName }) };
}
