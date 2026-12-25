# Annotations for `.as` models

`arbacPlugin()` of `@aooth/arbac-moost/plugin` registers them. All stand above a **field**.

| Annotation                                              | On                                                                                           | Effect                                                                                                         |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `@arbac.role`                                           | the column with the role names, one per model. `AoothArbacUserCredentials` has it on `roles` | roles of the user ([arbac.md](arbac.md#roles-and-attributes-of-the-user))                                      |
| `@arbac.attribute`                                      | any number of columns                                                                        | the column is in `attrs` of a scope                                                                            |
| `@arbac.userId`                                         | one column                                                                                   | the id of the user, if it is not `@meta.id`. Never on `username`: nobody is found then, everybody gets a `403` |
| `@aooth.user.email`, `@aooth.user.phone`                | one column each, **with `@db.index.unique`**                                                 | login name, address for codes and notices ([user.md](user.md#email-and-phone-as-login-names))                  |
| `@aooth.auth.metadata`                                  | one `@db.json` column of the session table                                                   | IP address, browser, label, scope of a token ([auth-stores.md](auth-stores.md#database))                       |
| `@arbac.attenuate.role`, `@arbac.attenuate.attr 'name'` | columns of the session table                                                                 | a token with fewer rights ([scopes.md](scopes.md#tokens-with-fewer-rights))                                    |

- With `@db.table.preferredId.uniqueIndex` on the user table and no `@arbac.userId`, the user is looked up by that column, not by the id: everybody gets no roles. Put `@arbac.userId` on `id`.
- When you declare `password`, `account`, `mfa`, `passkeys` or `trustedDevices` again in your model, repeat `@db.patch.strategy 'merge'`: else each sign-in overwrites the whole object.
- Annotations of forms (`@ui.form.*`, `@wf.context.pass`): [forms.md](forms.md). `@db.*`, `@expect.*`, `@meta.*` belong to Atscript.

Docs: https://aooth.moost.org/moost/atscript · https://aooth.moost.org/arbac/attenuation
