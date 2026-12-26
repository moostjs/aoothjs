// A number with a limit that a role may write and not read (op-limits.spec.ts).

@db.table 'oa_docs'
@db.depth.limit 2
export interface OaDoc {
    @meta.id
    id: number.int

    @expect.max 100
    margin: number.int

    @db.rel.from
    lines: OaLine[]
}

@db.table 'oa_lines'
export interface OaLine {
    @meta.id
    id: number.int

    @db.rel.FK
    docId: OaDoc.id

    @expect.max 100
    qty: number.int
}
