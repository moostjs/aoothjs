/**
 * Passkeys in a real browser (PK-*): Chromium's virtual authenticator makes and
 * uses the keys, the bundled forms and `AsPasskey` ask for them, and the demo
 * server checks the answers.
 */
import type { APIRequestContext, CDPSession, Page, Request } from "@playwright/test";
import { expect, test } from "@playwright/test";

import {
  clickAction,
  fillField,
  getEmails,
  loginViaUi,
  readFinishEnvelope,
  resetApp,
  submitForm,
  USERS,
  waitForFormInput,
  wfUrl,
} from "./harness";

const LOGIN_WF = "auth/login/flow";
const MANAGE_WF = "auth/add-mfa/flow";
const REFUSED = "This passkey was not accepted. Please try again.";
const SIGN_IN = "Sign in with a passkey";
const CREATE = "Create a passkey";
const alice = USERS.alice;

/** A device of the user, as far as the browser can tell. */
interface Device {
  /** Take the device away, with its passkeys. */
  remove(): Promise<void>;
  /** Whether the user can prove who they are (fingerprint, face, PIN). */
  setUserVerified(ok: boolean): Promise<void>;
  passkeys(): Promise<{ credentialId: string }[]>;
}

const sessions = new WeakMap<Page, Promise<CDPSession>>();
function devtools(page: Page): Promise<CDPSession> {
  let session = sessions.get(page);
  if (!session) {
    session = page
      .context()
      .newCDPSession(page)
      .then(async (cdp) => {
        await cdp.send("WebAuthn.enable");
        return cdp;
      });
    sessions.set(page, session);
  }
  return session;
}

async function plugIn(page: Page): Promise<Device> {
  const cdp = await devtools(page);
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return {
    remove: () => cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }) as never,
    setUserVerified: (isUserVerified) =>
      cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified }) as never,
    passkeys: async () =>
      (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials,
  };
}

/**
 * The virtual device answers a waiting autofill by itself, at once. A test that
 * presses the button says that this browser has no autofill for passkeys.
 */
async function withoutAutofill(page: Page): Promise<void> {
  await page.addInitScript(() => {
    PublicKeyCredential.isConditionalMediationAvailable = () => Promise.resolve(false);
  });
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function passkeysOf(request: APIRequestContext, username: string = alice.username) {
  const res = await request.get(`/__test/user/${username}`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { passkeys: { id: string; name: string }[] }).passkeys;
}

/** Whose session the page has. */
async function signedInAs(page: Page): Promise<string> {
  const envelope = (await readFinishEnvelope(page)) as {
    data?: { userId?: string; accessToken?: string };
  };
  expect(envelope.data?.accessToken).toBeTruthy();
  return envelope.data!.userId!;
}

async function userId(request: APIRequestContext, username: string = alice.username) {
  return ((await (await request.get(`/__test/user/${username}`)).json()) as { id: string }).id;
}

/** On the menu or the first list of "Manage MFA", after the proof with the password. */
async function openManageWithPassword(page: Page): Promise<void> {
  await page.goto(wfUrl(MANAGE_WF));
  await waitForFormInput(page, "password");
  await fillField(page, "password", alice.password);
  await submitForm(page);
}

/** The first passkey of alice, added under "Manage MFA". */
async function addFirstPasskey(page: Page, name = "My laptop"): Promise<void> {
  await loginViaUi(page, alice);
  await openManageWithPassword(page);
  await fillField(page, "method", "passkey");
  await submitForm(page);
  await fillField(page, "name", name);
  await button(page, CREATE).click();
  await expect(page.getByText("Workflow finished")).toBeVisible();
}

async function typePassword(page: Page, variant?: string): Promise<void> {
  await page.goto(wfUrl(LOGIN_WF, variant));
  await fillField(page, "username", alice.username);
  await fillField(page, "password", alice.password);
  await submitForm(page);
}

/** The answers of a passkey that the page sends from now on. */
function answersOf(page: Page): Request[] {
  const sent: Request[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.postData()?.includes("clientDataJSON")) sent.push(req);
  });
  return sent;
}

const challengeOf = (req: Request): string => {
  const { passkey } = req.postDataJSON().input.formData as { passkey: string };
  const { clientDataJSON } = JSON.parse(passkey).response as { clientDataJSON: string };
  return JSON.parse(Buffer.from(clientDataJSON, "base64url").toString()).challenge as string;
};

test.describe("Passkeys (PK)", () => {
  test.beforeEach(async ({ request }) => {
    await resetApp(request);
  });

  test("PK-01: add one under Manage MFA, sign out, sign in with the button", async ({
    page,
    request,
  }) => {
    const device = await plugIn(page);
    await withoutAutofill(page);
    await addFirstPasskey(page, "My laptop");
    expect(await readFinishEnvelope(page)).toMatchObject({
      data: { added: true, method: "passkey" },
    });
    expect((await passkeysOf(request)).map((p) => p.name)).toEqual(["My laptop"]);
    expect(await device.passkeys()).toHaveLength(1);
    // The owner reads of it.
    expect((await getEmails(request)).at(-1)).toMatchObject({
      metadata: { reason: "passkey-added", name: "My laptop" },
    });

    await page.goto(wfUrl(LOGIN_WF));
    await button(page, SIGN_IN).click();
    expect(await signedInAs(page)).toBe(await userId(request));
  });

  test("PK-02: the form to add one has no submit button, and Enter in the name sends nothing", async ({
    page,
  }) => {
    await loginViaUi(page, alice);
    await openManageWithPassword(page);
    await fillField(page, "method", "passkey");
    await submitForm(page);
    await expect(button(page, CREATE)).toBeVisible();
    await expect(page.locator("form button[type=submit]")).toHaveCount(0);
    const posts: string[] = [];
    page.on("request", (req) => void (req.method() === "POST" && posts.push(req.url())));
    await page.locator('[name="name"]').fill("Phone");
    await page.locator('[name="name"]').press("Enter");
    await expect(button(page, CREATE)).toBeVisible();
    expect(posts).toEqual([]);
  });

  test("PK-03: sign in by the autofill of the user name", async ({ page, request }) => {
    await plugIn(page);
    await addFirstPasskey(page);
    await page.goto(wfUrl(LOGIN_WF));
    // Nothing is pressed: the browser's list has one entry, and the device takes it.
    expect(await signedInAs(page)).toBe(await userId(request));
  });

  test("PK-04: a passkey as the second factor after the password", async ({ page, request }) => {
    await plugIn(page);
    await withoutAutofill(page);
    await addFirstPasskey(page);
    await typePassword(page, "passkey-mfa");
    await expect(button(page, "Use a passkey")).toBeVisible();
    await expect(page.locator("form button[type=submit]")).toHaveCount(0);
    await button(page, "Use a passkey").click();
    expect(await signedInAs(page)).toBe(await userId(request));
  });

  test("PK-05: an account whose only factor is a passkey is asked for it, also where the policy does not list passkeys", async ({
    page,
    request,
  }) => {
    await plugIn(page);
    await withoutAutofill(page);
    await addFirstPasskey(page);
    await typePassword(page, "mfa-totp");
    await button(page, "Use a passkey").click();
    expect(await signedInAs(page)).toBe(await userId(request));
  });

  test("PK-06: the offer after a sign-in adds one, and is not made again", async ({
    page,
    request,
  }) => {
    await plugIn(page);
    await withoutAutofill(page);
    await typePassword(page, "passkey-offer");
    await expect(page.getByText("Sign in faster next time")).toBeVisible();
    await button(page, CREATE).click();
    expect(await signedInAs(page)).toBe(await userId(request));
    expect(await passkeysOf(request)).toHaveLength(1);

    await page.goto(wfUrl(LOGIN_WF, "passkey-offer"));
    await button(page, SIGN_IN).click();
    await expect(page.getByText("Workflow finished")).toBeVisible();
  });

  test('PK-07: "Not now" signs in, and this browser does not ask again', async ({
    page,
    request,
  }) => {
    await plugIn(page);
    await typePassword(page, "passkey-offer");
    await clickAction(page, "Not now");
    expect(await signedInAs(page)).toBe(await userId(request));
    expect(await passkeysOf(request)).toEqual([]);

    await typePassword(page, "passkey-offer");
    expect(await signedInAs(page)).toBe(await userId(request));
  });

  test("PK-08: a removed passkey is refused with one text, and the form still works", async ({
    page,
    request,
  }) => {
    await plugIn(page);
    await withoutAutofill(page);
    await addFirstPasskey(page);
    const [{ id }] = await passkeysOf(request);

    await page.goto(wfUrl(MANAGE_WF));
    await button(page, "Use a passkey").click();
    await fillField(page, "operation", `remove:passkey:${id}`);
    await submitForm(page);
    await expect(page.getByText("Remove the passkey My laptop?", { exact: false })).toBeVisible();
    await button(page, "Remove").click();
    await expect(page.getByText("Workflow finished")).toBeVisible();
    expect(await passkeysOf(request)).toEqual([]);

    // The device still has it.
    const sent = answersOf(page);
    await page.goto(wfUrl(LOGIN_WF));
    for (let press = 1; press <= 2; press++) {
      await button(page, SIGN_IN).click();
      await expect.poll(() => sent.length).toBe(press);
      await expect(page.getByText(REFUSED)).toHaveCount(1);
    }
    expect(challengeOf(sent[1])).not.toBe(challengeOf(sent[0]));

    await fillField(page, "username", alice.username);
    await fillField(page, "password", alice.password);
    await submitForm(page);
    expect(await signedInAs(page)).toBe(await userId(request));
  });

  test("PK-09: refused in the autofill: one text, the autofill waits again, and the password works", async ({
    page,
    request,
  }) => {
    const device = await plugIn(page);
    await addFirstPasskey(page);
    expect(await device.passkeys()).toHaveLength(1);
    await resetApp(request); // the account loses it, the device does not
    // The virtual device picks in the list by itself, each time. A user picks once.
    await page.addInitScript(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      let asked = 0;
      navigator.credentials.get = (options) => {
        document.documentElement.dataset.asked = String(++asked);
        if (asked === 1) return get(options);
        return new Promise((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal!.reason));
        });
      };
    });
    const sent = answersOf(page);
    await page.goto(wfUrl(LOGIN_WF));
    await expect(page.getByText(REFUSED)).toHaveCount(1);
    await expect(page.locator("html")).toHaveAttribute("data-asked", "2");
    expect(sent).toHaveLength(1);

    await fillField(page, "username", alice.username);
    await fillField(page, "password", alice.password);
    await submitForm(page);
    expect(await signedInAs(page)).toBe(await userId(request));
  });

  test("PK-10: a cancelled dialog leaves the form as it was", async ({ page, request }) => {
    await plugIn(page);
    await withoutAutofill(page);
    await addFirstPasskey(page);
    await page.addInitScript(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      let calls = 0;
      navigator.credentials.get = (options) =>
        calls++ === 0
          ? Promise.reject(new DOMException("The user cancelled.", "NotAllowedError"))
          : get(options);
    });
    await page.goto(wfUrl(LOGIN_WF));
    await fillField(page, "username", "someone");
    const sent = answersOf(page);
    await button(page, SIGN_IN).click();
    await expect(button(page, SIGN_IN)).toHaveAttribute("aria-busy", "false");
    await expect(page.locator(".as-passkey-error, .as-wf-form-error")).toHaveCount(0);
    await expect(page.locator('[name="username"]')).toHaveValue("someone");
    expect(sent).toHaveLength(0);

    await button(page, SIGN_IN).click();
    expect(await signedInAs(page)).toBe(await userId(request));
  });

  test("PK-11: a recorded answer works once: not in its own run, not in another", async ({
    page,
    request,
  }) => {
    await plugIn(page);
    await withoutAutofill(page);
    await addFirstPasskey(page);
    const sent = answersOf(page);
    await page.goto(wfUrl(LOGIN_WF));
    await button(page, SIGN_IN).click();
    expect(await signedInAs(page)).toBeTruthy();
    const body = sent[0].postDataJSON() as { wfs: string; input: object };
    const url = sent[0].url();

    const own = await (await request.post(url, { data: body })).text();
    expect(own).not.toContain("accessToken");

    const start = await request.post(url, { data: { wfid: LOGIN_WF } });
    const { wfs } = (await start.json()) as { wfs: string };
    const other = await (await request.post(url, { data: { wfs, input: body.input } })).text();
    expect(other).not.toContain("accessToken");
    expect(other).toContain(REFUSED);
  });

  test("PK-12: a key without a proof of the user is refused", async ({ page }) => {
    const device = await plugIn(page);
    await withoutAutofill(page);
    await addFirstPasskey(page);
    await device.setUserVerified(false);
    // A page that does not ask for it, as one of an attacker would.
    await page.addInitScript(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      navigator.credentials.get = (options) =>
        get({
          ...options,
          publicKey: { ...options!.publicKey!, userVerification: "discouraged" },
        });
    });
    const sent = answersOf(page);
    await page.goto(wfUrl(LOGIN_WF));
    await button(page, SIGN_IN).click();
    await expect(page.getByText(REFUSED)).toHaveCount(1);
    expect(sent).toHaveLength(1);
    await expect(page.getByText("Workflow finished")).toHaveCount(0);
  });

  test("PK-13: two passkeys on one account: each signs in, and one device holds only one", async ({
    page,
    request,
  }) => {
    const first = await plugIn(page);
    await withoutAutofill(page);
    await addFirstPasskey(page, "Laptop");

    const addAnother = async (name: string) => {
      await page.goto(wfUrl(MANAGE_WF));
      await button(page, "Use a passkey").click();
      await fillField(page, "operation", "add:passkey");
      await submitForm(page);
      await fillField(page, "name", name);
      await button(page, CREATE).click();
    };
    await addAnother("Laptop again");
    await expect(
      page.getByText("This device already has a passkey for this account."),
    ).toBeVisible();
    await expect(page.getByText("Workflow finished")).toHaveCount(0);

    // The proof comes from the first device, the new passkey from the second.
    await page.goto(wfUrl(MANAGE_WF));
    await button(page, "Use a passkey").click();
    await fillField(page, "operation", "add:passkey");
    await submitForm(page);
    await fillField(page, "name", "Phone");
    await first.remove();
    await plugIn(page);
    await button(page, CREATE).click();
    await expect(page.getByText("Workflow finished")).toBeVisible();
    expect((await passkeysOf(request)).map((p) => p.name)).toEqual(["Laptop", "Phone"]);

    await page.goto(wfUrl(LOGIN_WF));
    await button(page, SIGN_IN).click();
    expect(await signedInAs(page)).toBe(await userId(request));
  });
});
