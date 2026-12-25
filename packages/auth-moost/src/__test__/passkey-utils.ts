import type { UserServiceConfig } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { expect } from "vite-plus/test";

import {
  Authenticator,
  ORIGIN,
  RP_ID,
  type Tweaks,
} from "../../../user/src/passkey/__test__/authenticator";
import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWfCtx, AuthWfMfaPolicy } from "../workflow/auth-workflow.ctx";
import { type FlowResponse, type PreparedFlowApp } from "./flow-utils";
import { FederatedWorkflow } from "./federated-utils";

export { Authenticator } from "../../../user/src/passkey/__test__/authenticator";

export const PASSWORD = "Password123!";

export const PASSKEYS: UserServiceConfig = {
  passkeys: { rpId: RP_ID, rpName: "Shop", origins: [ORIGIN] },
  deviceTrust: { secret: "test-device-trust-secret" },
};

/** What the tests change of {@link PasskeyWorkflow}; {@link resetPasskeyWorkflow} sets the defaults. */
interface Knobs {
  signIn: boolean;
  offer: boolean;
  risk: boolean;
  trust: { enabled: boolean; optIn: boolean };
  /** `undefined`: the default policy. */
  policy?: Omit<AuthWfMfaPolicy, "issuer">;
  locked: "passkey"[];
  delivered: AuthDeliveryPayload[];
  /** `ctx.passkey?.signIn` as `afterLogin` saw it, one entry per sign-in. */
  signedInWith: unknown[];
}
export const knobs = {} as Knobs;
export function resetPasskeyWorkflow(): void {
  Object.assign(knobs, {
    signIn: true,
    offer: false,
    risk: false,
    trust: { enabled: false, optIn: false },
    policy: undefined,
    locked: [],
    delivered: [],
    signedInWith: [],
  } satisfies Knobs);
}

@Inherit()
@Injectable()
@Controller()
export class PasskeyWorkflow extends FederatedWorkflow {
  protected override resolveAlternateCredentials(ctx: AuthWfCtx) {
    const alternate = super.resolveAlternateCredentials(ctx) as object;
    return { ...alternate, passkey: knobs.signIn } as never;
  }
  protected override resolvePasskeyOffer() {
    return knobs.offer;
  }
  protected override async resolveRiskStepUp() {
    return { require: knobs.risk };
  }
  protected override resolveDeviceTrust() {
    return { ...knobs.trust, skipsMfa: true };
  }
  protected override resolveLockedMfaTransports() {
    return knobs.locked;
  }
  protected override resolveMfaPolicy() {
    const usual = {
      mode: "optional" as const,
      availableTransports: ["totp" as const, "passkey" as const],
    };
    return { ...(knobs.policy ?? usual), issuer: "Shop" } as never;
  }
  protected override deliver(payload: AuthDeliveryPayload): void {
    knobs.delivered.push(payload);
  }
  protected override afterLogin(ctx: AuthWfCtx): void {
    knobs.signedInWith.push(ctx.passkey?.signIn);
  }
}

export const formOf = (res: FlowResponse): string | undefined =>
  res.body.inputRequired?.payload?.id;
export const publicOf = (res: FlowResponse) => res.body.inputRequired?.context?.public ?? {};
export const requestOf = (res: FlowResponse) => publicOf(res).passkey;
export const errorOf = (res: FlowResponse): string | undefined =>
  Object.values(res.body.inputRequired?.context?.errors ?? {})[0] as string | undefined;
export const REFUSED = "This passkey was not accepted. Please try again.";

/** What `AsPasskey` sends for the open request of `at`. */
export function answer(
  device: Authenticator,
  at: FlowResponse,
  { tweaks, ...fields }: { tweaks?: Tweaks; [field: string]: unknown } = {},
) {
  const { kind, options } = requestOf(at);
  const made = kind === "add" ? device.create(options, tweaks) : device.get(options, tweaks);
  return { action: "passkey", formData: { passkey: JSON.stringify(made), ...fields } };
}

/** Add `device` to the account `id`, past the workflows. */
export async function addPasskey(app: PreparedFlowApp, id: string, device: Authenticator) {
  const { options, challenge } = await app.users.passkeyAddOptions(id);
  const uses = { hit: async () => 1 };
  const response = device.create(options);
  return app.users.addPasskey(id, { response, challenge, uses, name: "Phone" });
}

export function expectSignedIn(res: FlowResponse, id: string): void {
  expect(res.body.finished, JSON.stringify(res.body).slice(0, 400)).toBe(true);
  expect(res.body.data).toMatchObject({ userId: id, accessToken: expect.any(String) });
}
