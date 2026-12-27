import { HttpError } from "@moostjs/event-http";
import { describe, expect, it, vi } from "vite-plus/test";

import { effectiveScope } from "@aooth/arbac";

import type { ArbacDbScope } from "./as-arbac-db-controller";
import {
  assertIdFiltersInScope,
  assertNestedWritesAllowed,
  guardArbacRemove,
} from "./write-policy";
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

// WHY: the write that follows names its row by the key alone. A row that somebody moves out of
// the filter after the look would still be written, unless the look locks it.
describe("the rows are locked when they are checked", () => {
  const filter = { region: "north" };
  const table = ({ inTransaction = true, locks = true } = {}) => ({
    primaryKeys: ["id"],
    getAdapter: () => ({
      isInTransaction: () => inTransaction,
      supportsReadLocks: () => locks,
    }),
    count: vi.fn(async (_query: unknown) => 1),
    findMany: vi.fn(async (_query: never, _opts: { lock: "update" }) => [{ id: 7 }]),
  });
  const expected = [
    {
      filter: { $and: [{ id: 7 }, filter] },
      controls: { $select: ["id"], $sort: { id: 1 } },
    },
    { lock: "update" },
  ];

  it("a delete and an update by id, in the transaction of the write", async () => {
    const orders = table();
    await guardArbacRemove({ filter: { id: 7 } } as never, [{ filter }], orders);
    await assertIdFiltersInScope(orders, [{ id: 7 }], filter);
    expect(orders.findMany.mock.calls).toEqual([expected, expected]);
    expect(orders.count).not.toHaveBeenCalled();
    orders.findMany.mockResolvedValue([]);
    const refused = guardArbacRemove({ filter: { id: 7 } } as never, [{ filter }], orders);
    await expect(refused).rejects.toThrow(HttpError);
  });

  it.each([{ inTransaction: false }, { locks: false }])("counts only with %j", async (how) => {
    const orders = table(how);
    await guardArbacRemove({ filter: { id: 7 } } as never, [{ filter }], orders);
    expect(orders.count).toHaveBeenCalledTimes(1);
    expect(orders.findMany).not.toHaveBeenCalled();
  });
});
