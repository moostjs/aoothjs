/** A credential model whose metadata shape was written by hand, without `scope`. */
@db.table 'own_metadata_credentials'
@db.depth.limit 0
export interface OwnMetadataCredential {
    @meta.id
    token: string
    userId: string
    issuedAt: number.timestamp
    expiresAt: number.timestamp
    kind?: string
    parentCredentialId?: string
    rotatedAt?: number.timestamp
    @db.json
    successor?: {
        accessToken: string
        accessExpiresAt: number.timestamp
        refreshToken: string
        refreshExpiresAt: number.timestamp
    }
    sessionId?: string
    lastSeenAt?: number.timestamp
    @db.json
    metadata?: {
        credentialKind?: string
        authzClientId?: string
        accessTtl?: number
        refreshRotation?: string
        rotationGraceMs?: number
    } & { geoCity?: string }
}
