import { UserAuthError, UserStoreMemory } from "@aooth/user";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthDeliveryPayload } from "../workflow/auth-workflow";
import type { AuthWorkflowOpts } from "../workflow/auth-workflow.opts";
import { AgreeSignupForm, OwnSignupForm } from "./fixtures/signup-username.as";
import {
  type FlowResponse,
  FlowWorkflow,
  prepareFlowApp,
  type PreparedFlowApp,
  setPasswordInput,
} from "./flow-utils";

// WHY: `collectUsername: true` lets a new user sign in with a name of their
// own. The name is asked for BEFORE the email is proven, so whatever the form
// answers must say nothing about the accounts behind the typed email; and it is
// used only later, so it can be taken by then — which must not end the signup.

const EMAIL = "new@example.test";
const TAKEN = { username: "This username is taken" };
const NOT_ALLOWED = { username: "This username is not allowed" };
const delivered: Array<{ code?: string }> = [];
const prepared: Array<Record<string, unknown>> = [];
let collectUsername: boolean;

@Inherit()
@Injectable()
@Controller()
class UsernameSignupWorkflow extends FlowWorkflow {
  protected override async deliver(payload: AuthDeliveryPayload): Promise<void> {
    delivered.push(payload as { code?: string });
  }
  protected override resolveSignupPolicy() {
    return { allowSignup: true, collectUsername };
  }
  protected override prepareUser(input: { email?: string }): Record<string, unknown> {
    prepared.push(input);
    return { email: input.email };
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  delivered.length = 0;
  prepared.length = 0;
  collectUsername = true;
});
afterEach(() => {
  vi.useRealTimers();
});

const boot = (workflowOpts: Partial<AuthWorkflowOpts> = {}) =>
  prepareFlowApp({
    workflowClass: UsernameSignupWorkflow,
    workflowOpts,
    userStore: new UserStoreMemory(undefined, { handleFields: ["email"] }),
  });
const formOf = (res: FlowResponse) => res.body.inputRequired?.payload?.id;
const errorsOf = (res: FlowResponse) => res.body.inputRequired?.context?.errors;

/** Submit the signup form of a new run. */
async function submitForm(
  app: PreparedFlowApp,
  formData: Record<string, unknown>,
): Promise<FlowResponse> {
  vi.setSystemTime(Date.now() + 120_000); // past the previous code's resend wait
  const started = await app.start("auth/signup/flow");
  return app.submit(started.body.wfs, { formData });
}

const enterCode = (app: PreparedFlowApp, atCode: FlowResponse) =>
  app.submit(atCode.body.wfs, {
    formData: { code: delivered.at(-1)!.code, rememberDevice: false },
  });

/** Sign up as `username` up to (and including) the emailed code. */
async function proveEmail(
  app: PreparedFlowApp,
  username: string,
  email = EMAIL,
): Promise<FlowResponse> {
  const atCode = await submitForm(app, { email, username });
  expect(formOf(atCode), JSON.stringify(atCode.body).slice(0, 300)).toBe("PincodeForm");
  return enterCode(app, atCode);
}

/** From the set-password pause to a session. */
async function finish(app: PreparedFlowApp, atPassword: FlowResponse): Promise<void> {
  expect(formOf(atPassword), JSON.stringify(atPassword.body).slice(0, 300)).toBe("SetPasswordForm");
  const done = await app.submit(atPassword.body.wfs, setPasswordInput);
  expect(done.body.finished, JSON.stringify(done.body).slice(0, 300)).toBe(true);
}

describe("signup with a username of one's own (collectUsername: true)", () => {
  it("a name that is an account's phone number is refused only after the code", async () => {
    const app = await prepareFlowApp({
      workflowClass: UsernameSignupWorkflow,
      workflowOpts: {},
      userStore: new UserStoreMemory(undefined, { handleFields: ["email", "phone"] }),
    });
    await app.users.createUser("dora", undefined, { phone: "4915112345" });

    const free = await submitForm(app, { email: EMAIL, username: "4915199999" });
    const atCode = await submitForm(app, { email: EMAIL, username: "4915112345" });
    expect([formOf(free), errorsOf(free)]).toEqual([formOf(atCode), errorsOf(atCode)]);

    const again = await enterCode(app, atCode);
    expect(formOf(again)).toBe("InviteChooseUsernameForm");
    expect(errorsOf(again)).toEqual(TAKEN);
    await finish(app, await app.submit(again.body.wfs, { formData: { username: "emma" } }));
    expect((await app.users.findByHandle("4915112345"))?.username).toBe("dora");
  });

  it("creates the account under it; the email stays the proven address and a handle", async () => {
    const app = await boot();
    const started = await app.start("auth/signup/flow");
    expect(formOf(started)).toBe("SignupUsernameForm");

    await finish(app, await proveEmail(app, "  ｃａｒｏｌ ")); // NFKC + trim
    const user = await app.users.findByHandle("carol");
    expect(user?.username).toBe("carol");
    expect(user?.account).toMatchObject({ active: true, verifiedEmail: EMAIL });
    expect((await app.users.findByHandle(EMAIL))?.id).toBe(user?.id);
    expect(prepared).toEqual([{ email: EMAIL, roles: [], emailVerified: true, username: "carol" }]);
  });

  it("works with an app's own signup form that has a `username` field", async () => {
    const app = await boot({ forms: { signup: OwnSignupForm } });
    await app.seedUser("taken", "Password123!");
    const missing = await submitForm(app, { email: EMAIL });
    expect(errorsOf(missing)).toEqual({ username: "This field is required" });
    const refused = await submitForm(app, { email: EMAIL, username: "taken" });
    expect(formOf(refused)).toBe("OwnSignupForm");
    expect(errorsOf(refused)).toEqual(TAKEN);
    const atCode = await app.submit(refused.body.wfs, {
      formData: { email: EMAIL, username: "carol" },
    });
    await finish(app, await enterCode(app, atCode));
    expect((await app.users.findByHandle(EMAIL))?.username).toBe("carol");
  });

  it("leaves an optional field of the app's own form alone", async () => {
    collectUsername = false;
    const app = await boot({ forms: { signup: AgreeSignupForm } });
    const res = await submitForm(app, { email: EMAIL });
    expect(errorsOf(res)).toBeUndefined();
    expect(formOf(res)).toBe("PincodeForm");
  });

  it("requires one and refuses a name that is taken or not allowed, on the field", async () => {
    const app = await boot();
    await app.seedUser("taken", "Password123!");
    for (const [username, errors] of [
      [undefined, { username: "Must not be empty" }],
      ["   ", { username: "Must not be empty" }],
      ["two words", NOT_ALLOWED],
      ["boss@other.test", NOT_ALLOWED],
      ["+4915112345", NOT_ALLOWED],
      ["+49(151)12-345", NOT_ALLOWED],
      ["taken", TAKEN],
    ] as const) {
      const res = await submitForm(app, { email: EMAIL, ...(username && { username }) });
      expect(formOf(res), String(username)).toBe("SignupUsernameForm");
      expect(errorsOf(res), String(username)).toEqual(errors);
    }
    expect(delivered).toEqual([]);
  });

  it("the typed email as the username reveals nothing about its account before the code", async () => {
    const app = await boot();
    await app.seedUser("ann", "Password123!", { email: "ann@example.test" });
    const known = await submitForm(app, {
      email: "ann@example.test",
      username: "Ann@example.test",
    });
    const unknown = await submitForm(app, { email: EMAIL, username: EMAIL });
    for (const res of [known, unknown]) {
      expect(formOf(res)).toBe("PincodeForm");
      expect(errorsOf(res)).toBeUndefined();
    }
    // Proven: the unknown one is an ordinary `username := email` account.
    await finish(app, await enterCode(app, unknown));
    expect((await app.users.findByHandle(EMAIL))?.username).toBe(EMAIL);
    expect(prepared).toEqual([{ email: EMAIL, roles: [], emailVerified: true }]);
  });

  it("a registered email still ends at sign-in, only after the code", async () => {
    const app = await boot();
    const id = await app.seedUser("ann", "Password123!", { email: EMAIL });
    const res = await proveEmail(app, "carol");
    expect(res.body.finished).toBe(true);
    expect(res.body.next.action.reason).toBe("already-registered");
    expect((await app.users.getUser(id)).username).toBe("ann");
    expect(await app.users.findByHandle("carol")).toBeNull();
  });
});

describe("a username taken between the form and the account", () => {
  it("asks for another one only, then continues", async () => {
    const app = await boot();
    const atCode = await submitForm(app, { email: EMAIL, username: "carol" });
    await app.seedUser("carol", "Password123!");
    const pick = await enterCode(app, atCode);
    expect(formOf(pick), JSON.stringify(pick.body).slice(0, 300)).toBe("InviteChooseUsernameForm");
    expect(errorsOf(pick)).toEqual(TAKEN);

    const refused = await app.submit(pick.body.wfs, { formData: { username: "two words" } });
    expect(errorsOf(refused)).toEqual(NOT_ALLOWED);
    const again = await app.submit(refused.body.wfs, { formData: { username: "carol" } });
    expect(errorsOf(again)).toEqual(TAKEN);
    await finish(app, await app.submit(again.body.wfs, { formData: { username: "carol2" } }));
    expect((await app.users.findByHandle(EMAIL))?.username).toBe("carol2");
  });

  it("asks again when the write itself loses the race", async () => {
    const app = await boot();
    const atCode = await submitForm(app, { email: EMAIL, username: "carol" });
    // Taken after the step's own check, right before its insert.
    const createUser = app.users.createUser.bind(app.users);
    vi.spyOn(app.users, "createUser").mockImplementationOnce(async (...args) => {
      await createUser("carol", "Password123!");
      return createUser(...args);
    });
    const pick = await enterCode(app, atCode);
    expect(formOf(pick)).toBe("InviteChooseUsernameForm");
    expect(errorsOf(pick)).toEqual(TAKEN);
    await finish(app, await app.submit(pick.body.wfs, { formData: { username: EMAIL } }));
    expect((await app.users.findByHandle(EMAIL))?.username).toBe(EMAIL);
  });

  for (const when of ["at the write", "while asking for another name"] as const) {
    it(`an email registered meanwhile (${when}) ends at sign-in`, async () => {
      const app = await boot();
      const atCode = await submitForm(app, { email: EMAIL, username: "carol" });
      const createUser = app.users.createUser.bind(app.users);
      let res: FlowResponse;
      if (when === "at the write") {
        vi.spyOn(app.users, "createUser").mockImplementationOnce(async (...args) => {
          await createUser("dave", "Password123!", { email: EMAIL });
          return createUser(...args);
        });
        res = await enterCode(app, atCode);
      } else {
        await createUser("carol", "Password123!");
        const pick = await enterCode(app, atCode);
        await createUser("dave", "Password123!", { email: EMAIL });
        res = await app.submit(pick.body.wfs, { formData: { username: "carol2" } });
      }
      expect(formOf(res)).toBeUndefined();
      expect(res.body.next.action.reason).toBe("already-registered");
    });
  }
});

describe("a conflict on another column than the username", () => {
  it("ends as without a username of one's own, not by asking for another name", async () => {
    // WHY: no other name solves it, so asking would never end. Here the store
    // compares exactly and the app stores the email lower-cased.
    @Inherit()
    @Injectable()
    @Controller()
    class LowerCased extends UsernameSignupWorkflow {
      protected override prepareUser(input: { email?: string }) {
        return { email: input.email?.toLowerCase() };
      }
    }
    const app = await prepareFlowApp({
      workflowClass: LowerCased,
      workflowOpts: {},
      userStore: new UserStoreMemory(undefined, { handleFields: ["email"] }),
    });
    await app.seedUser("ann", "Password123!", { email: "ann@example.test" });
    const typed = "Ann@Example.test";
    if (await app.users.findByHandle(typed)) throw new Error("the store must compare exactly");
    const res = await proveEmail(app, "carol", typed);
    expect(formOf(res), JSON.stringify(res.body).slice(0, 300)).toBeUndefined();
    expect(res.body.next.action.reason).toBe("already-registered");
  });
});

describe("the email column of an account with a username of its own", () => {
  // WHY: an app that forgets the email in `prepareUser` would lose the address:
  // no sign-in with it, and a second signup makes a second account.
  const bootWith = async (extras: Record<string, unknown> | undefined) => {
    @Inherit()
    @Injectable()
    @Controller()
    class Prepared extends UsernameSignupWorkflow {
      protected override prepareUser() {
        return extras as Record<string, unknown>;
      }
    }
    const app = await prepareFlowApp({
      workflowClass: Prepared,
      workflowOpts: {},
      userConfig: { emailField: "email" },
      userStore: new UserStoreMemory(undefined, { handleFields: ["email"] }),
    });
    await finish(app, await proveEmail(app, "carol"));
    return (await app.users.findByHandle("carol")) as unknown as { email?: unknown };
  };

  it("is filled by the workflow when `prepareUser` leaves it out", async () => {
    expect((await bootWith(undefined)).email).toBe(EMAIL);
    expect((await bootWith({ email: undefined })).email).toBe(EMAIL);
  });

  it("keeps what `prepareUser` returned, `null` included", async () => {
    expect((await bootWith({ email: "own@example.test" })).email).toBe("own@example.test");
    expect((await bootWith({ email: null })).email).toBeNull();
  });
});

describe("a store that reserves names of its own", () => {
  for (const names of [true, false]) {
    it(`refusing one ${names ? "as the username: another is asked for" : "without a field: ends at sign-in"}`, async () => {
      const app = await boot();
      const createUser = app.users.createUser.bind(app.users);
      vi.spyOn(app.users, "createUser").mockImplementation(async (...args) => {
        if (args[0] === "lobby") {
          const details = names ? { field: "username" } : undefined;
          throw new UserAuthError("ALREADY_EXISTS", "Reserved", details);
        }
        return createUser(...args);
      });
      const res = await proveEmail(app, "lobby");
      if (!names) {
        expect(res.body.next.action.reason).toBe("already-registered");
        return;
      }
      expect(formOf(res)).toBe("InviteChooseUsernameForm");
      expect(errorsOf(res)).toEqual(TAKEN);
      await finish(app, await app.submit(res.body.wfs, { formData: { username: "carol" } }));
      expect((await app.users.findByHandle(EMAIL))?.username).toBe("carol");
    });
  }
});

describe("a signup abandoned before its password", () => {
  it("whose write conflicts on another column ends at sign-in", async () => {
    const app = await boot();
    await proveEmail(app, "carol");
    const atCode = await submitForm(app, { email: EMAIL, username: "carla" });
    vi.spyOn(app.users, "update").mockRejectedValueOnce(new UserAuthError("ALREADY_EXISTS"));
    const res = await enterCode(app, atCode);
    expect(res.body.next.action.reason).toBe("already-registered");
  });

  for (const next of ["carol", "carla", EMAIL]) {
    it(`first as "carol", is continued as "${next}": same account`, async () => {
      const app = await boot();
      expect(formOf(await proveEmail(app, "carol"))).toBe("SetPasswordForm");
      const first = await app.users.findByHandle(EMAIL);
      await finish(app, await proveEmail(app, next));
      const user = await app.users.getUser(first!.id);
      expect(user.username).toBe(next);
      expect(user.account).toMatchObject({ active: true, verifiedEmail: EMAIL });
    });
  }

  it("holds its name, which another signup learns only after its own code", async () => {
    // WHY: refusing the name on the form for every email but its own would tell
    // which email the unfinished signup belongs to.
    const app = await boot();
    await proveEmail(app, "carol");
    const other = await proveEmail(app, "carol", "other@example.test");
    expect(formOf(other)).toBe("InviteChooseUsernameForm");
    expect(errorsOf(other)).toEqual(TAKEN);
  });

  it("asks for another name when the write loses it to someone else", async () => {
    const app = await boot();
    await proveEmail(app, "carol");
    const atCode = await submitForm(app, { email: EMAIL, username: "carla" });
    // Taken after the step's own check, right before its update, as a database
    // with a unique username reports it (the memory store does not check here).
    vi.spyOn(app.users, "update").mockImplementationOnce(async () => {
      await app.users.createUser("carla", "Password123!");
      throw new UserAuthError("ALREADY_EXISTS");
    });
    const pick = await enterCode(app, atCode);
    expect(formOf(pick)).toBe("InviteChooseUsernameForm");
    expect(errorsOf(pick)).toEqual(TAKEN);
    await finish(app, await app.submit(pick.body.wfs, { formData: { username: "carly" } }));
    expect((await app.users.findByHandle(EMAIL))?.username).toBe("carly");
  });
});

describe("without collectUsername (the default)", () => {
  it("a sent username is ignored: the email is the username", async () => {
    collectUsername = false;
    const app = await boot();
    await app.seedUser("taken", "Password123!");
    const started = await app.start("auth/signup/flow");
    expect(formOf(started)).toBe("SignupForm");
    await finish(app, await proveEmail(app, "taken"));
    expect((await app.users.findByHandle(EMAIL))?.username).toBe(EMAIL);
    expect(prepared).toEqual([{ email: EMAIL, roles: [], emailVerified: true }]);
  });
});
