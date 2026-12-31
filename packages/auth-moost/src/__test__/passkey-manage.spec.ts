import { generateTotpCode } from "@aooth/user";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { prepareFederatedApp } from "./federated-utils";
import { CLICK, type FlowResponse, INVITEE_PASSWORD, issueInvite } from "./flow-utils";
import {
  addPasskey,
  answer,
  Authenticator,
  errorOf,
  expectSignedIn,
  formOf,
  knobs,
  PASSKEYS,
  PasskeyWorkflow,
  PASSWORD,
  publicOf,
  REFUSED,
  requestOf,
  resetPasskeyWorkflow,
} from "./passkey-utils";

const boot = () => prepareFederatedApp({ workflowClass: PasskeyWorkflow, userConfig: PASSKEYS });
type App = Awaited<ReturnType<typeof boot>>;

beforeEach(() => {
  resetPasskeyWorkflow();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const bodyOf = (res: FlowResponse) => JSON.stringify(res.body).slice(0, 400);

describe("set up a second factor at the sign-in", () => {
  const device = new Authenticator();

  it("a passkey, in one step", async () => {
    knobs.policy = { mode: "required", availableTransports: ["totp", "passkey"] };
    const app = await boot();
    const id = await app.seedUser("ann", PASSWORD);
    const pick = await app.login("ann", PASSWORD);
    expect(formOf(pick)).toBe("EnrollPickMethodForm");
    const form = await app.submit(pick.body.wfs, { formData: { method: "passkey" } });
    expect(formOf(form)).toBe("EnrollPasskeyForm");
    const back = await app.submit(form.body.wfs, { action: "useDifferentMethod" });
    expect(formOf(back)).toBe("EnrollPickMethodForm");
    expect(requestOf(back)).toBeUndefined();
    const again = await app.submit(back.body.wfs, { formData: { method: "passkey" } });
    const bad = answer(device, again, { tweaks: { origin: "https://evil.example" } });
    const refused = await app.submit(again.body.wfs, bad);
    expect(errorOf(refused)).toBe(REFUSED);
    expect(await app.users.listPasskeys(id)).toEqual([]);
    const sent = answer(device, refused, { name: "My laptop" });
    expectSignedIn(await app.submit(refused.body.wfs, sent), id);
    expect(await app.users.listPasskeys(id)).toMatchObject([{ id: device.id, name: "My laptop" }]);
  });

  it("an account deleted meanwhile: sign in again", async () => {
    knobs.policy = { mode: "required", availableTransports: ["passkey"] };
    const app = await boot();
    const id = await app.seedUser("ann", PASSWORD);
    const form = await app.login("ann", PASSWORD);
    expect(formOf(form)).toBe("EnrollPasskeyForm");
    await app.users.deleteUser(id);
    const res = await app.submit(form.body.wfs, answer(device, form));
    expect(res.status, bodyOf(res)).toBe(410);
    expect(res.body.code).toBe("SIGN_IN_AGAIN");
  });

  it("…in place of one that the policy dropped, and then the offer of a passkey", async () => {
    knobs.policy = { mode: "required", availableTransports: ["totp"] };
    knobs.offer = true;
    const app = await boot();
    const id = await app.seedUser("ann", PASSWORD);
    await app.users.addMfaMethod(id, { name: "email", value: "ann@x.example", confirmed: true });
    const mail = await app.login("ann", PASSWORD);
    const { code } = knobs.delivered.at(-1) as { code: string };
    const qr = await app.submit(mail.body.wfs, { formData: { code } });
    expect(formOf(qr), bodyOf(qr)).toBe("EnrollTotpQrForm");
    const { secret } = publicOf(qr).mfaEnroll;
    const confirm = await app.submit(qr.body.wfs, { formData: {} });
    const offer = await app.submit(confirm.body.wfs, {
      formData: { code: generateTotpCode(secret) },
    });
    expect(formOf(offer), bodyOf(offer)).toBe("OfferPasskeyForm");
    const device = new Authenticator();
    expectSignedIn(await app.submit(offer.body.wfs, answer(device, offer)), id);
    expect(await app.users.listPasskeys(id)).toHaveLength(1);
  });

  it("is only offered once the service is set up for it", async () => {
    const methods = async (userConfig: object) => {
      const app = await prepareFederatedApp({
        workflowClass: (await import("./flow-utils")).FlowWorkflow,
        userConfig,
      });
      await app.seedUser("ann", PASSWORD);
      return publicOf(await app.login("ann", PASSWORD)).mfaEnroll.availableTransports;
    };
    expect(await methods({})).toEqual(["sms", "email", "totp"]);
    expect(await methods(PASSKEYS)).toEqual(["sms", "email", "totp", "passkey"]);
  });
});

describe("accept an invite", () => {
  const EMAIL = "new@x.example";
  /** Open the link, set the password, and pick a passkey as the second factor. */
  async function toPasskeyForm(app: App) {
    const issued = await issueInvite(app, EMAIL);
    expect(issued.status, bodyOf(issued)).toBeLessThan(300);
    const { id } = (await app.users.findByHandle(EMAIL))!;
    const opened = await app.submit(app.emails.at(-1)!.token);
    const secret = { newPassword: INVITEE_PASSWORD, confirmPassword: INVITEE_PASSWORD };
    const pick = await app.submit(opened.body.wfs, { formData: { ...secret, consents: [] } });
    const form = await app.submit(pick.body.wfs, { formData: { method: "passkey" } });
    return { id, pick, form };
  }
  const reissue = async (app: App) => {
    const again = await issueInvite(app, EMAIL);
    expect(again.status, bodyOf(again)).toBeLessThan(300);
  };

  it("with a passkey, which then signs in", async () => {
    const app = await boot();
    const device = new Authenticator();
    const { id, form } = await toPasskeyForm(app);
    expect(formOf(form), bodyOf(form)).toBe("EnrollPasskeyForm");
    const done = await app.submit(form.body.wfs, answer(device, form));
    expect(done.body.finished, bodyOf(done)).toBe(true);
    const start = await app.start("auth/login/flow");
    expectSignedIn(await app.submit(start.body.wfs, answer(device, start)), id);
  });

  it("an invite sent again in between: the old link's passkey is not added", async () => {
    const app = await boot();
    const { id, form } = await toPasskeyForm(app);
    await reissue(app);
    const res = await app.submit(form.body.wfs, answer(new Authenticator(), form));
    expect(res.status).toBe(410);
    expect(res.body.code).toBe("INVITE_REPLACED");
    expect(await app.users.listPasskeys(id)).toEqual([]);
  });

  it("…also when it is sent again right before the request is made", async () => {
    const app = await boot();
    const options = app.users.passkeyAddOptions.bind(app.users);
    vi.spyOn(app.users, "passkeyAddOptions").mockImplementationOnce(async (user) => {
      await reissue(app);
      return options(user);
    });
    const { id, form } = await toPasskeyForm(app);
    expect(form.status, bodyOf(form)).toBe(410);
    expect(form.body.code).toBe("INVITE_REPLACED");
    expect(await app.users.listPasskeys(id)).toEqual([]);
  });
});

describe('"Manage MFA"', () => {
  async function bootManage(...devices: Authenticator[]) {
    const app = await boot();
    const id = await app.seedUser("ann", PASSWORD);
    await app.users.setVerifiedEmail(id, "ann@x.example");
    for (const device of devices) await addPasskey(app, id, device);
    const session = await app.auth.issue(id);
    const headers = { authorization: `Bearer ${session.accessToken}` };
    const step = (body: object) => app.post("/auth/add-mfa", body, headers);
    const send = (at: FlowResponse, input: object) => step({ wfs: at.body.wfs, input });
    const open = (formData?: object) =>
      step({ wfid: "auth/add-mfa/flow", ...(formData && { input: { formData } }) });
    /** Past the step-up with `devices[0]`, on the menu. */
    const menu = async () => {
      const check = await open();
      expect(formOf(check), bodyOf(check)).toBe("PasskeyCheckForm");
      const at = await send(check, answer(devices[0], check));
      expect(formOf(at), bodyOf(at)).toBe("ManageMfaForm");
      return at;
    };
    const pick = async (operation: string) => send(await menu(), { formData: { operation } });
    const ids = async () => (await app.users.listPasskeys(id)).map((p) => p.id);
    return { app, id, session, open, send, menu, pick, ids };
  }

  it("the first passkey, after the password; the owner hears of it", async () => {
    const { send, open, ids } = await bootManage();
    const device = new Authenticator();
    const password = await open();
    expect(formOf(password)).toBe("PasswordReauthForm");
    const pick = await send(password, { formData: { password: PASSWORD } });
    const form = await send(pick, { formData: { method: "passkey" } });
    const done = await send(form, answer(device, form));
    expect(done.body.data).toEqual({ added: true, method: "passkey" });
    expect(done.body.message.text).toBe("Passkey added.");
    expect(await ids()).toEqual([device.id]);
    expect(knobs.delivered).toMatchObject([
      { kind: "security-alert", reason: "passkey-added", recipient: "ann@x.example" },
    ]);
  });

  it("a failed notice does not undo the passkey", async () => {
    const { app, id, pick, send, ids } = await bootManage(new Authenticator());
    vi.spyOn(app.users, "getCorrespondenceEmail").mockRejectedValue(new Error("down"));
    const form = await pick("add:passkey");
    const done = await send(form, answer(new Authenticator(), form));
    expect(done.body.data).toMatchObject({ added: true });
    expect(await ids()).toHaveLength(2);
    expect(id).toBeDefined();
  });

  it("the proof is a passkey, another can be added, and each can be removed", async () => {
    const [one, two] = [new Authenticator(), new Authenticator()];
    const { menu, send, pick, ids } = await bootManage(one);
    const at = await menu();
    expect(publicOf(at).manage).toMatchObject({
      candidates: ["totp", "passkey"],
      passkeys: [{ id: one.id, name: "Phone" }],
    });
    const form = await send(at, { formData: { operation: "add:passkey" } });
    expect(requestOf(form).options.excludeCredentials).toMatchObject([{ id: one.id }]);
    const done = await send(form, answer(two, form, { name: "Key" }));
    expect(done.body.data).toMatchObject({ added: true, method: "passkey" });

    const confirm = await pick(`remove:passkey:${two.id}`);
    expect(formOf(confirm)).toBe("RemoveMfaConfirmForm");
    expect(publicOf(confirm).manage.removingPasskey).toBe("Key");
    const removed = await send(confirm, CLICK);
    expect(removed.body.data).toEqual({ removed: true, method: "passkey" });
    expect(await ids()).toEqual([one.id]);
  });

  it("the user's other sessions end with a removed passkey, this one stays", async () => {
    const [one, two] = [new Authenticator(), new Authenticator()];
    const { app, id, session, send, pick } = await bootManage(one, two);
    await app.auth.issue(id);
    await send(await pick(`remove:passkey:${two.id}`), CLICK);
    const left = await app.auth.listSessions(id);
    expect(left).toHaveLength(1);
    expect(await app.auth.validate(session.accessToken)).toBeTruthy();
  });

  it.each(["remove:passkey", "remove:passkey:nope", "replace:passkey"])(
    "%s is not an operation",
    async (operation) => {
      const { pick, ids } = await bootManage(new Authenticator());
      const back = await pick(operation);
      expect(formOf(back)).toBe("ManageMfaForm");
      expect(errorOf(back)).toBe("Unknown method");
      expect(await ids()).toHaveLength(1);
    },
  );

  describe("started with an operation", () => {
    async function bootAt(operation: unknown, ...devices: Authenticator[]) {
      const app = await bootManage(...devices);
      const check = await app.open({ operation });
      return { ...app, check };
    }
    /** The form after the proof with `device`. */
    async function past(at: Awaited<ReturnType<typeof bootAt>>, device: Authenticator) {
      expect(formOf(at.check), bodyOf(at.check)).toBe("PasskeyCheckForm");
      return at.send(at.check, answer(device, at.check));
    }

    it("removes that passkey: the proof first, no menu, and still a click", async () => {
      const [one, two] = [new Authenticator(), new Authenticator()];
      const app = await bootAt(`remove:passkey:${two.id}`, one, two);
      const confirm = await past(app, one);
      expect(formOf(confirm), bodyOf(confirm)).toBe("RemoveMfaConfirmForm");
      expect(await app.ids()).toHaveLength(2);
      const removed = await app.send(confirm, CLICK);
      expect(removed.body.data).toEqual({ removed: true, method: "passkey" });
      expect(await app.ids()).toEqual([one.id]);
    });

    it("adds an authenticator app: the QR code comes right after the proof", async () => {
      const device = new Authenticator();
      const qr = await past(await bootAt("add:totp", device), device);
      expect(publicOf(qr).mfaEnroll, bodyOf(qr)).toMatchObject({ method: "totp" });
      expect(publicOf(qr).mfaEnroll.secret).toBeTruthy();
    });

    it("the first factor, an authenticator app: the QR code instead of the list", async () => {
      const app = await bootAt("add:totp");
      const qr = await app.send(app.check, { formData: { password: PASSWORD } });
      expect(publicOf(qr).mfaEnroll, bodyOf(qr)).toMatchObject({ method: "totp" });
      expect(publicOf(qr).mfaEnroll.secret).toBeTruthy();
    });

    it("the first factor: no list of methods", async () => {
      const app = await bootAt("add:passkey");
      expect(formOf(app.check)).toBe("PasswordReauthForm");
      const form = await app.send(app.check, { formData: { password: PASSWORD } });
      const done = await app.send(form, answer(new Authenticator(), form));
      expect(done.body.data, bodyOf(done)).toEqual({ added: true, method: "passkey" });
    });

    it.each([
      "remove:passkey:gone",
      "replace:totp",
      "recovery-codes",
      "add:sms",
      "nonsense",
      7,
      ["add"],
    ])("%j, which is not possible: the menu as usual, and it works", async (operation) => {
      const [one, two] = [new Authenticator(), new Authenticator()];
      const app = await bootAt(operation, one, two);
      const menu = await past(app, one);
      expect(formOf(menu), bodyOf(menu)).toBe("ManageMfaForm");
      expect(errorOf(menu)).toBeUndefined();
      const confirm = await app.send(menu, {
        formData: { operation: `remove:passkey:${two.id}` },
      });
      expect(formOf(confirm), bodyOf(confirm)).toBe("RemoveMfaConfirmForm");
    });

    it("a first factor that cannot be added: the list of methods", async () => {
      const app = await bootAt("add:sms");
      const pick = await app.send(app.check, { formData: { password: PASSWORD } });
      expect(publicOf(pick).mfaEnroll.availableTransports).toEqual(["totp", "passkey"]);
      expect(publicOf(pick).mfaEnroll.method).toBeUndefined();
    });

    it("the rules of the menu hold: a locked kind, and the last required factor", async () => {
      const device = new Authenticator();
      knobs.locked = ["passkey"];
      const locked = await past(await bootAt(`remove:passkey:${device.id}`, device), device);
      expect(formOf(locked)).toBe("ManageMfaForm");

      knobs.locked = [];
      knobs.policy = { mode: "required", availableTransports: ["passkey"] };
      const last = await past(await bootAt(`remove:passkey:${device.id}`, device), device);
      expect(formOf(last)).toBe("ManageMfaForm");
      expect(publicOf(last).manage.removeBlocked).toBe(true);
    });
  });

  it("a locked kind stays", async () => {
    knobs.locked = ["passkey"];
    const device = new Authenticator();
    const { pick, ids } = await bootManage(device);
    const back = await pick(`remove:passkey:${device.id}`);
    expect(errorOf(back)).toBe("That method can't be changed here.");
    expect(await ids()).toHaveLength(1);
  });

  it("under a required policy one factor stays, also with two windows", async () => {
    knobs.policy = { mode: "required", availableTransports: ["passkey"] };
    const [one, two] = [new Authenticator(), new Authenticator()];
    const { pick, menu, send, ids } = await bootManage(one, two);
    const first = await pick(`remove:passkey:${one.id}`);
    // The second window proves itself with the other one.
    const second = await pick(`remove:passkey:${two.id}`);
    const [a, b] = await Promise.all([send(first, CLICK), send(second, CLICK)]);
    expect([a, b].filter((res) => res.body.data?.removed)).toHaveLength(1);
    expect(await ids()).toHaveLength(1);
    if ((await ids())[0] !== one.id) return;
    expect(publicOf(await menu()).manage.removeBlocked).toBe(true);
  });

  it("a passkey is not added once the session has ended", async () => {
    const { app, id, pick, send, ids } = await bootManage(new Authenticator());
    const form = await pick("add:passkey");
    await app.auth.revokeAllForUser(id);
    const res = await send(form, answer(new Authenticator(), form));
    expect(res.status).toBe(401);
    expect(await ids()).toHaveLength(1);
  });

  describe("an account without a password of its own", () => {
    async function bootInitial() {
      const device = new Authenticator();
      const kit = await bootManage(device);
      await kit.app.users.update(kit.id, { password: { isInitial: true } } as never);
      const link = () =>
        kit.app.federated.link({ provider: "google", subject: "s1", userId: kit.id });
      const unlink = () =>
        kit.app.http.request("/auth/oauth/google/s1", {
          method: "DELETE",
          headers: { authorization: `Bearer ${kit.session.accessToken}` },
        });
      const remove = async () => kit.send(await kit.pick(`remove:passkey:${device.id}`), CLICK);
      return { ...kit, link, unlink, remove };
    }

    it("keeps its last passkey, unless a provider is linked", async () => {
      const { remove, link, ids } = await bootInitial();
      const back = await remove();
      expect(formOf(back)).toBe("RemoveMfaConfirmForm");
      expect(errorOf(back)).toMatch(/only sign-in method/);
      expect(await ids()).toHaveLength(1);
      await link();
      expect((await remove()).body.data).toMatchObject({ removed: true });
      expect(await ids()).toHaveLength(0);
    });

    it("can unlink its provider while it has a passkey", async () => {
      const { app, id, link, unlink, ids } = await bootInitial();
      await link();
      await app.users.removePasskey(id, (await ids())[0], { hasOtherSignIn: true });
      expect((await unlink())!.status).toBe(409);
      await addPasskey(app, id, new Authenticator());
      expect((await unlink())!.status).toBe(200);
      expect(await app.federated.listForUser(id)).toHaveLength(0);
    });
  });
});

it("a password reset keeps the passkeys, and signs nobody in past them", async () => {
  // The auto-login after a reset skips the second factor: not for an account that has one.
  const app = await prepareFederatedApp({
    workflowClass: PasskeyWorkflow,
    userConfig: PASSKEYS,
    workflowOpts: { autoLoginOnRecover: true },
  });
  const id = await app.seedUser("ann@x.example", PASSWORD);
  await addPasskey(app, id, new Authenticator());
  const start = await app.start("auth/recovery/flow");
  const atCode = await app.submit(start.body.wfs, { formData: { email: "ann@x.example" } });
  const { code } = knobs.delivered.at(-1) as { code: string };
  const atPassword = await app.submit(atCode.body.wfs, { formData: { code } });
  const secret = { newPassword: INVITEE_PASSWORD, confirmPassword: INVITEE_PASSWORD };
  const done = await app.submit(atPassword.body.wfs, { formData: { ...secret, consents: [] } });
  expect(done.body.finished, bodyOf(done)).toBe(true);
  expect(done.body.data?.accessToken).toBeUndefined();
  expect(await app.auth.listSessions(id)).toHaveLength(0);
  expect(await app.users.listPasskeys(id)).toHaveLength(1);
});
