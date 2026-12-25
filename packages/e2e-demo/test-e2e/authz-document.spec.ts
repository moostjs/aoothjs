/**
 * A connector that does not register: its `client_id` is the https address of a
 * document about it (OAuth Client ID Metadata Documents). Discovery offers it →
 * the browser opens `/auth/authorize` with that address → the consent names the
 * host of the address, and where the access goes → the code redeems, the token
 * unlocks `/mcp`, and it refreshes.
 */
import { createHash, randomBytes } from "node:crypto";

import { expect, test } from "@playwright/test";

import { fillField, resetApp, submitForm, USERS, waitForConsent } from "./harness";

const CLIENT_ID = "https://assistant.example/client.json";

test.beforeEach(async ({ request }) => {
  await resetApp(request);
});

test("AUTHZ-DOC-01: a client known by its document signs in, unlocks /mcp and refreshes", async ({
  page,
  request,
  baseURL,
}) => {
  const origin = baseURL ?? "http://localhost:3001";
  for (const path of [
    "/auth/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/auth",
    "/auth/.well-known/openid-configuration",
  ]) {
    const doc = (await (await request.get(`${origin}${path}`)).json()) as Record<string, unknown>;
    expect(doc.client_id_metadata_document_supported, path).toBe(true);
  }

  const redirectUri = `${origin}/__test/oidc-callback`;
  const codeVerifier = randomBytes(32).toString("base64url");
  const authorizeUrl = (clientId: string, redirect = redirectUri) =>
    `${origin}/auth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      scope: "read",
      code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: `${origin}/mcp`,
    }).toString()}`;

  // Not a listed host, not an address in the document: a plain 400.
  for (const url of [
    authorizeUrl("https://evil.example/client.json"),
    authorizeUrl(CLIENT_ID, "https://evil.example/callback"),
  ]) {
    const refused = await request.get(url, { maxRedirects: 0, failOnStatusCode: false });
    expect(refused.status()).toBe(400);
  }

  await page.goto(authorizeUrl(CLIENT_ID));
  await fillField(page, "username", USERS.alice.username);
  await fillField(page, "password", USERS.alice.password);
  await submitForm(page);
  await waitForConsent(page);
  await expect(page.getByText("wants to sign in to your account", { exact: false })).toContainText(
    `“Order helper” (assistant.example) wants to sign in to your account. ` +
      `The access goes to a program on this computer (${new URL(origin).host}).`,
  );
  await submitForm(page);
  await page.waitForURL(/\/__test\/oidc-callback\?/u, { timeout: 15_000 });

  const redeem = async (grant: Record<string, string>) => {
    const res = await request.post(`${origin}/auth/token`, {
      form: { client_id: CLIENT_ID, ...grant },
    });
    expect(res.status()).toBe(200);
    const tokens = (await res.json()) as { access_token: string; refresh_token: string };
    const mcp = await request.post(`${origin}/mcp`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(mcp.status()).toBe(200);
    return tokens;
  };
  const { refresh_token } = await redeem({
    grant_type: "authorization_code",
    code: new URL(page.url()).searchParams.get("code")!,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
  });
  await redeem({ grant_type: "refresh_token", refresh_token });
});
