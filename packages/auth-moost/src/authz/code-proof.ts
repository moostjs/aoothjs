import { pkceChallengeFor } from "@aooth/idp";

/**
 * What only a holder of both the code and its verifier can present, known when the
 * code is made: `/auth/token` gets the `challenge` from the verifier it is sent.
 */
export function codeProof(code: string, challenge: string): string {
  return pkceChallengeFor(`${code}.${challenge}`);
}
