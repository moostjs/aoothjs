---
description: Keep sessions in a table of your own database - set-up, own fields, a column for metadata, and how expired rows are deleted.
---

# Store Sessions in Your Database

Sessions live next to your other tables, survive a restart, and work with several instances. Any database that [Atscript DB](https://db.atscript.dev) supports will do.

You need a project that compiles `.as` files with Vite, as the [Quick Start](/guide/quick-start) sets it up. The line `ssr: { noExternal: [/^@aooth\//] }` in its `vite.config.js` is needed too, because the package brings its model as an `.as` file.

```bash
npm install @aooth/auth @atscript/db @atscript/db-sqlite better-sqlite3
```

```ts
// src/auth.ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreAtscriptDb } from "@aooth/auth/atscript-db";
import { AoothAuthCredential } from "@aooth/auth/atscript-db/model.as";
import { syncSchema } from "@atscript/db/sync";
import { createAdapter } from "@atscript/db-sqlite";
import { User } from "./user.as";

export const db = createAdapter("./shop.db");
await syncSchema(db, [User, AoothAuthCredential]); // all your tables, in one call

export const auth = new AuthCredential({
  store: new CredentialStoreAtscriptDb({ table: db.getTable(AoothAuthCredential) }),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true }, // the table holds hashes, no usable tokens
});
```

`User` is the model of [your user table](/guide/atscript-db).

::: danger Name all your tables
`syncSchema()` deletes the tables that are missing in the list, with all rows. Call it once, with every model of the app. If you use the command `asc db sync`, you need a model of your own: see [Create the table](/guide/atscript-db#create-the-table-and-the-user-service).
:::

Each token is a row, with `userId`, `sessionId` and `expiresAt` among its columns. This is enough for sign-in and sign-out. For the two things below, make a model of your own.

## Your own fields

A [field that you pass to `issue()`](./credentials#keep-your-own-fields) needs a column. Otherwise the sign-in fails with `shopId: Unexpected property`.

```atscript
// src/session.as
import { AoothAuthCredential, AoothCredentialMetadataBase } from '@aooth/auth/atscript-db/model'

@db.table 'aooth_credentials'
export interface Session extends AoothAuthCredential {
    shopId?: string

    @db.json
    metadata?: AoothCredentialMetadataBase & { country?: string }
}
```

The table has the same name as before, so the sessions in it stay, and [the columns are added](https://db.atscript.dev/sync/change-fields). With another name everybody is signed out once.

`src/auth.ts` then uses the model:

```ts
// src/auth.ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreAtscriptDb } from "@aooth/auth/atscript-db";
import { syncSchema } from "@atscript/db/sync";
import { createAdapter } from "@atscript/db-sqlite";
import { Session } from "./session.as";
import { User } from "./user.as";

export const db = createAdapter("./shop.db");
await syncSchema(db, [User, Session]);

export const auth = new AuthCredential<{ shopId?: string | null }>({
  store: new CredentialStoreAtscriptDb({
    table: db.getTable(Session),
    metadataField: "metadata",
  }),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true },
});
```

An optional column that is empty comes back as `null`, so the type says `string | null`.

## The metadata column {#metadata-column-options-and-the-fail-closed-rule}

The model of the package has no column for [metadata](./credentials#keep-where-the-sign-in-came-from). Add one, as above, if you want any of these:

- the IP address, browser or label in the [list of sessions](./sessions)
- [personal access tokens, CLI sessions](./api-tokens), or a sign-in with a refresh lifetime of its own
- [sign-in for other apps](/moost/authorization-server)

Without the column the store drops address, browser and label, and warns once. It **refuses** what would make a token stronger if it got lost, such as its kind: `issue()` throws `INVALID_CONFIG`, and the text names what is missing.

- Build the type on `AoothCredentialMetadataBase`. It has all keys that Aooth writes, among them the `scope` and the name of [other apps](/moost/sessions#kinds). A type of your own without these fields loses them, with one warning.
- A key of your own must be in the column and in the [TypeScript type](./credentials#keep-where-the-sign-in-came-from). If it is only in the type, every sign-in fails with `metadata.country: Unexpected property`.
- The column cannot have the name of another column of the row.

| `metadataField` | Meaning                                                                                                                                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a name          | This column                                                                                                                                                                                                            |
| left out        | The field that has the annotation `@aooth.auth.metadata`. It comes from the Atscript plugin of `@aooth/arbac-moost`, so an app with [roles](/guide/atscript-db) can write it above `@db.json` and leave the option out |
| `false`         | No column, and no warning                                                                                                                                                                                              |

## Expired rows are deleted {#delete-expired-rows}

You need no job for old rows. The store deletes those whose `expiresAt` is more than 24 hours ago, at most 500 with every hundredth new row. An expired row also goes when somebody presents its token, and when the sessions of its user are listed.

A session that is in use stays, however old its sign-in is: only the end counts.

To keep the rows longer:

```ts
new CredentialStoreAtscriptDb({
  table: db.getTable(Session),
  deleteExpiredAfterMs: 90 * 24 * 60 * 60_000, // 90 days
});
```

- **`false`** turns it off. Then delete the rows yourself, on a schedule.
- **Not inside a transaction of yours.** When you issue tokens in one, the store waits for the next new row outside of it.
- **It is no history of sign-ins.** Listing the sessions of a user deletes the expired ones with every setting, and so does a sign-out. Write a log of your own if you need one.
- **A table of yours that refers to these rows** needs [`@db.rel.onDelete`](https://db.atscript.dev/relations/referential-actions) with `'cascade'` or `'setNull'`. Without a rule a SQL database refuses to delete a row that is referred to, and up to 500 expired rows stay with it. MongoDB deletes it, and the reference points to nothing.

## Read from the primary

Do not give the store a connection to a replica. A session that has just ended could still be there.

## Next steps

- [Protect Stored Tokens](./store-security)
- [List and End Sessions](./sessions)
- [API: database store](/api/auth#subpath-aooth-auth-atscript-db)
