import app from "./app";
import { logger } from "./lib/logger";
import { pool } from "@workspace/db";
import { setBackgroundWorkerAvailable } from "./lib/background-worker-health";

if (process.env.NODE_ENV === "production" &&
    (process.env.VENDOR_WATCH_SUPERVISED !== "true" || !process.connected)) {
  throw new Error("Production must start production.mjs so the API and background worker are supervised together.");
}

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const server = app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
  process.send?.({ type: "ready" });
});

process.on("message", (message) => {
  if (typeof message === "object" && message !== null &&
      "type" in message && message.type === "worker-health" &&
      "healthy" in message && typeof message.healthy === "boolean") {
    setBackgroundWorkerAvailable(message.healthy);
  }
});
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 25_000);
  server.close(() => {
    void pool.end().then(() => {
      clearTimeout(deadline);
      process.exit(0);
    }).catch((error: unknown) => {
      logger.error({ err: error }, "API shutdown failed");
      process.exit(1);
    });
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("disconnect", shutdown);
if (process.env.VENDOR_WATCH_SUPERVISED === "true" && !process.connected) shutdown();
