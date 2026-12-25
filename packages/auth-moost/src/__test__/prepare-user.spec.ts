import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { OAUTH_CSRF_COOKIE } from "../oauth/oauth-csrf";
import type { OAuthRuntime } from "../oauth/oauth-runtime";
import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
} from "./flow-utils";

// `prepareUser` runs for every new account. These specs cover the paths where
// the account's owner is not an invited one: self-signup and federated sign-up.

type Input = { email?: string; emailVerified?: boolean };

const EMAIL = "new@example.test";
let result: Record<string, unknown> | undefined;
let profile: { email?: string; emailVerified?: boolean };
let federatedUser: string;
let trustAll: boolean;
const inputs: Input[] = [];
const delivered: Array<{ code?: string }> = [];

@Inherit()
@Injectable()
@Controller()
class PrepareWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload as { code?: string });
  }
  protected override resolveSignupPolicy() {
    return { allowSignup: true, collectUsername: false };
  }
  protected override prepareUser(input: Input) {
    inputs.push(input);
    return result as Record<string, unknown>;
  }
  protected override resolveFederatedEmailTrust(ctx: never, claims: never) {
    return trustAll || super.resolveFederatedEmailTrust(ctx, claims);
  }
  /** A provider whose profile has just created `federatedUser`. */
  protected override oauthRuntime(): Promise<OAuthRuntime> {
    return Promise.resolve({
      registry: {
        verifyState: async () => ({ provider: "test", random: "seed" }),
        deriveSeededPkce: () => ({ verifier: "v", nonce: "n" }),
        require: () => ({
          exchange: async () => ({ provider: "test", subject: "sub-1", ...profile }),
        }),
        redirectUri: () => "https://app.test/callback",
      },
      federated: {
        resolveUser: async (_: unknown, opts: { prepare: () => Promise<unknown> }) => {
          await opts.prepare();
          return { kind: "created", userId: federatedUser };
        },
        isLinked: async () => true,
      },
    } as unknown as OAuthRuntime);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  result = {};
  profile = {};
  trustAll = false;
  inputs.length = 0;
  delivered.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

const boot = () => prepareFlowApp({ workflowClass: PrepareWorkflow });
const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;

async function signUp(app: PreparedFlowApp): Promise<FlowResponse> {
  const started = await app.start("auth/signup/flow");
  const atCode = await app.submit(started.body.wfs, { formData: { email: EMAIL } });
  return app.submit(atCode.body.wfs, {
    formData: { code: delivered.at(-1)!.code, rememberDevice: false },
  });
}

async function federatedSignUp(app: PreparedFlowApp): Promise<FlowResponse> {
  federatedUser = await app.seedUser("fed-user", "Password123!");
  return app.post(
    "/auth/trigger",
    { wfid: "auth/login/flow", input: { formData: { state: "s", code: "c" } } },
    { cookie: `${OAUTH_CSRF_COOKIE}=seed` },
  );
}

describe("a prepareUser that returns nothing", () => {
  beforeEach(() => {
    result = undefined;
  });

  it("a signup, and the same one continued after it was abandoned", async () => {
    const app = await boot();
    expect(formOf(await signUp(app))).toBe("SetPasswordForm");
    vi.setSystemTime(Date.now() + 120_000); // past the first code's resend wait
    const later = await signUp(app);
    expect(formOf(later), JSON.stringify(later.body).slice(0, 300)).toBe("SetPasswordForm");
  });

  it("a federated sign-up", async () => {
    const res = await federatedSignUp(await boot());
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
    expect(inputs).toHaveLength(1);
  });
});

// WHY: an app that derives a tenant or a role from the address must know
// whether anyone proved it — a provider also passes on unverified addresses.
describe("prepareUser knows whether the email is verified", () => {
  it("true for a signup: its code proved the inbox", async () => {
    await signUp(await boot());
    expect(inputs).toEqual([{ email: EMAIL, roles: [], emailVerified: true }]);
  });

  for (const [name, claims, trusted, expected] of [
    ["the provider verified it", { email: EMAIL, emailVerified: true }, false, true],
    ["the provider did not", { email: EMAIL, emailVerified: false }, false, false],
    ["the provider does not say", { email: EMAIL }, false, false],
    ["the app trusts the provider anyway", { email: EMAIL }, true, true],
  ] as const) {
    it(`${String(expected)} for a federated sign-up when ${name}`, async () => {
      profile = claims;
      trustAll = trusted;
      await federatedSignUp(await boot());
      expect(inputs).toEqual([{ email: EMAIL, roles: [], emailVerified: expected }]);
    });
  }

  it("absent when the profile carries no email", async () => {
    await federatedSignUp(await boot());
    expect(inputs).toEqual([{ email: undefined, roles: [] }]);
  });
});
