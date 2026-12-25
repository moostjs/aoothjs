import { AoothUserCredentials } from '../../user-credentials.as'

@db.table 'shop_users'
export interface ShopUser extends AoothUserCredentials {
    @db.index.unique
    @normalize.trim
    @normalize.lowercase
    email?: string.email
}

/** Names in one form, however they were typed. */
annotate ShopUser {
    @normalize.trim
    @normalize.lowercase
    username
}
