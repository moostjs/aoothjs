import { describe, expect, it } from "vite-plus/test";

import { googleProfile, prepareFederatedApp } from "./federated-utils";

describe("a sign-in with a provider", () => {
  it("returns the tokens in an app without cookies, as a password sign-in does", async () => {
    // WHY: a redirect alone would drop them: neither the body nor a cookie had them.
    const app = await prepareFederatedApp({ enableCookie: false });
    app.idp.setProfile("code", googleProfile());
    const res = await app.callback(await app.beginSignIn(), "code");
    const ann = await app.users.findByHandle("ann@example.com");
    expect(res.body.data).toMatchObject({ userId: ann!.id, refreshToken: expect.any(String) });
    expect(await app.auth.validate(res.body.data.accessToken)).toMatchObject({ userId: ann!.id });

    await app.seedUser("bob", "Password123!");
    const byPassword = await app.login("bob", "Password123!");
    expect(Object.keys(res.body)).toEqual(Object.keys(byPassword.body));
    expect(Object.keys(res.body.data)).toEqual(Object.keys(byPassword.body.data));
  });

  it("redirects with the session cookies in an app that has them", async () => {
    const app = await prepareFederatedApp({ enableCookie: true });
    app.idp.setProfile("code", googleProfile());
    const res = await app.callback(await app.beginSignIn(), "code");
    expect(res.body.next.action).toMatchObject({ type: "redirect", target: "/" });
    expect(JSON.stringify(res.body)).not.toContain("accessToken");
    expect(res.setCookies.join()).toContain("aooth_session=");
  });
});
