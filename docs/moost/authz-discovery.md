---
description: The four documents and the one header by which an MCP connector finds your sign-in, and the two things that hide them - a single page app and CORS.
---

# Discovery Documents

A connector knows only the address of your MCP server. This is how it finds the sign-in:

1. It calls `/mcp` without a token, and gets a `401` with a header that names document 2.
2. The document about your **MCP server** says which server signs its users in.
3. The document about your **sign-in** has the addresses to register, to sign in, and to get a token.

`AuthorizeController` has the last one at `/auth/.well-known/oauth-authorization-server`. The connectors look for all of them at the root of your domain, where only your app can put them.

## The documents

```ts
// src/discovery.ts
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  Public,
} from "@aooth/auth-moost";
import { Get } from "@moostjs/event-http";
import { Controller } from "moost";
import { ORIGIN, SCOPES } from "./connectors";

const mcpServer = buildProtectedResourceMetadata({
  resource: `${ORIGIN}/mcp`,
  authorizationServers: [`${ORIGIN}/auth`],
  scopesSupported: SCOPES,
});

const signIn = buildAuthorizationServerMetadata({
  issuer: `${ORIGIN}/auth`,
  registrationEndpoint: `${ORIGIN}/auth/register`,
  scopesSupported: SCOPES,
});

@Public()
@Controller(".well-known")
export class DiscoveryController {
  @Get("oauth-protected-resource/mcp")
  @Get("oauth-protected-resource")
  mcpServer() {
    return mcpServer;
  }

  @Get("oauth-authorization-server/auth")
  @Get("oauth-authorization-server")
  signIn() {
    return signIn;
  }
}
```

- The first address of each pair is the one of the standard: the path of the server comes at the end. Some connectors ask only for the second one, so serve both.
- `issuer` must be the same text everywhere, without a slash at the end. Pass the same scopes as in `scopesSupported()` of your [controller](./authz-connectors), so that both documents say the same.
- `resource` must be on the origin of your `getIssuer()`, or in [`ownResources()`](./authz-tokens#own-resources). Else the sign-in ends with `invalid_target`. It ends so too if this document is missing: a connector reads there which server to name.
- If you accept [connectors that do not register](./authz-connectors#documents), add `clientIdMetadataDocuments: policy.clientIdMetadataDocuments` to `signIn`.
- If you also [sign in other services](./authz-service-sso), add `jwksUri: "https://shop.example/auth/jwks"`.

### Which server has answered {#iss}

When the browser goes back to the app, the address has `iss` beside `code` or `error`: your `getIssuer()` ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)). An app that talks to several servers compares it with the `issuer` from the document, and so notices a foreign server that sends its users to yours. The document promises `iss`, and an app may refuse an answer without it or with another text. So **override `getIssuer()` in your controller, with the same text as `issuer` above**.

## The header {#challenge}

```ts
// src/mcp.controller.ts
import { buildWwwAuthenticateBearerChallenge } from "@aooth/auth-moost";
import { All, HttpError } from "@moostjs/event-http";
import { MoostMcp } from "@moostjs/event-mcp";
import { useResponse } from "@wooksjs/event-http";
import { Controller, defineErrorInterceptor, Intercept, TInterceptorPriority } from "moost";
import { ORIGIN } from "./connectors";

const challenge = buildWwwAuthenticateBearerChallenge({
  resourceMetadataUrl: `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
});

const sayWhereToSignIn = defineErrorInterceptor((error) => {
  if (error instanceof HttpError && error.body.statusCode === 401) {
    useResponse().setHeader("www-authenticate", challenge);
  }
}, TInterceptorPriority.BEFORE_ALL);

@Controller()
export class McpController {
  constructor(private mcp: MoostMcp) {}

  @All("mcp")
  @Intercept(sayWhereToSignIn)
  handle() {
    return this.mcp.handle();
  }
}
```

`MoostMcp` offers methods of your controllers: [Tools for AI Assistants](./mcp-tools). With an MCP server of another kind, call that one here.

The guard refuses the request before your method runs. That is why the header is set in [an error interceptor](https://moost.org/moost/interceptor-hooks#give-all-errors-one-format), and why it needs the priority `BEFORE_ALL`. The builder makes quotes and line breaks in its values harmless.

Register both controllers, and check what a connector sees:

```bash
curl -i -X POST http://localhost:3000/mcp
curl http://localhost:3000/.well-known/oauth-protected-resource/mcp
```

```http
HTTP/1.1 401 Unauthorized
www-authenticate: Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"
```

## Two things that hide them

### A single page app {#spa}

::: warning Unknown addresses must not answer with your page
Many servers send `index.html` for every address that they do not know. A connector that asks for a document below `/.well-known/` then gets HTML with status `200`, takes it for the document, and gives up without a useful message. Answer everything below `/.well-known/` that you do not have with a `404`, before the rule for the page.
:::

The same counts for a proxy or a CDN in front that sends only `/api` and `/auth` to your server: `/.well-known/` must reach it too.

### CORS {#cors}

Most connectors call you from their own server. One that runs in the browser needs permission from yours. Give it for these addresses only:

```ts
// src/connector-cors.ts
import { httpKind } from "@moostjs/event-http";
import { useHeaders, useRequest, useResponse } from "@wooksjs/event-http";
import { current, defineBeforeInterceptor, eventTypeKey, TInterceptorPriority } from "moost";

const open = new Set(["/auth/register", "/auth/token", "/mcp"]);
const requestHeaders = "authorization, content-type, mcp-protocol-version, mcp-session-id";

export const connectorCors = defineBeforeInterceptor((reply) => {
  if (current().get(eventTypeKey) !== httpKind.name) return;
  const { method, url = "" } = useRequest();
  const path = url.split("?")[0];
  if (!open.has(path) && !path.includes("/.well-known/")) return;

  const response = useResponse().enableCors(); // for every site, without cookies
  response.setHeader("access-control-expose-headers", "www-authenticate");
  if (method === "OPTIONS" && useHeaders()["access-control-request-method"]) {
    response.setHeaders({
      "access-control-allow-methods": "GET, POST, DELETE",
      "access-control-allow-headers": requestHeaders,
    });
    reply("");
  }
}, TInterceptorPriority.BEFORE_ALL);
```

Put it first in `applyGlobalInterceptors()`. "For every site" is right here: browsers then hand over the answer only when no cookie was sent, so another site gets nothing with the session of your user. Never open the other routes below `/auth` like this.

`MoostMcp` itself refuses requests from web pages with a `403`. List the pages that may call your tools in its option `allowedOrigins`, such as `["https://chat.example.com"]`. If the route takes no cookies (`enableCookie: false`), you can allow every page with `allowedOrigins: "*"`: a page of a stranger has no token. [CORS](https://moost.org/webapp/headers#cors) on moost.org explains the rest.

## Next steps

- [Tools for AI Assistants](./mcp-tools)
- [MCP Connectors](./authz-connectors)
- [Limit What a Connector May Do](./authz-connector-access)
