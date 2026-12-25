// Fixtures for check-refs-kept.integration.spec.ts: a row with a unique key next
// to its primary key, and two foreign keys to the same table.

@db.table 'kr_users'
export interface KrUser {
    @meta.id
    id: number

    name: string

    tenant: string
}

@db.table 'kr_docs'
@db.depth.limit 1
export interface KrDoc {
    @meta.id
    id: number

    @db.index.unique 'kr_slug'
    slug: string

    tenant: string

    status: string

    @db.rel.FK 'owner'
    ownerId?: KrUser.id

    @db.rel.FK 'reviewer'
    reviewerId?: KrUser.id

    @db.rel.to 'owner'
    owner?: KrUser

    @db.rel.to 'reviewer'
    reviewer?: KrUser
}
