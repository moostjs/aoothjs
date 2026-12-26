import { generateTotpCode, generateTotpSecret } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConsentStore } from "../consent.store";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import { googleProfile, prepareFederatedApp } from "./federated-utils";
import { CLICK, type FlowResponse, FlowWorkflow, type PrepareFlowOpts } from "./flow-utils";
import {
  addPasskey,
  answer,
  Authenticator,
  expectSignedIn,
  formOf,
  knobs,
  PASSKEYS,
  PasskeyWorkflow,
  PASSWORD,
  publicOf,
  requestOf,
  resetPasskeyWorkflow,
} from "./passkey-utils";

// WHY: a sign-in can be left open at a later form (the terms, a forced email,
// the offer). What its owner does meanwhile to shut somebody out — remove the
// passkey, unlink the provider, lock the account, set up a second factor —
// must count for that run, too.

const HOUR = 3_600_000;
const TOTP = generateTotpSecret();
let ensureEmail: boolean;

@Inherit()
@Injectable()
@Controller()
class OpenRunWorkflow extends PasskeyWorkflow {
  protected override resolveAlternateCredentials(ctx: AuthWfCtx) {
    return { ...(super.resolveAlternateCredentials(ctx) as object), magicLink: true } as never;
  }
  protected override resolveEnrollment(_ctx: AuthWfCtx) {
    return { ensureEmail, ensurePhone: false };
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  resetPasskeyWorkflow();
  ensureEmail = false;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const ACCEPT = { formData: { consents: ["terms"] } };
const askForTerms = () =>
  vi
    .spyOn(ConsentStore.prototype, "getPendingConsents")
    .mockResolvedValue([{ id: "terms", text: "New terms", required: "Please accept" }]);

async function boot(opts: PrepareFlowOpts = {}) {
  const app = await prepareFederatedApp({
    workflowClass: OpenRunWorkflow,
    userConfig: PASSKEYS,
    ...opts,
  });
  const id = await app.seedUser("ann", PASSWORD);
  const device = new Authenticator();
  const withPasskey = async () => {
    if ((await app.users.listPasskeys(id)).every((p) => p.id !== device.id)) {
      await addPasskey(app, id, device);
    }
    const form = await app.start("auth/login/flow");
    return app.submit(form.body.wfs, answer(device, form));
  };
  const withProvider = async () => {
    if (!(await app.federated.find("google", "s1"))) {
      await app.federated.link({ provider: "google", subject: "s1", userId: id });
    }
    app.idp.setProfile("code", googleProfile());
    return app.callback(await app.beginSignIn(), "code");
  };
  const withLink = async () => {
    await app.users.setVerifiedEmail(id, "ann@x.example");
    const form = await app.start("auth/login/flow");
    const ask = await app.submit(form.body.wfs, { action: "magicLink" });
    await app.submit(ask.body.wfs, { formData: { identifier: "ann" } });
    const opened = await app.submit(app.emails.at(-1)!.token);
    return app.submit(opened.body.wfs, CLICK);
  };
  /** With the password, past the setup of a second factor. */
  const withPassword = async () => {
    const setup = await app.login("ann", PASSWORD);
    expect(formOf(setup)).toBe("EnrollPickMethodForm");
    return app.submit(setup.body.wfs, { action: "skip" });
  };
  const addTotp = () => app.users.addMfaMethod(id, { name: "totp", value: TOTP, confirmed: true });
  const sessions = async () => (await app.auth.listSessions(id)).length;
  return { app, id, device, withPasskey, withProvider, withLink, withPassword, addTotp, sessions };
}
type Kit = Awaited<ReturnType<typeof boot>>;

async function expectNoSignIn(
  { sessions }: Kit,
  res: FlowResponse,
  text = "Please sign in again.",
) {
  expect(res.body.data?.accessToken).toBeUndefined();
  expect(res.body.message?.text ?? res.body.message).toBe(text);
  expect(await sessions()).toBe(0);
}

describe("a sign-in left open, and what it stood on is gone", () => {
  it.each(["durable", "encapsulated"] as const)(
    "the passkey is removed (%s)",
    async (storeMode) => {
      askForTerms();
      const kit = await boot({ storeMode });
      const at = await kit.withPasskey();
      expect(formOf(at)).toBe("TermsBumpForm");
      await kit.app.users.removePasskey(kit.id, kit.device.id);
      await expectNoSignIn(kit, await kit.app.submit(at.body.wfs, ACCEPT));
    },
  );

  it("the passkey is removed: a forced email is not confirmed any more", async () => {
    ensureEmail = true;
    const kit = await boot();
    const at = await kit.withPasskey();
    expect(formOf(at)).toBe("AskEmailForm");
    await kit.app.users.removePasskey(kit.id, kit.device.id);
    const input = { formData: { email: "thief@evil.example", consents: [] } };
    const res = await kit.app.submit(at.body.wfs, input);
    expect(res.status).toBe(410);
    expect(res.body.code).toBe("SIGN_IN_AGAIN");
    expect((await kit.app.users.getUser(kit.id)).mfa.methods).toEqual([]);
    expect(knobs.delivered).toEqual([]);
  });

  it("another passkey is removed: the run goes on", async () => {
    askForTerms();
    const kit = await boot();
    const other = new Authenticator();
    await addPasskey(kit.app, kit.id, other);
    const at = await kit.withPasskey();
    await kit.app.users.removePasskey(kit.id, other.id);
    expectSignedIn(await kit.app.submit(at.body.wfs, ACCEPT), kit.id);
  });

  it("the provider account is unlinked", async () => {
    askForTerms();
    knobs.policy = { mode: "disabled", availableTransports: [] };
    const kit = await boot();
    const at = await kit.withProvider();
    expect(formOf(at)).toBe("TermsBumpForm");
    await kit.app.federated.unlink("google", "s1");
    await expectNoSignIn(kit, await kit.app.submit(at.body.wfs, ACCEPT));
    const again = await kit.withProvider();
    expectSignedIn(await kit.app.submit(again.body.wfs, ACCEPT), kit.id);
  });

  it("removed right while the session is made: the session ends", async () => {
    const kit = await boot();
    const issue = kit.app.auth.issue.bind(kit.app.auth);
    vi.spyOn(kit.app.auth, "issue").mockImplementationOnce(async (...args) => {
      await kit.app.users.removePasskey(kit.id, kit.device.id);
      return issue(...args);
    });
    const res = await kit.withPasskey();
    expect(res.status).toBe(410);
    expect(res.body.code).toBe("SIGN_IN_AGAIN");
    expect(await kit.sessions()).toBe(0);
  });
});

describe("an account that is ended right while the session is made", () => {
  const ways: Record<string, (kit: Kit) => Promise<unknown>> = {
    deactivated: ({ app, id }) => app.users.deactivateAccount(id),
    "locked by hand": ({ app, id }) => app.users.lockAccount(id, "left the company"),
    deleted: ({ app, id }) => app.users.deleteUser(id),
  };
  // WHY: whoever ends an account ends its sessions right after, and cannot see one that
  // is stored a moment later. It worked for one access token, and again after the
  // account was enabled.
  it.each(Object.keys(ways))("%s: nobody gets the session", async (way) => {
    knobs.policy = { mode: "disabled", availableTransports: [] };
    const kit = await boot();
    const issue = kit.app.auth.issue.bind(kit.app.auth);
    vi.spyOn(kit.app.auth, "issue").mockImplementationOnce(async (...args) => {
      await ways[way](kit);
      await kit.app.auth.revokeAllForUser(kit.id);
      return issue(...args);
    });
    const res = await kit.app.login("ann", PASSWORD);
    expect(res.status).toBe(410);
    expect(res.body.code).toBe("SIGN_IN_AGAIN");
    expect(await kit.sessions()).toBe(0);
  });
});

describe("a second factor that the run has shown or set up, and is gone", () => {
  type Way = (kit: Kit) => Promise<FlowResponse>;
  const code = (secret: string) => ({ formData: { code: generateTotpCode(secret) } });
  const ways: Record<string, Way> = {
    "the app was shown": async ({ app, addTotp }) => {
      await addTotp();
      return app.submit((await app.login("ann", PASSWORD)).body.wfs, code(TOTP));
    },
    "a passkey was shown": async ({ app, id, device }) => {
      await addPasskey(app, id, device);
      const form = await app.login("ann", PASSWORD);
      return app.submit(form.body.wfs, answer(device, form));
    },
    "a code by email was shown": async ({ app, id }) => {
      knobs.policy = { mode: "required", availableTransports: ["email"] };
      const email = { name: "email", value: "ann@x.example", confirmed: true };
      await app.users.addMfaMethod(id, email);
      const form = await app.login("ann", PASSWORD);
      const sent = knobs.delivered.at(-1) as { code: string };
      return app.submit(form.body.wfs, { formData: { code: sent.code } });
    },
    "the app was set up in the run": async ({ app }) => {
      const qr = await app.login("ann", PASSWORD);
      const pick = await app.submit(qr.body.wfs, { formData: { method: "totp" } });
      const { secret } = publicOf(pick).mfaEnroll;
      const confirm = await app.submit(pick.body.wfs, { formData: {} });
      return app.submit(confirm.body.wfs, code(secret));
    },
    "a passkey was set up in the run": async ({ app, device }) => {
      const pick = await app.login("ann", PASSWORD);
      const form = await app.submit(pick.body.wfs, { formData: { method: "passkey" } });
      return app.submit(form.body.wfs, answer(device, form));
    },
    "a trusted device took its place": async ({ app, addTotp }) => {
      knobs.trust = { enabled: true, optIn: false };
      await addTotp();
      const first = await app.submit((await app.login("ann", PASSWORD)).body.wfs, code(TOTP));
      const done = await app.submit(first.body.wfs, ACCEPT);
      const cookie = done.setCookies.map((c) => c.split(";")[0]).join("; ");
      await app.auth.revokeAllForUser(done.body.data.userId);
      const form = await app.start("auth/login/flow", { cookie });
      const password = { formData: { username: "ann", password: PASSWORD } };
      return app.submit(form.body.wfs, password, { cookie });
    },
  };
  /** What an administrator does for somebody who lost everything, and the owner after it. */
  async function replaceFactors({ app, id }: Kit) {
    await app.users.update(id, { trustedDevices: [] });
    await app.users.addMfaMethod(id, { name: "sms", value: "+15550100", confirmed: true });
    for (const name of ["totp", "email"]) await app.users.removeMfaMethod(id, name);
    for (const p of await app.users.listPasskeys(id)) await app.users.removePasskey(id, p.id);
    await app.users.addMfaMethod(id, {
      name: "totp",
      value: generateTotpSecret(),
      confirmed: true,
    });
  }

  it.each(Object.keys(ways))("%s: no session", async (way) => {
    askForTerms();
    const kit = await boot();
    const terms = await ways[way](kit);
    expect(formOf(terms), JSON.stringify(terms.body)).toBe("TermsBumpForm");
    await replaceFactors(kit);
    await expectNoSignIn(kit, await kit.app.submit(terms.body.wfs, ACCEPT));
  });

  it.each(Object.keys(ways))("%s: another factor added meanwhile does no harm", async (way) => {
    askForTerms();
    const kit = await boot();
    const terms = await ways[way](kit);
    await kit.app.users.addMfaMethod(kit.id, { name: "sms", value: "+15550100", confirmed: true });
    expectSignedIn(await kit.app.submit(terms.body.wfs, ACCEPT), kit.id);
  });

  it("replaced while the session is made: it ends at once", async () => {
    askForTerms();
    const kit = await boot();
    const terms = await ways["the app was set up in the run"](kit);
    const issue = kit.app.auth.issue.bind(kit.app.auth);
    vi.spyOn(kit.app.auth, "issue").mockImplementationOnce(async (...args) => {
      await replaceFactors(kit);
      return issue(...args);
    });
    const res = await kit.app.submit(terms.body.wfs, ACCEPT);
    expect(res.status).toBe(410);
    expect(await kit.sessions()).toBe(0);
  });

  it("the offer of a passkey adds none", async () => {
    knobs.offer = true;
    const kit = await boot();
    const offer = await ways["the app was set up in the run"](kit);
    expect(formOf(offer)).toBe("OfferPasskeyForm");
    await replaceFactors(kit);
    const res = await kit.app.submit(offer.body.wfs, answer(kit.device, offer));
    expect(res.body.code).toBe("SIGN_IN_AGAIN");
    expect(await kit.app.users.listPasskeys(kit.id)).toEqual([]);
  });
});

describe("a run in which somebody has proven something ends after 24 hours", () => {
  const ways = ["withPasskey", "withProvider", "withLink", "withPassword"] as const;
  it.each(ways.flatMap((way) => [[way, "durable"] as const, [way, "encapsulated"] as const]))(
    "%s, %s state",
    async (way, storeMode) => {
      askForTerms();
      if (way === "withProvider" || way === "withLink")
        knobs.policy = { mode: "disabled", availableTransports: [] };
      const kit = await boot({ storeMode });
      const early = await kit[way]();
      expect(formOf(early)).toBe("TermsBumpForm");
      later(23 * HOUR);
      expectSignedIn(await kit.app.submit(early.body.wfs, ACCEPT), kit.id);
      await kit.app.auth.revokeAllForUser(kit.id);

      const late = await kit[way]();
      later(25 * HOUR);
      const res = await kit.app.submit(late.body.wfs, ACCEPT);
      expect(res.status).toBe(410);
      expect(await kit.sessions()).toBe(0);
    },
  );

  it("a new form does not start the time anew", async () => {
    askForTerms();
    const kit = await boot();
    const setup = await kit.app.login("ann", PASSWORD);
    later(20 * HOUR);
    const terms = await kit.app.submit(setup.body.wfs, { action: "skip" });
    expect(formOf(terms)).toBe("TermsBumpForm");
    later(5 * HOUR);
    expect((await kit.app.submit(terms.body.wfs, ACCEPT)).status).toBe(410);
  });
});

describe("a passkey is not added in a run that has lost its ground", () => {
  it.each(["setup", "offer"] as const)("the account was locked at the %s", async (where) => {
    knobs.offer = true;
    const kit = await boot();
    let at = await kit.app.login("ann", PASSWORD);
    at = await kit.app.submit(
      at.body.wfs,
      where === "setup" ? { formData: { method: "passkey" } } : { action: "skip" },
    );
    expect(requestOf(at)?.kind).toBe("add");
    await kit.app.users.lockAccount(kit.id, "test");
    const res = await kit.app.submit(at.body.wfs, answer(kit.device, at));
    expect(res.status).toBe(410);
    expect(await kit.app.users.listPasskeys(kit.id)).toEqual([]);
  });

  it("a second factor was set up elsewhere after this run skipped its own", async () => {
    knobs.offer = true;
    const kit = await boot();
    const at = await kit.withPassword();
    expect(formOf(at)).toBe("OfferPasskeyForm");
    await kit.addTotp();
    const res = await kit.app.submit(at.body.wfs, answer(kit.device, at));
    expect(await kit.app.users.listPasskeys(kit.id)).toEqual([]);
    await expectNoSignIn(kit, res);
  });

  it("…nor does that run end in a session at any other form", async () => {
    askForTerms();
    const kit = await boot();
    const at = await kit.withPassword();
    await kit.addTotp();
    await expectNoSignIn(kit, await kit.app.submit(at.body.wfs, ACCEPT));
    // A run that shows the factor goes on.
    const check = await kit.app.login("ann", PASSWORD);
    const code = { code: generateTotpCode(TOTP), rememberDevice: false };
    const terms = await kit.app.submit(check.body.wfs, { formData: code });
    expectSignedIn(await kit.app.submit(terms.body.wfs, ACCEPT), kit.id);
  });

  it("a factor set up in the run itself counts as shown", async () => {
    askForTerms();
    const kit = await boot();
    const setup = await kit.app.login("ann", PASSWORD);
    const form = await kit.app.submit(setup.body.wfs, { formData: { method: "passkey" } });
    const terms = await kit.app.submit(form.body.wfs, answer(kit.device, form));
    expect(formOf(terms)).toBe("TermsBumpForm");
    expectSignedIn(await kit.app.submit(terms.body.wfs, ACCEPT), kit.id);
  });
});

it("the button follows the configuration", async () => {
  const requestWith = async (userConfig: object) => {
    const app = await prepareFederatedApp({ workflowClass: FlowWorkflow, userConfig });
    return requestOf(await app.start("auth/login/flow"));
  };
  expect(await requestWith({})).toBeUndefined();
  expect(await requestWith(PASSKEYS)).toMatchObject({ kind: "login" });
});
