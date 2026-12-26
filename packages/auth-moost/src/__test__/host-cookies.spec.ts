import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";

import { Get, Post, Upgrade } from "@moostjs/event-http";
import { McpTool } from "@moostjs/event-mcp";
import { key } from "@wooksjs/event-core";
import { useResponse } from "@wooksjs/event-http";
import { Controller, Inherit, Injectable } from "moost";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { AuthOptions } from "../auth.config";
import { useAuth } from "../auth.composables";
import { Public, UserId } from "../auth.decorator";
import { AuthController } from "../auth.controller";
import { AuthGuarded, authGuardInterceptor } from "../auth.guard";
import { WfTrigger } from "../wf-trigger/decorator";
import type { AuthWfCtx } from "../workflow/auth-workflow.ctx";
import { type PrepareControllerOpts, prepareControllerApp } from "./controller-utils";
import { googleProfile, prepareFederatedApp } from "./federated-utils";
import { CLICK, FlowWorkflow, prepareFlowApp } from "./flow-utils";
import { startTools } from "./mcp-utils";
import type { HarnessResponse } from "./test-harness";

// WHY: a page on demo.example.com can set `aooth_session=<its own token>` for
// all of example.com. The visitor of shop.example.com then works in a
// stranger's account. A browser keeps a `__Host-` cookie only from its own host.

interface JarCookie {
  name: string;
  value: string;
  /** Without one, the cookie belongs to shop.example.com alone. */
  domain?: string;
  path: string;
  maxAge?: number;
}

/** The cookies of a browser at https://shop.example.com, with the rules for `__Host-`. */
class Browser {
  cookies: JarCookie[] = [];

  private put(cookie: JarCookie) {
    const same = (c: JarCookie) =>
      c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path;
    this.cookies = this.cookies.filter((c) => !same(c));
    if (cookie.maxAge !== 0) this.cookies.push(cookie);
  }
  /** What another page below example.com can do. */
  plant(name: string, value: string, path = "/") {
    if (!name.startsWith("__Host-")) this.put({ name, value, domain: "example.com", path });
  }
  /** Takes the `Set-Cookie` headers of an answer. */
  take(headers: string[]) {
    for (const header of headers) {
      const [pair, ...rest] = header.split("; ");
      const name = pair.slice(0, pair.indexOf("="));
      const attrs = Object.fromEntries(rest.map((a) => a.split("="))) as Record<string, string>;
      if (name.startsWith("__Host-")) {
        const kept = "Secure" in attrs && attrs.Path === "/" && !("Domain" in attrs);
        expect(kept, `a browser refuses: ${header}`).toBe(true);
      }
      this.put({
        name,
        value: pair.slice(name.length + 1),
        domain: attrs.Domain?.replace(/^\./, ""),
        path: attrs.Path,
        maxAge: "Max-Age" in attrs ? Number(attrs["Max-Age"]) : undefined,
      });
    }
  }
  /** The `Cookie` header for `path`: longer paths first, then the older cookie. */
  header(path: string) {
    return this.cookies
      .filter((c) => c.path === "/" || path === c.path || path.startsWith(`${c.path}/`))
      .toSorted((a, b) => b.path.length - a.path.length)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }
  get names() {
    return this.cookies.map((c) => c.name).toSorted();
  }
  valueOf(name: string) {
    return this.cookies.find((c) => c.name === name)?.value;
  }
}

/** The app's own pages. */
@Controller()
class Pages {
  @Get("me")
  me(@UserId() userId: string) {
    return userId;
  }
  @Get("open")
  @Public()
  open() {
    return useAuth().getAuthContext()?.userId ?? "nobody";
  }
  /** Holds the user of a socket: an upgrade has no response to write to. */
  @Upgrade("chat")
  chat(@UserId() userId: string) {
    upgraded.push(userId);
  }
  @Get("office")
  @AuthGuarded({ cookie: { name: "office_session" } })
  office(@UserId() userId: string) {
    return userId;
  }
  /** Signs in through the public API of the composable. */
  @Get("sign-in-again")
  signInAgain(@UserId() userId: string) {
    const issue = { accessToken: "again", accessExpiresAt: Date.now() + 60_000 };
    useAuth().writeCookies(issue);
    return userId;
  }
}

const upgraded: string[] = [];

const HOUR = 3_600_000;
const soon = () => new Date(Date.now() + HOUR);
const NEW = ["__Host-aooth_refresh", "__Host-aooth_session"];

async function boot(opts: PrepareControllerOpts = {}) {
  const app = await prepareControllerApp({ extraControllers: [Pages], ...opts });
  const ana = (await app.users.createUser("ana", "Password123!")).id;
  const eve = (await app.users.createUser("eve", "Password123!")).id;
  await app.users.activateAccount(ana);
  await app.users.activateAccount(eve);
  const browser = new Browser();
  const send = async (
    path: string,
    headers: Record<string, string> = {},
  ): Promise<HarnessResponse> => {
    const method = /refresh|logout/.test(path) ? "POST" : "GET";
    const res = await app.request(path, {
      method,
      headers: { cookie: browser.header(path), ...headers },
    });
    return res;
  };
  const open = async (path: string, headers?: Record<string, string>) => {
    const res = await send(path, headers);
    browser.take(res.setCookies);
    return res;
  };
  /** The cookies `userId` got before the option was on. */
  const signedInBefore = async (userId: string, old: Partial<JarCookie> = {}) => {
    const issue = await app.auth.issue(userId);
    browser.cookies.push({ name: "aooth_session", value: issue.accessToken, path: "/", ...old });
    if (issue.refreshToken) {
      const path = "/auth/refresh";
      browser.cookies.push({ name: "aooth_refresh", value: issue.refreshToken, ...old, path });
    }
    return issue;
  };
  return { ...app, ana, eve, browser, send, open, signedInBefore };
}

afterEach(() => vi.useRealTimers());

/** From here on it is `ms` later, for the app too. */
const later = (ms: number) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
};

describe("hostCookies: what the app is told at the start", () => {
  const domain = "example.com";
  it.each<[string, AuthOptions, RegExp]>([
    ["secure: false", { hostCookies: true, cookie: { secure: false } }, /secure/],
    [
      "secure: false on the refresh cookie",
      { hostCookies: { acceptOldUntil: "2030-01-01" }, refreshCookie: { secure: false } },
      /refreshCookie\.secure/,
    ],
    ["a domain", { hostCookies: true, cookie: { domain } }, /cookie\.domain/],
    [
      "a domain on the refresh cookie",
      { hostCookies: true, refreshCookie: { domain } },
      /refreshCookie\.domain/,
    ],
    ["no date", { hostCookies: {} as never }, /acceptOldUntil/],
    ["null as the date", { hostCookies: { acceptOldUntil: null as never } }, /acceptOldUntil/],
    ["another text", { hostCookies: { acceptOldUntil: "next week" } }, /acceptOldUntil/],
    ["an invalid date", { hostCookies: { acceptOldUntil: new Date(NaN) } }, /acceptOldUntil/],
  ])("refuses %s", (_what, opts, message) => {
    expect(() => authGuardInterceptor(opts)).toThrow(message);
  });

  it("takes a domain with a date: it is the one of the old cookies", () => {
    const cookie = { domain };
    authGuardInterceptor({ hostCookies: { acceptOldUntil: soon() }, cookie });
  });
});

describe("hostCookies: off", () => {
  it.each([undefined, false])("%s: the headers are the ones without the option", async (off) => {
    const app = await boot({
      hostCookies: off,
      cookie: { domain: "example.com", persistent: true },
    });
    later(0);
    const issue = await app.signedInBefore(app.ana);
    expect((await app.send("/me")).setCookies).toEqual([]);
    const refreshed = await app.send("/auth/refresh");
    const value = (n: number) => refreshed.setCookies[n].split(";")[0].split("=")[1];
    expect(refreshed.setCookies).toEqual([
      `aooth_session=${value(0)}; HttpOnly; Secure; SameSite=Lax; Path=/; Domain=example.com; Max-Age=60`,
      `aooth_refresh=${value(1)}; HttpOnly; Secure; SameSite=Lax; Path=/auth/refresh; Domain=example.com`,
    ]);
    const { setCookies } = await app.request("/auth/logout", {
      method: "POST",
      headers: { cookie: `aooth_session=${issue.accessToken}` },
    });
    expect(setCookies).toEqual([
      "aooth_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Domain=example.com; Max-Age=0",
      "aooth_refresh=; HttpOnly; Secure; SameSite=Lax; Path=/auth/refresh; Domain=example.com; Max-Age=0",
    ]);
  });
});

describe("hostCookies: true", () => {
  it("writes, reads and deletes the names with the prefix", async () => {
    const app = await boot({ hostCookies: true, refreshCookie: { path: "/auth/refresh" } });
    const { accessToken, refreshToken } = await app.auth.issue(app.ana);
    app.browser.take([
      `__Host-aooth_session=${accessToken}; Path=/; Secure`,
      `__Host-aooth_refresh=${refreshToken}; Path=/; Secure`,
    ]);
    expect((await app.open("/me")).body).toBe(app.ana);
    const refreshed = await app.open("/auth/refresh");
    expect(refreshed.setCookies.map((c) => c.replace(/=[^;]+/, ""))).toEqual([
      "__Host-aooth_session; HttpOnly; Secure; SameSite=Lax; Path=/",
      "__Host-aooth_refresh; HttpOnly; Secure; SameSite=Lax; Path=/",
    ]);
    expect((await app.open("/me")).body).toBe(app.ana);
    expect((await app.open("/auth/logout")).setCookies).toHaveLength(2);
    expect(app.browser.names).toEqual([]);
  });

  it("does not read a planted cookie", async () => {
    const app = await boot({ hostCookies: true });
    const { accessToken, refreshToken } = await app.auth.issue(app.eve);
    app.browser.plant("aooth_session", accessToken);
    app.browser.plant("aooth_refresh", refreshToken!);
    expect((await app.open("/me")).status).toBe(401);
    expect((await app.open("/open")).body).toBe("nobody");
    expect((await app.open("/auth/refresh")).status).toBe(401);
  });

  it("does not double a prefix, and never takes such a cookie for an old one", async () => {
    for (const hostCookies of [true, { acceptOldUntil: soon() }]) {
      const app = await boot({ hostCookies, cookie: { name: "__Host-shop" } });
      const { accessToken } = await app.auth.issue(app.ana);
      app.browser.take([`__Host-shop=${accessToken}; Path=/; Secure`]);
      const res = await app.open("/me");
      expect([res.body, res.setCookies]).toEqual([app.ana, []]);
      await app.open("/auth/logout");
      expect(app.browser.names).toEqual([]);
    }
  });

  it("keeps the other settings", async () => {
    const app = await boot({
      hostCookies: true,
      cookie: { sameSite: "strict", httpOnly: false, persistent: true },
    });
    const { refreshToken } = await app.auth.issue(app.ana);
    app.browser.take([`__Host-aooth_refresh=${refreshToken}; Path=/; Secure`]);
    const { setCookies } = await app.open("/auth/refresh");
    expect(setCookies[0]).toMatch(/[^;]; Secure; SameSite=Strict; Path=\/; Max-Age=(59|60)$/);
  });

  it("does nothing in an app without cookies", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() }, enableCookie: false });
    await app.signedInBefore(app.ana);
    const res = await app.open("/open");
    expect([res.body, res.setCookies]).toEqual(["nobody", []]);
  });
});

describe("hostCookies: the way over from the old names", () => {
  const domain = "example.com";

  it.each<[string, PrepareControllerOpts]>([
    ["host-only cookies", {}],
    ["cookies of a domain", { cookie: { domain } }],
    ["cookies that stay", { cookie: { persistent: true, domain } }],
    ["an app without refresh tokens", { authOptions: { refresh: undefined } }],
    [
      "a refresh token that stays the same",
      { authOptions: { refresh: { ttl: 600_000, rotation: "none" } } },
    ],
  ])("%s: nobody signs in again", async (_what, opts) => {
    const app = await boot({ ...opts, hostCookies: { acceptOldUntil: soon() } });
    const { accessToken, refreshToken } = await app.signedInBefore(app.ana, {
      domain: opts.cookie?.domain,
    });

    const first = await app.open("/me");
    expect(first.body).toBe(app.ana);
    expect(app.browser.valueOf("__Host-aooth_session")).toBe(accessToken);
    expect(app.browser.valueOf("aooth_session")).toBeUndefined();
    const maxAge = app.browser.cookies.find((c) => c.name === "__Host-aooth_session")!.maxAge;
    if (opts.cookie?.persistent) expect(maxAge).toBeGreaterThan(55);
    else expect(maxAge).toBeUndefined();
    // Once is enough.
    const second = await app.open("/me");
    expect([second.body, second.setCookies]).toEqual([app.ana, []]);

    if (refreshToken) {
      expect((await app.open("/auth/refresh")).status).toBe(201);
      expect(app.browser.names).toEqual(NEW);
      expect((await app.open("/me")).body).toBe(app.ana);
      expect((await app.open("/auth/refresh")).status).toBe(201);
    }
    await app.open("/auth/logout");
    expect(app.browser.names).toEqual([]);
  });

  it("a visitor who comes back with a refresh token alone is signed in", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() } });
    await app.signedInBefore(app.ana);
    later(120_000); // the access token has expired
    expect((await app.open("/me")).status).toBe(401);
    expect((await app.open("/auth/refresh")).status).toBe(201);
    expect(app.browser.names).toEqual(NEW);
    expect((await app.open("/me")).body).toBe(app.ana);
  });

  it("deletes an old refresh cookie at the path the app had", async () => {
    const app = await boot({
      controllerPrefix: "api/auth",
      hostCookies: { acceptOldUntil: soon() },
    });
    const issue = await app.auth.issue(app.ana);
    app.browser.cookies = [
      { name: "aooth_refresh", value: issue.refreshToken!, path: "/api/auth/refresh" },
    ];
    expect((await app.open("/api/auth/refresh")).status).toBe(201);
    expect(app.browser.names).toEqual(NEW);
  });

  it("requests at the same time sign nobody out", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() } });
    await app.signedInBefore(app.ana);
    const answers = await Promise.all(
      ["/me", "/auth/refresh", "/me", "/auth/refresh", "/me"].map((path) => app.send(path)),
    );
    expect(answers.map(({ status }) => status)).toEqual([200, 201, 200, 201, 200]);
    for (const { setCookies } of answers) app.browser.take(setCookies);
    expect(app.browser.names).toEqual(NEW);
    expect((await app.open("/auth/refresh")).status).toBe(201);
    expect((await app.open("/me")).body).toBe(app.ana);
  });

  it("a late request with a used old refresh cookie leaves the new cookies", async () => {
    const app = await boot({
      hostCookies: { acceptOldUntil: soon() },
      authOptions: { refresh: { ttl: 600_000, rotation: "none" } },
    });
    await app.signedInBefore(app.ana);
    await app.open("/me");
    app.browser.plant("aooth_refresh", "junk", "/auth/refresh");
    app.browser.cookies = app.browser.cookies.filter((c) => c.value === "junk" || c.path === "/");
    const res = await app.open("/auth/refresh");
    expect(res.status).toBe(401);
    expect(app.browser.names).toContain("__Host-aooth_session");
    expect((await app.open("/me")).body).toBe(app.ana);
  });

  it("a refused new refresh cookie deletes them all", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() } });
    await app.signedInBefore(app.ana);
    app.browser.take(["__Host-aooth_refresh=junk; Path=/; Secure"]);
    expect((await app.open("/auth/refresh")).status).toBe(401);
    expect(app.browser.names).toEqual([]);
  });

  it("moves no token that is not valid, and none of a header", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() } });
    app.browser.cookies = [{ name: "aooth_session", value: "junk", path: "/" }];
    expect((await app.open("/open")).setCookies).toEqual([]);
    expect((await app.open("/me")).setCookies).toEqual([]);
    const { accessToken } = await app.auth.issue(app.ana);
    const res = await app.open("/me", { authorization: `Bearer ${accessToken}` });
    expect([res.body, res.setCookies]).toEqual([app.ana, []]);
  });

  it("a public page reads the old cookie and leaves it: its answer may be kept for all", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() } });
    await app.signedInBefore(app.ana);
    const page = await app.open("/open");
    expect([page.body, page.setCookies]).toEqual([app.ana, []]);
    expect((await app.open("/me")).body).toBe(app.ana);
    expect(app.browser.names).toContain("__Host-aooth_session");
  });

  it("a WebSocket opens with an old cookie", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() } });
    const { accessToken } = await app.auth.issue(app.ana);
    const http = app.http.getHttpApp();
    const keys = { reqKey: key("req"), socketKey: key("socket"), headKey: key("head") };
    http.ws({ ...keys, handleUpgrade() {} } as never);
    const server = createServer(http.getServerCb());
    server.on("upgrade", http.getUpgradeCb());
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    upgraded.length = 0;
    const { port } = server.address() as AddressInfo;
    const headers = {
      connection: "Upgrade",
      upgrade: "websocket",
      cookie: `aooth_session=${accessToken}`,
    };
    // No engine answers the upgrade here: the handler was reached, or it was not.
    const socket = get({ host: "127.0.0.1", port, path: "/chat", headers }).on("error", () => {});
    await vi.waitFor(() => expect(upgraded).toHaveLength(1));
    socket.destroy();
    server.close();
    expect(upgraded).toEqual([app.ana]);
  });

  it("a handler that signs in has the last word", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() } });
    await app.signedInBefore(app.ana);
    await app.open("/sign-in-again");
    expect(app.browser.valueOf("__Host-aooth_session")).toBe("again");
    expect(app.browser.valueOf("aooth_session")).toBeUndefined();
  });

  it("a guard with a cookie of its own", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() } });
    const { accessToken } = await app.auth.issue(app.ana);
    app.browser.cookies = [{ name: "office_session", value: accessToken, path: "/" }];
    expect((await app.open("/me")).status).toBe(401);
    expect((await app.open("/office")).body).toBe(app.ana);
    expect(app.browser.names).toEqual(["__Host-office_session"]);
    expect((await app.open("/office")).body).toBe(app.ana);
  });
});

describe("hostCookies: a planted cookie", () => {
  it("does nothing beside the new ones, before the date and after it", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon() } });
    const { accessToken, refreshToken } = await app.auth.issue(app.ana);
    app.browser.take([
      `__Host-aooth_session=${accessToken}; Path=/; Secure`,
      `__Host-aooth_refresh=${refreshToken}; Path=/; Secure`,
    ]);
    const strange = await app.auth.issue(app.eve);
    app.browser.plant("aooth_session", strange.accessToken);
    app.browser.plant("aooth_refresh", strange.refreshToken!, "/auth/refresh");
    expect((await app.open("/me")).body).toBe(app.ana);
    expect((await app.open("/auth/refresh")).body).toMatchObject({ userId: app.ana });

    // The access cookie is gone or dead: the refresh cookie still says who has moved.
    app.browser.cookies = app.browser.cookies.filter((c) => c.name !== "__Host-aooth_session");
    expect((await app.open("/me")).status).toBe(401);
    expect((await app.open("/open")).body).toBe("nobody");

    app.browser.take(["__Host-aooth_session=junk; Path=/; Secure"]);
    expect((await app.open("/me")).status).toBe(401);
    expect((await app.open("/auth/refresh")).body).toMatchObject({ userId: app.ana });

    later(2 * HOUR);
    const fresh = await app.auth.issue(app.ana);
    app.browser.take([`__Host-aooth_session=${fresh.accessToken}; Path=/; Secure`]);
    app.browser.plant("aooth_session", (await app.auth.issue(app.eve)).accessToken);
    expect((await app.open("/me")).body).toBe(app.ana);
  });

  it("does nothing in place of the new ones once the date has passed", async () => {
    const app = await boot({ hostCookies: { acceptOldUntil: soon().toISOString() } });
    later(2 * HOUR);
    const { accessToken, refreshToken } = await app.auth.issue(app.eve);
    app.browser.plant("aooth_session", accessToken);
    app.browser.plant("aooth_refresh", refreshToken!, "/auth/refresh");
    expect((await app.open("/me")).status).toBe(401);
    expect((await app.open("/open")).body).toBe("nobody");
    expect((await app.open("/auth/refresh")).status).toBe(401);
    expect(app.browser.names).toEqual(["aooth_refresh", "aooth_session"]);
  });

  it("after the date, sign-in and sign-out still delete the old ones", async () => {
    const app = await boot({
      hostCookies: { acceptOldUntil: soon() },
      cookie: { domain: "example.com" },
    });
    later(2 * HOUR);
    const { refreshToken } = await app.auth.issue(app.ana);
    const old = () => {
      app.browser.plant("aooth_session", "old");
      app.browser.plant("aooth_refresh", "old", "/auth/refresh");
    };
    old();
    app.browser.take([`__Host-aooth_refresh=${refreshToken}; Path=/; Secure`]);
    await app.open("/auth/refresh");
    expect(app.browser.names).toEqual(NEW);
    old();
    await app.open("/auth/logout");
    expect(app.browser.names).toEqual([]);
  });
});

@Controller()
class Tools {
  @McpTool("who")
  @AuthGuarded()
  who(@UserId() userId: string) {
    return userId;
  }
}

describe("hostCookies: a tool call", () => {
  it("reads the new cookie, and the old one until the date", async () => {
    const app = await startTools([Tools], { hostCookies: { acceptOldUntil: soon() } });
    const token = await app.tokenOf("ana");
    expect((await app.callOnce("who", { cookie: `__Host-aooth_session=${token}` })).text).toBe(
      "ana",
    );
    const old = await app.callOnce("who", { cookie: `aooth_session=${token}` });
    expect(old.text).toBe("ana");
    expect(old.response.headers.getSetCookie().map((c) => c.split(";")[0])).toEqual([
      `__Host-aooth_session=${token}`,
      "aooth_session=",
    ]);
    later(2 * HOUR);
    const cookie = `aooth_session=${await app.tokenOf("ana")}`;
    const res = await app.http.request("/mcp", { method: "POST", headers: { cookie } });
    expect(res!.status).toBe(401);
  });
});

/** A sign-in without a second factor; links count only in the browser that asked. */
@Inherit()
@Injectable()
@Controller()
class SignInWorkflow extends FlowWorkflow {
  protected override resolveMfaPolicy() {
    return { mode: "disabled", availableTransports: [] } as never;
  }
  protected override resolveAlternateCredentials(ctx: AuthWfCtx) {
    const alternate = super.resolveAlternateCredentials(ctx) as object;
    return { ...alternate, magicLink: true, magicLinkSameBrowser: true } as never;
  }
}

const EMAIL = "ana@example.test";
const PASSWORD = "Password123!";
const flowOpts = { enableCookie: true, exposeTokensInBody: false, workflowClass: SignInWorkflow };
const nameOf = (setCookie: string) => setCookie.slice(0, setCookie.indexOf("="));
const pairOf = (setCookie: string) => setCookie.split(";")[0];

/** The other cookies of a sign-in, without their values. */
const deviceCookies = async (opts: AuthOptions) => {
  const app = await prepareFlowApp({
    ...flowOpts,
    ...opts,
    userConfig: { deviceTrust: { secret: "a-secret-for-devices-0123456789" } },
    workflowOpts: { deviceRecognition: { passLockout: true } },
  });
  await app.seedUser("ana", PASSWORD);
  const { setCookies } = await app.login("ana", PASSWORD);
  return setCookies
    .filter((c) => !/^(__Host-)?aooth_(session|refresh)=/.test(c))
    .map((c) => c.replace(/=[^;]+/, ""));
};

describe("hostCookies: signing in", () => {
  it("a sign-in form writes the new cookies and deletes the old ones", async () => {
    const app = await prepareFlowApp({ ...flowOpts, hostCookies: { acceptOldUntil: soon() } });
    const id = await app.seedUser("ana", PASSWORD);
    const eve = await app.seedUser("eve", PASSWORD);
    const strange = await app.auth.issue(eve);
    // Even when the request itself comes with a planted cookie that is moved.
    const headers = { cookie: `aooth_session=${strange.accessToken}` };
    const form = await app.start("auth/login/flow", headers);
    const formData = { username: "ana", password: PASSWORD };
    const done = await app.submit(form.body.wfs, { formData }, headers);
    expect(done.body.finished, JSON.stringify(done.body)).toBe(true);
    const browser = new Browser();
    browser.plant("aooth_session", "old");
    browser.take(done.setCookies);
    expect(browser.names).toEqual([
      "__Host-aooth_refresh",
      "__Host-aooth_session",
      "aooth_session",
    ]);
    const res = await app.get("/auth/status", { cookie: browser.header("/auth/status") });
    expect(res.body.userId).toBe(id);
    expect(done.setCookies.map(nameOf).toSorted()).toEqual([
      "__Host-aooth_refresh",
      "__Host-aooth_session",
      "aooth_refresh",
      "aooth_session",
    ]);
  });

  it("the cookies that know a device stay as they are", async () => {
    const cookie = { domain: "example.com" };
    const before = await deviceCookies({ cookie });
    expect(before.length).toBeGreaterThan(0);
    expect(await deviceCookies({ cookie, hostCookies: { acceptOldUntil: soon() } })).toEqual(
      before,
    );
  });

  // A stranger signs in to their own account, stops at the second factor, and
  // plants the token of that run: the visitor would finish it.
  it("a planted token of a run does not continue the run of a stranger", async () => {
    @Inherit()
    @Injectable()
    @Controller()
    class SecondFactor extends FlowWorkflow {
      protected override resolveMfaPolicy(ctx: AuthWfCtx) {
        const policy = super.resolveMfaPolicy(ctx) as NonNullable<AuthWfCtx["mfaPolicy"]>;
        return { ...policy, mode: "required" as const };
      }
    }
    const app = await prepareFlowApp({
      ...flowOpts,
      workflowClass: SecondFactor,
      hostCookies: true,
    });
    await app.seedUser("eve", PASSWORD);
    const form = await app.start("auth/login/flow");
    const formData = { username: "eve", password: PASSWORD };
    const half = await app.submit(form.body.wfs, { formData });
    expect(half.body.wfs, JSON.stringify(half.body)).toMatch(/^store\./);
    const browser = new Browser();
    browser.plant("wfs", encodeURIComponent(half.body.wfs));
    const cookie = browser.header("/auth/trigger");
    const visitor = await app.start("auth/login/flow", { cookie });
    expect(visitor.body.inputRequired.payload.id).toBe(form.body.inputRequired.payload.id);
    // Also a request that names no flow.
    expect((await app.post("/auth/trigger", { input: {} }, { cookie })).status).toBe(400);
  });

  it("a trigger that writes the token into a cookie with the prefix reads it", async () => {
    @Inherit()
    @Controller("auth")
    class CookieTrigger extends AuthController {
      @Post("trigger-cookie")
      @Public()
      @WfTrigger({
        allow: ["auth/login/flow"],
        token: { read: ["cookie"], write: "cookie", name: "__Host-wfs", secure: true },
      })
      triggerCookie(): void {}
    }
    const app = await prepareFlowApp({
      ...flowOpts,
      controllerClass: CookieTrigger,
      hostCookies: true,
    });
    const id = await app.seedUser("ana", PASSWORD);
    const browser = new Browser();
    const send = async (body: object) => {
      const cookie = browser.header("/auth/trigger-cookie");
      const res = await app.post("/auth/trigger-cookie", body, { cookie });
      browser.take(res.setCookies);
      return res;
    };
    await send({ wfid: "auth/login/flow" });
    expect(browser.names).toEqual(["__Host-wfs"]);
    await send({ input: { formData: { username: "ana", password: PASSWORD } } });
    const cookie = browser.header("/auth/status");
    expect((await app.get("/auth/status", { cookie })).body.userId).toBe(id);
  });

  it("with a provider: the cookie that binds the browser has the prefix", async () => {
    const app = await prepareFederatedApp({
      enableCookie: true,
      exposeTokensInBody: false,
      hostCookies: true,
    });
    app.idp.setProfile("code", googleProfile());
    const leg = await app.beginSignIn();
    expect(leg.cookie).toMatch(/^__Host-aooth_oauth=/);
    await app.callback({ ...leg, cookie: leg.cookie.replace("__Host-", "") }, "code");
    expect(app.reasons).toEqual(["csrf"]);
    const done = await app.callback(leg, "code");
    const cookie = done.setCookies.map(pairOf).find((c) => c.startsWith("__Host-aooth_session="))!;
    // The route that connects one more account starts from an address.
    expect((await app.beginLink({ cookie })).cookie).toMatch(/^__Host-aooth_oauth=/);
  });

  it("for another app: the cookie that binds the browser has the prefix", async () => {
    const app = await prepareFlowApp({ ...flowOpts, hostCookies: true, authorizationServer: true });
    await app.seedUser("ana", PASSWORD);
    const authorize = async () => {
      const at = await app.get(
        "/auth/authorize?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A4100%2Fcb" +
          "&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256",
      );
      const authz = at.response!.headers.get("location")!.split("authz=")[1];
      expect(at.setCookies.map(nameOf)).toEqual(["__Host-aooth_authz"]);
      return { authz: decodeURIComponent(authz), cookie: pairOf(at.setCookies[0]) };
    };
    const signIn = async (authz: string, cookie: string) => {
      const form = await app.start("auth/login/flow", { cookie }, { formData: { authz } });
      const formData = { username: "ana", password: PASSWORD };
      return app.submit(form.body.wfs, { formData }, { cookie });
    };
    const first = await authorize();
    const consent = await signIn(first.authz, first.cookie);
    const done = await app.submit(consent.body.wfs, CLICK, { cookie: first.cookie });
    expect(done.body.next.action.target).toContain("code=");
    const second = await authorize();
    const refused = await signIn(second.authz, second.cookie.replace("__Host-", ""));
    expect(refused.body.inputRequired?.payload?.id).not.toBe("AuthorizeConsentForm");
  });

  it("with a link for the same browser: its cookie has the prefix", async () => {
    const workflowOpts = { mfa: { pincodeResendTimeoutMs: 1 } };
    const app = await prepareFlowApp({ ...flowOpts, workflowOpts, hostCookies: true });
    await app.users.setVerifiedEmail(await app.seedUser(EMAIL, PASSWORD), EMAIL);
    const ask = async () => {
      const form = await app.start("auth/login/flow");
      const asked = await app.submit(form.body.wfs, { action: "magicLink" });
      const sent = await app.submit(asked.body.wfs, { formData: { identifier: EMAIL } });
      return { cookie: pairOf(sent.setCookies[0]) };
    };
    const open = async (headers: Record<string, string>) => {
      const { token } = app.emails.at(-1)!;
      const landing = await app.submit(token, {}, headers);
      return landing.body.wfs ? app.submit(landing.body.wfs, CLICK, headers) : landing;
    };
    const { cookie } = await ask();
    expect(cookie).toMatch(/^__Host-aooth_magic_link=/);
    expect((await open({ cookie: cookie.replace("__Host-", "") })).setCookies).toEqual([]);
    await new Promise((r) => setTimeout(r, 5)); // past the 1 ms wait between two links
    const right = await open(await ask());
    expect(right.setCookies.map(nameOf)).toContain("__Host-aooth_session");
  });
});

describe("useAuth().cookieName()", () => {
  @Controller()
  class Names {
    @Get("name")
    @Public()
    name() {
      useResponse().setCookie(useAuth().cookieName("own"), "1", useAuth().cookieAttrs());
      return [useAuth().cookieName("own"), useAuth().cookieName("__Host-own")];
    }
  }
  it.each([
    [undefined, ["own", "__Host-own"]],
    [true, ["__Host-own", "__Host-own"]],
  ])("hostCookies %s", async (hostCookies, names) => {
    const app = await boot({ hostCookies, extraControllers: [Names] });
    expect((await app.open("/name")).body).toEqual(names);
    expect(app.browser.names).toEqual([names[0]]);
  });
});
