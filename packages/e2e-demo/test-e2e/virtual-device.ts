/** A device with passkeys for the specs: the virtual authenticator of Chromium. */
import type { CDPSession, Page } from "@playwright/test";

/** A device of the user, as far as the browser can tell. */
export interface Device {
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

/** Plug a device in that has no passkeys yet. */
export async function plugIn(page: Page): Promise<Device> {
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
export async function withoutAutofill(page: Page): Promise<void> {
  await page.addInitScript(() => {
    PublicKeyCredential.isConditionalMediationAvailable = () => Promise.resolve(false);
  });
}
