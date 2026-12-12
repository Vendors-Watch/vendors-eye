import { fileURLToPath } from "node:url";
import { logger } from "./lib/logger";
import { superviseProcesses } from "./lib/process-supervisor";

logger.info("Starting API and dedicated background worker; production requires an always-running Reserved VM deployment");
const supervisor = superviseProcesses({
  apiPath: fileURLToPath(new URL("./index.mjs", import.meta.url)),
  workerPath: fileURLToPath(new URL("./worker.mjs", import.meta.url)),
  onStopped: (code) => process.exit(code),
});
process.on("SIGTERM", () => { void supervisor.stop(); });
process.on("SIGINT", () => { void supervisor.stop(); });
