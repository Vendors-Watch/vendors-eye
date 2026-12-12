import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { changesTable, db, slackDeliveriesTable, slackIntegrationsTable, vendorsTable } from "@workspace/db";
import { decryptSlackToken, encryptSlackToken, isSlackConfigured, SlackError, slackApi } from "./slack-client";
import { buildSlackChangeMessage, buildSlackDigestMessage } from "./slack-messages";
import { hasWorkspaceFeature } from "./vendor-watch-entitlements";
import { logger } from "./logger";

type Integration = typeof slackIntegrationsTable.$inferSelect;
type Delivery = typeof slackDeliveriesTable.$inferSelect;
type SlackTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type SlackDeliveryCursor = { workspaceId: string; createdAt: string; id: number };
const SLACK_DELIVERY_HISTORY_PAGE_SIZE = 20;

function encodeSlackDeliveryCursor(cursor: SlackDeliveryCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeSlackDeliveryCursor(value: string, workspaceId: string): SlackDeliveryCursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const cursor = parsed as Record<string, unknown>;
    if (
      cursor.workspaceId !== workspaceId
      || !Number.isSafeInteger(cursor.id)
      || (cursor.id as number) <= 0
      || typeof cursor.createdAt !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.createdAt)
      || !Number.isFinite(Date.parse(cursor.createdAt))
    ) {
      return null;
    }
    return { workspaceId, createdAt: cursor.createdAt, id: cursor.id as number };
  } catch {
    return null;
  }
}

function slackDeliveryCursor(workspaceId: string, createdAt: string, id: number) {
  return encodeSlackDeliveryCursor({ workspaceId, createdAt, id });
}

async function requireSlackReauthorization(workspaceId: string, now = new Date()) {
  await db.update(slackIntegrationsTable).set({ status: "reauth_required", updatedAt: now })
    .where(and(eq(slackIntegrationsTable.workspaceId, workspaceId), eq(slackIntegrationsTable.status, "connected")));
}

// Called with the integration row locked. Slack refresh tokens are single-use;
// serialize refresh and persist both new tokens before releasing the lock.
export async function getSlackBotToken(integration: Integration, tx: SlackTransaction): Promise<string> {
  if (!integration.encryptedToken) throw new SlackError("invalid_auth");
  if (!integration.tokenExpiresAt || integration.tokenExpiresAt.getTime() > Date.now() + 120_000) {
    return decryptSlackToken(integration.encryptedToken, integration.workspaceId);
  }
  if (!integration.encryptedRefreshToken || !isSlackConfigured()) throw new SlackError("invalid_auth");
  const result = await slackApi<{
    ok: boolean; error?: string; access_token?: string; refresh_token?: string; expires_in?: number;
  }>("oauth.v2.access", null, {
    grant_type: "refresh_token",
    refresh_token: decryptSlackToken(integration.encryptedRefreshToken, `${integration.workspaceId}:refresh`),
    client_id: process.env.SLACK_CLIENT_ID!, client_secret: process.env.SLACK_CLIENT_SECRET!,
  });
  if (!result.access_token || !result.refresh_token || !result.expires_in || result.expires_in < 120) {
    throw new SlackError("invalid_auth");
  }
  try {
    await tx.update(slackIntegrationsTable).set({
      encryptedToken: encryptSlackToken(result.access_token, integration.workspaceId),
      encryptedRefreshToken: encryptSlackToken(result.refresh_token, `${integration.workspaceId}:refresh`),
      tokenExpiresAt: new Date(Date.now() + result.expires_in * 1000),
      updatedAt: new Date(),
    }).where(eq(slackIntegrationsTable.workspaceId, integration.workspaceId));
  } catch {
    // Slack has consumed the single-use refresh token. The new pair cannot be
    // recovered or safely requested again; abort this transaction and require
    // a fresh OAuth authorization rather than leaving the connection healthy.
    throw new SlackError("token_persistence_failed", "unknown");
  }
  return result.access_token;
}

export async function listWorkspaceSlackChannels(workspaceId: string) {
  try {
    const token = await db.transaction(async tx => {
      const [integration] = await tx.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, workspaceId)).for("update");
      if (integration?.status !== "connected") throw new SlackError("invalid_auth");
      return getSlackBotToken(integration, tx);
    });
    const { listSlackChannels } = await import("./slack-client");
    return await listSlackChannels(token);
  } catch (error) {
    if (error instanceof SlackError && ["invalid_auth", "token_revoked", "account_inactive", "missing_scope", "token_persistence_failed"].includes(error.code)) {
      await requireSlackReauthorization(workspaceId);
    }
    throw error;
  }
}

export function slackSeverityEnabled(integration: Integration, severity: string | null): boolean {
  switch (severity) {
    case "critical": return integration.criticalEnabled;
    case "high": return integration.highEnabled;
    case "medium": return integration.mediumEnabled;
    case "low": return integration.lowEnabled;
    default: return false;
  }
}

export function serializeSlackDelivery(delivery: Delivery) {
  return {
    id: delivery.id, type: delivery.type, status: delivery.status,
    channelId: delivery.channelId, channelName: delivery.channelName, attemptCount: delivery.attemptCount,
    failureReason: delivery.failureReason, createdAt: delivery.createdAt.toISOString(),
  };
}

export async function getSlackIntegration(workspaceId: string) {
  const [integration] = await db.select().from(slackIntegrationsTable).where(eq(slackIntegrationsTable.workspaceId, workspaceId));
  return integration ?? null;
}

export async function getSlackStatus(workspaceId: string, canManage: boolean) {
  const integration = await getSlackIntegration(workspaceId);
  const deliveryRows = await db.select({
    delivery: slackDeliveriesTable,
    cursorCreatedAt: sql<string>`to_char(${slackDeliveriesTable.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  }).from(slackDeliveriesTable)
    .where(eq(slackDeliveriesTable.workspaceId, workspaceId))
    .orderBy(desc(slackDeliveriesTable.createdAt), desc(slackDeliveriesTable.id)).limit(11);
  const latestDeliveries = deliveryRows.slice(0, 10);
  const lastLatestDelivery = latestDeliveries.at(-1);
  return {
    enabled: await hasWorkspaceFeature(workspaceId, "slack"),
    configured: isSlackConfigured(),
    canManage,
    status: integration?.status ?? "disconnected",
    teamName: integration?.teamName ?? null,
    channelId: integration?.channelId ?? null,
    channelName: integration?.channelName ?? null,
    criticalEnabled: integration?.criticalEnabled ?? true,
    highEnabled: integration?.highEnabled ?? true,
    mediumEnabled: integration?.mediumEnabled ?? false,
    lowEnabled: integration?.lowEnabled ?? false,
    weeklyDigestEnabled: integration?.weeklyDigestEnabled ?? true,
    deliveries: latestDeliveries.map(({ delivery }) => serializeSlackDelivery(delivery)),
    deliveriesNextCursor: deliveryRows.length > 10 && lastLatestDelivery
      ? slackDeliveryCursor(workspaceId, lastLatestDelivery.cursorCreatedAt, lastLatestDelivery.delivery.id)
      : null,
  };
}

export async function listSlackDeliveryHistory(workspaceId: string, cursorValue: string) {
  const cursor = decodeSlackDeliveryCursor(cursorValue, workspaceId);
  if (!cursor) return null;
  const rows = await db.select({
    delivery: slackDeliveriesTable,
    cursorCreatedAt: sql<string>`to_char(${slackDeliveriesTable.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  }).from(slackDeliveriesTable)
    .where(and(
      eq(slackDeliveriesTable.workspaceId, workspaceId),
      or(
        sql`${slackDeliveriesTable.createdAt} < ${cursor.createdAt}::timestamptz`,
        and(
          sql`${slackDeliveriesTable.createdAt} = ${cursor.createdAt}::timestamptz`,
          lt(slackDeliveriesTable.id, cursor.id),
        ),
      ),
    ))
    .orderBy(desc(slackDeliveriesTable.createdAt), desc(slackDeliveriesTable.id))
    .limit(SLACK_DELIVERY_HISTORY_PAGE_SIZE + 1);
  const page = rows.slice(0, SLACK_DELIVERY_HISTORY_PAGE_SIZE);
  const lastDelivery = page.at(-1);
  return {
    deliveries: page.map(({ delivery }) => serializeSlackDelivery(delivery)),
    nextCursor: rows.length > SLACK_DELIVERY_HISTORY_PAGE_SIZE && lastDelivery
      ? slackDeliveryCursor(workspaceId, lastDelivery.cursorCreatedAt, lastDelivery.delivery.id)
      : null,
  };
}

// Claim durably BEFORE contacting Slack. If the process dies after Slack
// accepted a message, the unknown claim remains and is never auto-replayed.
// Integration row locks serialize delivery with disconnect and settings updates across server processes.
export async function deliverSlackRecord(
  id: number,
  workspaceId: string,
  now = new Date(),
  options: { manualTestRetry?: boolean } = {},
) {
  const claimConditions = options.manualTestRetry
    ? [
      eq(slackDeliveriesTable.id, id),
      eq(slackDeliveriesTable.workspaceId, workspaceId),
      eq(slackDeliveriesTable.type, "test"),
      eq(slackDeliveriesTable.status, "failed"),
    ]
    : [
      eq(slackDeliveriesTable.id, id),
      eq(slackDeliveriesTable.workspaceId, workspaceId),
      inArray(slackDeliveriesTable.status, ["pending", "failed"]),
      lt(slackDeliveriesTable.attemptCount, 3),
      lte(slackDeliveriesTable.nextAttemptAt, now),
    ];
  const [claimed] = await db.update(slackDeliveriesTable).set({
    status: "unknown", updatedAt: now,
    attemptCount: sql`${slackDeliveriesTable.attemptCount} + 1`,
    failureReason: "Delivery started but Slack has not confirmed its outcome.",
  }).where(and(...claimConditions)).returning();
  if (!claimed) {
    const [existing] = await db.select().from(slackDeliveriesTable).where(and(eq(slackDeliveriesTable.id, id), eq(slackDeliveriesTable.workspaceId, workspaceId)));
    return existing;
  }
  try {
    return await db.transaction(async tx => {
    // Always lock integration before delivery, matching disconnect's ordering.
    const [integration] = await tx.select().from(slackIntegrationsTable)
      .where(eq(slackIntegrationsTable.workspaceId, workspaceId)).for("update");
    const [delivery] = await tx.select().from(slackDeliveriesTable)
      .where(eq(slackDeliveriesTable.id, id)).for("update");
    if (!delivery || delivery.status !== "unknown") return delivery;
    let eligible = Boolean(await hasWorkspaceFeature(workspaceId, "slack") && integration?.status === "connected"
      && integration.encryptedToken
      && (options.manualTestRetry
        ? delivery.type === "test"
        : integration.channelId === delivery.channelId));
    if (eligible && integration && delivery.type === "weekly_digest") eligible = integration.weeklyDigestEnabled;
    if (eligible && integration && delivery.changeId) {
      const [row] = await tx.select({ change: changesTable }).from(changesTable)
        .innerJoin(vendorsTable, eq(vendorsTable.id, changesTable.vendorId))
        .where(and(eq(changesTable.id, delivery.changeId), eq(vendorsTable.workspaceId, workspaceId)));
      eligible = Boolean(row?.change.analysisStatus === "complete" && slackSeverityEnabled(integration, row.change.severity));
    }
    if (!eligible || !integration?.encryptedToken) {
      const [cancelled] = await tx.update(slackDeliveriesTable).set({
        status: "cancelled", failureReason: "Delivery no longer eligible under the current Slack settings.", updatedAt: now,
      }).where(eq(slackDeliveriesTable.id, id)).returning();
      return cancelled;
    }
    try {
      const result = await slackApi<{ ok: boolean; error?: string; ts: string }>("chat.postMessage",
        await getSlackBotToken(integration, tx), {
          ...delivery.payload, channel: delivery.channelId, client_msg_id: delivery.clientMessageId,
          unfurl_links: false, unfurl_media: false,
        });
      if (!result.ts) throw new SlackError("unknown_outcome", "unknown");
      const [accepted] = await tx.update(slackDeliveriesTable).set({
        status: "accepted", providerMessageId: result.ts, failureReason: null, updatedAt: now,
      }).where(eq(slackDeliveriesTable.id, id)).returning();
      return accepted;
    } catch (error) {
      const failure = error instanceof SlackError ? error : new SlackError("unknown_outcome", "unknown");
      // A token-pair write failure aborts the transaction. Let it roll back
      // before changing connection state in a separate transaction below.
      if (failure.code === "token_persistence_failed") throw failure;
      if (["invalid_auth", "token_revoked", "account_inactive", "missing_scope"].includes(failure.code)) {
        await tx.update(slackIntegrationsTable).set({ status: "reauth_required", updatedAt: now })
          .where(eq(slackIntegrationsTable.workspaceId, workspaceId));
      }
      const [failed] = await tx.update(slackDeliveriesTable).set({
        status: failure.outcome === "unknown" ? "unknown" : "failed",
        failureReason: failure.message,
        nextAttemptAt: new Date(now.getTime() + Math.min(86_400, failure.retryAfterSeconds) * 1000),
        updatedAt: now,
      }).where(eq(slackDeliveriesTable.id, id)).returning();
      logger.warn({ workspaceId, deliveryId: id, code: failure.code, outcome: failure.outcome }, "Slack notification was not confirmed");
      return failed;
    }
    });
  } catch (error) {
    if (!(error instanceof SlackError) || error.code !== "token_persistence_failed") throw error;
    const recoveredAt = new Date();
    // The refresh transaction rolled back, so persist the recovery state only
    // after it releases its row lock. Never restore "connected" over a
    // concurrent disconnect.
    await requireSlackReauthorization(workspaceId, recoveredAt);
    const [failed] = await db.update(slackDeliveriesTable).set({
      status: "failed",
      failureReason: error.message,
      nextAttemptAt: recoveredAt,
      updatedAt: recoveredAt,
    }).where(and(
      eq(slackDeliveriesTable.id, id), eq(slackDeliveriesTable.workspaceId, workspaceId),
      eq(slackDeliveriesTable.status, "unknown"),
    )).returning();
    if (failed) return failed;
    const [current] = await db.select().from(slackDeliveriesTable)
      .where(and(eq(slackDeliveriesTable.id, id), eq(slackDeliveriesTable.workspaceId, workspaceId)));
    return current;
  }
}

export async function retrySlackTestDelivery(workspaceId: string, id: number) {
  const [delivery] = await db.select().from(slackDeliveriesTable).where(and(
    eq(slackDeliveriesTable.id, id),
    eq(slackDeliveriesTable.workspaceId, workspaceId),
  ));
  if (!delivery) return { outcome: "not_found" as const };
  if (delivery.type !== "test" || delivery.status !== "failed") {
    return { outcome: "not_ready" as const, delivery };
  }

  const integration = await getSlackIntegration(workspaceId);
  if (!await hasWorkspaceFeature(workspaceId, "slack") || integration?.status !== "connected" || !integration.encryptedToken) {
    return { outcome: "not_ready" as const, delivery };
  }

  const retried = await deliverSlackRecord(id, workspaceId, new Date(), { manualTestRetry: true });
  if (!retried || retried.attemptCount <= delivery.attemptCount) {
    return { outcome: "not_ready" as const, delivery: retried ?? delivery };
  }
  return { outcome: "retried" as const, delivery: retried };
}

async function createSlackDelivery(
  integration: Integration, type: Delivery["type"], eventKey: string,
  payload: Delivery["payload"], changeId: number | null = null, deliverNow = true,
) {
  if (!integration.channelId) throw new SlackError("channel_not_found");
  await db.insert(slackDeliveriesTable).values({
    workspaceId: integration.workspaceId, eventKey, type, payload, changeId,
    channelId: integration.channelId, channelName: integration.channelName, clientMessageId: randomUUID(),
  }).onConflictDoNothing();
  const [delivery] = await db.select().from(slackDeliveriesTable).where(and(
    eq(slackDeliveriesTable.workspaceId, integration.workspaceId), eq(slackDeliveriesTable.eventKey, eventKey),
    eq(slackDeliveriesTable.channelId, integration.channelId),
  ));
  if (!delivery) throw new Error("Slack delivery could not be recorded");
  return deliverNow ? deliverSlackRecord(delivery.id, integration.workspaceId) : delivery;
}

async function readyIntegration(workspaceId: string) {
  if (!await hasWorkspaceFeature(workspaceId, "slack")) return null;
  const integration = await getSlackIntegration(workspaceId);
  return integration?.status === "connected" && integration.channelId && integration.encryptedToken ? integration : null;
}

export async function sendSlackChangeAlert(changeId: number, background = false) {
  const [row] = await db.select({ change: changesTable, vendor: vendorsTable }).from(changesTable)
    .innerJoin(vendorsTable, eq(vendorsTable.id, changesTable.vendorId)).where(eq(changesTable.id, changeId));
  if (!row || row.change.analysisStatus !== "complete") return null;
  const integration = await readyIntegration(row.vendor.workspaceId);
  if (!integration || !slackSeverityEnabled(integration, row.change.severity)) return null;
  const delivery = await createSlackDelivery(integration, "change_alert", `change:${changeId}`,
    buildSlackChangeMessage(row.change, row.vendor.name, integration.appOrigin), changeId, !background);
  if (background && delivery && ["pending", "failed"].includes(delivery.status)) {
    // The outbox is already durable. Start an immediate attempt, but do not
    // make provider monitoring or AI analysis wait for Slack's network.
    void deliverSlackRecord(delivery.id, integration.workspaceId).catch(() => {
      logger.warn({ workspaceId: integration.workspaceId, deliveryId: delivery.id }, "Background Slack delivery could not finish");
    });
  }
  return delivery;
}

export async function sendSlackTest(workspaceId: string) {
  const integration = await readyIntegration(workspaceId);
  if (!integration) throw new SlackError("channel_not_found");
  return createSlackDelivery(integration, "test", `test:${randomUUID()}`, {
    text: "Vendors Eye is connected. Vendor change notifications will be delivered to this channel.",
    blocks: [{ type: "section", text: { type: "mrkdwn", text: "*Vendors Eye is connected*\nYour Slack notification channel is ready. This is a test message, not a vendor alert." } }],
  });
}

export async function sendSlackDigest(workspaceId: string, eventKey = `digest:manual:${randomUUID()}`) {
  const integration = await readyIntegration(workspaceId);
  if (!integration || !integration.weeklyDigestEnabled) return null;
  if (eventKey.startsWith("digest:weekly:")) {
    const [existing] = await db.select({ id: slackDeliveriesTable.id }).from(slackDeliveriesTable).where(and(
      eq(slackDeliveriesTable.workspaceId, workspaceId), eq(slackDeliveriesTable.eventKey, eventKey),
      eq(slackDeliveriesTable.channelId, integration.channelId!),
    ));
    if (existing) return deliverSlackRecord(existing.id, workspaceId);
  }
  const { getDigestSummary } = await import("./vendor-watch-notifications");
  const digest = await getDigestSummary(workspaceId);
  return createSlackDelivery(integration, "weekly_digest", eventKey, buildSlackDigestMessage(digest, integration.appOrigin));
}

export function slackWeekKey(now: Date): string {
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

export async function runSlackNotificationCycle(workspaceId: string, now: Date) {
  const due = await db.select({ id: slackDeliveriesTable.id }).from(slackDeliveriesTable).where(and(
    eq(slackDeliveriesTable.workspaceId, workspaceId), inArray(slackDeliveriesTable.status, ["pending", "failed"]),
    lt(slackDeliveriesTable.attemptCount, 3), lte(slackDeliveriesTable.nextAttemptAt, now),
  )).limit(20);
  for (const delivery of due) await deliverSlackRecord(delivery.id, workspaceId, now);
  const monday = new Date(`${slackWeekKey(now)}T09:00:00Z`);
  if (now >= monday) await sendSlackDigest(workspaceId, `digest:weekly:${slackWeekKey(now)}`);
}
