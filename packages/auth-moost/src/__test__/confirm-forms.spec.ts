import { createHash } from "node:crypto";

import { AuthCredential, CredentialStoreMemory } from "@aooth/auth";
import { LoopbackClientPolicy } from "@aooth/auth/authz";
import { Controller, Inherit, Injectable } from "moost";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import type { AuthWorkflowOpts } from "../workflow/auth-workflow.opts";
import { OwnConsentForm } from "./fixtures/signup-username.as";
import { CLICK, type FlowResponse, FlowWorkflow, prepareFlowApp } from "./flow-utils";

// WHY: these forms had no field, so the server took ANY form data as a click.
// `<AsWfForm>` sends its `input` when it resumes a saved run: a foreign page
// that moved the window to `/login?authz=x` got the consent for its own app.

@Inherit()
@Injectable()
@Controller()
class ConfirmWorkflow extends FlowWorkflow {
  protected override resolveAuthzReauthPolicy() {
    return { mode: "consent-only" as const };
  }
  protected override resolveMfaPolicy() {
    return { mode: "disabled" as const, availableTransports: [], issuer: "Test" };
  }
  protected override resolveSessionPolicy(ctx: AuthWfCtx) {
    return ctx.authz ? {} : { concurrencyLimit: { max: 1, onLimit: "kickPrompt" as const } };
  }
  protected override resolveAlternateCredentials(ctx: AuthWfCtx) {
    return { ...(super.resolveAlternateCredentials(ctx) as object), magicLink: true } as never;
  }
}

const EMAIL = "alice@example.test";
const NO_CLICKS = [
  { formData: {} },
  { formData: { authz: "zz" } },
  { formData: { confirmed: "no" } },
  { formData: { confirmed: true } },
];
const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;

async function boot(forms?: AuthWorkflowOpts["forms"]) {
  const app = await prepareFlowApp({
    workflowClass: ConfirmWorkflow,
    credential: new AuthCredential({ store: new CredentialStoreMemory(), method: "token" }),
    authorizationServer: new LoopbackClientPolicy(),
    ...(forms && { workflowOpts: { forms } }),
  });
  const id = await app.seedUser(EMAIL, "Password123!", {
    mfa: { methods: [{ name: "email", value: EMAIL, confirmed: true }] },
  });
  return { app, id };
}

/** Send every form data that is no click; the same form must come back, without an error. */
async function refuseAll(
  submit: (wfs: string, input: object) => Promise<FlowResponse>,
  at: FlowResponse,
): Promise<string> {
  const form = formOf(at);
  let { wfs } = at.body;
  for (const input of NO_CLICKS) {
    const res = await submit(wfs, input);
    expect(formOf(res), `${JSON.stringify(input)}: ${JSON.stringify(res.body)}`).toBe(form);
    expect(res.body.inputRequired?.context?.errors).toBeUndefined();
    ({ wfs } = res.body);
  }
  return wfs;
}

/** A signed-in user is sent to the consent of an app by `/auth/authorize`. */
async function atConsent({ app, id }: Awaited<ReturnType<typeof boot>>) {
  const bearer = { authorization: `Bearer ${(await app.auth.issue(id)).accessToken}` };
  const query = new URLSearchParams({
    response_type: "code",
    redirect_uri: "http://127.0.0.1:9999/cb",
    code_challenge: createHash("sha256").update("v").digest("base64url"),
    code_challenge_method: "S256",
  });
  const at = await app.get(`/auth/authorize?${query.toString()}`, bearer);
  const target = new URL(at.response!.headers.get("location")!, "http://x");
  const headers = { ...bearer, cookie: at.setCookies[0].split(";")[0] };
  const formData = { authz: target.searchParams.get("authz") };
  return { headers, res: await app.start("auth/login/flow", headers, { formData }) };
}

describe("a form that only asks to go on needs the click", () => {
  it("the consent for another app", async () => {
    const booted = await boot();
    const { headers, res } = await atConsent(booted);
    expect(formOf(res)).toBe("AuthorizeConsentForm");
    const submit = (wfs: string, input: object) => booted.app.submit(wfs, input, headers);
    const wfs = await refuseAll(submit, res);
    const done = await submit(wfs, CLICK);
    expect(done.body.next?.action.target).toContain("code=");
  });

  it("a sign-in link, and ending the other sessions", async () => {
    const { app, id } = await boot();
    await app.auth.issue(id, { sessionId: "other" });
    const started = await app.start("auth/login/flow");
    const atForm = await app.submit(started.body.wfs, { action: "magicLink" });
    await app.submit(atForm.body.wfs, { formData: { identifier: EMAIL } });

    const landing = await app.submit(app.emails[0].token, {});
    expect(formOf(landing)).toBe("MagicLinkConfirmForm");
    const atLimit = await app.submit(await refuseAll(app.submit, landing), CLICK);
    expect(formOf(atLimit), JSON.stringify(atLimit.body)).toBe("ConcurrencyLimitForm");

    const wfs = await refuseAll(app.submit, atLimit);
    expect((await app.auth.listSessions(id)).map((s) => s.sessionId)).toEqual(["other"]);
    expect((await app.submit(wfs, CLICK)).body.finished).toBe(true);
    expect((await app.auth.listSessions(id)).map((s) => s.sessionId)).not.toContain("other");
  });

  it("a form of the app that cannot tell a click is an error, with the reason in the log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { res } = await atConsent(await boot({ authzConsent: OwnConsentForm }));
    const logged = log.mock.calls.flat().map(String).join("\n");
    log.mockRestore();
    expect(res.status).toBe(500);
    expect(logged).toContain("forms.authzConsent needs the hidden field of ConfirmForm");
  });
});
