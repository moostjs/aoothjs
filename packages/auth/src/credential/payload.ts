import type { CredentialState } from "./types";

/**
 * The reserved {@link CredentialState} envelope keys (plus `token`, attached by
 * `listForUser`/atscript-db rows, and `_id`, MongoDB's own id of a row — copied
 * along it would make a rotated token's row collide with the old one). A
 * consumer's typed payload fields are
 * everything on a `CredentialState & TPayload` object that is NOT one of these.
 *
 * The `Record<…, true>` shape makes this self-syncing with {@link CredentialState}:
 * adding an envelope field without listing it here is a COMPILE error (the
 * record would be missing a required key), so a new field can never silently
 * leak into the extracted payload (and onto {@link import("./types").AuthContext}).
 * A payload field must never reuse one of these names.
 */
const ENVELOPE_KEY_FLAGS: Record<keyof CredentialState | "token" | "_id", true> = {
  userId: true,
  issuedAt: true,
  expiresAt: true,
  metadata: true,
  kind: true,
  parentCredentialId: true,
  rotatedAt: true,
  successor: true,
  sessionId: true,
  lastSeenAt: true,
  token: true,
  _id: true,
};
const ENVELOPE_KEYS: ReadonlySet<string> = new Set(Object.keys(ENVELOPE_KEY_FLAGS));

/**
 * Extract a credential's typed payload — every own enumerable key that is not a
 * reserved {@link CredentialState} envelope key (nor `exclude`). Used by the
 * field-mapping stores (JWT codec, atscript-db row adapter, which excludes its
 * metadata column) to round-trip customer root fields, and by the orchestrator
 * to surface them on `AuthContext` without leaking envelope internals (e.g.
 * `parentCredentialId`). An own `__proto__` key is skipped: assigning it would
 * set the result's prototype.
 */
export function credentialPayloadOf<TPayload extends object = object>(
  state: object,
  exclude?: string,
): TPayload {
  const out: Record<string, unknown> = {};
  // `Object.keys`, not `Object.entries`: no [key, value] pair per key (per request).
  for (const key of Object.keys(state)) {
    if (!ENVELOPE_KEYS.has(key) && key !== exclude && key !== "__proto__") {
      out[key] = (state as Record<string, unknown>)[key];
    }
  }
  return out as TPayload;
}
