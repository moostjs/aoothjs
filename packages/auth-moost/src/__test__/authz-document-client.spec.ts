import { createHash, generateKeyPairSync } from "node:crypto";

import {
  AuthorizeError,
  type ClientRedirectPolicy,
  DocumentClientPolicy,
  IdTokenSigner,
} from "@aooth/auth/authz";
import { Controller, Inherit, Injectable } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { AuthorizeController } from "../authz/authorize.controller";
import { CLICK, FlowWorkflow, prepareFlowApp, quietLogger } from "./flow-utils";

// A client whose `client_id` is the address of a document about it.

const ISSUER = "https://shop.example/auth";
const CLIENT = "https://assistant.example/client.json";
const PASSWORD = "Password123!";
const keys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const signer = new IdTokenSigner({ issuer: ISSUER, kid: "1", ...keys });

@Inherit()
@Injectable()
@Controller()
class NoMfaWorkflow extends FlowWorkflow {
  protected override resolveMfaPolicy() {
    return { mode: "disabled" as const, availableTransports: [], issuer: "Test" };
  }
}

@Inherit()
@Controller("auth")
class IssuerController extends AuthorizeController {
  protected override getIdTokenSigner() {
    return signer;
  }
}

const boot = (authorizationServer: ClientRedirectPolicy, warnings: string[] = []) =>
  prepareFlowApp({
    workflowClass: NoMfaWorkflow,
    authorizationServer,
    authorizeController: IssuerController,
    logger: { ...quietLogger, trace() {}, warn: (text: unknown) => warnings.push(String(text)) },
  });

const authorizeQuery = (redirectUri: string) =>
  new URLSearchParams({
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update("v").digest("base64url"),
    code_challenge_method: "S256",
  }).toString();

describe("a client known by its document", () => {
  // The document is read here: `DocumentClientPolicy` has its own specs.
  const documentRead: ClientRedirectPolicy = {
    resolveClient: ({ clientId, redirectUri }) => ({
      clientId,
      clientName: "Order helper",
      redirectUri,
      tokenPolicy: { kind: "mcp-session" },
    }),
  };

  it("the consent names the host of its client_id, and where the access goes", async () => {
    const app = await boot(documentRead);
    await app.seedUser("alice", PASSWORD);
    const consent = async (redirectUri: string) => {
      const at = await app.get(`/auth/authorize?${authorizeQuery(redirectUri)}`);
      const authz = new URL(at.response!.headers.get("location")!, "http://x").searchParams.get(
        "authz",
      );
      const headers = { cookie: at.setCookies[0].split(";")[0] };
      const login = await app.start("auth/login/flow", headers, { formData: { authz } });
      const formData = { username: "alice", password: PASSWORD };
      const form = await app.submit(login.body.wfs, { formData }, headers);
      const shown = form.body.inputRequired?.context?.public?.authz;
      return { shown, approve: () => app.submit(form.body.wfs, CLICK, headers) };
    };
    const { shown, approve } = await consent("http://localhost:8787/callback");
    expect(shown).toEqual({
      clientName: "Order helper",
      clientHost: "assistant.example",
      redirectHost: "localhost:8787",
    });
    const code = new URL((await approve()).body.next.action.target).searchParams.get("code")!;
    const token = await app.post("/auth/token", {
      grant_type: "authorization_code",
      code,
      code_verifier: "v",
      client_id: CLIENT,
    });
    expect(token.status, JSON.stringify(token.body)).toBe(200);
  });

  it("both documents of the server offer it, only while a host is listed", async () => {
    for (const hosts of [["assistant.example"], []]) {
      const app = await boot(new DocumentClientPolicy({ hosts }));
      for (const name of ["oauth-authorization-server", "openid-configuration"]) {
        const { body } = await app.get(`/auth/.well-known/${name}`);
        expect(body.issuer).toBe(ISSUER);
        const offered = hosts.length > 0 ? true : undefined;
        expect(body.client_id_metadata_document_supported, name).toBe(offered);
      }
    }
  });

  it("a refusal says nothing to the client: a plain 400, never a redirect", async () => {
    const app = await boot({
      resolveClient: () => {
        throw new AuthorizeError("invalid_client", "document of the client: the answer is 404");
      },
    });
    const res = await app.get(`/auth/authorize?${authorizeQuery("https://assistant.example/cb")}`);
    expect(res).toMatchObject({ status: 400, body: "invalid request" });
    expect(res.response!.headers.get("location")).toBeNull();
  });
});
