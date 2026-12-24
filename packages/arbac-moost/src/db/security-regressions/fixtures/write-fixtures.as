// Fixtures for the write-permission regressions: a document with one field of
// every kind a replace treats its own way, and authors / books / groups with
// relations of every shape, cycles included.

@db.table 'wf_docs'
export interface WfDoc {
    @meta.id
    id: number

    name: string

    owner: string

    @db.index.unique 'wf_doc_code'
    code?: string

    @db.default 'std'
    level: string

    note?: string

    info?: {
        a?: string
        b?: string
    }

    strict?: {
        a: string
        b: string
    }

    @db.default '{"a":"da","b":"db"}'
    def?: {
        a?: string
        b?: string
    }

    @db.json
    settings?: {
        theme?: string
        size?: number
    }

    labels?: string[]

    secret?: string

    @db.writeOnly
    pin?: string

    @db.encrypted
    token?: string

    place?: {
        tenant?: string
        address?: {
            city?: string
            zip?: string
        }
    }

    @db.writable.create
    origin?: string

    @db.writable.create
    made?: {
        x?: string
        y?: string
    }

    @db.writable.update
    stage?: string

    @db.default.now
    @db.onUpdate.now
    updatedAt?: number.timestamp

    @db.column.version
    version: number
}

@db.view 'wf_doc_rows'
@db.view.for WfDoc
@db.view.joins WfCountry, `WfCountry.id = WfDoc.id`, 'left'
@db.view.writable
export interface WfDocRow extends WfDoc {
    extra?: WfCountry.name
}

@db.table 'wf_countries'
export interface WfCountry {
    @meta.id
    id: number

    name: string
}

@db.table 'wf_authors'
@db.depth.limit 3
export interface WfAuthor {
    @meta.id
    id: number

    name: string

    role: string

    @db.rel.FK
    countryId?: WfCountry.id

    @db.rel.to
    country?: WfCountry

    @db.rel.FK 'mentor'
    mentorId?: WfAuthor.id

    @db.rel.to 'mentor'
    mentor?: WfAuthor

    @db.rel.from 'mentor'
    mentees?: WfAuthor[]

    @db.rel.from 'author'
    books?: WfBook[]

    @db.rel.via WfMember
    groups?: WfGroup[]
}

@db.table 'wf_books'
@db.depth.limit 3
export interface WfBook {
    @meta.id
    id: number

    title: string

    @db.rel.FK 'author'
    authorId?: WfAuthor.id

    @db.rel.to 'author'
    author?: WfAuthor

    @db.rel.FK 'editor'
    editorId?: WfAuthor.id

    @db.rel.to 'editor'
    editor?: WfAuthor

    @db.rel.FK 'shelf'
    shelfId?: WfShelf.id

    @db.rel.to 'shelf'
    shelf?: WfShelf
}

// The database generates the key.
@db.table 'wf_shelves'
export interface WfShelf {
    @meta.id
    @db.default.increment
    id: number

    label: string
}

@db.view 'wf_book_rows'
@db.view.for WfBook
@db.view.joins WfCountry, `WfCountry.id = WfBook.id`, 'left'
@db.view.writable
export interface WfBookRow extends WfBook {
    extra?: WfCountry.name
}

@db.table 'wf_groups'
export interface WfGroup {
    @meta.id
    id: number

    title: string

    @db.rel.via WfMember
    members?: WfAuthor[]
}

@db.table 'wf_members'
export interface WfMember {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    authorId: WfAuthor.id

    @db.rel.FK
    groupId: WfGroup.id
}

// A time series: insert-only, and a written row cannot be read back. `id` is an ordinary field.
@db.table 'wf_readings'
@db.mongo.timeseries 'minute'
export interface WfReading {
    at: mongo.timeseries.time

    @db.mongo.timeseries.key
    site: string

    id: number
    value: number
    note?: string
}
