import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import type { ArbacDbScope } from "./as-arbac-db-controller";
import type { NavRelationPath } from "./scope-types";
import type { WfBook } from "./security-regressions/fixtures/write-fixtures.as";
import type { WrDoc, WrNote, WrUser } from "./write-fixtures.as";

/**
 * Compile-time tests for the generic `ArbacDbScope<T>` shape. The runtime
 * body of every `it(...)` is a trivial `expect(true).toBe(true)` — the test
 * IS the type-check itself. If TypeScript compiles this file, the assertion
 * holds; if a regression breaks the generic, the build fails before any
 * test runs.
 */

// --- Fake models for the own-field / controls assertions ---------------------
// Each interface plays a generated model class (`typeof Model`): the static
// `__ownProps` / `__navProps` that `OwnPropsOf` / `NavPropsOf` read. The `with`
// recursion test uses generated classes (`write-fixtures.as`) instead, so it
// checks the compiler's own nav-prop shape.

interface TestComment {
  __ownProps: { id: string; body: string; tenantId: string };
  __navProps: Record<string, never>;
}

interface TestTask {
  __ownProps: { id: string; title: string; internalNotes: string };
  __navProps: { comments?: TestComment[] };
}

describe("ArbacDbScope generic typing", () => {
  // WHY: the load-bearing backward-compat guarantee. Every pre-Step-B role
  // and helper passes `ArbacDbScope` with no type arg. The default must
  // resolve to the legacy untyped shape (string-keyed projection, string-keyed
  // set, string[] allowedFields, Record<string, ControlGate> controls,
  // Record<string, ArbacDbScope> with) or those call sites silently break.
  it("untyped (T = unknown) compiles like the pre-Step-B shape", () => {
    const _s: ArbacDbScope = {
      filter: { tenantId: "abc" },
      projection: { foo: 0, "bar.baz": 0 },
      set: { auditedBy: "system" },
      allowedFields: ["id", "title"],
      controls: { $with: false, $groupBy: ["dept"] },
      with: { anything: { projection: { x: 1 } } },
    };
    expect(_s).toBeDefined();
  });

  // WHY: `$rank` (relevance ordering of a text `$search`) is a boolean control
  // like `$fuzzy`; if it drops out of `BooleanControl`, a typed scope cannot
  // gate it and this stops compiling.
  it("typed scope accepts $rank: false next to $fuzzy", () => {
    const _s: ArbacDbScope<TestTask> = { controls: { $rank: false, $fuzzy: false } };
    expect(_s.controls).toEqual({ $rank: false, $fuzzy: false });
  });

  // WHY: the primary feature — direct own-field names autocomplete and
  // typo-check. Without this Step B has no value; if `internalNotes` (typed)
  // and `'title.foo'` (dotted-path escape) ever stop coexisting, the design
  // has regressed.
  it("typed scope accepts known own fields AND dotted-path escape", () => {
    const _s: ArbacDbScope<TestTask> = {
      projection: { internalNotes: 0, "title.foo": 0 },
      allowedFields: ["id", "title"],
      set: { internalNotes: "redacted" },
    };
    expect(_s).toBeDefined();
  });

  // WHY: `with.<rel>` must recurse with the JOINED model — the element of a
  // to-many array, an optional to-one without its `undefined` — or the inner
  // scope's keys degrade to plain strings. Asserted as exact types: the
  // `(string & {})` escape hatch lets a degraded scope accept any literal.
  it("typed `with.<rel>` recurses against the joined model", () => {
    type With = NonNullable<ArbacDbScope<typeof WrDoc>["with"]>;
    expectTypeOf<NonNullable<With["owner"]>>().toEqualTypeOf<ArbacDbScope<typeof WrUser>>();
    expectTypeOf<NonNullable<With["notes"]>>().toEqualTypeOf<ArbacDbScope<typeof WrNote>>();
    const _s: ArbacDbScope<typeof WrDoc> = {
      with: { owner: { projection: { name: 0 } }, notes: { projection: { body: 0 } } },
    };
    expect(_s).toBeDefined();
  });

  // WHY: `nestedWrites` names relations by path; the paths of the model must
  // be the ones offered, down to three levels, and any string stays accepted.
  it("typed `nestedWrites` offers the relation paths of the model", () => {
    type Path = NavRelationPath<typeof WfBook>;
    expectTypeOf<Extract<Path, "author.country">>().toEqualTypeOf<"author.country">();
    expectTypeOf<Extract<Path, "author.books.shelf">>().toEqualTypeOf<"author.books.shelf">();
    expectTypeOf<Extract<Path, "title" | "author.title">>().toEqualTypeOf<never>();
    const _s: ArbacDbScope<typeof WfBook> = { nestedWrites: ["author", "author.books", "x.y"] };
    const _untyped: ArbacDbScope = { nestedWrites: ["a.b"] };
    expect([_s, _untyped]).toBeDefined();
  });

  // WHY: `satisfies` here forces TS to prove the literal matches
  // `ArbacDbScope<TestTask>`. Combined with no `@ts-expect-error` above
  // the literal, this asserts the typed keys ARE in the accepted set —
  // i.e. autocomplete will surface them, not flag them.
  it("typed shape is satisfied by literal with known own-field keys", () => {
    const s = {
      projection: { internalNotes: 0 as const },
      allowedFields: ["internalNotes" as const],
    } satisfies ArbacDbScope<TestTask>;
    expect(s).toBeDefined();
  });

  // WHY: `unionControlsPolicy` throws on a whitelist for any control but
  // `$with` / `$groupBy`, so the typed gates must reject one at compile time
  // (a `$select` whitelist used to type-check and then throw at scope merge).
  it("typed controls: whitelists only for $with / $groupBy, booleans elsewhere", () => {
    const fields = ["title"] as const;
    const _ok: ArbacDbScope<TestTask> = {
      controls: {
        $with: ["comments"],
        $groupBy: fields,
        $select: false,
        $sort: false,
        $rowOrder: true,
        $search: false,
        $from: false,
      },
    };
    const _from: ArbacDbScope<TestTask> = {
      // @ts-expect-error — `$from` takes no whitelist
      controls: { $from: ["title"] },
    };
    const _select: ArbacDbScope<TestTask> = {
      // @ts-expect-error — `$select` takes no whitelist
      controls: { $select: ["id"] },
    };
    const _having: ArbacDbScope<TestTask> = {
      // @ts-expect-error — `$having` takes no whitelist
      controls: { $having: ["title"] },
    };
    const _unknown: ArbacDbScope<TestTask> = {
      // @ts-expect-error — not a Uniquery control (never enforced)
      controls: { $filter: false },
    };
    expect([_ok, _select, _having, _unknown, _from]).toHaveLength(5);
  });

  // WHY: roles that already declare `ArbacDbScope` (no third type param to
  // `defineRole<...>`) keep their untyped scope shape — fields use the
  // legacy permissive types. Regression here means existing role files in
  // e2e-demo would fail to type-check.
  it("backward-compat: ArbacDbScope without generic == legacy untyped shape", () => {
    // Literal keys that no atscript model would declare — proves the untyped
    // form takes arbitrary strings without any casting.
    const _s: ArbacDbScope = {
      projection: { "any.nested.path": 0, anotherDeepField: 0 },
      controls: { $with: ["comments", "reviewer"], $groupBy: false },
      with: { unknownRel: { allowedFields: ["x", "y"] } },
    };
    expect(_s).toBeDefined();
  });
});
