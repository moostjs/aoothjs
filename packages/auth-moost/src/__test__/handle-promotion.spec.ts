import { UserService, UserStoreMemory } from "@aooth/user";
import { describe, expect, it, vi } from "vite-plus/test";

import { AuthWorkflow } from "../workflow/auth-workflow";

// WHY: with `around: (run) => …withTransaction(run)` a flow request is one
// transaction. On PostgreSQL a refused write ends it, also when the code
// catches the error: the whole request then fails.

const promote = (users: UserService, subject: string, value: string): Promise<void> =>
  (
    AuthWorkflow.prototype as unknown as {
      applyHandlePromotion(id: string, field: string, value: string): Promise<void>;
    }
  ).applyHandlePromotion.call({ users }, subject, "email", value);

describe("a confirmed address becomes a login name", () => {
  it("not when another account has it, and without a refused write", async () => {
    const users = new UserService(new UserStoreMemory(undefined, { handleFields: ["email"] }));
    const ann = await users.createUser("ann", "Password123!");
    const bob = await users.createUser("bob", "Password123!");
    await promote(users, ann.id, "shared@x.example");
    expect((await users.findByHandle("shared@x.example"))?.id).toBe(ann.id);

    const update = vi.spyOn(users, "update");
    await promote(users, bob.id, "shared@x.example");
    expect(update).not.toHaveBeenCalled();
    expect((await users.findByHandle("shared@x.example"))?.id).toBe(ann.id);
    // Its own address again is no conflict.
    await promote(users, ann.id, "shared@x.example");
    expect(update).toHaveBeenCalledTimes(1);
  });
});
