import { describe, expect, it, vi } from "vite-plus/test";

import { UserStoreMemory } from "../../store/memory";
import { UserService } from "../../user-service";
import { getAoothUserHandleSpec, UsersStoreAtscriptDb } from "../index";
import { MockTable } from "./mock-table";

const EMAIL = "aooth.user.email";
const PHONE = "aooth.user.phone";
const UNIQUE = "db.index.unique";

/** The surface of an annotated model that the walk reads, without compiling an `.as` file. */
function mockAnnotatedType(fields: Record<string, Record<string, unknown>>): object {
  const props = Object.entries(fields).map(
    ([name, annotations]) => [name, { metadata: new Map(Object.entries(annotations)) }] as const,
  );
  return { type: { kind: "object", props: new Map(props) } };
}

describe("getAoothUserHandleSpec — @aooth.user.* handle resolution", () => {
  it("discovers the email + phone handle fields (each unique-indexed)", () => {
    const spec = getAoothUserHandleSpec(
      mockAnnotatedType({
        username: { [UNIQUE]: ["username_idx"] },
        email: { [EMAIL]: true, [UNIQUE]: ["email_idx"] },
        phone: { [PHONE]: true, [UNIQUE]: ["phone_idx"] },
        displayName: {},
      }),
    );
    expect(spec.emailField).toBe("email");
    expect(spec.phoneField).toBe("phone");
    expect(spec.handleFields).toEqual(["email", "phone"]);
    expect(spec.warnings).toEqual([]);
  });

  it("resolves name-agnostically — the field need not be named 'email'", () => {
    const spec = getAoothUserHandleSpec(
      mockAnnotatedType({ contactEmail: { [EMAIL]: true, [UNIQUE]: [true] } }),
    );
    expect(spec.emailField).toBe("contactEmail");
  });

  it("returns all-undefined for a model with no @aooth.user.* fields (graceful degradation)", () => {
    const spec = getAoothUserHandleSpec(
      mockAnnotatedType({ username: { [UNIQUE]: [true] }, token: {} }),
    );
    expect(spec.emailField).toBeUndefined();
    expect(spec.phoneField).toBeUndefined();
    expect(spec.warnings).toEqual([]);
  });

  it("warn-and-disable: an email handle without @db.index.unique is dropped with a warning", () => {
    const spec = getAoothUserHandleSpec(mockAnnotatedType({ email: { [EMAIL]: true } }));
    expect(spec.emailField).toBeUndefined();
    expect(spec.warnings).toHaveLength(1);
    expect(spec.warnings[0]).toMatch(/@aooth\.user\.email/);
    expect(spec.warnings[0]).toMatch(/no @db\.index\.unique/);
  });

  it("disables only the offending handle (email unique, phone non-unique)", () => {
    const spec = getAoothUserHandleSpec(
      mockAnnotatedType({
        email: { [EMAIL]: true, [UNIQUE]: ["email_idx"] },
        phone: { [PHONE]: true },
      }),
    );
    expect(spec.emailField).toBe("email");
    expect(spec.phoneField).toBeUndefined();
    expect(spec.handleFields).toEqual(["email"]);
    expect(spec.warnings).toHaveLength(1);
    expect(spec.warnings[0]).toMatch(/phone/);
  });

  it("treats an empty @db.index.unique array as no unique index (disabled)", () => {
    const spec = getAoothUserHandleSpec(
      mockAnnotatedType({ email: { [EMAIL]: true, [UNIQUE]: [] } }),
    );
    expect(spec.emailField).toBeUndefined();
    expect(spec.warnings).toHaveLength(1);
  });

  it("throws on more than one @aooth.user.email field (ambiguity)", () => {
    expect(() =>
      getAoothUserHandleSpec(
        mockAnnotatedType({
          email: { [EMAIL]: true, [UNIQUE]: [true] },
          altEmail: { [EMAIL]: true, [UNIQUE]: [true] },
        }),
      ),
    ).toThrow(/multiple @aooth\.user\.email/);
  });

  it("throws on more than one @aooth.user.phone field (ambiguity)", () => {
    expect(() =>
      getAoothUserHandleSpec(
        mockAnnotatedType({
          p1: { [PHONE]: true, [UNIQUE]: [true] },
          p2: { [PHONE]: true, [UNIQUE]: [true] },
        }),
      ),
    ).toThrow(/multiple @aooth\.user\.phone/);
  });

  it("caches the spec per type (same reference returned)", () => {
    const t = mockAnnotatedType({ email: { [EMAIL]: true, [UNIQUE]: [true] } });
    expect(getAoothUserHandleSpec(t)).toBe(getAoothUserHandleSpec(t));
  });

  it("handles a non-object type gracefully", () => {
    const spec = getAoothUserHandleSpec({ type: { kind: "string" } });
    expect(spec.emailField).toBeUndefined();
    expect(spec.phoneField).toBeUndefined();
    expect(spec.warnings).toEqual([]);
  });
});

// WHY: the pages say that the store finds the marked fields. Without that a
// sign-in by email is NOT_FOUND, and recovery answers "sent" but sends nothing.
describe("UsersStoreAtscriptDb finds the @aooth.user.* fields of its table", () => {
  type Row = { mail?: string; tel?: string };
  const FAST = { scryptN: 1024, scryptR: 1, scryptP: 1, keyLength: 32 };
  const both = {
    mail: { [EMAIL]: true, [UNIQUE]: ["mail_idx"] },
    tel: { [PHONE]: true, [UNIQUE]: ["tel_idx"] },
  };
  const tableOf = (fields: Record<string, Record<string, unknown>>) =>
    Object.assign(new MockTable<Row>(), { type: mockAnnotatedType(fields) });
  const seed = async (store: UsersStoreAtscriptDb<Row>) =>
    new UserService<Row>(store, { password: FAST }).createUser("ana", "Password1", {
      mail: "ana@x.test",
      tel: "+3101",
    });

  it("resolves a sign-in by the email and the phone field, whatever their names", async () => {
    const store = new UsersStoreAtscriptDb<Row>({ table: tableOf(both) });
    const { id } = await seed(store);
    expect((await store.findByHandle("ana@x.test"))?.id).toBe(id);
    expect((await store.findByIdentifier("+3101"))?.id).toBe(id);
  });

  it("gives the UserService its email column; `emailField` still wins", () => {
    const store = new UsersStoreAtscriptDb<Row>({ table: tableOf(both) });
    expect(new UserService(store).emailField).toBe("mail");
    expect(new UserService(store).getConfig().emailField).toBe("mail");
    expect(new UserService(store, { emailField: "other" }).emailField).toBe("other");
    expect(new UserService(new UserStoreMemory()).emailField).toBeUndefined();
  });

  it("`handleFields` wins: nothing is looked up on the type", async () => {
    const table = tableOf({ ...both, second: { [EMAIL]: true, [UNIQUE]: [true] } });
    const store = new UsersStoreAtscriptDb<Row>({ table, handleFields: ["tel"] });
    const { id } = await seed(store);
    expect(await store.findByHandle("ana@x.test")).toBeNull();
    expect((await store.findByHandle("+3101"))?.id).toBe(id);
    expect(new UserService(store).emailField).toBeUndefined();
  });

  it("warns about a field without a unique index and does not use it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = new UsersStoreAtscriptDb<Row>({ table: tableOf({ mail: { [EMAIL]: true } }) });
      await seed(store);
      expect(await store.findByHandle("ana@x.test")).toBeNull();
      expect(new UserService(store).emailField).toBeUndefined();
      expect(warn.mock.calls).toEqual([
        [expect.stringMatching(/^\[aooth\] @aooth\.user\.email on field "mail" has no @db\.index/)],
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
