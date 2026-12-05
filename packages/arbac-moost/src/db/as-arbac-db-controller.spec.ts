import { unionControlsPolicy } from "@aooth/arbac";
import { DbError } from "@atscript/db";
import { getAtscriptDbMate, getDbEndpoint } from "@atscript/moost-db";
import { HttpError } from "@moostjs/event-http";
import { describe, expect, it } from "vite-plus/test";

import {
  applyAllowedFieldsAndSet,
  type ArbacDbScope,
  AsArbacDbController,
  enforceControlsPolicy,
  extractUsedControlValues,
} from "./as-arbac-db-controller";
import { AsArbacDbReadableController } from "./as-arbac-db-readable-controller";
import { ARBAC_DELEGATED_AUTH } from "../arbac.mate";
import type { ArbacDelegatedAuth } from "../arbac.mate";

describe("applyAllowedFieldsAndSet", () => {
  it("returns the data untouched when no scopes are provided", () => {
    const data = { a: 1, b: 2 };
    expect(applyAllowedFieldsAndSet(data, [])).toEqual({ a: 1, b: 2 });
  });

  it("does not strip fields when no scope declares allowedFields", () => {
    const data = { a: 1, b: 2, c: 3 };
    const scopes: ArbacDbScope[] = [{ filter: { tenantId: "t1" } }];
    expect(applyAllowedFieldsAndSet(data, scopes)).toEqual({ a: 1, b: 2, c: 3 });
  });

  it("keeps only union of allowedFields across scopes when at least one declares them", () => {
    const data = { a: 1, b: 2, c: 3, d: 4 };
    const scopes: ArbacDbScope[] = [{ allowedFields: ["a", "b"] }, { allowedFields: ["c"] }];
    expect(applyAllowedFieldsAndSet(data, scopes)).toEqual({ a: 1, b: 2, c: 3 });
  });

  it("applies scope.set on top of allowed fields (last writer wins)", () => {
    const data = { a: 1, b: 2 };
    const scopes: ArbacDbScope[] = [
      { allowedFields: ["a", "b"], set: { creator: "u1" } },
      { set: { creator: "u2" } },
    ];
    expect(applyAllowedFieldsAndSet(data, scopes)).toEqual({ a: 1, b: 2, creator: "u2" });
  });

  it("set overrides input fields even when allowedFields is absent", () => {
    const data = { tenantId: "wrong", title: "x" };
    const scopes: ArbacDbScope[] = [{ set: { tenantId: "t1" } }];
    expect(applyAllowedFieldsAndSet(data, scopes)).toEqual({ tenantId: "t1", title: "x" });
  });

  it("recurses into arrays (insertMany payload shape)", () => {
    const data = [
      { a: 1, b: 2, secret: "x" },
      { a: 3, b: 4, secret: "y" },
    ];
    const scopes: ArbacDbScope[] = [{ allowedFields: ["a", "b"], set: { tenantId: "t1" } }];
    expect(applyAllowedFieldsAndSet(data, scopes)).toEqual([
      { a: 1, b: 2, tenantId: "t1" },
      { a: 3, b: 4, tenantId: "t1" },
    ]);
  });

  it("auto-preserves identifier fields so callers don't need 'id' in allowedFields (BUG-8)", () => {
    const data = { id: "row-1", title: "x", secret: "nope" };
    const scopes: ArbacDbScope[] = [{ allowedFields: ["title"] }];
    expect(applyAllowedFieldsAndSet(data, scopes, ["id"])).toEqual({ id: "row-1", title: "x" });
  });

  it("auto-preserves composite + unique-index fields (passed by the controller)", () => {
    const data = { tenantId: "t1", code: "A1", title: "x", secret: "nope" };
    const scopes: ArbacDbScope[] = [{ allowedFields: ["title"] }];
    expect(applyAllowedFieldsAndSet(data, scopes, ["tenantId", "code"])).toEqual({
      tenantId: "t1",
      code: "A1",
      title: "x",
    });
  });
});

describe("extractUsedControlValues", () => {
  it("walks nested $with into dotted paths (top level unchanged)", () => {
    const value = [
      { name: "author", controls: { $with: [{ name: "org", controls: { $with: ["owner"] } }] } },
      { name: "tags" },
    ];
    expect(extractUsedControlValues("$with", value)).toEqual([
      "author",
      "author.org",
      "author.org.owner",
      "tags",
    ]);
  });

  it("$with: extracts names from parsed entries (objects with .name)", () => {
    const value = [
      { name: "comments", filter: {}, controls: {} },
      { name: "owner", filter: {}, controls: {} },
    ];
    expect(extractUsedControlValues("$with", value)).toEqual(["comments", "owner"]);
  });

  it("$with: tolerates bare string entries (defensive)", () => {
    expect(extractUsedControlValues("$with", ["comments", "owner"])).toEqual(["comments", "owner"]);
  });

  it("$with: skips entries with no .name", () => {
    expect(extractUsedControlValues("$with", [{ filter: {} }, { name: "ok" }])).toEqual(["ok"]);
  });

  it("$groupBy: returns the array as-is (filtered to strings)", () => {
    expect(extractUsedControlValues("$groupBy", ["status", "owner"])).toEqual(["status", "owner"]);
  });

  it("$groupBy over $from: an un-aliased inner aggregate is an inner column by its default name", () => {
    // WHY: only explicit `$as` aliases counted, so `count(*)` (→ `count_star`)
    // as an outer key was checked against the whitelist and refused.
    const from = { $groupBy: ["deptId"], $select: [{ $fn: "count", $field: "*" }] };
    expect(extractUsedControlValues("$groupBy", ["count_star"], { $from: from })).toEqual([]);
    const sum = { $groupBy: ["deptId"], $select: [{ $fn: "sum", $field: "salary" }] };
    expect(extractUsedControlValues("$groupBy", ["sum_salary"], { $from: sum })).toEqual([]);
  });

  it("$groupBy over $from: a table field that is no inner column is still checked", () => {
    const from = { $groupBy: ["deptId"], $select: [{ $fn: "count", $field: "*" }] };
    expect(extractUsedControlValues("$groupBy", ["owner"], { $from: from })).toEqual(["owner"]);
  });

  it("$groupBy over $from: an inner alias named like a table field is the inner column (explicit or default)", () => {
    // The outer level reads only inner columns, so the name means the inner
    // value either way — the same rule for `$as` and default names.
    const aliased = {
      $groupBy: ["deptId"],
      $select: [{ $fn: "count", $field: "*", $as: "owner" }],
    };
    expect(extractUsedControlValues("$groupBy", ["owner"], { $from: aliased })).toEqual([]);
    // a plain field entry or an expression without a name adds nothing
    const plain = { $groupBy: ["deptId"], $select: ["owner", { $expr: 1 }] };
    expect(extractUsedControlValues("$groupBy", ["owner"], { $from: plain })).toEqual(["owner"]);
  });

  it("returns [] for unknown / undefined / null values", () => {
    expect(extractUsedControlValues("$with", undefined)).toEqual([]);
    expect(extractUsedControlValues("$with", null)).toEqual([]);
    expect(extractUsedControlValues("$having", { count: { $gt: 1 } })).toEqual([]);
  });
});

describe("enforceControlsPolicy", () => {
  it("a dotted whitelist entry admits a nested $with; an unlisted nested one is refused", () => {
    const nested = { $with: [{ name: "author", controls: { $with: [{ name: "org" }] } }] };
    expect(() => enforceControlsPolicy({ $with: ["author", "author.org"] }, nested)).not.toThrow();
    expect(() => enforceControlsPolicy({ $with: ["author"] }, nested)).toThrow(/author\.org/);
    expect(() =>
      enforceControlsPolicy({ $with: ["author"] }, { $with: [{ name: "author" }] }),
    ).not.toThrow();
  });

  it("no policy → no-op", () => {
    expect(() => enforceControlsPolicy({}, { $with: [{ name: "x" }] })).not.toThrow();
  });

  it("denies entire control when gate is false", () => {
    expect(() =>
      enforceControlsPolicy({ $with: false }, { $with: [{ name: "comments" }] }),
    ).toThrow(HttpError);
    try {
      enforceControlsPolicy({ $with: false }, { $with: [{ name: "comments" }] });
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).body.statusCode).toBe(403);
      expect((e as HttpError).body.message).toMatch(/\$with.*not allowed/);
    }
  });

  it("allows when control is absent from request even if gated false", () => {
    expect(() => enforceControlsPolicy({ $with: false }, {})).not.toThrow();
  });

  it("treats empty-array control value as not used", () => {
    expect(() => enforceControlsPolicy({ $with: false }, { $with: [] })).not.toThrow();
  });

  it("whitelist: passes when all used values are listed", () => {
    expect(() =>
      enforceControlsPolicy(
        { $with: ["comments", "owner"] },
        { $with: [{ name: "comments" }, { name: "owner" }] },
      ),
    ).not.toThrow();
  });

  it("whitelist: rejects when a used value is not listed", () => {
    expect(() =>
      enforceControlsPolicy(
        { $with: ["comments"] },
        { $with: [{ name: "comments" }, { name: "tasks" }] },
      ),
    ).toThrow(/\$with=tasks.*not allowed/);
  });

  it("$groupBy whitelist: a calendar-bucket alias is checked as its source field", () => {
    const controls = {
      $select: [{ $bucket: "week", $field: "openedAt", $as: "week" }, "status"],
      $groupBy: ["week", "status"],
    };
    expect(() =>
      enforceControlsPolicy({ $groupBy: ["openedAt", "status"] }, controls),
    ).not.toThrow();
    // The alias itself is not a whitelisted column name.
    expect(() => enforceControlsPolicy({ $groupBy: ["week", "status"] }, controls)).toThrow(
      /\$groupBy=openedAt/,
    );
    expect(extractUsedControlValues("$groupBy", controls.$groupBy, controls)).toEqual([
      "openedAt",
      "status",
    ]);
  });

  it("$groupBy whitelist: passes / rejects on column names", () => {
    expect(() =>
      enforceControlsPolicy({ $groupBy: ["status"] }, { $groupBy: ["status"] }),
    ).not.toThrow();
    expect(() => enforceControlsPolicy({ $groupBy: ["status"] }, { $groupBy: ["owner"] })).toThrow(
      /\$groupBy=owner/,
    );
  });

  // moost-db (>= 0.1.155) gives an ungrouped aggregate (`$select=sum(x):s`,
  // no `$groupBy`) `$groupBy: []`: present means aggregate, empty or not.
  describe("ungrouped aggregate ($groupBy: [])", () => {
    const controls = { $select: [{ $fn: "sum", $field: "amount", $as: "total" }], $groupBy: [] };

    it("false gate → 403", () => {
      expect(() => enforceControlsPolicy({ $groupBy: false }, controls)).toThrow(
        /Control "\$groupBy" is not allowed/,
      );
    });

    it("whitelist gate → allowed (no column grouped on)", () => {
      expect(() => enforceControlsPolicy({ $groupBy: ["status"] }, controls)).not.toThrow();
      expect(() => enforceControlsPolicy({ $groupBy: [] }, controls)).not.toThrow();
    });

    it("true / absent gate → allowed", () => {
      expect(() => enforceControlsPolicy({ $groupBy: true }, controls)).not.toThrow();
      expect(() => enforceControlsPolicy({ $with: false }, controls)).not.toThrow();
    });

    it("an empty array of another control stays unused", () => {
      expect(() =>
        enforceControlsPolicy({ $with: false, $groupBy: true }, { ...controls, $with: [] }),
      ).not.toThrow();
    });
  });

  it("integrates with unionControlsPolicy: silence + deny → allow (no throw)", () => {
    const scopes: ArbacDbScope[] = [{ controls: {} }, { controls: { $with: false } }];
    expect(() =>
      enforceControlsPolicy(unionControlsPolicy(scopes), {
        $with: [{ name: "comments" }],
      }),
    ).not.toThrow();
  });

  it("integrates with unionControlsPolicy: deny + deny → throws", () => {
    const scopes: ArbacDbScope[] = [{ controls: { $with: false } }, { controls: { $with: false } }];
    expect(() =>
      enforceControlsPolicy(unionControlsPolicy(scopes), {
        $with: [{ name: "comments" }],
      }),
    ).toThrow(HttpError);
  });

  it("integrates with unionControlsPolicy: whitelist union allows union of values", () => {
    const scopes: ArbacDbScope[] = [
      { controls: { $with: ["comments"] } },
      { controls: { $with: ["owner"] } },
    ];
    const policy = unionControlsPolicy(scopes);
    expect(() =>
      enforceControlsPolicy(policy, {
        $with: [{ name: "comments" }, { name: "owner" }],
      }),
    ).not.toThrow();
    expect(() => enforceControlsPolicy(policy, { $with: [{ name: "tasks" }] })).toThrow(/tasks/);
  });
});

// The combined controller (moost-db >= 0.1.205): bound to a
// `@db.view.writable` view, `.readable` is the view (reads) and `.table` its
// entry table (writes). The write helpers read the TABLE. The instance is
// built without the moost constructor on purpose: only the members under
// test exist, and the read model carries different values so a helper
// reading it fails.
function combinedController(table: object) {
  // Fresh subclass per call: the preserved-fields cache is a WeakMap keyed
  // by the controller constructor.
  class CombinedController extends AsArbacDbController {}
  const ctrl = Object.create(CombinedController.prototype);
  ctrl.readable = {
    primaryKeys: ["viewKey"],
    preferredId: ["viewKey"],
    recordFilter: () => ({ viewKey: 1 }),
    versionColumn: "viewVersion",
    flatMap: new Map([["settings", { metadata: new Map() }]]),
  };
  Object.defineProperty(ctrl, "table", { get: () => table });
  return ctrl;
}

describe("the write helpers read the table (writable-view read model)", () => {
  it("preservedWriteFields: the version column and $cas always; the PK and preferredId on insert", () => {
    const ctrl = combinedController({
      primaryKeys: ["id"],
      preferredId: ["slug"],
      versionColumn: "version",
    });
    expect(ctrl.preservedWriteFields(true)).toEqual(["id", "slug", "version", "$cas"]);
    expect(ctrl.preservedWriteFields(false)).toEqual(["version", "$cas"]);
  });

  it("rowLocator: the table's record filter keys (with the id options); none when unlocatable", () => {
    const seen: unknown[] = [];
    const ctrl = combinedController({
      recordFilter(row: Record<string, unknown>, opts: unknown) {
        seen.push(opts);
        if (row.id !== undefined) return { id: row.id };
        if (row.code !== undefined) return { code: row.code };
        throw new DbError("NOT_FOUND", [{ path: "id", message: "missing" }]);
      },
    });
    ctrl._idOpts = { isFieldVisible: () => true };
    expect(ctrl.rowLocator({ id: 1, code: "c" })).toEqual(["id"]);
    expect(ctrl.rowLocator({ code: "c", title: "t" })).toEqual(["code"]);
    expect(ctrl.rowLocator({ title: "t" })).toEqual([]);
    expect(seen[0]).toBe(ctrl._idOpts);
  });

  it("merge-patch detection reads the table's patch strategy", () => {
    const ctrl = combinedController({
      flatMap: new Map([["settings", { metadata: new Map([["db.patch.strategy", "merge"]]) }]]),
    });
    expect(ctrl.isMergeBlock("settings")).toBe(true);
    expect(ctrl.isMergeBlock("profile")).toBe(false);
  });
});

describe("[ARBAC_DELEGATED_AUTH] (the authorize interceptor's delegated-handler check)", () => {
  // WHY: the verdict is memoized per controller class + method — every call
  // (first and repeated, base and subclass, both controller kinds) must answer
  // exactly what an uncached `getDbEndpoint` walk answers.
  it("memoized per class + method: agrees with getDbEndpoint on every call", () => {
    class SubController extends AsArbacDbController {}
    class SubReadable extends AsArbacDbReadableController {}
    const methods = ["availableActionsById", "availableActions", "query", "getOne", "nope"];
    for (const ctor of [
      AsArbacDbController,
      SubController,
      AsArbacDbReadableController,
      SubReadable,
    ]) {
      const ctrl = Object.create(ctor.prototype) as ArbacDelegatedAuth;
      for (const method of methods) {
        const expected = getDbEndpoint(ctrl, method) !== undefined;
        expect(ctrl[ARBAC_DELEGATED_AUTH](method)).toBe(expected);
        expect(ctrl[ARBAC_DELEGATED_AUTH](method)).toBe(expected);
      }
      expect(ctrl[ARBAC_DELEGATED_AUTH]("availableActions")).toBe(true);
      expect(ctrl[ARBAC_DELEGATED_AUTH]("query")).toBe(false);
    }
  });

  // WHY: the memo keeps only the class's methods, so a caller passing
  // arbitrary names cannot grow it — a non-method name is still answered, but
  // uncached (a tag added for it later is read).
  it("answers a non-method name uncached: never retained in the memo", () => {
    class GhostController extends AsArbacDbController {}
    const ctrl = Object.create(GhostController.prototype) as ArbacDelegatedAuth;
    expect(ctrl[ARBAC_DELEGATED_AUTH]("ghost")).toBe(false);
    // What moost-db's internal `DbEndpoint` tag writes.
    getAtscriptDbMate().decorate("atscript_db_endpoint", "availableActions")(
      GhostController.prototype,
      "ghost",
    );
    expect(ctrl[ARBAC_DELEGATED_AUTH]("ghost")).toBe(true);
  });
});
