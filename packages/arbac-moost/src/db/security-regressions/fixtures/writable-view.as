// Fixtures for writable-view.spec.ts: a tenant-scoped, versioned ticket table
// (unique code, merge-strategy object, TO relation to its owner, FROM relation
// to its notes) and its read model — a `@db.view.writable` view that extends
// it with a left-joined column, a computed column and a host-computed field.

@db.table 'wv_users'
export interface WvUser {
    @meta.id
    id: number

    name: string

    tenant: string
}

@db.table 'wv_tickets'
@db.depth.limit 1
export interface WvTicket {
    @meta.id
    id: number

    @db.index.unique 'wv_ticket_code'
    code: string

    title: string

    tenant: string

    estimate: number

    @db.default 0
    spent: number

    @db.patch.strategy 'merge'
    settings?: {
        theme?: string
        locked?: string
    }

    @db.column.version
    version: number

    @db.rel.FK
    ownerId?: WvUser.id

    @db.rel.to
    owner?: WvUser

    @db.rel.from
    notes?: WvNote[]
}

@db.table 'wv_notes'
@db.depth.limit 1
export interface WvNote {
    @meta.id
    id: number

    body: string

    tenant: string

    @db.rel.FK
    ticketId?: WvTicket.id

    @db.rel.to
    ticket?: WvTicket
}

@db.view 'wv_ticket_rows'
@db.view.for WvTicket
@db.view.joins WvUser, `WvUser.id = WvTicket.ownerId`, 'left'
@db.view.writable
export interface WvTicketRow extends WvTicket {
    ownerName?: WvUser.name

    @db.compute `estimate - spent`
    remaining: number

    @db.compute.host 'title'
    @db.compute.host 'tenant'
    badge?: string
}
