import { ArbacUserProvider, useArbac } from "@aooth/arbac-moost";
import { Injectable, Optional, useControllerContext } from "moost";

/** The app's ARBAC user provider, when it registered one (an `@Injectable()` class). */
@Injectable("FOR_EVENT")
class RegisteredArbacUser {
  constructor(@Optional() readonly provider?: ArbacUserProvider) {}
}

/**
 * Internal: `useArbac()`, or `undefined` in an app without ARBAC (no event context, or no
 * `ArbacUserProvider` registered). A registered provider that cannot be created throws:
 * the app has ARBAC, so nothing may be answered without it.
 */
export async function appArbac(): Promise<ReturnType<typeof useArbac> | undefined> {
  let arbac: ReturnType<typeof useArbac>;
  let controller: ReturnType<typeof useControllerContext>;
  try {
    arbac = useArbac();
    controller = useControllerContext();
  } catch {
    return undefined;
  }
  const { provider } = await controller.instantiate(RegisteredArbacUser);
  // Not registered: DI yields nothing, or the bare abstract class.
  return typeof provider?.getUserId === "function" ? arbac : undefined;
}
