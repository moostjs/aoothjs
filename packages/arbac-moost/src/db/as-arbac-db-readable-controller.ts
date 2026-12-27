import { AsDbReadableController, getControllerFormType } from "@atscript/moost-db";
import type { TDbActionScopeContext, TDbControlsType, TDbRequestContext } from "@atscript/moost-db";
import type { TAtscriptAnnotatedType, TSerializedAnnotatedType } from "@atscript/typescript/utils";
import { Inherit } from "moost";

import type { FilterExpr, TMetaResponse, UniqueryControls } from "@atscript/db";

import { ARBAC_DELEGATED_AUTH } from "../arbac.mate";
import { applyArbacFormOverlay, applyArbacMetaOverlay } from "./meta-projection";
import { registerArbacDbTarget } from "./relation-policy";
import {
  arbacActionFieldVisible,
  arbacActionRowScope,
  arbacAllowedActions,
  arbacRelationFilter,
  arbacRowFilter,
  authorizeArbacForm,
  isDbEndpointHandler,
  prepareArbacRequest,
  requestFieldVisible,
  requireRequestScopes,
} from "./request-scopes";
import {
  applyArbacControls,
  applyArbacProjection,
  applyArbacRelationScopes,
  arbacOfflineOwner,
} from "./shared-read-helpers";

type TSelect = UniqueryControls["$select"];

/**
 * Read-only mirror of {@link AsArbacDbController} for view-style controllers
 * built on top of `@atscript/moost-db`'s {@link AsDbReadableController}.
 * Applies the same fail-closed `prepareRequest` and filter / projection /
 * controls overlays — no write-side hooks because the parent exposes none.
 */
@Inherit()
export class AsArbacDbReadableController<
  T extends TAtscriptAnnotatedType = TAtscriptAnnotatedType,
> extends AsDbReadableController<T> {
  /** Makes this controller the `$with` policy source for its table's ARBAC resource. */
  protected readonly _arbacRelationTarget = registerArbacDbTarget(this);

  /** Same contract as {@link AsArbacDbController.prepareRequest}. */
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

  /** Same contract as {@link AsArbacDbController.transformFilter}. */
  protected transformFilter(
    filter: Record<string, unknown> | undefined,
  ): FilterExpr | Promise<FilterExpr> {
    return arbacRowFilter(filter);
  }

  /** Same contract as {@link AsArbacDbController.transformRelationFilter}. */
  protected transformRelationFilter(
    path: string,
    filter: FilterExpr,
  ): FilterExpr | Promise<FilterExpr> {
    return arbacRelationFilter(path, filter, this.readable);
  }

  /** Same contract as {@link AsArbacDbController.transformProjection}. */
  protected transformProjection(
    projection?: TSelect,
  ): TSelect | undefined | Promise<TSelect | undefined> {
    return applyArbacProjection(projection, requireRequestScopes(), this.readable);
  }

  /** Same contract as {@link AsArbacDbController.validateControls}. */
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

  /** Same contract as {@link AsArbacDbController.applyMetaOverlay}. */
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

  /** Same contract as {@link AsArbacDbController.authorizeForm}. */
  protected authorizeForm(_name: string, actionNames: readonly string[]): Promise<boolean> {
    return authorizeArbacForm(actionNames);
  }

  /** Same contract as {@link AsArbacDbController.actionRowScope}. */
  protected actionRowScope(
    name: string,
    _ctx?: TDbActionScopeContext,
  ): Promise<Record<string, unknown> | undefined> {
    return arbacActionRowScope(name);
  }

  /** Same contract as {@link AsArbacDbController.actionFieldVisible}. */
  protected actionFieldVisible(name: string): Promise<((path: string) => boolean) | undefined> {
    return arbacActionFieldVisible(name, this.readable);
  }

  /** Same contract as {@link AsArbacDbController.allowedActions}. */
  protected allowedActions(names: readonly string[]): Promise<string[]> {
    return arbacAllowedActions(names);
  }

  /** Same contract as {@link AsArbacDbController.[ARBAC_DELEGATED_AUTH]}. */
  [ARBAC_DELEGATED_AUTH](method: string): boolean {
    return isDbEndpointHandler(this, method);
  }

  /** Same contract as {@link AsArbacDbController.hasField}. */
  protected hasField(path: string): boolean {
    return super.hasField(path) && requestFieldVisible(path, this.readable);
  }
}
