import {
  CredentialStoreJwt,
  CredentialStoreMemory,
  DenylistStoreMemory,
  type SessionsEnded,
} from "@aooth/auth";
import { expect, it } from "vite-plus/test";

import { prepareControllerApp } from "./controller-utils";

const stores = [
  [
    "JWT",
    () =>
      new CredentialStoreJwt({
        secret: "0123456789abcdef0123456789abcdef",
        denylist: new DenylistStoreMemory(),
      }),
  ],
  ["memory", () => new CredentialStoreMemory()],
] as const;

it.each(stores)(
  "refresh, logout, then the old refresh cookie: no new sign-in — %s",
  async (_, store) => {
    // WHY: the refresh cookie is not sent to /auth/logout, so on a stateless store
    // the logout reaches the access token only, and the grace window is still open.
    const app = await prepareControllerApp({
      cookie: { secure: false },
      authOptions: { store: store() as never, refresh: { ttl: 600_000 } },
    });
    const user = await app.users.createUser("alice", "Password123!");
    await app.users.activateAccount(user.id);
    const { refreshToken } = await app.auth.issue(user.id);
    const post = (path: string, cookie: string) =>
      app.request(path, { method: "POST", json: {}, headers: { cookie } });

    const refreshed = await post("/auth/refresh", `aooth_refresh=${refreshToken}`);
    expect(refreshed.status).toBe(201);
    const session = refreshed.setCookies.find((c) => c.startsWith("aooth_session="))!;
    expect((await post("/auth/logout", session.split(";")[0])).status).toBeLessThan(300);

    const late = await post("/auth/refresh", `aooth_refresh=${refreshToken}`);
    expect(late.status).toBe(401);
    expect(late.setCookies.filter((c) => !/Max-Age=0/i.test(c))).toEqual([]);
  },
);

it.each(stores)("a logout tells onSessionsEnded which session ended — %s", async (_, store) => {
  const ended: SessionsEnded[] = [];
  const app = await prepareControllerApp({
    cookie: { secure: false },
    authOptions: {
      store: store() as never,
      refresh: { ttl: 600_000 },
      onSessionsEnded: (event) => void ended.push(event),
    },
  });
  const user = await app.users.createUser("alice", "Password123!");
  await app.users.activateAccount(user.id);
  const { accessToken } = await app.auth.issue(user.id, { sessionId: "here" });
  await app.auth.issue(user.id, { sessionId: "elsewhere" });
  const out = await app.request("/auth/logout", {
    method: "POST",
    json: {},
    headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(out.status).toBe(201);
  expect(ended).toEqual([{ userId: user.id, sessionId: "here" }]);
});
