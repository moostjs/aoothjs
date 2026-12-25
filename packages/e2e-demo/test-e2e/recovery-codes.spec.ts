/**
 * Recovery codes in a real browser (RC-*): the list after a factor was set up,
 * a code in place of the factor, a new list, and a lost passkey.
 */
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";

import {
  clickAction,
  continuePastTotpQr,
  fillField,
  getEmails,
  loginViaUi,
  readFinishEnvelope,
  readTotpQrSecret,
  resetApp,
  submitForm,
  totp,
  USERS,
  waitForFormInput,
  wfUrl,
} from "./harness";
import { plugIn, withoutAutofill } from "./virtual-device";

const LOGIN_WF = "auth/login/flow";
const MANAGE_WF = "auth/add-mfa/flow";
const VARIANT = "recovery-codes";
const USE = "Use a recovery code";
const SAVED = "I have saved them";
const CODE = /^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/;
const { alice, grace } = USERS; // without a factor, and with an authenticator app
type User = { username: string; password: string };

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function account(request: APIRequestContext, { username }: User) {
  const res = await request.get(`/__test/user/${username}`);
  expect(res.status()).toBe(200);
  return (await res.json()) as {
    id: string;
    passkeys: { id: string }[];
    recoveryCodes: number;
  };
}
const codesLeft = async (request: APIRequestContext, user: User) =>
  (await account(request, user)).recoveryCodes;

/** The `security-alert` mails about recovery codes, oldest first. */
async function notices(request: APIRequestContext) {
  const sent = (await getEmails(request)).map((mail) => mail.metadata as Record<string, unknown>);
  return sent.filter((data) => String(data?.reason).startsWith("recovery-code"));
}

/** The codes on the form, as the user gets them with "Copy". */
async function copyCodes(page: Page): Promise<string[]> {
  await expect(page.getByText("Save your recovery codes")).toBeVisible();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await button(page, "Copy").click();
  await expect(button(page, "Copied")).toBeVisible();
  return (await page.evaluate(() => navigator.clipboard.readText())).split("\n");
}

async function typePassword(page: Page, user: User): Promise<void> {
  await page.goto(wfUrl(LOGIN_WF, VARIANT));
  await fillField(page, "username", user.username);
  await fillField(page, "password", user.password);
  await submitForm(page);
}

/** On a form that asks for the second factor. */
async function enterCode(page: Page, code: string): Promise<void> {
  await clickAction(page, USE);
  await expect(page.getByText("Each code works once", { exact: false })).toBeVisible();
  await fillField(page, "code", code);
  await submitForm(page);
}

async function expectSignedIn(page: Page): Promise<void> {
  const { data } = (await readFinishEnvelope(page)) as { data?: { accessToken?: string } };
  expect(data?.accessToken).toBeTruthy();
}

/** "Make new recovery codes" of grace, after the proof with the app. */
async function openListWithApp(page: Page, request: APIRequestContext): Promise<void> {
  await loginViaUi(page, grace);
  await page.goto(wfUrl(MANAGE_WF, VARIANT));
  await waitForFormInput(page, "code");
  const secret = await request.get(`/__test/totp-secret/${grace.username}`);
  await fillField(page, "code", totp(((await secret.json()) as { secret: string }).secret));
  await submitForm(page);
  await fillField(page, "operation", "recovery-codes");
  await submitForm(page);
}

async function makeCodes(page: Page, request: APIRequestContext): Promise<string[]> {
  await openListWithApp(page, request);
  const codes = await copyCodes(page);
  await button(page, SAVED).click();
  await expect(page.getByText("Workflow finished")).toBeVisible();
  return codes;
}

/** Use codes up without the browser. */
async function useUp(request: APIRequestContext, user: User, codes: string[]): Promise<void> {
  const headers = { "x-wf-variant": VARIANT };
  for (const code of codes) {
    const before = await codesLeft(request, user);
    let body: Record<string, unknown> = { wfid: LOGIN_WF };
    const { username, password } = user;
    for (const input of [
      { formData: { username, password } },
      { action: "useRecoveryCode" },
      { formData: { code } },
    ]) {
      const res = await request.post("/auth/trigger", { data: body, headers });
      body = { wfs: ((await res.json()) as { wfs: string }).wfs, input };
    }
    await request.post("/auth/trigger", { data: body, headers });
    expect(await codesLeft(request, user)).toBe(before - 1);
  }
}

test.describe("Recovery codes (RC)", () => {
  test.beforeEach(async ({ request }) => {
    await resetApp(request);
  });

  test("RC-01: a list with the first factor; one code signs in, once, and the owner hears of it", async ({
    page,
    request,
  }) => {
    await typePassword(page, alice);
    await fillField(page, "method", "totp");
    await submitForm(page);
    const secret = await readTotpQrSecret(page);
    await continuePastTotpQr(page);
    await fillField(page, "code", totp(secret));
    await submitForm(page);

    const codes = await copyCodes(page);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(CODE);
    // They count from the click on.
    expect(await codesLeft(request, alice)).toBe(0);
    await button(page, SAVED).click();
    await expectSignedIn(page);
    expect(await codesLeft(request, alice)).toBe(10);
    // It came with the first factor: no mail.
    expect(await notices(request)).toEqual([]);

    await typePassword(page, alice);
    await enterCode(page, codes[4].toLowerCase().replaceAll("-", " "));
    await expectSignedIn(page);
    expect(await notices(request)).toMatchObject([{ reason: "recovery-code-used", left: 9 }]);

    await typePassword(page, alice);
    await enterCode(page, codes[4]);
    await expect(page.getByText("Invalid code")).toBeVisible();
    expect(await codesLeft(request, alice)).toBe(9);
    // The form still works.
    await fillField(page, "code", codes[5]);
    await submitForm(page);
    await expectSignedIn(page);
  });

  // Needs `AsCopy` with `multiline` (@atscript/vue-aooth 0.1.249).
  test("RC-02: the codes stand one below the other, as text that can be printed", async ({
    page,
    request,
  }) => {
    await openListWithApp(page, request);
    const codes = await copyCodes(page);
    await expect(page.locator(".as-copy input")).toHaveCount(0);
    const text = page.getByRole("group", { name: "Recovery codes" });
    await expect(text).toBeVisible();
    expect(await text.textContent()).toBe(codes.join("\n"));
    await page.emulateMedia({ media: "print" });
    await expect(text).toBeVisible();
    await expect(page.locator(".as-copy button")).toBeHidden();
  });

  test("RC-03: a page closed before the click changes nothing", async ({ page, request }) => {
    await openListWithApp(page, request);
    await copyCodes(page);
    await typePassword(page, grace);
    await waitForFormInput(page, "code");
    await expect(button(page, USE)).toHaveCount(0);
    expect(await codesLeft(request, grace)).toBe(0);
    expect(await notices(request)).toEqual([]);
  });

  test("RC-04: new codes under Manage MFA: the old ones are refused, and the owner hears of it", async ({
    page,
    request,
  }) => {
    const old = await makeCodes(page, request);
    expect(await notices(request)).toMatchObject([{ reason: "recovery-codes-made" }]);

    await page.goto(wfUrl(MANAGE_WF, VARIANT));
    await enterCode(page, old[0]);
    await expect(page.getByText("Make new recovery codes (9 left)")).toBeVisible();
    await fillField(page, "operation", "recovery-codes");
    await submitForm(page);
    const fresh = await copyCodes(page);
    await button(page, SAVED).click();
    expect(await readFinishEnvelope(page)).toMatchObject({ data: { recoveryCodes: true } });
    expect((await notices(request)).map((data) => data.reason)).toEqual([
      "recovery-codes-made",
      "recovery-code-used",
      "recovery-codes-made",
    ]);

    await typePassword(page, grace);
    await enterCode(page, old[1]);
    await expect(page.getByText("Invalid code")).toBeVisible();
    await fillField(page, "code", fresh[0]);
    await submitForm(page);
    await expectSignedIn(page);
    expect(await codesLeft(request, grace)).toBe(9);
  });

  test("RC-05: the user hears that few are left, and that it was the last one", async ({
    page,
    request,
  }) => {
    const codes = await makeCodes(page, request);
    await useUp(request, grace, codes.slice(0, 6));
    await typePassword(page, grace);
    await enterCode(page, codes[6]);
    await expect(page.getByText("Unused recovery codes: 3.", { exact: false })).toBeVisible();
    await button(page, "Continue").click();
    await expectSignedIn(page);

    await useUp(request, grace, codes.slice(7, 9));
    await typePassword(page, grace);
    await enterCode(page, codes[9]);
    await expect(
      page.getByText("That was your last recovery code.", { exact: false }),
    ).toBeVisible();
    await button(page, "Continue").click();
    await expectSignedIn(page);

    await typePassword(page, grace);
    await waitForFormInput(page, "code");
    await expect(button(page, USE)).toHaveCount(0);
  });

  test("RC-06: the only passkey is lost: a code signs in, another one removes it, and the codes go along", async ({
    page,
    request,
  }) => {
    const device = await plugIn(page);
    await withoutAutofill(page);
    await loginViaUi(page, alice);
    await page.goto(wfUrl(MANAGE_WF, VARIANT));
    await waitForFormInput(page, "password");
    await fillField(page, "password", alice.password);
    await submitForm(page);
    await fillField(page, "method", "passkey");
    await submitForm(page);
    await button(page, "Create a passkey").click();
    const codes = await copyCodes(page);
    await button(page, SAVED).click();
    await expect(page.getByText("Workflow finished")).toBeVisible();
    await device.remove();

    await typePassword(page, alice);
    await expect(button(page, "Use a passkey")).toBeVisible();
    await enterCode(page, codes[0]);
    await expectSignedIn(page);

    await page.goto(wfUrl(MANAGE_WF, VARIANT));
    await enterCode(page, codes[1]);
    const [{ id }] = (await account(request, alice)).passkeys;
    await fillField(page, "operation", `remove:passkey:${id}`);
    await submitForm(page);
    await button(page, "Remove").click();
    await expect(page.getByText("Workflow finished")).toBeVisible();
    expect(await account(request, alice)).toMatchObject({ passkeys: [], recoveryCodes: 0 });
  });
});
