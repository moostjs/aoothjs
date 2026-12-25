import { AoothUserCredentials } from '@aooth/user/atscript-db/model'

@db.table 'lowercase_users'
export interface LowercaseUser extends AoothUserCredentials {
}

annotate LowercaseUser {
    @normalize.trim
    @normalize.lowercase
    username
}
