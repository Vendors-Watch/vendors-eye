import { createServer, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getAuth: vi.fn((request: { get(name: string): string | undefined }) => ({
    userId: request.get("x-test-clerk-user") ?? null,
  })),
  getUser: vi.fn(async (id: string) => ({
    id,
    emailAddresses: [{
      emailAddress: `${id}@example.com`,
      verification: { status: "verified" },
    }],
  })),
  sendInvitation: vi.fn(async (_input: {
    to: string;
    workspaceName: string;
    invitationUrl: string;
  }) => ({ id: "mock-invitation-email" })),
  emailProxy: vi.fn(async (_service: string, _path: string, _options: RequestInit) => new Response(JSON.stringify({ id: "message" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })),
}));

vi.mock("@clerk/express", () => ({
  getAuth: mocks.getAuth,
  clerkClient: { users: { getUser: mocks.getUser } },
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy = mocks.emailProxy;
    createProxyFetch = () => mocks.emailProxy;
  },
}));

vi.mock("../src/lib/vendor-watch-notifications", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/vendor-watch-notifications")>();
  return {
    ...actual,
    sendWorkspaceInvitationEmail: mocks.sendInvitation,
  };
});

import {
  db,
  changesTable,
  notificationPreferencesTable,
  sourceSnapshotsTable,
  vendorWatchAdminAuditLogsTable,
  vendorWatchAccessRequestAlertDeliveriesTable,
  vendorWatchAccessRequestAlertJobsTable,
  vendorWatchInvitationsTable,
  vendorWatchMembersTable,
  vendorWatchScanRunsTable,
  vendorWatchWorkspaceAccessRequestsTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorWatchWorkspacesTable,
  vendorSourcesTable,
  vendorsTable,
} from "@workspace/db";
import {
  GetNotificationCenterResponse,
  ListWorkspaceInvitationsResponse,
  ListWorkspaceInvitationHistoryResponse,
  WorkspaceInvitationDeliveryRejected,
  WorkspaceInvitationDeliveryRejectedCleanupFailed,
  WorkspaceInvitationDeliveryUnknown,
} from "@workspace/api-zod";
import {
  VENDOR_WATCH_SESSION_COOKIE,
  createVendorWatchSessionToken,
  requireVendorWatchAdmin,
  requireVendorWatchAuth,
} from "../src/lib/vendor-watch-auth";
import {
  ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
  EmailDeliveryError,
  getNotificationCenter,
  getOrCreateNotificationPreferences,
  sendNotificationTestEmail,
  sendWeeklyDigest,
  processWorkspaceAccessRequestAlertJobs,
} from "../src/lib/vendor-watch-notifications";
import {
  cleanRejectedWorkspaceInvitationsBatch,
  REJECTED_INVITATION_CLEANUP_BATCH_SIZE,
  recoverUnsentWorkspaceInvitationsBatch,
  UNSENT_INVITATION_RECOVERY_BATCH_SIZE,
} from "../src/lib/vendor-watch-invitation-cleanup";
import workspacesRouter, {
  hashWorkspaceInvitationToken,
} from "../src/routes/workspaces";
import vendorWatchAdminRouter from "../src/routes/vendor-watch-admin";
import authRouter from "../src/routes/auth";

const runId = `${process.pid}-${Date.now()}-${Math.random()}`;
const existingMemberId = `workspace-regression-member-${runId}`;
const defaultAdminId = `workspace-regression-default-admin-${runId}`;
const defaultInviteeId = `workspace-regression-default-invitee-${runId}`;
const acceptWorkspaceId = `workspace-regression-accept-${runId}`;
const invitationAdminWorkspaceId = `workspace-regression-invitation-admin-${runId}`;
const invitationOtherWorkspaceId = `workspace-regression-invitation-other-${runId}`;
const invitationAdminId = `workspace-regression-invitation-admin-user-${runId}`;
const invitationMemberId = `workspace-regression-invitation-member-${runId}`;
const invitationOtherAdminId = `workspace-regression-invitation-other-admin-${runId}`;
const duplicateInvitationWorkspaceId = `workspace-regression-duplicate-invitation-${runId}`;
const duplicateInvitationOtherWorkspaceId = `workspace-regression-duplicate-other-${runId}`;
const duplicateInvitationAdminId = `workspace-regression-duplicate-admin-${runId}`;
const duplicateInvitationMemberId = `workspace-regression-duplicate-member-${runId}`;
const failedEmailInvitationWorkspaceId = `workspace-regression-failed-email-invitation-${runId}`;
const failedEmailInvitationAdminId = `workspace-regression-failed-email-admin-${runId}`;
const rejectedCleanupFailureWorkspaceId = `workspace-regression-rejected-cleanup-failure-${runId}`;
const rejectedCleanupFailureAdminId = `workspace-regression-rejected-cleanup-admin-${runId}`;
const ambiguousEmailInvitationWorkspaceId = `workspace-regression-ambiguous-email-invitation-${runId}`;
const ambiguousEmailInvitationAdminId = `workspace-regression-ambiguous-email-admin-${runId}`;
const ambiguousEmailInvitationObserverAdminId = `workspace-regression-ambiguous-email-observer-${runId}`;
const ambiguousEmailInvitationInviteeId = `workspace-regression-ambiguous-email-invitee-${runId}`;
const acceptedUncertainInvitationWorkspaceId = `workspace-regression-accepted-uncertain-invitation-${runId}`;
const acceptedUncertainInvitationAdminId = `workspace-regression-accepted-uncertain-admin-${runId}`;
const acceptedUncertainInvitationObserverAdminId = `workspace-regression-accepted-uncertain-observer-${runId}`;
const acceptedUncertainInvitationInviteeId = `workspace-regression-accepted-uncertain-invitee-${runId}`;
const revokedInviteeId = `workspace-regression-revoked-invitee-${runId}`;
const preferenceWorkspaceId = `workspace-regression-notifications-${runId}`;
const adminRaceWorkspaceId = `workspace-regression-admin-race-${runId}`;
const promotionWorkspaceId = `workspace-regression-promotion-${runId}`;
const promotionAdminId = `workspace-regression-promotion-admin-${runId}`;
const raceAdminA = `workspace-regression-race-a-${runId}`;
const raceAdminB = `workspace-regression-race-b-${runId}`;
const noClerkApiUserId = `workspace-regression-no-clerk-api-${runId}`;
const sessionFastUserId = `workspace-regression-session-fast-${runId}`;
const sessionFastWorkspaceId = `workspace-regression-session-workspace-${runId}`;
const bootstrapFailureUserId = `workspace-regression-bootstrap-failure-${runId}`;
const originalSessionSecret = process.env.SESSION_SECRET;
const originalOrigins = process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
const originalRecipient = process.env.VENDOR_WATCH_DEFAULT_NOTIFICATION_EMAIL;
const originalEmailTimeout = process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
const approvedOrigin = "https://approved.workspace-regression.test";
const crossProcessInvitationWorkspaceId = `workspace-regression-cross-process-invitation-${runId}`;
const crossProcessInvitationAdminId = `workspace-regression-cross-process-admin-${runId}`;
const crashRecoveryAccessAlertWorkspaceId = `workspace-regression-access-alert-crash-recovery-${runId}`;
const crashRecoveryAccessAlertAdminId = `workspace-regression-access-alert-crash-recovery-admin-${runId}`;
const crashRecoveryAccessAlertSecondAdminId = `workspace-regression-access-alert-crash-recovery-second-admin-${runId}`;
const crashRecoveryAccessAlertRequestId = `workspace-regression-access-alert-crash-recovery-request-${runId}`;
const timerRecoveryAccessAlertWorkspaceId = `workspace-regression-access-alert-timer-recovery-${runId}`;
const timerRecoveryAccessAlertAdminId = `workspace-regression-access-alert-timer-recovery-admin-${runId}`;
const timerRecoveryAccessAlertRequestId = `workspace-regression-access-alert-timer-recovery-request-${runId}`;
const accessAlertProviderAttempts: Array<{ idempotencyKey: string; recipientEmail: string }> = [];
const accessAlertProviderAcceptedMessages = new Map<
  string,
  { id: string; recipientEmail: string }
>();
let accessAlertProviderResponseGate: Promise<void> | undefined;
const accessRequestWorkspaceId = `workspace-regression-access-request-${runId}`;
const accessRequestOtherWorkspaceId = `workspace-regression-access-request-other-${runId}`;
const accessRequestAdminId = `workspace-regression-access-request-admin-${runId}`;
const accessRequestSuspendedAdminId = `workspace-regression-access-request-suspended-admin-${runId}`;
const accessRequestOtherAdminId = `workspace-regression-access-request-other-admin-${runId}`;
const accessRequestUserId = `workspace-regression-access-request-member-${runId}`;
const accessRequestAlreadyMemberId = `workspace-regression-access-request-already-member-${runId}`;
const accessRequestBadEmailId = `workspace-regression-access-request-bad-email-${runId}`;
const concurrentAccessRequestWorkspaceId = `workspace-regression-concurrent-access-request-${runId}`;
const concurrentAccessRequestUserId = `workspace-regression-concurrent-access-request-user-${runId}`;
const concurrentAccessRequestAdminAId = `workspace-regression-concurrent-access-request-admin-a-${runId}`;
const concurrentAccessRequestAdminBId = `workspace-regression-concurrent-access-request-admin-b-${runId}`;
const accessAlertInactiveWorkspaceId = `workspace-regression-access-alert-inactive-${runId}`;
const accessAlertInactiveRequestId = `workspace-regression-access-alert-inactive-request-${runId}`;
const accessAlertInactiveAdminId = `workspace-regression-access-alert-inactive-admin-${runId}`;
const accessAlertAcceptedAdminId = `workspace-regression-access-alert-accepted-admin-${runId}`;
const accessAlertActiveWorkspaceId = `workspace-regression-access-alert-active-${runId}`;
const accessAlertActiveRequestId = `workspace-regression-access-alert-active-request-${runId}`;
const accessAlertExistingAdminId = `workspace-regression-access-alert-existing-admin-${runId}`;
const accessAlertReactivatedAdminId = `workspace-regression-access-alert-reactivated-admin-${runId}`;
const accessAlertLookupFailureWorkspaceId = `workspace-regression-access-alert-lookup-failure-${runId}`;
const accessAlertLookupFailureRequestId = `workspace-regression-access-alert-lookup-failure-request-${runId}`;
const accessAlertLookupFailureAdminId = `workspace-regression-access-alert-lookup-failure-admin-${runId}`;
const accessAlertLookupAvailableAdminId = `workspace-regression-access-alert-lookup-available-admin-${runId}`;
const accessAlertLookupFormerAdminId = `workspace-regression-access-alert-lookup-former-admin-${runId}`;
const accessAlertUnverifiedWorkspaceId = `workspace-regression-access-alert-unverified-${runId}`;
const accessAlertUnverifiedRequestId = `workspace-regression-access-alert-unverified-request-${runId}`;
const accessAlertUnverifiedAdminId = `workspace-regression-access-alert-unverified-admin-${runId}`;
const accessAlertUnverifiedSuspendedAdminId = `workspace-regression-access-alert-unverified-suspended-admin-${runId}`;
const accessAlertMultiAdminVerificationWorkspaceId = `workspace-regression-access-alert-multi-admin-verification-${runId}`;
const accessAlertMultiAdminVerificationRequestId = `workspace-regression-access-alert-multi-admin-verification-request-${runId}`;
const accessAlertMultiAdminVerifiedAdminId = `workspace-regression-access-alert-multi-admin-verification-verified-admin-${runId}`;
const accessAlertMultiAdminUnverifiedAdminId = `workspace-regression-access-alert-multi-admin-verification-unverified-admin-${runId}`;
const accessAlertMultiAdminSuspendedAdminId = `workspace-regression-access-alert-multi-admin-verification-suspended-admin-${runId}`;
const accessAlertMultipleEmailsWorkspaceId = `workspace-regression-access-alert-multiple-emails-${runId}`;
const accessAlertMultipleEmailsRequestId = `workspace-regression-access-alert-multiple-emails-request-${runId}`;
const accessAlertMultipleEmailsAdminAId = `workspace-regression-access-alert-multiple-emails-admin-a-${runId}`;
const accessAlertMultipleEmailsAdminBId = `workspace-regression-access-alert-multiple-emails-admin-b-${runId}`;
const accessAlertMultipleEmailsSuspendedAdminId = `workspace-regression-access-alert-multiple-emails-suspended-admin-${runId}`;
const accessAlertChangedEmailWorkspaceId = `workspace-regression-access-alert-changed-email-${runId}`;
const accessAlertChangedEmailRequestId = `workspace-regression-access-alert-changed-email-request-${runId}`;
const accessAlertChangedEmailAdminId = `workspace-regression-access-alert-changed-email-admin-${runId}`;
const accessAlertChangedEmailStableAdminId = `workspace-regression-access-alert-changed-email-stable-admin-${runId}`;
let defaultInvitationId: string | undefined;
let createdWorkspaceId: string | undefined;
let server: Server;
let baseUrl: string;

const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));
const apiServerDirectory = fileURLToPath(new URL("../", import.meta.url));
const invitationServerWorkerPath = fileURLToPath(
  new URL("./helpers/vendor-watch-workspace-invitation-server.test.ts", import.meta.url),
);

type InvitationServerWorker = {
  child: ChildProcess;
  baseUrl: string;
  output: { stdout: string; stderr: string };
  exit: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
  }>;
};

function startInvitationServerWorker(
  port: number,
  options: {
    exitBeforeInvitationDeliveryClaim?: boolean;
    accessRequestAlertSendDelayMs?: number;
    accessAlertLookupDelayMs?: number;
    failAccessAlertLookup?: boolean;
    accessAlertProviderUrl?: string;
    accessAlertEmailsByUserId?: Record<string, string[]>;
    exitAfterAccessAlertAcceptance?: boolean;
    scheduledWorkspaceId?: string;
    notificationSchedulerIntervalMs?: number;
  } = {},
): InvitationServerWorker {
  const vitestPath = resolve(workspaceRoot, execFileSync("pnpm", ["exec", "which", "vitest"], {
    cwd: workspaceRoot,
    encoding: "utf8",
  }).trim());
  const child = spawn(vitestPath, [
    "run",
    "--config",
    "vitest.config.ts",
    invitationServerWorkerPath,
    "--pool=threads",
    "--maxWorkers=1",
  ], {
    cwd: apiServerDirectory,
    env: {
      ...process.env,
      PORT: String(port),
      VENDOR_WATCH_INVITATION_WORKER: "1",
      ...(options.exitBeforeInvitationDeliveryClaim
        ? { VENDOR_WATCH_TEST_EXIT_BEFORE_INVITATION_CLAIM: "1" }
        : {}),
      ...(options.accessRequestAlertSendDelayMs
        ? { VENDOR_WATCH_TEST_ACCESS_REQUEST_ALERT_SEND_DELAY_MS: String(options.accessRequestAlertSendDelayMs) }
        : {}),
      ...(options.accessAlertLookupDelayMs
        ? { VENDOR_WATCH_TEST_ACCESS_ALERT_LOOKUP_DELAY_MS: String(options.accessAlertLookupDelayMs) }
        : {}),
      ...(options.failAccessAlertLookup
        ? { VENDOR_WATCH_TEST_ACCESS_ALERT_LOOKUP_FAIL: "1" }
        : {}),
      ...(options.accessAlertProviderUrl
        ? { VENDOR_WATCH_TEST_ACCESS_ALERT_PROVIDER_URL: options.accessAlertProviderUrl }
        : {}),
      ...(options.accessAlertEmailsByUserId
        ? {
          VENDOR_WATCH_TEST_ACCESS_ALERT_EMAILS_BY_USER_ID:
            JSON.stringify(options.accessAlertEmailsByUserId),
        }
        : {}),
      ...(options.exitAfterAccessAlertAcceptance
        ? { VENDOR_WATCH_TEST_EXIT_AFTER_ACCESS_ALERT_ACCEPTANCE: "1" }
        : {}),
      ...(options.scheduledWorkspaceId
        ? { VENDOR_WATCH_TEST_SCHEDULED_WORKSPACE_ID: options.scheduledWorkspaceId }
        : {}),
      ...(options.notificationSchedulerIntervalMs
        ? {
          VENDOR_WATCH_TEST_NOTIFICATION_SCHEDULER_INTERVAL_MS:
            String(options.notificationSchedulerIntervalMs),
        }
        : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk) => {
    output.stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    output.stderr += String(chunk);
  });
  const exit = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
  }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    baseUrl: `http://127.0.0.1:${port}`,
    output,
    exit,
  };
}

async function reserveLocalPort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const address = listener.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => {
    listener.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

function shortDelay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForBlockedAccessAlertRestarts(minimumBlockedWorkers: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await db.execute(sql`
      select count(distinct activity.pid)::int as count
      from pg_locks as lock
      join pg_stat_activity as activity on activity.pid = lock.pid
      where not lock.granted
        and activity.wait_event_type = 'Lock'
        and activity.query ilike '%vendor_watch_access_request_alert_jobs%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) >= minimumBlockedWorkers) return;
    await shortDelay(10);
  }
  const activity = await db.execute(sql`
    select pid, state, wait_event_type, wait_event, query
    from pg_stat_activity
    where query ilike '%vendor_watch_access_request_alert_jobs%'
    order by pid
  `);
  throw new Error(
    `Timed out waiting for ${minimumBlockedWorkers} API workers blocked on the exhausted access alert: ${JSON.stringify(activity.rows)}`,
  );
}

async function waitForAccessAlertLookup(worker: InvitationServerWorker, userId: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const exit = await Promise.race([
      worker.exit,
      shortDelay(1).then(() => null),
    ]);
    if (exit) {
      throw new Error(
        `Invitation server exited before the access-alert lookup started: ${JSON.stringify(exit)}\n${worker.output.stderr}\n${worker.output.stdout}`,
      );
    }
    const response = await fetch(`${worker.baseUrl}/__worker/metrics`, {
      signal: AbortSignal.timeout(500),
    });
    const metrics = await response.json() as { accessAlertLookups: string[] };
    if (metrics.accessAlertLookups.includes(userId)) return;
    await shortDelay(25);
  }
  throw new Error(`Timed out waiting for API worker to start administrator lookup for ${userId}`);
}

async function waitForInvitationServer(worker: InvitationServerWorker): Promise<void> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const exit = await Promise.race([
      worker.exit,
      shortDelay(1).then(() => null),
    ]);
    if (exit) {
      throw new Error(
        `Invitation server exited before readiness: ${JSON.stringify(exit)}\n${worker.output.stderr}\n${worker.output.stdout}`,
      );
    }
    try {
      const response = await fetch(`${worker.baseUrl}/__worker/ready`, {
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) return;
    } catch {
      // The nested Vitest runner is still starting its server.
    }
    await shortDelay(50);
  }
  throw new Error(
    `Invitation server did not become ready at ${worker.baseUrl}\n${worker.output.stderr}\n${worker.output.stdout}`,
  );
}

async function stopInvitationServerWorker(worker: InvitationServerWorker): Promise<void> {
  let shutdownError: unknown;
  try {
    await fetch(`${worker.baseUrl}/__worker/shutdown`, {
      method: "POST",
      signal: AbortSignal.timeout(2_000),
    });
  } catch (error) {
    shutdownError = error;
    if (worker.child.exitCode === null && worker.child.signalCode === null) {
      worker.child.kill("SIGTERM");
    }
  }
  const result = await Promise.race([
    worker.exit,
    shortDelay(15_000).then(() => null),
  ]);
  if (!result) {
    worker.child.kill("SIGKILL");
    throw new Error(
      `Invitation server did not stop cleanly\n${worker.output.stderr}\n${worker.output.stdout}`,
    );
  }
  if (result.error || result.code !== 0) {
    throw new Error(
      `Invitation server failed during shutdown: ${result.error ?? `exit code ${result.code}`}\n${worker.output.stderr}\n${worker.output.stdout}`,
    );
  }
  if (shutdownError) {
    throw new Error(`Could not request invitation server shutdown: ${String(shutdownError)}`);
  }
}

beforeAll(async () => {
  process.env.SESSION_SECRET = "workspace-regression-session-secret-at-least-32";
  process.env.VENDOR_WATCH_ALLOWED_ORIGINS = approvedOrigin;
  // The shared development database may lag checked-in migration 0013.
  await db.execute(sql`
    ALTER TABLE vendor_watch_invitations
      ADD COLUMN IF NOT EXISTS revoked_at timestamp with time zone
  `);
  await db.execute(sql`
    ALTER TABLE vendor_watch_invitations
      ADD COLUMN IF NOT EXISTS revoked_by text
  `);
  await db.execute(sql`
    ALTER TABLE vendor_watch_invitations
      ADD COLUMN IF NOT EXISTS delivery_unknown boolean NOT NULL DEFAULT false
  `);
  await db.execute(sql`
    ALTER TABLE vendor_watch_invitations
      ADD COLUMN IF NOT EXISTS delivery_attempted_at timestamp with time zone DEFAULT now()
  `);
  await db.execute(sql`
    ALTER TABLE vendor_watch_invitations
      ADD COLUMN IF NOT EXISTS delivery_rejected_at timestamp with time zone
  `);
  await db.execute(sql`
    ALTER TABLE vendor_watch_invitations
      ADD COLUMN IF NOT EXISTS replaces_invitation_id text
        REFERENCES vendor_watch_invitations(id) ON DELETE SET NULL
  `);
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS vendor_watch_invitations_replaces_invitation_unique
      ON vendor_watch_invitations (replaces_invitation_id)
      WHERE replaces_invitation_id IS NOT NULL
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS vendor_watch_workspace_access_requests (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL REFERENCES vendor_watch_workspaces(id) ON DELETE CASCADE,
      user_id text NOT NULL,
      email text NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      invitation_id text REFERENCES vendor_watch_invitations(id) ON DELETE SET NULL,
      invited_at timestamp with time zone,
      invited_by text,
      created_at timestamp with time zone NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS vendor_watch_workspace_access_requests_workspace_status_created_at_index
      ON vendor_watch_workspace_access_requests (workspace_id, status, created_at)
  `);
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS vendor_watch_workspace_access_requests_pending_workspace_user_unique
      ON vendor_watch_workspace_access_requests (workspace_id, user_id)
      WHERE status = 'pending'
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS vendor_watch_access_request_alert_jobs (
      id serial PRIMARY KEY,
      access_request_id text NOT NULL UNIQUE
        REFERENCES vendor_watch_workspace_access_requests(id) ON DELETE CASCADE,
      workspace_id text NOT NULL REFERENCES vendor_watch_workspaces(id) ON DELETE CASCADE,
      requests_url text NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      attempt_count integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
      failure_reason text,
      created_at timestamp with time zone NOT NULL DEFAULT now(),
      completed_at timestamp with time zone
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS vendor_watch_access_request_alert_jobs_due_index
      ON vendor_watch_access_request_alert_jobs (status, next_attempt_at)
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS vendor_watch_access_request_alert_deliveries (
      id serial PRIMARY KEY,
      job_id integer NOT NULL
        REFERENCES vendor_watch_access_request_alert_jobs(id) ON DELETE CASCADE,
      recipient_email text NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      attempt_count integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
      failure_reason text,
      provider_message_id text,
      created_at timestamp with time zone NOT NULL DEFAULT now(),
      updated_at timestamp with time zone NOT NULL DEFAULT now(),
      UNIQUE (job_id, recipient_email)
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS vendor_watch_access_request_alert_deliveries_due_index
      ON vendor_watch_access_request_alert_deliveries (status, next_attempt_at)
  `);
  await db.insert(vendorWatchWorkspacesTable).values({
    id: sessionFastWorkspaceId,
    name: "Fast session resolution test",
    createdBy: "test",
  });
  await db.insert(vendorWatchMembersTable).values({
    workspaceId: sessionFastWorkspaceId,
    userId: sessionFastUserId,
    role: "member",
    status: "active",
  });
  const app = express();
  app.use((request, _response, next) => {
    request.log = { warn: vi.fn(), error: vi.fn() } as unknown as typeof request.log;
    const testUserId = request.get("x-test-clerk-user");
    if (testUserId && !request.get("authorization")) {
      const sessionToken = createVendorWatchSessionToken({
        id: testUserId,
        role: "member",
        authProvider: "google",
      });
      request.headers.cookie = [
        request.headers.cookie,
        `${VENDOR_WATCH_SESSION_COOKIE}=${encodeURIComponent(sessionToken)}`,
      ].filter(Boolean).join("; ");
    }
    next();
  });
  app.use(express.json());
  app.post("/__test/access-alert-email-provider", async (request, response) => {
    const idempotencyKey = request.get("idempotency-key") ?? "";
    const body = request.body as { to?: string[] };
    const recipientEmail = body.to?.[0] ?? "";
    if (!idempotencyKey || !recipientEmail) {
      response.status(400).json({ error: "An idempotency key and recipient are required" });
      return;
    }

    accessAlertProviderAttempts.push({ idempotencyKey, recipientEmail });
    let acceptedMessage = accessAlertProviderAcceptedMessages.get(idempotencyKey);
    if (!acceptedMessage) {
      acceptedMessage = {
        id: `provider-accepted-access-alert-${accessAlertProviderAcceptedMessages.size + 1}`,
        recipientEmail,
      };
      accessAlertProviderAcceptedMessages.set(idempotencyKey, acceptedMessage);
    }
    await accessAlertProviderResponseGate;
    response.json({ id: acceptedMessage.id });
  });
  app.use(workspacesRouter);
  app.use(authRouter);
  app.get("/data", requireVendorWatchAuth, (request, response) => {
    response.json({
      role: request.vendorWatchUser?.role,
      workspaceId: request.vendorWatchUser?.workspaceId,
    });
  });
  app.use(requireVendorWatchAuth, requireVendorWatchAdmin, vendorWatchAdminRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  await db.delete(vendorWatchWorkspaceAccessRequestsTable)
    .where(eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, accessRequestWorkspaceId));
  await db.delete(vendorWatchWorkspaceAccessRequestsTable)
    .where(eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, concurrentAccessRequestWorkspaceId));
  await db.delete(vendorWatchInvitationsTable)
    .where(eq(vendorWatchInvitationsTable.workspaceId, accessRequestWorkspaceId));
  await db.delete(vendorWatchAdminAuditLogsTable)
    .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, adminRaceWorkspaceId));
  await db.delete(vendorWatchInvitationsTable)
    .where(eq(vendorWatchInvitationsTable.workspaceId, acceptWorkspaceId));
  if (defaultInvitationId) {
    await db.delete(vendorWatchInvitationsTable)
      .where(eq(vendorWatchInvitationsTable.id, defaultInvitationId));
  }
  await db.delete(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.workspaceId, acceptWorkspaceId),
      eq(vendorWatchMembersTable.userId, existingMemberId),
    ));
  await db.delete(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
      eq(vendorWatchMembersTable.userId, defaultAdminId),
    ));
  await db.delete(vendorWatchMembersTable)
    .where(eq(vendorWatchMembersTable.workspaceId, adminRaceWorkspaceId));
  await db.delete(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.workspaceId, promotionWorkspaceId),
      eq(vendorWatchMembersTable.userId, promotionAdminId),
    ));
  await db.delete(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.workspaceId, sessionFastWorkspaceId),
      eq(vendorWatchMembersTable.userId, sessionFastUserId),
    ));
  await db.delete(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
      eq(vendorWatchMembersTable.userId, bootstrapFailureUserId),
    ));
  if (createdWorkspaceId) {
    await db.delete(vendorWatchMembersTable)
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, createdWorkspaceId),
        eq(vendorWatchMembersTable.userId, noClerkApiUserId),
      ));
    const createdVendors = await db.select({ id: vendorsTable.id })
      .from(vendorsTable)
      .where(eq(vendorsTable.workspaceId, createdWorkspaceId));
    const createdVendorIds = createdVendors.map(({ id }) => id);
    if (createdVendorIds.length > 0) {
      await db.delete(vendorWatchScanRunsTable)
        .where(eq(vendorWatchScanRunsTable.workspaceId, createdWorkspaceId));
      const createdSources = await db.select({ id: vendorSourcesTable.id })
        .from(vendorSourcesTable)
        .where(inArray(vendorSourcesTable.vendorId, createdVendorIds));
      const createdSourceIds = createdSources.map(({ id }) => id);
      if (createdSourceIds.length > 0) {
        await db.delete(sourceSnapshotsTable)
          .where(inArray(sourceSnapshotsTable.sourceId, createdSourceIds));
      }
      await db.delete(changesTable)
        .where(inArray(changesTable.vendorId, createdVendorIds));
      await db.delete(vendorSourcesTable)
        .where(inArray(vendorSourcesTable.vendorId, createdVendorIds));
      await db.delete(vendorsTable)
        .where(eq(vendorsTable.workspaceId, createdWorkspaceId));
    }
  }
  await db.delete(notificationPreferencesTable)
    .where(eq(notificationPreferencesTable.workspaceId, preferenceWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, acceptWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, preferenceWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, adminRaceWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, promotionWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, sessionFastWorkspaceId));
  await db.delete(vendorWatchMembersTable)
    .where(eq(vendorWatchMembersTable.workspaceId, accessRequestWorkspaceId));
  await db.delete(vendorWatchMembersTable)
    .where(eq(vendorWatchMembersTable.workspaceId, accessRequestOtherWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, accessRequestWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, concurrentAccessRequestWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, accessRequestOtherWorkspaceId));
  if (createdWorkspaceId) {
    await db.delete(vendorWatchWorkspacesTable)
      .where(eq(vendorWatchWorkspacesTable.id, createdWorkspaceId));
  }
  await db.delete(vendorWatchInvitationsTable)
    .where(eq(vendorWatchInvitationsTable.workspaceId, crossProcessInvitationWorkspaceId));
  await db.delete(vendorWatchMembersTable)
    .where(eq(vendorWatchMembersTable.workspaceId, crossProcessInvitationWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, crossProcessInvitationWorkspaceId));
  if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSessionSecret;
  if (originalOrigins === undefined) delete process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
  else process.env.VENDOR_WATCH_ALLOWED_ORIGINS = originalOrigins;
  if (originalRecipient === undefined) delete process.env.VENDOR_WATCH_DEFAULT_NOTIFICATION_EMAIL;
  else process.env.VENDOR_WATCH_DEFAULT_NOTIFICATION_EMAIL = originalRecipient;
});

describe("workspace invitation regressions", () => {
  it("recovers a committed invitation left behind when its server stops before emailing it", async () => {
    const workspaceId = `workspace-regression-unsent-invitation-${runId}`;
    const adminId = `workspace-regression-unsent-admin-${runId}`;
    const email = `unsent-invitation-${runId}@example.com`;
    const adminToken = createVendorWatchSessionToken({
      id: adminId,
      role: "admin",
      workspaceId,
    });
    const invitationPath = `${baseUrl}/workspaces/${workspaceId}/invitations`;
    const headers = {
      "content-type": "application/json",
      origin: approvedOrigin,
      "x-test-clerk-user": adminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
    };
    let interruptedWorker: InvitationServerWorker | undefined;
    mocks.sendInvitation.mockClear();
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Interrupted invitation delivery",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });

      interruptedWorker = startInvitationServerWorker(
        await reserveLocalPort(),
        { exitBeforeInvitationDeliveryClaim: true },
      );
      await waitForInvitationServer(interruptedWorker);
      await expect(fetch(`${interruptedWorker.baseUrl}/workspaces/${workspaceId}/invitations`, {
        method: "POST",
        headers,
        body: JSON.stringify({ email }),
      })).rejects.toThrow();
      const workerExit = await Promise.race([
        interruptedWorker.exit,
        shortDelay(10_000).then(() => null),
      ]);
      expect(workerExit).toMatchObject({ code: null, signal: "SIGKILL" });

      const [savedInvitation] = await db.select().from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, workspaceId),
          eq(vendorWatchInvitationsTable.email, email),
        ));
      expect(savedInvitation).toBeDefined();
      expect(savedInvitation).toMatchObject({
        deliveryAttemptedAt: null,
        deliveryUnknown: false,
      });
      expect(savedInvitation?.tokenHash).toEqual(expect.any(String));
      expect(mocks.sendInvitation).not.toHaveBeenCalled();

      expect(await recoverUnsentWorkspaceInvitationsBatch(workspaceId)).toBe(1);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(1);
      const sentInput = mocks.sendInvitation.mock.calls[0]?.[0];
      expect(sentInput).toMatchObject({
        to: email,
        workspaceName: "Interrupted invitation delivery",
      });
      const recoveredToken = new URLSearchParams(
        new URL(sentInput!.invitationUrl).hash.slice(1),
      ).get("token");
      expect(recoveredToken).toBeTruthy();
      expect(hashWorkspaceInvitationToken(recoveredToken!)).not.toBe(savedInvitation?.tokenHash);

      const [recoveredInvitation] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, savedInvitation!.id));
      expect(recoveredInvitation).toMatchObject({
        deliveryAttemptedAt: expect.any(Date),
        deliveryUnknown: false,
        tokenHash: hashWorkspaceInvitationToken(recoveredToken!),
      });

      const duplicateResponse = await fetch(invitationPath, {
        method: "POST",
        headers,
        body: JSON.stringify({ email }),
      });
      expect(duplicateResponse.status).toBe(409);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(1);
      const [invitationAfterDuplicate] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, savedInvitation!.id));
      expect(invitationAfterDuplicate?.tokenHash).toBe(recoveredInvitation?.tokenHash);
    } finally {
      mocks.sendInvitation.mockClear();
      if (
        interruptedWorker &&
        interruptedWorker.child.exitCode === null &&
        interruptedWorker.child.signalCode === null
      ) {
        await stopInvitationServerWorker(interruptedWorker);
      }
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("recovers only valid, unattempted invitations and stays within the batch limit", async () => {
    const workspaceId = `workspace-regression-invitation-recovery-filter-${runId}`;
    const actorUserId = `workspace-regression-invitation-recovery-filter-admin-${runId}`;
    const now = new Date();
    const candidateIds = {
      valid: `invitation-recovery-valid-${runId}`,
      attempted: `invitation-recovery-attempted-${runId}`,
      rejected: `invitation-recovery-rejected-${runId}`,
      accepted: `invitation-recovery-accepted-${runId}`,
      revoked: `invitation-recovery-revoked-${runId}`,
      expired: `invitation-recovery-expired-${runId}`,
      ambiguous: `invitation-recovery-ambiguous-${runId}`,
    };
    const tokenHash = (id: string) => hashWorkspaceInvitationToken(`initial-${id}`);
    mocks.sendInvitation.mockClear();
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Invitation recovery filtering",
        createdBy: "test",
      });
      await db.insert(vendorWatchInvitationsTable).values([
        {
          id: candidateIds.valid,
          workspaceId,
          email: `valid-${runId}@example.com`,
          tokenHash: tokenHash(candidateIds.valid),
          expiresAt: new Date(now.getTime() + 60_000),
          actorUserId,
          deliveryAttemptedAt: null,
          createdAt: new Date(now.getTime() - 5_000),
        },
        {
          id: candidateIds.attempted,
          workspaceId,
          email: `attempted-${runId}@example.com`,
          tokenHash: tokenHash(candidateIds.attempted),
          expiresAt: new Date(now.getTime() + 60_000),
          actorUserId,
          deliveryAttemptedAt: now,
        },
        {
          id: candidateIds.rejected,
          workspaceId,
          email: `rejected-${runId}@example.com`,
          tokenHash: tokenHash(candidateIds.rejected),
          expiresAt: new Date(now.getTime() + 60_000),
          actorUserId,
          deliveryAttemptedAt: null,
          deliveryRejectedAt: now,
        },
        {
          id: candidateIds.accepted,
          workspaceId,
          email: `accepted-${runId}@example.com`,
          tokenHash: tokenHash(candidateIds.accepted),
          expiresAt: new Date(now.getTime() + 60_000),
          actorUserId,
          deliveryAttemptedAt: null,
          acceptedAt: now,
        },
        {
          id: candidateIds.revoked,
          workspaceId,
          email: `revoked-${runId}@example.com`,
          tokenHash: tokenHash(candidateIds.revoked),
          expiresAt: new Date(now.getTime() + 60_000),
          actorUserId,
          deliveryAttemptedAt: null,
          revokedAt: now,
        },
        {
          id: candidateIds.expired,
          workspaceId,
          email: `expired-${runId}@example.com`,
          tokenHash: tokenHash(candidateIds.expired),
          expiresAt: new Date(now.getTime() - 60_000),
          actorUserId,
          deliveryAttemptedAt: null,
        },
        {
          id: candidateIds.ambiguous,
          workspaceId,
          email: `ambiguous-${runId}@example.com`,
          tokenHash: tokenHash(candidateIds.ambiguous),
          expiresAt: new Date(now.getTime() + 60_000),
          actorUserId,
          deliveryAttemptedAt: now,
          deliveryUnknown: true,
        },
        ...Array.from({ length: UNSENT_INVITATION_RECOVERY_BATCH_SIZE }, (_, index) => ({
          id: `invitation-recovery-overflow-${runId}-${index}`,
          workspaceId,
          email: `overflow-${runId}-${index}@example.com`,
          tokenHash: tokenHash(`overflow-${index}`),
          expiresAt: new Date(now.getTime() + 60_000),
          actorUserId,
          deliveryAttemptedAt: null,
        })),
      ]);

      expect(await recoverUnsentWorkspaceInvitationsBatch(workspaceId))
        .toBe(UNSENT_INVITATION_RECOVERY_BATCH_SIZE);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(UNSENT_INVITATION_RECOVERY_BATCH_SIZE);
      const sentEmails = mocks.sendInvitation.mock.calls.map(([input]) => input.to);
      expect(sentEmails).toContain(`valid-${runId}@example.com`);
      const blockedEmails = [
        `attempted-${runId}@example.com`,
        `rejected-${runId}@example.com`,
        `accepted-${runId}@example.com`,
        `revoked-${runId}@example.com`,
        `expired-${runId}@example.com`,
        `ambiguous-${runId}@example.com`,
      ];
      for (const email of blockedEmails) expect(sentEmails).not.toContain(email);

      const recovered = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      const byId = new Map(recovered.map((invitation) => [invitation.id, invitation]));
      expect(byId.get(candidateIds.valid)).toMatchObject({
        deliveryAttemptedAt: expect.any(Date),
        deliveryUnknown: false,
        deliveryRejectedAt: null,
      });
      expect(byId.get(candidateIds.valid)?.tokenHash).not.toBe(tokenHash(candidateIds.valid));
      for (const id of Object.values(candidateIds).filter((id) => id !== candidateIds.valid)) {
        expect(byId.get(id)?.tokenHash).toBe(tokenHash(id));
      }
      const overflow = recovered.filter((invitation) => invitation.id.startsWith("invitation-recovery-overflow-"));
      expect(overflow.filter((invitation) => invitation.deliveryAttemptedAt !== null)).toHaveLength(
        UNSENT_INVITATION_RECOVERY_BATCH_SIZE - 1,
      );
      expect(overflow.filter((invitation) => invitation.deliveryAttemptedAt === null)).toHaveLength(1);
    } finally {
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("never retries rejected or ambiguous invitations from background recovery", async () => {
    const workspaceId = `workspace-regression-invitation-recovery-outcomes-${runId}`;
    const rejectedId = `invitation-recovery-rejected-outcome-${runId}`;
    const ambiguousId = `invitation-recovery-ambiguous-outcome-${runId}`;
    const now = new Date();
    mocks.sendInvitation.mockClear();
    mocks.sendInvitation
      .mockRejectedValueOnce(new EmailDeliveryError("Provider rejected invitation", "rejected"))
      .mockRejectedValueOnce(new EmailDeliveryError("Provider outcome unknown", "unknown"));
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Invitation recovery outcomes",
        createdBy: "test",
      });
      await db.insert(vendorWatchInvitationsTable).values([
        {
          id: rejectedId,
          workspaceId,
          email: `rejected-outcome-${runId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(`initial-${rejectedId}`),
          expiresAt: new Date(now.getTime() + 60_000),
          actorUserId: "test-admin",
          deliveryAttemptedAt: null,
          createdAt: new Date(now.getTime() - 5_000),
        },
        {
          id: ambiguousId,
          workspaceId,
          email: `ambiguous-outcome-${runId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(`initial-${ambiguousId}`),
          expiresAt: new Date(now.getTime() + 60_000),
          actorUserId: "test-admin",
          deliveryAttemptedAt: null,
        },
      ]);

      expect(await recoverUnsentWorkspaceInvitationsBatch(workspaceId)).toBe(0);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(2);
      const [rejected, ambiguous] = await Promise.all([
        db.select().from(vendorWatchInvitationsTable).where(eq(vendorWatchInvitationsTable.id, rejectedId)),
        db.select().from(vendorWatchInvitationsTable).where(eq(vendorWatchInvitationsTable.id, ambiguousId)),
      ]);
      expect(rejected[0]).toMatchObject({
        deliveryAttemptedAt: expect.any(Date),
        deliveryUnknown: false,
        deliveryRejectedAt: expect.any(Date),
      });
      expect(ambiguous[0]).toMatchObject({
        deliveryAttemptedAt: expect.any(Date),
        deliveryUnknown: true,
        deliveryRejectedAt: null,
      });

      expect(await recoverUnsentWorkspaceInvitationsBatch(workspaceId)).toBe(0);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(2);
    } finally {
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("removes an invitation after a provider-confirmed rejection so an administrator can retry", async () => {
    const email = `retry-invitation-${runId}@example.com`;
    const normalizedEmail = email.toLowerCase();
    const adminToken = createVendorWatchSessionToken({
      id: failedEmailInvitationAdminId,
      role: "admin",
      workspaceId: failedEmailInvitationWorkspaceId,
    });
    const invitationPath = `${baseUrl}/workspaces/${failedEmailInvitationWorkspaceId}/invitations`;
    const invite = () => fetch(invitationPath, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: approvedOrigin,
        "x-test-clerk-user": failedEmailInvitationAdminId,
        cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
      },
      body: JSON.stringify({ email }),
    });
    mocks.sendInvitation.mockClear();
    mocks.sendInvitation.mockRejectedValueOnce(
      new EmailDeliveryError("Email delivery failed", "rejected"),
    );
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: failedEmailInvitationWorkspaceId,
        name: "Failed email invitation retry",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: failedEmailInvitationWorkspaceId,
        userId: failedEmailInvitationAdminId,
        role: "admin",
        status: "active",
      });

      const failedResponse = await invite();
      expect(failedResponse.status).toBe(503);
      WorkspaceInvitationDeliveryRejected.parse(await failedResponse.json());
      const invitationsAfterFailure = await db.select().from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, failedEmailInvitationWorkspaceId),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${normalizedEmail}`,
          isNull(vendorWatchInvitationsTable.acceptedAt),
          isNull(vendorWatchInvitationsTable.revokedAt),
          gt(vendorWatchInvitationsTable.expiresAt, new Date()),
        ));
      expect(invitationsAfterFailure).toHaveLength(0);

      const retryResponse = await invite();
      expect(retryResponse.status).toBe(201);
      const createdInvitation = await retryResponse.json() as { id: string; email: string };
      expect(createdInvitation.email).toBe(normalizedEmail);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(2);
      expect(mocks.sendInvitation).toHaveBeenLastCalledWith(expect.objectContaining({
        to: normalizedEmail,
      }));

      const liveInvitationsAfterRetry = await db.select().from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, failedEmailInvitationWorkspaceId),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${normalizedEmail}`,
          isNull(vendorWatchInvitationsTable.acceptedAt),
          isNull(vendorWatchInvitationsTable.revokedAt),
          gt(vendorWatchInvitationsTable.expiresAt, new Date()),
        ));
      expect(liveInvitationsAfterRetry).toHaveLength(1);
      expect(liveInvitationsAfterRetry[0]?.id).toBe(createdInvitation.id);
    } finally {
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, failedEmailInvitationWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, failedEmailInvitationWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, failedEmailInvitationWorkspaceId));
    }
  });

  it("automatically clears a confirmed rejection after cleanup recovers without removing other delivery states", async () => {
    const email = `rejected-cleanup-retry-${runId}@example.com`;
    const adminToken = createVendorWatchSessionToken({
      id: rejectedCleanupFailureAdminId,
      role: "admin",
      workspaceId: rejectedCleanupFailureWorkspaceId,
    });
    const invitationPath = `${baseUrl}/workspaces/${rejectedCleanupFailureWorkspaceId}/invitations`;
    const headers = {
      "content-type": "application/json",
      origin: approvedOrigin,
      "x-test-clerk-user": rejectedCleanupFailureAdminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
    };
    const invite = () => fetch(invitationPath, {
      method: "POST",
      headers,
      body: JSON.stringify({ email }),
    });
    mocks.sendInvitation.mockClear();
    mocks.sendInvitation.mockRejectedValueOnce(
      new EmailDeliveryError("Email delivery failed", "rejected"),
    );
    let deleteSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: rejectedCleanupFailureWorkspaceId,
        name: "Rejected invitation cleanup failure",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: rejectedCleanupFailureWorkspaceId,
        userId: rejectedCleanupFailureAdminId,
        role: "admin",
        status: "active",
      });

      deleteSpy = vi.spyOn(db, "delete").mockImplementationOnce(() => {
        throw new Error("Simulated invitation cleanup failure");
      });
      const rejectedResponse = await invite();
      deleteSpy.mockRestore();
      deleteSpy = undefined;

      expect(rejectedResponse.status).toBe(503);
      const rejectedBody = WorkspaceInvitationDeliveryRejectedCleanupFailed.parse(
        await rejectedResponse.json(),
      );
      expect(rejectedBody.error).toContain("automatic cleanup is queued");
      expect(rejectedBody.error).toContain("may take time");
      expect(rejectedBody.error).toContain("Revoke the retained invitation");
      expect(rejectedBody.error).not.toContain("no invitation was retained");
      const [retainedInvitation] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, rejectedBody.invitationId));
      expect(retainedInvitation).toMatchObject({
        workspaceId: rejectedCleanupFailureWorkspaceId,
        email,
        deliveryUnknown: false,
        deliveryRejectedAt: expect.any(Date),
        acceptedAt: null,
        revokedAt: null,
      });

      const pendingResponse = await fetch(invitationPath, { headers });
      expect(pendingResponse.status).toBe(200);
      const pendingInvitations = ListWorkspaceInvitationsResponse.parse(await pendingResponse.json());
      const rejectedPendingInvitation = pendingInvitations.find(
        (pendingInvitation) => pendingInvitation.id === rejectedBody.invitationId,
      );
      expect(rejectedPendingInvitation).toMatchObject({
        deliveryUnknown: false,
        deliveryRejectedCleanupPending: true,
      });
      expect(rejectedPendingInvitation).not.toHaveProperty("deliveryRejectedAt");

      const blockedRetry = await invite();
      expect(blockedRetry.status).toBe(409);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(1);

      const futureRejectedAt = new Date(Date.now() + 60_000);
      const batchRows = Array.from(
        { length: REJECTED_INVITATION_CLEANUP_BATCH_SIZE + 1 },
        (_, index) => ({
          id: `rejected-cleanup-batch-${runId}-${index}`,
          workspaceId: rejectedCleanupFailureWorkspaceId,
          email: `rejected-cleanup-batch-${index}-${runId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(`rejected-cleanup-batch-${runId}-${index}`),
          expiresAt: new Date(Date.now() + 60 * 60_000),
          actorUserId: rejectedCleanupFailureAdminId,
          deliveryRejectedAt: futureRejectedAt,
        }),
      );
      const unknownInvitationId = `unknown-cleanup-protection-${runId}`;
      const deliveredInvitationId = `delivered-cleanup-protection-${runId}`;
      await db.insert(vendorWatchInvitationsTable).values([
        ...batchRows,
        {
          id: unknownInvitationId,
          workspaceId: rejectedCleanupFailureWorkspaceId,
          email: `unknown-cleanup-protection-${runId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(`unknown-cleanup-protection-${runId}`),
          expiresAt: new Date(Date.now() + 60 * 60_000),
          actorUserId: rejectedCleanupFailureAdminId,
          deliveryUnknown: true,
        },
        {
          id: deliveredInvitationId,
          workspaceId: rejectedCleanupFailureWorkspaceId,
          email: `delivered-cleanup-protection-${runId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(`delivered-cleanup-protection-${runId}`),
          expiresAt: new Date(Date.now() + 60 * 60_000),
          actorUserId: rejectedCleanupFailureAdminId,
        },
      ]);

      const firstCleanupCount = await cleanRejectedWorkspaceInvitationsBatch();
      expect(firstCleanupCount).toBe(REJECTED_INVITATION_CLEANUP_BATCH_SIZE);
      const [rejectedAfterCleanup] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, rejectedBody.invitationId));
      expect(rejectedAfterCleanup).toBeUndefined();
      const protectedInvitations = await db.select().from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, rejectedCleanupFailureWorkspaceId),
          sql`${vendorWatchInvitationsTable.id} in (${unknownInvitationId}, ${deliveredInvitationId})`,
        ));
      expect(protectedInvitations.map(({ id }) => id).sort()).toEqual([
        deliveredInvitationId,
        unknownInvitationId,
      ].sort());

      const secondCleanupCount = await cleanRejectedWorkspaceInvitationsBatch();
      expect(secondCleanupCount).toBe(2);

      const retryResponse = await invite();
      expect(retryResponse.status).toBe(201);
      const retriedInvitation = await retryResponse.json() as { id: string; email: string };
      expect(retriedInvitation.email).toBe(email);
      expect(retriedInvitation.id).not.toBe(rejectedBody.invitationId);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(2);
    } finally {
      deleteSpy?.mockRestore();
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, rejectedCleanupFailureWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, rejectedCleanupFailureWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, rejectedCleanupFailureWorkspaceId));
    }
  });

  it("retains an invitation after an ambiguous accepted send and prevents a duplicate email", async () => {
    const email = `${ambiguousEmailInvitationInviteeId}@example.com`;
    const adminToken = createVendorWatchSessionToken({
      id: ambiguousEmailInvitationAdminId,
      role: "admin",
      workspaceId: ambiguousEmailInvitationWorkspaceId,
    });
    const invite = () => fetch(
      `${baseUrl}/workspaces/${ambiguousEmailInvitationWorkspaceId}/invitations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": ambiguousEmailInvitationAdminId,
          cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
        },
        body: JSON.stringify({ email }),
      },
    );
    let acceptedInvitationUrl: string | undefined;
    mocks.sendInvitation.mockClear();
    mocks.sendInvitation.mockImplementationOnce(async (input) => {
      acceptedInvitationUrl = input.invitationUrl;
      throw new EmailDeliveryError("Provider accepted the email but confirmation timed out", "unknown");
    });
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: ambiguousEmailInvitationWorkspaceId,
        name: "Ambiguous email invitation",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: ambiguousEmailInvitationWorkspaceId,
        userId: ambiguousEmailInvitationAdminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: ambiguousEmailInvitationWorkspaceId,
        userId: ambiguousEmailInvitationObserverAdminId,
        role: "admin",
        status: "active",
      });

      const uncertainResponse = await invite();
      expect(uncertainResponse.status).toBe(503);
      const uncertainBody = WorkspaceInvitationDeliveryUnknown.parse(await uncertainResponse.json());
      expect(acceptedInvitationUrl).toBeDefined();
      const acceptedToken = new URLSearchParams(
        new URL(acceptedInvitationUrl!).hash.slice(1),
      ).get("token");
      expect(acceptedToken).toBeTruthy();

      const [retainedInvitation] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, uncertainBody.invitationId));
      expect(retainedInvitation).toBeDefined();
      expect(retainedInvitation?.tokenHash).toBe(hashWorkspaceInvitationToken(acceptedToken!));
      expect(retainedInvitation?.deliveryAttemptedAt).toEqual(expect.any(Date));
      expect(retainedInvitation?.deliveryUnknown).toBe(true);

      const observerAdminToken = createVendorWatchSessionToken({
        id: ambiguousEmailInvitationObserverAdminId,
        role: "admin",
        workspaceId: ambiguousEmailInvitationWorkspaceId,
      });
      const observerList = await fetch(
        `${baseUrl}/workspaces/${ambiguousEmailInvitationWorkspaceId}/invitations`,
        {
          headers: {
            "x-test-clerk-user": ambiguousEmailInvitationObserverAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(observerAdminToken)}`,
          },
        },
      );
      expect(observerList.status).toBe(200);
      expect(await observerList.json()).toEqual([
        expect.objectContaining({
          id: uncertainBody.invitationId,
          email,
          deliveryUnknown: true,
        }),
      ]);

      const retryResponse = await invite();
      expect(retryResponse.status).toBe(409);
      expect(await retryResponse.json()).toMatchObject({
        existingInvitationId: uncertainBody.invitationId,
      });
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(1);

      const [retainedInvitationAfterRetry] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, uncertainBody.invitationId));
      expect(retainedInvitationAfterRetry?.tokenHash).toBe(retainedInvitation?.tokenHash);
      expect(retainedInvitationAfterRetry?.deliveryUnknown).toBe(true);

      const revoke = await fetch(
        `${baseUrl}/workspaces/${ambiguousEmailInvitationWorkspaceId}/invitations/${uncertainBody.invitationId}`,
        {
          method: "DELETE",
          headers: {
            origin: approvedOrigin,
            "x-test-clerk-user": ambiguousEmailInvitationAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
          },
        },
      );
      expect(revoke.status).toBe(204);

      const historyResponse = await fetch(
        `${baseUrl}/workspaces/${ambiguousEmailInvitationWorkspaceId}/invitations/history`,
        {
          headers: {
            "x-test-clerk-user": ambiguousEmailInvitationObserverAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(observerAdminToken)}`,
          },
        },
      );
      expect(historyResponse.status).toBe(200);
      const historyPage = ListWorkspaceInvitationHistoryResponse.parse(await historyResponse.json());
      expect(historyPage.nextCursor).toBeNull();
      expect(historyPage.items).toEqual([
        expect.objectContaining({
          id: uncertainBody.invitationId,
          workspaceId: ambiguousEmailInvitationWorkspaceId,
          email,
          status: "revoked",
          deliveryUnknown: true,
          actorUserId: ambiguousEmailInvitationAdminId,
          acceptedAt: null,
          acceptedBy: null,
          revokedAt: expect.any(Date),
          revokedBy: ambiguousEmailInvitationAdminId,
        }),
      ]);

      let replacementInvitationUrl: string | undefined;
      mocks.sendInvitation.mockImplementationOnce(async (input) => {
        replacementInvitationUrl = input.invitationUrl;
        return { id: "mock-replacement-invitation-email" };
      });
      const replacementResponse = await invite();
      expect(replacementResponse.status).toBe(201);
      const replacementInvitation = await replacementResponse.json() as {
        id: string;
        deliveryUnknown: boolean;
      };
      expect(replacementInvitation.id).not.toBe(uncertainBody.invitationId);
      expect(replacementInvitation.deliveryUnknown).toBe(false);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(2);

      const replacementToken = new URLSearchParams(
        new URL(replacementInvitationUrl!).hash.slice(1),
      ).get("token");
      expect(replacementToken).toBeTruthy();

      const revokedAcceptance = await fetch(`${baseUrl}/workspace-invitations/accept`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": ambiguousEmailInvitationInviteeId,
        },
        body: JSON.stringify({ token: acceptedToken }),
      });
      expect(revokedAcceptance.status).toBe(409);
      await expect(revokedAcceptance.json()).resolves.toMatchObject({
        code: "INVITATION_UNAVAILABLE",
      });

      const acceptance = await fetch(`${baseUrl}/workspace-invitations/accept`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": ambiguousEmailInvitationInviteeId,
        },
        body: JSON.stringify({ token: replacementToken }),
      });
      expect(acceptance.status).toBe(200);
    } finally {
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, ambiguousEmailInvitationWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, ambiguousEmailInvitationWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, ambiguousEmailInvitationWorkspaceId));
    }
  });

  it("lets a verified invitee accept an invitation after email delivery becomes uncertain", async () => {
    const email = `${acceptedUncertainInvitationInviteeId}@example.com`;
    const adminToken = createVendorWatchSessionToken({
      id: acceptedUncertainInvitationAdminId,
      role: "admin",
      workspaceId: acceptedUncertainInvitationWorkspaceId,
    });
    const observerAdminToken = createVendorWatchSessionToken({
      id: acceptedUncertainInvitationObserverAdminId,
      role: "admin",
      workspaceId: acceptedUncertainInvitationWorkspaceId,
    });
    let acceptedInvitationUrl: string | undefined;
    mocks.sendInvitation.mockClear();
    mocks.sendInvitation.mockImplementationOnce(async (input) => {
      acceptedInvitationUrl = input.invitationUrl;
      throw new EmailDeliveryError("Provider accepted the email but confirmation timed out", "unknown");
    });
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: acceptedUncertainInvitationWorkspaceId,
        name: "Accepted uncertain invitation",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId: acceptedUncertainInvitationWorkspaceId,
          userId: acceptedUncertainInvitationAdminId,
          role: "admin",
          status: "active",
        },
        {
          workspaceId: acceptedUncertainInvitationWorkspaceId,
          userId: acceptedUncertainInvitationObserverAdminId,
          role: "admin",
          status: "active",
        },
      ]);

      const invitationResponse = await fetch(
        `${baseUrl}/workspaces/${acceptedUncertainInvitationWorkspaceId}/invitations`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: approvedOrigin,
            "x-test-clerk-user": acceptedUncertainInvitationAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
          },
          body: JSON.stringify({ email }),
        },
      );
      expect(invitationResponse.status).toBe(503);
      const uncertainInvitation = WorkspaceInvitationDeliveryUnknown.parse(
        await invitationResponse.json(),
      );
      expect(acceptedInvitationUrl).toBeDefined();
      const token = new URLSearchParams(
        new URL(acceptedInvitationUrl!).hash.slice(1),
      ).get("token");
      expect(token).toBeTruthy();

      const [retainedInvitation] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, uncertainInvitation.invitationId));
      expect(retainedInvitation?.tokenHash).toBe(hashWorkspaceInvitationToken(token!));
      expect(retainedInvitation?.deliveryUnknown).toBe(true);

      const acceptanceResponse = await fetch(`${baseUrl}/workspace-invitations/accept`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": acceptedUncertainInvitationInviteeId,
        },
        body: JSON.stringify({ token }),
      });
      expect(acceptanceResponse.status).toBe(200);

      const [membership] = await db.select().from(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.workspaceId, acceptedUncertainInvitationWorkspaceId),
          eq(vendorWatchMembersTable.userId, acceptedUncertainInvitationInviteeId),
        ));
      expect(membership).toMatchObject({
        workspaceId: acceptedUncertainInvitationWorkspaceId,
        userId: acceptedUncertainInvitationInviteeId,
        role: "member",
        status: "active",
      });

      const historyResponse = await fetch(
        `${baseUrl}/workspaces/${acceptedUncertainInvitationWorkspaceId}/invitations/history`,
        {
          headers: {
            "x-test-clerk-user": acceptedUncertainInvitationObserverAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(observerAdminToken)}`,
          },
        },
      );
      expect(historyResponse.status).toBe(200);
      const historyPage = ListWorkspaceInvitationHistoryResponse.parse(
        await historyResponse.json(),
      );
      expect(historyPage.nextCursor).toBeNull();
      expect(historyPage.items).toEqual([
        expect.objectContaining({
          id: uncertainInvitation.invitationId,
          workspaceId: acceptedUncertainInvitationWorkspaceId,
          email,
          status: "accepted",
          deliveryUnknown: true,
          actorUserId: acceptedUncertainInvitationAdminId,
          acceptedAt: expect.any(Date),
          acceptedBy: acceptedUncertainInvitationInviteeId,
          revokedAt: null,
          revokedBy: null,
        }),
      ]);
    } finally {
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, acceptedUncertainInvitationWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, acceptedUncertainInvitationWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, acceptedUncertainInvitationWorkspaceId));
    }
  });

  it("allows any verified account email to accept an invitation, but rejects unverified or unrelated addresses", async () => {
    const workspaceId = `workspace-regression-secondary-email-${runId}`;
    const invitationId = `secondary-email-invitation-${runId}`;
    const invitationEmail = `Secondary-Invite-${runId}@Example.com`;
    const invitationToken = `secondary-email-token-${runId}-long-enough`;
    const unverifiedUserId = `secondary-email-unverified-${runId}`;
    const unrelatedUserId = `secondary-email-unrelated-${runId}`;
    const verifiedUserId = `secondary-email-verified-${runId}`;
    const previousGetUser = mocks.getUser.getMockImplementation();
    const acceptAs = (userId: string) => fetch(`${baseUrl}/workspace-invitations/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: approvedOrigin,
        "x-test-clerk-user": userId,
      },
      body: JSON.stringify({ token: invitationToken }),
    });

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Secondary verified email invitation",
        createdBy: "test",
      });
      await db.insert(vendorWatchInvitationsTable).values({
        id: invitationId,
        workspaceId,
        email: `  ${invitationEmail.toUpperCase()}  `,
        tokenHash: hashWorkspaceInvitationToken(invitationToken),
        expiresAt: new Date(Date.now() + 60_000),
        actorUserId: "test-inviter",
      });

      mocks.getUser
        .mockImplementationOnce(async () => ({
          id: unverifiedUserId,
          emailAddresses: [
            {
              emailAddress: `${unverifiedUserId}@example.com`,
              verification: { status: "verified" },
            },
            {
              emailAddress: invitationEmail,
              verification: { status: "unverified" },
            },
          ],
        }))
        .mockImplementationOnce(async () => ({
          id: unrelatedUserId,
          emailAddresses: [{
            emailAddress: `${unrelatedUserId}@example.com`,
            verification: { status: "verified" },
          }],
        }))
        .mockImplementationOnce(async () => ({
          id: verifiedUserId,
          emailAddresses: [
            {
              emailAddress: `${verifiedUserId}@example.com`,
              verification: { status: "verified" },
            },
            {
              emailAddress: `  ${invitationEmail.toLowerCase()}  `,
              verification: { status: "verified" },
            },
          ],
        }));

      const unverifiedAcceptance = await acceptAs(unverifiedUserId);
      expect(unverifiedAcceptance.status).toBe(403);
      await expect(unverifiedAcceptance.json()).resolves.toMatchObject({
        code: "INVITATION_EMAIL_UNVERIFIED",
      });
      const unrelatedAcceptance = await acceptAs(unrelatedUserId);
      expect(unrelatedAcceptance.status).toBe(409);
      await expect(unrelatedAcceptance.json()).resolves.toMatchObject({
        code: "INVITATION_EMAIL_MISMATCH",
      });
      const verifiedSecondaryAcceptance = await acceptAs(verifiedUserId);
      expect(verifiedSecondaryAcceptance.status).toBe(200);

      const [acceptedInvitation] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, invitationId));
      expect(acceptedInvitation).toMatchObject({
        acceptedBy: verifiedUserId,
        email: `  ${invitationEmail.toUpperCase()}  `,
      });
      const [membership] = await db.select().from(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.workspaceId, workspaceId),
          eq(vendorWatchMembersTable.userId, verifiedUserId),
        ));
      expect(membership).toMatchObject({
        workspaceId,
        userId: verifiedUserId,
        role: "member",
        status: "active",
      });
    } finally {
      if (previousGetUser) mocks.getUser.mockImplementation(previousGetUser);
      else mocks.getUser.mockReset();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("prevents duplicate pending invitations by normalized email without crossing workspace or history boundaries", async () => {
    const adminToken = createVendorWatchSessionToken({
      id: duplicateInvitationAdminId,
      role: "admin",
      workspaceId: duplicateInvitationWorkspaceId,
    });
    const invitationPath = `${baseUrl}/workspaces/${duplicateInvitationWorkspaceId}/invitations`;
    const invite = (email: string) => fetch(invitationPath, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: approvedOrigin,
        "x-test-clerk-user": duplicateInvitationAdminId,
        cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
      },
      body: JSON.stringify({ email }),
    });
    const duplicateEmail = `MixedCase-${runId}@example.com`;
    const crossWorkspaceEmail = `other-workspace-${runId}@example.com`;
    const acceptedEmail = `accepted-${runId}@example.com`;
    const revokedEmail = `revoked-${runId}@example.com`;
    const expiredEmail = `expired-${runId}@example.com`;
    const memberEmail = `${duplicateInvitationMemberId}@example.com`;
    const concurrentEmail = `concurrent-${runId}@example.com`;
    const pendingToken = `duplicate-pending-token-${runId}`;
    const otherWorkspaceToken = `duplicate-other-token-${runId}`;
    const acceptedToken = `duplicate-accepted-token-${runId}`;
    const revokedToken = `duplicate-revoked-token-${runId}`;
    const expiredToken = `duplicate-expired-token-${runId}`;
    const acceptedAt = new Date();
    const revokedAt = new Date();
    mocks.sendInvitation.mockClear();
    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        {
          id: duplicateInvitationWorkspaceId,
          name: "Duplicate invitation target",
          createdBy: "test",
        },
        {
          id: duplicateInvitationOtherWorkspaceId,
          name: "Duplicate invitation isolation",
          createdBy: "test",
        },
      ]);
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId: duplicateInvitationWorkspaceId,
          userId: duplicateInvitationAdminId,
          role: "admin",
          status: "active",
        },
        {
          workspaceId: duplicateInvitationWorkspaceId,
          userId: duplicateInvitationMemberId,
          role: "member",
          status: "active",
        },
      ]);
      await db.insert(vendorWatchInvitationsTable).values([
        {
          id: `duplicate-pending-${runId}`,
          workspaceId: duplicateInvitationWorkspaceId,
          email: ` ${duplicateEmail.toUpperCase()} `,
          tokenHash: hashWorkspaceInvitationToken(pendingToken),
          expiresAt: new Date(Date.now() + 60_000),
          actorUserId: duplicateInvitationAdminId,
        },
        {
          id: `duplicate-other-workspace-${runId}`,
          workspaceId: duplicateInvitationOtherWorkspaceId,
          email: crossWorkspaceEmail,
          tokenHash: hashWorkspaceInvitationToken(otherWorkspaceToken),
          expiresAt: new Date(Date.now() + 60_000),
          actorUserId: duplicateInvitationAdminId,
        },
        {
          id: `duplicate-accepted-${runId}`,
          workspaceId: duplicateInvitationWorkspaceId,
          email: acceptedEmail,
          tokenHash: hashWorkspaceInvitationToken(acceptedToken),
          expiresAt: new Date(Date.now() + 60_000),
          actorUserId: duplicateInvitationAdminId,
          acceptedAt,
          acceptedBy: duplicateInvitationMemberId,
        },
        {
          id: `duplicate-revoked-${runId}`,
          workspaceId: duplicateInvitationWorkspaceId,
          email: revokedEmail,
          tokenHash: hashWorkspaceInvitationToken(revokedToken),
          expiresAt: new Date(Date.now() + 60_000),
          actorUserId: duplicateInvitationAdminId,
          revokedAt,
          revokedBy: duplicateInvitationAdminId,
        },
        {
          id: `duplicate-expired-${runId}`,
          workspaceId: duplicateInvitationWorkspaceId,
          email: expiredEmail,
          tokenHash: hashWorkspaceInvitationToken(expiredToken),
          expiresAt: new Date(Date.now() - 60_000),
          actorUserId: duplicateInvitationAdminId,
        },
      ]);

      const duplicate = await invite(duplicateEmail.toLowerCase());
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({
        error: "A pending invitation already exists for this email in this workspace",
        existingInvitationId: `duplicate-pending-${runId}`,
        expiresAt: expect.any(String),
      });
      expect(mocks.sendInvitation).not.toHaveBeenCalled();
      const duplicateRows = await db.select().from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, duplicateInvitationWorkspaceId),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${duplicateEmail.toLowerCase()}`,
        ));
      expect(duplicateRows).toHaveLength(1);

      for (const email of [
        crossWorkspaceEmail,
        acceptedEmail,
        revokedEmail,
        expiredEmail,
        memberEmail,
      ]) {
        const response = await invite(email);
        expect(response.status).toBe(201);
      }

      const [memberAfterInvites] = await db.select().from(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.workspaceId, duplicateInvitationWorkspaceId),
          eq(vendorWatchMembersTable.userId, duplicateInvitationMemberId),
        ));
      expect(memberAfterInvites).toMatchObject({
        role: "member",
        status: "active",
      });
      const [acceptedInvitationAfterInvites] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, `duplicate-accepted-${runId}`));
      expect(acceptedInvitationAfterInvites?.acceptedAt).toEqual(acceptedAt);
      const [otherWorkspaceInvitationAfterInvites] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, `duplicate-other-workspace-${runId}`));
      expect(otherWorkspaceInvitationAfterInvites).toMatchObject({
        workspaceId: duplicateInvitationOtherWorkspaceId,
        acceptedAt: null,
        revokedAt: null,
      });

      const concurrentResponses = await Promise.all([
        invite(concurrentEmail),
        invite(concurrentEmail.toUpperCase()),
      ]);
      expect(concurrentResponses.map((response) => response.status).sort()).toEqual([201, 409]);
      const concurrentRows = await db.select().from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, duplicateInvitationWorkspaceId),
          sql`lower(${vendorWatchInvitationsTable.email}) = ${concurrentEmail}`,
          isNull(vendorWatchInvitationsTable.acceptedAt),
          isNull(vendorWatchInvitationsTable.revokedAt),
          gt(vendorWatchInvitationsTable.expiresAt, new Date()),
        ));
      expect(concurrentRows).toHaveLength(1);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(6);
    } finally {
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, duplicateInvitationWorkspaceId));
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, duplicateInvitationOtherWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, duplicateInvitationWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, duplicateInvitationWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, duplicateInvitationOtherWorkspaceId));
    }
  });

  it("serializes normalized invitation requests across independent API server processes", async () => {
    const email = `Cross-Process-${runId}@Example.com`;
    const normalizedEmail = email.trim().toLowerCase();
    const token = createVendorWatchSessionToken({
      id: crossProcessInvitationAdminId,
      role: "admin",
      workspaceId: crossProcessInvitationWorkspaceId,
    });
    const workers: InvitationServerWorker[] = [];

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: crossProcessInvitationWorkspaceId,
        name: "Cross-process invitation regression",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: crossProcessInvitationWorkspaceId,
        userId: crossProcessInvitationAdminId,
        role: "admin",
        status: "active",
      });

      workers.push(startInvitationServerWorker(await reserveLocalPort()));
      workers.push(startInvitationServerWorker(await reserveLocalPort()));
      await Promise.all(workers.map(waitForInvitationServer));

      const invite = (worker: InvitationServerWorker, inviteEmail: string) =>
        fetch(`${worker.baseUrl}/workspaces/${crossProcessInvitationWorkspaceId}/invitations`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: approvedOrigin,
            "x-test-clerk-user": crossProcessInvitationAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(token)}`,
          },
          body: JSON.stringify({ email: inviteEmail }),
        });
      const responses = await Promise.all([
        invite(workers[0]!, email),
        invite(workers[1]!, email.toUpperCase()),
      ]);
      const responseBodies = await Promise.all(responses.map((response) => response.json()));
      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);

      const createdIndex = responses.findIndex((response) => response.status === 201);
      const created = responseBodies[createdIndex] as { id: string; email: string };
      const conflict = responseBodies[1 - createdIndex] as {
        error: string;
        existingInvitationId: string;
        expiresAt: string;
      };
      expect(created.email).toBe(normalizedEmail);
      expect(conflict).toMatchObject({
        error: "A pending invitation already exists for this email in this workspace",
        existingInvitationId: created.id,
        expiresAt: expect.any(String),
      });

      const emailMetrics = await Promise.all(workers.map(async (worker) => {
        const response = await fetch(`${worker.baseUrl}/__worker/metrics`);
        expect(response.ok).toBe(true);
        return response.json() as Promise<{ invitationEmails: string[] }>;
      }));
      expect(emailMetrics.flatMap(({ invitationEmails }) => invitationEmails)).toEqual([
        normalizedEmail,
      ]);

      const liveInvitations = await db.select().from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, crossProcessInvitationWorkspaceId),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${normalizedEmail}`,
          isNull(vendorWatchInvitationsTable.acceptedAt),
          isNull(vendorWatchInvitationsTable.revokedAt),
          gt(vendorWatchInvitationsTable.expiresAt, new Date()),
        ));
      expect(liveInvitations).toHaveLength(1);
      expect(liveInvitations[0]?.id).toBe(created.id);
    } finally {
      const shutdownResults = await Promise.allSettled(
        workers.map(stopInvitationServerWorker),
      );
      const shutdownFailure = shutdownResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, crossProcessInvitationWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, crossProcessInvitationWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, crossProcessInvitationWorkspaceId));
      if (shutdownFailure) throw shutdownFailure.reason;
    }
  });

  it("keeps a normal invitation and expired replacement race safe across API server processes", async () => {
    const workspaceId = `workspace-regression-cross-process-replacement-${runId}`;
    const adminId = `workspace-regression-cross-process-replacement-admin-${runId}`;
    const email = `Cross-Process-Replacement-${runId}@Example.com`;
    const normalizedEmail = email.trim().toLowerCase();
    const expiredInvitationId = `cross-process-expired-invitation-${runId}`;
    const token = createVendorWatchSessionToken({
      id: adminId,
      role: "admin",
      workspaceId,
    });
    const workers: InvitationServerWorker[] = [];

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Cross-process invitation replacement race",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchInvitationsTable).values({
        id: expiredInvitationId,
        workspaceId,
        email: normalizedEmail,
        tokenHash: hashWorkspaceInvitationToken(
          `cross-process-expired-token-${runId}-long-enough`,
        ),
        expiresAt: new Date(Date.now() - 60_000),
        actorUserId: adminId,
      });

      workers.push(startInvitationServerWorker(await reserveLocalPort()));
      workers.push(startInvitationServerWorker(await reserveLocalPort()));
      await Promise.all(workers.map(waitForInvitationServer));

      const invite = (
        worker: InvitationServerWorker,
        body: { email: string; replacesInvitationId?: string },
      ) => fetch(`${worker.baseUrl}/workspaces/${workspaceId}/invitations`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": adminId,
          cookie: `vendor_watch_active_workspace=${encodeURIComponent(token)}`,
        },
        body: JSON.stringify(body),
      });
      const responses = await Promise.all([
        invite(workers[0]!, { email: `  ${email.toUpperCase()}  ` }),
        invite(workers[1]!, { email, replacesInvitationId: expiredInvitationId }),
      ]);
      const responseBodies = await Promise.all(responses.map((response) => response.json()));
      expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);

      const createdIndex = responses.findIndex(({ status }) => status === 201);
      const created = responseBodies[createdIndex] as { id: string; email: string };
      const conflict = responseBodies[1 - createdIndex] as {
        error: string;
        existingInvitationId: string;
      };
      const successfulRequestWasReplacement = createdIndex === 1;
      expect(created.email).toBe(normalizedEmail);
      expect(conflict).toMatchObject({
        error: "A pending invitation already exists for this email in this workspace",
        existingInvitationId: created.id,
      });

      const emailMetrics = await Promise.all(workers.map(async (worker) => {
        const response = await fetch(`${worker.baseUrl}/__worker/metrics`);
        expect(response.ok).toBe(true);
        return response.json() as Promise<{ invitationEmails: string[] }>;
      }));
      expect(emailMetrics.flatMap(({ invitationEmails }) => invitationEmails)).toEqual([
        normalizedEmail,
      ]);

      const storedInvitations = await db.select().from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, workspaceId),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${normalizedEmail}`,
        ));
      expect(storedInvitations).toHaveLength(2);
      const sourceInvitation = storedInvitations.find(({ id }) => id === expiredInvitationId);
      const createdInvitation = storedInvitations.find(({ id }) => id === created.id);
      expect(sourceInvitation).toMatchObject({
        id: expiredInvitationId,
        replacesInvitationId: null,
      });
      expect(sourceInvitation!.expiresAt.getTime()).toBeLessThan(Date.now());
      expect(createdInvitation).toMatchObject({
        id: created.id,
        workspaceId,
        email: normalizedEmail,
        actorUserId: adminId,
        replacesInvitationId: successfulRequestWasReplacement ? expiredInvitationId : null,
        acceptedAt: null,
        revokedAt: null,
      });
      expect(createdInvitation!.expiresAt.getTime()).toBeGreaterThan(Date.now());
    } finally {
      const shutdownResults = await Promise.allSettled(
        workers.map(stopInvitationServerWorker),
      );
      const shutdownFailure = shutdownResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      if (shutdownFailure) throw shutdownFailure.reason;
    }
  });

  it("lists active pending invitations and rejects a revoked token without changing existing membership", async () => {
    const revokedToken = `revoked-invitation-token-${runId}-long-enough`;
    const acceptedHistoryToken = `accepted-history-token-${runId}-long-enough`;
    const revokedHistoryToken = `revoked-history-token-${runId}-long-enough`;
    const activeToken = createVendorWatchSessionToken({
      id: invitationAdminId,
      role: "admin",
      workspaceId: invitationAdminWorkspaceId,
    });
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: invitationAdminWorkspaceId,
        name: "Invitation listing and revocation test",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId: invitationAdminWorkspaceId,
          userId: invitationAdminId,
          role: "admin",
          status: "active",
        },
        {
          workspaceId: invitationAdminWorkspaceId,
          userId: revokedInviteeId,
          role: "member",
          status: "active",
        },
      ]);
      const invitations = await db.insert(vendorWatchInvitationsTable).values([
        {
          id: `invitation-pending-${runId}`,
          workspaceId: invitationAdminWorkspaceId,
          email: `${revokedInviteeId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(revokedToken),
          expiresAt: new Date(Date.now() + 60_000),
          actorUserId: invitationAdminId,
        },
        {
          id: `invitation-accepted-${runId}`,
          workspaceId: invitationAdminWorkspaceId,
          email: `accepted-${runId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(acceptedHistoryToken),
          expiresAt: new Date(Date.now() + 60_000),
          actorUserId: invitationAdminId,
          deliveryUnknown: true,
          acceptedAt: new Date(),
          acceptedBy: invitationMemberId,
        },
        {
          id: `invitation-revoked-${runId}`,
          workspaceId: invitationAdminWorkspaceId,
          email: `revoked-${runId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(revokedHistoryToken),
          expiresAt: new Date(Date.now() + 60_000),
          actorUserId: invitationAdminId,
          deliveryUnknown: true,
          revokedAt: new Date(),
          revokedBy: invitationAdminId,
        },
        {
          id: `invitation-expired-${runId}`,
          workspaceId: invitationAdminWorkspaceId,
          email: `expired-${runId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(`expired-token-${runId}`),
          expiresAt: new Date(Date.now() - 60_000),
          actorUserId: invitationAdminId,
        },
      ]).returning();
      const pendingInvitation = invitations.find(({ id }) => id === `invitation-pending-${runId}`);
      const expiredInvitation = invitations.find(({ id }) => id === `invitation-expired-${runId}`);

      const list = await fetch(
        `${baseUrl}/workspaces/${invitationAdminWorkspaceId}/invitations`,
        {
          headers: {
            "x-test-clerk-user": invitationAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(activeToken)}`,
          },
        },
      );
      expect(list.status).toBe(200);
      const listedInvitations = await list.json();
      expect(listedInvitations).toHaveLength(1);
      expect(listedInvitations[0]).toMatchObject({
        id: pendingInvitation!.id,
        email: `${revokedInviteeId}@example.com`,
        expiresAt: expect.any(String),
        deliveryUnknown: false,
      });
      expect(listedInvitations[0]).not.toHaveProperty("tokenHash");

      const expiredRevoke = await fetch(
        `${baseUrl}/workspaces/${invitationAdminWorkspaceId}/invitations/${expiredInvitation!.id}`,
        {
          method: "DELETE",
          headers: {
            origin: approvedOrigin,
            "x-test-clerk-user": invitationAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(activeToken)}`,
          },
        },
      );
      expect(expiredRevoke.status).toBe(409);
      expect(await expiredRevoke.json()).toMatchObject({
        error: expect.stringContaining("expired"),
      });

      const revoke = await fetch(
        `${baseUrl}/workspaces/${invitationAdminWorkspaceId}/invitations/${pendingInvitation!.id}`,
        {
          method: "DELETE",
          headers: {
            origin: approvedOrigin,
            "x-test-clerk-user": invitationAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(activeToken)}`,
          },
        },
      );
      expect(revoke.status).toBe(204);

      const acceptance = await fetch(`${baseUrl}/workspace-invitations/accept`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": revokedInviteeId,
        },
        body: JSON.stringify({ token: revokedToken }),
      });
      expect(acceptance.status).toBe(409);
      const [persistedInvitation] = await db.select().from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, pendingInvitation!.id));
      const [existingMembership] = await db.select().from(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.workspaceId, invitationAdminWorkspaceId),
          eq(vendorWatchMembersTable.userId, revokedInviteeId),
        ));
      expect(persistedInvitation).toMatchObject({
        acceptedAt: null,
        revokedBy: invitationAdminId,
      });
      expect(persistedInvitation?.revokedAt).toBeInstanceOf(Date);
      expect(existingMembership).toMatchObject({
        role: "member",
        status: "active",
      });

      const historyResponse = await fetch(
        `${baseUrl}/workspaces/${invitationAdminWorkspaceId}/invitations/history`,
        {
          headers: {
            "x-test-clerk-user": invitationAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(activeToken)}`,
          },
        },
      );
      expect(historyResponse.status).toBe(200);
      const historyPage = await historyResponse.json() as {
        items: Array<Record<string, unknown>>;
        nextCursor: string | null;
      };
      expect(historyPage.nextCursor).toBeNull();
      expect(historyPage.items).toHaveLength(4);
      expect(historyPage.items).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: `invitation-accepted-${runId}`,
          status: "accepted",
          email: `accepted-${runId}@example.com`,
          createdAt: expect.any(String),
          expiresAt: expect.any(String),
          deliveryUnknown: true,
          acceptedAt: expect.any(String),
          acceptedBy: invitationMemberId,
          actorUserId: invitationAdminId,
          revokedAt: null,
          revokedBy: null,
        }),
        expect.objectContaining({
          id: `invitation-revoked-${runId}`,
          status: "revoked",
          email: `revoked-${runId}@example.com`,
          actorUserId: invitationAdminId,
          deliveryUnknown: true,
          acceptedAt: null,
          acceptedBy: null,
          revokedAt: expect.any(String),
          revokedBy: invitationAdminId,
        }),
        expect.objectContaining({
          id: `invitation-pending-${runId}`,
          status: "revoked",
          email: `${revokedInviteeId}@example.com`,
          createdAt: expect.any(String),
          expiresAt: expect.any(String),
          deliveryUnknown: false,
          acceptedAt: null,
          acceptedBy: null,
          actorUserId: invitationAdminId,
          revokedAt: expect.any(String),
          revokedBy: invitationAdminId,
        }),
        expect.objectContaining({
          id: `invitation-expired-${runId}`,
          status: "expired",
          email: `expired-${runId}@example.com`,
          deliveryUnknown: false,
          acceptedAt: null,
          acceptedBy: null,
          revokedAt: null,
          revokedBy: null,
        }),
      ]));
      const historyText = JSON.stringify(historyPage.items);
      for (const sensitiveValue of [
        revokedToken,
        acceptedHistoryToken,
        revokedHistoryToken,
        hashWorkspaceInvitationToken(revokedToken),
        hashWorkspaceInvitationToken(acceptedHistoryToken),
        hashWorkspaceInvitationToken(revokedHistoryToken),
      ]) {
        expect(historyText).not.toContain(sensitiveValue);
      }
      expect(historyPage.items[0]).not.toHaveProperty("token");
      expect(historyPage.items[0]).not.toHaveProperty("tokenHash");
    } finally {
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, invitationAdminWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, invitationAdminWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, invitationAdminWorkspaceId));
    }
  });

  it("sends only one replacement when concurrent requests reuse the same expired invitation with differently formatted emails", async () => {
    const workspaceId = `workspace-regression-concurrent-expired-replacement-${runId}`;
    const adminId = `concurrent-expired-replacement-admin-${runId}`;
    const email = `concurrent-expired-replacement-${runId}@example.com`;
    const expiredInvitationId = `concurrent-expired-invitation-${runId}`;
    const adminToken = createVendorWatchSessionToken({
      id: adminId,
      role: "admin",
      workspaceId,
    });
    const requestHeaders = {
      "content-type": "application/json",
      origin: approvedOrigin,
      "x-test-clerk-user": adminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
    };
    const invitationPath = `${baseUrl}/workspaces/${workspaceId}/invitations`;
    const createReplacement = (requestEmail: string) => fetch(invitationPath, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify({ email: requestEmail, replacesInvitationId: expiredInvitationId }),
    });
    let releaseEmailDelivery!: () => void;
    let signalEmailStarted!: () => void;
    const emailDeliveryGate = new Promise<void>((resolve) => {
      releaseEmailDelivery = resolve;
    });
    const emailStarted = new Promise<void>((resolve) => {
      signalEmailStarted = resolve;
    });
    mocks.sendInvitation.mockClear();
    mocks.sendInvitation.mockImplementationOnce(async () => {
      signalEmailStarted();
      await emailDeliveryGate;
      return { id: "mock-concurrent-expired-replacement-email" };
    });

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Concurrent expired invitation replacement",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchInvitationsTable).values({
        id: expiredInvitationId,
        workspaceId,
        email,
        tokenHash: hashWorkspaceInvitationToken(`concurrent-expired-token-${runId}-long-enough`),
        expiresAt: new Date(Date.now() - 60_000),
        actorUserId: adminId,
      });

      const responsePromises = [
        createReplacement(email.toUpperCase()),
        createReplacement(`  ${email}  `),
      ];
      await emailStarted;
      const firstSettled = await Promise.race(
        responsePromises.map(async (responsePromise, index) => ({
          index,
          response: await responsePromise,
        })),
      );
      expect(firstSettled.response.status).toBe(409);
      const conflict = await firstSettled.response.json() as { error?: string };
      expect(conflict.error).toMatch(/invitation.*(?:already exists|changed)/i);

      releaseEmailDelivery();
      const responses = await Promise.all(responsePromises);
      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(1);
      const successfulResponse = responses.find((response) => response.status === 201)!;
      const replacement = await successfulResponse.json() as { id: string; email: string };
      expect(replacement.email).toBe(email);
      expect(mocks.sendInvitation).toHaveBeenCalledWith(expect.objectContaining({ to: email }));

      const storedInvitations = await db.select()
        .from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, workspaceId),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${email.toLowerCase()}`,
        ));
      expect(storedInvitations).toHaveLength(2);
      expect(storedInvitations.filter(({ replacesInvitationId }) =>
        replacesInvitationId === expiredInvitationId,
      )).toHaveLength(1);
      expect(storedInvitations.find(({ id }) => id === replacement.id)?.replacesInvitationId)
        .toBe(expiredInvitationId);

      const historyResponse = await fetch(`${invitationPath}/history`, {
        headers: requestHeaders,
      });
      expect(historyResponse.status).toBe(200);
      const history = ListWorkspaceInvitationHistoryResponse.parse(
        await historyResponse.json(),
      );
      expect(history.items).toHaveLength(1);
      expect(history.items.find(({ id }) => id === expiredInvitationId)?.supersededBy)
        .toMatchObject({
          id: replacement.id,
          status: "pending",
        });
    } finally {
      releaseEmailDelivery();
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("serializes a normal invitation against replacement of an expired invitation for the same normalized email", async () => {
    const workspaceId = `workspace-regression-invite-replacement-race-${runId}`;
    const adminId = `invite-replacement-race-admin-${runId}`;
    const email = `invite-replacement-race-${runId}@example.com`;
    const expiredInvitationId = `invite-replacement-race-expired-${runId}`;
    const adminToken = createVendorWatchSessionToken({
      id: adminId,
      role: "admin",
      workspaceId,
    });
    const requestHeaders = {
      "content-type": "application/json",
      origin: approvedOrigin,
      "x-test-clerk-user": adminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
    };
    const invitationPath = `${baseUrl}/workspaces/${workspaceId}/invitations`;
    const invite = (body: { email: string; replacesInvitationId?: string }) => fetch(invitationPath, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(body),
    });
    mocks.sendInvitation.mockClear();

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Normal invite and replacement race",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchInvitationsTable).values({
        id: expiredInvitationId,
        workspaceId,
        email,
        tokenHash: hashWorkspaceInvitationToken(`invite-replacement-race-token-${runId}-long-enough`),
        expiresAt: new Date(Date.now() - 60_000),
        actorUserId: adminId,
      });

      const responses = await Promise.all([
        invite({ email: `  ${email.toUpperCase()}  ` }),
        invite({ email: email.toLowerCase(), replacesInvitationId: expiredInvitationId }),
      ]);
      expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(1);
      expect(mocks.sendInvitation).toHaveBeenCalledWith(expect.objectContaining({ to: email }));

      const normalInviteResponse = responses[0]!;
      const replacementResponse = responses[1]!;
      const successfulResponse = normalInviteResponse.status === 201
        ? normalInviteResponse
        : replacementResponse;
      const successfulRequestWasReplacement = replacementResponse.status === 201;
      const successfulInvitation = await successfulResponse.json() as { id: string; email: string };
      expect(successfulInvitation.email).toBe(email);

      const conflictResponse = normalInviteResponse.status === 409
        ? normalInviteResponse
        : replacementResponse;
      expect(await conflictResponse.json()).toMatchObject({
        error: "A pending invitation already exists for this email in this workspace",
        existingInvitationId: successfulInvitation.id,
      });

      const storedInvitations = await db.select()
        .from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, workspaceId),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${email}`,
        ));
      expect(storedInvitations).toHaveLength(2);
      const sourceInvitation = storedInvitations.find(({ id }) => id === expiredInvitationId);
      const createdInvitation = storedInvitations.find(({ id }) => id === successfulInvitation.id);
      expect(sourceInvitation).toMatchObject({
        id: expiredInvitationId,
        expiresAt: expect.any(Date),
        replacesInvitationId: null,
      });
      expect(sourceInvitation!.expiresAt.getTime()).toBeLessThan(Date.now());
      expect(createdInvitation).toMatchObject({
        id: successfulInvitation.id,
        workspaceId,
        email,
        actorUserId: adminId,
        replacesInvitationId: successfulRequestWasReplacement ? expiredInvitationId : null,
        acceptedAt: null,
        revokedAt: null,
      });
      expect(storedInvitations.filter(({ acceptedAt, revokedAt, expiresAt }) =>
        acceptedAt === null && revokedAt === null && expiresAt > new Date(),
      )).toHaveLength(1);
    } finally {
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("replaces an expired invitation when the request email has different capitalization and surrounding spaces", async () => {
    const workspaceId = `workspace-regression-expired-replacement-${runId}`;
    const adminId = `expired-replacement-admin-${runId}`;
    const inviteeId = `expired-replacement-invitee-${runId}`;
    const email = `${inviteeId}@example.com`;
    const requestEmail = `  ${inviteeId.toUpperCase()}@EXAMPLE.COM  `;
    const expiredInvitationId = `expired-uncertain-invitation-${runId}`;
    const expiredToken = `expired-uncertain-token-${runId}-long-enough`;
    const adminToken = createVendorWatchSessionToken({
      id: adminId,
      role: "admin",
      workspaceId,
    });
    const requestHeaders = {
      "content-type": "application/json",
      origin: approvedOrigin,
      "x-test-clerk-user": adminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
    };
    const invitationPath = `${baseUrl}/workspaces/${workspaceId}/invitations`;
    const createReplacement = () => fetch(invitationPath, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify({ email: requestEmail, replacesInvitationId: expiredInvitationId }),
    });
    let replacementInvitationUrl: string | undefined;
    mocks.sendInvitation.mockClear();
    mocks.sendInvitation.mockImplementationOnce(async (input) => {
      replacementInvitationUrl = input.invitationUrl;
      return { id: "mock-expired-replacement-email" };
    });

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Expired invitation replacement",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      const [expiredInvitation] = await db.insert(vendorWatchInvitationsTable)
        .values({
          id: expiredInvitationId,
          workspaceId,
          email,
          tokenHash: hashWorkspaceInvitationToken(expiredToken),
          expiresAt: new Date(Date.now() - 60_000),
          actorUserId: adminId,
          deliveryUnknown: true,
        })
        .returning();

      const historyResponse = await fetch(
        `${invitationPath}/history`,
        { headers: requestHeaders },
      );
      expect(historyResponse.status).toBe(200);
      const history = ListWorkspaceInvitationHistoryResponse.parse(
        await historyResponse.json(),
      );
      expect(history.items).toContainEqual(expect.objectContaining({
        id: expiredInvitationId,
        email,
        status: "expired",
        deliveryUnknown: true,
      }));

      const replacementResponse = await createReplacement();
      expect(replacementResponse.status).toBe(201);
      const replacement = await replacementResponse.json() as {
        id: string;
        email: string;
        deliveryUnknown: boolean;
      };
      expect(replacement).toMatchObject({
        email,
        deliveryUnknown: false,
      });
      expect(replacement.id).not.toBe(expiredInvitationId);
      const matchingInvitations = await db.select()
        .from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, workspaceId),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${email}`,
        ));
      expect(matchingInvitations).toHaveLength(2);
      const storedReplacements = matchingInvitations.filter(
        ({ replacesInvitationId }) => replacesInvitationId === expiredInvitationId,
      );
      expect(storedReplacements).toHaveLength(1);
      expect(storedReplacements[0]).toMatchObject({
        id: replacement.id,
        email,
        replacesInvitationId: expiredInvitationId,
      });
      const pendingSuccessorHistoryResponse = await fetch(
        `${invitationPath}/history`,
        { headers: requestHeaders },
      );
      const pendingSuccessorHistory = ListWorkspaceInvitationHistoryResponse.parse(
        await pendingSuccessorHistoryResponse.json(),
      );
      expect(pendingSuccessorHistory.items.find((item) => item.id === expiredInvitationId)?.supersededBy)
        .toMatchObject({
          id: replacement.id,
          status: "pending",
        });

      const duplicateResponse = await createReplacement();
      expect(duplicateResponse.status).toBe(409);
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(1);
      expect(mocks.sendInvitation).toHaveBeenCalledWith(expect.objectContaining({
        to: email,
      }));

      const [retainedExpiredInvitation] = await db.select()
        .from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, expiredInvitationId));
      expect(retainedExpiredInvitation).toMatchObject({
        id: expiredInvitationId,
        email,
        tokenHash: expiredInvitation!.tokenHash,
        deliveryUnknown: true,
        acceptedAt: null,
        revokedAt: null,
      });

      const liveInvitations = await db.select()
        .from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, workspaceId),
          eq(vendorWatchInvitationsTable.email, email),
          isNull(vendorWatchInvitationsTable.acceptedAt),
          isNull(vendorWatchInvitationsTable.revokedAt),
          gt(vendorWatchInvitationsTable.expiresAt, new Date()),
        ));
      expect(liveInvitations).toHaveLength(1);
      expect(liveInvitations[0]?.id).toBe(replacement.id);

      const replacementToken = new URLSearchParams(
        new URL(replacementInvitationUrl!).hash.slice(1),
      ).get("token");
      expect(replacementToken).toBeTruthy();
      const acceptance = await fetch(`${baseUrl}/workspace-invitations/accept`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": inviteeId,
        },
        body: JSON.stringify({ token: replacementToken }),
      });
      expect(acceptance.status).toBe(200);
      await expect(acceptance.json()).resolves.toMatchObject({
        workspace: { id: workspaceId },
        role: "member",
        status: "active",
      });

      const [retainedAfterAcceptance] = await db.select()
        .from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, expiredInvitationId));
      expect(retainedAfterAcceptance).toMatchObject({
        deliveryUnknown: true,
        acceptedAt: null,
        revokedAt: null,
      });
      const acceptedSuccessorHistoryResponse = await fetch(
        `${invitationPath}/history`,
        { headers: requestHeaders },
      );
      const acceptedSuccessorHistory = ListWorkspaceInvitationHistoryResponse.parse(
        await acceptedSuccessorHistoryResponse.json(),
      );
      expect(acceptedSuccessorHistory.items.find((item) => item.id === expiredInvitationId)?.supersededBy)
        .toMatchObject({
          id: replacement.id,
          status: "accepted",
        });

      const replacedInvitationResponse = await createReplacement();
      expect(replacedInvitationResponse.status).toBe(409);
      expect(await replacedInvitationResponse.json()).toMatchObject({
        error: expect.stringContaining("expired invitation changed"),
      });
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(1);

      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, expiredInvitationId));
      const staleReplacementResponse = await createReplacement();
      expect(staleReplacementResponse.status).toBe(409);
      expect(await staleReplacementResponse.json()).toMatchObject({
        error: expect.stringContaining("expired invitation changed"),
      });
      expect(mocks.sendInvitation).toHaveBeenCalledTimes(1);
    } finally {
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps invitation history linked to the newer record through every resolved status without exposing token data", async () => {
    const workspaceId = `workspace-invitation-successors-${runId}`;
    const emailPrefix = `invitation-successor-${runId}`;
    const adminToken = createVendorWatchSessionToken({
      id: invitationAdminId,
      role: "admin",
      workspaceId,
    });
    const requestHeaders = {
      "x-test-clerk-user": invitationAdminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
    };
    const historyUrl = `${baseUrl}/workspaces/${workspaceId}/invitations/history`;
    const now = Date.now();
    const states = ["pending", "accepted", "revoked", "expired"] as const;
    const sources = states.map((state) => ({
      id: `invitation-source-${state}-${runId}`,
      workspaceId,
      email: `${emailPrefix}-${state}@example.com`,
      tokenHash: hashWorkspaceInvitationToken(`source-token-${state}-${runId}`),
      expiresAt: new Date(now - 2 * 24 * 60 * 60 * 1_000),
      actorUserId: invitationAdminId,
      createdAt: new Date(now - 4 * 24 * 60 * 60 * 1_000),
    }));
    const successors = states.map((state, index) => ({
      id: `invitation-successor-${state}-${runId}`,
      workspaceId,
      email: `${emailPrefix}-${state}@example.com`,
      tokenHash: hashWorkspaceInvitationToken(`successor-token-${state}-${runId}`),
      replacesInvitationId: state === "expired" ? null : sources[index]!.id,
      expiresAt: new Date(
        state === "expired" ? now - 60_000 : now + 2 * 24 * 60 * 60 * 1_000,
      ),
      actorUserId: invitationAdminId,
      createdAt: new Date(now - 24 * 60 * 60 * 1_000),
      ...(state === "accepted" ? { acceptedAt: new Date(now - 12 * 60 * 60 * 1_000) } : {}),
      ...(state === "revoked" ? { revokedAt: new Date(now - 12 * 60 * 60 * 1_000) } : {}),
    }));

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Invitation successor status",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId,
        userId: invitationAdminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchInvitationsTable).values(sources);
      await db.insert(vendorWatchInvitationsTable).values(successors);

      const response = await fetch(historyUrl, { headers: requestHeaders });
      expect(response.status).toBe(200);
      const responsePayload = await response.json();
      const history = ListWorkspaceInvitationHistoryResponse.parse(responsePayload);
      for (const [index, state] of states.entries()) {
        const source = history.items.find((item) => item.id === sources[index]!.id);
        expect(source?.supersededBy).toMatchObject({
          id: successors[index]!.id,
          status: state,
        });
      }
      expect(history.items.some((item) => item.id === successors[0]!.id)).toBe(false);
      const responseText = JSON.stringify(responsePayload);
      for (const invitation of [...sources, ...successors]) {
        expect(responseText).not.toContain(invitation.tokenHash);
      }
      for (const state of states) {
        expect(responseText).not.toContain(`source-token-${state}-${runId}`);
        expect(responseText).not.toContain(`successor-token-${state}-${runId}`);
      }
    } finally {
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("does not link an expired invitation to a newer matching email in another workspace", async () => {
    const workspaceId = `workspace-invitation-history-scope-${runId}`;
    const otherWorkspaceId = `workspace-invitation-history-scope-other-${runId}`;
    const adminId = `workspace-invitation-history-scope-admin-${runId}`;
    const otherAdminId = `workspace-invitation-history-scope-other-admin-${runId}`;
    const email = `shared-history-invitee-${runId}@example.com`;
    const oldInvitationId = `workspace-history-scope-old-${runId}`;
    const otherInvitationId = `workspace-history-scope-other-${runId}`;
    const now = Date.now();
    const workspaceHistoryHeaders = {
      "x-test-clerk-user": adminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(createVendorWatchSessionToken({
        id: adminId,
        role: "admin",
        workspaceId,
      }))}`,
    };
    const otherWorkspaceHistoryHeaders = {
      "x-test-clerk-user": otherAdminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(createVendorWatchSessionToken({
        id: otherAdminId,
        role: "admin",
        workspaceId: otherWorkspaceId,
      }))}`,
    };

    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        {
          id: workspaceId,
          name: "Invitation history scope",
          createdBy: "test",
        },
        {
          id: otherWorkspaceId,
          name: "Other invitation history scope",
          createdBy: "test",
        },
      ]);
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId,
          userId: adminId,
          role: "admin",
          status: "active",
        },
        {
          workspaceId: otherWorkspaceId,
          userId: otherAdminId,
          role: "admin",
          status: "active",
        },
      ]);
      await db.insert(vendorWatchInvitationsTable).values([
        {
          id: oldInvitationId,
          workspaceId,
          email,
          tokenHash: hashWorkspaceInvitationToken(`history-scope-old-token-${runId}`),
          expiresAt: new Date(now - 2 * 24 * 60 * 60 * 1_000),
          actorUserId: adminId,
          createdAt: new Date(now - 3 * 24 * 60 * 60 * 1_000),
        },
        {
          id: otherInvitationId,
          workspaceId: otherWorkspaceId,
          email,
          tokenHash: hashWorkspaceInvitationToken(`history-scope-other-token-${runId}`),
          expiresAt: new Date(now + 24 * 60 * 60 * 1_000),
          actorUserId: otherAdminId,
          acceptedAt: new Date(now - 60 * 60 * 1_000),
          acceptedBy: otherAdminId,
          createdAt: new Date(now - 24 * 60 * 60 * 1_000),
        },
      ]);

      const workspaceHistoryResponse = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/invitations/history`,
        { headers: workspaceHistoryHeaders },
      );
      expect(workspaceHistoryResponse.status).toBe(200);
      const workspaceHistory = ListWorkspaceInvitationHistoryResponse.parse(
        await workspaceHistoryResponse.json(),
      );
      expect(workspaceHistory.items).toEqual([
        expect.objectContaining({
          id: oldInvitationId,
          email,
          status: "expired",
          supersededBy: null,
        }),
      ]);

      const otherWorkspaceHistoryResponse = await fetch(
        `${baseUrl}/workspaces/${otherWorkspaceId}/invitations/history`,
        { headers: otherWorkspaceHistoryHeaders },
      );
      expect(otherWorkspaceHistoryResponse.status).toBe(200);
      const otherWorkspaceHistory = ListWorkspaceInvitationHistoryResponse.parse(
        await otherWorkspaceHistoryResponse.json(),
      );
      expect(otherWorkspaceHistory.items).toEqual([
        expect.objectContaining({
          id: otherInvitationId,
          email,
          status: "accepted",
          supersededBy: null,
        }),
      ]);
    } finally {
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, oldInvitationId));
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, otherInvitationId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, otherWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, otherWorkspaceId));
    }
  });

  it("rejects replacement requests sourced from another workspace's expired invitation", async () => {
    const workspaceId = `workspace-invitation-replacement-scope-${runId}`;
    const otherWorkspaceId = `workspace-invitation-replacement-scope-other-${runId}`;
    const adminId = `workspace-invitation-replacement-scope-admin-${runId}`;
    const otherAdminId = `workspace-invitation-replacement-scope-other-admin-${runId}`;
    const email = `shared-replacement-invitee-${runId}@example.com`;
    const expiredInvitationId = `workspace-replacement-scope-expired-${runId}`;
    const requestHeaders = {
      "content-type": "application/json",
      origin: approvedOrigin,
      "x-test-clerk-user": adminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(createVendorWatchSessionToken({
        id: adminId,
        role: "admin",
        workspaceId,
      }))}`,
    };

    mocks.sendInvitation.mockClear();
    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        {
          id: workspaceId,
          name: "Invitation replacement scope",
          createdBy: "test",
        },
        {
          id: otherWorkspaceId,
          name: "Other invitation replacement scope",
          createdBy: "test",
        },
      ]);
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId,
          userId: adminId,
          role: "admin",
          status: "active",
        },
        {
          workspaceId: otherWorkspaceId,
          userId: otherAdminId,
          role: "admin",
          status: "active",
        },
      ]);
      await db.insert(vendorWatchInvitationsTable).values({
        id: expiredInvitationId,
        workspaceId: otherWorkspaceId,
        email,
        tokenHash: hashWorkspaceInvitationToken(`replacement-scope-token-${runId}`),
        expiresAt: new Date(Date.now() - 60_000),
        actorUserId: otherAdminId,
      });

      const response = await fetch(`${baseUrl}/workspaces/${workspaceId}/invitations`, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ email, replacesInvitationId: expiredInvitationId }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("expired invitation changed"),
      });
      expect(mocks.sendInvitation).not.toHaveBeenCalled();

      const destinationInvitations = await db.select()
        .from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, workspaceId));
      expect(destinationInvitations).toHaveLength(0);
      const [sourceInvitation] = await db.select()
        .from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, expiredInvitationId));
      expect(sourceInvitation).toMatchObject({
        id: expiredInvitationId,
        workspaceId: otherWorkspaceId,
        email,
      });
    } finally {
      mocks.sendInvitation.mockClear();
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.id, expiredInvitationId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, otherWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, otherWorkspaceId));
    }
  });

  it("paginates invitation history in stable newest-first order without crossing workspace or access boundaries", async () => {
    const adminToken = createVendorWatchSessionToken({
      id: invitationAdminId,
      role: "admin",
      workspaceId: invitationAdminWorkspaceId,
    });
    const memberToken = createVendorWatchSessionToken({
      id: invitationMemberId,
      role: "member",
      workspaceId: invitationAdminWorkspaceId,
    });
    const otherWorkspaceAdminToken = createVendorWatchSessionToken({
      id: invitationAdminId,
      role: "admin",
      workspaceId: invitationOtherWorkspaceId,
    });
    const makeHeaders = (userId: string, token: string) => ({
      "x-test-clerk-user": userId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(token)}`,
    });
    const pageUrl = (workspaceId: string, cursor?: string) => {
      const url = new URL(`${baseUrl}/workspaces/${workspaceId}/invitations/history`);
      if (cursor) url.searchParams.set("cursor", cursor);
      return url;
    };
    const invitationCount = 52;
    const createdAtBase = Date.UTC(2026, 0, 1);
    const invitationRows = Array.from({ length: invitationCount }, (_, index) => {
      const token = `history-page-token-${runId}-${index}`;
      return {
        id: `history-page-${runId}-${String(index).padStart(3, "0")}`,
        workspaceId: invitationAdminWorkspaceId,
        email: `history-page-${index}-${runId}@example.com`,
        tokenHash: hashWorkspaceInvitationToken(token),
        expiresAt: new Date(createdAtBase + 10 * 24 * 60 * 60 * 1_000),
        actorUserId: invitationAdminId,
        acceptedAt: new Date(createdAtBase + Math.floor(index / 3) * 1_000 + 5_000),
        createdAt: new Date(createdAtBase + Math.floor(index / 3) * 1_000),
        testToken: token,
      };
    });
    const expectedIds = [...invitationRows]
      .sort((left, right) =>
        right.createdAt.getTime() - left.createdAt.getTime()
        || right.id.localeCompare(left.id),
      )
      .map(({ id }) => id);
    const otherWorkspaceToken = `history-other-workspace-token-${runId}`;
    const otherWorkspaceInvitationId = `history-other-workspace-${runId}`;

    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        {
          id: invitationAdminWorkspaceId,
          name: "Invitation history pagination target",
          createdBy: "test",
        },
        {
          id: invitationOtherWorkspaceId,
          name: "Invitation history pagination other workspace",
          createdBy: "test",
        },
      ]);
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId: invitationAdminWorkspaceId,
          userId: invitationAdminId,
          role: "admin",
          status: "active",
        },
        {
          workspaceId: invitationAdminWorkspaceId,
          userId: invitationMemberId,
          role: "member",
          status: "active",
        },
        {
          workspaceId: invitationOtherWorkspaceId,
          userId: invitationAdminId,
          role: "admin",
          status: "active",
        },
      ]);
      await db.insert(vendorWatchInvitationsTable).values([
        ...invitationRows.map(({ testToken: _testToken, ...invitation }) => invitation),
        {
          id: otherWorkspaceInvitationId,
          workspaceId: invitationOtherWorkspaceId,
          email: `other-workspace-${runId}@example.com`,
          tokenHash: hashWorkspaceInvitationToken(otherWorkspaceToken),
          expiresAt: new Date(createdAtBase + 10 * 24 * 60 * 60 * 1_000),
          actorUserId: invitationAdminId,
          revokedAt: new Date(createdAtBase + 1_000),
          createdAt: new Date(createdAtBase + 100_000),
        },
      ]);

      const firstResponse = await fetch(pageUrl(invitationAdminWorkspaceId), {
        headers: makeHeaders(invitationAdminId, adminToken),
      });
      expect(firstResponse.status).toBe(200);
      const firstPage = await firstResponse.json() as {
        items: Array<Record<string, unknown>>;
        nextCursor: string | null;
      };
      expect(firstPage.items).toHaveLength(50);
      expect(firstPage.nextCursor).toEqual(expect.any(String));
      expect(firstPage.items.map((invitation) => invitation.id)).toEqual(expectedIds.slice(0, 50));
      expect(firstPage.items.every((invitation) => invitation.workspaceId === invitationAdminWorkspaceId)).toBe(true);

      const secondPageMemberResponse = await fetch(
        pageUrl(invitationAdminWorkspaceId, firstPage.nextCursor!),
        { headers: makeHeaders(invitationMemberId, memberToken) },
      );
      expect(secondPageMemberResponse.status).toBe(403);

      const secondResponse = await fetch(
        pageUrl(invitationAdminWorkspaceId, firstPage.nextCursor!),
        { headers: makeHeaders(invitationAdminId, adminToken) },
      );
      expect(secondResponse.status).toBe(200);
      const secondPage = await secondResponse.json() as {
        items: Array<Record<string, unknown>>;
        nextCursor: string | null;
      };
      expect(secondPage.items).toHaveLength(2);
      expect(secondPage.nextCursor).toBeNull();
      expect(secondPage.items.map((invitation) => invitation.id)).toEqual(expectedIds.slice(50));
      expect([...firstPage.items, ...secondPage.items].map((invitation) => invitation.id)).toEqual(expectedIds);

      const crossWorkspaceCursorResponse = await fetch(
        pageUrl(invitationOtherWorkspaceId, firstPage.nextCursor!),
        { headers: makeHeaders(invitationAdminId, otherWorkspaceAdminToken) },
      );
      expect(crossWorkspaceCursorResponse.status).toBe(400);

      const otherWorkspaceResponse = await fetch(pageUrl(invitationOtherWorkspaceId), {
        headers: makeHeaders(invitationAdminId, otherWorkspaceAdminToken),
      });
      expect(otherWorkspaceResponse.status).toBe(200);
      const otherWorkspacePage = await otherWorkspaceResponse.json() as {
        items: Array<Record<string, unknown>>;
        nextCursor: string | null;
      };
      expect(otherWorkspacePage.items.map((invitation) => invitation.id)).toEqual([otherWorkspaceInvitationId]);
      expect(otherWorkspacePage.items[0]?.workspaceId).toBe(invitationOtherWorkspaceId);
      expect(otherWorkspacePage.nextCursor).toBeNull();

      const historyText = JSON.stringify([...firstPage.items, ...secondPage.items, ...otherWorkspacePage.items]);
      for (const token of [
        ...invitationRows.map(({ testToken }) => testToken),
        otherWorkspaceToken,
        ...invitationRows.map(({ tokenHash }) => tokenHash),
        hashWorkspaceInvitationToken(otherWorkspaceToken),
      ]) {
        expect(historyText).not.toContain(token);
      }
      for (const invitation of [...firstPage.items, ...secondPage.items, ...otherWorkspacePage.items]) {
        expect(invitation).not.toHaveProperty("token");
        expect(invitation).not.toHaveProperty("tokenHash");
      }
    } finally {
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, invitationAdminWorkspaceId));
      await db.delete(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.workspaceId, invitationOtherWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, invitationAdminWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, invitationOtherWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, invitationAdminWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, invitationOtherWorkspaceId));
    }
  });

  it("only lets an active administrator manage invitations in that same workspace", async () => {
    const adminToken = createVendorWatchSessionToken({
      id: invitationAdminId,
      role: "admin",
      workspaceId: invitationAdminWorkspaceId,
    });
    const memberToken = createVendorWatchSessionToken({
      id: invitationMemberId,
      role: "member",
      workspaceId: invitationAdminWorkspaceId,
    });
    const otherAdminToken = createVendorWatchSessionToken({
      id: invitationOtherAdminId,
      role: "admin",
      workspaceId: invitationOtherWorkspaceId,
    });
    const makeHeaders = (userId: string, token: string) => ({
      origin: approvedOrigin,
      "x-test-clerk-user": userId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(token)}`,
    });
    const listPath = `${baseUrl}/workspaces/${invitationAdminWorkspaceId}/invitations`;
    const historyPath = `${listPath}/history`;
    const revokePath = `${listPath}/not-an-invitation`;

    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        {
          id: invitationAdminWorkspaceId,
          name: "Invitation authorization target",
          createdBy: "test",
        },
        {
          id: invitationOtherWorkspaceId,
          name: "Invitation authorization other workspace",
          createdBy: "test",
        },
      ]);
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId: invitationAdminWorkspaceId,
          userId: invitationAdminId,
          role: "admin",
          status: "active",
        },
        {
          workspaceId: invitationAdminWorkspaceId,
          userId: invitationMemberId,
          role: "member",
          status: "active",
        },
        {
          workspaceId: invitationOtherWorkspaceId,
          userId: invitationOtherAdminId,
          role: "admin",
          status: "active",
        },
      ]);
      for (const [userId, token] of [
        [invitationMemberId, memberToken],
        [invitationOtherAdminId, otherAdminToken],
      ]) {
        const list = await fetch(listPath, { headers: makeHeaders(userId!, token!) });
        expect(list.status).toBe(403);
        const history = await fetch(historyPath, { headers: makeHeaders(userId!, token!) });
        expect(history.status).toBe(403);
        const revoke = await fetch(revokePath, {
          method: "DELETE",
          headers: makeHeaders(userId!, token!),
        });
        expect(revoke.status).toBe(403);
      }

      const adminList = await fetch(listPath, {
        headers: makeHeaders(invitationAdminId, adminToken),
      });
      expect(adminList.status).toBe(200);
      const adminHistory = await fetch(historyPath, {
        headers: makeHeaders(invitationAdminId, adminToken),
      });
      expect(adminHistory.status).toBe(200);
    } finally {
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, invitationAdminWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, invitationOtherWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, invitationAdminWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, invitationOtherWorkspaceId));
    }
  });

  it("rejects acceptance when any existing membership is suspended and leaves it unchanged", async () => {
    await db.insert(vendorWatchWorkspacesTable).values({
      id: acceptWorkspaceId,
      name: "Invitation existing-member test",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId: acceptWorkspaceId,
      userId: existingMemberId,
      role: "admin",
      status: "suspended",
    });
    const token = `regression-invitation-token-${runId}-123456789`;
    const [invitation] = await db.insert(vendorWatchInvitationsTable).values({
      id: `invitation-${runId}`,
      workspaceId: acceptWorkspaceId,
      email: `${existingMemberId}@example.com`,
      tokenHash: hashWorkspaceInvitationToken(token),
      expiresAt: new Date(Date.now() + 60_000),
      actorUserId: "test-inviter",
    }).returning();

    const response = await fetch(`${baseUrl}/workspace-invitations/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: approvedOrigin,
        "x-test-clerk-user": existingMemberId,
      },
      body: JSON.stringify({ token }),
    });

    expect(response.status).toBe(409);
    const [persistedInvitation] = await db.select().from(vendorWatchInvitationsTable)
      .where(eq(vendorWatchInvitationsTable.id, invitation!.id));
    const [persistedMember] = await db.select().from(vendorWatchMembersTable)
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, acceptWorkspaceId),
        eq(vendorWatchMembersTable.userId, existingMemberId),
      ));
    expect(persistedInvitation?.acceptedAt).toBeNull();
    expect(persistedMember).toMatchObject({ role: "admin", status: "suspended" });
  });

  it("lazily creates the legacy default workspace row for listing and invitations", async () => {
    mocks.getUser.mockClear();
    await db.insert(vendorWatchMembersTable).values({
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      userId: defaultAdminId,
      role: "admin",
      status: "active",
    });

    const list = await fetch(`${baseUrl}/workspaces`, {
      headers: { "x-test-clerk-user": defaultAdminId },
    });
    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({
        workspace: expect.objectContaining({
          id: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        }),
        role: "admin",
      }),
    ]));
    const [defaultWorkspace] = await db.select().from(vendorWatchWorkspacesTable)
      .where(eq(vendorWatchWorkspacesTable.id, VENDOR_WATCH_DEFAULT_WORKSPACE_ID));
    expect(defaultWorkspace).toMatchObject({ id: VENDOR_WATCH_DEFAULT_WORKSPACE_ID });

    const invite = await fetch(
      `${baseUrl}/workspaces/${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}/invitations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": defaultAdminId,
        },
        body: JSON.stringify({ email: `${defaultInviteeId}@example.com` }),
      },
    );
    expect(invite.status).toBe(201);
    defaultInvitationId = (await invite.json()).id;
    expect(mocks.sendInvitation).toHaveBeenCalledWith(expect.objectContaining({
      to: `${defaultInviteeId}@example.com`,
    }));
    expect(mocks.getUser).not.toHaveBeenCalled();
  });

  it("does not promote a configured bootstrap administrator outside the default workspace", async () => {
    await db.insert(vendorWatchWorkspacesTable).values({
      id: promotionWorkspaceId,
      name: "Non-default bootstrap promotion test",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId: promotionWorkspaceId,
      userId: promotionAdminId,
      role: "member",
      status: "active",
    });
    const previousAdmins = process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS;
    process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS = promotionAdminId;
    try {
      const token = createVendorWatchSessionToken({
        id: promotionAdminId,
        role: "admin",
        workspaceId: promotionWorkspaceId,
      });
      const response = await fetch(`${baseUrl}/data`, {
        headers: {
          cookie: `vendor_watch_active_workspace=${encodeURIComponent(token)}`,
          "x-test-clerk-user": promotionAdminId,
        },
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        role: "member",
        workspaceId: promotionWorkspaceId,
      });
      const [member] = await db.select().from(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.workspaceId, promotionWorkspaceId),
          eq(vendorWatchMembersTable.userId, promotionAdminId),
        ));
      expect(member?.role).toBe("member");
    } finally {
      if (previousAdmins === undefined) delete process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS;
      else process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS = previousAdmins;
    }
  });
});

describe("Clerk management API isolation", () => {
  it("lists, creates, and selects workspaces using only the Clerk subject", async () => {
    mocks.getUser.mockClear();
    mocks.getUser.mockImplementation(() => new Promise<never>(() => {}));
    const list = await fetch(`${baseUrl}/workspaces`, {
      headers: { "x-test-clerk-user": noClerkApiUserId },
      signal: AbortSignal.timeout(1_000),
    });
    expect(list.status).toBe(200);

    const apiFetch = globalThis.fetch.bind(globalThis);
    let releaseProviderRequests!: () => void;
    const providerRequestGate = new Promise<void>((resolve) => {
      releaseProviderRequests = resolve;
    });
    const providerFetcher = vi.fn(async () => {
      await providerRequestGate;
      return new Response(
        "<main><h1>Provider documentation</h1><p>Official API pricing, policy, service updates, and support details.</p></main>",
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", providerFetcher);
    try {
      const created = await apiFetch(`${baseUrl}/workspaces`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": noClerkApiUserId,
        },
        body: JSON.stringify({ name: "Clerk management API outage workspace" }),
        signal: AbortSignal.timeout(1_000),
      });
      expect(created.status).toBe(201);
      const createdBody = await created.json() as {
        workspace: { id: string };
      };
      createdWorkspaceId = createdBody.workspace.id;
      await vi.waitFor(async () => {
        expect(providerFetcher).toHaveBeenCalled();
        const running = await db.select()
          .from(vendorWatchScanRunsTable)
          .where(and(
            eq(vendorWatchScanRunsTable.workspaceId, createdWorkspaceId!),
            eq(vendorWatchScanRunsTable.status, "running"),
          ));
        expect(running).toHaveLength(1);
      }, { timeout: 5_000, interval: 20 });
      releaseProviderRequests();
      await vi.waitFor(async () => {
        const scans = await db.select()
          .from(vendorWatchScanRunsTable)
          .where(eq(vendorWatchScanRunsTable.workspaceId, createdWorkspaceId!));
        expect(scans[0]?.status).toBe("completed");
      }, { timeout: 10_000, interval: 25 });
      const initializedVendors = await db.select({
        slug: vendorsTable.slug,
        sourceCount: vendorsTable.sourceCount,
        monitored: vendorsTable.monitored,
      }).from(vendorsTable).where(eq(vendorsTable.workspaceId, createdWorkspaceId));
      expect(initializedVendors.map(({ slug }) => slug)).toEqual(expect.arrayContaining([
        "openai",
        "anthropic",
        "google-cloud",
        "aws-bedrock",
        "azure-openai",
      ]));
      expect(initializedVendors.every(({ sourceCount }) => sourceCount > 0)).toBe(true);
      expect(initializedVendors.filter(({ monitored }) => monitored).map(({ slug }) => slug).sort()).toEqual([
        "anthropic",
        "openai",
      ]);

      const selected = await apiFetch(`${baseUrl}/workspaces/select`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": noClerkApiUserId,
        },
        body: JSON.stringify({ workspaceId: createdWorkspaceId }),
        signal: AbortSignal.timeout(1_000),
      });
      expect(selected.status).toBe(200);
      expect(mocks.getUser).not.toHaveBeenCalled();
    } finally {
      releaseProviderRequests();
      vi.unstubAllGlobals();
    }
  });

  it("resolves a persisted member session without calling Clerk management", async () => {
    mocks.getUser.mockClear();
    mocks.getUser.mockImplementation(() => new Promise<never>(() => {}));
    const response = await fetch(`${baseUrl}/auth/session`, {
      headers: { "x-test-clerk-user": sessionFastUserId },
      signal: AbortSignal.timeout(1_000),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      authenticated: true,
      user: {
        id: sessionFastUserId,
        role: "member",
        workspaceId: sessionFastWorkspaceId,
      },
    });
    expect(mocks.getUser).not.toHaveBeenCalled();
  });

  it("does not use a legacy Clerk lookup to promote a Google member", async () => {
    await db.insert(vendorWatchMembersTable).values({
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      userId: bootstrapFailureUserId,
      role: "member",
      status: "active",
    });
    const previousEmails = process.env.VENDOR_WATCH_ADMIN_EMAILS;
    const previousIds = process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS;
    process.env.VENDOR_WATCH_ADMIN_EMAILS = `${bootstrapFailureUserId}@example.com`;
    delete process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS;
    mocks.getUser.mockClear();
    mocks.getUser.mockRejectedValue(new Error("Clerk management API unavailable"));
    try {
      const response = await fetch(`${baseUrl}/auth/session`, {
        headers: { "x-test-clerk-user": bootstrapFailureUserId },
        signal: AbortSignal.timeout(1_000),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        user: { id: bootstrapFailureUserId, role: "member" },
      });
      expect(mocks.getUser).not.toHaveBeenCalled();
      const [member] = await db.select().from(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
          eq(vendorWatchMembersTable.userId, bootstrapFailureUserId),
        ));
      expect(member?.role).toBe("member");
    } finally {
      if (previousEmails === undefined) delete process.env.VENDOR_WATCH_ADMIN_EMAILS;
      else process.env.VENDOR_WATCH_ADMIN_EMAILS = previousEmails;
      if (previousIds === undefined) delete process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS;
      else process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS = previousIds;
    }
  });

  it("returns 503 when invitation acceptance cannot verify the Clerk email", async () => {
    mocks.getUser.mockClear();
    mocks.getUser.mockImplementation(() => new Promise<never>(() => {}));
    const response = await fetch(`${baseUrl}/workspace-invitations/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: approvedOrigin,
        "x-test-clerk-user": noClerkApiUserId,
      },
      body: JSON.stringify({ token: `bounded-clerk-lookup-test-${runId}-12345678` }),
      signal: AbortSignal.timeout(3_000),
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: "Identity verification is temporarily unavailable; retry invitation acceptance",
    });
    expect(mocks.getUser).toHaveBeenCalledTimes(1);
  });
});

describe("workspace access recovery", () => {
  it("delivers once to every distinct verified administrator email address", async () => {
    const now = new Date();
    const sharedEmail = "shared-access-alert@example.com";
    const adminAEmail = "admin-a-access-alert@example.com";
    const adminBEmail = "admin-b-access-alert@example.com";
    const inactiveAdminEmail = "inactive-access-alert@example.com";
    const expectedRecipients = [adminAEmail, adminBEmail, sharedEmail].sort();

    await db.insert(vendorWatchWorkspacesTable).values({
      id: accessAlertMultipleEmailsWorkspaceId,
      name: "Multiple administrator email alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: accessAlertMultipleEmailsWorkspaceId,
        userId: accessAlertMultipleEmailsAdminAId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertMultipleEmailsWorkspaceId,
        userId: accessAlertMultipleEmailsAdminBId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertMultipleEmailsWorkspaceId,
        userId: accessAlertMultipleEmailsSuspendedAdminId,
        role: "admin",
        status: "suspended",
      },
    ]);
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessAlertMultipleEmailsRequestId,
      workspaceId: accessAlertMultipleEmailsWorkspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: accessAlertMultipleEmailsRequestId,
      workspaceId: accessAlertMultipleEmailsWorkspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${accessAlertMultipleEmailsWorkspaceId}`,
      nextAttemptAt: now,
    }).returning();

    mocks.getUser.mockImplementation(async (id: string) => {
      if (id === accessAlertMultipleEmailsAdminAId) {
        return {
          id,
          emailAddresses: [
            { emailAddress: ` ${sharedEmail.toUpperCase()} `, verification: { status: "verified" } },
            { emailAddress: adminAEmail, verification: { status: "verified" } },
            { emailAddress: adminAEmail.toUpperCase(), verification: { status: "verified" } },
            { emailAddress: inactiveAdminEmail, verification: { status: "unverified" } },
          ],
        };
      }
      if (id === accessAlertMultipleEmailsAdminBId) {
        return {
          id,
          emailAddresses: [
            { emailAddress: sharedEmail, verification: { status: "verified" } },
            { emailAddress: adminBEmail, verification: { status: "verified" } },
            { emailAddress: sharedEmail.toUpperCase(), verification: { status: "verified" } },
          ],
        };
      }
      return {
        id,
        emailAddresses: [{
          emailAddress: inactiveAdminEmail,
          verification: { status: "verified" },
        }],
      };
    });
    const providerRequests: string[][] = [];
    mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
      const payload = JSON.parse(String(options.body)) as { to: string[] };
      providerRequests.push(payload.to);
      return new Response(JSON.stringify({ id: `accepted-${payload.to[0]}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      const result = await processWorkspaceAccessRequestAlertJobs(
        now,
        accessAlertMultipleEmailsWorkspaceId,
      );
      expect(result).toEqual({ processed: 1, failed: 0 });

      expect(providerRequests).toHaveLength(expectedRecipients.length);
      expect(mocks.emailProxy).toHaveBeenCalledTimes(expectedRecipients.length);
      expect(providerRequests.every((recipients) => recipients.length === 1)).toBe(true);
      const providerRecipients = providerRequests.flat();
      expect(new Set(providerRecipients).size).toBe(expectedRecipients.length);
      expect(providerRecipients.sort()).toEqual(expectedRecipients);
      expect(providerRecipients).not.toContain(inactiveAdminEmail);
      expect(mocks.getUser).not.toHaveBeenCalledWith(accessAlertMultipleEmailsSuspendedAdminId);

      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toHaveLength(expectedRecipients.length);
      expect(deliveries.map(({ recipientEmail }) => recipientEmail).sort())
        .toEqual(expectedRecipients);
      expect(deliveries).toEqual(expect.arrayContaining(expectedRecipients.map((recipientEmail) =>
        expect.objectContaining({
          recipientEmail,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: `accepted-${recipientEmail}`,
          failureReason: null,
        }),
      )));
      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob?.status).toBe("complete");
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, accessAlertMultipleEmailsWorkspaceId));
    }
  });

  it("retries only administrator addresses whose alert delivery failed", async () => {
    const firstAttemptAt = new Date();
    const workspaceId = `workspace-regression-access-alert-partial-${runId}`;
    const accessRequestId = `workspace-regression-access-alert-partial-request-${runId}`;
    const successfulAdminId = `workspace-regression-access-alert-partial-success-${runId}`;
    const failedAdminId = `workspace-regression-access-alert-partial-failure-${runId}`;
    const successfulEmail = "partial-alert-success@example.com";
    const failedEmail = "partial-alert-retry@example.com";

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Partial administrator alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId,
        userId: successfulAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId,
        userId: failedAdminId,
        role: "admin",
        status: "active",
      },
    ]);
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessRequestId,
      workspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId,
      workspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
      nextAttemptAt: firstAttemptAt,
    }).returning();

    mocks.getUser.mockImplementation(async (id: string) => ({
      id,
      emailAddresses: [{
        emailAddress: id === successfulAdminId ? successfulEmail : failedEmail,
        verification: { status: "verified" },
      }],
    }));
    const providerRecipients: string[] = [];
    let failedRecipientAttempts = 0;
    mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
      const payload = JSON.parse(String(options.body)) as { to: string[] };
      const recipient = payload.to[0]!;
      providerRecipients.push(recipient);
      if (recipient === failedEmail && failedRecipientAttempts++ === 0) {
        return new Response("temporary provider failure", { status: 500 });
      }
      return new Response(JSON.stringify({ id: `accepted-${recipient}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      const firstAttempt = await processWorkspaceAccessRequestAlertJobs(
        firstAttemptAt,
        workspaceId,
      );
      expect(firstAttempt).toEqual({ processed: 1, failed: 1 });
      expect(providerRecipients).toHaveLength(2);
      expect(providerRecipients).toEqual(expect.arrayContaining([successfulEmail, failedEmail]));

      const firstAttemptDeliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(firstAttemptDeliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: successfulEmail,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: `accepted-${successfulEmail}`,
          failureReason: null,
        }),
        expect.objectContaining({
          recipientEmail: failedEmail,
          status: "failed",
          attemptCount: 1,
          providerMessageId: null,
          failureReason: expect.stringContaining("HTTP 500"),
        }),
      ]));

      const retryAt = new Date(firstAttemptAt.getTime() + 5 * 60_000 + 1);
      const retryAttempt = await processWorkspaceAccessRequestAlertJobs(retryAt, workspaceId);
      expect(retryAttempt).toEqual({ processed: 1, failed: 0 });
      expect(providerRecipients).toHaveLength(3);
      expect(providerRecipients.slice(2)).toEqual([failedEmail]);

      const finalDeliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(finalDeliveries).toHaveLength(2);
      expect(finalDeliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: successfulEmail,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: `accepted-${successfulEmail}`,
          failureReason: null,
        }),
        expect.objectContaining({
          recipientEmail: failedEmail,
          status: "accepted",
          attemptCount: 2,
          providerMessageId: `accepted-${failedEmail}`,
          failureReason: null,
        }),
      ]));
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("stops retrying an administrator alert after the delivery attempt limit", async () => {
    const firstAttemptAt = new Date();
    const workspaceId = `workspace-regression-access-alert-exhausted-${runId}`;
    const accessRequestId = `workspace-regression-access-alert-exhausted-request-${runId}`;
    const adminId = `workspace-regression-access-alert-exhausted-admin-${runId}`;
    const adminEmail = "exhausted-access-alert@example.com";
    const failureDetail = "persistent provider failure";

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Exhausted administrator alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId,
      userId: adminId,
      role: "admin",
      status: "active",
    });
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessRequestId,
      workspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId,
      workspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
      nextAttemptAt: firstAttemptAt,
    }).returning();

    mocks.getUser.mockImplementation(async (id: string) => ({
      id,
      emailAddresses: [{
        emailAddress: adminEmail,
        verification: { status: "verified" },
      }],
    }));
    const providerRecipients: string[] = [];
    mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
      const payload = JSON.parse(String(options.body)) as { to: string[] };
      providerRecipients.push(payload.to[0]!);
      return new Response(failureDetail, { status: 500 });
    });

    try {
      let attemptAt = firstAttemptAt;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const result = await processWorkspaceAccessRequestAlertJobs(attemptAt, workspaceId);
        expect(result).toEqual({ processed: 1, failed: 1 });
        expect(providerRecipients).toEqual(Array(attempt).fill(adminEmail));

        const [delivery] = await db.select()
          .from(vendorWatchAccessRequestAlertDeliveriesTable)
          .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
        expect(delivery).toMatchObject({
          recipientEmail: adminEmail,
          status: "failed",
          attemptCount: attempt,
          providerMessageId: null,
          failureReason: expect.stringContaining(`HTTP 500: ${failureDetail}`),
        });

        attemptAt = new Date(attemptAt.getTime() + 5 * 60_000 + 1);
      }

      const [exhaustedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(exhaustedJob).toMatchObject({
        status: "failed",
        attemptCount: 3,
        failureReason: "One or more administrator alerts could not be delivered",
        completedAt: null,
      });

      const afterExhaustion = await processWorkspaceAccessRequestAlertJobs(
        new Date(attemptAt.getTime() + 5 * 60_000 + 1),
        workspaceId,
      );
      expect(afterExhaustion).toEqual({ processed: 0, failed: 0 });
      expect(providerRecipients).toHaveLength(3);
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps access requests bound to the lost workspace and requires an invitation before access changes", async () => {
    await db.insert(vendorWatchWorkspacesTable).values([
      {
        id: accessRequestWorkspaceId,
        name: "Access request target",
        createdBy: "test",
      },
      {
        id: accessRequestOtherWorkspaceId,
        name: "Different organization",
        createdBy: "test",
      },
    ]);
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: accessRequestWorkspaceId,
        userId: accessRequestAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessRequestWorkspaceId,
        userId: accessRequestSuspendedAdminId,
        role: "admin",
        status: "suspended",
      },
      {
        workspaceId: accessRequestOtherWorkspaceId,
        userId: accessRequestOtherAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessRequestOtherWorkspaceId,
        userId: accessRequestAlreadyMemberId,
        role: "member",
        status: "active",
      },
    ]);
    mocks.getUser.mockImplementation(async (id: string) => ({
      id,
      emailAddresses: [{
        emailAddress: `${id}@example.com`,
        verification: { status: "verified" },
      }],
    }));
    mocks.getUser.mockClear();
    mocks.sendInvitation.mockClear();
    mocks.sendInvitation.mockResolvedValue({ id: "mock-access-request-invitation" });
    mocks.emailProxy.mockClear();
    mocks.getUser.mockImplementation(async (id: string) => {
      if (id === accessRequestAdminId) return new Promise<never>(() => {});
      return {
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      };
    });

    const requestToken = createVendorWatchSessionToken({
      id: accessRequestUserId,
      role: "member",
      workspaceId: accessRequestWorkspaceId,
    });
    const adminToken = createVendorWatchSessionToken({
      id: accessRequestAdminId,
      role: "admin",
      workspaceId: accessRequestWorkspaceId,
    });
    const otherAdminToken = createVendorWatchSessionToken({
      id: accessRequestOtherAdminId,
      role: "admin",
      workspaceId: accessRequestOtherWorkspaceId,
    });
    const requestHeaders = {
      "content-type": "application/json",
      origin: approvedOrigin,
      "x-test-clerk-user": accessRequestUserId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(requestToken)}`,
    };
    const submitted = await fetch(`${baseUrl}/workspace-access-requests`, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify({ email: ` ${accessRequestUserId.toUpperCase()}@EXAMPLE.COM ` }),
      signal: AbortSignal.timeout(1_000),
    });
    expect(submitted.status).toBe(200);
    const submittedBody = await submitted.json() as {
      request: { id: string; workspaceId: string; email: string; status: string };
    };
    expect(submittedBody.request).toMatchObject({
      workspaceId: accessRequestWorkspaceId,
      email: `${accessRequestUserId}@example.com`,
      status: "pending",
    });
    expect(mocks.emailProxy).not.toHaveBeenCalled();
    expect(mocks.getUser).not.toHaveBeenCalledWith(accessRequestAdminId);
    expect(mocks.getUser).not.toHaveBeenCalledWith(accessRequestOtherAdminId);
    expect(mocks.getUser).not.toHaveBeenCalledWith(accessRequestSuspendedAdminId);
    const [alertJob] = await db
      .select()
      .from(vendorWatchAccessRequestAlertJobsTable)
      .where(eq(vendorWatchAccessRequestAlertJobsTable.accessRequestId, submittedBody.request.id));
    expect(alertJob).toMatchObject({
      workspaceId: accessRequestWorkspaceId,
      status: "pending",
      attemptCount: 0,
    });

    mocks.getUser.mockImplementation(async (id: string) => ({
      id,
      emailAddresses: [{
        emailAddress: `${id}@example.com`,
        verification: { status: "verified" },
      }],
    }));
    const acceptedProviderMessages = new Map<string, string>();
    const providerIdempotencyKeys: string[] = [];
    const providerResponse = (id: string) => new Response(JSON.stringify({ id }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = "5";
    mocks.emailProxy.mockImplementation((_service, _path, options) => {
      const idempotencyKey = (options.headers as Record<string, string>)["Idempotency-Key"];
      providerIdempotencyKeys.push(idempotencyKey);
      const acceptedMessageId = acceptedProviderMessages.get(idempotencyKey);
      if (acceptedMessageId) return Promise.resolve(providerResponse(acceptedMessageId));

      // The provider accepts the first request, but its response is lost.
      const newMessageId = "provider-accepted-access-request-alert";
      acceptedProviderMessages.set(idempotencyKey, newMessageId);
      return new Promise(() => {});
    });
    try {
      const firstAttemptAt = new Date();
      const firstAlertAttempt = await processWorkspaceAccessRequestAlertJobs(
        firstAttemptAt,
        accessRequestWorkspaceId,
      );
      expect(firstAlertAttempt).toEqual({ processed: 1, failed: 1 });
      expect(mocks.getUser).toHaveBeenCalledWith(accessRequestAdminId);
      expect(mocks.getUser).not.toHaveBeenCalledWith(accessRequestOtherAdminId);
      expect(mocks.getUser).not.toHaveBeenCalledWith(accessRequestSuspendedAdminId);
      expect(mocks.emailProxy).toHaveBeenCalledTimes(1);
      const firstProviderRequest = mocks.emailProxy.mock.calls[0]?.[2];
      expect(firstProviderRequest?.headers).toMatchObject({
        "Idempotency-Key": expect.any(String),
      });
      const firstEmailPayload = JSON.parse(String(firstProviderRequest?.body)) as {
        to: string[];
        subject: string;
        text: string;
      };
      expect(firstEmailPayload).toMatchObject({
        to: [`${accessRequestAdminId}@example.com`],
        subject: "New access request for Access request target on Vendors Eye",
        text: expect.stringContaining(
          `${approvedOrigin}/app/admin/members?workspaceId=${accessRequestWorkspaceId}`,
        ),
      });
      const [uncertainDelivery] = await db
        .select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, alertJob!.id));
      expect(uncertainDelivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        providerMessageId: null,
        failureReason: expect.stringContaining("timed out"),
      });
      expect(acceptedProviderMessages.size).toBe(1);
      const retryingList = await fetch(
        `${baseUrl}/workspaces/${accessRequestWorkspaceId}/access-requests`,
        {
          headers: {
            "x-test-clerk-user": accessRequestAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
          },
        },
      );
      const retryingRequests = await retryingList.json() as Array<Record<string, unknown>>;
      expect(retryingRequests).toContainEqual(expect.objectContaining({
        id: submittedBody.request.id,
        alertDeliveryStatus: "retrying",
        alertUndeliveredCount: 1,
      }));
      expect(JSON.stringify(retryingRequests)).not.toContain(`${accessRequestAdminId}@example.com`);

      const savedRequest = await fetch(`${baseUrl}/workspace-access-requests`, {
        headers: {
          "x-test-clerk-user": accessRequestUserId,
          cookie: `vendor_watch_active_workspace=${encodeURIComponent(requestToken)}`,
        },
      });
      await expect(savedRequest.json()).resolves.toMatchObject({
        request: { id: submittedBody.request.id, status: "pending" },
      });
      const duplicate = await fetch(`${baseUrl}/workspace-access-requests`, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ email: `${accessRequestUserId}@example.com` }),
      });
      await expect(duplicate.json()).resolves.toMatchObject({
        request: { id: submittedBody.request.id },
      });
      const matchingJobs = await db
        .select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.accessRequestId, submittedBody.request.id));
      expect(matchingJobs).toHaveLength(1);
      expect(mocks.emailProxy).toHaveBeenCalledTimes(1);
      const retryNow = new Date(firstAttemptAt.getTime() + 5 * 60_000 + 1);
      const retryAttempt = await processWorkspaceAccessRequestAlertJobs(
        retryNow,
        accessRequestWorkspaceId,
      );
      expect(retryAttempt).toEqual({ processed: 1, failed: 0 });
      expect(mocks.emailProxy).toHaveBeenCalledTimes(2);
      expect(providerIdempotencyKeys[1]).toBe(providerIdempotencyKeys[0]);
      expect(acceptedProviderMessages.size).toBe(1);
      const [completedAlertJob] = await db
        .select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.accessRequestId, submittedBody.request.id));
      expect(completedAlertJob?.status).toBe("complete");
      const alertDeliveries = await db
        .select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, alertJob!.id));
      expect(alertDeliveries).toHaveLength(1);
      expect(alertDeliveries[0]).toMatchObject({
        recipientEmail: `${accessRequestAdminId}@example.com`,
        status: "accepted",
        attemptCount: 2,
        providerMessageId: "provider-accepted-access-request-alert",
        failureReason: null,
      });
    } finally {
      if (originalEmailTimeout === undefined) {
        delete process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
      } else {
        process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = originalEmailTimeout;
      }
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    }

    const requesterMembership = await db.select().from(vendorWatchMembersTable)
      .where(eq(vendorWatchMembersTable.userId, accessRequestUserId));
    expect(requesterMembership).toEqual([]);

    const listHeaders = {
      "x-test-clerk-user": accessRequestAdminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
    };
    const listed = await fetch(
      `${baseUrl}/workspaces/${accessRequestWorkspaceId}/access-requests`,
      { headers: listHeaders },
    );
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toMatchObject([
      {
        id: submittedBody.request.id,
        email: `${accessRequestUserId}@example.com`,
        status: "pending",
        alertDeliveryStatus: "delivered",
        alertUndeliveredCount: 0,
      },
    ]);

    const crossWorkspaceList = await fetch(
      `${baseUrl}/workspaces/${accessRequestWorkspaceId}/access-requests`,
      {
        headers: {
          "x-test-clerk-user": accessRequestOtherAdminId,
          cookie: `vendor_watch_active_workspace=${encodeURIComponent(otherAdminToken)}`,
        },
      },
    );
    expect(crossWorkspaceList.status).toBe(403);

    const badEmailToken = createVendorWatchSessionToken({
      id: accessRequestBadEmailId,
      role: "member",
      workspaceId: accessRequestWorkspaceId,
    });
    const badEmail = await fetch(`${baseUrl}/workspace-access-requests`, {
      method: "POST",
      headers: {
        ...requestHeaders,
        "x-test-clerk-user": accessRequestBadEmailId,
        cookie: `vendor_watch_active_workspace=${encodeURIComponent(badEmailToken)}`,
      },
      body: JSON.stringify({ email: "someone-else@example.com" }),
    });
    expect(badEmail.status).toBe(400);

    const alreadyMemberToken = createVendorWatchSessionToken({
      id: accessRequestAlreadyMemberId,
      role: "member",
      workspaceId: accessRequestWorkspaceId,
    });
    const alreadyMemberRequest = await fetch(`${baseUrl}/workspace-access-requests`, {
      method: "POST",
      headers: {
        ...requestHeaders,
        "x-test-clerk-user": accessRequestAlreadyMemberId,
        cookie: `vendor_watch_active_workspace=${encodeURIComponent(alreadyMemberToken)}`,
      },
      body: JSON.stringify({ email: `${accessRequestAlreadyMemberId}@example.com` }),
    });
    expect(alreadyMemberRequest.status).toBe(409);

    const invitationResponse = await fetch(
      `${baseUrl}/workspaces/${accessRequestWorkspaceId}/invitations`,
      {
        method: "POST",
        headers: {
          ...listHeaders,
          "content-type": "application/json",
          origin: approvedOrigin,
        },
        body: JSON.stringify({ email: submittedBody.request.email }),
      },
    );
    expect(invitationResponse.status).toBe(201);
    const invitation = await invitationResponse.json() as { id: string };
    const sentEmail = mocks.sendInvitation.mock.calls.at(-1)?.[0];
    expect(sentEmail).toBeDefined();
    const markedInvited = await fetch(
      `${baseUrl}/workspaces/${accessRequestWorkspaceId}/access-requests/${submittedBody.request.id}/invited`,
      {
        method: "POST",
        headers: {
          ...listHeaders,
          "content-type": "application/json",
          origin: approvedOrigin,
        },
        body: JSON.stringify({ invitationId: invitation.id }),
      },
    );
    expect(markedInvited.status).toBe(200);
    await expect(markedInvited.json()).resolves.toMatchObject({
      id: submittedBody.request.id,
      status: "invited",
      invitationId: invitation.id,
      invitedBy: accessRequestAdminId,
    });
    const membershipAfterInvite = await db.select().from(vendorWatchMembersTable)
      .where(eq(vendorWatchMembersTable.userId, accessRequestUserId));
    expect(membershipAfterInvite).toEqual([]);

    const wrongInvitationScope = await fetch(
      `${baseUrl}/workspaces/${accessRequestWorkspaceId}/access-requests/${submittedBody.request.id}/invited`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: approvedOrigin,
          "x-test-clerk-user": accessRequestOtherAdminId,
          cookie: `vendor_watch_active_workspace=${encodeURIComponent(otherAdminToken)}`,
        },
        body: JSON.stringify({ invitationId: invitation.id }),
      },
    );
    expect(wrongInvitationScope.status).toBe(403);

    const invitationToken = new URLSearchParams(
      new URL(sentEmail!.invitationUrl).hash.slice(1),
    ).get("token");
    expect(invitationToken).toBeTruthy();
    const acceptedInvitation = await fetch(`${baseUrl}/workspace-invitations/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: approvedOrigin,
        "x-test-clerk-user": accessRequestUserId,
      },
      body: JSON.stringify({ token: invitationToken }),
    });
    expect(acceptedInvitation.status).toBe(200);
    const membershipAfterAcceptance = await db.select().from(vendorWatchMembersTable)
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, accessRequestWorkspaceId),
        eq(vendorWatchMembersTable.userId, accessRequestUserId),
      ));
    expect(membershipAfterAcceptance).toMatchObject([
      { status: "active", role: "member" },
    ]);
  });

  it("supersedes failed deliveries to suspended administrators without resending accepted alerts", async () => {
    const now = new Date();
    await db.insert(vendorWatchWorkspacesTable).values({
      id: accessAlertInactiveWorkspaceId,
      name: "Inactive administrator alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: accessAlertInactiveWorkspaceId,
        userId: accessAlertInactiveAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertInactiveWorkspaceId,
        userId: accessAlertAcceptedAdminId,
        role: "admin",
        status: "active",
      },
    ]);
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessAlertInactiveRequestId,
      workspaceId: accessAlertInactiveWorkspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: accessAlertInactiveRequestId,
      workspaceId: accessAlertInactiveWorkspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${accessAlertInactiveWorkspaceId}`,
      status: "failed",
      attemptCount: 1,
      nextAttemptAt: new Date(now.getTime() - 1),
    }).returning();
    await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values([
      {
        jobId: job!.id,
        recipientEmail: `${accessAlertInactiveAdminId}@example.com`,
        status: "failed",
        attemptCount: 1,
        nextAttemptAt: new Date(now.getTime() - 1),
      },
      {
        jobId: job!.id,
        recipientEmail: `${accessAlertAcceptedAdminId}@example.com`,
        status: "accepted",
        attemptCount: 1,
        providerMessageId: "already-accepted-alert",
      },
    ]);
    await db.update(vendorWatchMembersTable)
      .set({ status: "suspended" })
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, accessAlertInactiveWorkspaceId),
        eq(vendorWatchMembersTable.userId, accessAlertInactiveAdminId),
      ));
    mocks.emailProxy.mockClear();
    try {
      const result = await processWorkspaceAccessRequestAlertJobs(now, accessAlertInactiveWorkspaceId);
      expect(result).toEqual({ processed: 1, failed: 0 });
      expect(mocks.emailProxy).not.toHaveBeenCalled();

      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: `${accessAlertInactiveAdminId}@example.com`,
          status: "superseded",
          attemptCount: 1,
          failureReason: "Recipient is no longer an active workspace administrator",
        }),
        expect.objectContaining({
          recipientEmail: `${accessAlertAcceptedAdminId}@example.com`,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "already-accepted-alert",
        }),
      ]));
      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob?.status).toBe("complete");
    } finally {
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, accessAlertInactiveWorkspaceId));
    }
  });

  it("keeps failed access alerts queued until an active administrator has a verified email", async () => {
    const firstAttemptAt = new Date();
    const recipientEmail = `${accessAlertUnverifiedAdminId}@example.com`;
    const replacementEmail = `${accessAlertUnverifiedAdminId}-replacement@example.com`;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: accessAlertUnverifiedWorkspaceId,
      name: "Unverified administrator alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: accessAlertUnverifiedWorkspaceId,
        userId: accessAlertUnverifiedAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertUnverifiedWorkspaceId,
        userId: accessAlertUnverifiedSuspendedAdminId,
        role: "admin",
        status: "suspended",
      },
    ]);
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessAlertUnverifiedRequestId,
      workspaceId: accessAlertUnverifiedWorkspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: accessAlertUnverifiedRequestId,
      workspaceId: accessAlertUnverifiedWorkspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${accessAlertUnverifiedWorkspaceId}`,
      status: "failed",
      nextAttemptAt: firstAttemptAt,
    }).returning();
    await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values([
      {
        jobId: job!.id,
        recipientEmail,
        status: "failed",
        attemptCount: 1,
        nextAttemptAt: firstAttemptAt,
        failureReason: "Previous email attempt failed",
      },
      {
        jobId: job!.id,
        recipientEmail: `${accessAlertUnverifiedSuspendedAdminId}@example.com`,
        status: "failed",
        attemptCount: 1,
        nextAttemptAt: firstAttemptAt,
        failureReason: "Previous email attempt failed",
      },
    ]);

    const sentRecipients: string[] = [];
    mocks.getUser.mockImplementation(async (id: string) => ({
      id,
      emailAddresses: [{
        emailAddress: recipientEmail,
        verification: {
          status: id === accessAlertUnverifiedAdminId ? "unverified" : "verified",
        },
      }],
    }));
    mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
      const body = JSON.parse(String(options.body)) as { to: string[] };
      sentRecipients.push(...body.to);
      return new Response(JSON.stringify({ id: `accepted-${body.to[0]}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      const firstResult = await processWorkspaceAccessRequestAlertJobs(
        firstAttemptAt,
        accessAlertUnverifiedWorkspaceId,
      );
      expect(firstResult).toEqual({ processed: 1, failed: 1 });
      expect(sentRecipients).toEqual([]);

      const [queuedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(queuedJob).toMatchObject({
        status: "failed",
        attemptCount: 0,
        failureReason: "An active workspace administrator has no verified email address",
      });
      const queuedDeliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(queuedDeliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
        recipientEmail,
        status: "failed",
        attemptCount: 1,
        failureReason: "Previous email attempt failed",
        }),
        expect.objectContaining({
          recipientEmail: `${accessAlertUnverifiedSuspendedAdminId}@example.com`,
          status: "failed",
          attemptCount: 1,
          failureReason: "Previous email attempt failed",
        }),
      ]));

      const unverifiedAdminToken = createVendorWatchSessionToken({
        id: accessAlertUnverifiedAdminId,
        role: "admin",
        workspaceId: accessAlertUnverifiedWorkspaceId,
      });
      const ownVerificationResponse = await fetch(
        `${baseUrl}/workspaces/${accessAlertUnverifiedWorkspaceId}/my-email-verification`,
        {
          headers: {
            "x-test-clerk-user": accessAlertUnverifiedAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(unverifiedAdminToken)}`,
          },
        },
      );
      expect(ownVerificationResponse.status).toBe(200);
      const ownVerification = await ownVerificationResponse.json() as Record<string, unknown>;
      expect(ownVerification).toEqual({ hasVerifiedEmail: false });
      expect(JSON.stringify(ownVerification)).not.toContain(recipientEmail);
      expect(JSON.stringify(ownVerification)).not.toContain(accessAlertUnverifiedSuspendedAdminId);
      const suspendedAdminToken = createVendorWatchSessionToken({
        id: accessAlertUnverifiedSuspendedAdminId,
        role: "admin",
        workspaceId: accessAlertUnverifiedWorkspaceId,
      });
      const suspendedStatusResponse = await fetch(
        `${baseUrl}/workspaces/${accessAlertUnverifiedWorkspaceId}/my-email-verification`,
        {
          headers: {
            "x-test-clerk-user": accessAlertUnverifiedSuspendedAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(suspendedAdminToken)}`,
          },
        },
      );
      expect(suspendedStatusResponse.status).toBe(403);
      mocks.getUser.mockRejectedValueOnce(new Error("Clerk management API unavailable"));
      const unavailableStatusResponse = await fetch(
        `${baseUrl}/workspaces/${accessAlertUnverifiedWorkspaceId}/my-email-verification`,
        {
          headers: {
            "x-test-clerk-user": accessAlertUnverifiedAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(unverifiedAdminToken)}`,
          },
        },
      );
      expect(unavailableStatusResponse.status).toBe(503);
      const blockedListResponse = await fetch(
        `${baseUrl}/workspaces/${accessAlertUnverifiedWorkspaceId}/access-requests`,
        {
          headers: {
            "x-test-clerk-user": accessAlertUnverifiedAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(unverifiedAdminToken)}`,
          },
        },
      );
      expect(blockedListResponse.status).toBe(200);
      const blockedRequests = await blockedListResponse.json() as Array<Record<string, unknown>>;
      expect(blockedRequests).toContainEqual(expect.objectContaining({
        id: accessAlertUnverifiedRequestId,
        alertDeliveryStatus: "blocked_unverified_admin_email",
        alertUndeliveredCount: 2,
      }));
      expect(JSON.stringify(blockedRequests)).not.toContain(recipientEmail);
      expect(JSON.stringify(blockedRequests)).not.toContain("providerMessageId");
      expect(JSON.stringify(blockedRequests)).not.toContain("failureReason");

      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: replacementEmail,
          verification: { status: "verified" },
        }],
      }));
      const verifiedStatusResponse = await fetch(
        `${baseUrl}/workspaces/${accessAlertUnverifiedWorkspaceId}/my-email-verification`,
        {
          headers: {
            "x-test-clerk-user": accessAlertUnverifiedAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(unverifiedAdminToken)}`,
          },
        },
      );
      expect(verifiedStatusResponse.status).toBe(200);
      expect(await verifiedStatusResponse.json()).toEqual({ hasVerifiedEmail: true });
      const stillBlockedListResponse = await fetch(
        `${baseUrl}/workspaces/${accessAlertUnverifiedWorkspaceId}/access-requests`,
        {
          headers: {
            "x-test-clerk-user": accessAlertUnverifiedAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(unverifiedAdminToken)}`,
          },
        },
      );
      expect(stillBlockedListResponse.status).toBe(200);
      expect(await stillBlockedListResponse.json()).toContainEqual(expect.objectContaining({
        id: accessAlertUnverifiedRequestId,
        alertDeliveryStatus: "blocked_unverified_admin_email",
      }));
      const recoveredAt = new Date(firstAttemptAt.getTime() + 5 * 60_000 + 1);
      const recovered = await processWorkspaceAccessRequestAlertJobs(
        recoveredAt,
        accessAlertUnverifiedWorkspaceId,
      );
      expect(recovered).toEqual({ processed: 1, failed: 0 });
      expect(sentRecipients).toEqual([replacementEmail]);

      const recoveredDeliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(recoveredDeliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail,
          status: "superseded",
          attemptCount: 1,
          failureReason: "Recipient is no longer an active workspace administrator",
        }),
        expect.objectContaining({
          recipientEmail: replacementEmail,
          status: "accepted",
          attemptCount: 1,
        }),
        expect.objectContaining({
          recipientEmail: `${accessAlertUnverifiedSuspendedAdminId}@example.com`,
          status: "superseded",
          attemptCount: 1,
          failureReason: "Recipient is no longer an active workspace administrator",
        }),
      ]));
      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob?.status).toBe("complete");

      const recoveredListResponse = await fetch(
        `${baseUrl}/workspaces/${accessAlertUnverifiedWorkspaceId}/access-requests`,
        {
          headers: {
            "x-test-clerk-user": accessAlertUnverifiedAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(unverifiedAdminToken)}`,
          },
        },
      );
      expect(recoveredListResponse.status).toBe(200);
      const recoveredRequests = await recoveredListResponse.json() as Array<Record<string, unknown>>;
      expect(recoveredRequests).toContainEqual(expect.objectContaining({
        id: accessAlertUnverifiedRequestId,
        alertDeliveryStatus: "delivered",
        alertUndeliveredCount: 0,
      }));
      expect(JSON.stringify(recoveredRequests)).not.toContain(recipientEmail);
      expect(JSON.stringify(recoveredRequests)).not.toContain("providerMessageId");
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, accessAlertUnverifiedWorkspaceId));
    }
  });

  it("waits for every active administrator to verify email before delivering access alerts", async () => {
    const firstAttemptAt = new Date();
    const verifiedAdminEmail = `${accessAlertMultiAdminVerifiedAdminId}@example.com`;
    const unverifiedAdminEmail = `${accessAlertMultiAdminUnverifiedAdminId}@example.com`;
    const suspendedAdminEmail = `${accessAlertMultiAdminSuspendedAdminId}@example.com`;
    let secondAdminIsVerified = false;

    await db.insert(vendorWatchWorkspacesTable).values({
      id: accessAlertMultiAdminVerificationWorkspaceId,
      name: "Multiple administrator verification alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: accessAlertMultiAdminVerificationWorkspaceId,
        userId: accessAlertMultiAdminVerifiedAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertMultiAdminVerificationWorkspaceId,
        userId: accessAlertMultiAdminUnverifiedAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertMultiAdminVerificationWorkspaceId,
        userId: accessAlertMultiAdminSuspendedAdminId,
        role: "admin",
        status: "suspended",
      },
    ]);
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessAlertMultiAdminVerificationRequestId,
      workspaceId: accessAlertMultiAdminVerificationWorkspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: accessAlertMultiAdminVerificationRequestId,
      workspaceId: accessAlertMultiAdminVerificationWorkspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${accessAlertMultiAdminVerificationWorkspaceId}`,
      nextAttemptAt: firstAttemptAt,
    }).returning();
    await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values({
      jobId: job!.id,
      recipientEmail: suspendedAdminEmail,
      status: "failed",
      attemptCount: 1,
      nextAttemptAt: firstAttemptAt,
      failureReason: "Previous email attempt failed",
    });

    mocks.getUser.mockImplementation(async (id: string) => {
      if (id === accessAlertMultiAdminVerifiedAdminId) {
        return {
          id,
          emailAddresses: [{
            emailAddress: verifiedAdminEmail,
            verification: { status: "verified" },
          }],
        };
      }
      if (id === accessAlertMultiAdminUnverifiedAdminId) {
        return {
          id,
          emailAddresses: [{
            emailAddress: unverifiedAdminEmail,
            verification: { status: secondAdminIsVerified ? "verified" : "unverified" },
          }],
        };
      }
      return {
        id,
        emailAddresses: [{
          emailAddress: suspendedAdminEmail,
          verification: { status: "unverified" },
        }],
      };
    });
    const sentRecipients: string[] = [];
    mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
      const payload = JSON.parse(String(options.body)) as { to: string[] };
      sentRecipients.push(...payload.to);
      return new Response(JSON.stringify({ id: `accepted-${payload.to[0]}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      const firstResult = await processWorkspaceAccessRequestAlertJobs(
        firstAttemptAt,
        accessAlertMultiAdminVerificationWorkspaceId,
      );
      expect(firstResult).toEqual({ processed: 1, failed: 1 });
      expect(sentRecipients).toEqual([]);
      expect(mocks.getUser).not.toHaveBeenCalledWith(accessAlertMultiAdminSuspendedAdminId);

      const [blockedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(blockedJob).toMatchObject({
        status: "failed",
        attemptCount: 0,
        failureReason: "An active workspace administrator has no verified email address",
      });

      const adminToken = createVendorWatchSessionToken({
        id: accessAlertMultiAdminVerifiedAdminId,
        role: "admin",
        workspaceId: accessAlertMultiAdminVerificationWorkspaceId,
      });
      const listAccessRequests = () => fetch(
        `${baseUrl}/workspaces/${accessAlertMultiAdminVerificationWorkspaceId}/access-requests`,
        {
          headers: {
            "x-test-clerk-user": accessAlertMultiAdminVerifiedAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
          },
        },
      );
      const blockedListResponse = await listAccessRequests();
      expect(blockedListResponse.status).toBe(200);
      expect(await blockedListResponse.json()).toContainEqual(expect.objectContaining({
        id: accessAlertMultiAdminVerificationRequestId,
        alertDeliveryStatus: "blocked_unverified_admin_email",
      }));

      secondAdminIsVerified = true;
      const recoveredAt = new Date(firstAttemptAt.getTime() + 5 * 60_000 + 1);
      const recovered = await processWorkspaceAccessRequestAlertJobs(
        recoveredAt,
        accessAlertMultiAdminVerificationWorkspaceId,
      );
      expect(recovered).toEqual({ processed: 1, failed: 0 });
      expect(sentRecipients.sort()).toEqual([verifiedAdminEmail, unverifiedAdminEmail].sort());
      expect(mocks.getUser).not.toHaveBeenCalledWith(accessAlertMultiAdminSuspendedAdminId);

      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: verifiedAdminEmail,
          status: "accepted",
          attemptCount: 1,
        }),
        expect.objectContaining({
          recipientEmail: unverifiedAdminEmail,
          status: "accepted",
          attemptCount: 1,
        }),
        expect.objectContaining({
          recipientEmail: suspendedAdminEmail,
          status: "superseded",
          failureReason: "Recipient is no longer an active workspace administrator",
        }),
      ]));

      const deliveredListResponse = await listAccessRequests();
      expect(deliveredListResponse.status).toBe(200);
      expect(await deliveredListResponse.json()).toContainEqual(expect.objectContaining({
        id: accessAlertMultiAdminVerificationRequestId,
        alertDeliveryStatus: "delivered",
        alertUndeliveredCount: 0,
      }));
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, accessAlertMultiAdminVerificationWorkspaceId));
    }
  });

  it("adds administrators who become active before an access alert retry", async () => {
    const now = new Date();
    await db.insert(vendorWatchWorkspacesTable).values({
      id: accessAlertActiveWorkspaceId,
      name: "Reactivated administrator alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: accessAlertActiveWorkspaceId,
        userId: accessAlertExistingAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertActiveWorkspaceId,
        userId: accessAlertReactivatedAdminId,
        role: "admin",
        status: "suspended",
      },
    ]);
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessAlertActiveRequestId,
      workspaceId: accessAlertActiveWorkspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: accessAlertActiveRequestId,
      workspaceId: accessAlertActiveWorkspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${accessAlertActiveWorkspaceId}`,
      status: "failed",
      attemptCount: 1,
      nextAttemptAt: new Date(now.getTime() - 1),
    }).returning();
    await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values({
      jobId: job!.id,
      recipientEmail: `${accessAlertExistingAdminId}@example.com`,
      status: "failed",
      attemptCount: 1,
      nextAttemptAt: new Date(now.getTime() - 1),
    });
    await db.update(vendorWatchMembersTable)
      .set({ status: "active" })
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, accessAlertActiveWorkspaceId),
        eq(vendorWatchMembersTable.userId, accessAlertReactivatedAdminId),
      ));
    const sentRecipients: string[] = [];
    mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
      const body = JSON.parse(String(options.body)) as { to: string[] };
      sentRecipients.push(...body.to);
      return new Response(JSON.stringify({ id: `accepted-${body.to[0]}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      const result = await processWorkspaceAccessRequestAlertJobs(now, accessAlertActiveWorkspaceId);
      expect(result).toEqual({ processed: 1, failed: 0 });
      expect(sentRecipients.sort()).toEqual([
        `${accessAlertExistingAdminId}@example.com`,
        `${accessAlertReactivatedAdminId}@example.com`,
      ].sort());

      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toHaveLength(2);
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: `${accessAlertExistingAdminId}@example.com`,
          status: "accepted",
          attemptCount: 2,
        }),
        expect.objectContaining({
          recipientEmail: `${accessAlertReactivatedAdminId}@example.com`,
          status: "accepted",
          attemptCount: 1,
        }),
      ]));
    } finally {
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, accessAlertActiveWorkspaceId));
    }
  });

  it("recovers access alerts when administrator lookup succeeds before the retry limit", async () => {
    const firstAttemptAt = new Date();
    await db.insert(vendorWatchWorkspacesTable).values({
      id: accessAlertLookupFailureWorkspaceId,
      name: "Administrator lookup outage regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: accessAlertLookupFailureWorkspaceId,
        userId: accessAlertLookupFailureAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertLookupFailureWorkspaceId,
        userId: accessAlertLookupAvailableAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertLookupFailureWorkspaceId,
        userId: accessAlertLookupFormerAdminId,
        role: "admin",
        status: "suspended",
      },
    ]);
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessAlertLookupFailureRequestId,
      workspaceId: accessAlertLookupFailureWorkspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: accessAlertLookupFailureRequestId,
      workspaceId: accessAlertLookupFailureWorkspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${accessAlertLookupFailureWorkspaceId}`,
      nextAttemptAt: firstAttemptAt,
    }).returning();
    await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values({
      jobId: job!.id,
      recipientEmail: `${accessAlertLookupFormerAdminId}@example.com`,
      status: "failed",
      attemptCount: 1,
      nextAttemptAt: firstAttemptAt,
      failureReason: "Previous email attempt failed",
    });

    const sentRecipients: string[] = [];
    let lookupAttempts = 0;
    const lookupCounts = new Map<string, number>();
    mocks.getUser.mockImplementation(async (id: string) => {
      lookupAttempts += 1;
      lookupCounts.set(id, (lookupCounts.get(id) ?? 0) + 1);
      if (id === accessAlertLookupFailureAdminId) {
        throw new Error("Identity provider temporarily unavailable");
      }
      return {
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      };
    });
    mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
      const body = JSON.parse(String(options.body)) as { to: string[] };
      sentRecipients.push(...body.to);
      return new Response(JSON.stringify({ id: `accepted-${body.to[0]}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      let retryAt = firstAttemptAt;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const result = await processWorkspaceAccessRequestAlertJobs(
          retryAt,
          accessAlertLookupFailureWorkspaceId,
        );
        expect(result).toEqual({ processed: 1, failed: 1 });
        expect(sentRecipients).toEqual([]);
        expect([...lookupCounts.entries()].sort()).toEqual([
          [accessAlertLookupAvailableAdminId, attempt],
          [accessAlertLookupFailureAdminId, attempt],
        ].sort());

        const [stillFailedJob] = await db.select()
          .from(vendorWatchAccessRequestAlertJobsTable)
          .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
        expect(stillFailedJob).toMatchObject({
          status: "failed",
          attemptCount: attempt,
          failureReason: "Identity provider temporarily unavailable",
        });
        const [stillFailedDelivery] = await db.select()
          .from(vendorWatchAccessRequestAlertDeliveriesTable)
          .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
        expect(stillFailedDelivery).toMatchObject({
          recipientEmail: `${accessAlertLookupFormerAdminId}@example.com`,
          status: "failed",
          attemptCount: 1,
          failureReason: "Previous email attempt failed",
        });
        const attemptDeliveries = await db.select()
          .from(vendorWatchAccessRequestAlertDeliveriesTable)
          .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
        expect(attemptDeliveries).toHaveLength(1);
        retryAt = new Date(retryAt.getTime() + 5 * 60_000 + 1);
      }

      mocks.getUser.mockImplementation(async (id: string) => {
        lookupAttempts += 1;
        lookupCounts.set(id, (lookupCounts.get(id) ?? 0) + 1);
        return {
          id,
          emailAddresses: [{
            emailAddress: `${id}@example.com`,
            verification: { status: "verified" },
          }],
        };
      });
      const recoveredAt = new Date(retryAt.getTime() + 5 * 60_000 + 1);
      const recovered = await processWorkspaceAccessRequestAlertJobs(
        recoveredAt,
        accessAlertLookupFailureWorkspaceId,
      );
      expect(recovered).toEqual({ processed: 1, failed: 0 });
      expect(lookupAttempts).toBe(6);
      expect([...lookupCounts.entries()].sort()).toEqual([
        [accessAlertLookupAvailableAdminId, 3],
        [accessAlertLookupFailureAdminId, 3],
      ].sort());
      expect(sentRecipients.sort()).toEqual([
        `${accessAlertLookupAvailableAdminId}@example.com`,
        `${accessAlertLookupFailureAdminId}@example.com`,
      ].sort());

      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: `${accessAlertLookupFormerAdminId}@example.com`,
          status: "superseded",
          attemptCount: 1,
          failureReason: "Recipient is no longer an active workspace administrator",
        }),
        expect.objectContaining({
          recipientEmail: `${accessAlertLookupAvailableAdminId}@example.com`,
          status: "accepted",
          attemptCount: 1,
        }),
        expect.objectContaining({
          recipientEmail: `${accessAlertLookupFailureAdminId}@example.com`,
          status: "accepted",
          attemptCount: 1,
        }),
      ]));
      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob).toMatchObject({ status: "complete", attemptCount: 3 });
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, accessAlertLookupFailureWorkspaceId));
    }
  });

  it("stops administrator lookup retries after the bounded job attempt limit", async () => {
    const firstAttemptAt = new Date();
    const workspaceId = `workspace-regression-access-alert-lookup-exhausted-${runId}`;
    const accessRequestId = `workspace-regression-access-alert-lookup-exhausted-request-${runId}`;
    const adminId = `workspace-regression-access-alert-lookup-exhausted-admin-${runId}`;
    const lookupFailure = "Identity provider temporarily unavailable";

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Exhausted administrator lookup regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId,
      userId: adminId,
      role: "admin",
      status: "active",
    });
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessRequestId,
      workspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId,
      workspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
      nextAttemptAt: firstAttemptAt,
    }).returning();

    let lookupAttempts = 0;
    mocks.getUser.mockImplementation(async () => {
      lookupAttempts += 1;
      throw new Error(lookupFailure);
    });
    try {
      let attemptAt = firstAttemptAt;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const result = await processWorkspaceAccessRequestAlertJobs(attemptAt, workspaceId);
        expect(result).toEqual({ processed: 1, failed: 1 });
        expect(lookupAttempts).toBe(attempt);

        const [failedJob] = await db.select()
          .from(vendorWatchAccessRequestAlertJobsTable)
          .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
        expect(failedJob).toMatchObject({
          status: "failed",
          attemptCount: attempt,
          failureReason: attempt === 3
            ? `Administrator lookup failed after 3 attempts: ${lookupFailure}`
            : lookupFailure,
        });
        attemptAt = new Date(attemptAt.getTime() + 5 * 60_000 + 1);
      }

      const afterExhaustion = await processWorkspaceAccessRequestAlertJobs(
        new Date(attemptAt.getTime() + 5 * 60_000 + 1),
        workspaceId,
      );
      expect(afterExhaustion).toEqual({ processed: 0, failed: 0 });
      expect(lookupAttempts).toBe(3);
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("lets a same-workspace administrator restart an exhausted lookup alert without resending accepted email", async () => {
    const workspaceId = `workspace-regression-access-alert-manual-retry-${runId}`;
    const otherWorkspaceId = `workspace-regression-access-alert-manual-retry-other-${runId}`;
    const requestId = `workspace-regression-access-alert-manual-retry-request-${runId}`;
    const adminId = `workspace-regression-access-alert-manual-retry-admin-${runId}`;
    const memberId = `workspace-regression-access-alert-manual-retry-member-${runId}`;
    const otherAdminId = `workspace-regression-access-alert-manual-retry-other-admin-${runId}`;
    const acceptedAdminId = `workspace-regression-access-alert-previous-admin-${runId}`;
    const formerAdminId = `workspace-regression-access-alert-former-admin-${runId}`;
    const adminToken = createVendorWatchSessionToken({
      id: adminId,
      role: "admin",
      workspaceId,
    });
    const memberToken = createVendorWatchSessionToken({
      id: memberId,
      role: "member",
      workspaceId,
    });
    const otherAdminToken = createVendorWatchSessionToken({
      id: otherAdminId,
      role: "admin",
      workspaceId: otherWorkspaceId,
    });
    const adminHeaders = {
      "x-test-clerk-user": adminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
    };
    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        { id: workspaceId, name: "Manual alert retry regression", createdBy: "test" },
        { id: otherWorkspaceId, name: "Other alert retry workspace", createdBy: "test" },
      ]);
      await db.insert(vendorWatchMembersTable).values([
        { workspaceId, userId: adminId, role: "admin", status: "active" },
        { workspaceId, userId: memberId, role: "member", status: "active" },
        { workspaceId, userId: acceptedAdminId, role: "admin", status: "suspended" },
        { workspaceId, userId: formerAdminId, role: "admin", status: "suspended" },
        { workspaceId: otherWorkspaceId, userId: otherAdminId, role: "admin", status: "active" },
      ]);
      await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
        id: requestId,
        workspaceId,
        userId: accessRequestUserId,
        email: `${accessRequestUserId}@example.com`,
      });
      const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
        accessRequestId: requestId,
        workspaceId,
        requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
        status: "failed",
        attemptCount: 3,
        nextAttemptAt: new Date(Date.now() + 60_000),
        failureReason: "Administrator lookup failed after 3 attempts: provider-token=do-not-return; admin-private@example.com",
      }).returning();
      await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values([
        {
          jobId: job!.id,
          recipientEmail: `${acceptedAdminId}@example.com`,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "provider-already-accepted",
        },
        {
          jobId: job!.id,
          recipientEmail: `${formerAdminId}@example.com`,
          status: "failed",
          attemptCount: 2,
          failureReason: "Provider authentication rejected: credential=private-value; former-admin-private@example.com",
        },
      ]);

      const listed = await fetch(`${baseUrl}/workspaces/${workspaceId}/access-requests`, {
        headers: adminHeaders,
      });
      expect(listed.status).toBe(200);
      const listedRequests = await listed.json() as Array<Record<string, unknown>>;
      expect(listedRequests).toContainEqual(expect.objectContaining({
        id: requestId,
        alertRetryAvailable: true,
        alertDeliveryStatus: "exhausted",
        alertUndeliveredCount: 1,
      }));
      const serializedRequests = JSON.stringify(listedRequests);
      expect(serializedRequests).not.toContain("provider-token=do-not-return");
      expect(serializedRequests).not.toContain("credential=private-value");
      expect(serializedRequests).not.toContain(`${acceptedAdminId}@example.com`);
      expect(serializedRequests).not.toContain(`${formerAdminId}@example.com`);
      expect(serializedRequests).not.toContain("admin-private@example.com");

      const anonymousRetry = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/access-requests/${requestId}/alert/retry`,
        { method: "POST" },
      );
      expect(anonymousRetry.status).toBe(401);

      const memberRetry = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/access-requests/${requestId}/alert/retry`,
        {
          method: "POST",
          headers: {
            "x-test-clerk-user": memberId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(memberToken)}`,
          },
        },
      );
      expect(memberRetry.status).toBe(403);

      const crossWorkspaceRetry = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/access-requests/${requestId}/alert/retry`,
        {
          method: "POST",
          headers: {
            "x-test-clerk-user": otherAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(otherAdminToken)}`,
          },
        },
      );
      expect(crossWorkspaceRetry.status).toBe(403);

      const restarted = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/access-requests/${requestId}/alert/retry`,
        { method: "POST", headers: adminHeaders },
      );
      expect(restarted.status).toBe(200);
      await expect(restarted.json()).resolves.toEqual({ restarted: true });
      const secondRestart = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/access-requests/${requestId}/alert/retry`,
        { method: "POST", headers: adminHeaders },
      );
      expect(secondRestart.status).toBe(409);

      const activeAdminLookups: string[] = [];
      mocks.getUser.mockClear();
      mocks.getUser.mockImplementation(async (id: string) => {
        activeAdminLookups.push(id);
        return {
          id,
          emailAddresses: [{
            emailAddress: `${id}@example.com`,
            verification: { status: "verified" },
          }],
        };
      });
      const providerRecipients: string[] = [];
      const providerKeys: string[] = [];
      mocks.emailProxy.mockClear();
      mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
        const payload = JSON.parse(String(options.body)) as { to: string[] };
        providerRecipients.push(...payload.to);
        providerKeys.push((options.headers as Record<string, string>)["Idempotency-Key"]!);
        return new Response(JSON.stringify({ id: "provider-recovered-alert" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const processed = await processWorkspaceAccessRequestAlertJobs(new Date(), workspaceId);
      expect(processed).toEqual({ processed: 1, failed: 0 });
      expect(activeAdminLookups).toEqual([adminId]);
      expect(providerRecipients).toEqual([`${adminId}@example.com`]);
      expect(providerKeys).toHaveLength(1);
      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: `${acceptedAdminId}@example.com`,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "provider-already-accepted",
        }),
        expect.objectContaining({
          recipientEmail: `${formerAdminId}@example.com`,
          status: "superseded",
          attemptCount: 0,
        }),
        expect.objectContaining({
          recipientEmail: `${adminId}@example.com`,
          status: "accepted",
          attemptCount: 1,
        }),
      ]));
      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob?.status).toBe("complete");
      expect(mocks.emailProxy).toHaveBeenCalledTimes(1);

      const listedAfterRestart = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/access-requests`,
        { headers: adminHeaders },
      );
      await expect(listedAfterRestart.json()).resolves.toMatchObject([
        { id: requestId, alertRetryAvailable: false },
      ]);
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable).where(inArray(
        vendorWatchWorkspacesTable.id,
        [workspaceId, otherWorkspaceId],
      ));
    }
  });

  it("lets an active workspace administrator restart an exhausted recipient delivery without resending accepted alerts", async () => {
    const workspaceId = `workspace-regression-access-alert-recipient-retry-${runId}`;
    const requestId = `workspace-regression-access-alert-recipient-retry-request-${runId}`;
    const adminId = `workspace-regression-access-alert-recipient-retry-admin-${runId}`;
    const suspendedAdminId = `workspace-regression-access-alert-recipient-retry-suspended-${runId}`;
    const acceptedAdminId = `workspace-regression-access-alert-recipient-retry-accepted-${runId}`;
    const recipientEmail = `${adminId}@example.com`;
    const acceptedEmail = `${acceptedAdminId}@example.com`;
    const adminToken = createVendorWatchSessionToken({
      id: adminId,
      role: "admin",
      workspaceId,
    });
    const suspendedAdminToken = createVendorWatchSessionToken({
      id: suspendedAdminId,
      role: "admin",
      workspaceId,
    });
    const adminHeaders = {
      "x-test-clerk-user": adminId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(adminToken)}`,
    };
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Exhausted recipient retry regression",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values([
        { workspaceId, userId: adminId, role: "admin", status: "active" },
        { workspaceId, userId: suspendedAdminId, role: "admin", status: "suspended" },
        { workspaceId, userId: acceptedAdminId, role: "admin", status: "suspended" },
      ]);
      await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
        id: requestId,
        workspaceId,
        userId: accessRequestUserId,
        email: `${accessRequestUserId}@example.com`,
      });
      const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
        accessRequestId: requestId,
        workspaceId,
        requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
        status: "failed",
        attemptCount: ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
        nextAttemptAt: new Date(Date.now() + 60_000),
        failureReason: "One or more administrator alerts could not be delivered",
      }).returning();
      const [exhaustedDelivery] = await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values([
        {
          jobId: job!.id,
          recipientEmail,
          status: "failed",
          attemptCount: ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
          nextAttemptAt: new Date(Date.now() + 60_000),
          failureReason: "Provider failed: credential=private-value; recipient-private@example.com",
        },
        {
          jobId: job!.id,
          recipientEmail: acceptedEmail,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "already-accepted",
        },
      ]).returning();

      const suspendedRetry = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/access-requests/${requestId}/alert/retry`,
        {
          method: "POST",
          headers: {
            "x-test-clerk-user": suspendedAdminId,
            cookie: `vendor_watch_active_workspace=${encodeURIComponent(suspendedAdminToken)}`,
          },
        },
      );
      expect(suspendedRetry.status).toBe(403);

      const listed = await fetch(`${baseUrl}/workspaces/${workspaceId}/access-requests`, {
        headers: adminHeaders,
      });
      expect(listed.status).toBe(200);
      const listedRequests = await listed.json() as Array<Record<string, unknown>>;
      expect(listedRequests).toContainEqual(expect.objectContaining({
        id: requestId,
        alertRetryAvailable: true,
        alertDeliveryStatus: "exhausted",
        alertUndeliveredCount: 1,
      }));
      const serializedRequests = JSON.stringify(listedRequests);
      expect(serializedRequests).not.toContain("credential=private-value");
      expect(serializedRequests).not.toContain("recipient-private@example.com");
      expect(serializedRequests).not.toContain(recipientEmail);
      expect(serializedRequests).not.toContain(acceptedEmail);

      const restarted = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/access-requests/${requestId}/alert/retry`,
        { method: "POST", headers: adminHeaders },
      );
      expect(restarted.status).toBe(200);
      await expect(restarted.json()).resolves.toEqual({ restarted: true });
      const [resetJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      const [resetDelivery] = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.id, exhaustedDelivery!.id));
      expect(resetJob).toMatchObject({ status: "failed", attemptCount: 0, failureReason: null });
      expect(resetDelivery).toMatchObject({
        id: exhaustedDelivery!.id,
        recipientEmail,
        status: "failed",
        attemptCount: 0,
        failureReason: null,
      });
      const [acceptedDelivery] = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(and(
          eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id),
          eq(vendorWatchAccessRequestAlertDeliveriesTable.recipientEmail, acceptedEmail),
        ));
      expect(acceptedDelivery).toMatchObject({
        recipientEmail: acceptedEmail,
        status: "accepted",
        attemptCount: 1,
        providerMessageId: "already-accepted",
      });

      const providerRecipients: string[] = [];
      mocks.emailProxy.mockClear();
      mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
        const payload = JSON.parse(String(options.body)) as { to: string[] };
        providerRecipients.push(...payload.to);
        return new Response(JSON.stringify({ id: "provider-retried-alert" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      const processed = await processWorkspaceAccessRequestAlertJobs(new Date(), workspaceId);
      expect(processed).toEqual({ processed: 1, failed: 0 });
      expect(providerRecipients).toEqual([recipientEmail]);
      expect(mocks.emailProxy).toHaveBeenCalledTimes(1);

      const [retriedDelivery] = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.id, exhaustedDelivery!.id));
      expect(retriedDelivery).toMatchObject({
        id: exhaustedDelivery!.id,
        recipientEmail,
        status: "accepted",
        attemptCount: 1,
      });
      const listedAfterRetry = await fetch(
        `${baseUrl}/workspaces/${workspaceId}/access-requests`,
        { headers: adminHeaders },
      );
      await expect(listedAfterRetry.json()).resolves.toMatchObject([
        { id: requestId, alertRetryAvailable: false, alertDeliveryStatus: "delivered" },
      ]);
    } finally {
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("does not retry a failed legacy address when an equivalent delivery was accepted", async () => {
    const workspaceId = `workspace-regression-access-alert-accepted-legacy-${runId}`;
    const requestId = `workspace-regression-access-alert-accepted-legacy-request-${runId}`;
    const adminId = `workspace-regression-access-alert-accepted-legacy-admin-${runId}`;
    const currentEmail = `${adminId}@example.com`;
    const acceptedLegacyEmail = `  ${currentEmail.toUpperCase()}  `;
    const failedLegacyEmail = `\t${currentEmail.toLowerCase()} `;
    const now = new Date();

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Accepted legacy alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId,
      userId: adminId,
      role: "admin",
      status: "active",
    });
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: requestId,
      workspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: requestId,
      workspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
      status: "pending",
      attemptCount: 0,
      nextAttemptAt: now,
    }).returning();
    const [acceptedDelivery] = await db
      .insert(vendorWatchAccessRequestAlertDeliveriesTable)
      .values({
        jobId: job!.id,
        recipientEmail: acceptedLegacyEmail,
        status: "accepted",
        attemptCount: 1,
        nextAttemptAt: now,
        providerMessageId: "already-accepted-legacy-alert",
      })
      .returning();
    const [failedDelivery] = await db
      .insert(vendorWatchAccessRequestAlertDeliveriesTable)
      .values({
        jobId: job!.id,
        recipientEmail: failedLegacyEmail,
        status: "failed",
        attemptCount: 1,
        nextAttemptAt: now,
        failureReason: "Previous attempt failed",
      })
      .returning();

    mocks.emailProxy.mockClear();
    mocks.getUser.mockImplementation(async (id: string) => ({
      id,
      emailAddresses: [{
        emailAddress: currentEmail,
        verification: { status: "verified" },
      }],
    }));
    try {
      expect(await processWorkspaceAccessRequestAlertJobs(now, workspaceId))
        .toEqual({ processed: 1, failed: 0 });
      expect(mocks.emailProxy).not.toHaveBeenCalled();

      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toHaveLength(2);
      expect(deliveries.find(({ id }) => id === acceptedDelivery!.id))
        .toEqual(acceptedDelivery);
      expect(deliveries.find(({ id }) => id === failedDelivery!.id)).toMatchObject({
        id: failedDelivery!.id,
        recipientEmail: failedLegacyEmail,
        status: "superseded",
        attemptCount: 1,
        failureReason: "Equivalent recipient already has an accepted delivery",
      });

      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob).toMatchObject({
        status: "complete",
        attemptCount: 1,
        failureReason: null,
        completedAt: now,
      });
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("reconciles a superseded verified address when it becomes current again", async () => {
    const firstAttemptAt = new Date();
    const secondAttemptAt = new Date(firstAttemptAt.getTime() + 5 * 60_000 + 1);
    const finalAttemptAt = new Date(firstAttemptAt.getTime() + 10 * 60_000 + 2);
    const firstEmail = `${accessAlertChangedEmailAdminId}@example.com`;
    const secondEmail = `${accessAlertChangedEmailAdminId}-current@example.com`;
    const stableEmail = `${accessAlertChangedEmailStableAdminId}@example.com`;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: accessAlertChangedEmailWorkspaceId,
      name: "Changed verified email alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: accessAlertChangedEmailWorkspaceId,
        userId: accessAlertChangedEmailAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: accessAlertChangedEmailWorkspaceId,
        userId: accessAlertChangedEmailStableAdminId,
        role: "admin",
        status: "active",
      },
    ]);
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: accessAlertChangedEmailRequestId,
      workspaceId: accessAlertChangedEmailWorkspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: accessAlertChangedEmailRequestId,
      workspaceId: accessAlertChangedEmailWorkspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${accessAlertChangedEmailWorkspaceId}`,
      status: "pending",
      attemptCount: 0,
      nextAttemptAt: firstAttemptAt,
    }).returning();
    const [acceptedStableDelivery] = await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values([
      {
        jobId: job!.id,
        recipientEmail: stableEmail,
        status: "accepted",
        attemptCount: 1,
        nextAttemptAt: firstAttemptAt,
        providerMessageId: "already-accepted-stable-alert",
      },
    ]).returning();

    const deliveredRecipients: string[] = [];
    const attemptsByRecipient = new Map<string, number>();
    let currentEmail = firstEmail;
    mocks.emailProxy.mockClear();
    mocks.getUser.mockImplementation(async (id: string) => ({
      id,
      emailAddresses: [{
        emailAddress: id === accessAlertChangedEmailAdminId
          ? currentEmail
          : stableEmail,
        verification: { status: "verified" },
      }],
    }));
    mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
      const body = JSON.parse(String(options.body)) as { to: string[] };
      const recipientEmail = body.to[0]!;
      deliveredRecipients.push(recipientEmail);
      const recipientAttempt = (attemptsByRecipient.get(recipientEmail) ?? 0) + 1;
      attemptsByRecipient.set(recipientEmail, recipientAttempt);
      return new Response(JSON.stringify({
        id: `accepted-${recipientEmail}`,
      }), {
        status: recipientAttempt === 1 ? 500 : 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      expect(await processWorkspaceAccessRequestAlertJobs(
        firstAttemptAt,
        accessAlertChangedEmailWorkspaceId,
      )).toEqual({ processed: 1, failed: 1 });
      currentEmail = secondEmail;
      expect(await processWorkspaceAccessRequestAlertJobs(
        secondAttemptAt,
        accessAlertChangedEmailWorkspaceId,
      )).toEqual({ processed: 1, failed: 1 });
      currentEmail = firstEmail;
      expect(await processWorkspaceAccessRequestAlertJobs(
        finalAttemptAt,
        accessAlertChangedEmailWorkspaceId,
      )).toEqual({ processed: 1, failed: 0 });
      expect(deliveredRecipients).toEqual([firstEmail, secondEmail, firstEmail]);
      expect(mocks.emailProxy).toHaveBeenCalledTimes(3);

      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toHaveLength(3);
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: firstEmail,
          status: "accepted",
          attemptCount: 2,
          providerMessageId: `accepted-${firstEmail}`,
        }),
        expect.objectContaining({
          recipientEmail: secondEmail,
          status: "superseded",
          attemptCount: 1,
          failureReason: "Recipient is no longer an active workspace administrator",
        }),
        expect.objectContaining({
          recipientEmail: stableEmail,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "already-accepted-stable-alert",
        }),
      ]));
      expect(deliveries.find(({ recipientEmail }) => recipientEmail === stableEmail))
        .toEqual(acceptedStableDelivery);
      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob).toMatchObject({
        status: "complete",
        attemptCount: 3,
        failureReason: null,
        completedAt: finalAttemptAt,
      });
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, accessAlertChangedEmailWorkspaceId));
    }
  });

  it("keeps a failed normalized access alert retry on its stable delivery row", async () => {
    const workspaceId = `workspace-regression-access-alert-normalized-${runId}`;
    const requestId = `workspace-regression-access-alert-normalized-request-${runId}`;
    const adminId = `workspace-regression-access-alert-normalized-admin-${runId}`;
    const stableAdminId = `workspace-regression-access-alert-normalized-stable-admin-${runId}`;
    const currentEmail = `${adminId}@example.com`;
    const legacyEmail = `  ${currentEmail.toUpperCase()}  `;
    const duplicateLegacyEmail = `\t${currentEmail.toLowerCase()} `;
    const thirdLegacyEmail = ` ${currentEmail.toUpperCase()} `;
    const stableEmail = `${stableAdminId}@example.com`;
    const now = new Date();
    const retryAt = new Date(now.getTime() + 5 * 60_000 + 1);

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Normalized access alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values([
      { workspaceId, userId: adminId, role: "admin", status: "active" },
      { workspaceId, userId: stableAdminId, role: "admin", status: "active" },
    ]);
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: requestId,
      workspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: requestId,
      workspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
      status: "pending",
      attemptCount: 0,
      nextAttemptAt: now,
    }).returning();
    const [legacyDelivery] = await db
      .insert(vendorWatchAccessRequestAlertDeliveriesTable)
      .values([
        {
          jobId: job!.id,
          recipientEmail: legacyEmail,
          status: "pending",
          attemptCount: 0,
          nextAttemptAt: now,
        },
      ])
      .returning();
    const [duplicateLegacyDelivery] = await db
      .insert(vendorWatchAccessRequestAlertDeliveriesTable)
      .values({
        jobId: job!.id,
        recipientEmail: duplicateLegacyEmail,
        status: "pending",
        attemptCount: 0,
        nextAttemptAt: now,
      })
      .returning();
    const [thirdLegacyDelivery] = await db
      .insert(vendorWatchAccessRequestAlertDeliveriesTable)
      .values({
        jobId: job!.id,
        recipientEmail: thirdLegacyEmail,
        status: "pending",
        attemptCount: 0,
        nextAttemptAt: now,
      })
      .returning();
    const [acceptedStableDelivery] = await db
      .insert(vendorWatchAccessRequestAlertDeliveriesTable)
      .values({
        jobId: job!.id,
        recipientEmail: stableEmail,
        status: "accepted",
        attemptCount: 1,
        nextAttemptAt: now,
        providerMessageId: "already-accepted-stable-alert",
      })
      .returning();

    const deliveredRecipients: string[] = [];
    let providerAttempt = 0;
    mocks.emailProxy.mockClear();
    mocks.getUser.mockImplementation(async (id: string) => ({
      id,
      emailAddresses: [{
        emailAddress: id === adminId ? currentEmail : stableEmail,
        verification: { status: "verified" },
      }],
    }));
    mocks.emailProxy.mockImplementation(async (_service, _path, options) => {
      providerAttempt += 1;
      deliveredRecipients.push((JSON.parse(String(options.body)) as { to: string[] }).to[0]!);
      return new Response(JSON.stringify({ id: "accepted-normalized-alert" }), {
        status: providerAttempt === 1 ? 500 : 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      expect(await processWorkspaceAccessRequestAlertJobs(now, workspaceId))
        .toEqual({ processed: 1, failed: 1 });
      expect(legacyDelivery!.id).toBeLessThan(duplicateLegacyDelivery!.id);
      expect(duplicateLegacyDelivery!.id).toBeLessThan(thirdLegacyDelivery!.id);
      expect(deliveredRecipients).toEqual([currentEmail]);
      expect(mocks.emailProxy).toHaveBeenCalledTimes(1);

      let deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toHaveLength(4);
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: legacyDelivery!.id,
          recipientEmail: legacyEmail,
          status: "failed",
          attemptCount: 1,
          failureReason: expect.any(String),
        }),
        expect.objectContaining({
          id: duplicateLegacyDelivery!.id,
          status: "superseded",
          attemptCount: 0,
          failureReason: "Duplicate unresolved delivery for normalized recipient",
        }),
        expect.objectContaining({
          id: thirdLegacyDelivery!.id,
          status: "superseded",
          attemptCount: 0,
          failureReason: "Duplicate unresolved delivery for normalized recipient",
        }),
        expect.objectContaining({
          id: acceptedStableDelivery!.id,
          recipientEmail: stableEmail,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "already-accepted-stable-alert",
        }),
      ]));
      expect(deliveries.find(({ id }) => id === acceptedStableDelivery!.id))
        .toEqual(acceptedStableDelivery);
      expect(deliveries.filter(({ status }) => status === "accepted")).toHaveLength(1);
      const [failedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(failedJob?.status).toBe("failed");

      expect(await processWorkspaceAccessRequestAlertJobs(retryAt, workspaceId))
        .toEqual({ processed: 1, failed: 0 });
      expect(deliveredRecipients).toEqual([currentEmail, currentEmail]);
      expect(mocks.emailProxy).toHaveBeenCalledTimes(2);

      deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toHaveLength(4);
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: legacyDelivery!.id,
          recipientEmail: legacyEmail,
          status: "accepted",
          attemptCount: 2,
          providerMessageId: "accepted-normalized-alert",
        }),
        expect.objectContaining({
          id: duplicateLegacyDelivery!.id,
          status: "superseded",
          attemptCount: 0,
          failureReason: "Duplicate unresolved delivery for normalized recipient",
        }),
        expect.objectContaining({
          id: thirdLegacyDelivery!.id,
          status: "superseded",
          attemptCount: 0,
          failureReason: "Duplicate unresolved delivery for normalized recipient",
        }),
        expect.objectContaining({
          id: acceptedStableDelivery!.id,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "already-accepted-stable-alert",
        }),
      ]));
      expect(deliveries.find(({ id }) => id === acceptedStableDelivery!.id))
        .toEqual(acceptedStableDelivery);
      expect(deliveries.filter(({ status }) => status === "accepted")).toHaveLength(2);
      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob?.status).toBe("complete");
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps an exhausted normalized access alert as owner across later processing passes", async () => {
    const workspaceId = `workspace-regression-access-alert-exhausted-${runId}`;
    const requestId = `workspace-regression-access-alert-exhausted-request-${runId}`;
    const adminId = `workspace-regression-access-alert-exhausted-admin-${runId}`;
    const currentEmail = `${adminId}@example.com`;
    const stableEmail = `  ${currentEmail.toUpperCase()} `;
    const duplicateEmail = `\t${currentEmail.toLowerCase()} `;
    const now = new Date();
    const retryAt = new Date(now.getTime() + 5 * 60_000 + 1);

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Exhausted normalized access alert regression",
      createdBy: "test",
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId,
      userId: adminId,
      role: "admin",
      status: "active",
    });
    await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
      id: requestId,
      workspaceId,
      userId: accessRequestUserId,
      email: `${accessRequestUserId}@example.com`,
    });
    const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
      accessRequestId: requestId,
      workspaceId,
      requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
      status: "pending",
      attemptCount: 0,
      nextAttemptAt: now,
    }).returning();
    const [stableDelivery] = await db
      .insert(vendorWatchAccessRequestAlertDeliveriesTable)
      .values({
        jobId: job!.id,
        recipientEmail: stableEmail,
        status: "failed",
        attemptCount: ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
        nextAttemptAt: now,
        failureReason: "Previous email attempts failed",
      })
      .returning();
    const [duplicateDelivery] = await db
      .insert(vendorWatchAccessRequestAlertDeliveriesTable)
      .values({
        jobId: job!.id,
        recipientEmail: duplicateEmail,
        status: "pending",
        attemptCount: 0,
        nextAttemptAt: now,
      })
      .returning();

    mocks.emailProxy.mockClear();
    mocks.getUser.mockImplementation(async (id: string) => ({
      id,
      emailAddresses: [{
        emailAddress: currentEmail,
        verification: { status: "verified" },
      }],
    }));
    try {
      expect(stableDelivery!.id).toBeLessThan(duplicateDelivery!.id);
      expect(await processWorkspaceAccessRequestAlertJobs(now, workspaceId))
        .toEqual({ processed: 1, failed: 1 });
      expect(mocks.emailProxy).not.toHaveBeenCalled();

      let deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: stableDelivery!.id,
          recipientEmail: stableEmail,
          status: "failed",
          attemptCount: ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
        }),
        expect.objectContaining({
          id: duplicateDelivery!.id,
          recipientEmail: duplicateEmail,
          status: "superseded",
          attemptCount: 0,
          failureReason: "Duplicate unresolved delivery for normalized recipient",
        }),
      ]));

      // A later scheduler pass must preserve the same owner, not revive the duplicate.
      expect(await processWorkspaceAccessRequestAlertJobs(retryAt, workspaceId))
        .toEqual({ processed: 1, failed: 1 });
      expect(mocks.emailProxy).not.toHaveBeenCalled();
      deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: stableDelivery!.id,
          status: "failed",
          attemptCount: ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
        }),
        expect.objectContaining({
          id: duplicateDelivery!.id,
          status: "superseded",
          attemptCount: 0,
          failureReason: "Duplicate unresolved delivery for normalized recipient",
        }),
      ]));
    } finally {
      mocks.getUser.mockImplementation(async (id: string) => ({
        id,
        emailAddresses: [{
          emailAddress: `${id}@example.com`,
          verification: { status: "verified" },
        }],
      }));
      mocks.emailProxy.mockImplementation(async () => new Response(JSON.stringify({ id: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("allows only one of two API workers to restart an exhausted access alert", async () => {
    const workspaceId = `workspace-regression-access-alert-restart-race-${runId}`;
    const requestId = `workspace-regression-access-alert-restart-race-request-${runId}`;
    const adminAId = `workspace-regression-access-alert-restart-race-admin-a-${runId}`;
    const adminBId = `workspace-regression-access-alert-restart-race-admin-b-${runId}`;
    const formerAdminId = `workspace-regression-access-alert-restart-race-former-${runId}`;
    const workers: InvitationServerWorker[] = [];
    let releaseJobLock: (() => void) | undefined;
    let jobLockHolder: Promise<unknown> | undefined;
    let restartRequests: Promise<Response>[] = [];

    const makeAdminHeaders = (userId: string) => {
      const token = createVendorWatchSessionToken({
        id: userId,
        role: "admin",
        workspaceId,
      });
      return {
        "x-test-clerk-user": userId,
        cookie: `vendor_watch_active_workspace=${encodeURIComponent(token)}`,
      };
    };
    const retryUrl = (worker: InvitationServerWorker) =>
      `${worker.baseUrl}/workspaces/${workspaceId}/access-requests/${requestId}/alert/retry`;

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Cross-worker access alert restart race",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values([
        { workspaceId, userId: adminAId, role: "admin", status: "active" },
        { workspaceId, userId: adminBId, role: "admin", status: "active" },
        { workspaceId, userId: formerAdminId, role: "admin", status: "suspended" },
      ]);
      await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
        id: requestId,
        workspaceId,
        userId: accessRequestUserId,
        email: `${accessRequestUserId}@example.com`,
      });
      const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
        accessRequestId: requestId,
        workspaceId,
        requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
        status: "failed",
        attemptCount: 3,
        nextAttemptAt: new Date(Date.now() + 60_000),
        failureReason: "Administrator lookup failed after 3 attempts: Identity provider temporarily unavailable",
      }).returning();
      await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values([
        {
          jobId: job!.id,
          recipientEmail: `${adminAId}@example.com`,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "provider-accepted-before-restart-race",
        },
        {
          jobId: job!.id,
          recipientEmail: `${formerAdminId}@example.com`,
          status: "failed",
          attemptCount: 2,
          failureReason: "Previous email attempt failed",
        },
      ]);

      workers.push(
        startInvitationServerWorker(await reserveLocalPort()),
        startInvitationServerWorker(await reserveLocalPort()),
      );
      await Promise.all(workers.map(waitForInvitationServer));

      let jobLocked!: () => void;
      const jobLockedObserved = new Promise<void>((resolve) => {
        jobLocked = resolve;
      });
      const jobLockReleased = new Promise<void>((resolve) => {
        releaseJobLock = resolve;
      });
      jobLockHolder = db.transaction(async (transaction) => {
        await transaction
          .select({ id: vendorWatchAccessRequestAlertJobsTable.id })
          .from(vendorWatchAccessRequestAlertJobsTable)
          .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id))
          .for("update");
        jobLocked();
        await jobLockReleased;
      });
      await jobLockedObserved;

      restartRequests = workers.map((worker, index) => fetch(retryUrl(worker), {
        method: "POST",
        headers: makeAdminHeaders(index === 0 ? adminAId : adminBId),
      }));
      await waitForBlockedAccessAlertRestarts(2);
      releaseJobLock();
      const restartResponses = await Promise.all(restartRequests);
      expect(restartResponses.map(({ status }) => status).sort()).toEqual([200, 409]);
      const successfulRestart = restartResponses.find(({ status }) => status === 200)!;
      await expect(successfulRestart.json()).resolves.toEqual({ restarted: true });
      const rejectedRestarts = restartResponses.filter(({ status }) => status === 409);
      expect(rejectedRestarts).toHaveLength(1);
      await expect(rejectedRestarts[0]!.json()).resolves.toMatchObject({
        error: "No exhausted access alert is available to restart for this request",
      });

      const processorResponses = await Promise.all(workers.map((worker) =>
        fetch(
          `${worker.baseUrl}/__worker/process-access-request-alerts?workspaceId=${workspaceId}`,
          { method: "POST" },
        ),
      ));
      expect(processorResponses.every((response) => response.ok)).toBe(true);
      const processorResults = await Promise.all(processorResponses.map((response) => response.json())) as Array<{
        processed: number;
        failed: number;
      }>;
      expect(processorResults.reduce((total, result) => total + result.processed, 0)).toBe(1);
      expect(processorResults.reduce((total, result) => total + result.failed, 0)).toBe(0);

      const workerMetrics = await Promise.all(workers.map(async (worker) => {
        const response = await fetch(`${worker.baseUrl}/__worker/metrics`);
        expect(response.ok).toBe(true);
        return response.json() as Promise<{ accessRequestEmails: string[] }>;
      }));
      expect(workerMetrics.flatMap(({ accessRequestEmails }) => accessRequestEmails)).toEqual([
        `${adminBId}@example.com`,
      ]);

      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries).toHaveLength(3);
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: `${adminAId}@example.com`,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "provider-accepted-before-restart-race",
        }),
        expect.objectContaining({
          recipientEmail: `${formerAdminId}@example.com`,
          status: "superseded",
          attemptCount: 0,
        }),
        expect.objectContaining({
          recipientEmail: `${adminBId}@example.com`,
          status: "accepted",
          attemptCount: 1,
        }),
      ]));
    } finally {
      releaseJobLock?.();
      await jobLockHolder?.catch(() => undefined);
      await Promise.allSettled(restartRequests);
      const shutdownResults = await Promise.allSettled(workers.map(stopInvitationServerWorker));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      const shutdownFailure = shutdownResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (shutdownFailure) throw shutdownFailure.reason;
    }
  }, 60_000);

  it("keeps a manual alert restart safe while a scheduled worker owns the exhausted job", async () => {
    const workspaceId = `workspace-regression-access-alert-scheduled-restart-${runId}`;
    const requestId = `workspace-regression-access-alert-scheduled-restart-request-${runId}`;
    const adminAId = `workspace-regression-access-alert-scheduled-restart-admin-a-${runId}`;
    const adminBId = `workspace-regression-access-alert-scheduled-restart-admin-b-${runId}`;
    const formerAdminId = `workspace-regression-access-alert-scheduled-restart-former-${runId}`;
    const workers: InvitationServerWorker[] = [];
    let scheduledProcess: Promise<Response> | undefined;
    let restartRequest: Promise<Response> | undefined;

    const makeAdminHeaders = (userId: string) => {
      const token = createVendorWatchSessionToken({
        id: userId,
        role: "admin",
        workspaceId,
      });
      return {
        "x-test-clerk-user": userId,
        cookie: `vendor_watch_active_workspace=${encodeURIComponent(token)}`,
      };
    };

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Scheduled alert restart regression",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values([
        { workspaceId, userId: adminAId, role: "admin", status: "active" },
        { workspaceId, userId: adminBId, role: "admin", status: "active" },
        { workspaceId, userId: formerAdminId, role: "admin", status: "suspended" },
      ]);
      await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
        id: requestId,
        workspaceId,
        userId: accessRequestUserId,
        email: `${accessRequestUserId}@example.com`,
      });
      const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
        accessRequestId: requestId,
        workspaceId,
        requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${workspaceId}`,
        status: "failed",
        attemptCount: 2,
        nextAttemptAt: new Date(Date.now() - 60_000),
        failureReason: "Administrator lookup failed after 2 attempts: Identity provider temporarily unavailable",
      }).returning();
      const [acceptedDeliveryBefore] = await db.insert(vendorWatchAccessRequestAlertDeliveriesTable).values([
        {
          jobId: job!.id,
          recipientEmail: `${adminAId}@example.com`,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: "provider-accepted-before-scheduled-restart",
        },
        {
          jobId: job!.id,
          recipientEmail: `${formerAdminId}@example.com`,
          status: "failed",
          attemptCount: 2,
          failureReason: "Previous email attempt failed",
        },
      ]).returning();

      workers.push(
        startInvitationServerWorker(await reserveLocalPort(), {
          accessAlertLookupDelayMs: 2_000,
          failAccessAlertLookup: true,
        }),
        startInvitationServerWorker(await reserveLocalPort()),
      );
      await Promise.all(workers.map(waitForInvitationServer));

      scheduledProcess = fetch(
        `${workers[0]!.baseUrl}/__worker/process-access-request-alerts?workspaceId=${workspaceId}`,
        { method: "POST" },
      );
      await waitForAccessAlertLookup(workers[0]!, adminAId);

      restartRequest = fetch(
        `${workers[1]!.baseUrl}/workspaces/${workspaceId}/access-requests/${requestId}/alert/retry`,
        { method: "POST", headers: makeAdminHeaders(adminBId) },
      );
      await waitForBlockedAccessAlertRestarts(1);

      const [scheduledResponse, restartResponse] = await Promise.all([
        scheduledProcess,
        restartRequest,
      ]);
      expect(scheduledResponse.ok).toBe(true);
      await expect(scheduledResponse.json()).resolves.toEqual({ processed: 1, failed: 1 });
      expect(restartResponse.status).toBe(200);
      await expect(restartResponse.json()).resolves.toEqual({ restarted: true });

      const [restartedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(restartedJob).toMatchObject({
        status: "failed",
        attemptCount: 0,
        failureReason: null,
        completedAt: null,
      });

      const resumedResponse = await fetch(
        `${workers[1]!.baseUrl}/__worker/process-access-request-alerts?workspaceId=${workspaceId}`,
        { method: "POST" },
      );
      expect(resumedResponse.ok).toBe(true);
      await expect(resumedResponse.json()).resolves.toEqual({ processed: 1, failed: 0 });

      const workerMetrics = await Promise.all(workers.map(async (worker) => {
        const response = await fetch(`${worker.baseUrl}/__worker/metrics`);
        expect(response.ok).toBe(true);
        return response.json() as Promise<{
          accessAlertLookups: string[];
          accessRequestEmails: string[];
        }>;
      }));
      expect(workerMetrics.flatMap(({ accessRequestEmails }) => accessRequestEmails)).toEqual([
        `${adminBId}@example.com`,
      ]);
      expect(workerMetrics[0]!.accessAlertLookups).toContain(adminAId);

      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      const acceptedDeliveryAfter = deliveries.find(
        ({ recipientEmail }) => recipientEmail === `${adminAId}@example.com`,
      );
      expect(acceptedDeliveryAfter).toEqual(acceptedDeliveryBefore);
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          recipientEmail: `${formerAdminId}@example.com`,
          status: "superseded",
          attemptCount: 0,
        }),
        expect.objectContaining({
          recipientEmail: `${adminBId}@example.com`,
          status: "accepted",
          attemptCount: 1,
        }),
      ]));
      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob?.status).toBe("complete");
    } finally {
      await Promise.allSettled([scheduledProcess, restartRequest].filter(
        (request): request is Promise<Response> => request !== undefined,
      ));
      const shutdownResults = await Promise.allSettled(workers.map(stopInvitationServerWorker));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      const shutdownFailure = shutdownResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (shutdownFailure) throw shutdownFailure.reason;
    }
  }, 60_000);

  it("recovers an accepted access alert without duplicate calls when replacement API workers overlap", async () => {
    const sharedRecipientEmail = "shared-access-alert-recovery@example.com";
    const adminARecipientEmail = "admin-a-access-alert-recovery@example.com";
    const adminBRecipientEmail = "admin-b-access-alert-recovery@example.com";
    const accessAlertEmailsByUserId = {
      [crashRecoveryAccessAlertAdminId]: [
        ` ${sharedRecipientEmail.toUpperCase()} `,
        adminARecipientEmail,
        adminARecipientEmail.toUpperCase(),
      ],
      [crashRecoveryAccessAlertSecondAdminId]: [
        sharedRecipientEmail,
        ` ${adminBRecipientEmail.toUpperCase()} `,
        sharedRecipientEmail.toUpperCase(),
      ],
    };
    const recipientEmails = [
      sharedRecipientEmail,
      adminARecipientEmail,
      adminBRecipientEmail,
    ].sort();
    const providerUrl = `${baseUrl}/__test/access-alert-email-provider`;
    const workers: InvitationServerWorker[] = [];
    let interruptedProcessing: Promise<Response | Error> | undefined;
    let releaseProviderResponse: (() => void) | undefined;
    let recoveryRequests: Promise<Response>[] = [];

    accessAlertProviderAttempts.length = 0;
    accessAlertProviderAcceptedMessages.clear();
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: crashRecoveryAccessAlertWorkspaceId,
        name: "Access alert worker crash recovery",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId: crashRecoveryAccessAlertWorkspaceId,
          userId: crashRecoveryAccessAlertAdminId,
          role: "admin",
          status: "active",
        },
        {
          workspaceId: crashRecoveryAccessAlertWorkspaceId,
          userId: crashRecoveryAccessAlertSecondAdminId,
          role: "admin",
          status: "active",
        },
      ]);
      await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
        id: crashRecoveryAccessAlertRequestId,
        workspaceId: crashRecoveryAccessAlertWorkspaceId,
        userId: accessRequestUserId,
        email: `${accessRequestUserId}@example.com`,
      });
      const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
        accessRequestId: crashRecoveryAccessAlertRequestId,
        workspaceId: crashRecoveryAccessAlertWorkspaceId,
        requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${crashRecoveryAccessAlertWorkspaceId}`,
        nextAttemptAt: new Date(Date.now() - 1_000),
      }).returning();

      const crashingWorker = startInvitationServerWorker(await reserveLocalPort(), {
        accessAlertProviderUrl: providerUrl,
        accessAlertEmailsByUserId,
        exitAfterAccessAlertAcceptance: true,
      });
      workers.push(crashingWorker);
      await waitForInvitationServer(crashingWorker);
      interruptedProcessing = fetch(
        `${crashingWorker.baseUrl}/__worker/process-access-request-alerts?workspaceId=${crashRecoveryAccessAlertWorkspaceId}`,
        { method: "POST" },
      ).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));

      const crashResult = await Promise.race([
        crashingWorker.exit,
        shortDelay(45_000).then(() => null),
      ]);
      expect(crashResult).not.toBeNull();
      expect(crashResult).toMatchObject({ code: null, signal: "SIGKILL" });
      await interruptedProcessing;
      interruptedProcessing = undefined;

      expect(accessAlertProviderAttempts).toEqual([
        { idempotencyKey: expect.any(String), recipientEmail: expect.stringMatching(/@example\.com$/) },
      ]);
      const interruptedRecipientEmail = accessAlertProviderAttempts[0]!.recipientEmail;
      const interruptedIdempotencyKey = accessAlertProviderAttempts[0]!.idempotencyKey;
      expect(recipientEmails).toContain(interruptedRecipientEmail);
      expect(accessAlertProviderAcceptedMessages.size).toBe(1);
      expect(accessAlertProviderAcceptedMessages.get(interruptedIdempotencyKey))
        .toMatchObject({ recipientEmail: interruptedRecipientEmail });
      const [jobAfterCrash] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(jobAfterCrash).toMatchObject({
        status: "pending",
        attemptCount: 0,
        completedAt: null,
      });
      expect(await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id)))
        .toEqual([]);

      const recoveryCrashWorker = startInvitationServerWorker(await reserveLocalPort(), {
        accessAlertProviderUrl: providerUrl,
        accessAlertEmailsByUserId,
        scheduledWorkspaceId: crashRecoveryAccessAlertWorkspaceId,
        exitAfterAccessAlertAcceptance: true,
      });
      workers.push(recoveryCrashWorker);
      await waitForInvitationServer(recoveryCrashWorker);
      interruptedProcessing = fetch(
        `${recoveryCrashWorker.baseUrl}/__worker/run-notification-scheduler`,
        { method: "POST" },
      ).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
      const recoveryCrashResult = await Promise.race([
        recoveryCrashWorker.exit,
        shortDelay(45_000).then(() => null),
      ]);
      expect(recoveryCrashResult).not.toBeNull();
      expect(recoveryCrashResult).toMatchObject({ code: null, signal: "SIGKILL" });
      await interruptedProcessing;
      interruptedProcessing = undefined;

      const recoveryRecipientAttempts = accessAlertProviderAttempts.filter(
        ({ recipientEmail }) => recipientEmail === interruptedRecipientEmail,
      );
      expect(recoveryRecipientAttempts).toEqual([
        { idempotencyKey: interruptedIdempotencyKey, recipientEmail: interruptedRecipientEmail },
        { idempotencyKey: interruptedIdempotencyKey, recipientEmail: interruptedRecipientEmail },
      ]);
      expect(accessAlertProviderAcceptedMessages.size).toBe(1);
      const [jobAfterRecoveryCrash] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(jobAfterRecoveryCrash).toMatchObject({
        status: "pending",
        attemptCount: 0,
        completedAt: null,
      });
      expect(await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id)))
        .toEqual([]);

      accessAlertProviderResponseGate = new Promise<void>((resolve) => {
        releaseProviderResponse = resolve;
      });
      const recoveryWorkers = [
        startInvitationServerWorker(await reserveLocalPort(), {
          accessAlertProviderUrl: providerUrl,
          accessAlertEmailsByUserId,
          scheduledWorkspaceId: crashRecoveryAccessAlertWorkspaceId,
        }),
        startInvitationServerWorker(await reserveLocalPort(), {
          accessAlertProviderUrl: providerUrl,
          accessAlertEmailsByUserId,
          scheduledWorkspaceId: crashRecoveryAccessAlertWorkspaceId,
        }),
      ];
      workers.push(...recoveryWorkers);
      await Promise.all(recoveryWorkers.map(waitForInvitationServer));
      recoveryRequests = recoveryWorkers.map((worker) => fetch(
        `${worker.baseUrl}/__worker/process-access-request-alerts?workspaceId=${crashRecoveryAccessAlertWorkspaceId}`,
        { method: "POST" },
      ));

      const recoveryProviderDeadline = Date.now() + 15_000;
      while (accessAlertProviderAttempts.length < 3 && Date.now() < recoveryProviderDeadline) {
        await shortDelay(10);
      }
      expect(accessAlertProviderAttempts).toHaveLength(3);
      const firstCompletedRequest = await Promise.race(recoveryRequests.map(
        async (request, index) => ({ index, response: await request }),
      ));
      expect(firstCompletedRequest.response.ok).toBe(true);
      const firstCompletedResult = await firstCompletedRequest.response.json();
      expect(firstCompletedResult).toEqual({
        processed: 0,
        failed: 0,
      });

      releaseProviderResponse();
      releaseProviderResponse = undefined;
      const recoveryResponses = await Promise.all(recoveryRequests);
      expect(recoveryResponses.every((response) => response.ok)).toBe(true);
      const recoveryResults = await Promise.all(
        recoveryResponses.map((response, index) => index === firstCompletedRequest.index
          ? firstCompletedResult
          : response.json()),
      ) as Array<{ processed: number; failed: number }>;
      expect(recoveryResults.reduce((total, result) => total + result.processed, 0)).toBe(1);
      expect(recoveryResults.reduce((total, result) => total + result.failed, 0)).toBe(0);

      expect(accessAlertProviderAttempts).toHaveLength(5);
      expect(interruptedIdempotencyKey).toMatch(/^[a-f0-9]{64}$/);
      const interruptedRecipientAttempts = accessAlertProviderAttempts.filter(
        ({ recipientEmail }) => recipientEmail === interruptedRecipientEmail,
      );
      expect(interruptedRecipientAttempts).toEqual([
        { idempotencyKey: interruptedIdempotencyKey, recipientEmail: interruptedRecipientEmail },
        { idempotencyKey: interruptedIdempotencyKey, recipientEmail: interruptedRecipientEmail },
        { idempotencyKey: interruptedIdempotencyKey, recipientEmail: interruptedRecipientEmail },
      ]);
      const recipientAttempts = new Map(
        recipientEmails.map((recipientEmail) => [
          recipientEmail,
          accessAlertProviderAttempts.filter((attempt) => attempt.recipientEmail === recipientEmail),
        ]),
      );
      expect(recipientAttempts.get(interruptedRecipientEmail)).toHaveLength(3);
      for (const recipientEmail of recipientEmails.filter(
        (email) => email !== interruptedRecipientEmail,
      )) {
        const attempts = recipientAttempts.get(recipientEmail)!;
        expect(attempts).toHaveLength(1);
        expect(attempts[0]?.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
        expect(attempts[0]?.idempotencyKey).not.toBe(interruptedIdempotencyKey);
      }
      const idempotencyKeysByRecipient = new Map(
        recipientEmails.map((recipientEmail) => [
          recipientEmail,
          recipientAttempts.get(recipientEmail)![0]!.idempotencyKey,
        ]),
      );
      expect(new Set(idempotencyKeysByRecipient.values()).size).toBe(recipientEmails.length);
      expect(accessAlertProviderAcceptedMessages.size).toBe(recipientEmails.length);
      const acceptedMessagesByRecipient = new Map(
        [...accessAlertProviderAcceptedMessages.values()]
          .map((message) => [message.recipientEmail, message]),
      );
      expect([...acceptedMessagesByRecipient.keys()].sort()).toEqual(recipientEmails);

      const [completedJob] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(completedJob).toMatchObject({
        status: "complete",
        attemptCount: 1,
        failureReason: null,
        completedAt: expect.any(Date),
      });
      const deliveries = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveries.map(({
        recipientEmail,
        status,
        attemptCount,
        providerMessageId,
        failureReason,
      }) => ({
        recipientEmail,
        status,
        attemptCount,
        providerMessageId,
        failureReason,
      })).sort((left, right) => left.recipientEmail.localeCompare(right.recipientEmail))).toEqual(
        recipientEmails.map((recipientEmail) => ({
          recipientEmail,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: acceptedMessagesByRecipient.get(recipientEmail)?.id,
          failureReason: null,
        })).sort((left, right) => left.recipientEmail.localeCompare(right.recipientEmail)),
      );
    } finally {
      releaseProviderResponse?.();
      accessAlertProviderResponseGate = undefined;
      await Promise.allSettled(recoveryRequests);
      await interruptedProcessing;
      const liveWorkers = workers.filter(
        ({ child }) => child.exitCode === null && child.signalCode === null,
      );
      const shutdownResults = await Promise.allSettled(liveWorkers.map(stopInvitationServerWorker));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, crashRecoveryAccessAlertWorkspaceId));
      const shutdownFailure = shutdownResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (shutdownFailure) throw shutdownFailure.reason;
    }
  }, 60_000);

  it("recovers a crashed access alert automatically on the replacement scheduler timer", async () => {
    const recipientEmail = `${timerRecoveryAccessAlertAdminId}@example.com`;
    const providerUrl = `${baseUrl}/__test/access-alert-email-provider`;
    const schedulerIntervalMs = 1_000;
    const workers: InvitationServerWorker[] = [];
    let interruptedProcessing: Promise<Response | Error> | undefined;

    accessAlertProviderAttempts.length = 0;
    accessAlertProviderAcceptedMessages.clear();
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: timerRecoveryAccessAlertWorkspaceId,
        name: "Access alert timer recovery",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: timerRecoveryAccessAlertWorkspaceId,
        userId: timerRecoveryAccessAlertAdminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchWorkspaceAccessRequestsTable).values({
        id: timerRecoveryAccessAlertRequestId,
        workspaceId: timerRecoveryAccessAlertWorkspaceId,
        userId: accessRequestUserId,
        email: `${accessRequestUserId}@example.com`,
      });
      const [job] = await db.insert(vendorWatchAccessRequestAlertJobsTable).values({
        accessRequestId: timerRecoveryAccessAlertRequestId,
        workspaceId: timerRecoveryAccessAlertWorkspaceId,
        requestsUrl: `${approvedOrigin}/app/admin/members?workspaceId=${timerRecoveryAccessAlertWorkspaceId}`,
        nextAttemptAt: new Date(Date.now() - 1_000),
      }).returning();

      const crashingWorker = startInvitationServerWorker(await reserveLocalPort(), {
        accessAlertProviderUrl: providerUrl,
        exitAfterAccessAlertAcceptance: true,
      });
      workers.push(crashingWorker);
      await waitForInvitationServer(crashingWorker);
      interruptedProcessing = fetch(
        `${crashingWorker.baseUrl}/__worker/process-access-request-alerts?workspaceId=${timerRecoveryAccessAlertWorkspaceId}`,
        { method: "POST" },
      ).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));

      const crashResult = await Promise.race([
        crashingWorker.exit,
        shortDelay(45_000).then(() => null),
      ]);
      expect(crashResult).not.toBeNull();
      expect(crashResult).toMatchObject({ code: null, signal: "SIGKILL" });
      await interruptedProcessing;
      interruptedProcessing = undefined;

      expect(accessAlertProviderAttempts).toEqual([
        { idempotencyKey: expect.any(String), recipientEmail },
      ]);
      expect(accessAlertProviderAcceptedMessages.size).toBe(1);
      const [jobAfterCrash] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(jobAfterCrash).toMatchObject({
        status: "pending",
        attemptCount: 0,
        completedAt: null,
      });
      expect(await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id)))
        .toEqual([]);

      const recoveryWorker = startInvitationServerWorker(await reserveLocalPort(), {
        accessAlertProviderUrl: providerUrl,
        scheduledWorkspaceId: timerRecoveryAccessAlertWorkspaceId,
        notificationSchedulerIntervalMs: schedulerIntervalMs,
      });
      workers.push(recoveryWorker);
      await waitForInvitationServer(recoveryWorker);

      const recoveryDeadline = Date.now() + 15_000;
      let completedJob: typeof job | undefined;
      let deliveries: Awaited<ReturnType<typeof db.select>> = [];
      while (Date.now() < recoveryDeadline) {
        const [currentJob] = await db.select()
          .from(vendorWatchAccessRequestAlertJobsTable)
          .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
        if (currentJob?.status === "complete") {
          completedJob = currentJob;
          deliveries = await db.select()
            .from(vendorWatchAccessRequestAlertDeliveriesTable)
            .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
          break;
        }
        await shortDelay(50);
      }

      expect(accessAlertProviderAttempts).toHaveLength(2);
      expect(accessAlertProviderAttempts[0]?.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
      expect(accessAlertProviderAttempts[1]?.idempotencyKey)
        .toBe(accessAlertProviderAttempts[0]?.idempotencyKey);
      expect(accessAlertProviderAttempts.map(({ recipientEmail: attemptedRecipient }) => attemptedRecipient))
        .toEqual([recipientEmail, recipientEmail]);
      expect(accessAlertProviderAcceptedMessages.size).toBe(1);
      expect(completedJob).toMatchObject({
        status: "complete",
        attemptCount: 1,
        failureReason: null,
        completedAt: expect.any(Date),
      });
      expect(deliveries).toEqual([
        expect.objectContaining({
          recipientEmail,
          status: "accepted",
          attemptCount: 1,
          providerMessageId: expect.any(String),
          failureReason: null,
        }),
      ]);

      const laterTickDeadline = Date.now() + 15_000;
      let laterTickObserved = false;
      while (Date.now() < laterTickDeadline) {
        const metricsResponse = await fetch(`${recoveryWorker.baseUrl}/__worker/metrics`);
        expect(metricsResponse.ok).toBe(true);
        const metrics = await metricsResponse.json() as { notificationSchedulerTicks: number };
        if (metrics.notificationSchedulerTicks >= 2) {
          laterTickObserved = true;
          break;
        }
        await shortDelay(50);
      }
      expect(laterTickObserved).toBe(true);

      expect(accessAlertProviderAttempts).toHaveLength(2);
      expect(accessAlertProviderAcceptedMessages.size).toBe(1);
      const [jobAfterLaterTick] = await db.select()
        .from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job!.id));
      expect(jobAfterLaterTick).toMatchObject({
        status: "complete",
        attemptCount: 1,
        failureReason: null,
        completedAt: completedJob?.completedAt,
      });
      const deliveriesAfterLaterTick = await db.select()
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job!.id));
      expect(deliveriesAfterLaterTick).toEqual(deliveries);
    } finally {
      await interruptedProcessing;
      const liveWorkers = workers.filter(
        ({ child }) => child.exitCode === null && child.signalCode === null,
      );
      const shutdownResults = await Promise.allSettled(liveWorkers.map(stopInvitationServerWorker));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, timerRecoveryAccessAlertWorkspaceId));
      const shutdownFailure = shutdownResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (shutdownFailure) throw shutdownFailure.reason;
    }
  }, 90_000);

  it("deduplicates concurrent access requests and sends one alert per active administrator across workers", async () => {
    const requestorToken = createVendorWatchSessionToken({
      id: concurrentAccessRequestUserId,
      role: "member",
      workspaceId: concurrentAccessRequestWorkspaceId,
    });
    const requestHeaders = {
      "content-type": "application/json",
      origin: approvedOrigin,
      "x-test-clerk-user": concurrentAccessRequestUserId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(requestorToken)}`,
    };
    const triggerSuffix = runId.replace(/[^a-z0-9]/gi, "_");
    const triggerName = `workspace_access_request_race_${triggerSuffix}`;
    const functionName = `delay_workspace_access_request_race_${triggerSuffix}`;
    const escapedWorkspaceId = concurrentAccessRequestWorkspaceId.replaceAll("'", "''");
    const workers: InvitationServerWorker[] = [];

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: concurrentAccessRequestWorkspaceId,
        name: "Concurrent access request regression",
        createdBy: "test",
      });
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId: concurrentAccessRequestWorkspaceId,
          userId: concurrentAccessRequestAdminAId,
          role: "admin",
          status: "active",
        },
        {
          workspaceId: concurrentAccessRequestWorkspaceId,
          userId: concurrentAccessRequestAdminBId,
          role: "admin",
          status: "active",
        },
      ]);
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.workspace_id = '${escapedWorkspaceId}' THEN
            PERFORM pg_sleep(0.5);
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE INSERT ON vendor_watch_workspace_access_requests
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      workers.push(
        startInvitationServerWorker(await reserveLocalPort(), {
          accessRequestAlertSendDelayMs: 500,
        }),
        startInvitationServerWorker(await reserveLocalPort(), {
          accessRequestAlertSendDelayMs: 500,
        }),
      );
      await Promise.all(workers.map(waitForInvitationServer));

      const responses = await Promise.all(workers.map((worker) =>
        fetch(`${worker.baseUrl}/workspace-access-requests`, {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify({ email: `${concurrentAccessRequestUserId}@example.com` }),
        }),
      ));
      const requestBodies = await Promise.all(responses.map((response) => response.json())) as Array<{
        request: { id: string; workspaceId: string; userId: string; email: string; status: string };
      }>;
      expect(responses.map(({ status }) => status)).toEqual([200, 200]);
      expect(requestBodies[0]?.request).toMatchObject({
        workspaceId: concurrentAccessRequestWorkspaceId,
        userId: concurrentAccessRequestUserId,
        email: `${concurrentAccessRequestUserId}@example.com`,
        status: "pending",
      });
      expect(requestBodies[1]?.request.id).toBe(requestBodies[0]?.request.id);

      const requests = await db.select().from(vendorWatchWorkspaceAccessRequestsTable)
        .where(and(
          eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, concurrentAccessRequestWorkspaceId),
          eq(vendorWatchWorkspaceAccessRequestsTable.userId, concurrentAccessRequestUserId),
          eq(vendorWatchWorkspaceAccessRequestsTable.status, "pending"),
        ));
      expect(requests).toHaveLength(1);
      const jobs = await db.select().from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(
          vendorWatchAccessRequestAlertJobsTable.accessRequestId,
          requestBodies[0]!.request.id,
        ));
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.status).toBe("pending");

      const processorResponses = await Promise.all(workers.map((worker) =>
        fetch(
          `${worker.baseUrl}/__worker/process-access-request-alerts?workspaceId=${concurrentAccessRequestWorkspaceId}`,
          { method: "POST" },
        ),
      ));
      expect(processorResponses.every((response) => response.ok)).toBe(true);
      const processorResults = await Promise.all(processorResponses.map((response) => response.json())) as Array<{
        processed: number;
        failed: number;
      }>;
      expect(processorResults.reduce((total, result) => total + result.processed, 0)).toBe(1);
      expect(processorResults.reduce((total, result) => total + result.failed, 0)).toBe(0);

      const workerMetrics = await Promise.all(workers.map(async (worker) => {
        const response = await fetch(`${worker.baseUrl}/__worker/metrics`);
        expect(response.ok).toBe(true);
        return response.json() as Promise<{ accessRequestEmails: string[] }>;
      }));
      expect(workerMetrics.flatMap(({ accessRequestEmails }) => accessRequestEmails).sort()).toEqual([
        `${concurrentAccessRequestAdminAId}@example.com`,
        `${concurrentAccessRequestAdminBId}@example.com`,
      ].sort());

      const completedJobs = await db.select().from(vendorWatchAccessRequestAlertJobsTable)
        .where(eq(
          vendorWatchAccessRequestAlertJobsTable.accessRequestId,
          requestBodies[0]!.request.id,
        ));
      expect(completedJobs).toHaveLength(1);
      expect(completedJobs[0]?.status).toBe("complete");
      const deliveries = await db.select().from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, jobs[0]!.id));
      expect(deliveries.map(({ recipientEmail, status, attemptCount }) => ({
        recipientEmail,
        status,
        attemptCount,
      })).sort((left, right) => left.recipientEmail.localeCompare(right.recipientEmail))).toEqual([
        {
          recipientEmail: `${concurrentAccessRequestAdminAId}@example.com`,
          status: "accepted",
          attemptCount: 1,
        },
        {
          recipientEmail: `${concurrentAccessRequestAdminBId}@example.com`,
          status: "accepted",
          attemptCount: 1,
        },
      ].sort((left, right) => left.recipientEmail.localeCompare(right.recipientEmail)));
    } finally {
      const shutdownResults = await Promise.allSettled(workers.map(stopInvitationServerWorker));
      await db.execute(sql.raw(
        `DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_workspace_access_requests`,
      ));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      await db.delete(vendorWatchWorkspaceAccessRequestsTable)
        .where(eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, concurrentAccessRequestWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, concurrentAccessRequestWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, concurrentAccessRequestWorkspaceId));
      const shutdownFailure = shutdownResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (shutdownFailure) throw shutdownFailure.reason;
    }
  });
});

describe("workspace notification recipient defaults", () => {
  it("returns editable empty preferences and rejects test/digest sends without calling email", async () => {
    process.env.VENDOR_WATCH_DEFAULT_NOTIFICATION_EMAIL = "legacy-global@example.com";
    const [workspace] = await db.insert(vendorWatchWorkspacesTable).values({
      id: preferenceWorkspaceId,
      name: "Notification recipient isolation test",
      createdBy: "test",
    }).returning();
    const preferences = await getOrCreateNotificationPreferences(preferenceWorkspaceId);
    expect(preferences).toMatchObject({
      workspaceId: preferenceWorkspaceId,
      notificationEmail: "",
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    });

    const center = GetNotificationCenterResponse.parse(
      await getNotificationCenter(preferenceWorkspaceId),
    );
    expect(center.preferences.notificationEmail).toBe("");

    mocks.emailProxy.mockClear();
    await expect(sendNotificationTestEmail(preferenceWorkspaceId))
      .rejects.toThrow("Notification recipient is not configured");
    await expect(sendWeeklyDigest(preferenceWorkspaceId))
      .rejects.toThrow("Notification recipient is not configured");
    expect(mocks.emailProxy).not.toHaveBeenCalled();
    expect(workspace?.id).toBe(preferenceWorkspaceId);
  });

  it("hides stale AI advice from notification-center digests while keeping completed analysis", async () => {
    const workspaceId = `${preferenceWorkspaceId}-digest-analysis`;
    const [workspace] = await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Notification digest analysis test",
      createdBy: "test",
    }).returning();
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Digest analysis provider",
      slug: `digest-analysis-${runId}`,
      category: "Test provider",
      description: "Notification digest analysis fixture",
      accent: "#123456",
    }).returning();

    try {
      await db.insert(changesTable).values([
        {
          vendorId: vendor!.id,
          title: "Analysis still running",
          summary: "stale summary",
          category: "stale category",
          severity: "critical",
          score: 99,
          confidence: 98,
          sourceType: "test",
          beforeText: "Before",
          afterText: "After",
          whyItMatters: "stale impact",
          recommendation: "stale recommendation",
          evidenceUrl: "https://example.com/source",
          analysisStatus: "analyzing",
        },
        {
          vendorId: vendor!.id,
          title: "Analysis complete",
          summary: "validated summary",
          category: "validated category",
          severity: "high",
          score: 80,
          confidence: 90,
          sourceType: "test",
          beforeText: "Before",
          afterText: "After",
          whyItMatters: "validated impact",
          recommendation: "validated recommendation",
          evidenceUrl: "https://example.com/source",
          analysisStatus: "complete",
        },
      ]);

      const rawCenter = await getNotificationCenter(workspaceId);
      const center = GetNotificationCenterResponse.parse(rawCenter);
      const stale = center.digest.unresolvedChanges.find(
        (change) => change.title === "Analysis still running",
      );
      const completed = center.digest.unresolvedChanges.find(
        (change) => change.title === "Analysis complete",
      );
      const rawStale = rawCenter.digest.unresolvedChanges.find(
        (change) => change.title === "Analysis still running",
      );
      const rawCompleted = rawCenter.digest.unresolvedChanges.find(
        (change) => change.title === "Analysis complete",
      );

      expect(stale).toMatchObject({
        summary: null,
        category: null,
        severity: null,
        score: null,
        confidence: null,
        analysisStatus: "analyzing",
      });
      expect(completed).toMatchObject({
        summary: "validated summary",
        category: "validated category",
        severity: "high",
        score: 80,
        confidence: 90,
        analysisStatus: "complete",
      });
      expect(rawStale?.recommendation).toBeNull();
      expect(rawCompleted?.recommendation).toBe("validated recommendation");
    } finally {
      await db.delete(changesTable).where(eq(changesTable.vendorId, vendor!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      if (workspace) {
        await db.delete(vendorWatchWorkspacesTable)
          .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      }
    }
  });
});

describe("workspace administrator updates", () => {
  it("serializes simultaneous attempts to remove the final two administrators", async () => {
    await db.insert(vendorWatchWorkspacesTable).values({
      id: adminRaceWorkspaceId,
      name: "Administrator lock regression test",
      createdBy: raceAdminA,
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: adminRaceWorkspaceId,
        userId: raceAdminA,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: adminRaceWorkspaceId,
        userId: raceAdminB,
        role: "admin",
        status: "active",
      },
    ]);
    const tokenA = createVendorWatchSessionToken({
      id: raceAdminA,
      role: "admin",
      workspaceId: adminRaceWorkspaceId,
    });
    const tokenB = createVendorWatchSessionToken({
      id: raceAdminB,
      role: "admin",
      workspaceId: adminRaceWorkspaceId,
    });
    const [resultA, resultB] = await Promise.all([
      fetch(`${baseUrl}/admin/members/${raceAdminB}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${tokenA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirmed: true, role: "member" }),
      }),
      fetch(`${baseUrl}/admin/members/${raceAdminA}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${tokenB}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirmed: true, role: "member" }),
      }),
    ]);

    expect([resultA.status, resultB.status].sort()).toEqual([200, 409]);
    const activeAdmins = await db.select().from(vendorWatchMembersTable)
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, adminRaceWorkspaceId),
        eq(vendorWatchMembersTable.role, "admin"),
        eq(vendorWatchMembersTable.status, "active"),
      ));
    expect(activeAdmins).toHaveLength(1);
  });
});