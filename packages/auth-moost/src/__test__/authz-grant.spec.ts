import { createHash } from "node:crypto";

import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";
import {
  CompositeClientPolicy,
  LoopbackClientPolicy,
  RegisteredClientPolicy,
} from "@aooth/auth/authz";
import { Controller, Inherit, Injectable } from "moost";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { AuthWfCtx, AuthzConsentAnswer, AuthzGrant } from "../workflow/auth-workflow.ctx";
import { ConsentWithChoice } from "./fixtures/consent-ext.as";
import { FlowWorkflow, prepareFlowApp } from "./flow-utils";

// WHY: only the person knows what an app may do with their account, and says so after
// the sign-in. The choice must reach every token of the connection, and only the choice.

const CALLBACK = "http://127.0.0.1:9999/cb";
const MINE = ["oslo", "bergen"];

let asked: AuthzConsentAnswer[];
let answer: ((of: AuthzConsentAnswer) => AuthzGrant | undefined) | undefined;
beforeEach(() => {
  asked = [];
  answer = undefined;
});

@Inherit()
@Injectable()
@Controller()
class ChoiceWorkflow extends FlowWorkflow {
  protected override resolveAuthzReauthPolicy() {
    return { mode: "consent-only" as const };
  }
  override async authzConsent(ctx: AuthWfCtx & { shops?: string[] }) {
    ctx.shops ??= MINE;
    return super.authzConsent(ctx);
  }
  protected override populatePublic(ctx: AuthWfCtx & { shops?: string[] }) {
    super.populatePublic(ctx);
    if (ctx.shops) Object.assign(ctx.public!, { shops: ctx.shops });
  }
  protected override async resolveAuthzGrant(ctx: AuthWfCtx, of: AuthzConsentAnswer) {
    asked.push(of);
    if (answer) return answer(of);
    const { access, shops } = of.input as unknown as ConsentWithChoice;
    if (!shops.length || !shops.every((shop: string) => MINE.includes(shop))) {
      throw this.throwPublic(ctx, of.wf, { errors: { shops: "Pick one of your shops" } });
    }
    return { payload: { access, shops }, scope: `orders:${access}` };
  }
}

async function boot() {
  const auth = new AuthCredential<Record<string, unknown>>({
    accessTtl: 3_600_000,
    store: new CredentialStoreMemory(),
  });
  const tokenPolicy = { payload: { access: "all", plan: "x" }, refresh: { ttl: 600_000 } };
  const app = await prepareFlowApp({
    workflowClass: ChoiceWorkflow,
    credential: auth,
    workflowOpts: { forms: { authzConsent: ConsentWithChoice } },
    authorizationServer: new CompositeClientPolicy({
      loopback: new LoopbackClientPolicy({ tokenPolicy }),
      registered: new RegisteredClientPolicy({
        clients: [
          {
            clientId: "helper",
            redirectUris: [CALLBACK],
            accessToken: true,
            scopes: ["orders:read", "orders:write"],
            tokenPolicy,
          },
        ],
      }),
    }),
  });
  const id = await app.seedUser("ana", "Password123!");
  const { accessToken } = await auth.issue(id);

  /** `/auth/authorize` up to the consent form; answers it with `formData`. */
  async function consent(clientId: string | undefined = "helper") {
    const query = new URLSearchParams({
      response_type: "code",
      redirect_uri: CALLBACK,
      code_challenge: createHash("sha256").update("verifier").digest("base64url"),
      code_challenge_method: "S256",
      ...(clientId && { client_id: clientId, scope: "orders:read orders:write" }),
    });
    const at = await app.get(`/auth/authorize?${query.toString()}`);
    const place = new URL(at.response!.headers.get("location")!, "http://x");
    const headers = {
      authorization: `Bearer ${accessToken}`,
      cookie: at.setCookies[0].split(";")[0],
    };
    let res = await app.start("auth/login/flow", headers, {
      formData: { authz: place.searchParams.get("authz") },
    });
    const form = res;
    const submit = async (formData: Record<string, unknown>) => {
      res = await app.submit(res.body.wfs, { formData }, headers);
      return res;
    };
    return { form, submit };
  }
  async function tokens(res: { body: any }, clientId: string | undefined = "helper") {
    const code = new URL(res.body.next.action.target as string).searchParams.get("code");
    const { body } = await app.post("/auth/token", {
      grant_type: "authorization_code",
      code,
      code_verifier: "verifier",
      ...(clientId && { client_id: clientId }),
    });
    return body as { access_token: string; refresh_token?: string; scope?: string };
  }
  return { app, auth, consent, tokens };
}

const GOOD = { confirmed: "yes", access: "read", shops: ["oslo"] };

describe("the user chooses on the consent form what an app may do", () => {
  it("the choice is on the token and on each renewed one, in place of the policy", async () => {
    const { app, auth, consent, tokens } = await boot();
    const { form, submit } = await consent();
    expect(form.body.inputRequired.context.public.shops).toEqual(MINE);
    const first = await tokens(await submit(GOOD));
    expect(first.scope).toBe("orders:read");
    const held = { access: "read", shops: ["oslo"], scope: "orders:read" };
    const of = async (token: string) => (await auth.validate(token)) as Record<string, unknown>;
    expect(await of(first.access_token)).toMatchObject(held);
    expect(await of(first.access_token)).not.toHaveProperty("plan");
    const next = await app.post("/auth/token", {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: "helper",
    });
    expect(next.body.scope).toBe("orders:read");
    expect(await of(next.body.access_token)).toMatchObject(held);
    expect(asked).toHaveLength(1);
    expect(asked[0].request).toMatchObject({
      clientId: "helper",
      scope: "orders:read orders:write",
      tokenPolicy: { payload: { access: "all" } },
    });
  });

  it("a refusal shows the form again, and approves nothing", async () => {
    const { consent, tokens, auth } = await boot();
    const { submit } = await consent();
    const refused = await submit({ ...GOOD, shops: ["rome"] });
    expect(refused.body.inputRequired.context.errors).toEqual({ shops: "Pick one of your shops" });
    expect(refused.body.next).toBeUndefined();
    const { access_token } = await tokens(await submit({ ...GOOD, access: "write" }));
    expect(await auth.validate(access_token)).toMatchObject({ access: "write" });
  });

  it("is not asked without a click, for a wrong choice and for a no", async () => {
    const { consent } = await boot();
    const { submit } = await consent();
    expect((await submit({ access: "read", shops: ["oslo"] })).body.inputRequired).toBeTruthy();
    expect((await submit({ ...GOOD, access: "all" })).body.inputRequired).toBeTruthy();
    expect(asked).toEqual([]);
  });

  it("a program without a client id gets the choice too", async () => {
    const { consent, tokens, auth } = await boot();
    const { submit } = await consent("");
    const { access_token } = await tokens(await submit(GOOD), "");
    expect(asked[0].request.clientId).toBeUndefined();
    expect(await auth.validate(access_token)).toMatchObject({ access: "read", shops: ["oslo"] });
  });

  it("without an answer all stays as the policy says; an empty scope grants none", async () => {
    const { consent, tokens, auth } = await boot();
    answer = () => undefined;
    const policy = await tokens(await (await consent()).submit(GOOD));
    expect(policy.scope).toBe("orders:read orders:write");
    expect(await auth.validate(policy.access_token)).toMatchObject({ access: "all", plan: "x" });
    answer = () => ({ payload: undefined, scope: "" });
    const none = await tokens(await (await consent()).submit(GOOD));
    expect(none).not.toHaveProperty("scope");
    expect(await auth.validate(none.access_token)).toMatchObject({ access: "all", scope: "" });
  });
});
