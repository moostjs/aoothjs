import {
  FakeIdentityProvider,
  FederatedLoginService,
  type FederatedPolicy,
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

/** Offers "Continue with Google", asks for no second factor and records what it delivers. */
@Inherit()
@Injectable()
@Controller()
export class FederatedWorkflow extends FlowWorkflow {
  static delivered: AuthDeliveryPayload[] = [];
  static deliverError: Error | undefined;
  protected override resolveAlternateCredentials(ctx: AuthWfCtx) {
    const alternate = super.resolveAlternateCredentials(ctx) as object;
    return { ...alternate, ssoProviders: [{ id: "google", label: "Google" }] } as never;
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
}

export interface FederatedApp extends PreparedFlowApp {
  federated: FederatedIdentityStoreMemory;
  idp: FakeIdentityProvider;
  /** Click "Continue with Google" on the login form. */
  beginSignIn: () => Promise<Leg1>;
  /** `GET /auth/oauth/google/link` with these headers. */
  beginLink: (headers: Record<string, string>) => Promise<Leg1>;
  /** The provider sends the browser back: the callback page starts the login flow. */
  callback: (leg: Leg1, code: string, headers?: Record<string, string>) => Promise<FlowResponse>;
}

/** {@link prepareFlowApp} with a fake Google and `OAuthController` mounted. */
export async function prepareFederatedApp(
  opts: PrepareFlowOpts & { policy?: FederatedPolicy } = {},
): Promise<FederatedApp> {
  const { policy, ...flowOpts } = opts;
  FederatedWorkflow.delivered = [];
  FederatedWorkflow.deliverError = undefined;
  const federated = new FederatedIdentityStoreMemory();
  const idp = new FakeIdentityProvider({ id: "google" });
  const registry = new OAuthProviderRegistry({
    baseUrl: "https://app.test",
    stateSecret: "test-oauth-state-secret-0123456789",
    providers: [idp],
    ...(policy && { policy }),
  });
  const app = await prepareFlowApp({
    workflowClass: FederatedWorkflow,
    extraControllers: [OAuthController],
    provide: (users) => [
      [OAuthProviderRegistry, () => registry],
      [
        FederatedLoginService,
        () => new FederatedLoginService({ users, federated, policy: registry.policy }),
      ],
      [FEDERATED_IDENTITY_STORE_TOKEN, () => federated],
    ],
    ...flowOpts,
  });
  const leg1 = (target: string | null, setCookies: string[]): Leg1 => ({
    state: new URL(target!).searchParams.get("state")!,
    cookie: setCookies.find((c) => c.startsWith("aooth_oauth="))!.split(";")[0],
  });
  return {
    ...app,
    federated,
    idp,
    beginSignIn: async () => {
      const form = await app.start("auth/login/flow");
      const res = await app.submit(form.body.wfs, {
        action: "sso",
        formData: { ssoProvider: "google" },
      });
      return leg1(res.body.next.action.target, res.setCookies);
    },
    beginLink: async (headers) => {
      const res = await app.get("/auth/oauth/google/link?redirect=/settings", headers);
      return leg1(res.response!.headers.get("location"), res.setCookies);
    },
    callback: ({ state, cookie }, code, headers = {}) =>
      app.start("auth/login/flow", { cookie, ...headers }, { formData: { state, code } }),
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
