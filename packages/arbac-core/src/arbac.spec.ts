import { describe, expect, it } from "vite-plus/test";

import { Arbac } from "./arbac";

describe("arbac", () => {
  // Names every object has: found on the prototype, they made evaluate() throw.
  it.each(["constructor", "toString", "__proto__"])(
    "must ignore an unknown role %s",
    async (name) => {
      const arbac = newArbac();
      const res = { action: "read", resource: "com.resource.db.user" };
      const user = getUser("user1");
      expect(await arbac.evaluate(res, { ...user, roles: [name] })).toStrictEqual({
        allowed: false,
      });
      expect(await arbac.evaluate(res, { ...user, roles: [name, ...user.roles] })).toStrictEqual({
        allowed: true,
        scopes: [{}],
      });
    },
  );
  it("must take a resource or a role with such a name like any other", async () => {
    const arbac = new Arbac<object, object>();
    arbac.registerRole({ id: "toString", rules: [{ action: "read", resource: "constructor" }] });
    expect(
      await arbac.evaluate(
        { action: "read", resource: "constructor" },
        { id: "u", roles: ["toString"], attrs: {} },
      ),
    ).toStrictEqual({ allowed: true, scopes: [{}] });
  });
  // `*` matched a line break and `**` did not: a deny with `**` was passed by.
  it("must match a line break with both wildcards", async () => {
    const arbac = new Arbac<object, object>();
    arbac.registerRole({
      id: "r",
      rules: [
        { action: "*", resource: "docs.*" },
        { action: "**", resource: "docs.secret**", effect: "deny" },
      ],
    });
    const user = { id: "u", roles: ["r"], attrs: {} };
    const read = async (resource: string, action = "read") =>
      (await arbac.evaluate({ action, resource }, user)).allowed;
    expect(await read("docs.open\nplan")).toBe(true);
    expect(await read("docs.secret\nplan")).toBe(false);
    expect(await read("docs.secret", "re\nad")).toBe(false);
  });
  // A promise has no `filter`, so taken as a scope it would mean "no restriction".
  it.each([
    ["resolves", async () => ({ entities: ["1"] })],
    ["rejects", () => Promise.reject(new Error("no attributes"))],
  ])("must refuse a scope function whose promise %s", async (_, scope) => {
    const arbac = new Arbac<object, { entities: string[] }>();
    arbac.registerRole({
      id: "r",
      rules: [{ action: "read", resource: "docs", scope: scope as never }],
    });
    await expect(
      arbac.evaluate({ action: "read", resource: "docs" }, { id: "u", roles: ["r"], attrs: {} }),
    ).rejects.toThrow(
      'Scope for resource "docs", action "read" is a promise: a scope function must not be async: load what it needs in getAttrs()',
    );
  });
  it("must deny when no policies assigned", async () => {
    const arbac = newArbac();
    expect(
      await arbac.evaluate(
        {
          action: "create",
          resource: "com.resource.db.user",
        },
        getUser("noRoles"),
      ),
    ).toStrictEqual({
      allowed: false,
    });
  });
  it("must allow static policy", async () => {
    const arbac = newArbac();
    expect(
      await arbac.evaluate(
        {
          action: "create",
          resource: "com.resource.db.user",
        },
        getUser("user1"),
      ),
    ).toStrictEqual({
      allowed: true,
      scopes: [{}],
    });
    expect(
      await arbac.evaluate(
        {
          action: "read",
          resource: "com.resource.db.user",
        },
        getUser("user1"),
      ),
    ).toStrictEqual({
      allowed: true,
      scopes: [{}],
    });
    expect(
      await arbac.evaluate(
        {
          action: "write",
          resource: "com.resource.db.user",
        },
        getUser("user1"),
      ),
    ).toStrictEqual({
      allowed: false,
    });
  });
  it("must allow wild policy", async () => {
    const arbac = newArbac();
    expect(
      await arbac.evaluate(
        {
          action: "write",
          resource: "com.resource.db.any",
        },
        getUser("wildUser"),
      ),
    ).toStrictEqual({
      allowed: true,
      scopes: [{}],
    });
    expect(
      await arbac.evaluate(
        {
          action: "delete",
          resource: "com.resource.db.any",
        },
        getUser("wildUser"),
      ),
    ).toStrictEqual({
      allowed: true,
      scopes: [{}],
    });
    expect(
      await arbac.evaluate(
        {
          action: "delete",
          resource: "com.resource.db.findocs",
        },
        getUser("wildUser"),
      ),
    ).toStrictEqual({
      allowed: false,
    });
  });
  it("must return scope based on user attrs", async () => {
    const arbac = newArbac();
    expect(
      await arbac.evaluate(
        {
          action: "read",
          resource: "com.resource.db.leads",
        },
        getUser("employee"),
      ),
    ).toStrictEqual({
      allowed: true,
      scopes: [{ entities: ["1111", "2222"] }],
    });
  });
  it("must pass userId as the second arg to scope functions", async () => {
    const arbac = new Arbac<{ assignment: string[]; userId: string }, { owner: string }>();
    const seen: Array<{ attrs: { assignment: string[]; userId: string }; userId: string }> = [];
    arbac.registerRole({
      id: "com.role.owner",
      rules: [
        {
          action: "read",
          resource: "com.resource.db.docs",
          scope: (attrs, userId) => {
            seen.push({ attrs, userId });
            return { owner: userId };
          },
        },
      ],
    });
    const result = await arbac.evaluate(
      { action: "read", resource: "com.resource.db.docs" },
      {
        id: "alice",
        roles: ["com.role.owner"],
        attrs: { userId: "alice", assignment: ["a", "b"] },
      },
    );
    expect(result).toStrictEqual({ allowed: true, scopes: [{ owner: "alice" }] });
    expect(seen).toEqual([{ attrs: { userId: "alice", assignment: ["a", "b"] }, userId: "alice" }]);
  });
  it("must respect double asterisk in wildcard", async () => {
    const arbac = newArbac();
    expect(
      await arbac.evaluate(
        {
          action: "whatever-action",
          resource: "com.resource.any.resource.id",
        },
        getUser("superUser"),
      ),
    ).toStrictEqual({
      allowed: true,
      scopes: [{}],
    });
  });

  it("must push universe sentinel for no-scope allow rule (preserves union semantics)", async () => {
    const arbac = new Arbac<
      { tenantId: string; userId: string },
      { filter: { tenantId: string } }
    >();
    arbac.registerRole({
      id: "com.role.super",
      rules: [{ action: "*", resource: "com.resource.**" }],
    });
    arbac.registerRole({
      id: "com.role.viewer",
      rules: [
        {
          action: "read",
          resource: "com.resource.db.tasks",
          scope: (attrs) => ({ filter: { tenantId: attrs.tenantId } }),
        },
      ],
    });
    const result = await arbac.evaluate(
      { action: "read", resource: "com.resource.db.tasks" },
      {
        id: "u1",
        roles: ["com.role.super", "com.role.viewer"],
        attrs: { tenantId: "A", userId: "u1" },
      },
    );
    expect(result).toStrictEqual({
      allowed: true,
      scopes: [{}, { filter: { tenantId: "A" } }],
    });
  });
});

function getUser(id: string) {
  const users: Record<string, string[] | undefined> = {
    noRoles: [],
    user1: ["com.role.static"],
    wildUser: ["com.role.wild"],
    employee: ["com.role.dealer.employee"],
    superUser: ["com.role.super"],
  };
  return {
    id,
    roles: users[id] || [],
    attrs: {
      userId: id,
      assignment: ["1111", "2222"],
    },
  };
}

function newArbac() {
  const arbac = new Arbac<{ assignment: string[]; userId: string }, { entities: string[] }>();
  arbac.registerRole({
    id: "com.role.static",
    rules: [
      {
        action: "create",
        resource: "com.resource.db.user",
      },
      {
        action: "read",
        resource: "com.resource.db.user",
      },
    ],
  });
  arbac.registerRole({
    id: "com.role.wild",
    rules: [
      {
        action: "*",
        resource: "com.resource.db.*",
      },
      {
        action: "delete",
        effect: "deny",
        resource: "com.resource.db.findocs",
      },
    ],
  });
  arbac.registerRole({
    id: "com.role.super",
    rules: [
      {
        action: "*",
        resource: "com.resource.**",
      },
    ],
  });
  arbac.registerRole({
    id: "com.role.dealer.employee",
    rules: [
      {
        action: "read",
        resource: "com.resource.db.leads",
        scope: (userAttrs, _userId) => ({ entities: userAttrs.assignment }),
      },
    ],
  });
  return arbac;
}
