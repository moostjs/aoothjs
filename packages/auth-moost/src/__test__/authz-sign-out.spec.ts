import { createHash, generateKeyPairSync } from "node:crypto";
import { setImmediate } from "node:timers/promises";

import { AuthCredential, CredentialStoreJwt, CredentialStoreMemory } from "@aooth/auth";
import {
  type AuthCodeTable,
  AuthCodeStoreAtscriptDb,
  type AuthCredentialTable,
  CredentialStoreAtscriptDb,
} from "@aooth/auth/atscript-db";
import { AoothAuthCode } from "@aooth/auth/atscript-db/auth-code.as";
import {
  type AuthCode,
  type AuthCodeStore,
  AuthCodeStoreMemory,
  CompositeClientPolicy,
  IdTokenSigner,
  LoopbackClientPolicy,
  RegisteredClientPolicy,
} from "@aooth/auth/authz";
import { AtscriptDbTable } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AuthorizeController } from "../authz/authorize.controller";
import { AUTH_CODE_STORE_TOKEN } from "../authz/authz-tokens";
import { AuthSession } from "./fixtures/auth-session.as";
import { CLICK, type FlowResponse, FlowWorkflow, prepareFlowApp } from "./flow-utils";

// WHY: "sign out everywhere", a new password, a disconnected provider account
// end every connection of the user. An app that was approved just before, and
// has not redeemed its code yet, came out of it with a new one.

let silent: boolean;
beforeEach(() => {
  silent = true;
});

@Inherit()
@Injectable()
@Controller()
class ConsentWorkflow extends FlowWorkflow {
  protected override resolveAuthzReauthPolicy() {
    return { mode: silent ? ("consent-only" as const) : ("always-reauth" as const) };
  }
  protected override resolveMfaPolicy() {
    return { mode: "disabled" as const, availableTransports: [], issuer: "Test" };
  }
}

const keys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const signer = new IdTokenSigner({ issuer: "https://shop.test/auth", kid: "1", ...keys });

@Inherit()
@Controller("auth")
class SigningController extends AuthorizeController {
  protected override getIdTokenSigner() {
    return signer;
  }
}

const CALLBACK = "http://127.0.0.1:9999/cb";
const VERIFIER = "verifier";
const PASSWORD = "Password123!";
const REFUSED = { status: 400, body: { error: "invalid_grant" } };

const drivers: BetterSqlite3Driver[] = [];
afterEach(() => {
  for (const driver of drivers.splice(0)) driver.close();
});
async function sqlTable(model: ConstructorParameters<typeof AtscriptDbTable>[0]) {
  const driver = new BetterSqlite3Driver(":memory:");
  drivers.push(driver);
  const table = new AtscriptDbTable(model, new SqliteAdapter(driver));
  await table.ensureTable();
  return table as unknown;
}

type Stores = { auth: ConstructorParameters<typeof AuthCredential>[0]; codes?: AuthCodeStore };
const stores: Record<string, () => Promise<Stores>> = {
  memory: async () => ({ auth: { store: new CredentialStoreMemory() } }),
  "memory, hashed tokens": async () => ({
    auth: { store: new CredentialStoreMemory(), tokens: { hashAtRest: true } },
  }),
  database: async () => ({
    auth: {
      store: new CredentialStoreAtscriptDb({
        table: (await sqlTable(AuthSession)) as AuthCredentialTable,
        metadataField: "metadata",
      }),
    },
    codes: new AuthCodeStoreAtscriptDb({ table: (await sqlTable(AoothAuthCode)) as AuthCodeTable }),
  }),
  "JWT without a denylist": async () => ({
    auth: { store: new CredentialStoreJwt({ secret: "0123456789abcdef0123456789abcdef" }) },
  }),
};

async function boot(name = "memory", own?: AuthCodeStore) {
  const { auth: opts, codes = own } = await stores[name]();
  const auth = new AuthCredential({ accessTtl: 3_600_000, ...opts });
  const service = { redirectUris: [CALLBACK], tokenPolicy: { refresh: { ttl: 600_000 } } };
  const app = await prepareFlowApp({
    workflowClass: ConsentWorkflow,
    credential: auth,
    authorizationServer: new CompositeClientPolicy({
      loopback: new LoopbackClientPolicy(),
      registered: new RegisteredClientPolicy({
        clients: [
          { ...service, clientId: "service", accessToken: true, scopes: ["openid"] },
          { ...service, clientId: "sign-in-only", scopes: ["openid"] },
        ],
      }),
    }),
    authorizeController: SigningController,
    ...(codes && { provide: () => [[AUTH_CODE_STORE_TOKEN, () => codes]] }),
  });
  const id = await app.seedUser("alice", PASSWORD);
  const signIn = async () => {
    const { accessToken } = await auth.issue(id);
    const { sessionId } = (await auth.validate(accessToken))!;
    return { bearer: { authorization: `Bearer ${accessToken}` }, sessionId: sessionId! };
  };
  const browser = await signIn();
  // Another server process, with nothing in common but the store.
  const elsewhere = new AuthCredential({ accessTtl: 3_600_000, ...opts });
  await new Promise((r) => setTimeout(r, 2)); // JWT: an end counts from the next millisecond
  return { app, auth, elsewhere, id, signIn, ...browser };
}
type Kit = Awaited<ReturnType<typeof boot>>;

const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;
const codeOf = (res: FlowResponse) => {
  const target = res.body.next?.action.target as string | undefined;
  return target ? new URL(target).searchParams.get("code") : null;
};

/** `/auth/authorize` and the sign-in up to the consent form. */
async function toConsent({ app, bearer }: Kit, clientId = "service") {
  const query = new URLSearchParams({
    response_type: "code",
    redirect_uri: CALLBACK,
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
    client_id: clientId,
    scope: "openid",
  });
  const at = await app.get(`/auth/authorize?${query.toString()}`);
  const authz = new URL(at.response!.headers.get("location")!, "http://x").searchParams.get(
    "authz",
  );
  const headers = {
    ...(silent && bearer),
    cookie: at.setCookies[0].split(";")[0],
  };
  let res = await app.start("auth/login/flow", headers, { formData: { authz } });
  if (!silent) {
    const formData = { username: "alice", password: PASSWORD };
    res = await app.submit(res.body.wfs, { formData }, headers);
  }
  expect(formOf(res), JSON.stringify(res.body)).toBe("AuthorizeConsentForm");
  return () => app.submit(res.body.wfs, CLICK, headers);
}

async function approve(kit: Kit, clientId?: string): Promise<string> {
  const code = codeOf(await (await toConsent(kit, clientId))());
  expect(code).toBeTruthy();
  // A stateless store keeps what was made in the very millisecond in which everything ends.
  const now = Date.now();
  while (Date.now() === now) await setImmediate();
  return code!;
}

const redeem = ({ app }: Kit, code: string, clientId = "service") =>
  app.post("/auth/token", {
    grant_type: "authorization_code",
    code,
    code_verifier: VERIFIER,
    client_id: clientId,
  });

const connections = ({ auth, id }: Kit) => auth.listSessions(id, { kind: "oauth-client" });

/** Run `during` right after the tokens of the next redemption are made. */
function whileIssuing({ auth }: Kit, during: () => Promise<unknown>) {
  const issue = auth.issue.bind(auth);
  vi.spyOn(auth, "issue").mockImplementationOnce(async (...args) => {
    const issued = await issue(...args);
    await during();
    return issued;
  });
}

describe.each(Object.keys(stores))("a code that waits, sessions: %s", (store) => {
  it("is redeemed as ever when nothing ended", async () => {
    const kit = await boot(store);
    const res = await redeem(kit, await approve(kit));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await kit.auth.validate(res.body.access_token)).toMatchObject({ kind: "oauth-client" });
    expect(res.body.refresh_token).toBeTruthy();
    if (kit.auth.canEnumerateSessions) expect(await connections(kit)).toHaveLength(1);
  });

  it.each(["service", "sign-in-only"])("is void after revokeAllForUser: %s", async (client) => {
    const kit = await boot(store);
    const code = await approve(kit, client);
    await kit.auth.revokeAllForUser(kit.id);
    expect(await redeem(kit, code, client)).toMatchObject(REFUSED);
    expect(await connections(kit)).toEqual([]);
  });

  it("and right while it is redeemed: nobody gets the tokens", async () => {
    const kit = await boot(store);
    const code = await approve(kit);
    whileIssuing(kit, () => kit.auth.revokeAllForUser(kit.id));
    expect(await redeem(kit, code)).toMatchObject(REFUSED);
    expect(await connections(kit)).toEqual([]);
  });

  it("leaves another user alone, and the next consent of this one", async () => {
    const kit = await boot(store);
    const code = await approve(kit);
    await kit.auth.revokeAllForUser("somebody-else");
    expect((await redeem(kit, code)).status).toBe(200);
    await kit.auth.revokeAllForUser(kit.id);
    const again = { ...kit, ...(await kit.signIn()) };
    expect((await redeem(again, await approve(again))).status).toBe(200);
  });
});

// WHY: whoever has the code AND its verifier has copied them from the client, and
// may have been first. The code alone is in the history of the browser.
describe.each(Object.keys(stores))("a code that is presented twice, sessions: %s", (store) => {
  const withWrongVerifier = ({ app }: Kit, code: string) =>
    app.post("/auth/token", {
      grant_type: "authorization_code",
      code,
      code_verifier: "guess",
      client_id: "service",
    });

  it("ends what the first use got, and nothing else", async () => {
    const kit = await boot(store);
    const first = (await redeem(kit, await approve(kit))).body;
    const code = await approve(kit);
    const second = (await redeem(kit, code)).body;
    expect(await redeem(kit, code)).toMatchObject(REFUSED);
    // Tokens that hold their own state cannot be ended one session at a time.
    const alive = !kit.auth.canEnumerateSessions;
    expect((await kit.auth.validate(second.access_token)) !== null).toBe(alive);
    expect(await kit.auth.validate(first.access_token)).not.toBeNull();
    expect(await kit.auth.validate(kit.bearer.authorization.slice(7))).not.toBeNull();
  });

  it("not for a stranger without the verifier", async () => {
    const kit = await boot(store);
    const code = await approve(kit);
    const { body } = await redeem(kit, code);
    expect(await withWrongVerifier(kit, code)).toMatchObject(REFUSED);
    expect(await kit.auth.validate(body.access_token)).not.toBeNull();
  });
});

it("a code presented again while it is redeemed: nobody gets the tokens", async () => {
  const kit = await boot();
  const code = await approve(kit);
  whileIssuing(kit, () => redeem(kit, code));
  expect(await redeem(kit, code)).toMatchObject(REFUSED);
  expect(await connections(kit)).toEqual([]);
  expect((await redeem(kit, await approve(kit))).status).toBe(200);
});

// WHY: the link to the session was made while the first use ran, so a second one at the same
// moment found nothing to end, and the first kept its tokens.
it.each(["memory", "database"])(
  "two at the same moment: nobody keeps the tokens (%s)",
  async (store) => {
    const kit = await boot(store);
    for (let i = 0; i < 20; i++) {
      const code = await approve(kit);
      await Promise.all([redeem(kit, code), redeem(kit, code)]);
      expect(await connections(kit), `round ${i}`).toEqual([]);
    }
  },
);

describe("whoever ends the sign-ins, the code is void", () => {
  const ways: Record<string, (kit: Kit) => Promise<unknown>> = {
    "another server process": ({ elsewhere, id }) => elsewhere.revokeAllForUser(id),
    "all others, from the session that approved": ({ auth, id, sessionId }) =>
      auth.revokeOtherSessions(id, sessionId),
    "all others, from another session": async ({ auth, id, signIn }) =>
      auth.revokeOtherSessions(id, (await signIn()).sessionId),
    "the change-password flow": async ({ app, signIn }) => {
      const { bearer } = await signIn();
      const form = await app.post(
        "/auth/change-password",
        { wfid: "auth/change-password/flow" },
        bearer,
      );
      const next = "NewPassword456!";
      const formData = { currentPassword: PASSWORD, newPassword: next, confirmPassword: next };
      const done = await app.post(
        "/auth/change-password",
        { wfs: form.body.wfs, input: { formData } },
        bearer,
      );
      expect(done.body.message?.level, JSON.stringify(done.body)).toBe("success");
    },
  };
  it.each(Object.keys(ways))("%s", async (way) => {
    const kit = await boot();
    const code = await approve(kit);
    await ways[way](kit);
    expect(await redeem(kit, code)).toMatchObject(REFUSED);
    expect(await connections(kit)).toEqual([]);
  });

  it("not when one session ends: a connection made before would go on too", async () => {
    const kit = await boot();
    const code = await approve(kit);
    await kit.auth.revokeSession(kit.id, kit.sessionId);
    expect((await redeem(kit, code)).status).toBe(200);
  });

  it("the connection it became ends as any other, and is refreshed until then", async () => {
    const kit = await boot();
    const { body } = await redeem(kit, await approve(kit));
    const refresh = (token: string) =>
      kit.app.post("/auth/token", {
        grant_type: "refresh_token",
        refresh_token: token,
        client_id: "service",
      });
    const next = await refresh(body.refresh_token);
    expect(next.status).toBe(200);
    expect(await kit.auth.revokeOtherSessions(kit.id, kit.sessionId)).toBe(1);
    expect(await refresh(next.body.refresh_token)).toMatchObject(REFUSED);
  });
});

describe("a consent that waits", () => {
  const expectEnded = (res: FlowResponse) => {
    expect(codeOf(res)).toBeNull();
    expect(res.body.message, JSON.stringify(res.body)).toMatchObject({ level: "error" });
  };

  for (const way of ["without the password", "after the password"]) {
    it.each(Object.keys(stores))(`${way}: ends with the sign-ins, sessions: %s`, async (store) => {
      silent = way === "without the password";
      const kit = await boot(store);
      const click = await toConsent(kit);
      await new Promise((r) => setTimeout(r, 2));
      await kit.auth.revokeAllForUser(kit.id);
      expectEnded(await click());
    });
  }

  it("without the password: ends with the session it stands on, not with another", async () => {
    const kit = await boot();
    const { sessionId } = await kit.signIn();
    const first = await toConsent(kit);
    await kit.auth.revokeSession(kit.id, sessionId);
    expect(codeOf(await first())).toBeTruthy();
    const second = await toConsent(kit);
    await kit.auth.revokeSession(kit.id, kit.sessionId);
    expectEnded(await second());
  });

  it("is no session: not listed, not counted, no sign-in for its holder", async () => {
    const kit = await boot();
    await toConsent(kit);
    await approve(kit);
    expect(await kit.auth.listSessions(kit.id, { kind: "*" })).toHaveLength(1);
    expect(await kit.auth.revokeOtherSessions(kit.id, kit.sessionId)).toBe(0);
  });
});

describe("a store of codes of the app's own", () => {
  class OwnCodes extends AuthCodeStoreMemory {
    kept = (row: AuthCode): AuthCode => row;
    override async consume(code: string) {
      const row = await super.consume(code);
      return row && this.kept(row);
    }
  }
  it("needs no change when it returns what it got", async () => {
    const codes = new OwnCodes();
    codes.kept = (row) => JSON.parse(JSON.stringify(row)) as AuthCode;
    const kit = await boot("memory", codes);
    expect((await redeem(kit, await approve(kit))).status).toBe(200);
    const code = await approve(kit);
    await kit.auth.revokeAllForUser(kit.id);
    expect(await redeem(kit, code)).toMatchObject(REFUSED);
  });

  it("is refused when it loses the reservation, never let through", async () => {
    const codes = new OwnCodes();
    codes.kept = ({ tokenPolicy: { kind, ttl }, ...row }) => ({
      ...row,
      tokenPolicy: { kind, ttl },
    });
    const kit = await boot("memory", codes);
    const res = await redeem(kit, await approve(kit));
    expect(res).toMatchObject({ status: 500, body: { error: "server_error" } });
    expect(await connections(kit)).toEqual([]);
  });
});
