import type { Server } from "node:http";

const gateUrl = process.env.VENDOR_WATCH_SLACK_GATE_URL;
if (!gateUrl) throw new Error("VENDOR_WATCH_SLACK_GATE_URL is required");
const proxySlack = process.env.VENDOR_WATCH_SLACK_PROXY === "true";

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (proxySlack && url.startsWith("https://slack.com/api/")) {
    const target = `${gateUrl}${new URL(url).pathname}`;
    return nativeFetch(target, init);
  }
  if (url.endsWith("/chat.postMessage")) {
    const response = await nativeFetch(`${gateUrl}/post-started`, { method: "POST" });
    if (!response.ok) throw new Error(`Slack test gate failed with status ${response.status}`);
    throw new Error("Connection lost after sending");
  }
  if (url.startsWith("https://slack.com/api/")) {
    throw new Error(`Unexpected Slack API method in worker: ${url}`);
  }
  return nativeFetch(input, init);
};

const app = (await import("../../src/app")).default;
const server: Server = app.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Slack API worker did not bind a TCP port");
  process.stdout.write(`SLACK_API_WORKER_READY:${address.port}\n`);
});

process.once("SIGTERM", () => {
  server.close(() => process.exit(0));
});
