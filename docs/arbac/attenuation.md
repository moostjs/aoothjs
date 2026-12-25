---
description: Give a token fewer rights than its user - only some roles, only some regions - for scripts and access tokens, and to see the app as another role.
---

# Tokens with Fewer Rights

An export script of Ana should read orders, and nothing else. Give its token a part of her rights: some of her roles, or a smaller value for one of her attributes. Such a token can never do more than its user.

```ts
await auth.issue(userId, {
  kind: "pat", // a personal access token
  ttl: 90 * 24 * 60 * 60_000,
  refresh: false,
  onlyRoles: ["viewer"], // of the roles that Ana has
  onlyRegions: ["North"], // of the regions that Ana has
});
```

For a token without these fields nothing changes.

On this page a user has a list of regions, `@arbac.attribute regions: string[]` in the [user model](/moost/atscript#mark-the-columns). The roles use it as `{ filter: { region: { $in: user.regions } } }`.

## Set it up

**1. Add the fields to the table of the [sessions](/auth/store-database#your-own-fields).** The annotations say what they limit. You choose the names of the fields.

```atscript
// src/session.as
import { AoothAuthCredential, AoothCredentialMetadataBase } from '@aooth/auth/atscript-db/model'

@db.table 'aooth_credentials'
export interface Session extends AoothAuthCredential {
    @arbac.attenuate.role
    onlyRoles?: string[]

    @arbac.attenuate.attr 'regions'
    onlyRegions?: string[]

    @db.json
    metadata?: AoothCredentialMetadataBase
}
```

| Annotation                        | The field holds                                                                | How many   |
| --------------------------------- | ------------------------------------------------------------------------------ | ---------- |
| `@arbac.attenuate.role`           | the roles that the token may use                                               | one        |
| `@arbac.attenuate.attr 'regions'` | the value that replaces the [attribute](/moost/atscript) `regions` of the user | any number |

They need [`arbacPlugin()`](/guide/installation#atscript-codegen) in `atscript.config.js`.

**2. Tell the types to `AuthCredential`:**

```ts
// src/auth.ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreAtscriptDb } from "@aooth/auth/atscript-db";
import { db } from "./db";
import { Session } from "./session.as";

interface TokenLimits {
  onlyRoles?: string[] | null;
  onlyRegions?: string[] | null;
}

export const auth = new AuthCredential<TokenLimits>({
  store: new CredentialStoreAtscriptDb({ table: db.getTable(Session), metadataField: "metadata" }),
  refresh: { ttl: 30 * 24 * 60 * 60_000 },
  tokens: { hashAtRest: true },
});
```

**3. Hand the limits to the permission check,** in the class that [reads the user](/moost/atscript#read-them-for-each-request):

```ts
// src/current-user.ts
import {
  AtscriptArbacUserProvider,
  extractAttenuation,
  validateAttenuationTargets,
} from "@aooth/arbac-moost/atscript";
import { useAuth } from "@aooth/auth-moost";
import { Injectable } from "moost";
import { db } from "./db";
import { Session } from "./session.as";
import { User } from "./user.as";

validateAttenuationTargets(Session, ["regions"]); // the attributes of your users

@Injectable()
export class CurrentUser extends AtscriptArbacUserProvider<User> {
  constructor() {
    super(User, db.getTable(User));
  }
  override getUserId() {
    return useAuth().getUserId();
  }
  override getAttenuation() {
    return extractAttenuation(Session, useAuth().getAuthContext());
  }
}
```

`validateAttenuationTargets()` stops the start when an annotation names an attribute that is not in your list. Without it, a misspelled name limits nothing.

::: danger Without `getAttenuation()` the token has all rights
The fields are then stored, but nobody reads them. Try a token once: a request that it must not make has to be a `403`.
:::

## Let users create such a token

```ts
// src/tokens.controller.ts
import { ArbacAction, ArbacResource } from "@aooth/arbac-moost";
import { AuthCredential } from "@aooth/auth";
import { useAuth } from "@aooth/auth-moost";
import { Body, HttpError, Post } from "@moostjs/event-http";
import { Controller } from "moost";

@Controller("tokens")
@ArbacResource("tokens")
export class TokensController {
  constructor(private readonly auth: AuthCredential<{ onlyRoles?: string[] | null }>) {}

  @Post("")
  @ArbacAction("create")
  async create(@Body() body: { roles?: unknown }) {
    const session = useAuth().getAuthContext();
    if (session?.kind !== "session") throw new HttpError(403, "Sign in to do this");
    const roles = body?.roles;
    if (
      !Array.isArray(roles) ||
      !roles.length ||
      !roles.every((role) => typeof role === "string")
    ) {
      throw new HttpError(400, "Choose at least one role");
    }
    const { accessToken } = await this.auth.issue(session.userId, {
      kind: "pat",
      ttl: 90 * 24 * 60 * 60_000,
      refresh: false,
      onlyRoles: roles,
    });
    return { token: accessToken }; // shown once
  }
}
```

Register the controller. The roles that may use it need `.allow("tokens", "create")`.

::: danger Check the kind, and refuse an empty choice
- Without the check of `kind`, a limited token can ask this route for a token without limits.
- Without `kind: "pat"`, the new token counts as a sign-in: it can change the password.
- If the client leaves out `roles`, the token would have all rights.
:::

A role that the user does not have is ignored, as long as they do not have it. If Ana becomes an administrator later, her token with `admin` in the list gets these rights at once. If you do not want that, compare the list with the `roles` of [`principal()`](/moost/check-in-code#principal) first.

## What the limits do

A request is allowed only if the user may do it, **and** the token may. Both are asked each time, so a role that Ana loses is lost for her tokens too.

| Value                                              | Effect                                                                                                                                    |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| roles, `["viewer"]`                                | only the rules of these roles, as long as the user has them. What another role of the user [denies](./concepts#the-decision) stays denied |
| roles, `[]`, or something that is no list of texts | nothing is allowed                                                                                                                        |
| an attribute, `["North"]`                          | the rules see this value instead of the one of the user. Rows must fit both: a region that the user does not have gives no rows           |
| empty (`null`, `undefined`)                        | this field limits nothing                                                                                                                 |

Rows, columns, related rows and [query limits](/moost/db-controls) are combined, so that both sides hold. If no column is left, no row is returned.

::: danger An attribute limits only the rules that read it
Ben has the role `finance`, which allows all orders without a scope. A token of Ben with `onlyRegions: ["North"]` still reads **all** orders, because no rule asks for the region. Limit the roles too, and give each role that a token may use a scope with this attribute.
:::

## What is not limited {#not-limited}

Only permission checks know the limits. These see the whole user:

- a route without the [permission interceptor](/moost/arbac-authorize), and a `@Public()` route
- code that decides by the user id, for example "show my own sessions"
- `roles` and `attrs()` of [`principal()`](/moost/check-in-code#principal). Use `effectiveRoles`, which respects the token
- a value that you load from the user table yourself

If you have [scope fields of your own](./custom-scope-fields), register them. A limited token that meets an unregistered one gets a `500`.

## View as another role {#view-as-—-previewing-a-role-the-user-does-not-hold}

An administrator wants to see the app as a sales person sees it. Normally a role that the user does not have is ignored. With `allowUnheldRoles` it counts:

```ts
override getAttenuation() {
  const token = useAuth().getAuthContext();
  const limits = extractAttenuation(Session, token);
  return limits && token?.kind === "view-as" ? { ...limits, allowUnheldRoles: true } : limits;
}
```

Issue the token with `kind: "view-as"` and `onlyRoles: ["sales"]`. It shows what a sales person sees, and never more than the administrator may see. The attributes stay those of the administrator, so set `onlyRegions` too if the role needs one.

- Let only some users create such a token, with a permission of its own. It gives no rights, but it shows what a role can do.
- `effectiveRoles` does not contain a role that the user does not have. Only permission checks see it.

## Without Moost {#without-moost}

Pass the limits with the question, as `attenuate`:

```ts
import { conjoinScopes, normalizeScopes } from "@aooth/arbac";

const answer = await arbac.evaluate(
  { resource: "orders", action: "query" },
  { ...user, attenuate: { roles: ["viewer"], attrs: { regions: ["North"] } } },
);
const ofUser = normalizeScopes(answer);
if (!ofUser) throw new Error("Not allowed");
const limits = conjoinScopes(ofUser, answer.credScopes ?? []);
```

`scopes` has the limits of the user, `credScopes` those of the token. Both must hold, so never put them into one list.

## Next steps

- [Personal Access Tokens and CLI Sessions](/auth/api-tokens): lifetime, list, end
- [Limit What a Connector May Do](/moost/authz-connector-access)
- [Check a Permission in Code](/moost/check-in-code)
