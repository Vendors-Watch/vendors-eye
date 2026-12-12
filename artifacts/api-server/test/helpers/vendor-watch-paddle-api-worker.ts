import type { AddressInfo } from "node:net";
import { pool } from "@workspace/db";

const gateUrl = process.env.VENDOR_WATCH_PADDLE_GATE_URL;
if (!gateUrl) throw new Error("VENDOR_WATCH_PADDLE_GATE_URL is required");
const testRequestTimeoutMs = Number(process.env.VENDOR_WATCH_PADDLE_TEST_REQUEST_TIMEOUT_MS);

const originalFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (/^https:\/\/sandbox-api\.paddle\.com\/customers\/[^/]+\/portal-sessions$/.test(url)) {
    return originalFetch(`${gateUrl}${new URL(url).pathname}`, init);
  }
  if (/^https:\/\/(?:sandbox-api|api)\.paddle\.com\/transactions(?:\/[^/]+)?$/.test(url)) {
    const method = init?.method?.toUpperCase();
    const timeoutInit = (method === "POST" || method === "PATCH") &&
      Number.isInteger(testRequestTimeoutMs) &&
      testRequestTimeoutMs > 0
      ? { ...init, signal: AbortSignal.timeout(testRequestTimeoutMs) }
      : init;
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    headers.set("x-vendor-watch-test-paddle-host", new URL(url).hostname);
    return originalFetch(`${gateUrl}${new URL(url).pathname}`, { ...timeoutInit, headers });
  }
  return originalFetch(input, init);
};

if (process.env.VENDOR_WATCH_PADDLE_FAIL_SHARED_FAILURE_PUBLISH === "1") {
  const originalConnect = pool.connect.bind(pool);
  pool.connect = new Proxy(originalConnect, {
    apply(target, thisArg, args) {
      if (args.length > 0) return Reflect.apply(target, thisArg, args);
      return Reflect.apply(target, thisArg, args).then((client) => {
        client.query = new Proxy(client.query, {
          apply(query, queryThis, queryArgs) {
            const config = queryArgs[0];
            const text = typeof config === "string"
              ? config
              : typeof config === "object" && config !== null && "text" in config
                ? String(config.text)
                : "";
            const values = queryArgs[1];
            if (text.includes("pg_notify") && Array.isArray(values)) {
              let result: { ok?: unknown } | undefined;
              try {
                result = JSON.parse(String(values[1])) as { ok?: unknown };
              } catch {}
              if (result?.ok === false) {
                throw new Error("Injected failure publishing Paddle portal-session result");
              }
            }
            return Reflect.apply(query, queryThis, queryArgs);
          },
        });
        return client;
      });
    },
  });
}

const app = (await import("../../src/app")).default;
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve, reject) => {
  server.once("listening", resolve);
  server.once("error", reject);
});

const address = server.address() as AddressInfo;
process.stdout.write(`PADDLE_API_WORKER_READY:${address.port}\n`);
