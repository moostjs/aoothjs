export {
  type ArbacUserTable,
  AtscriptArbacUserProvider,
  type AtscriptArbacUserProviderOptions,
  ArbacUserRecordCache,
  type ArbacUserRecordCacheOptions,
} from "./auto-provider";
export {
  type ArbacAttenuationSpec,
  extractAttenuation,
  getArbacAttenuationSpec,
  validateAttenuationTargets,
} from "./attenuation-extract";
export { type AoothUserHandleSpec, getAoothUserHandleSpec } from "@aooth/user/atscript-db";

export { AoothArbacUserCredentials } from "./models/user.as";
