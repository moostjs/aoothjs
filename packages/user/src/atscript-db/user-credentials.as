export interface AoothUserCredentials {
    @meta.id
    @db.default.uuid
    id: string

    @db.index.unique 'username_idx'
    username: string

    @db.column.version
    version: number.int

    @db.patch.strategy 'merge'
    password: {
        hash: string

        history: string[]

        lastChanged: number.timestamp
        isInitial: boolean
    }

    @db.patch.strategy 'merge'
    account: {
        active: boolean
        locked: boolean
        lockReason: string
        lockEnds: number.timestamp
        failedLoginAttempts: number
        lastLogin: number.timestamp
        pendingInvitation?: boolean
        // Created by a self-signup that has not set its password yet (cleared on activation)
        pendingSignup?: boolean
        // Id of the user who issued the pending invite (set by the invite flow, cleared on acceptance)
        invitedBy?: string
        // App context of the pending invite (`resolveInviteContext`) as JSON text; cleared on acceptance
        inviteContext?: string
        // Random marker of the CURRENT invite link; a re-invite rotates it, so older links answer 410
        inviteNonce?: string
        // Correspondence address whose inbox the user proved (invite click, OTP, email confirm); auth-owned, not a login handle
        verifiedEmail?: string
    }

    @db.patch.strategy 'merge'
    mfa: {
        methods: { name: string, confirmed: boolean, value: string, lastUsedWindow?: number.int }[]

        defaultMethod: string
        autoSend: boolean
    }

    @db.patch.strategy 'merge'
    trustedDevices?: {
        token: string
        ip?: string
        issuedAt: number.timestamp
        expiresAt: number.timestamp
        name?: string
    }[]

    // Recognition ledger — devices that completed a login (suppresses the new-sign-in notification; no security bypass)
    @db.patch.strategy 'merge'
    seenDevices?: {
        token: string
        ip?: string
        issuedAt: number.timestamp
        expiresAt: number.timestamp
        name?: string
    }[]

    // Passkeys (public keys) of the user; `id` is the credential id, both base64url
    @db.patch.strategy 'merge'
    passkeys?: {
        id: string
        publicKey: string
        alg: number.int
        signCount: number.int
        backedUp: boolean
        transports?: string[]
        name: string
        createdAt: number.timestamp
        lastUsedAt?: number.timestamp
    }[]

    // Hashes of the unused recovery codes: one-time codes for a user who lost the second factor
    recoveryCodes?: string[]
}
