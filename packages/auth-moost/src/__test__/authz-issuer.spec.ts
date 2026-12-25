import { createHash } from "node:crypto";

import { Controller, Inherit, Injectable } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { AuthorizeController } from "../authz/authorize.controller";
import { CLICK, FlowWorkflow, prepareFlowApp } from "./flow-utils";

// WHY: a foreign server can publish a document of its own with OUR addresses in
// it. By `iss` (RFC 9207) the client sees that another server has answered, and
// does not hand our code to the one it asked.

const ISSUER = "https://shop.example/auth";
const CALLBACK = "http://127.0.0.1:9999/cb";
const PASSWORD = "Password123!";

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
  protected override getIssuer(): string {
    return `${ISSUER}/`;
  }
}

/** The answer to a client: the address the browser is sent back to. */
async function answer(
  authorizeController: typeof AuthorizeController,
  how: "approve" | "deny" | "error",
): Promise<Record<string, string>> {
  const app = await prepareFlowApp({
    workflowClass: NoMfaWorkflow,
    authorizationServer: true,
    authorizeController,
  });
  await app.seedUser("alice", PASSWORD);
  const query = new URLSearchParams({
    response_type: "code",
    redirect_uri: CALLBACK,
    state: "s",
    code_challenge: createHash("sha256").update("v").digest("base64url"),
    code_challenge_method: how === "error" ? "plain" : "S256",
  });
  const at = await app.get(`/auth/authorize?${query.toString()}`);
  let target = at.response!.headers.get("location")!;
  if (how !== "error") {
    const authz = new URL(target, "http://x").searchParams.get("authz");
    const headers = { cookie: at.setCookies[0].split(";")[0] };
    const login = await app.start("auth/login/flow", headers, { formData: { authz } });
    const formData = { username: "alice", password: PASSWORD };
    const consent = await app.submit(login.body.wfs, { formData }, headers);
    const done = await app.submit(
      consent.body.wfs,
      how === "deny" ? { action: "deny" } : CLICK,
      headers,
    );
    target = done.body.next.action.target;
  }
  expect(target.startsWith(`${CALLBACK}?`), target).toBe(true);
  return Object.fromEntries(new URL(target).searchParams);
}

describe("the answer to a client names this server", () => {
  it("with a code, a refusal of the user, and an error", async () => {
    expect(await answer(IssuerController, "approve")).toEqual({
      code: expect.any(String),
      state: "s",
      iss: ISSUER,
    });
    expect(await answer(IssuerController, "deny")).toEqual({
      error: "access_denied",
      state: "s",
      iss: ISSUER,
    });
    expect(await answer(IssuerController, "error")).toEqual({
      error: "invalid_request",
      state: "s",
      iss: ISSUER,
    });
  });

  it("the document promises it, with the same text", async () => {
    const app = await prepareFlowApp({
      authorizationServer: true,
      authorizeController: IssuerController,
    });
    const doc = await app.get("/auth/.well-known/oauth-authorization-server");
    expect(doc.body).toMatchObject({
      issuer: ISSUER,
      authorization_response_iss_parameter_supported: true,
    });
  });

  it("not while the issuer is unknown: the document is missing too", async () => {
    for (const how of ["approve", "deny", "error"] as const) {
      expect(await answer(AuthorizeController, how)).not.toHaveProperty("iss");
    }
  });
});
