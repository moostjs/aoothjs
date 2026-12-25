# Scopes in your own code, own scope fields, tokens with fewer rights

## Apply a scope yourself

On table controllers it happens by itself; in a Moost route use `useArbacDbScope()` ([db-controllers.md](db-controllers.md#own-routes)). For a job or a server without Moost:

```ts
import {
  conjoinScopeFilters,
  effectiveScope,
  normalizeScopes,
  restrictProjection,
} from "@aooth/arbac";
import { db } from "./db";
import { arbac } from "./roles";
import { Order } from "./shop.as";

type Caller = { id: string; roles: string[]; attrs: { region: string } };

export async function findOrders(caller: Caller, customer: string, columns: string[]) {
  const answer = await arbac.evaluate({ resource: "orders", action: "query" }, caller);
  const scopes = normalizeScopes(answer);
  if (!scopes) throw new Error("Not allowed"); // your 403
  const limits = effectiveScope(scopes);
  const wanted = Object.fromEntries(columns.map((name) => [name, 1 as const]));
  return db.getTable(Order).findMany({
    filter: conjoinScopeFilters(limits.filter, { customer }) ?? {},
    controls: { $select: restrictProjection(wanted, limits.projection) },
  });
}
```

- Not `scopes[0]` (one role only), not `answer.scopes ?? []` ("not allowed" becomes "no limit"), no spread of filters.
- A filter or sort key of the client can tell a hidden column: check each with `isFieldAllowed(name, limits.projection)`.
- Writes need more than a filter. Use the controllers or `useArbacDbScope()`.

| Function                                                                                                     | Combines                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `effectiveScope(scopes)`, `mergeScopeFilters`, `unionProjections`, `unionControlsPolicy`                     | so that **one** is enough (several roles). `{}` or an empty list means no limit: call `normalizeScopes()` first                        |
| `conjoinScopes(a, b, { fields }?)`, `conjoinScopeFilters`, `intersectProjections`, `intersectControlsPolicy` | so that **both** hold (user and token). `intersectProjections` returns `null` for no common column: use `DENY_FILTER` then, never `{}` |
| `restrictProjection(wanted, allowed)`                                                                        | what was asked for, within what is allowed; nothing left: `allowed`                                                                    |

Truth tables: <https://aooth.moost.org/api/arbac>.

## Own scope fields

A limit that Aooth does not know, such as a highest discount. Declare, register, read:

```ts
import { type ArbacDbScope, MoostArbac } from "@aooth/arbac-moost";

declare module "@aooth/arbac-moost" {
  interface ArbacDbScope<T> {
    maxDiscount?: number; // without it: no limit
    regions?: string[]; // without it: all regions
  }
}

export const maxDiscount = (scopes: readonly { maxDiscount?: number }[]) =>
  Math.max(...scopes.map((scope) => scope.maxDiscount ?? 100));

const regionsOf = (scopes: readonly ArbacDbScope[]) =>
  scopes.some((scope) => !scope.regions) ? undefined : scopes.flatMap((scope) => scope.regions!);

export const arbac = new MoostArbac<{ regions?: string[] }, ArbacDbScope>();
arbac.registerScopeFields({
  maxDiscount: { conjoin: (user, token) => Math.min(maxDiscount(user), maxDiscount(token)) },
  regions: {
    conjoin(user, token) {
      const [a, b] = [regionsOf(user), regionsOf(token)];
      return a && b ? a.filter((region) => b.includes(region)) : (a ?? b);
    },
    rowFilter: (regions) => ({ region: { $in: regions as string[] } }),
  },
});
```

- **Register every own key, once, before the start.** An unregistered one is a `500` on table controllers, `@DbAction` and `useArbacDbScope()`.
- `conjoin` gets the scopes of the user and of the token and returns the value in which both hold, never a wider one. `undefined`: no limit.
- `rowFilter` turns the field into a condition on rows for reads, writes, actions and `with`. It may use only its two arguments, never the request: its result is kept. A scope with its own `check` does not get it there: add it yourself. Without `rowFilter` the field limits nothing; your code reads it from `(await useArbacDbScope()).scopes`.
- **A field without a value limits nothing**: `{ regions: undefined }` gives all rows. Return `null` from the scope when the attribute is missing.

## Tokens with fewer rights

A token that may use only some roles or attribute values of its user.

```atscript
// src/session.as, table of the sessions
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

```ts
import { AuthCredential } from "@aooth/auth";
import { CredentialStoreAtscriptDb } from "@aooth/auth/atscript-db";
import {
  AtscriptArbacUserProvider,
  extractAttenuation,
  validateAttenuationTargets,
} from "@aooth/arbac-moost/atscript";
import { useAuth } from "@aooth/auth-moost";
import { Injectable } from "moost";
import { db } from "./db";
import { Session } from "./session.as";
import { User } from "./shop.as";

type TokenLimits = { onlyRoles?: string[] | null; onlyRegions?: string[] | null };

export const auth = new AuthCredential<TokenLimits>({
  store: new CredentialStoreAtscriptDb({ table: db.getTable(Session), metadataField: "metadata" }),
  tokens: { hashAtRest: true },
});

validateAttenuationTargets(Session, ["regions"]); // stops the start for a misspelled attribute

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

export const issueLimited = (userId: string, onlyRoles: string[]) =>
  auth.issue(userId, { kind: "pat", ttl: 90 * 24 * 60 * 60_000, refresh: false, onlyRoles });
```

- **Without `getAttenuation()` the token has all rights.** Try one request that must be a `403`.
- The route that creates such tokens: only for `useAuth().getAuthContext()?.kind === "session"` (else a limited token asks for an unlimited one), always `kind: "pat"`, and refuse an empty choice: a missing `onlyRoles` limits nothing. `[]` allows nothing.
- A role in the list that the user does not have counts from the day the user gets it. Compare with `roles` of `principal()` if that is wrong.
- User and token must both allow; rows, columns, controls are combined so that both hold. A deny of any role of the user stays.
- **An attribute limits only rules that read it.** A role without a scope stays unlimited: limit the roles too.
- Not limited: routes without the permission interceptor, `@Public()` routes, code that decides by the user id, `roles` and `attrs()` of `principal()`.
- "View as": return `{ ...limits, allowUnheldRoles: true }` for a token of a kind of its own. Then roles that the user does not have count too, never wider than the user. Protect its creation with a permission.
- Without Moost: `arbac.evaluate(res, { ...user, attenuate: { roles, attrs } })`, then `conjoinScopes(normalizeScopes(answer)!, answer.credScopes ?? [])`.

Docs: https://aooth.moost.org/arbac/scopes · https://aooth.moost.org/arbac/custom-scope-fields · https://aooth.moost.org/arbac/attenuation
