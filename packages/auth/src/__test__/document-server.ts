import { execFileSync } from "node:child_process";
import dns from "node:dns";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { RequestListener } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vite-plus/test";

export const PUBLIC_IP = "93.184.215.14";

/** A key and a certificate for `host`, signed by itself. */
function certificate(host: string): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "aooth-cert-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  try {
    const subject = ["-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`];
    const files = ["-keyout", key, "-out", cert, "-days", "2", "-nodes"];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", ...files, ...subject], {
      stdio: "ignore",
    });
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/**
 * A real https server on 127.0.0.1 that stands in for `host`. The code under
 * test has no switch for this: Node's own `dns.lookup` and `https.request` are
 * replaced. A request keeps all it was made with, its `lookup` too: that is asked
 * as always, and only a connection it would allow is led to the server.
 */
export async function documentServer(host: string) {
  const tls = certificate(host);
  const net = {
    /** What the server answers. */
    handler: ((_req, res) => res.end()) as RequestListener,
    /** What DNS answers for every name. */
    addresses: [PUBLIC_IP],
    /** The addresses that the requests would have connected to. */
    connected: [] as string[],
    /** The certificate authority the requests trust. */
    ca: tls.cert as string | undefined,
    requests: 0,
    close: () => new Promise((done) => server.close(done)),
  };
  const server = https.createServer(tls, (req, res) => {
    net.requests++;
    net.handler(req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;

  vi.spyOn(dns, "lookup").mockImplementation(((_name: string, _options: object, cb: Function) => {
    const family = (ip: string) => (ip.includes(":") ? 6 : 4);
    cb(
      null,
      net.addresses.map((address) => ({ address, family: family(address) })),
    );
  }) as unknown as typeof dns.lookup);

  const request = https.request.bind(https);
  vi.spyOn(https, "request").mockImplementation(((
    url: string,
    options: https.RequestOptions,
    onResponse: Parameters<typeof request>[2],
  ) => {
    const { lookup } = options;
    const toServer: typeof lookup = (name, opts, cb) =>
      lookup!(name, opts, (error, address, fam) => {
        if (error) return cb(error, address, fam);
        const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
        net.connected.push(...list);
        if (Array.isArray(address)) cb(null, [{ address: "127.0.0.1", family: 4 }]);
        else cb(null, "127.0.0.1", 4);
      });
    return request(url, { ...options, port, ca: net.ca, lookup: toServer }, onResponse);
  }) as unknown as typeof https.request);
  return net;
}
export type DocumentServer = Awaited<ReturnType<typeof documentServer>>;
