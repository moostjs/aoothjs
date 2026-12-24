import { HttpError } from "@moostjs/event-http";
import { describe, expect, it } from "vite-plus/test";

import { effectiveScope } from "@aooth/arbac";

import type { ArbacDbScope } from "./as-arbac-db-controller";
import { assertNestedWritesAllowed } from "./write-policy";
import type { NestedWriteTable } from "./write-policy";

const mergedScopeCheck = (scopes: ArbacDbScope[]) => effectiveScope(scopes).check;
const mergedScopeFilter = (scopes: ArbacDbScope[]) => effectiveScope(scopes).filter;

const TABLE = {
  navFields: new Set(["owner", "notes"]),
  primaryKeys: ["id"],
  preferredId: ["id"],
} as unknown as NestedWriteTable;
const assertAllowed = (data: unknown, scopes: ArbacDbScope[]) =>
  assertNestedWritesAllowed(data, scopes, TABLE, "insert");

describe("assertNestedWritesAllowed", () => {
  it("denies a nav key (incl. dotted) unless a scope lists it", () => {
    expect(() => assertAllowed({ owner: {} }, [{}])).toThrow(HttpError);
    expect(() => assertAllowed({ "owner.name": "x" }, [{}])).toThrow(
      'Nested writes through "owner" are not allowed',
    );
    expect(() =>
      assertAllowed({ owner: {} }, [{ nestedWrites: ["notes"] }, { nestedWrites: ["owner"] }]),
    ).not.toThrow();
  });

  it("checks every row of a batch; plain fields pass", () => {
    expect(() => assertAllowed([{ title: "t" }, { notes: [] }], [{}])).toThrow(/"notes"/);
    expect(() => assertAllowed([{ title: "t" }], [{}])).not.toThrow();
  });
});

describe("effective filter / check of write scopes", () => {
  it("check defaults to filter, `{}` opts out, an unrestricted scope wins the union", () => {
    expect(mergedScopeCheck([{ filter: { t: "a" } }])).toEqual({ t: "a" });
    expect(mergedScopeCheck([{ filter: { t: "a" }, check: {} }])).toBeUndefined();
    expect(mergedScopeCheck([{ filter: { t: "a" } }, { check: { s: 1 } }])).toEqual({
      $or: [{ t: "a" }, { s: 1 }],
    });
    expect(mergedScopeFilter([{ filter: { t: "a" } }, {}])).toBeUndefined();
  });
});
