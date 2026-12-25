import { AoothAuthCredential, AoothCredentialMetadataBase } from '@aooth/auth/atscript-db/model'

// A table of sessions as an app declares it.
@db.table 'auth_sessions'
export interface AuthSession extends AoothAuthCredential {
    @db.json
    metadata?: AoothCredentialMetadataBase
}
