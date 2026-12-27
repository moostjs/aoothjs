import type { ControlGate, TScopeFilter } from "@aooth/arbac";
import type {
  FilterExpr,
  TDbRemoveGuardContext,
  TDbWriteAction,
  TDbWriteCheckContext,
  TDbWriteGuardContext,
  TMetaResponse,
  UniqueryControls,
} from "@atscript/db";
import { AsDbController, getControllerFormType } from "@atscript/moost-db";
import type { TDbActionScopeContext, TDbControlsType, TDbRequestContext } from "@atscript/moost-db";
import type {
  NavPropsOf,
  TAtscriptAnnotatedType,
  TAtscriptDataType,
  TSerializedAnnotatedType,
} from "@atscript/typescript/utils";
import { DbError } from "@atscript/db";
import { HttpError } from "@moostjs/event-http";
import { groupByFields, resolveAlias } from "@uniqu/core";
import { current, key } from "@wooksjs/event-core";
import { Inherit } from "moost";

import { ARBAC_DELEGATED_AUTH } from "../arbac.mate";
import { getOrCreate, hasPreImage, isKeyObject, isPatchAction, navFieldsOf } from "./helpers";
import { registerArbacDbTarget } from "./relation-policy";
import {
  arbacActionFieldVisible,
  arbacActionRowScope,
  arbacAllowedActions,
  arbacRelationFilter,
  arbacRowFilter,
  authorizeArbacForm,
  isDbEndpointHandler,
  isInsertIgnoreRequest,
  prepareArbacRequest,
  readBackUnderReadGrant,
  readGrantFields,
  requestFieldVisible,
  requireRequestScopes,
} from "./request-scopes";
import type {
  ControlsOf,
  NavRelationKey,
  NavRelationPath,
  NavTarget,
  OwnFieldKey,
  ProjectionOf,
} from "./scope-types";
import {
  applyArbacControls,
  applyArbacProjection,
  applyArbacRelationScopes,
  arbacOfflineOwner,
} from "./shared-read-helpers";
import { applyArbacFormOverlay, applyArbacMetaOverlay } from "./meta-projection";
import { canSetIn } from "./visibility";
import {
  applyAllowedFieldsAndSet,
  collectUnsentFields,
  keptOnReplace,
  writesByFieldOnReplace,
} from "./write-fields";
import type { UnsentFields } from "./write-fields";
import {
  assertNestedWritesAllowed,
  checkArbacWrite,
  guardArbacRemove,
  guardArbacWrite,
} from "./write-policy";
import type { ArbacWriteTable, NestedWriteTable } from "./write-policy";
import { prefetchRefTargets } from "./write-refs";
import { arbacHttpError } from "../messages";

export { applyAllowedFieldsAndSet } from "./write-fields";

type TSelect = UniqueryControls["$select"];

/** What `onWrite` found in the rows of a replace, until `keptOnReplace` takes it. */
const unsentFieldsKey = key<UnsentFields | undefined>("arbac.db.unsentFields");

function unsentFields(): UnsentFields | undefined {
  const ctx = current();
  return ctx.has(unsentFieldsKey) ? ctx.get(unsentFieldsKey) : undefined;
}

/**
 * Contract returned by an ARBAC role's scope predicate on a DB-backed resource.
 *
 * `T` is the generated model class (`ArbacDbScope<typeof Task>`) and types the
 * field and relation keys. The instance type (`ArbacDbScope<Task>`) leaves them
 * plain strings, as does the default `T = unknown`.
 *
 * Apps can extend this interface with their own fields via TypeScript
 * declaration merging — both at role-definition time (returned from
 * `role.allow(...)`) and at consumption time (custom controller overrides
 * reading `scopes[i].myCustomField` get full type safety):
 *
 * @example
 * ```ts
 * declare module '@aooth/arbac-moost' {
 *   interface ArbacDbScope {
 *     tenantId?: string
 *   }
 * }
 * ```
 *
 * The framework never reads a custom field — the app unions it with its own
 * rule. Where scope lists are CONJOINED (credential attenuation), each custom
 * field needs a conjunction rule registered once with
 * `MoostArbac.registerScopeFields`; a custom field without one fails the
 * evaluation (it is never silently dropped).
 */
export interface ArbacDbScope<T = unknown> {
  filter?: TScopeFilter;
  /**
   * Post-write WITH CHECK filter: every row an insert / replace / update
   * writes must match it (Postgres RLS semantics). Defaults to `filter`;
   * `{}` disables the check. Conjoined (`$and`) like `filter` by
   * `defineTableAccess` part scopes and credential attenuation; unioned
   * across roles. Enforced by the ARBAC DB controllers.
   */
  check?: TScopeFilter;
  projection?: ProjectionOf<T>;
  set?: Partial<Record<OwnFieldKey<T>, unknown>>;
  /**
   * The fields a write may set, by dot-path; absent = every field. A client's
   * value for any other field is dropped, and a replace (`PUT`) keeps what is
   * stored in it. A relation in {@link nestedWrites} needs no entry here; an
   * entry below a to-one relation (`author.name`) narrows what an update
   * writes through it: an insert then needs the related row's key and required
   * fields listed too, and a replace, which writes that row whole, is a 403.
   */
  allowedFields?: Array<OwnFieldKey<T>>;
  /**
   * Per-control gates for Uniquery URL controls (`$with`, `$groupBy`, `$having`, …).
   * Evaluated by {@link AsArbacDbController.validateControls} before query execution;
   * a violation throws `HttpError(403)`.
   *
   * Per-key semantics ({@link ControlGate}):
   *   - absent / `true` — allowed.
   *   - `false` — denied entirely.
   *   - `readonly string[]` — whitelist (e.g. `{ $with: ['comments'] }` allows
   *     `?$with=comments`, rejects `?$with=tasks`). Supported only for `$with`
   *     (relation names) and `$groupBy` (column names).
   *
   * An ungrouped aggregate (`$select=sum(amount):total`, no `$groupBy`) counts
   * as `$groupBy` use: `$groupBy: false`
   * denies it; a `$groupBy` whitelist allows it (no column is grouped on).
   *
   * Across roles, gates union additively (silence wins) via {@link unionControlsPolicy}.
   *
   * @example `{ controls: { $with: false } }` — disable $with for this role.
   * @example `{ controls: { $with: ['comments', 'owner'] } }` — restrict relations.
   */
  controls?: ControlsOf<T>;
  /**
   * Per-relation sub-scopes applied when the request expands a relation via
   * `?$with=<name>`. Recursive — each sub-scope has the same shape and can
   * declare its own `with` for nested expansions (e.g. tasks → comments → task).
   *
   * **Which policy the joined rows obey**:
   * - Declared in any role → the union of those sub-scopes governs the
   *   joined rows (silent roles contribute nothing).
   * - Not declared → the caller's own `query` grant on the related table's
   *   ARBAC resource (its filter, projection, controls and `with`); no grant
   *   → `Unknown relation` (400), identical to a nonexistent relation.
   *
   * **Union across roles**: when multiple roles declare the same relation,
   * their `with[name]` sub-scopes are unioned at every nested level using the
   * existing `unionProjections` / `mergeScopeFilters` / `unionControlsPolicy`
   * primitives (additive: broader access wins, same rules as the parent).
   * The `controls.$with` gate still applies either way.
   */
  with?: WithOf<T>;
  /**
   * Nav relations (`TO` / `FROM` / `VIA` props) this scope may write THROUGH
   * — nested inserts / updates of related rows in the parent's payload —
   * each by its path: `books` allows that relation only, `books.editor` the
   * one behind it. Default deny: a write payload carrying a nav key, at any
   * level, not listed by any of the caller's write scopes is rejected with
   * 403. Parent authority — the related rows are written under the PARENT
   * scope, the related table's own ARBAC policy is not consulted, and a
   * replace can name any row of a to-one or many-to-many target table: list a
   * relation only when the role may edit the rows of that table in general.
   *
   * On an insert / replace a nested to-one object also sets its foreign key:
   * 403 when `set` pins that key or `allowedFields` leaves it out.
   */
  nestedWrites?: Array<NavRelationPath<T>>;
  /**
   * FK target checks (opt-in): a write that SETS one of these foreign keys
   * (insert / replace rows, a nested to-one object's key included; update
   * patches touching it) must reference rows
   * the caller can READ under its own `query` grant on the target table's
   * ARBAC resource — else 403 `Referenced row "<field>" is outside your
   * scope`. `true` = every FK of the table; a list names FK fields or the TO
   * relations they back. A target without a registered ARBAC DB controller or
   * without a read grant → 403. Null / absent FKs are not checked. An update /
   * replace that sets the stored value again passes when the caller can read
   * that field of that row; else 403, like any other value.
   *
   * **Union across roles**: enforced for an FK only when EVERY allowing write
   * scope enables it — write scopes grant additively, so a role without the
   * flag grants unconstrained writes of that FK. Credential attenuation
   * enforces what either side enforces.
   */
  checkRefs?: true | Array<OwnFieldKey<T> | NavRelationKey<T>>;
}

/**
 * Per-relation sub-scope map. For `T = unknown` falls back to the legacy
 * untyped `Record<string, ArbacDbScope>`. With a typed `T`, each known
 * relation key gets its scope typed against the joined model (unwrapped
 * by `NavTarget`), while arbitrary `(string & {})` keys
 * keep the untyped escape hatch. Lives here (not in `scope-types.ts`)
 * because it must reference `ArbacDbScope` recursively.
 */
type WithOf<T> = unknown extends T
  ? Record<string, ArbacDbScope>
  : {
      [K in NavRelationKey<T>]?: K extends keyof NavPropsOf<T>
        ? ArbacDbScope<NavTarget<NavPropsOf<T>[K]>>
        : ArbacDbScope;
    };

/**
 * ARBAC-enforcing CRUD controller over an atscript-db table.
 *
 * Every endpoint — `@DbAction` handlers included — resolves the caller's
 * scopes first in `prepareRequest` (fail closed: no grant → 403, `@Public()`
 * does not bypass it); every other hook reads them. Reads apply
 * the scopes' row filter, projection, controls and `with` sub-scopes. Writes
 * enforce, per request:
 *
 * - **nested writes** — a payload key naming a nav relation, at any level →
 *   403 unless a write scope lists its path in `nestedWrites`;
 * - **`allowedFields` / `set`** — path-aware whitelist (identifiers, the
 *   version column and `$cas` always kept) and forced values; a replace keeps
 *   the stored value of every field the whitelist leaves out;
 * - **USING** — update / replace / delete target only rows matching the
 *   scope `filter`, checked on the exact pre-image inside the write's
 *   transaction (missing or out of scope → the same 404);
 * - **`checkRefs`** (opt-in) — an FK the write sets must reference a row
 *   the caller can read on the target table (else 403);
 * - **WITH CHECK** — every written row must match the scope `check`
 *   (default: `filter`; `{}` opts out) after the write, inside the
 *   transaction (→ 403, rolled back). On adapters without real transactions
 *   the check runs in memory before the write and fails closed on anything
 *   it cannot decide.
 *
 * Bound to a `@db.view.writable` view (moost-db's combined controller), the
 * read grants govern the view's rows and fields — its join, computed and
 * host-computed columns included — while every write-side rule above runs
 * against the view's entry table (`this.table`): a write grant's `filter` /
 * `check` must name table fields, and one naming a field only the view has
 * fails closed (403 before the write).
 */
@Inherit()
export class AsArbacDbController<
  T extends TAtscriptAnnotatedType = TAtscriptAnnotatedType,
> extends AsDbController<T> {
  /** Makes this controller the `$with` policy source for its table's ARBAC resource. */
  protected readonly _arbacRelationTarget = registerArbacDbTarget(this);

  /**
   * Resolve the request's ARBAC scopes before anything else consults them:
   * reuse the ones the authorize interceptor cached, else evaluate the
   * handler's resource/action now — a deny is a 403 (`arbacPublic` never
   * bypasses a DB controller). On read endpoints the `$with` relation policy
   * is resolved for the requested relations.
   */
  protected prepareRequest(ctx: TDbRequestContext): Promise<void> {
    return prepareArbacRequest(ctx, this.readable);
  }

  /**
   * The user id: clients that keep rows for the time without a network
   * (`@db.http.offline`) empty their store when another user is signed in.
   * Override it when one address serves several tenants:
   * `` `${tenant}:${userId}` ``.
   */
  protected override offlineOwner(): Promise<string | undefined> {
    return arbacOfflineOwner();
  }

  /**
   * The read-back of `Prefer: return=representation` on `POST /` (opt in
   * with `returnRepresentation()`): this controller's own
   * `/one` handler under the caller's grant on it — see
   * {@link readBackUnderReadGrant}.
   */
  protected _readRepresentation(id: unknown): Promise<TAtscriptDataType<T> | undefined> {
    return readBackUnderReadGrant(id, () =>
      isKeyObject(id) ? this.getOneComposite(textKey(id), "") : this.getOne(String(id), ""),
    );
  }

  /**
   * The request filter ∧ the union of the scopes' `filter`s. Computed
   * synchronously, but typed with moost-db's async-capable contract
   * (`FilterExpr | Promise<FilterExpr>`) so a subclass may override it
   * `async` — `await super.transformFilter(filter)` — and moost-db awaits it.
   */
  protected transformFilter(
    filter: Record<string, unknown> | undefined,
  ): FilterExpr | Promise<FilterExpr> {
    return arbacRowFilter(filter);
  }

  /** A client relational predicate's operand ∧ the related rows the caller may see ({@link arbacRelationFilter}). */
  protected transformRelationFilter(
    path: string,
    filter: FilterExpr,
  ): FilterExpr | Promise<FilterExpr> {
    return arbacRelationFilter(path, filter, this.readable);
  }

  /**
   * `$select` restricted to the scopes' projection union. Synchronous, typed
   * async-capable like {@link transformFilter}.
   */
  protected transformProjection(
    projection?: TSelect,
  ): TSelect | undefined | Promise<TSelect | undefined> {
    return applyArbacProjection(projection, requireRequestScopes(), this.readable);
  }

  /**
   * Translate `@uniqu/url` parser failures into HTTP 400 instead of letting them
   * bubble as 500. The base `parseQueryString` calls `parseUrl()` directly with
   * no try/catch, so a malformed `?status=...` (e.g. unquoted single quote at a
   * non-string position) surfaces as a server error — misleading, since the
   * server is fine and the client sent bad input.
   *
   * Narrow targeting: only `SyntaxError` raised from inside the parser is
   * remapped. Other errors (e.g. a programmer-introduced TypeError in a future
   * override) still bubble as 500. SQL-injection-shaped payloads remain safely
   * handled either way — see SEC-17 for the parameterisation invariant; this
   * override is an orthogonal robustness pin around the parse step.
   */
  protected parseQueryString(url: string): ReturnType<AsDbController<T>["parseQueryString"]> {
    try {
      return super.parseQueryString(url);
    } catch (err) {
      throw remapUniquUrlSyntaxError(err);
    }
  }

  /**
   * Same parser-error → 400 remap as {@link parseQueryString}, applied to the
   * `/one` and `/one?…` code paths which use `parseControlsOnlyFromUrl`.
   */
  protected parseControlsOnlyFromUrl(
    url: string,
  ): ReturnType<AsDbController<T>["parseControlsOnlyFromUrl"]> {
    try {
      return super.parseControlsOnlyFromUrl(url);
    } catch (err) {
      throw remapUniquUrlSyntaxError(err);
    }
  }

  /**
   * Enforce per-role `ArbacDbScope.controls` gates against the parsed Uniquery
   * controls of a request. Runs after the base validator (which checks the
   * controls DTO shape) and BEFORE the query/aggregation pipeline executes.
   *
   * Reads the scopes `prepareRequest` resolved — unresolved scopes are a 403
   * (never "unrestricted"). A violation throws `HttpError(403)`, which
   * moost-db's read handlers let bubble.
   */
  protected validateControls(
    controls: Record<string, unknown>,
    type: TDbControlsType,
  ): string | undefined {
    const baseErr = super.validateControls(controls, type);
    if (baseErr) return baseErr;

    const scopes = requireRequestScopes();
    applyArbacControls(controls, scopes);
    applyArbacRelationScopes(controls, scopes, this.readable);
    return undefined;
  }

  protected applyMetaOverlay(meta: TMetaResponse): Promise<TMetaResponse> {
    return applyArbacMetaOverlay(meta, this.readable);
  }

  /**
   * `GET /meta/form/:name` under the `/meta` overlay's pointer rule: a form
   * prop's `ref` / `ui.valueHelp` binding to a table the caller cannot read
   * (or whose named fields they cannot see) is stripped.
   */
  async metaForm(name: string): Promise<TSerializedAnnotatedType> {
    const schema = await super.metaForm(name);
    return applyArbacFormOverlay(schema, getControllerFormType(this.constructor, name));
  }

  /**
   * `GET /meta/form/:name` serves a form only when the caller may run at
   * least one of the actions taking it as input (else the unknown-form 404).
   */
  protected authorizeForm(_name: string, actionNames: readonly string[]): Promise<boolean> {
    return authorizeArbacForm(actionNames);
  }

  /**
   * The rows each `@DbAction` may run on: the caller's grant on that action
   * ({@link arbacActionRowScope} — several grants union, attenuation
   * intersects). Enforced by the action gate and reflected in `$actions` and
   * `GET /meta/actions/:id`.
   *
   * The grant does not depend on `ctx` (the candidate rows).
   * To bound an action further by the candidates, override and AND your
   * filter onto `super`'s — it must never replace it:
   *
   * ```ts
   * protected async actionRowScope(name: string, ctx: TDbActionScopeContext) {
   *   const grant = await super.actionRowScope(name, ctx);
   *   return conjoinScopeFilters(grant, await myCandidateScope(name, ctx));
   * }
   * ```
   */
  protected actionRowScope(
    name: string,
    _ctx?: TDbActionScopeContext,
  ): Promise<Record<string, unknown> | undefined> {
    return arbacActionRowScope(name);
  }

  /**
   * The fields a listed action's `disabled` rule is judged on: those the
   * caller's grant on THAT action shows ({@link arbacActionFieldVisible}).
   */
  protected actionFieldVisible(name: string): Promise<((path: string) => boolean) | undefined> {
    return arbacActionFieldVisible(name, this.readable);
  }

  /**
   * The row-level actions `$actions` and `GET /meta/actions/:id` may list:
   * those the caller holds a grant on (the `/meta` overlay's rule, without
   * building the overlay).
   */
  protected allowedActions(names: readonly string[]): Promise<string[]> {
    return arbacAllowedActions(names);
  }

  /**
   * moost-db handlers that delegate their authorization to `prepareRequest`
   * (`getDbEndpoint` — `GET /meta/actions/:id`): the authorize interceptor
   * skips them; `prepareRequest` serves them iff the caller may run at least
   * one row-level action (else 403).
   */
  [ARBAC_DELEGATED_AUTH](method: string): boolean {
    return isDbEndpointHandler(this, method);
  }

  /**
   * Scope-aware field visibility (the twin of the `/meta` pruning above): a
   * field outside the read-scope projection union answers `false`, which
   * moost-db's visibility hook turns into the same `Unknown field "x"` 400 a
   * nonexistent field gets at every gated query position — see the docs'
   * "Column-scope security floor". Identifiers stay visible. A `rel.x` path
   * (`$with=rel(x>1)`, `$with=rel($sort=x)`, `$with=rel($select=x)`) is
   * checked as `x` against the relation's policy, recursively; the related
   * table's own PK / `preferredId` stay visible. Unresolved scopes hide every
   * field.
   */
  protected hasField(path: string): boolean {
    return super.hasField(path) && requestFieldVisible(path, this.readable);
  }

  /**
   * moost-db refuses `$inc` / `$dec` / `$mul` of a `PATCH` body on a field
   * that has a limit and that the caller may not read: the limit would tell
   * the stored number. By the grants to READ — {@link hasField} answers a
   * write by the grant to write.
   */
  protected async readableFields(paths: readonly string[]): Promise<readonly string[]> {
    const shown = paths.filter((path) => super.hasField(path));
    return readGrantFields(shown, this.readable);
  }

  /**
   * Untrusted-body stage: reject nested writes the scopes do not opt in
   * (`nestedWrites`), then apply the `allowedFields` whitelist and `set` —
   * against `this.table` (on a writable view, moost-db dropped the view's own
   * keys before this hook). An update / replace keeps the fields that locate
   * its row; any other unique key follows the whitelist. A `set` key under a
   * field the write may not set (`@db.writable.create` on an update / replace,
   * `.update` on an insert) is skipped: the row keeps its value.
   */
  protected onWrite(action: TDbWriteAction, data: unknown): unknown {
    const scopes = requireRequestScopes();
    assertNestedWritesAllowed(data, scopes, this.guardedTable, action);
    // Warm the `checkRefs` target evaluations outside the write's transaction.
    prefetchRefTargets(scopes, this.table);
    const locates = hasPreImage(action);
    if (locates && !isPatchAction(action)) {
      const unsent = unsentFields() ?? { keep: new Set(), reset: new Set() };
      collectUnsentFields(data, scopes, this.table.flatMap, {
        out: unsent,
        canSet: canSetIn(this.table, "update"),
      });
      current().set(unsentFieldsKey, unsent);
    }
    const writesByField = isPatchAction(action)
      ? (path: string) => this.isMergeBlock(path)
      : locates
        ? writesByFieldOnReplace(scopes, this.table.flatMap)
        : undefined;
    return applyAllowedFieldsAndSet(
      data,
      scopes,
      this.preservedWriteFields(!locates),
      writesByField,
      locates ? (row) => this.rowLocator(row) : undefined,
      canSetIn(this.table, locates ? "update" : "insert"),
    );
  }

  /**
   * A `PUT` never changes a field the scopes do not let the caller write: it
   * keeps what is stored there — and an object holding one whole when the body
   * leaves it out, also where a dotted `set` key writes into it. The fields are
   * named for the whole request, so a bulk whose rows need one of them both
   * kept and reset is a 400.
   */
  protected keptOnReplace(): readonly string[] | undefined {
    const kept = keptOnReplace(requireRequestScopes(), this.table.flatMap);
    const unsent = unsentFields();
    if (!kept || !unsent) return kept;
    current().set(unsentFieldsKey, undefined);
    const field = [...unsent.keep].find((path) => unsent.reset.has(path));
    if (field !== undefined) throw arbacHttpError(400, "ARBAC_MIXED_REPLACE", { field });
    return [...kept, ...unsent.keep];
  }

  /**
   * `true` when a patch merges into the nested object at `path`: a
   * `@db.patch.strategy 'merge'` block, or a to-one relation (its row is patched).
   */
  private isMergeBlock(path: string): boolean {
    return (
      navFieldsOf(this.guardedTable).has(path) ||
      this.table.flatMap.get(path)?.metadata.get("db.patch.strategy") === "merge"
    );
  }

  /** In-transaction stage — USING, `checkRefs`, and WITH CHECK on non-transactional adapters. */
  protected guardWrite(ctx: TDbWriteGuardContext<TAtscriptDataType<T>>): Promise<void> {
    return guardArbacWrite(
      ctx as unknown as TDbWriteGuardContext,
      requireRequestScopes(),
      this.guardedTable,
      this.table,
      isInsertIgnoreRequest(),
    );
  }

  /** USING for deletes: the exact row the delete targets must match the scope filter (else 404). */
  protected guardRemove(ctx: TDbRemoveGuardContext<TAtscriptDataType<T>>): Promise<void> {
    return guardArbacRemove(
      ctx as TDbRemoveGuardContext,
      requireRequestScopes(),
      this.guardedTable,
    );
  }

  /**
   * WITH CHECK: after the write, inside its transaction, every written row
   * must match the scopes' `check` (default `filter`) — else 403 and the
   * write rolls back. Non-transactional adapters were checked in
   * {@link guardWrite}.
   */
  protected checkWrite(ctx: TDbWriteCheckContext): Promise<void> {
    return checkArbacWrite(ctx, requireRequestScopes());
  }

  /** Not for a time series: its rows cannot be read back, so {@link guardWrite} decides alone. */
  protected override usesCheckWrite(): boolean {
    return super.usesCheckWrite() && !this.table.timeSeries;
  }

  /** `this.table` as the write guards see it (the generic `T` defeats structural matching). */
  private get guardedTable(): ArbacWriteTable & NestedWriteTable {
    return this.table as unknown as ArbacWriteTable & NestedWriteTable;
  }

  // Kept whatever `allowedFields` says: the version column and `$cas`
  // (optimistic concurrency), plus — on insert, which locates no row — the PK
  // and `preferredId` (the identifiers `/meta` never marks `readOnly`); an
  // update / replace keeps its row's locator instead (`rowLocator`). The
  // table's, where the write goes. Memoized per controller class: the
  // table's keys and `versionColumn` come from its model and are stable for
  // the class's lifetime.
  private preservedWriteFields(insert: boolean): readonly string[] {
    const ctor = this.constructor as new (...args: never[]) => unknown;
    const kept = getOrCreate(preservedFieldsCache, ctor, () => {
      const { primaryKeys, preferredId, versionColumn } = this.table;
      const always = versionColumn ? [versionColumn, "$cas"] : [];
      return { always, insert: [...new Set([...primaryKeys, ...preferredId]), ...always] };
    });
    return insert ? kept.insert : kept.always;
  }

  /**
   * The fields that locate `row` for an update / replace — the table's own
   * resolution (the primary key, else a unique index; a hidden unique key
   * never counts). None when nothing locates it: the write then fails as it
   * would without a whitelist.
   */
  private rowLocator(row: Record<string, unknown>): readonly string[] {
    try {
      return Object.keys(this.table.recordFilter(row, this._idOpts));
    } catch (error) {
      if (error instanceof DbError) return [];
      throw error;
    }
  }
}

/** A key object as `GET /one?…` receives it — every value as text. */
function textKey(id: object): Record<string, string> {
  return Object.fromEntries(Object.entries(id).map(([k, v]) => [k, String(v)]));
}

// WeakMap so test harnesses that throw away the controller class also throw
// away the cache entry. Cache key is the controller subclass constructor —
// the preserved fields derive from the model the class is bound to, so they
// cannot change without a new class.
const preservedFieldsCache = new WeakMap<
  new (...args: never[]) => unknown,
  { always: readonly string[]; insert: readonly string[] }
>();

/**
 * Test-friendly internal helper — exported for unit tests and helper
 * composition; regular consumers should not call this directly.
 *
 * Enforce a per-control policy against a parsed Uniquery `controls` map.
 *
 * Throws `HttpError(403)` on the first violation. Pure (no DI) so it is
 * trivially unit-testable; `validateControls` wires it up to the controller's
 * cached scopes.
 *
 * Semantics per gate (see {@link ControlGate}):
 *   - `true` (or absent — dropped by `unionControlsPolicy`): allow.
 *   - `false`: deny if the control is used at all.
 *   - `readonly string[]`: allow only the listed values; reject any other.
 *
 * "Used" means the control key is present AND non-empty (an empty array is
 * treated as not used, matching how the parser leaves missing controls) —
 * except `$groupBy`, whose presence alone marks an aggregate query: moost-db
 * gives an ungrouped aggregate (`$select=sum(amount):total`, no
 * `$groupBy`) `$groupBy: []`, so a `false` gate denies it and a whitelist
 * passes it (no column is grouped on; the aggregated fields go through the
 * field-visibility gate like any other read).
 */
export function enforceControlsPolicy(
  policy: Record<string, ControlGate>,
  controls: Record<string, unknown>,
): void {
  if (Object.keys(policy).length === 0) return;
  for (const [key, gate] of Object.entries(policy)) {
    const used = controls[key];
    if (used === undefined || used === null) continue;
    if (Array.isArray(used) && used.length === 0 && key !== "$groupBy") continue;

    if (gate === false) {
      throw arbacHttpError(403, "ARBAC_CONTROL_NOT_ALLOWED", { control: key });
    }
    if (Array.isArray(gate)) {
      const usedValues = extractUsedControlValues(key, used, controls);
      for (const v of usedValues) {
        if (!gate.includes(v)) {
          throw arbacHttpError(403, "ARBAC_CONTROL_VALUE_NOT_ALLOWED", { control: key, value: v });
        }
      }
    }
    // gate === true: dropped by union helper; defensive no-op here.
  }
}

/**
 * Test-friendly internal helper — exported for unit tests and helper
 * composition; regular consumers should not call this directly.
 *
 * Extract the set of "named values" from a Uniquery control payload, for
 * use against a whitelist gate.
 *
 * Currently supported (matches `WHITELISTABLE_CONTROLS` in `unionControlsPolicy`):
 *   - `$with` — array of `{ name, … }` objects (per `TypedWithRelation`,
 *     see `@uniqu/core` parser at `parseWithSegment`); we extract `name`,
 *     and walk nested `controls.$with` emitting dotted paths
 *     (`author($with=org)` → `author`, `author.org`) so a whitelist can name
 *     a nested relation. Bare strings are tolerated for forward compatibility.
 *   - `$groupBy` — array of column names (strings). With `controls` given,
 *     a calendar-bucket alias (`$select: [{ $bucket, $field, $as }]`) is
 *     mapped to its source `$field` (`groupByFields` from `@uniqu/core`),
 *     so the whitelist is checked against the column actually grouped on.
 *     The outer level of a two-level aggregate (`controls.$from`) may group
 *     by the inner level's columns — its `$groupBy` keys and `$select`
 *     aliases: those are left out (the inner level, checked on its own as
 *     `"nested"`, grouped on whitelisted columns only).
 *
 * For unknown controls we return an empty array; the caller then enforces
 * `false`-only semantics (controlled by `unionControlsPolicy`'s whitelist
 * gate, which throws if a non-whitelistable control receives a string[]).
 */
export function extractUsedControlValues(
  key: string,
  value: unknown,
  controls?: Record<string, unknown>,
): string[] {
  if (!Array.isArray(value)) return [];
  if (key === "$with") return withPaths(value, "");
  if (key === "$groupBy") {
    if (!controls) return value.filter((x): x is string => typeof x === "string");
    const names = groupByFields({ $select: controls.$select, $groupBy: value });
    const inner = innerColumns(controls.$from);
    return inner ? names.filter((name) => !inner.has(name)) : names;
  }
  return [];
}

/**
 * The columns a two-level aggregate's inner level (`$from`) yields: its
 * `$groupBy` keys and its computed `$select` columns by output name — the
 * `$as`, else uniqu's default alias (`count(*)` → `count_star`, as moost-db
 * and the db core name them). The outer level reads only these, so a name
 * here is the inner column even when a table field has the same name.
 */
function innerColumns(from: unknown): Set<string> | undefined {
  if (!from || typeof from !== "object" || Array.isArray(from)) return undefined;
  const { $groupBy, $select } = from as { $groupBy?: unknown; $select?: unknown };
  const out = new Set<string>();
  if (Array.isArray($groupBy)) {
    for (const k of $groupBy) if (typeof k === "string") out.add(k);
  }
  if (Array.isArray($select)) {
    for (const entry of $select) {
      if (entry === null || typeof entry !== "object") continue;
      const alias = resolveAlias(entry as Parameters<typeof resolveAlias>[0]) as unknown;
      if (typeof alias === "string" && alias) out.add(alias);
    }
  }
  return out;
}

/** Relation paths of a `$with` list, nested `controls.$with` as dotted paths. */
function withPaths(list: readonly unknown[], prefix: string): string[] {
  const out: string[] = [];
  for (const entry of list) {
    const rel = entry as { name?: unknown; controls?: { $with?: unknown } } | null;
    const name = typeof entry === "string" ? entry : rel?.name;
    if (typeof name !== "string") continue;
    const path = prefix + name;
    out.push(path);
    const nested = rel?.controls?.$with;
    if (Array.isArray(nested)) out.push(...withPaths(nested, `${path}.`));
  }
  return out;
}

/**
 * Translate a `@uniqu/url` parser `SyntaxError` into `HttpError(400)`. Any
 * other error (including a pre-existing `HttpError`) is returned as-is so the
 * caller's `throw remapUniquUrlSyntaxError(err)` preserves the original
 * status — no double-wrapping.
 *
 * Matching is narrow: only `SyntaxError` whose message carries the parser's
 * "at pos N" / "at N" positional marker (every throw site in @uniqu/url's
 * lexer + parser emits one). This avoids catching unrelated SyntaxErrors that
 * a future override might surface from `JSON.parse` etc.
 */
function remapUniquUrlSyntaxError(err: unknown): unknown {
  if (err instanceof HttpError) return err;
  if (!(err instanceof SyntaxError)) return err;
  const msg = err.message;
  if (!/at (?:pos )?\d+/.test(msg)) return err;
  return arbacHttpError(400, "ARBAC_INVALID_QUERY_STRING", { error: msg });
}
