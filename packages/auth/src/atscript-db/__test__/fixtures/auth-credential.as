import { AoothCredentialMetadataBase } from '../../auth-credential'

@db.table 'aooth_credentials'
@db.depth.limit 0
export interface AoothAuthCredential {
    /**
     * Opaque token id. Server-generated UUID in `CredentialStoreAtscriptDb.persist`.
     * Also serves as the row PK so `findOne({ filter: { token } })` and
     * `deleteOne(token)` are O(1).
     */
    @meta.id
    token: string

    /** Owner. Indexed for `revokeAllForUser` / `listForUser` scans. */
    @db.index.plain
    userId: string

    issuedAt: number.timestamp

    @db.index.plain
    expiresAt: number.timestamp

    /**
     * "access" | "refresh" discriminant. Stored as a plain string to keep
     * the model adapter-portable — engines that lack an enum type collapse
     * literal unions to strings anyway.
     */
    kind?: string

    /** Set by refresh-token rotation. */
    parentCredentialId?: string
    rotatedAt?: number.timestamp

    /**
     * Set alongside `rotatedAt` on a rotated refresh row: the successor pair
     * the rotation produced, re-delivered verbatim on a within-grace
     * re-presentation of this token (idempotent grace hits mint nothing).
     */
    @db.json
    successor?: {
        accessToken: string
        accessExpiresAt: number.timestamp
        refreshToken: string
        refreshExpiresAt: number.timestamp
    }

    /**
     * Stable session-family id. Minted once at login, copied forward on every
     * rotation. Indexed so a store could group/revoke a family natively.
     */
    @db.index.plain
    sessionId?: string

    /** Last-activity timestamp; written only under `trackLastSeen`. */
    lastSeenAt?: number.timestamp

    /**
     * Customer-typed payload — proves that root fields a consumer adds when
     * they `extends AoothAuthCredential` persist + round-trip as REAL typed
     * columns (the replacement for the dropped free-form `claims` blob).
     * A scalar column...
     */
    scope?: string

    /** ...and a structured typed column (validated, not a free-form blob). */
    @db.json
    grants?: {
        roles?: string[]
        tenantId?: string
    }

    /**
     * Consumer-declared credential-metadata column (the envelope no longer
     * ships one) — fully typed `@db.json`, mapped through the store's
     * `metadataField` option. In a real app this field carries
     * `@aooth.auth.metadata` and is resolved at boot by
     * `getAoothCredentialMetadataSpec`; the fixture build has no arbac-moost
     * plugin, so the spec threads `metadataField: 'metadata'` manually.
     * Shape comes from the exported `AoothCredentialMetadataBase` — the
     * single-sourced framework envelope keys (the recommended consumer form).
     */
    @db.json
    metadata?: AoothCredentialMetadataBase
}
