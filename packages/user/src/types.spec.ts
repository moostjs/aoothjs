import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import type { DeepPartial, UserCredentials, UserStoreUpdate } from "./types";

/** An app's user type with exact-numeric fields (atscript `decimal` / `long`). */
interface AppUser extends UserCredentials {
  credit: decimal;
  quota: { used: long; label: string };
}

describe("DeepPartial", () => {
  // WHY: `decimal` / `long` are `string & { __exactNumeric? }` (atscript 0.2.35), so they extend
  // `object` — tested before the primitives, a decimal field became a partial object type.
  it("keeps decimal / long fields whole and recurses into objects", () => {
    type Patch = DeepPartial<AppUser>;
    expectTypeOf<Patch["credit"]>().toEqualTypeOf<decimal | undefined>();
    expectTypeOf<NonNullable<Patch["quota"]>["used"]>().toEqualTypeOf<long | undefined>();
    expectTypeOf<NonNullable<Patch["quota"]>["label"]>().toEqualTypeOf<string | undefined>();
    const patch: Patch = { credit: "12.50", quota: { used: "9007199254740993" } };
    const update: UserStoreUpdate = { set: patch };
    expect(update.set).toEqual({ credit: "12.50", quota: { used: "9007199254740993" } });
  });
});
