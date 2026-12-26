import {
  type ClientRedirectPolicy,
  DynamicClientPolicy,
  DynamicClientRegistration,
  DynamicClientStoreMemory,
} from "@aooth/auth/authz";
import {
  Client,
  type OAuthClientInformationMixed,
  type OAuthTokens,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { All, Get, HttpError } from "@moostjs/event-http";
import { McpTool, MoostMcp } from "@moostjs/event-mcp";
import { useResponse } from "@wooksjs/event-http";
import {
  Controller,
  defineErrorInterceptor,
  Inherit,
  Injectable,
  Intercept,
  TInterceptorPriority,
} from "moost";
import { describe, expect, it } from "vite-plus/test";

import { Public, UserId } from "../auth.decorator";
import { AuthorizeController } from "../authz/authorize.controller";
import { requireGrantedScope } from "../authz/granted-scope";
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  buildWwwAuthenticateBearerChallenge,
} from "../index";
import { CLICK, FlowWorkflow, prepareFlowApp, quietLogger } from "./flow-utils";
import { textOf } from "./mcp-utils";

// The official client against the code of the docs: it knows the address of the
// tools alone, and finds the sign-in, gets a token and asks for more scopes.

const ORIGIN = "https://shop.example";
const PASSWORD = "Password123!";
const SCOPES = ["orders:read", "orders:write"];
const DOCUMENT = "https://assistant.example/client.json";
const resourceMetadataUrl = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;
const clients = new DynamicClientStoreMemory();
const tokenPolicy = { kind: "mcp-session", ttl: 60_000, refresh: {} };
const registers = new DynamicClientPolicy({ store: clients, allowedScopes: SCOPES, tokenPolicy });
/** `DocumentClientPolicy` without the request for the document. */
const knownByDocument: ClientRedirectPolicy = {
  resolveClient: ({ redirectUri, scope }) => ({
    clientId: DOCUMENT,
    clientName: "Assistant",
    redirectUri,
    tokenPolicy,
    ...(scope !== undefined && { scope }),
  }),
};

@Inherit()
@Controller("auth")
class ShopAuthorizeController extends AuthorizeController {
  protected override getIssuer() {
    return `${ORIGIN}/auth`;
  }
  protected override getDynamicClientRegistration() {
    return new DynamicClientRegistration({ store: clients });
  }
}

/** What the documents say: the scopes to ask for at first, and the kind of the client. */
let offer: { scopesSupported: string[]; clientIdMetadataDocuments: boolean };

@Public()
@Controller(".well-known")
class DiscoveryController {
  @Get("oauth-protected-resource/mcp")
  mcpServer() {
    return buildProtectedResourceMetadata({
      resource: `${ORIGIN}/mcp`,
      authorizationServers: [`${ORIGIN}/auth`],
      scopesSupported: offer.scopesSupported,
    });
  }
  @Get("oauth-authorization-server/auth")
  signIn() {
    return buildAuthorizationServerMetadata({
      issuer: `${ORIGIN}/auth`,
      registrationEndpoint: `${ORIGIN}/auth/register`,
      ...offer,
    });
  }
}

const challenge = buildWwwAuthenticateBearerChallenge({ resourceMetadataUrl });
const sayWhereToSignIn = defineErrorInterceptor((error) => {
  if (error instanceof HttpError && error.body.statusCode === 401) {
    useResponse().setHeader("www-authenticate", challenge);
  }
}, TInterceptorPriority.BEFORE_ALL);

@Controller()
class McpController {
  constructor(private readonly mcp: MoostMcp) {}
  @All("mcp")
  @Intercept(sayWhereToSignIn)
  handle() {
    return this.mcp.handle();
  }
}

@Controller()
class OrderTools {
  @McpTool("find_orders", { scope: "orders:read" })
  find(@UserId() userId: string) {
    return userId;
  }
  @McpTool("change_order", { scope: "orders:write" })
  change(@UserId() userId: string) {
    return userId;
  }
}

@Inherit()
@Injectable()
@Controller()
class NoMfaWorkflow extends FlowWorkflow {
  protected override resolveMfaPolicy() {
    return { mode: "disabled" as const, availableTransports: [], issuer: "Test" };
  }
}

/** What an assistant keeps about a server. */
class Assistant {
  readonly redirectUrl = "https://assistant.example/callback";
  readonly clientMetadataUrl = DOCUMENT;
  readonly clientMetadata = {
    client_name: "Assistant",
    redirect_uris: [this.redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "none",
  };
  asked: URL[] = [];
  private client?: OAuthClientInformationMixed;
  private saved?: OAuthTokens;
  private verifier = "";
  clientInformation = () => this.client;
  saveClientInformation = (client: OAuthClientInformationMixed) => void (this.client = client);
  tokens = () => this.saved;
  saveTokens = (tokens: OAuthTokens) => void (this.saved = tokens);
  redirectToAuthorization = (url: URL) => void this.asked.push(url);
  saveCodeVerifier = (verifier: string) => void (this.verifier = verifier);
  codeVerifier = () => this.verifier;
}

async function start(policy: ClientRedirectPolicy) {
  const app = await prepareFlowApp({
    workflowClass: NoMfaWorkflow,
    authorizationServer: policy,
    authorizeController: ShopAuthorizeController,
    extraControllers: [DiscoveryController, McpController, OrderTools],
    logger: { ...quietLogger, trace() {} },
    setup: (moost) => {
      const requireScope = requireGrantedScope({ resourceMetadataUrl });
      moost.adapter(new MoostMcp({ name: "Shop", requireScope }));
    },
  });
  const ana = await app.seedUser("ana", PASSWORD);
  const assistant = new Assistant();
  const newTransport = () =>
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      authProvider: assistant,
      fetch: async (url, init) => {
        const { pathname, search } = new URL(url);
        return (await app.http.request(pathname + search, init))!;
      },
    });
  /** The user signs in at the address that the assistant opened last, and agrees. */
  const signIn = async () => {
    const url = assistant.asked.at(-1)!;
    const at = await app.get(url.pathname + url.search);
    const login = new URL(at.response!.headers.get("location")!, ORIGIN);
    const headers = { cookie: at.setCookies[0].split(";")[0] };
    const formData = { authz: login.searchParams.get("authz") };
    const first = await app.start("auth/login/flow", headers, { formData });
    const credentials = { formData: { username: "ana", password: PASSWORD } };
    const consent = await app.submit(first.body.wfs, credentials, headers);
    const done = await app.submit(consent.body.wfs, CLICK, headers);
    return new URL(done.body.next.action.target).searchParams;
  };
  /** Connects without a token, signs in, connects again. */
  const connect = async () => {
    const unknown = newTransport();
    const connecting = new Client({ name: "a", version: "1.0.0" }).connect(unknown);
    await expect(connecting).rejects.toThrow(UnauthorizedError);
    await unknown.finishAuth(await signIn());
    const transport = newTransport();
    const client = new Client({ name: "a", version: "1.0.0" });
    await client.connect(transport);
    return { client, transport };
  };
  const askedFor = () => assistant.asked.at(-1)!.searchParams.get("scope");
  return { ana, assistant, signIn, connect, askedFor };
}

describe("an assistant that knows the address of the tools alone", () => {
  it("registers, signs in and calls the tools", async () => {
    offer = { scopesSupported: SCOPES, clientIdMetadataDocuments: false };
    const { ana, assistant, connect, askedFor } = await start(registers);
    const { client } = await connect();
    expect(askedFor()).toBe("orders:read orders:write");
    expect(assistant.asked[0].searchParams.get("resource")).toBe(`${ORIGIN}/mcp`);
    expect(textOf(await client.callTool({ name: "change_order" }))).toBe(ana);
    expect(assistant.asked).toHaveLength(1);
    await client.close();
  });

  it.each([
    ["registered with fewer", registers, false],
    ["has a document", knownByDocument, true],
  ] as const)(
    "asks for one more scope when a tool needs it, and keeps those it has: %s",
    async (_, policy, clientIdMetadataDocuments) => {
      offer = { scopesSupported: ["orders:read"], clientIdMetadataDocuments };
      const { ana, connect, signIn, askedFor } = await start(policy);
      const { client, transport } = await connect();
      expect(askedFor()).toBe("orders:read");
      expect(textOf(await client.callTool({ name: "find_orders" }))).toBe(ana);

      await expect(client.callTool({ name: "change_order" })).rejects.toThrow(UnauthorizedError);
      expect(askedFor()).toBe("orders:read orders:write");
      await transport.finishAuth(await signIn());
      expect(textOf(await client.callTool({ name: "change_order" }))).toBe(ana);
      expect(textOf(await client.callTool({ name: "find_orders" }))).toBe(ana);
      await client.close();
    },
  );
});
