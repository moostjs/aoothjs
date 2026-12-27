import { HttpError } from "@moostjs/event-http";
import { Mcp, McpTool } from "@moostjs/event-mcp";
import { Controller } from "moost";
import { describe, expect, it } from "vite-plus/test";

import { UserId } from "../auth.decorator";
import { authGuardInterceptor } from "../auth.guard";
import { McpSignIn } from "../authz/mcp-sign-in";
import { bearer, startTools, textOf } from "./mcp-utils";

const resourceMetadataUrl = "https://shop.example/.well-known/oauth-protected-resource/mcp";

@Controller()
class McpRoute {
  @Mcp()
  @McpSignIn({ resourceMetadataUrl })
  mcp() {}
}

@Controller()
class Tools {
  @McpTool("who")
  who(@UserId() userId: string) {
    return userId;
  }
}

describe("@McpSignIn()", () => {
  const start = () => startTools([Tools, McpRoute], { ownRoute: true });
  const challengeOf = async (url: string, headers: Record<string, string>, method = "POST") => {
    const response = await fetch(url, { method, headers });
    return [response.status, response.headers.get("www-authenticate")];
  };
  const place = `resource_metadata="${resourceMetadataUrl}"`;

  it("lets a token in, also for the tools", async () => {
    const app = await start();
    const client = await app.connect(bearer(await app.tokenOf("ana")));
    expect(textOf(await client.callTool({ name: "who" }))).toBe("ana");
  });

  it("names the sign-in, with an error only for a token that is wrong", async () => {
    const { url } = await start();
    for (const method of ["POST", "GET"]) {
      expect(await challengeOf(url, {}, method)).toEqual([401, `Bearer ${place}`]);
      const [status, challenge] = await challengeOf(url, bearer("wrong"), method);
      expect(status).toBe(401);
      expect(challenge).toContain(place);
      expect(challenge).toContain('error="invalid_token"');
    }
  });

  it("asks a function for the address when it refuses, not when the file is loaded", async () => {
    let origin = "https://not-read-yet.example";
    @Controller()
    class LateRoute {
      @Mcp()
      @McpSignIn({ resourceMetadataUrl: () => `${origin}/metadata` })
      mcp() {}
    }
    origin = "https://shop.example";
    const { url } = await startTools([LateRoute], { ownRoute: true });
    const place = 'Bearer resource_metadata="https://shop.example/metadata"';
    expect(await challengeOf(url, {})).toEqual([401, place]);
  });

  it("takes no cookie, not even one with a valid session", async () => {
    const app = await start();
    const cookie = `aooth_session=${await app.tokenOf("ana")}`;
    expect(await challengeOf(app.url, { cookie })).toEqual([401, `Bearer ${place}`]);
  });

  it("takes a token also where the app itself takes only cookies", async () => {
    const app = await startTools([Tools, McpRoute], {
      ownRoute: true,
      globalGuard: false,
      setup: (moost) =>
        void moost.applyGlobalInterceptors(authGuardInterceptor({ enableBearer: false })),
    });
    const { text } = await app.callOnce("who", bearer(await app.tokenOf("ana")));
    expect(text).toBe("ana");
  });

  it("on a controller, leaves the refusal of a tool alone", async () => {
    @Controller()
    @McpSignIn({ resourceMetadataUrl })
    class Both {
      @Mcp()
      mcp() {}
      @McpTool("other_service")
      otherService() {
        throw new HttpError(401, "The other service refused");
      }
    }
    const app = await startTools([Both], { ownRoute: true });
    expect(await challengeOf(app.url, {})).toEqual([401, `Bearer ${place}`]);
    const { response, text } = await app.callOnce(
      "other_service",
      bearer(await app.tokenOf("ana")),
    );
    expect(text).toContain("The other service refused");
    expect(response.headers.get("www-authenticate")).toBeNull();
  });

  it("answers another method with 405 once the token is right", async () => {
    const app = await start();
    const headers = bearer(await app.tokenOf("ana"));
    expect(await challengeOf(app.url, headers, "GET")).toEqual([405, null]);
  });
});
