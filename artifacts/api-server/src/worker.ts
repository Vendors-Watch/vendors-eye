import { pool } from "@workspace/db";
import { logger } from "./lib/logger";
import { startRecurringJob } from "./lib/recurring-job";
import {
  runScheduledVendorWatchScans,
  vendorWatchScanIntervalMs,
} from "./lib/vendor-watch-collector";
import { runNotificationSchedulerCycle } from "./lib/vendor-watch-notifications";
import {
  cleanRejectedWorkspaceInvitationsBatch,
  recoverUnsentWorkspaceInvitationsBatch,
} from "./lib/vendor-watch-invitation-cleanup";
import {
  runWorkspaceOnboardingReminderBatch,
  WORKSPACE_ONBOARDING_REMINDER_INTERVAL_MS,
} from "./lib/vendor-watch-onboarding-reminders";

if (process.env.VENDOR_WATCH_SUPERVISED !== "true" || !process.connected) {
  throw new Error("The background worker must be started by production.mjs.");
}

const definitions = [
  { name: "provider-scans", intervalMs: vendorWatchScanIntervalMs(), run: runScheduledVendorWatchScans },
  { name: "notification-delivery", intervalMs: 60_000, run: runNotificationSchedulerCycle },
  { name: "rejected-invitation-cleanup", intervalMs: 60_000, run: cleanRejectedWorkspaceInvitationsBatch },
  { name: "unsent-invitation-recovery", intervalMs: 60_000, run: recoverUnsentWorkspaceInvitationsBatch },
  {
    name: "workspace-onboarding-reminders",
    intervalMs: WORKSPACE_ONBOARDING_REMINDER_INTERVAL_MS,
    run: runWorkspaceOnboardingReminderBatch,
  },
];
const jobs = definitions.map((definition) => startRecurringJob({
  ...definition,
  run: () => definition.run(),
  onError: (error) => logger.error({ err: error, job: definition.name }, "Background job cycle failed"),
}));
let stopping = false;
const warned = new Set<string>();
function heartbeat() {
  const snapshots = jobs.map((job) => job.snapshot());
  for (const job of snapshots) {
    if (job.overdue && !warned.has(job.name)) {
      logger.error({ job: job.name, runningSince: job.runningSince }, "Background job overdue");
      warned.add(job.name);
    } else if (!job.overdue) {
      warned.delete(job.name);
    }
  }
  if (process.connected) {
    process.send?.({
      type: "worker-heartbeat",
      healthy: !snapshots.some((job) => job.overdue ||
        (job.lastFailedAt !== null && (job.lastCompletedAt === null || job.lastFailedAt > job.lastCompletedAt))),
    }, (error) => {
      if (error && !stopping) logger.warn({ err: error }, "Worker heartbeat could not reach supervisor");
    });
  }
}
// Deliberately referenced: scheduler timers are unref'ed, but this worker must stay alive.
const heartbeatTimer = setInterval(heartbeat, 10_000);
if (process.connected) process.send?.({ type: "ready" });
heartbeat();
logger.info({ jobs: definitions.map(({ name, intervalMs }) => ({ name, intervalMs })) }, "Background worker started");

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeatTimer);
  const deadline = setTimeout(() => {
    logger.error("Background worker drain timed out; unfinished work will recover through database locks and durable retries");
    process.exit(1);
  }, 25_000);
  try {
    await Promise.all(jobs.map((job) => job.stop()));
    await pool.end();
    clearTimeout(deadline);
    process.exit(0);
  } catch (error) {
    logger.error({ err: error }, "Background worker shutdown failed");
    process.exit(1);
  }
}
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
process.on("disconnect", () => { void shutdown(); });
if (!process.connected) void shutdown();
