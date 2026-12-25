import { AoothUserCredentials } from '@aooth/user/atscript-db/model'

// A user table with columns that only the app can fill.
@db.table 'federated_users'
export interface FederatedUser extends AoothUserCredentials {
    roles: string[]
    tenantId: string
}
