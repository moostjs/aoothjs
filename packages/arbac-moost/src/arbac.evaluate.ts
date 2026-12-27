import { DB_SCOPE_KEYS, ScopeFieldConfigError } from "@aooth/arbac";
import type { TScopeFieldRules } from "@aooth/arbac";
import { UserAuthError } from "@aooth/user";
import { HttpError } from "@moostjs/event-http";
import type { EventContext } from "@wooksjs/event-core";
import { cached, current, key } from "@wooksjs/event-core";
import {
  getConstructor,
  getControllerContext,
  getMoostMate,
  useControllerContext,
  useLogger,
} from "moost";
import type { TControllerContext } from "moost";

import type { TArbacMeta } from "./arbac.mate";
import { conjoinArbacDbScopes } from "./attenuation";
import type { ArbacDbScope } from "./db/as-arbac-db-controller";
import { fieldChildrenOf } from "./db/field-children";
import { isClassMethod } from "./db/helpers";
import type { VisibilityTableSource } from "./db/visibility";
import type { RefTableSource } from "./db/write-refs";
import { MoostArbac } from "./moost-arbac";
import { forgetUserRecords, hasInEvent, isHttpEvent, isToolCall, onLateBody } from "./user-records";
import { ArbacUserProvider, ArbacUserProviderToken } from "./user.provider";
import { arbacHttpError } from "./messages";

/*
 * Internal evaluation core shared by `useArbac().evaluate()` and the DB
 * layer's per-event evaluation memo. Not part of the public entry.
 */

/**
 * The current dispatch's controller record (moost's `getControllerContext`:
 * no API object per call). Without one it throws the error
 * `useControllerContext().getController()` throws.
 */
export function requireControllerContext(
  ctx: EventContext = current(),
): TControllerContext<object> {
  const cc = getControllerContext<object>(ctx);
  if (!cc) throw new Error('Key "controller.instance" is not set');
  return cc;
}

type HandlerMeta = TArbacMeta & {
  id?: string;
  atscript_db_action?: { name?: string };
  /** Set by moost-db on the `POST` twin of a reading route: the handler of the `GET` it runs. */
  atscript_db_runs?: string;
};

/**
 * The ARBAC resource + action a handler is authorized as. Resource: method
 * `@ArbacResource` → class `@ArbacResource` → controller id → class name.
 * Action: method `@ArbacAction` → `@DbAction` name → class `@ArbacAction` →
 * method `@Id` → method name.
 */
export function arbacIdsFromMeta(
  cMeta: HandlerMeta | undefined,
  mMeta: HandlerMeta | undefined,
  controller: object,
  methodName: string,
): { resource: string; action: string } {
  return {
    resource:
      mMeta?.arbacResourceId ||
      cMeta?.arbacResourceId ||
      cMeta?.id ||
      getConstructor(controller).name,
    action:
      mMeta?.arbacActionId ||
      // atscript_db_action is set by @atscript/moost-db on method metadata —
      // a side-channel read (arbac-moost does not depend on moost-db at runtime).
      mMeta?.atscript_db_action?.name ||
      cMeta?.arbacActionId ||
      mMeta?.id ||
      methodName,
  };
}

/** A handler's ARBAC ids ({@link arbacIdsFromMeta}) and its `arbacPublic` flag. */
interface HandlerArbacIds {
  resource: string;
  action: string;
  isPublic: boolean;
}

// Decorator metadata is taken as static: unlike Mate's read cache, this memo is
// never cleared, so a decorator applied after the class served a request is unseen.
const handlerIdsMemo = new WeakMap<object, Map<string | undefined, HandlerArbacIds>>();

/**
 * The ARBAC ids and `arbacPublic` flag of `controller`'s `method` handler.
 * Memoized per controller class + method (never per event): a pure function
 * of static decorator metadata, keyed by method so each step handler of a WF
 * event resolves its own. Only the class level and the class's methods are
 * kept (any other name is resolved uncached), so public callers passing
 * arbitrary names cannot grow the memo. Do not mutate the returned record.
 */
export function handlerArbacIds(controller: object, method: string | undefined): HandlerArbacIds {
  const ctor = getConstructor(controller);
  let byMethod = handlerIdsMemo.get(ctor);
  if (!byMethod) handlerIdsMemo.set(ctor, (byMethod = new Map()));
  let ids = byMethod.get(method);
  if (!ids) {
    const mate = getMoostMate();
    const cMeta = mate.read(controller);
    const mMeta = mate.read(controller, method);
    const runs = (mMeta as HandlerMeta | undefined)?.atscript_db_runs;
    // The twin needs the right of the route it runs, under the same names.
    ids = runs
      ? handlerArbacIds(controller, runs)
      : {
          ...arbacIdsFromMeta(cMeta, mMeta, controller, method ?? ""),
          isPublic: mMeta?.arbacPublic || cMeta?.arbacPublic || false,
        };
    if (method === undefined || isClassMethod(ctor.prototype as object, method)) {
      byMethod.set(method, ids);
    }
  }
  return ids;
}

// Which handler (`resource\0action`) each cached scopes list was set for.
const scopeOwners = new WeakMap<object, string>();

/** Record that `scopes` were evaluated for `resource` / `action` (see {@link scopesOwnedBy}). */
export function tagScopesOwner(scopes: object, resource: string, action: string): void {
  scopeOwners.set(scopes, `${resource}\u0000${action}`);
}

/**
 * Writable slot holding the evaluated scopes for the current event: the
 * authorize interceptor stores them after a successful evaluation;
 * `@ArbacScopes()` resolvers / `getArbacScopes` read them back.
 */
export const arbacScopesKey = key<unknown[] | undefined>("arbac.scopes");

/** Cache `scopes` on the event as evaluated for `resource` / `action` (`useArbac().setScopes`). */
export function setArbacScopes(
  ctx: EventContext,
  scopes: unknown[] | undefined,
  resource: string,
  action: string,
): void {
  if (scopes) tagScopesOwner(scopes, resource, action);
  if (isToolCall(ctx)) ctx.setOwn(arbacScopesKey, scopes);
  else ctx.set(arbacScopesKey, scopes);
}

/**
 * `true` when the cached `scopes` were set for `resource` / `action`. An
 * event slot read can fall through to a parent context (moost-db evaluates a
 * `@DbActionsFrom` source in a child of the delegating event), so scopes
 * cached for another handler are never taken as this handler's grant.
 */
export function scopesOwnedBy(scopes: object, resource: string, action: string): boolean {
  return scopeOwners.get(scopes) === `${resource}\u0000${action}`;
}

/** The 403 every ARBAC deny answers. */
export function insufficientPrivileges(resource: string, action: string): HttpError {
  return arbacHttpError(403, "ARBAC_INSUFFICIENT_PRIVILEGES", { action, resource });
}

/** An evaluation outcome as `useArbac().evaluate()` returns it. */
export interface ArbacOutcome<TScope = object> {
  allowed: boolean;
  scopes?: TScope[];
  userId: string;
}

/** The evaluation target: resource / action, plus the readable the grant is evaluated on. */
export interface ArbacTarget {
  resource: string;
  action: string;
  table?: VisibilityTableSource;
}

export interface Principal {
  userId: string;
  roles: string[];
  attenuate?: { roles?: string[]; attrs?: Record<string, unknown>; allowUnheldRoles?: boolean };
  attrs: (id: string) => Promise<object>;
}

/**
 * Run a read of the user provider. `UserAuthError("NOT_FOUND")` is its answer
 * for a user that does not exist: the caller is unknown, a 401. Every other
 * error passes through unchanged: a failing store must not read as "session
 * over" to the client.
 */
async function readUser<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof UserAuthError && error.type === "NOT_FOUND")) throw error;
    throw notAuthorized(error);
  }
}

/** The 401 of an unknown caller. The cause is logged, never echoed. */
function notAuthorized(cause: unknown): HttpError {
  useLogger("arbac").warn(String(cause));
  return arbacHttpError(401, "ARBAC_NOT_AUTHORIZED");
}

function loadPrincipal(user: ArbacUserProvider): Promise<Principal> {
  return readUser(() => readPrincipal(user));
}

/**
 * Who calls: an error of `getUserId()` means that nobody is signed in, a 401. An
 * `HttpError` is the provider's own answer.
 */
async function readUserId(user: ArbacUserProvider): Promise<string> {
  try {
    return await user.getUserId();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw notAuthorized(error);
  }
}

async function readPrincipal(user: ArbacUserProvider): Promise<Principal> {
  const userId = await readUserId(user);
  // Restrict-only credential attenuation (the credential's typed
  // `@arbac.attenuate.*` root fields), sourced through the optional provider
  // hook so arbac-moost stays auth-agnostic. Only triggers the engine's
  // dual-pass when the claim actually narrows (a present-but-empty `{}` is a
  // no-op).
  const [roles, att] = await Promise.all([user.getRoles(userId), user.getAttenuation?.()]);
  let attrs: Promise<object> | undefined;
  return {
    userId,
    roles,
    attenuate:
      att && (att.roles !== undefined || att.attrs !== undefined)
        ? {
            roles: att.roles,
            attrs: att.attrs,
            ...(att.allowUnheldRoles === true && { allowUnheldRoles: true }),
          }
        : undefined,
    attrs: (id) => (attrs ??= readUser(() => user.getAttrs(id))),
  };
}

function resolveArbacDeps(ctx: EventContext) {
  const cc = useControllerContext(ctx);
  return Promise.all([cc.instantiate(ArbacUserProviderToken), cc.instantiate(MoostArbac)]);
}

// Per (event context, controller): the user provider + `MoostArbac` the
// controller's DI resolves — one resolution per event instead of one per
// evaluation (`/meta` evaluates every crud op, action and relation). Own to
// each context: a child event (an invoke has its own `FOR_EVENT` scope)
// resolves its own and never fills its parent's.
const depsKey = key<Map<object | undefined, ReturnType<typeof resolveArbacDeps>> | undefined>(
  "arbac.deps",
);

function arbacDeps(
  controller: object | undefined,
  ctx: EventContext,
): ReturnType<typeof resolveArbacDeps> {
  let byController = ctx.hasOwn(depsKey) ? ctx.getOwn(depsKey) : undefined;
  if (!byController) ctx.setOwn(depsKey, (byController = new Map()));
  let deps = byController.get(controller);
  if (!deps) byController.set(controller, (deps = resolveArbacDeps(ctx)));
  return deps;
}

/** Load the current principal through the controller's user provider (fresh, no memo). */
export async function loadCurrentPrincipal(ctx: EventContext): Promise<Principal> {
  const [user] = await arbacDeps(requireControllerContext(ctx).instance, ctx);
  return loadPrincipal(user);
}

// Per-event principal memo, HTTP events and tool calls only: a WF event spans
// steps whose principal may change. Who fills and reads it: {@link PrincipalSource}.
// It records the provider that loaded it: a child event (a moost-db delegation,
// `MoostHttp.invoke`) may resolve another provider for its controller. A tool call
// never reads the memo of its request: the guard of the tool may have found
// another user.
const principalKey = key<{ user: ArbacUserProvider; principal: Promise<Principal> } | undefined>(
  "arbac.principal",
);

/** Whether one handler with one user runs in this event, so that both are kept for it. */
const keepsPrincipal = (ctx: EventContext) => isHttpEvent(ctx) || isToolCall(ctx);

/**
 * Where an evaluation takes the principal from (off HTTP events and tool calls:
 * always a fresh load).
 * - `fresh`: load it (the public `evaluate()`).
 * - `seed`: load it; once loaded, it is this event's memo (the authorize interceptor).
 * - `memo`: read the memo, else load and store it (the DB layer).
 */
type PrincipalSource = "fresh" | "seed" | "memo";

function principalFor(
  ctx: EventContext,
  user: ArbacUserProvider,
  source: PrincipalSource,
): Promise<Principal> {
  if (source === "fresh" || !keepsPrincipal(ctx)) return loadPrincipal(user);
  if (source === "memo") {
    // Read through to a parent event's memo only when the same provider loaded it.
    const memo = hasInEvent(ctx, principalKey) ? ctx.get(principalKey) : undefined;
    if (memo?.user === user) return memo.principal;
    const principal = loadPrincipal(user);
    ctx.setOwn(principalKey, { user, principal });
    return principal;
  }
  // `seed`: the gate decides on its own load and, once loaded, makes it this
  // event's own memo: it shadows a parent event's (a child's own gate) and
  // replaces an earlier handler chain's. A failed load is never stored.
  const principal = loadPrincipal(user);
  return principal.then((p) => {
    ctx.setOwn(principalKey, { user, principal });
    return p;
  });
}

/** The user id of this event, from the principal that its evaluations have loaded. */
export async function currentUserId(ctx: EventContext = current()): Promise<string> {
  const [user] = await arbacDeps(requireControllerContext(ctx).instance, ctx);
  return (await principalFor(ctx, user, "memo")).userId;
}

// Per-event evaluation memo: normalized table → `resource\0action` → outcome.
// Filled by every evaluation, read only by {@link evaluateArbacCached}. The
// public `evaluate()` fills it too: after a mid-request role change, the DB
// layer sees the change only for a pair the handler evaluates again that way.
// Own to each event context: a child event never reads or fills its parent's.
const outcomesKey = key<
  Map<VisibilityTableSource | undefined, Map<string, Promise<ArbacOutcome>>> | undefined
>("arbac.outcomes");

function outcomeMemo(
  ctx: EventContext,
  table: VisibilityTableSource | undefined,
): Map<string, Promise<ArbacOutcome>> {
  let byTable = ctx.hasOwn(outcomesKey) ? ctx.getOwn(outcomesKey) : undefined;
  if (!byTable) ctx.setOwn(outcomesKey, (byTable = new Map()));
  let outcomes = byTable.get(table);
  if (!outcomes) byTable.set(table, (outcomes = new Map()));
  return outcomes;
}

/**
 * A handler chain starts on an HTTP event or a tool call (the authorize interceptor, before
 * any early return): drop this context's own principal and outcomes. Only an
 * earlier handler chain of the same event (wooks runs the next one when a
 * handler declines) can have filled them, for that chain's provider.
 */
export function startArbacHandlerChain(ctx: EventContext): void {
  if (!keepsPrincipal(ctx)) return;
  if (ctx.hasOwn(principalKey)) ctx.setOwn(principalKey, undefined);
  if (ctx.hasOwn(outcomesKey)) ctx.setOwn(outcomesKey, undefined);
}

/** Forget who calls and what was evaluated in this event (`useArbac().refresh()`). */
export function restartArbac(ctx: EventContext): void {
  startArbacHandlerChain(ctx);
  forgetUserRecords(ctx);
}

/**
 * Run `authorize`, and again with fresh roles when the body of the request comes
 * in later: a client can hold it back for minutes, and rights may change meanwhile.
 */
export async function authorizeWithBody(
  ctx: EventContext,
  authorize: () => Promise<void>,
): Promise<void> {
  await authorize();
  if (!isHttpEvent(ctx)) return;
  onLateBody(ctx, () => {
    restartArbac(ctx);
    return authorize();
  });
}

/**
 * Evaluate `target` for the current principal. Attenuated + allowed: the
 * ceiling pass and the narrowed pass are conjoined into ONE composite scope
 * (every downstream site unions the list per facet — a one-element union is
 * the identity). `table` defaults to the current controller's `readable`.
 */
export function evaluateArbac<TScope extends object>(
  ctx: EventContext,
  target: ArbacTarget,
  source: PrincipalSource = "fresh",
): Promise<ArbacOutcome<TScope>> {
  // The evaluated table's schema (default: the DB controller's) lets a nested
  // exclusion be subtracted exactly (without one the conjunction fails
  // closed) and resolves `checkRefs` names to its foreign keys.
  const table =
    target.table ??
    (requireControllerContext(ctx).instance as { readable?: VisibilityTableSource }).readable;
  const evaluation = async (): Promise<ArbacOutcome<TScope>> => {
    // Read here, not hoisted: with `target.table` given, no controller context rejects.
    const [user, arbac] = (await arbacDeps(requireControllerContext(ctx).instance, ctx)) as [
      ArbacUserProvider,
      MoostArbac<object, TScope>,
    ];
    const p = await principalFor(ctx, user, source);
    const result = await arbac.evaluate(
      { resource: target.resource, action: target.action },
      { id: p.userId, roles: p.roles, attrs: p.attrs, attenuate: p.attenuate },
    );
    // `MoostArbac.evaluate` already folded custom-field row filters into
    // each pass's scopes.
    if (result.allowed && result.credScopes !== undefined) {
      const conjoined = conjoinForTable(
        result.scopes ?? [],
        result.credScopes,
        table,
        arbac.getScopeFields(),
      );
      return { allowed: true, scopes: [conjoined] as unknown as TScope[], userId: p.userId };
    }
    return { allowed: result.allowed, scopes: result.scopes, userId: p.userId };
  };
  const pending = evaluation().catch((error: unknown) => {
    if (error instanceof HttpError) throw error;
    // Neutral here already: passed on, a store's own error (a `DbError`) would become the
    // answer of a DB controller, text included.
    useLogger("arbac", ctx).error(
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    throw new HttpError(500, "Internal Server Error");
  });
  outcomeMemo(ctx, table).set(`${target.resource}\u0000${target.action}`, pending);
  return pending;
}

const loggedConfigErrors = new Set<string>();

/**
 * Run `fn`; a {@link ScopeFieldConfigError} (a server misconfiguration)
 * becomes a generic 500 — the details are logged server-side once per
 * distinct error, never sent to the client. Fail closed either way.
 */
export function asServerError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (!(error instanceof ScopeFieldConfigError)) throw error;
    if (!loggedConfigErrors.has(error.message)) {
      loggedConfigErrors.add(error.message);
      useLogger("arbac").error(error.message);
    }
    throw new HttpError(500, "Internal Server Error");
  }
}

/**
 * THE conjunction of two scope lists over `table` (credential attenuation,
 * and a `$with` sub-scope ∧ the caller's grant on the related table): the
 * table's schema subtracts nested exclusions exactly, its foreign keys
 * resolve `checkRefs`, `fields` conjoin custom scope fields — and an
 * unregistered custom field is a generic 500 ({@link asServerError}).
 */
export function conjoinForTable(
  a: ArbacDbScope[],
  b: ArbacDbScope[],
  table: VisibilityTableSource | undefined,
  fields: TScopeFieldRules<ArbacDbScope> | undefined,
): ArbacDbScope {
  return asServerError(
    () =>
      conjoinArbacDbScopes(a, b, {
        childrenOf: fieldChildrenOf(table),
        refTable: table as RefTableSource | undefined, // a moost-db readable carries its foreign keys
        fields,
      })[0],
  );
}

const scopeFieldsSlot = cached(async (ctx): Promise<TScopeFieldRules<ArbacDbScope>> =>
  (
    (await arbacDeps(requireControllerContext(ctx).instance, ctx))[1] as MoostArbac<
      object,
      ArbacDbScope
    >
  ).getScopeFields(),
);

/** The current controller's `MoostArbac` — resolved once per (event, controller). */
export async function currentMoostArbac(): Promise<MoostArbac<object, object>> {
  const ctx = current();
  return (await arbacDeps(requireControllerContext(ctx).instance, ctx))[1];
}

/** The current app's custom scope field rules — resolved once per event. */
export function currentScopeFields(): Promise<TScopeFieldRules<ArbacDbScope>> {
  return current().get(scopeFieldsSlot);
}

/** The ARBAC DB / value-help controllers: their scopes are DB scopes. */
const dbControllers = new WeakSet<object>();

/** Record `controller` as one whose scopes {@link refuseUnknownScopeKeys} checks. */
export function markDbController(controller: object): void {
  dbControllers.add(controller);
}

/** Whether `controller` is an ARBAC DB / value-help controller. */
export function isDbController(controller: object): boolean {
  return dbControllers.has(controller);
}

/**
 * Refuse a grant read as a DB scope (on a DB controller, or by
 * `useArbacDbScope()`) with a key — also in a `with` sub-scope — that is
 * neither built in nor registered: such a key restricts nothing, so `{ dept }`
 * or a misspelled `{ filtr }` would open the whole table. A
 * neutral 500 ({@link asServerError}), like the conjunction's.
 */
export async function refuseUnknownScopeKeys(
  scopes: readonly object[] | undefined,
  resource: string,
  action: string,
): Promise<void> {
  const custom = new Set<string>();
  for (const scope of scopes ?? []) collectCustomKeys(scope, custom);
  if (custom.size === 0) return;
  const fields = await currentScopeFields();
  const key = [...custom].find((k) => !Object.hasOwn(fields, k));
  if (key === undefined) return;
  asServerError(() => {
    throw new ScopeFieldConfigError(
      key,
      `The scope for resource "${resource}", action "${action}" has the key "${key}", which nobody ` +
        "registered: ignoring it would open the table. Restrict rows with `filter`, " +
        "or register a key of your own with MoostArbac.registerScopeFields(" +
        `{ ${key}: { conjoin: (a, b) => ..., rowFilter: (value) => ... } }).`,
    );
  });
}

/** The keys of `scope` and its `with` sub-scopes that are not built in; one holding `undefined` does not count. */
function collectCustomKeys(scope: object, into: Set<string>): void {
  for (const [name, value] of Object.entries(scope)) {
    if (value !== undefined && !DB_SCOPE_KEYS.includes(name)) into.add(name);
  }
  for (const sub of Object.values((scope as ArbacDbScope).with ?? {})) {
    if (sub && typeof sub === "object") collectCustomKeys(sub, into);
  }
}

/**
 * {@link evaluateArbac} memoized for the current HTTP event or tool call (with the
 * per-event principal memo) — `/meta`, `$with` resolution and `checkRefs`
 * evaluate the same pairs repeatedly, and an evaluation the authorize
 * interceptor already ran is reused. Other events (a WF event spans steps)
 * evaluate afresh. `table` omitted → the current controller's readable.
 */
export function evaluateArbacCached(
  resource: string,
  action: string,
  table?: VisibilityTableSource,
): Promise<ArbacOutcome> {
  const ctx = current();
  const normalized =
    table ??
    (requireControllerContext(ctx).instance as { readable?: VisibilityTableSource }).readable;
  const pending = keepsPrincipal(ctx)
    ? outcomeMemo(ctx, normalized).get(`${resource}\u0000${action}`)
    : undefined;
  return pending ?? evaluateArbac(ctx, { resource, action, table: normalized }, "memo");
}
