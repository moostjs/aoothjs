// Fixture for write-lifecycle.integration.spec.ts — a create-only (`tenant`)
// and an update-only (`approvedBy`) field.

@db.table 'lc_docs'
export interface LcDoc {
    @meta.id
    id: number

    title: string

    @db.writable.create
    tenant: string

    @db.writable.update
    approvedBy?: string
}
