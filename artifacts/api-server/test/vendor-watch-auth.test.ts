import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import express from "express";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  CreateAdminScanBody,
  GetNotificationCenterResponse,
  UpdatePlatformSourceBody,
} from "@workspace/api-zod";
import {
  createDatabaseClient,
  db,
  aiProviderSettingsTable,
  changesTable,
  changeImpactHistoryTable,
  changeImpactsTable,
  exposureProfilesTable,
  impactedServicesTable,
  notificationDeliveriesTable,
  notificationPreferencesTable,
  productAnnouncementDismissalsTable,
  productAnnouncementsTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorSourcesTable,
  sourceSnapshotsTable,
  vendorsTable,
  vendorStatusIncidentsTable,
  vendorWatchAdminAuditLogsTable,
  vendorWatchFeedbackTable,
  vendorWatchGoogleIdentitiesTable,
  vendorWatchMembersTable,
  vendorWatchPlatformUserSuspensionsTable,
  vendorWatchSubscriptionsTable,
  vendorWatchScanRunsTable,
  vendorWatchWorkspacesTable,
  workspaceExposureProfilesTable,
} from "@workspace/db";
import {
  VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE,
  VENDOR_WATCH_SESSION_COOKIE,
  createVendorWatchSessionToken,
  isConfiguredAdminClerkUser,
  rateLimitVendorWatchAnalysis,
  requireVendorWatchAdmin,
  requireVendorWatchAuth,
  verifyVendorWatchSessionToken,
} from "../src/lib/vendor-watch-auth";
import * as vendorWatchAnalysis from "../src/lib/vendor-watch-analysis";
import {
  backfillLegacyNotificationDeliveries,
  getNotificationCenter,
  maybeSendScheduledWeeklyDigest,
  quarantineNotificationDelivery,
  queueUrgentAlert,
  retryNotificationDelivery,
  retryFailedNotificationDeliveries,
  runNotificationSchedulerCycle,
  sendNotificationTestEmail,
} from "../src/lib/vendor-watch-notifications";
import { tryAcquireWorkspaceScanLock } from "../src/lib/vendor-watch-collector";

const notificationProxy = vi.hoisted(() =>
  vi.fn().mockImplementation(() => Promise.resolve(new Response(
    JSON.stringify({ id: "test-message-id" }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  ))),
);

const clerkUserLookup = vi.hoisted(() =>
  vi.fn(async (id: string) => ({ id, emailAddresses: [] })),
);

vi.mock("@clerk/express", () => ({
  clerkClient: { users: { getUser: clerkUserLookup } },
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy = notificationProxy;
    createProxyFetch = () => notificationProxy;
  },
}));

const originalSessionSecret = process.env.SESSION_SECRET;
const originalAllowedOrigins = process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
const originalRateLimit = process.env.VENDOR_WATCH_ANALYSIS_RATE_LIMIT;
const originalRateWindow = process.env.VENDOR_WATCH_ANALYSIS_RATE_WINDOW_SECONDS;
const originalAllowedClerkUserIds = process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS;
const originalAdminEmails = process.env.VENDOR_WATCH_ADMIN_EMAILS;
const originalPlatformAdminEmails = process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
const originalPlatformAdminIds = process.env.VENDOR_WATCH_PLATFORM_ADMIN_CLERK_USER_IDS;
let app: express.Express;
const feedbackTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const feedbackMessagePrefix = `API feedback test ${feedbackTestRunId}`;
const feedbackAdminId = `feedback-admin-${feedbackTestRunId}`;
const feedbackMemberId = `feedback-member-${feedbackTestRunId}`;
const adminScopeTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const adminScopeWorkspaceId = `admin-scope-a-${adminScopeTestRunId}`;
const foreignScopeWorkspaceId = `admin-scope-b-${adminScopeTestRunId}`;
const adminScopeAdminId = `admin-scope-admin-${adminScopeTestRunId}`;
const adminScopeMemberId = `admin-scope-member-${adminScopeTestRunId}`;
const schedulerTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const schedulerWorkspaceA = `scheduler-a-${schedulerTestRunId}`;
const schedulerWorkspaceB = `scheduler-b-${schedulerTestRunId}`;
const backfillRaceTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const backfillRaceWorkspace = `backfill-race-${backfillRaceTestRunId}`;
let backfillRaceVendorIds: number[] = [];
const crossInstanceTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const crossInstanceWorkspace = `cross-instance-${crossInstanceTestRunId}`;
let crossInstanceVendorIds: number[] = [];
const digestRaceTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const digestRaceWorkspace = `digest-race-${digestRaceTestRunId}`;
const failedAnalysisTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const failedAnalysisWorkspace = `failed-analysis-${failedAnalysisTestRunId}`;
let failedAnalysisVendorIds: number[] = [];
const adminRetryTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const adminRetryWorkspace = `admin-retry-${adminRetryTestRunId}`;
const adminRetryAdminId = `admin-retry-admin-${adminRetryTestRunId}`;
let adminRetryVendorIds: number[] = [];
const retryTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const retryWorkspace = `retry-a-${retryTestRunId}`;
const retryForeignWorkspace = `retry-b-${retryTestRunId}`;
let retryVendorIds: number[] = [];
const repairTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const repairWorkspace = `repair-${repairTestRunId}`;
const repairForeignWorkspace = `repair-foreign-${repairTestRunId}`;
const repairAdminId = `repair-admin-${repairTestRunId}`;
let repairVendorIds: number[] = [];
const backfillBatchTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const backfillBatchWorkspace = `backfill-batch-${backfillBatchTestRunId}`;
let backfillBatchVendorIds: number[] = [];
const backfillFailureTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const backfillFailureWorkspace = `backfill-failure-${backfillFailureTestRunId}`;
const scanLockTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const scanLockWorkspace = `scan-lock-${scanLockTestRunId}`;
const emailSettingsTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const emailSettingsWorkspace = `email-settings-${emailSettingsTestRunId}`;
const timezoneSettingsTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const timezoneSettingsWorkspace = `timezone-settings-${timezoneSettingsTestRunId}`;
const timezoneSettingsAdminId = `timezone-settings-admin-${timezoneSettingsTestRunId}`;
const timezoneSettingsFailureWorkspace = `timezone-settings-failure-${timezoneSettingsTestRunId}`;
const timezoneSettingsFailureAdminId = `timezone-settings-failure-admin-${timezoneSettingsTestRunId}`;
const aiSettingsTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const aiSettingsWorkspace = `ai-settings-${aiSettingsTestRunId}`;
const aiRoutingAuditTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const aiRoutingAuditWorkspace = `ai-routing-audit-${aiRoutingAuditTestRunId}`;
const aiRoutingAuditFailureWorkspace = `ai-routing-audit-failure-${aiRoutingAuditTestRunId}`;
const aiRoutingAuditAdminId = `ai-routing-audit-admin-${aiRoutingAuditTestRunId}`;
const aiPrivacyTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const aiPrivacyWorkspace = `ai-privacy-${aiPrivacyTestRunId}`;
const aiPrivacyMemberId = `ai-privacy-member-${aiPrivacyTestRunId}`;
const aiPrivacyAdminId = `ai-privacy-admin-${aiPrivacyTestRunId}`;
let aiPrivacyVendorId: number | null = null;
const legacyMonitoringTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const legacyMonitoringWorkspace = `legacy-monitoring-${legacyMonitoringTestRunId}`;

async function startServer(handler: express.Express): Promise<{
  baseUrl: string;
  server: Server;
}> {
  const server = handler.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, server };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function waitForBlockedNotificationBackfill(minimumBlockedLocks = 1): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await db.execute(sql`
      select count(*)::int as count
      from pg_locks
      where not granted
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) >= minimumBlockedLocks) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(
    `Timed out waiting for ${minimumBlockedLocks} notification lock wait(s)`,
  );
}

async function waitForBlockedAdvisoryLock(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await db.execute(sql`
      select count(*)::int as count
      from pg_locks
      where locktype = 'advisory'
        and not granted
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) >= 1) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the competing weekly digest worker");
}

beforeAll(async () => {
  process.env.SESSION_SECRET = "test-session-secret-at-least-32-characters";
  process.env.VENDOR_WATCH_ALLOWED_ORIGINS = "https://approved.vendor-watch.test";
  app = (await import("../src/app")).default;
  await db.insert(vendorWatchWorkspacesTable).values([
    { id: retryWorkspace, name: "Retry entitlement fixture", createdBy: "test" },
    { id: adminRetryWorkspace, name: "Admin retry entitlement fixture", createdBy: "test" },
    { id: repairWorkspace, name: "Repair entitlement fixture", createdBy: "test" },
  ]);
  await db.insert(vendorWatchSubscriptionsTable).values([
    {
      workspaceId: retryWorkspace,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-retry-${retryTestRunId}`,
      currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
    },
    {
      workspaceId: adminRetryWorkspace,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-admin-retry-${adminRetryTestRunId}`,
      currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
    },
    {
      workspaceId: repairWorkspace,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-repair-${repairTestRunId}`,
      currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
    },
  ]);
});

beforeEach(() => {
  process.env.VENDOR_WATCH_ANALYSIS_RATE_LIMIT = "3";
  process.env.VENDOR_WATCH_ANALYSIS_RATE_WINDOW_SECONDS = "900";
  if (originalAllowedClerkUserIds === undefined) delete process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS;
  else process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS = originalAllowedClerkUserIds;
  if (originalAdminEmails === undefined) delete process.env.VENDOR_WATCH_ADMIN_EMAILS;
  else process.env.VENDOR_WATCH_ADMIN_EMAILS = originalAdminEmails;
  if (originalPlatformAdminEmails === undefined) delete process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
  else process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = originalPlatformAdminEmails;
  if (originalPlatformAdminIds === undefined) delete process.env.VENDOR_WATCH_PLATFORM_ADMIN_CLERK_USER_IDS;
  else process.env.VENDOR_WATCH_PLATFORM_ADMIN_CLERK_USER_IDS = originalPlatformAdminIds;
});

afterAll(async () => {
  await db.delete(vendorWatchSubscriptionsTable)
    .where(inArray(vendorWatchSubscriptionsTable.workspaceId, [
      retryWorkspace,
      adminRetryWorkspace,
      repairWorkspace,
    ]));
  await db.delete(aiProviderSettingsTable)
    .where(inArray(aiProviderSettingsTable.workspaceId, [
      aiSettingsWorkspace,
      aiRoutingAuditWorkspace,
      aiRoutingAuditFailureWorkspace,
    ]));
  await db.delete(vendorWatchAdminAuditLogsTable)
    .where(inArray(vendorWatchAdminAuditLogsTable.workspaceId, [
      aiRoutingAuditWorkspace,
      aiRoutingAuditFailureWorkspace,
    ]));
  await db.delete(notificationDeliveriesTable)
    .where(inArray(notificationDeliveriesTable.workspaceId, [
      adminScopeWorkspaceId,
      foreignScopeWorkspaceId,
      retryWorkspace,
      retryForeignWorkspace,
      repairWorkspace,
      repairForeignWorkspace,
       backfillRaceWorkspace,
       crossInstanceWorkspace,
       digestRaceWorkspace,
       failedAnalysisWorkspace,
       adminRetryWorkspace,
       backfillBatchWorkspace,
       backfillFailureWorkspace,
       emailSettingsWorkspace,
       timezoneSettingsWorkspace,
       timezoneSettingsFailureWorkspace,
    ]));
  await db.delete(notificationPreferencesTable)
    .where(inArray(notificationPreferencesTable.workspaceId, [
      adminScopeWorkspaceId,
      foreignScopeWorkspaceId,
      schedulerWorkspaceA,
      schedulerWorkspaceB,
      retryWorkspace,
      retryForeignWorkspace,
      repairWorkspace,
      repairForeignWorkspace,
       backfillRaceWorkspace,
       crossInstanceWorkspace,
       digestRaceWorkspace,
       failedAnalysisWorkspace,
       adminRetryWorkspace,
       backfillBatchWorkspace,
       backfillFailureWorkspace,
       emailSettingsWorkspace,
       timezoneSettingsWorkspace,
       timezoneSettingsFailureWorkspace,
    ]));
  await db.delete(vendorWatchAdminAuditLogsTable)
    .where(inArray(vendorWatchAdminAuditLogsTable.workspaceId, [
      timezoneSettingsWorkspace,
      timezoneSettingsFailureWorkspace,
    ]));
  if (retryVendorIds.length > 0) {
    await db.delete(changesTable)
      .where(inArray(changesTable.vendorId, retryVendorIds));
  }
  if (repairVendorIds.length > 0) {
    await db.delete(changesTable)
      .where(inArray(changesTable.vendorId, repairVendorIds));
  }
  if (backfillRaceVendorIds.length > 0) {
    await db.delete(changesTable)
      .where(inArray(changesTable.vendorId, backfillRaceVendorIds));
  }
  if (crossInstanceVendorIds.length > 0) {
    await db.delete(changesTable)
      .where(inArray(changesTable.vendorId, crossInstanceVendorIds));
  }
  if (backfillBatchVendorIds.length > 0) {
    await db.delete(changesTable)
      .where(inArray(changesTable.vendorId, backfillBatchVendorIds));
  }
  if (aiPrivacyVendorId !== null) {
    await db.delete(changesTable)
      .where(eq(changesTable.vendorId, aiPrivacyVendorId));
  }
  await db.delete(vendorWatchMembersTable)
    .where(inArray(vendorWatchMembersTable.workspaceId, [
      schedulerWorkspaceA,
      schedulerWorkspaceB,
      retryWorkspace,
      backfillRaceWorkspace,
      crossInstanceWorkspace,
      digestRaceWorkspace,
      failedAnalysisWorkspace,
      adminRetryWorkspace,
      repairWorkspace,
       backfillBatchWorkspace,
       backfillFailureWorkspace,
      aiPrivacyWorkspace,
    ]));
  await db.delete(vendorWatchScanRunsTable)
    .where(inArray(vendorWatchScanRunsTable.workspaceId, [
      adminScopeWorkspaceId,
      foreignScopeWorkspaceId,
      scanLockWorkspace,
    ]));
  await db.delete(vendorWatchMembersTable)
    .where(like(vendorWatchMembersTable.userId, `admin-scope-%${adminScopeTestRunId}`));
  await db.delete(vendorSourcesTable)
    .where(like(vendorSourcesTable.url, `https://admin-scope-${adminScopeTestRunId}%`));
  await db.delete(vendorsTable)
    .where(inArray(vendorsTable.workspaceId, [
      adminScopeWorkspaceId,
      foreignScopeWorkspaceId,
      retryWorkspace,
      retryForeignWorkspace,
       backfillRaceWorkspace,
      crossInstanceWorkspace,
       backfillBatchWorkspace,
       backfillFailureWorkspace,
       aiPrivacyWorkspace,
    ]));
  await db.delete(vendorWatchAdminAuditLogsTable)
    .where(eq(vendorWatchAdminAuditLogsTable.actorUserId, feedbackAdminId));
  await db.delete(vendorWatchAdminAuditLogsTable)
    .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, adminRetryWorkspace));
  await db.delete(vendorWatchFeedbackTable)
    .where(like(vendorWatchFeedbackTable.message, `${feedbackMessagePrefix}%`));
  await db.delete(vendorWatchWorkspacesTable)
    .where(inArray(vendorWatchWorkspacesTable.id, [
      retryWorkspace,
      adminRetryWorkspace,
      repairWorkspace,
      backfillRaceWorkspace,
    ]));
  if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSessionSecret;
  if (originalAllowedOrigins === undefined) delete process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
  else process.env.VENDOR_WATCH_ALLOWED_ORIGINS = originalAllowedOrigins;
  if (originalRateLimit === undefined) delete process.env.VENDOR_WATCH_ANALYSIS_RATE_LIMIT;
  else process.env.VENDOR_WATCH_ANALYSIS_RATE_LIMIT = originalRateLimit;
  if (originalRateWindow === undefined) delete process.env.VENDOR_WATCH_ANALYSIS_RATE_WINDOW_SECONDS;
  else process.env.VENDOR_WATCH_ANALYSIS_RATE_WINDOW_SECONDS = originalRateWindow;
  if (originalAllowedClerkUserIds === undefined) delete process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS;
  else process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS = originalAllowedClerkUserIds;
  if (originalAdminEmails === undefined) delete process.env.VENDOR_WATCH_ADMIN_EMAILS;
  else process.env.VENDOR_WATCH_ADMIN_EMAILS = originalAdminEmails;
  if (originalPlatformAdminEmails === undefined) delete process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
  else process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = originalPlatformAdminEmails;
  if (originalPlatformAdminIds === undefined) delete process.env.VENDOR_WATCH_PLATFORM_ADMIN_CLERK_USER_IDS;
  else process.env.VENDOR_WATCH_PLATFORM_ADMIN_CLERK_USER_IDS = originalPlatformAdminIds;
});

describe("Vendor Watch sessions", () => {
  it("recognizes only verified Clerk emails in the administrator allowlist", async () => {
    process.env.VENDOR_WATCH_ADMIN_EMAILS = "OWNER@EXAMPLE.COM";

    await expect(
      isConfiguredAdminClerkUser("clerk-owner", async () => ({
        emailAddresses: [
          {
            emailAddress: "owner@example.com",
            verification: { status: "verified" },
          },
        ],
      })),
    ).resolves.toBe(true);

    await expect(
      isConfiguredAdminClerkUser("clerk-unverified", async () => ({
        emailAddresses: [
          {
            emailAddress: "owner@example.com",
            verification: { status: "unverified" },
          },
        ],
      })),
    ).resolves.toBe(false);
  });

  it("keeps the platform operator separate from workspace administrators", async () => {
    const operatorEmail = "platform-operator@example.com";
    const workspaceId = `platform-boundary-${feedbackTestRunId}`;
    const workspaceAdminId = `platform-boundary-admin-${feedbackTestRunId}`;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Platform boundary fixture",
      createdBy: workspaceAdminId,
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId,
      userId: workspaceAdminId,
      role: "admin",
      status: "active",
    });
    const operatorToken = createVendorWatchSessionToken({
      id: `platform-operator-${feedbackTestRunId}`,
      role: "member",
      email: operatorEmail,
      authProvider: "google",
    });
    const workspaceAdminToken = createVendorWatchSessionToken({
      id: workspaceAdminId,
      role: "admin",
      workspaceId,
      email: "workspace-admin@example.com",
      authProvider: "google",
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const [sessionResponse, overviewResponse, workspaceAdminResponse, workspaceOverviewResponse] =
        await Promise.all([
          fetch(`${baseUrl}/api/auth/session`, {
            headers: { cookie: `${VENDOR_WATCH_SESSION_COOKIE}=${encodeURIComponent(operatorToken)}` },
          }),
          fetch(`${baseUrl}/api/platform/overview`, {
            headers: { authorization: `Bearer ${operatorToken}` },
          }),
          fetch(`${baseUrl}/api/platform/overview`, {
            headers: { authorization: `Bearer ${workspaceAdminToken}` },
          }),
          fetch(`${baseUrl}/api/admin/overview`, {
            headers: { authorization: `Bearer ${operatorToken}` },
          }),
        ]);

      expect(sessionResponse.status).toBe(200);
      await expect(sessionResponse.json()).resolves.toMatchObject({
        user: {
          id: `platform-operator-${feedbackTestRunId}`,
          workspaceId: null,
          platformOperator: true,
        },
      });
      expect(overviewResponse.status).toBe(200);
      const overview = await overviewResponse.json() as Record<string, unknown>;
      expect(overview).toMatchObject({
        users: {
          knownAccounts: expect.any(Number),
          activeWorkspaceMembers: expect.any(Number),
          newAccountsLast30Days: expect.any(Number),
          suspendedAccounts: expect.any(Number),
        },
        workspaces: {
          customerWorkspaces: expect.any(Number),
          newLast30Days: expect.any(Number),
        },
        onboarding: {
          completedWorkspaces: expect.any(Number),
          incompleteWorkspaces: expect.any(Number),
          notStartedWorkspaces: expect.any(Number),
        },
        subscriptions: {
          active: expect.any(Number),
          pro: expect.any(Number),
          team: expect.any(Number),
        },
        feedback: { awaitingReview: expect.any(Number) },
      });
      expect(overview).not.toHaveProperty("email");
      expect(overview).not.toHaveProperty("usersByEmail");
      expect(workspaceAdminResponse.status).toBe(403);
      expect(workspaceOverviewResponse.status).toBe(403);
    } finally {
      await closeServer(server);
      await db.delete(vendorWatchMembersTable).where(and(
        eq(vendorWatchMembersTable.workspaceId, workspaceId),
        eq(vendorWatchMembersTable.userId, workspaceAdminId),
      ));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("lets only platform operators draft, publish, edit, and archive product updates", async () => {
    const runId = `announcement-publish-${feedbackTestRunId}`;
    const operatorEmail = `${runId}@example.com`;
    const operatorId = `${runId}-operator`;
    const firstUserId = `${runId}-first-user`;
    const secondUserId = `${runId}-second-user`;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;
    const operatorToken = createVendorWatchSessionToken({
      id: operatorId,
      role: "member",
      email: operatorEmail,
      authProvider: "google",
    });
    const firstUserToken = createVendorWatchSessionToken({
      id: firstUserId,
      role: "member",
    });
    const secondUserToken = createVendorWatchSessionToken({
      id: secondUserId,
      role: "member",
    });
    const { baseUrl, server } = await startServer(app);
    let announcementId: string | null = null;

    try {
      const deniedList = await fetch(`${baseUrl}/api/platform/announcements`, {
        headers: { authorization: `Bearer ${firstUserToken}` },
      });
      expect(deniedList.status).toBe(403);

      const createResponse = await fetch(`${baseUrl}/api/platform/announcements`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "Publishing test draft",
          message: "Draft-only release information.",
          href: "/app/updates",
        }),
      });
      expect(createResponse.status, await createResponse.clone().text()).toBe(201);
      const created = await createResponse.json() as { id: string; status: string };
      announcementId = created.id;
      expect(created.status).toBe("draft");

      const editResponse = await fetch(`${baseUrl}/api/platform/announcements/${announcementId}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Publishing test update" }),
      });
      expect(editResponse.status).toBe(200);

      const firstInboxBeforePublish = await fetch(`${baseUrl}/api/notifications/inbox`, {
        headers: { authorization: `Bearer ${firstUserToken}` },
      });
      expect(firstInboxBeforePublish.status).toBe(200);
      const beforePublish = await firstInboxBeforePublish.json() as {
        announcements: Array<{ id: string }>;
      };
      expect(beforePublish.announcements.some((item) => item.id === announcementId)).toBe(false);

      const publishResponse = await fetch(`${baseUrl}/api/platform/announcements/${announcementId}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "published" }),
      });
      expect(publishResponse.status).toBe(200);
      await expect(publishResponse.json()).resolves.toMatchObject({
        id: announcementId,
        title: "Publishing test update",
        status: "published",
        publishedAt: expect.any(String),
      });

      const dismissResponse = await fetch(`${baseUrl}/api/notifications/announcements/${announcementId}/dismiss`, {
        method: "POST",
        headers: { authorization: `Bearer ${firstUserToken}` },
      });
      expect(dismissResponse.status).toBe(200);
      const [firstInbox, secondInbox] = await Promise.all([
        fetch(`${baseUrl}/api/notifications/inbox`, { headers: { authorization: `Bearer ${firstUserToken}` } }),
        fetch(`${baseUrl}/api/notifications/inbox`, { headers: { authorization: `Bearer ${secondUserToken}` } }),
      ]);
      const firstAnnouncements = (await firstInbox.json() as {
        announcements: Array<{ id: string; dismissedAt: string | null }>;
      }).announcements;
      const secondAnnouncements = (await secondInbox.json() as {
        announcements: Array<{ id: string; dismissedAt: string | null }>;
      }).announcements;
      expect(firstAnnouncements.find((item) => item.id === announcementId)?.dismissedAt).not.toBeNull();
      expect(secondAnnouncements.find((item) => item.id === announcementId)?.dismissedAt).toBeNull();

      const archiveResponse = await fetch(`${baseUrl}/api/platform/announcements/${announcementId}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "archived" }),
      });
      expect(archiveResponse.status).toBe(200);
      const archivedInboxResponse = await fetch(`${baseUrl}/api/notifications/inbox`, {
        headers: { authorization: `Bearer ${secondUserToken}` },
      });
      const archived = (await archivedInboxResponse.json() as {
        announcements: Array<{ id: string; status: string }>;
      }).announcements.find((item) => item.id === announcementId);
      expect(archived).toMatchObject({ id: announcementId, status: "archived" });

      const platformAuditResponse = await fetch(`${baseUrl}/api/platform/audit`, {
        headers: { authorization: `Bearer ${operatorToken}` },
      });
      expect(platformAuditResponse.status).toBe(200);
      const productUpdateEvents = (await platformAuditResponse.json() as Array<{
        workspaceId: string;
        actorUserId: string;
        action: string;
        targetType: string;
        targetId: string;
        metadata: Record<string, unknown>;
        createdAt: string;
      }>).filter((entry) => entry.targetId === announcementId);
      expect(productUpdateEvents).toHaveLength(3);
      expect(productUpdateEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          actorUserId: operatorId,
          action: "platform.announcement_edited",
          targetType: "product_announcement",
          targetId: announcementId,
          metadata: expect.objectContaining({
            title: "Publishing test update",
            changedFields: ["title"],
          }),
          createdAt: expect.any(String),
        }),
        expect.objectContaining({
          actorUserId: operatorId,
          action: "platform.announcement_published",
          targetType: "product_announcement",
          targetId: announcementId,
          metadata: expect.objectContaining({ title: "Publishing test update" }),
          createdAt: expect.any(String),
        }),
        expect.objectContaining({
          actorUserId: operatorId,
          action: "platform.announcement_archived",
          targetType: "product_announcement",
          targetId: announcementId,
          metadata: expect.objectContaining({ title: "Publishing test update" }),
          createdAt: expect.any(String),
        }),
      ]));
    } finally {
      await closeServer(server);
      if (announcementId) {
        await db.delete(vendorWatchAdminAuditLogsTable).where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
          eq(vendorWatchAdminAuditLogsTable.targetType, "product_announcement"),
          eq(vendorWatchAdminAuditLogsTable.targetId, announcementId),
        ));
        await db.delete(productAnnouncementDismissalsTable)
          .where(eq(productAnnouncementDismissalsTable.announcementId, announcementId));
        await db.delete(productAnnouncementsTable)
          .where(eq(productAnnouncementsTable.id, announcementId));
      }
    }
  });

  it("lets only the platform operator control and audit global provider sources", async () => {
    const runId = `${feedbackTestRunId}-global-source`;
    const workspaceId = `global-source-workspace-${runId}`;
    const workspaceAdminId = `global-source-admin-${runId}`;
    const operatorId = `global-source-operator-${runId}`;
    const operatorEmail = `global-source-operator-${runId}@example.com`;
    const vendorSlug = `platform-fixture-${runId}`;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Global source control fixture",
      createdBy: workspaceAdminId,
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId,
      userId: workspaceAdminId,
      role: "admin",
      status: "active",
    });

    const [globalVendor] = await db.insert(vendorsTable).values({
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      name: "Platform fixture provider",
      slug: vendorSlug,
      category: "test",
      description: "Temporary test source catalog provider.",
      accent: "#345678",
    }).returning();
    const [workspaceVendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Platform fixture provider",
      slug: vendorSlug,
      category: "test",
      description: "Temporary test source catalog provider.",
      accent: "#345678",
    }).returning();
    const [globalSource] = await db.insert(vendorSourcesTable).values({
      vendorId: globalVendor!.id,
      name: "Temporary documentation",
      url: "https://example.com/platform-source-fixture",
      sourceType: "documentation",
      enabled: true,
    }).returning();
    const [workspaceSource] = await db.insert(vendorSourcesTable).values({
      vendorId: workspaceVendor!.id,
      name: "Temporary documentation",
      url: "https://example.com/platform-source-fixture",
      sourceType: "documentation",
      enabled: true,
    }).returning();
    const operatorToken = createVendorWatchSessionToken({
      id: operatorId,
      role: "member",
      email: operatorEmail,
      authProvider: "google",
    });
    const workspaceAdminToken = createVendorWatchSessionToken({
      id: workspaceAdminId,
      role: "admin",
      workspaceId,
      email: `workspace-admin-${runId}@example.com`,
      authProvider: "google",
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const listResponse = await fetch(`${baseUrl}/api/platform/providers`, {
        headers: { authorization: `Bearer ${operatorToken}` },
      });
      expect(listResponse.status).toBe(200);
      const globalSources = await listResponse.json() as Array<{ id: number; enabled: boolean }>;
      expect(globalSources.find((source) => source.id === globalSource!.id)).toMatchObject({ enabled: true });

      const updateResponse = await fetch(`${baseUrl}/api/platform/sources/${globalSource!.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirmed: true, enabled: false }),
      });
      expect(updateResponse.status).toBe(200);
      await expect(updateResponse.json()).resolves.toMatchObject({
        id: globalSource!.id,
        vendorSlug,
        enabled: false,
      });

      const [updatedGlobal, updatedWorkspace] = await Promise.all([
        db.select({ enabled: vendorSourcesTable.enabled }).from(vendorSourcesTable)
          .where(eq(vendorSourcesTable.id, globalSource!.id)),
        db.select({ enabled: vendorSourcesTable.enabled }).from(vendorSourcesTable)
          .where(eq(vendorSourcesTable.id, workspaceSource!.id)),
      ]);
      expect(updatedGlobal[0]?.enabled).toBe(false);
      expect(updatedWorkspace[0]?.enabled).toBe(false);

      const [operatorAudit, workspaceCatalog, workspaceAudit, forbiddenSourceUpdate] = await Promise.all([
        fetch(`${baseUrl}/api/platform/audit`, {
          headers: { authorization: `Bearer ${operatorToken}` },
        }),
        fetch(`${baseUrl}/api/admin/providers`, {
          headers: { authorization: `Bearer ${workspaceAdminToken}` },
        }),
        fetch(`${baseUrl}/api/platform/audit`, {
          headers: { authorization: `Bearer ${workspaceAdminToken}` },
        }),
        fetch(`${baseUrl}/api/admin/sources/${workspaceSource!.id}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${workspaceAdminToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ confirmed: true, enabled: true }),
        }),
      ]);
      expect(operatorAudit.status).toBe(200);
      await expect(operatorAudit.json()).resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({
          action: "platform.source_availability_updated",
          targetId: String(globalSource!.id),
          actorUserId: operatorId,
        }),
      ]));
      expect(workspaceCatalog.status).toBe(200);
      const providers = await workspaceCatalog.json() as Array<{
        vendor: { slug: string };
        sources: Array<{ id: number; enabled: boolean }>;
      }>;
      expect(providers.find((provider) => provider.vendor.slug === vendorSlug)?.sources)
        .toContainEqual(expect.objectContaining({ id: workspaceSource!.id, enabled: false }));
      expect(workspaceAudit.status).toBe(403);
      expect(forbiddenSourceUpdate.status).toBe(404);
    } finally {
      await db.update(vendorSourcesTable).set({ enabled: true })
        .where(inArray(vendorSourcesTable.id, [globalSource!.id, workspaceSource!.id]));
      await db.delete(vendorWatchAdminAuditLogsTable).where(and(
        eq(vendorWatchAdminAuditLogsTable.action, "platform.source_availability_updated"),
        eq(vendorWatchAdminAuditLogsTable.targetId, String(globalSource!.id)),
      ));
      await db.delete(vendorSourcesTable).where(inArray(vendorSourcesTable.id, [globalSource!.id, workspaceSource!.id]));
      await db.delete(vendorsTable).where(inArray(vendorsTable.id, [globalVendor!.id, workspaceVendor!.id]));
      await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      await closeServer(server);
    }
  });

  it("shows real customer source health to platform operators only", async () => {
    const runId = `${feedbackTestRunId}-source-health`;
    const workspaceId = `source-health-workspace-${runId}`;
    const emptyWorkspaceId = `source-health-empty-${runId}`;
    const workspaceAdminId = `source-health-admin-${runId}`;
    const operatorEmail = `source-health-operator-${runId}@example.com`;
    const vendorSlug = `source-health-provider-${runId}`;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;

    await db.insert(vendorWatchWorkspacesTable).values([
      { id: workspaceId, name: "Source health fixture", createdBy: workspaceAdminId },
      { id: emptyWorkspaceId, name: "Source health no-data fixture", createdBy: workspaceAdminId },
    ]);
    await db.insert(vendorWatchMembersTable).values({
      workspaceId,
      userId: workspaceAdminId,
      role: "admin",
      status: "active",
    });
    const healthVendors = await db.insert(vendorsTable).values([
      {
        workspaceId,
        name: "A Source health fixture provider",
        slug: vendorSlug,
        category: "test",
        description: "Temporary provider for platform source-health coverage.",
        accent: "#345678",
      },
      {
        workspaceId,
        name: "B Source health fixture provider",
        slug: `${vendorSlug}-second`,
        category: "test",
        description: "Temporary provider for platform source-health coverage.",
        accent: "#345678",
      },
      {
        workspaceId,
        name: "Z Source health fixture provider",
        slug: `${vendorSlug}-beyond-limit`,
        category: "test",
        description: "Temporary provider outside the starter scan limit.",
        accent: "#345678",
      },
    ]).returning();
    const vendor = healthVendors.find((item) => item.slug === vendorSlug)!;
    const beyondLimitVendor = healthVendors.find((item) => item.slug === `${vendorSlug}-beyond-limit`)!;
    const insertedSources = await db.insert(vendorSourcesTable).values([
      {
        vendorId: vendor.id,
        name: "Healthy source",
        url: `https://example.com/${runId}/healthy`,
        sourceType: "documentation",
        enabled: true,
      },
      {
        vendorId: vendor.id,
        name: "Failed source",
        url: `https://example.com/${runId}/failed`,
        sourceType: "documentation",
        enabled: true,
        lastError: "HTTP 503 from provider",
      },
      {
        vendorId: vendor.id,
        name: "Stale source",
        url: `https://example.com/${runId}/stale`,
        sourceType: "documentation",
        enabled: true,
      },
      {
        vendorId: vendor.id,
        name: "Paused source",
        url: `https://example.com/${runId}/paused`,
        sourceType: "documentation",
        enabled: false,
      },
      {
        vendorId: beyondLimitVendor.id,
        name: "Outside plan source",
        url: `https://example.com/${runId}/outside-plan`,
        sourceType: "documentation",
        enabled: true,
      },
    ]).returning();
    const healthySource = insertedSources.find((source) => source.name === "Healthy source")!;
    const recentSnapshot = new Date(Date.now() - 60 * 60 * 1000);
    await db.insert(sourceSnapshotsTable).values({
      sourceId: healthySource.id,
      fingerprint: `source-health-fingerprint-${runId}`,
      content: "A recent successful source snapshot.",
      fetchedAt: recentSnapshot,
    });
    await db.insert(vendorWatchScanRunsTable).values([
      {
        workspaceId,
        status: "failed",
        sourcesChecked: 2,
        failed: 1,
        startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
        completedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        error: "One source failed",
      },
      {
        workspaceId,
        status: "completed",
        sourcesChecked: 3,
        failed: 1,
        startedAt: new Date(Date.now() - 60 * 60 * 1000),
        completedAt: new Date(Date.now() - 55 * 60 * 1000),
      },
    ]);

    const operatorToken = createVendorWatchSessionToken({
      id: `source-health-operator-${runId}`,
      role: "member",
      email: operatorEmail,
      authProvider: "google",
    });
    const workspaceAdminToken = createVendorWatchSessionToken({
      id: workspaceAdminId,
      role: "admin",
      workspaceId,
      email: `source-health-admin-${runId}@example.com`,
      authProvider: "google",
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const [operatorResponse, adminResponse] = await Promise.all([
        fetch(`${baseUrl}/api/platform/source-health`, {
          headers: { authorization: `Bearer ${operatorToken}` },
        }),
        fetch(`${baseUrl}/api/platform/source-health`, {
          headers: { authorization: `Bearer ${workspaceAdminToken}` },
        }),
      ]);
      expect(operatorResponse.status).toBe(200);
      expect(operatorResponse.headers.get("cache-control")).toBe("no-store");
      const health = await operatorResponse.json() as {
        customerWorkspaceCount: number;
        currentWorkspaceCount: number;
        incompleteWorkspaceCount: number;
        workspaces: Array<{
          id: string;
          completeness: string;
          monitoredSourceCount: number;
          failedSourceCount: number;
          staleSourceCount: number;
          pausedSourceCount: number;
          outOfScopeSourceCount: number;
          latestScan: { status: string; failed: number } | null;
          recentScans: Array<{ status: string }>;
          sources: Array<{
            name: string;
            status: string;
            scanEligible: boolean;
            lastSuccessfulSnapshotAt: string | null;
          }>;
        }>;
      };
      const workspace = health.workspaces.find((item) => item.id === workspaceId);
      const noDataWorkspace = health.workspaces.find((item) => item.id === emptyWorkspaceId);
      expect(workspace).toMatchObject({
        completeness: "partial",
        monitoredSourceCount: 3,
        failedSourceCount: 1,
        staleSourceCount: 1,
        pausedSourceCount: 1,
        outOfScopeSourceCount: 1,
        latestScan: { status: "completed", failed: 1 },
        recentScans: [
          { status: "completed" },
          { status: "failed" },
        ],
      });
      expect(workspace?.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "Healthy source",
          status: "healthy",
          lastSuccessfulSnapshotAt: recentSnapshot.toISOString(),
        }),
        expect.objectContaining({ name: "Failed source", status: "failed" }),
        expect.objectContaining({ name: "Stale source", status: "stale" }),
        expect.objectContaining({ name: "Paused source", status: "paused" }),
        expect.objectContaining({
          name: "Outside plan source",
          status: "out_of_scope",
          scanEligible: false,
        }),
      ]));
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId,
        plan: "pro",
        status: "active",
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      });

      const upgradedResponse = await fetch(`${baseUrl}/api/platform/source-health`, {
        headers: { authorization: `Bearer ${operatorToken}` },
      });
      expect(upgradedResponse.status).toBe(200);
      expect(upgradedResponse.headers.get("cache-control")).toBe("no-store");
      const upgradedHealth = await upgradedResponse.json() as typeof health;
      const upgradedWorkspace = upgradedHealth.workspaces.find((item) => item.id === workspaceId);
      expect(upgradedWorkspace).toMatchObject({
        completeness: "partial",
        monitoredSourceCount: 4,
        failedSourceCount: 1,
        staleSourceCount: 2,
        pausedSourceCount: 1,
        outOfScopeSourceCount: 0,
      });
      expect(upgradedWorkspace?.sources).toContainEqual(expect.objectContaining({
        name: "Outside plan source",
        status: "stale",
        scanEligible: true,
      }));

      await db.update(vendorWatchSubscriptionsTable)
        .set({ currentPeriodEndsAt: new Date(Date.now() - 1_000) })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      const [expiredSubscription] = await db.select({
        status: vendorWatchSubscriptionsTable.status,
      })
        .from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId))
        .limit(1);
      expect(expiredSubscription?.status).toBe("active");

      const expiredResponse = await fetch(`${baseUrl}/api/platform/source-health`, {
        headers: { authorization: `Bearer ${operatorToken}` },
      });
      expect(expiredResponse.status).toBe(200);
      expect(expiredResponse.headers.get("cache-control")).toBe("no-store");
      const expiredHealth = await expiredResponse.json() as typeof health;
      const expiredWorkspace = expiredHealth.workspaces.find((item) => item.id === workspaceId);
      expect(expiredWorkspace).toMatchObject({
        monitoredSourceCount: 3,
        failedSourceCount: 1,
        staleSourceCount: 1,
        pausedSourceCount: 1,
        outOfScopeSourceCount: 1,
      });
      expect(expiredWorkspace?.sources).toContainEqual(expect.objectContaining({
        name: "Outside plan source",
        status: "out_of_scope",
        scanEligible: false,
      }));

      await db.update(vendorWatchSubscriptionsTable)
        .set({ status: "canceled" })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));

      const downgradedResponse = await fetch(`${baseUrl}/api/platform/source-health`, {
        headers: { authorization: `Bearer ${operatorToken}` },
      });
      expect(downgradedResponse.status).toBe(200);
      expect(downgradedResponse.headers.get("cache-control")).toBe("no-store");
      const downgradedHealth = await downgradedResponse.json() as typeof health;
      const downgradedWorkspace = downgradedHealth.workspaces.find((item) => item.id === workspaceId);
      expect(downgradedWorkspace).toMatchObject({
        monitoredSourceCount: 3,
        failedSourceCount: 1,
        staleSourceCount: 1,
        pausedSourceCount: 1,
        outOfScopeSourceCount: 1,
      });
      expect(downgradedWorkspace?.sources).toContainEqual(expect.objectContaining({
        name: "Outside plan source",
        status: "out_of_scope",
        scanEligible: false,
      }));

      expect(noDataWorkspace).toMatchObject({
        completeness: "no_data",
        latestScan: null,
        recentScans: [],
      });
      expect(health.workspaces.some((item) => item.id === VENDOR_WATCH_DEFAULT_WORKSPACE_ID)).toBe(false);
      expect(health.customerWorkspaceCount).toBeGreaterThanOrEqual(2);
      expect(health.incompleteWorkspaceCount).toBeGreaterThanOrEqual(2);
      expect(adminResponse.status).toBe(403);
    } finally {
      const sourceIds = insertedSources.map((source) => source.id);
      await db.delete(sourceSnapshotsTable).where(inArray(sourceSnapshotsTable.sourceId, sourceIds));
      await db.delete(vendorWatchScanRunsTable).where(eq(vendorWatchScanRunsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorSourcesTable).where(inArray(vendorSourcesTable.id, sourceIds));
      await db.delete(vendorsTable).where(inArray(vendorsTable.id, healthVendors.map((item) => item.id)));
      await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(inArray(vendorWatchWorkspacesTable.id, [workspaceId, emptyWorkspaceId]));
      await closeServer(server);
    }
  });

  it("accepts a valid signed user session and rejects expired or altered sessions", () => {
    const now = 1_800_000_000;
    const token = createVendorWatchSessionToken(
      { id: "user-42", role: "member" },
      300,
      now,
    );

    expect(verifyVendorWatchSessionToken(token, now + 10)).toEqual({
      id: "user-42",
      role: "member",
    });
    expect(verifyVendorWatchSessionToken(token, now + 301)).toBeNull();
    expect(verifyVendorWatchSessionToken(`${token}tampered`, now + 10)).toBeNull();
  });

  it("preserves the active workspace in signed sessions", () => {
    const token = createVendorWatchSessionToken({
      id: "workspace-user",
      role: "admin",
      workspaceId: "workspace-acme",
    });

    expect(verifyVendorWatchSessionToken(token)).toEqual({
      id: "workspace-user",
      role: "admin",
      workspaceId: "workspace-acme",
    });
  });

  it("exchanges a signed token for an HttpOnly session cookie", async () => {
    const token = createVendorWatchSessionToken({ id: "user-7", role: "admin" });
    const { baseUrl, server } = await startServer(app);
    try {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers.get("set-cookie");
      expect(cookie).toContain("vendor_watch_session=");
      expect(cookie).toContain("HttpOnly");

      const session = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: cookie?.split(";", 1)[0] ?? "" },
      });
      expect(session.status).toBe(200);
      expect(session.headers.get("cache-control")).toBe("no-store");
      expect(session.headers.get("etag")).toBeNull();
      await expect(session.json()).resolves.toMatchObject({
        authenticated: true,
        user: { id: "user-7", role: "admin" },
      });

      const conditionalSession = await fetch(`${baseUrl}/api/auth/session`, {
        headers: {
          cookie: cookie?.split(";", 1)[0] ?? "",
          "if-none-match": '"session-cache-validator"',
        },
      });
      expect(conditionalSession.status).toBe(200);
      expect(conditionalSession.headers.get("cache-control")).toBe("no-store");
      await expect(conditionalSession.json()).resolves.toMatchObject({
        authenticated: true,
        user: { id: "user-7", role: "admin" },
      });
    } finally {
      await closeServer(server);
    }
  });

  it("keeps expired sessions and rejected accounts terminal at the auth boundary", async () => {
    const expiredToken = createVendorWatchSessionToken(
      { id: "expired-user", role: "member" },
      1,
      Math.floor(Date.now() / 1000) - 10,
    );
    const rejectedToken = createVendorWatchSessionToken({ id: "rejected-user", role: "member" });
    process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS = "approved-user";
    const { baseUrl, server } = await startServer(app);
    try {
      const expired = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: `vendor_watch_session=${encodeURIComponent(expiredToken)}` },
      });
      expect(expired.status).toBe(401);
      expect(expired.headers.get("cache-control")).toBe("no-store");
      await expect(expired.json()).resolves.toEqual({
        error: "Authentication is required",
      });

      const rejected = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: `vendor_watch_session=${encodeURIComponent(rejectedToken)}` },
      });
      expect(rejected.status).toBe(403);
      await expect(rejected.json()).resolves.toEqual({
        error: "This account is not authorized for Vendors Eye",
      });
    } finally {
      await closeServer(server);
    }
  });
});

describe("Vendor Watch API boundary", () => {
  it("filters listed changes by an exact model ID and keeps unidentified changes unfiltered", async () => {
    const runId = `${feedbackTestRunId}-model-filter`;
    const workspaceId = `model-filter-workspace-${runId}`;
    const userId = `model-filter-member-${runId}`;
    let vendorId: number | null = null;
    let changeIds: number[] = [];

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Model filter fixture",
        createdBy: userId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId,
        userId,
        role: "member",
        status: "active",
      });
      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Model filter provider",
        slug: `model-filter-${runId}`,
        category: "Test provider",
        description: "Temporary fixture for exact model filtering.",
        accent: "#123456",
      }).returning();
      vendorId = vendor!.id;
      const changes = await db.insert(changesTable).values([
        {
          vendorId,
          modelId: "gpt-4.1",
          title: "Matching model change",
          status: "needs_review",
          sourceType: "release",
          analysisStatus: "failed",
          summary: "The last completed assessment remains available.",
          category: "release",
          severity: "high",
          score: 78,
          confidence: 88,
          analyzedAt: new Date(),
          beforeText: "Previous model terms.",
          afterText: "Updated model terms.",
          evidenceUrl: "https://example.com/model-filter-match",
          detectedAt: new Date(),
        },
        {
          vendorId,
          modelId: "gpt-4.1-mini",
          title: "Related but different model change",
          status: "needs_review",
          sourceType: "release",
          beforeText: "Previous model terms.",
          afterText: "Updated model terms.",
          evidenceUrl: "https://example.com/model-filter-different",
          detectedAt: new Date(),
        },
        {
          vendorId,
          modelId: null,
          title: "Provider-wide change without model ID",
          status: "needs_review",
          sourceType: "release",
          beforeText: "Previous provider terms.",
          afterText: "Updated provider terms.",
          evidenceUrl: "https://example.com/model-filter-generic",
          detectedAt: new Date(),
        },
      ]).returning();
      changeIds = changes.map((change) => change.id);
      const token = createVendorWatchSessionToken({
        id: userId,
        role: "member",
        workspaceId,
      });
      const { baseUrl, server } = await startServer(app);

      try {
        const fetchChanges = async (query = "") => {
          const response = await fetch(`${baseUrl}/api/changes${query}`, {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(response.status).toBe(200);
          return response.json() as Promise<Array<{
            id: number;
            modelId: string | null;
            summary: string | null;
            analysisStatus: string;
            score: number | null;
          }>>;
        };
        const exactMatches = await fetchChanges("?modelId=gpt-4.1");
        expect(exactMatches).toEqual([
          expect.objectContaining({ id: changeIds[0], modelId: "gpt-4.1" }),
        ]);

        const unfiltered = await fetchChanges();
        expect(unfiltered.map(({ id }) => id)).toEqual(expect.arrayContaining(changeIds));
        expect(unfiltered.find(({ id }) => id === changeIds[2])?.modelId).toBeNull();
        expect(unfiltered.find(({ id }) => id === changeIds[0])).toMatchObject({
          analysisStatus: "failed",
          summary: "The last completed assessment remains available.",
          score: 78,
        });

        const detailResponse = await fetch(`${baseUrl}/api/changes/${changeIds[0]}`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(detailResponse.status).toBe(200);
        await expect(detailResponse.json()).resolves.toMatchObject({
          analysisStatus: "failed",
          summary: "The last completed assessment remains available.",
          score: 78,
        });
      } finally {
        await closeServer(server);
      }
    } finally {
      if (changeIds.length) {
        await db.delete(changesTable).where(inArray(changesTable.id, changeIds));
      }
      if (vendorId !== null) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
      }
      await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("rejects legacy-session monitoring updates for organization vendors", async () => {
    const legacyUserId = `legacy-monitoring-user-${legacyMonitoringTestRunId}`;
    const defaultSlug = `legacy-monitoring-default-${legacyMonitoringTestRunId}`;
    const organizationSlug = `legacy-monitoring-organization-${legacyMonitoringTestRunId}`;
    let defaultVendorId: number | null = null;
    let organizationVendorId: number | null = null;
    const originalAllowedClerkUserIds = process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS;
    delete process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS;

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: legacyMonitoringWorkspace,
        name: "Legacy monitoring isolation workspace",
        createdBy: legacyUserId,
      });
      const vendors = await db.insert(vendorsTable).values([
        {
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          name: "Legacy default workspace vendor",
          slug: defaultSlug,
          category: "Test vendor",
          description: "Legacy session monitoring fixture",
          accent: "#123456",
          monitored: true,
        },
        {
          workspaceId: legacyMonitoringWorkspace,
          name: "Organization workspace vendor",
          slug: organizationSlug,
          category: "Test vendor",
          description: "Organization monitoring isolation fixture",
          accent: "#654321",
          monitored: true,
        },
      ]).returning();
      defaultVendorId = vendors.find(
        (vendor) => vendor.workspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      )!.id;
      organizationVendorId = vendors.find(
        (vendor) => vendor.workspaceId === legacyMonitoringWorkspace,
      )!.id;

      const token = createVendorWatchSessionToken({
        id: legacyUserId,
        role: "member",
      });
      const { baseUrl, server } = await startServer(app);
      try {
        const update = await fetch(
          `${baseUrl}/api/vendors/${defaultVendorId}/monitoring`,
          {
            method: "PATCH",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ monitored: false }),
          },
        );
        expect(update.status).toBe(200);
        await expect(update.json()).resolves.toMatchObject({
          id: defaultVendorId,
          monitored: false,
        });

        const organizationUpdate = await fetch(
          `${baseUrl}/api/vendors/${organizationVendorId}/monitoring`,
          {
            method: "PATCH",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ monitored: false }),
          },
        );
        expect(organizationUpdate.status).toBe(404);
        await expect(organizationUpdate.json()).resolves.toEqual({
          error: "Vendor not found",
        });
      } finally {
        await closeServer(server);
      }

      const [defaultVendor, organizationVendor] = await Promise.all([
        db.select().from(vendorsTable).where(eq(vendorsTable.id, defaultVendorId)),
        db.select().from(vendorsTable).where(eq(vendorsTable.id, organizationVendorId)),
      ]);
      expect(defaultVendor[0]).toMatchObject({
        id: defaultVendorId,
        workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        monitored: false,
      });
      expect(organizationVendor[0]).toMatchObject({
        id: organizationVendorId,
        workspaceId: legacyMonitoringWorkspace,
        monitored: true,
      });
    } finally {
      if (defaultVendorId !== null) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, defaultVendorId));
      }
      if (organizationVendorId !== null) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, organizationVendorId));
      }
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, legacyMonitoringWorkspace));
      if (originalAllowedClerkUserIds === undefined) {
        delete process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS;
      } else {
        process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS = originalAllowedClerkUserIds;
      }
    }
  });

  it("ignores organization workspace cookies for legacy settings reads and writes", async () => {
    const testRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
    const legacyUserId = `legacy-settings-user-${testRunId}`;
    const organizationWorkspaceId = `legacy-settings-org-${testRunId}`;
    const defaultCompanyName = `Default settings ${testRunId}`;
    const organizationCompanyName = `Organization settings ${testRunId}`;
    const importedCompanyName = `Imported personal settings ${testRunId}`;
    const defaultNotificationEmail = `default-${testRunId}@example.com`;
    const organizationNotificationEmail = `organization-${testRunId}@example.com`;
    const nextNotificationEmail = `updated-${testRunId}@example.com`;

    const [previousDefaultProfile] = await db.select()
      .from(workspaceExposureProfilesTable)
      .where(eq(
        workspaceExposureProfilesTable.workspaceId,
        VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      ));
    const [previousDefaultPreferences] = await db.select()
      .from(notificationPreferencesTable)
      .where(eq(
        notificationPreferencesTable.workspaceId,
        VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      ));
    const [previousDefaultAiSettings] = await db.select()
      .from(aiProviderSettingsTable)
      .where(eq(
        aiProviderSettingsTable.workspaceId,
        VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      ));

    let server: Server | undefined;
    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: organizationWorkspaceId,
        name: "Legacy session settings isolation",
        createdBy: legacyUserId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: organizationWorkspaceId,
        userId: legacyUserId,
        role: "admin",
        status: "active",
      });

      await db.insert(workspaceExposureProfilesTable).values({
        workspaceId: organizationWorkspaceId,
        companyName: organizationCompanyName,
        environment: "staging",
        dataTypes: ["organization-only"],
        trafficTier: "high",
        fallbackProvider: null,
        onboardingComplete: true,
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId: organizationWorkspaceId,
        adminTimezone: "Asia/Tokyo",
        notificationEmail: organizationNotificationEmail,
        urgentAlertsEnabled: true,
        weeklyDigestEnabled: true,
        analysisFallbackAlertsEnabled: false,
        urgentThreshold: 88,
      });
      await db.insert(aiProviderSettingsTable).values({
        workspaceId: organizationWorkspaceId,
        analysisPrimaryProvider: "openai",
        analysisFallbackProvider: null,
      });

      await db.insert(workspaceExposureProfilesTable)
        .values({
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          companyName: defaultCompanyName,
          environment: "production",
          dataTypes: ["default-only"],
          trafficTier: "medium",
          fallbackProvider: null,
          onboardingComplete: false,
        })
        .onConflictDoUpdate({
          target: workspaceExposureProfilesTable.workspaceId,
          set: {
            companyName: defaultCompanyName,
            environment: "production",
            dataTypes: ["default-only"],
            trafficTier: "medium",
            fallbackProvider: null,
            onboardingComplete: false,
          },
        });
      await db.insert(notificationPreferencesTable)
        .values({
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          adminTimezone: "UTC",
          notificationEmail: defaultNotificationEmail,
          urgentAlertsEnabled: true,
          weeklyDigestEnabled: true,
          analysisFallbackAlertsEnabled: false,
          urgentThreshold: 75,
        })
        .onConflictDoUpdate({
          target: notificationPreferencesTable.workspaceId,
          set: {
            adminTimezone: "UTC",
            notificationEmail: defaultNotificationEmail,
            urgentAlertsEnabled: true,
            weeklyDigestEnabled: true,
            analysisFallbackAlertsEnabled: false,
            urgentThreshold: 75,
          },
        });
      await db.insert(aiProviderSettingsTable)
        .values({
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          analysisPrimaryProvider: "replicate",
          analysisFallbackProvider: null,
        })
        .onConflictDoUpdate({
          target: aiProviderSettingsTable.workspaceId,
          set: {
            analysisPrimaryProvider: "replicate",
            analysisFallbackProvider: null,
          },
        });

      const legacyAdminToken = createVendorWatchSessionToken({
        id: legacyUserId,
        role: "admin",
      });
      const started = await startServer(app);
      server = started.server;
      const headers = {
        cookie: [
          `${VENDOR_WATCH_SESSION_COOKIE}=${encodeURIComponent(legacyAdminToken)}`,
          `${VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE}=${encodeURIComponent(organizationWorkspaceId)}`,
        ].join("; "),
        origin: "https://approved.vendor-watch.test",
      };
      const jsonHeaders = {
        ...headers,
        "content-type": "application/json",
      };

      const [profileRead, aiSettingsRead, notificationRead, adminSettingsRead] =
        await Promise.all([
          fetch(`${started.baseUrl}/api/profile`, { headers }),
          fetch(`${started.baseUrl}/api/platform/ai/settings`, { headers }),
          fetch(`${started.baseUrl}/api/notifications`, { headers }),
          fetch(`${started.baseUrl}/api/admin/settings`, { headers }),
        ]);
      expect(profileRead.status).toBe(200);
      await expect(profileRead.json()).resolves.toMatchObject({
        companyName: defaultCompanyName,
      });
      expect(aiSettingsRead.status).toBe(403);
      expect(notificationRead.status).toBe(200);
      await expect(notificationRead.json()).resolves.toMatchObject({
        preferences: { notificationEmail: defaultNotificationEmail },
      });
      expect(adminSettingsRead.status).toBe(200);
      await expect(adminSettingsRead.json()).resolves.toEqual({
        adminTimezone: "UTC",
      });

      const [profileUpdate, aiSettingsUpdate, notificationUpdate, adminSettingsUpdate] =
        await Promise.all([
          fetch(`${started.baseUrl}/api/profile`, {
            method: "PATCH",
            headers: jsonHeaders,
            body: JSON.stringify({
              workspaceId: organizationWorkspaceId,
              companyName: `${defaultCompanyName} updated`,
              environment: "experimental",
              dataTypes: ["default-updated"],
              trafficTier: "low",
            }),
          }),
          fetch(`${started.baseUrl}/api/platform/ai/settings`, {
            method: "PATCH",
            headers: jsonHeaders,
            body: JSON.stringify({
              workspaceId: organizationWorkspaceId,
              analysisPrimaryProvider: "replicate",
              analysisFallbackProvider: null,
            }),
          }),
          fetch(`${started.baseUrl}/api/notifications/preferences`, {
            method: "PATCH",
            headers: jsonHeaders,
            body: JSON.stringify({
              workspaceId: organizationWorkspaceId,
              notificationEmail: nextNotificationEmail,
              urgentAlertsEnabled: false,
              weeklyDigestEnabled: false,
              analysisFallbackAlertsEnabled: true,
              urgentThreshold: 90,
            }),
          }),
          fetch(`${started.baseUrl}/api/admin/settings`, {
            method: "PATCH",
            headers: jsonHeaders,
            body: JSON.stringify({
              workspaceId: organizationWorkspaceId,
              adminTimezone: "Europe/Paris",
            }),
          }),
        ]);
      expect(profileUpdate.status).toBe(200);
      expect(aiSettingsUpdate.status).toBe(403);
      expect(notificationUpdate.status).toBe(200);
      expect(adminSettingsUpdate.status).toBe(200);

      const [patchedDefaultProfile] = await db.select()
        .from(workspaceExposureProfilesTable)
        .where(eq(
          workspaceExposureProfilesTable.workspaceId,
          VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        ));
      expect(patchedDefaultProfile).toMatchObject({
        companyName: `${defaultCompanyName} updated`,
        environment: "experimental",
        dataTypes: ["default-updated"],
        trafficTier: "low",
      });
      await db.insert(exposureProfilesTable).values({
        userId: legacyUserId,
        companyName: importedCompanyName,
        environment: "staging",
        dataTypes: ["personal-import"],
        trafficTier: "high",
        fallbackProvider: "openai",
        onboardingComplete: true,
      });
      await db.update(workspaceExposureProfilesTable)
        .set({ onboardingComplete: false })
        .where(eq(
          workspaceExposureProfilesTable.workspaceId,
          VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        ));
      const importLegacyProfile = await fetch(
        `${started.baseUrl}/api/profile/import-legacy`,
        { method: "POST", headers },
      );
      expect(importLegacyProfile.status).toBe(200);
      await expect(importLegacyProfile.json()).resolves.toMatchObject({
        companyName: importedCompanyName,
        environment: "staging",
        dataTypes: ["personal-import"],
        trafficTier: "high",
      });

      const [defaultProfile, organizationProfile] = await Promise.all([
        db.select().from(workspaceExposureProfilesTable)
          .where(eq(
            workspaceExposureProfilesTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          )),
        db.select().from(workspaceExposureProfilesTable)
          .where(eq(
            workspaceExposureProfilesTable.workspaceId,
            organizationWorkspaceId,
          )),
      ]);
      expect(defaultProfile[0]).toMatchObject({
        companyName: importedCompanyName,
        environment: "staging",
        dataTypes: ["personal-import"],
        trafficTier: "high",
        fallbackProvider: "openai",
      });
      expect(organizationProfile[0]).toMatchObject({
        workspaceId: organizationWorkspaceId,
        companyName: organizationCompanyName,
        environment: "staging",
        dataTypes: ["organization-only"],
        trafficTier: "high",
      });

      const [defaultAiSettings, organizationAiSettings] = await Promise.all([
        db.select().from(aiProviderSettingsTable)
          .where(eq(
            aiProviderSettingsTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          )),
        db.select().from(aiProviderSettingsTable)
          .where(eq(aiProviderSettingsTable.workspaceId, organizationWorkspaceId)),
      ]);
      expect(defaultAiSettings[0]).toMatchObject({
        analysisPrimaryProvider: "replicate",
        analysisFallbackProvider: null,
      });
      expect(organizationAiSettings[0]).toMatchObject({
        workspaceId: organizationWorkspaceId,
        analysisPrimaryProvider: "openai",
        analysisFallbackProvider: null,
      });

      const [defaultPreferences, organizationPreferences] = await Promise.all([
        db.select().from(notificationPreferencesTable)
          .where(eq(
            notificationPreferencesTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          )),
        db.select().from(notificationPreferencesTable)
          .where(eq(
            notificationPreferencesTable.workspaceId,
            organizationWorkspaceId,
          )),
      ]);
      expect(defaultPreferences[0]).toMatchObject({
        notificationEmail: nextNotificationEmail,
        urgentAlertsEnabled: false,
        weeklyDigestEnabled: false,
        analysisFallbackAlertsEnabled: true,
        urgentThreshold: 90,
        adminTimezone: "Europe/Paris",
      });
      expect(organizationPreferences[0]).toMatchObject({
        workspaceId: organizationWorkspaceId,
        notificationEmail: organizationNotificationEmail,
        urgentAlertsEnabled: true,
        weeklyDigestEnabled: true,
        analysisFallbackAlertsEnabled: false,
        urgentThreshold: 88,
        adminTimezone: "Asia/Tokyo",
      });

      const [defaultSettingsAudits, organizationSettingsAudits] = await Promise.all([
        db.select().from(vendorWatchAdminAuditLogsTable)
          .where(and(
            eq(vendorWatchAdminAuditLogsTable.actorUserId, legacyUserId),
            eq(
              vendorWatchAdminAuditLogsTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
          )),
        db.select().from(vendorWatchAdminAuditLogsTable)
          .where(and(
            eq(vendorWatchAdminAuditLogsTable.actorUserId, legacyUserId),
            eq(vendorWatchAdminAuditLogsTable.workspaceId, organizationWorkspaceId),
          )),
      ]);
      expect(defaultSettingsAudits.map((audit) => audit.action)).toEqual(
        expect.arrayContaining([
          "admin.settings_timezone_updated",
        ]),
      );
      expect(organizationSettingsAudits).toHaveLength(0);
    } finally {
      if (server) await closeServer(server);
      await db.delete(exposureProfilesTable)
        .where(eq(exposureProfilesTable.userId, legacyUserId));
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.actorUserId, legacyUserId));
      await db.delete(workspaceExposureProfilesTable)
        .where(eq(
          workspaceExposureProfilesTable.workspaceId,
          organizationWorkspaceId,
        ));
      await db.delete(aiProviderSettingsTable)
        .where(eq(aiProviderSettingsTable.workspaceId, organizationWorkspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, organizationWorkspaceId));
      await db.delete(vendorWatchMembersTable)
        .where(eq(vendorWatchMembersTable.workspaceId, organizationWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, organizationWorkspaceId));

      if (previousDefaultProfile) {
        await db.update(workspaceExposureProfilesTable)
          .set({
            companyName: previousDefaultProfile.companyName,
            environment: previousDefaultProfile.environment,
            dataTypes: previousDefaultProfile.dataTypes,
            trafficTier: previousDefaultProfile.trafficTier,
            fallbackProvider: previousDefaultProfile.fallbackProvider,
            onboardingComplete: previousDefaultProfile.onboardingComplete,
          })
          .where(eq(
            workspaceExposureProfilesTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ));
      } else {
        await db.delete(workspaceExposureProfilesTable)
          .where(eq(
            workspaceExposureProfilesTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ));
      }
      if (previousDefaultPreferences) {
        await db.update(notificationPreferencesTable)
          .set({
            adminTimezone: previousDefaultPreferences.adminTimezone,
            notificationEmail: previousDefaultPreferences.notificationEmail,
            urgentAlertsEnabled: previousDefaultPreferences.urgentAlertsEnabled,
            weeklyDigestEnabled: previousDefaultPreferences.weeklyDigestEnabled,
            analysisFallbackAlertsEnabled: previousDefaultPreferences.analysisFallbackAlertsEnabled,
            urgentThreshold: previousDefaultPreferences.urgentThreshold,
            updatedAt: previousDefaultPreferences.updatedAt,
          })
          .where(eq(
            notificationPreferencesTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ));
      } else {
        await db.delete(notificationPreferencesTable)
          .where(eq(
            notificationPreferencesTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ));
      }
      if (previousDefaultAiSettings) {
        await db.update(aiProviderSettingsTable)
          .set({
            analysisPrimaryProvider: previousDefaultAiSettings.analysisPrimaryProvider,
            analysisFallbackProvider: previousDefaultAiSettings.analysisFallbackProvider,
            updatedAt: previousDefaultAiSettings.updatedAt,
          })
          .where(eq(
            aiProviderSettingsTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ));
      } else {
        await db.delete(aiProviderSettingsTable)
          .where(eq(
            aiProviderSettingsTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ));
      }
    }
  });

  it("keeps provider details private and safely refreshes completed assessments", async () => {
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId: aiPrivacyWorkspace,
      name: "Privacy test vendor",
      slug: `ai-privacy-${aiPrivacyTestRunId}`,
      category: "Test provider",
      description: "Provider privacy regression fixture",
      accent: "#123456",
    }).returning();
    aiPrivacyVendorId = vendor!.id;
    const providerFailure =
      "Replicate API request failed for meta/llama-3-private: auth token rejected";
    const customerSafeStoredFailure = "The AI analysis could not be completed.";
    const customerSafeRetryFailure =
      "The AI analysis could not be completed. Try again; if it continues, contact your workspace administrator.";
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Provider privacy regression",
      summary: "A failed analysis used internal provider details.",
      category: "privacy",
      severity: "high",
      score: 84,
      status: "needs_review",
      sourceType: "release",
      beforeText: "Previous terms",
      afterText: "Updated terms",
      evidenceUrl: "https://example.com/provider-privacy",
      analysisStatus: "failed",
      analysisError: providerFailure,
      analysisProvider: "replicate",
      analysisModel: "meta/llama-3-private",
      analysisStartedAt: new Date("2026-09-20T10:00:00.000Z"),
      analysisRecoveryReason: "Recovered after a Replicate request timeout",
      analysisAttempts: [{
        startedAt: "2026-09-20T09:55:00.000Z",
        outcome: "failed",
        failureSummary: "Provider request failed; check provider availability and configuration.",
        provider: "replicate",
        model: "openai/gpt-oss-20b",
        providerAttempts: [{
          provider: "openai",
          model: "gpt-5-mini",
          outcome: "failed",
          failureSummary: "Provider request failed; check provider availability and configuration.",
        }, {
          provider: "replicate",
          model: "openai/gpt-oss-20b",
          outcome: "succeeded",
          failureSummary: null,
        }],
      }, {
        startedAt: "2026-09-19T09:55:00.000Z",
        outcome: "failed",
        failureSummary: "Provider request failed; check provider availability and configuration.",
        provider: "replicate",
        model: "meta/llama-3-private",
        providerAttempts: [{
          provider: "replicate",
          model: "meta/llama-3-private",
          outcome: "failed",
          failureSummary: "Private provider error with raw response body",
        }],
      }],
    }).returning();
    const memberToken = createVendorWatchSessionToken({
      id: aiPrivacyMemberId,
      role: "member",
      workspaceId: aiPrivacyWorkspace,
    });
    const adminToken = createVendorWatchSessionToken({
      id: aiPrivacyAdminId,
      role: "admin",
      workspaceId: aiPrivacyWorkspace,
    });
    const { baseUrl, server } = await startServer(app);
    const analyzeChangeSpy = vi.spyOn(vendorWatchAnalysis, "analyzeChange")
      .mockRejectedValue(new Error(providerFailure));
    const headers = (token: string, json = false) => ({
      authorization: `Bearer ${token}`,
      ...(json ? { "content-type": "application/json" } : {}),
    });
    const getBody = async (path: string, token: string) => {
      const response = await fetch(`${baseUrl}/api${path}`, {
        headers: headers(token),
      });
      expect(response.status).toBe(200);
      return response.json() as Promise<Record<string, unknown>>;
    };
    const assertMemberChange = (value: Record<string, unknown>) => {
      expect(value).toMatchObject({
        analysisStatus: "failed",
        analysisError: customerSafeStoredFailure,
        analysisProvider: null,
        analysisModel: null,
        analysisRecoveryReason: null,
      });
      expect(JSON.stringify(value).toLowerCase()).not.toMatch(
        /replicate|openai|meta\/llama|auth token rejected|recovered after/,
      );
    };
    const assertAdminChange = (value: Record<string, unknown>) => {
      expect(value).toMatchObject({
        analysisStatus: "failed",
        analysisError: customerSafeStoredFailure,
        analysisProvider: null,
        analysisModel: null,
        analysisRecoveryReason: null,
      });
      expect(JSON.stringify(value).toLowerCase()).not.toMatch(
        /meta\/llama|auth token rejected|recovered after/,
      );
    };
    const postRetry = async (token: string) => {
      const response = await fetch(
        `${baseUrl}/api/changes/${change!.id}/analyze`,
        {
          method: "POST",
          headers: headers(token),
        },
      );
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const patchReview = async (token: string, status: "needs_review" | "resolved") => {
      const response = await fetch(
        `${baseUrl}/api/changes/${change!.id}/review`,
        {
          method: "PATCH",
          headers: headers(token, true),
          body: JSON.stringify({ status, reviewer: "Privacy regression test" }),
        },
      );
      expect(response.status).toBe(200);
      return response.json() as Promise<Record<string, unknown>>;
    };

    try {
      const memberDashboard = await getBody("/dashboard", memberToken);
      assertMemberChange(
        (memberDashboard.recentChanges as Record<string, unknown>[])[0]!,
      );
      const memberChanges = await getBody("/changes", memberToken);
      assertMemberChange((memberChanges as unknown as Record<string, unknown>[])[0]!);
      const memberDetail = await getBody(`/changes/${change!.id}`, memberToken);
      assertMemberChange(memberDetail);
      expect(memberDetail.analysisAttempts).toEqual([]);

      const memberRetry = await postRetry(memberToken);
      expect(memberRetry).toEqual({
        status: 502,
        body: { error: customerSafeRetryFailure },
      });
      expect(JSON.stringify(memberRetry.body).toLowerCase()).not.toMatch(
        /replicate|openai|meta\/llama|auth token rejected/,
      );
      assertMemberChange(await patchReview(memberToken, "resolved"));

      const adminDashboard = await getBody("/dashboard", adminToken);
      assertAdminChange(
        (adminDashboard.recentChanges as Record<string, unknown>[])[0]!,
      );
      const adminChanges = await getBody("/changes", adminToken);
      assertAdminChange((adminChanges as unknown as Record<string, unknown>[])[0]!);
      const adminDetail = await getBody(`/changes/${change!.id}`, adminToken);
      assertAdminChange(adminDetail);
      expect(adminDetail.analysisAttempts).toEqual([{
        startedAt: "2026-09-20T09:55:00.000Z",
        outcome: "failed",
        failureSummary: "Provider request failed; check provider availability and configuration.",
        provider: "replicate",
        model: "openai/gpt-oss-20b",
        providerAttempts: [{
          provider: "openai",
          model: "gpt-5-mini",
          outcome: "failed",
          failureSummary: "Provider request failed; check provider availability and configuration.",
        }, {
          provider: "replicate",
          model: "openai/gpt-oss-20b",
          outcome: "succeeded",
          failureSummary: null,
        }],
      }, {
        startedAt: "2026-09-19T09:55:00.000Z",
        outcome: "failed",
        failureSummary: "Provider request failed; check provider availability and configuration.",
        provider: null,
        model: null,
        providerAttempts: [{
          provider: null,
          model: null,
          outcome: "failed",
          failureSummary: null,
        }],
      }]);

      const adminRetry = await postRetry(adminToken);
      expect(adminRetry).toEqual({
        status: 502,
        body: { error: customerSafeRetryFailure },
      });
      assertAdminChange(await patchReview(adminToken, "needs_review"));
      await db.update(changesTable).set({
        analysisStatus: "complete",
        summary: "Previously completed assessment",
        status: "resolved",
        reviewer: "Prior reviewer",
        reviewNote: "Keep the saved review context",
      }).where(eq(changesTable.id, change!.id));
      analyzeChangeSpy.mockResolvedValueOnce();
      const completedRefresh = await postRetry(memberToken);
      expect(completedRefresh).toMatchObject({
        status: 200,
        body: {
          analysisStatus: "complete",
          status: "resolved",
          reviewer: "Prior reviewer",
          reviewNote: "Keep the saved review context",
        },
      });

      await db.update(changesTable).set({
        detectedAt: new Date(Date.now() - 10 * 365 * 24 * 60 * 60 * 1_000),
      }).where(eq(changesTable.id, change!.id));
      const expiredHistoryRefresh = await postRetry(adminToken);
      expect(expiredHistoryRefresh.status).toBe(404);

      expect(analyzeChangeSpy).toHaveBeenCalledTimes(3);
      expect(analyzeChangeSpy).toHaveBeenNthCalledWith(1, change!.id);
      expect(analyzeChangeSpy).toHaveBeenNthCalledWith(2, change!.id);
      expect(analyzeChangeSpy).toHaveBeenNthCalledWith(3, change!.id);
    } finally {
      analyzeChangeSpy.mockRestore();
      await closeServer(server);
    }
  });

  it.each([
    { plan: "pro" as const, oldHistoryDays: 45 },
    { plan: "team" as const, oldHistoryDays: 180 },
  ])("applies Starter history limits when an active $plan billing period expires", async ({ plan, oldHistoryDays }) => {
    const workspaceId = `expired-history-${plan}-${feedbackTestRunId}`;
    const userId = `expired-history-member-${plan}-${feedbackTestRunId}`;
    const workspaceToken = createVendorWatchSessionToken({
      id: userId,
      role: "member",
      workspaceId,
    });
    const oldHistoryAt = new Date(Date.now() - oldHistoryDays * 24 * 60 * 60 * 1_000);
    let vendorId: number | undefined;
    let sourceId: number | undefined;
    let incidentId: number | undefined;
    let resolvedMaintenanceId: number | undefined;
    let unresolvedIncidentId: number | undefined;
    let unresolvedMaintenanceId: number | undefined;
    let changeId: number | undefined;
    let server: Server | undefined;

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Expired history entitlement fixture",
        createdBy: userId,
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId,
        plan,
        status: "active",
        paddleSubscriptionId: `sub-expired-history-${feedbackTestRunId}`,
        currentPeriodStartsAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      });
      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Expired history provider",
        slug: `expired-history-${feedbackTestRunId}`,
        category: "Test provider",
        description: "History entitlement regression fixture",
        accent: "#123456",
      }).returning();
      vendorId = vendor!.id;

      const [source] = await db.insert(vendorSourcesTable).values({
        vendorId,
        name: "Status history fixture",
        url: "https://example.com/expired-history-status",
        sourceType: "statuspage_incidents",
      }).returning();
      sourceId = source!.id;

      const [change] = await db.insert(changesTable).values({
        vendorId,
        title: `Older ${plan} change history`,
        sourceType: "release",
        beforeText: "The previous documented provider behavior.",
        afterText: "The updated documented provider behavior.",
        evidenceUrl: "https://example.com/expired-history-change",
        detectedAt: oldHistoryAt,
      }).returning();
      changeId = change!.id;

      const [incident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `expired-history-incident-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "resolved",
        lifecycle: "resolved",
        title: "Older resolved incident history",
        summary: "A resolved incident outside Starter retention.",
        startedAt: oldHistoryAt,
        providerUpdatedAt: oldHistoryAt,
        resolvedAt: oldHistoryAt,
        sourceUrl: "https://example.com/expired-history-incident",
        detectedAt: oldHistoryAt,
        lastSeenAt: oldHistoryAt,
      }).returning();
      incidentId = incident!.id;

      const [resolvedMaintenance] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `expired-history-resolved-maintenance-${feedbackTestRunId}`,
        kind: "maintenance",
        eventType: "maintenance",
        lifecycle: "resolved",
        title: "Older resolved maintenance window",
        summary: "A resolved maintenance window outside Starter retention.",
        startedAt: oldHistoryAt,
        providerUpdatedAt: oldHistoryAt,
        resolvedAt: oldHistoryAt,
        sourceUrl: "https://example.com/expired-history-resolved-maintenance",
        detectedAt: oldHistoryAt,
        lastSeenAt: oldHistoryAt,
      }).returning();
      resolvedMaintenanceId = resolvedMaintenance!.id;

      const [unresolvedIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `expired-history-unresolved-incident-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "new",
        lifecycle: "investigating",
        title: "Older unresolved incident",
        summary: "An unresolved incident outside Starter retention.",
        startedAt: oldHistoryAt,
        providerUpdatedAt: oldHistoryAt,
        resolvedAt: null,
        sourceUrl: "https://example.com/expired-history-unresolved-incident",
        detectedAt: oldHistoryAt,
        lastSeenAt: oldHistoryAt,
      }).returning();
      unresolvedIncidentId = unresolvedIncident!.id;

      const [unresolvedMaintenance] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `expired-history-unresolved-maintenance-${feedbackTestRunId}`,
        kind: "maintenance",
        eventType: "maintenance",
        lifecycle: "scheduled",
        title: "Older unresolved maintenance window",
        summary: "A maintenance window outside Starter retention with no resolution time.",
        startedAt: oldHistoryAt,
        providerUpdatedAt: oldHistoryAt,
        resolvedAt: null,
        sourceUrl: "https://example.com/expired-history-maintenance",
        detectedAt: oldHistoryAt,
        lastSeenAt: oldHistoryAt,
      }).returning();
      unresolvedMaintenanceId = unresolvedMaintenance!.id;

      const { baseUrl, server: runningServer } = await startServer(app);
      server = runningServer;
      const get = (path: string) => fetch(`${baseUrl}/api${path}`, {
        headers: { authorization: `Bearer ${workspaceToken}` },
      });

      const [initialSubscription] = await db.select({
        plan: vendorWatchSubscriptionsTable.plan,
        status: vendorWatchSubscriptionsTable.status,
      }).from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      expect(initialSubscription).toEqual({ plan, status: "active" });

      const [paidDashboardResponse, paidChangesResponse, paidChangeResponse, paidIncidentsResponse] = await Promise.all([
        get("/dashboard"),
        get("/changes"),
        get(`/changes/${changeId}`),
        get("/incidents"),
      ]);
      expect(paidDashboardResponse.status).toBe(200);
      expect(await paidDashboardResponse.json()).toMatchObject({
        recentChanges: expect.arrayContaining([expect.objectContaining({ id: changeId })]),
      });
      expect(paidChangesResponse.status).toBe(200);
      expect(await paidChangesResponse.json()).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: changeId })]),
      );
      expect(paidChangeResponse.status).toBe(200);
      await expect(paidChangeResponse.json()).resolves.toMatchObject({ id: changeId });
      expect(paidIncidentsResponse.status).toBe(200);
      expect(await paidIncidentsResponse.json()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: incidentId }),
          expect.objectContaining({ id: resolvedMaintenanceId }),
          expect.objectContaining({ id: unresolvedIncidentId }),
          expect.objectContaining({ id: unresolvedMaintenanceId }),
        ]),
      );

      // Expire only the billing period; the subscription keeps its paid plan and active status.
      await db.update(vendorWatchSubscriptionsTable)
        .set({ currentPeriodEndsAt: new Date(Date.now() - 1_000) })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));

      const [expiredSubscription] = await db.select({
        plan: vendorWatchSubscriptionsTable.plan,
        status: vendorWatchSubscriptionsTable.status,
      }).from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      expect(expiredSubscription).toEqual({ plan, status: "active" });

      const [starterDashboardResponse, starterChangesResponse, starterChangeResponse, starterIncidentsResponse] = await Promise.all([
        get("/dashboard"),
        get("/changes"),
        get(`/changes/${changeId}`),
        get("/incidents"),
      ]);
      expect(starterDashboardResponse.status).toBe(200);
      expect(await starterDashboardResponse.json()).toMatchObject({
        recentChanges: expect.not.arrayContaining([expect.objectContaining({ id: changeId })]),
      });
      expect(starterChangesResponse.status).toBe(200);
      expect(await starterChangesResponse.json()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: changeId })]),
      );
      expect(starterChangeResponse.status).toBe(404);
      expect(starterIncidentsResponse.status).toBe(200);
      const starterIncidents = await starterIncidentsResponse.json();
      expect(starterIncidents).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: incidentId }),
          expect.objectContaining({ id: resolvedMaintenanceId }),
        ]),
      );
      expect(starterIncidents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: unresolvedIncidentId }),
          expect.objectContaining({ id: unresolvedMaintenanceId, resolvedAt: null }),
        ]),
      );

      if (plan === "team") {
        await db.update(vendorWatchSubscriptionsTable)
          .set({
            currentPeriodStartsAt: new Date(Date.now() - 1_000),
            currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
          })
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));

        const [renewedDashboardResponse, renewedIncidentsResponse] = await Promise.all([
          get("/dashboard"),
          get("/incidents"),
        ]);
        expect(renewedDashboardResponse.status).toBe(200);
        expect(await renewedDashboardResponse.json()).toMatchObject({
          recentChanges: expect.arrayContaining([expect.objectContaining({ id: changeId })]),
        });
        expect(renewedIncidentsResponse.status).toBe(200);
        expect(await renewedIncidentsResponse.json()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: incidentId }),
            expect.objectContaining({ id: resolvedMaintenanceId }),
          ]),
        );
      }
    } finally {
      if (server) await closeServer(server);
      if (incidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, incidentId));
      }
      if (resolvedMaintenanceId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, resolvedMaintenanceId));
      }
      if (unresolvedIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, unresolvedIncidentId));
      }
      if (unresolvedMaintenanceId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, unresolvedMaintenanceId));
      }
      if (changeId !== undefined) {
        await db.delete(changesTable).where(eq(changesTable.id, changeId));
      }
      if (sourceId !== undefined) {
        await db.delete(vendorSourcesTable).where(eq(vendorSourcesTable.id, sourceId));
      }
      if (vendorId !== undefined) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
      }
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("applies Starter incident history limits to a canceled paid subscription", async () => {
    const workspaceId = `canceled-history-${feedbackTestRunId}`;
    const userId = `canceled-history-member-${feedbackTestRunId}`;
    const workspaceToken = createVendorWatchSessionToken({
      id: userId,
      role: "member",
      workspaceId,
    });
    const oldIncidentAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1_000);
    let vendorId: number | undefined;
    let sourceId: number | undefined;
    let resolvedIncidentId: number | undefined;
    let unresolvedIncidentId: number | undefined;
    let server: Server | undefined;

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Canceled history entitlement fixture",
        createdBy: userId,
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId,
        plan: "pro",
        status: "canceled",
        paddleSubscriptionId: `sub-canceled-history-${feedbackTestRunId}`,
        currentPeriodStartsAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      });
      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Canceled history provider",
        slug: `canceled-history-${feedbackTestRunId}`,
        category: "Test provider",
        description: "Canceled subscription history entitlement fixture",
        accent: "#123456",
      }).returning();
      vendorId = vendor!.id;

      const [source] = await db.insert(vendorSourcesTable).values({
        vendorId,
        name: "Canceled history status fixture",
        url: "https://example.com/canceled-history-status",
        sourceType: "statuspage_incidents",
      }).returning();
      sourceId = source!.id;

      const [resolvedIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `canceled-history-resolved-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "resolved",
        lifecycle: "resolved",
        title: "Older resolved incident",
        summary: "A resolved incident outside Starter retention.",
        startedAt: oldIncidentAt,
        providerUpdatedAt: oldIncidentAt,
        resolvedAt: oldIncidentAt,
        sourceUrl: "https://example.com/canceled-history-resolved",
        detectedAt: oldIncidentAt,
        lastSeenAt: oldIncidentAt,
      }).returning();
      resolvedIncidentId = resolvedIncident!.id;

      const [unresolvedIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `canceled-history-unresolved-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "new",
        lifecycle: "investigating",
        title: "Older unresolved incident",
        summary: "An unresolved incident remains visible outside Starter retention.",
        startedAt: oldIncidentAt,
        providerUpdatedAt: oldIncidentAt,
        resolvedAt: null,
        sourceUrl: "https://example.com/canceled-history-unresolved",
        detectedAt: oldIncidentAt,
        lastSeenAt: oldIncidentAt,
      }).returning();
      unresolvedIncidentId = unresolvedIncident!.id;

      const { baseUrl, server: runningServer } = await startServer(app);
      server = runningServer;
      const response = await fetch(`${baseUrl}/api/incidents`, {
        headers: { authorization: `Bearer ${workspaceToken}` },
      });

      expect(response.status).toBe(200);
      const incidents = await response.json();
      expect(incidents).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: resolvedIncidentId })]),
      );
      expect(incidents).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: unresolvedIncidentId, resolvedAt: null })]),
      );
    } finally {
      if (server) await closeServer(server);
      if (resolvedIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, resolvedIncidentId));
      }
      if (unresolvedIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, unresolvedIncidentId));
      }
      if (sourceId !== undefined) {
        await db.delete(vendorSourcesTable).where(eq(vendorSourcesTable.id, sourceId));
      }
      if (vendorId !== undefined) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
      }
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("applies Starter incident history limits when a billing owner has no subscription record", async () => {
    const billingOwnerWorkspaceId = `missing-subscription-owner-${feedbackTestRunId}`;
    const workspaceId = `missing-subscription-child-${feedbackTestRunId}`;
    const userId = `missing-subscription-history-member-${feedbackTestRunId}`;
    const workspaceToken = createVendorWatchSessionToken({
      id: userId,
      role: "member",
      workspaceId,
    });
    const oldIncidentAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1_000);
    let vendorId: number | undefined;
    let sourceId: number | undefined;
    let resolvedIncidentId: number | undefined;
    let unresolvedIncidentId: number | undefined;
    let server: Server | undefined;

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: billingOwnerWorkspaceId,
        name: "Missing subscription billing owner",
        createdBy: userId,
      });
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Missing subscription child workspace",
        createdBy: userId,
        billingOwnerWorkspaceId,
      });
      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Missing subscription history provider",
        slug: `missing-subscription-history-${feedbackTestRunId}`,
        category: "Test provider",
        description: "Missing subscription history entitlement fixture",
        accent: "#123456",
      }).returning();
      vendorId = vendor!.id;

      const [source] = await db.insert(vendorSourcesTable).values({
        vendorId,
        name: "Missing subscription status fixture",
        url: "https://example.com/missing-subscription-history-status",
        sourceType: "statuspage_incidents",
      }).returning();
      sourceId = source!.id;

      const [resolvedIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `missing-subscription-history-resolved-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "resolved",
        lifecycle: "resolved",
        title: "Older resolved incident",
        summary: "A resolved incident outside Starter retention.",
        startedAt: oldIncidentAt,
        providerUpdatedAt: oldIncidentAt,
        resolvedAt: oldIncidentAt,
        sourceUrl: "https://example.com/missing-subscription-history-resolved",
        detectedAt: oldIncidentAt,
        lastSeenAt: oldIncidentAt,
      }).returning();
      resolvedIncidentId = resolvedIncident!.id;

      const [unresolvedIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `missing-subscription-history-unresolved-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "new",
        lifecycle: "investigating",
        title: "Older unresolved incident",
        summary: "An unresolved incident remains visible outside Starter retention.",
        startedAt: oldIncidentAt,
        providerUpdatedAt: oldIncidentAt,
        resolvedAt: null,
        sourceUrl: "https://example.com/missing-subscription-history-unresolved",
        detectedAt: oldIncidentAt,
        lastSeenAt: oldIncidentAt,
      }).returning();
      unresolvedIncidentId = unresolvedIncident!.id;

      const [subscription] = await db.select()
        .from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      expect(subscription).toBeUndefined();

      const { baseUrl, server: runningServer } = await startServer(app);
      server = runningServer;
      const response = await fetch(`${baseUrl}/api/incidents`, {
        headers: { authorization: `Bearer ${workspaceToken}` },
      });

      expect(response.status).toBe(200);
      const incidents = await response.json();
      expect(incidents).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: resolvedIncidentId })]),
      );
      expect(incidents).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: unresolvedIncidentId, resolvedAt: null })]),
      );
    } finally {
      if (server) await closeServer(server);
      if (resolvedIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, resolvedIncidentId));
      }
      if (unresolvedIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, unresolvedIncidentId));
      }
      if (sourceId !== undefined) {
        await db.delete(vendorSourcesTable).where(eq(vendorSourcesTable.id, sourceId));
      }
      if (vendorId !== undefined) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
      }
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, billingOwnerWorkspaceId));
    }
  });

  it.each([
    { plan: "pro" as const, oldHistoryDays: 45 },
    { plan: "team" as const, oldHistoryDays: 180 },
  ])("uses the billing owner's $plan history window for a child workspace", async ({
    plan,
    oldHistoryDays,
  }) => {
    const billingOwnerWorkspaceId = `paid-history-owner-${plan}-${feedbackTestRunId}`;
    const workspaceId = `paid-history-child-${plan}-${feedbackTestRunId}`;
    const userId = `paid-history-member-${plan}-${feedbackTestRunId}`;
    const workspaceToken = createVendorWatchSessionToken({
      id: userId,
      role: "member",
      workspaceId,
    });
    const oldIncidentAt = new Date(Date.now() - oldHistoryDays * 24 * 60 * 60 * 1_000);
    let vendorId: number | undefined;
    let sourceId: number | undefined;
    let changeId: number | undefined;
    let resolvedIncidentId: number | undefined;
    let server: Server | undefined;

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: billingOwnerWorkspaceId,
        name: `${plan} paid history billing owner`,
        createdBy: userId,
      });
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: `${plan} paid history child workspace`,
        createdBy: userId,
        billingOwnerWorkspaceId,
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: billingOwnerWorkspaceId,
        plan,
        status: "active",
        paddleSubscriptionId: `sub-paid-history-${plan}-${feedbackTestRunId}`,
        currentPeriodStartsAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      });

      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: `${plan} paid history provider`,
        slug: `paid-history-${plan}-${feedbackTestRunId}`,
        category: "Test provider",
        description: "Child workspace paid history entitlement fixture",
        accent: "#123456",
      }).returning();
      vendorId = vendor!.id;

      const [change] = await db.insert(changesTable).values({
        vendorId,
        title: `Older ${plan} change`,
        sourceType: "release",
        beforeText: "Previous provider behavior.",
        afterText: "Updated provider behavior.",
        evidenceUrl: `https://example.com/paid-history-${plan}-change`,
        detectedAt: oldIncidentAt,
      }).returning({ id: changesTable.id });
      changeId = change!.id;

      const [source] = await db.insert(vendorSourcesTable).values({
        vendorId,
        name: `${plan} paid history status fixture`,
        url: `https://example.com/paid-history-${plan}-status`,
        sourceType: "statuspage_incidents",
      }).returning();
      sourceId = source!.id;

      const [resolvedIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `paid-history-${plan}-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "resolved",
        lifecycle: "resolved",
        title: `Older resolved ${plan} incident`,
        summary: `A resolved incident within the ${plan} history window.`,
        startedAt: oldIncidentAt,
        providerUpdatedAt: oldIncidentAt,
        resolvedAt: oldIncidentAt,
        sourceUrl: `https://example.com/paid-history-${plan}-incident`,
        detectedAt: oldIncidentAt,
        lastSeenAt: oldIncidentAt,
      }).returning();
      resolvedIncidentId = resolvedIncident!.id;

      const [ownerSubscription] = await db.select({
        plan: vendorWatchSubscriptionsTable.plan,
        status: vendorWatchSubscriptionsTable.status,
      }).from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      const childSubscriptions = await db.select()
        .from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      expect(ownerSubscription).toEqual({ plan, status: "active" });
      expect(childSubscriptions).toHaveLength(0);

      const { baseUrl, server: runningServer } = await startServer(app);
      server = runningServer;
      const headers = { authorization: `Bearer ${workspaceToken}` };
      const [incidentsResponse, dashboardResponse, changesResponse] = await Promise.all([
        fetch(`${baseUrl}/api/incidents`, { headers }),
        fetch(`${baseUrl}/api/dashboard`, { headers }),
        fetch(`${baseUrl}/api/changes`, { headers }),
      ]);

      expect(incidentsResponse.status).toBe(200);
      expect(await incidentsResponse.json()).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: resolvedIncidentId })]),
      );
      expect(dashboardResponse.status).toBe(200);
      await expect(dashboardResponse.json()).resolves.toMatchObject({
        recentChanges: expect.arrayContaining([expect.objectContaining({ id: changeId })]),
      });
      expect(changesResponse.status).toBe(200);
      await expect(changesResponse.json()).resolves.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: changeId })]),
      );
    } finally {
      if (server) await closeServer(server);
      if (resolvedIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, resolvedIncidentId));
      }
      if (sourceId !== undefined) {
        await db.delete(vendorSourcesTable).where(eq(vendorSourcesTable.id, sourceId));
      }
      if (changeId !== undefined) {
        await db.delete(changesTable).where(eq(changesTable.id, changeId));
      }
      if (vendorId !== undefined) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
      }
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, billingOwnerWorkspaceId));
    }
  });

  it.each([
    { plan: "pro" as const, oldHistoryDays: 45 },
    { plan: "team" as const, oldHistoryDays: 180 },
  ])("keeps child impact detail, history, and CSV visible in the active $plan window", async ({
    plan,
    oldHistoryDays,
  }) => {
    const billingOwnerWorkspaceId = `paid-impact-owner-${plan}-${feedbackTestRunId}`;
    const workspaceId = `paid-impact-child-${plan}-${feedbackTestRunId}`;
    const userId = `paid-impact-member-${plan}-${feedbackTestRunId}`;
    const workspaceToken = createVendorWatchSessionToken({
      id: userId,
      role: "member",
      workspaceId,
    });
    const oldChangeAt = new Date(Date.now() - oldHistoryDays * 24 * 60 * 60 * 1_000);
    const mitigation = `Preserve ${plan} impact history`;
    let vendorId: number | undefined;
    let changeId: number | undefined;
    let server: Server | undefined;

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: billingOwnerWorkspaceId,
        name: `${plan} impact billing owner`,
        createdBy: userId,
      });
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: `${plan} impact child workspace`,
        createdBy: userId,
        billingOwnerWorkspaceId,
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: billingOwnerWorkspaceId,
        plan,
        status: "active",
        paddleSubscriptionId: `sub-paid-impact-${plan}-${feedbackTestRunId}`,
        currentPeriodStartsAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      });

      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: `${plan} paid impact provider`,
        slug: `paid-impact-${plan}-${feedbackTestRunId}`,
        category: "Test provider",
        description: "Child workspace impact history entitlement fixture",
        accent: "#123456",
      }).returning();
      vendorId = vendor!.id;

      const [change] = await db.insert(changesTable).values({
        vendorId,
        title: `Older ${plan} impact change`,
        sourceType: "release",
        beforeText: "The previous provider behavior.",
        afterText: "The updated provider behavior.",
        evidenceUrl: `https://example.com/paid-impact-${plan}`,
        detectedAt: oldChangeAt,
      }).returning();
      changeId = change!.id;

      await db.insert(changeImpactsTable).values({
        workspaceId,
        changeId,
        decision: "monitor",
        mitigation,
        version: 1,
        updatedAt: oldChangeAt,
        updatedBy: userId,
      });
      await db.insert(changeImpactHistoryTable).values({
        workspaceId,
        changeId,
        version: 1,
        actorUserId: userId,
        actorDisplayName: `${plan} history fixture actor`,
        createdAt: oldChangeAt,
        beforeState: {
          ownerUserId: null,
          decision: null,
          mitigation: null,
          affectedServices: [],
        },
        afterState: {
          ownerUserId: null,
          decision: "monitor",
          mitigation,
          affectedServices: [],
        },
      });

      const [ownerSubscription] = await db.select({
        plan: vendorWatchSubscriptionsTable.plan,
        status: vendorWatchSubscriptionsTable.status,
      }).from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      const childSubscriptions = await db.select()
        .from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      expect(ownerSubscription).toEqual({ plan, status: "active" });
      expect(childSubscriptions).toHaveLength(0);

      const { baseUrl, server: runningServer } = await startServer(app);
      server = runningServer;
      const headers = { authorization: `Bearer ${workspaceToken}` };
      const [impactResponse, historyResponse, csvResponse] = await Promise.all([
        fetch(`${baseUrl}/api/changes/${changeId}/impact`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeId}/impact/history`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeId}/impact/history.csv`, { headers }),
      ]);

      expect(impactResponse.status).toBe(200);
      await expect(impactResponse.json()).resolves.toMatchObject({
        changeId,
        decision: "monitor",
        mitigation,
        version: 1,
      });

      expect(historyResponse.status).toBe(200);
      await expect(historyResponse.json()).resolves.toMatchObject({
        entries: [expect.objectContaining({
          version: 1,
          afterState: expect.objectContaining({ decision: "monitor", mitigation }),
        })],
        hasMore: false,
        nextCursor: null,
      });

      expect(csvResponse.status).toBe(200);
      expect(csvResponse.headers.get("content-type")).toContain("text/csv");
      const csv = await csvResponse.text();
      expect(csv).toContain(`${plan} history fixture actor`);
      expect(csv).toContain(mitigation);
    } finally {
      if (server) await closeServer(server);
      if (changeId !== undefined) {
        await db.delete(changeImpactsTable).where(eq(changeImpactsTable.changeId, changeId));
        await db.delete(changeImpactHistoryTable)
          .where(eq(changeImpactHistoryTable.changeId, changeId));
        await db.delete(changesTable).where(eq(changesTable.id, changeId));
      }
      if (vendorId !== undefined) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
      }
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, billingOwnerWorkspaceId));
    }
  });

  it.each([
    { loss: "cancels", status: "canceled" as const, periodEndOffsetMs: 30 * 24 * 60 * 60 * 1_000 },
    { loss: "expires", status: "active" as const, periodEndOffsetMs: -1_000 },
  ])("applies Starter dashboard, change, and incident history when a child billing owner $loss", async ({
    loss,
    status,
    periodEndOffsetMs,
  }) => {
    const billingOwnerWorkspaceId = `lost-paid-history-owner-${loss}-${feedbackTestRunId}`;
    const workspaceId = `lost-paid-history-child-${loss}-${feedbackTestRunId}`;
    const userId = `lost-paid-history-member-${loss}-${feedbackTestRunId}`;
    const workspaceToken = createVendorWatchSessionToken({
      id: userId,
      role: "member",
      workspaceId,
    });
    const now = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    const historyWindowMs = 30 * 24 * 60 * 60 * 1_000;
    const oldChangeAt = new Date(now - historyWindowMs - 1);
    const cutoffChangeAt = new Date(now - historyWindowMs);
    const recentChangeAt = new Date(now - historyWindowMs + 1);
    const oldIncidentAt = new Date(now - historyWindowMs - 1);
    const cutoffIncidentAt = new Date(now - historyWindowMs);
    const recentIncidentAt = new Date(now - historyWindowMs + 1);
    let vendorId: number | undefined;
    let sourceId: number | undefined;
    let changeIds: number[] = [];
    let resolvedIncidentId: number | undefined;
    let cutoffIncidentId: number | undefined;
    let recentIncidentId: number | undefined;
    let unresolvedIncidentId: number | undefined;
    let server: Server | undefined;

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: billingOwnerWorkspaceId,
        name: `Billing owner that ${loss}`,
        createdBy: userId,
      });
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: `Child workspace after owner ${loss}`,
        createdBy: userId,
        billingOwnerWorkspaceId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId,
        userId,
        role: "member",
        status: "active",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: billingOwnerWorkspaceId,
        plan: "pro",
        status,
        paddleSubscriptionId: `sub-lost-paid-history-${loss}-${feedbackTestRunId}`,
        currentPeriodStartsAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: new Date(Date.now() + periodEndOffsetMs),
      });
      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: `Billing owner ${loss} history provider`,
        slug: `lost-paid-history-${loss}-${feedbackTestRunId}`,
        category: "Test provider",
        description: "Child workspace history after billing owner loses paid access.",
        accent: "#123456",
      }).returning();
      vendorId = vendor!.id;

      const changes = await db.insert(changesTable).values([
        {
          vendorId,
          title: "Change outside Starter history",
          sourceType: "release",
          beforeText: "Previous provider behavior.",
          afterText: "Updated provider behavior.",
          evidenceUrl: `https://example.com/lost-paid-history-old-change-${loss}`,
          detectedAt: oldChangeAt,
        },
        {
          vendorId,
          title: "Change exactly at Starter history cutoff",
          sourceType: "release",
          beforeText: "Provider behavior before the cutoff.",
          afterText: "Provider behavior exactly at the cutoff.",
          evidenceUrl: `https://example.com/lost-paid-history-cutoff-change-${loss}`,
          detectedAt: cutoffChangeAt,
        },
        {
          vendorId,
          title: "Recent change within Starter history",
          sourceType: "release",
          beforeText: "Earlier provider behavior.",
          afterText: "Recent provider behavior.",
          evidenceUrl: `https://example.com/lost-paid-history-recent-change-${loss}`,
          detectedAt: recentChangeAt,
        },
      ]).returning({ id: changesTable.id });
      changeIds = changes.map(({ id }) => id);
      const [oldChangeId] = changeIds;
      const oldSnapshot = {
        ownerUserId: null,
        decision: "monitor" as const,
        mitigation: null,
        affectedServices: [],
      };
      await db.insert(changeImpactHistoryTable).values({
        workspaceId,
        changeId: oldChangeId!,
        version: 1,
        actorUserId: userId,
        actorDisplayName: "History fixture actor",
        beforeState: { ...oldSnapshot, decision: null },
        afterState: oldSnapshot,
      });

      const [source] = await db.insert(vendorSourcesTable).values({
        vendorId,
        name: "Billing owner history status fixture",
        url: `https://example.com/lost-paid-history-${loss}`,
        sourceType: "statuspage_incidents",
      }).returning();
      sourceId = source!.id;

      const [resolvedIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `lost-paid-history-resolved-${loss}-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "resolved",
        lifecycle: "resolved",
        title: "Resolved incident outside Starter history",
        summary: "A resolved incident older than the Starter history window.",
        startedAt: oldIncidentAt,
        providerUpdatedAt: oldIncidentAt,
        resolvedAt: oldIncidentAt,
        sourceUrl: `https://example.com/lost-paid-history-resolved-${loss}`,
        detectedAt: oldIncidentAt,
        lastSeenAt: oldIncidentAt,
      }).returning();
      resolvedIncidentId = resolvedIncident!.id;

      const [cutoffIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `lost-paid-history-cutoff-${loss}-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "resolved",
        lifecycle: "resolved",
        title: "Resolved incident at Starter history cutoff",
        summary: "A resolved incident exactly at the Starter history cutoff.",
        startedAt: cutoffIncidentAt,
        providerUpdatedAt: cutoffIncidentAt,
        resolvedAt: cutoffIncidentAt,
        sourceUrl: `https://example.com/lost-paid-history-cutoff-${loss}`,
        detectedAt: cutoffIncidentAt,
        lastSeenAt: cutoffIncidentAt,
      }).returning();
      cutoffIncidentId = cutoffIncident!.id;

      const [recentIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `lost-paid-history-recent-${loss}-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "resolved",
        lifecycle: "resolved",
        title: "Recent resolved incident within Starter history",
        summary: "A resolved incident within the Starter history window.",
        startedAt: recentIncidentAt,
        providerUpdatedAt: recentIncidentAt,
        resolvedAt: recentIncidentAt,
        sourceUrl: `https://example.com/lost-paid-history-recent-${loss}`,
        detectedAt: recentIncidentAt,
        lastSeenAt: recentIncidentAt,
      }).returning();
      recentIncidentId = recentIncident!.id;

      const [unresolvedIncident] = await db.insert(vendorStatusIncidentsTable).values({
        vendorId,
        sourceId,
        incidentIdentity: `lost-paid-history-unresolved-${loss}-${feedbackTestRunId}`,
        kind: "incident",
        eventType: "new",
        lifecycle: "investigating",
        title: "Unresolved incident outside Starter history",
        summary: "An unresolved incident remains visible regardless of its age.",
        startedAt: oldIncidentAt,
        providerUpdatedAt: oldIncidentAt,
        resolvedAt: null,
        sourceUrl: `https://example.com/lost-paid-history-unresolved-${loss}`,
        detectedAt: oldIncidentAt,
        lastSeenAt: oldIncidentAt,
      }).returning();
      unresolvedIncidentId = unresolvedIncident!.id;

      const { baseUrl, server: runningServer } = await startServer(app);
      server = runningServer;
      const headers = { authorization: `Bearer ${workspaceToken}` };
      const patchReview = (changeId: number) => fetch(
        `${baseUrl}/api/changes/${changeId}/review`,
        {
          method: "PATCH",
          headers: {
            ...headers,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            status: "resolved",
            reviewer: "Starter history regression test",
          }),
        },
      );
      const [
        dashboardResponse,
        changesResponse,
        incidentsResponse,
        oldChangeDetailResponse,
        cutoffChangeDetailResponse,
        recentChangeDetailResponse,
        oldChangeReviewResponse,
        cutoffChangeReviewResponse,
      ] = await Promise.all([
        fetch(`${baseUrl}/api/dashboard`, { headers }),
        fetch(`${baseUrl}/api/changes`, { headers }),
        fetch(`${baseUrl}/api/incidents`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeIds[0]}`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeIds[1]}`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeIds[2]}`, { headers }),
        patchReview(changeIds[0]!),
        patchReview(changeIds[1]!),
      ]);
      const [
        oldChangeImpactSaveResponse,
        cutoffChangeImpactSaveResponse,
      ] = await Promise.all([
        fetch(`${baseUrl}/api/changes/${changeIds[0]}/impact`, {
          method: "PUT",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            decision: "no_action",
            expectedVersion: 0,
            expectedReviewStatus: "needs_review",
            updateReviewStatus: true,
            ownerUserId: userId,
            affectedServiceIds: [],
            mitigation: null,
          }),
        }),
        fetch(`${baseUrl}/api/changes/${changeIds[1]}/impact`, {
          method: "PUT",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            decision: "no_action",
            expectedVersion: 0,
            expectedReviewStatus: "resolved",
            updateReviewStatus: true,
            ownerUserId: userId,
            affectedServiceIds: [],
            mitigation: null,
          }),
        }),
      ]);
      const [
        oldChangeImpactReadResponse,
        cutoffChangeImpactReadResponse,
        oldChangeImpactHistoryResponse,
        cutoffChangeImpactHistoryResponse,
        oldChangeImpactCsvResponse,
        cutoffChangeImpactCsvResponse,
      ] = await Promise.all([
        fetch(`${baseUrl}/api/changes/${changeIds[0]}/impact`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeIds[1]}/impact`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeIds[0]}/impact/history`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeIds[1]}/impact/history`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeIds[0]}/impact/history.csv`, { headers }),
        fetch(`${baseUrl}/api/changes/${changeIds[1]}/impact/history.csv`, { headers }),
      ]);

      expect(oldChangeReviewResponse.status).toBe(404);
      expect(cutoffChangeReviewResponse.status).toBe(200);
      expect(oldChangeImpactSaveResponse.status).toBe(404);
      expect(cutoffChangeImpactSaveResponse.status).toBe(200);
      await expect(cutoffChangeImpactSaveResponse.json()).resolves.toMatchObject({
        changeId: changeIds[1],
        decision: "no_action",
        reviewStatus: "resolved",
      });
      expect(oldChangeImpactReadResponse.status).toBe(404);
      expect(cutoffChangeImpactReadResponse.status).toBe(200);
      await expect(cutoffChangeImpactReadResponse.json()).resolves.toMatchObject({
        changeId: changeIds[1],
        decision: "no_action",
      });
      expect(oldChangeImpactHistoryResponse.status).toBe(404);
      expect(cutoffChangeImpactHistoryResponse.status).toBe(200);
      await expect(cutoffChangeImpactHistoryResponse.json()).resolves.toMatchObject({
        entries: [expect.objectContaining({
          afterState: expect.objectContaining({ decision: "no_action" }),
        })],
      });
      expect(oldChangeImpactCsvResponse.status).toBe(404);
      expect(cutoffChangeImpactCsvResponse.status).toBe(200);
      expect(await cutoffChangeImpactCsvResponse.text()).toContain("no_action");
      await expect(cutoffChangeReviewResponse.json()).resolves.toMatchObject({
        id: changeIds[1],
        status: "resolved",
      });
      expect(changesResponse.status).toBe(200);
      const changesBody = await changesResponse.json();
      expect(dashboardResponse.status).toBe(200);
      const dashboardBody = await dashboardResponse.json();
      expect(dashboardBody.recentChanges).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: changeIds[0] })]),
      );
      expect(dashboardBody.recentChanges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: changeIds[1] }),
          expect.objectContaining({ id: changeIds[2] }),
        ]),
      );
      expect(changesBody).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: changeIds[0] })]),
      );
      expect(changesBody).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: changeIds[1] }),
          expect.objectContaining({ id: changeIds[2] }),
        ]),
      );
      expect(oldChangeDetailResponse.status).toBe(404);
      expect(cutoffChangeDetailResponse.status).toBe(200);
      await expect(cutoffChangeDetailResponse.json()).resolves.toMatchObject({
        id: changeIds[1],
      });
      expect(recentChangeDetailResponse.status).toBe(200);
      await expect(recentChangeDetailResponse.json()).resolves.toMatchObject({
        id: changeIds[2],
      });

      expect(incidentsResponse.status).toBe(200);
      const incidents = await incidentsResponse.json();
      expect(incidents).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: resolvedIncidentId })]),
      );
      expect(incidents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: cutoffIncidentId }),
          expect.objectContaining({ id: recentIncidentId }),
        ]),
      );
      expect(incidents).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: unresolvedIncidentId, resolvedAt: null })]),
      );

      await db.update(vendorWatchSubscriptionsTable)
        .set({
          status: "active",
          currentPeriodStartsAt: new Date(now),
          currentPeriodEndsAt: new Date(now + 30 * 24 * 60 * 60 * 1_000),
        })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));

      const [renewedDashboardResponse, renewedIncidentsResponse] = await Promise.all([
        fetch(`${baseUrl}/api/dashboard`, { headers }),
        fetch(`${baseUrl}/api/incidents`, { headers }),
      ]);
      expect(renewedDashboardResponse.status).toBe(200);
      await expect(renewedDashboardResponse.json()).resolves.toMatchObject({
        recentChanges: expect.arrayContaining([
          expect.objectContaining({ id: changeIds[0] }),
        ]),
      });
      expect(renewedIncidentsResponse.status).toBe(200);
      await expect(renewedIncidentsResponse.json()).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: resolvedIncidentId }),
        ]),
      );
    } finally {
      if (server) await closeServer(server);
      dateNowSpy.mockRestore();
      if (resolvedIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, resolvedIncidentId));
      }
      if (cutoffIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, cutoffIncidentId));
      }
      if (recentIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, recentIncidentId));
      }
      if (unresolvedIncidentId !== undefined) {
        await db.delete(vendorStatusIncidentsTable)
          .where(eq(vendorStatusIncidentsTable.id, unresolvedIncidentId));
      }
      if (changeIds.length > 0) {
        await db.delete(changeImpactHistoryTable)
          .where(inArray(changeImpactHistoryTable.changeId, changeIds));
        await db.delete(impactedServicesTable)
          .where(inArray(impactedServicesTable.changeId, changeIds));
        await db.delete(changeImpactsTable)
          .where(inArray(changeImpactsTable.changeId, changeIds));
        await db.delete(changesTable).where(inArray(changesTable.id, changeIds));
      }
      if (sourceId !== undefined) {
        await db.delete(vendorSourcesTable).where(eq(vendorSourcesTable.id, sourceId));
      }
      if (vendorId !== undefined) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
      }
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      await db.delete(vendorWatchMembersTable).where(and(
        eq(vendorWatchMembersTable.workspaceId, workspaceId),
        eq(vendorWatchMembersTable.userId, userId),
      ));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, billingOwnerWorkspaceId));
    }
  });

  it("restricts global AI routing to platform operators without exposing credentials", async () => {
    const operatorEmail = `ai-operator-${aiSettingsTestRunId}@example.com`;
    const previousAdminEmails = process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;
    const operatorToken = createVendorWatchSessionToken({
      id: `ai-operator-${aiSettingsTestRunId}`,
      role: "member",
      email: operatorEmail,
      authProvider: "google",
    });
    const memberToken = createVendorWatchSessionToken({
      id: `ai-settings-member-${aiSettingsTestRunId}`,
      role: "member",
      workspaceId: aiSettingsWorkspace,
    });
    const adminToken = createVendorWatchSessionToken({
      id: `ai-settings-admin-${aiSettingsTestRunId}`,
      role: "admin",
      workspaceId: aiSettingsWorkspace,
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const [operatorResponse, memberResponse, adminResponse, oldRouteResponse] = await Promise.all([
        fetch(`${baseUrl}/api/platform/ai/settings`, {
          headers: { authorization: `Bearer ${operatorToken}` },
        }),
        fetch(`${baseUrl}/api/platform/ai/settings`, {
          headers: { authorization: `Bearer ${memberToken}` },
        }),
        fetch(`${baseUrl}/api/platform/ai/settings`, {
          headers: { authorization: `Bearer ${adminToken}` },
        }),
        fetch(`${baseUrl}/api/ai/settings`, {
          headers: { authorization: `Bearer ${adminToken}` },
        }),
      ]);

      expect(operatorResponse.status).toBe(200);
      const body = await operatorResponse.json() as Record<string, unknown>;
      expect(body).toMatchObject({
        analysisPrimaryProvider: "replicate",
        analysisFallbackProvider: null,
        availableProviders: [
          expect.objectContaining({ id: "replicate", enabled: true }),
          expect.objectContaining({ id: "openai", enabled: false }),
        ],
      });
      expect(JSON.stringify(body).toLowerCase()).not.toMatch(/api[_-]?key|secret|credential/);

      await db.insert(aiProviderSettingsTable).values({
        workspaceId: aiSettingsWorkspace,
        analysisPrimaryProvider: "openai",
        analysisFallbackProvider: null,
      });
      const effectiveRouting = await vendorWatchAnalysis.getOrCreateAiProviderSettings();
      expect(effectiveRouting).toMatchObject({
        workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        analysisPrimaryProvider: "replicate",
        analysisFallbackProvider: null,
      });

      expect(memberResponse.status).toBe(403);
      expect(adminResponse.status).toBe(403);
      expect(oldRouteResponse.status).toBe(404);

      const unavailable = await fetch(`${baseUrl}/api/platform/ai/settings`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          analysisPrimaryProvider: "openai",
          analysisFallbackProvider: null,
        }),
      });
      expect(unavailable.status).toBe(409);
      await expect(unavailable.json()).resolves.toEqual({
        error: "A selected AI provider is not connected",
      });
    } finally {
      await closeServer(server);
      if (previousAdminEmails === undefined) delete process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
      else process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = previousAdminEmails;
    }
  });

  it("records global AI routing changes in the platform audit workspace", async () => {
    const operatorEmail = `ai-audit-operator-${aiRoutingAuditTestRunId}@example.com`;
    const previousAdminEmails = process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;
    const [previousSettings] = await db.select().from(aiProviderSettingsTable)
      .where(eq(aiProviderSettingsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID));
    await db.insert(aiProviderSettingsTable).values({
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      analysisPrimaryProvider: "openai",
      analysisFallbackProvider: null,
    }).onConflictDoUpdate({
      target: aiProviderSettingsTable.workspaceId,
      set: { analysisPrimaryProvider: "openai", analysisFallbackProvider: null },
    });
    const operatorToken = createVendorWatchSessionToken({
      id: aiRoutingAuditAdminId,
      role: "member",
      email: operatorEmail,
      authProvider: "google",
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const response = await fetch(`${baseUrl}/api/platform/ai/settings`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          analysisPrimaryProvider: "replicate",
          analysisFallbackProvider: null,
        }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        analysisPrimaryProvider: "replicate",
        analysisFallbackProvider: null,
      });
      const [audit] = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
          eq(vendorWatchAdminAuditLogsTable.actorUserId, aiRoutingAuditAdminId),
          eq(vendorWatchAdminAuditLogsTable.action, "ai.routing_updated"),
        ));
      expect(audit).toMatchObject({
        workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        actorUserId: aiRoutingAuditAdminId,
        action: "ai.routing_updated",
        targetType: "ai_provider_settings",
        metadata: {
          previous: { primaryProvider: "openai", fallbackProvider: null },
          next: { primaryProvider: "replicate", fallbackProvider: null },
        },
      });
      expect(audit?.createdAt).toEqual(expect.any(Date));
      expect(JSON.stringify(audit?.metadata).toLowerCase()).not.toMatch(/api[_-]?key|secret|credential/);
    } finally {
      await closeServer(server);
      await db.delete(vendorWatchAdminAuditLogsTable).where(eq(
        vendorWatchAdminAuditLogsTable.actorUserId,
        aiRoutingAuditAdminId,
      ));
      if (previousSettings) {
        await db.update(aiProviderSettingsTable)
          .set({
            analysisPrimaryProvider: previousSettings.analysisPrimaryProvider,
            analysisFallbackProvider: previousSettings.analysisFallbackProvider,
            updatedAt: previousSettings.updatedAt,
          })
          .where(eq(aiProviderSettingsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID));
      } else {
        await db.delete(aiProviderSettingsTable)
          .where(eq(aiProviderSettingsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID));
      }
      if (previousAdminEmails === undefined) delete process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
      else process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = previousAdminEmails;
    }
  });

  it("rolls back global AI routing when the platform audit record cannot be saved", async () => {
    const operatorEmail = `ai-audit-failure-${aiRoutingAuditTestRunId}@example.com`;
    const previousAdminEmails = process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;
    const [previousSettings] = await db.select().from(aiProviderSettingsTable)
      .where(eq(aiProviderSettingsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID));
    await db.insert(aiProviderSettingsTable).values({
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      analysisPrimaryProvider: "openai",
      analysisFallbackProvider: null,
    }).onConflictDoUpdate({
      target: aiProviderSettingsTable.workspaceId,
      set: { analysisPrimaryProvider: "openai", analysisFallbackProvider: null },
    });
    const operatorToken = createVendorWatchSessionToken({
      id: aiRoutingAuditAdminId,
      role: "member",
      email: operatorEmail,
      authProvider: "google",
    });
    const { baseUrl, server } = await startServer(app);

    try {
      await db.execute(sql`
        drop trigger if exists vendor_watch_test_fail_ai_routing_audit_trigger
        on vendor_watch_admin_audit_logs
      `);
      await db.execute(sql`
        create or replace function vendor_watch_test_fail_ai_routing_audit()
        returns trigger
        language plpgsql
        as $function$
        begin
          if new.action = 'ai.routing_updated' then
            raise exception 'forced AI routing audit failure';
          end if;
          return new;
        end;
        $function$
      `);
      await db.execute(sql`
        create trigger vendor_watch_test_fail_ai_routing_audit_trigger
        before insert on vendor_watch_admin_audit_logs
        for each row execute function vendor_watch_test_fail_ai_routing_audit()
      `);

      const response = await fetch(`${baseUrl}/api/platform/ai/settings`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          analysisPrimaryProvider: "replicate",
          analysisFallbackProvider: null,
        }),
      });
      expect(response.status).toBe(500);

      const [settings] = await db.select().from(aiProviderSettingsTable)
        .where(eq(aiProviderSettingsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID));
      expect(settings).toMatchObject({
        analysisPrimaryProvider: "openai",
        analysisFallbackProvider: null,
      });

      const audits = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
          eq(vendorWatchAdminAuditLogsTable.action, "ai.routing_updated"),
          eq(vendorWatchAdminAuditLogsTable.actorUserId, aiRoutingAuditAdminId),
        ));
      expect(audits).toHaveLength(0);
    } finally {
      await closeServer(server);
      await db.execute(sql`
        drop trigger if exists vendor_watch_test_fail_ai_routing_audit_trigger
        on vendor_watch_admin_audit_logs
      `);
      await db.execute(sql`
        drop function if exists vendor_watch_test_fail_ai_routing_audit()
      `);
      if (previousSettings) {
        await db.update(aiProviderSettingsTable)
          .set({
            analysisPrimaryProvider: previousSettings.analysisPrimaryProvider,
            analysisFallbackProvider: previousSettings.analysisFallbackProvider,
            updatedAt: previousSettings.updatedAt,
          })
          .where(eq(aiProviderSettingsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID));
      } else {
        await db.delete(aiProviderSettingsTable)
          .where(eq(aiProviderSettingsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID));
      }
      if (previousAdminEmails === undefined) delete process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS;
      else process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = previousAdminEmails;
    }
  });

  it("returns an in-progress response without creating a duplicate scan run", async () => {
    const lock = await tryAcquireWorkspaceScanLock(scanLockWorkspace);
    expect(lock).not.toBeNull();
    const adminToken = createVendorWatchSessionToken({
      id: `scan-lock-admin-${scanLockTestRunId}`,
      role: "admin",
      workspaceId: scanLockWorkspace,
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const response = await fetch(`${baseUrl}/api/admin/scans`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirmed: true }),
      });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: "A Vendors Eye scan is already running",
      });
      const runs = await db
        .select()
        .from(vendorWatchScanRunsTable)
        .where(eq(vendorWatchScanRunsTable.workspaceId, scanLockWorkspace));
      expect(runs).toHaveLength(0);
    } finally {
      await closeServer(server);
      await lock!.release();
    }
  });

  it("requires explicit confirmation in generated admin mutation contracts", () => {
    expect(CreateAdminScanBody.safeParse({}).success).toBe(false);
    expect(CreateAdminScanBody.safeParse({ confirmed: false }).success).toBe(false);
    expect(CreateAdminScanBody.safeParse({ confirmed: true }).success).toBe(true);
    expect(
      UpdatePlatformSourceBody.safeParse({
        confirmed: true,
        enabled: false,
      }).success,
    ).toBe(true);
    expect(UpdatePlatformSourceBody.safeParse({ confirmed: true }).success).toBe(false);
  });

  it("denies members before an administrator mutation handler executes", async () => {
    const protectedApp = express();
    let mutationCalls = 0;
    protectedApp.patch(
      "/admin/test-mutation",
      requireVendorWatchAuth,
      requireVendorWatchAdmin,
      (_request, response) => {
        mutationCalls += 1;
        response.json({ ok: true });
      },
    );
    const memberToken = createVendorWatchSessionToken({
      id: `member-${Date.now()}-${Math.random()}`,
      role: "member",
    });
    const adminToken = createVendorWatchSessionToken({
      id: `admin-${Date.now()}-${Math.random()}`,
      role: "admin",
    });
    const { baseUrl, server } = await startServer(protectedApp);
    try {
      const memberResponse = await fetch(`${baseUrl}/admin/test-mutation`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(memberResponse.status).toBe(403);
      expect(mutationCalls).toBe(0);

      const adminResponse = await fetch(`${baseUrl}/admin/test-mutation`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(adminResponse.status).toBe(200);
      expect(mutationCalls).toBe(1);
    } finally {
      await closeServer(server);
    }
  });

  it("blocks unauthenticated reads and analysis before route work can run", async () => {
    const { baseUrl, server } = await startServer(app);
    try {
      const [profile, analysis] = await Promise.all([
        fetch(`${baseUrl}/api/profile`),
        fetch(`${baseUrl}/api/changes/1/analyze`, { method: "POST" }),
      ]);
      expect(profile.status).toBe(401);
      expect(analysis.status).toBe(401);
    } finally {
      await closeServer(server);
    }
  });

  it("only emits CORS credentials for an approved application origin", async () => {
    const { baseUrl, server } = await startServer(app);
    try {
      const [approved, denied] = await Promise.all([
        fetch(`${baseUrl}/api/profile`, {
          headers: { origin: "https://approved.vendor-watch.test" },
        }),
        fetch(`${baseUrl}/api/profile`, {
          headers: { origin: "https://unapproved.example" },
        }),
      ]);
      expect(approved.headers.get("access-control-allow-origin")).toBe(
        "https://approved.vendor-watch.test",
      );
      expect(approved.headers.get("access-control-allow-credentials")).toBe("true");
      expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await closeServer(server);
    }
  });
});

describe("Vendor Watch feedback review API", () => {
  it("lets a platform operator review customer feedback and audit the action", async () => {
    const reviewWorkspaceId = `review-workspace-${feedbackTestRunId}`;
    const secondWorkspaceId = `review-workspace-second-${feedbackTestRunId}`;
    const operatorEmail = `feedback-operator-${feedbackTestRunId}@example.com`;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: reviewWorkspaceId,
      name: "Review workspace",
      createdBy: feedbackAdminId,
    });
    await db.insert(workspaceExposureProfilesTable).values({
      workspaceId: reviewWorkspaceId,
      companyName: "Pilot Engineering",
    });
    await db.insert(vendorWatchWorkspacesTable).values({
      id: secondWorkspaceId,
      name: "Risk workspace",
      createdBy: `${feedbackAdminId}-second`,
    });
    const [secondWorkspaceFeedback] = await db.insert(vendorWatchFeedbackTable).values({
      workspaceId: secondWorkspaceId,
      userId: `${feedbackMemberId}-second`,
      category: "feature_request",
      message: `${feedbackMessagePrefix} feedback from a second workspace`,
      contextPath: "/app/vendors",
    }).returning();
    const memberToken = createVendorWatchSessionToken({
      id: feedbackMemberId,
      role: "member",
      workspaceId: reviewWorkspaceId,
    });
    const operatorToken = createVendorWatchSessionToken({
      id: feedbackAdminId,
      role: "member",
      email: operatorEmail,
      authProvider: "google",
    });
    const workspaceAdminToken = createVendorWatchSessionToken({
      id: `${feedbackAdminId}-workspace`,
      role: "admin",
      workspaceId: reviewWorkspaceId,
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const createResponse = await fetch(`${baseUrl}/api/feedback`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${memberToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          category: "bug",
          rating: 5,
          message: `${feedbackMessagePrefix} filterable bug`,
          contextPath: "/app/changes",
        }),
      });
      expect(createResponse.status).toBe(201);
      const created = await createResponse.json() as { id: number };

      const unauthorizedList = await fetch(`${baseUrl}/api/platform/feedback`, {
        headers: { authorization: `Bearer ${workspaceAdminToken}` },
      });
      expect(unauthorizedList.status).toBe(403);
      const unauthorizedUpdate = await fetch(`${baseUrl}/api/platform/feedback/${created.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${workspaceAdminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "closed", internalNote: "Not authorized." }),
      });
      expect(unauthorizedUpdate.status).toBe(403);

      const updateResponse = await fetch(`${baseUrl}/api/platform/feedback/${created.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          status: "reviewing",
          internalNote: "Reproduce against the latest provider snapshot.",
        }),
      });
      expect(updateResponse.status).toBe(200);
      const updated = await updateResponse.json();
      expect(updated).toMatchObject({
        id: created.id,
        workspaceId: reviewWorkspaceId,
        category: "bug",
        status: "reviewing",
        internalNote: "Reproduce against the latest provider snapshot.",
        statusUpdatedBy: feedbackAdminId,
        companyName: "Pilot Engineering",
        workspaceName: "Review workspace",
      });
      expect(updated.statusUpdatedAt).toEqual(expect.any(String));

      const filteredResponse = await fetch(
        `${baseUrl}/api/platform/feedback?status=reviewing&category=bug&rating=5&contextPath=%2Fapp%2Fchanges`,
        { headers: { authorization: `Bearer ${operatorToken}` } },
      );
      expect(filteredResponse.status).toBe(200);
      const filtered = await filteredResponse.json();
      expect(filtered).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: created.id,
          status: "reviewing",
          internalNote: "Reproduce against the latest provider snapshot.",
          statusUpdatedBy: feedbackAdminId,
          workspaceName: "Review workspace",
        }),
      ]));
      const allFeedbackResponse = await fetch(`${baseUrl}/api/platform/feedback`, {
        headers: { authorization: `Bearer ${operatorToken}` },
      });
      expect(allFeedbackResponse.status).toBe(200);
      const allFeedback = await allFeedbackResponse.json();
      expect(allFeedback).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: created.id,
          workspaceName: "Review workspace",
        }),
        expect.objectContaining({
          id: secondWorkspaceFeedback!.id,
          workspaceName: "Risk workspace",
        }),
      ]));

      const [persisted] = await db.select().from(vendorWatchFeedbackTable)
        .where(eq(vendorWatchFeedbackTable.id, created.id));
      expect(persisted).toMatchObject({
        workspaceId: reviewWorkspaceId,
        status: "reviewing",
        internalNote: "Reproduce against the latest provider snapshot.",
        statusUpdatedBy: feedbackAdminId,
      });
      expect(persisted?.statusUpdatedAt).toEqual(expect.any(Date));

      const [audit] = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.actorUserId, feedbackAdminId),
          eq(vendorWatchAdminAuditLogsTable.action, "platform.feedback_review_updated"),
          eq(vendorWatchAdminAuditLogsTable.targetId, String(created.id)),
        ));
      expect(audit).toMatchObject({
        workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        actorUserId: feedbackAdminId,
        action: "platform.feedback_review_updated",
        targetType: "feedback",
        targetId: String(created.id),
        metadata: {
          previousStatus: "new",
          status: "reviewing",
          hasInternalNote: true,
          workspaceId: reviewWorkspaceId,
        },
      });
      expect(audit?.createdAt).toEqual(expect.any(Date));

      const defaultWorkspaceAudit = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
          eq(vendorWatchAdminAuditLogsTable.actorUserId, feedbackAdminId),
          eq(vendorWatchAdminAuditLogsTable.action, "platform.feedback_review_updated"),
          eq(vendorWatchAdminAuditLogsTable.targetId, String(created.id)),
        ));
      expect(defaultWorkspaceAudit).toHaveLength(1);

      const legacyWorkspaceQueue = await fetch(`${baseUrl}/api/admin/feedback`, {
        headers: { authorization: `Bearer ${workspaceAdminToken}` },
      });
      expect(legacyWorkspaceQueue.status).toBe(404);
    } finally {
      await closeServer(server);
      await db.delete(workspaceExposureProfilesTable)
        .where(eq(workspaceExposureProfilesTable.workspaceId, reviewWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [reviewWorkspaceId, secondWorkspaceId]));
    }
  });

  it("rolls back a feedback review when its audit record cannot be saved", async () => {
    const rollbackWorkspaceId = `feedback-rollback-${feedbackTestRunId}`;
    const operatorEmail = `feedback-rollback-operator-${feedbackTestRunId}@example.com`;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = operatorEmail;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: rollbackWorkspaceId,
      name: "Feedback rollback workspace",
      createdBy: feedbackAdminId,
    });
    const operatorToken = createVendorWatchSessionToken({
      id: feedbackAdminId,
      role: "member",
      email: operatorEmail,
      authProvider: "google",
    });
    const [feedback] = await db.insert(vendorWatchFeedbackTable).values({
      workspaceId: rollbackWorkspaceId,
      userId: `${feedbackMemberId}-rollback`,
      category: "bug",
      message: `${feedbackMessagePrefix} rollback`,
      contextPath: "/app",
    }).returning();
    const { baseUrl, server } = await startServer(app);

    try {
      await db.execute(sql`
        drop trigger if exists vendor_watch_test_fail_feedback_audit_trigger
        on vendor_watch_admin_audit_logs
      `);
      await db.execute(sql`
        create or replace function vendor_watch_test_fail_feedback_audit()
        returns trigger
        language plpgsql
        as $function$
        begin
          if new.action = 'platform.feedback_review_updated' then
            raise exception 'forced feedback audit failure';
          end if;
          return new;
        end;
        $function$
      `);
      await db.execute(sql`
        create trigger vendor_watch_test_fail_feedback_audit_trigger
        before insert on vendor_watch_admin_audit_logs
        for each row execute function vendor_watch_test_fail_feedback_audit()
      `);

      const response = await fetch(`${baseUrl}/api/platform/feedback/${feedback!.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          status: "reviewing",
          internalNote: "This update must roll back.",
        }),
      });
      expect(response.status).toBe(500);

      const [persisted] = await db.select().from(vendorWatchFeedbackTable)
        .where(eq(vendorWatchFeedbackTable.id, feedback!.id));
      expect(persisted).toMatchObject({
        workspaceId: rollbackWorkspaceId,
        status: "new",
        internalNote: null,
        statusUpdatedBy: null,
        statusUpdatedAt: null,
      });

      const audits = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.action, "platform.feedback_review_updated"),
          eq(vendorWatchAdminAuditLogsTable.targetId, String(feedback!.id)),
        ));
      expect(audits).toHaveLength(0);
    } finally {
      await closeServer(server);
      await db.execute(sql`
        drop trigger if exists vendor_watch_test_fail_feedback_audit_trigger
        on vendor_watch_admin_audit_logs
      `);
      await db.execute(sql`
        drop function if exists vendor_watch_test_fail_feedback_audit()
      `);
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, rollbackWorkspaceId));
    }
  });

  it("keeps internal review fields and administrator metadata out of public submission responses", async () => {
    const memberToken = createVendorWatchSessionToken({
      id: `${feedbackMemberId}-public`,
      role: "member",
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const response = await fetch(`${baseUrl}/api/feedback`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${memberToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          category: "general",
          message: `${feedbackMessagePrefix} public response`,
        }),
      });
      expect(response.status).toBe(201);
      const body = await response.json();

      expect(body).toMatchObject({
        category: "general",
        message: `${feedbackMessagePrefix} public response`,
        rating: null,
        contextPath: null,
      });
      expect(body).not.toHaveProperty("status");
      expect(body).not.toHaveProperty("internalNote");
      expect(body).not.toHaveProperty("statusUpdatedBy");
      expect(body).not.toHaveProperty("statusUpdatedAt");
      expect(body).not.toHaveProperty("companyName");
    } finally {
      await closeServer(server);
    }
  });

  it("does not audit no-op timezone saves but audits a changed timezone once", async () => {
    const initialUpdatedAt = new Date("2026-01-01T00:00:00.000Z");
    await db.insert(notificationPreferencesTable).values({
      workspaceId: timezoneSettingsWorkspace,
      adminTimezone: "UTC",
      notificationEmail: `timezone-settings-${timezoneSettingsTestRunId}@example.com`,
      updatedAt: initialUpdatedAt,
    });
    const adminToken = createVendorWatchSessionToken({
      id: timezoneSettingsAdminId,
      role: "admin",
      workspaceId: timezoneSettingsWorkspace,
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const noOpResponse = await fetch(`${baseUrl}/api/admin/settings`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ adminTimezone: "UTC" }),
      });

      expect(noOpResponse.status).toBe(200);
      await expect(noOpResponse.json()).resolves.toEqual({ adminTimezone: "UTC" });

      const [afterNoOp] = await db
        .select()
        .from(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, timezoneSettingsWorkspace));
      const noOpAudits = await db
        .select()
        .from(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, timezoneSettingsWorkspace));
      expect(afterNoOp?.updatedAt).toEqual(initialUpdatedAt);
      expect(noOpAudits).toHaveLength(0);

      const changedResponse = await fetch(`${baseUrl}/api/admin/settings`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ adminTimezone: "America/Los_Angeles" }),
      });

      expect(changedResponse.status).toBe(200);
      await expect(changedResponse.json()).resolves.toEqual({
        adminTimezone: "America/Los_Angeles",
      });

      const [afterChange] = await db
        .select()
        .from(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, timezoneSettingsWorkspace));
      const changeAudits = await db
        .select()
        .from(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, timezoneSettingsWorkspace));
      expect(afterChange?.adminTimezone).toBe("America/Los_Angeles");
      expect(afterChange?.updatedAt.getTime()).toBeGreaterThan(initialUpdatedAt.getTime());
      expect(changeAudits).toHaveLength(1);
      expect(changeAudits[0]).toMatchObject({
        actorUserId: timezoneSettingsAdminId,
        action: "admin.settings_timezone_updated",
        targetType: "admin_settings",
        targetId: timezoneSettingsWorkspace,
        metadata: { adminTimezone: "America/Los_Angeles" },
      });
    } finally {
      await closeServer(server);
    }
  });

  it("rolls back a timezone change when its audit record cannot be saved", async () => {
    const initialUpdatedAt = new Date("2026-01-01T00:00:00.000Z");
    await db.insert(notificationPreferencesTable).values({
      workspaceId: timezoneSettingsFailureWorkspace,
      adminTimezone: "UTC",
      notificationEmail: `timezone-settings-failure-${timezoneSettingsTestRunId}@example.com`,
      updatedAt: initialUpdatedAt,
    });
    const adminToken = createVendorWatchSessionToken({
      id: timezoneSettingsFailureAdminId,
      role: "admin",
      workspaceId: timezoneSettingsFailureWorkspace,
    });
    const { baseUrl, server } = await startServer(app);

    try {
      await db.execute(sql`
        drop trigger if exists vendor_watch_test_fail_timezone_audit_trigger
        on vendor_watch_admin_audit_logs
      `);
      await db.execute(sql`
        create or replace function vendor_watch_test_fail_timezone_audit()
        returns trigger
        language plpgsql
        as $function$
        begin
          if new.action = 'admin.settings_timezone_updated' then
            raise exception 'forced timezone audit failure';
          end if;
          return new;
        end;
        $function$
      `);
      await db.execute(sql`
        create trigger vendor_watch_test_fail_timezone_audit_trigger
        before insert on vendor_watch_admin_audit_logs
        for each row execute function vendor_watch_test_fail_timezone_audit()
      `);

      const response = await fetch(`${baseUrl}/api/admin/settings`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ adminTimezone: "America/Los_Angeles" }),
      });
      expect(response.status).toBe(500);

      const [persisted] = await db.select().from(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, timezoneSettingsFailureWorkspace));
      expect(persisted).toMatchObject({
        workspaceId: timezoneSettingsFailureWorkspace,
        adminTimezone: "UTC",
        updatedAt: initialUpdatedAt,
      });
      expect(persisted?.updatedAt).toEqual(initialUpdatedAt);

      const audits = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, timezoneSettingsFailureWorkspace),
          eq(vendorWatchAdminAuditLogsTable.action, "admin.settings_timezone_updated"),
        ));
      expect(audits).toHaveLength(0);
    } finally {
      await closeServer(server);
      await db.execute(sql`
        drop trigger if exists vendor_watch_test_fail_timezone_audit_trigger
        on vendor_watch_admin_audit_logs
      `);
      await db.execute(sql`
        drop function if exists vendor_watch_test_fail_timezone_audit()
      `);
    }
  });
});

describe("Vendor Watch admin workspace isolation", () => {
  it("sends a settings test email even when the weekly digest is disabled", async () => {
    const recipientEmail = `email-settings-${emailSettingsTestRunId}@example.com`;
    await db.insert(notificationPreferencesTable).values({
      workspaceId: emailSettingsWorkspace,
      notificationEmail: recipientEmail,
      weeklyDigestEnabled: false,
      urgentAlertsEnabled: false,
    });
    notificationProxy.mockClear();

    const result = await sendNotificationTestEmail(emailSettingsWorkspace);

    expect(result.delivery).toMatchObject({
      workspaceId: emailSettingsWorkspace,
      type: "settings_test",
      status: "accepted",
      recipientEmail,
      subject: "Vendors Eye email delivery test",
      providerMessageId: "test-message-id",
      attemptCount: 1,
    });
    const notificationCenter = await getNotificationCenter(emailSettingsWorkspace);
    expect(() => GetNotificationCenterResponse.parse(notificationCenter)).not.toThrow();
    expect(notificationProxy).toHaveBeenCalledWith(
      "resend",
      "/emails",
      expect.objectContaining({
        body: expect.stringContaining(recipientEmail),
      }),
    );
  });

  it("scopes overview, members, providers, sources, and notifications to the active workspace", async () => {
    const [workspaceVendor] = await db.insert(vendorsTable).values({
      workspaceId: adminScopeWorkspaceId,
      name: "Workspace A provider",
      slug: `admin-scope-a-${adminScopeTestRunId}`,
      category: "Test provider",
      description: "Workspace A provider fixture",
      accent: "#123456",
    }).returning();
    const [foreignVendor] = await db.insert(vendorsTable).values({
      workspaceId: foreignScopeWorkspaceId,
      name: "Workspace B provider",
      slug: `admin-scope-b-${adminScopeTestRunId}`,
      category: "Test provider",
      description: "Workspace B provider fixture",
      accent: "#654321",
    }).returning();
    const [workspaceSource] = await db.insert(vendorSourcesTable).values({
      vendorId: workspaceVendor!.id,
      name: "Workspace A source",
      url: `https://admin-scope-${adminScopeTestRunId}-a.example/source`,
      sourceType: "release",
    }).returning();
    const [foreignSource] = await db.insert(vendorSourcesTable).values({
      vendorId: foreignVendor!.id,
      name: "Workspace B source",
      url: `https://admin-scope-${adminScopeTestRunId}-b.example/source`,
      sourceType: "release",
    }).returning();
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: adminScopeWorkspaceId,
        userId: adminScopeAdminId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: adminScopeWorkspaceId,
        userId: adminScopeMemberId,
        role: "member",
        status: "active",
      },
      {
        workspaceId: foreignScopeWorkspaceId,
        userId: `${adminScopeMemberId}-foreign`,
        role: "member",
        status: "active",
      },
    ]);
    const [workspaceScan] = await db.insert(vendorWatchScanRunsTable).values({
      workspaceId: adminScopeWorkspaceId,
      status: "completed",
      actorUserId: adminScopeAdminId,
    }).returning();
    await db.insert(vendorWatchScanRunsTable).values({
      workspaceId: foreignScopeWorkspaceId,
      status: "completed",
      actorUserId: `${adminScopeAdminId}-foreign`,
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId: adminScopeWorkspaceId,
      notificationEmail: `workspace-a-${adminScopeTestRunId}@example.com`,
    });
    const [workspaceDelivery] = await db.insert(notificationDeliveriesTable).values({
      workspaceId: adminScopeWorkspaceId,
      type: "weekly_digest",
      status: "accepted",
      recipientEmail: `workspace-a-${adminScopeTestRunId}@example.com`,
      subject: "Workspace A digest",
    }).returning();
    await db.insert(notificationDeliveriesTable).values({
      workspaceId: foreignScopeWorkspaceId,
      type: "weekly_digest",
      status: "accepted",
      recipientEmail: `workspace-b-${adminScopeTestRunId}@example.com`,
      subject: "Workspace B digest",
    });

    const adminToken = createVendorWatchSessionToken({
      id: adminScopeAdminId,
      role: "admin",
      workspaceId: adminScopeWorkspaceId,
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const [overviewResponse, membersResponse, providersResponse, notificationsResponse] =
        await Promise.all([
          fetch(`${baseUrl}/api/admin/overview`, {
            headers: { authorization: `Bearer ${adminToken}` },
          }),
          fetch(`${baseUrl}/api/admin/members`, {
            headers: { authorization: `Bearer ${adminToken}` },
          }),
          fetch(`${baseUrl}/api/admin/providers`, {
            headers: { authorization: `Bearer ${adminToken}` },
          }),
          fetch(`${baseUrl}/api/admin/notifications`, {
            headers: { authorization: `Bearer ${adminToken}` },
          }),
        ]);

      expect(overviewResponse.status).toBe(200);
      await expect(overviewResponse.json()).resolves.toMatchObject({
        checkpointConfirmedAt: expect.any(String),
        health: { vendorCount: 1, sourceCount: 1, enabledSourceCount: 1 },
        recentScan: { id: workspaceScan!.id, workspaceId: adminScopeWorkspaceId },
        members: { active: 2, suspended: 0, admins: 1 },
        notifications: { accepted: 1, failed: 0 },
      });
      expect(membersResponse.status).toBe(200);
      await expect(membersResponse.json()).resolves.toEqual([
        expect.objectContaining({ userId: adminScopeAdminId, workspaceId: adminScopeWorkspaceId }),
        expect.objectContaining({ userId: adminScopeMemberId, workspaceId: adminScopeWorkspaceId }),
      ]);
      expect(providersResponse.status).toBe(200);
      await expect(providersResponse.json()).resolves.toEqual([
        expect.objectContaining({
          vendor: expect.objectContaining({
            id: workspaceVendor!.id,
            name: "Workspace A provider",
          }),
          sources: [expect.objectContaining({ id: workspaceSource!.id })],
        }),
      ]);
      expect(notificationsResponse.status).toBe(200);
      await expect(notificationsResponse.json()).resolves.toMatchObject({
        preferences: { notificationEmail: `workspace-a-${adminScopeTestRunId}@example.com` },
        deliveries: [expect.objectContaining({ id: workspaceDelivery!.id })],
      });
    } finally {
      await closeServer(server);
    }
  });

  it("rejects provider, source, and member mutations from another workspace", async () => {
    const [workspaceVendor] = await db.select().from(vendorsTable)
      .where(eq(vendorsTable.workspaceId, adminScopeWorkspaceId));
    const [foreignVendor] = await db.select().from(vendorsTable)
      .where(eq(vendorsTable.workspaceId, foreignScopeWorkspaceId));
    const [foreignSource] = await db.select().from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.vendorId, foreignVendor!.id));
    const adminToken = createVendorWatchSessionToken({
      id: adminScopeAdminId,
      role: "admin",
      workspaceId: adminScopeWorkspaceId,
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const [vendorResponse, sourceResponse, memberResponse] = await Promise.all([
        fetch(`${baseUrl}/api/admin/vendors/${foreignVendor!.id}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${adminToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ confirmed: true, monitored: false }),
        }),
        fetch(`${baseUrl}/api/admin/sources/${foreignSource!.id}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${adminToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ confirmed: true, enabled: false }),
        }),
        fetch(`${baseUrl}/api/admin/members/${adminScopeMemberId}-foreign`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${adminToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ confirmed: true, status: "suspended" }),
        }),
      ]);

      expect(vendorResponse.status).toBe(404);
      expect(sourceResponse.status).toBe(404);
      expect(memberResponse.status).toBe(404);
      const [persistedVendor] = await db.select().from(vendorsTable)
        .where(eq(vendorsTable.id, foreignVendor!.id));
      const [persistedSource] = await db.select().from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, foreignSource!.id));
      expect(persistedVendor?.monitored).toBe(true);
      expect(persistedSource?.enabled).toBe(true);
      expect(workspaceVendor?.workspaceId).toBe(adminScopeWorkspaceId);
    } finally {
      await closeServer(server);
    }
  });

  it("runs notification cycles for every active workspace without sharing delivery state", async () => {
    await db.insert(vendorWatchWorkspacesTable).values([
      {
        id: schedulerWorkspaceA,
        name: "Scheduler workspace A",
        createdBy: "test",
      },
      {
        id: schedulerWorkspaceB,
        name: "Scheduler workspace B",
        createdBy: "test",
      },
    ]);
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId: schedulerWorkspaceA,
        userId: `scheduler-admin-a-${schedulerTestRunId}`,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: schedulerWorkspaceB,
        userId: `scheduler-admin-b-${schedulerTestRunId}`,
        role: "admin",
        status: "active",
      },
    ]);
    await db.insert(notificationPreferencesTable).values([
      {
        workspaceId: schedulerWorkspaceA,
        notificationEmail: `scheduler-a-${schedulerTestRunId}@example.com`,
        urgentAlertsEnabled: false,
        weeklyDigestEnabled: false,
      },
      {
        workspaceId: schedulerWorkspaceB,
        notificationEmail: `scheduler-b-${schedulerTestRunId}@example.com`,
        urgentAlertsEnabled: false,
        weeklyDigestEnabled: false,
      },
    ]);
    const retryableSentAt = new Date("2026-08-31T08:00:00.000Z");
    await db.insert(notificationDeliveriesTable).values([
      {
        workspaceId: schedulerWorkspaceA,
        type: "weekly_digest",
        status: "failed",
        recipientEmail: `scheduler-a-${schedulerTestRunId}@example.com`,
        subject: "Workspace A retry",
        sentAt: retryableSentAt,
      },
      {
        workspaceId: schedulerWorkspaceB,
        type: "weekly_digest",
        status: "failed",
        recipientEmail: `scheduler-b-${schedulerTestRunId}@example.com`,
        subject: "Workspace B retry",
        sentAt: retryableSentAt,
      },
    ]);

    const results = await runNotificationSchedulerCycle(
      new Date("2026-09-06T12:00:00.000Z"),
    );

    expect(results).toEqual(expect.arrayContaining([
      { workspaceId: schedulerWorkspaceA, retriedDeliveries: 0, skippedDeliveries: 1 },
      { workspaceId: schedulerWorkspaceB, retriedDeliveries: 0, skippedDeliveries: 1 },
    ]));
    const preferences = await db.select().from(notificationPreferencesTable)
      .where(inArray(notificationPreferencesTable.workspaceId, [
        schedulerWorkspaceA,
        schedulerWorkspaceB,
      ]));
    expect(preferences).toEqual(expect.arrayContaining([
      expect.objectContaining({
        workspaceId: schedulerWorkspaceA,
        notificationEmail: `scheduler-a-${schedulerTestRunId}@example.com`,
      }),
      expect.objectContaining({
        workspaceId: schedulerWorkspaceB,
        notificationEmail: `scheduler-b-${schedulerTestRunId}@example.com`,
      }),
    ]));
    const deliveries = await db.select().from(notificationDeliveriesTable)
      .where(inArray(notificationDeliveriesTable.workspaceId, [
        schedulerWorkspaceA,
        schedulerWorkspaceB,
      ]));
    expect(deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        workspaceId: schedulerWorkspaceA,
        recipientEmail: `scheduler-a-${schedulerTestRunId}@example.com`,
        attemptCount: 1,
      }),
      expect.objectContaining({
        workspaceId: schedulerWorkspaceB,
        recipientEmail: `scheduler-b-${schedulerTestRunId}@example.com`,
        attemptCount: 1,
      }),
    ]));
  });

  it("prevents a scheduler retry from sending while a workspace backfill quarantines the same delivery", async () => {
    await db.insert(vendorWatchWorkspacesTable).values({
      id: backfillRaceWorkspace,
      name: "Backfill race workspace",
      createdBy: `backfill-race-admin-${backfillRaceTestRunId}`,
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId: backfillRaceWorkspace,
      userId: `backfill-race-admin-${backfillRaceTestRunId}`,
      role: "admin",
      status: "active",
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId: backfillRaceWorkspace,
      name: "Backfill race provider",
      slug: `backfill-race-${backfillRaceTestRunId}`,
      category: "Test provider",
      description: "Backfill and scheduler concurrency fixture",
      accent: "#123456",
    }).returning();
    backfillRaceVendorIds = [vendor!.id];
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Legacy digest relationship",
      sourceType: "release",
      beforeText: "Before",
      afterText: "After",
      evidenceUrl: "https://example.com/backfill-race",
      score: 95,
      recommendation: "Review the change.",
    }).returning();
    const recipientEmail = `backfill-race-${backfillRaceTestRunId}@example.com`;
    await db.insert(notificationPreferencesTable).values({
      workspaceId: backfillRaceWorkspace,
      notificationEmail: recipientEmail,
      weeklyDigestEnabled: true,
    });
    const [delivery] = await db.insert(notificationDeliveriesTable).values({
      workspaceId: backfillRaceWorkspace,
      type: "weekly_digest",
      status: "failed",
      recipientEmail,
      changeId: change!.id,
      subject: "Legacy digest relationship",
      sentAt: new Date("2026-08-31T08:00:00.000Z"),
    }).returning();

    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired!: () => void;
    const deliveryLocked = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    const lockHolder = db.transaction(async (transaction) => {
      await transaction
        .select({ id: notificationDeliveriesTable.id })
        .from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, delivery!.id))
        .for("update");
      lockAcquired();
      await lockReleased;
    });
    await deliveryLocked;

    notificationProxy.mockClear();
    const now = new Date("2026-09-03T12:00:00.000Z");
    let backfillPromise: ReturnType<typeof backfillLegacyNotificationDeliveries> | undefined;
    let schedulerPromise: ReturnType<typeof runNotificationSchedulerCycle> | undefined;
    let backfill: Awaited<ReturnType<typeof backfillLegacyNotificationDeliveries>>;
    let scheduler: Awaited<ReturnType<typeof runNotificationSchedulerCycle>>;
    try {
      backfillPromise = backfillLegacyNotificationDeliveries(backfillRaceWorkspace);
      await waitForBlockedNotificationBackfill();
      schedulerPromise = runNotificationSchedulerCycle(now);
      await waitForBlockedNotificationBackfill(2);
      expect(notificationProxy.mock.calls.some((call) =>
        String(call[2]?.body ?? "").includes(recipientEmail),
      )).toBe(false);

      releaseLock();
      [backfill, scheduler] = await Promise.all([
        backfillPromise,
        schedulerPromise,
        lockHolder,
      ]).then(([completedBackfill, completedScheduler]) => [
        completedBackfill,
        completedScheduler,
      ]);
    } finally {
      releaseLock();
      await Promise.allSettled([
        lockHolder,
        ...(backfillPromise ? [backfillPromise] : []),
        ...(schedulerPromise ? [schedulerPromise] : []),
      ]);
    }

    expect(backfill).toMatchObject({
      workspaceId: backfillRaceWorkspace,
      quarantined: 1,
      quarantinedDeliveryIds: [delivery!.id],
    });
    expect(scheduler).toEqual(expect.arrayContaining([
      {
        workspaceId: backfillRaceWorkspace,
        retriedDeliveries: 0,
        skippedDeliveries: 1,
      },
    ]));
    const [persisted] = await db.select().from(notificationDeliveriesTable)
      .where(eq(notificationDeliveriesTable.id, delivery!.id));
    expect(persisted).toEqual(expect.objectContaining({
      status: "failed",
      attemptCount: 1,
      quarantineReason: "invalid_reference",
    }));
    expect(notificationProxy.mock.calls.some((call) =>
      String(call[2]?.body ?? "").includes(recipientEmail),
    )).toBe(false);
  });

  it("keeps notification quarantine safe across independent API database clients", async () => {
    const retryWorker = createDatabaseClient();
    const backfillWorker = createDatabaseClient();
    let releaseLock: (() => void) | undefined;
    let lockHolder: Promise<unknown> | undefined;
    try {
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: crossInstanceWorkspace,
        userId: `cross-instance-admin-${crossInstanceTestRunId}`,
        role: "admin",
        status: "active",
      });
      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId: crossInstanceWorkspace,
        name: "Cross-instance quarantine provider",
        slug: `cross-instance-${crossInstanceTestRunId}`,
        category: "Test provider",
        description: "Independent notification worker fixture",
        accent: "#123456",
      }).returning();
      crossInstanceVendorIds = [vendor!.id];
      const [change] = await db.insert(changesTable).values({
        vendorId: vendor!.id,
        title: "Unsafe legacy digest relationship",
        sourceType: "release",
        beforeText: "Before",
        afterText: "After",
        evidenceUrl: "https://example.com/cross-instance",
        score: 95,
        recommendation: "Review the change.",
      }).returning();
      const recipientEmail = `cross-instance-${crossInstanceTestRunId}@example.com`;
      await db.insert(notificationPreferencesTable).values({
        workspaceId: crossInstanceWorkspace,
        notificationEmail: recipientEmail,
        weeklyDigestEnabled: true,
      });
      const [delivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId: crossInstanceWorkspace,
        type: "weekly_digest",
        status: "failed",
        recipientEmail,
        changeId: change!.id,
        subject: "Unsafe legacy digest relationship",
        sentAt: new Date("2026-08-31T08:00:00.000Z"),
      }).returning();

      const lockReleased = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      let lockAcquired!: () => void;
      const deliveryLocked = new Promise<void>((resolve) => {
        lockAcquired = resolve;
      });
      lockHolder = db.transaction(async (transaction) => {
        await transaction
          .select({ id: notificationDeliveriesTable.id })
          .from(notificationDeliveriesTable)
          .where(eq(notificationDeliveriesTable.id, delivery!.id))
          .for("update");
        lockAcquired();
        await lockReleased;
      });
      await deliveryLocked;

      notificationProxy.mockClear();
      const now = new Date("2026-09-03T12:00:00.000Z");
      const backfillPromise = backfillLegacyNotificationDeliveries(
        crossInstanceWorkspace,
        backfillWorker.db,
      );
      await waitForBlockedNotificationBackfill();
      const retryPromise = retryFailedNotificationDeliveries(
        crossInstanceWorkspace,
        now,
        retryWorker.db,
      );

      releaseLock();
      const [backfill, retry] = await Promise.all([
        backfillPromise,
        retryPromise,
        lockHolder,
      ]).then(([completedBackfill, completedRetry]) => [
        completedBackfill,
        completedRetry,
      ]);

      expect(backfill).toMatchObject({
        workspaceId: crossInstanceWorkspace,
        quarantined: 1,
        quarantinedDeliveryIds: [delivery!.id],
      });
       expect(retry.retried).toBe(0);
       expect(retry.skipped).toBeLessThanOrEqual(1);
      const [persisted] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, delivery!.id));
      expect(persisted).toEqual(expect.objectContaining({
        status: "failed",
        attemptCount: 1,
        quarantineReason: "invalid_reference",
      }));
      expect(notificationProxy.mock.calls.some((call) =>
        String(call[2]?.body ?? "").includes(recipientEmail),
      )).toBe(false);
    } finally {
      releaseLock?.();
      await lockHolder?.catch(() => undefined);
      await Promise.all([
        retryWorker.pool.end(),
        backfillWorker.pool.end(),
      ]);
    }
  });

  it("sends one scheduled weekly digest across independent API database clients", async () => {
    const firstWorker = createDatabaseClient();
    const secondWorker = createDatabaseClient();
    let releaseProvider: (() => void) | undefined;
    let firstAttempt: Promise<unknown> | undefined;
    let secondAttempt: Promise<unknown> | undefined;
    try {
      const recipientEmail = `digest-race-${digestRaceTestRunId}@example.com`;
      await db.insert(notificationPreferencesTable).values({
        workspaceId: digestRaceWorkspace,
        notificationEmail: recipientEmail,
        weeklyDigestEnabled: true,
      });

      let providerStarted!: () => void;
      const providerCallStarted = new Promise<void>((resolve) => {
        providerStarted = resolve;
      });
      const providerReleased = new Promise<void>((resolve) => {
        releaseProvider = resolve;
      });
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(async () => {
        providerStarted();
        await providerReleased;
        return new Response(JSON.stringify({ id: "cross-instance-digest-id" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const now = new Date("2026-09-07T09:15:00.000Z");
      firstAttempt = maybeSendScheduledWeeklyDigest(
        now,
        digestRaceWorkspace,
        firstWorker.db,
      );
      await providerCallStarted;

      secondAttempt = maybeSendScheduledWeeklyDigest(
        now,
        digestRaceWorkspace,
        secondWorker.db,
      );
      await waitForBlockedAdvisoryLock();
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      releaseProvider();
      const [firstResult, secondResult] = await Promise.all([
        firstAttempt,
        secondAttempt,
      ]);

      expect(firstResult).toMatchObject({
        delivery: {
          workspaceId: digestRaceWorkspace,
          type: "weekly_digest",
          status: "accepted",
        },
      });
      expect(secondResult).toBeNull();
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const deliveries = await db
        .select()
        .from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.workspaceId, digestRaceWorkspace),
          eq(notificationDeliveriesTable.type, "weekly_digest"),
        ));
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({
        status: "accepted",
        providerMessageId: "cross-instance-digest-id",
        attemptCount: 1,
      });
    } finally {
      releaseProvider?.();
      await Promise.allSettled([
        firstAttempt,
        secondAttempt,
      ].filter((promise): promise is Promise<unknown> => promise !== undefined));
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "test-message-id" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )));
      await Promise.all([
        firstWorker.pool.end(),
        secondWorker.pool.end(),
      ]);
    }
  });

  it("does not create or retry urgent alerts when analysis failed", async () => {
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId: failedAnalysisWorkspace,
      name: "Failed analysis provider",
      slug: `failed-analysis-${failedAnalysisTestRunId}`,
      category: "Test provider",
      description: "Failed analysis alert safety fixture",
      accent: "#123456",
    }).returning();
    failedAnalysisVendorIds = [vendor!.id];
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Untrusted high-impact change",
      sourceType: "release",
      beforeText: "Before",
      afterText: "After",
      evidenceUrl: "https://example.com/failed-analysis",
      score: 99,
      analysisStatus: "failed",
      analysisError: "Replicate unavailable",
    }).returning();
    const recipientEmail = `failed-analysis-${failedAnalysisTestRunId}@example.com`;
    await db.insert(notificationPreferencesTable).values({
      workspaceId: failedAnalysisWorkspace,
      notificationEmail: recipientEmail,
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });

    notificationProxy.mockClear();
    await expect(queueUrgentAlert(change!.id, failedAnalysisWorkspace)).resolves.toBeNull();
    expect(notificationProxy).not.toHaveBeenCalled();

    const [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
      workspaceId: failedAnalysisWorkspace,
      type: "urgent_alert",
      status: "failed",
      recipientEmail,
      changeId: change!.id,
      subject: "Existing failed urgent alert",
      score: 99,
      sentAt: new Date("2026-08-31T08:00:00.000Z"),
    }).returning();

    await expect(
      retryFailedNotificationDeliveries(
        failedAnalysisWorkspace,
        new Date("2026-09-03T12:00:00.000Z"),
      ),
    ).resolves.toEqual({ retried: 0, skipped: 1 });
    expect(notificationProxy).not.toHaveBeenCalled();

    const [persisted] = await db.select().from(notificationDeliveriesTable)
      .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
    expect(persisted).toMatchObject({
      status: "failed",
      attemptCount: 1,
      providerMessageId: null,
    });
  });

  it("does not retry an urgent delivery when its change belongs to another workspace", async () => {
    const [retryVendor] = await db.insert(vendorsTable).values({
      workspaceId: retryWorkspace,
      name: "Retry boundary provider",
      slug: `retry-boundary-${retryTestRunId}`,
      category: "Test provider",
      description: "Retry boundary fixture",
      accent: "#123456",
    }).returning();
    retryVendorIds = [retryVendor!.id];

    const [mismatchedChange, sameWorkspaceChange] = await db.insert(changesTable).values([
      {
        vendorId: retryVendor!.id,
        title: "Mismatched workspace change",
        sourceType: "release",
        beforeText: "Before",
        afterText: "After",
        evidenceUrl: "https://example.com/mismatched",
        score: 95,
        recommendation: "Review the change.",
         analysisStatus: "complete",
      },
      {
        vendorId: retryVendor!.id,
        title: "Same workspace change",
        sourceType: "release",
        beforeText: "Before",
        afterText: "After",
        evidenceUrl: "https://example.com/same-workspace",
        score: 95,
        recommendation: "Review the change.",
         analysisStatus: "complete",
      },
    ]).returning();
    await db.insert(notificationPreferencesTable).values([
      {
        workspaceId: retryWorkspace,
        notificationEmail: `retry-a-${retryTestRunId}@example.com`,
        weeklyDigestEnabled: false,
      },
      {
        workspaceId: retryForeignWorkspace,
        notificationEmail: `retry-b-${retryTestRunId}@example.com`,
        weeklyDigestEnabled: false,
      },
    ]);
    const retryableSentAt = new Date("2026-08-31T08:00:00.000Z");
    const [mismatchedDelivery, sameWorkspaceDelivery] =
      await db.insert(notificationDeliveriesTable).values([
        {
          workspaceId: retryForeignWorkspace,
          type: "urgent_alert",
          status: "failed",
          recipientEmail: `retry-b-${retryTestRunId}@example.com`,
          changeId: mismatchedChange!.id,
          subject: "Mismatched workspace alert",
          sentAt: retryableSentAt,
        },
        {
          workspaceId: retryWorkspace,
          type: "urgent_alert",
          status: "failed",
          recipientEmail: `retry-a-${retryTestRunId}@example.com`,
          changeId: sameWorkspaceChange!.id,
          subject: "Same workspace alert",
          sentAt: retryableSentAt,
        },
      ]).returning();

    notificationProxy.mockClear();
    const retryNow = new Date("2026-09-03T12:00:00.000Z");
    await expect(
      retryFailedNotificationDeliveries(retryForeignWorkspace, retryNow),
    ).resolves.toEqual({ retried: 0, skipped: 1 });
    await expect(
      retryFailedNotificationDeliveries(retryWorkspace, retryNow),
    ).resolves.toEqual({ retried: 1, skipped: 0 });

    const deliveries = await db.select().from(notificationDeliveriesTable)
      .where(inArray(notificationDeliveriesTable.id, [
        mismatchedDelivery!.id,
        sameWorkspaceDelivery!.id,
      ]));
    expect(deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: mismatchedDelivery!.id,
        workspaceId: retryForeignWorkspace,
        status: "failed",
        attemptCount: 1,
        recipientEmail: `retry-b-${retryTestRunId}@example.com`,
      }),
      expect.objectContaining({
        id: sameWorkspaceDelivery!.id,
        workspaceId: retryWorkspace,
        status: "accepted",
        attemptCount: 2,
        recipientEmail: `retry-a-${retryTestRunId}@example.com`,
      }),
    ]));
    expect(notificationProxy).toHaveBeenCalledTimes(1);
    expect(notificationProxy).toHaveBeenCalledWith(
      "resend",
      "/emails",
      expect.objectContaining({
        body: expect.stringContaining(`retry-a-${retryTestRunId}@example.com`),
      }),
    );
    expect(notificationProxy.mock.calls[0]?.[2]?.body).not.toContain(
      `retry-b-${retryTestRunId}@example.com`,
    );
  });

  it("returns accurate batch retry counts through the administrator API", async () => {
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId: adminRetryWorkspace,
      name: "Admin retry provider",
      slug: `admin-retry-${adminRetryTestRunId}`,
      category: "Test provider",
      description: "Administrator retry response fixture",
      accent: "#123456",
    }).returning();
    adminRetryVendorIds = [vendor!.id];
    const [completedChange, failedChange] = await db.insert(changesTable).values([
      {
        vendorId: vendor!.id,
        title: "Retryable completed analysis",
        sourceType: "release",
        beforeText: "Before",
        afterText: "After",
        evidenceUrl: "https://example.com/admin-retry-complete",
        score: 95,
        recommendation: "Review the completed change.",
        analysisStatus: "complete",
      },
      {
        vendorId: vendor!.id,
        title: "Skipped failed analysis",
        sourceType: "release",
        beforeText: "Before",
        afterText: "After",
        evidenceUrl: "https://example.com/admin-retry-failed",
        score: 95,
        analysisStatus: "failed",
        analysisError: "Analysis provider unavailable",
      },
    ]).returning();
    const recipientEmail = `admin-retry-${adminRetryTestRunId}@example.com`;
    await db.insert(notificationPreferencesTable).values({
      workspaceId: adminRetryWorkspace,
      notificationEmail: recipientEmail,
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
      weeklyDigestEnabled: false,
    });
    const retryableSentAt = new Date("2026-08-31T08:00:00.000Z");
    const [retryableDelivery, skippedDelivery] =
      await db.insert(notificationDeliveriesTable).values([
        {
          workspaceId: adminRetryWorkspace,
          type: "urgent_alert",
          status: "failed",
          recipientEmail,
          changeId: completedChange!.id,
          subject: "Retryable completed alert",
          score: 95,
          sentAt: retryableSentAt,
        },
        {
          workspaceId: adminRetryWorkspace,
          type: "urgent_alert",
          status: "failed",
          recipientEmail,
          changeId: failedChange!.id,
          subject: "Skipped failed alert",
          score: 95,
          sentAt: retryableSentAt,
        },
      ]).returning();
    const adminToken = createVendorWatchSessionToken({
      id: adminRetryAdminId,
      role: "admin",
      workspaceId: adminRetryWorkspace,
    });
    notificationProxy.mockClear();
    const { baseUrl, server } = await startServer(app);

    try {
      const response = await fetch(`${baseUrl}/api/admin/notifications/retry`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirmed: true }),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        retried: 1,
        skipped: 1,
      });

      const deliveries = await db.select().from(notificationDeliveriesTable)
        .where(inArray(notificationDeliveriesTable.id, [
          retryableDelivery!.id,
          skippedDelivery!.id,
        ]));
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: retryableDelivery!.id,
          status: "accepted",
          attemptCount: 2,
          providerMessageId: "test-message-id",
        }),
        expect.objectContaining({
          id: skippedDelivery!.id,
          status: "failed",
          attemptCount: 1,
          providerMessageId: null,
        }),
      ]));
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const [audit] = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, adminRetryWorkspace),
          eq(vendorWatchAdminAuditLogsTable.action, "notification.retry"),
          eq(vendorWatchAdminAuditLogsTable.targetId, "failed_deliveries"),
        ));
      expect(audit).toMatchObject({
        metadata: { retried: 1, skipped: 1 },
      });
    } finally {
      await closeServer(server);
    }
  });
});

describe("Vendor Watch notification repair controls", () => {
  it("persists safety skips, masks recipients, repairs only within a valid relationship, and audits the repair", async () => {
    const [workspaceVendor] = await db.insert(vendorsTable).values({
      workspaceId: repairWorkspace,
      name: "Repair workspace provider",
      slug: `repair-provider-${repairTestRunId}`,
      category: "Test provider",
      description: "Notification repair fixture",
      accent: "#123456",
    }).returning();
    const [foreignVendor] = await db.insert(vendorsTable).values({
      workspaceId: repairForeignWorkspace,
      name: "Foreign repair provider",
      slug: `repair-foreign-provider-${repairTestRunId}`,
      category: "Test provider",
      description: "Notification repair foreign fixture",
      accent: "#654321",
    }).returning();
    repairVendorIds = [workspaceVendor!.id, foreignVendor!.id];
    const [validChange] = await db.insert(changesTable).values({
      vendorId: workspaceVendor!.id,
      title: "Valid repair change",
      sourceType: "release",
      beforeText: "Before",
      afterText: "After",
      evidenceUrl: "https://example.com/repair-valid",
      score: 95,
      recommendation: "Review the change.",
      analysisStatus: "complete",
    }).returning();
    const [foreignChange] = await db.insert(changesTable).values({
      vendorId: foreignVendor!.id,
      title: "Foreign repair change",
      sourceType: "release",
      beforeText: "Before",
      afterText: "After",
      evidenceUrl: "https://example.com/repair-foreign",
      score: 95,
      recommendation: "Review the change.",
      analysisStatus: "complete",
    }).returning();
    const [legacyMismatchChange] = await db.insert(changesTable).values({
      vendorId: foreignVendor!.id,
      title: "Legacy mismatched repair change",
      sourceType: "release",
      beforeText: "Before",
      afterText: "After",
      evidenceUrl: "https://example.com/repair-legacy-mismatch",
      score: 95,
      recommendation: "Review the change.",
      analysisStatus: "complete",
    }).returning();
    await db.insert(notificationPreferencesTable).values({
      workspaceId: repairWorkspace,
      notificationEmail: `repair-recipient-${repairTestRunId}@example.com`,
      weeklyDigestEnabled: false,
    });
    const [delivery] = await db.insert(notificationDeliveriesTable).values({
      workspaceId: repairWorkspace,
      type: "urgent_alert",
      status: "failed",
      recipientEmail: `repair-recipient-${repairTestRunId}@example.com`,
      changeId: foreignChange!.id,
      subject: "Repairable notification",
      sentAt: new Date("2026-08-31T08:00:00.000Z"),
    }).returning();
    const adminToken = createVendorWatchSessionToken({
      id: repairAdminId,
      role: "admin",
      workspaceId: repairWorkspace,
    });
    const { baseUrl, server } = await startServer(app);

    try {
      const retry = await fetch(`${baseUrl}/api/admin/notifications/retry`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirmed: true }),
      });
      expect(retry.status).toBe(200);
      await expect(retry.json()).resolves.toEqual({ retried: 0, skipped: 1 });

      const notifications = await fetch(`${baseUrl}/api/admin/notifications`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      const notificationBody = await notifications.json();
      const skippedDelivery = notificationBody.deliveries.find(
        (candidate: { id: number }) => candidate.id === delivery!.id,
      );
      expect(skippedDelivery).toEqual(expect.objectContaining({
        id: delivery!.id,
        quarantineReason: "workspace_mismatch",
        recipientEmail: "redacted@vendor-watch.invalid",
      }));
      expect(JSON.stringify(skippedDelivery)).not.toContain("repair-recipient-");

      const crossTenantRepair = await fetch(`${baseUrl}/api/admin/notifications/${delivery!.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          confirmed: true,
          action: "repair",
          workspaceId: repairForeignWorkspace,
          changeId: foreignChange!.id,
        }),
      });
      expect(crossTenantRepair.status).toBe(409);
      const [unchangedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, delivery!.id));
      expect(unchangedDelivery).toMatchObject({
        workspaceId: repairWorkspace,
        changeId: foreignChange!.id,
        status: "failed",
      });

      const repair = await fetch(`${baseUrl}/api/admin/notifications/${delivery!.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          confirmed: true,
          action: "repair",
          changeId: validChange!.id,
        }),
      });
      expect(repair.status).toBe(200);
      await expect(repair.json()).resolves.toEqual(expect.objectContaining({
        id: delivery!.id,
        status: "failed",
        changeId: validChange!.id,
        quarantineReason: null,
      }));
      const singleRetry = await fetch(`${baseUrl}/api/admin/notifications/${delivery!.id}/retry`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirmed: true }),
      });
      expect(singleRetry.status).toBe(200);
      await expect(singleRetry.json()).resolves.toEqual({ retried: 1, skipped: 0 });

      const audit = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, repairWorkspace),
          eq(vendorWatchAdminAuditLogsTable.targetId, String(delivery!.id)),
        ));
      expect(audit).toEqual(expect.arrayContaining([
        expect.objectContaining({
          actorUserId: repairAdminId,
          action: "notification.repaired",
          targetType: "notification",
        }),
        expect.objectContaining({
          actorUserId: repairAdminId,
          action: "notification.retry",
          targetType: "notification",
        }),
      ]));

      const [quarantineDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId: repairWorkspace,
        type: "weekly_digest",
        status: "failed",
        recipientEmail: `quarantine-recipient-${repairTestRunId}@example.com`,
        subject: "Quarantine notification",
        sentAt: new Date("2026-08-31T08:00:00.000Z"),
      }).returning();
      const quarantine = await fetch(`${baseUrl}/api/admin/notifications/${quarantineDelivery!.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          confirmed: true,
          action: "quarantine",
          reason: "No longer relevant to this workspace",
        }),
      });
      expect(quarantine.status).toBe(200);
      await expect(quarantine.json()).resolves.toEqual(expect.objectContaining({
        id: quarantineDelivery!.id,
        status: "quarantined",
        quarantineReason: "admin_quarantine",
      }));

      const foreignDelivery = await db.insert(notificationDeliveriesTable).values({
        workspaceId: repairForeignWorkspace,
        type: "urgent_alert",
        status: "failed",
        recipientEmail: `foreign-recipient-${repairTestRunId}@example.com`,
        changeId: foreignChange!.id,
        subject: "Foreign notification",
        sentAt: new Date("2026-08-31T08:00:00.000Z"),
      }).returning();
      const crossWorkspaceRepair = await fetch(`${baseUrl}/api/admin/notifications/${foreignDelivery[0]!.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirmed: true, action: "quarantine" }),
      });
      expect(crossWorkspaceRepair.status).toBe(404);

      const [missingReferenceDelivery, mismatchedDelivery] = await db.insert(notificationDeliveriesTable).values([
        {
          workspaceId: repairWorkspace,
          type: "urgent_alert",
          status: "failed",
          recipientEmail: `legacy-missing-${repairTestRunId}@example.com`,
          subject: "Legacy missing reference",
          sentAt: new Date("2026-08-30T08:00:00.000Z"),
        },
        {
          workspaceId: repairWorkspace,
          type: "urgent_alert",
          status: "failed",
          recipientEmail: `legacy-mismatch-${repairTestRunId}@example.com`,
          changeId: legacyMismatchChange!.id,
          subject: "Legacy mismatched reference",
          sentAt: new Date("2026-08-30T08:01:00.000Z"),
        },
      ]).returning();
      const providerCallsBeforeBackfill = notificationProxy.mock.calls.length;

      const backfillAudit = await fetch(`${baseUrl}/api/admin/notifications/backfill/audit`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(backfillAudit.status).toBe(200);
      await expect(backfillAudit.json()).resolves.toMatchObject({
        workspaceId: repairWorkspace,
        scanned: 2,
        findings: expect.arrayContaining([
          expect.objectContaining({
            deliveryId: missingReferenceDelivery!.id,
            expectedQuarantineReason: "invalid_reference",
            action: "quarantine",
          }),
          expect.objectContaining({
            deliveryId: mismatchedDelivery!.id,
            expectedQuarantineReason: "workspace_mismatch",
            action: "quarantine",
          }),
        ]),
      });

      const backfill = await fetch(`${baseUrl}/api/admin/notifications/backfill`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          confirmed: true,
          workspaceId: repairWorkspace,
        }),
      });
      expect(backfill.status).toBe(200);
      await expect(backfill.json()).resolves.toMatchObject({
        workspaceId: repairWorkspace,
        scanned: 2,
        quarantined: 2,
        alreadyQuarantined: 0,
         hasMore: false,
         remaining: 0,
         batchSize: 100,
        quarantinedDeliveryIds: expect.arrayContaining([
          missingReferenceDelivery!.id,
          mismatchedDelivery!.id,
        ]),
      });
      expect(notificationProxy.mock.calls.length).toBe(providerCallsBeforeBackfill);

      const rerun = await fetch(`${baseUrl}/api/admin/notifications/backfill`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          confirmed: true,
          workspaceId: repairWorkspace,
        }),
      });
      expect(rerun.status).toBe(200);
      await expect(rerun.json()).resolves.toMatchObject({
        scanned: 2,
        quarantined: 0,
        alreadyQuarantined: 2,
        quarantinedDeliveryIds: [],
      });

      const backfilledDeliveries = await db.select().from(notificationDeliveriesTable)
        .where(inArray(notificationDeliveriesTable.id, [
          missingReferenceDelivery!.id,
          mismatchedDelivery!.id,
        ]));
      expect(backfilledDeliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: missingReferenceDelivery!.id,
          status: "failed",
          quarantineReason: "invalid_reference",
        }),
        expect.objectContaining({
          id: mismatchedDelivery!.id,
          status: "failed",
          quarantineReason: "workspace_mismatch",
        }),
      ]));
      expect(backfilledDeliveries.every((delivery) => delivery.quarantinedAt !== null)).toBe(true);

      const backfillAuditLogs = await db.select().from(vendorWatchAdminAuditLogsTable)
        .where(and(
          eq(vendorWatchAdminAuditLogsTable.workspaceId, repairWorkspace),
          eq(vendorWatchAdminAuditLogsTable.action, "notification.legacy_backfill"),
        ));
      expect(backfillAuditLogs).toHaveLength(2);
      expect(backfillAuditLogs.every((log) => log.actorUserId === repairAdminId)).toBe(true);
    } finally {
      await closeServer(server);
    }
  });
});

describe("Vendor Watch notification backfill batching", () => {
  it("resumes after a bounded batch and leaves later retryable deliveries available", async () => {
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId: backfillBatchWorkspace,
      name: "Batched backfill provider",
      slug: `backfill-batch-${backfillBatchTestRunId}`,
      category: "Test provider",
      description: "Bounded backfill fixture",
      accent: "#123456",
    }).returning();
    backfillBatchVendorIds = [vendor!.id];
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Invalid legacy digest relationship",
      sourceType: "release",
      beforeText: "Before",
      afterText: "After",
      evidenceUrl: "https://example.com/backfill-batch",
      score: 95,
      recommendation: "Review the change.",
    }).returning();
    const recipientEmail = `backfill-batch-${backfillBatchTestRunId}@example.com`;
    await db.insert(notificationPreferencesTable).values({
      workspaceId: backfillBatchWorkspace,
      notificationEmail: recipientEmail,
      weeklyDigestEnabled: true,
    });
    const [
      unsafeDelivery,
      retryableDelivery,
      quarantinedBeforeNextBatchDelivery,
      laterUnsafeDelivery,
    ] = await db.insert(notificationDeliveriesTable).values([
      {
        workspaceId: backfillBatchWorkspace,
        type: "weekly_digest",
        status: "failed",
        recipientEmail,
        changeId: change!.id,
        subject: "Invalid legacy relationship",
        sentAt: new Date("2026-08-31T08:00:00.000Z"),
      },
      {
        workspaceId: backfillBatchWorkspace,
        type: "weekly_digest",
        status: "failed",
        recipientEmail,
        subject: "Retryable digest",
        sentAt: new Date("2026-08-31T08:01:00.000Z"),
      },
      {
        workspaceId: backfillBatchWorkspace,
        type: "urgent_alert",
        status: "failed",
        recipientEmail,
        subject: "Already quarantined alert",
        sentAt: new Date("2026-08-31T08:02:00.000Z"),
      },
      {
        workspaceId: backfillBatchWorkspace,
        type: "urgent_alert",
        status: "failed",
        recipientEmail,
        subject: "Later invalid alert",
        sentAt: new Date("2026-08-31T08:03:00.000Z"),
      },
    ]).returning();

    notificationProxy.mockReset();
    notificationProxy.mockImplementation(() => Promise.resolve(new Response(
      JSON.stringify({ id: "test-message-id" }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    )));
    const firstBatch = await backfillLegacyNotificationDeliveries(
      backfillBatchWorkspace,
      db,
      { batchSize: 1 },
    );
    expect(firstBatch).toMatchObject({
      workspaceId: backfillBatchWorkspace,
      scanned: 1,
      quarantined: 1,
      alreadyQuarantined: 0,
      quarantinedDeliveryIds: [unsafeDelivery!.id],
      nextCursor: unsafeDelivery!.id,
      hasMore: true,
      remaining: 3,
      batchSize: 1,
      deliveriesChanged: true,
    });

    const [newUnsafeDelivery] = await db
      .insert(notificationDeliveriesTable)
      .values({
        workspaceId: backfillBatchWorkspace,
        type: "urgent_alert",
        status: "failed",
        recipientEmail,
        subject: "New invalid alert after backfill started",
        sentAt: new Date("2026-08-31T08:04:00.000Z"),
      })
      .returning();

    const retry = await retryNotificationDelivery(
      backfillBatchWorkspace,
      retryableDelivery!.id,
      new Date("2026-09-03T12:00:00.000Z"),
    );
    expect(retry).toEqual({
      outcome: "completed",
      result: { retried: 1, skipped: 0 },
    });
    expect(notificationProxy).toHaveBeenCalledWith(
      "resend",
      "/emails",
      expect.objectContaining({ body: expect.stringContaining(recipientEmail) }),
    );
    const [retryableAfterRetry] = await db.select({
      status: notificationDeliveriesTable.status,
    }).from(notificationDeliveriesTable)
      .where(eq(notificationDeliveriesTable.id, retryableDelivery!.id));
    expect(retryableAfterRetry?.status).toBe("accepted");

    const quarantined = await quarantineNotificationDelivery(
      quarantinedBeforeNextBatchDelivery!.id,
      backfillBatchWorkspace,
      "invalid_reference",
    );
    expect(quarantined).toEqual(expect.objectContaining({
      id: quarantinedBeforeNextBatchDelivery!.id,
      status: "failed",
      quarantineReason: "invalid_reference",
    }));

    const secondBatch = await backfillLegacyNotificationDeliveries(
      backfillBatchWorkspace,
      db,
      { afterDeliveryId: firstBatch.nextCursor ?? undefined, batchSize: 100 },
    );
    expect(secondBatch).toMatchObject({
      scanned: 3,
      quarantined: 2,
      alreadyQuarantined: 1,
      quarantinedDeliveryIds: [laterUnsafeDelivery!.id, newUnsafeDelivery!.id],
      nextCursor: newUnsafeDelivery!.id,
      hasMore: false,
      remaining: 0,
      batchSize: 100,
      deliveriesChanged: true,
    });
    expect(secondBatch.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          deliveryId: quarantinedBeforeNextBatchDelivery!.id,
          action: "already_quarantined",
          expectedQuarantineReason: "invalid_reference",
        }),
        expect.objectContaining({
          deliveryId: newUnsafeDelivery!.id,
          action: "quarantine",
          expectedQuarantineReason: "invalid_reference",
        }),
      ]),
    );

    const deliveries = await db.select().from(notificationDeliveriesTable)
      .where(inArray(notificationDeliveriesTable.id, [
        unsafeDelivery!.id,
        retryableDelivery!.id,
        quarantinedBeforeNextBatchDelivery!.id,
        laterUnsafeDelivery!.id,
        newUnsafeDelivery!.id,
      ]));
    expect(deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: unsafeDelivery!.id,
        status: "failed",
        quarantineReason: "invalid_reference",
      }),
      expect.objectContaining({
        id: retryableDelivery!.id,
        status: "accepted",
        quarantineReason: null,
      }),
      expect.objectContaining({
        id: quarantinedBeforeNextBatchDelivery!.id,
        status: "failed",
        quarantineReason: "invalid_reference",
      }),
      expect.objectContaining({
        id: laterUnsafeDelivery!.id,
        status: "failed",
        quarantineReason: "invalid_reference",
      }),
      expect.objectContaining({
        id: newUnsafeDelivery!.id,
        status: "failed",
        quarantineReason: "invalid_reference",
      }),
    ]));
  });

  it("rolls back a failed continuation so the saved cursor can be retried", async () => {
    const recipientEmail = `backfill-failure-${backfillFailureTestRunId}@example.com`;
    const [firstDelivery, secondDelivery, thirdDelivery] = await db.insert(
      notificationDeliveriesTable,
    ).values([
      {
        workspaceId: backfillFailureWorkspace,
        type: "urgent_alert",
        status: "failed",
        recipientEmail,
        subject: "First invalid legacy alert",
        sentAt: new Date("2026-08-31T08:00:00.000Z"),
      },
      {
        workspaceId: backfillFailureWorkspace,
        type: "urgent_alert",
        status: "failed",
        recipientEmail,
        subject: "Second invalid legacy alert",
        sentAt: new Date("2026-08-31T08:01:00.000Z"),
      },
      {
        workspaceId: backfillFailureWorkspace,
        type: "urgent_alert",
        status: "failed",
        recipientEmail,
        subject: "Third invalid legacy alert",
        sentAt: new Date("2026-08-31T08:02:00.000Z"),
      },
    ]).returning();

    const firstBatch = await backfillLegacyNotificationDeliveries(
      backfillFailureWorkspace,
      db,
      { batchSize: 1 },
    );
    expect(firstBatch).toMatchObject({
      scanned: 1,
      quarantined: 1,
      quarantinedDeliveryIds: [firstDelivery!.id],
      nextCursor: firstDelivery!.id,
      hasMore: true,
      remaining: 2,
      batchSize: 1,
      deliveriesChanged: true,
    });

    let updateCalls = 0;
    const failingDatabase = {
      select: db.select.bind(db),
      insert: db.insert.bind(db),
      update: db.update.bind(db),
      transaction: (callback: (transaction: typeof db) => Promise<unknown>) =>
        db.transaction(async (transaction) => {
          const failingTransaction = new Proxy(transaction, {
            get(target, property, receiver) {
              if (property === "update") {
                return (...args: Parameters<typeof transaction.update>) => {
                  updateCalls += 1;
                  if (updateCalls === 2) {
                    throw new Error("forced backfill update failure");
                  }
                  return transaction.update(...args);
                };
              }
              return Reflect.get(target, property, receiver);
            },
          });
          return callback(failingTransaction as typeof db);
        }),
    } as unknown as Parameters<typeof backfillLegacyNotificationDeliveries>[1];

    await expect(backfillLegacyNotificationDeliveries(
      backfillFailureWorkspace,
      failingDatabase,
      {
        afterDeliveryId: firstBatch.nextCursor ?? undefined,
        batchSize: 100,
      },
    )).rejects.toThrow("forced backfill update failure");
    expect(updateCalls).toBe(2);

    const afterFailure = await db.select({
      id: notificationDeliveriesTable.id,
      quarantineReason: notificationDeliveriesTable.quarantineReason,
      quarantinedAt: notificationDeliveriesTable.quarantinedAt,
    }).from(notificationDeliveriesTable)
      .where(inArray(notificationDeliveriesTable.id, [
        firstDelivery!.id,
        secondDelivery!.id,
        thirdDelivery!.id,
      ]));
    expect(afterFailure).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: firstDelivery!.id,
        quarantineReason: "invalid_reference",
      }),
      expect.objectContaining({
        id: secondDelivery!.id,
        quarantineReason: null,
        quarantinedAt: null,
      }),
      expect.objectContaining({
        id: thirdDelivery!.id,
        quarantineReason: null,
        quarantinedAt: null,
      }),
    ]));

    const retry = await backfillLegacyNotificationDeliveries(
      backfillFailureWorkspace,
      db,
      {
        afterDeliveryId: firstBatch.nextCursor ?? undefined,
        batchSize: 100,
      },
    );
    expect(retry).toMatchObject({
      workspaceId: backfillFailureWorkspace,
      scanned: 2,
      quarantined: 2,
      alreadyQuarantined: 0,
      quarantinedDeliveryIds: [secondDelivery!.id, thirdDelivery!.id],
      nextCursor: thirdDelivery!.id,
      hasMore: false,
      remaining: 0,
      batchSize: 100,
      deliveriesChanged: true,
    });
  });
});

describe("analysis throttling", () => {
  it("limits retries per user and change without sharing the bucket across users", async () => {
    const protectedApp = express();
    let providerCalls = 0;
    protectedApp.post(
      "/changes/:changeId/analyze",
      requireVendorWatchAuth,
      rateLimitVendorWatchAnalysis,
      (_request, response) => {
        providerCalls += 1;
        response.json({ ok: true });
      },
    );
    const uniqueId = `${Date.now()}-${Math.random()}`;
    const firstUserToken = createVendorWatchSessionToken({
      id: `user-a-${uniqueId}`,
      role: "member",
    });
    const secondUserToken = createVendorWatchSessionToken({
      id: `user-b-${uniqueId}`,
      role: "member",
    });
    const { baseUrl, server } = await startServer(protectedApp);
    const analyze = (changeId: number, token: string) =>
      fetch(`${baseUrl}/changes/${changeId}/analyze`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });

    try {
      for (let index = 0; index < 3; index += 1) {
        expect((await analyze(9, firstUserToken)).status).toBe(200);
      }
      const limited = await analyze(9, firstUserToken);
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBeTruthy();
      expect(providerCalls).toBe(3);

      expect((await analyze(10, firstUserToken)).status).toBe(200);
      expect((await analyze(9, secondUserToken)).status).toBe(200);
      expect(providerCalls).toBe(5);
    } finally {
      await closeServer(server);
    }
  });

  it("rejects an unapproved cookie origin before the analysis handler runs", async () => {
    const protectedApp = express();
    let providerCalls = 0;
    protectedApp.post(
      "/changes/:changeId/analyze",
      requireVendorWatchAuth,
      rateLimitVendorWatchAnalysis,
      (_request, response) => {
        providerCalls += 1;
        response.json({ ok: true });
      },
    );
    const token = createVendorWatchSessionToken({
      id: `csrf-user-${Date.now()}-${Math.random()}`,
      role: "member",
    });
    const { baseUrl, server } = await startServer(protectedApp);
    try {
      const response = await fetch(`${baseUrl}/changes/9/analyze`, {
        method: "POST",
        headers: {
          cookie: `vendor_watch_session=${encodeURIComponent(token)}`,
          origin: "https://unapproved.example",
        },
      });
      expect(response.status).toBe(403);
      expect(providerCalls).toBe(0);
    } finally {
      await closeServer(server);
    }
  });
});

describe("platform customer management", () => {
  it("restricts directories to operators and audits reversible account access changes", async () => {
    const runId = `${process.pid}-${Date.now()}-${Math.random()}`;
    const userId = `platform-directory-user-${runId}`;
    const email = `platform-directory-${runId}@example.test`;
    const billingOwnerWorkspaceId = `platform-directory-billing-owner-${runId}`;
    const workspaceId = `platform-directory-workspace-${runId}`;
    const noSubscriptionWorkspaceId = `platform-directory-no-subscription-${runId}`;
    const subject = `platform-directory-google-${runId}`;
    const operatorId = `platform-directory-operator-${runId}`;
    process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS = `operator-${runId}@example.test`;
    const periodEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000);
    const operatorToken = createVendorWatchSessionToken({
      id: operatorId,
      role: "member",
      email: `operator-${runId}@example.test`,
      authProvider: "google",
    });
    const memberToken = createVendorWatchSessionToken({
      id: `platform-directory-member-${runId}`,
      role: "member",
      email: `member-${runId}@example.test`,
      authProvider: "google",
    });
    const providerEventAt = new Date(Date.now() - 60_000);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS vendor_watch_platform_user_suspensions (
        user_id text PRIMARY KEY NOT NULL,
        actor_user_id text NOT NULL,
        reason text NOT NULL,
        suspended_at timestamp with time zone DEFAULT now() NOT NULL
      )
    `);
    await db.insert(vendorWatchGoogleIdentitiesTable).values({
      googleSubject: subject,
      userId,
      verifiedEmail: email,
    });
    await db.insert(vendorWatchWorkspacesTable).values({
      id: billingOwnerWorkspaceId,
      name: `Directory billing owner ${runId}`,
      createdBy: userId,
    });
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: `Directory customer ${runId}`,
      createdBy: userId,
      billingOwnerWorkspaceId,
    });
    await db.insert(vendorWatchWorkspacesTable).values({
      id: noSubscriptionWorkspaceId,
      name: `Directory customer without subscription ${runId}`,
      createdBy: userId,
    });
    await db.insert(vendorWatchMembersTable).values([
      {
        workspaceId,
        userId,
        role: "admin",
        status: "active",
      },
      {
        workspaceId: noSubscriptionWorkspaceId,
        userId,
        role: "admin",
        status: "active",
      },
    ]);
    await db.insert(workspaceExposureProfilesTable).values({
      workspaceId,
      companyName: "Directory customer",
      environment: "production",
      dataTypes: ["customer"],
      trafficTier: "medium",
      onboardingComplete: true,
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId: billingOwnerWorkspaceId,
      plan: "team",
      status: "active",
      paddleSubscriptionId: `sub-platform-directory-${runId}`,
      lastEventOccurredAt: providerEventAt,
      currentPeriodEndsAt: periodEndsAt,
      cancelAtPeriodEnd: false,
    });
    const { baseUrl, server } = await startServer(app);
    try {
      const headers = { authorization: `Bearer ${operatorToken}` };
      const [usersResponse, workspacesResponse, noSubscriptionResponse, forbiddenResponse] = await Promise.all([
        fetch(`${baseUrl}/api/platform/users?q=${encodeURIComponent(email)}`, { headers }),
        fetch(`${baseUrl}/api/platform/workspaces?q=${encodeURIComponent(workspaceId)}`, { headers }),
        fetch(`${baseUrl}/api/platform/workspaces?q=${encodeURIComponent(noSubscriptionWorkspaceId)}`, { headers }),
        fetch(`${baseUrl}/api/platform/users`, {
          headers: { authorization: `Bearer ${memberToken}` },
        }),
      ]);
      expect(usersResponse.status).toBe(200);
      const userPage = await usersResponse.json() as {
        total: number;
        items: Array<{
          id: string;
          email: string;
          accessStatus: string;
          memberships: Array<{ workspaceId: string; subscription: unknown }>;
        }>;
      };
      expect(userPage).toMatchObject({
        total: 1,
        items: [{
          id: userId,
          email,
          accessStatus: "active",
        }],
      });
      const userMemberships = userPage.items[0].memberships;
      const linkedWorkspaceMembership = userMemberships.find((membership) =>
        membership.workspaceId === workspaceId);
      const unlinkedWorkspaceMembership = userMemberships.find((membership) =>
        membership.workspaceId === noSubscriptionWorkspaceId);
      expect(linkedWorkspaceMembership).toBeDefined();
      expect(unlinkedWorkspaceMembership).toBeDefined();
      expect(workspacesResponse.status).toBe(200);
      const workspacePage = await workspacesResponse.json() as {
        total: number;
        items: Array<{ id: string; subscription: unknown }>;
      };
      expect(workspacePage).toMatchObject({
        total: 1,
        items: [{
          id: workspaceId,
          ownerUserId: userId,
          ownerEmail: email,
          memberCount: 1,
          billingOwnerWorkspaceId,
          billingOwnerWorkspaceName: `Directory billing owner ${runId}`,
          onboardingComplete: true,
        }],
      });
      expect(workspacePage.items[0].subscription).toMatchObject({
        plan: "team",
        status: "active",
        source: "paddle_webhook",
        providerEventAt: providerEventAt.toISOString(),
        currentPeriodEndsAt: periodEndsAt.toISOString(),
        cancelAtPeriodEnd: false,
      });
      expect(linkedWorkspaceMembership!.subscription).toEqual(workspacePage.items[0].subscription);

      const scheduledProviderEventAt = new Date(Date.now() - 45_000);
      await db.update(vendorWatchSubscriptionsTable)
        .set({
          status: "active",
          cancelAtPeriodEnd: true,
          currentPeriodEndsAt: periodEndsAt,
          lastEventOccurredAt: scheduledProviderEventAt,
        })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      const [scheduledUsersResponse, scheduledWorkspacesResponse] = await Promise.all([
        fetch(`${baseUrl}/api/platform/users?q=${encodeURIComponent(email)}`, { headers }),
        fetch(`${baseUrl}/api/platform/workspaces?q=${encodeURIComponent(workspaceId)}`, { headers }),
      ]);
      expect(scheduledUsersResponse.status).toBe(200);
      expect(scheduledWorkspacesResponse.status).toBe(200);
      const scheduledUserPage = await scheduledUsersResponse.json() as {
        items: Array<{ memberships: Array<{ workspaceId: string; subscription: unknown }> }>;
      };
      const scheduledWorkspacePage = await scheduledWorkspacesResponse.json() as {
        items: Array<{ id: string; subscription: unknown }>;
      };
      const scheduledLinkedMembership = scheduledUserPage.items[0]!.memberships.find((membership) =>
        membership.workspaceId === workspaceId);
      expect(scheduledLinkedMembership?.subscription).toMatchObject({
        plan: "team",
        status: "active",
        providerEventAt: scheduledProviderEventAt.toISOString(),
        currentPeriodEndsAt: periodEndsAt.toISOString(),
        cancelAtPeriodEnd: true,
      });
      expect(scheduledWorkspacePage.items[0]?.subscription).toEqual(scheduledLinkedMembership?.subscription);

      const canceledProviderEventAt = new Date(Date.now() - 30_000);
      await db.update(vendorWatchSubscriptionsTable)
        .set({
          status: "canceled",
          cancelAtPeriodEnd: false,
          lastEventOccurredAt: canceledProviderEventAt,
        })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      const [canceledUsersResponse, canceledWorkspacesResponse] = await Promise.all([
        fetch(`${baseUrl}/api/platform/users?q=${encodeURIComponent(email)}`, { headers }),
        fetch(`${baseUrl}/api/platform/workspaces?q=${encodeURIComponent(workspaceId)}`, { headers }),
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
      const canceledLinkedMembership = canceledUserPage.items[0]!.memberships.find((membership) =>
        membership.workspaceId === workspaceId);
      expect(canceledLinkedMembership?.subscription).toMatchObject({
        plan: "team",
        status: "canceled",
        source: "paddle_webhook",
        providerEventAt: canceledProviderEventAt.toISOString(),
        currentPeriodEndsAt: periodEndsAt.toISOString(),
        cancelAtPeriodEnd: false,
      });
      expect(canceledWorkspacePage.items[0]?.subscription).toEqual(canceledLinkedMembership?.subscription);

      const restoredProviderEventAt = new Date(Date.now() - 10_000);
      await db.update(vendorWatchSubscriptionsTable)
        .set({
          plan: "pro",
          status: "active",
          lastEventOccurredAt: restoredProviderEventAt,
        })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      const [restoredUsersResponse, restoredWorkspacesResponse] = await Promise.all([
        fetch(`${baseUrl}/api/platform/users?q=${encodeURIComponent(email)}`, { headers }),
        fetch(`${baseUrl}/api/platform/workspaces?q=${encodeURIComponent(workspaceId)}`, { headers }),
      ]);
      expect(restoredUsersResponse.status).toBe(200);
      expect(restoredWorkspacesResponse.status).toBe(200);
      const restoredUserPage = await restoredUsersResponse.json() as {
        items: Array<{
          memberships: Array<{ workspaceId: string; subscription: unknown }>;
        }>;
      };
      const restoredWorkspacePage = await restoredWorkspacesResponse.json() as {
        items: Array<{ id: string; subscription: unknown }>;
      };
      const restoredLinkedMembership = restoredUserPage.items[0]!.memberships.find((membership) =>
        membership.workspaceId === workspaceId);
      expect(restoredLinkedMembership?.subscription).toMatchObject({
        plan: "pro",
        status: "active",
        source: "paddle_webhook",
        providerEventAt: restoredProviderEventAt.toISOString(),
      });
      expect(restoredWorkspacePage.items[0]?.subscription).toEqual(restoredLinkedMembership?.subscription);

      expect(noSubscriptionResponse.status).toBe(200);
      const noSubscriptionPage = await noSubscriptionResponse.json() as {
        total: number;
        items: Array<{ id: string; subscription: unknown }>;
      };
      expect(noSubscriptionPage).toMatchObject({
        total: 1,
        items: [{ id: noSubscriptionWorkspaceId, subscription: null }],
      });
      expect(unlinkedWorkspaceMembership!.subscription).toBeNull();
      expect(forbiddenResponse.status).toBe(403);

      const suspendResponse = await fetch(`${baseUrl}/api/platform/users/${encodeURIComponent(userId)}/access`, {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ action: "suspend", reason: "Customer requested a temporary lock" }),
      });
      expect(suspendResponse.status).toBe(200);
      await expect(suspendResponse.json()).resolves.toMatchObject({
        userId,
        accessStatus: "suspended",
      });
      const suspendedSession = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: `${VENDOR_WATCH_SESSION_COOKIE}=${encodeURIComponent(createVendorWatchSessionToken({
          id: userId,
          role: "admin",
          workspaceId,
          email,
          authProvider: "google",
        }))}` },
      });
      expect(suspendedSession.status).toBe(403);
      const suspendedWorkspaceAccess = await fetch(`${baseUrl}/api/workspaces`, {
        headers: {
          authorization: `Bearer ${createVendorWatchSessionToken({
            id: userId,
            role: "admin",
            workspaceId,
            email,
            authProvider: "google",
          })}`,
        },
      });
      expect(suspendedWorkspaceAccess.status).toBe(403);

      const restoreResponse = await fetch(`${baseUrl}/api/platform/users/${encodeURIComponent(userId)}/access`, {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ action: "restore", reason: "Support issue resolved" }),
      });
      expect(restoreResponse.status).toBe(200);
      await expect(restoreResponse.json()).resolves.toMatchObject({
        userId,
        accessStatus: "active",
        suspendedAt: null,
      });
      const auditResponse = await fetch(`${baseUrl}/api/platform/audit`, { headers });
      expect(auditResponse.status).toBe(200);
      const auditEntries = await auditResponse.json() as Array<{
        actorUserId: string;
        targetId: string;
        action: string;
        metadata: Record<string, unknown>;
      }>;
      expect(auditEntries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          actorUserId: operatorId,
          targetId: userId,
          action: "platform.user_access_suspended",
          metadata: expect.objectContaining({ result: "suspended", reason: "Customer requested a temporary lock" }),
        }),
        expect.objectContaining({
          actorUserId: operatorId,
          targetId: userId,
          action: "platform.user_access_restored",
          metadata: expect.objectContaining({ result: "restored", reason: "Support issue resolved" }),
        }),
      ]));
    } finally {
      await closeServer(server);
      await db.delete(vendorWatchPlatformUserSuspensionsTable)
        .where(eq(vendorWatchPlatformUserSuspensionsTable.userId, userId));
      await db.delete(vendorWatchAdminAuditLogsTable)
        .where(eq(vendorWatchAdminAuditLogsTable.targetId, userId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingOwnerWorkspaceId));
      await db.delete(workspaceExposureProfilesTable)
        .where(eq(workspaceExposureProfilesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchMembersTable).where(inArray(vendorWatchMembersTable.workspaceId, [
        workspaceId,
        noSubscriptionWorkspaceId,
      ]));
      await db.delete(vendorWatchWorkspacesTable).where(inArray(vendorWatchWorkspacesTable.id, [
        billingOwnerWorkspaceId,
        workspaceId,
        noSubscriptionWorkspaceId,
      ]));
      await db.delete(vendorWatchGoogleIdentitiesTable)
        .where(eq(vendorWatchGoogleIdentitiesTable.googleSubject, subject));
    }
  });
});