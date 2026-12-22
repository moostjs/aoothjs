import { createHash } from "node:crypto";

import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";
import {
  CompositeClientPolicy,
  LoopbackClientPolicy,
  RegisteredClientPolicy,
  type TokenPolicy,
} from "@aooth/auth/authz";
import { Controller, Inherit, Injectable } from "moost";
import { describe, expect, it } from "vite-plus/test";

import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
} from "./flow-utils";

// WHY: a personal access token or an OAuth client's token may carry less than
// the user's own authority. It must not be traded for more: not for a new
// full-authority grant (consent-only authorize), a new session (change
// password) or a new factor (add MFA). Those take an interactive session.

@Inherit()
@Injectable()
@Controller()
class ConsentOnlyWorkflow extends FlowWorkflow {
  protected override resolveAuthzReauthPolicy() {
    return { mode: "consent-only" as const };
  }
}

const CALLBACK = "http://127.0.0.1:9999/cb";
const CLIENT = "connector";
const VERIFIER = "verifier";

/** Token policies of the OAuth client (its token is minted by `/auth/token`). */
const clientTokens: Record<string, TokenPolicy> = {
  "an OAuth client's token": { ttl: 60_000, payload: { roles: ["reader"] } },
  "an OAuth client's token with a refresh grant": { refresh: { ttl: 600_000 } },
  "an OAuth client's token of a named kind": { kind: "mcp-session" },
};

async function boot(name: string) {
  const auth = new AuthCredential({
    store: new CredentialStoreMemory(),
    method: "token",
    accessTtl: 60_000,
  });
  const app = await prepareFlowApp({
    workflowClass: ConsentOnlyWorkflow,
    credential: auth,
    authorizationServer: new CompositeClientPolicy({
      loopback: new LoopbackClientPolicy(),
      registered: new RegisteredClientPolicy({
        clients: [
          {
            clientId: CLIENT,
            redirectUris: [CALLBACK],
            accessToken: true,
            tokenPolicy: clientTokens[name],
          },
        ],
      }),
    }),
  });
  const id = await app.seedUser("alice", "Password123!");
  let token = (await auth.issue(id, name === PAT ? { kind: "pat" } : {})).accessToken;
  if (clientTokens[name]) token = await clientToken(app, bearerOf(token));
  return { app, id, bearer: bearerOf(token) };
}

const bearerOf = (token: string) => ({ authorization: `Bearer ${token}` });
const PAT = "a personal access token";

const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;

/** Run `/auth/authorize` with a session and start the sign-in it redirects to. */
async function authorize(app: PreparedFlowApp, bearer: Record<string, string>, clientId?: string) {
  const query = new URLSearchParams({
    response_type: "code",
    redirect_uri: CALLBACK,
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
    ...(clientId !== undefined && { client_id: clientId }),
  });
  const at = await app.get(`/auth/authorize?${query.toString()}`, bearer);
  const authz = new URL(at.response!.headers.get("location")!, "http://x").searchParams.get(
    "authz",
  );
  const headers = { ...bearer, cookie: at.setCookies[0].split(";")[0] };
  return { headers, res: await app.start("auth/login/flow", headers, { formData: { authz } }) };
}

/** The access token a client gets for the consent of the signed-in user. */
async function clientToken(app: PreparedFlowApp, bearer: Record<string, string>): Promise<string> {
  const { res, headers } = await authorize(app, bearer, CLIENT);
  expect(formOf(res)).toBe("AuthorizeConsentForm");
  const done = await app.submit(res.body.wfs, { formData: {} }, headers);
  const issued = await app.post("/auth/token", {
    grant_type: "authorization_code",
    code: new URL(done.body.next!.action.target).searchParams.get("code"),
    code_verifier: VERIFIER,
    client_id: CLIENT,
  });
  expect(issued.status, JSON.stringify(issued.body)).toBe(200);
  return issued.body.access_token as string;
}

const FLOWS = [
  ["/auth/change-password", "auth/change-password/flow"],
  ["/auth/add-mfa", "auth/add-mfa/flow"],
] as const;

describe("the signed-in person's own session", () => {
  it("goes straight to consent, and opens the self-service flows", async () => {
    const { app, bearer } = await boot("session");
    expect(formOf((await authorize(app, bearer)).res)).toBe("AuthorizeConsentForm");
    for (const [path, wfid] of FLOWS) {
      const res = await app.post(path, { wfid }, bearer);
      expect(formOf(res), `${path}: ${JSON.stringify(res.body).slice(0, 200)}`).toBeDefined();
    }
  });
});

for (const name of [PAT, ...Object.keys(clientTokens)]) {
  describe(name, () => {
    it("does not skip the sign-in of an authorize run", async () => {
      const { app, bearer } = await boot(name);
      expect(formOf((await authorize(app, bearer)).res)).toBe("LoginCredentialsForm");
    });

    it("opens no self-service flow", async () => {
      const { app, bearer } = await boot(name);
      for (const [path, wfid] of FLOWS) {
        const res = await app.post(path, { wfid }, bearer);
        expect(res, path).toMatchObject({
          status: 403,
          body: { code: "AOOTH_SESSION_REQUIRED" },
        });
      }
    });
  });
}
