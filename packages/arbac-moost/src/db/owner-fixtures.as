// Fixtures for row-owner.integration.spec.ts: rows that belong to a tenant.

@db.table 'ro_authors'
@db.table.ownedBy 'tenant'
export interface RoAuthor {
    @meta.id
    id: number

    tenant: string

    name: string

    secret?: string
}

@db.table 'ro_books'
@db.table.ownedBy 'tenant'
export interface RoBook {
    @meta.id
    id: number

    tenant: string

    title: string

    price?: number

    @db.rel.FK
    authorId?: RoAuthor.id

    @db.rel.to
    @db.rel.filterable
    author?: RoAuthor
}
