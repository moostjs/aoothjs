import dns from "node:dns";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";

import { isPublicAddress } from "../utils/public-address";

/** For the whole request: DNS, TLS, the answer. */
const TIMEOUT_MS = 3000;
const MAX_BYTES = 5 * 1024;
const JSON_TYPE = /^application\/([\w.-]+\+)?json *(;|$)/iu;

/**
 * DNS for a host that a stranger may have chosen: fails unless EVERY address of
 * it is public. It is the `lookup` of the connection itself, so what was checked
 * is what gets connected: there is no second lookup that could answer otherwise.
 */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(new Error(`${hostname} has an address that is not public`), []);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

/**
 * GET the JSON at `url`, which the caller has checked (`https`, a host NAME: for
 * an IP address Node asks no `lookup`). Follows no redirect, sends no cookie,
 * and throws for anything but a small JSON answer with status 200.
 */
export async function fetchClientDocument(url: string): Promise<unknown> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    https
      .request(
        url,
        {
          // A connection of its own, and no proxy. `agent: false` would take the
          // class of an agent that the app has set, and that one may skip `lookup`.
          agent: new https.Agent(),
          lookup: publicLookup,
          rejectUnauthorized: true, // also when the environment says otherwise
          headers: { accept: "application/json", "user-agent": "aooth" },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
        resolve,
      )
      .on("error", reject)
      // A `101` ends the request without an error, and without an answer.
      .on("close", () => reject(new Error("no answer")))
      .end();
  });
  try {
    if (response.statusCode !== 200) throw new Error(`the answer is ${response.statusCode}`);
    if (!JSON_TYPE.test(response.headers["content-type"] ?? "")) {
      throw new Error("the answer is not application/json");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error(`the answer is longer than ${MAX_BYTES} bytes`);
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally {
    response.destroy();
  }
}
