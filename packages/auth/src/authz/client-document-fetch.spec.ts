import dns from "node:dns";
import https from "node:https";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { type DocumentServer, documentServer, PUBLIC_IP } from "../__test__/document-server";
import { fetchClientDocument } from "./client-document-fetch";

// WHY: a stranger chooses the address, and the server sends the request from
// inside its own network.

const URL_ = "https://assistant.example/client.json";
let net: DocumentServer;
beforeAll(async () => {
  net = await documentServer("assistant.example");
});
afterAll(async () => {
  vi.restoreAllMocks();
  await net.close();
});
const json = (body: string, type = "application/json", status = 200) => {
  net.handler = (_req, res) => res.writeHead(status, { "content-type": type }).end(body);
};
const ca = () => net.ca;
let trusted: string | undefined;
beforeEach(() => {
  trusted ??= ca();
  Object.assign(net, { ca: trusted, addresses: [PUBLIC_IP], connected: [], requests: 0 });
  json(`{"a":1}`);
});

describe("fetchClientDocument", () => {
  it("connects to the address that was checked, by the one lookup there is", async () => {
    let headers: object = {};
    net.handler = (req, res) => {
      headers = { ...req.headers, method: req.method, url: req.url };
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(`{"a":1}`);
    };
    vi.mocked(dns.lookup).mockClear();
    expect(await fetchClientDocument(URL_)).toEqual({ a: 1 });
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(net.connected).toEqual([PUBLIC_IP]);
    expect(headers).toEqual({
      method: "GET",
      url: "/client.json",
      host: expect.stringMatching(/^assistant\.example:\d+$/u), // the port of the test server
      accept: "application/json",
      "user-agent": "aooth",
      connection: "close",
    });
  });

  it.each([
    ["loopback", ["127.0.0.1"]],
    ["private", ["10.0.0.5"]],
    ["the metadata service of a cloud", ["169.254.169.254"]],
    ["IPv6 loopback", ["::1"]],
    ["an IPv4 address in an IPv6 one", ["::ffff:10.0.0.5"]],
    ["NAT64 of a private one", ["64:ff9b::a00:5"]],
    ["one private address among public ones", [PUBLIC_IP, "192.168.1.1"]],
    ["none", []],
  ])("sends nothing to a host whose address is %s", async (_name, addresses) => {
    net.addresses = addresses;
    await expect(fetchClientDocument(URL_)).rejects.toThrow("address that is not public");
    expect(net).toMatchObject({ connected: [], requests: 0 });
  });

  it("answers a caller that wants a single address too", async () => {
    vi.mocked(https.request).mockClear();
    await fetchClientDocument(URL_);
    const { lookup } = vi.mocked(https.request).mock.calls[0][1];
    const answer = vi.fn();
    lookup!("assistant.example", {}, answer);
    expect(answer).toHaveBeenCalledWith(null, PUBLIC_IP, 4);
  });

  it("follows no redirect", async () => {
    net.handler = (_req, res) => res.writeHead(302, { location: `${URL_}?2` }).end();
    await expect(fetchClientDocument(URL_)).rejects.toThrow("the answer is 302");
    expect(net.requests).toBe(1);
  });

  it.each([201, 204, 404, 410, 500])("refuses the status %i", async (status) => {
    json(status === 204 ? "" : `{"a":1}`, "application/json", status);
    await expect(fetchClientDocument(URL_)).rejects.toThrow(`the answer is ${status}`);
  });

  it("refuses a server that wants to switch the protocol, instead of waiting for ever", async () => {
    net.handler = (req) =>
      req.socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      );
    await expect(fetchClientDocument(URL_)).rejects.toThrow("no answer");
  });

  it("takes no connection from an agent of the app, which could skip the check", async () => {
    let used = 0;
    class ProxyAgent extends https.Agent {
      override createConnection(...args: Parameters<https.Agent["createConnection"]>) {
        used++;
        return super.createConnection(...args);
      }
    }
    const { globalAgent } = https;
    https.globalAgent = new ProxyAgent();
    try {
      expect(await fetchClientDocument(URL_)).toEqual({ a: 1 });
    } finally {
      https.globalAgent = globalAgent;
    }
    expect(used).toBe(0);
  });

  it("takes JSON only", async () => {
    json(`{"a":1}`, "application/client+json");
    expect(await fetchClientDocument(URL_)).toEqual({ a: 1 });
    for (const type of ["text/html", "text/json", "application/jsonp", "application/x; json"]) {
      json(`{"a":1}`, type);
      await expect(fetchClientDocument(URL_), type).rejects.toThrow("not application/json");
    }
    json("<html>");
    await expect(fetchClientDocument(URL_)).rejects.toThrow(SyntaxError);
  });

  it("reads 5 KB, however long the answer says it is", async () => {
    const text = (length: number) => JSON.stringify("x".repeat(length - 2));
    json(text(5120));
    expect(await fetchClientDocument(URL_)).toHaveLength(5118);
    json(text(5121));
    await expect(fetchClientDocument(URL_)).rejects.toThrow("longer than 5120 bytes");
    // Endless, without a length.
    let stopped = false;
    net.handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const timer = setInterval(() => res.write(" ".repeat(1000)), 1);
      res.on("close", () => {
        clearInterval(timer);
        stopped = true;
      });
    };
    await expect(fetchClientDocument(URL_)).rejects.toThrow("longer than 5120 bytes");
    await vi.waitFor(() => expect(stopped).toBe(true));
  });

  it("wants a certificate for the host, whatever the environment says", async () => {
    net.ca = undefined;
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    await expect(fetchClientDocument(URL_)).rejects.toThrow(/self.signed/u);
    vi.unstubAllEnvs();
    net.ca = trusted;
    await expect(fetchClientDocument("https://other.example/client.json")).rejects.toThrow(
      /altnames/u,
    );
    expect(net.requests).toBe(0);
  });

  it.each([
    ["never answers", () => {}],
    [
      "stops in the middle",
      (_req: unknown, res: import("node:http").ServerResponse) => {
        res.writeHead(200, { "content-type": "application/json" }).write("{");
      },
    ],
  ])("gives up after 3 seconds on a server that %s", { timeout: 6000 }, async (_name, handler) => {
    net.handler = handler;
    const start = Date.now();
    await expect(fetchClientDocument(URL_)).rejects.toThrow();
    expect(Date.now() - start).toBeGreaterThan(2500);
    expect(Date.now() - start).toBeLessThan(4500);
  });
});
