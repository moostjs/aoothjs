import {
  FakeIdentityProvider,
  FederatedLoginService,
  type FederatedLoginServiceDeps,
  type FederatedPolicy,
  type IdentityProvider,
  type NormalizedProfile,
  OAuthProviderRegistry,
} from "@aooth/idp";
import { FederatedIdentityStoreMemory } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";

import { OAuthController } from "../oauth/oauth.controller";
import { FEDERATED_IDENTITY_STORE_TOKEN } from "../oauth/oauth-tokens";
import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
  type PrepareFlowOpts,
} from "./flow-utils";

export const OAUTH_STATE_SECRET = "test-oauth-state-secret-0123456789";

/** Offers "Continue with …" for every provider, asks for no second factor and records what it delivers. */
@Inherit()
@Injectable()
@Controller()
export class FederatedWorkflow extends FlowWorkflow {
  static delivered: AuthDeliveryPayload[] = [];
  static deliverError: Error | undefined;
  static reasons: string[] = [];
  static ssoProviders: { id: string; label: string }[] = [];
  protected override resolveOAuthErrorRedirect(ctx: AuthWfCtx, reason: string) {
    FederatedWorkflow.reasons.push(reason);
    return super.resolveOAuthErrorRedirect(ctx, reason);
  }
  protected override resolveAlternateCredentials(ctx: AuthWfCtx) {
    const alternate = super.resolveAlternateCredentials(ctx) as object;
    return { ...alternate, ssoProviders: FederatedWorkflow.ssoProviders } as never;
  }
  protected override resolveMfaPolicy() {
    return { mode: "disabled", availableTransports: [] } as never;
  }
  protected override deliver(payload: AuthDeliveryPayload): void {
    FederatedWorkflow.delivered.push(payload);
    if (FederatedWorkflow.deliverError) throw FederatedWorkflow.deliverError;
  }
}

/** One leg-1 redirect to the provider: the signed state and the browser's cookie. */
export interface Leg1 {
  state: string;
  cookie: string;
  /** What the browser is sent to the provider with. */
  query: URLSearchParams;
  /** The provider in the address of the callback page. */
  provider: string | undefined;
}

export interface FederatedApp extends PreparedFlowApp {
  federated: FederatedIdentityStoreMemory;
  idp: FakeIdentityProvider;
  /** Click "Continue with Google", or another provider, on the login form. */
  beginSignIn: (providerId?: string) => Promise<Leg1>;
  /** Why sign-ins failed, as the server's log gets it. */
  reasons: string[];
  /** `GET /auth/oauth<path>`: a route that leads to a provider. */
  beginAt: (path: string, headers?: Record<string, string>) => Promise<Leg1>;
  /** `GET /auth/oauth/google/link` with these headers. */
  beginLink: (headers: Record<string, string>) => Promise<Leg1>;
  /** The provider sends the browser back: the callback page starts the login flow. */
  callback: (leg: Leg1, code: string, headers?: Record<string, string>) => Promise<FlowResponse>;
}

/** {@link prepareFlowApp} with a fake Google and `OAuthController` mounted. */
export async function prepareFederatedApp(
  opts: PrepareFlowOpts & {
    policy?: FederatedPolicy;
    providers?: IdentityProvider[];
    /** In place of `FederatedLoginService`. */
    loginClass?: new (deps: FederatedLoginServiceDeps) => FederatedLoginService;
  } = {},
): Promise<FederatedApp> {
  const { policy, providers = [], loginClass = FederatedLoginService, ...flowOpts } = opts;
  FederatedWorkflow.delivered = [];
  FederatedWorkflow.deliverError = undefined;
  FederatedWorkflow.reasons = [];
  FederatedWorkflow.ssoProviders = ["google", ...providers.map(({ id }) => id)].map((id) => ({
    id,
    label: id,
  }));
  const federated = new FederatedIdentityStoreMemory();
  const idp = new FakeIdentityProvider({ id: "google" });
  const registry = new OAuthProviderRegistry({
    baseUrl: "https://app.test",
    stateSecret: OAUTH_STATE_SECRET,
    providers: [idp, ...providers],
    ...(policy && { policy }),
  });
  const app = await prepareFlowApp({
    workflowClass: FederatedWorkflow,
    extraControllers: [OAuthController],
    provide: (users) => [
      [OAuthProviderRegistry, () => registry],
      [FederatedLoginService, () => new loginClass({ users, federated, policy: registry.policy })],
      [FEDERATED_IDENTITY_STORE_TOKEN, () => federated],
    ],
    ...flowOpts,
  });
  const leg1 = (target: string | null, setCookies: string[]): Leg1 => {
    const query = new URL(target!).searchParams;
    return {
      state: query.get("state")!,
      cookie: setCookies.find((c) => /^(__Host-)?aooth_oauth=/.test(c))!.split(";")[0],
      query,
      provider: new URL(query.get("redirect_uri")!).pathname.split("/").at(-2),
    };
  };
  const beginAt = async (path: string, headers?: Record<string, string>) => {
    const res = await app.get(`/auth/oauth${path}`, headers);
    return leg1(res.response!.headers.get("location"), res.setCookies);
  };
  return {
    ...app,
    federated,
    idp,
    reasons: FederatedWorkflow.reasons,
    beginAt,
    beginSignIn: async (ssoProvider = "google") => {
      const form = await app.start("auth/login/flow");
      const res = await app.submit(form.body.wfs, {
        action: "sso",
        formData: { ssoProvider },
      });
      return leg1(res.body.next.action.target, res.setCookies);
    },
    beginLink: (headers) => beginAt("/google/link?redirect=/settings", headers),
    callback: ({ state, cookie, provider }, code, headers = {}) =>
      app.start("auth/login/flow", { cookie, ...headers }, { formData: { state, code, provider } }),
  };
}

/** What the fake provider answers for a code. */
export const googleProfile = (
  over: Partial<NormalizedProfile> = {},
): Omit<NormalizedProfile, "provider"> => ({
  subject: "s1",
  email: "ann@example.com",
  emailVerified: true,
  raw: {},
  ...over,
});
