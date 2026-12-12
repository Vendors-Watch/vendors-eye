import { createHmac, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  db,
  slackDeliveriesTable,
  slackIntegrationsTable,
  vendorSourcesTable,
  vendorStatusIncidentsTable,
  vendorsTable,
  vendorWatchAdminAuditLogsTable,
  vendorWatchGoogleIdentitiesTable,
  vendorWatchMembersTable,
  vendorWatchPendingPaddleCheckoutsTable,
  vendorWatchPaddleEventsTable,
  vendorWatchScanProviderSelectionsTable,
  vendorWatchSubscriptionsTable,
  vendorWatchWorkspacesTable,
} from "@workspace/db";
import { createVendorWatchSessionToken } from "../src/lib/vendor-watch-auth";
import { getWorkspaceEntitlements, hasWorkspaceFeature } from "../src/lib/vendor-watch-entitlements";
import { encryptSlackToken } from "../src/lib/slack-client";
import { applyPaddleEvent } from "../src/routes/vendor-watch-paddle";

const notifyWorkspaceOfScanCoverageReductionMock = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/vendor-watch-notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/vendor-watch-notifications")>()),
  notifyWorkspaceOfScanCoverageReduction: notifyWorkspaceOfScanCoverageReductionMock,
}));

const workspaceId = `paddle-test-${randomUUID()}`;
const teamChildWorkspaceId = `paddle-team-child-${randomUUID()}`;
const concurrentWorkspaceId = `paddle-concurrent-${randomUUID()}`;
const adminId = `paddle-admin-${randomUUID()}`;
const memberId = `paddle-member-${randomUUID()}`;
const childAdminId = `paddle-child-admin-${randomUUID()}`;
const concurrentAdminId = `paddle-concurrent-admin-${randomUUID()}`;
const origin = "https://approved.vendor-watch.test";
const originalFetch = globalThis.fetch;
const envKeys = [
  "SESSION_SECRET",
  "VENDOR_WATCH_ALLOWED_ORIGINS",
  "VENDOR_WATCH_ALLOWED_CLERK_USER_IDS",
  "VENDOR_WATCH_ALLOWED_ROLES",
  "PADDLE_API_KEY",
  "PADDLE_WEBHOOK_SECRET",
  "PADDLE_LIVE_API_KEY",
  "PADDLE_LIVE_WEBHOOK_SECRET",
  "VITE_PADDLE_LIVE_CLIENT_TOKEN",
  "PADDLE_SANDBOX_CLIENT_TOKEN",
  "PADDLE_ENVIRONMENT",
  "PADDLE_LIVE_BILLING_ENABLED",
  "PADDLE_PRO_PRICE_ID",
  "PADDLE_PRO_YEARLY_PRICE_ID",
  "PADDLE_TEAM_PRICE_ID",
  "PADDLE_TEAM_YEARLY_PRICE_ID",
  "PADDLE_LIVE_PRO_PRICE_ID",
  "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
  "PADDLE_LIVE_TEAM_PRICE_ID",
  "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
  "VENDOR_WATCH_PLATFORM_ADMIN_EMAILS",
  "SLACK_CLIENT_ID",
  "SLACK_CLIENT_SECRET",
  "SLACK_SIGNING_SECRET",
  "SLACK_TOKEN_ENCRYPTION_KEY",
] as const;
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
let server: Server;
let baseUrl: string;
let adminToken: string;
let memberToken: string;
let childAdminToken: string;
let concurrentAdminToken: string;
let transactionRequest: Record<string, unknown> | null = null;
let transactionEndpoint = "";
let transactionApiCallCount = 0;
let transactionAuthorization = "";
let transactionCheckoutUrl = "https://vendorseye.com/checkout/test-transaction";
let transactionNextResponse: Response | undefined;
let transactionLookupStatus = "ready";
let transactionLookupExpiresAt: string | null = null;
let transactionLookupNextResponse: Response | undefined;
let transactionCancelNextResponse: Response | undefined;
let transactionCancelEndpoint = "";
let transactionCancelAuthorization = "";
let transactionCancelRequest: Record<string, unknown> | null = null;
let transactionCancelApiCallCount = 0;
let transactionCancelResponseGate: Promise<void> | undefined;
let signalTransactionCancelStarted: (() => void) | undefined;
let transactionResponseGate: Promise<void> | undefined;
let signalTransactionStarted: (() => void) | undefined;
let transactionLookupResponseGate: Promise<void> | undefined;
let signalTransactionLookupStarted: (() => void) | undefined;
const transactionIdempotencyKeys: string[] = [];
let portalSessionRequest: Record<string, unknown> | null = null;
let portalSessionEndpoint = "";
let portalSessionAuthorization = "";
let portalSessionUrl = "https://sandbox-customer-portal.paddle.com/test-session?token=temporary";
let portalSessionApiCallCount = 0;
const portalSessionEndpoints: string[] = [];
let portalSessionNextResponse: Response | undefined;
let portalSessionResponseGate: Promise<void> | undefined;
let signalPortalSessionStarted: (() => void) | undefined;
let paddleSubscriptionHistoryOverride: unknown = null;
let latestPaddleWebhookEvent: ReturnType<typeof event> | null = null;
let paddleSubscriptionHistoryApiCallCount = 0;
const testEventIds: string[] = [];
const slackDeliveryRequests: { authorization: string; body: Record<string, unknown> }[] = [];
let rejectNextSlackDelivery = false;

function event(
  eventId: string,
  eventType: string,
  sequence: number,
  data: Record<string, unknown>,
) {
  return {
    event_id: eventId,
    event_type: eventType,
    occurred_at: new Date(Date.now() - 120_000 + sequence * 1_000).toISOString(),
    data,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitForPortalSessionLockWait(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await db.execute(sql`
      select count(*)::int as count
      from pg_locks as lock
      join pg_stat_activity as activity on activity.pid = lock.pid
      where lock.locktype = 'advisory'
        and not lock.granted
        and activity.datname = current_database()
        and activity.pid <> pg_backend_pid()
        and activity.query ilike '%pg_advisory_lock%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for another API process to join the portal-session request");
}

async function waitForPaddleRecoveryLockWait(expectedCount: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await db.execute(sql`
      select count(*)::int as count
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and wait_event_type = 'Lock'
        and query ilike '%vendor_watch_paddle_events%'
        and query ilike '%for update%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for concurrent Paddle recovery requests to lock the event");
}

async function waitForPaddleRecoveryAuditUpdateLockWait(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await db.execute(sql`
      select count(*)::int as count
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and wait_event_type = 'Lock'
        and query ilike '%vendor_watch_admin_audit_logs%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the failed Paddle recovery audit update");
}

async function waitForCheckoutLockWait(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await db.execute(sql`
      select count(*)::int as count
      from pg_locks as lock
      join pg_stat_activity as activity on activity.pid = lock.pid
      where lock.locktype = 'advisory'
        and not lock.granted
        and activity.datname = current_database()
        and activity.pid <> pg_backend_pid()
        and activity.query ilike '%pg_advisory_lock%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for another checkout request to acquire the workspace lock");
}

async function sendPendingCheckoutCancellation(
  apiBaseUrl: string,
  token: string,
  reservationId?: string,
): Promise<Response> {
  let confirmedReservationId = reservationId;
  if (!confirmedReservationId) {
    const targetWorkspaceId = token === concurrentAdminToken ? concurrentWorkspaceId : workspaceId;
    const environment = process.env.PADDLE_ENVIRONMENT === "production" ? "production" : "sandbox";
    const [pendingCheckout] = await db
      .select({ reservationId: vendorWatchPendingPaddleCheckoutsTable.idempotencyKey })
      .from(vendorWatchPendingPaddleCheckoutsTable)
      .where(and(
        eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, targetWorkspaceId),
        eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment),
      ))
      .limit(1);
    confirmedReservationId = pendingCheckout?.reservationId ?? randomUUID();
  }

  return originalFetch(`${apiBaseUrl}/api/billing/paddle/pending-checkout/cancel`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ reservationId: confirmedReservationId }),
  });
}

async function startPaddleApiWorker(
  gateUrl: string,
  failSharedFailurePublish = false,
  requestTimeoutMs?: number,
): Promise<{ child: ChildProcess; baseUrl: string }> {
  const workerScript = fileURLToPath(new URL("./helpers/vendor-watch-paddle-api-worker.ts", import.meta.url));
  const tsx = fileURLToPath(new URL("../../../node_modules/.bin/tsx", import.meta.url));
  const child = spawn(tsx, [workerScript], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    env: {
      ...process.env,
      VENDOR_WATCH_PADDLE_GATE_URL: gateUrl,
      ...(failSharedFailurePublish
        ? { VENDOR_WATCH_PADDLE_FAIL_SHARED_FAILURE_PUBLISH: "1" }
        : {}),
      ...(requestTimeoutMs
        ? { VENDOR_WATCH_PADDLE_TEST_REQUEST_TIMEOUT_MS: String(requestTimeoutMs) }
        : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  return new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`Timed out starting the Paddle API worker: ${output}`));
    }, 15_000);
    const finish = (error?: Error, baseUrl?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve({ child, baseUrl: baseUrl! });
    };
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
      const match = output.match(/PADDLE_API_WORKER_READY:(\d+)/);
      if (match) finish(undefined, `http://127.0.0.1:${match[1]}`);
    });
    child.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.once("error", (error) => finish(error));
    child.once("exit", (code, signal) => {
      finish(new Error(`Paddle API worker exited before starting (code=${code}, signal=${signal}): ${output}`));
    });
  });
}

async function stopPaddleApiWorker(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

async function sendWebhook(
  payload: unknown,
  sign = true,
  timestampSeconds = Math.floor(Date.now() / 1000),
) {
  if (
    typeof payload === "object" &&
    payload !== null &&
    "event_id" in payload &&
    "event_type" in payload &&
    "occurred_at" in payload &&
    "data" in payload
  ) {
    latestPaddleWebhookEvent = payload as ReturnType<typeof event>;
  }
  const body = JSON.stringify(payload);
  const timestamp = String(timestampSeconds);
  const webhookSecret = process.env.PADDLE_ENVIRONMENT === "production"
    ? process.env.PADDLE_LIVE_WEBHOOK_SECRET!
    : process.env.PADDLE_WEBHOOK_SECRET!;
  const signature = createHmac("sha256", webhookSecret)
    .update(`${timestamp}:${body}`)
    .digest("hex");
  return originalFetch(`${baseUrl}/api/billing/paddle/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(sign ? { "Paddle-Signature": `ts=${timestamp};h1=${signature}` } : {}),
    },
    body,
  });
}

beforeAll(async () => {
  process.env.SESSION_SECRET = "paddle-test-session-secret-at-least-32-characters";
  process.env.VENDOR_WATCH_ALLOWED_ORIGINS = origin;
  process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS =
    `${adminId},${memberId},${childAdminId},${concurrentAdminId}`;
  process.env.VENDOR_WATCH_ALLOWED_ROLES = "member,admin";
  process.env.PADDLE_API_KEY = "sandbox-test-api-key";
  process.env.PADDLE_WEBHOOK_SECRET = "sandbox-test-webhook-signing-secret";
  process.env.PADDLE_LIVE_API_KEY = "production-test-api-key";
  process.env.PADDLE_LIVE_WEBHOOK_SECRET = "production-test-webhook-signing-secret";
  process.env.VITE_PADDLE_LIVE_CLIENT_TOKEN = "live_browser_token_for_test";
  process.env.PADDLE_SANDBOX_CLIENT_TOKEN = "test_browser_token_for_test";
  process.env.PADDLE_ENVIRONMENT = "sandbox";
  process.env.PADDLE_PRO_PRICE_ID = "pri_pro_monthly_sandbox";
  process.env.PADDLE_PRO_YEARLY_PRICE_ID = "pri_pro_yearly_sandbox";
  process.env.PADDLE_TEAM_PRICE_ID = "pri_team_monthly_sandbox";
  process.env.PADDLE_TEAM_YEARLY_PRICE_ID = "pri_team_yearly_sandbox";
  process.env.PADDLE_LIVE_PRO_PRICE_ID = "pri_pro_monthly_production";
  process.env.PADDLE_LIVE_PRO_YEARLY_PRICE_ID = "pri_pro_yearly_production";
  process.env.PADDLE_LIVE_TEAM_PRICE_ID = "pri_team_monthly_production";
  process.env.PADDLE_LIVE_TEAM_YEARLY_PRICE_ID = "pri_team_yearly_production";
  delete process.env.PADDLE_LIVE_BILLING_ENABLED;

  // The shared development database may lag the checked-in Paddle recovery migration.
  await db.execute(sql`
    ALTER TABLE vendor_watch_paddle_events
      ADD COLUMN IF NOT EXISTS ignore_reason text,
      ADD COLUMN IF NOT EXISTS event_data jsonb
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS vendor_watch_pending_paddle_checkouts (
      workspace_id text NOT NULL REFERENCES vendor_watch_workspaces(id) ON DELETE CASCADE,
      environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
      plan text NOT NULL CHECK (plan IN ('pro', 'team')),
      cadence text NOT NULL CHECK (cadence IN ('monthly', 'yearly')),
      price_id text NOT NULL,
      idempotency_key text NOT NULL UNIQUE,
      paddle_transaction_id text,
      checkout_url text,
      expires_at timestamp with time zone,
      created_at timestamp with time zone NOT NULL DEFAULT now(),
      updated_at timestamp with time zone NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, environment)
    )
  `);

  await db.insert(vendorWatchWorkspacesTable).values({
    id: workspaceId,
    name: "Paddle test workspace",
    createdBy: adminId,
  });
  await db.insert(vendorWatchWorkspacesTable).values({
    id: teamChildWorkspaceId,
    name: "Paddle child workspace",
    createdBy: adminId,
    billingOwnerWorkspaceId: workspaceId,
  });
  await db.insert(vendorWatchWorkspacesTable).values({
    id: concurrentWorkspaceId,
    name: "Paddle concurrent workspace",
    createdBy: concurrentAdminId,
  });
  await db.insert(vendorWatchMembersTable).values([
    { workspaceId, userId: adminId, role: "admin", status: "active" },
    { workspaceId, userId: memberId, role: "member", status: "active" },
    { workspaceId: teamChildWorkspaceId, userId: childAdminId, role: "admin", status: "active" },
    { workspaceId: concurrentWorkspaceId, userId: concurrentAdminId, role: "admin", status: "active" },
  ]);
  adminToken = createVendorWatchSessionToken({ id: adminId, workspaceId, role: "admin" });
  memberToken = createVendorWatchSessionToken({ id: memberId, workspaceId, role: "member" });
  childAdminToken = createVendorWatchSessionToken({
    id: childAdminId,
    workspaceId: teamChildWorkspaceId,
    role: "admin",
  });
  concurrentAdminToken = createVendorWatchSessionToken({
    id: concurrentAdminId,
    workspaceId: concurrentWorkspaceId,
    role: "admin",
  });

  const app = (await import("../src/app")).default;
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://slack.com/api/chat.postMessage") {
      slackDeliveryRequests.push({
        authorization: new Headers(init?.headers).get("authorization") ?? "",
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      if (rejectNextSlackDelivery) {
        rejectNextSlackDelivery = false;
        return new Response(JSON.stringify({ ok: false, error: "not_in_channel" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, ts: `1234.${slackDeliveryRequests.length}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const parsedUrl = new URL(url);
    if (
      ["sandbox-api.paddle.com", "api.paddle.com"].includes(parsedUrl.hostname) &&
      parsedUrl.pathname === "/subscriptions"
    ) {
      paddleSubscriptionHistoryApiCallCount += 1;
      if (paddleSubscriptionHistoryOverride !== null) {
        return new Response(JSON.stringify(paddleSubscriptionHistoryOverride), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const customerId = parsedUrl.searchParams.get("customer_id");
      const [currentSubscription] = customerId
        ? await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.paddleCustomerId, customerId))
          .limit(1)
        : [];
      const currentRecord = currentSubscription?.paddleSubscriptionId
        ? [{
            id: currentSubscription.paddleSubscriptionId,
            customer_id: customerId,
            status: currentSubscription.status,
            created_at: "2025-01-01T00:00:00.000Z",
          }]
        : [];
      const eventData = latestPaddleWebhookEvent?.data;
      const eventSubscriptionId = eventData ? String(eventData.id ?? "") : "";
      const eventCustomerId = eventData ? String(eventData.customer_id ?? "") : "";
      const eventStatus = latestPaddleWebhookEvent?.event_type === "subscription.canceled"
        ? "canceled"
        : String(eventData?.status ?? "");
      const candidateRecord = eventSubscriptionId &&
        eventCustomerId === customerId &&
        eventSubscriptionId !== currentSubscription?.paddleSubscriptionId
        ? [{
            id: eventSubscriptionId,
            customer_id: customerId,
            status: eventStatus,
            created_at: "2025-02-01T00:00:00.000Z",
          }]
        : [];
      return new Response(JSON.stringify({
        data: [...currentRecord, ...candidateRecord],
        meta: { pagination: { has_more: false } },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (
      ["sandbox-api.paddle.com", "api.paddle.com"].includes(parsedUrl.hostname) &&
      parsedUrl.pathname.endsWith("/portal-sessions")
    ) {
      portalSessionApiCallCount += 1;
      portalSessionEndpoint = url;
      portalSessionEndpoints.push(url);
      portalSessionAuthorization = new Headers(init?.headers).get("Authorization") ?? "";
      portalSessionRequest = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const requestedSubscriptionId = Array.isArray(portalSessionRequest.subscription_ids)
        ? portalSessionRequest.subscription_ids[0]
        : undefined;
      const requestedCustomerId = decodeURIComponent(parsedUrl.pathname.split("/").at(-2) ?? "");
      signalPortalSessionStarted?.();
      if (portalSessionNextResponse) {
        const response = portalSessionNextResponse;
        portalSessionNextResponse = undefined;
        return response;
      }
      if (portalSessionResponseGate) await portalSessionResponseGate;
      return new Response(JSON.stringify({
        data: {
          id: "cpls-paddle-test",
          customer_id: requestedCustomerId,
          urls: {
            general: { overview: portalSessionUrl },
            subscriptions: [{
              id: requestedSubscriptionId,
              view_subscription: portalSessionUrl,
              cancel_subscription: portalSessionUrl,
              update_subscription_payment_method: portalSessionUrl,
            }],
          },
        },
      }), { status: 201, headers: { "Content-Type": "application/json" } });
    }
    if (
      ["sandbox-api.paddle.com", "api.paddle.com"].includes(parsedUrl.hostname) &&
      /^\/transactions\/[^/]+$/.test(parsedUrl.pathname) &&
      init?.method === "PATCH"
    ) {
      transactionCancelApiCallCount += 1;
      transactionCancelEndpoint = url;
      transactionCancelAuthorization = new Headers(init.headers).get("Authorization") ?? "";
      transactionCancelRequest = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      signalTransactionCancelStarted?.();
      if (transactionCancelNextResponse) {
        const response = transactionCancelNextResponse;
        transactionCancelNextResponse = undefined;
        return response;
      }
      if (transactionCancelResponseGate) await transactionCancelResponseGate;
      return new Response(JSON.stringify({
        data: { id: parsedUrl.pathname.split("/").at(-1), status: "canceled" },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (
      ["sandbox-api.paddle.com", "api.paddle.com"].includes(parsedUrl.hostname) &&
      /^\/transactions\/[^/]+$/.test(parsedUrl.pathname) &&
      init?.method !== "POST" &&
      init?.method !== "PATCH"
    ) {
      signalTransactionLookupStarted?.();
      if (transactionLookupResponseGate) await transactionLookupResponseGate;
      if (transactionLookupNextResponse) {
        const response = transactionLookupNextResponse;
        transactionLookupNextResponse = undefined;
        return response;
      }
      return new Response(JSON.stringify({
        data: {
          id: parsedUrl.pathname.split("/").at(-1),
          status: transactionLookupStatus,
          expires_at: transactionLookupExpiresAt,
          checkout: { url: transactionCheckoutUrl },
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (
      url !== "https://sandbox-api.paddle.com/transactions" &&
      url !== "https://api.paddle.com/transactions"
    ) {
      return originalFetch(input, init);
    }
    transactionApiCallCount += 1;
    transactionEndpoint = url;
    transactionAuthorization = new Headers(init?.headers).get("Authorization") ?? "";
    transactionRequest = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    transactionIdempotencyKeys.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
    signalTransactionStarted?.();
    if (transactionResponseGate) await transactionResponseGate;
    if (transactionNextResponse) {
      const response = transactionNextResponse;
      transactionNextResponse = undefined;
      return response;
    }
    return new Response(JSON.stringify({
      data: {
        id: `txn_paddle_checkout_${transactionApiCallCount}`,
        status: "ready",
        expires_at: null,
        checkout: { url: transactionCheckoutUrl },
      },
    }), { status: 201, headers: { "Content-Type": "application/json" } });
  });
});

beforeEach(async () => {
  await db.delete(vendorWatchPendingPaddleCheckoutsTable)
    .where(inArray(vendorWatchPendingPaddleCheckoutsTable.workspaceId, [workspaceId, concurrentWorkspaceId]));
  transactionLookupStatus = "ready";
  transactionLookupExpiresAt = null;
  transactionLookupNextResponse = undefined;
  transactionCancelNextResponse = undefined;
  transactionCancelResponseGate = undefined;
  signalTransactionCancelStarted = undefined;
  transactionResponseGate = undefined;
  signalTransactionStarted = undefined;
  transactionLookupResponseGate = undefined;
  signalTransactionLookupStarted = undefined;
  transactionNextResponse = undefined;
});

afterAll(async () => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (testEventIds.length > 0) {
    await db.delete(vendorWatchPaddleEventsTable)
      .where(inArray(vendorWatchPaddleEventsTable.eventId, testEventIds));
  }
  await db.delete(vendorWatchPendingPaddleCheckoutsTable)
    .where(inArray(vendorWatchPendingPaddleCheckoutsTable.workspaceId, [workspaceId, concurrentWorkspaceId]));
  await db.delete(vendorWatchSubscriptionsTable).where(
    eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId),
  );
  await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
  await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, teamChildWorkspaceId));
  await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, concurrentWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, teamChildWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, concurrentWorkspaceId));
  await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe("Paddle checkout and subscription webhooks", () => {
  it("shows a Paddle-restored billing owner plan consistently in both customer directories", async () => {
    const runId = randomUUID();
    const userId = `paddle-directory-user-${runId}`;
    const email = `paddle-directory-${runId}@example.test`;
    const operatorEmail = `paddle-directory-operator-${runId}@example.test`;
    const billingOwnerWorkspaceId = `paddle-directory-owner-${runId}`;
    const customerWorkspaceId = `paddle-directory-workspace-${runId}`;
    const subscriptionId = `sub-paddle-directory-${runId}`;
    const customerId = `ctm-paddle-directory-${runId}`;
    const googleSubject = `paddle-directory-google-${runId}`;
    const priorEventAt = new Date(Date.now() - 300_000);
    const eventId = `evt-paddle-directory-reactivated-${runId}`;
    const scheduledEventId = `evt-paddle-directory-scheduled-cancel-${runId}`;
    const cancellationEventId = `evt-paddle-directory-canceled-${runId}`;
    const scheduledPeriodEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000);
    const previousPlatformAdminEmails = process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;

    try {
      await db.insert(vendorWatchGoogleIdentitiesTable).values({
        googleSubject,
        userId,
        verifiedEmail: email,
      });
      await db.insert(vendorWatchWorkspacesTable).values([
        {
          id: billingOwnerWorkspaceId,
          name: `Paddle directory billing owner ${runId}`,
          createdBy: userId,
        },
        {
          id: customerWorkspaceId,
          name: `Paddle directory customer ${runId}`,
          createdBy: userId,
          billingOwnerWorkspaceId,
        },
      ]);
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: customerWorkspaceId,
        userId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: billingOwnerWorkspaceId,
        plan: "team",
        status: "canceled",
        paddleCustomerId: customerId,
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: "pri_team_monthly_sandbox",
        lastEventOccurredAt: priorEventAt,
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      });

      const operatorToken = createVendorWatchSessionToken({
        id: `paddle-directory-operator-user-${runId}`,
        role: "member",
        email: operatorEmail,
        authProvider: "google",
      });
      const headers = { authorization: `Bearer ${operatorToken}` };
      const reactivationEvent = event(eventId, "subscription.updated", 0, {
        id: subscriptionId,
        customer_id: customerId,
        custom_data: { vendorWatchWorkspaceId: billingOwnerWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
        current_billing_period: {
          starts_at: new Date().toISOString(),
          ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
        },
        status: "active",
      });
      const webhookResponse = await sendWebhook(reactivationEvent);
      expect(webhookResponse.status).toBe(200);
      expect(await webhookResponse.json()).toMatchObject({ received: true, duplicate: false });

      const [storedSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      expect(storedSubscription).toMatchObject({
        plan: "pro",
        status: "active",
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: "pri_pro_monthly_sandbox",
      });
      expect(storedSubscription?.lastEventOccurredAt?.toISOString()).toBe(reactivationEvent.occurred_at);

      const [usersResponse, workspacesResponse] = await Promise.all([
        originalFetch(`${baseUrl}/api/platform/users?q=${encodeURIComponent(email)}`, { headers }),
        originalFetch(`${baseUrl}/api/platform/workspaces?q=${encodeURIComponent(customerWorkspaceId)}`, { headers }),
      ]);
      expect(usersResponse.status).toBe(200);
      expect(workspacesResponse.status).toBe(200);
      const userPage = await usersResponse.json() as {
        items: Array<{
          memberships: Array<{ workspaceId: string; subscription: unknown }>;
        }>;
      };
      const workspacePage = await workspacesResponse.json() as {
        items: Array<{ id: string; subscription: unknown }>;
      };
      const customerMembership = userPage.items[0]?.memberships.find((membership) =>
        membership.workspaceId === customerWorkspaceId);
      const workspaceRecord = workspacePage.items.find((workspace) =>
        workspace.id === customerWorkspaceId);
      expect(customerMembership?.subscription).toMatchObject({
        plan: "pro",
        status: "active",
        source: "paddle_webhook",
        providerEventAt: reactivationEvent.occurred_at,
      });
      expect(workspaceRecord?.subscription).toEqual(customerMembership?.subscription);

      const scheduledEvent = event(scheduledEventId, "subscription.updated", 1, {
        id: subscriptionId,
        customer_id: customerId,
        custom_data: { vendorWatchWorkspaceId: billingOwnerWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
        current_billing_period: {
          starts_at: new Date().toISOString(),
          ends_at: scheduledPeriodEndsAt.toISOString(),
        },
        scheduled_change: { action: "cancel" },
        status: "active",
      });
      const scheduledResponse = await sendWebhook(scheduledEvent);
      expect(scheduledResponse.status).toBe(200);
      expect(await scheduledResponse.json()).toMatchObject({ received: true, duplicate: false });

      const [scheduledSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      expect(scheduledSubscription).toMatchObject({
        status: "active",
        cancelAtPeriodEnd: true,
        currentPeriodEndsAt: scheduledPeriodEndsAt,
      });
      const [scheduledUsersResponse, scheduledWorkspacesResponse] = await Promise.all([
        originalFetch(`${baseUrl}/api/platform/users?q=${encodeURIComponent(email)}`, { headers }),
        originalFetch(`${baseUrl}/api/platform/workspaces?q=${encodeURIComponent(customerWorkspaceId)}`, { headers }),
      ]);
      expect(scheduledUsersResponse.status).toBe(200);
      expect(scheduledWorkspacesResponse.status).toBe(200);
      const scheduledUserPage = await scheduledUsersResponse.json() as {
        items: Array<{ memberships: Array<{ workspaceId: string; subscription: unknown }> }>;
      };
      const scheduledWorkspacePage = await scheduledWorkspacesResponse.json() as {
        items: Array<{ id: string; subscription: unknown }>;
      };
      const scheduledCustomerMembership = scheduledUserPage.items[0]?.memberships.find((membership) =>
        membership.workspaceId === customerWorkspaceId);
      const scheduledWorkspaceRecord = scheduledWorkspacePage.items.find((workspace) =>
        workspace.id === customerWorkspaceId);
      expect(scheduledCustomerMembership?.subscription).toMatchObject({
        plan: "pro",
        status: "active",
        source: "paddle_webhook",
        currentPeriodEndsAt: scheduledPeriodEndsAt.toISOString(),
        cancelAtPeriodEnd: true,
      });
      expect(scheduledWorkspaceRecord?.subscription).toEqual(scheduledCustomerMembership?.subscription);

      const cancellationEvent = event(cancellationEventId, "subscription.canceled", 1, {
        id: subscriptionId,
        customer_id: customerId,
        custom_data: { vendorWatchWorkspaceId: billingOwnerWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
        current_billing_period: {
          starts_at: new Date().toISOString(),
          ends_at: scheduledPeriodEndsAt.toISOString(),
        },
        status: "canceled",
        canceled_at: "2026-11-30T11:30:00.000Z",
      });
      const cancellationResponse = await sendWebhook(cancellationEvent);
      expect(cancellationResponse.status).toBe(200);
      expect(await cancellationResponse.json()).toMatchObject({ received: true, duplicate: false });

      const [canceledSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      expect(canceledSubscription).toMatchObject({
        plan: "pro",
        status: "canceled",
        cancelAtPeriodEnd: false,
        currentPeriodEndsAt: scheduledPeriodEndsAt,
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: "pri_pro_monthly_sandbox",
        canceledAt: new Date("2026-11-30T11:30:00.000Z"),
      });
      expect(canceledSubscription?.lastEventOccurredAt?.toISOString()).toBe(cancellationEvent.occurred_at);

      const [canceledUsersResponse, canceledWorkspacesResponse] = await Promise.all([
        originalFetch(`${baseUrl}/api/platform/users?q=${encodeURIComponent(email)}`, { headers }),
        originalFetch(`${baseUrl}/api/platform/workspaces?q=${encodeURIComponent(customerWorkspaceId)}`, { headers }),
      ]);
      expect(canceledUsersResponse.status).toBe(200);
      expect(canceledWorkspacesResponse.status).toBe(200);
      const canceledUserPage = await canceledUsersResponse.json() as {
        items: Array<{
          memberships: Array<{ workspaceId: string; subscription: unknown }>;
        }>;
      };
      const canceledWorkspacePage = await canceledWorkspacesResponse.json() as {
        items: Array<{ id: string; subscription: unknown }>;
      };
      const canceledCustomerMembership = canceledUserPage.items[0]?.memberships.find((membership) =>
        membership.workspaceId === customerWorkspaceId);
      const canceledWorkspaceRecord = canceledWorkspacePage.items.find((workspace) =>
        workspace.id === customerWorkspaceId);
      expect(canceledCustomerMembership?.subscription).toMatchObject({
        plan: "pro",
        status: "canceled",
        source: "paddle_webhook",
        providerEventAt: cancellationEvent.occurred_at,
        cancelAtPeriodEnd: false,
        currentPeriodEndsAt: scheduledPeriodEndsAt.toISOString(),
      });
      expect(canceledWorkspaceRecord?.subscription).toEqual(canceledCustomerMembership?.subscription);
    } finally {
      if (previousPlatformAdminEmails === undefined) {
        delete process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
      } else {
        process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = previousPlatformAdminEmails;
      }
      await db.delete(vendorWatchPaddleEventsTable)
        .where(inArray(vendorWatchPaddleEventsTable.eventId, [eventId, scheduledEventId, cancellationEventId]));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, customerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [customerWorkspaceId, billingOwnerWorkspaceId]));
      await db.delete(vendorWatchGoogleIdentitiesTable)
        .where(eq(vendorWatchGoogleIdentitiesTable.googleSubject, googleSubject));
    }
  });

  it("notifies admins only when a plan change removes providers from the effective scan set", async () => {
    const runId = randomUUID();
    const reducedWorkspaceId = `paddle-coverage-reduced-${runId}`;
    const reducedChildWorkspaceId = `paddle-coverage-reduced-child-${runId}`;
    const unchangedWorkspaceId = `paddle-coverage-unchanged-${runId}`;
    const reducedSubscriptionId = `sub-paddle-coverage-reduced-${runId}`;
    const unchangedSubscriptionId = `sub-paddle-coverage-unchanged-${runId}`;
    const reducedEventId = `evt-paddle-coverage-reduced-${runId}`;
    const unchangedEventId = `evt-paddle-coverage-unchanged-${runId}`;
    const createdVendorIds: number[] = [];
    notifyWorkspaceOfScanCoverageReductionMock.mockClear();

    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        { id: reducedWorkspaceId, name: "Coverage reduced workspace", createdBy: adminId },
        {
          id: reducedChildWorkspaceId,
          name: "Coverage reduced child workspace",
          createdBy: adminId,
          billingOwnerWorkspaceId: reducedWorkspaceId,
        },
        { id: unchangedWorkspaceId, name: "Coverage unchanged workspace", createdBy: adminId },
      ]);
      await db.insert(vendorWatchSubscriptionsTable).values([
        {
          workspaceId: reducedWorkspaceId,
          plan: "pro",
          status: "active",
          paddleSubscriptionId: reducedSubscriptionId,
          paddlePriceId: "pri_pro_monthly_sandbox",
          currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
        },
        {
          workspaceId: unchangedWorkspaceId,
          plan: "team",
          status: "active",
          paddleSubscriptionId: unchangedSubscriptionId,
          paddlePriceId: "pri_team_monthly_sandbox",
          currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
        },
      ]);
      for (const [workspaceId, count] of [
        [reducedWorkspaceId, 5],
        [reducedChildWorkspaceId, 5],
        [unchangedWorkspaceId, 2],
      ] as const) {
        await db.insert(vendorsTable).values(
          Array.from({ length: count }, (_, index) => ({
            workspaceId,
            name: `Coverage Provider ${String.fromCharCode(65 + index)}`,
            slug: `coverage-provider-${index}-${workspaceId}`,
            category: "AI",
            description: "Coverage notice test provider",
            accent: "#397c70",
            monitored: true,
          })),
        ).returning({ id: vendorsTable.id });
        const providers = await db.select({ id: vendorsTable.id })
          .from(vendorsTable)
          .where(eq(vendorsTable.workspaceId, workspaceId))
          .orderBy(vendorsTable.id);
        createdVendorIds.push(...providers.map(({ id }) => id));
        await db.insert(vendorWatchScanProviderSelectionsTable).values({
          workspaceId,
          providerIds: providers.map(({ id }) => id),
        });
      }

      const reductionEvent = event(reducedEventId, "subscription.canceled", 1, {
        id: reducedSubscriptionId,
        customer_id: `ctm-paddle-coverage-reduced-${runId}`,
        status: "canceled",
        items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
        current_billing_period: {
          ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
        },
      });
      testEventIds.push(reducedEventId, unchangedEventId);
      expect(await applyPaddleEvent(reductionEvent)).toBe("applied");
      expect(notifyWorkspaceOfScanCoverageReductionMock).toHaveBeenCalledTimes(2);
      for (const [workspaceId, offset] of [
        [reducedWorkspaceId, 0],
        [reducedChildWorkspaceId, 5],
      ] as const) {
        expect(notifyWorkspaceOfScanCoverageReductionMock).toHaveBeenCalledWith({
          workspaceId,
          eventId: reducedEventId,
          providers: [
            { id: createdVendorIds[offset + 2], name: "Coverage Provider C" },
            { id: createdVendorIds[offset + 3], name: "Coverage Provider D" },
            { id: createdVendorIds[offset + 4], name: "Coverage Provider E" },
          ],
          effectiveAt: new Date(reductionEvent.occurred_at),
        });
      }

      const unchangedEvent = event(unchangedEventId, "subscription.canceled", 2, {
        id: unchangedSubscriptionId,
        customer_id: `ctm-paddle-coverage-unchanged-${runId}`,
        status: "canceled",
        items: [{ price: { id: "pri_team_monthly_sandbox" } }],
        current_billing_period: {
          ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
        },
      });
      expect(await applyPaddleEvent(unchangedEvent)).toBe("applied");
      expect(notifyWorkspaceOfScanCoverageReductionMock).toHaveBeenCalledTimes(2);
    } finally {
      await db.delete(vendorWatchPaddleEventsTable)
        .where(inArray(vendorWatchPaddleEventsTable.eventId, [reducedEventId, unchangedEventId]));
      await db.delete(vendorWatchScanProviderSelectionsTable)
        .where(inArray(vendorWatchScanProviderSelectionsTable.workspaceId, [
          reducedWorkspaceId,
          reducedChildWorkspaceId,
          unchangedWorkspaceId,
        ]));
      if (createdVendorIds.length > 0) {
        await db.delete(vendorsTable).where(inArray(vendorsTable.id, createdVendorIds));
      }
      await db.delete(vendorWatchSubscriptionsTable)
        .where(inArray(vendorWatchSubscriptionsTable.workspaceId, [
          reducedWorkspaceId,
          unchangedWorkspaceId,
        ]));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [
          reducedWorkspaceId,
          reducedChildWorkspaceId,
          unchangedWorkspaceId,
        ]));
    }
  });

  it("denies child Slack retries after the owner's paid period ends despite active status", async () => {
    const runId = randomUUID();
    const ownerWorkspaceId = `paddle-scheduled-cancel-owner-${runId}`;
    const childWorkspaceId = `paddle-scheduled-cancel-child-${runId}`;
    const userId = childAdminId;
    const periodEndsAt = new Date(Date.now() + 24 * 60 * 60 * 1_000);
    const incidentAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1_000);
    let retryableDeliveryId = 0;
    let vendorId: number | undefined;
    let sourceId: number | undefined;
    let incidentId: number | undefined;

    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        {
          id: ownerWorkspaceId,
          name: "Scheduled cancellation billing owner",
          createdBy: userId,
        },
        {
          id: childWorkspaceId,
          name: "Scheduled cancellation child",
          createdBy: userId,
          billingOwnerWorkspaceId: ownerWorkspaceId,
        },
      ]);
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: childWorkspaceId,
        userId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: ownerWorkspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-paddle-scheduled-cancel-${runId}`,
        currentPeriodStartsAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: periodEndsAt,
        cancelAtPeriodEnd: false,
      });

      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId: childWorkspaceId,
        name: "Scheduled cancellation history provider",
        slug: `paddle-scheduled-cancel-${runId}`,
        category: "Test provider",
        description: "Child incident history during a scheduled cancellation.",
        accent: "#123456",
      }).returning();
      vendorId = vendor!.id;
      const [source] = await db.insert(vendorSourcesTable).values({
        vendorId,
        name: "Scheduled cancellation incident source",
        url: `https://example.com/paddle-scheduled-cancel-${runId}`,
        sourceType: "statuspage_incidents",
      }).returning();
      sourceId = source!.id;
      const [incident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `paddle-scheduled-cancel-${runId}`,
        kind: "incident",
        eventType: "resolved",
        lifecycle: "resolved",
        title: "Older resolved child incident",
        summary: "A resolved incident beyond the Starter history window.",
        startedAt: incidentAt,
        providerUpdatedAt: incidentAt,
        resolvedAt: incidentAt,
        sourceUrl: `https://example.com/paddle-scheduled-cancel-incident-${runId}`,
        detectedAt: incidentAt,
        lastSeenAt: incidentAt,
      }).returning();
      incidentId = incident!.id;

      const headers = {
        authorization: `Bearer ${createVendorWatchSessionToken({
          id: userId,
          role: "admin",
          workspaceId: childWorkspaceId,
        })}`,
      };

      const subscriptionUpdate = event(`evt-paddle-scheduled-cancel-${runId}`, "subscription.updated", 1, {
        id: `sub-paddle-scheduled-cancel-${runId}`,
        customer_id: `ctm-paddle-scheduled-cancel-${runId}`,
        custom_data: { vendorWatchWorkspaceId: ownerWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
        status: "active",
        current_billing_period: {
          starts_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000).toISOString(),
          ends_at: periodEndsAt.toISOString(),
        },
        scheduled_change: { action: "cancel" },
      });
      testEventIds.push(subscriptionUpdate.event_id);
      const updateResponse = await sendWebhook(subscriptionUpdate);
      expect(updateResponse.status).toBe(200);
      expect(await updateResponse.json()).toMatchObject({ received: true, duplicate: false });
      const [scheduledSubscription] = await db.select({
        status: vendorWatchSubscriptionsTable.status,
        cancelAtPeriodEnd: vendorWatchSubscriptionsTable.cancelAtPeriodEnd,
        currentPeriodEndsAt: vendorWatchSubscriptionsTable.currentPeriodEndsAt,
      }).from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      expect(scheduledSubscription).toEqual({
        status: "active",
        cancelAtPeriodEnd: true,
        currentPeriodEndsAt: periodEndsAt,
      });

      expect(await getWorkspaceEntitlements(childWorkspaceId)).toMatchObject({
        plan: "pro",
        visibleHistoryDays: 90,
        billingWorkspaceId: ownerWorkspaceId,
        slackAlerts: true,
        urgentAlerts: true,
      });
      const beforePeriodEnd = await originalFetch(`${baseUrl}/api/incidents`, { headers });
      expect(beforePeriodEnd.status).toBe(200);
      expect(await beforePeriodEnd.json()).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: incidentId })]),
      );

      const cancellationWithdrawnUpdate = event(
        `evt-paddle-scheduled-cancel-withdrawn-${runId}`,
        "subscription.updated",
        2,
        {
          id: `sub-paddle-scheduled-cancel-${runId}`,
          customer_id: `ctm-paddle-scheduled-cancel-${runId}`,
          custom_data: { vendorWatchWorkspaceId: ownerWorkspaceId },
          billing_cycle: { interval: "month", frequency: 1 },
          items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
          status: "active",
          current_billing_period: {
            starts_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000).toISOString(),
            ends_at: periodEndsAt.toISOString(),
          },
          scheduled_change: null,
        },
      );
      testEventIds.push(cancellationWithdrawnUpdate.event_id);
      const withdrawalResponse = await sendWebhook(cancellationWithdrawnUpdate);
      expect(withdrawalResponse.status).toBe(200);
      expect(await withdrawalResponse.json()).toMatchObject({ received: true, duplicate: false });

      const [withdrawnSubscription] = await db.select({
        status: vendorWatchSubscriptionsTable.status,
        cancelAtPeriodEnd: vendorWatchSubscriptionsTable.cancelAtPeriodEnd,
        currentPeriodEndsAt: vendorWatchSubscriptionsTable.currentPeriodEndsAt,
      }).from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      expect(withdrawnSubscription).toEqual({
        status: "active",
        cancelAtPeriodEnd: false,
        currentPeriodEndsAt: periodEndsAt,
      });
      expect(await getWorkspaceEntitlements(childWorkspaceId)).toMatchObject({
        plan: "pro",
        visibleHistoryDays: 90,
        billingWorkspaceId: ownerWorkspaceId,
        slackAlerts: true,
        urgentAlerts: true,
      });

      const slackEnv = {
        SLACK_CLIENT_ID: process.env.SLACK_CLIENT_ID,
        SLACK_CLIENT_SECRET: process.env.SLACK_CLIENT_SECRET,
        SLACK_SIGNING_SECRET: process.env.SLACK_SIGNING_SECRET,
        SLACK_TOKEN_ENCRYPTION_KEY: process.env.SLACK_TOKEN_ENCRYPTION_KEY,
      };
      process.env.SLACK_CLIENT_ID = "paddle-test-slack-client";
      process.env.SLACK_CLIENT_SECRET = "paddle-test-slack-client-secret";
      process.env.SLACK_SIGNING_SECRET = "paddle-test-slack-signing-secret";
      process.env.SLACK_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString("base64");
      try {
        await db.insert(slackIntegrationsTable).values({
          workspaceId: childWorkspaceId,
          teamId: "T-PADDLE-CHILD",
          teamName: "Paddle child Slack",
          botUserId: "U-PADDLE-CHILD",
          encryptedToken: encryptSlackToken("xoxb-paddle-child-test", childWorkspaceId),
          status: "connected",
          appOrigin: origin,
          channelId: "C-PADDLE-CHILD",
          channelName: "child-alerts",
          connectedBy: userId,
        });

        const priorSlackPostCount = slackDeliveryRequests.length;
        const slackTestResponse = await originalFetch(`${baseUrl}/api/integrations/slack/test`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
        });
        expect(slackTestResponse.status).toBe(200);
        const slackDelivery = await slackTestResponse.json() as {
          id: number; type: string; status: string; channelId: string; channelName: string;
        };
        expect(slackDelivery).toMatchObject({
          type: "test",
          status: "accepted",
          channelId: "C-PADDLE-CHILD",
          channelName: "child-alerts",
        });
        expect(slackDeliveryRequests).toHaveLength(priorSlackPostCount + 1);
        expect(slackDeliveryRequests.at(-1)).toMatchObject({
          authorization: "Bearer xoxb-paddle-child-test",
          body: {
            channel: "C-PADDLE-CHILD",
            text: "Vendors Eye is connected. Vendor change notifications will be delivered to this channel.",
          },
        });

        rejectNextSlackDelivery = true;
        const failedTestResponse = await originalFetch(`${baseUrl}/api/integrations/slack/test`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
        });
        expect(failedTestResponse.status).toBe(200);
        const failedDelivery = await failedTestResponse.json() as {
          id: number; type: string; status: string; attemptCount: number;
        };
        expect(failedDelivery).toMatchObject({ type: "test", status: "failed", attemptCount: 1 });
        retryableDeliveryId = failedDelivery.id;
        const [acceptedDelivery] = await db.select({
          status: slackDeliveriesTable.status,
          providerMessageId: slackDeliveriesTable.providerMessageId,
        }).from(slackDeliveriesTable).where(eq(slackDeliveriesTable.id, slackDelivery.id));
        expect(acceptedDelivery).toEqual({ status: "accepted", providerMessageId: `1234.${priorSlackPostCount + 1}` });

        const slackPostsBeforeScheduledRetry = slackDeliveryRequests.length;
        rejectNextSlackDelivery = true;
        const scheduledRetryResponse = await originalFetch(
          `${baseUrl}/api/integrations/slack/deliveries/${retryableDeliveryId}/retry`,
          { method: "POST", headers: { ...headers, "Content-Type": "application/json" } },
        );
        expect(scheduledRetryResponse.status).toBe(200);
        expect(await scheduledRetryResponse.json()).toMatchObject({
          id: retryableDeliveryId,
          type: "test",
          status: "failed",
          attemptCount: 2,
        });
        expect(slackDeliveryRequests).toHaveLength(slackPostsBeforeScheduledRetry + 1);
        const [failedScheduledRetry] = await db.select({
          status: slackDeliveriesTable.status,
          attemptCount: slackDeliveriesTable.attemptCount,
          providerMessageId: slackDeliveriesTable.providerMessageId,
        }).from(slackDeliveriesTable).where(eq(slackDeliveriesTable.id, retryableDeliveryId));
        expect(failedScheduledRetry).toEqual({
          status: "failed",
          attemptCount: 2,
          providerMessageId: null,
        });
      } finally {
        for (const [key, value] of Object.entries(slackEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }

      const afterWithdrawal = await originalFetch(`${baseUrl}/api/incidents`, { headers });
      expect(afterWithdrawal.status).toBe(200);
      expect(await afterWithdrawal.json()).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: incidentId })]),
      );

      const expiredPeriodEndsAt = new Date(Date.now() - 60 * 1_000);
      const staleActiveSubscriptionEvent = event(
        `evt-paddle-scheduled-cancel-owner-stale-active-${runId}`,
        "subscription.updated",
        3,
        {
          id: `sub-paddle-scheduled-cancel-${runId}`,
          customer_id: `ctm-paddle-scheduled-cancel-${runId}`,
          custom_data: { vendorWatchWorkspaceId: ownerWorkspaceId },
          billing_cycle: { interval: "month", frequency: 1 },
          items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
          status: "active",
          current_billing_period: {
            starts_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000).toISOString(),
            ends_at: expiredPeriodEndsAt.toISOString(),
          },
        },
      );
      testEventIds.push(staleActiveSubscriptionEvent.event_id);
      const staleActiveSubscriptionResponse = await sendWebhook(staleActiveSubscriptionEvent);
      expect(staleActiveSubscriptionResponse.status).toBe(200);
      expect(await staleActiveSubscriptionResponse.json()).toMatchObject({
        received: true,
        duplicate: false,
      });
      const [staleActiveOwnerSubscription] = await db.select({
        status: vendorWatchSubscriptionsTable.status,
        currentPeriodEndsAt: vendorWatchSubscriptionsTable.currentPeriodEndsAt,
      }).from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      expect(staleActiveOwnerSubscription).toEqual({
        status: "active",
        currentPeriodEndsAt: expiredPeriodEndsAt,
      });
      expect(await getWorkspaceEntitlements(childWorkspaceId)).toMatchObject({
        plan: "starter",
        visibleHistoryDays: 30,
        billingWorkspaceId: ownerWorkspaceId,
        slackAlerts: false,
      });
      const [childSlackIntegrationAfterExpiry] = await db.select({
        status: slackIntegrationsTable.status,
      }).from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, childWorkspaceId));
      expect(childSlackIntegrationAfterExpiry).toEqual({ status: "connected" });
      const afterPeriodEnd = await originalFetch(`${baseUrl}/api/incidents`, { headers });
      expect(afterPeriodEnd.status).toBe(200);
      expect(await afterPeriodEnd.json()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: incidentId })]),
      );

      const slackPostsBeforeExpiredTest = slackDeliveryRequests.length;
      const acceptedTestDeliveriesBefore = await db.select({
        id: slackDeliveriesTable.id,
      }).from(slackDeliveriesTable).where(and(
        eq(slackDeliveriesTable.workspaceId, childWorkspaceId),
        eq(slackDeliveriesTable.type, "test"),
        eq(slackDeliveriesTable.status, "accepted"),
      ));
      const expiredSlackTestResponse = await originalFetch(`${baseUrl}/api/integrations/slack/test`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
      });
      expect(expiredSlackTestResponse.status).toBe(403);
      expect(slackDeliveryRequests).toHaveLength(slackPostsBeforeExpiredTest);

      const expiredRetryResponse = await originalFetch(
        `${baseUrl}/api/integrations/slack/deliveries/${retryableDeliveryId}/retry`,
        { method: "POST", headers: { ...headers, "Content-Type": "application/json" } },
      );
      expect(expiredRetryResponse.status).toBe(403);
      expect(slackDeliveryRequests).toHaveLength(slackPostsBeforeExpiredTest);
      const [failedDeliveryAfterRetry] = await db.select({
        status: slackDeliveriesTable.status,
        attemptCount: slackDeliveriesTable.attemptCount,
        providerMessageId: slackDeliveriesTable.providerMessageId,
      }).from(slackDeliveriesTable).where(eq(slackDeliveriesTable.id, retryableDeliveryId));
      expect(failedDeliveryAfterRetry).toEqual({
        status: "failed",
        attemptCount: 2,
        providerMessageId: null,
      });

      const acceptedTestDeliveriesAfter = await db.select({
        id: slackDeliveriesTable.id,
      }).from(slackDeliveriesTable).where(and(
        eq(slackDeliveriesTable.workspaceId, childWorkspaceId),
        eq(slackDeliveriesTable.type, "test"),
        eq(slackDeliveriesTable.status, "accepted"),
      ));
      expect(acceptedTestDeliveriesAfter).toEqual(acceptedTestDeliveriesBefore);

      const renewedPeriodStartsAt = new Date();
      const renewedPeriodEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000);
      const renewalEvent = event(
        `evt-paddle-scheduled-cancel-renewal-${runId}`,
        "subscription.updated",
        4,
        {
          id: `sub-paddle-scheduled-cancel-${runId}`,
          customer_id: `ctm-paddle-scheduled-cancel-${runId}`,
          custom_data: { vendorWatchWorkspaceId: ownerWorkspaceId },
          billing_cycle: { interval: "month", frequency: 1 },
          items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
          status: "active",
          current_billing_period: {
            starts_at: renewedPeriodStartsAt.toISOString(),
            ends_at: renewedPeriodEndsAt.toISOString(),
          },
          scheduled_change: null,
        },
      );
      testEventIds.push(renewalEvent.event_id);
      const renewalResponse = await sendWebhook(renewalEvent);
      expect(renewalResponse.status).toBe(200);
      expect(await renewalResponse.json()).toMatchObject({ received: true, duplicate: false });
      expect(await getWorkspaceEntitlements(childWorkspaceId)).toMatchObject({
        plan: "pro",
        billingWorkspaceId: ownerWorkspaceId,
        slackAlerts: true,
      });
      const [childSlackIntegrationAfterRenewal] = await db.select({
        status: slackIntegrationsTable.status,
        teamId: slackIntegrationsTable.teamId,
        channelId: slackIntegrationsTable.channelId,
      }).from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, childWorkspaceId));
      expect(childSlackIntegrationAfterRenewal).toEqual({
        status: "connected",
        teamId: "T-PADDLE-CHILD",
        channelId: "C-PADDLE-CHILD",
      });

      const previousSlackEncryptionKey = process.env.SLACK_TOKEN_ENCRYPTION_KEY;
      process.env.SLACK_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString("base64");
      try {
        const retryResponse = await originalFetch(
          `${baseUrl}/api/integrations/slack/deliveries/${retryableDeliveryId}/retry`,
          { method: "POST", headers: { ...headers, "Content-Type": "application/json" } },
        );
        expect(retryResponse.status).toBe(200);
        expect(await retryResponse.json()).toMatchObject({
          id: retryableDeliveryId,
          type: "test",
          status: "accepted",
          attemptCount: 3,
        });
        expect(slackDeliveryRequests).toHaveLength(slackPostsBeforeExpiredTest + 1);
        expect(slackDeliveryRequests.at(-1)).toMatchObject({
          authorization: "Bearer xoxb-paddle-child-test",
          body: {
            channel: "C-PADDLE-CHILD",
            text: "Vendors Eye is connected. Vendor change notifications will be delivered to this channel.",
          },
        });

        const [retriedDelivery] = await db.select({
          status: slackDeliveriesTable.status,
          attemptCount: slackDeliveriesTable.attemptCount,
          providerMessageId: slackDeliveriesTable.providerMessageId,
        }).from(slackDeliveriesTable).where(eq(slackDeliveriesTable.id, retryableDeliveryId));
        expect(retriedDelivery).toEqual({
          status: "accepted",
          attemptCount: 3,
          providerMessageId: `1234.${slackPostsBeforeExpiredTest + 1}`,
        });
      } finally {
        if (previousSlackEncryptionKey === undefined) delete process.env.SLACK_TOKEN_ENCRYPTION_KEY;
        else process.env.SLACK_TOKEN_ENCRYPTION_KEY = previousSlackEncryptionKey;
      }

      const [subscription] = await db.select({
        status: vendorWatchSubscriptionsTable.status,
        cancelAtPeriodEnd: vendorWatchSubscriptionsTable.cancelAtPeriodEnd,
        currentPeriodEndsAt: vendorWatchSubscriptionsTable.currentPeriodEndsAt,
      }).from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      expect(subscription).toEqual({
        status: "active",
        cancelAtPeriodEnd: false,
        currentPeriodEndsAt: renewedPeriodEndsAt,
      });
    } finally {
      rejectNextSlackDelivery = false;
      if (incidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, incidentId));
      }
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, childWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, childWorkspaceId));
      if (sourceId !== undefined) {
        await db.delete(vendorSourcesTable).where(eq(vendorSourcesTable.id, sourceId));
      }
      if (vendorId !== undefined) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
      }
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, childWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [ownerWorkspaceId, childWorkspaceId]));
    }
  });

  it("keeps older child incident history hidden after a canceled owner's late payment", async () => {
    const runId = randomUUID();
    const ownerWorkspaceId = `paddle-renewal-history-owner-${runId}`;
    const childWorkspaceId = `paddle-renewal-history-child-${runId}`;
    const subscriptionId = `sub-paddle-renewal-history-${runId}`;
    const eventId = `evt-paddle-renewal-history-${runId}`;
    const incidentAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1_000);
    let vendorId: number | undefined;
    let sourceId: number | undefined;
    let incidentId: number | undefined;

    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        {
          id: ownerWorkspaceId,
          name: "Paddle renewal history owner",
          createdBy: childAdminId,
        },
        {
          id: childWorkspaceId,
          name: "Paddle renewal history child",
          createdBy: childAdminId,
          billingOwnerWorkspaceId: ownerWorkspaceId,
        },
      ]);
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: childWorkspaceId,
        userId: childAdminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: ownerWorkspaceId,
        plan: "pro",
        status: "past_due",
        paddleCustomerId: `ctm-paddle-renewal-history-${runId}`,
        paddleSubscriptionId: subscriptionId,
        currentPeriodStartsAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
        lastEventOccurredAt: new Date(Date.now() - 5 * 60 * 1_000),
      });

      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId: childWorkspaceId,
        name: "Paddle renewal history provider",
        slug: `paddle-renewal-history-${runId}`,
        category: "Test provider",
        description: "Child incident history after a billing owner renewal.",
        accent: "#123456",
      }).returning();
      vendorId = vendor!.id;
      const [source] = await db.insert(vendorSourcesTable).values({
        vendorId,
        name: "Paddle renewal incident source",
        url: `https://example.com/paddle-renewal-history-${runId}`,
        sourceType: "statuspage_incidents",
      }).returning();
      sourceId = source!.id;
      const [incident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `paddle-renewal-history-${runId}`,
        kind: "incident",
        eventType: "resolved",
        lifecycle: "resolved",
        title: "Older resolved child incident",
        summary: "A resolved incident older than the Starter history window.",
        startedAt: incidentAt,
        providerUpdatedAt: incidentAt,
        resolvedAt: incidentAt,
        sourceUrl: `https://example.com/paddle-renewal-history-incident-${runId}`,
        detectedAt: incidentAt,
        lastSeenAt: incidentAt,
      }).returning();
      incidentId = incident!.id;

      const headers = {
        authorization: `Bearer ${createVendorWatchSessionToken({
          id: childAdminId,
          role: "admin",
          workspaceId: childWorkspaceId,
        })}`,
      };
      const beforeRenewal = await originalFetch(`${baseUrl}/api/incidents`, { headers });
      expect(beforeRenewal.status).toBe(200);
      expect(await beforeRenewal.json()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: incidentId })]),
      );

      const cancellationEvent = event(`${eventId}-canceled`, "subscription.canceled", 99, {
        id: subscriptionId,
        customer_id: `ctm-paddle-renewal-history-${runId}`,
        custom_data: { vendorWatchWorkspaceId: ownerWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        status: "canceled",
        items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
        current_billing_period: {
          starts_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000).toISOString(),
          ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
        },
      });
      testEventIds.push(cancellationEvent.event_id);
      const cancellationResponse = await sendWebhook(cancellationEvent);
      expect(cancellationResponse.status).toBe(200);
      expect(await cancellationResponse.json()).toMatchObject({
        received: true,
        duplicate: false,
      });
      expect(await getWorkspaceEntitlements(childWorkspaceId)).toMatchObject({
        plan: "starter",
        visibleHistoryDays: 30,
        billingWorkspaceId: ownerWorkspaceId,
      });

      const latePaymentEvent = event(eventId, "transaction.completed", 100, {
        subscription_id: subscriptionId,
        items: [],
        payments: [],
      });
      testEventIds.push(eventId);
      const latePaymentResponse = await sendWebhook(latePaymentEvent);
      expect(latePaymentResponse.status).toBe(200);
      expect(await latePaymentResponse.json()).toMatchObject({
        received: true,
        duplicate: false,
      });
      expect(await getWorkspaceEntitlements(childWorkspaceId)).toMatchObject({
        plan: "starter",
        visibleHistoryDays: 30,
        billingWorkspaceId: ownerWorkspaceId,
      });
      const [stillCanceledSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      expect(stillCanceledSubscription?.status).toBe("canceled");
      const [ignoredLatePayment] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, latePaymentEvent.event_id));
      expect(ignoredLatePayment?.disposition).toBe("ignored");

      const afterLatePayment = await originalFetch(`${baseUrl}/api/incidents`, { headers });
      expect(afterLatePayment.status).toBe(200);
      expect(await afterLatePayment.json()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: incidentId })]),
      );

      const lifecycleRenewalEvent = event(`${eventId}-lifecycle-renewal`, "subscription.updated", 101, {
        id: subscriptionId,
        customer_id: `ctm-paddle-renewal-history-${runId}`,
        custom_data: { vendorWatchWorkspaceId: ownerWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        status: "active",
        items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
        current_billing_period: {
          starts_at: new Date(Date.now() - 1_000).toISOString(),
          ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
        },
      });
      testEventIds.push(lifecycleRenewalEvent.event_id);
      const lifecycleRenewalResponse = await sendWebhook(lifecycleRenewalEvent);
      expect(lifecycleRenewalResponse.status).toBe(200);
      expect(await lifecycleRenewalResponse.json()).toMatchObject({
        received: true,
        duplicate: false,
      });
      expect(await getWorkspaceEntitlements(childWorkspaceId)).toMatchObject({
        plan: "pro",
        visibleHistoryDays: 90,
        billingWorkspaceId: ownerWorkspaceId,
      });

      const afterLifecycleRenewal = await originalFetch(`${baseUrl}/api/incidents`, { headers });
      expect(afterLifecycleRenewal.status).toBe(200);
      expect(await afterLifecycleRenewal.json()).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: incidentId })]),
      );
    } finally {
      if (incidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, incidentId));
      }
      if (sourceId !== undefined) {
        await db.delete(vendorSourcesTable)
          .where(eq(vendorSourcesTable.id, sourceId));
      }
      if (vendorId !== undefined) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
      }
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, childWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [ownerWorkspaceId, childWorkspaceId]));
    }
  });

  it("only exposes the public browser token when checkout is configured and enabled", async () => {
    const environment = process.env.PADDLE_ENVIRONMENT;
    const enabled = process.env.PADDLE_LIVE_BILLING_ENABLED;
    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "false";
    try {
      const disabled = await originalFetch(`${baseUrl}/api/billing/paddle/config`);
      expect(disabled.headers.get("cache-control")).toBe("no-store");
      expect(await disabled.json()).toEqual({ enabled: false, environment: "production", clientToken: null });
      process.env.PADDLE_LIVE_BILLING_ENABLED = "true";
      const ready = await originalFetch(`${baseUrl}/api/billing/paddle/config`);
      const payload = await ready.json();
      expect(payload).toEqual({ enabled: true, environment: "production", clientToken: "live_browser_token_for_test" });
      expect(JSON.stringify(payload)).not.toContain("production-test-api-key");
      expect(JSON.stringify(payload)).not.toContain("production-test-webhook-signing-secret");
    } finally {
      if (environment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = environment;
      if (enabled === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = enabled;
    }
  });

  it("does not cache authentication denials for billing summary or portal sessions", async () => {
    const summaryResponse = await originalFetch(`${baseUrl}/api/billing/paddle/summary`);
    expect(summaryResponse.status).toBe(401);
    expect(summaryResponse.headers.get("cache-control")).toBe("no-store");

    const portalSessionResponse = await originalFetch(`${baseUrl}/api/billing/paddle/portal-session`, {
      method: "POST",
    });
    expect(portalSessionResponse.status).toBe(401);
    expect(portalSessionResponse.headers.get("cache-control")).toBe("no-store");
  });

  it("does not cache an unauthenticated Paddle checkout denial", async () => {
    const response = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects invalid checkout choices without contacting Paddle", async () => {
    const callsBefore = transactionApiCallCount;
    const invalidChoices = [
      { plan: "enterprise", cadence: "monthly" },
      { plan: "pro", cadence: "quarterly" },
      { plan: "pro" },
    ];

    for (const choice of invalidChoices) {
      const response = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(choice),
      });

      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "Choose a valid paid plan." });
    }

    expect(transactionApiCallCount).toBe(callsBefore);
  });

  it("matches transaction and subscription confirmations that arrive before checkout IDs are saved", async () => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const transactionId = `txn_early_confirmation_${randomUUID()}`;
    const subscriptionId = `sub_early_confirmation_${randomUUID()}`;
    const workspaceSubscriptionId = `sub_early_subscription_confirmation_${randomUUID()}`;
    const transactionCheckoutUrl = `https://sandbox-buy.paddle.com/checkout/${transactionId}`;
    const workspaceCheckoutUrl = `https://sandbox-buy.paddle.com/checkout/${workspaceSubscriptionId}`;
    const workspaceContexts = new Map([
      [concurrentWorkspaceId, {
        transactionId,
        checkoutUrl: transactionCheckoutUrl,
        received: deferred(),
        release: deferred(),
      }],
      [workspaceId, {
        transactionId: workspaceSubscriptionId,
        checkoutUrl: workspaceCheckoutUrl,
        received: deferred(),
        release: deferred(),
      }],
    ]);
    const createRequests: { workspaceId: string; idempotencyKey: string; customData: Record<string, unknown> }[] = [];
    let transactionLookupRequests = 0;
    const gateServer = createServer(async (request, gateResponse) => {
      if (request.method === "GET" && request.url?.startsWith("/transactions/")) {
        transactionLookupRequests += 1;
        const context = [...workspaceContexts.values()].find(
          (entry) => request.url === `/transactions/${entry.transactionId}`,
        );
        if (!context) {
          gateResponse.writeHead(404).end();
          return;
        }
        gateResponse.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: { id: context.transactionId, status: "completed" },
        }));
        return;
      }
      if (request.method !== "POST" || request.url !== "/transactions") {
        gateResponse.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const payload = JSON.parse(body) as {
        custom_data?: Record<string, unknown>;
      };
      const customData = payload.custom_data ?? {};
      const requestedWorkspaceId = String(customData.vendorWatchWorkspaceId ?? "");
      const context = workspaceContexts.get(requestedWorkspaceId);
      const idempotencyKey = String(request.headers["idempotency-key"] ?? "");
      if (!context || !idempotencyKey) {
        gateResponse.writeHead(400).end();
        return;
      }
      createRequests.push({ workspaceId: requestedWorkspaceId, idempotencyKey, customData });
      context.received.resolve();
      await context.release.promise;
      gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: {
          id: context.transactionId,
          status: "ready",
          checkout: { url: context.checkoutUrl },
        },
      }));
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    const workerRequests: Promise<Response>[] = [];
    try {
      process.env.PADDLE_ENVIRONMENT = "sandbox";
      await db.delete(vendorWatchSubscriptionsTable)
        .where(inArray(vendorWatchSubscriptionsTable.workspaceId, [workspaceId, concurrentWorkspaceId]));
      workers.push(await startPaddleApiWorker(gateUrl));
      workers.push(await startPaddleApiWorker(gateUrl));

      const startCheckout = (workerIndex: number, token: string, plan: string) => {
        const response = fetch(`${workers[workerIndex].baseUrl}/api/billing/paddle/checkout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ plan, cadence: "monthly" }),
        });
        workerRequests.push(response);
        return response;
      };
      const transactionCheckout = startCheckout(0, concurrentAdminToken, "pro");
      const subscriptionCheckout = startCheckout(1, adminToken, "team");
      await Promise.all([...workspaceContexts.values()].map((context) => context.received.promise));

      const transactionRequest = createRequests.find((entry) => entry.workspaceId === concurrentWorkspaceId)!;
      const subscriptionRequest = createRequests.find((entry) => entry.workspaceId === workspaceId)!;
      expect(transactionRequest.customData).toMatchObject({
        vendorWatchWorkspaceId: concurrentWorkspaceId,
        vendorWatchCheckoutIdempotencyKey: transactionRequest.idempotencyKey,
      });
      expect(subscriptionRequest.customData).toMatchObject({
        vendorWatchWorkspaceId: workspaceId,
        vendorWatchCheckoutIdempotencyKey: subscriptionRequest.idempotencyKey,
      });

      const earlyTransactionEvent = event(
        `evt-paddle-early-transaction-${randomUUID()}`,
        "transaction.completed",
        1,
        {
          id: transactionId,
          subscription_id: subscriptionId,
          customer_id: `ctm-${concurrentWorkspaceId}`,
          status: "completed",
          custom_data: {
            vendorWatchWorkspaceId: concurrentWorkspaceId,
            vendorWatchCheckoutIdempotencyKey: transactionRequest.idempotencyKey,
          },
          items: [{
            price: {
              id: "pri_pro_monthly_sandbox",
              unit_price: { amount: "1000", currency_code: "USD" },
              quantity: { minimum: 1, maximum: 100 },
            },
            quantity: 1,
          }],
          payments: [],
        },
      );
      earlyTransactionEvent.occurred_at = new Date().toISOString();
      testEventIds.push(earlyTransactionEvent.event_id);
      const earlyTransactionResponse = await sendWebhook(earlyTransactionEvent);
      expect(earlyTransactionResponse.status, await earlyTransactionResponse.text()).toBe(200);
      const [storedEarlyTransactionEvent] = await db.select()
        .from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, earlyTransactionEvent.event_id));
      expect(storedEarlyTransactionEvent).toMatchObject({
        disposition: "ignored",
        eventData: {
          custom_data: {
            vendorWatchWorkspaceId: concurrentWorkspaceId,
            vendorWatchCheckoutIdempotencyKey: transactionRequest.idempotencyKey,
          },
          items: [{ price_id: "pri_pro_monthly_sandbox" }],
        },
      });

      const earlySubscriptionEvent = event(
        `evt-paddle-early-subscription-${randomUUID()}`,
        "subscription.created",
        2,
        {
          id: workspaceSubscriptionId,
          customer_id: `ctm-${workspaceId}`,
          custom_data: {
            vendorWatchWorkspaceId: workspaceId,
            vendorWatchCheckoutIdempotencyKey: subscriptionRequest.idempotencyKey,
          },
          billing_cycle: { interval: "month", frequency: 1 },
          items: [{ price: { id: "pri_team_monthly_sandbox" } }],
          current_billing_period: {
            starts_at: new Date().toISOString(),
            ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          },
          status: "active",
        },
      );
      earlySubscriptionEvent.occurred_at = new Date().toISOString();
      testEventIds.push(earlySubscriptionEvent.event_id);
      const earlySubscriptionResponse = await sendWebhook(earlySubscriptionEvent);
      expect(earlySubscriptionResponse.status, await earlySubscriptionResponse.text()).toBe(200);

      const [transactionReservationBeforeResponse] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(transactionReservationBeforeResponse).toMatchObject({
        idempotencyKey: transactionRequest.idempotencyKey,
        paddleTransactionId: transactionId,
        checkoutUrl: null,
      });
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId))).toHaveLength(0);
      expect(await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId))).toMatchObject([
          { plan: "team", status: "active", paddleSubscriptionId: workspaceSubscriptionId },
        ]);

      for (const context of workspaceContexts.values()) context.release.resolve();
      const [transactionResponse, subscriptionResponse] = await Promise.all([
        transactionCheckout,
        subscriptionCheckout,
      ]);
      expect(transactionResponse.status).toBe(200);
      expect(await transactionResponse.json()).toEqual({ checkoutUrl: transactionCheckoutUrl });
      expect(subscriptionResponse.status).toBe(200);
      expect(await subscriptionResponse.json()).toEqual({ checkoutUrl: workspaceCheckoutUrl });

      const blockedRetry = await fetch(`${workers[0].baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${concurrentAdminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
      });
      expect(blockedRetry.status).toBe(409);
      expect(transactionLookupRequests).toBe(1);
      expect(createRequests).toHaveLength(2);

      const finalSubscriptionEvent = event(
        `evt-paddle-final-subscription-${randomUUID()}`,
        "subscription.created",
        3,
        {
          id: subscriptionId,
          customer_id: `ctm-${concurrentWorkspaceId}`,
          custom_data: {
            vendorWatchWorkspaceId: concurrentWorkspaceId,
            vendorWatchCheckoutIdempotencyKey: transactionRequest.idempotencyKey,
          },
          billing_cycle: { interval: "month", frequency: 1 },
          items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
          current_billing_period: {
            starts_at: new Date().toISOString(),
            ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          },
          status: "active",
        },
      );
      finalSubscriptionEvent.occurred_at = new Date().toISOString();
      testEventIds.push(finalSubscriptionEvent.event_id);
      expect((await sendWebhook(finalSubscriptionEvent)).status).toBe(200);

      const subscriptions = await db.select()
        .from(vendorWatchSubscriptionsTable)
        .where(inArray(vendorWatchSubscriptionsTable.workspaceId, [workspaceId, concurrentWorkspaceId]));
      expect(subscriptions).toEqual(expect.arrayContaining([
        expect.objectContaining({
          workspaceId,
          plan: "team",
          status: "active",
          paddleSubscriptionId: workspaceSubscriptionId,
        }),
        expect.objectContaining({
          workspaceId: concurrentWorkspaceId,
          plan: "pro",
          status: "active",
          paddleSubscriptionId: subscriptionId,
        }),
      ]));
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(inArray(vendorWatchPendingPaddleCheckoutsTable.workspaceId, [workspaceId, concurrentWorkspaceId])))
        .toHaveLength(0);
    } finally {
      for (const context of workspaceContexts.values()) context.release.resolve();
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(inArray(vendorWatchPendingPaddleCheckoutsTable.workspaceId, [workspaceId, concurrentWorkspaceId]));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(inArray(vendorWatchSubscriptionsTable.workspaceId, [workspaceId, concurrentWorkspaceId]));
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
    }
  }, 30_000);

  it.each([
    { setting: "PADDLE_API_KEY", plan: "pro", cadence: "monthly" },
    { setting: "PADDLE_ENVIRONMENT", plan: "pro", cadence: "monthly" },
    { setting: "PADDLE_PRO_PRICE_ID", plan: "pro", cadence: "monthly" },
    { setting: "PADDLE_PRO_YEARLY_PRICE_ID", plan: "pro", cadence: "yearly" },
    { setting: "PADDLE_TEAM_PRICE_ID", plan: "team", cadence: "monthly" },
    { setting: "PADDLE_TEAM_YEARLY_PRICE_ID", plan: "team", cadence: "yearly" },
  ] as const)("keeps authenticated checkout closed when $setting is missing", async ({ setting, plan, cadence }) => {
    const configuredValue = process.env[setting];
    const callsBefore = transactionApiCallCount;
    delete process.env[setting];

    try {
      const response = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan, cadence }),
      });

      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: "Paddle checkout is not configured.",
      });
      expect(transactionApiCallCount).toBe(callsBefore);
    } finally {
      if (configuredValue === undefined) delete process.env[setting];
      else process.env[setting] = configuredValue;
    }
  });

  it("keeps production checkout closed until live billing is explicitly enabled", async () => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const configuredLiveBilling = process.env.PADDLE_LIVE_BILLING_ENABLED;
    const callsBefore = transactionApiCallCount;
    process.env.PADDLE_ENVIRONMENT = "production";
    delete process.env.PADDLE_LIVE_BILLING_ENABLED;

    try {
      const response = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
      });

      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "Live billing is still gated." });
      expect(transactionApiCallCount).toBe(callsBefore);
    } finally {
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
      if (configuredLiveBilling === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = configuredLiveBilling;
    }
  });

  it("does not fall back to Sandbox credentials for production checkout", async () => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const configuredLiveBilling = process.env.PADDLE_LIVE_BILLING_ENABLED;
    const configuredLiveApiKey = process.env.PADDLE_LIVE_API_KEY;
    const callsBefore = transactionApiCallCount;
    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "true";
    delete process.env.PADDLE_LIVE_API_KEY;

    try {
      const response = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
      });

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "Paddle checkout is not configured." });
      expect(transactionApiCallCount).toBe(callsBefore);
    } finally {
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
      if (configuredLiveBilling === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = configuredLiveBilling;
      if (configuredLiveApiKey === undefined) delete process.env.PADDLE_LIVE_API_KEY;
      else process.env.PADDLE_LIVE_API_KEY = configuredLiveApiKey;
    }
  });

  it("creates live checkout through Paddle Production and returns only approved production links", async () => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const configuredLiveBilling = process.env.PADDLE_LIVE_BILLING_ENABLED;
    const configuredSandboxApiKey = process.env.PADDLE_API_KEY;
    const configuredLiveApiKey = process.env.PADDLE_LIVE_API_KEY;
    const configuredPrices = {
      proMonthly: process.env.PADDLE_LIVE_PRO_PRICE_ID,
      proYearly: process.env.PADDLE_LIVE_PRO_YEARLY_PRICE_ID,
      teamMonthly: process.env.PADDLE_LIVE_TEAM_PRICE_ID,
      teamYearly: process.env.PADDLE_LIVE_TEAM_YEARLY_PRICE_ID,
    };
    const callsBefore = transactionApiCallCount;
    const liveCheckoutChoices = [
      {
        plan: "pro",
        cadence: "monthly",
        priceId: "pri_pro_monthly_production",
        checkoutUrl: "https://vendorseye.com/checkout?_ptxn=txn_01m6pn2g06dbxbp8se447pftgv",
      },
      {
        plan: "pro",
        cadence: "monthly",
        priceId: "pri_pro_monthly_production",
        checkoutUrl: "https://checkout.paddle.com/checkout/test-live-transaction",
      },
      {
        plan: "pro",
        cadence: "yearly",
        priceId: "pri_pro_yearly_production",
        checkoutUrl: "https://buy.paddle.com/checkout/test-live-transaction",
      },
      {
        plan: "team",
        cadence: "monthly",
        priceId: "pri_team_monthly_production",
        checkoutUrl: "https://checkout.paddle.com/checkout/test-live-transaction",
      },
      {
        plan: "team",
        cadence: "yearly",
        priceId: "pri_team_yearly_production",
        checkoutUrl: "https://buy.paddle.com/checkout/test-live-transaction",
      },
    ];
    const rejectedCheckoutUrls = [
      "https://sandbox-checkout.paddle.com/checkout/test-transaction",
      "https://sandbox-buy.paddle.com/checkout/test-transaction",
      "https://vendorseye.com/checkout/test-transaction",
      "https://checkout.paddle.com.evil.example/checkout/test-transaction",
    ];
    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "true";
    process.env.PADDLE_API_KEY = "sandbox-test-api-key";
    process.env.PADDLE_LIVE_API_KEY = "production-test-api-key";
    process.env.PADDLE_LIVE_PRO_PRICE_ID = "pri_pro_monthly_production";
    process.env.PADDLE_LIVE_PRO_YEARLY_PRICE_ID = "pri_pro_yearly_production";
    process.env.PADDLE_LIVE_TEAM_PRICE_ID = "pri_team_monthly_production";
    process.env.PADDLE_LIVE_TEAM_YEARLY_PRICE_ID = "pri_team_yearly_production";

    try {
      for (const { plan, cadence, priceId, checkoutUrl } of liveCheckoutChoices) {
        await db.delete(vendorWatchPendingPaddleCheckoutsTable)
          .where(and(
            eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId),
            eq(vendorWatchPendingPaddleCheckoutsTable.environment, "production"),
          ));
        transactionCheckoutUrl = checkoutUrl;
        const response = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ plan, cadence }),
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({ checkoutUrl });
        expect(transactionEndpoint).toBe("https://api.paddle.com/transactions");
        expect(transactionAuthorization).toBe("Bearer production-test-api-key");
        expect(transactionRequest).toMatchObject({
          items: [{ price_id: priceId, quantity: 1 }],
          checkout: { url: "https://vendorseye.com/checkout" },
          custom_data: {
            vendorWatchWorkspaceId: workspaceId,
            vendorWatchAdminUserId: adminId,
          },
        });
      }

      for (const checkoutUrl of rejectedCheckoutUrls) {
        await db.delete(vendorWatchPendingPaddleCheckoutsTable)
          .where(and(
            eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId),
            eq(vendorWatchPendingPaddleCheckoutsTable.environment, "production"),
          ));
        transactionCheckoutUrl = checkoutUrl;
        const response = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
        });

        expect(response.status).toBe(502);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({
          error: "Paddle returned an unexpected checkout link.",
        });
        expect(transactionEndpoint).toBe("https://api.paddle.com/transactions");
        expect(transactionAuthorization).toBe("Bearer production-test-api-key");
        expect(transactionRequest).toMatchObject({
          items: [{ price_id: "pri_pro_monthly_production", quantity: 1 }],
        });
      }

      expect(transactionApiCallCount).toBe(callsBefore + liveCheckoutChoices.length + rejectedCheckoutUrls.length);
    } finally {
      transactionCheckoutUrl = "https://vendorseye.com/checkout/test-transaction";
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
      if (configuredLiveBilling === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = configuredLiveBilling;
      if (configuredSandboxApiKey === undefined) delete process.env.PADDLE_API_KEY;
      else process.env.PADDLE_API_KEY = configuredSandboxApiKey;
      if (configuredLiveApiKey === undefined) delete process.env.PADDLE_LIVE_API_KEY;
      else process.env.PADDLE_LIVE_API_KEY = configuredLiveApiKey;
      if (configuredPrices.proMonthly === undefined) delete process.env.PADDLE_LIVE_PRO_PRICE_ID;
      else process.env.PADDLE_LIVE_PRO_PRICE_ID = configuredPrices.proMonthly;
      if (configuredPrices.proYearly === undefined) delete process.env.PADDLE_LIVE_PRO_YEARLY_PRICE_ID;
      else process.env.PADDLE_LIVE_PRO_YEARLY_PRICE_ID = configuredPrices.proYearly;
      if (configuredPrices.teamMonthly === undefined) delete process.env.PADDLE_LIVE_TEAM_PRICE_ID;
      else process.env.PADDLE_LIVE_TEAM_PRICE_ID = configuredPrices.teamMonthly;
      if (configuredPrices.teamYearly === undefined) delete process.env.PADDLE_LIVE_TEAM_YEARLY_PRICE_ID;
      else process.env.PADDLE_LIVE_TEAM_YEARLY_PRICE_ID = configuredPrices.teamYearly;
    }
  });

  it("keeps existing-customer billing management available while Live purchases are paused", async () => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const configuredLiveBilling = process.env.PADDLE_LIVE_BILLING_ENABLED;
    const configuredPortalUrl = portalSessionUrl;
    const callsBefore = portalSessionApiCallCount;
    const transactionsBefore = transactionApiCallCount;
    const productionGateSubscriptionId = `sub-paddle-production-gate-${randomUUID()}`;
    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "false";
    portalSessionUrl = "https://customer-portal.paddle.com/production-paused-session?token=temporary";

    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: concurrentWorkspaceId,
        plan: "pro",
        status: "active",
        paddleCustomerId: "ctm-paddle-production-gate",
        paddleSubscriptionId: productionGateSubscriptionId,
        paddlePriceId: "pri_pro_monthly_production",
      });

      const checkoutConfigResponse = await originalFetch(`${baseUrl}/api/billing/paddle/config`);
      expect(checkoutConfigResponse.status).toBe(200);
      expect(await checkoutConfigResponse.json()).toEqual({
        enabled: false,
        environment: "production",
        clientToken: null,
      });

      const checkoutResponse = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${concurrentAdminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
      });
      expect(checkoutResponse.status).toBe(503);
      expect(await checkoutResponse.json()).toEqual({ error: "Live billing is still gated." });
      expect(transactionApiCallCount).toBe(transactionsBefore);

      const response = await originalFetch(`${baseUrl}/api/billing/paddle/portal-session`, {
        method: "POST",
        headers: { Authorization: `Bearer ${concurrentAdminToken}` },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ portalUrl: portalSessionUrl });
      expect(portalSessionApiCallCount).toBe(callsBefore + 1);
      expect(portalSessionEndpoint).toBe(
        "https://api.paddle.com/customers/ctm-paddle-production-gate/portal-sessions",
      );
      expect(portalSessionAuthorization).toBe("Bearer production-test-api-key");
      expect(portalSessionRequest).toEqual({ subscription_ids: [productionGateSubscriptionId] });
    } finally {
      portalSessionUrl = configuredPortalUrl;
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
      if (configuredLiveBilling === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = configuredLiveBilling;
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.paddleSubscriptionId, productionGateSubscriptionId));
    }
  });

  it("creates live portal sessions only through Paddle Production and accepts only production links", async () => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const configuredApiKey = process.env.PADDLE_API_KEY;
    const productionPortalUrl = "https://customer-portal.paddle.com/live-session?token=temporary";
    const subscriptionId = "sub-paddle-test";
    const callsBefore = portalSessionApiCallCount;
    const endpointsBefore = portalSessionEndpoints.length;
    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "true";
    process.env.PADDLE_API_KEY = "production-test-api-key";

    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId,
        plan: "pro",
        status: "active",
        paddleCustomerId: "ctm-paddle-test",
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: "pri_pro_monthly_production",
      });
      portalSessionUrl = productionPortalUrl;

      const response = await originalFetch(`${baseUrl}/api/billing/paddle/portal-session`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ portalUrl: productionPortalUrl });
      expect(portalSessionRequest).toEqual({ subscription_ids: [subscriptionId] });
      expect(portalSessionApiCallCount).toBe(callsBefore + 1);
      expect(portalSessionEndpoints.slice(endpointsBefore)).toEqual([
        "https://api.paddle.com/customers/ctm-paddle-test/portal-sessions",
      ]);

      portalSessionUrl = "https://sandbox-customer-portal.paddle.com/sandbox-session?token=temporary";
      const sandboxLinkResponse = await originalFetch(
        `${baseUrl}/api/billing/paddle/portal-session`,
        { method: "POST", headers: { Authorization: `Bearer ${adminToken}` } },
      );

      expect(sandboxLinkResponse.status).toBe(502);
      expect(sandboxLinkResponse.headers.get("cache-control")).toBe("no-store");
      expect(await sandboxLinkResponse.json()).toEqual({
        error: "Paddle returned an unexpected billing link.",
      });
      expect(portalSessionApiCallCount).toBe(callsBefore + 2);
      expect(portalSessionEndpoints.slice(endpointsBefore)).toEqual([
        "https://api.paddle.com/customers/ctm-paddle-test/portal-sessions",
        "https://api.paddle.com/customers/ctm-paddle-test/portal-sessions",
      ]);
    } finally {
      portalSessionUrl = "https://sandbox-customer-portal.paddle.com/test-session?token=temporary";
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
      if (configuredApiKey === undefined) delete process.env.PADDLE_API_KEY;
      else process.env.PADDLE_API_KEY = configuredApiKey;
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
    }
  });

  it("creates server-scoped checkout only for an active workspace admin", async () => {
    const memberResponse = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${memberToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
    });
    expect(memberResponse.status).toBe(403);
    expect(memberResponse.headers.get("cache-control")).toBe("no-store");

    const response = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        plan: "pro",
        cadence: "monthly",
        workspaceId: "attacker-controlled-id",
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      checkoutUrl: "https://vendorseye.com/checkout/test-transaction",
    });
    expect(transactionEndpoint).toBe("https://sandbox-api.paddle.com/transactions");
    expect(transactionRequest).toMatchObject({
      items: [{ price_id: "pri_pro_monthly_sandbox", quantity: 1 }],
      custom_data: {
        vendorWatchWorkspaceId: workspaceId,
        vendorWatchAdminUserId: adminId,
      },
    });

    await db.delete(vendorWatchPendingPaddleCheckoutsTable)
      .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    const yearlyProResponse = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro", cadence: "yearly" }),
    });
    expect(yearlyProResponse.status).toBe(200);
    expect(transactionRequest).toMatchObject({
      items: [{ price_id: "pri_pro_yearly_sandbox", quantity: 1 }],
      custom_data: { vendorWatchWorkspaceId: workspaceId, vendorWatchAdminUserId: adminId },
    });

    await db.delete(vendorWatchPendingPaddleCheckoutsTable)
      .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    const yearlyTeamResponse = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "team", cadence: "yearly" }),
    });
    expect(yearlyTeamResponse.status).toBe(200);
    expect(transactionRequest).toMatchObject({
      items: [{ price_id: "pri_team_yearly_sandbox", quantity: 1 }],
      custom_data: { vendorWatchWorkspaceId: workspaceId, vendorWatchAdminUserId: adminId },
    });
  });

  it("cancels only the active workspace's checkout in the configured Paddle environment", async () => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const beforeCancellationCalls = transactionCancelApiCallCount;
    const sandboxTransactionId = `txn_sandbox_cancel_${randomUUID()}`;
    const liveTransactionId = `txn_live_cancel_${randomUUID()}`;
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values([
      {
        workspaceId,
        environment: "sandbox",
        plan: "pro",
        cadence: "monthly",
        priceId: "pri_pro_monthly_sandbox",
        idempotencyKey: randomUUID(),
        paddleTransactionId: sandboxTransactionId,
      },
      {
        workspaceId,
        environment: "production",
        plan: "team",
        cadence: "yearly",
        priceId: "pri_team_yearly_production",
        idempotencyKey: randomUUID(),
        paddleTransactionId: liveTransactionId,
      },
    ]);

    try {
      const memberResponse = await sendPendingCheckoutCancellation(baseUrl, memberToken);
      expect(memberResponse.status).toBe(403);
      expect(transactionCancelApiCallCount).toBe(beforeCancellationCalls);

      const childAdminResponse = await sendPendingCheckoutCancellation(baseUrl, childAdminToken);
      expect(childAdminResponse.status).toBe(403);
      expect(transactionCancelApiCallCount).toBe(beforeCancellationCalls);

      process.env.PADDLE_ENVIRONMENT = "production";
      const cancellation = await sendPendingCheckoutCancellation(baseUrl, adminToken);
      expect(cancellation.status).toBe(200);
      expect(cancellation.headers.get("cache-control")).toBe("no-store");
      expect(await cancellation.json()).toEqual({ cancelled: true });
      expect(transactionCancelApiCallCount).toBe(beforeCancellationCalls + 1);
      expect(transactionCancelEndpoint).toBe(
        `https://api.paddle.com/transactions/${liveTransactionId}`,
      );
      expect(transactionCancelAuthorization).toBe("Bearer production-test-api-key");
      expect(transactionCancelRequest).toEqual({ status: "canceled" });
      const cancellationHistory = await db.select()
        .from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, workspaceId),
          eq(vendorWatchAdminAuditLogsTable.targetId, liveTransactionId),
        ));
      expect(cancellationHistory).toHaveLength(1);
      expect(cancellationHistory[0]?.metadata).toMatchObject({
        environment: "production",
        outcome: "canceled",
        plan: "team",
        cadence: "yearly",
      });
      expect(await db.select({
        environment: vendorWatchPendingPaddleCheckoutsTable.environment,
        paddleTransactionId: vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId,
      }).from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
        .toEqual([{ environment: "sandbox", paddleTransactionId: sandboxTransactionId }]);
    } finally {
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.targetId, liveTransactionId));
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
    }
  });

  it("lists checkout recovery history only for the billing workspace and active Paddle environment", async () => {
    const historyWorkspaceId = `paddle-checkout-history-${randomUUID()}`;
    const foreignWorkspaceId = `foreign-${historyWorkspaceId}`;
    const historyAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: historyWorkspaceId,
      role: "admin",
    });
    const targetIds = [
      `txn-history-canceled-${randomUUID()}`,
      `txn-history-failed-${randomUUID()}`,
      `txn-history-live-${randomUUID()}`,
      `txn-history-foreign-${randomUUID()}`,
    ];
    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        { id: historyWorkspaceId, name: "Checkout history workspace", createdBy: adminId },
        { id: foreignWorkspaceId, name: "Foreign checkout history workspace", createdBy: adminId },
      ]);
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: historyWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchAdminAuditLogsTable).values([
        {
          workspaceId: historyWorkspaceId,
          actorUserId: adminId,
          action: "billing.paddle_checkout_recovery",
          targetType: "paddle_checkout",
          targetId: targetIds[0]!,
          metadata: {
            environment: "sandbox",
            plan: "pro",
            cadence: "monthly",
            outcome: "canceled",
          },
        },
        {
          workspaceId: historyWorkspaceId,
          actorUserId: adminId,
          action: "billing.paddle_checkout_recovery",
          targetType: "paddle_checkout",
          targetId: targetIds[1]!,
          metadata: {
            environment: "sandbox",
            plan: "team",
            cadence: "yearly",
            outcome: "cleanup_failed",
            terminalState: "missing_transaction",
          },
        },
        {
          workspaceId: historyWorkspaceId,
          actorUserId: adminId,
          action: "billing.paddle_checkout_recovery",
          targetType: "paddle_checkout",
          targetId: targetIds[2]!,
          metadata: {
            environment: "production",
            plan: "pro",
            cadence: "monthly",
            outcome: "expired",
          },
        },
        {
          workspaceId: foreignWorkspaceId,
          actorUserId: adminId,
          action: "billing.paddle_checkout_recovery",
          targetType: "paddle_checkout",
          targetId: targetIds[3]!,
          metadata: {
            environment: "sandbox",
            plan: "team",
            cadence: "monthly",
            outcome: "reconciled",
            terminalState: "canceled",
          },
        },
      ]);

      const response = await originalFetch(
        `${baseUrl}/api/billing/paddle/checkout-history?workspaceId=${encodeURIComponent(historyWorkspaceId)}`,
        { headers: { Authorization: `Bearer ${historyAdminToken}`, Origin: origin } },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const history = await response.json() as Array<Record<string, unknown>>;
      expect(history).toHaveLength(2);
      expect(history).toEqual(expect.arrayContaining([
        expect.objectContaining({
          transactionId: targetIds[0],
          environment: "sandbox",
          outcome: "canceled",
          terminalState: null,
        }),
        expect.objectContaining({
          transactionId: targetIds[1],
          environment: "sandbox",
          outcome: "cleanup_failed",
          terminalState: "missing_transaction",
        }),
      ]));
      expect(history.some(({ transactionId }) => transactionId === targetIds[2])).toBe(false);
      expect(history.some(({ transactionId }) => transactionId === targetIds[3])).toBe(false);

      const mismatchedWorkspace = await originalFetch(
        `${baseUrl}/api/billing/paddle/checkout-history?workspaceId=${encodeURIComponent(foreignWorkspaceId)}`,
        { headers: { Authorization: `Bearer ${historyAdminToken}` } },
      );
      expect(mismatchedWorkspace.status).toBe(409);

      const memberResponse = await originalFetch(
        `${baseUrl}/api/billing/paddle/checkout-history`,
        { headers: { Authorization: `Bearer ${memberToken}` } },
      );
      expect(memberResponse.status).toBe(403);

      const childAdminResponse = await originalFetch(
        `${baseUrl}/api/billing/paddle/checkout-history`,
        { headers: { Authorization: `Bearer ${childAdminToken}` } },
      );
      expect(childAdminResponse.status).toBe(403);
    } finally {
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(inArray(vendorWatchAdminAuditLogsTable.targetId, targetIds));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, historyWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [historyWorkspaceId, foreignWorkspaceId]));
    }
  });

  it("rejects a cancellation confirmation when its reservation has been replaced", async () => {
    const originalReservationId = randomUUID();
    const replacementReservationId = randomUUID();
    const replacementTransactionId = `txn_cancel_replacement_before_handling_${randomUUID()}`;
    const beforeCancellationCalls = transactionCancelApiCallCount;
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "team",
      cadence: "yearly",
      priceId: "pri_team_yearly_sandbox",
      idempotencyKey: replacementReservationId,
      paddleTransactionId: replacementTransactionId,
    });

    try {
      const response = await sendPendingCheckoutCancellation(
        baseUrl,
        adminToken,
        originalReservationId,
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("changed after confirmation"),
      });
      expect(transactionCancelApiCallCount).toBe(beforeCancellationCalls);
      const [reservation] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      expect(reservation).toMatchObject({
        idempotencyKey: replacementReservationId,
        paddleTransactionId: replacementTransactionId,
        plan: "team",
        cadence: "yearly",
      });
    } finally {
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    }
  });

  it("keeps a pending checkout reserved unless Paddle confirms cancellation", async () => {
    const pendingTransactionId = `txn_cancel_confirmation_${randomUUID()}`;
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: randomUUID(),
      paddleTransactionId: pendingTransactionId,
    });

    transactionCancelNextResponse = new Response(JSON.stringify({
      data: { id: pendingTransactionId, status: "ready" },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
    const rejectedCancellation = await sendPendingCheckoutCancellation(baseUrl, adminToken);
    expect(rejectedCancellation.status).toBe(502);
    expect(await rejectedCancellation.json()).toMatchObject({
      error: expect.stringContaining("still reserved"),
    });
    expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
      .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
      .toHaveLength(1);

    transactionLookupStatus = "completed";
    const completedCheckout = await sendPendingCheckoutCancellation(baseUrl, adminToken);
    expect(completedCheckout.status).toBe(409);
    expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
      .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
      .toHaveLength(1);

    transactionLookupStatus = "canceled";
    const alreadyCanceled = await sendPendingCheckoutCancellation(baseUrl, adminToken);
    expect(alreadyCanceled.status).toBe(200);
    expect(await alreadyCanceled.json()).toEqual({ cancelled: true });
    expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
      .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
      .toHaveLength(0);
  });

  it("reconciles a canceled checkout when its first local cleanup fails", async () => {
    const pendingTransactionId = `txn_cancel_cleanup_retry_${randomUUID()}`;
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: randomUUID(),
      paddleTransactionId: pendingTransactionId,
    });

    transactionCancelNextResponse = new Response(JSON.stringify({
      data: { id: pendingTransactionId, status: "canceled" },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
    const transactionSpy = vi.spyOn(db, "transaction")
      .mockRejectedValueOnce(new Error("Simulated pending checkout cleanup failure"));
    try {
      const firstAttempt = await sendPendingCheckoutCancellation(baseUrl, adminToken);
      transactionSpy.mockRestore();

      expect(firstAttempt.status).toBe(500);
      const firstAttemptBody = await firstAttempt.json();
      expect(firstAttemptBody).toMatchObject({
        error: expect.stringContaining("Paddle canceled the checkout"),
      });
      expect(firstAttemptBody).toMatchObject({
        error: expect.stringContaining("Try again to reconcile the local reservation"),
      });
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
        .toHaveLength(1);

      transactionLookupStatus = "canceled";
      const retry = await sendPendingCheckoutCancellation(baseUrl, adminToken);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ cancelled: true });
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
        .toHaveLength(0);
      const historyRows = await db.select()
        .from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, workspaceId),
          eq(vendorWatchAdminAuditLogsTable.targetId, pendingTransactionId),
        ));
      expect(historyRows.map(({ metadata }) => metadata.outcome)).toEqual(
        expect.arrayContaining(["canceled", "cleanup_failed", "reconciled"]),
      );
      expect(historyRows.find(({ metadata }) => metadata.outcome === "cleanup_failed")?.metadata)
        .toMatchObject({ terminalState: "canceled", environment: "sandbox" });
    } finally {
      transactionSpy.mockRestore();
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.targetId, pendingTransactionId));
    }
  });

  it.each([
    {
      description: "an expired transaction",
      prepareLookup: () => {
        transactionLookupStatus = "expired";
      },
      expectedProviderState: "Paddle confirmed the checkout expired",
      retryWithMissingTransaction: false,
    },
    {
      description: "an elapsed Paddle expiry timestamp",
      prepareLookup: () => {
        transactionLookupExpiresAt = new Date(Date.now() - 60_000).toISOString();
      },
      expectedProviderState: "Paddle confirmed the checkout expired",
      retryWithMissingTransaction: false,
    },
    {
      description: "a missing transaction",
      prepareLookup: () => {
        transactionLookupNextResponse = new Response(null, { status: 404 });
      },
      expectedProviderState: "Paddle confirmed the checkout no longer exists",
      retryWithMissingTransaction: true,
    },
  ])("explains that retrying reconciles the reservation when $description cleanup fails", async ({
    prepareLookup,
    expectedProviderState,
    retryWithMissingTransaction,
  }) => {
    const pendingTransactionId = `txn_terminal_cleanup_${randomUUID()}`;
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: randomUUID(),
      paddleTransactionId: pendingTransactionId,
    });
    prepareLookup();

    const transactionSpy = vi.spyOn(db, "transaction")
      .mockRejectedValueOnce(new Error("Simulated pending checkout cleanup failure"));
    try {
      const firstAttempt = await sendPendingCheckoutCancellation(baseUrl, adminToken);
      transactionSpy.mockRestore();

      expect(firstAttempt.status).toBe(500);
      const firstAttemptBody = await firstAttempt.json();
      expect(firstAttemptBody).toMatchObject({
        error: expect.stringContaining(expectedProviderState),
      });
      expect(firstAttemptBody).toMatchObject({
        error: expect.stringContaining("The checkout is no longer payable."),
      });
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
        .toHaveLength(1);

      if (retryWithMissingTransaction) {
        transactionLookupNextResponse = new Response(null, { status: 404 });
      }
      const retry = await sendPendingCheckoutCancellation(baseUrl, adminToken);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ cancelled: true });
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
        .toHaveLength(0);
      const historyRows = await db.select()
        .from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, workspaceId),
          eq(vendorWatchAdminAuditLogsTable.targetId, pendingTransactionId),
        ));
      expect(historyRows.map(({ metadata }) => metadata.outcome)).toEqual(
        expect.arrayContaining(["cleanup_failed", "reconciled"]),
      );
      expect(historyRows.find(({ metadata }) => metadata.outcome === "cleanup_failed")?.metadata)
        .toMatchObject({
          terminalState: retryWithMissingTransaction ? "missing_transaction" : "expired",
          environment: "sandbox",
        });
    } finally {
      transactionSpy.mockRestore();
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.targetId, pendingTransactionId));
    }
  });

  it("keeps Paddle lookup failures distinct from confirmed terminal states", async () => {
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: randomUUID(),
      paddleTransactionId: `txn_lookup_failure_${randomUUID()}`,
    });
    transactionLookupNextResponse = new Response(
      JSON.stringify({ error: "Paddle temporarily unavailable" }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    );

    try {
      const response = await sendPendingCheckoutCancellation(baseUrl, adminToken);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "Paddle could not confirm checkout cancellation. The pending checkout is still reserved; try again.",
      });
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
        .toHaveLength(1);
    } finally {
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    }
  });

  it("preserves a replacement reservation when retry cleanup races with its creation", async () => {
    const pendingTransactionId = `txn_cancel_cleanup_race_${randomUUID()}`;
    const replacementTransactionId = `txn_cancel_cleanup_replacement_${randomUUID()}`;
    const originalIdempotencyKey = randomUUID();
    const replacementIdempotencyKey = randomUUID();
    const lookupStarted = deferred();
    const releaseLookup = deferred();

    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: originalIdempotencyKey,
      paddleTransactionId: pendingTransactionId,
      checkoutUrl: "https://sandbox-buy.paddle.com/checkout/original",
    });

    transactionCancelNextResponse = new Response(JSON.stringify({
      data: { id: pendingTransactionId, status: "canceled" },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
    const transactionSpy = vi.spyOn(db, "transaction")
      .mockRejectedValueOnce(new Error("Simulated pending checkout cleanup failure"));
    try {
      const firstAttempt = await sendPendingCheckoutCancellation(baseUrl, adminToken);
      transactionSpy.mockRestore();
      expect(firstAttempt.status).toBe(500);

      transactionLookupStatus = "canceled";
      transactionLookupResponseGate = releaseLookup.promise;
      signalTransactionLookupStarted = () => lookupStarted.resolve();
      const retry = sendPendingCheckoutCancellation(baseUrl, adminToken);

      await lookupStarted.promise;
      await db.update(vendorWatchPendingPaddleCheckoutsTable)
        .set({
          plan: "team",
          cadence: "yearly",
          priceId: "pri_team_yearly_sandbox",
          idempotencyKey: replacementIdempotencyKey,
          paddleTransactionId: replacementTransactionId,
          checkoutUrl: "https://sandbox-buy.paddle.com/checkout/replacement",
          updatedAt: new Date(),
        })
        .where(and(
          eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId),
          eq(vendorWatchPendingPaddleCheckoutsTable.environment, "sandbox"),
          eq(vendorWatchPendingPaddleCheckoutsTable.idempotencyKey, originalIdempotencyKey),
          eq(vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId, pendingTransactionId),
        ));
      const [replacementReservation] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));

      releaseLookup.resolve();
      const retryResponse = await retry;
      expect(retryResponse.status).toBe(200);
      expect(await retryResponse.json()).toEqual({ cancelled: true });
      const [reservationAfterRetry] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      expect(reservationAfterRetry).toEqual(replacementReservation);
    } finally {
      transactionSpy.mockRestore();
      releaseLookup.resolve();
      transactionLookupResponseGate = undefined;
      signalTransactionLookupStarted = undefined;
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    }
  });

  it("preserves a replacement reservation while cancellation waits for Paddle status", async () => {
    const pendingTransactionId = `txn_cancel_replacement_${randomUUID()}`;
    const originalIdempotencyKey = randomUUID();
    const replacementIdempotencyKey = randomUUID();
    const lookupStarted = deferred();
    const releaseLookup = deferred();
    transactionLookupResponseGate = releaseLookup.promise;
    signalTransactionLookupStarted = () => lookupStarted.resolve();
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: originalIdempotencyKey,
      paddleTransactionId: pendingTransactionId,
    });

    const cancellationRequest = sendPendingCheckoutCancellation(baseUrl, adminToken);
    try {
      await lookupStarted.promise;
      await db.update(vendorWatchPendingPaddleCheckoutsTable)
        .set({
          plan: "team",
          cadence: "yearly",
          priceId: "pri_team_yearly_sandbox",
          idempotencyKey: replacementIdempotencyKey,
          updatedAt: new Date(),
        })
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));

      releaseLookup.resolve();
      const response = await cancellationRequest;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ cancelled: true });

      const [reservation] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      expect(reservation).toMatchObject({
        workspaceId,
        environment: "sandbox",
        plan: "team",
        cadence: "yearly",
        priceId: "pri_team_yearly_sandbox",
        idempotencyKey: replacementIdempotencyKey,
        paddleTransactionId: pendingTransactionId,
      });
    } finally {
      releaseLookup.resolve();
      transactionLookupResponseGate = undefined;
      signalTransactionLookupStarted = undefined;
      await cancellationRequest.catch(() => undefined);
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    }
  });

  it("preserves a replacement reservation when Paddle confirms cancellation late", async () => {
    const pendingTransactionId = `txn_confirmed_cancel_replacement_${randomUUID()}`;
    const originalIdempotencyKey = randomUUID();
    const replacementIdempotencyKey = randomUUID();
    const cancellationStarted = deferred();
    const releaseCancellation = deferred();
    transactionCancelResponseGate = releaseCancellation.promise;
    signalTransactionCancelStarted = () => cancellationStarted.resolve();

    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: originalIdempotencyKey,
      paddleTransactionId: pendingTransactionId,
      checkoutUrl: "https://sandbox-buy.paddle.com/checkout/original",
    });

    const cancellationRequest = sendPendingCheckoutCancellation(baseUrl, adminToken);
    try {
      await cancellationStarted.promise;
      await db.update(vendorWatchPendingPaddleCheckoutsTable)
        .set({
          plan: "team",
          cadence: "yearly",
          priceId: "pri_team_yearly_sandbox",
          idempotencyKey: replacementIdempotencyKey,
          checkoutUrl: "https://sandbox-buy.paddle.com/checkout/replacement",
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          updatedAt: new Date(),
        })
        .where(and(
          eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId),
          eq(vendorWatchPendingPaddleCheckoutsTable.environment, "sandbox"),
          eq(vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId, pendingTransactionId),
        ));

      const [replacementReservation] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      expect(replacementReservation).toBeDefined();

      releaseCancellation.resolve();
      const response = await cancellationRequest;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ cancelled: true });
      const [reservationAfterCancellation] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      expect(reservationAfterCancellation).toEqual(replacementReservation);
    } finally {
      releaseCancellation.resolve();
      transactionCancelResponseGate = undefined;
      signalTransactionCancelStarted = undefined;
      await cancellationRequest.catch(() => undefined);
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    }
  });

  it.each([
    {
      description: "a missing transaction",
      prepareLookup: () => {
        transactionLookupNextResponse = new Response(null, { status: 404 });
      },
    },
    {
      description: "a canceled transaction",
      prepareLookup: () => {
        transactionLookupStatus = "canceled";
      },
    },
    {
      description: "an expired transaction",
      prepareLookup: () => {
        transactionLookupStatus = "expired";
      },
    },
    {
      description: "an elapsed expiry timestamp",
      prepareLookup: () => {
        transactionLookupExpiresAt = new Date(Date.now() - 60_000).toISOString();
      },
    },
  ])("preserves a replacement reservation after Paddle reports $description", async ({ prepareLookup }) => {
    const pendingTransactionId = `txn_terminal_replacement_${randomUUID()}`;
    const originalIdempotencyKey = randomUUID();
    const replacementIdempotencyKey = randomUUID();
    const lookupStarted = deferred();
    const releaseLookup = deferred();
    transactionLookupResponseGate = releaseLookup.promise;
    signalTransactionLookupStarted = () => lookupStarted.resolve();
    prepareLookup();
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: originalIdempotencyKey,
      paddleTransactionId: pendingTransactionId,
      checkoutUrl: "https://sandbox-buy.paddle.com/checkout/original",
    });

    const cancellationRequest = sendPendingCheckoutCancellation(baseUrl, adminToken);
    try {
      await lookupStarted.promise;
      await db.update(vendorWatchPendingPaddleCheckoutsTable)
        .set({
          plan: "team",
          cadence: "yearly",
          priceId: "pri_team_yearly_sandbox",
          idempotencyKey: replacementIdempotencyKey,
          checkoutUrl: "https://sandbox-buy.paddle.com/checkout/replacement",
          updatedAt: new Date(),
        })
        .where(and(
          eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId),
          eq(vendorWatchPendingPaddleCheckoutsTable.environment, "sandbox"),
          eq(vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId, pendingTransactionId),
        ));

      const [replacementReservation] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      expect(replacementReservation).toBeDefined();

      releaseLookup.resolve();
      const response = await cancellationRequest;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ cancelled: true });
      const [reservationAfterCleanup] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      expect(reservationAfterCleanup).toEqual(replacementReservation);
    } finally {
      releaseLookup.resolve();
      transactionLookupResponseGate = undefined;
      signalTransactionLookupStarted = undefined;
      await cancellationRequest.catch(() => undefined);
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    }
  });

  it("reuses one pending checkout for two browser tabs and blocks a different plan", async () => {
    const callsBefore = transactionApiCallCount;
    const requestStarted = deferred();
    const releasePaddle = deferred();
    transactionResponseGate = releasePaddle.promise;
    signalTransactionStarted = () => requestStarted.resolve();
    const tabOne = originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
    });
    try {
      await requestStarted.promise;
      const tabTwo = originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
      });
      await waitForCheckoutLockWait();
      releasePaddle.resolve();
      const [firstResponse, secondResponse] = await Promise.all([tabOne, tabTwo]);
      expect([firstResponse.status, secondResponse.status]).toEqual([200, 200]);
      const [firstBody, secondBody] = await Promise.all([
        firstResponse.json(),
        secondResponse.json(),
      ]);
      expect(firstBody).toEqual(secondBody);
      expect(transactionApiCallCount).toBe(callsBefore + 1);

      const differentPlan = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "team", cadence: "yearly" }),
      });
      expect(differentPlan.status).toBe(409);
      expect(transactionApiCallCount).toBe(callsBefore + 1);
      expect(await differentPlan.json()).toEqual({
        error: "A checkout for another plan is still pending. Finish or cancel it before choosing a different plan.",
      });
    } finally {
      releasePaddle.resolve();
      transactionResponseGate = undefined;
      signalTransactionStarted = undefined;
    }
  });

  it("does not let a delayed Paddle status lookup overwrite a replacement checkout", async () => {
    const oldTransactionId = `txn_status_replacement_old_${randomUUID()}`;
    const replacementTransactionId = `txn_status_replacement_new_${randomUUID()}`;
    const replacementIdempotencyKey = randomUUID();
    const replacementCheckoutUrl = "https://sandbox-buy.paddle.com/checkout/status-replacement";
    const lookupStarted = deferred();
    const releaseLookup = deferred();
    transactionCheckoutUrl = "https://sandbox-buy.paddle.com/checkout/stale-status-url";
    transactionLookupResponseGate = releaseLookup.promise;
    signalTransactionLookupStarted = () => lookupStarted.resolve();

    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId: concurrentWorkspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: randomUUID(),
      paddleTransactionId: oldTransactionId,
      checkoutUrl: "https://sandbox-buy.paddle.com/checkout/original",
    });

    const checkoutRequest = originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${concurrentAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
    });
    try {
      await lookupStarted.promise;
      await db.update(vendorWatchPendingPaddleCheckoutsTable)
        .set({
          plan: "team",
          cadence: "yearly",
          priceId: "pri_team_yearly_sandbox",
          idempotencyKey: replacementIdempotencyKey,
          paddleTransactionId: replacementTransactionId,
          checkoutUrl: replacementCheckoutUrl,
          updatedAt: new Date(),
        })
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));

      releaseLookup.resolve();
      const response = await checkoutRequest;
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: "A different checkout is now pending. Refresh and try again.",
      });
      const [reservation] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservation).toMatchObject({
        workspaceId: concurrentWorkspaceId,
        environment: "sandbox",
        plan: "team",
        cadence: "yearly",
        priceId: "pri_team_yearly_sandbox",
        idempotencyKey: replacementIdempotencyKey,
        paddleTransactionId: replacementTransactionId,
        checkoutUrl: replacementCheckoutUrl,
      });
    } finally {
      releaseLookup.resolve();
      transactionLookupResponseGate = undefined;
      signalTransactionLookupStarted = undefined;
      await checkoutRequest.catch(() => undefined);
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
    }
  });

  it("starts a new checkout only after Paddle confirms cancellation or expiration", async () => {
    const callsBefore = transactionApiCallCount;
    const makeCheckoutRequest = (plan = "pro", cadence = "yearly") => originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${concurrentAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan, cadence }),
    });

    expect((await makeCheckoutRequest()).status).toBe(200);
    const firstKey = transactionIdempotencyKeys.at(-1);

    transactionLookupStatus = "canceled";
    expect((await makeCheckoutRequest()).status).toBe(200);
    const secondKey = transactionIdempotencyKeys.at(-1);
    expect(secondKey).not.toBe(firstKey);

    transactionLookupStatus = "ready";
    transactionLookupExpiresAt = new Date(Date.now() - 60_000).toISOString();
    expect((await makeCheckoutRequest("team", "monthly")).status).toBe(200);
    const thirdKey = transactionIdempotencyKeys.at(-1);
    expect(thirdKey).not.toBe(secondKey);
    expect(transactionApiCallCount).toBe(callsBefore + 3);
    expect(transactionRequest).toMatchObject({
      items: [{ price_id: "pri_team_monthly_sandbox", quantity: 1 }],
      custom_data: { vendorWatchWorkspaceId: concurrentWorkspaceId },
    });
  });

  it("releases only the matching workspace reservation from a canceled transaction webhook", async () => {
    const canceledTransactionId = `txn_canceled_${randomUUID()}`;
    const otherTransactionId = `txn_other_${randomUUID()}`;
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values([
      {
        workspaceId,
        environment: "sandbox",
        plan: "pro",
        cadence: "monthly",
        priceId: "pri_pro_monthly_sandbox",
        idempotencyKey: randomUUID(),
        paddleTransactionId: canceledTransactionId,
      },
      {
        workspaceId: concurrentWorkspaceId,
        environment: "sandbox",
        plan: "team",
        cadence: "yearly",
        priceId: "pri_team_yearly_sandbox",
        idempotencyKey: randomUUID(),
        paddleTransactionId: otherTransactionId,
      },
    ]);
    const canceledEvent = event(
      `evt-paddle-checkout-canceled-${randomUUID()}`,
      "transaction.updated",
      0,
      {
        id: canceledTransactionId,
        status: "canceled",
        items: [],
        payments: [],
      },
    );
    testEventIds.push(canceledEvent.event_id);
    const response = await sendWebhook(canceledEvent);
    expect(response.status).toBe(200);
    expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
      .where(inArray(vendorWatchPendingPaddleCheckoutsTable.workspaceId, [workspaceId, concurrentWorkspaceId])))
      .toMatchObject([
        { workspaceId: concurrentWorkspaceId, paddleTransactionId: otherTransactionId },
      ]);
  });

  it("preserves a replacement checkout when an expired transaction webhook is cleaning up", async () => {
    const oldTransactionId = `txn_expired_replacement_${randomUUID()}`;
    const replacementTransactionId = `txn_replacement_${randomUUID()}`;
    const replacementIdempotencyKey = randomUUID();
    const terminalEventId = `evt-paddle-expired-replacement-${randomUUID()}`;
    const gateKey = randomUUID();
    const suffix = randomUUID().replaceAll("-", "");
    const gateTable = `paddle_terminal_cleanup_gate_${suffix}`;
    const functionName = `pause_paddle_terminal_cleanup_${suffix}`;
    const triggerName = `pause_paddle_terminal_cleanup_${suffix}`;
    let gateCreated = false;
    let functionCreated = false;
    let triggerCreated = false;
    let webhookRequest: Promise<Response> | undefined;

    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: randomUUID(),
      paddleTransactionId: oldTransactionId,
    });

    try {
      await db.execute(sql.raw(`
        CREATE TABLE ${gateTable} (
          gate_key text PRIMARY KEY,
          released boolean NOT NULL DEFAULT false
        )
      `));
      gateCreated = true;
      await db.execute(sql.raw(`
        INSERT INTO ${gateTable} (gate_key) VALUES ('${gateKey}')
      `));
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        DECLARE
          gate_released boolean := false;
        BEGIN
          FOR attempt IN 1..1000 LOOP
            SELECT released INTO gate_released
              FROM ${gateTable}
              WHERE gate_key = '${gateKey}';
            IF gate_released THEN
              RETURN NULL;
            END IF;
            PERFORM pg_sleep(0.01);
          END LOOP;
          RAISE EXCEPTION 'timed out waiting to release terminal Paddle cleanup gate';
        END;
        $trigger$
      `));
      functionCreated = true;
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE DELETE ON vendor_watch_pending_paddle_checkouts
        FOR EACH STATEMENT EXECUTE FUNCTION ${functionName}()
      `));
      triggerCreated = true;

      const terminalEvent = event(
        terminalEventId,
        "transaction.updated",
        0,
        { id: oldTransactionId, status: "expired", items: [], payments: [] },
      );
      testEventIds.push(terminalEvent.event_id);
      webhookRequest = sendWebhook(terminalEvent);

      let cleanupPaused = false;
      for (let attempt = 0; attempt < 500; attempt++) {
        const result = await db.execute(sql`
          SELECT count(*)::int AS count
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid <> pg_backend_pid()
            AND wait_event = 'PgSleep'
            AND query ILIKE '%vendor_watch_pending_paddle_checkouts%'
        `);
        cleanupPaused = Number(
          (result.rows[0] as { count?: number | string } | undefined)?.count,
        ) > 0;
        if (cleanupPaused) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(cleanupPaused).toBe(true);

      await db.update(vendorWatchPendingPaddleCheckoutsTable)
        .set({
          plan: "team",
          cadence: "yearly",
          priceId: "pri_team_yearly_sandbox",
          idempotencyKey: replacementIdempotencyKey,
          paddleTransactionId: replacementTransactionId,
          checkoutUrl: "https://sandbox-buy.paddle.com/checkout/replacement",
          updatedAt: new Date(),
        })
        .where(and(
          eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId),
          eq(vendorWatchPendingPaddleCheckoutsTable.environment, "sandbox"),
          eq(vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId, oldTransactionId),
        ));

      await db.execute(sql.raw(`
        UPDATE ${gateTable} SET released = true WHERE gate_key = '${gateKey}'
      `));
      const response = await webhookRequest;
      expect(response?.status).toBe(200);
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId)))
        .toMatchObject([{
          environment: "sandbox",
          plan: "team",
          cadence: "yearly",
          priceId: "pri_team_yearly_sandbox",
          idempotencyKey: replacementIdempotencyKey,
          paddleTransactionId: replacementTransactionId,
          checkoutUrl: "https://sandbox-buy.paddle.com/checkout/replacement",
        }]);
    } finally {
      if (gateCreated) {
        await db.execute(sql.raw(`
          UPDATE ${gateTable} SET released = true WHERE gate_key = '${gateKey}'
        `));
      }
      if (webhookRequest) await webhookRequest.catch(() => undefined);
      if (triggerCreated) {
        await db.execute(sql.raw(
          `DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_pending_paddle_checkouts`,
        ));
      }
      if (functionCreated) await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      if (gateCreated) await db.execute(sql.raw(`DROP TABLE IF EXISTS ${gateTable}`));
      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    }
  });

  it("keeps pending checkout reservations separate between Sandbox and Live billing", async () => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const configuredLiveBilling = process.env.PADDLE_LIVE_BILLING_ENABLED;
    const callsBefore = transactionApiCallCount;
    try {
      transactionCheckoutUrl = "https://vendorseye.com/checkout/test-sandbox-transaction";
      process.env.PADDLE_ENVIRONMENT = "sandbox";
      const sandboxResponse = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
      });
      expect(sandboxResponse.status).toBe(200);
      const sandboxKey = transactionIdempotencyKeys.at(-1);
      expect(transactionEndpoint).toBe("https://sandbox-api.paddle.com/transactions");

      transactionCheckoutUrl = "https://checkout.paddle.com/checkout/test-live-transaction";
      process.env.PADDLE_ENVIRONMENT = "production";
      process.env.PADDLE_LIVE_BILLING_ENABLED = "true";
      const liveResponse = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
      });
      expect(liveResponse.status).toBe(200);
      const liveKey = transactionIdempotencyKeys.at(-1);
      expect(liveKey).not.toBe(sandboxKey);
      expect(transactionEndpoint).toBe("https://api.paddle.com/transactions");

      const reservations = await db.select({
        environment: vendorWatchPendingPaddleCheckoutsTable.environment,
      }).from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
      expect(reservations.map((entry) => entry.environment).sort()).toEqual(["production", "sandbox"]);

      process.env.PADDLE_ENVIRONMENT = "sandbox";
      transactionCheckoutUrl = "https://vendorseye.com/checkout/test-sandbox-transaction";
      const sandboxRetry = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
      });
      expect(sandboxRetry.status).toBe(200);
      expect(await sandboxRetry.json()).toEqual(await sandboxResponse.json());
      expect(transactionApiCallCount).toBe(callsBefore + 2);
    } finally {
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
      if (configuredLiveBilling === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = configuredLiveBilling;
      transactionCheckoutUrl = "https://vendorseye.com/checkout/test-transaction";
    }
  });

  it("prevents duplicate payable transactions across two API processes", async () => {
    const gateStarted = deferred();
    const releasePaddle = deferred();
    let createTransactionCalls = 0;
    const checkoutUrl = "https://sandbox-buy.paddle.com/checkout/cross-worker";
    const gateServer = createServer(async (request, gateResponse) => {
      if (!request.url?.startsWith("/transactions")) {
        gateResponse.writeHead(404).end();
        return;
      }
      if (request.method === "POST") {
        createTransactionCalls += 1;
        gateStarted.resolve();
        await releasePaddle.promise;
        gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: {
            id: "txn_cross_worker_checkout",
            status: "ready",
            checkout: { url: checkoutUrl },
          },
        }));
        return;
      }
      gateResponse.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: {
          id: "txn_cross_worker_checkout",
          status: "ready",
          checkout: { url: checkoutUrl },
        },
      }));
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    let workerRequests: Promise<Response>[] = [];
    try {
      workers.push(await startPaddleApiWorker(gateUrl));
      workers.push(await startPaddleApiWorker(gateUrl));
      workerRequests = workers.map((worker) => fetch(
        `${worker.baseUrl}/api/billing/paddle/checkout`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${concurrentAdminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ plan: "team", cadence: "monthly" }),
        },
      ));
      await gateStarted.promise;
      await waitForCheckoutLockWait();
      releasePaddle.resolve();
      const responses = await Promise.all(workerRequests);
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
        { checkoutUrl },
        { checkoutUrl },
      ]);
      expect(createTransactionCalls).toBe(1);
      const [stored] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(stored).toMatchObject({
        environment: "sandbox",
        plan: "team",
        cadence: "monthly",
        paddleTransactionId: "txn_cross_worker_checkout",
        checkoutUrl,
      });
    } finally {
      releasePaddle.resolve();
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
    }
  }, 20_000);

  it.each([
    {
      environment: "sandbox",
      paddleEnvironment: "sandbox",
      paddleApiHost: "sandbox-api.paddle.com",
      checkoutHost: "sandbox-buy.paddle.com",
      authorization: "Bearer sandbox-test-api-key",
    },
    {
      environment: "production",
      paddleEnvironment: "production",
      paddleApiHost: "api.paddle.com",
      checkoutHost: "checkout.paddle.com",
      authorization: "Bearer production-test-api-key",
    },
  ])("reuses one $environment checkout when Paddle accepts a timed-out request", async ({
    environment,
    paddleEnvironment,
    paddleApiHost,
    checkoutHost,
    authorization,
  }) => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const configuredLiveBilling = process.env.PADDLE_LIVE_BILLING_ENABLED;
    const acceptedTransactionId = `txn_cross_worker_timeout_${randomUUID()}`;
    const checkoutUrl = `https://${checkoutHost}/checkout/cross-worker-timeout`;
    const timedOutCreateReceived = [deferred(), deferred()];
    const timedOutResponseClosed = [deferred(), deferred()];
    const idempotencyKeys: string[] = [];
    const paddleApiHosts: string[] = [];
    const paddleApiAuthorizations: string[] = [];
    const transactionsByIdempotencyKey = new Map<string, string>();
    const payableTransactions = new Set<string>();
    let createRequests = 0;

    const gateServer = createServer(async (request, gateResponse) => {
      if (request.method === "GET" && request.url === `/transactions/${acceptedTransactionId}`) {
        gateResponse.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: {
            id: acceptedTransactionId,
            status: "ready",
            checkout: { url: checkoutUrl },
          },
        }));
        return;
      }
      if (request.method !== "POST" || request.url !== "/transactions") {
        gateResponse.writeHead(404).end();
        return;
      }

      for await (const _chunk of request) {
        // Consume the complete request before treating it as accepted by Paddle.
      }

      const idempotencyKey = request.headers["idempotency-key"];
      if (typeof idempotencyKey !== "string") {
        gateResponse.writeHead(400).end();
        return;
      }
      idempotencyKeys.push(idempotencyKey);
      paddleApiHosts.push(String(request.headers["x-vendor-watch-test-paddle-host"] ?? ""));
      paddleApiAuthorizations.push(String(request.headers.authorization ?? ""));
      createRequests += 1;

      let transactionId = transactionsByIdempotencyKey.get(idempotencyKey);
      if (!transactionId) {
        transactionId = acceptedTransactionId;
        transactionsByIdempotencyKey.set(idempotencyKey, transactionId);
        payableTransactions.add(transactionId);
      }

      if (createRequests <= timedOutCreateReceived.length) {
        const requestIndex = createRequests - 1;
        timedOutCreateReceived[requestIndex].resolve();
        await new Promise<void>((resolve) => gateResponse.once("close", resolve));
        timedOutResponseClosed[requestIndex].resolve();
        return;
      }

      gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: {
          id: transactionId,
          status: "ready",
          checkout: { url: checkoutUrl },
        },
      }));
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    let workerRequests: Promise<Response>[] = [];
    try {
      process.env.PADDLE_ENVIRONMENT = paddleEnvironment;
      process.env.PADDLE_LIVE_BILLING_ENABLED = "true";
      workers.push(await startPaddleApiWorker(gateUrl, false, 100));
      workers.push(await startPaddleApiWorker(gateUrl, false, 100));
      workers.push(await startPaddleApiWorker(gateUrl));

      const checkoutRequest = (workerIndex: number) => fetch(
        `${workers[workerIndex].baseUrl}/api/billing/paddle/checkout`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${concurrentAdminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ plan: "team", cadence: "monthly" }),
        },
      );
      const firstCheckout = checkoutRequest(0);
      workerRequests.push(firstCheckout);
      await timedOutCreateReceived[0].promise;
      expect((await firstCheckout).status).toBe(502);
      await timedOutResponseClosed[0].promise;

      const [reservationAfterTimeout] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservationAfterTimeout).toMatchObject({
        environment,
        plan: "team",
        cadence: "monthly",
        idempotencyKey: expect.any(String),
        paddleTransactionId: null,
        checkoutUrl: null,
      });

      const secondCheckout = checkoutRequest(1);
      workerRequests.push(secondCheckout);
      await timedOutCreateReceived[1].promise;
      expect((await secondCheckout).status).toBe(502);
      await timedOutResponseClosed[1].promise;

      const [reservationAfterSecondTimeout] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservationAfterSecondTimeout).toMatchObject({
        workspaceId: concurrentWorkspaceId,
        environment,
        plan: "team",
        cadence: "monthly",
        idempotencyKey: reservationAfterTimeout.idempotencyKey,
        paddleTransactionId: null,
        checkoutUrl: null,
      });

      const recoveryCheckout = checkoutRequest(2);
      workerRequests.push(recoveryCheckout);
      const recoveryResponse = await recoveryCheckout;
      expect(recoveryResponse.status).toBe(200);
      expect(await recoveryResponse.json()).toEqual({ checkoutUrl });
      expect(createRequests).toBe(3);
      expect(idempotencyKeys).toEqual([
        reservationAfterTimeout.idempotencyKey,
        reservationAfterTimeout.idempotencyKey,
        reservationAfterTimeout.idempotencyKey,
      ]);
      expect(payableTransactions).toEqual(new Set([acceptedTransactionId]));
      expect(transactionsByIdempotencyKey).toEqual(new Map([
        [reservationAfterTimeout.idempotencyKey, acceptedTransactionId],
      ]));
      expect(paddleApiHosts).toEqual(Array(3).fill(paddleApiHost));
      expect(paddleApiAuthorizations).toEqual(Array(3).fill(authorization));

      const reservations = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservations).toHaveLength(1);
      expect(reservations[0]).toMatchObject({
        workspaceId: concurrentWorkspaceId,
        environment,
        plan: "team",
        cadence: "monthly",
        idempotencyKey: reservationAfterTimeout.idempotencyKey,
        paddleTransactionId: acceptedTransactionId,
        checkoutUrl,
      });
    } finally {
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
      if (configuredLiveBilling === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = configuredLiveBilling;
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
    }
  }, 20_000);

  it("recovers an accepted Live checkout after its checkout URL save fails", async () => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const configuredLiveBilling = process.env.PADDLE_LIVE_BILLING_ENABLED;
    const transactionId = `txn_live_write_failure_${randomUUID()}`;
    const checkoutUrl = `https://checkout.paddle.com/checkout/${transactionId}`;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_live_checkout_${suffix}`;
    const triggerName = `fail_live_checkout_update_${suffix}`;
    const idempotencyKeys: string[] = [];
    const transactionsByIdempotencyKey = new Map<string, string>();
    const payableTransactions = new Set<string>();
    let transactionLookupRequests = 0;
    const gateServer = createServer(async (request, gateResponse) => {
      if (request.method === "GET" && request.url === `/transactions/${transactionId}`) {
        transactionLookupRequests += 1;
        gateResponse.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: {
            id: transactionId,
            status: "ready",
            checkout: { url: checkoutUrl },
          },
        }));
        return;
      }
      if (request.method !== "POST" || request.url !== "/transactions") {
        gateResponse.writeHead(404).end();
        return;
      }
      for await (const _chunk of request) {
        // Consume the complete request before treating it as accepted by Paddle.
      }
      const idempotencyKey = request.headers["idempotency-key"];
      if (typeof idempotencyKey !== "string") {
        gateResponse.writeHead(400).end();
        return;
      }
      idempotencyKeys.push(idempotencyKey);
      let acceptedTransactionId = transactionsByIdempotencyKey.get(idempotencyKey);
      if (!acceptedTransactionId) {
        acceptedTransactionId = transactionId;
        transactionsByIdempotencyKey.set(idempotencyKey, acceptedTransactionId);
        payableTransactions.add(acceptedTransactionId);
      }
      gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: {
          id: acceptedTransactionId,
          status: "ready",
          checkout: { url: checkoutUrl },
        },
      }));
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    const workerRequests: Promise<Response>[] = [];
    let triggerCreated = false;
    try {
      process.env.PADDLE_ENVIRONMENT = "production";
      process.env.PADDLE_LIVE_BILLING_ENABLED = "true";
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.workspace_id = '${concurrentWorkspaceId}'
            AND NEW.environment = 'production'
            AND OLD.paddle_transaction_id = '${transactionId}'
            AND OLD.checkout_url IS NULL
            AND NEW.checkout_url IS NOT NULL THEN
            RAISE EXCEPTION 'forced Live checkout URL update failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON vendor_watch_pending_paddle_checkouts
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));
      triggerCreated = true;

      workers.push(await startPaddleApiWorker(gateUrl));
      workers.push(await startPaddleApiWorker(gateUrl));
      const checkoutRequest = (workerIndex: number) => fetch(
        `${workers[workerIndex].baseUrl}/api/billing/paddle/checkout`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${concurrentAdminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ plan: "team", cadence: "monthly" }),
        },
      );

      const firstCheckout = checkoutRequest(0);
      workerRequests.push(firstCheckout);
      const failedResponse = await firstCheckout;
      expect(failedResponse.status).toBe(502);
      expect(await failedResponse.json()).toEqual({
        error: "Paddle could not start checkout. Please try again.",
      });
      expect(idempotencyKeys).toHaveLength(1);
      expect(payableTransactions).toEqual(new Set([transactionId]));

      const [reservationAfterFailure] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservationAfterFailure).toMatchObject({
        workspaceId: concurrentWorkspaceId,
        environment: "production",
        plan: "team",
        cadence: "monthly",
        idempotencyKey: idempotencyKeys[0],
        paddleTransactionId: transactionId,
        checkoutUrl: null,
      });

      await db.execute(sql.raw(
        `DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_pending_paddle_checkouts`,
      ));
      triggerCreated = false;
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));

      const recoveredResponse = await checkoutRequest(1);
      workerRequests.push(Promise.resolve(recoveredResponse));
      expect(recoveredResponse.status).toBe(200);
      expect(await recoveredResponse.json()).toEqual({ checkoutUrl });
      expect(idempotencyKeys).toEqual([
        reservationAfterFailure.idempotencyKey,
      ]);
      expect(transactionLookupRequests).toBe(1);
      expect(transactionsByIdempotencyKey).toEqual(new Map([
        [reservationAfterFailure.idempotencyKey, transactionId],
      ]));
      expect(payableTransactions).toEqual(new Set([transactionId]));

      const reservations = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservations).toHaveLength(1);
      expect(reservations[0]).toMatchObject({
        workspaceId: concurrentWorkspaceId,
        environment: "production",
        plan: "team",
        cadence: "monthly",
        priceId: "pri_team_monthly_production",
        idempotencyKey: reservationAfterFailure.idempotencyKey,
        paddleTransactionId: transactionId,
        checkoutUrl,
      });
    } finally {
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
      if (configuredLiveBilling === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = configuredLiveBilling;
      if (triggerCreated) {
        await db.execute(sql.raw(
          `DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_pending_paddle_checkouts`,
        ));
        await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      }
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
    }
  }, 20_000);

  it.each([
    {
      environment: "sandbox",
      paddleEnvironment: "sandbox",
      paddleDomain: "sandbox-buy.paddle.com",
      checkoutPath: "cross-worker-unaccepted-sandbox",
      priceId: "pri_team_monthly_sandbox",
    },
    {
      environment: "production",
      paddleEnvironment: "production",
      paddleDomain: "checkout.paddle.com",
      checkoutPath: "cross-worker-unaccepted-live",
      priceId: "pri_team_monthly_production",
    },
  ])("reuses one $environment reservation across repeated timed-out checkout attempts on different workers", async ({
    environment,
    paddleEnvironment,
    paddleDomain,
    checkoutPath,
    priceId,
  }) => {
    const configuredEnvironment = process.env.PADDLE_ENVIRONMENT;
    const configuredLiveBilling = process.env.PADDLE_LIVE_BILLING_ENABLED;
    const transactionId = `txn_cross_worker_unaccepted_${randomUUID()}`;
    const checkoutUrl = `https://${paddleDomain}/checkout/${checkoutPath}`;
    const firstCreateReceived = deferred();
    const firstResponseClosed = deferred();
    const secondCreateReceived = deferred();
    const secondResponseClosed = deferred();
    const idempotencyKeys: string[] = [];
    const paddleApiHosts: string[] = [];
    const paddleApiAuthorizations: string[] = [];
    const payableTransactions = new Set<string>();
    let createRequests = 0;
    let acceptedTransactions = 0;

    const gateServer = createServer(async (request, gateResponse) => {
      if (request.method !== "POST" || request.url !== "/transactions") {
        gateResponse.writeHead(404).end();
        return;
      }

      const responseClosed = new Promise<void>((resolve) => {
        gateResponse.once("close", resolve);
      });
      for await (const _chunk of request) {
        // Consume the complete request before deciding whether Paddle accepts it.
      }

      const idempotencyKey = request.headers["idempotency-key"];
      if (typeof idempotencyKey !== "string") {
        gateResponse.writeHead(400).end();
        return;
      }
      idempotencyKeys.push(idempotencyKey);
      paddleApiHosts.push(String(request.headers["x-vendor-watch-test-paddle-host"] ?? ""));
      paddleApiAuthorizations.push(String(request.headers.authorization ?? ""));
      createRequests += 1;

      if (createRequests === 1) {
        firstCreateReceived.resolve();
        await responseClosed;
        firstResponseClosed.resolve();
        return;
      }

      if (createRequests === 2) {
        secondCreateReceived.resolve();
        await responseClosed;
        secondResponseClosed.resolve();
        return;
      }

      acceptedTransactions += 1;
      payableTransactions.add(transactionId);
      gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: {
          id: transactionId,
          status: "ready",
          checkout: { url: checkoutUrl },
        },
      }));
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    let workerRequests: Promise<Response>[] = [];
    try {
      process.env.PADDLE_ENVIRONMENT = paddleEnvironment;
      process.env.PADDLE_LIVE_BILLING_ENABLED = "true";
      workers.push(await startPaddleApiWorker(gateUrl, false, 100));
      workers.push(await startPaddleApiWorker(gateUrl, false, 100));
      workers.push(await startPaddleApiWorker(gateUrl));

      const firstCheckout = fetch(
        `${workers[0].baseUrl}/api/billing/paddle/checkout`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${concurrentAdminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ plan: "team", cadence: "monthly" }),
        },
      );
      workerRequests.push(firstCheckout);
      await firstCreateReceived.promise;
      const timedOutResponse = await firstCheckout;
      expect(timedOutResponse.status).toBe(502);
      await firstResponseClosed.promise;
      expect(acceptedTransactions).toBe(0);
      expect(payableTransactions.size).toBe(0);

      const [reservationAfterTimeout] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservationAfterTimeout).toMatchObject({
        environment,
        plan: "team",
        cadence: "monthly",
        priceId,
        idempotencyKey: expect.any(String),
        paddleTransactionId: null,
        checkoutUrl: null,
      });

      const secondCheckout = fetch(
        `${workers[1].baseUrl}/api/billing/paddle/checkout`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${concurrentAdminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ plan: "team", cadence: "monthly" }),
        },
      );
      workerRequests.push(secondCheckout);
      await secondCreateReceived.promise;
      const secondTimedOutResponse = await secondCheckout;
      expect(secondTimedOutResponse.status).toBe(502);
      await secondResponseClosed.promise;
      expect(acceptedTransactions).toBe(0);
      expect(payableTransactions.size).toBe(0);
      expect(createRequests).toBe(2);

      const reservationsAfterSecondTimeout = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservationsAfterSecondTimeout).toHaveLength(1);
      expect(reservationsAfterSecondTimeout[0]).toMatchObject({
        workspaceId: concurrentWorkspaceId,
        environment,
        plan: "team",
        cadence: "monthly",
        priceId,
        idempotencyKey: reservationAfterTimeout.idempotencyKey,
        paddleTransactionId: null,
        checkoutUrl: null,
      });

      const successfulRetry = fetch(
        `${workers[2].baseUrl}/api/billing/paddle/checkout`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${concurrentAdminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ plan: "team", cadence: "monthly" }),
        },
      );
      workerRequests.push(successfulRetry);
      const retryResponse = await successfulRetry;
      expect(retryResponse.status).toBe(200);
      expect(await retryResponse.json()).toEqual({ checkoutUrl });
      expect(createRequests).toBe(3);
      expect(acceptedTransactions).toBe(1);
      expect(idempotencyKeys).toEqual([
        reservationAfterTimeout.idempotencyKey,
        reservationAfterTimeout.idempotencyKey,
        reservationAfterTimeout.idempotencyKey,
      ]);
      expect(paddleApiHosts).toEqual(Array(3).fill(
        environment === "production" ? "api.paddle.com" : "sandbox-api.paddle.com",
      ));
      expect(paddleApiAuthorizations).toEqual(Array(3).fill(
        environment === "production"
          ? "Bearer production-test-api-key"
          : "Bearer sandbox-test-api-key",
      ));
      expect(payableTransactions).toEqual(new Set([transactionId]));

      const [stored] = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(stored).toMatchObject({
        environment,
        plan: "team",
        cadence: "monthly",
        priceId,
        idempotencyKey: reservationAfterTimeout.idempotencyKey,
        paddleTransactionId: transactionId,
        checkoutUrl,
      });
    } finally {
      if (configuredEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = configuredEnvironment;
      if (configuredLiveBilling === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = configuredLiveBilling;
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
    }
  }, 20_000);

  it("waits for cross-process cancellation before starting a new checkout", async () => {
    const pendingTransactionId = `txn_cross_worker_cancel_${randomUUID()}`;
    const replacementTransactionId = `txn_cross_worker_replacement_${randomUUID()}`;
    const cancellationStarted = deferred();
    const releaseCancellation = deferred();
    let replacementCreateCalls = 0;
    const checkoutUrl = "https://sandbox-buy.paddle.com/checkout/cross-worker-replacement";
    const payableTransactions = new Set([pendingTransactionId]);

    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId: concurrentWorkspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey: randomUUID(),
      paddleTransactionId: pendingTransactionId,
    });

    const gateServer = createServer(async (request, gateResponse) => {
      const path = request.url ?? "";
      if (request.method === "PATCH" && path === `/transactions/${pendingTransactionId}`) {
        cancellationStarted.resolve();
        await releaseCancellation.promise;
        payableTransactions.delete(pendingTransactionId);
        gateResponse.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: { id: pendingTransactionId, status: "canceled" },
        }));
        return;
      }
      if (request.method === "GET" && path === `/transactions/${pendingTransactionId}`) {
        gateResponse.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: {
            id: pendingTransactionId,
            status: "ready",
            checkout: { url: "https://sandbox-buy.paddle.com/checkout/cross-worker-original" },
          },
        }));
        return;
      }
      if (request.method === "POST" && path === "/transactions") {
        replacementCreateCalls += 1;
        payableTransactions.add(replacementTransactionId);
        gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: {
            id: replacementTransactionId,
            status: "ready",
            checkout: { url: checkoutUrl },
          },
        }));
        return;
      }
      gateResponse.writeHead(404).end();
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    let workerRequests: Promise<Response>[] = [];
    try {
      workers.push(await startPaddleApiWorker(gateUrl));
      workers.push(await startPaddleApiWorker(gateUrl));

      const cancellationRequest = sendPendingCheckoutCancellation(
        workers[0].baseUrl,
        concurrentAdminToken,
      );
      workerRequests.push(cancellationRequest);
      await cancellationStarted.promise;

      const checkoutRequest = fetch(
        `${workers[1].baseUrl}/api/billing/paddle/checkout`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${concurrentAdminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ plan: "team", cadence: "monthly" }),
        },
      );
      workerRequests.push(checkoutRequest);
      await waitForCheckoutLockWait();
      expect(replacementCreateCalls).toBe(0);
      expect(payableTransactions).toEqual(new Set([pendingTransactionId]));

      releaseCancellation.resolve();
      const [cancellationResponse, checkoutResponse] = await Promise.all(workerRequests);
      expect(cancellationResponse.status).toBe(200);
      expect(await cancellationResponse.json()).toEqual({ cancelled: true });
      expect(checkoutResponse.status).toBe(200);
      expect(await checkoutResponse.json()).toEqual({ checkoutUrl });
      expect(replacementCreateCalls).toBe(1);
      expect(payableTransactions).toEqual(new Set([replacementTransactionId]));

      const reservations = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservations).toHaveLength(1);
      expect(reservations[0]).toMatchObject({
        environment: "sandbox",
        plan: "team",
        cadence: "monthly",
        paddleTransactionId: replacementTransactionId,
        checkoutUrl,
      });
    } finally {
      releaseCancellation.resolve();
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
    }
  }, 20_000);

  it.each([
    {
      outcome: "rejects cancellation",
      statusCode: 500,
      responseData: { error: { detail: "Paddle temporarily unavailable" } },
    },
    {
      outcome: "returns an unconfirmed cancellation",
      statusCode: 200,
      responseData: { data: { status: "ready" } },
    },
    {
      outcome: "times out during cancellation",
      statusCode: 502,
      responseData: null,
      requestTimeoutMs: 5_000,
    },
  ])("keeps the original reservation when another worker waits and Paddle $outcome", async ({
    statusCode,
    responseData,
    requestTimeoutMs,
  }) => {
    const pendingTransactionId = `txn_cross_worker_failed_cancel_${randomUUID()}`;
    const originalCheckoutUrl = "https://sandbox-buy.paddle.com/checkout/cross-worker-original";
    const cancellationStarted = deferred();
    const releaseCancellation = deferred();
    const paddleRequestAborted = deferred();
    let replacementCreateCalls = 0;
    const payableTransactions = new Set([pendingTransactionId]);
    const idempotencyKey = randomUUID();

    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId: concurrentWorkspaceId,
      environment: "sandbox",
      plan: "pro",
      cadence: "monthly",
      priceId: "pri_pro_monthly_sandbox",
      idempotencyKey,
      paddleTransactionId: pendingTransactionId,
      checkoutUrl: originalCheckoutUrl,
    });

    const gateServer = createServer(async (request, gateResponse) => {
      const path = request.url ?? "";
      if (request.method === "PATCH" && path === `/transactions/${pendingTransactionId}`) {
        cancellationStarted.resolve();
        if (requestTimeoutMs) {
          request.once("aborted", () => paddleRequestAborted.resolve());
          await paddleRequestAborted.promise;
          return;
        }
        await releaseCancellation.promise;
        gateResponse.writeHead(statusCode, { "Content-Type": "application/json" })
          .end(JSON.stringify(responseData));
        return;
      }
      if (request.method === "GET" && path === `/transactions/${pendingTransactionId}`) {
        gateResponse.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: {
            id: pendingTransactionId,
            status: "ready",
            checkout: { url: originalCheckoutUrl },
          },
        }));
        return;
      }
      if (request.method === "POST" && path === "/transactions") {
        replacementCreateCalls += 1;
        gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: {
            id: `txn_cross_worker_unexpected_replacement_${randomUUID()}`,
            status: "ready",
            checkout: { url: "https://sandbox-buy.paddle.com/checkout/unexpected-replacement" },
          },
        }));
        return;
      }
      gateResponse.writeHead(404).end();
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    let workerRequests: Promise<Response>[] = [];
    try {
      workers.push(await startPaddleApiWorker(gateUrl, false, requestTimeoutMs));
      workers.push(await startPaddleApiWorker(gateUrl));

      const cancellationRequest = sendPendingCheckoutCancellation(
        workers[0].baseUrl,
        concurrentAdminToken,
      );
      workerRequests.push(cancellationRequest);
      await cancellationStarted.promise;

      const checkoutRequest = fetch(
        `${workers[1].baseUrl}/api/billing/paddle/checkout`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${concurrentAdminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
        },
      );
      workerRequests.push(checkoutRequest);
      await waitForCheckoutLockWait();
      expect(replacementCreateCalls).toBe(0);
      expect(payableTransactions).toEqual(new Set([pendingTransactionId]));

      if (!requestTimeoutMs) releaseCancellation.resolve();
      const [cancellationResponse, checkoutResponse] = await Promise.all(workerRequests);
      if (requestTimeoutMs) await paddleRequestAborted.promise;
      expect(cancellationResponse.status).toBe(502);
      expect(await cancellationResponse.json()).toMatchObject({
        error: expect.stringContaining("still reserved"),
      });
      expect(checkoutResponse.status).toBe(200);
      expect(await checkoutResponse.json()).toEqual({ checkoutUrl: originalCheckoutUrl });
      expect(replacementCreateCalls).toBe(0);
      expect(payableTransactions).toEqual(new Set([pendingTransactionId]));

      const reservations = await db.select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, concurrentWorkspaceId));
      expect(reservations).toHaveLength(1);
      expect(reservations[0]).toMatchObject({
        environment: "sandbox",
        plan: "pro",
        cadence: "monthly",
        idempotencyKey,
        paddleTransactionId: pendingTransactionId,
        checkoutUrl: originalCheckoutUrl,
      });
    } finally {
      releaseCancellation.resolve();
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
    }
  }, 30_000);

  it("does not cache a failed Paddle checkout response", async () => {
    const callCountBefore = transactionApiCallCount;
    transactionNextResponse = new Response(JSON.stringify({ error: "Paddle unavailable" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });

    const response = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
    });

    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "Paddle could not start checkout. Please try again.",
    });
    const firstIdempotencyKey = transactionIdempotencyKeys.at(-1);
    const retryResponse = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
    });
    expect(retryResponse.status).toBe(200);
    expect(transactionApiCallCount).toBe(callCountBefore + 2);
    expect(transactionIdempotencyKeys.at(-1)).toBe(firstIdempotencyKey);
  });

  it("creates temporary portal sessions and recovers when a Paddle failure cannot be shared", async () => {
    const memberSummary = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memberSummary.status).toBe(403);
    expect(memberSummary.headers.get("cache-control")).toBe("no-store");

    const starterSummary = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(starterSummary.status).toBe(200);
    expect(starterSummary.headers.get("cache-control")).toBe("no-store");
    expect(await starterSummary.json()).toEqual({
      workspaceId,
      billingWorkspaceName: "Paddle test workspace",
      inherited: false,
      plan: "starter",
      status: null,
      cancelAtPeriodEnd: false,
      currentPeriodEndsAt: null,
      canceledAt: null,
      canManageSubscription: false,
      pendingCheckout: null,
    });

    const pendingReservationId = randomUUID();
    await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
      workspaceId,
      environment: "sandbox",
      plan: "team",
      cadence: "yearly",
      priceId: "pri_team_yearly_sandbox",
      idempotencyKey: pendingReservationId,
      paddleTransactionId: `txn_pending_summary_${randomUUID()}`,
    });
    const pendingSummary = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(await pendingSummary.json()).toMatchObject({
      workspaceId,
      pendingCheckout: {
        reservationId: pendingReservationId,
        plan: "team",
        cadence: "yearly",
        environment: "sandbox",
      },
    });
    await db.delete(vendorWatchPendingPaddleCheckoutsTable)
      .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));

    const memberResponse = await originalFetch(`${baseUrl}/api/billing/paddle/portal-session`, {
      method: "POST",
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memberResponse.status).toBe(403);
    expect(memberResponse.headers.get("cache-control")).toBe("no-store");

    const childAdminResponse = await originalFetch(`${baseUrl}/api/billing/paddle/portal-session`, {
      method: "POST",
      headers: { Authorization: `Bearer ${childAdminToken}` },
    });
    expect(childAdminResponse.status).toBe(403);

    const noSubscriptionResponse = await originalFetch(`${baseUrl}/api/billing/paddle/portal-session`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(noSubscriptionResponse.status).toBe(409);

    const currentPeriodEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000);
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleCustomerId: "ctm-paddle-test",
      paddleSubscriptionId: "sub-paddle-test",
      paddlePriceId: "pri_pro_monthly_sandbox",
      currentPeriodEndsAt,
      cancelAtPeriodEnd: true,
    });

    const billingSummary = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(billingSummary.status).toBe(200);
    expect(await billingSummary.json()).toEqual({
      workspaceId,
      billingWorkspaceName: "Paddle test workspace",
      inherited: false,
      plan: "pro",
      status: "active",
      cancelAtPeriodEnd: true,
      currentPeriodEndsAt: currentPeriodEndsAt.toISOString(),
      canceledAt: null,
      canManageSubscription: true,
      pendingCheckout: null,
    });

    const inheritedSummary = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
      headers: { Authorization: `Bearer ${childAdminToken}` },
    });
    expect(inheritedSummary.status).toBe(200);
    expect(await inheritedSummary.json()).toEqual({
      workspaceId: teamChildWorkspaceId,
      billingWorkspaceName: "Paddle test workspace",
      inherited: true,
      plan: "pro",
      status: "active",
      cancelAtPeriodEnd: true,
      currentPeriodEndsAt: currentPeriodEndsAt.toISOString(),
      canceledAt: null,
      canManageSubscription: false,
      pendingCheckout: null,
    });

    const response = await originalFetch(`${baseUrl}/api/billing/paddle/portal-session`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ portalUrl: portalSessionUrl });
    expect(portalSessionEndpoint).toBe(
      "https://sandbox-api.paddle.com/customers/ctm-paddle-test/portal-sessions",
    );
    expect(portalSessionRequest).toEqual({ subscription_ids: ["sub-paddle-test"] });

    const beforeConcurrentRequests = portalSessionApiCallCount;
    let releasePortalSessionResponse: (() => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const portalSessionStarted = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    portalSessionResponseGate = new Promise<void>((resolve) => {
      releasePortalSessionResponse = resolve;
    });
    signalPortalSessionStarted = signalStarted;
    portalSessionUrl = "https://sandbox-customer-portal.paddle.com/concurrent-session?token=temporary";
    const requestOptions = {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    };
    try {
      const firstConcurrentRequest = originalFetch(
        `${baseUrl}/api/billing/paddle/portal-session`,
        requestOptions,
      );
      await portalSessionStarted;
      const secondConcurrentRequest = originalFetch(
        `${baseUrl}/api/billing/paddle/portal-session`,
        requestOptions,
      );
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(portalSessionApiCallCount).toBe(beforeConcurrentRequests + 1);
      releasePortalSessionResponse?.();
      const concurrentResponses = await Promise.all([
        firstConcurrentRequest,
        secondConcurrentRequest,
      ]);
      expect(concurrentResponses.map((result) => result.status)).toEqual([200, 200]);
      expect(await Promise.all(concurrentResponses.map((result) => result.json()))).toEqual([
        { portalUrl: portalSessionUrl },
        { portalUrl: portalSessionUrl },
      ]);
      expect(portalSessionApiCallCount).toBe(beforeConcurrentRequests + 1);
      expect(concurrentResponses.map((result) => result.headers.get("cache-control"))).toEqual([
        "no-store",
        "no-store",
      ]);
    } finally {
      releasePortalSessionResponse?.();
      portalSessionResponseGate = undefined;
      signalPortalSessionStarted = undefined;
    }

    portalSessionUrl = "https://sandbox-customer-portal.paddle.com/fresh-session?token=temporary";
    const freshSessionResponse = await originalFetch(
      `${baseUrl}/api/billing/paddle/portal-session`,
      requestOptions,
    );
    expect(freshSessionResponse.status).toBe(200);
    expect(await freshSessionResponse.json()).toEqual({ portalUrl: portalSessionUrl });
    expect(portalSessionApiCallCount).toBe(beforeConcurrentRequests + 2);

    const gateStarted = deferred();
    const releaseGate = deferred();
    let crossWorkerPortalCallCount = 0;
    let crossWorkerRequest: Record<string, unknown> | null = null;
    const gateServer = createServer(async (request, gateResponse) => {
      if (request.method !== "POST" || !request.url?.endsWith("/portal-sessions")) {
        gateResponse.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of request) body += String(chunk);
      crossWorkerRequest = JSON.parse(body) as Record<string, unknown>;
      const callNumber = ++crossWorkerPortalCallCount;
      gateStarted.resolve();
      await releaseGate.promise;
      if (callNumber === 1) {
        gateResponse.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({
          error: {
            type: "request_error",
            code: "customer_portal_unavailable",
            detail: "Paddle test endpoint rejected the portal session.",
          },
        }));
        return;
      }
      const url = `https://sandbox-customer-portal.paddle.com/cross-worker-${callNumber}?token=temporary`;
      gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: {
          urls: {
            subscriptions: [{
              id: "sub-paddle-test",
              view_subscription: url,
            }],
          },
        },
      }));
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    let workerRequests: Promise<Response>[] = [];
    try {
      workers.push(await startPaddleApiWorker(gateUrl, true));
      workers.push(await startPaddleApiWorker(gateUrl, true));
      workerRequests = workers.map((worker) => fetch(
        `${worker.baseUrl}/api/billing/paddle/portal-session`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, Origin: origin },
        },
      ));

      await gateStarted.promise;
      await waitForPortalSessionLockWait();
      expect(crossWorkerPortalCallCount).toBe(1);
      expect(crossWorkerRequest).toEqual({ subscription_ids: ["sub-paddle-test"] });
      releaseGate.resolve();

      const workerResponses = await Promise.all(workerRequests);
      const workerResults = await Promise.all(workerResponses.map(async (result) => ({
        status: result.status,
        body: await result.json(),
      })));
      expect(workerResults).toContainEqual({
        status: 502,
        body: { error: "Paddle could not open billing management. Please try again." },
      });
      expect(workerResults).toContainEqual({
        status: 200,
        body: { portalUrl: "https://sandbox-customer-portal.paddle.com/cross-worker-2?token=temporary" },
      });
      expect(crossWorkerPortalCallCount).toBe(2);
    } finally {
      releaseGate.resolve();
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
    }

    portalSessionUrl = "https://attacker.example/test-session";
    const invalidLinkResponse = await originalFetch(`${baseUrl}/api/billing/paddle/portal-session`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(invalidLinkResponse.status).toBe(502);
    expect(await invalidLinkResponse.json()).toEqual({
      error: "Paddle returned an unexpected billing link.",
    });
    portalSessionUrl = "https://sandbox-customer-portal.paddle.com/test-session?token=temporary";
    const canceledAt = new Date("2026-11-30T11:30:00.000Z");
    await db.update(vendorWatchSubscriptionsTable)
      .set({ status: "canceled", cancelAtPeriodEnd: false, canceledAt })
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
    const canceledSummary = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(canceledSummary.status).toBe(200);
    expect(await canceledSummary.json()).toMatchObject({
      workspaceId,
      status: "canceled",
      cancelAtPeriodEnd: false,
      canceledAt: canceledAt.toISOString(),
      canManageSubscription: false,
    });
    await db.delete(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
  }, 15_000);

  it("shares a successful Paddle portal session across API workers", async () => {
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleCustomerId: "ctm-paddle-test",
      paddleSubscriptionId: "sub-paddle-test",
      paddlePriceId: "pri_pro_monthly_sandbox",
      currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      cancelAtPeriodEnd: false,
    });

    const gateStarted = deferred();
    const releaseGate = deferred();
    const portalUrl = "https://sandbox-customer-portal.paddle.com/cross-worker-success?token=temporary";
    let paddleRequestCount = 0;
    let paddleRequestBody: Record<string, unknown> | null = null;
    const gateServer = createServer(async (request, gateResponse) => {
      if (request.method !== "POST" || !request.url?.endsWith("/portal-sessions")) {
        gateResponse.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of request) body += String(chunk);
      paddleRequestBody = JSON.parse(body) as Record<string, unknown>;
      paddleRequestCount += 1;
      gateStarted.resolve();
      await releaseGate.promise;
      gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: {
          urls: {
            subscriptions: [{
              id: "sub-paddle-test",
              view_subscription: portalUrl,
            }],
          },
        },
      }));
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    let workerRequests: Promise<Response>[] = [];
    try {
      workers.push(await startPaddleApiWorker(gateUrl));
      workers.push(await startPaddleApiWorker(gateUrl));
      workerRequests = workers.map((worker) => fetch(
        `${worker.baseUrl}/api/billing/paddle/portal-session`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, Origin: origin },
        },
      ));

      await gateStarted.promise;
      await waitForPortalSessionLockWait();
      expect(paddleRequestCount).toBe(1);
      expect(paddleRequestBody).toEqual({ subscription_ids: ["sub-paddle-test"] });
      releaseGate.resolve();

      const workerResponses = await Promise.all(workerRequests);
      expect(workerResponses.map((response) => response.status)).toEqual([200, 200]);
      expect(await Promise.all(workerResponses.map((response) => response.json()))).toEqual([
        { portalUrl },
        { portalUrl },
      ]);
      expect(workerResponses.map((response) => response.headers.get("cache-control"))).toEqual([
        "no-store",
        "no-store",
      ]);
      expect(paddleRequestCount).toBe(1);
    } finally {
      releaseGate.resolve();
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
    }
  }, 15_000);

  it("creates a fresh portal session when an earlier request for the subscription fails", async () => {
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleCustomerId: "ctm-paddle-test",
      paddleSubscriptionId: "sub-paddle-test",
      paddlePriceId: "pri_pro_monthly_sandbox",
      currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      cancelAtPeriodEnd: false,
    });

    const requestOptions = {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    };
    const beforeRequests = portalSessionApiCallCount;
    const paddleFailureDetail = "Temporary Paddle portal failure detail.";
    portalSessionNextResponse = new Response(JSON.stringify({
      error: { detail: paddleFailureDetail },
    }), { status: 503, headers: { "Content-Type": "application/json" } });

    try {
      const failedResponse = await originalFetch(
        `${baseUrl}/api/billing/paddle/portal-session`,
        requestOptions,
      );
      const failedBody = await failedResponse.json();
      expect(failedResponse.status).toBe(502);
      expect(failedResponse.headers.get("cache-control")).toBe("no-store");
      expect(failedBody).toEqual({
        error: "Paddle could not open billing management. Please try again.",
      });
      expect(JSON.stringify(failedBody)).not.toContain(paddleFailureDetail);

      portalSessionUrl = "https://sandbox-customer-portal.paddle.com/retried-session?token=fresh";
      const retriedResponse = await originalFetch(
        `${baseUrl}/api/billing/paddle/portal-session`,
        requestOptions,
      );
      const retriedBody = await retriedResponse.json();
      expect(retriedResponse.status).toBe(200);
      expect(retriedResponse.headers.get("cache-control")).toBe("no-store");
      expect(retriedBody).toEqual({ portalUrl: portalSessionUrl });
      expect(JSON.stringify(retriedBody)).not.toContain(paddleFailureDetail);
      expect(portalSessionApiCallCount).toBe(beforeRequests + 2);
      expect(portalSessionRequest).toEqual({ subscription_ids: ["sub-paddle-test"] });
    } finally {
      portalSessionNextResponse = undefined;
      portalSessionUrl = "https://sandbox-customer-portal.paddle.com/test-session?token=temporary";
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
    }
  });

  it("keeps concurrent portal sessions for different subscriptions under the same customer separate across API workers", async () => {
    await db.insert(vendorWatchSubscriptionsTable).values([
      {
        workspaceId,
        plan: "pro",
        status: "active",
        paddleCustomerId: "ctm-paddle-test",
        paddleSubscriptionId: "sub-paddle-test",
        paddlePriceId: "pri_pro_monthly_sandbox",
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
        cancelAtPeriodEnd: false,
      },
      {
        workspaceId: concurrentWorkspaceId,
        plan: "pro",
        status: "active",
        paddleCustomerId: "ctm-paddle-test",
        paddleSubscriptionId: "sub-paddle-concurrent-test",
        paddlePriceId: "pri_pro_monthly_sandbox",
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
        cancelAtPeriodEnd: false,
      },
    ]);

    const bothRequestsStarted = deferred();
    const releaseRequests = deferred();
    const requests: Record<string, unknown>[] = [];
    const requestPaths: string[] = [];
    const portalUrls = new Map([
      ["sub-paddle-test", "https://sandbox-customer-portal.paddle.com/subscription-one?token=temporary"],
      ["sub-paddle-concurrent-test", "https://sandbox-customer-portal.paddle.com/subscription-two?token=temporary"],
    ]);
    const gateServer = createServer(async (request, gateResponse) => {
      if (request.method !== "POST" || !request.url?.endsWith("/portal-sessions")) {
        gateResponse.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const requestBody = JSON.parse(body) as Record<string, unknown>;
      requests.push(requestBody);
      requestPaths.push(request.url ?? "");
      if (requests.length === 2) bothRequestsStarted.resolve();
      await releaseRequests.promise;
      const [subscriptionId] = requestBody.subscription_ids as string[];
      const portalUrl = portalUrls.get(subscriptionId);
      gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: {
          urls: {
            subscriptions: [{
              id: subscriptionId,
              view_subscription: portalUrl,
            }],
          },
        },
      }));
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    let workerRequests: Promise<Response>[] = [];
    try {
      workers.push(await startPaddleApiWorker(gateUrl));
      workers.push(await startPaddleApiWorker(gateUrl));
      workerRequests = workers.map((worker, index) => fetch(
        `${worker.baseUrl}/api/billing/paddle/portal-session`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${index === 0 ? adminToken : concurrentAdminToken}`,
            Origin: origin,
          },
        },
      ));

      await Promise.race([
        bothRequestsStarted.promise,
        new Promise<never>((_, reject) => setTimeout(
          () => reject(new Error("Timed out waiting for Paddle to receive both subscription requests")),
          10_000,
        )),
      ]);
      expect(requests).toHaveLength(2);
      expect(requests).toContainEqual({ subscription_ids: ["sub-paddle-test"] });
      expect(requests).toContainEqual({ subscription_ids: ["sub-paddle-concurrent-test"] });
      expect(requestPaths).toEqual([
        "/customers/ctm-paddle-test/portal-sessions",
        "/customers/ctm-paddle-test/portal-sessions",
      ]);
      releaseRequests.resolve();

      const workerResponses = await Promise.all(workerRequests);
      expect(workerResponses.map((response) => response.status)).toEqual([200, 200]);
      expect(await Promise.all(workerResponses.map((response) => response.json()))).toEqual([
        { portalUrl: portalUrls.get("sub-paddle-test") },
        { portalUrl: portalUrls.get("sub-paddle-concurrent-test") },
      ]);
      expect(requests).toHaveLength(2);
    } finally {
      releaseRequests.resolve();
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
      await db.delete(vendorWatchSubscriptionsTable)
        .where(inArray(vendorWatchSubscriptionsTable.workspaceId, [workspaceId, concurrentWorkspaceId]));
    }
  }, 15_000);

  it("keeps a Paddle failure for one subscription isolated from another concurrent portal session", async () => {
    await db.insert(vendorWatchSubscriptionsTable).values([
      {
        workspaceId,
        plan: "pro",
        status: "active",
        paddleCustomerId: "ctm-paddle-test",
        paddleSubscriptionId: "sub-paddle-test",
        paddlePriceId: "pri_pro_monthly_sandbox",
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
        cancelAtPeriodEnd: false,
      },
      {
        workspaceId: concurrentWorkspaceId,
        plan: "pro",
        status: "active",
        paddleCustomerId: "ctm-paddle-test",
        paddleSubscriptionId: "sub-paddle-concurrent-test",
        paddlePriceId: "pri_pro_monthly_sandbox",
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
        cancelAtPeriodEnd: false,
      },
    ]);

    const bothRequestsStarted = deferred();
    const releaseRequests = deferred();
    const requests: Record<string, unknown>[] = [];
    const requestPaths: string[] = [];
    const successfulPortalUrl =
      "https://sandbox-customer-portal.paddle.com/subscription-two?token=temporary";
    const gateServer = createServer(async (request, gateResponse) => {
      if (request.method !== "POST" || !request.url?.endsWith("/portal-sessions")) {
        gateResponse.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const requestBody = JSON.parse(body) as Record<string, unknown>;
      requests.push(requestBody);
      requestPaths.push(request.url ?? "");
      if (requests.length === 2) bothRequestsStarted.resolve();
      await releaseRequests.promise;

      const [subscriptionId] = requestBody.subscription_ids as string[];
      if (subscriptionId === "sub-paddle-test") {
        gateResponse.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({
          error: {
            code: "subscription_unavailable",
            detail: "Sensitive Paddle failure detail must not reach another workspace.",
          },
        }));
        return;
      }

      gateResponse.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
        data: {
          urls: {
            subscriptions: [{
              id: subscriptionId,
              view_subscription: successfulPortalUrl,
            }],
          },
        },
      }));
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    let workerRequests: Promise<Response>[] = [];
    try {
      workers.push(await startPaddleApiWorker(gateUrl));
      workers.push(await startPaddleApiWorker(gateUrl));
      workerRequests = workers.map((worker, index) => fetch(
        `${worker.baseUrl}/api/billing/paddle/portal-session`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${index === 0 ? adminToken : concurrentAdminToken}`,
            Origin: origin,
          },
        },
      ));

      await Promise.race([
        bothRequestsStarted.promise,
        new Promise<never>((_, reject) => setTimeout(
          () => reject(new Error("Timed out waiting for Paddle to receive both subscription requests")),
          10_000,
        )),
      ]);
      expect(requests).toHaveLength(2);
      expect(requests).toContainEqual({ subscription_ids: ["sub-paddle-test"] });
      expect(requests).toContainEqual({ subscription_ids: ["sub-paddle-concurrent-test"] });
      expect(requestPaths).toEqual([
        "/customers/ctm-paddle-test/portal-sessions",
        "/customers/ctm-paddle-test/portal-sessions",
      ]);
      releaseRequests.resolve();

      const workerResponses = await Promise.all(workerRequests);
      expect(workerResponses.map((response) => response.status)).toEqual([502, 200]);
      const responseBodies = await Promise.all(workerResponses.map((response) => response.json()));
      expect(responseBodies).toEqual([
        { error: "Paddle could not open billing management. Please try again." },
        { portalUrl: successfulPortalUrl },
      ]);
      expect(JSON.stringify(responseBodies[0])).not.toContain("Sensitive Paddle failure detail");
      expect(JSON.stringify(responseBodies[0])).not.toContain(successfulPortalUrl);
      expect(requests).toHaveLength(2);
    } finally {
      releaseRequests.resolve();
      await Promise.all(workerRequests.map((request) => request.catch(() => undefined)));
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
      await db.delete(vendorWatchSubscriptionsTable)
        .where(inArray(vendorWatchSubscriptionsTable.workspaceId, [workspaceId, concurrentWorkspaceId]));
    }
  }, 15_000);

  it("activates every configured live price only from a verified production subscription event", async () => {
    const liveWorkspaceId = `paddle-live-test-${randomUUID()}`;
    const liveSubscriptionId = `sub-paddle-live-${randomUUID()}`;
    const configuredKeys = [
      "PADDLE_LIVE_API_KEY",
      "PADDLE_LIVE_WEBHOOK_SECRET",
      "PADDLE_ENVIRONMENT",
      "PADDLE_LIVE_PRO_PRICE_ID",
      "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
      "PADDLE_LIVE_TEAM_PRICE_ID",
      "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
    ] as const;
    const configuredValues = Object.fromEntries(configuredKeys.map((key) => [key, process.env[key]]));
    const livePrices = [
      { setting: "PADDLE_LIVE_PRO_PRICE_ID", plan: "pro", priceId: "pri_pro_monthly_production" },
      { setting: "PADDLE_LIVE_PRO_YEARLY_PRICE_ID", plan: "pro", priceId: "pri_pro_yearly_production" },
      { setting: "PADDLE_LIVE_TEAM_PRICE_ID", plan: "team", priceId: "pri_team_monthly_production" },
      { setting: "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID", plan: "team", priceId: "pri_team_yearly_production" },
    ] as const;
    process.env.PADDLE_LIVE_API_KEY = "production-test-api-key";
    process.env.PADDLE_LIVE_WEBHOOK_SECRET = "production-test-webhook-signing-secret";
    process.env.PADDLE_ENVIRONMENT = "production";
    for (const { setting, priceId } of livePrices) process.env[setting] = priceId;

    let sequence = 0;
    const subscriptionData = (
      priceId: string,
      status: string,
      periodEndsAt: string,
      subscriptionId = liveSubscriptionId,
    ) => ({
      id: subscriptionId,
      customer_id: "ctm-paddle-live-test",
      custom_data: { vendorWatchWorkspaceId: liveWorkspaceId },
      billing_cycle: { interval: "month", frequency: 1 },
      items: [{ price: { id: priceId } }],
      current_billing_period: {
        starts_at: new Date().toISOString(),
        ends_at: periodEndsAt,
      },
      status,
    });
    const subscriptionEvent = (
      eventType: string,
      priceId: string,
      status: string,
      periodEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
    ) => event(
      `evt-paddle-live-${randomUUID()}`,
      eventType,
      sequence++,
      subscriptionData(priceId, status, periodEndsAt),
    );
    const send = (payload: ReturnType<typeof event>, sign = true) => {
      testEventIds.push(payload.event_id);
      return sendWebhook(payload, sign);
    };

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: liveWorkspaceId,
        name: "Paddle live webhook test workspace",
        createdBy: adminId,
      });

      const unverified = await send(subscriptionEvent(
        "subscription.created",
        livePrices[0].priceId,
        "active",
      ), false);
      expect(unverified.status).toBe(400);
      expect(await hasWorkspaceFeature(liveWorkspaceId, "slack")).toBe(false);
      expect(await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId))).toHaveLength(0);

      const mismatched = await send(event(
        `evt-paddle-live-mismatched-${randomUUID()}`,
        "subscription.created",
        sequence++,
        subscriptionData("pri_not_configured_for_production", "active", new Date(
          Date.now() + 30 * 24 * 60 * 60 * 1_000,
        ).toISOString()),
      ));
      expect(mismatched.status).toBe(200);
      expect(await hasWorkspaceFeature(liveWorkspaceId, "urgent_alerts")).toBe(false);
      expect(await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId))).toHaveLength(0);

      for (const [index, { plan, priceId }] of livePrices.entries()) {
        const purchase = await send(subscriptionEvent(
          index === 0 ? "subscription.created" : "subscription.updated",
          priceId,
          "active",
        ));
        expect(purchase.status).toBe(200);
        expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({ plan });
        expect(await hasWorkspaceFeature(liveWorkspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(liveWorkspaceId, "urgent_alerts")).toBe(true);
        expect(await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId))).toMatchObject([
            { plan, status: "active", paddleSubscriptionId: liveSubscriptionId, paddlePriceId: priceId },
          ]);
      }

      const lastPriceId = livePrices[livePrices.length - 1].priceId;
      const staleReactivation = subscriptionEvent("subscription.updated", lastPriceId, "active");
      const cancellationEvent = subscriptionEvent("subscription.canceled", lastPriceId, "canceled");
      const cancellation = await send(cancellationEvent);
      expect(cancellation.status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });

      const latePayment = event(
        `evt-paddle-live-late-payment-${randomUUID()}`,
        "transaction.completed",
        sequence++,
        {
          subscription_id: liveSubscriptionId,
          items: [],
          payments: [],
        },
      );
      const latePaymentResponse = await send(latePayment);
      expect(latePaymentResponse.status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });
      expect(await hasWorkspaceFeature(liveWorkspaceId, "slack")).toBe(false);
      expect(await hasWorkspaceFeature(liveWorkspaceId, "urgent_alerts")).toBe(false);
      const [stillCanceledSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      expect(stillCanceledSubscription?.status).toBe("canceled");
      expect(stillCanceledSubscription?.lastEventOccurredAt?.toISOString())
        .toBe(cancellationEvent.occurred_at);
      const [ignoredLatePayment] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, latePayment.event_id));
      expect(ignoredLatePayment?.disposition).toBe("ignored");

      const latePaymentEvents = [
        event(
          `evt-paddle-live-late-failed-${randomUUID()}`,
          "transaction.payment_failed",
          sequence++,
          {
            subscription_id: liveSubscriptionId,
            items: [],
            payments: [],
          },
        ),
        event(
          `evt-paddle-live-late-refunded-${randomUUID()}`,
          "transaction.refunded",
          sequence++,
          {
            subscription_id: liveSubscriptionId,
            items: [],
            payments: [],
          },
        ),
        event(
          `evt-paddle-live-late-adjustment-${randomUUID()}`,
          "adjustment.created",
          sequence++,
          {
            action: "refund",
            subscription_id: liveSubscriptionId,
            items: [],
            totals: {},
          },
        ),
      ];
      for (const lateEvent of latePaymentEvents) {
        const lateEventResponse = await send(lateEvent);
        expect(lateEventResponse.status).toBe(200);
        expect(await lateEventResponse.json()).toMatchObject({
          received: true,
          duplicate: false,
        });
        expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
          plan: "starter",
          urgentAlerts: false,
          slackAlerts: false,
        });
        expect(await hasWorkspaceFeature(liveWorkspaceId, "slack")).toBe(false);
        expect(await hasWorkspaceFeature(liveWorkspaceId, "urgent_alerts")).toBe(false);
        const [subscriptionAfterLateEvent] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
        expect(subscriptionAfterLateEvent?.status).toBe("canceled");
        expect(subscriptionAfterLateEvent?.lastEventOccurredAt?.toISOString())
          .toBe(cancellationEvent.occurred_at);
        const [ignoredLateEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, lateEvent.event_id));
        expect(ignoredLateEvent?.disposition).toBe("ignored");
      }

      const staleReactivationResponse = await send(staleReactivation);
      expect(staleReactivationResponse.status).toBe(200);
      expect(await staleReactivationResponse.json()).toMatchObject({
        received: true,
        duplicate: false,
      });
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });
      const [canceledSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      expect(canceledSubscription).toMatchObject({
        status: "canceled",
        paddleSubscriptionId: liveSubscriptionId,
        paddlePriceId: lastPriceId,
      });
      expect(canceledSubscription?.lastEventOccurredAt?.toISOString())
        .toBe(cancellationEvent.occurred_at);
      expect(canceledSubscription?.canceledAt).toBeNull();
      const [staleEventRecord] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, staleReactivation.event_id));
      expect(staleEventRecord?.disposition).toBe("ignored");

      const reactivation = await send(subscriptionEvent("subscription.updated", lastPriceId, "active"));
      expect(reactivation.status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({ plan: "team" });
      const expiry = await send(subscriptionEvent(
        "subscription.updated",
        lastPriceId,
        "active",
        new Date(Date.now() - 60_000).toISOString(),
      ));
      expect(expiry.status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });

      const replaceSubscriptionCancellation = await send(subscriptionEvent(
        "subscription.canceled",
        lastPriceId,
        "canceled",
      ));
      expect(replaceSubscriptionCancellation.status).toBe(200);
      const replacedSubscriptionId = `sub-paddle-live-replacement-${randomUUID()}`;
      const replaceWithNewSubscription = event(
        `evt-paddle-live-replacement-${randomUUID()}`,
        "subscription.created",
        sequence++,
        subscriptionData(
          livePrices[0].priceId,
          "active",
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          replacedSubscriptionId,
        ),
      );
      const replacementResponse = await send(replaceWithNewSubscription);
      expect(replacementResponse.status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "pro",
        urgentAlerts: true,
        slackAlerts: true,
      });

      const otherCustomerSubscriptionId = `sub-paddle-live-other-customer-${randomUUID()}`;
      const foreignHistoryEvent = event(
        `evt-paddle-live-other-customer-history-${randomUUID()}`,
        "subscription.updated",
        sequence++,
        subscriptionData(
          livePrices[2].priceId,
          "active",
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          otherCustomerSubscriptionId,
        ),
      );
      paddleSubscriptionHistoryOverride = {
        data: [{
          id: otherCustomerSubscriptionId,
          customer_id: "ctm-paddle-another-customer",
          status: "active",
          created_at: "2026-02-01T00:00:00.000Z",
        }],
        meta: { pagination: { has_more: false } },
      };
      let foreignHistoryResponse: Response;
      try {
        foreignHistoryResponse = await send(foreignHistoryEvent);
      } finally {
        paddleSubscriptionHistoryOverride = null;
      }
      expect(foreignHistoryResponse.status).toBe(200);
      expect(await foreignHistoryResponse.json()).toMatchObject({
        received: true,
        duplicate: false,
      });
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "pro",
        urgentAlerts: true,
        slackAlerts: true,
      });
      expect(await hasWorkspaceFeature(liveWorkspaceId, "slack")).toBe(true);
      expect(await hasWorkspaceFeature(liveWorkspaceId, "urgent_alerts")).toBe(true);
      const [paidSubscriptionAfterForeignHistory] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      expect(paidSubscriptionAfterForeignHistory).toMatchObject({
        plan: "pro",
        status: "active",
        paddleCustomerId: "ctm-paddle-live-test",
        paddleSubscriptionId: replacedSubscriptionId,
        paddlePriceId: livePrices[0].priceId,
      });
      const [ignoredForeignHistoryEvent] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, foreignHistoryEvent.event_id));
      expect(ignoredForeignHistoryEvent?.disposition).toBe("ignored");

      const oldSubscriptionPaymentEvents = [
        event(
          `evt-paddle-live-replaced-failed-${randomUUID()}`,
          "transaction.payment_failed",
          sequence++,
          { subscription_id: liveSubscriptionId, items: [], payments: [] },
        ),
        event(
          `evt-paddle-live-replaced-refunded-${randomUUID()}`,
          "transaction.refunded",
          sequence++,
          { subscription_id: liveSubscriptionId, items: [], payments: [] },
        ),
      ];
      for (const lateEvent of oldSubscriptionPaymentEvents) {
        const lateEventResponse = await send(lateEvent);
        expect(lateEventResponse.status).toBe(200);
        expect(await lateEventResponse.json()).toMatchObject({
          received: true,
          duplicate: false,
        });
        expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
          plan: "pro",
          urgentAlerts: true,
          slackAlerts: true,
        });
        const [currentSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
        expect(currentSubscription).toMatchObject({
          plan: "pro",
          status: "active",
          paddleSubscriptionId: replacedSubscriptionId,
          paddlePriceId: livePrices[0].priceId,
        });
        const [ignoredLateEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, lateEvent.event_id));
        expect(ignoredLateEvent?.disposition).toBe("ignored");
      }

      const oldSubscriptionLifecycleEvents = [
        subscriptionEvent("subscription.canceled", lastPriceId, "canceled"),
        subscriptionEvent("subscription.updated", lastPriceId, "past_due"),
      ];
      for (const lateEvent of oldSubscriptionLifecycleEvents) {
        const lateEventResponse = await send(lateEvent);
        expect(lateEventResponse.status).toBe(200);
        expect(await lateEventResponse.json()).toMatchObject({
          received: true,
          duplicate: false,
        });
        expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
          plan: "pro",
          urgentAlerts: true,
          slackAlerts: true,
        });
        expect(await hasWorkspaceFeature(liveWorkspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(liveWorkspaceId, "urgent_alerts")).toBe(true);
        const [currentSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
        expect(currentSubscription).toMatchObject({
          plan: "pro",
          status: "active",
          paddleSubscriptionId: replacedSubscriptionId,
          paddlePriceId: livePrices[0].priceId,
        });
        expect(currentSubscription?.lastEventOccurredAt?.toISOString())
          .toBe(replaceWithNewSubscription.occurred_at);
        const [ignoredLateEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, lateEvent.event_id));
        expect(ignoredLateEvent?.disposition).toBe("ignored");
      }

      await db.update(vendorWatchSubscriptionsTable)
        .set({ retiredPaddleSubscriptionIds: [] })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      const unrecordedOldReactivation = event(
        `evt-paddle-live-legacy-active-${randomUUID()}`,
        "subscription.updated",
        sequence++,
        subscriptionData(
          lastPriceId,
          "active",
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          liveSubscriptionId,
        ),
      );
      paddleSubscriptionHistoryOverride = {
        data: [
          {
            id: liveSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "canceled",
            created_at: "2024-01-01T00:00:00.000Z",
          },
          {
            id: replacedSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "active",
            created_at: "2025-01-01T00:00:00.000Z",
          },
        ],
        meta: { pagination: { has_more: false } },
      };
      const unrecordedOldReactivationResponse = await send(unrecordedOldReactivation);
      paddleSubscriptionHistoryOverride = null;
      expect(unrecordedOldReactivationResponse.status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "pro",
        urgentAlerts: true,
        slackAlerts: true,
      });
      const [activeReplacementAfterLegacyEvent] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      expect(activeReplacementAfterLegacyEvent).toMatchObject({
        status: "active",
        paddleSubscriptionId: replacedSubscriptionId,
        retiredPaddleSubscriptionIds: [liveSubscriptionId],
      });
      const [ignoredUnrecordedOldEvent] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, unrecordedOldReactivation.event_id));
      expect(ignoredUnrecordedOldEvent?.disposition).toBe("ignored");

      const replacementCancellation = event(
        `evt-paddle-live-replacement-canceled-${randomUUID()}`,
        "subscription.canceled",
        sequence++,
        subscriptionData(
          livePrices[0].priceId,
          "canceled",
          new Date(Date.now() - 60_000).toISOString(),
          replacedSubscriptionId,
        ),
      );
      const replacementCancellationResponse = await send(replacementCancellation);
      expect(replacementCancellationResponse.status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });

      const retiredSubscriptionReactivation = event(
        `evt-paddle-live-retired-reactivation-${randomUUID()}`,
        "subscription.updated",
        sequence++,
        subscriptionData(
          lastPriceId,
          "active",
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          liveSubscriptionId,
        ),
      );
      await db.update(vendorWatchSubscriptionsTable)
        .set({ retiredPaddleSubscriptionIds: [] })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      const historyApiFailureEvent = event(
        `evt-paddle-live-history-failure-${randomUUID()}`,
        "subscription.updated",
        sequence++,
        subscriptionData(
          lastPriceId,
          "active",
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          liveSubscriptionId,
        ),
      );
      paddleSubscriptionHistoryOverride = {
        data: [
          {
            id: liveSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "active",
            created_at: "2024-01-01T00:00:00.000Z",
          },
        ],
      };
      const failedHistoryResponse = await send(historyApiFailureEvent);
      paddleSubscriptionHistoryOverride = null;
      expect(failedHistoryResponse.status).toBe(500);
      const [unrecordedHistoryFailure] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, historyApiFailureEvent.event_id));
      expect(unrecordedHistoryFailure).toBeUndefined();
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });

      paddleSubscriptionHistoryOverride = {
        data: [
          {
            id: liveSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "canceled",
            created_at: "2024-01-01T00:00:00.000Z",
          },
          {
            id: replacedSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "canceled",
            created_at: "2025-01-01T00:00:00.000Z",
          },
        ],
        meta: { pagination: { has_more: false } },
      };
      const historyCallsBeforeReconciliation = paddleSubscriptionHistoryApiCallCount;
      const retiredReactivationResponse = await send(retiredSubscriptionReactivation);
      paddleSubscriptionHistoryOverride = null;
      expect(retiredReactivationResponse.status).toBe(200);
      expect(paddleSubscriptionHistoryApiCallCount).toBe(historyCallsBeforeReconciliation + 1);
      expect(await retiredReactivationResponse.json()).toMatchObject({
        received: true,
        duplicate: false,
      });
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });
      const [stillCanceledReplacement] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      expect(stillCanceledReplacement).toMatchObject({
        plan: "pro",
        status: "canceled",
        paddleSubscriptionId: replacedSubscriptionId,
        retiredPaddleSubscriptionIds: [liveSubscriptionId],
      });
      expect(stillCanceledReplacement?.paddleSubscriptionHistoryReconciledAt).toBeInstanceOf(Date);
      expect(stillCanceledReplacement?.lastEventOccurredAt?.toISOString())
        .toBe(replacementCancellation.occurred_at);
      const [ignoredRetiredReactivation] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, retiredSubscriptionReactivation.event_id));
      expect(ignoredRetiredReactivation?.disposition).toBe("ignored");

      const latestReplacementId = `sub-paddle-live-latest-replacement-${randomUUID()}`;
      const latestReplacementCreated = event(
        `evt-paddle-live-latest-replacement-${randomUUID()}`,
        "subscription.created",
        sequence++,
        subscriptionData(
          livePrices[2].priceId,
          "active",
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          latestReplacementId,
        ),
      );
      paddleSubscriptionHistoryOverride = {
        data: [
          {
            id: liveSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "canceled",
            created_at: "2024-01-01T00:00:00.000Z",
          },
          {
            id: replacedSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "canceled",
            created_at: "2025-01-01T00:00:00.000Z",
          },
          {
            id: latestReplacementId,
            customer_id: "ctm-paddle-live-test",
            status: "active",
            created_at: "2026-01-01T00:00:00.000Z",
          },
        ],
        meta: { pagination: { has_more: false } },
      };
      let latestReplacementResponse: Response;
      try {
        latestReplacementResponse = await send(latestReplacementCreated);
      } finally {
        paddleSubscriptionHistoryOverride = null;
      }
      expect(latestReplacementResponse.status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "team",
        urgentAlerts: true,
        slackAlerts: true,
      });
      const [activeLatestReplacement] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      expect(activeLatestReplacement).toMatchObject({
        status: "active",
        paddleSubscriptionId: latestReplacementId,
        retiredPaddleSubscriptionIds: [liveSubscriptionId, replacedSubscriptionId],
      });

      const latestReplacementCancellation = event(
        `evt-paddle-live-latest-replacement-canceled-${randomUUID()}`,
        "subscription.canceled",
        sequence++,
        subscriptionData(
          livePrices[2].priceId,
          "canceled",
          new Date(Date.now() - 60_000).toISOString(),
          latestReplacementId,
        ),
      );
      expect((await send(latestReplacementCancellation)).status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });

      const retiredLifecycleEvents = [
        event(
          `evt-paddle-live-first-retired-reactivation-${randomUUID()}`,
          "subscription.updated",
          sequence++,
          subscriptionData(
            lastPriceId,
            "active",
            new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
            liveSubscriptionId,
          ),
        ),
        event(
          `evt-paddle-live-first-retired-cancellation-${randomUUID()}`,
          "subscription.canceled",
          sequence++,
          subscriptionData(
            lastPriceId,
            "canceled",
            new Date(Date.now() - 60_000).toISOString(),
            liveSubscriptionId,
          ),
        ),
        event(
          `evt-paddle-live-second-retired-reactivation-${randomUUID()}`,
          "subscription.updated",
          sequence++,
          subscriptionData(
            livePrices[0].priceId,
            "active",
            new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
            replacedSubscriptionId,
          ),
        ),
        event(
          `evt-paddle-live-second-retired-cancellation-${randomUUID()}`,
          "subscription.canceled",
          sequence++,
          subscriptionData(
            livePrices[0].priceId,
            "canceled",
            new Date(Date.now() - 60_000).toISOString(),
            replacedSubscriptionId,
          ),
        ),
      ];
      for (const retiredEvent of retiredLifecycleEvents) {
        const retiredResponse = await send(retiredEvent);
        expect(retiredResponse.status).toBe(200);
        expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
          plan: "starter",
          urgentAlerts: false,
          slackAlerts: false,
        });
        expect(await hasWorkspaceFeature(liveWorkspaceId, "slack")).toBe(false);
        expect(await hasWorkspaceFeature(liveWorkspaceId, "urgent_alerts")).toBe(false);
        const [ignoredRetiredEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, retiredEvent.event_id));
        expect(ignoredRetiredEvent?.disposition).toBe("ignored");
      }

      const genuinelyNewSubscriptionId = `sub-paddle-live-new-purchase-${randomUUID()}`;
      const genuinelyNewSubscription = event(
        `evt-paddle-live-new-purchase-${randomUUID()}`,
        "subscription.created",
        sequence++,
        subscriptionData(
          livePrices[0].priceId,
          "active",
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          genuinelyNewSubscriptionId,
        ),
      );
      paddleSubscriptionHistoryOverride = {
        data: [
          {
            id: liveSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "canceled",
            created_at: "2024-01-01T00:00:00.000Z",
          },
          {
            id: replacedSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "canceled",
            created_at: "2025-01-01T00:00:00.000Z",
          },
          {
            id: latestReplacementId,
            customer_id: "ctm-paddle-live-test",
            status: "canceled",
            created_at: "2026-01-01T00:00:00.000Z",
          },
          {
            id: genuinelyNewSubscriptionId,
            customer_id: "ctm-paddle-live-test",
            status: "active",
            created_at: "2027-01-01T00:00:00.000Z",
          },
        ],
        meta: { pagination: { has_more: false } },
      };
      let genuinelyNewSubscriptionResponse: Response;
      try {
        genuinelyNewSubscriptionResponse = await send(genuinelyNewSubscription);
      } finally {
        paddleSubscriptionHistoryOverride = null;
      }
      expect(genuinelyNewSubscriptionResponse.status).toBe(200);
      expect(await getWorkspaceEntitlements(liveWorkspaceId)).toMatchObject({
        plan: "pro",
        urgentAlerts: true,
        slackAlerts: true,
      });
      expect(await hasWorkspaceFeature(liveWorkspaceId, "slack")).toBe(true);
      expect(await hasWorkspaceFeature(liveWorkspaceId, "urgent_alerts")).toBe(true);
      const [activeNewSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      expect(activeNewSubscription).toMatchObject({
        plan: "pro",
        status: "active",
        paddleSubscriptionId: genuinelyNewSubscriptionId,
        retiredPaddleSubscriptionIds: [
          liveSubscriptionId,
          replacedSubscriptionId,
          latestReplacementId,
        ],
      });
    } finally {
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, liveWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, liveWorkspaceId));
      for (const key of configuredKeys) {
        const value = configuredValues[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("verifies signatures and applies purchase, renewal, failure, refund, and cancellation once", async () => {
    const send = (payload: ReturnType<typeof event>, sign = true) => {
      testEventIds.push(payload.event_id);
      return sendWebhook(payload, sign);
    };
    const invalidSignature = await sendWebhook(event(
      "evt-paddle-invalid",
      "subscription.created",
      0,
      { id: "sub-paddle-test", status: "active" },
    ), false);
    testEventIds.push("evt-paddle-invalid");
    expect(invalidSignature.status).toBe(400);
    expect(invalidSignature.headers.get("cache-control")).toBe("no-store");
    const staleSignature = await sendWebhook(event(
      "evt-paddle-stale",
      "subscription.created",
      0,
      { id: "sub-paddle-test", status: "active" },
    ), true, Math.floor(Date.now() / 1000) - 10);
    expect(staleSignature.status).toBe(400);
    expect(staleSignature.headers.get("cache-control")).toBe("no-store");

    const baseSubscription = {
      id: "sub-paddle-test",
      customer_id: "ctm-paddle-test",
      custom_data: { vendorWatchWorkspaceId: workspaceId },
      billing_cycle: { interval: "month", frequency: 1 },
      items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
      current_billing_period: {
        starts_at: new Date().toISOString(),
        ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
      },
    };
    const purchaseEvent = event("evt-paddle-purchase", "subscription.created", 1, {
      ...baseSubscription,
      status: "active",
    });
    const pendingCheckoutResponse = await originalFetch(`${baseUrl}/api/billing/paddle/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "pro", cadence: "monthly" }),
    });
    expect(pendingCheckoutResponse.status).toBe(200);
    await db.update(vendorWatchPendingPaddleCheckoutsTable)
      .set({ createdAt: new Date(new Date(purchaseEvent.occurred_at).getTime() - 1) })
      .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId));
    const purchase = await send(purchaseEvent);
    expect(purchase.status).toBe(200);
    expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
      .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId))).toHaveLength(0);
    expect(purchase.headers.get("cache-control")).toBe("no-store");
    expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(true);
    expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);
    expect(await getWorkspaceEntitlements(workspaceId)).toMatchObject({
      plan: "pro",
      maxMonitoredProviders: 5,
      visibleHistoryDays: 90,
    });

    const duplicate = await send(purchaseEvent);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ duplicate: true });
    expect(await db.select().from(vendorWatchPaddleEventsTable)
      .where(eq(vendorWatchPaddleEventsTable.eventId, "evt-paddle-purchase"))).toHaveLength(1);

    const annualProUpdate = await send(event("evt-paddle-pro-yearly", "subscription.updated", 2, {
      ...baseSubscription,
      status: "active",
      billing_cycle: { interval: "year", frequency: 1 },
      items: [{ price: { id: "pri_pro_yearly_sandbox" } }],
    }));
    expect(annualProUpdate.status).toBe(200);
    expect(await getWorkspaceEntitlements(workspaceId)).toMatchObject({
      plan: "pro",
      maxMonitoredProviders: 5,
      visibleHistoryDays: 90,
    });
    expect(await db.select().from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId))).toMatchObject([
        { plan: "pro", paddlePriceId: "pri_pro_yearly_sandbox" },
      ]);

    const teamUpgrade = await send(event("evt-paddle-team", "subscription.updated", 3, {
      ...baseSubscription,
      status: "active",
      billing_cycle: { interval: "year", frequency: 1 },
      items: [{ price: { id: "pri_team_yearly_sandbox" } }],
    }));
    expect(teamUpgrade.status).toBe(200);
    expect(await getWorkspaceEntitlements(workspaceId)).toMatchObject({
      plan: "team",
      maxWorkspaces: 2,
      visibleHistoryDays: 365,
    });
    expect(await db.select().from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId))).toMatchObject([
        { plan: "team", paddlePriceId: "pri_team_yearly_sandbox" },
      ]);
    expect(await getWorkspaceEntitlements(teamChildWorkspaceId)).toMatchObject({
      plan: "team",
      billingWorkspaceId: workspaceId,
      maxWorkspaces: 2,
    });

    const [paidSubscriptionBeforeUnknownPrice] = await db.select().from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
    const entitlementsBeforeUnknownPrice = await getWorkspaceEntitlements(workspaceId);
    const unknownPriceUpdate = event("evt-paddle-unknown-price", "subscription.updated", 4, {
      ...baseSubscription,
      status: "active",
      items: [{ price: { id: "pri_not_configured_for_sandbox" } }],
    });
    const unknownPriceResponse = await send(unknownPriceUpdate);
    expect(unknownPriceResponse.status).toBe(200);
    expect(await unknownPriceResponse.json()).toMatchObject({
      received: true,
      duplicate: false,
    });
    expect(await getWorkspaceEntitlements(workspaceId)).toEqual(entitlementsBeforeUnknownPrice);
    expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(true);
    expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);
    const [paidSubscriptionAfterUnknownPrice] = await db.select().from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
    expect(paidSubscriptionAfterUnknownPrice).toEqual(paidSubscriptionBeforeUnknownPrice);
    const [ignoredUnknownPriceEvent] = await db.select().from(vendorWatchPaddleEventsTable)
      .where(eq(vendorWatchPaddleEventsTable.eventId, unknownPriceUpdate.event_id));
    expect(ignoredUnknownPriceEvent?.disposition).toBe("ignored");

    const historyCallsBeforeUnknownReplacement = paddleSubscriptionHistoryApiCallCount;
    const unknownPriceReplacement = event(
      "evt-paddle-unknown-price-replacement",
      "subscription.created",
      4,
      {
        ...baseSubscription,
        id: "sub-paddle-unknown-price-replacement",
        status: "active",
        items: [{ price: { id: "pri_not_configured_for_sandbox" } }],
      },
    );
    const unknownPriceReplacementResponse = await send(unknownPriceReplacement);
    expect(unknownPriceReplacementResponse.status).toBe(200);
    expect(await unknownPriceReplacementResponse.json()).toMatchObject({
      received: true,
      duplicate: false,
    });
    expect(paddleSubscriptionHistoryApiCallCount).toBe(historyCallsBeforeUnknownReplacement);
    expect(await getWorkspaceEntitlements(workspaceId)).toEqual(entitlementsBeforeUnknownPrice);
    expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(true);
    expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);
    const [paidSubscriptionAfterUnknownReplacement] = await db.select().from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
    expect(paidSubscriptionAfterUnknownReplacement).toEqual(paidSubscriptionBeforeUnknownPrice);
    const [ignoredUnknownPriceReplacement] = await db.select().from(vendorWatchPaddleEventsTable)
      .where(eq(vendorWatchPaddleEventsTable.eventId, unknownPriceReplacement.event_id));
    expect(ignoredUnknownPriceReplacement?.disposition).toBe("ignored");

    const failedPayment = await send(event("evt-paddle-failed", "transaction.payment_failed", 4, {
      subscription_id: "sub-paddle-test",
      items: [],
      payments: [],
    }));
    expect(failedPayment.status).toBe(200);
    expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(false);
    expect(await db.select().from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId))).toMatchObject([
        { status: "past_due", paddleCustomerId: "ctm-paddle-test" },
      ]);

    const renewal = await send(event("evt-paddle-renewal", "transaction.completed", 5, {
      subscription_id: "sub-paddle-test",
      items: [],
      payments: [],
    }));
    expect(renewal.status).toBe(200);
    expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);

    for (const [id, offset, status, type] of [
      ["evt-paddle-refund-pending", 5.1, "pending_approval", "full"],
      ["evt-paddle-refund-partial", 5.2, "approved", "partial"],
    ] as const) {
      const adjustment = await send(event(id, "adjustment.created", offset, {
        action: "refund",
        status,
        type,
        subscription_id: "sub-paddle-test",
        items: [],
        totals: {},
      }));
      expect(adjustment.status).toBe(200);
      expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);
    }

    const refund = await send(event("evt-paddle-refund", "adjustment.updated", 6, {
      action: "refund",
      status: "approved",
      type: "full",
      subscription_id: "sub-paddle-test",
      items: [],
      totals: {},
    }));
    expect(refund.status).toBe(200);
    expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(false);

    const cancellation = await send(event("evt-paddle-cancel", "subscription.canceled", 7, {
      ...baseSubscription,
      status: "canceled",
    }));
    expect(cancellation.status).toBe(200);
    expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(false);
    expect(await getWorkspaceEntitlements(teamChildWorkspaceId)).toMatchObject({
      plan: "starter",
      billingWorkspaceId: workspaceId,
    });
    const [subscription] = await db.select().from(vendorWatchSubscriptionsTable)
      .where(and(
        eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId),
        eq(vendorWatchSubscriptionsTable.paddleSubscriptionId, "sub-paddle-test"),
      ));
    expect(subscription?.status).toBe("canceled");
    await db.update(vendorWatchSubscriptionsTable)
      .set({ status: "active", currentPeriodEndsAt: null })
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
    expect(await getWorkspaceEntitlements(workspaceId)).toMatchObject({
      plan: "starter",
      urgentAlerts: false,
      slackAlerts: false,
    });
  });

  it("keeps a newer checkout when a legacy subscription event arrives late", async () => {
    const testWorkspaceId = `paddle-legacy-checkout-${randomUUID()}`;
    const subscriptionId = `sub-legacy-checkout-${randomUUID()}`;
    const subscriptionData = {
      id: subscriptionId,
      customer_id: `ctm-legacy-checkout-${randomUUID()}`,
      custom_data: { vendorWatchWorkspaceId: testWorkspaceId },
      billing_cycle: { interval: "month", frequency: 1 },
      items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
      current_billing_period: {
        starts_at: "2025-01-01T00:00:00.000Z",
        ends_at: "2025-02-01T00:00:00.000Z",
      },
    };
    await db.insert(vendorWatchWorkspacesTable).values({
      id: testWorkspaceId,
      name: "Paddle legacy checkout test workspace",
      createdBy: adminId,
    });
    try {
      const initialEvent = event(
        `evt-legacy-checkout-start-${randomUUID()}`,
        "subscription.created",
        0,
        { ...subscriptionData, status: "active" },
      );
      initialEvent.occurred_at = "2025-01-01T00:00:00.000Z";
      testEventIds.push(initialEvent.event_id);
      const initialResponse = await sendWebhook(initialEvent);
      expect(initialResponse.status).toBe(200);

      const reservationKey = randomUUID();
      await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
        workspaceId: testWorkspaceId,
        environment: "sandbox",
        plan: "team",
        cadence: "yearly",
        priceId: "pri_team_yearly_sandbox",
        idempotencyKey: reservationKey,
        createdAt: new Date("2025-01-03T00:00:00.000Z"),
      });

      const delayedLegacyEvent = event(
        `evt-legacy-checkout-delayed-${randomUUID()}`,
        "subscription.updated",
        1,
        { ...subscriptionData, status: "active" },
      );
      delayedLegacyEvent.occurred_at = "2025-01-02T00:00:00.000Z";
      testEventIds.push(delayedLegacyEvent.event_id);
      const delayedResponse = await sendWebhook(delayedLegacyEvent);
      expect(delayedResponse.status).toBe(200);
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, testWorkspaceId)))
        .toMatchObject([{ idempotencyKey: reservationKey }]);

      const currentLegacyEvent = event(
        `evt-legacy-checkout-current-${randomUUID()}`,
        "subscription.updated",
        2,
        { ...subscriptionData, status: "active" },
      );
      currentLegacyEvent.occurred_at = "2025-01-04T00:00:00.000Z";
      testEventIds.push(currentLegacyEvent.event_id);
      const currentResponse = await sendWebhook(currentLegacyEvent);
      expect(currentResponse.status).toBe(200);
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, testWorkspaceId)))
        .toHaveLength(0);
    } finally {
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, testWorkspaceId));
    }
  });

  it("keeps a checkout created while a legacy subscription webhook is in flight", async () => {
    const testWorkspaceId = `paddle-legacy-checkout-race-${randomUUID()}`;
    const subscriptionId = `sub-legacy-checkout-race-${randomUUID()}`;
    const gateKey = randomUUID();
    const suffix = randomUUID().replaceAll("-", "");
    const gateTable = `paddle_checkout_race_gate_${suffix}`;
    const functionName = `pause_paddle_checkout_cleanup_${suffix}`;
    const triggerName = `pause_paddle_checkout_cleanup_${suffix}`;
    const initialEventId = `evt-legacy-checkout-race-start-${randomUUID()}`;
    const delayedEventId = `evt-legacy-checkout-race-delayed-${randomUUID()}`;
    const eventOccurredAt = new Date("2025-01-02T00:00:00.000Z");
    let gateCreated = false;
    let triggerCreated = false;
    let webhookRequest: Promise<Response> | undefined;
    const subscriptionData = {
      id: subscriptionId,
      customer_id: `ctm-legacy-checkout-race-${randomUUID()}`,
      custom_data: { vendorWatchWorkspaceId: testWorkspaceId },
      billing_cycle: { interval: "month", frequency: 1 },
      items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
      current_billing_period: {
        starts_at: "2025-01-01T00:00:00.000Z",
        ends_at: "2025-02-01T00:00:00.000Z",
      },
    };

    await db.insert(vendorWatchWorkspacesTable).values({
      id: testWorkspaceId,
      name: "Paddle legacy checkout race test workspace",
      createdBy: adminId,
    });
    try {
      const initialEvent = event(
        initialEventId,
        "subscription.created",
        0,
        { ...subscriptionData, status: "active" },
      );
      initialEvent.occurred_at = "2025-01-01T00:00:00.000Z";
      testEventIds.push(initialEvent.event_id);
      const initialResponse = await sendWebhook(initialEvent);
      expect(initialResponse.status).toBe(200);

      await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
        workspaceId: testWorkspaceId,
        environment: "sandbox",
        plan: "pro",
        cadence: "monthly",
        priceId: "pri_pro_monthly_sandbox",
        idempotencyKey: `older-${randomUUID()}`,
        createdAt: new Date("2025-01-01T12:00:00.000Z"),
      });

      await db.execute(sql.raw(`
        CREATE TABLE ${gateTable} (
          gate_key text PRIMARY KEY,
          released boolean NOT NULL DEFAULT false
        )
      `));
      gateCreated = true;
      await db.execute(sql.raw(`
        INSERT INTO ${gateTable} (gate_key) VALUES ('${gateKey}')
      `));
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        DECLARE
          gate_released boolean := false;
        BEGIN
          IF NEW.workspace_id = '${testWorkspaceId}'
            AND NEW.paddle_subscription_id = '${subscriptionId}' THEN
            FOR attempt IN 1..1000 LOOP
              SELECT released INTO gate_released
                FROM ${gateTable}
                WHERE gate_key = '${gateKey}';
              IF gate_released THEN
                RETURN NEW;
              END IF;
              PERFORM pg_sleep(0.01);
            END LOOP;
            RAISE EXCEPTION 'timed out waiting to release Paddle checkout race gate';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON vendor_watch_subscriptions
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));
      triggerCreated = true;

      const delayedEvent = event(
        delayedEventId,
        "subscription.updated",
        1,
        { ...subscriptionData, status: "active" },
      );
      delayedEvent.occurred_at = eventOccurredAt.toISOString();
      testEventIds.push(delayedEvent.event_id);
      webhookRequest = sendWebhook(delayedEvent);

      let gateReached = false;
      for (let attempt = 0; attempt < 500; attempt++) {
        const result = await db.execute(sql`
          SELECT count(*)::int AS count
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid <> pg_backend_pid()
            AND wait_event = 'PgSleep'
            AND query ILIKE '%vendor_watch_subscriptions%'
        `);
        gateReached = Number(
          (result.rows[0] as { count?: number | string } | undefined)?.count,
        ) > 0;
        if (gateReached) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(gateReached).toBe(true);

      await db.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(and(
          eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, testWorkspaceId),
          eq(vendorWatchPendingPaddleCheckoutsTable.environment, "sandbox"),
        ));
      const newerReservationKey = `newer-${randomUUID()}`;
      await db.insert(vendorWatchPendingPaddleCheckoutsTable).values({
        workspaceId: testWorkspaceId,
        environment: "sandbox",
        plan: "team",
        cadence: "yearly",
        priceId: "pri_team_yearly_sandbox",
        idempotencyKey: newerReservationKey,
        createdAt: new Date("2025-01-03T00:00:00.000Z"),
      });

      await db.execute(sql.raw(`
        UPDATE ${gateTable} SET released = true WHERE gate_key = '${gateKey}'
      `));
      const delayedResponse = await webhookRequest;
      expect(delayedResponse.status).toBe(200);
      expect(await db.select().from(vendorWatchPendingPaddleCheckoutsTable)
        .where(eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, testWorkspaceId)))
        .toMatchObject([{
          idempotencyKey: newerReservationKey,
          plan: "team",
          cadence: "yearly",
          priceId: "pri_team_yearly_sandbox",
          createdAt: new Date("2025-01-03T00:00:00.000Z"),
        }]);
    } finally {
      if (gateCreated) {
        await db.execute(sql.raw(`
          UPDATE ${gateTable} SET released = true WHERE gate_key = '${gateKey}'
        `));
      }
      if (webhookRequest) await webhookRequest.catch(() => undefined);
      if (triggerCreated) {
        await db.execute(sql.raw(
          `DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_subscriptions`,
        ));
      }
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      if (gateCreated) await db.execute(sql.raw(`DROP TABLE IF EXISTS ${gateTable}`));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, testWorkspaceId));
    }
  });

  it("does not cache rejected webhooks for configuration, validation, or persistence failures", async () => {
    const originalWebhookSecret = process.env.PADDLE_WEBHOOK_SECRET;
    try {
      process.env.PADDLE_WEBHOOK_SECRET = " ";
      const missingConfiguration = await sendWebhook(event(
        `evt-paddle-missing-config-${randomUUID()}`,
        "subscription.created",
        0,
        {},
      ));
      expect(missingConfiguration.status).toBe(503);
      expect(missingConfiguration.headers.get("cache-control")).toBe("no-store");

      process.env.PADDLE_WEBHOOK_SECRET = originalWebhookSecret!;
      const invalidSignature = await sendWebhook(event(
        `evt-paddle-invalid-signature-${randomUUID()}`,
        "subscription.created",
        0,
        {},
      ), false);
      expect(invalidSignature.status).toBe(400);
      expect(invalidSignature.headers.get("cache-control")).toBe("no-store");

      const malformedJson = await originalFetch(`${baseUrl}/api/billing/paddle/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      });
      expect(malformedJson.status).toBe(400);
      expect(malformedJson.headers.get("cache-control")).toBe("no-store");

      const suffix = randomUUID().replaceAll("-", "");
      const functionName = `fail_paddle_event_${suffix}`;
      const triggerName = `fail_paddle_insert_${suffix}`;
      const failingEventId = "evt-paddle-write-failure";
      try {
        await db.execute(sql.raw(`
          CREATE FUNCTION ${functionName}() RETURNS trigger
          LANGUAGE plpgsql AS $trigger$
          BEGIN
            IF NEW.event_id = '${failingEventId}' THEN
              RAISE EXCEPTION 'forced Paddle event persistence failure';
            END IF;
            RETURN NEW;
          END;
          $trigger$
        `));
        await db.execute(sql.raw(`
          CREATE TRIGGER ${triggerName}
          BEFORE INSERT ON vendor_watch_paddle_events
          FOR EACH ROW EXECUTE FUNCTION ${functionName}()
        `));

        const persistenceFailure = await sendWebhook(event(
          failingEventId,
          "subscription.created",
          0,
          {
            id: "sub-paddle-test",
            customer_id: "ctm-paddle-test",
            custom_data: { vendorWatchWorkspaceId: workspaceId },
            billing_cycle: { interval: "month", frequency: 1 },
            items: [{ price: { id: "pri_pro_monthly_sandbox" } }],
            current_billing_period: {
              starts_at: new Date().toISOString(),
              ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
            },
            status: "active",
          },
        ));
        expect(persistenceFailure.status).toBe(500);
        expect(persistenceFailure.headers.get("cache-control")).toBe("no-store");
      } finally {
        await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_paddle_events`));
        await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      }
    } finally {
      if (originalWebhookSecret === undefined) delete process.env.PADDLE_WEBHOOK_SECRET;
      else process.env.PADDLE_WEBHOOK_SECRET = originalWebhookSecret;
    }
  });

  it("keeps a workspace's recoverable Paddle event visible when other workspaces have a busy history", async () => {
    const recoveryWorkspaceId = `paddle-busy-history-${randomUUID()}`;
    const foreignWorkspaceId = `paddle-busy-history-foreign-${randomUUID()}`;
    const recoveryAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    const latePriceId = `pri_late_busy_history_${randomUUID()}`;
    const recoveryEventId = `evt-paddle-busy-history-${randomUUID()}`;
    const foreignEventIds = Array.from(
      { length: 501 },
      (_, index) => `evt-paddle-busy-history-foreign-${randomUUID()}-${index}`,
    );
    const originalTeamPrice = process.env.PADDLE_TEAM_PRICE_ID;
    testEventIds.push(recoveryEventId, ...foreignEventIds);

    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        {
          id: recoveryWorkspaceId,
          name: "Paddle busy history recovery workspace",
          createdBy: adminId,
        },
        {
          id: foreignWorkspaceId,
          name: "Paddle busy history foreign workspace",
          createdBy: adminId,
        },
      ]);
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: recoveryWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });

      const recoveryEvent = event(recoveryEventId, "subscription.created", 0, {
        id: `sub-${randomUUID()}`,
        customer_id: `ctm-${recoveryWorkspaceId}`,
        custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        items: [{ price: { id: latePriceId }, quantity: 1 }],
        current_billing_period: {
          starts_at: new Date(Date.now() - 60_000).toISOString(),
          ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
        },
        status: "active",
      });
      expect((await sendWebhook(recoveryEvent)).status).toBe(200);

      await db.insert(vendorWatchPaddleEventsTable).values(foreignEventIds.map((eventId, index) => ({
        eventId,
        eventType: "subscription.created",
        occurredAt: new Date(Date.now() - 120_000 + index),
        disposition: "ignored",
        ignoreReason: "unconfigured_price",
        eventData: {
          id: `sub-foreign-${index}`,
          customer_id: `ctm-${foreignWorkspaceId}`,
          custom_data: { vendorWatchWorkspaceId: foreignWorkspaceId },
          items: [{ price_id: "pri_foreign_unconfigured" }],
        },
        processedAt: new Date(Date.now() + index + 1_000),
      })));

      process.env.PADDLE_TEAM_PRICE_ID = latePriceId;
      const listedEvents = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events`,
        { headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(listedEvents.status).toBe(200);
      const listed = await listedEvents.json() as Array<Record<string, unknown>>;
      expect(listed).toHaveLength(1);
      expect(listed).toContainEqual(expect.objectContaining({
        eventId: recoveryEventId,
        canRecover: true,
      }));
      expect(listed.every(({ eventId }) => eventId === recoveryEventId)).toBe(true);

      const recovered = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual({ eventId: recoveryEventId, outcome: "applied" });
    } finally {
      if (originalTeamPrice === undefined) delete process.env.PADDLE_TEAM_PRICE_ID;
      else process.env.PADDLE_TEAM_PRICE_ID = originalTeamPrice;
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [recoveryWorkspaceId, foreignWorkspaceId]));
    }
  });

  it("paginates ignored Paddle events with stable workspace-scoped cursors", async () => {
    const pagedWorkspaceId = `paddle-paged-history-${randomUUID()}`;
    const pagedAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: pagedWorkspaceId,
      role: "admin",
    });
    const eventPrefix = `evt-paddle-paged-${randomUUID()}`;
    const eventIds = Array.from(
      { length: 105 },
      (_, index) => `${eventPrefix}-${String(index).padStart(3, "0")}`,
    );
    const foreignEventIds = Array.from(
      { length: 2 },
      (_, index) => `${eventPrefix}-foreign-${index}`,
    );
    const laterEventId = `${eventPrefix}-later`;
    const processedAt = new Date("2026-10-20T12:00:00.000Z");
    const makeRow = (eventId: string, workspaceId: string, rowProcessedAt = processedAt) => ({
      eventId,
      eventType: "subscription.created",
      occurredAt: processedAt,
      disposition: "ignored" as const,
      ignoreReason: "unconfigured_price",
      eventData: {
        id: `sub-${eventId}`,
        customer_id: `ctm-${workspaceId}`,
        custom_data: { vendorWatchWorkspaceId: workspaceId },
        items: [{ price: { id: "pri-not-configured" } }],
      },
      processedAt: rowProcessedAt,
    });
    testEventIds.push(...eventIds, ...foreignEventIds, laterEventId);

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: pagedWorkspaceId,
        name: "Paddle paged history test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: pagedWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchPaddleEventsTable).values([
        ...eventIds.map((eventId) => makeRow(eventId, pagedWorkspaceId)),
        ...foreignEventIds.map((eventId) => makeRow(eventId, `foreign-${pagedWorkspaceId}`)),
      ]);

      const firstResponse = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events?workspaceId=${encodeURIComponent(pagedWorkspaceId)}`,
        {
          headers: {
            Authorization: `Bearer ${pagedAdminToken}`,
            Origin: origin,
          },
        },
      );
      expect(firstResponse.status).toBe(200);
      const firstPage = await firstResponse.json() as Array<Record<string, unknown>>;
      const cursor = firstResponse.headers.get("x-next-cursor");
      expect(firstPage).toHaveLength(100);
      expect(cursor).toBeTruthy();
      expect(firstResponse.headers.get("access-control-expose-headers")).toContain("X-Next-Cursor");
      expect(firstPage.some(({ eventId }) => foreignEventIds.includes(String(eventId)))).toBe(false);

      const mismatchedWorkspace = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events?workspaceId=${encodeURIComponent(`foreign-${pagedWorkspaceId}`)}`,
        { headers: { Authorization: `Bearer ${pagedAdminToken}` } },
      );
      expect(mismatchedWorkspace.status).toBe(409);
      expect(await mismatchedWorkspace.json()).toEqual({
        error: "The active workspace changed. Confirm it and try again.",
      });

      await db.update(vendorWatchPaddleEventsTable)
        .set({ disposition: "applied", ignoreReason: null })
        .where(eq(vendorWatchPaddleEventsTable.eventId, String(firstPage[0].eventId)));
      await db.insert(vendorWatchPaddleEventsTable).values(
        makeRow(laterEventId, pagedWorkspaceId, new Date(processedAt.getTime() + 1_000)),
      );

      const secondResponse = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events?workspaceId=${encodeURIComponent(pagedWorkspaceId)}&cursor=${encodeURIComponent(cursor!)}`,
        { headers: { Authorization: `Bearer ${pagedAdminToken}` } },
      );
      expect(secondResponse.status).toBe(200);
      const secondPage = await secondResponse.json() as Array<Record<string, unknown>>;
      expect(secondPage.map(({ eventId }) => eventId)).toEqual(eventIds.slice(0, 5).reverse());
      expect(secondPage.some(({ eventId }) => eventId === laterEventId)).toBe(false);
      expect(secondPage.some(({ eventId }) => firstPage.some((first) => first.eventId === eventId))).toBe(false);
      expect(secondResponse.headers.get("x-next-cursor")).toBeNull();

      const wrongWorkspaceCursor = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events?cursor=${encodeURIComponent(cursor!)}`,
        { headers: { Authorization: `Bearer ${adminToken}` } },
      );
      expect(wrongWorkspaceCursor.status).toBe(400);
      expect(await wrongWorkspaceCursor.json()).toEqual({
        error: "A valid Paddle event history cursor is required.",
      });
    } finally {
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, pagedWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, pagedWorkspaceId));
    }
  });

  it("pages pending and completed Paddle recovery outcomes within the confirmed workspace", async () => {
    const historyWorkspaceId = `paddle-recovery-history-${randomUUID()}`;
    const foreignWorkspaceId = `foreign-${historyWorkspaceId}`;
    const historyAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: historyWorkspaceId,
      role: "admin",
    });
    const eventPrefix = `evt-paddle-recovery-history-${randomUUID()}`;
    const pendingEventIds = Array.from(
      { length: 101 },
      (_, index) => `${eventPrefix}-pending-${String(index).padStart(3, "0")}`,
    );
    const completedEventIds = [
      `${eventPrefix}-applied`,
      `${eventPrefix}-superseded`,
      `${eventPrefix}-foreign`,
    ];
    const pendingProcessedAt = new Date("2026-10-20T12:00:00.000Z");
    const eventData = (eventId: string, ownerWorkspaceId: string) => ({
      id: `sub-${eventId}`,
      customer_id: `ctm-${ownerWorkspaceId}`,
      custom_data: { vendorWatchWorkspaceId: ownerWorkspaceId },
      items: [{ price: { id: "pri-recovery-history" } }],
    });
    const eventRows = [
      ...pendingEventIds.map((eventId) => ({
        eventId,
        eventType: "subscription.created",
        occurredAt: pendingProcessedAt,
        processedAt: pendingProcessedAt,
        disposition: "ignored" as const,
        ignoreReason: "unconfigured_price",
        eventData: eventData(eventId, historyWorkspaceId),
      })),
      ...completedEventIds.map((eventId) => ({
        eventId,
        eventType: "subscription.updated",
        occurredAt: pendingProcessedAt,
        processedAt: pendingProcessedAt,
        disposition: "applied" as const,
        ignoreReason: null,
        eventData: eventData(
          eventId,
          eventId === `${eventPrefix}-foreign` ? foreignWorkspaceId : historyWorkspaceId,
        ),
      })),
    ];
    const recoveryAuditRows = [
      {
        workspaceId: historyWorkspaceId,
        actorUserId: adminId,
        action: "billing.paddle_event_recovery",
        targetType: "paddle_event",
        targetId: completedEventIds[0]!,
        metadata: { eventType: "subscription.updated", priceId: "pri-recovery-history", outcome: "applied" },
        createdAt: new Date("2026-10-20T12:02:00.000Z"),
      },
      {
        workspaceId: historyWorkspaceId,
        actorUserId: adminId,
        action: "billing.paddle_event_recovery",
        targetType: "paddle_event",
        targetId: completedEventIds[1]!,
        metadata: { eventType: "subscription.updated", priceId: "pri-recovery-history", outcome: "superseded" },
        createdAt: new Date("2026-10-20T12:01:00.000Z"),
      },
      {
        workspaceId: foreignWorkspaceId,
        actorUserId: adminId,
        action: "billing.paddle_event_recovery",
        targetType: "paddle_event",
        targetId: completedEventIds[2]!,
        metadata: { eventType: "subscription.updated", priceId: "pri-recovery-history", outcome: "applied" },
        createdAt: new Date("2026-10-20T12:03:00.000Z"),
      },
    ];
    const allEventIds = [...pendingEventIds, ...completedEventIds];
    testEventIds.push(...allEventIds);

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: historyWorkspaceId,
        name: "Paddle recovery history test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: historyWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchPaddleEventsTable).values(eventRows);
      await db.insert(vendorWatchAdminAuditLogsTable).values(recoveryAuditRows);

      const firstResponse = await originalFetch(
        `${baseUrl}/api/billing/paddle/recovery-history?workspaceId=${encodeURIComponent(historyWorkspaceId)}`,
        { headers: { Authorization: `Bearer ${historyAdminToken}`, Origin: origin } },
      );
      expect(firstResponse.status).toBe(200);
      const firstPage = await firstResponse.json() as Array<Record<string, unknown>>;
      const cursor = firstResponse.headers.get("x-next-cursor");
      expect(firstPage).toHaveLength(100);
      expect(cursor).toBeTruthy();
      expect(firstResponse.headers.get("access-control-expose-headers")).toContain("X-Next-Cursor");
      expect(firstPage.map(({ status }) => status)).toContain("applied");
      expect(firstPage.map(({ status }) => status)).toContain("superseded");
      expect(firstPage.some(({ eventId }) => eventId === completedEventIds[2])).toBe(false);

      const secondResponse = await originalFetch(
        `${baseUrl}/api/billing/paddle/recovery-history?workspaceId=${encodeURIComponent(historyWorkspaceId)}&cursor=${encodeURIComponent(cursor!)}`,
        { headers: { Authorization: `Bearer ${historyAdminToken}` } },
      );
      expect(secondResponse.status).toBe(200);
      const secondPage = await secondResponse.json() as Array<Record<string, unknown>>;
      expect(secondPage).toHaveLength(3);
      expect(secondPage.every(({ status }) => status === "pending")).toBe(true);
      expect(secondResponse.headers.get("x-next-cursor")).toBeNull();

      const allRecords = [...firstPage, ...secondPage];
      expect(allRecords).toHaveLength(103);
      expect(new Set(allRecords.map(({ eventId }) => eventId)).size).toBe(103);
      expect(allRecords.some(({ eventId }) => eventId === completedEventIds[2])).toBe(false);

      const mismatchedWorkspace = await originalFetch(
        `${baseUrl}/api/billing/paddle/recovery-history?workspaceId=${encodeURIComponent(foreignWorkspaceId)}`,
        { headers: { Authorization: `Bearer ${historyAdminToken}` } },
      );
      expect(mismatchedWorkspace.status).toBe(409);
      const wrongWorkspaceCursor = await originalFetch(
        `${baseUrl}/api/billing/paddle/recovery-history?cursor=${encodeURIComponent(cursor!)}`,
        { headers: { Authorization: `Bearer ${adminToken}` } },
      );
      expect(wrongWorkspaceCursor.status).toBe(400);
    } finally {
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(inArray(vendorWatchAdminAuditLogsTable.targetId, allEventIds));
      await db.delete(vendorWatchPaddleEventsTable)
        .where(inArray(vendorWatchPaddleEventsTable.eventId, allEventIds));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, historyWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, historyWorkspaceId));
    }
  });

  it("retains cancellation dates when admins recover stored Paddle cancellation events", async () => {
    const recoveryWorkspaceId = `paddle-canceled-recovery-${randomUUID()}`;
    const recoveryAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    const recoveryEventId = `evt-paddle-canceled-recovery-${randomUUID()}`;
    const subscriptionId = `sub-paddle-canceled-recovery-${randomUUID()}`;
    const customerId = `ctm-paddle-canceled-recovery-${randomUUID()}`;
    const latePriceId = `pri_late_canceled_recovery_${randomUUID()}`;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_paddle_canceled_recovery_audit_${suffix}`;
    const triggerName = `fail_paddle_canceled_recovery_audit_insert_${suffix}`;
    const canceledAt = "2026-11-30T11:30:00.000Z";
    const currentPeriodStartsAt = "2026-11-01T00:00:00.000Z";
    const currentPeriodEndsAt = "2026-12-01T00:00:00.000Z";
    const originalTeamPrice = process.env.PADDLE_TEAM_PRICE_ID;
    testEventIds.push(recoveryEventId);

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: recoveryWorkspaceId,
        name: "Paddle canceled recovery test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: recoveryWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: recoveryWorkspaceId,
        plan: "team",
        status: "active",
        paddleCustomerId: customerId,
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: "pri_team_monthly_sandbox",
        currentPeriodStartsAt: new Date(currentPeriodStartsAt),
        currentPeriodEndsAt: new Date(currentPeriodEndsAt),
        cancelAtPeriodEnd: false,
        canceledAt: null,
      });
      const [subscriptionBeforeFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionBeforeFailure).toBeDefined();

      const cancellationEvent = event(recoveryEventId, "subscription.canceled", 0, {
        id: subscriptionId,
        customer_id: customerId,
        customer_email: "not-needed-for-recovery@example.test",
        customer_name: "Not needed for recovery",
        custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        items: [{ price: { id: latePriceId }, quantity: 1 }],
        current_billing_period: {
          starts_at: currentPeriodStartsAt,
          ends_at: currentPeriodEndsAt,
        },
        status: "canceled",
        canceled_at: canceledAt,
        payment_method: { type: "card", card: { last4: "4242" } },
        transaction_id: "txn-not-needed-for-recovery",
      });

      expect((await sendWebhook(cancellationEvent)).status).toBe(200);
      const [ignoredEvent] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(ignoredEvent).toMatchObject({
        disposition: "ignored",
        ignoreReason: "unconfigured_price",
        eventData: {
          id: subscriptionId,
          customer_id: customerId,
          status: "canceled",
          canceled_at: canceledAt,
          custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
          items: [{ price_id: latePriceId }],
          current_billing_period: {
            starts_at: currentPeriodStartsAt,
            ends_at: currentPeriodEndsAt,
          },
        },
      });
      expect(ignoredEvent?.eventData).toEqual({
        id: subscriptionId,
        customer_id: customerId,
        status: "canceled",
        canceled_at: canceledAt,
        custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
        items: [{ price_id: latePriceId }],
        current_billing_period: {
          starts_at: currentPeriodStartsAt,
          ends_at: currentPeriodEndsAt,
        },
      });

      process.env.PADDLE_TEAM_PRICE_ID = latePriceId;
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.action = 'billing.paddle_event_recovery'
            AND NEW.target_id = '${recoveryEventId}' THEN
            RAISE EXCEPTION 'forced Paddle recovery audit failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE INSERT ON vendor_watch_admin_audit_logs
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      const failedRecovery = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(failedRecovery.status).toBe(500);

      const [subscriptionAfterFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionAfterFailure).toEqual(subscriptionBeforeFailure);
      const [eventAfterFailure] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(eventAfterFailure).toMatchObject({
        disposition: "ignored",
        ignoreReason: "unconfigured_price",
        eventData: { canceled_at: canceledAt },
      });
      expect(eventAfterFailure).toEqual(ignoredEvent);
      const auditsAfterFailure = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(auditsAfterFailure).toHaveLength(0);

      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_admin_audit_logs`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));

      const recovered = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual({ eventId: recoveryEventId, outcome: "applied" });

      const [recoveredSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(recoveredSubscription).toMatchObject({
        status: "canceled",
        paddleCustomerId: customerId,
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: latePriceId,
        canceledAt: new Date(canceledAt),
      });

      const billingSummary = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
        headers: { Authorization: `Bearer ${recoveryAdminToken}` },
      });
      expect(billingSummary.status).toBe(200);
      expect(await billingSummary.json()).toMatchObject({
        workspaceId: recoveryWorkspaceId,
        status: "canceled",
        canceledAt,
      });
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_admin_audit_logs`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      if (originalTeamPrice === undefined) delete process.env.PADDLE_TEAM_PRICE_ID;
      else process.env.PADDLE_TEAM_PRICE_ID = originalTeamPrice;
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, recoveryWorkspaceId));
    }
  });

  it("recovers yearly Live Pro and Team cancellations while Live sales are paused", async () => {
    const configuredKeys = [
      "PADDLE_ENVIRONMENT",
      "PADDLE_LIVE_BILLING_ENABLED",
      "PADDLE_LIVE_API_KEY",
      "PADDLE_LIVE_WEBHOOK_SECRET",
      "VITE_PADDLE_LIVE_CLIENT_TOKEN",
      "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
      "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
    ] as const;
    const configuredValues = Object.fromEntries(configuredKeys.map((key) => [key, process.env[key]]));
    const yearlyPrices = [
      {
        plan: "pro",
        priceSetting: "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
        priceId: `pri_live_pro_yearly_recovery_${randomUUID()}`,
      },
      {
        plan: "team",
        priceSetting: "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
        priceId: `pri_live_team_yearly_recovery_${randomUUID()}`,
      },
    ] as const;
    const workspaces: string[] = [];
    const recoveryEventIds: string[] = [];

    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "false";
    process.env.PADDLE_LIVE_API_KEY = "production-test-api-key";
    process.env.PADDLE_LIVE_WEBHOOK_SECRET = "production-test-webhook-signing-secret";
    process.env.VITE_PADDLE_LIVE_CLIENT_TOKEN = "live_browser_token_for_test";

    try {
      for (const [index, { plan, priceSetting, priceId }] of yearlyPrices.entries()) {
        const recoveryWorkspaceId = `paddle-live-yearly-recovery-${randomUUID()}`;
        const recoveryAdminToken = createVendorWatchSessionToken({
          id: adminId,
          workspaceId: recoveryWorkspaceId,
          role: "admin",
        });
        const recoveryEventId = `evt-paddle-live-yearly-recovery-${randomUUID()}`;
        const subscriptionId = `sub-paddle-live-yearly-recovery-${randomUUID()}`;
        const customerId = `ctm-paddle-live-yearly-recovery-${randomUUID()}`;
        const canceledAt = new Date(Date.now() - 90_000).toISOString();
        const periodStartsAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000).toISOString();
        const periodEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString();
        workspaces.push(recoveryWorkspaceId);
        recoveryEventIds.push(recoveryEventId);
        testEventIds.push(recoveryEventId);

        delete process.env[priceSetting];
        await db.insert(vendorWatchWorkspacesTable).values({
          id: recoveryWorkspaceId,
          name: `Paddle Live yearly ${plan} recovery workspace`,
          createdBy: adminId,
        });
        await db.insert(vendorWatchMembersTable).values({
          workspaceId: recoveryWorkspaceId,
          userId: adminId,
          role: "admin",
          status: "active",
        });

        const cancellationEvent = event(recoveryEventId, "subscription.canceled", index, {
          id: subscriptionId,
          customer_id: customerId,
          custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
          billing_cycle: { interval: "year", frequency: 1 },
          items: [{ price: { id: priceId }, quantity: 1 }],
          current_billing_period: {
            starts_at: periodStartsAt,
            ends_at: periodEndsAt,
          },
          status: "canceled",
          canceled_at: canceledAt,
        });
        expect((await sendWebhook(cancellationEvent)).status).toBe(200);
        const [ignoredEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
        expect(ignoredEvent).toMatchObject({
          disposition: "ignored",
          ignoreReason: "unconfigured_price",
        });

        process.env[priceSetting] = priceId;
        const billingConfig = await originalFetch(`${baseUrl}/api/billing/paddle/config`);
        expect(billingConfig.status).toBe(200);
        expect(await billingConfig.json()).toMatchObject({
          enabled: false,
          environment: "production",
          clientToken: null,
        });

        const recovered = await originalFetch(
          `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
          { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
        );
        expect(recovered.status).toBe(200);
        expect(await recovered.json()).toEqual({ eventId: recoveryEventId, outcome: "applied" });

        const [recoveredSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
        expect(recoveredSubscription).toMatchObject({
          plan,
          status: "canceled",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: new Date(periodStartsAt),
          currentPeriodEndsAt: new Date(periodEndsAt),
          canceledAt: new Date(canceledAt),
          lastEventOccurredAt: new Date(cancellationEvent.occurred_at),
        });

        const [appliedEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
        expect(appliedEvent).toMatchObject({
          disposition: "applied",
          ignoreReason: null,
        });

        const recoveryAudits = await db.select().from(vendorWatchAdminAuditLogsTable)
          .where(and(
            eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
            eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
          ));
        expect(recoveryAudits).toHaveLength(1);
        expect(recoveryAudits[0]).toMatchObject({
          workspaceId: recoveryWorkspaceId,
          actorUserId: adminId,
          metadata: {
            eventType: "subscription.canceled",
            priceId,
            outcome: "applied",
          },
        });
      }
    } finally {
      for (const [key, value] of Object.entries(configuredValues)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (recoveryEventIds.length > 0) {
        await db.delete(vendorWatchPaddleEventsTable)
          .where(inArray(vendorWatchPaddleEventsTable.eventId, recoveryEventIds));
      }
      if (workspaces.length > 0) {
        await db.delete(vendorWatchAdminAuditLogsTable)
          .where(inArray(vendorWatchAdminAuditLogsTable.workspaceId, workspaces));
        await db.delete(vendorWatchSubscriptionsTable)
          .where(inArray(vendorWatchSubscriptionsTable.workspaceId, workspaces));
        await db.delete(vendorWatchMembersTable)
          .where(inArray(vendorWatchMembersTable.workspaceId, workspaces));
        await db.delete(vendorWatchWorkspacesTable)
          .where(inArray(vendorWatchWorkspacesTable.id, workspaces));
      }
    }
  });

  it("applies yearly Live Pro and Team renewals while Live sales are paused", async () => {
    const configuredKeys = [
      "PADDLE_ENVIRONMENT",
      "PADDLE_LIVE_BILLING_ENABLED",
      "PADDLE_LIVE_API_KEY",
      "PADDLE_LIVE_WEBHOOK_SECRET",
      "VITE_PADDLE_LIVE_CLIENT_TOKEN",
      "PADDLE_LIVE_PRO_PRICE_ID",
      "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
      "PADDLE_LIVE_TEAM_PRICE_ID",
      "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
    ] as const;
    const configuredValues = Object.fromEntries(configuredKeys.map((key) => [key, process.env[key]]));
    const yearlyPlans = [
      {
        plan: "pro",
        priceSetting: "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
        priceId: `pri_live_pro_yearly_renewal_${randomUUID()}`,
        visibleHistoryDays: 90,
        maxWorkspaces: 1,
      },
      {
        plan: "team",
        priceSetting: "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
        priceId: `pri_live_team_yearly_renewal_${randomUUID()}`,
        visibleHistoryDays: 365,
        maxWorkspaces: 2,
      },
    ] as const;
    const workspaces: string[] = [];
    const renewalEventIds: string[] = [];

    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "false";
    process.env.PADDLE_LIVE_API_KEY = "production-test-api-key";
    process.env.PADDLE_LIVE_WEBHOOK_SECRET = "production-test-webhook-signing-secret";
    process.env.VITE_PADDLE_LIVE_CLIENT_TOKEN = "live_browser_token_for_test";
    process.env.PADDLE_LIVE_PRO_PRICE_ID = `pri_live_pro_monthly_renewal_${randomUUID()}`;
    process.env.PADDLE_LIVE_TEAM_PRICE_ID = `pri_live_team_monthly_renewal_${randomUUID()}`;

    try {
      const billingConfig = await originalFetch(`${baseUrl}/api/billing/paddle/config`);
      expect(billingConfig.status).toBe(200);
      expect(await billingConfig.json()).toMatchObject({
        enabled: false,
        environment: "production",
        clientToken: null,
      });

      for (const [index, { plan, priceSetting, priceId, visibleHistoryDays, maxWorkspaces }] of yearlyPlans.entries()) {
        const renewalWorkspaceId = `paddle-live-yearly-renewal-${randomUUID()}`;
        const subscriptionId = `sub-paddle-live-yearly-renewal-${randomUUID()}`;
        const customerId = `ctm-paddle-live-yearly-renewal-${randomUUID()}`;
        const eventId = `evt-paddle-live-yearly-renewal-${randomUUID()}`;
        const now = Date.now();
        const periodStartsAt = new Date(now).toISOString();
        const periodEndsAt = new Date(now + 365 * 24 * 60 * 60 * 1_000).toISOString();
        const initialPeriodStartsAt = new Date(now - 30 * 24 * 60 * 60 * 1_000);
        const initialPeriodEndsAt = new Date(now + 30 * 24 * 60 * 60 * 1_000);
        workspaces.push(renewalWorkspaceId);
        renewalEventIds.push(eventId);
        testEventIds.push(eventId);
        process.env[priceSetting] = priceId;

        await db.insert(vendorWatchWorkspacesTable).values({
          id: renewalWorkspaceId,
          name: `Paddle Live yearly ${plan} renewal workspace`,
          createdBy: adminId,
        });
        await db.insert(vendorWatchSubscriptionsTable).values({
          workspaceId: renewalWorkspaceId,
          plan,
          status: "active",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: initialPeriodStartsAt,
          currentPeriodEndsAt: initialPeriodEndsAt,
          lastEventOccurredAt: new Date(now - 300_000),
        });

        const renewalEvent = event(eventId, "subscription.updated", index, {
          id: subscriptionId,
          customer_id: customerId,
          custom_data: { vendorWatchWorkspaceId: renewalWorkspaceId },
          billing_cycle: { interval: "year", frequency: 1 },
          items: [{ price: { id: priceId }, quantity: 1 }],
          current_billing_period: {
            starts_at: periodStartsAt,
            ends_at: periodEndsAt,
          },
          status: "active",
        });
        const renewalResponse = await sendWebhook(renewalEvent);
        expect(renewalResponse.status).toBe(200);
        expect(await renewalResponse.json()).toEqual({ received: true, duplicate: false });

        const [renewedSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, renewalWorkspaceId));
        expect(renewedSubscription).toMatchObject({
          plan,
          status: "active",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: new Date(periodStartsAt),
          currentPeriodEndsAt: new Date(periodEndsAt),
          lastEventOccurredAt: new Date(renewalEvent.occurred_at),
        });
        expect(await getWorkspaceEntitlements(renewalWorkspaceId)).toMatchObject({
          plan,
          maxMonitoredProviders: 5,
          visibleHistoryDays,
          maxWorkspaces,
          urgentAlerts: true,
          slackAlerts: true,
        });
        expect(await hasWorkspaceFeature(renewalWorkspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(renewalWorkspaceId, "urgent_alerts")).toBe(true);

        const [storedEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, eventId));
        expect(storedEvent).toMatchObject({ disposition: "applied", ignoreReason: null });
      }
    } finally {
      for (const [key, value] of Object.entries(configuredValues)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (renewalEventIds.length > 0) {
        await db.delete(vendorWatchPaddleEventsTable)
          .where(inArray(vendorWatchPaddleEventsTable.eventId, renewalEventIds));
      }
      if (workspaces.length > 0) {
        await db.delete(vendorWatchSubscriptionsTable)
          .where(inArray(vendorWatchSubscriptionsTable.workspaceId, workspaces));
        await db.delete(vendorWatchWorkspacesTable)
          .where(inArray(vendorWatchWorkspacesTable.id, workspaces));
      }
    }
  });

  it("reactivates canceled yearly Live Pro and Team subscriptions while Live sales are paused", async () => {
    const configuredKeys = [
      "PADDLE_ENVIRONMENT",
      "PADDLE_LIVE_BILLING_ENABLED",
      "PADDLE_LIVE_API_KEY",
      "PADDLE_LIVE_WEBHOOK_SECRET",
      "VITE_PADDLE_LIVE_CLIENT_TOKEN",
      "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
      "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
    ] as const;
    const configuredValues = Object.fromEntries(configuredKeys.map((key) => [key, process.env[key]]));
    const yearlyPlans = [
      {
        plan: "pro",
        priceSetting: "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
        priceId: `pri_live_pro_yearly_reactivation_${randomUUID()}`,
        visibleHistoryDays: 90,
        maxWorkspaces: 1,
      },
      {
        plan: "team",
        priceSetting: "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
        priceId: `pri_live_team_yearly_reactivation_${randomUUID()}`,
        visibleHistoryDays: 365,
        maxWorkspaces: 2,
      },
    ] as const;
    const workspaces: string[] = [];
    const reactivationEventIds: string[] = [];

    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "false";
    process.env.PADDLE_LIVE_API_KEY = "production-test-api-key";
    process.env.PADDLE_LIVE_WEBHOOK_SECRET = "production-test-webhook-signing-secret";
    process.env.VITE_PADDLE_LIVE_CLIENT_TOKEN = "live_browser_token_for_test";

    try {
      const billingConfig = await originalFetch(`${baseUrl}/api/billing/paddle/config`);
      expect(billingConfig.status).toBe(200);
      expect(await billingConfig.json()).toMatchObject({
        enabled: false,
        environment: "production",
        clientToken: null,
      });

      for (const [index, { plan, priceSetting, priceId, visibleHistoryDays, maxWorkspaces }] of yearlyPlans.entries()) {
        const reactivationWorkspaceId = `paddle-live-yearly-reactivation-${randomUUID()}`;
        const subscriptionId = `sub-paddle-live-yearly-reactivation-${randomUUID()}`;
        const customerId = `ctm-paddle-live-yearly-reactivation-${randomUUID()}`;
        const eventId = `evt-paddle-live-yearly-reactivation-${randomUUID()}`;
        const now = Date.now();
        const canceledAt = new Date(now - 30 * 24 * 60 * 60 * 1_000);
        const expiredPeriodStartsAt = new Date(now - 400 * 24 * 60 * 60 * 1_000);
        const expiredPeriodEndsAt = new Date(now - 35 * 24 * 60 * 60 * 1_000);
        const periodStartsAt = new Date(now - 180_000).toISOString();
        const periodEndsAt = new Date(now + 365 * 24 * 60 * 60 * 1_000).toISOString();
        workspaces.push(reactivationWorkspaceId);
        reactivationEventIds.push(eventId);
        testEventIds.push(eventId);
        process.env[priceSetting] = priceId;

        await db.insert(vendorWatchWorkspacesTable).values({
          id: reactivationWorkspaceId,
          name: `Paddle Live yearly ${plan} reactivation workspace`,
          createdBy: adminId,
        });
        await db.insert(vendorWatchMembersTable).values({
          workspaceId: reactivationWorkspaceId,
          userId: adminId,
          role: "admin",
          status: "active",
        });
        await db.insert(vendorWatchSubscriptionsTable).values({
          workspaceId: reactivationWorkspaceId,
          plan,
          status: "canceled",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: expiredPeriodStartsAt,
          currentPeriodEndsAt: expiredPeriodEndsAt,
          cancelAtPeriodEnd: true,
          canceledAt,
          lastEventOccurredAt: new Date(now - 300_000),
        });

        expect(await hasWorkspaceFeature(reactivationWorkspaceId, "slack")).toBe(false);
        expect(await hasWorkspaceFeature(reactivationWorkspaceId, "urgent_alerts")).toBe(false);

        const reactivationEvent = event(eventId, "subscription.updated", index, {
          id: subscriptionId,
          customer_id: customerId,
          custom_data: { vendorWatchWorkspaceId: reactivationWorkspaceId },
          billing_cycle: { interval: "year", frequency: 1 },
          items: [{ price: { id: priceId }, quantity: 1 }],
          current_billing_period: {
            starts_at: periodStartsAt,
            ends_at: periodEndsAt,
          },
          status: "active",
          canceled_at: canceledAt.toISOString(),
        });
        const reactivationResponse = await sendWebhook(reactivationEvent);
        expect(reactivationResponse.status).toBe(200);
        expect(await reactivationResponse.json()).toEqual({ received: true, duplicate: false });

        const [reactivatedSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, reactivationWorkspaceId));
        expect(reactivatedSubscription).toMatchObject({
          plan,
          status: "active",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: new Date(periodStartsAt),
          currentPeriodEndsAt: new Date(periodEndsAt),
          cancelAtPeriodEnd: false,
          canceledAt: null,
          lastEventOccurredAt: new Date(reactivationEvent.occurred_at),
        });
        const reactivatedSummaryResponse = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
          headers: {
            Authorization: `Bearer ${createVendorWatchSessionToken({
              id: adminId,
              workspaceId: reactivationWorkspaceId,
              role: "admin",
            })}`,
          },
        });
        expect(reactivatedSummaryResponse.status).toBe(200);
        expect(await reactivatedSummaryResponse.json()).toMatchObject({
          workspaceId: reactivationWorkspaceId,
          plan,
          status: "active",
          cancelAtPeriodEnd: false,
          currentPeriodEndsAt: periodEndsAt,
          canceledAt: null,
          canManageSubscription: true,
        });
        expect(await getWorkspaceEntitlements(reactivationWorkspaceId)).toMatchObject({
          plan,
          maxMonitoredProviders: 5,
          visibleHistoryDays,
          maxWorkspaces,
          urgentAlerts: true,
          slackAlerts: true,
        });
        expect(await hasWorkspaceFeature(reactivationWorkspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(reactivationWorkspaceId, "urgent_alerts")).toBe(true);

        const [storedEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, eventId));
        expect(storedEvent).toMatchObject({ disposition: "applied", ignoreReason: null });
      }
    } finally {
      for (const [key, value] of Object.entries(configuredValues)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (reactivationEventIds.length > 0) {
        await db.delete(vendorWatchPaddleEventsTable)
          .where(inArray(vendorWatchPaddleEventsTable.eventId, reactivationEventIds));
      }
      if (workspaces.length > 0) {
        await db.delete(vendorWatchMembersTable)
          .where(inArray(vendorWatchMembersTable.workspaceId, workspaces));
        await db.delete(vendorWatchSubscriptionsTable)
          .where(inArray(vendorWatchSubscriptionsTable.workspaceId, workspaces));
        await db.delete(vendorWatchWorkspacesTable)
          .where(inArray(vendorWatchWorkspacesTable.id, workspaces));
      }
    }
  });

  it("applies monthly Live Pro and Team cancellations while Live sales are paused", async () => {
    const configuredKeys = [
      "PADDLE_ENVIRONMENT",
      "PADDLE_LIVE_BILLING_ENABLED",
      "PADDLE_LIVE_API_KEY",
      "PADDLE_LIVE_WEBHOOK_SECRET",
      "PADDLE_LIVE_PRO_PRICE_ID",
      "PADDLE_LIVE_TEAM_PRICE_ID",
    ] as const;
    const configuredValues = Object.fromEntries(configuredKeys.map((key) => [key, process.env[key]]));
    const monthlyPlans = [
      {
        plan: "pro",
        priceSetting: "PADDLE_LIVE_PRO_PRICE_ID",
        priceId: `pri_live_pro_monthly_cancel_${randomUUID()}`,
      },
      {
        plan: "team",
        priceSetting: "PADDLE_LIVE_TEAM_PRICE_ID",
        priceId: `pri_live_team_monthly_cancel_${randomUUID()}`,
      },
    ] as const;
    const workspaces: string[] = [];
    const cancellationEventIds: string[] = [];

    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "false";
    process.env.PADDLE_LIVE_API_KEY = "production-test-api-key";
    process.env.PADDLE_LIVE_WEBHOOK_SECRET = "production-test-webhook-signing-secret";

    try {
      for (const [index, { plan, priceSetting, priceId }] of monthlyPlans.entries()) {
        const workspaceId = `paddle-live-monthly-cancel-${randomUUID()}`;
        const subscriptionId = `sub-paddle-live-monthly-cancel-${randomUUID()}`;
        const customerId = `ctm-paddle-live-monthly-cancel-${randomUUID()}`;
        const scheduledEventId = `evt-paddle-live-monthly-scheduled-cancel-${randomUUID()}`;
        const cancellationEventId = `evt-paddle-live-monthly-canceled-${randomUUID()}`;
        const now = Date.now();
        const periodStartsAt = new Date(now - 30 * 24 * 60 * 60 * 1_000);
        const periodEndsAt = new Date(now + 30 * 24 * 60 * 60 * 1_000);
        const canceledAt = new Date(now).toISOString();
        const currentCancellationPrice = process.env[priceSetting];
        workspaces.push(workspaceId);
        cancellationEventIds.push(scheduledEventId, cancellationEventId);
        testEventIds.push(scheduledEventId, cancellationEventId);
        process.env[priceSetting] = priceId;

        await db.insert(vendorWatchWorkspacesTable).values({
          id: workspaceId,
          name: `Paddle Live monthly ${plan} cancellation workspace`,
          createdBy: adminId,
        });
        await db.insert(vendorWatchSubscriptionsTable).values({
          workspaceId,
          plan,
          status: "active",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: periodStartsAt,
          currentPeriodEndsAt: periodEndsAt,
        });
        expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);

        const scheduledCancellationEvent = event(
          scheduledEventId,
          "subscription.updated",
          index * 2,
          {
            id: subscriptionId,
            customer_id: customerId,
            custom_data: { vendorWatchWorkspaceId: workspaceId },
            billing_cycle: { interval: "month", frequency: 1 },
            items: [{ price: { id: priceId }, quantity: 1 }],
            current_billing_period: {
              starts_at: periodStartsAt.toISOString(),
              ends_at: periodEndsAt.toISOString(),
            },
            scheduled_change: { action: "cancel" },
            status: "active",
          },
        );
        const scheduledCancellationResponse = await sendWebhook(scheduledCancellationEvent);
        expect(scheduledCancellationResponse.status).toBe(200);
        expect(await scheduledCancellationResponse.json()).toEqual({
          received: true,
          duplicate: false,
        });

        const [scheduledSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
        expect(scheduledSubscription).toMatchObject({
          plan,
          status: "active",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: periodStartsAt,
          currentPeriodEndsAt: periodEndsAt,
          cancelAtPeriodEnd: true,
          canceledAt: null,
          lastEventOccurredAt: new Date(scheduledCancellationEvent.occurred_at),
        });
        expect(await getWorkspaceEntitlements(workspaceId)).toMatchObject({
          plan,
          maxMonitoredProviders: 5,
          urgentAlerts: true,
          slackAlerts: true,
        });
        expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);

        const cancellationEvent = event(
          cancellationEventId,
          "subscription.canceled",
          index * 2 + 1,
          {
            id: subscriptionId,
            customer_id: customerId,
            custom_data: { vendorWatchWorkspaceId: workspaceId },
            billing_cycle: { interval: "month", frequency: 1 },
            items: [{ price: { id: priceId }, quantity: 1 }],
            current_billing_period: {
              starts_at: periodStartsAt.toISOString(),
              ends_at: periodEndsAt.toISOString(),
            },
            status: "canceled",
            canceled_at: canceledAt,
          },
        );
        const cancellationResponse = await sendWebhook(cancellationEvent);
        expect(cancellationResponse.status).toBe(200);
        expect(await cancellationResponse.json()).toEqual({ received: true, duplicate: false });

        const [canceledSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
        expect(canceledSubscription).toMatchObject({
          plan,
          status: "canceled",
          cancelAtPeriodEnd: false,
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          canceledAt: new Date(canceledAt),
        });
        expect(await getWorkspaceEntitlements(workspaceId)).toMatchObject({
          plan: "starter",
          urgentAlerts: false,
          slackAlerts: false,
        });
        expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(false);
        expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(false);

        const [storedEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, cancellationEventId));
        expect(storedEvent).toMatchObject({ disposition: "applied", ignoreReason: null });
        const [storedScheduledEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, scheduledEventId));
        expect(storedScheduledEvent).toMatchObject({ disposition: "applied", ignoreReason: null });

        if (currentCancellationPrice === undefined) delete process.env[priceSetting];
        else process.env[priceSetting] = currentCancellationPrice;
      }
    } finally {
      for (const [key, value] of Object.entries(configuredValues)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (cancellationEventIds.length > 0) {
        await db.delete(vendorWatchPaddleEventsTable)
          .where(inArray(vendorWatchPaddleEventsTable.eventId, cancellationEventIds));
      }
      if (workspaces.length > 0) {
        await db.delete(vendorWatchSubscriptionsTable)
          .where(inArray(vendorWatchSubscriptionsTable.workspaceId, workspaces));
        await db.delete(vendorWatchWorkspacesTable)
          .where(inArray(vendorWatchWorkspacesTable.id, workspaces));
      }
    }
  });

  it("applies yearly Live Pro and Team cancellations while Live sales are paused", async () => {
    const configuredKeys = [
      "PADDLE_ENVIRONMENT",
      "PADDLE_LIVE_BILLING_ENABLED",
      "PADDLE_LIVE_API_KEY",
      "PADDLE_LIVE_WEBHOOK_SECRET",
      "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
      "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
    ] as const;
    const configuredValues = Object.fromEntries(configuredKeys.map((key) => [key, process.env[key]]));
    const yearlyPlans = [
      {
        plan: "pro",
        priceSetting: "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
        priceId: `pri_live_pro_yearly_cancel_${randomUUID()}`,
        visibleHistoryDays: 90,
        maxWorkspaces: 1,
      },
      {
        plan: "team",
        priceSetting: "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
        priceId: `pri_live_team_yearly_cancel_${randomUUID()}`,
        visibleHistoryDays: 365,
        maxWorkspaces: 2,
      },
    ] as const;
    const workspaces: string[] = [];
    const cancellationEventIds: string[] = [];

    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "false";
    process.env.PADDLE_LIVE_API_KEY = "production-test-api-key";
    process.env.PADDLE_LIVE_WEBHOOK_SECRET = "production-test-webhook-signing-secret";

    try {
      const billingConfig = await originalFetch(`${baseUrl}/api/billing/paddle/config`);
      expect(billingConfig.status).toBe(200);
      expect(await billingConfig.json()).toMatchObject({
        enabled: false,
        environment: "production",
        clientToken: null,
      });

      for (const [index, { plan, priceSetting, priceId, visibleHistoryDays, maxWorkspaces }] of yearlyPlans.entries()) {
        const workspaceId = `paddle-live-yearly-cancel-${randomUUID()}`;
        const subscriptionId = `sub-paddle-live-yearly-cancel-${randomUUID()}`;
        const customerId = `ctm-paddle-live-yearly-cancel-${randomUUID()}`;
        const scheduledEventId = `evt-paddle-live-yearly-scheduled-cancel-${randomUUID()}`;
        const withdrawnEventId = `evt-paddle-live-yearly-cancel-withdrawn-${randomUUID()}`;
        const cancellationEventId = `evt-paddle-live-yearly-canceled-${randomUUID()}`;
        const now = Date.now();
        const periodStartsAt = new Date(now - 30 * 24 * 60 * 60 * 1_000);
        const periodEndsAt = new Date(now + 335 * 24 * 60 * 60 * 1_000);
        const canceledAt = new Date(now).toISOString();
        workspaces.push(workspaceId);
        cancellationEventIds.push(scheduledEventId, withdrawnEventId, cancellationEventId);
        testEventIds.push(scheduledEventId, withdrawnEventId, cancellationEventId);
        process.env[priceSetting] = priceId;

        await db.insert(vendorWatchWorkspacesTable).values({
          id: workspaceId,
          name: `Paddle Live yearly ${plan} cancellation workspace`,
          createdBy: adminId,
        });
        await db.insert(vendorWatchSubscriptionsTable).values({
          workspaceId,
          plan,
          status: "active",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: periodStartsAt,
          currentPeriodEndsAt: periodEndsAt,
        });
        expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);

        const scheduledCancellationEvent = event(
          scheduledEventId,
          "subscription.updated",
          index * 3,
          {
            id: subscriptionId,
            customer_id: customerId,
            custom_data: { vendorWatchWorkspaceId: workspaceId },
            billing_cycle: { interval: "year", frequency: 1 },
            items: [{ price: { id: priceId }, quantity: 1 }],
            current_billing_period: {
              starts_at: periodStartsAt.toISOString(),
              ends_at: periodEndsAt.toISOString(),
            },
            scheduled_change: { action: "cancel" },
            status: "active",
          },
        );
        const scheduledCancellationResponse = await sendWebhook(scheduledCancellationEvent);
        expect(scheduledCancellationResponse.status).toBe(200);
        expect(await scheduledCancellationResponse.json()).toEqual({
          received: true,
          duplicate: false,
        });

        const [scheduledSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
        expect(scheduledSubscription).toMatchObject({
          plan,
          status: "active",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: periodStartsAt,
          currentPeriodEndsAt: periodEndsAt,
          cancelAtPeriodEnd: true,
          canceledAt: null,
          lastEventOccurredAt: new Date(scheduledCancellationEvent.occurred_at),
        });
        expect(await getWorkspaceEntitlements(workspaceId)).toMatchObject({
          plan,
          maxMonitoredProviders: 5,
          visibleHistoryDays,
          maxWorkspaces,
          urgentAlerts: true,
          slackAlerts: true,
        });
        expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);

        const cancellationWithdrawnEvent = event(
          withdrawnEventId,
          "subscription.updated",
          index * 3 + 1,
          {
            id: subscriptionId,
            customer_id: customerId,
            custom_data: { vendorWatchWorkspaceId: workspaceId },
            billing_cycle: { interval: "year", frequency: 1 },
            items: [{ price: { id: priceId }, quantity: 1 }],
            current_billing_period: {
              starts_at: periodStartsAt.toISOString(),
              ends_at: periodEndsAt.toISOString(),
            },
            scheduled_change: null,
            status: "active",
          },
        );
        const cancellationWithdrawnResponse = await sendWebhook(cancellationWithdrawnEvent);
        expect(cancellationWithdrawnResponse.status).toBe(200);
        expect(await cancellationWithdrawnResponse.json()).toEqual({
          received: true,
          duplicate: false,
        });

        const [withdrawnSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
        expect(withdrawnSubscription).toMatchObject({
          plan,
          status: "active",
          cancelAtPeriodEnd: false,
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: periodStartsAt,
          currentPeriodEndsAt: periodEndsAt,
          canceledAt: null,
          lastEventOccurredAt: new Date(cancellationWithdrawnEvent.occurred_at),
        });
        expect(await getWorkspaceEntitlements(workspaceId)).toMatchObject({
          plan,
          maxMonitoredProviders: 5,
          visibleHistoryDays,
          maxWorkspaces,
          urgentAlerts: true,
          slackAlerts: true,
        });
        expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(true);

        const cancellationEvent = event(
          cancellationEventId,
          "subscription.canceled",
          index * 3 + 2,
          {
            id: subscriptionId,
            customer_id: customerId,
            custom_data: { vendorWatchWorkspaceId: workspaceId },
            billing_cycle: { interval: "year", frequency: 1 },
            items: [{ price: { id: priceId }, quantity: 1 }],
            current_billing_period: {
              starts_at: periodStartsAt.toISOString(),
              ends_at: periodEndsAt.toISOString(),
            },
            status: "canceled",
            canceled_at: canceledAt,
          },
        );
        const cancellationResponse = await sendWebhook(cancellationEvent);
        expect(cancellationResponse.status).toBe(200);
        expect(await cancellationResponse.json()).toEqual({ received: true, duplicate: false });

        const [canceledSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
        expect(canceledSubscription).toMatchObject({
          plan,
          status: "canceled",
          cancelAtPeriodEnd: false,
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          canceledAt: new Date(canceledAt),
        });
        expect(await getWorkspaceEntitlements(workspaceId)).toMatchObject({
          plan: "starter",
          urgentAlerts: false,
          slackAlerts: false,
        });
        expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(false);
        expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(false);

        const [storedScheduledEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, scheduledEventId));
        expect(storedScheduledEvent).toMatchObject({ disposition: "applied", ignoreReason: null });
        const [storedCancellationEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, cancellationEventId));
        expect(storedCancellationEvent).toMatchObject({ disposition: "applied", ignoreReason: null });
      }
    } finally {
      for (const [key, value] of Object.entries(configuredValues)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (cancellationEventIds.length > 0) {
        await db.delete(vendorWatchPaddleEventsTable)
          .where(inArray(vendorWatchPaddleEventsTable.eventId, cancellationEventIds));
      }
      if (workspaces.length > 0) {
        await db.delete(vendorWatchSubscriptionsTable)
          .where(inArray(vendorWatchSubscriptionsTable.workspaceId, workspaces));
        await db.delete(vendorWatchWorkspacesTable)
          .where(inArray(vendorWatchWorkspacesTable.id, workspaces));
      }
    }
  });

  it("applies monthly Live Pro and Team renewals while Live sales are paused", async () => {
    const configuredKeys = [
      "PADDLE_ENVIRONMENT",
      "PADDLE_LIVE_BILLING_ENABLED",
      "PADDLE_LIVE_API_KEY",
      "PADDLE_LIVE_WEBHOOK_SECRET",
      "VITE_PADDLE_LIVE_CLIENT_TOKEN",
      "PADDLE_LIVE_PRO_PRICE_ID",
      "PADDLE_LIVE_TEAM_PRICE_ID",
    ] as const;
    const configuredValues = Object.fromEntries(configuredKeys.map((key) => [key, process.env[key]]));
    const monthlyPlans = [
      {
        plan: "pro",
        priceSetting: "PADDLE_LIVE_PRO_PRICE_ID",
        priceId: `pri_live_pro_monthly_renewal_${randomUUID()}`,
        visibleHistoryDays: 90,
        maxWorkspaces: 1,
      },
      {
        plan: "team",
        priceSetting: "PADDLE_LIVE_TEAM_PRICE_ID",
        priceId: `pri_live_team_monthly_renewal_${randomUUID()}`,
        visibleHistoryDays: 365,
        maxWorkspaces: 2,
      },
    ] as const;
    const workspaces: string[] = [];
    const renewalEventIds: string[] = [];

    process.env.PADDLE_ENVIRONMENT = "production";
    process.env.PADDLE_LIVE_BILLING_ENABLED = "false";
    process.env.PADDLE_LIVE_API_KEY = "production-test-api-key";
    process.env.PADDLE_LIVE_WEBHOOK_SECRET = "production-test-webhook-signing-secret";
    process.env.VITE_PADDLE_LIVE_CLIENT_TOKEN = "live_browser_token_for_test";

    try {
      const billingConfig = await originalFetch(`${baseUrl}/api/billing/paddle/config`);
      expect(billingConfig.status).toBe(200);
      expect(await billingConfig.json()).toMatchObject({
        enabled: false,
        environment: "production",
        clientToken: null,
      });

      for (const [index, { plan, priceSetting, priceId, visibleHistoryDays, maxWorkspaces }] of monthlyPlans.entries()) {
        const renewalWorkspaceId = `paddle-live-monthly-renewal-${randomUUID()}`;
        const subscriptionId = `sub-paddle-live-monthly-renewal-${randomUUID()}`;
        const customerId = `ctm-paddle-live-monthly-renewal-${randomUUID()}`;
        const eventId = `evt-paddle-live-monthly-renewal-${randomUUID()}`;
        const now = Date.now();
        const periodStartsAt = new Date(now).toISOString();
        const periodEndsAt = new Date(now + 30 * 24 * 60 * 60 * 1_000).toISOString();
        const initialPeriodStartsAt = new Date(now - 30 * 24 * 60 * 60 * 1_000);
        const initialPeriodEndsAt = new Date(now);
        workspaces.push(renewalWorkspaceId);
        renewalEventIds.push(eventId);
        testEventIds.push(eventId);
        process.env[priceSetting] = priceId;

        await db.insert(vendorWatchWorkspacesTable).values({
          id: renewalWorkspaceId,
          name: `Paddle Live monthly ${plan} renewal workspace`,
          createdBy: adminId,
        });
        await db.insert(vendorWatchSubscriptionsTable).values({
          workspaceId: renewalWorkspaceId,
          plan,
          status: "active",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: initialPeriodStartsAt,
          currentPeriodEndsAt: initialPeriodEndsAt,
          lastEventOccurredAt: new Date(now - 300_000),
        });

        const renewalEvent = event(eventId, "subscription.updated", index, {
          id: subscriptionId,
          customer_id: customerId,
          custom_data: { vendorWatchWorkspaceId: renewalWorkspaceId },
          billing_cycle: { interval: "month", frequency: 1 },
          items: [{ price: { id: priceId }, quantity: 1 }],
          current_billing_period: {
            starts_at: periodStartsAt,
            ends_at: periodEndsAt,
          },
          status: "active",
        });
        const renewalResponse = await sendWebhook(renewalEvent);
        expect(renewalResponse.status).toBe(200);
        expect(await renewalResponse.json()).toEqual({ received: true, duplicate: false });

        const [renewedSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, renewalWorkspaceId));
        expect(renewedSubscription).toMatchObject({
          plan,
          status: "active",
          paddleCustomerId: customerId,
          paddleSubscriptionId: subscriptionId,
          paddlePriceId: priceId,
          currentPeriodStartsAt: new Date(periodStartsAt),
          currentPeriodEndsAt: new Date(periodEndsAt),
          lastEventOccurredAt: new Date(renewalEvent.occurred_at),
        });
        expect(await getWorkspaceEntitlements(renewalWorkspaceId)).toMatchObject({
          plan,
          maxMonitoredProviders: 5,
          visibleHistoryDays,
          maxWorkspaces,
          urgentAlerts: true,
          slackAlerts: true,
        });
        expect(await hasWorkspaceFeature(renewalWorkspaceId, "slack")).toBe(true);
        expect(await hasWorkspaceFeature(renewalWorkspaceId, "urgent_alerts")).toBe(true);

        const [storedEvent] = await db.select().from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, eventId));
        expect(storedEvent).toMatchObject({ disposition: "applied", ignoreReason: null });
      }
    } finally {
      for (const [key, value] of Object.entries(configuredValues)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (renewalEventIds.length > 0) {
        await db.delete(vendorWatchPaddleEventsTable)
          .where(inArray(vendorWatchPaddleEventsTable.eventId, renewalEventIds));
      }
      if (workspaces.length > 0) {
        await db.delete(vendorWatchSubscriptionsTable)
          .where(inArray(vendorWatchSubscriptionsTable.workspaceId, workspaces));
        await db.delete(vendorWatchWorkspacesTable)
          .where(inArray(vendorWatchWorkspacesTable.id, workspaces));
      }
    }
  });

  it("lets workspace admins recover late-configured Paddle prices without replaying over newer subscriptions", async () => {
    const recoveryWorkspaceId = `paddle-recovery-${randomUUID()}`;
    const recoveryAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    const latePriceId = "pri_late_configured_recovery";
    const originalTeamPrice = process.env.PADDLE_TEAM_PRICE_ID;
    const firstEventId = `evt-paddle-recovery-${randomUUID()}`;
    const secondEventId = `evt-paddle-recovery-stale-${randomUUID()}`;
    testEventIds.push(firstEventId, secondEventId);
    const subscriptionData = (subscriptionId: string) => ({
      id: subscriptionId,
      customer_id: `ctm-${recoveryWorkspaceId}`,
      custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
      billing_cycle: { interval: "month", frequency: 1 },
      items: [{ price: { id: latePriceId }, quantity: 1 }],
      current_billing_period: {
        starts_at: new Date(Date.now() - 60_000).toISOString(),
        ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
      },
      status: "active",
      customer_email: "not-needed-for-recovery@example.test",
    });
    const firstEvent = event(
      firstEventId,
      "subscription.created",
      0,
      subscriptionData("sub-late-recovery"),
    );
    const secondEvent = event(
      secondEventId,
      "subscription.created",
      1,
      subscriptionData("sub-stale-recovery"),
    );

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: recoveryWorkspaceId,
        name: "Paddle recovery test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: recoveryWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });

      expect((await sendWebhook(firstEvent)).status).toBe(200);
      const unavailablePriceList = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events`,
        { headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(unavailablePriceList.status).toBe(200);
      expect(unavailablePriceList.headers.get("cache-control")).toBe("no-store");
      const unavailablePriceEvents = await unavailablePriceList.json() as Array<Record<string, unknown>>;
      expect(unavailablePriceEvents).toContainEqual(expect.objectContaining({
        eventId: firstEventId,
        eventType: "subscription.created",
        priceId: latePriceId,
        canRecover: false,
      }));
      const prematureRecovery = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(firstEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(prematureRecovery.status).toBe(409);

      const memberRequest = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events`,
        { headers: { Authorization: `Bearer ${memberToken}` } },
      );
      expect(memberRequest.status).toBe(403);
      const deniedRecovery = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(firstEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${memberToken}` } },
      );
      expect(deniedRecovery.status).toBe(403);

      process.env.PADDLE_TEAM_PRICE_ID = latePriceId;
      const configuredPriceList = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events`,
        { headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(await configuredPriceList.json()).toContainEqual(expect.objectContaining({
        eventId: firstEventId,
        canRecover: true,
      }));

      const recovered = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(firstEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual({ eventId: firstEventId, outcome: "applied" });
      const [appliedSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(appliedSubscription).toMatchObject({
        plan: "team",
        status: "active",
        paddleSubscriptionId: "sub-late-recovery",
        paddlePriceId: latePriceId,
      });
      const [recoveredEventRecord] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, firstEventId));
      expect(recoveredEventRecord).toMatchObject({
        disposition: "applied",
        ignoreReason: null,
        eventData: expect.not.objectContaining({ customer_email: expect.anything() }),
      });

      const duplicateRecovery = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(firstEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(duplicateRecovery.status).toBe(404);

      process.env.PADDLE_TEAM_PRICE_ID = originalTeamPrice ?? "";
      expect((await sendWebhook(secondEvent)).status).toBe(200);
      process.env.PADDLE_TEAM_PRICE_ID = latePriceId;
      await db.update(vendorWatchSubscriptionsTable)
        .set({
          plan: "team",
          status: "active",
          paddleCustomerId: `ctm-${recoveryWorkspaceId}`,
          paddleSubscriptionId: "sub-current-recovery",
          paddlePriceId: latePriceId,
          lastEventOccurredAt: null,
        })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));

      const supersededRecovery = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(secondEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(supersededRecovery.status).toBe(200);
      expect(await supersededRecovery.json()).toEqual({
        eventId: secondEventId,
        outcome: "superseded",
      });
      const [stillCurrentSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(stillCurrentSubscription?.paddleSubscriptionId).toBe("sub-current-recovery");
      const recoveryAudit = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId),
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
        ));
      expect(recoveryAudit).toHaveLength(2);
      expect(recoveryAudit.map((entry) => entry.metadata.outcome).sort())
        .toEqual(["applied", "superseded"]);
    } finally {
      if (originalTeamPrice === undefined) delete process.env.PADDLE_TEAM_PRICE_ID;
      else process.env.PADDLE_TEAM_PRICE_ID = originalTeamPrice;
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, recoveryWorkspaceId));
    }
  });

  it("rolls back Paddle recovery when its audit insert fails and allows a later retry", async () => {
    const recoveryWorkspaceId = `paddle-recovery-audit-failure-${randomUUID()}`;
    const recoveryEventId = `evt-paddle-recovery-audit-failure-${randomUUID()}`;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_paddle_recovery_audit_${suffix}`;
    const triggerName = `fail_paddle_recovery_audit_insert_${suffix}`;
    const latePriceId = `pri_late_recovery_audit_${suffix}`;
    const recoveryAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    const originalTeamPrice = process.env.PADDLE_TEAM_PRICE_ID;
    testEventIds.push(recoveryEventId);

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: recoveryWorkspaceId,
        name: "Paddle recovery audit failure test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: recoveryWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: recoveryWorkspaceId,
        plan: "team",
        status: "canceled",
        paddleCustomerId: `ctm-${recoveryWorkspaceId}`,
        paddleSubscriptionId: `sub-canceled-${suffix}`,
        paddlePriceId: "pri_team_monthly_sandbox",
      });
      const [subscriptionBeforeFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionBeforeFailure).toBeDefined();

      expect((await sendWebhook(event(
        recoveryEventId,
        "subscription.created",
        0,
        {
          id: `sub-${suffix}`,
          customer_id: `ctm-${recoveryWorkspaceId}`,
          custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
          billing_cycle: { interval: "month", frequency: 1 },
          items: [{ price: { id: latePriceId }, quantity: 1 }],
          current_billing_period: {
            starts_at: new Date(Date.now() - 60_000).toISOString(),
            ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          },
          status: "active",
        },
      ))).status).toBe(200);

      process.env.PADDLE_TEAM_PRICE_ID = latePriceId;
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.action = 'billing.paddle_event_recovery'
            AND NEW.target_id = '${recoveryEventId}' THEN
            RAISE EXCEPTION 'forced Paddle recovery audit failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE INSERT ON vendor_watch_admin_audit_logs
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      const failedRecovery = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(failedRecovery.status).toBe(500);
      expect(failedRecovery.headers.get("cache-control")).toBe("no-store");

      const [subscriptionAfterFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionAfterFailure).toEqual(subscriptionBeforeFailure);
      expect(await getWorkspaceEntitlements(recoveryWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });
      const [eventAfterFailure] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(eventAfterFailure).toMatchObject({
        disposition: "ignored",
        ignoreReason: "unconfigured_price",
      });
      const auditsAfterFailure = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(auditsAfterFailure).toHaveLength(0);

      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_admin_audit_logs`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));

      const retry = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ eventId: recoveryEventId, outcome: "applied" });

      const [recoveredSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(recoveredSubscription).toMatchObject({
        plan: "team",
        status: "active",
        paddleSubscriptionId: `sub-${suffix}`,
        paddlePriceId: latePriceId,
      });
      const [recoveredEvent] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(recoveredEvent).toMatchObject({
        disposition: "applied",
        ignoreReason: null,
      });
      const recoveryAudits = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(recoveryAudits).toHaveLength(1);
      expect(recoveryAudits[0]?.metadata).toMatchObject({ outcome: "applied" });
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_admin_audit_logs`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      if (originalTeamPrice === undefined) delete process.env.PADDLE_TEAM_PRICE_ID;
      else process.env.PADDLE_TEAM_PRICE_ID = originalTeamPrice;
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, recoveryWorkspaceId));
    }
  });

  it("rolls back superseded Paddle recovery when its final audit update fails and allows a later retry", async () => {
    const recoveryWorkspaceId = `paddle-recovery-superseded-audit-update-failure-${randomUUID()}`;
    const recoveryEventId = `evt-paddle-recovery-superseded-audit-update-failure-${randomUUID()}`;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_paddle_recovery_audit_update_${suffix}`;
    const triggerName = `fail_paddle_recovery_audit_final_update_${suffix}`;
    const latePriceId = `pri_late_recovery_audit_update_${suffix}`;
    const subscriptionId = `sub-${suffix}`;
    const currentSubscriptionId = `sub-current-${suffix}`;
    const recoveryAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    const originalTeamPrice = process.env.PADDLE_TEAM_PRICE_ID;
    testEventIds.push(recoveryEventId);

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: recoveryWorkspaceId,
        name: "Paddle recovery audit update failure test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: recoveryWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: recoveryWorkspaceId,
        plan: "team",
        status: "active",
        paddleCustomerId: `ctm-${recoveryWorkspaceId}`,
        paddleSubscriptionId: currentSubscriptionId,
        paddlePriceId: "pri_team_monthly_sandbox",
      });
      const [subscriptionBeforeFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionBeforeFailure).toBeDefined();
      const entitlementsBeforeFailure = await getWorkspaceEntitlements(recoveryWorkspaceId);

      expect((await sendWebhook(event(
        recoveryEventId,
        "subscription.created",
        0,
        {
          id: subscriptionId,
          customer_id: `ctm-${recoveryWorkspaceId}`,
          custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
          billing_cycle: { interval: "month", frequency: 1 },
          items: [{ price: { id: latePriceId }, quantity: 1 }],
          current_billing_period: {
            starts_at: new Date(Date.now() - 60_000).toISOString(),
            ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          },
          status: "active",
        },
      ))).status).toBe(200);
      const [eventBeforeFailure] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(eventBeforeFailure).toMatchObject({
        disposition: "ignored",
        ignoreReason: "unconfigured_price",
      });

      process.env.PADDLE_TEAM_PRICE_ID = latePriceId;
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.action = 'billing.paddle_event_recovery'
            AND NEW.target_id = '${recoveryEventId}'
            AND NEW.metadata->>'outcome' = 'superseded' THEN
            RETURN NULL;
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON vendor_watch_admin_audit_logs
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      const failedRecovery = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(failedRecovery.status).toBe(500);
      expect(failedRecovery.headers.get("cache-control")).toBe("no-store");

      const [subscriptionAfterFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionAfterFailure).toEqual(subscriptionBeforeFailure);
      expect(await getWorkspaceEntitlements(recoveryWorkspaceId)).toEqual(entitlementsBeforeFailure);
      const [eventAfterFailure] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(eventAfterFailure).toMatchObject({
        disposition: "ignored",
        ignoreReason: "unconfigured_price",
      });
      expect(eventAfterFailure).toEqual(eventBeforeFailure);
      const eligibleEvents = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events`,
        { headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(eligibleEvents.status).toBe(200);
      expect(await eligibleEvents.json()).toContainEqual(expect.objectContaining({
        eventId: recoveryEventId,
        canRecover: true,
      }));
      const auditsAfterFailure = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(auditsAfterFailure).toHaveLength(0);

      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_admin_audit_logs`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));

      const retry = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ eventId: recoveryEventId, outcome: "superseded" });

      const [recoveredSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(recoveredSubscription).toMatchObject({
        paddleSubscriptionId: currentSubscriptionId,
        status: "active",
      });
      const [recoveredEvent] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(recoveredEvent).toMatchObject({
        disposition: "ignored",
        ignoreReason: null,
      });
      const recoveryAudits = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(recoveryAudits).toHaveLength(1);
      expect(recoveryAudits[0]?.metadata).toMatchObject({ outcome: "superseded" });
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_admin_audit_logs`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      if (originalTeamPrice === undefined) delete process.env.PADDLE_TEAM_PRICE_ID;
      else process.env.PADDLE_TEAM_PRICE_ID = originalTeamPrice;
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, recoveryWorkspaceId));
    }
  });

  it("preserves a canceled Paddle event date when a retry overlaps a failed audit update", async () => {
    const recoveryWorkspaceId = `paddle-canceled-audit-update-failure-${randomUUID()}`;
    const recoveryEventId = `evt-paddle-canceled-audit-update-failure-${randomUUID()}`;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_paddle_canceled_audit_update_${suffix}`;
    const triggerName = `fail_paddle_canceled_audit_final_update_${suffix}`;
    const failureSequenceName = `fail_paddle_canceled_audit_once_${suffix}`;
    const advisoryLockName = `paddle-canceled-recovery-audit-${suffix}`;
    const subscriptionId = `sub-${suffix}`;
    const customerId = `ctm-${recoveryWorkspaceId}`;
    const latePriceId = `pri_late_canceled_audit_update_${suffix}`;
    const canceledAt = "2026-11-30T11:30:00.000Z";
    const currentPeriodStartsAt = "2026-11-01T00:00:00.000Z";
    const currentPeriodEndsAt = "2026-12-01T00:00:00.000Z";
    const recoveryAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    const originalTeamPrice = process.env.PADDLE_TEAM_PRICE_ID;
    let failedRecoveryRequest: Promise<Response> | null = null;
    let retryRequest: Promise<Response> | null = null;
    testEventIds.push(recoveryEventId);

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: recoveryWorkspaceId,
        name: "Paddle canceled audit update failure test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: recoveryWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: recoveryWorkspaceId,
        plan: "team",
        status: "active",
        paddleCustomerId: customerId,
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: "pri_team_monthly_sandbox",
        currentPeriodStartsAt: new Date(currentPeriodStartsAt),
        currentPeriodEndsAt: new Date(currentPeriodEndsAt),
        cancelAtPeriodEnd: false,
        canceledAt: null,
      });
      const [subscriptionBeforeFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionBeforeFailure).toBeDefined();

      const cancellationEvent = event(recoveryEventId, "subscription.canceled", 0, {
        id: subscriptionId,
        customer_id: customerId,
        custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        items: [{ price: { id: latePriceId }, quantity: 1 }],
        current_billing_period: {
          starts_at: currentPeriodStartsAt,
          ends_at: currentPeriodEndsAt,
        },
        status: "canceled",
        canceled_at: canceledAt,
      });
      expect((await sendWebhook(cancellationEvent)).status).toBe(200);
      const [eventBeforeFailure] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(eventBeforeFailure).toMatchObject({
        disposition: "ignored",
        ignoreReason: "unconfigured_price",
        eventData: { canceled_at: canceledAt },
      });

      process.env.PADDLE_TEAM_PRICE_ID = latePriceId;
      await db.execute(sql.raw(`CREATE SEQUENCE ${failureSequenceName} START WITH 1`));
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.action = 'billing.paddle_event_recovery'
            AND NEW.target_id = '${recoveryEventId}'
            AND NEW.metadata->>'outcome' = 'applied' THEN
            PERFORM pg_advisory_xact_lock(hashtext('${advisoryLockName}'));
            IF nextval('${failureSequenceName}') = 1 THEN
              RETURN NULL;
            END IF;
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON vendor_watch_admin_audit_logs
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      await db.transaction(async (transaction) => {
        await transaction.execute(sql`
          select pg_advisory_xact_lock(hashtext(${advisoryLockName}))
        `);
        failedRecoveryRequest = originalFetch(
          `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
          { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
        );
        await waitForPaddleRecoveryAuditUpdateLockWait();
        retryRequest = originalFetch(
          `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
          { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
        );
        await waitForPaddleRecoveryLockWait(1);
      });

      const [failedRecovery, retry] = await Promise.all([
        failedRecoveryRequest!,
        retryRequest!,
      ]);
      expect(failedRecovery.status).toBe(500);
      expect(failedRecovery.headers.get("cache-control")).toBe("no-store");
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ eventId: recoveryEventId, outcome: "applied" });

      const [recoveredSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(recoveredSubscription).toMatchObject({
        status: "canceled",
        paddleCustomerId: customerId,
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: latePriceId,
        canceledAt: new Date(canceledAt),
      });
      const [recoveredEvent] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(recoveredEvent).toMatchObject({
        disposition: "applied",
        ignoreReason: null,
        eventData: { canceled_at: canceledAt },
      });
      expect(recoveredEvent?.processedAt).toBeInstanceOf(Date);
      const recoveryAudits = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(recoveryAudits).toHaveLength(1);
      expect(recoveryAudits[0]?.metadata).toMatchObject({
        eventType: "subscription.canceled",
        outcome: "applied",
      });

      const billingSummary = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
        headers: { Authorization: `Bearer ${recoveryAdminToken}` },
      });
      expect(billingSummary.status).toBe(200);
      expect(await billingSummary.json()).toMatchObject({
        workspaceId: recoveryWorkspaceId,
        status: "canceled",
        canceledAt,
      });
    } finally {
      await Promise.allSettled([
        ...(failedRecoveryRequest ? [failedRecoveryRequest] : []),
        ...(retryRequest ? [retryRequest] : []),
      ]);
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_admin_audit_logs`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      await db.execute(sql.raw(`DROP SEQUENCE IF EXISTS ${failureSequenceName}`));
      if (originalTeamPrice === undefined) delete process.env.PADDLE_TEAM_PRICE_ID;
      else process.env.PADDLE_TEAM_PRICE_ID = originalTeamPrice;
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, recoveryWorkspaceId));
    }
  });

  const paddleCancellationRecoveryModes = [
    {
      billingMode: "Sandbox",
      paddleEnvironment: "sandbox",
      priceSetting: "PADDLE_TEAM_PRICE_ID",
      baselinePriceId: "pri_team_monthly_sandbox",
    },
    {
      billingMode: "Live",
      paddleEnvironment: "production",
      priceSetting: "PADDLE_LIVE_TEAM_PRICE_ID",
      baselinePriceId: "pri_team_monthly_production",
    },
  ] as const;

  async function recoverPaddleCancellationFromAnotherWorker({
    paddleEnvironment,
    priceSetting,
    baselinePriceId,
  }: (typeof paddleCancellationRecoveryModes)[number]) {
    const recoveryWorkspaceId = `paddle-canceled-cross-worker-audit-failure-${randomUUID()}`;
    const recoveryEventId = `evt-paddle-canceled-cross-worker-audit-failure-${randomUUID()}`;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_paddle_canceled_worker_audit_${suffix}`;
    const triggerName = `fail_paddle_canceled_worker_audit_update_${suffix}`;
    const failureSequenceName = `fail_paddle_canceled_worker_audit_once_${suffix}`;
    const advisoryLockName = `paddle-canceled-worker-recovery-audit-${suffix}`;
    const subscriptionId = `sub-${suffix}`;
    const customerId = `ctm-${recoveryWorkspaceId}`;
    const latePriceId = `pri_late_canceled_worker_audit_${suffix}`;
    const canceledAt = "2026-11-30T11:30:00.000Z";
    const currentPeriodStartsAt = "2026-11-01T00:00:00.000Z";
    const currentPeriodEndsAt = "2026-12-01T00:00:00.000Z";
    const recoveryAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    const originalPaddleEnvironment = process.env.PADDLE_ENVIRONMENT;
    const originalLiveBillingEnabled = process.env.PADDLE_LIVE_BILLING_ENABLED;
    const originalRecoveryPrice = process.env[priceSetting];
    const gateServer = createServer((_request, response) => {
      response.writeHead(404).end();
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;
    const workers: { child: ChildProcess; baseUrl: string }[] = [];
    const workerRequests: Promise<Response>[] = [];
    testEventIds.push(recoveryEventId);

    try {
      process.env.PADDLE_ENVIRONMENT = paddleEnvironment;
      if (paddleEnvironment === "production") {
        process.env.PADDLE_LIVE_BILLING_ENABLED = "false";
      }
      await db.insert(vendorWatchWorkspacesTable).values({
        id: recoveryWorkspaceId,
        name: "Paddle canceled cross-worker audit failure test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: recoveryWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: recoveryWorkspaceId,
        plan: "team",
        status: "active",
        paddleCustomerId: customerId,
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: baselinePriceId,
        currentPeriodStartsAt: new Date(currentPeriodStartsAt),
        currentPeriodEndsAt: new Date(currentPeriodEndsAt),
        cancelAtPeriodEnd: false,
        canceledAt: null,
      });
      const [subscriptionBeforeFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionBeforeFailure).toBeDefined();

      const cancellationEvent = event(recoveryEventId, "subscription.canceled", 0, {
        id: subscriptionId,
        customer_id: customerId,
        custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        items: [{ price: { id: latePriceId }, quantity: 1 }],
        current_billing_period: {
          starts_at: currentPeriodStartsAt,
          ends_at: currentPeriodEndsAt,
        },
        status: "canceled",
        canceled_at: canceledAt,
      });
      expect((await sendWebhook(cancellationEvent)).status).toBe(200);
      const [eventBeforeFailure] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(eventBeforeFailure).toMatchObject({
        disposition: "ignored",
        ignoreReason: "unconfigured_price",
        eventData: { canceled_at: canceledAt },
      });

      process.env[priceSetting] = latePriceId;
      await db.execute(sql.raw(`CREATE SEQUENCE ${failureSequenceName} START WITH 1`));
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.action = 'billing.paddle_event_recovery'
            AND NEW.target_id = '${recoveryEventId}'
            AND NEW.metadata->>'outcome' = 'applied' THEN
            PERFORM pg_advisory_xact_lock(hashtext('${advisoryLockName}'));
            IF nextval('${failureSequenceName}') = 1 THEN
              RETURN NULL;
            END IF;
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON vendor_watch_admin_audit_logs
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      workers.push(await startPaddleApiWorker(gateUrl));
      workers.push(await startPaddleApiWorker(gateUrl));
      expect(workers[0]?.child.pid).not.toBe(workers[1]?.child.pid);

      await db.transaction(async (transaction) => {
        await transaction.execute(sql`
          select pg_advisory_xact_lock(hashtext(${advisoryLockName}))
        `);
        const firstRecovery = fetch(
          `${workers[0]!.baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
          { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
        );
        workerRequests.push(firstRecovery);
        await waitForPaddleRecoveryAuditUpdateLockWait();
        const retry = fetch(
          `${workers[1]!.baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
          { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
        );
        workerRequests.push(retry);
        await waitForPaddleRecoveryLockWait(1);
      });

      const [failedRecovery, retry] = await Promise.all(workerRequests);
      expect(failedRecovery.status).toBe(500);
      expect(failedRecovery.headers.get("cache-control")).toBe("no-store");
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ eventId: recoveryEventId, outcome: "applied" });

      const [recoveredSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(recoveredSubscription).toMatchObject({
        status: "canceled",
        paddleCustomerId: customerId,
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: latePriceId,
        canceledAt: new Date(canceledAt),
      });
      const [recoveredEvent] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(recoveredEvent).toMatchObject({
        disposition: "applied",
        ignoreReason: null,
        eventData: { canceled_at: canceledAt },
      });
      expect(recoveredEvent?.processedAt).toBeInstanceOf(Date);
      const recoveryAudits = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(recoveryAudits).toHaveLength(1);
      expect(recoveryAudits[0]?.metadata).toMatchObject({
        eventType: "subscription.canceled",
        outcome: "applied",
      });

      const billingSummary = await originalFetch(`${baseUrl}/api/billing/paddle/summary`, {
        headers: { Authorization: `Bearer ${recoveryAdminToken}` },
      });
      expect(billingSummary.status).toBe(200);
      expect(await billingSummary.json()).toMatchObject({
        workspaceId: recoveryWorkspaceId,
        status: "canceled",
        canceledAt,
      });
    } finally {
      await Promise.allSettled(workerRequests);
      await Promise.all(workers.map((worker) => stopPaddleApiWorker(worker.child)));
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_admin_audit_logs`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      await db.execute(sql.raw(`DROP SEQUENCE IF EXISTS ${failureSequenceName}`));
      if (originalRecoveryPrice === undefined) delete process.env[priceSetting];
      else process.env[priceSetting] = originalRecoveryPrice;
      if (originalPaddleEnvironment === undefined) delete process.env.PADDLE_ENVIRONMENT;
      else process.env.PADDLE_ENVIRONMENT = originalPaddleEnvironment;
      if (originalLiveBillingEnabled === undefined) delete process.env.PADDLE_LIVE_BILLING_ENABLED;
      else process.env.PADDLE_LIVE_BILLING_ENABLED = originalLiveBillingEnabled;
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, recoveryWorkspaceId));
      await new Promise<void>((resolve, reject) => {
        gateServer.close((error) => error ? reject(error) : resolve());
      });
    }
  }

  it.each(paddleCancellationRecoveryModes)(
    "$billingMode: preserves a canceled Paddle event date when another API worker retries recovery",
    recoverPaddleCancellationFromAnotherWorker,
    60_000,
  );

  it("rolls back Paddle recovery when saving the applied event state fails and allows a later retry", async () => {
    const recoveryWorkspaceId = `paddle-recovery-event-failure-${randomUUID()}`;
    const recoveryEventId = `evt-paddle-recovery-event-failure-${randomUUID()}`;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_paddle_recovery_event_${suffix}`;
    const triggerName = `fail_paddle_recovery_event_update_${suffix}`;
    const latePriceId = `pri_late_recovery_event_${suffix}`;
    const subscriptionId = `sub-${suffix}`;
    const recoveryAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    const originalTeamPrice = process.env.PADDLE_TEAM_PRICE_ID;
    testEventIds.push(recoveryEventId);

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: recoveryWorkspaceId,
        name: "Paddle recovery event failure test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: recoveryWorkspaceId,
        userId: adminId,
        role: "admin",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: recoveryWorkspaceId,
        plan: "team",
        status: "canceled",
        paddleCustomerId: `ctm-${recoveryWorkspaceId}`,
        paddleSubscriptionId: `sub-canceled-${suffix}`,
        paddlePriceId: "pri_team_monthly_sandbox",
      });
      const [subscriptionBeforeFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionBeforeFailure).toBeDefined();
      expect(await getWorkspaceEntitlements(recoveryWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });

      expect((await sendWebhook(event(
        recoveryEventId,
        "subscription.created",
        0,
        {
          id: subscriptionId,
          customer_id: `ctm-${recoveryWorkspaceId}`,
          custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
          billing_cycle: { interval: "month", frequency: 1 },
          items: [{ price: { id: latePriceId }, quantity: 1 }],
          current_billing_period: {
            starts_at: new Date(Date.now() - 60_000).toISOString(),
            ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          },
          status: "active",
        },
      ))).status).toBe(200);

      process.env.PADDLE_TEAM_PRICE_ID = latePriceId;
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.event_id = '${recoveryEventId}'
            AND NEW.disposition = 'applied' THEN
            RAISE EXCEPTION 'forced Paddle applied-state persistence failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON vendor_watch_paddle_events
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      const failedRecovery = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(failedRecovery.status).toBe(500);
      expect(failedRecovery.headers.get("cache-control")).toBe("no-store");

      const [subscriptionAfterFailure] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(subscriptionAfterFailure).toEqual(subscriptionBeforeFailure);
      expect(await getWorkspaceEntitlements(recoveryWorkspaceId)).toMatchObject({
        plan: "starter",
        urgentAlerts: false,
        slackAlerts: false,
      });
      const [eventAfterFailure] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(eventAfterFailure).toMatchObject({
        disposition: "ignored",
        ignoreReason: "unconfigured_price",
      });
      const auditsAfterFailure = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(auditsAfterFailure).toHaveLength(0);

      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_paddle_events`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));

      const retry = await originalFetch(
        `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
        { method: "POST", headers: { Authorization: `Bearer ${recoveryAdminToken}` } },
      );
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ eventId: recoveryEventId, outcome: "applied" });

      const [recoveredSubscription] = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(recoveredSubscription).toMatchObject({
        plan: "team",
        status: "active",
        paddleSubscriptionId: subscriptionId,
        paddlePriceId: latePriceId,
      });
      const [recoveredEvent] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(recoveredEvent).toMatchObject({
        disposition: "applied",
        ignoreReason: null,
      });
      const recoveryAudits = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(recoveryAudits).toHaveLength(1);
      expect(recoveryAudits[0]?.metadata).toMatchObject({ outcome: "applied" });
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_paddle_events`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      if (originalTeamPrice === undefined) delete process.env.PADDLE_TEAM_PRICE_ID;
      else process.env.PADDLE_TEAM_PRICE_ID = originalTeamPrice;
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, recoveryWorkspaceId));
    }
  });

  it("allows only one of two admins to recover the same Paddle event", async () => {
    const recoveryWorkspaceId = `paddle-recovery-race-${randomUUID()}`;
    const recoveryEventId = `evt-paddle-recovery-race-${randomUUID()}`;
    const recoveryPriceId = `pri_late_configured_race_${randomUUID()}`;
    const recoveredSubscriptionId = `sub-recovery-race-${randomUUID()}`;
    const originalTeamPrice = process.env.PADDLE_TEAM_PRICE_ID;
    const firstAdminToken = createVendorWatchSessionToken({
      id: adminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    const secondAdminToken = createVendorWatchSessionToken({
      id: concurrentAdminId,
      workspaceId: recoveryWorkspaceId,
      role: "admin",
    });
    testEventIds.push(recoveryEventId);

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: recoveryWorkspaceId,
        name: "Paddle concurrent recovery test workspace",
        createdBy: adminId,
      });
      await db.insert(vendorWatchMembersTable).values([
        { workspaceId: recoveryWorkspaceId, userId: adminId, role: "admin", status: "active" },
        {
          workspaceId: recoveryWorkspaceId,
          userId: concurrentAdminId,
          role: "admin",
          status: "active",
        },
      ]);

      expect((await sendWebhook(event(recoveryEventId, "subscription.created", 0, {
        id: recoveredSubscriptionId,
        customer_id: `ctm-${recoveryWorkspaceId}`,
        custom_data: { vendorWatchWorkspaceId: recoveryWorkspaceId },
        billing_cycle: { interval: "month", frequency: 1 },
        items: [{ price: { id: recoveryPriceId }, quantity: 1 }],
        current_billing_period: {
          starts_at: new Date(Date.now() - 60_000).toISOString(),
          ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
        },
        status: "active",
      }))).status).toBe(200);
      process.env.PADDLE_TEAM_PRICE_ID = recoveryPriceId;

      const recoveryRequests: Promise<Response>[] = [];
      await db.transaction(async (transaction) => {
        await transaction.select({ eventId: vendorWatchPaddleEventsTable.eventId })
          .from(vendorWatchPaddleEventsTable)
          .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId))
          .for("update");

        recoveryRequests.push(
          originalFetch(
            `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
            { method: "POST", headers: { Authorization: `Bearer ${firstAdminToken}` } },
          ),
          originalFetch(
            `${baseUrl}/api/billing/paddle/ignored-events/${encodeURIComponent(recoveryEventId)}/recover`,
            { method: "POST", headers: { Authorization: `Bearer ${secondAdminToken}` } },
          ),
        );
        await waitForPaddleRecoveryLockWait(2);
      });

      const recoveryResults = await Promise.all(recoveryRequests.map(async (request) => {
        const response = await request;
        return { status: response.status, body: await response.json() };
      }));
      expect(recoveryResults.map((result) => result.status).sort()).toEqual([200, 409]);
      expect(recoveryResults).toContainEqual({
        status: 200,
        body: { eventId: recoveryEventId, outcome: "applied" },
      });
      expect(recoveryResults).toContainEqual({
        status: 409,
        body: { error: "This Paddle event is no longer eligible for recovery." },
      });

      const recoveredSubscriptions = await db.select().from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      expect(recoveredSubscriptions).toHaveLength(1);
      expect(recoveredSubscriptions[0]).toMatchObject({
        plan: "team",
        status: "active",
        paddleSubscriptionId: recoveredSubscriptionId,
        paddlePriceId: recoveryPriceId,
      });
      const recoveryAudit = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId),
          eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
          eq(vendorWatchAdminAuditLogsTable.targetId, recoveryEventId),
        ));
      expect(recoveryAudit).toHaveLength(1);
      expect(recoveryAudit[0]?.metadata).toMatchObject({ outcome: "applied" });
      const [recoveredEvent] = await db.select().from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, recoveryEventId));
      expect(recoveredEvent).toMatchObject({
        disposition: "applied",
        ignoreReason: null,
      });
    } finally {
      if (originalTeamPrice === undefined) delete process.env.PADDLE_TEAM_PRICE_ID;
      else process.env.PADDLE_TEAM_PRICE_ID = originalTeamPrice;
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, recoveryWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, recoveryWorkspaceId));
    }
  });
});
