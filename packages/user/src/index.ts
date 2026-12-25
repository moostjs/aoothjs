// Types
export type {
  UserCredentials,
  PasswordData,
  AccountData,
  MfaData,
  MfaMethod,
  UserServiceConfig,
  PasswordConfig,
  LockoutConfig,
  LockoutOverride,
  PasswordPolicyDef,
  PasswordPolicyEvalFn,
  PasswordPolicyContext,
  PasswordPolicyInstance,
  UserStoreUpdate,
  DeepPartial,
  UserAuthErrorType,
  LoginResult,
  LockStatus,
  PasswordPolicyParams,
  PolicyCheckResult,
  TransferablePolicy,
  MfaMethodInfo,
  TotpConfig,
  TrustedDeviceRecord,
} from "./types";

export type {
  PasskeyAddOptions,
  PasskeyAnswer,
  PasskeyChallenge,
  PasskeyConfig,
  PasskeyDescriptor,
  PasskeyInfo,
  PasskeyInvalidReason,
  PasskeyLoginOptions,
  PasskeyLoginResult,
  PasskeyRecord,
  PasskeyRequest,
  PasskeyUseCounter,
} from "./passkey/types";

// Error
export {
  USER_AUTH_ERROR_CODES,
  USER_AUTH_ERROR_MESSAGES,
  UserAuthError,
  type UserAuthErrorCode,
} from "./errors";

// Service
export { MAX_PASSKEYS, UserService, SEEN_DEVICES_DEFAULT_CAP } from "./user-service";

// Store
export { UserStore } from "./store/user-store";
export { UserStoreMemory } from "./store/memory";
export {
  FederatedIdentityStore,
  pickDefinedProfile,
  type FederatedIdentity,
  type NewFederatedIdentity,
  type FederatedProfileSnapshot,
} from "./store/federated-identity-store";
export { FederatedIdentityStoreMemory } from "./store/federated-identity-store-memory";
export type { FederatedIdentityStoreMemoryOptions } from "./store/federated-identity-store-memory";

// Password
export { PasswordHasher } from "./password/hasher";
export { definePasswordPolicy, PasswordPolicy, normalizePolicies } from "./password/policy";
export {
  ppHasMinLength,
  ppHasUpperCase,
  ppHasLowerCase,
  ppHasNumber,
  ppHasSpecialChar,
  ppMaxRepeatedChars,
  PASSWORD_POLICY_MESSAGES,
  type PasswordPolicyMessageCode,
} from "./password/policies";

// MFA — TOTP + code helpers + recovery codes
export {
  generateTotpSecret,
  generateTotpUri,
  generateTotpCode,
  verifyTotpCode,
  generateMfaCode,
} from "./mfa/totp";
export { hashMfaCode, verifyMfaCode } from "./mfa/codes";
export { generateRecoveryCodes, hashRecoveryCode } from "./mfa/recovery-codes";

// Utilities
export { maskEmail, maskPhone, maskMfaValue, setAtPath } from "./utils";
