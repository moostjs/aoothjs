import http from "node:http";
import https from "node:https";

/** The `client_id` of a client that exists in `DEMO_MODE=test` only. */
export const TEST_CLIENT_HOST = "assistant.example";
export const TEST_CLIENT_ID = `https://${TEST_CLIENT_HOST}/client.json`;

/**
 * Stands in for the web server of {@link TEST_CLIENT_HOST}: a request for its
 * document is answered by `GET /__test/client-document` of this demo. The policy
 * has no switch that would let it fetch from this computer, so Node's own
 * `https.request` is replaced, for this one address.
 */
export function serveTestClientDocument(port: number): void {
  const request = https.request.bind(https);
  https.request = ((...args: Parameters<typeof request>) => {
    const [url, options, onResponse] = args as unknown as [
      string,
      https.RequestOptions,
      (res: http.IncomingMessage) => void,
    ];
    if (url !== TEST_CLIENT_ID) return request(...args);
    const { headers, signal } = options;
    const target = `http://localhost:${port}/__test/client-document`;
    return http.request(target, { headers, signal }, onResponse);
  }) as typeof https.request;
}
