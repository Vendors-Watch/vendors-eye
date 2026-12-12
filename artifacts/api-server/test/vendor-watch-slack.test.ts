import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  changesTable, db, slackDeliveriesTable, slackIntegrationsTable, slackOAuthStatesTable,
  vendorWatchMembersTable, vendorWatchSubscriptionsTable, vendorWatchWorkspacesTable, vendorsTable,
} from "@workspace/db";
import { createVendorWatchSessionToken } from "../src/lib/vendor-watch-auth";
import { buildSlackChangeMessage, buildSlackDigestMessage } from "../src/lib/slack-messages";
import { decryptSlackToken, encryptSlackToken, slackErrorMessage } from "../src/lib/slack-client";
import { hasWorkspaceFeature } from "../src/lib/vendor-watch-entitlements";
import {
  deliverSlackRecord, getSlackStatus, listWorkspaceSlackChannels, runSlackNotificationCycle,
  sendSlackChangeAlert, sendSlackDigest, slackWeekKey,
} from "../src/lib/vendor-watch-slack";
import { getDigestSummary } from "../src/lib/vendor-watch-notifications";

const workspaceId = `slack-test-${randomUUID()}`;
const adminId = `slack-admin-${randomUUID()}`;
const memberId = `slack-member-${randomUUID()}`;
const origin = "https://approved.vendor-watch.test";
const originalFetch = globalThis.fetch;
const envKeys = [
  "SLACK_CLIENT_ID", "SLACK_CLIENT_SECRET", "SLACK_SIGNING_SECRET",
  "SLACK_TOKEN_ENCRYPTION_KEY", "SESSION_SECRET", "VENDOR_WATCH_ALLOWED_ORIGINS",
  "VENDOR_WATCH_ALLOWED_CLERK_USER_IDS", "VENDOR_WATCH_ALLOWED_ROLES",
] as const;
const originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
let server: Server;
let baseUrl: string;
let adminToken: string;
let memberToken: string;
let vendorId: number;
let changeId: number;
let slackPosts: Record<string, unknown>[] = [];
let slackPostTokens: string[] = [];
let slackChannelTokens: string[] = [];
let slackChannelPagination = false;
let slackChannelEmptyIntermediatePage = false;
let slackChannelRepeatsCursor = false;
let slackChannelCyclesCursors = false;
let slackChannelAlwaysNewCursor = false;
let slackChannelCursors: string[] = [];
let slackChannelResponseWithoutChannels = false;
let slackChannelRateLimited = false;
let slackChannelName = "vendor-alerts";
let slackFailure: "none" | "rejected" | "token_revoked" | "unknown" = "none";
let slackChannelFailure: "none" | "invalid_auth" | "token_revoked" | "account_inactive" | "missing_scope" = "none";
let refreshCount = 0;
let oauthTeamId = "T123";
let oauthTeamName = "Workspace";
let slackPostGate: { started: Deferred; release: Deferred } | null = null;
let slackChannelGate: { started: Deferred; release: Deferred } | null = null;

type Deferred = { promise: Promise<void>; resolve: () => void };
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

beforeAll(async () => {
  process.env.SESSION_SECRET = "slack-test-session-secret-at-least-32-characters";
  process.env.SLACK_CLIENT_ID = "test-client";
  process.env.SLACK_CLIENT_SECRET = "test-client-secret";
  process.env.SLACK_SIGNING_SECRET = "test-signing-secret";
  process.env.SLACK_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 4).toString("base64");
  process.env.VENDOR_WATCH_ALLOWED_ORIGINS = origin;
  process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS = `${adminId},${memberId}`;
  process.env.VENDOR_WATCH_ALLOWED_ROLES = "member,admin";
  const app = (await import("../src/app")).default;
  await db.insert(vendorWatchWorkspacesTable).values({ id: workspaceId, name: "Slack test workspace", createdBy: adminId });
  await db.insert(vendorWatchSubscriptionsTable).values({
    workspaceId,
    plan: "pro",
    status: "active",
    paddleSubscriptionId: `sub-slack-test-${randomUUID()}`,
    currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
  });
  await db.insert(vendorWatchMembersTable).values([
    { workspaceId, userId: adminId, role: "admin", status: "active" },
    { workspaceId, userId: memberId, role: "member", status: "active" },
  ]);
  const [vendor] = await db.insert(vendorsTable).values({
    workspaceId, name: "Slack test provider", slug: workspaceId,
    category: "AI platforms", description: "Provider", accent: "#397c70",
  }).returning();
  vendorId = vendor.id;
  const [change] = await db.insert(changesTable).values({
    vendorId, title: "Provider policy change", summary: "A new data retention policy.",
    severity: "high", score: 89, category: "policy", sourceType: "web",
    beforeText: "Old policy", afterText: "New policy", evidenceUrl: "https://example.org/policy",
    whyItMatters: "Teams may need to review data handling.",
    recommendation: "Review current use and confirm required changes.",
    impactedAreas: ["Security", "Legal"], analysisStatus: "complete",
  }).returning();
  changeId = change.id;
  adminToken = createVendorWatchSessionToken({ id: adminId, workspaceId, role: "admin" });
  memberToken = createVendorWatchSessionToken({ id: memberId, workspaceId, role: "member" });
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://slack.com/api/")) return originalFetch(input, init);
    if (url.endsWith("/oauth.v2.access")) {
      if (String(init?.body).includes("grant_type=refresh_token")) {
        refreshCount++;
        return json({ ok: true, access_token: "xoxb-rotated-token", refresh_token: "refresh-next", expires_in: 43200 });
      }
      return json({
        ok: true,
        access_token: String(init?.body).includes("code=channel-recovery")
          ? "xoxb-reauthorized-token"
          : oauthTeamId === "T456" ? "xoxb-new-team-token" : "xoxb-test-token",
        team: { id: oauthTeamId, name: oauthTeamName },
        bot_user_id: "U123", scope: "chat:write,chat:write.public,channels:read,groups:read" });
    }
    if (url.endsWith("/conversations.list")) {
      slackChannelTokens.push(new Headers(init?.headers).get("authorization") ?? "");
      if (slackChannelGate) {
        const gate = slackChannelGate;
        slackChannelGate = null;
        gate.started.resolve();
        await gate.release.promise;
      }
      if (slackChannelRateLimited) return json({ ok: false, error: "ratelimited" }, 429, { "Retry-After": "120" });
      if (slackChannelFailure !== "none") return json({ ok: false, error: slackChannelFailure });
      if (slackChannelResponseWithoutChannels) return json({ ok: true });
      if (slackChannelPagination) {
        const requestBody = JSON.parse(String(init?.body ?? "{}")) as { cursor?: string };
        const cursor = requestBody.cursor ?? "";
        slackChannelCursors.push(cursor);
        if (slackChannelAlwaysNewCursor) {
          return json({
            ok: true,
            channels: [],
            response_metadata: { next_cursor: `cursor-page-${slackChannelCursors.length + 1}` },
          });
        }
        if (cursor === "cursor-page-2" && slackChannelEmptyIntermediatePage) {
          return json({
            ok: true, channels: [],
            response_metadata: { next_cursor: "cursor-page-3" },
          });
        }
        if (cursor === (slackChannelEmptyIntermediatePage ? "cursor-page-3" : "cursor-page-2")) {
          return json({
            ok: true, channels: [
              { id: "C123", name: slackChannelName, is_private: false, is_member: false },
              { id: "G998", name: "archived-private", is_private: true, is_member: true, is_archived: true },
              { id: "G997", name: "not-invited-later-page", is_private: true, is_member: false },
              { id: "G996", name: "unknown-membership", is_private: true },
              { id: "C456", name: "vendor-operations", is_private: false, is_member: false },
            ], response_metadata: {
              next_cursor: slackChannelCyclesCursors
                ? "cursor-page-3"
                : slackChannelRepeatsCursor ? "cursor-page-2" : "",
            },
          });
        }
        return json({
          ok: true, channels: [
            { id: "C123", name: slackChannelName, is_private: false, is_member: false },
            { id: "G123", name: "private-alerts", is_private: true, is_member: true },
            { id: "G999", name: "not-invited", is_private: true, is_member: false },
          ], response_metadata: { next_cursor: "cursor-page-2" },
        });
      }
      return json({
        ok: true, channels: [
          { id: "C123", name: slackChannelName, is_private: false, is_member: false },
          { id: "G123", name: "private-alerts", is_private: true, is_member: true },
          { id: "G999", name: "not-invited", is_private: true, is_member: false },
        ], response_metadata: { next_cursor: "" },
      });
    }
    if (url.endsWith("/chat.postMessage")) {
      slackPosts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      slackPostTokens.push(new Headers(init?.headers).get("authorization") ?? "");
      if (slackPostGate) {
        const gate = slackPostGate;
        gate.started.resolve();
        await gate.release.promise;
      }
      if (slackFailure === "unknown") throw new Error("Connection lost after sending");
      if (slackFailure === "token_revoked") return json({ ok: false, error: "token_revoked" });
      if (slackFailure === "rejected") return json({ ok: false, error: "not_in_channel" });
      return json({ ok: true, ts: `1234.${slackPosts.length}` });
    }
    throw new Error(`Unexpected Slack API method: ${url}`);
  });
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await db.delete(changesTable).where(eq(changesTable.vendorId, vendorId));
  await db.delete(vendorsTable).where(eq(vendorsTable.id, vendorId));
  await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, workspaceId));
  await db.delete(slackOAuthStatesTable).where(eq(slackOAuthStatesTable.workspaceId, workspaceId));
  await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, workspaceId));
  await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
  await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
  await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

async function api(path: string, token: string, method = "GET", body?: unknown) {
  return fetch(`${baseUrl}/api${path}`, {
    method, headers: {
      Authorization: `Bearer ${token}`, Origin: origin,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "manual",
  });
}

async function waitForSlackIntegrationLockWait(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await db.execute(sql`
      select count(distinct activity.pid)::int as count
      from pg_locks as lock
      join pg_stat_activity as activity on activity.pid = lock.pid
      where not lock.granted
        and activity.datname = current_database()
        and activity.pid <> pg_backend_pid()
        and activity.wait_event_type = 'Lock'
        and activity.query ilike '%slack_integrations%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for a Slack operation to wait on the in-flight delivery lock");
}

async function startSlackApiWorker(gateUrl: string, proxySlack = false): Promise<{ child: ChildProcess; baseUrl: string }> {
  const workerScript = fileURLToPath(new URL("./helpers/slack-api-worker.ts", import.meta.url));
  const tsx = fileURLToPath(new URL("../../../node_modules/.bin/tsx", import.meta.url));
  const child = spawn(tsx, [workerScript], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    env: {
      ...process.env,
      VENDOR_WATCH_SLACK_GATE_URL: gateUrl,
      VENDOR_WATCH_SLACK_PROXY: String(proxySlack),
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
      reject(new Error(`Timed out starting the Slack API worker: ${output}`));
    }, 15_000);
    const finish = (error?: Error, baseUrl?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve({ child, baseUrl: baseUrl! });
    };
    child.stdout?.on("data", chunk => {
      output += String(chunk);
      const match = output.match(/SLACK_API_WORKER_READY:(\d+)/);
      if (match) finish(undefined, `http://127.0.0.1:${match[1]}`);
    });
    child.stderr?.on("data", chunk => { output += String(chunk); });
    child.once("error", error => finish(error));
    child.once("exit", (code, signal) => {
      finish(new Error(`Slack API worker exited before starting (code=${code}, signal=${signal}): ${output}`));
    });
  });
}

async function stopSlackApiWorker(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 5_000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

describe("workspace Slack installation and delivery", () => {
  it("shows identified model IDs in Slack change summaries without labeling generic changes", async () => {
    const [change] = await db.select().from(changesTable).where(eq(changesTable.id, changeId));
    const modelId = `claude-sonnet-${"x".repeat(100)}`;
    const specificMessage = buildSlackChangeMessage({ ...change!, modelId }, "Slack test provider", origin);
    const genericMessage = buildSlackChangeMessage({ ...change!, modelId: null }, "Slack test provider", origin);

    expect(JSON.stringify(specificMessage)).toContain(`Model ID:* ${modelId}`);
    expect(JSON.stringify(genericMessage)).not.toContain("Model ID");

    const specificDigest = buildSlackDigestMessage({
      unresolvedCount: 1,
      upcomingCount: 0,
      unresolvedChanges: [{ id: changeId, title: change!.title, vendorName: "Slack test provider", severity: "high", modelId }],
    }, origin);
    const genericDigest = buildSlackDigestMessage({
      unresolvedCount: 1,
      upcomingCount: 0,
      unresolvedChanges: [{ id: changeId, title: change!.title, vendorName: "Slack test provider", severity: "high", modelId: null }],
    }, origin);
    expect(JSON.stringify(specificDigest)).toContain(`Model ID: ${modelId}`);
    expect(JSON.stringify(genericDigest)).not.toContain("Model ID");
  });

  it("enables the feature for every workspace while isolating credentials", async () => {
    expect(await hasWorkspaceFeature(workspaceId, "slack")).toBe(true);
    const encrypted = encryptSlackToken("xoxb-test-token", workspaceId);
    expect(encrypted).not.toContain("xoxb-test-token");
    expect(decryptSlackToken(encrypted, workspaceId)).toBe("xoxb-test-token");
    expect(() => decryptSlackToken(encrypted, "another-workspace")).toThrow();
    const status = await api("/integrations/slack", memberToken);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ canManage: false, status: "disconnected", configured: true });
    const updates = await api("/integrations/slack/updates", memberToken);
    expect(updates.status).toBe(200);
    expect(updates.headers.get("cache-control")).toBe("no-store");
    expect(await updates.json()).toEqual({ updatedAt: null });
  });

  it("cancels scheduled Slack delivery after the billing owner's paid period expires", async () => {
    const runId = randomUUID();
    const ownerWorkspaceId = `expired-slack-owner-${runId}`;
    const childWorkspaceId = `expired-slack-child-${runId}`;
    const now = new Date();
    const eventKey = `expired-slack-delivery-${runId}`;
    const postCount = slackPosts.length;

    await db.insert(vendorWatchWorkspacesTable).values([
      { id: ownerWorkspaceId, name: "Expired Slack billing owner", createdBy: "test" },
      {
        id: childWorkspaceId,
        name: "Expired Slack child",
        createdBy: "test",
        billingOwnerWorkspaceId: ownerWorkspaceId,
      },
    ]);

    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: ownerWorkspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-expired-slack-${runId}`,
        currentPeriodEndsAt: new Date(now.getTime() - 1_000),
      });
      await db.insert(slackIntegrationsTable).values({
        workspaceId: childWorkspaceId,
        teamId: "T-EXPIRED-SLACK",
        teamName: "Expired Slack workspace",
        botUserId: "U-EXPIRED-SLACK",
        encryptedToken: encryptSlackToken("xoxb-expired-slack-test", childWorkspaceId),
        status: "connected",
        appOrigin: origin,
        channelId: "C-EXPIRED-SLACK",
        channelName: "expired-alerts",
        connectedBy: "test",
      });
      const [dueDelivery] = await db.insert(slackDeliveriesTable).values({
        workspaceId: childWorkspaceId,
        eventKey,
        channelId: "C-EXPIRED-SLACK",
        channelName: "expired-alerts",
        type: "test",
        status: "pending",
        payload: { text: "This delivery must not be sent." },
        clientMessageId: `client-${runId}`,
        attemptCount: 0,
        nextAttemptAt: new Date(now.getTime() - 1_000),
      }).returning();

      await runSlackNotificationCycle(childWorkspaceId, now);

      const [cancelled] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, dueDelivery.id));
      expect(slackPosts).toHaveLength(postCount);
      expect(cancelled).toMatchObject({
        status: "cancelled",
        attemptCount: 1,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
      });

      await runSlackNotificationCycle(childWorkspaceId, now);

      const [stillCancelled] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, dueDelivery.id));
      expect(slackPosts).toHaveLength(postCount);
      expect(stillCancelled).toMatchObject({ status: "cancelled", attemptCount: 1 });
    } finally {
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, childWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, childWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(inArray(
        vendorWatchWorkspacesTable.id,
        [childWorkspaceId, ownerWorkspaceId],
      ));
    }
  });

  it("does not create a scheduled Slack digest after the billing owner's trial expires", async () => {
    const runId = randomUUID();
    const ownerWorkspaceId = `expired-digest-owner-${runId}`;
    const childWorkspaceId = `expired-digest-child-${runId}`;
    const now = new Date();
    const scheduledDigestTime = new Date(`${slackWeekKey(now)}T09:00:00Z`);
    const postCount = slackPosts.length;

    await db.insert(vendorWatchWorkspacesTable).values([
      { id: ownerWorkspaceId, name: "Expired digest billing owner", createdBy: "test" },
      {
        id: childWorkspaceId,
        name: "Expired digest child",
        createdBy: "test",
        billingOwnerWorkspaceId: ownerWorkspaceId,
      },
    ]);

    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: ownerWorkspaceId,
        plan: "pro",
        status: "trialing",
        paddleSubscriptionId: `sub-expired-digest-${runId}`,
        currentPeriodEndsAt: new Date(now.getTime() - 1_000),
      });
      await db.insert(slackIntegrationsTable).values({
        workspaceId: childWorkspaceId,
        teamId: "T-EXPIRED-DIGEST",
        teamName: "Expired digest workspace",
        botUserId: "U-EXPIRED-DIGEST",
        encryptedToken: encryptSlackToken("xoxb-expired-digest-test", childWorkspaceId),
        status: "connected",
        appOrigin: origin,
        channelId: "C-EXPIRED-DIGEST",
        channelName: "expired-digests",
        connectedBy: "test",
        weeklyDigestEnabled: true,
      });

      await runSlackNotificationCycle(childWorkspaceId, scheduledDigestTime);

      const digests = await db.select().from(slackDeliveriesTable).where(and(
        eq(slackDeliveriesTable.workspaceId, childWorkspaceId),
        eq(slackDeliveriesTable.type, "weekly_digest"),
      ));
      expect(slackPosts).toHaveLength(postCount);
      expect(digests).toHaveLength(0);
    } finally {
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, childWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, childWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(inArray(
        vendorWatchWorkspacesTable.id,
        [childWorkspaceId, ownerWorkspaceId],
      ));
    }
  });

  it("resumes scheduled Slack digests after the billing owner renews paid access", async () => {
    const runId = randomUUID();
    const ownerWorkspaceId = `renewed-digest-owner-${runId}`;
    const childWorkspaceId = `renewed-digest-child-${runId}`;
    const now = new Date();
    const scheduledDigestTime = new Date(`${slackWeekKey(now)}T09:00:00Z`);
    const postCount = slackPosts.length;
    const eventKey = `digest:weekly:${slackWeekKey(scheduledDigestTime)}`;

    await db.insert(vendorWatchWorkspacesTable).values([
      { id: ownerWorkspaceId, name: "Renewed digest billing owner", createdBy: "test" },
      {
        id: childWorkspaceId,
        name: "Renewed digest child",
        createdBy: "test",
        billingOwnerWorkspaceId: ownerWorkspaceId,
      },
    ]);

    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: ownerWorkspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-renewed-digest-${runId}`,
        currentPeriodEndsAt: new Date(now.getTime() - 1_000),
      });
      await db.insert(slackIntegrationsTable).values({
        workspaceId: childWorkspaceId,
        teamId: "T-RENEWED-DIGEST",
        teamName: "Renewed Slack workspace",
        botUserId: "U-RENEWED-DIGEST",
        encryptedToken: encryptSlackToken("xoxb-renewed-digest-test", childWorkspaceId),
        status: "connected",
        appOrigin: origin,
        channelId: "C-RENEWED-DIGEST",
        channelName: "renewed-digests",
        connectedBy: "test",
        weeklyDigestEnabled: true,
      });

      await runSlackNotificationCycle(childWorkspaceId, scheduledDigestTime);

      expect(await db.select().from(slackDeliveriesTable).where(and(
        eq(slackDeliveriesTable.workspaceId, childWorkspaceId),
        eq(slackDeliveriesTable.type, "weekly_digest"),
      ))).toHaveLength(0);
      expect(slackPosts).toHaveLength(postCount);

      await db.update(vendorWatchSubscriptionsTable).set({
        status: "active",
        currentPeriodStartsAt: now,
        currentPeriodEndsAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000),
        updatedAt: now,
      }).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));

      await runSlackNotificationCycle(childWorkspaceId, scheduledDigestTime);

      const digests = await db.select().from(slackDeliveriesTable).where(and(
        eq(slackDeliveriesTable.workspaceId, childWorkspaceId),
        eq(slackDeliveriesTable.type, "weekly_digest"),
        eq(slackDeliveriesTable.eventKey, eventKey),
      ));
      expect(digests).toHaveLength(1);
      expect(digests[0]).toMatchObject({
        status: "accepted",
        attemptCount: 1,
        channelId: "C-RENEWED-DIGEST",
        providerMessageId: expect.any(String),
      });
      expect(slackPosts).toHaveLength(postCount + 1);
      expect(slackPosts[postCount]).toMatchObject({ channel: "C-RENEWED-DIGEST" });
      expect(String(slackPosts[postCount].text)).toContain("weekly digest");
    } finally {
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, childWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, childWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(inArray(
        vendorWatchWorkspacesTable.id,
        [childWorkspaceId, ownerWorkspaceId],
      ));
    }
  });

  it("sends one scheduled Slack digest for a child workspace during its billing owner's trial", async () => {
    const runId = randomUUID();
    const ownerWorkspaceId = `trial-digest-owner-${runId}`;
    const childWorkspaceId = `trial-digest-child-${runId}`;
    const now = new Date();
    const scheduledDigestTime = new Date(`${slackWeekKey(now)}T09:00:00Z`);
    const eventKey = `digest:weekly:${slackWeekKey(scheduledDigestTime)}`;
    const postCount = slackPosts.length;

    await db.insert(vendorWatchWorkspacesTable).values([
      { id: ownerWorkspaceId, name: "Trial digest billing owner", createdBy: "test" },
      {
        id: childWorkspaceId,
        name: "Trial digest child",
        createdBy: "test",
        billingOwnerWorkspaceId: ownerWorkspaceId,
      },
    ]);

    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: ownerWorkspaceId,
        plan: "pro",
        status: "trialing",
        paddleSubscriptionId: `sub-trial-digest-${runId}`,
        currentPeriodStartsAt: new Date(now.getTime() - 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000),
      });
      await db.insert(slackIntegrationsTable).values({
        workspaceId: childWorkspaceId,
        teamId: "T-TRIAL-DIGEST",
        teamName: "Trial Slack workspace",
        botUserId: "U-TRIAL-DIGEST",
        encryptedToken: encryptSlackToken("xoxb-trial-digest-test", childWorkspaceId),
        status: "connected",
        appOrigin: origin,
        channelId: "C-TRIAL-DIGEST",
        channelName: "trial-digests",
        connectedBy: "test",
        weeklyDigestEnabled: true,
      });

      await runSlackNotificationCycle(childWorkspaceId, scheduledDigestTime);

      const digests = await db.select().from(slackDeliveriesTable).where(and(
        eq(slackDeliveriesTable.workspaceId, childWorkspaceId),
        eq(slackDeliveriesTable.type, "weekly_digest"),
        eq(slackDeliveriesTable.eventKey, eventKey),
      ));
      expect(digests).toHaveLength(1);
      expect(digests[0]).toMatchObject({
        status: "accepted",
        attemptCount: 1,
        channelId: "C-TRIAL-DIGEST",
        providerMessageId: expect.any(String),
      });
      expect(slackPosts).toHaveLength(postCount + 1);
      expect(slackPosts[postCount]).toMatchObject({ channel: "C-TRIAL-DIGEST" });
      expect(String(slackPosts[postCount].text)).toContain("weekly digest");
    } finally {
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, childWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, childWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(inArray(
        vendorWatchWorkspacesTable.id,
        [childWorkspaceId, ownerWorkspaceId],
      ));
    }
  });

  it("cancels a queued weekly Slack digest when the billing owner's trial expires before retry", async () => {
    const runId = randomUUID();
    const ownerWorkspaceId = `expired-retry-digest-owner-${runId}`;
    const childWorkspaceId = `expired-retry-digest-child-${runId}`;
    const now = new Date();
    const scheduledDigestTime = new Date(`${slackWeekKey(now)}T09:00:00Z`);
    const eventKey = `digest:weekly:${slackWeekKey(scheduledDigestTime)}`;
    const postCount = slackPosts.length;

    await db.insert(vendorWatchWorkspacesTable).values([
      { id: ownerWorkspaceId, name: "Expiring digest billing owner", createdBy: "test" },
      {
        id: childWorkspaceId,
        name: "Expiring digest child",
        createdBy: "test",
        billingOwnerWorkspaceId: ownerWorkspaceId,
      },
    ]);

    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: ownerWorkspaceId,
        plan: "pro",
        status: "trialing",
        paddleSubscriptionId: `sub-expired-retry-digest-${runId}`,
        currentPeriodStartsAt: new Date(now.getTime() - 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: new Date(now.getTime() + 60 * 60 * 1_000),
      });
      await db.insert(slackIntegrationsTable).values({
        workspaceId: childWorkspaceId,
        teamId: "T-EXPIRING-RETRY-DIGEST",
        teamName: "Expiring trial Slack workspace",
        botUserId: "U-EXPIRING-RETRY-DIGEST",
        encryptedToken: encryptSlackToken("xoxb-expiring-retry-digest-test", childWorkspaceId),
        status: "connected",
        appOrigin: origin,
        channelId: "C-EXPIRING-RETRY-DIGEST",
        channelName: "expiring-digests",
        connectedBy: "test",
        weeklyDigestEnabled: true,
      });

      slackFailure = "rejected";
      await runSlackNotificationCycle(childWorkspaceId, scheduledDigestTime);

      const [queuedDigest] = await db.select().from(slackDeliveriesTable).where(and(
        eq(slackDeliveriesTable.workspaceId, childWorkspaceId),
        eq(slackDeliveriesTable.type, "weekly_digest"),
        eq(slackDeliveriesTable.eventKey, eventKey),
      ));
      expect(queuedDigest).toMatchObject({
        status: "failed",
        attemptCount: 1,
        channelId: "C-EXPIRING-RETRY-DIGEST",
        failureReason: "Invite the Vendors Eye bot to this channel, then try again.",
      });
      expect(slackPosts).toHaveLength(postCount + 1);

      slackFailure = "none";
      const retryAt = new Date(Date.now() + 1_000);
      await db.update(vendorWatchSubscriptionsTable).set({
        currentPeriodEndsAt: new Date(Date.now() - 1_000),
        updatedAt: new Date(),
      }).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.update(slackDeliveriesTable).set({
        nextAttemptAt: new Date(retryAt.getTime() - 1),
      }).where(eq(slackDeliveriesTable.id, queuedDigest.id));

      await runSlackNotificationCycle(childWorkspaceId, retryAt);

      const [cancelledDigest] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, queuedDigest.id));
      expect(cancelledDigest).toMatchObject({
        status: "cancelled",
        attemptCount: 2,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
      });
      expect(cancelledDigest.providerMessageId).toBeNull();
      expect(slackPosts).toHaveLength(postCount + 1);
    } finally {
      slackFailure = "none";
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, childWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, childWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(inArray(
        vendorWatchWorkspacesTable.id,
        [childWorkspaceId, ownerWorkspaceId],
      ));
    }
  });

  it("cancels a queued Slack change alert when the billing owner's trial expires before retry", async () => {
    const runId = randomUUID();
    const ownerWorkspaceId = `expired-retry-alert-owner-${runId}`;
    const childWorkspaceId = `expired-retry-alert-child-${runId}`;
    const now = new Date();
    const postCount = slackPosts.length;

    await db.insert(vendorWatchWorkspacesTable).values([
      { id: ownerWorkspaceId, name: "Expiring alert billing owner", createdBy: "test" },
      {
        id: childWorkspaceId,
        name: "Expiring alert child",
        createdBy: "test",
        billingOwnerWorkspaceId: ownerWorkspaceId,
      },
    ]);

    let alertVendorId: number | null = null;
    let alertChangeId: number | null = null;
    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: ownerWorkspaceId,
        plan: "pro",
        status: "trialing",
        paddleSubscriptionId: `sub-expired-retry-alert-${runId}`,
        currentPeriodStartsAt: new Date(now.getTime() - 24 * 60 * 60 * 1_000),
        currentPeriodEndsAt: new Date(now.getTime() + 60 * 60 * 1_000),
      });
      const [vendor] = await db.insert(vendorsTable).values({
        workspaceId: childWorkspaceId,
        name: "Expiring trial alert provider",
        slug: `expiring-trial-alert-${runId}`,
        category: "AI platforms",
        description: "Provider",
        accent: "#397c70",
      }).returning();
      alertVendorId = vendor.id;
      const [change] = await db.insert(changesTable).values({
        vendorId: vendor.id,
        title: "Expiring trial alert change",
        summary: "A verified policy change.",
        category: "policy",
        severity: "high",
        score: 89,
        sourceType: "web",
        beforeText: "Old policy",
        afterText: "New policy",
        evidenceUrl: "https://example.org/expiring-trial-alert",
        analysisStatus: "complete",
      }).returning();
      alertChangeId = change.id;
      await db.insert(slackIntegrationsTable).values({
        workspaceId: childWorkspaceId,
        teamId: "T-EXPIRING-RETRY-ALERT",
        teamName: "Expiring trial alert workspace",
        botUserId: "U-EXPIRING-RETRY-ALERT",
        encryptedToken: encryptSlackToken("xoxb-expiring-retry-alert-test", childWorkspaceId),
        status: "connected",
        appOrigin: origin,
        channelId: "C-EXPIRING-RETRY-ALERT",
        channelName: "expiring-alerts",
        connectedBy: "test",
        weeklyDigestEnabled: false,
      });

      slackFailure = "rejected";
      const queuedAlert = await sendSlackChangeAlert(change.id);

      expect(queuedAlert).toMatchObject({
        type: "change_alert",
        status: "failed",
        attemptCount: 1,
        channelId: "C-EXPIRING-RETRY-ALERT",
      });
      expect(slackPosts).toHaveLength(postCount + 1);

      slackFailure = "none";
      const retryAt = new Date(Date.now() + 1_000);
      await db.update(vendorWatchSubscriptionsTable).set({
        currentPeriodEndsAt: new Date(retryAt.getTime() - 1_000),
        updatedAt: new Date(),
      }).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.update(slackDeliveriesTable).set({
        nextAttemptAt: new Date(retryAt.getTime() - 1),
      }).where(eq(slackDeliveriesTable.id, queuedAlert!.id));

      await runSlackNotificationCycle(childWorkspaceId, retryAt);

      const [cancelledAlert] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, queuedAlert!.id));
      expect(cancelledAlert).toMatchObject({
        status: "cancelled",
        attemptCount: 2,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
      });
      expect(cancelledAlert.providerMessageId).toBeNull();
      expect(slackPosts).toHaveLength(postCount + 1);

      const renewedAt = new Date(retryAt.getTime() + 1_000);
      await db.update(vendorWatchSubscriptionsTable).set({
        status: "trialing",
        currentPeriodStartsAt: retryAt,
        currentPeriodEndsAt: new Date(renewedAt.getTime() + 7 * 24 * 60 * 60 * 1_000),
        updatedAt: renewedAt,
      }).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));

      await runSlackNotificationCycle(childWorkspaceId, renewedAt);

      const [stillCancelledAlert] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, queuedAlert!.id));
      expect(stillCancelledAlert).toMatchObject({
        status: "cancelled",
        attemptCount: 2,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
      });
      expect(stillCancelledAlert.providerMessageId).toBeNull();
      expect(slackPosts).toHaveLength(postCount + 1);
    } finally {
      slackFailure = "none";
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, childWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, childWorkspaceId));
      if (alertChangeId !== null) {
        await db.delete(changesTable).where(eq(changesTable.id, alertChangeId));
      }
      if (alertVendorId !== null) {
        await db.delete(vendorsTable).where(eq(vendorsTable.id, alertVendorId));
      }
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(inArray(
        vendorWatchWorkspacesTable.id,
        [childWorkspaceId, ownerWorkspaceId],
      ));
    }
  });

  it("pages older delivery history with saved destinations and admin-only access", async () => {
    const eventPrefix = `history-${randomUUID()}`;
    const createdAtBase = Date.UTC(2040, 0, 1);
    const inserted = await db.insert(slackDeliveriesTable).values(
      Array.from({ length: 35 }, (_, index) => {
        const createdAt = new Date(createdAtBase + index * 1_000);
        return {
          workspaceId,
          eventKey: `${eventPrefix}-${index}`,
          channelId: `C${index}`,
          channelName: `channel-${index}`,
          type: "test" as const,
          status: "accepted" as const,
          payload: { text: "history fixture", blocks: [] },
          clientMessageId: `${eventPrefix}-${index}`,
          attemptCount: 1,
          nextAttemptAt: createdAt,
          createdAt,
          updatedAt: createdAt,
        };
      }),
    ).returning({ id: slackDeliveriesTable.id });

    try {
      const statusResponse = await api("/integrations/slack", adminToken);
      expect(statusResponse.status).toBe(200);
      const status = await statusResponse.json() as {
        deliveries: { channelId: string }[];
        deliveriesNextCursor: string | null;
      };
      expect(status.deliveries).toHaveLength(10);
      expect(status.deliveries[0]?.channelId).toBe("C34");
      expect(status.deliveriesNextCursor).toEqual(expect.any(String));

      const cursor = encodeURIComponent(status.deliveriesNextCursor!);
      expect((await api(`/integrations/slack/deliveries?cursor=${cursor}`, memberToken)).status).toBe(403);

      const firstOlderPageResponse = await api(`/integrations/slack/deliveries?cursor=${cursor}`, adminToken);
      expect(firstOlderPageResponse.status).toBe(200);
      const firstOlderPage = await firstOlderPageResponse.json() as {
        deliveries: { channelId: string; channelName: string | null; status: string }[];
        nextCursor: string | null;
      };
      expect(firstOlderPage.deliveries).toHaveLength(20);
      expect(firstOlderPage.deliveries[0]).toMatchObject({
        channelId: "C24", channelName: "channel-24", status: "accepted",
      });
      expect(firstOlderPage.deliveries.at(-1)?.channelId).toBe("C5");
      expect(firstOlderPage.nextCursor).toEqual(expect.any(String));

      const secondOlderPageResponse = await api(
        `/integrations/slack/deliveries?cursor=${encodeURIComponent(firstOlderPage.nextCursor!)}`,
        adminToken,
      );
      expect(secondOlderPageResponse.status).toBe(200);
      const secondOlderPage = await secondOlderPageResponse.json() as {
        deliveries: { channelId: string; channelName: string | null }[];
        nextCursor: string | null;
      };
      expect(secondOlderPage.deliveries).toHaveLength(5);
      expect(secondOlderPage.deliveries[0]).toMatchObject({ channelId: "C4", channelName: "channel-4" });
      expect(secondOlderPage.deliveries.at(-1)?.channelId).toBe("C0");
      expect(secondOlderPage.nextCursor).toBeNull();
      expect((await api("/integrations/slack/deliveries?cursor=invalid", adminToken)).status).toBe(400);
    } finally {
      await db.delete(slackDeliveriesTable).where(inArray(
        slackDeliveriesTable.id,
        inserted.map(({ id }) => id),
      ));
    }
  });

  it("rejects another workspace's delivery cursor without exposing its records", async () => {
    const otherWorkspaceId = `slack-history-other-${randomUUID()}`;
    const otherAdminToken = createVendorWatchSessionToken({
      id: adminId, workspaceId: otherWorkspaceId, role: "admin",
    });
    const sourcePrefix = `source-private-${randomUUID()}`;
    const otherPrefix = `other-private-${randomUUID()}`;
    let sourceIds: number[] = [];
    let otherIds: number[] = [];

    await db.insert(vendorWatchWorkspacesTable).values({
      id: otherWorkspaceId, name: "Other Slack history workspace", createdBy: adminId,
    });
    await db.insert(vendorWatchMembersTable).values({
      workspaceId: otherWorkspaceId, userId: adminId, role: "admin", status: "active",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId: otherWorkspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-slack-history-${otherWorkspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
    });

    try {
      const insertHistory = async (targetWorkspaceId: string, prefix: string) => db.insert(slackDeliveriesTable).values(
        Array.from({ length: 11 }, (_, index) => {
          const createdAt = new Date(Date.UTC(2041, 0, 1) + index * 1_000);
          return {
            workspaceId: targetWorkspaceId,
            eventKey: `${prefix}-${index}`,
            channelId: `${prefix}-${index}`,
            channelName: `${prefix}-${index}`,
            type: "test" as const,
            status: "accepted" as const,
            payload: { text: "private history fixture", blocks: [] },
            clientMessageId: `${prefix}-${index}`,
            attemptCount: 1,
            nextAttemptAt: createdAt,
            createdAt,
            updatedAt: createdAt,
          };
        }),
      ).returning({ id: slackDeliveriesTable.id });

      sourceIds = (await insertHistory(workspaceId, sourcePrefix)).map(({ id }) => id);
      otherIds = (await insertHistory(otherWorkspaceId, otherPrefix)).map(({ id }) => id);

      const sourceStatusResponse = await api("/integrations/slack", adminToken);
      expect(sourceStatusResponse.status).toBe(200);
      const sourceStatus = await sourceStatusResponse.json() as { deliveriesNextCursor: string | null };
      expect(sourceStatus.deliveriesNextCursor).toEqual(expect.any(String));

      const rejectedResponse = await api(
        `/integrations/slack/deliveries?cursor=${encodeURIComponent(sourceStatus.deliveriesNextCursor!)}`,
        otherAdminToken,
      );
      expect(rejectedResponse.status).toBe(400);
      expect(rejectedResponse.headers.get("cache-control")).toBe("no-store");
      const rejectedBody = await rejectedResponse.text();
      expect(rejectedBody).toBe(JSON.stringify({ error: "Invalid Slack delivery-history cursor." }));
      expect(rejectedBody).not.toContain(sourcePrefix);

      const otherStatusResponse = await api("/integrations/slack", otherAdminToken);
      expect(otherStatusResponse.status).toBe(200);
      const otherStatus = await otherStatusResponse.json() as { deliveriesNextCursor: string | null };
      expect(otherStatus.deliveriesNextCursor).toEqual(expect.any(String));

      const successResponse = await api(
        `/integrations/slack/deliveries?cursor=${encodeURIComponent(otherStatus.deliveriesNextCursor!)}`,
        otherAdminToken,
      );
      expect(successResponse.status).toBe(200);
      expect(successResponse.headers.get("cache-control")).toBe("no-store");
      const successBody = await successResponse.text();
      expect(successBody).toContain(`${otherPrefix}-0`);
      expect(successBody).not.toContain(sourcePrefix);
      expect(JSON.parse(successBody)).toMatchObject({
        deliveries: [expect.objectContaining({ channelId: `${otherPrefix}-0` })],
        nextCursor: null,
      });
    } finally {
      await db.delete(slackDeliveriesTable).where(inArray(
        slackDeliveriesTable.id, [...sourceIds, ...otherIds],
      ));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(
        vendorWatchSubscriptionsTable.workspaceId, otherWorkspaceId,
      ));
      await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, otherWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, otherWorkspaceId));
    }
  });

  it("restricts OAuth and settings to workspace admins and consumes state exactly once", async () => {
    expect((await api("/integrations/slack/oauth/start", memberToken, "POST")).status).toBe(403);
    const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
    expect(started.status).toBe(200);
    const { authorizationUrl } = await started.json() as { authorizationUrl: string };
    const url = new URL(authorizationUrl);
    expect(url.searchParams.get("scope")).toContain("chat:write");
    expect(url.searchParams.get("redirect_uri")).toBe(`${origin}/api/integrations/slack/oauth/callback`);
    const state = url.searchParams.get("state")!;
    expect((await api(`/integrations/slack/oauth/callback?state=${state}&code=123`, memberToken)).status).toBe(403);
    const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=123`, adminToken);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(`${origin}/app/settings/integrations?slack=connected`);
    expect((await api(`/integrations/slack/oauth/callback?state=${state}&code=123`, adminToken)).status).toBe(400);
    const status = await (await api("/integrations/slack", memberToken)).json() as Record<string, unknown>;
    expect(status).toMatchObject({ status: "connected", teamName: "Workspace", canManage: false, channelId: null });
    expect(JSON.stringify(status)).not.toContain("xoxb-test-token");
    const updates = await api("/integrations/slack/updates", memberToken);
    expect(updates.status).toBe(200);
    expect(await updates.json()).toMatchObject({ updatedAt: expect.any(String) });
    expect((await api("/integrations/slack", memberToken, "DELETE")).status).toBe(403);
  });

  it("validates channel access and sends test, deduplicated alerts, and weekly digests", async () => {
    slackChannelPagination = true;
    slackChannelCursors = [];
    try {
      const response = await api("/integrations/slack/channels", adminToken);
      expect(response.status).toBe(200);
      const channels = await response.json() as { channels: { id: string }[] };
      expect(channels.channels.map(channel => channel.id)).toEqual(["G123", "C123", "C456"]);
      expect(channels.channels.map(channel => channel.id)).not.toContain("G996");
      expect(new Set(channels.channels.map(channel => channel.id)).size).toBe(channels.channels.length);
      expect(slackChannelCursors).toEqual(["", "cursor-page-2"]);
    } finally {
      slackChannelPagination = false;
    }
    const settings = {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    };
    expect((await api("/integrations/slack/settings", adminToken, "PATCH", { ...settings, channelId: "G999" })).status).toBe(400);
    expect((await api("/integrations/slack/settings", memberToken, "PATCH", settings)).status).toBe(403);
    const beforeUpdate = await (await api("/integrations/slack/updates", memberToken)).json() as { updatedAt: string | null };
    await new Promise(resolve => setTimeout(resolve, 3));
    const saved = await api("/integrations/slack/settings", adminToken, "PATCH", settings);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ channelId: "C123", channelName: "vendor-alerts" });
    const afterUpdate = await (await api("/integrations/slack/updates", memberToken)).json() as { updatedAt: string | null };
    expect(afterUpdate.updatedAt).not.toBeNull();
    expect(afterUpdate.updatedAt).not.toBe(beforeUpdate.updatedAt);
    const test = await api("/integrations/slack/test", adminToken, "POST");
    const testDelivery = await test.json() as { id: number; type: string; status: string; channelId: string; channelName: string | null };
    expect(testDelivery).toMatchObject({
      type: "test", status: "accepted", channelId: "C123", channelName: "vendor-alerts",
    });
    slackChannelName = "vendor-alerts-renamed";
    const renamed = await api("/integrations/slack/settings", adminToken, "PATCH", settings);
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ channelId: "C123", channelName: "vendor-alerts-renamed" });
    const history = await (await api("/integrations/slack", adminToken)).json() as {
      deliveries: { id: number; channelId: string; channelName: string | null }[];
    };
    expect(history.deliveries).toContainEqual(expect.objectContaining({
      id: testDelivery.id, channelId: "C123", channelName: "vendor-alerts",
    }));
    slackChannelName = "vendor-alerts";
    expect((await api("/integrations/slack/settings", adminToken, "PATCH", settings)).status).toBe(200);
    const before = slackPosts.length;
    const alerts = await Promise.all([sendSlackChangeAlert(changeId), sendSlackChangeAlert(changeId)]);
    expect(alerts.some(alert => alert?.status === "accepted")).toBe(true);
    expect(slackPosts).toHaveLength(before + 1);
    expect(JSON.stringify(slackPosts.at(-1))).toContain(`${origin}/app/changes/${changeId}`);
    const key = `digest:weekly:${slackWeekKey(new Date("2026-10-08T10:00:00Z"))}`;
    const digestPostCount = slackPosts.filter(post => String(post.text).includes("weekly digest")).length;
    await Promise.all([sendSlackDigest(workspaceId, key), sendSlackDigest(workspaceId, key)]);
    expect(slackPosts.filter(post => String(post.text).includes("weekly digest"))).toHaveLength(digestPostCount + 1);
  });

  it("keeps stale pending and failed analysis out of Slack weekly digest text and severity counts", async () => {
    const [pendingChange, failedChange, completedChange] = await db.insert(changesTable).values([
      {
        vendorId,
        title: "Pending analysis digest fixture",
        summary: "STALE_PENDING_AI_SUMMARY",
        category: "stale-pending-category",
        severity: "critical",
        score: 100,
        whyItMatters: "STALE_PENDING_AI_IMPACT",
        recommendation: "STALE_PENDING_AI_RECOMMENDATION",
        sourceType: "web",
        beforeText: "Previous policy",
        afterText: "Updated policy",
        evidenceUrl: "https://example.org/pending-analysis",
        analysisStatus: "pending",
      },
      {
        vendorId,
        title: "Failed analysis digest fixture",
        summary: "STALE_FAILED_AI_SUMMARY",
        category: "stale-failed-category",
        severity: "low",
        score: 1,
        whyItMatters: "STALE_FAILED_AI_IMPACT",
        recommendation: "STALE_FAILED_AI_RECOMMENDATION",
        sourceType: "web",
        beforeText: "Previous terms",
        afterText: "Updated terms",
        evidenceUrl: "https://example.org/failed-analysis",
        analysisStatus: "failed",
      },
      {
        vendorId,
        title: "Completed analysis digest fixture",
        summary: "Verified completed summary",
        category: "compliance",
        severity: "medium",
        score: 72,
        whyItMatters: "The completed assessment found a relevant change.",
        recommendation: "Review the completed assessment.",
        sourceType: "web",
        beforeText: "Previous controls",
        afterText: "Updated controls",
        evidenceUrl: "https://example.org/completed-analysis",
        analysisStatus: "complete",
      },
    ]).returning();
    const postCount = slackPosts.length;

    try {
      const delivery = await sendSlackDigest(workspaceId, `digest:weekly:analysis-safety-${randomUUID()}`);
      expect(delivery?.status).toBe("accepted");

      const postedDigest = JSON.stringify(slackPosts[postCount]);
      expect(postedDigest).toContain("critical: 0 · high: 1 · medium: 1 · low: 0");
      expect(postedDigest).toContain("Pending analysis digest fixture");
      expect(postedDigest).toContain("Failed analysis digest fixture");
      expect(postedDigest).toContain("Completed analysis digest fixture");
      expect(postedDigest).toContain("· medium*");
      expect(postedDigest).not.toContain("STALE_PENDING_AI");
      expect(postedDigest).not.toContain("STALE_FAILED_AI");
    } finally {
      await db.delete(changesTable).where(inArray(changesTable.id, [
        pendingChange!.id, failedChange!.id, completedChange!.id,
      ]));
    }
  });

  it("counts the full unresolved backlog while limiting the Slack digest preview to five changes", async () => {
    const severities = ["critical", "critical", "high", "high", "medium", "medium", "low", "critical"] as const;
    const fixtureTitles = severities.map((_, index) => `Full backlog digest fixture ${index + 1}`);
    const insertedChanges = await db.insert(changesTable).values(severities.map((severity, index) => ({
      vendorId,
      title: fixtureTitles[index]!,
      summary: "Completed unresolved change for digest coverage.",
      category: "policy",
      severity,
      score: 80,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: `https://example.org/full-backlog-${index + 1}`,
      analysisStatus: "complete" as const,
      detectedAt: new Date(Date.now() - (severities.length - index) * 60_000),
      effectiveDate: index < 3
        ? new Date(Date.now() + (index + 1) * 24 * 60 * 60 * 1_000).toISOString().slice(0, 10)
        : null,
    }))).returning();
    const postCount = slackPosts.length;

    try {
      const delivery = await sendSlackDigest(workspaceId, `digest:weekly:full-backlog-${randomUUID()}`);
      expect(delivery?.status).toBe("accepted");

      const postedDigest = slackPosts[postCount] as {
        blocks: { type: string; text?: { text?: string } }[];
      };
      const blocks = postedDigest.blocks;
      const summary = blocks.find(block => block.text?.text?.includes("changes awaiting review"))?.text?.text;
      const listedChanges = blocks
        .map(block => block.text?.text ?? "")
        .filter(blockText => blockText.includes(`${origin}/app/changes/`));

      expect(summary).toContain("9 changes awaiting review");
      expect(summary).toContain("3 upcoming");
      expect(summary).toContain("critical: 3 · high: 3 · medium: 2 · low: 1");
      expect(listedChanges).toHaveLength(5);
      expect(listedChanges.join("\n")).toContain("Full backlog digest fixture 8");
      expect(listedChanges.join("\n")).not.toContain("Full backlog digest fixture 1");
      expect(listedChanges.join("\n")).not.toContain("Full backlog digest fixture 2");
      expect(listedChanges.join("\n")).not.toContain("Full backlog digest fixture 3");
    } finally {
      await db.delete(changesTable).where(inArray(changesTable.id, insertedChanges.map(change => change.id)));
    }
  });

  it("counts dates from the fixed current UTC day across midnight", async () => {
    const now = new Date("2026-10-25T00:15:00.000Z");
    const effectiveDates = [
      { title: "Yesterday UTC digest fixture", date: "2026-10-24" },
      { title: "Today UTC digest fixture", date: "2026-10-25" },
      { title: "Tomorrow UTC digest fixture", date: "2026-10-26" },
    ];
    const insertedChanges = await db.insert(changesTable).values(effectiveDates.map(({ title, date }) => ({
      vendorId,
      title,
      summary: "UTC boundary digest fixture.",
      category: "policy",
      severity: "low",
      score: 30,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: `https://example.org/${title.toLowerCase().replaceAll(" ", "-")}`,
      analysisStatus: "complete" as const,
      effectiveDate: date,
    }))).returning();

    try {
      const digest = await getDigestSummary(workspaceId, db, now);
      const fixtureIds = new Set(insertedChanges.map(({ id }) => id));
      const upcomingFixtureIds = digest.upcomingChanges
        .filter(({ id }) => fixtureIds.has(id))
        .map(({ id }) => id);

      expect(digest.generatedAt).toEqual(now);
      expect(digest.upcomingCount).toBe(2);
      expect(upcomingFixtureIds).toEqual(expect.arrayContaining([
        insertedChanges[1]!.id,
        insertedChanges[2]!.id,
      ]));
      expect(upcomingFixtureIds).not.toContain(insertedChanges[0]!.id);
    } finally {
      await db.delete(changesTable).where(inArray(changesTable.id, insertedChanges.map(({ id }) => id)));
    }
  });

  it("continues channel browsing after an empty page that has a next cursor", async () => {
    slackChannelPagination = true;
    slackChannelEmptyIntermediatePage = true;
    slackChannelCursors = [];

    try {
      const response = await api("/integrations/slack/channels", adminToken);
      expect(response.status).toBe(200);
      const channels = await response.json() as { channels: { id: string }[] };
      expect(channels.channels.map(channel => channel.id)).toEqual(["G123", "C123", "C456"]);
      expect(slackChannelCursors).toEqual(["", "cursor-page-2", "cursor-page-3"]);
    } finally {
      slackChannelPagination = false;
      slackChannelEmptyIntermediatePage = false;
    }
  });

  it("explains channel-list rate limits with Slack's retry timing without changing message-delivery guidance", async () => {
    slackChannelRateLimited = true;

    try {
      const response = await api("/integrations/slack/channels", adminToken);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "Slack is temporarily rate-limiting channel browsing. Wait at least 120 seconds, then retry loading the channel list.",
      });
      expect(response.headers.get("retry-after")).toBe("120");
      expect(slackErrorMessage("ratelimited")).toBe("Slack is temporarily rate-limiting messages. Delivery will be retried.");
    } finally {
      slackChannelRateLimited = false;
    }
  });

  it("rejects an incomplete channel list when Slack repeats a pagination cursor", async () => {
    slackChannelPagination = true;
    slackChannelRepeatsCursor = true;
    slackChannelCursors = [];

    try {
      const response = await api("/integrations/slack/channels", adminToken);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "Slack returned an incomplete channel list. Try again.",
      });
      expect(slackChannelCursors).toEqual(["", "cursor-page-2"]);
    } finally {
      slackChannelPagination = false;
      slackChannelRepeatsCursor = false;
    }
  });

  it("stops channel browsing when Slack cycles through multiple pagination cursors", async () => {
    slackChannelPagination = true;
    slackChannelCyclesCursors = true;
    slackChannelCursors = [];

    try {
      const response = await api("/integrations/slack/channels", adminToken);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "Slack returned an incomplete channel list. Try again.",
      });
      expect(slackChannelCursors).toEqual(["", "cursor-page-2", "cursor-page-3"]);
    } finally {
      slackChannelPagination = false;
      slackChannelCyclesCursors = false;
    }
  });

  it("bounds channel browsing when Slack returns a new cursor on every page", async () => {
    slackChannelPagination = true;
    slackChannelAlwaysNewCursor = true;
    slackChannelCursors = [];

    try {
      const response = await api("/integrations/slack/channels", adminToken);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "Slack returned an incomplete channel list. Try again.",
      });
      expect(slackChannelCursors).toEqual([
        "",
        ...Array.from({ length: 99 }, (_, index) => `cursor-page-${index + 2}`),
      ]);
    } finally {
      slackChannelPagination = false;
      slackChannelAlwaysNewCursor = false;
    }
  });

  it("returns an incomplete channel list and makes no further request after the time budget expires", async () => {
    slackChannelPagination = true;
    slackChannelCursors = [];
    const gate = { started: deferred(), release: deferred() };
    slackChannelGate = gate;
    let testNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => testNow);

    try {
      const pendingResponse = api("/integrations/slack/channels", adminToken);
      await gate.started.promise;
      testNow += 30_001;
      gate.release.resolve();

      const response = await pendingResponse;
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "Slack returned an incomplete channel list. Try again.",
      });
      expect(slackChannelCursors).toEqual([""]);
    } finally {
      gate.release.resolve();
      slackChannelGate = null;
      nowSpy.mockRestore();
      slackChannelPagination = false;
    }
  });

  it("returns a clear error when Slack omits the channel list", async () => {
    slackChannelResponseWithoutChannels = true;

    try {
      const response = await api("/integrations/slack/channels", adminToken);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "Slack returned an incomplete channel list. Try again.",
      });
    } finally {
      slackChannelResponseWithoutChannels = false;
    }
  });

  it.each([
    ["invalid_auth", "Slack authorization expired. Reconnect Slack."],
    ["token_revoked", "Slack authorization was revoked. Reconnect Slack."],
    ["account_inactive", "The Slack installation is inactive. Reconnect Slack."],
    ["missing_scope", "Slack permissions have changed. Reconnect Slack."],
  ] as const)("requires Slack reauthorization when channel browsing is rejected with %s", async (failure, reconnectMessage) => {
    await db.update(slackIntegrationsTable).set({ status: "connected" })
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    slackChannelFailure = failure;

    try {
      const response = await api("/integrations/slack/channels", adminToken);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({
        error: reconnectMessage,
      });

      const [integration] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      expect(integration).toMatchObject({ status: "reauth_required" });

      const statusResponse = await api("/integrations/slack", adminToken);
      expect(statusResponse.status).toBe(200);
      expect(await statusResponse.json()).toMatchObject({
        canManage: true,
        status: "reauth_required",
      });
    } finally {
      slackChannelFailure = "none";
      await db.update(slackIntegrationsTable).set({ status: "connected" })
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    }
  });

  it("preserves saved Slack routing when an admin reauthorizes", async () => {
    const savedSettings = {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    };
    const [previousIntegration] = await db.select().from(slackIntegrationsTable)
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    try {
      await db.update(slackIntegrationsTable).set({ status: "reauth_required" })
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));

      const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
      expect(started.status).toBe(200);
      const { authorizationUrl } = await started.json() as { authorizationUrl: string };
      const state = new URL(authorizationUrl).searchParams.get("state")!;
      const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=channel-recovery`, adminToken);
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe(`${origin}/app/settings/integrations?slack=connected`);

      const status = await api("/integrations/slack", adminToken);
      expect(await status.json()).toMatchObject({
        status: "connected",
        channelId: savedSettings.channelId,
        channelName: "vendor-alerts",
        ...savedSettings,
      });

      const channelResponse = await api("/integrations/slack/channels", adminToken);
      expect(channelResponse.status).toBe(200);
      expect(await channelResponse.json()).toEqual({
        channels: [
          { id: "G123", name: "private-alerts", isPrivate: true },
          { id: "C123", name: "vendor-alerts", isPrivate: false },
        ],
      });
      expect(slackChannelTokens.at(-1)).toBe("Bearer xoxb-reauthorized-token");

      const [integration] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      expect(integration).toMatchObject({ status: "connected" });
      const adminStatus = await api("/integrations/slack", adminToken);
      expect(adminStatus.status).toBe(200);
      expect(await adminStatus.json()).toMatchObject({ canManage: true, status: "connected" });
    } finally {
      if (previousIntegration) {
        await db.update(slackIntegrationsTable).set({ encryptedToken: previousIntegration.encryptedToken })
          .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      }
    }
  });

  it("keeps delivery history names across reconnection to a different Slack workspace", async () => {
    const [previousIntegration] = await db.select().from(slackIntegrationsTable)
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    const previousTeamId = oauthTeamId;
    const previousTeamName = oauthTeamName;
    const previousChannelName = slackChannelName;
    const settings = {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    };

    try {
      oauthTeamId = "T123";
      oauthTeamName = "Workspace";
      slackChannelName = "original-workspace-channel";
      const originalSettings = await api("/integrations/slack/settings", adminToken, "PATCH", settings);
      expect(originalSettings.status).toBe(200);
      const originalResponse = await api("/integrations/slack/test", adminToken, "POST");
      expect(originalResponse.status).toBe(200);
      const originalDelivery = await originalResponse.json() as {
        id: number; channelId: string; channelName: string | null;
      };
      expect(originalDelivery).toMatchObject({
        channelId: "C123", channelName: "original-workspace-channel",
      });
      slackFailure = "rejected";
      const failedResponse = await api("/integrations/slack/test", adminToken, "POST");
      expect(failedResponse.status).toBe(200);
      const failedDelivery = await failedResponse.json() as {
        id: number; status: string; channelId: string; channelName: string | null;
      };
      expect(failedDelivery).toMatchObject({
        status: "failed", channelId: "C123", channelName: "original-workspace-channel",
      });
      expect((await api(`/integrations/slack/deliveries/${failedDelivery.id}/retry`, memberToken, "POST")).status).toBe(403);
      slackFailure = "unknown";
      const unknownResponse = await api("/integrations/slack/test", adminToken, "POST");
      expect(unknownResponse.status).toBe(200);
      const unknownDelivery = await unknownResponse.json() as {
        id: number; status: string; channelId: string; channelName: string | null;
      };
      expect(unknownDelivery).toMatchObject({
        status: "unknown", channelId: "C123", channelName: "original-workspace-channel",
      });
      slackFailure = "none";

      const failedHistoryResponse = await api("/integrations/slack", adminToken);
      const failedHistory = await failedHistoryResponse.json() as {
        deliveries: { id: number; status: string; channelId: string; channelName: string | null }[];
      };
      expect(failedHistory.deliveries).toContainEqual(expect.objectContaining({
        id: failedDelivery.id, status: "failed", channelId: "C123",
        channelName: "original-workspace-channel",
      }));
      expect(failedHistory.deliveries).toContainEqual(expect.objectContaining({
        id: unknownDelivery.id, status: "unknown", channelId: "C123",
        channelName: "original-workspace-channel",
      }));

      slackChannelName = "renamed-original-workspace-channel";
      const renamedSettings = await api("/integrations/slack/settings", adminToken, "PATCH", settings);
      expect(renamedSettings.status).toBe(200);
      expect(await renamedSettings.json()).toMatchObject({ channelName: "renamed-original-workspace-channel" });

      const acceptedRetryResponse = await api(`/integrations/slack/deliveries/${originalDelivery.id}/retry`, adminToken, "POST");
      expect(acceptedRetryResponse.status).toBe(409);
      const unknownPostCount = slackPosts.length;
      const unknownRetryResponse = await api(`/integrations/slack/deliveries/${unknownDelivery.id}/retry`, adminToken, "POST");
      expect(unknownRetryResponse.status).toBe(409);
      expect(slackPosts).toHaveLength(unknownPostCount);

      // Changing the selected channel must not retarget an explicit retry.
      slackChannelPagination = true;
      let changedDestinationResponse: Response;
      try {
        changedDestinationResponse = await api("/integrations/slack/settings", adminToken, "PATCH", {
          ...settings, channelId: "C456",
        });
      } finally {
        slackChannelPagination = false;
      }
      expect(changedDestinationResponse.status).toBe(200);
      expect(await changedDestinationResponse.json()).toMatchObject({ channelId: "C456", channelName: "vendor-operations" });
      const [failedBeforeRetry] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedDelivery.id));
      const retryPostCount = slackPosts.length;
      const retriedResponse = await api(`/integrations/slack/deliveries/${failedDelivery.id}/retry`, adminToken, "POST");
      expect(retriedResponse.status).toBe(200);
      const retriedDelivery = await retriedResponse.json() as {
        id: number; status: string; channelId: string; channelName: string | null; attemptCount: number;
      };
      expect(retriedDelivery).toMatchObject({
        id: failedDelivery.id, status: "accepted", channelId: "C123",
        channelName: "original-workspace-channel", attemptCount: 2,
      });
      expect(slackPosts).toHaveLength(retryPostCount + 1);
      expect(slackPosts.at(-1)).toMatchObject({
        channel: "C123", client_msg_id: failedBeforeRetry.clientMessageId,
      });
      expect((await api(`/integrations/slack/deliveries/${failedDelivery.id}/retry`, adminToken, "POST")).status).toBe(409);
      expect((await api("/integrations/slack/deliveries/not-an-id/retry", adminToken, "POST")).status).toBe(400);
      expect((await api(`/integrations/slack/deliveries/${failedDelivery.id + 100000}/retry`, adminToken, "POST")).status).toBe(404);

      const spacerTimestamp = new Date(new Date(originalDelivery.createdAt).getTime() + 1);
      const spacerPrefix = `reconnect-history-${randomUUID()}`;
      await db.insert(slackDeliveriesTable).values(
        Array.from({ length: 9 }, (_, index) => ({
          workspaceId,
          eventKey: `${spacerPrefix}-${index}`,
          type: "test" as const,
          status: "accepted" as const,
          channelId: "C123",
          channelName: "original-workspace-channel",
          payload: { text: "history pagination fixture", blocks: [] },
          clientMessageId: `${spacerPrefix}-${index}`,
          attemptCount: 1,
          nextAttemptAt: spacerTimestamp,
          createdAt: spacerTimestamp,
          updatedAt: spacerTimestamp,
        })),
      );

      oauthTeamId = "T456";
      oauthTeamName = "Different workspace";
      const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
      expect(started.status).toBe(200);
      const { authorizationUrl } = await started.json() as { authorizationUrl: string };
      const state = new URL(authorizationUrl).searchParams.get("state")!;
      const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=history-team-switch`, adminToken);
      expect(callback.status).toBe(302);

      slackChannelName = "new-workspace-channel";
      const newSettings = await api("/integrations/slack/settings", adminToken, "PATCH", settings);
      expect(newSettings.status).toBe(200);
      expect(await newSettings.json()).toMatchObject({
        teamName: "Different workspace", channelId: "C123", channelName: "new-workspace-channel",
      });
      const laterResponse = await api("/integrations/slack/test", adminToken, "POST");
      expect(laterResponse.status).toBe(200);
      const laterDelivery = await laterResponse.json() as {
        id: number; channelId: string; channelName: string | null;
      };
      expect(laterDelivery).toMatchObject({
        channelId: "C123", channelName: "new-workspace-channel",
      });

      const historyResponse = await api("/integrations/slack", adminToken);
      expect(historyResponse.status).toBe(200);
      const history = await historyResponse.json() as {
        deliveries: { id: number; channelId: string; channelName: string | null }[];
        deliveriesNextCursor: string | null;
      };
      expect(history.deliveries).toContainEqual(expect.objectContaining({
        id: laterDelivery.id, channelId: "C123", channelName: "new-workspace-channel",
      }));
      expect(history.deliveriesNextCursor).toEqual(expect.any(String));
      const olderHistoryResponse = await api(
        `/integrations/slack/deliveries?cursor=${encodeURIComponent(history.deliveriesNextCursor!)}`,
        adminToken,
      );
      expect(olderHistoryResponse.status).toBe(200);
      const olderHistory = await olderHistoryResponse.json() as {
        deliveries: { id: number; channelId: string; channelName: string | null }[];
      };
      const allHistory = [...history.deliveries, ...olderHistory.deliveries];
      expect(allHistory).toContainEqual(expect.objectContaining({
        id: originalDelivery.id, channelId: "C123", channelName: "original-workspace-channel",
      }));
      expect(allHistory).toContainEqual(expect.objectContaining({
        id: failedDelivery.id, status: "accepted", channelId: "C123", channelName: "original-workspace-channel",
      }));
      expect(allHistory).toContainEqual(expect.objectContaining({
        id: unknownDelivery.id, status: "unknown", channelId: "C123",
        channelName: "original-workspace-channel",
      }));
    } finally {
      oauthTeamId = previousTeamId;
      oauthTeamName = previousTeamName;
      slackChannelName = previousChannelName;
      if (previousIntegration) {
        await db.update(slackIntegrationsTable).set({
          teamId: previousIntegration.teamId,
          teamName: previousIntegration.teamName,
          botUserId: previousIntegration.botUserId,
          encryptedToken: previousIntegration.encryptedToken,
          encryptedRefreshToken: previousIntegration.encryptedRefreshToken,
          tokenExpiresAt: previousIntegration.tokenExpiresAt,
          status: previousIntegration.status,
          appOrigin: previousIntegration.appOrigin,
          channelId: previousIntegration.channelId,
          channelName: previousIntegration.channelName,
          criticalEnabled: previousIntegration.criticalEnabled,
          highEnabled: previousIntegration.highEnabled,
          mediumEnabled: previousIntegration.mediumEnabled,
          lowEnabled: previousIntegration.lowEnabled,
          weeklyDigestEnabled: previousIntegration.weeklyDigestEnabled,
          connectedBy: previousIntegration.connectedBy,
          updatedAt: previousIntegration.updatedAt,
        }).where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      }
    }
  });

  it("finishes an in-flight post before switching Slack teams and cancels queued delivery", async () => {
    const savedSettings = {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    };
    const eventKey = `race-before-team-switch-${randomUUID()}`;
    const [racingDelivery] = await db.insert(slackDeliveriesTable).values([
      {
        workspaceId, eventKey, type: "test", status: "pending",
        channelId: "C123", payload: { text: "Old destination in flight", blocks: [] }, clientMessageId: randomUUID(),
      },
      {
        workspaceId, eventKey: `${eventKey}-queued`, type: "test", status: "pending",
        channelId: "C123", payload: { text: "Old destination still queued", blocks: [] }, clientMessageId: randomUUID(),
      },
    ]).returning();
    oauthTeamId = "T456";
    oauthTeamName = "Different workspace";

    const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
    const { authorizationUrl } = await started.json() as { authorizationUrl: string };
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    const postStarted = deferred();
    const releasePost = deferred();
    slackPostGate = { started: postStarted, release: releasePost };
    const previousPostCount = slackPosts.length;
    const previousTokenCount = slackPostTokens.length;
    const deliveryPromise = deliverSlackRecord(racingDelivery.id, workspaceId);
    let callback!: Response;
    let callbackPromise: Promise<Response> | undefined;
    try {
      await postStarted.promise;
      callbackPromise = api(`/integrations/slack/oauth/callback?state=${state}&code=switch-team`, adminToken);
      await waitForSlackIntegrationLockWait();
      releasePost.resolve();
      const delivered = await deliveryPromise;
      expect(delivered).toMatchObject({ status: "accepted", channelId: "C123" });
      callback = await callbackPromise;
    } finally {
      releasePost.resolve();
      slackPostGate = null;
      await deliveryPromise.catch(() => undefined);
      await callbackPromise?.catch(() => undefined);
    }
    expect(callback.status).toBe(302);

    const status = await api("/integrations/slack", adminToken);
    expect(await status.json()).toMatchObject({
      status: "connected",
      teamName: "Different workspace",
      ...savedSettings,
      channelId: null,
      channelName: null,
    });
    const [queued] = await db.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.eventKey, `${eventKey}-queued`));
    expect(queued).toMatchObject({
      status: "cancelled",
      failureReason: "Slack workspace changed before delivery.",
    });
    const [switchedIntegration] = await db.select().from(slackIntegrationsTable)
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    expect(decryptSlackToken(switchedIntegration.encryptedToken!, workspaceId)).toBe("xoxb-new-team-token");
    expect(slackPosts).toHaveLength(previousPostCount + 1);
    expect(slackPosts.at(-1)).toMatchObject({ text: "Old destination in flight", channel: "C123" });
    expect(slackPostTokens).toHaveLength(previousTokenCount + 1);
    expect(slackPostTokens.at(-1)).toBe("Bearer xoxb-test-token");
    const postCount = slackPosts.length;
    expect((await api("/integrations/slack/test", adminToken, "POST")).status).toBe(502);
    expect(await sendSlackChangeAlert(changeId)).toBeNull();
    expect(slackPosts).toHaveLength(postCount);
  });

  it("refreshes rotating Slack tokens once across concurrent channel requests", async () => {
    await api("/integrations/slack/settings", adminToken, "PATCH", {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    });
    await db.update(slackIntegrationsTable).set({
      encryptedRefreshToken: encryptSlackToken("refresh-first", `${workspaceId}:refresh`),
      tokenExpiresAt: new Date(Date.now() - 1000),
    }).where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    await Promise.all([listWorkspaceSlackChannels(workspaceId), listWorkspaceSlackChannels(workspaceId)]);
    expect(refreshCount).toBe(1);
    const [integration] = await db.select().from(slackIntegrationsTable)
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    expect(decryptSlackToken(integration.encryptedToken!, workspaceId)).toBe("xoxb-rotated-token");
    expect(decryptSlackToken(integration.encryptedRefreshToken!, `${workspaceId}:refresh`)).toBe("refresh-next");
    expect((await api("/integrations/slack/test", adminToken, "POST")).status).toBe(200);
  });

  it("requires reauthorization when saving Slack's rotated token pair fails", async () => {
    const [before] = await db.update(slackIntegrationsTable).set({
      status: "connected",
      encryptedToken: encryptSlackToken("xoxb-expired-token", workspaceId),
      encryptedRefreshToken: encryptSlackToken("refresh-first", `${workspaceId}:refresh`),
      tokenExpiresAt: new Date(Date.now() - 1000),
    }).where(eq(slackIntegrationsTable.workspaceId, workspaceId)).returning();
    const refreshesBeforeFailure = refreshCount;
    const postsBeforeFailure = slackPosts.length;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_slack_token_pair_${suffix}`;
    const triggerName = `fail_slack_token_pair_${suffix}`;

    try {
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.encrypted_token IS DISTINCT FROM OLD.encrypted_token
            OR NEW.encrypted_refresh_token IS DISTINCT FROM OLD.encrypted_refresh_token THEN
            RAISE EXCEPTION 'forced Slack rotated token persistence failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON slack_integrations
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      const response = await api("/integrations/slack/test", adminToken, "POST");
      expect(response.status).toBe(200);
      const failedResponse = await response.json() as { id: number; status: string; failureReason: string };
      expect(failedResponse).toMatchObject({
        status: "failed",
        failureReason: "Slack rotated its credentials, but Vendors Eye could not save them. Reauthorize Slack before sending messages.",
      });
      expect(refreshCount).toBe(refreshesBeforeFailure + 1);
      expect(slackPosts).toHaveLength(postsBeforeFailure);

      const [saved] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      expect(saved).toMatchObject({
        status: "reauth_required",
        encryptedToken: before.encryptedToken,
        encryptedRefreshToken: before.encryptedRefreshToken,
      });
      expect(await api("/integrations/slack", adminToken).then(response => response.json()))
        .toMatchObject({ status: "reauth_required" });

      const [delivery] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedResponse.id));
      expect(delivery).toMatchObject({
        status: "failed",
        failureReason: "Slack rotated its credentials, but Vendors Eye could not save them. Reauthorize Slack before sending messages.",
      });
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON slack_integrations`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      await db.update(slackIntegrationsTable).set({
        status: "connected",
        encryptedToken: encryptSlackToken("xoxb-test-token", workspaceId),
        encryptedRefreshToken: encryptSlackToken("refresh-test-reset", `${workspaceId}:refresh`),
        tokenExpiresAt: new Date(Date.now() + 43_200_000),
      }).where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    }
  });

  it("requires reauthorization and skips channel loading when saving rotated tokens fails", async () => {
    const [before] = await db.update(slackIntegrationsTable).set({
      status: "connected",
      encryptedToken: encryptSlackToken("xoxb-expired-token", workspaceId),
      encryptedRefreshToken: encryptSlackToken("refresh-first", `${workspaceId}:refresh`),
      tokenExpiresAt: new Date(Date.now() - 1000),
    }).where(eq(slackIntegrationsTable.workspaceId, workspaceId)).returning();
    const refreshesBeforeFailure = refreshCount;
    const channelRequestsBeforeFailure = slackChannelTokens.length;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_slack_channel_token_pair_${suffix}`;
    const triggerName = `fail_slack_channel_token_pair_${suffix}`;

    try {
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.encrypted_token IS DISTINCT FROM OLD.encrypted_token
            OR NEW.encrypted_refresh_token IS DISTINCT FROM OLD.encrypted_refresh_token THEN
            RAISE EXCEPTION 'forced Slack rotated token persistence failure during channel loading';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON slack_integrations
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      const response = await api("/integrations/slack/channels", adminToken);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({
        error: "Slack rotated its credentials, but Vendors Eye could not save them. Reauthorize Slack before sending messages.",
      });
      expect(refreshCount).toBe(refreshesBeforeFailure + 1);
      expect(slackChannelTokens).toHaveLength(channelRequestsBeforeFailure);

      const [saved] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      expect(saved).toMatchObject({
        status: "reauth_required",
        encryptedToken: before.encryptedToken,
        encryptedRefreshToken: before.encryptedRefreshToken,
      });
      expect(await api("/integrations/slack", adminToken).then(response => response.json()))
        .toMatchObject({ status: "reauth_required" });
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON slack_integrations`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      await db.update(slackIntegrationsTable).set({
        status: "connected",
        encryptedToken: encryptSlackToken("xoxb-test-token", workspaceId),
        encryptedRefreshToken: encryptSlackToken("refresh-test-reset", `${workspaceId}:refresh`),
        tokenExpiresAt: new Date(Date.now() + 43_200_000),
      }).where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    }
  });

  it("refreshes rotating Slack tokens once across separate API workers", async () => {
    await db.update(slackIntegrationsTable).set({
      status: "connected",
      encryptedToken: encryptSlackToken("xoxb-expired-token", workspaceId),
      encryptedRefreshToken: encryptSlackToken("refresh-first", `${workspaceId}:refresh`),
      tokenExpiresAt: new Date(Date.now() - 1000),
    }).where(eq(slackIntegrationsTable.workspaceId, workspaceId));

    const refreshStarted = deferred();
    const releaseRefresh = deferred();
    let providerRefreshCount = 0;
    const channelRequestTokens: string[] = [];
    const gateServer = createServer(async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      if (request.url === "/api/oauth.v2.access") {
        let body = "";
        for await (const chunk of request) body += chunk;
        const params = new URLSearchParams(body);
        if (params.get("refresh_token") !== "refresh-first") {
          response.writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ ok: false, error: "invalid_grant" }));
          return;
        }
        providerRefreshCount++;
        refreshStarted.resolve();
        await releaseRefresh.promise;
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          ok: true,
          access_token: "xoxb-rotated-token",
          refresh_token: "refresh-next",
          expires_in: 43200,
        }));
        return;
      }
      if (request.url === "/api/conversations.list") {
        channelRequestTokens.push(request.headers.authorization ?? "");
        const valid = request.headers.authorization === "Bearer xoxb-rotated-token";
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(valid
          ? { ok: true, channels: [{ id: "C123", name: "vendor-alerts", is_private: false }] }
          : { ok: false, error: "invalid_auth" }));
        return;
      }
      response.writeHead(404).end();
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
      workers.push(await startSlackApiWorker(gateUrl, true));
      workers.push(await startSlackApiWorker(gateUrl, true));
      workerRequests = workers.map(worker => fetch(`${worker.baseUrl}/api/integrations/slack/channels`, {
        headers: { Authorization: `Bearer ${adminToken}`, Origin: origin },
      }));

      await refreshStarted.promise;
      await waitForSlackIntegrationLockWait();
      expect(providerRefreshCount).toBe(1);
      releaseRefresh.resolve();

      const responses = await Promise.all(workerRequests);
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      const channelResults = await Promise.all(responses.map(response => response.json()));
      expect(channelResults).toEqual([
        { channels: [{ id: "C123", name: "vendor-alerts", isPrivate: false }] },
        { channels: [{ id: "C123", name: "vendor-alerts", isPrivate: false }] },
      ]);
      expect(providerRefreshCount).toBe(1);
      expect(channelRequestTokens).toEqual(["Bearer xoxb-rotated-token", "Bearer xoxb-rotated-token"]);

      const [integration] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      expect(decryptSlackToken(integration.encryptedToken!, workspaceId)).toBe("xoxb-rotated-token");
      expect(decryptSlackToken(integration.encryptedRefreshToken!, `${workspaceId}:refresh`)).toBe("refresh-next");
      expect(integration.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    } finally {
      releaseRefresh.resolve();
      await Promise.all(workerRequests.map(request => request.catch(() => undefined)));
      await Promise.all(workers.map(worker => stopSlackApiWorker(worker.child)));
      await new Promise<void>((resolve, reject) => gateServer.close(error => error ? reject(error) : resolve()));
    }
  }, 15_000);

  it("records Slack rejection without blocking later delivery and does not replay unknown outcomes", async () => {
    slackFailure = "rejected";
    const rejected = await api("/integrations/slack/test", adminToken, "POST");
    expect(await rejected.json()).toMatchObject({ status: "failed", failureReason: "Invite the Vendors Eye bot to this channel, then try again." });
    slackFailure = "none";
    expect((await api("/integrations/slack/test", adminToken, "POST")).status).toBe(200);
    const [change] = await db.insert(changesTable).values({
      vendorId, title: "Second policy change", sourceType: "web", beforeText: "One", afterText: "Two",
      evidenceUrl: "https://example.org/another-policy", analysisStatus: "complete", severity: "high",
    }).returning();
    slackFailure = "unknown";
    const unknown = await sendSlackChangeAlert(change.id);
    expect(unknown?.status).toBe("unknown");
    const count = slackPosts.length;
    slackFailure = "none";
    expect((await sendSlackChangeAlert(change.id))?.status).toBe("unknown");
    expect(slackPosts).toHaveLength(count);
    const disconnected = await api("/integrations/slack", adminToken, "DELETE");
    expect(await disconnected.json()).toMatchObject({ status: "disconnected", teamName: null });
    const [stored] = await db.select().from(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    expect(stored.encryptedToken).toBeNull();
    expect(await sendSlackChangeAlert(changeId)).toBeNull();
  });

  it("does not repost after Slack accepts a message but saving its confirmation fails", async () => {
    slackFailure = "none";
    const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
    const { authorizationUrl } = await started.json() as { authorizationUrl: string };
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    expect((await api(`/integrations/slack/oauth/callback?state=${state}&code=confirmation-failure`, adminToken)).status).toBe(302);
    expect((await api("/integrations/slack/settings", adminToken, "PATCH", {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    })).status).toBe(200);
    const [change] = await db.insert(changesTable).values({
      vendorId, title: "Confirmation persistence failure", sourceType: "web",
      beforeText: "Previous terms", afterText: "Updated terms",
      evidenceUrl: "https://example.org/confirmation-failure", analysisStatus: "complete", severity: "high",
    }).returning();
    const postCount = slackPosts.length;
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_slack_confirmation_${suffix}`;
    const triggerName = `fail_slack_confirmation_${suffix}`;
    try {
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.event_key = 'change:' || TG_ARGV[0] AND NEW.status = 'accepted' THEN
            RAISE EXCEPTION 'forced Slack confirmation persistence failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON slack_notification_deliveries
        FOR EACH ROW EXECUTE FUNCTION ${functionName}('${change.id}')
      `));
      await expect(sendSlackChangeAlert(change.id)).rejects.toThrow();
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON slack_notification_deliveries`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
    }

    expect(slackPosts).toHaveLength(postCount + 1);

    const [delivery] = await db.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.eventKey, `change:${change.id}`));
    expect(delivery).toMatchObject({
      status: "unknown",
      attemptCount: 1,
      failureReason: "Delivery started but Slack has not confirmed its outcome.",
    });
    const retry = await deliverSlackRecord(delivery!.id, workspaceId);
    expect(retry).toMatchObject({ status: "unknown", attemptCount: 1 });
    expect(slackPosts).toHaveLength(postCount + 1);
    const status = await getSlackStatus(workspaceId, true);
    expect(status.deliveries).toContainEqual(expect.objectContaining({
      id: delivery.id,
      status: "unknown",
      attemptCount: 1,
      failureReason: "Delivery started but Slack has not confirmed its outcome.",
    }));
  });

  it("keeps a failed change alert cancelled after Slack reconnects to the same destination", async () => {
    const originalTeamId = oauthTeamId;
    const originalTeamName = oauthTeamName;
    const postCount = slackPosts.length;
    const reconnectAndSelectOriginalChannel = async (code: string) => {
      const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
      const { authorizationUrl } = await started.json() as { authorizationUrl: string };
      const state = new URL(authorizationUrl).searchParams.get("state")!;
      const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=${code}`, adminToken);
      expect(callback.status).toBe(302);
      const settings = await api("/integrations/slack/settings", adminToken, "PATCH", {
        channelId: "C123", criticalEnabled: true, highEnabled: true,
        mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: false,
      });
      expect(settings.status).toBe(200);
    };

    try {
      oauthTeamId = "T123";
      oauthTeamName = "Workspace";
      await reconnectAndSelectOriginalChannel("cancelled-alert-before-disconnect");
      const [change] = await db.insert(changesTable).values({
        vendorId, title: "Failed alert cancelled by disconnect", sourceType: "web",
        beforeText: "Previous terms", afterText: "Updated terms",
        evidenceUrl: "https://example.org/cancelled-alert-reconnect",
        analysisStatus: "complete", severity: "high",
      }).returning();

      slackFailure = "rejected";
      const failedDelivery = await sendSlackChangeAlert(change.id);
      expect(failedDelivery).toMatchObject({ status: "failed", channelId: "C123", attemptCount: 1 });
      expect(slackPosts).toHaveLength(postCount + 1);
      slackFailure = "none";

      const disconnected = await api("/integrations/slack", adminToken, "DELETE");
      expect(await disconnected.json()).toMatchObject({ status: "disconnected", teamName: null });
      const retryAt = new Date(Date.now() + 60 * 60 * 1_000);
      await runSlackNotificationCycle(workspaceId, retryAt);

      const [cancelledDelivery] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedDelivery!.id));
      expect(cancelledDelivery).toMatchObject({
        status: "cancelled",
        attemptCount: 1,
        failureReason: "Slack disconnected before delivery.",
      });
      expect(slackPosts).toHaveLength(postCount + 1);

      await reconnectAndSelectOriginalChannel("reconnect-cancelled-alert-to-original-destination");
      await runSlackNotificationCycle(workspaceId, retryAt);

      const [stillCancelledDelivery] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedDelivery!.id));
      expect(stillCancelledDelivery).toMatchObject({
        status: "cancelled",
        attemptCount: 1,
        failureReason: "Slack disconnected before delivery.",
        channelId: "C123",
      });
      expect(slackPosts).toHaveLength(postCount + 1);
    } finally {
      slackFailure = "none";
      oauthTeamId = originalTeamId;
      oauthTeamName = originalTeamName;
      await api("/integrations/slack", adminToken, "DELETE");
    }
  });

  it("keeps an alert cancelled after Slack revokes credentials and the workspace reconnects", async () => {
    const originalTeamId = oauthTeamId;
    const originalTeamName = oauthTeamName;
    const postCount = slackPosts.length;
    const reconnectAndSelectOriginalChannel = async (code: string) => {
      const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
      const { authorizationUrl } = await started.json() as { authorizationUrl: string };
      const state = new URL(authorizationUrl).searchParams.get("state")!;
      const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=${code}`, adminToken);
      expect(callback.status).toBe(302);
      const settings = await api("/integrations/slack/settings", adminToken, "PATCH", {
        channelId: "C123", criticalEnabled: true, highEnabled: true,
        mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: false,
      });
      expect(settings.status).toBe(200);
    };

    try {
      oauthTeamId = "T123";
      oauthTeamName = "Workspace";
      await reconnectAndSelectOriginalChannel("revoked-alert-before-reconnect");
      const [change] = await db.insert(changesTable).values({
        vendorId, title: "Alert cancelled after Slack revokes access", sourceType: "web",
        beforeText: "Previous terms", afterText: "Updated terms",
        evidenceUrl: "https://example.org/revoked-alert-reconnect",
        analysisStatus: "complete", severity: "high",
      }).returning();

      slackFailure = "token_revoked";
      const failedDelivery = await sendSlackChangeAlert(change.id);
      expect(failedDelivery).toMatchObject({
        status: "failed",
        channelId: "C123",
        attemptCount: 1,
        failureReason: "Slack authorization was revoked. Reconnect Slack.",
      });
      expect(slackPosts).toHaveLength(postCount + 1);
      const [revokedIntegration] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      expect(revokedIntegration).toMatchObject({ status: "reauth_required", teamId: "T123", channelId: "C123" });

      slackFailure = "none";
      const retryAt = new Date(Date.now() + 60 * 60 * 1_000);
      await runSlackNotificationCycle(workspaceId, retryAt);

      const [cancelledDelivery] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedDelivery!.id));
      expect(cancelledDelivery).toMatchObject({
        status: "cancelled",
        attemptCount: 2,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
        channelId: "C123",
      });
      expect(slackPosts).toHaveLength(postCount + 1);

      await reconnectAndSelectOriginalChannel("reconnect-after-token-revoked");
      await runSlackNotificationCycle(workspaceId, retryAt);

      const [stillCancelledDelivery] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedDelivery!.id));
      expect(stillCancelledDelivery).toMatchObject({
        status: "cancelled",
        attemptCount: 2,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
        channelId: "C123",
      });
      expect(slackPosts).toHaveLength(postCount + 1);
    } finally {
      slackFailure = "none";
      oauthTeamId = originalTeamId;
      oauthTeamName = originalTeamName;
      await api("/integrations/slack", adminToken, "DELETE");
    }
  });

  it("keeps a weekly digest cancelled after Slack revokes credentials and the workspace reconnects", async () => {
    const originalTeamId = oauthTeamId;
    const originalTeamName = oauthTeamName;
    const postCount = slackPosts.length;
    const scheduledDigestTime = new Date(`${slackWeekKey(new Date())}T09:00:00Z`);
    const eventKey = `digest:weekly:${slackWeekKey(scheduledDigestTime)}`;
    const retryAt = new Date(Math.max(Date.now(), scheduledDigestTime.getTime()) + 60 * 60 * 1_000);
    const reconnectAndSelectOriginalChannel = async (code: string) => {
      const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
      const { authorizationUrl } = await started.json() as { authorizationUrl: string };
      const state = new URL(authorizationUrl).searchParams.get("state")!;
      const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=${code}`, adminToken);
      expect(callback.status).toBe(302);
      const settings = await api("/integrations/slack/settings", adminToken, "PATCH", {
        channelId: "C123", criticalEnabled: true, highEnabled: true,
        mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
      });
      expect(settings.status).toBe(200);
    };

    try {
      oauthTeamId = "T123";
      oauthTeamName = "Workspace";
      await reconnectAndSelectOriginalChannel("revoked-digest-before-reconnect");

      slackFailure = "token_revoked";
      await runSlackNotificationCycle(workspaceId, scheduledDigestTime);

      const [failedDigest] = await db.select().from(slackDeliveriesTable).where(and(
        eq(slackDeliveriesTable.workspaceId, workspaceId),
        eq(slackDeliveriesTable.eventKey, eventKey),
      ));
      expect(failedDigest).toMatchObject({
        type: "weekly_digest",
        status: "failed",
        channelId: "C123",
        attemptCount: 1,
        failureReason: "Slack authorization was revoked. Reconnect Slack.",
      });
      expect(slackPosts).toHaveLength(postCount + 1);
      expect(String(slackPosts[postCount].text)).toContain("weekly digest");

      const [revokedIntegration] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      expect(revokedIntegration).toMatchObject({ status: "reauth_required", teamId: "T123", channelId: "C123" });

      slackFailure = "none";
      await runSlackNotificationCycle(workspaceId, retryAt);

      const [cancelledDigest] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedDigest!.id));
      expect(cancelledDigest).toMatchObject({
        status: "cancelled",
        attemptCount: 2,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
        channelId: "C123",
      });
      expect(slackPosts).toHaveLength(postCount + 1);

      await reconnectAndSelectOriginalChannel("reconnect-after-digest-token-revoked");
      const [reconnectedIntegration] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      expect(reconnectedIntegration).toMatchObject({
        status: "connected",
        teamId: "T123",
        channelId: "C123",
        weeklyDigestEnabled: true,
      });
      await runSlackNotificationCycle(workspaceId, retryAt);

      const [stillCancelledDigest] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedDigest!.id));
      expect(stillCancelledDigest).toMatchObject({
        status: "cancelled",
        attemptCount: 2,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
        channelId: "C123",
      });
      expect(slackPosts).toHaveLength(postCount + 1);
    } finally {
      slackFailure = "none";
      oauthTeamId = originalTeamId;
      oauthTeamName = originalTeamName;
      await api("/integrations/slack", adminToken, "DELETE");
    }
  });

  it("keeps a failed weekly digest cancelled after digests are disabled and re-enabled", async () => {
    const runId = randomUUID();
    const testWorkspaceId = `digest-toggle-${runId}`;
    const testAdminId = adminId;
    const testAdminToken = createVendorWatchSessionToken({
      id: testAdminId, workspaceId: testWorkspaceId, role: "admin",
    });
    const now = new Date();
    const scheduledDigestTime = new Date(`${slackWeekKey(now)}T09:00:00Z`);
    const eventKey = `digest:weekly:${slackWeekKey(scheduledDigestTime)}`;
    const cycleTime = new Date(Math.max(Date.now() + 2_000, scheduledDigestTime.getTime()));
    const postCount = slackPosts.length;
    const settings = {
      channelId: "C123",
      criticalEnabled: true,
      highEnabled: true,
      mediumEnabled: false,
      lowEnabled: false,
    };

    await db.insert(vendorWatchWorkspacesTable).values({
      id: testWorkspaceId, name: "Digest toggle test", createdBy: testAdminId,
    });

    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: testWorkspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-digest-toggle-${runId}`,
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: testWorkspaceId, userId: testAdminId, role: "admin", status: "active",
      });
      await db.insert(slackIntegrationsTable).values({
        workspaceId: testWorkspaceId,
        teamId: `T-DIGEST-TOGGLE-${runId}`,
        teamName: "Digest toggle Slack workspace",
        botUserId: "U-DIGEST-TOGGLE",
        encryptedToken: encryptSlackToken("xoxb-digest-toggle-test", testWorkspaceId),
        status: "connected",
        appOrigin: origin,
        channelId: settings.channelId,
        channelName: "vendor-alerts",
        connectedBy: testAdminId,
        weeklyDigestEnabled: true,
      });

      slackFailure = "rejected";
      const failedDigest = await sendSlackDigest(testWorkspaceId, eventKey);
      expect(failedDigest).toMatchObject({
        type: "weekly_digest",
        status: "failed",
        channelId: settings.channelId,
        attemptCount: 1,
      });
      expect(slackPosts).toHaveLength(postCount + 1);
      slackFailure = "none";

      const disabled = await api("/integrations/slack/settings", testAdminToken, "PATCH", {
        ...settings, weeklyDigestEnabled: false,
      });
      expect(disabled.status, await disabled.clone().text()).toBe(200);
      const [pendingDigest] = await db.insert(slackDeliveriesTable).values({
        workspaceId: testWorkspaceId,
        eventKey: `${eventKey}:pending-before-first-attempt`,
        type: "weekly_digest",
        status: "pending",
        channelId: settings.channelId,
        channelName: "vendor-alerts",
        payload: { text: "Vendors Eye weekly digest", blocks: [] },
        clientMessageId: randomUUID(),
        nextAttemptAt: new Date(cycleTime.getTime() - 1),
      }).returning();
      await db.update(slackDeliveriesTable).set({
        nextAttemptAt: new Date(cycleTime.getTime() - 1),
      }).where(eq(slackDeliveriesTable.id, failedDigest!.id));

      await runSlackNotificationCycle(testWorkspaceId, cycleTime);

      const [cancelledDigest] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedDigest!.id));
      expect(cancelledDigest).toMatchObject({
        status: "cancelled",
        attemptCount: 2,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
      });
      const [cancelledPendingDigest] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, pendingDigest!.id));
      expect(cancelledPendingDigest).toMatchObject({
        type: "weekly_digest",
        status: "cancelled",
        attemptCount: 1,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
      });
      expect(slackPosts).toHaveLength(postCount + 1);

      const enabled = await api("/integrations/slack/settings", testAdminToken, "PATCH", {
        ...settings, weeklyDigestEnabled: true,
      });
      expect(enabled.status).toBe(200);
      await runSlackNotificationCycle(testWorkspaceId, cycleTime);

      const [stillCancelledDigest] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, failedDigest!.id));
      expect(stillCancelledDigest).toMatchObject({
        status: "cancelled",
        attemptCount: 2,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
      });
      const [stillCancelledPendingDigest] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, pendingDigest!.id));
      expect(stillCancelledPendingDigest).toMatchObject({
        status: "cancelled",
        attemptCount: 1,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
      });
      expect(slackPosts).toHaveLength(postCount + 1);
    } finally {
      slackFailure = "none";
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, testWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, testWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, testWorkspaceId));
      await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, testWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, testWorkspaceId));
    }
  });

  it("serializes the first weekly Slack post with an administrator digest opt-out", async () => {
    const runId = randomUUID();
    const testWorkspaceId = `digest-opt-out-race-${runId}`;
    const testAdminToken = createVendorWatchSessionToken({
      id: adminId, workspaceId: testWorkspaceId, role: "admin",
    });
    const now = new Date();
    const dueAt = new Date(now.getTime() - 1_000);
    const settings = {
      channelId: "C123",
      criticalEnabled: true,
      highEnabled: true,
      mediumEnabled: false,
      lowEnabled: false,
    };
    const postStarted = deferred();
    const releasePost = deferred();
    const previousPostCount = slackPosts.length;

    await db.insert(vendorWatchWorkspacesTable).values({
      id: testWorkspaceId, name: "Digest opt-out race test", createdBy: adminId,
    });

    let deliveryPromise: ReturnType<typeof deliverSlackRecord> | undefined;
    let settingsPromise: Promise<Response> | undefined;
    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: testWorkspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-digest-opt-out-race-${runId}`,
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: testWorkspaceId, userId: adminId, role: "admin", status: "active",
      });
      await db.insert(slackIntegrationsTable).values({
        workspaceId: testWorkspaceId,
        teamId: `T-DIGEST-OPT-OUT-${runId}`,
        teamName: "Digest opt-out Slack workspace",
        botUserId: "U-DIGEST-OPT-OUT",
        encryptedToken: encryptSlackToken("xoxb-digest-opt-out-test", testWorkspaceId),
        status: "connected",
        appOrigin: origin,
        channelId: settings.channelId,
        channelName: "vendor-alerts",
        connectedBy: adminId,
        weeklyDigestEnabled: true,
      });
      const [firstDigest, laterDigest] = await db.insert(slackDeliveriesTable).values([
        {
          workspaceId: testWorkspaceId,
          eventKey: `digest-first-racing-opt-out-${runId}`,
          type: "weekly_digest",
          status: "pending",
          channelId: settings.channelId,
          channelName: "vendor-alerts",
          payload: { text: "First digest racing an opt-out", blocks: [] },
          clientMessageId: randomUUID(),
          nextAttemptAt: dueAt,
        },
        {
          workspaceId: testWorkspaceId,
          eventKey: `digest-after-opt-out-${runId}`,
          type: "weekly_digest",
          status: "pending",
          channelId: settings.channelId,
          channelName: "vendor-alerts",
          payload: { text: "Digest after opt-out", blocks: [] },
          clientMessageId: randomUUID(),
          nextAttemptAt: dueAt,
        },
      ]).returning();

      slackPostGate = { started: postStarted, release: releasePost };
      deliveryPromise = deliverSlackRecord(firstDigest.id, testWorkspaceId, now);
      await postStarted.promise;

      let settingsSettled = false;
      settingsPromise = api("/integrations/slack/settings", testAdminToken, "PATCH", {
        ...settings, weeklyDigestEnabled: false,
      }).finally(() => { settingsSettled = true; });
      await waitForSlackIntegrationLockWait();
      expect(settingsSettled).toBe(false);
      expect(slackPosts).toHaveLength(previousPostCount + 1);
      expect(slackPosts.at(-1)).toMatchObject({
        text: "First digest racing an opt-out",
        channel: settings.channelId,
      });

      releasePost.resolve();
      const delivered = await deliveryPromise;
      expect(delivered).toMatchObject({
        status: "accepted",
        attemptCount: 1,
        failureReason: null,
      });
      const disabled = await settingsPromise;
      expect(disabled.status, await disabled.clone().text()).toBe(200);
      const [savedIntegration] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, testWorkspaceId));
      expect(savedIntegration.weeklyDigestEnabled).toBe(false);

      const postOptOutDelivery = await deliverSlackRecord(laterDigest.id, testWorkspaceId, now);
      expect(postOptOutDelivery).toMatchObject({
        status: "cancelled",
        attemptCount: 1,
        failureReason: "Delivery no longer eligible under the current Slack settings.",
      });
      expect(slackPosts).toHaveLength(previousPostCount + 1);
    } finally {
      releasePost.resolve();
      slackPostGate = null;
      await deliveryPromise?.catch(() => undefined);
      await settingsPromise?.catch(() => undefined);
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, testWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, testWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, testWorkspaceId));
      await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, testWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, testWorkspaceId));
    }
  });

  it("preserves a concurrent Slack digest opt-out when another stale settings form saves", async () => {
    const runId = randomUUID();
    const testWorkspaceId = `slack-settings-race-${runId}`;
    const testAdminToken = createVendorWatchSessionToken({
      id: adminId, workspaceId: testWorkspaceId, role: "admin",
    });
    const baseline = {
      channelId: "C123",
      criticalEnabled: true,
      highEnabled: true,
      mediumEnabled: false,
      lowEnabled: false,
      weeklyDigestEnabled: true,
    };
    const channelGate = { started: deferred(), release: deferred() };
    let staleSettingsPromise: Promise<Response> | undefined;

    await db.insert(vendorWatchWorkspacesTable).values({
      id: testWorkspaceId, name: "Slack settings race test", createdBy: adminId,
    });
    try {
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId: testWorkspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-slack-settings-race-${runId}`,
        currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: testWorkspaceId, userId: adminId, role: "admin", status: "active",
      });
      await db.insert(slackIntegrationsTable).values({
        workspaceId: testWorkspaceId,
        teamId: `T-SLACK-SETTINGS-RACE-${runId}`,
        teamName: "Slack settings race workspace",
        botUserId: "U-SLACK-SETTINGS-RACE",
        encryptedToken: encryptSlackToken("xoxb-slack-settings-race-test", testWorkspaceId),
        status: "connected",
        appOrigin: origin,
        channelId: baseline.channelId,
        channelName: "vendor-alerts",
        connectedBy: adminId,
        criticalEnabled: baseline.criticalEnabled,
        highEnabled: baseline.highEnabled,
        mediumEnabled: baseline.mediumEnabled,
        lowEnabled: baseline.lowEnabled,
        weeklyDigestEnabled: baseline.weeklyDigestEnabled,
      });

      slackChannelGate = channelGate;
      staleSettingsPromise = api("/integrations/slack/settings", testAdminToken, "PATCH", {
        ...baseline,
        criticalEnabled: false,
      });
      await channelGate.started.promise;

      const optOut = await api("/integrations/slack/settings", testAdminToken, "PATCH", {
        ...baseline,
        weeklyDigestEnabled: false,
      });
      expect(optOut.status, await optOut.clone().text()).toBe(200);

      channelGate.release.resolve();
      const staleSettings = await staleSettingsPromise;
      expect(staleSettings.status, await staleSettings.clone().text()).toBe(200);

      const [saved] = await db.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, testWorkspaceId));
      expect(saved).toMatchObject({
        criticalEnabled: false,
        weeklyDigestEnabled: false,
      });
    } finally {
      channelGate.release.resolve();
      slackChannelGate = null;
      await staleSettingsPromise?.catch(() => undefined);
      await db.delete(slackDeliveriesTable).where(eq(slackDeliveriesTable.workspaceId, testWorkspaceId));
      await db.delete(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, testWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable).where(eq(vendorWatchSubscriptionsTable.workspaceId, testWorkspaceId));
      await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, testWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, testWorkspaceId));
    }
  });

  it("waits for an in-flight Slack post before disconnecting and cancels queued delivery", async () => {
    const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
    const { authorizationUrl } = await started.json() as { authorizationUrl: string };
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=reconnect`, adminToken);
    expect(callback.status).toBe(302);
    const settings = await api("/integrations/slack/settings", adminToken, "PATCH", {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    });
    expect(settings.status).toBe(200);

    const eventKey = `race-before-disconnect-${randomUUID()}`;
    const [racingDelivery] = await db.insert(slackDeliveriesTable).values([
      {
        workspaceId, eventKey, type: "test", status: "pending",
        channelId: "C123", payload: { text: "Delivery already in flight", blocks: [] }, clientMessageId: randomUUID(),
      },
      {
        workspaceId, eventKey: `${eventKey}-queued`, type: "test", status: "pending",
        channelId: "C123", payload: { text: "Delivery still queued", blocks: [] }, clientMessageId: randomUUID(),
      },
    ]).returning();
    const postStarted = deferred();
    const releasePost = deferred();
    slackPostGate = { started: postStarted, release: releasePost };
    const previousPostCount = slackPosts.length;
    const deliveryPromise = deliverSlackRecord(racingDelivery.id, workspaceId);
    let disconnectSettled = false;
    let deliveryFinished = false;
    let disconnectPromise: Promise<Response> | undefined;

    try {
      await postStarted.promise;
      const [claimed] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, racingDelivery.id));
      expect(claimed.status).toBe("unknown");

      disconnectPromise = api("/integrations/slack", adminToken, "DELETE")
        .finally(() => { disconnectSettled = true; });
      await waitForSlackIntegrationLockWait();
      expect(disconnectSettled).toBe(false);

      releasePost.resolve();
      const delivered = await deliveryPromise;
      deliveryFinished = true;
      expect(delivered).toMatchObject({ status: "accepted", channelId: "C123" });
      const disconnected = await disconnectPromise;
      expect(deliveryFinished).toBe(true);
      expect(disconnected.status).toBe(200);
      expect(await disconnected.json()).toMatchObject({ status: "disconnected", teamName: null });
    } finally {
      releasePost.resolve();
      slackPostGate = null;
      await deliveryPromise.catch(() => undefined);
      await disconnectPromise?.catch(() => undefined);
    }

    const [storedIntegration] = await db.select().from(slackIntegrationsTable)
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    expect(storedIntegration).toMatchObject({ status: "disconnected", encryptedToken: null, teamId: null });
    const [storedInFlight] = await db.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.id, racingDelivery.id));
    expect(storedInFlight).toMatchObject({ status: "accepted", failureReason: null });
    const [queued] = await db.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.eventKey, `${eventKey}-queued`));
    expect(queued).toMatchObject({
      status: "cancelled",
      failureReason: "Slack disconnected before delivery.",
    });
    expect(slackPosts).toHaveLength(previousPostCount + 1);
    expect(slackPosts.at(-1)).toMatchObject({ text: "Delivery already in flight", channel: "C123" });
  });

  it("does not retry a rejected in-flight Slack post after disconnect and cancels queued delivery", async () => {
    const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
    const { authorizationUrl } = await started.json() as { authorizationUrl: string };
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=reconnect-after-rejection`, adminToken);
    expect(callback.status).toBe(302);
    const settings = await api("/integrations/slack/settings", adminToken, "PATCH", {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    });
    expect(settings.status).toBe(200);

    const eventKey = `rejected-race-before-disconnect-${randomUUID()}`;
    const [racingDelivery] = await db.insert(slackDeliveriesTable).values([
      {
        workspaceId, eventKey, type: "test", status: "pending",
        channelId: "C123", payload: { text: "Rejected delivery in flight", blocks: [] }, clientMessageId: randomUUID(),
      },
      {
        workspaceId, eventKey: `${eventKey}-queued`, type: "test", status: "pending",
        channelId: "C123", payload: { text: "Delivery still queued after rejection", blocks: [] }, clientMessageId: randomUUID(),
      },
    ]).returning();
    const postStarted = deferred();
    const releasePost = deferred();
    slackPostGate = { started: postStarted, release: releasePost };
    slackFailure = "rejected";
    const previousPostCount = slackPosts.length;
    const deliveryPromise = deliverSlackRecord(racingDelivery.id, workspaceId);
    let disconnectSettled = false;
    let disconnectPromise: Promise<Response> | undefined;

    try {
      await postStarted.promise;
      const [claimed] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, racingDelivery.id));
      expect(claimed.status).toBe("unknown");

      disconnectPromise = api("/integrations/slack", adminToken, "DELETE")
        .finally(() => { disconnectSettled = true; });
      await waitForSlackIntegrationLockWait();
      expect(disconnectSettled).toBe(false);

      releasePost.resolve();
      const rejected = await deliveryPromise;
      expect(rejected).toMatchObject({
        status: "failed",
        failureReason: "Invite the Vendors Eye bot to this channel, then try again.",
      });
      const disconnected = await disconnectPromise;
      expect(disconnected.status).toBe(200);
      expect(await disconnected.json()).toMatchObject({ status: "disconnected", teamName: null });
    } finally {
      releasePost.resolve();
      slackPostGate = null;
      slackFailure = "none";
      await deliveryPromise.catch(() => undefined);
      await disconnectPromise?.catch(() => undefined);
    }

    const [storedIntegration] = await db.select().from(slackIntegrationsTable)
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    expect(storedIntegration).toMatchObject({ status: "disconnected", encryptedToken: null, teamId: null });
    const [storedInFlight] = await db.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.id, racingDelivery.id));
    expect(storedInFlight).toMatchObject({
      status: "cancelled",
      failureReason: "Slack disconnected before delivery.",
      attemptCount: 1,
    });
    const [queued] = await db.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.eventKey, `${eventKey}-queued`));
    expect(queued).toMatchObject({
      status: "cancelled",
      failureReason: "Slack disconnected before delivery.",
    });

    const postCount = slackPosts.length;
    const retry = await deliverSlackRecord(racingDelivery.id, workspaceId);
    expect(retry).toMatchObject({ status: "cancelled", attemptCount: 1 });
    expect(slackPosts).toHaveLength(postCount);
    expect(slackPosts).toHaveLength(previousPostCount + 1);
    expect(slackPosts.at(-1)).toMatchObject({ text: "Rejected delivery in flight", channel: "C123" });
  });

  it("keeps an ambiguous in-flight Slack post non-retryable after disconnect", async () => {
    const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
    const { authorizationUrl } = await started.json() as { authorizationUrl: string };
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=reconnect-after-unknown-outcome`, adminToken);
    expect(callback.status).toBe(302);
    const settings = await api("/integrations/slack/settings", adminToken, "PATCH", {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    });
    expect(settings.status).toBe(200);

    const eventKey = `unknown-race-before-disconnect-${randomUUID()}`;
    const [racingDelivery] = await db.insert(slackDeliveriesTable).values([
      {
        workspaceId, eventKey, type: "test", status: "pending",
        channelId: "C123", payload: { text: "Ambiguous delivery in flight", blocks: [] }, clientMessageId: randomUUID(),
      },
      {
        workspaceId, eventKey: `${eventKey}-queued`, type: "test", status: "pending",
        channelId: "C123", payload: { text: "Delivery still queued after ambiguity", blocks: [] }, clientMessageId: randomUUID(),
      },
    ]).returning();
    const postStarted = deferred();
    const releasePost = deferred();
    slackPostGate = { started: postStarted, release: releasePost };
    slackFailure = "unknown";
    const previousPostCount = slackPosts.length;
    const deliveryPromise = deliverSlackRecord(racingDelivery.id, workspaceId);
    let disconnectSettled = false;
    let deliveryFinished = false;
    let disconnectPromise: Promise<Response> | undefined;

    try {
      await postStarted.promise;
      const [claimed] = await db.select().from(slackDeliveriesTable)
        .where(eq(slackDeliveriesTable.id, racingDelivery.id));
      expect(claimed.status).toBe("unknown");

      disconnectPromise = api("/integrations/slack", adminToken, "DELETE")
        .finally(() => { disconnectSettled = true; });
      await waitForSlackIntegrationLockWait();
      expect(disconnectSettled).toBe(false);

      releasePost.resolve();
      const ambiguous = await deliveryPromise;
      deliveryFinished = true;
      expect(ambiguous).toMatchObject({
        status: "unknown",
        failureReason: "Slack did not confirm delivery. Check the channel before sending again.",
        attemptCount: 1,
      });
      const disconnected = await disconnectPromise;
      expect(deliveryFinished).toBe(true);
      expect(disconnected.status).toBe(200);
      expect(await disconnected.json()).toMatchObject({ status: "disconnected", teamName: null });
    } finally {
      releasePost.resolve();
      slackPostGate = null;
      slackFailure = "none";
      await deliveryPromise.catch(() => undefined);
      await disconnectPromise?.catch(() => undefined);
    }

    const [storedIntegration] = await db.select().from(slackIntegrationsTable)
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    expect(storedIntegration).toMatchObject({ status: "disconnected", encryptedToken: null, teamId: null });
    const [storedInFlight] = await db.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.id, racingDelivery.id));
    expect(storedInFlight).toMatchObject({
      status: "unknown",
      failureReason: "Slack did not confirm delivery. Check the channel before sending again.",
      attemptCount: 1,
    });
    const [queued] = await db.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.eventKey, `${eventKey}-queued`));
    expect(queued).toMatchObject({
      status: "cancelled",
      failureReason: "Slack disconnected before delivery.",
    });

    const postCount = slackPosts.length;
    const retry = await deliverSlackRecord(racingDelivery.id, workspaceId);
    expect(retry).toMatchObject({ status: "unknown", attemptCount: 1 });
    expect(slackPosts).toHaveLength(postCount);
    expect(slackPosts).toHaveLength(previousPostCount + 1);
    expect(slackPosts.at(-1)).toMatchObject({ text: "Ambiguous delivery in flight", channel: "C123" });
  });

  it("waits for an ambiguous Slack post in another API worker before disconnecting", async () => {
    const started = await api("/integrations/slack/oauth/start", adminToken, "POST");
    const { authorizationUrl } = await started.json() as { authorizationUrl: string };
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    const callback = await api(`/integrations/slack/oauth/callback?state=${state}&code=reconnect-cross-worker`, adminToken);
    expect(callback.status).toBe(302);
    const settings = await api("/integrations/slack/settings", adminToken, "PATCH", {
      channelId: "C123", criticalEnabled: true, highEnabled: true,
      mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: true,
    });
    expect(settings.status).toBe(200);

    const eventKey = `cross-worker-disconnect-${randomUUID()}`;
    await db.insert(slackDeliveriesTable).values({
      workspaceId, eventKey: `${eventKey}-queued`, type: "test", status: "pending",
      channelId: "C123", payload: { text: "Queued delivery must be cancelled", blocks: [] },
      clientMessageId: randomUUID(),
    });

    const postStarted = deferred();
    const releasePost = deferred();
    let providerPostCount = 0;
    const gateServer = createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== "/post-started") {
        response.writeHead(404).end();
        return;
      }
      providerPostCount++;
      postStarted.resolve();
      await releasePost.promise;
      response.writeHead(204).end();
    });
    gateServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      gateServer.once("listening", resolve);
      gateServer.once("error", reject);
    });
    const gatePort = (gateServer.address() as AddressInfo).port;
    let worker: { child: ChildProcess; baseUrl: string } | undefined;
    let workerDelivery: Promise<Response> | undefined;
    let disconnect: Promise<Response> | undefined;
    let disconnectSettled = false;
    try {
      worker = await startSlackApiWorker(`http://127.0.0.1:${gatePort}`);
      workerDelivery = fetch(`${worker.baseUrl}/api/integrations/slack/test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, Origin: origin },
      });

      await postStarted.promise;
      const [inFlight] = await db.select().from(slackDeliveriesTable).where(and(
        eq(slackDeliveriesTable.workspaceId, workspaceId),
        sql`${slackDeliveriesTable.payload}->>'text' = ${"Vendors Eye is connected. Vendor change notifications will be delivered to this channel."}`,
      )).orderBy(desc(slackDeliveriesTable.id)).limit(1);
      expect(inFlight).toMatchObject({ status: "unknown", attemptCount: 1 });

      disconnect = api("/integrations/slack", adminToken, "DELETE")
        .finally(() => { disconnectSettled = true; });
      await waitForSlackIntegrationLockWait();
      expect(disconnectSettled).toBe(false);

      releasePost.resolve();
      const delivered = await workerDelivery;
      expect(delivered.status).toBe(200);
      expect(await delivered.json()).toMatchObject({
        status: "unknown",
        attemptCount: 1,
        failureReason: "Slack did not confirm delivery. Check the channel before sending again.",
      });
      const disconnected = await disconnect;
      expect(disconnected.status).toBe(200);
      expect(await disconnected.json()).toMatchObject({ status: "disconnected", teamName: null });
    } finally {
      releasePost.resolve();
      await workerDelivery?.catch(() => undefined);
      await disconnect?.catch(() => undefined);
      if (worker) await stopSlackApiWorker(worker.child);
      await new Promise<void>((resolve, reject) => gateServer.close(error => error ? reject(error) : resolve()));
    }

    const [storedIntegration] = await db.select().from(slackIntegrationsTable)
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
    expect(storedIntegration).toMatchObject({ status: "disconnected", encryptedToken: null, teamId: null });
    const [storedInFlight] = await db.select().from(slackDeliveriesTable).where(and(
      eq(slackDeliveriesTable.workspaceId, workspaceId),
      sql`${slackDeliveriesTable.payload}->>'text' = ${"Vendors Eye is connected. Vendor change notifications will be delivered to this channel."}`,
    )).orderBy(desc(slackDeliveriesTable.id)).limit(1);
    expect(storedInFlight).toMatchObject({
      status: "unknown",
      failureReason: "Slack did not confirm delivery. Check the channel before sending again.",
      attemptCount: 1,
    });
    const [queued] = await db.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.eventKey, `${eventKey}-queued`));
    expect(queued).toMatchObject({
      status: "cancelled",
      failureReason: "Slack disconnected before delivery.",
    });

    const postCount = slackPosts.length;
    const retry = await deliverSlackRecord(storedInFlight!.id, workspaceId);
    expect(retry).toMatchObject({ status: "unknown", attemptCount: 1 });
    expect(slackPosts).toHaveLength(postCount);
    expect(providerPostCount).toBe(1);
  });
});
