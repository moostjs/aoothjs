// Related rows whose fields hold more than their declared leaves: an array of
// objects, an object with undeclared keys. And a table without a key.
@db.table 'ss_shelves'
export interface SsShelf {
    @meta.id
    id: number

    title: string

    @db.rel.from
    boxes?: SsBox[]
}

@db.table 'ss_boxes'
export interface SsBox {
    @meta.id
    id: number

    label: string

    lines: {
        p: string
        q: string
    }[]

    @db.json
    extra: {
        known: string
        [/^x_/]: string
    }

    @db.rel.FK
    shelfId?: SsShelf.id

    @db.rel.to
    shelf?: SsShelf
}

@db.table 'ss_logs'
export interface SsLog {
    line: string

    items: {
        p: string
        q: string
    }[]
}
