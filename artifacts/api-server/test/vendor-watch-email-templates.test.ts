import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  changeImpactsTable,
  changesTable,
  createDatabaseClient,
  db,
  analysisFallbackAlertStatesTable,
  notificationDeliveriesTable,
  notificationPreferencesTable,
  pool,
  serviceModelLifecycleReviewsTable,
  serviceVendorDependenciesTable,
  servicesTable,
  urgentAlertDeliveryRecoveriesTable,
  vendorWatchSubscriptionsTable,
  vendorWatchMembersTable,
  vendorWatchWorkspacesTable,
  vendorsTable,
} from "@workspace/db";
import {
  renderUrgentAlertEmail,
  renderWeeklyDigestEmail,
  type UrgentAlertEmailInput,
  type WeeklyDigestChange,
} from "../src/lib/vendor-watch-email-templates";
import {
  maybeSendScheduledWeeklyDigest,
  getDigestSummary,
  queueUrgentAlert,
  listAcceptedAlertHistoryRepairs,
  notifyRepeatedAnalysisFallback,
  retryNotificationDelivery,
  retryAcceptedAlertHistoryRepair,
  retryFailedNotificationDeliveries,
  runNotificationSchedulerCycle,
  sendWeeklyDigest,
} from "../src/lib/vendor-watch-notifications";
import { hasWorkspaceFeature } from "../src/lib/vendor-watch-entitlements";

const notificationProxy = vi.hoisted(() => vi.fn().mockResolvedValue(new Response(
  JSON.stringify({ id: "weekly-digest-test-message" }),
  { status: 200, headers: { "content-type": "application/json" } },
)));
const activeWorkspaceIdsMock = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/vendor-watch-workspaces", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/vendor-watch-workspaces")>();
  return {
    ...actual,
    getActiveWorkspaceIds: activeWorkspaceIdsMock,
  };
});

beforeAll(async () => {
  // Development PostgreSQL may not have applied the latest checked-in
  // migration. Bootstrap only the new column this suite needs.
  await db.execute(sql.raw(`
    ALTER TABLE IF EXISTS urgent_alert_delivery_recoveries
    ADD COLUMN IF NOT EXISTS history_repair_attempt_count integer NOT NULL DEFAULT 0
  `));
  await db.execute(sql.raw(`
    ALTER TABLE IF EXISTS notification_preferences
    ADD COLUMN IF NOT EXISTS analysis_fallback_alerts_enabled boolean NOT NULL DEFAULT false
  `));
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS analysis_fallback_alert_states (
      id serial PRIMARY KEY,
      workspace_id text NOT NULL REFERENCES vendor_watch_workspaces(id) ON DELETE CASCADE,
      provider text NOT NULL,
      fallback_count integer NOT NULL DEFAULT 0,
      window_started_at timestamp with time zone NOT NULL,
      last_fallback_at timestamp with time zone NOT NULL,
      last_notified_at timestamp with time zone,
      updated_at timestamp with time zone NOT NULL DEFAULT now()
    )
  `));
  await db.execute(sql.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS analysis_fallback_alert_states_workspace_provider_unique
    ON analysis_fallback_alert_states (workspace_id, provider)
  `));
  await db.execute(sql.raw(`
    ALTER TABLE analysis_fallback_alert_states
      ADD COLUMN IF NOT EXISTS retry_payload jsonb,
      ADD COLUMN IF NOT EXISTS retry_idempotency_key text,
      ADD COLUMN IF NOT EXISTS retry_attempt_count integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS retry_last_attempt_at timestamp with time zone
  `));
});

describe("repeated analysis fallback notices", () => {
  it("alerts once after three successful fallbacks and excludes provider errors", async () => {
    const workspaceId = `fallback-alert-${randomUUID()}`;
    notificationProxy.mockClear();
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Fallback alert workspace",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "fallback-admin@example.com",
      analysisFallbackAlertsEnabled: true,
    });

    try {
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      expect(notificationProxy).not.toHaveBeenCalled();
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });

      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const requestBody = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)) as {
        to: string[];
        subject: string;
        html: string;
        text: string;
      };
      expect(requestBody.to).toEqual(["fallback-admin@example.com"]);
      expect(requestBody.subject).toContain("Repeated analysis fallback");
      for (const body of [requestBody.html, requestBody.text]) {
        expect(body).toContain("Fallback alert workspace");
        expect(body).toContain("OpenAI");
        expect(body).not.toContain("provider response raw data");
        expect(body).not.toContain("private provider error");
      }
    } finally {
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("starts a fresh fallback count after the 24-hour window expires", async () => {
    const workspaceId = `fallback-alert-new-window-${randomUUID()}`;
    const expiredWindowStartedAt = new Date(Date.now() - 24 * 60 * 60_000 - 1_000);
    notificationProxy.mockReset().mockResolvedValue(new Response(
      JSON.stringify({ id: "fallback-alert-new-window-message" }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Fresh fallback window workspace",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "fresh-window@example.com",
      analysisFallbackAlertsEnabled: true,
    });
    await db.insert(analysisFallbackAlertStatesTable).values({
      workspaceId,
      provider: "openai",
      fallbackCount: 2,
      windowStartedAt: expiredWindowStartedAt,
      lastFallbackAt: expiredWindowStartedAt,
    });

    try {
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      const [firstFallbackState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(firstFallbackState?.fallbackCount).toBe(1);
      expect(firstFallbackState?.windowStartedAt.getTime()).toBeGreaterThan(
        expiredWindowStartedAt.getTime(),
      );
      expect(notificationProxy).not.toHaveBeenCalled();

      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      const [secondFallbackState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(secondFallbackState?.fallbackCount).toBe(2);
      expect(notificationProxy).not.toHaveBeenCalled();

      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      const [thirdFallbackState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(thirdFallbackState?.fallbackCount).toBe(3);
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body))).toMatchObject({
        to: ["fresh-window@example.com"],
        subject: expect.stringContaining("Repeated analysis fallback"),
      });
    } finally {
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("resets at the exact 24-hour cutoff but keeps the count just inside it", async () => {
    const exactBoundaryWorkspaceId = `fallback-alert-exact-boundary-${randomUUID()}`;
    const justInsideWorkspaceId = `fallback-alert-just-inside-${randomUUID()}`;
    const now = new Date("2026-11-19T12:00:00.000Z");
    const cutoff = new Date(now.getTime() - 24 * 60 * 60_000);
    const justInsideWindowStartedAt = new Date(cutoff.getTime() + 1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    notificationProxy.mockReset().mockResolvedValue(new Response(
      JSON.stringify({ id: "fallback-alert-boundary-unexpected-message" }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    try {
      await db.insert(vendorWatchWorkspacesTable).values([
        { id: exactBoundaryWorkspaceId, name: "Exact boundary workspace", createdBy: "test" },
        { id: justInsideWorkspaceId, name: "Just inside workspace", createdBy: "test" },
      ]);
      await db.insert(notificationPreferencesTable).values([
        {
          workspaceId: exactBoundaryWorkspaceId,
          notificationEmail: "exact-boundary@example.com",
          analysisFallbackAlertsEnabled: true,
        },
        {
          workspaceId: justInsideWorkspaceId,
          notificationEmail: "just-inside@example.com",
          analysisFallbackAlertsEnabled: true,
        },
      ]);
      await db.insert(analysisFallbackAlertStatesTable).values([
        {
          workspaceId: exactBoundaryWorkspaceId,
          provider: "openai",
          fallbackCount: 2,
          windowStartedAt: cutoff,
          lastFallbackAt: cutoff,
        },
        {
          workspaceId: justInsideWorkspaceId,
          provider: "openai",
          fallbackCount: 1,
          windowStartedAt: justInsideWindowStartedAt,
          lastFallbackAt: justInsideWindowStartedAt,
        },
      ]);

      await notifyRepeatedAnalysisFallback({
        workspaceId: exactBoundaryWorkspaceId,
        affectedProvider: "openai",
      });
      await notifyRepeatedAnalysisFallback({
        workspaceId: justInsideWorkspaceId,
        affectedProvider: "openai",
      });

      const states = await db.select().from(analysisFallbackAlertStatesTable)
        .where(inArray(analysisFallbackAlertStatesTable.workspaceId, [
          exactBoundaryWorkspaceId,
          justInsideWorkspaceId,
        ]));
      const exactBoundaryState = states.find((state) => state.workspaceId === exactBoundaryWorkspaceId);
      const justInsideState = states.find((state) => state.workspaceId === justInsideWorkspaceId);
      expect(exactBoundaryState?.fallbackCount).toBe(1);
      expect(exactBoundaryState?.windowStartedAt).toEqual(now);
      expect(justInsideState?.fallbackCount).toBe(2);
      expect(justInsideState?.windowStartedAt).toEqual(justInsideWindowStartedAt);
      expect(notificationProxy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(inArray(analysisFallbackAlertStatesTable.workspaceId, [
          exactBoundaryWorkspaceId,
          justInsideWorkspaceId,
        ]));
      await db.delete(notificationPreferencesTable)
        .where(inArray(notificationPreferencesTable.workspaceId, [
          exactBoundaryWorkspaceId,
          justInsideWorkspaceId,
        ]));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [
          exactBoundaryWorkspaceId,
          justInsideWorkspaceId,
        ]));
    }
  });

  it("retries a rejected alert on schedule with the same payload and idempotency key", async () => {
    const workspaceId = `fallback-alert-recovery-${randomUUID()}`;
    notificationProxy.mockReset()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ id: "fallback-alert-recovered-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Fallback recovery workspace",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "fallback-recovery@example.com",
      analysisFallbackAlertsEnabled: true,
    });
    await db.insert(analysisFallbackAlertStatesTable).values({
      workspaceId,
      provider: "openai",
      fallbackCount: 2,
      windowStartedAt: new Date(),
      lastFallbackAt: new Date(),
    });

    try {
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      const [rejectedState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(rejectedState?.lastNotifiedAt).toBeNull();
      expect(rejectedState).toMatchObject({
        retryAttemptCount: 1,
        retryIdempotencyKey: expect.any(String),
        retryPayload: {
          to: "fallback-recovery@example.com",
          subject: expect.stringContaining("Repeated analysis fallback"),
        },
      });
      const rejectedRequest = notificationProxy.mock.calls[0]![2]!;
      const rejectedIdempotencyKey = (rejectedRequest.headers as Record<string, string>)["Idempotency-Key"];
      const firstPayload = JSON.parse(String(rejectedRequest.body));

      await retryFailedNotificationDeliveries(
        workspaceId,
        new Date(rejectedState!.retryLastAttemptAt!.getTime() + 5 * 60_000),
      );
      const [acceptedState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(acceptedState?.lastNotifiedAt).toBeInstanceOf(Date);
      expect(acceptedState).toMatchObject({
        retryPayload: null,
        retryIdempotencyKey: null,
        retryAttemptCount: 0,
        retryLastAttemptAt: null,
      });

      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      expect(notificationProxy).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body))).toMatchObject({
        to: ["fallback-recovery@example.com"],
        subject: expect.stringContaining("Repeated analysis fallback"),
      });
      expect(JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body))).toEqual(firstPayload);
      expect(
        (notificationProxy.mock.calls[1]?.[2]?.headers as Record<string, string>)["Idempotency-Key"],
      ).toBe(rejectedIdempotencyKey);
    } finally {
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("recovers an accepted alert after its success record write fails", async () => {
    const workspaceId = `fallback-alert-accepted-recovery-${randomUUID()}`;
    const triggerName = `fail_fallback_alert_accept_${randomUUID().replaceAll("-", "")}`;
    const functionName = `${triggerName}_fn`;
    const acceptedByKey = new Map<string, string>();
    notificationProxy.mockReset().mockImplementation(async (_url, _init, request) => {
      const headers = request?.headers as Record<string, string>;
      const key = headers["Idempotency-Key"];
      let messageId = acceptedByKey.get(key);
      if (!messageId) {
        messageId = `fallback-accepted-${acceptedByKey.size + 1}`;
        acceptedByKey.set(key, messageId);
      }
      return new Response(JSON.stringify({ id: messageId }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Accepted fallback recovery workspace",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "fallback-accepted-recovery@example.com",
      analysisFallbackAlertsEnabled: true,
    });
    await db.insert(analysisFallbackAlertStatesTable).values({
      workspaceId,
      provider: "openai",
      fallbackCount: 2,
      windowStartedAt: new Date(),
      lastFallbackAt: new Date(),
    });

    try {
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.retry_payload IS NOT NULL AND NEW.retry_payload IS NULL THEN
            RAISE EXCEPTION 'forced fallback alert completion write failure';
          END IF;
          RETURN NEW;
        END;
        $$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON analysis_fallback_alert_states
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));

      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      const [pendingState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(pendingState).toMatchObject({
        retryAttemptCount: 1,
        retryIdempotencyKey: expect.any(String),
        retryPayload: {
          to: "fallback-accepted-recovery@example.com",
          subject: expect.stringContaining("Repeated analysis fallback"),
        },
      });
      expect(acceptedByKey.size).toBe(1);
      const firstRequest = notificationProxy.mock.calls[0]![2]!;
      const firstKey = (firstRequest.headers as Record<string, string>)["Idempotency-Key"];

      await db.execute(sql.raw(`DROP TRIGGER ${triggerName} ON analysis_fallback_alert_states`));
      await db.execute(sql.raw(`DROP FUNCTION ${functionName}()`));
      await retryFailedNotificationDeliveries(
        workspaceId,
        new Date(pendingState!.retryLastAttemptAt!.getTime() + 5 * 60_000),
      );

      expect(notificationProxy).toHaveBeenCalledTimes(2);
      expect(acceptedByKey.size).toBe(1);
      expect(
        (notificationProxy.mock.calls[1]?.[2]?.headers as Record<string, string>)["Idempotency-Key"],
      ).toBe(firstKey);
      expect(JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body))).toEqual(
        JSON.parse(String(firstRequest.body)),
      );
      const [recoveredState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(recoveredState).toMatchObject({
        retryPayload: null,
        retryIdempotencyKey: null,
        retryAttemptCount: 0,
        lastNotifiedAt: expect.any(Date),
      });
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON analysis_fallback_alert_states`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("stops after three definitive rejections and permits a later fallback event to try again", async () => {
    const workspaceId = `fallback-alert-retry-limit-${randomUUID()}`;
    notificationProxy.mockReset().mockResolvedValue(
      new Response("rate limited", { status: 429 }),
    );
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Fallback retry limit workspace",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "fallback-retry-limit@example.com",
      analysisFallbackAlertsEnabled: true,
    });
    await db.insert(analysisFallbackAlertStatesTable).values({
      workspaceId,
      provider: "openai",
      fallbackCount: 2,
      windowStartedAt: new Date(),
      lastFallbackAt: new Date(),
    });

    try {
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      let [state] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await retryFailedNotificationDeliveries(
        workspaceId,
        new Date(state!.retryLastAttemptAt!.getTime() + 5 * 60_000),
      );
      [state] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await retryFailedNotificationDeliveries(
        workspaceId,
        new Date(state!.retryLastAttemptAt!.getTime() + 5 * 60_000),
      );

      expect(notificationProxy).toHaveBeenCalledTimes(3);
      const [exhaustedState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(exhaustedState).toMatchObject({
        retryPayload: null,
        retryIdempotencyKey: null,
        retryAttemptCount: 0,
        retryLastAttemptAt: null,
        lastNotifiedAt: null,
      });
      await retryFailedNotificationDeliveries(
        workspaceId,
        new Date(exhaustedState!.lastFallbackAt.getTime() + 20 * 60_000),
      );
      expect(notificationProxy).toHaveBeenCalledTimes(3);

      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      expect(notificationProxy).toHaveBeenCalledTimes(4);
    } finally {
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps concurrent provider fallback counts and alerts independent", async () => {
    const workspaceId = `fallback-alert-provider-isolation-${randomUUID()}`;
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    const openAiWindowStartedAt = new Date(Date.now() - 3 * 60 * 60_000);
    const replicateWindowStartedAt = new Date(Date.now() - 7 * 60 * 60_000);

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Provider isolation fallback workspace",
        createdBy: "test",
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "fallback-provider-isolation@example.com",
        analysisFallbackAlertsEnabled: true,
      });
      await db.insert(analysisFallbackAlertStatesTable).values([
        {
          workspaceId,
          provider: "openai",
          fallbackCount: 1,
          windowStartedAt: openAiWindowStartedAt,
          lastFallbackAt: openAiWindowStartedAt,
        },
        {
          workspaceId,
          provider: "replicate",
          fallbackCount: 1,
          windowStartedAt: replicateWindowStartedAt,
          lastFallbackAt: replicateWindowStartedAt,
        },
      ]);

      notificationProxy.mockReset().mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "provider-isolation-fallback-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await Promise.all([
        notifyRepeatedAnalysisFallback(
          { workspaceId, affectedProvider: "openai" },
          firstInstance.db,
        ),
        notifyRepeatedAnalysisFallback(
          { workspaceId, affectedProvider: "replicate" },
          secondInstance.db,
        ),
      ]);

      let states = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(states).toHaveLength(2);
      expect(states).toEqual(expect.arrayContaining([
        expect.objectContaining({
          provider: "openai",
          fallbackCount: 2,
          windowStartedAt: openAiWindowStartedAt,
        }),
        expect.objectContaining({
          provider: "replicate",
          fallbackCount: 2,
          windowStartedAt: replicateWindowStartedAt,
        }),
      ]));
      expect(notificationProxy).not.toHaveBeenCalled();

      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const openAiAlert = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)) as {
        html: string;
        text: string;
      };
      expect(openAiAlert.html).toContain("OpenAI");
      expect(openAiAlert.text).toContain("OpenAI");
      expect(openAiAlert.html).not.toContain("Replicate");
      expect(openAiAlert.text).not.toContain("Replicate");

      states = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(states).toEqual(expect.arrayContaining([
        expect.objectContaining({ provider: "openai", fallbackCount: 3 }),
        expect.objectContaining({ provider: "replicate", fallbackCount: 2 }),
      ]));

      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "replicate" });
      expect(notificationProxy).toHaveBeenCalledTimes(2);
      const replicateAlert = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body)) as {
        html: string;
        text: string;
      };
      expect(replicateAlert.html).toContain("Replicate");
      expect(replicateAlert.text).toContain("Replicate");
      expect(replicateAlert.html).not.toContain("OpenAI");
      expect(replicateAlert.text).not.toContain("OpenAI");
    } finally {
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps each provider cooldown independent while suppressing its own repeats", async () => {
    const workspaceId = `fallback-alert-provider-cooldowns-${randomUUID()}`;
    const now = new Date();
    const recentNotificationAt = new Date(now.getTime() - 60 * 60_000);
    const windowStartedAt = new Date(now.getTime() - 2 * 60 * 60_000);
    notificationProxy.mockReset().mockResolvedValue(new Response(
      JSON.stringify({ id: "provider-cooldown-independent-message" }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Provider cooldown workspace",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "provider-cooldowns@example.com",
      analysisFallbackAlertsEnabled: true,
    });
    await db.insert(analysisFallbackAlertStatesTable).values([
      {
        workspaceId,
        provider: "openai",
        fallbackCount: 2,
        windowStartedAt,
        lastFallbackAt: windowStartedAt,
        lastNotifiedAt: recentNotificationAt,
      },
      {
        workspaceId,
        provider: "replicate",
        fallbackCount: 2,
        windowStartedAt,
        lastFallbackAt: windowStartedAt,
      },
    ]);

    try {
      // OpenAI's active cooldown must not suppress Replicate, and a second
      // Replicate event must still respect Replicate's newly started cooldown.
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "replicate" });
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "replicate" });
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)).text).toContain("Replicate");

      let states = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(states).toEqual(expect.arrayContaining([
        expect.objectContaining({ provider: "openai", lastNotifiedAt: recentNotificationAt }),
        expect.objectContaining({ provider: "replicate", fallbackCount: 4 }),
      ]));

      // Reverse the cooldown ownership to prove the behavior is symmetric.
      await db.update(analysisFallbackAlertStatesTable)
        .set({ fallbackCount: 2, lastNotifiedAt: null, lastFallbackAt: windowStartedAt })
        .where(and(
          eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId),
          eq(analysisFallbackAlertStatesTable.provider, "openai"),
        ));
      await db.update(analysisFallbackAlertStatesTable)
        .set({ fallbackCount: 2, lastNotifiedAt: recentNotificationAt, lastFallbackAt: windowStartedAt })
        .where(and(
          eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId),
          eq(analysisFallbackAlertStatesTable.provider, "replicate"),
        ));

      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      expect(notificationProxy).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body)).text).toContain("OpenAI");

      states = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(states).toEqual(expect.arrayContaining([
        expect.objectContaining({ provider: "openai", fallbackCount: 4 }),
        expect.objectContaining({ provider: "replicate", lastNotifiedAt: recentNotificationAt }),
      ]));
    } finally {
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("claims the threshold alert once across separate database pools and persists its cooldown", async () => {
    const workspaceId = `fallback-alert-concurrent-${randomUUID()}`;
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let releaseStateLock!: () => void;
    let signalStateLockHeld!: () => void;
    let heldStateLock: Promise<unknown> | undefined;
    let firstWorker: Promise<void> | undefined;
    let secondWorker: Promise<void> | undefined;
    const stateLockHeld = new Promise<void>((resolve) => {
      signalStateLockHeld = resolve;
    });
    const stateLockReleased = new Promise<void>((resolve) => {
      releaseStateLock = resolve;
    });

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Concurrent fallback alert workspace",
        createdBy: "test",
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "fallback-concurrent@example.com",
        analysisFallbackAlertsEnabled: true,
      });
      await db.insert(analysisFallbackAlertStatesTable).values({
        workspaceId,
        provider: "openai",
        fallbackCount: 2,
        windowStartedAt: new Date(),
        lastFallbackAt: new Date(),
      });

      heldStateLock = db.transaction(async (transaction) => {
        await transaction
          .select({ id: analysisFallbackAlertStatesTable.id })
          .from(analysisFallbackAlertStatesTable)
          .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId))
          .for("update");
        signalStateLockHeld();
        await stateLockReleased;
      });
      await stateLockHeld;

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "concurrent-fallback-alert-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      firstWorker = notifyRepeatedAnalysisFallback(
        { workspaceId, affectedProvider: "openai" },
        firstInstance.db,
      );
      secondWorker = notifyRepeatedAnalysisFallback(
        { workspaceId, affectedProvider: "openai" },
        secondInstance.db,
      );
      await waitForBlockedFallbackAlertWorkers(2);
      expect(notificationProxy).not.toHaveBeenCalled();

      releaseStateLock();
      await Promise.all([firstWorker, secondWorker]);

      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const alertRequest = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)) as {
        to: string[];
        text: string;
      };
      expect(alertRequest.to).toEqual(["fallback-concurrent@example.com"]);
      expect(alertRequest.text).toContain("Concurrent fallback alert workspace");
      expect(alertRequest.text).toContain("OpenAI");
      const [claimedState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(claimedState).toMatchObject({
        provider: "openai",
        fallbackCount: 4,
      });
      expect(claimedState?.lastNotifiedAt).toBeInstanceOf(Date);

      const cooldownStartedAt = claimedState!.lastNotifiedAt!;
      await notifyRepeatedAnalysisFallback(
        { workspaceId, affectedProvider: "openai" },
        secondInstance.db,
      );
      const [stateDuringCooldown] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      expect(stateDuringCooldown?.lastNotifiedAt).toEqual(cooldownStartedAt);
      expect(stateDuringCooldown?.fallbackCount).toBe(5);
    } finally {
      releaseStateLock?.();
      await heldStateLock?.catch(() => undefined);
      if (firstWorker || secondWorker) {
        await Promise.all([firstWorker, secondWorker].filter(Boolean));
      }
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("claims concurrent threshold alerts once per provider across separate database pools", async () => {
    const workspaceId = `fallback-alert-concurrent-providers-${randomUUID()}`;
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let releaseStateLock!: () => void;
    let signalStateLockHeld!: () => void;
    let heldStateLock: Promise<unknown> | undefined;
    let workers: Promise<void>[] = [];
    const stateLockHeld = new Promise<void>((resolve) => {
      signalStateLockHeld = resolve;
    });
    const stateLockReleased = new Promise<void>((resolve) => {
      releaseStateLock = resolve;
    });

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Concurrent provider fallback workspace",
        createdBy: "test",
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "fallback-concurrent-providers@example.com",
        analysisFallbackAlertsEnabled: true,
      });
      await db.insert(analysisFallbackAlertStatesTable).values([
        {
          workspaceId,
          provider: "openai",
          fallbackCount: 2,
          windowStartedAt: new Date(),
          lastFallbackAt: new Date(),
        },
        {
          workspaceId,
          provider: "replicate",
          fallbackCount: 2,
          windowStartedAt: new Date(),
          lastFallbackAt: new Date(),
        },
      ]);

      heldStateLock = db.transaction(async (transaction) => {
        await transaction
          .select({ id: analysisFallbackAlertStatesTable.id })
          .from(analysisFallbackAlertStatesTable)
          .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId))
          .for("update");
        signalStateLockHeld();
        await stateLockReleased;
      });
      await stateLockHeld;

      notificationProxy.mockReset().mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "concurrent-provider-fallback-alert-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      workers = [
        notifyRepeatedAnalysisFallback(
          { workspaceId, affectedProvider: "openai" },
          firstInstance.db,
        ),
        notifyRepeatedAnalysisFallback(
          { workspaceId, affectedProvider: "openai" },
          secondInstance.db,
        ),
        notifyRepeatedAnalysisFallback(
          { workspaceId, affectedProvider: "replicate" },
          firstInstance.db,
        ),
        notifyRepeatedAnalysisFallback(
          { workspaceId, affectedProvider: "replicate" },
          secondInstance.db,
        ),
      ];
      await waitForBlockedFallbackAlertWorkers(4);
      expect(notificationProxy).not.toHaveBeenCalled();

      releaseStateLock();
      await Promise.all(workers);

      expect(notificationProxy).toHaveBeenCalledTimes(2);
      const alerts = notificationProxy.mock.calls.map((call) => {
        const body = JSON.parse(String(call[2]?.body)) as { text: string };
        return body.text;
      });
      expect(alerts.filter((text) => text.includes("OpenAI"))).toHaveLength(1);
      expect(alerts.filter((text) => text.includes("Replicate"))).toHaveLength(1);
      expect(alerts.every((text) =>
        text.includes("Concurrent provider fallback workspace") &&
        !(text.includes("OpenAI") && text.includes("Replicate"))
      )).toBe(true);

      const states = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(states).toEqual(expect.arrayContaining([
        expect.objectContaining({
          provider: "openai",
          fallbackCount: 4,
          lastNotifiedAt: expect.any(Date),
          retryPayload: null,
        }),
        expect.objectContaining({
          provider: "replicate",
          fallbackCount: 4,
          lastNotifiedAt: expect.any(Date),
          retryPayload: null,
        }),
      ]));
    } finally {
      releaseStateLock?.();
      await heldStateLock?.catch(() => undefined);
      await Promise.all(workers);
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("resets a fallback window when concurrent workers unblock after expiry", async () => {
    const workspaceId = `fallback-alert-expiry-race-${randomUUID()}`;
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    const oldWindowStartedAt = new Date(Date.now() - 24 * 60 * 60_000 + 2_500);
    let releaseStateLock!: () => void;
    let signalStateLockHeld!: () => void;
    let heldStateLock: Promise<unknown> | undefined;
    let firstWorker: Promise<void> | undefined;
    let secondWorker: Promise<void> | undefined;
    const stateLockHeld = new Promise<void>((resolve) => {
      signalStateLockHeld = resolve;
    });
    const stateLockReleased = new Promise<void>((resolve) => {
      releaseStateLock = resolve;
    });

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Fallback expiry race workspace",
        createdBy: "test",
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "fallback-expiry-race@example.com",
        analysisFallbackAlertsEnabled: true,
      });
      await db.insert(analysisFallbackAlertStatesTable).values({
        workspaceId,
        provider: "openai",
        fallbackCount: 2,
        windowStartedAt: oldWindowStartedAt,
        lastFallbackAt: oldWindowStartedAt,
      });

      heldStateLock = db.transaction(async (transaction) => {
        await transaction
          .select({ id: analysisFallbackAlertStatesTable.id })
          .from(analysisFallbackAlertStatesTable)
          .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId))
          .for("update");
        signalStateLockHeld();
        await stateLockReleased;
      });
      await stateLockHeld;

      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "fallback-expiry-race-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      firstWorker = notifyRepeatedAnalysisFallback(
        { workspaceId, affectedProvider: "openai" },
        firstInstance.db,
      );
      secondWorker = notifyRepeatedAnalysisFallback(
        { workspaceId, affectedProvider: "openai" },
        secondInstance.db,
      );
      await waitForBlockedFallbackAlertWorkers(2);

      // Both calls begin before expiry. Keep their row lock blocked until the
      // stored window is expired, then require the workers to sample fresh time.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const unblockedAt = new Date();
      releaseStateLock();
      await Promise.all([firstWorker, secondWorker]);

      const [stateAfterConcurrentEvents] = await db.select()
        .from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(stateAfterConcurrentEvents?.fallbackCount).toBe(2);
      expect(stateAfterConcurrentEvents?.windowStartedAt.getTime()).toBeGreaterThanOrEqual(
        unblockedAt.getTime(),
      );
      expect(stateAfterConcurrentEvents?.lastFallbackAt.getTime()).toBeGreaterThanOrEqual(
        unblockedAt.getTime(),
      );
      expect(notificationProxy).not.toHaveBeenCalled();

      await notifyRepeatedAnalysisFallback(
        { workspaceId, affectedProvider: "openai" },
        secondInstance.db,
      );
      const [stateAtThreshold] = await db.select()
        .from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(stateAtThreshold?.fallbackCount).toBe(3);
      expect(notificationProxy).toHaveBeenCalledTimes(1);
    } finally {
      releaseStateLock();
      await heldStateLock?.catch(() => undefined);
      await Promise.allSettled([firstWorker, secondWorker].filter(
        (worker): worker is NonNullable<typeof worker> => worker !== undefined,
      ));
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("retries a saved fallback alert only once across separate database pools", async () => {
    const workspaceId = `fallback-alert-parallel-retry-${randomUUID()}`;
    const retryAt = new Date();
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    const savedPayload = {
      to: "fallback-original@example.com",
      subject: "Saved fallback alert",
      html: "<h1>Saved fallback alert</h1>",
      text: "The original fallback alert content.",
    };
    const savedIdempotencyKey = `fallback-retry-${randomUUID()}`;
    let releaseStateLock!: () => void;
    let signalStateLockHeld!: () => void;
    let heldStateLock: Promise<unknown> | undefined;
    let firstRetry: Promise<{ retried: number; skipped: number }> | undefined;
    let secondRetry: Promise<{ retried: number; skipped: number }> | undefined;
    let finishProviderRequest!: (response: Response) => void;
    let providerRequestStarted!: () => void;
    const providerResponse = new Promise<Response>((resolve) => {
      finishProviderRequest = resolve;
    });
    const providerStarted = new Promise<void>((resolve) => {
      providerRequestStarted = resolve;
    });
    const stateLockHeld = new Promise<void>((resolve) => {
      signalStateLockHeld = resolve;
    });
    const stateLockReleased = new Promise<void>((resolve) => {
      releaseStateLock = resolve;
    });

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Cross-pool fallback retry test",
        createdBy: "test",
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "fallback-current@example.com",
        analysisFallbackAlertsEnabled: true,
      });
      await db.insert(analysisFallbackAlertStatesTable).values({
        workspaceId,
        provider: "openai",
        fallbackCount: 3,
        windowStartedAt: new Date(retryAt.getTime() - 20 * 60_000),
        lastFallbackAt: new Date(retryAt.getTime() - 10 * 60_000),
        lastNotifiedAt: new Date(retryAt.getTime() - 10 * 60_000),
        retryPayload: savedPayload,
        retryIdempotencyKey: savedIdempotencyKey,
        retryAttemptCount: 1,
        retryLastAttemptAt: new Date(retryAt.getTime() - 10 * 60_000),
      });

      heldStateLock = db.transaction(async (transaction) => {
        await transaction
          .select({ id: analysisFallbackAlertStatesTable.id })
          .from(analysisFallbackAlertStatesTable)
          .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId))
          .for("update");
        signalStateLockHeld();
        await stateLockReleased;
      });
      await stateLockHeld;

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async () => {
        providerRequestStarted();
        return providerResponse;
      });
      firstRetry = retryFailedNotificationDeliveries(workspaceId, retryAt, firstInstance.db);
      secondRetry = retryFailedNotificationDeliveries(workspaceId, retryAt, secondInstance.db);
      await waitForBlockedFallbackAlertWorkers(2);

      releaseStateLock();
      await providerStarted;
      const losingWorkerResult = await Promise.race([
        secondRetry,
        new Promise<never>((_, reject) => {
          setTimeout(
            () => reject(new Error("The second fallback worker did not finish after the row claim")),
            15_000,
          );
        }),
      ]);
      expect(losingWorkerResult.retried).toBe(0);
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const providerRequest = notificationProxy.mock.calls[0]![2]!;
      expect(JSON.parse(String(providerRequest.body))).toMatchObject({
        to: [savedPayload.to],
        subject: savedPayload.subject,
        html: savedPayload.html,
        text: savedPayload.text,
      });
      expect((providerRequest.headers as Record<string, string>)["Idempotency-Key"])
        .toBe(savedIdempotencyKey);

      finishProviderRequest(new Response(
        JSON.stringify({ id: "parallel-fallback-retry-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      expect(await firstRetry).toEqual({ retried: 1, skipped: 0 });
      expect((await secondRetry).retried).toBe(0);
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const [acceptedState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(acceptedState).toMatchObject({
        lastNotifiedAt: retryAt,
        retryPayload: null,
        retryIdempotencyKey: null,
        retryAttemptCount: 0,
        retryLastAttemptAt: null,
      });
    } finally {
      releaseStateLock?.();
      await heldStateLock?.catch(() => undefined);
      finishProviderRequest?.(new Response(
        JSON.stringify({ id: "parallel-fallback-retry-cleanup" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await Promise.all([firstRetry, secondRetry].filter(Boolean));
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("keeps a saved fallback alert pending when alerts are disabled while its retry is blocked", async () => {
    const workspaceId = `fallback-alert-disabled-during-retry-${randomUUID()}`;
    const retryAt = new Date();
    const savedPayload = {
      to: "fallback-original@example.com",
      subject: "Saved fallback alert",
      html: "<h1>Saved fallback alert</h1>",
      text: "The original fallback alert content.",
    };
    const savedIdempotencyKey = `fallback-retry-${randomUUID()}`;
    let releaseStateLock!: () => void;
    let signalStateLockHeld!: () => void;
    let heldStateLock: Promise<unknown> | undefined;
    let retry: Promise<{ retried: number; skipped: number }> | undefined;
    const stateLockHeld = new Promise<void>((resolve) => {
      signalStateLockHeld = resolve;
    });
    const stateLockReleased = new Promise<void>((resolve) => {
      releaseStateLock = resolve;
    });

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Disabled fallback retry workspace",
        createdBy: "test",
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "fallback-current@example.com",
        analysisFallbackAlertsEnabled: true,
      });
      await db.insert(analysisFallbackAlertStatesTable).values({
        workspaceId,
        provider: "openai",
        fallbackCount: 3,
        windowStartedAt: new Date(retryAt.getTime() - 20 * 60_000),
        lastFallbackAt: new Date(retryAt.getTime() - 10 * 60_000),
        lastNotifiedAt: new Date(retryAt.getTime() - 10 * 60_000),
        retryPayload: savedPayload,
        retryIdempotencyKey: savedIdempotencyKey,
        retryAttemptCount: 1,
        retryLastAttemptAt: new Date(retryAt.getTime() - 10 * 60_000),
      });

      heldStateLock = db.transaction(async (transaction) => {
        await transaction
          .select({ id: analysisFallbackAlertStatesTable.id })
          .from(analysisFallbackAlertStatesTable)
          .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId))
          .for("update");
        signalStateLockHeld();
        await stateLockReleased;
      });
      await stateLockHeld;

      notificationProxy.mockClear();
      retry = retryFailedNotificationDeliveries(workspaceId, retryAt);
      await waitForBlockedFallbackAlertWorkers(1);
      expect(notificationProxy).not.toHaveBeenCalled();

      await db.update(notificationPreferencesTable)
        .set({ analysisFallbackAlertsEnabled: false })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      releaseStateLock();
      expect(await retry).toEqual({ retried: 0, skipped: 0 });
      retry = undefined;
      expect(notificationProxy).not.toHaveBeenCalled();

      const [pendingWhileDisabled] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(pendingWhileDisabled).toMatchObject({
        retryPayload: savedPayload,
        retryIdempotencyKey: savedIdempotencyKey,
        retryAttemptCount: 1,
        retryLastAttemptAt: new Date(retryAt.getTime() - 10 * 60_000),
      });

      await db.update(notificationPreferencesTable)
        .set({ analysisFallbackAlertsEnabled: true })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      notificationProxy.mockResolvedValueOnce(new Response(
        JSON.stringify({ id: "fallback-alert-after-opt-in" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await retryFailedNotificationDeliveries(workspaceId, retryAt);

      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const request = notificationProxy.mock.calls[0]![2]!;
      expect(JSON.parse(String(request.body))).toMatchObject({
        to: [savedPayload.to],
        subject: savedPayload.subject,
        html: savedPayload.html,
        text: savedPayload.text,
      });
      expect((request.headers as Record<string, string>)["Idempotency-Key"])
        .toBe(savedIdempotencyKey);
      const [sentState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(sentState).toMatchObject({
        retryPayload: null,
        retryIdempotencyKey: null,
        retryAttemptCount: 0,
        retryLastAttemptAt: null,
      });
    } finally {
      releaseStateLock?.();
      await heldStateLock?.catch(() => undefined);
      await retry?.catch(() => undefined);
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("rechecks first-time alert preferences after waiting for the fallback state lock", async () => {
    const workspaceId = `fallback-alert-disabled-during-first-send-${randomUUID()}`;
    let releaseStateLock!: () => void;
    let signalStateLockHeld!: () => void;
    let heldStateLock: Promise<unknown> | undefined;
    let firstAlert: Promise<void> | undefined;
    const stateLockHeld = new Promise<void>((resolve) => {
      signalStateLockHeld = resolve;
    });
    const stateLockReleased = new Promise<void>((resolve) => {
      releaseStateLock = resolve;
    });

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Disabled first-send fallback workspace",
        createdBy: "test",
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "fallback-first-send@example.com",
        analysisFallbackAlertsEnabled: true,
      });
      await db.insert(analysisFallbackAlertStatesTable).values({
        workspaceId,
        provider: "openai",
        fallbackCount: 2,
        windowStartedAt: new Date(),
        lastFallbackAt: new Date(),
      });

      heldStateLock = db.transaction(async (transaction) => {
        await transaction
          .select({ id: analysisFallbackAlertStatesTable.id })
          .from(analysisFallbackAlertStatesTable)
          .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId))
          .for("update");
        signalStateLockHeld();
        await stateLockReleased;
      });
      await stateLockHeld;

      notificationProxy.mockClear();
      firstAlert = notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });
      await waitForBlockedFallbackAlertWorkers(1);
      expect(notificationProxy).not.toHaveBeenCalled();

      await db.update(notificationPreferencesTable)
        .set({ analysisFallbackAlertsEnabled: false })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      releaseStateLock();
      await firstAlert;
      firstAlert = undefined;

      const [stateWhileDisabled] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(stateWhileDisabled).toMatchObject({
        fallbackCount: 3,
        lastNotifiedAt: null,
        retryPayload: null,
        retryIdempotencyKey: null,
        retryAttemptCount: 0,
        retryLastAttemptAt: null,
      });
      expect(notificationProxy).not.toHaveBeenCalled();

      await db.update(notificationPreferencesTable)
        .set({
          analysisFallbackAlertsEnabled: true,
          notificationEmail: "fallback-enabled-again@example.com",
        })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      const [enabledPreferences] = await db.select().from(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      expect(enabledPreferences).toMatchObject({
        analysisFallbackAlertsEnabled: true,
        notificationEmail: "fallback-enabled-again@example.com",
      });
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "fallback-first-send-after-opt-in" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "openai" });

      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const [stateAfterReenabledEvent] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      expect(stateAfterReenabledEvent).toMatchObject({
        fallbackCount: 4,
        retryPayload: null,
        retryIdempotencyKey: null,
        retryAttemptCount: 0,
        retryLastAttemptAt: null,
      });
      expect(stateAfterReenabledEvent?.lastNotifiedAt).toBeInstanceOf(Date);
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body))).toMatchObject({
        to: ["fallback-enabled-again@example.com"],
        subject: expect.stringContaining("Repeated analysis fallback"),
      });
    } finally {
      releaseStateLock?.();
      await heldStateLock?.catch(() => undefined);
      await firstAlert?.catch(() => undefined);
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("sends again after the 24-hour cooldown but suppresses alerts within it", async () => {
    const expiredWorkspaceId = `fallback-alert-expired-${randomUUID()}`;
    const activeWorkspaceId = `fallback-alert-active-${randomUUID()}`;
    const now = new Date();
    const expiredNotificationAt = new Date(now.getTime() - 24 * 60 * 60_000 - 1_000);
    const activeNotificationAt = new Date(now.getTime() - 23 * 60 * 60_000);
    notificationProxy.mockReset().mockResolvedValue(new Response(
      JSON.stringify({ id: "fallback-cooldown-resumed-alert" }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    await db.insert(vendorWatchWorkspacesTable).values([
      { id: expiredWorkspaceId, name: "Expired cooldown workspace", createdBy: "test" },
      { id: activeWorkspaceId, name: "Active cooldown workspace", createdBy: "test" },
    ]);
    await db.insert(notificationPreferencesTable).values([
      {
        workspaceId: expiredWorkspaceId,
        notificationEmail: "expired-cooldown@example.com",
        analysisFallbackAlertsEnabled: true,
      },
      {
        workspaceId: activeWorkspaceId,
        notificationEmail: "active-cooldown@example.com",
        analysisFallbackAlertsEnabled: true,
      },
    ]);
    await db.insert(analysisFallbackAlertStatesTable).values([
      {
        workspaceId: expiredWorkspaceId,
        provider: "openai",
        fallbackCount: 2,
        windowStartedAt: now,
        lastFallbackAt: now,
        lastNotifiedAt: expiredNotificationAt,
      },
      {
        workspaceId: activeWorkspaceId,
        provider: "openai",
        fallbackCount: 2,
        windowStartedAt: now,
        lastFallbackAt: now,
        lastNotifiedAt: activeNotificationAt,
      },
    ]);

    try {
      await notifyRepeatedAnalysisFallback({
        workspaceId: expiredWorkspaceId,
        affectedProvider: "openai",
      });
      await notifyRepeatedAnalysisFallback({
        workspaceId: activeWorkspaceId,
        affectedProvider: "openai",
      });

      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const requestBody = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)) as {
        to: string[];
        text: string;
      };
      expect(requestBody.to).toEqual(["expired-cooldown@example.com"]);
      expect(requestBody.text).toContain("Expired cooldown workspace");

      const [expiredState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, expiredWorkspaceId));
      expect(expiredState?.fallbackCount).toBe(3);
      expect(expiredState?.lastNotifiedAt?.getTime()).toBeGreaterThan(expiredNotificationAt.getTime());

      const [activeState] = await db.select().from(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, activeWorkspaceId));
      expect(activeState?.fallbackCount).toBe(3);
      expect(activeState?.lastNotifiedAt).toEqual(activeNotificationAt);
    } finally {
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(inArray(analysisFallbackAlertStatesTable.workspaceId, [expiredWorkspaceId, activeWorkspaceId]));
      await db.delete(notificationPreferencesTable)
        .where(inArray(notificationPreferencesTable.workspaceId, [expiredWorkspaceId, activeWorkspaceId]));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [expiredWorkspaceId, activeWorkspaceId]));
    }
  });

  it("keeps opted-out and failed email delivery from blocking analysis", async () => {
    const workspaceId = `fallback-alert-optout-${randomUUID()}`;
    notificationProxy.mockReset().mockRejectedValue(new Error("private provider error"));
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Fallback opt-out workspace",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "fallback-optout@example.com",
      analysisFallbackAlertsEnabled: false,
    });

    try {
      await expect(notifyRepeatedAnalysisFallback({
        workspaceId,
        affectedProvider: "replicate",
      })).resolves.toBeUndefined();
      expect(notificationProxy).not.toHaveBeenCalled();
      await db.update(notificationPreferencesTable)
        .set({ analysisFallbackAlertsEnabled: true })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "replicate" });
      await notifyRepeatedAnalysisFallback({ workspaceId, affectedProvider: "replicate" });
      await expect(notifyRepeatedAnalysisFallback({
        workspaceId,
        affectedProvider: "replicate",
      })).resolves.toBeUndefined();
      expect(notificationProxy).toHaveBeenCalledTimes(1);
    } finally {
      notificationProxy.mockReset().mockResolvedValue(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await db.delete(analysisFallbackAlertStatesTable)
        .where(eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });
});

async function waitForBlockedDigestPreferenceLock(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await db.execute(sql`
      select count(*)::int as count
      from pg_stat_activity
      where wait_event_type = 'Lock'
        and query ilike '%notification_preferences%'
        and query ilike '%for update%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for a digest send to lock notification preferences");
}

async function waitForBlockedNotificationDeliveryLock(expectedCount = 1): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await db.execute(sql`
      select count(distinct activity.pid)::int as count
      from pg_locks as lock
      join pg_stat_activity as activity on activity.pid = lock.pid
      where not lock.granted
        and activity.wait_event_type = 'Lock'
        and activity.query ilike '%notification_deliveries%'
        and activity.query ilike '%for update%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const activity = await db.execute(sql`
    select pid, state, wait_event_type, wait_event, query
    from pg_stat_activity
    where query ilike '%notification_deliveries%'
      and query ilike '%for update%'
    order by pid
  `);
  throw new Error(
    `Timed out waiting for a notification retry to lock the delivery: ${JSON.stringify(activity.rows)}`,
  );
}

async function waitForBlockedUrgentAlertRecoveryLocks(expectedCount: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await db.execute(sql`
      select count(distinct activity.pid)::int as count
      from pg_locks as lock
      join pg_stat_activity as activity on activity.pid = lock.pid
      where not lock.granted
        and activity.datname = current_database()
        and activity.pid <> pg_backend_pid()
        and activity.wait_event_type = 'Lock'
        and activity.query ilike '%urgent_alert_delivery_recoveries%'
        and activity.query ilike '%for update%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const activity = await db.execute(sql`
    select pid, state, wait_event_type, wait_event, query
    from pg_stat_activity
    where query ilike '%urgent_alert_delivery_recoveries%'
      and query ilike '%for update%'
    order by pid
  `);
  throw new Error(
    `Timed out waiting for ${expectedCount} urgent alert recovery workers to block: ${JSON.stringify(activity.rows)}`,
  );
}

async function waitForBlockedUrgentAlertLock(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await db.execute(sql`
      select count(distinct activity.pid)::int as count
      from pg_locks as lock
      join pg_stat_activity as activity on activity.pid = lock.pid
      where not lock.granted
        and lock.locktype = 'advisory'
        and activity.datname = current_database()
        and activity.pid <> pg_backend_pid()
        and activity.wait_event_type = 'Lock'
        and activity.query ilike '%pg_advisory_xact_lock%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const activity = await db.execute(sql`
    select pid, state, wait_event_type, wait_event, query
    from pg_stat_activity
    where query ilike '%pg_advisory_xact_lock%'
    order by pid
  `);
  throw new Error(
    `Timed out waiting for a first urgent alert to acquire the advisory lock: ${JSON.stringify(activity.rows)}`,
  );
}

async function waitForBlockedFallbackAlertWorkers(expectedCount: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await db.execute(sql`
      select count(distinct activity.pid)::int as count
      from pg_locks as lock
      join pg_stat_activity as activity on activity.pid = lock.pid
      where not lock.granted
        and activity.datname = current_database()
        and activity.pid <> pg_backend_pid()
        and activity.wait_event_type = 'Lock'
        and activity.query ilike '%analysis_fallback_alert_states%'
    `);
    const row = result.rows[0] as { count?: number | string } | undefined;
    if (Number(row?.count) >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const activity = await db.execute(sql`
    select pid, state, wait_event_type, wait_event, query
    from pg_stat_activity
    where query ilike '%analysis_fallback_alert_states%'
    order by pid
  `);
  throw new Error(
    `Timed out waiting for ${expectedCount} fallback alert workers to block: ${JSON.stringify(activity.rows)}`,
  );
}

function databaseThatDisablesDigestsAfterPreferenceRead(workspaceId: string): typeof db {
  let settingsChanged = false;
  const wrapQuery = (query: object, isPreferenceRead = false): object =>
    new Proxy(query, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property === "then" && isPreferenceRead && typeof value === "function") {
          return (
            resolve?: (result: unknown) => unknown,
            reject?: (reason: unknown) => unknown,
          ) => value.call(target, async (result: unknown) => {
            if (!settingsChanged) {
              settingsChanged = true;
              await db.update(notificationPreferencesTable)
                .set({ weeklyDigestEnabled: false })
                .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
            }
            return resolve ? resolve(result) : result;
          }, reject);
        }
        if (typeof value === "function") {
          return (...args: unknown[]) => wrapQuery(
            value.apply(target, args) as object,
            isPreferenceRead
              || (property === "from" && args[0] === notificationPreferencesTable),
          );
        }
        return value;
      },
    });

  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "select") return Reflect.get(target, property, receiver);
      const select = Reflect.get(target, property, target) as (...args: unknown[]) => object;
      return (...args: unknown[]) => wrapQuery(select.call(target, ...args));
    },
  });
}

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy = notificationProxy;
  },
}));

const urgent: UrgentAlertEmailInput = {
  workspaceName: "Acme engineering",
  vendorName: "Example AI",
  title: "Standard model retires on 30 November",
  summary: "The standard endpoint is being retired; the replacement uses a new model identifier.",
  whyItMatters: "Production integrations must change their model identifier before retirement.",
  recommendation: "Assign an integration owner and test the replacement in staging.",
  score: 88,
  threshold: 75,
  effectiveDate: "2026-11-30",
  detectedAt: new Date("2026-10-02T09:15:00Z"),
  severity: "high",
  confidence: 91,
  category: "deprecation",
  impactedAreas: ["API integrations", "Release planning"],
  evidenceUrl: "https://example.com/changelog?release=2026&source=email",
};

const digestChange = (overrides: Partial<WeeklyDigestChange> = {}): WeeklyDigestChange => ({
  id: 1,
  vendorName: urgent.vendorName,
  title: urgent.title,
  summary: urgent.summary,
  category: urgent.category,
  severity: urgent.severity,
  score: urgent.score,
  effectiveDate: urgent.effectiveDate,
  confidence: urgent.confidence,
  analysisStatus: "complete",
  modelId: null,
  recommendation: urgent.recommendation,
  evidenceUrl: urgent.evidenceUrl,
  ...overrides,
});

function expectPasteReadyModelId(email: { html: string; text: string }, modelId: string) {
  expect(email.html).toContain(modelId);
  expect(email.html).not.toMatch(/[\u200B\u200C\u200D\u2060\uFEFF]|&#(?:8203|x0*200b);/i);
  expect(email.text).toContain(`Model ID: ${modelId}`);
}

function darkModeStyle(html: string, selector: string, property: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rule = html.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  expect(rule, `expected a dark-mode rule for ${selector}`).not.toBeNull();
  const value = rule?.[1]?.match(new RegExp(`(?:^|;)\\s*${property}:([^;]+)`))?.[1]?.replace(/\s*!important$/, "");
  expect(value, `expected ${property} in the ${selector} dark-mode rule`).toBeTruthy();
  return value!;
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const channels = hex.match(/[a-f\d]{2}/gi)!.map((channel) => {
      const value = Number.parseInt(channel, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function expectDarkModeContrast(
  html: string,
  foregroundSelector: string,
  backgroundSelector: string,
) {
  const foreground = darkModeStyle(html, foregroundSelector, "color");
  const background = darkModeStyle(html, backgroundSelector, "background-color");
  expect(contrastRatio(foreground, background), `${foregroundSelector} on ${backgroundSelector}`).toBeGreaterThanOrEqual(4.5);
}


describe("decision-brief email templates", () => {
  it("keeps urgent alerts and digests readable with Gmail and Outlook dark-mode overrides", () => {
    const emails = [
      renderUrgentAlertEmail(urgent),
      renderWeeklyDigestEmail({
        workspaceName: urgent.workspaceName,
        generatedAt: urgent.detectedAt,
        unresolvedCount: 3,
        upcomingCount: 1,
        changes: [
          digestChange(),
          digestChange({ id: 2, analysisStatus: "pending", score: null }),
          digestChange({ id: 3, analysisStatus: "failed", score: null }),
        ],
      }),
    ];

    for (const email of emails) {
      expect(email.html).toContain('<meta name="color-scheme" content="light dark">');
      expect(email.html).toContain('<meta name="supported-color-schemes" content="light dark">');
      expect(email.html).toContain("@media (prefers-color-scheme:dark)");
      expect(email.html).toContain("[data-ogsc] .ve-ink{");
      for (const selector of [
        ".ve-ink", ".ve-muted", ".ve-pill", ".ve-pill-vendor", ".ve-pill-gold",
        ".ve-action", ".ve-link", ".ve-button", ".ve-failed", ".ve-pending",
      ]) {
        expect(darkModeStyle(email.html, selector, selector === ".ve-action" ? "background-color" : selector === ".ve-link" || selector === ".ve-ink" || selector === ".ve-muted" ? "color" : "background-color"))
          .toBeTruthy();
      }
    }

    const html = emails[0].html;
    for (const className of ["ve-ink", "ve-muted", "ve-pill-vendor", "ve-pill-gold", "ve-action", "ve-button"]) {
      expect(html).toContain(`class="${className}"`);
    }
    for (const background of [".ve-page", ".ve-card"]) {
      expectDarkModeContrast(html, ".ve-ink", background);
      expectDarkModeContrast(html, ".ve-muted", background);
    }
    expectDarkModeContrast(html, ".ve-header-brand", ".ve-header");
    expectDarkModeContrast(html, ".ve-header-accent", ".ve-header");
    expectDarkModeContrast(html, ".ve-pill-vendor", ".ve-pill-vendor");
    expectDarkModeContrast(html, ".ve-pill-gold", ".ve-pill-gold");
    expectDarkModeContrast(html, ".ve-pill-neutral", ".ve-pill-neutral");
    expectDarkModeContrast(html, ".ve-pill", ".ve-pill");
    expectDarkModeContrast(html, ".ve-action-accent", ".ve-action");
    expectDarkModeContrast(html, ".ve-link", ".ve-card");
    expectDarkModeContrast(html, ".ve-button a", ".ve-button");
    expectDarkModeContrast(html, ".ve-header-muted", ".ve-header");

    const digestHtml = emails[1].html;
    for (const className of ["ve-link", "ve-failed", "ve-pending", "ve-count-green"]) {
      expect(digestHtml).toContain(`class="${className}"`);
    }
    expectDarkModeContrast(digestHtml, ".ve-failed", ".ve-failed");
    expectDarkModeContrast(digestHtml, ".ve-pending", ".ve-pending");
    expectDarkModeContrast(digestHtml, ".ve-pill-red", ".ve-pill-red");
    expectDarkModeContrast(digestHtml, ".ve-pill-neutral", ".ve-pill-neutral");
    expectDarkModeContrast(digestHtml, ".ve-link", ".ve-card");
    expectDarkModeContrast(digestHtml, ".ve-ink", ".ve-count-green");
  });

  it("stacks weekly digest totals in narrow phone inboxes", () => {
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName,
      generatedAt: urgent.detectedAt,
      unresolvedCount: 123,
      upcomingCount: 45,
      changes: [digestChange()],
    });
    const styles = email.html.match(/<style type="text\/css">([\s\S]*?)<\/style>/)?.[1] ?? "";

    expect(styles).toContain("@media screen and (min-width:481px)");
    expect(styles).toContain(".ve-digest-total{display:table-cell!important;width:50%!important;padding:0 6px 0 0!important}");
    expect(styles).toContain(".ve-digest-total-last{padding:0 0 0 6px!important}");
    expect(email.html.match(/<td class="ve-digest-total(?: ve-digest-total-last)?" style="display:block;width:100%;padding:/g)).toHaveLength(2);
    expect(email.html).toContain(">123</span><br><span");
    expect(email.html).toContain(">45</span><br><span");
    expect(email.html).toContain("unresolved changes");
    expect(email.html).toContain("with upcoming effective dates");
  });

  it("shows identified model IDs without adding copied break characters", () => {
    const modelId = `claude-sonnet-${"x".repeat(100)}`;
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName,
      generatedAt: urgent.detectedAt,
      unresolvedCount: 2,
      upcomingCount: 0,
      changes: [
        digestChange({ modelId }),
        digestChange({ id: 2, title: "Generic provider update", modelId: null }),
      ],
    });

    expect(email.html).toContain(`Model ID:</strong> <span`);
    expectPasteReadyModelId(email, modelId);
    expect(email.html).toContain("display:inline-block;max-width:100%");
    expect(email.html).toContain("word-break:break-all");
    expect(email.html).toContain("word-wrap:break-word");
    expect(email.html).toContain("overflow-wrap:anywhere");
    expect(email.text).toContain(`Model ID: ${modelId}`);
    expect(email.text.split(/\r?\n/)).toContain(`   Model ID: ${modelId}`);
    expect(email.html.match(/Model ID:/g)).toHaveLength(1);
    expect(email.text.match(/Model ID:/g)).toHaveLength(1);
  });

  it("keeps each analyzed model ID beside its change after impact sorting", () => {
    const lowerModelId = `provider-model-lower-${"a".repeat(80)}`;
    const highestModelId = `provider-model-highest-${"b".repeat(80)}`;
    const middleModelId = `provider-model-middle-${"c".repeat(80)}`;
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName,
      generatedAt: urgent.detectedAt,
      unresolvedCount: 3,
      upcomingCount: 0,
      changes: [
        digestChange({
          id: 21,
          title: "Lower impact model update",
          score: 34,
          modelId: lowerModelId,
        }),
        digestChange({
          id: 22,
          title: "Highest impact model retirement",
          score: 96,
          modelId: highestModelId,
        }),
        digestChange({
          id: 23,
          title: "Middle impact model update",
          score: 68,
          modelId: middleModelId,
        }),
      ],
    });

    const numberedEntries = email.text.split(/(?=^\d+\. )/m).filter((entry) => /^\d+\. /.test(entry));
    expect(numberedEntries).toHaveLength(3);
    expect(numberedEntries.map((entry) => entry.split("\n")[0])).toEqual([
      "1. Example AI: Highest impact model retirement",
      "2. Example AI: Middle impact model update",
      "3. Example AI: Lower impact model update",
    ]);
    expect(numberedEntries[0]).toContain(`Model ID: ${highestModelId}`);
    expect(numberedEntries[0]).toContain("Impact: 96/100");
    expect(numberedEntries[1]).toContain(`Model ID: ${middleModelId}`);
    expect(numberedEntries[1]).toContain("Impact: 68/100");
    expect(numberedEntries[2]).toContain(`Model ID: ${lowerModelId}`);
    expect(numberedEntries[2]).toContain("Impact: 34/100");

    const htmlCards = [...email.html.matchAll(
      /<td class="ve-change-card [^"]*"[\s\S]*?<\/td><\/tr><\/table>/g,
    )].map(([card]) => card);
    expect(htmlCards).toHaveLength(3);
    for (const [index, [title, modelId, score]] of [
      ["Highest impact model retirement", highestModelId, 96],
      ["Middle impact model update", middleModelId, 68],
      ["Lower impact model update", lowerModelId, 34],
    ].entries()) {
      expect(htmlCards[index]).toContain(title);
      expect(htmlCards[index]).toContain(`Impact ${score}/100`);
      expect(htmlCards[index]).toContain(modelId);
    }
  });

  it("keeps each sorted HTML digest card's details with its analysis status", () => {
    const completedModelId = `provider-model-completed-${"c".repeat(80)}`;
    const pendingModelId = `provider-model-pending-${"p".repeat(80)}`;
    const failedModelId = `provider-model-failed-${"f".repeat(80)}`;
    const completedSummary = "Completed-only analyzed summary.";
    const completedRecommendation = "Completed-only rollout recommendation.";
    const pendingSummary = "Pending-only unanalyzed summary must not appear.";
    const pendingRecommendation = "Pending-only recommendation must not appear.";
    const failedSummary = "Failed-only unanalyzed summary must not appear.";
    const failedRecommendation = "Failed-only recommendation must not appear.";
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName,
      generatedAt: urgent.detectedAt,
      unresolvedCount: 3,
      upcomingCount: 0,
      changes: [
        digestChange({
          id: 31,
          title: "Failed analysis model update",
          analysisStatus: "failed",
          score: null,
          modelId: failedModelId,
          summary: failedSummary,
          recommendation: failedRecommendation,
        }),
        digestChange({
          id: 32,
          title: "Pending analysis model update",
          analysisStatus: "pending",
          score: null,
          modelId: pendingModelId,
          summary: pendingSummary,
          recommendation: pendingRecommendation,
        }),
        digestChange({
          id: 33,
          title: "Completed analysis model update",
          analysisStatus: "complete",
          modelId: completedModelId,
          summary: completedSummary,
          recommendation: completedRecommendation,
        }),
      ],
    });

    const htmlCards = [...email.html.matchAll(
      /<td class="ve-change-card [^"]*"[\s\S]*?<\/td><\/tr><\/table>/g,
    )].map(([card]) => card);
    expect(htmlCards).toHaveLength(3);

    const cardDetails = [
      {
        title: "Completed analysis model update",
        modelId: completedModelId,
        ownContent: [completedSummary, completedRecommendation],
        unrelatedContent: [
          "Pending analysis model update", pendingModelId, pendingSummary, pendingRecommendation,
          "Failed analysis model update", failedModelId, failedSummary, failedRecommendation,
          "Analysis pending. No score or recommendation available.",
          "Analysis failed. No score or recommendation available.",
        ],
      },
      {
        title: "Pending analysis model update",
        modelId: pendingModelId,
        ownContent: [
          "A validated summary is not available until analysis completes. Review the source evidence.",
          "Analysis pending. No score or recommendation yet.",
        ],
        unrelatedContent: [
          "Completed analysis model update", completedModelId, completedSummary, completedRecommendation,
          "Failed analysis model update", failedModelId, failedSummary, failedRecommendation,
          "Analysis failed. No score or recommendation available.",
        ],
      },
      {
        title: "Failed analysis model update",
        modelId: failedModelId,
        ownContent: [
          "A validated summary is not available until analysis completes. Review the source evidence.",
          "Analysis failed. No score or recommendation available.",
        ],
        unrelatedContent: [
          "Completed analysis model update", completedModelId, completedSummary, completedRecommendation,
          "Pending analysis model update", pendingModelId, pendingSummary, pendingRecommendation,
          "Analysis pending. No score or recommendation yet.",
        ],
      },
    ];
    for (const [index, details] of cardDetails.entries()) {
      expect(htmlCards[index]).toContain(details.title);
      expect(htmlCards[index]).toContain(details.modelId);
      for (const content of details.ownContent) {
        expect(htmlCards[index]).toContain(content);
      }
      for (const content of details.unrelatedContent) {
        expect(htmlCards[index]).not.toContain(content);
      }
    }
  });

  it("includes decision-critical content and evidence in HTML and plaintext", () => {
    const email = renderUrgentAlertEmail(urgent);
    for (const content of [
      urgent.title, urgent.summary!, urgent.whyItMatters!, urgent.recommendation!,
      "88", "75", "91%", "2026-11-30", "Acme engineering", "API integrations",
    ]) {
      expect(email.html).toContain(content);
      expect(email.text).toContain(content);
    }
    expect(email.subject).toContain(urgent.vendorName);
    expect(email.subject).toContain(urgent.title);
    expect(email.html).toContain('role="presentation"');
    expect(email.html).toContain('<!--[if mso]><table role="presentation" width="640"');
    expect(email.html).toContain("Impact score is an automated assessment");
    expect(email.text).toContain(urgent.evidenceUrl);
    expect(email.html).toContain("https://example.com/changelog?release=2026&amp;source=email");
    expect(email.html).not.toContain("Observed in the source");
  });

  it("shows urgent-alert model IDs without adding copied break characters", () => {
    const modelId = `provider-model-${"x".repeat(120)}`;
    const identified = renderUrgentAlertEmail({ ...urgent, modelId });
    const generic = renderUrgentAlertEmail({ ...urgent, modelId: null });

    expect(identified.html).toContain(`Model ID:</strong> <span`);
    expectPasteReadyModelId(identified, modelId);
    expect(identified.html).toContain("display:inline-block;max-width:100%");
    expect(identified.html).toContain("overflow-wrap:anywhere");
    expect(identified.html).toContain("word-break:break-all");
    expect(identified.html).toContain("word-wrap:break-word");
    expect(identified.text.split(/\r?\n/)).toContain(`Model ID: ${modelId}`);
    expect(generic.html).not.toContain("Model ID:");
    expect(generic.text).not.toContain("Model ID:");
  });

  it("keeps long model IDs inside narrow Gmail and Outlook panes without changing copied text", () => {
    const modelId = `provider-model-${"0123456789abcdef".repeat(24)}`;
    const emails = [
      renderUrgentAlertEmail({ ...urgent, modelId }),
      renderWeeklyDigestEmail({
        workspaceName: urgent.workspaceName,
        generatedAt: urgent.detectedAt,
        unresolvedCount: 1,
        upcomingCount: 0,
        changes: [digestChange({ modelId })],
      }),
    ];

    for (const email of emails) {
      expect(email.html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">');
      expect(email.html).toContain('<table role="presentation" width="100%" cellpadding="0" cellspacing="0"');
      expect(email.html).toContain("max-width:640px");

      const modelMarkup = email.html.match(
        /<span style="([^"]*)">provider-model-0123456789abcdef/,
      );
      expect(modelMarkup, "model ID should be inside an inline-styled span").not.toBeNull();
      expect(modelMarkup?.[1]).toContain("display:inline-block");
      expect(modelMarkup?.[1]).toContain("max-width:100%");
      expect(modelMarkup?.[1]).toContain("word-break:break-all");
      expect(modelMarkup?.[1]).toContain("overflow-wrap:anywhere");
      expect(modelMarkup?.[1]).toContain("word-wrap:break-word");

      expectPasteReadyModelId(email, modelId);
      expect(email.text.match(new RegExp(`Model ID: ${modelId}`))).not.toBeNull();
    }
  });

  it("escapes provider-sourced model IDs in urgent alert HTML", () => {
    const modelId = 'model-<script>alert("x")</script>&';
    const email = renderUrgentAlertEmail({ ...urgent, modelId });

    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("model-&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;");
    expect(email.text).toContain(`Model ID: ${modelId}`);
  });

  it("moves older failed notifications through successive retry batches without duplicates", async () => {
    const workspaceId = `email-retry-batches-${randomUUID()}`;
    const retryAt = new Date("2026-10-27T08:06:00.000Z");
    const initialFailureAt = new Date("2026-10-27T08:00:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Retry batch progress test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "retry-batches@example.com",
      weeklyDigestEnabled: true,
    });

    try {
      const failedDeliveries = await db.insert(notificationDeliveriesTable).values(
        Array.from({ length: 45 }, (_, index) => ({
          workspaceId,
          type: "weekly_digest" as const,
          status: "failed" as const,
          recipientEmail: `retry-batch-${index}@example.com`,
          subject: `Previously failed digest ${index}`,
          summary: {
            unresolvedCount: 0,
            upcomingCount: 0,
            unresolvedChangeIds: [],
            upcomingChangeIds: [],
          },
          sentAt: initialFailureAt,
          attemptCount: 1,
          failureReason: "Initial provider failure",
        })),
      ).returning({ id: notificationDeliveriesTable.id });

      const [cooldownDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "weekly_digest",
        status: "failed",
        recipientEmail: "retry-cooldown@example.com",
        subject: "Still in cooldown",
        summary: {
          unresolvedCount: 0,
          upcomingCount: 0,
          unresolvedChangeIds: [],
          upcomingChangeIds: [],
        },
        sentAt: new Date(retryAt.getTime() - 60_000),
        attemptCount: 1,
        failureReason: "Initial provider failure",
      }).returning({ id: notificationDeliveriesTable.id });
      const [exhaustedDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "weekly_digest",
        status: "failed",
        recipientEmail: "retry-exhausted@example.com",
        subject: "Retry limit reached",
        summary: {
          unresolvedCount: 0,
          upcomingCount: 0,
          unresolvedChangeIds: [],
          upcomingChangeIds: [],
        },
        sentAt: initialFailureAt,
        attemptCount: 3,
        failureReason: "Retry limit reached",
      }).returning({ id: notificationDeliveriesTable.id });

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 503, headers: { "content-type": "application/json" } },
      )));

      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 20, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(20);
      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 20, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(40);
      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 5, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(45);

      const deliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveries).toHaveLength(47);
      expect(deliveries.filter((delivery) =>
        failedDeliveries.some((original) => original.id === delivery.id),
      )).toHaveLength(45);
      for (const original of failedDeliveries) {
        expect(deliveries.find((delivery) => delivery.id === original.id)).toMatchObject({
          id: original.id,
          status: "failed",
          attemptCount: 2,
          sentAt: retryAt,
        });
      }
      expect(deliveries.find((delivery) => delivery.id === cooldownDelivery!.id)).toMatchObject({
        status: "failed",
        attemptCount: 1,
        sentAt: new Date(retryAt.getTime() - 60_000),
      });
      expect(deliveries.find((delivery) => delivery.id === exhaustedDelivery!.id)).toMatchObject({
        status: "failed",
        attemptCount: 3,
        sentAt: initialFailureAt,
      });

      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 0, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(45);
      const deliveriesAfterEmptySweep = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveriesAfterEmptySweep).toHaveLength(47);
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("retries urgent alerts ahead of multiple batches of disabled digests and retries digests after re-enabling", async () => {
    const workspaceId = `disabled-digest-retry-batches-${randomUUID()}`;
    const retryAt = new Date("2026-10-27T08:06:00.000Z");
    const initialFailureAt = new Date("2026-10-27T08:00:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Disabled digest retry batch test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "disabled-digest-retry@example.com",
      urgentAlertsEnabled: true,
      weeklyDigestEnabled: false,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Disabled digest retry test provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Disabled digest retry batch fixture",
      accent: "#397c70",
    }).returning();
    const changes = await db.insert(changesTable).values(
      ["First urgent alert", "Second urgent alert"].map((title) => ({
        vendorId: vendor!.id,
        title,
        summary: "Urgent alert retry batch fixture.",
        category: "policy",
        severity: "high",
        score: 88,
        sourceType: "web",
        beforeText: "Previous policy",
        afterText: "Updated policy",
        evidenceUrl: `https://example.org/${title.toLowerCase().replaceAll(" ", "-")}`,
        analysisStatus: "complete" as const,
        status: "needs_review" as const,
      })),
    ).returning();

    try {
      const digests = await db.insert(notificationDeliveriesTable).values(
        Array.from({ length: 45 }, (_, index) => ({
          workspaceId,
          type: "weekly_digest",
          status: "failed" as const,
          recipientEmail: `disabled-digest-${index}@example.com`,
          subject: `Previously failed digest ${index}`,
          summary: {
            unresolvedCount: 0,
            upcomingCount: 0,
            unresolvedChangeIds: [],
            upcomingChangeIds: [],
          },
          sentAt: initialFailureAt,
          attemptCount: 1,
          failureReason: "Initial provider failure",
        })),
      ).returning({ id: notificationDeliveriesTable.id });
      const urgentDeliveries = await db.insert(notificationDeliveriesTable).values(
        changes.map((change, index) => ({
          workspaceId,
          type: "urgent_alert",
          status: "failed" as const,
          recipientEmail: `urgent-alert-${index}@example.com`,
          changeId: change.id,
          subject: `Failed urgent alert ${index}`,
          score: 88,
          sentAt: initialFailureAt,
          attemptCount: 1,
          failureReason: "Initial provider failure",
        })),
      ).returning({ id: notificationDeliveriesTable.id });

      notificationProxy.mockClear();

      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 2, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(2);
      const afterUrgentRetries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(afterUrgentRetries.filter(({ type }) => type === "weekly_digest")).toHaveLength(45);
      expect(afterUrgentRetries.filter(({ type }) => type === "weekly_digest").every((delivery) =>
        delivery.status === "failed" && delivery.attemptCount === 1,
      )).toBe(true);
      for (const { id } of urgentDeliveries) {
        expect(afterUrgentRetries.find((delivery) => delivery.id === id)).toMatchObject({
          status: "accepted",
          attemptCount: 2,
        });
      }

      await db.update(notificationPreferencesTable)
        .set({ weeklyDigestEnabled: true })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 20, skipped: 0 });
      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 20, skipped: 0 });
      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 5, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(47);

      const afterDigestRetries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(afterDigestRetries.filter(({ type }) => type === "weekly_digest")).toHaveLength(45);
      expect(afterDigestRetries.filter(({ type }) => type === "weekly_digest").every((delivery) =>
        delivery.status === "accepted" && delivery.attemptCount === 2,
      )).toBe(true);
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(inArray(changesTable.id, changes.map(({ id }) => id)));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("does not retry a child urgent alert after its active billing owner's paid period ends", async () => {
    const runId = randomUUID();
    const ownerWorkspaceId = `expired-urgent-retry-owner-${runId}`;
    const childWorkspaceId = `expired-urgent-retry-child-${runId}`;
    const retryAt = new Date();
    const initialFailureAt = new Date(retryAt.getTime() - 6 * 60_000);
    const periodEndsAt = new Date(retryAt.getTime() - 1_000);

    await db.insert(vendorWatchWorkspacesTable).values([
      {
        id: ownerWorkspaceId,
        name: "Expired urgent retry billing owner",
        createdBy: "test",
      },
      {
        id: childWorkspaceId,
        name: "Expired urgent retry child",
        createdBy: "test",
        billingOwnerWorkspaceId: ownerWorkspaceId,
      },
    ]);
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId: ownerWorkspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-expired-urgent-retry-${runId}`,
      currentPeriodEndsAt: periodEndsAt,
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId: childWorkspaceId,
      notificationEmail: "expired-urgent-retry@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId: childWorkspaceId,
      name: "Expired urgent retry provider",
      slug: `expired-urgent-retry-${runId}`,
      category: "Test provider",
      description: "Child urgent alert retry after paid access ends",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Failed child urgent alert after paid access ends",
      summary: "The retry must not send after the billing owner's paid period ends.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: `https://example.org/expired-urgent-retry-${runId}`,
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();
    const [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
      workspaceId: childWorkspaceId,
      type: "urgent_alert",
      status: "failed",
      recipientEmail: "expired-urgent-retry@example.com",
      changeId: change!.id,
      subject: "Failed child urgent alert",
      score: 88,
      sentAt: initialFailureAt,
      attemptCount: 1,
      failureReason: "Initial provider failure",
    }).returning();

    try {
      expect(await hasWorkspaceFeature(childWorkspaceId, "urgent_alerts")).toBe(false);
      notificationProxy.mockClear();

      expect(await retryFailedNotificationDeliveries(childWorkspaceId, retryAt))
        .toEqual({ retried: 0, skipped: 1 });
      expect(notificationProxy).not.toHaveBeenCalled();

      const [persistedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(persistedDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "failed",
        attemptCount: 1,
        sentAt: initialFailureAt,
        failureReason: "Initial provider failure",
      });
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, childWorkspaceId));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, childWorkspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, ownerWorkspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [ownerWorkspaceId, childWorkspaceId]));
    }
  });

  it("keeps integer confidence on its actual 0–100 scale, including 1", () => {
    expect(renderUrgentAlertEmail({ ...urgent, confidence: 1 }).text).toContain("Confidence in analysis: 1%");
    expect(renderUrgentAlertEmail({ ...urgent, confidence: 0 }).text).toContain("Confidence in analysis: 0%");
  });

  it("escapes untrusted content and does not link unsafe URLs", () => {
    const email = renderUrgentAlertEmail({
      ...urgent,
      title: '<script>alert("x")</script>',
      recommendation: "<img src=x onerror=alert(1)>",
      evidenceUrl: "javascript:alert(1)",
    });
    expect(email.html).not.toContain("<script>");
    expect(email.html).not.toContain("<img");
    expect(email.html).not.toContain('href="javascript:');
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.text).toContain("Source evidence: unavailable");
  });

  it("shows missing information without inventing dates or recommendations", () => {
    const email = renderUrgentAlertEmail({
      ...urgent, effectiveDate: null, confidence: null, summary: null,
      recommendation: null, whyItMatters: null, impactedAreas: null,
    });
    expect(email.text).toContain("No recommendation was provided");
    expect(email.text).toContain("No analyzed summary is available");
    expect(email.text).toContain("No effective date found");
    expect(email.text).toContain("Confidence in analysis: Not provided");
  });

  it("prioritizes completed high-impact changes and preserves every entry", () => {
    const changes = [
      digestChange({ id: 2, title: "Lower completed impact", score: 22 }),
      digestChange({ id: 3, title: "Waiting on analysis", analysisStatus: "pending" }),
      digestChange({ id: 1, title: "Highest completed impact", score: 98 }),
    ];
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName, generatedAt: urgent.detectedAt,
      unresolvedCount: 3, upcomingCount: 3, changes,
    });
    for (const body of [email.html, email.text]) {
      expect(body.indexOf("Highest completed impact")).toBeLessThan(body.indexOf("Lower completed impact"));
      expect(body.indexOf("Lower completed impact")).toBeLessThan(body.indexOf("Waiting on analysis"));
    }
    expect(changes[0]!.title).toBe("Lower completed impact");
  });

  it("preserves input order for completed changes with equal impact scores", () => {
    const tiedTitles = [
      "First equal-impact change",
      "Second equal-impact change",
      "Third equal-impact change",
    ];
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName,
      generatedAt: urgent.detectedAt,
      unresolvedCount: 4,
      upcomingCount: 0,
      changes: [
        digestChange({ id: 11, title: tiedTitles[0]!, score: 74 }),
        digestChange({ id: 12, title: "Higher-impact change", score: 91 }),
        digestChange({ id: 13, title: tiedTitles[1]!, score: 74 }),
        digestChange({ id: 14, title: tiedTitles[2]!, score: 74 }),
      ],
    });

    const textEntries = email.text
      .split(/(?=^\d+\. )/m)
      .filter((entry) => /^\d+\. /.test(entry));
    expect(textEntries.map((entry) => entry.split("\n")[0])).toEqual([
      "1. Example AI: Higher-impact change",
      ...tiedTitles.map((title, index) => `${index + 2}. Example AI: ${title}`),
    ]);

    const htmlCards = [...email.html.matchAll(
      /<td class="ve-change-card [^"]*"[\s\S]*?<\/td><\/tr><\/table>/g,
    )].map(([card]) => card);
    expect(htmlCards).toHaveLength(4);
    expect(htmlCards.map((card) => card.match(/<p class="ve-ink"[^>]*>([^<]*)<\/p>/)?.[1])).toEqual([
      "Higher-impact change",
      ...tiedTitles,
    ]);
  });

  it("keeps plain-text digest titles, model IDs, and analysis statuses together after sorting", () => {
    const completedModelId = `provider-completed-${"0123456789abcdef".repeat(8)}`;
    const pendingModelId = "provider-pending-model";
    const failedModelId = "provider-failed-model";
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName,
      generatedAt: urgent.detectedAt,
      unresolvedCount: 3,
      upcomingCount: 1,
      changes: [
        digestChange({
          id: 3,
          title: "Failed change title",
          analysisStatus: "failed",
          modelId: failedModelId,
        }),
        digestChange({
          id: 1,
          title: "Completed change title",
          analysisStatus: "complete",
          modelId: completedModelId,
          summary: "Completed change summary.",
          recommendation: "Review the completed change.",
        }),
        digestChange({
          id: 2,
          title: "Pending change title",
          analysisStatus: "pending",
          modelId: pendingModelId,
        }),
      ],
    });

    const entries = email.text
      .split("\n\n")
      .filter((block) => /^\d+\. /.test(block));
    expect(entries).toHaveLength(3);

    expect(entries[0]).toContain("1. Example AI: Completed change title");
    expect(entries[0]).toContain(`Model ID: ${completedModelId}`);
    expect(entries[0]).toContain("Evidence-based summary: Completed change summary.");
    expect(entries[0]).toContain("Next step: Review the completed change.");
    expect(entries[0]).not.toContain("Analysis pending");
    expect(entries[0]).not.toContain("Analysis failed");

    expect(entries[1]).toContain("2. Example AI: Pending change title");
    expect(entries[1]).toContain(`Model ID: ${pendingModelId}`);
    expect(entries[1]).toContain("Analysis pending. No score or recommendation available.");
    expect(entries[1]).not.toContain("Analysis failed");

    expect(entries[2]).toContain("3. Example AI: Failed change title");
    expect(entries[2]).toContain(`Model ID: ${failedModelId}`);
    expect(entries[2]).toContain("Analysis failed. No score or recommendation available.");
    expect(entries[2]).not.toContain("Analysis pending");
  });

  it("does not use stale summaries, scores, confidence, or recommendations when analysis is incomplete", () => {
    for (const analysisStatus of ["pending", "running", "failed"]) {
      const email = renderWeeklyDigestEmail({
        workspaceName: urgent.workspaceName, generatedAt: urgent.detectedAt,
        unresolvedCount: 1, upcomingCount: 0,
        changes: [digestChange({
          analysisStatus, summary: "stale-secret-summary", score: 99,
          confidence: 97, recommendation: "stale-secret-recommendation",
        })],
      });
      for (const body of [email.html, email.text]) {
        expect(body).not.toContain("stale-secret-summary");
        expect(body).not.toContain("stale-secret-recommendation");
        expect(body).not.toContain("99/100");
        expect(body).not.toContain("97%");
        expect(body).toContain("validated summary is not available");
      }
    }
  });

  it("prioritizes near-term reviews, groups documentation, and caps the main cards at five", () => {
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName,
      generatedAt: new Date("2026-06-01T18:00:00.000Z"),
      timeZone: "America/Los_Angeles",
      unresolvedCount: 8,
      upcomingCount: 2,
      changes: [
        digestChange({ id: 1, title: "High score without a near-term date", score: 99, effectiveDate: null }),
        digestChange({ id: 2, title: "Upcoming release deadline", score: 20, effectiveDate: "2026-06-02" }),
        digestChange({ id: 3, title: "Example-only documentation update", category: "documentation", score: 100 }),
        digestChange({ id: 4, title: "Second documentation note", category: "documentation" }),
        ...[5, 6, 7, 8].map((id) => digestChange({ id, title: `Other review ${id}`, score: 60 - id })),
      ],
    });
    const numberedTitles = [...email.text.matchAll(/^\d+\. Example AI: (.+)$/gm)].map((match) => match[1]);

    expect(numberedTitles).toHaveLength(5);
    expect(numberedTitles[0]).toBe("Upcoming release deadline");
    expect(numberedTitles).not.toContain("Example-only documentation update");
    expect(email.text).toContain("DOCUMENTATION-ONLY UPDATES");
    expect(email.text).toContain("Example-only documentation update");
    expect(email.text).toContain("Second documentation note");
    expect(email.text).toContain("Complete change log: https://vendorseye.com/app/changes");
    expect(email.text).toContain("Jun 2, 2026 (tomorrow)");
    expect(email.text).toContain("not the likelihood that a mapped service is affected");
    expect(email.html).toContain("Evidence confidence reflects support for the analysis");
  });

  it("shows owner, mapped services, review state, and conditions without claiming confirmed impact", () => {
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName,
      generatedAt: urgent.detectedAt,
      unresolvedCount: 1,
      upcomingCount: 1,
      changes: [digestChange({
        id: 48,
        title: "EU fast and priority processing changes",
        modelId: "gpt-5.4-mini",
        whyItMatters: "Applies only to EU data residency with fast or priority processing; standard processing remains available.",
        reviewStatus: "needs_review",
        ownerName: "Sam Rivera",
        mappedServices: ["Billing gateway"],
        assignedNextStep: "Confirm whether the service uses EU data residency.",
      })],
    });

    for (const body of [email.html, email.text]) {
      expect(body).toContain("gpt-5.4-mini");
      expect(body).toContain("EU data residency with fast or priority processing");
      expect(body).toContain("Billing gateway");
      expect(body).toContain("Sam Rivera");
      expect(body).toContain("Needs review");
      expect(body).toContain("Confirm whether the service uses EU data residency.");
      expect(body).toContain("possible relevance, not confirmed impact");
    }
  });

  it("renders an honest empty review-queue snapshot", () => {
    const email = renderWeeklyDigestEmail({
      workspaceName: urgent.workspaceName, generatedAt: urgent.detectedAt,
      unresolvedCount: 0, upcomingCount: 0, changes: [],
    });
    expect(email.html).toContain("Nothing needs review");
    expect(email.text).toContain("not a guarantee that providers are risk-free");
    expect(email.text).toContain("workspace notification settings");
  });

  it("sends the fixed-clock upcoming total and items in the weekly digest email", async () => {
    const workspaceId = `email-digest-${randomUUID()}`;
    const now = new Date("2026-10-26T09:15:00.000Z");
    const dates = [
      { title: "Yesterday email digest fixture", effectiveDate: "2026-10-25" },
      { title: "Today email digest fixture", effectiveDate: "2026-10-26" },
      { title: "Tomorrow email digest fixture", effectiveDate: "2026-10-27" },
    ];
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Weekly digest email test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "weekly-digest@example.com",
      weeklyDigestEnabled: true,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Email digest test provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Weekly digest email date-boundary fixture",
      accent: "#397c70",
    }).returning();
    const modelId = `claude-sonnet-${"x".repeat(100)}`;
    const insertedChanges = await db.insert(changesTable).values(dates.map(({ title, effectiveDate }, index) => ({
      vendorId: vendor!.id,
      title,
      modelId: index === 0 ? modelId : null,
      summary: "Date-boundary email digest fixture.",
      category: "policy",
      severity: "low",
      score: 30,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: `https://example.org/${title.toLowerCase().replaceAll(" ", "-")}`,
      analysisStatus: "complete" as const,
      status: "needs_review" as const,
      effectiveDate,
    }))).returning();

    try {
      notificationProxy.mockClear();
      const result = await maybeSendScheduledWeeklyDigest(now, workspaceId);

      expect(result?.delivery).toMatchObject({
        workspaceId,
        type: "weekly_digest",
        status: "accepted",
        summary: {
          unresolvedCount: 3,
          upcomingCount: 2,
          upcomingChangeIds: [insertedChanges[1]!.id, insertedChanges[2]!.id],
        },
      });
      expect((result?.delivery.summary as { upcomingChangeIds: number[] }).upcomingChangeIds)
        .not.toContain(insertedChanges[0]!.id);
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const requestBody = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)) as {
        subject: string;
        html: string;
        text: string;
      };
      expect(requestBody.subject).toContain("2 with upcoming dates");
      expect(requestBody.text).toContain("Unresolved changes: 3");
      expect(requestBody.text).toContain("With upcoming effective dates: 2");
      expect(requestBody.text).toContain("Yesterday email digest fixture");
      expect(requestBody.text).toContain(`Model ID: ${modelId}`);
      expect(requestBody.text).toContain("Today email digest fixture");
      expect(requestBody.text).toContain("Tomorrow email digest fixture");
      expect(requestBody.html).toContain("with upcoming effective dates");
      expectPasteReadyModelId(requestBody, modelId);
      expect(requestBody.html.match(/Model ID:/g)).toHaveLength(1);
      expect(requestBody.html).toContain(">2</span>");
    } finally {
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(inArray(changesTable.id, insertedChanges.map(({ id }) => id)));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("includes workspace-local dates, matching service mappings, and the saved review owner", async () => {
    const workspaceId = `email-decision-brief-${randomUUID()}`;
    const ownerUserId = `email-owner-${randomUUID()}`;
    const now = new Date("2026-10-26T06:15:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Decision brief context test",
      createdBy: "test",
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Mapped provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Digest service relevance fixture",
      accent: "#397c70",
    }).returning();
    const [service] = await db.insert(servicesTable).values({
      workspaceId,
      name: "Billing gateway",
      description: "Uses the mapped model in production",
    }).returning();
    await db.insert(vendorWatchMembersTable).values({
      workspaceId,
      userId: ownerUserId,
      displayName: "Sam Rivera",
      role: "admin",
    });
    await db.insert(serviceVendorDependenciesTable).values({
      workspaceId,
      serviceId: service!.id,
      vendorId: vendor!.id,
      modelIds: ["gpt-5.4-mini"],
    });
    await db.insert(serviceModelLifecycleReviewsTable).values({
      workspaceId,
      serviceId: service!.id,
      vendorId: vendor!.id,
      modelId: "gpt-5.4-mini",
      effectiveDate: "2026-10-26",
      ownerUserId,
      nextStep: "Validate standard processing as a fallback.",
      status: "planned",
      updatedBy: ownerUserId,
    });
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "EU processing requirements change",
      modelId: "gpt-5.4-mini",
      summary: "Only fast or priority requests using EU data residency are affected.",
      whyItMatters: "The change is scoped to EU data residency with fast or priority processing; standard processing remains available.",
      category: "deprecation",
      severity: "high",
      score: 85,
      confidence: 80,
      sourceType: "web",
      beforeText: "Previous processing terms",
      afterText: "Updated processing terms",
      evidenceUrl: "https://example.org/provider-change",
      analysisStatus: "complete",
      status: "needs_review",
      effectiveDate: "2026-10-26",
    }).returning();
    await db.insert(changeImpactsTable).values({
      workspaceId,
      changeId: change!.id,
      ownerUserId,
      mitigation: "Confirm whether the gateway uses EU data residency.",
    });

    try {
      const digest = await getDigestSummary(
        workspaceId,
        db,
        now,
        "America/Los_Angeles",
      );
      const [digestChange] = digest.unresolvedChanges;
      expect(digest.unresolvedCount).toBe(1);
      expect(digest.upcomingCount).toBe(1);
      expect(digestChange).toMatchObject({
        whyItMatters: "The change is scoped to EU data residency with fast or priority processing; standard processing remains available.",
        reviewStatus: "needs_review",
        ownerName: "Sam Rivera",
        mappedServices: ["Billing gateway"],
        assignedNextStep: "Confirm whether the gateway uses EU data residency.",
        servicePlans: [{
          serviceName: "Billing gateway",
          ownerName: "Sam Rivera",
          status: "planned",
          effectiveDate: "2026-10-26",
          nextStep: "Validate standard processing as a fallback.",
        }],
      });

      const email = renderWeeklyDigestEmail({
        workspaceName: "Decision brief context test",
        generatedAt: digest.generatedAt,
        timeZone: "America/Los_Angeles",
        unresolvedCount: digest.unresolvedCount,
        upcomingCount: digest.upcomingCount,
        changes: digest.unresolvedChanges,
      });
      expect(email.text).toContain("Generated Oct 25, 2026");
      expect(email.text).toContain("Oct 26, 2026 (tomorrow)");
      expect(email.text).toContain("Sam Rivera");
      expect(email.text).toContain("Billing gateway");
      expect(email.text).toContain("standard processing remains available");
      expect(email.text).toContain("Confirm whether the gateway uses EU data residency.");
      expect(email.text).toContain("Service review plans:");
      expect(email.text).toContain("Validate standard processing as a fallback.");
    } finally {
      await db.delete(serviceModelLifecycleReviewsTable).where(and(
        eq(serviceModelLifecycleReviewsTable.workspaceId, workspaceId),
        eq(serviceModelLifecycleReviewsTable.serviceId, service!.id),
      ));
      await db.delete(changeImpactsTable).where(eq(changeImpactsTable.changeId, change!.id));
      await db.delete(serviceVendorDependenciesTable).where(and(
        eq(serviceVendorDependenciesTable.workspaceId, workspaceId),
        eq(serviceVendorDependenciesTable.vendorId, vendor!.id),
      ));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(servicesTable).where(eq(servicesTable.id, service!.id));
      await db.delete(vendorWatchMembersTable).where(and(
        eq(vendorWatchMembersTable.workspaceId, workspaceId),
        eq(vendorWatchMembersTable.userId, ownerUserId),
      ));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps scheduled weekly digest retries on the original recipient and saved summary", async () => {
    const workspaceId = `email-digest-retry-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T23:55:00.000Z");
    const retryAt = new Date("2026-10-27T00:01:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Weekly digest retry test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "weekly-digest-retry@example.com",
      weeklyDigestEnabled: true,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Retry digest test provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Weekly digest retry total fixture",
      accent: "#397c70",
    }).returning();
    const insertedChanges = await db.insert(changesTable).values([
      { title: "Digest date passing today", effectiveDate: "2026-10-26" },
      { title: "Digest date still upcoming", effectiveDate: "2026-10-27" },
    ].map(({ title, effectiveDate }) => ({
      vendorId: vendor!.id,
      title,
      summary: "Weekly digest retry total fixture.",
      category: "policy",
      severity: "low",
      score: 30,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: `https://example.org/${title.toLowerCase().replaceAll(" ", "-")}`,
      analysisStatus: "complete" as const,
      status: "needs_review" as const,
      effectiveDate,
    }))).returning();

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-retry-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));

      const firstAttempt = await maybeSendScheduledWeeklyDigest(firstAttemptAt, workspaceId);
      expect(firstAttempt?.delivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "weekly-digest-retry@example.com",
        summary: {
          unresolvedCount: 2,
          upcomingCount: 2,
          upcomingChangeIds: insertedChanges.map(({ id }) => id),
        },
      });

      await db.update(notificationPreferencesTable)
        .set({ notificationEmail: "updated-digest-recipient@example.com" })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));

      const retry = await retryFailedNotificationDeliveries(workspaceId, retryAt);
      expect(retry).toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      const [persistedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, firstAttempt!.delivery.id));
      expect(persistedDelivery).toMatchObject({
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "weekly-digest-retry@example.com",
        summary: {
          unresolvedCount: 2,
          upcomingCount: 1,
          upcomingChangeIds: [insertedChanges[1]!.id],
        },
      });

      const retryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body)) as {
        to: string[];
        subject: string;
        html: string;
        text: string;
      };
      expect(retryRequest.to).toEqual(["weekly-digest-retry@example.com"]);
      const savedSummary = persistedDelivery!.summary as { upcomingCount: number };
      expect(retryRequest.subject).toContain(`${savedSummary.upcomingCount} with upcoming dates`);
      expect(retryRequest.text).toContain(
        `With upcoming effective dates: ${savedSummary.upcomingCount}`,
      );
      expect(retryRequest.html).toContain(`>${savedSummary.upcomingCount}</span>`);

      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-updated-recipient-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      const nextDigest = await maybeSendScheduledWeeklyDigest(
        new Date("2026-11-02T09:00:00.000Z"),
        workspaceId,
      );
      expect(nextDigest?.delivery).toMatchObject({
        status: "accepted",
        recipientEmail: "updated-digest-recipient@example.com",
      });
      const nextDigestRequest = JSON.parse(String(notificationProxy.mock.calls[2]?.[2]?.body)) as {
        to: string[];
      };
      expect(nextDigestRequest.to).toEqual(["updated-digest-recipient@example.com"]);
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(inArray(changesTable.id, insertedChanges.map(({ id }) => id)));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps manual weekly digest retries on the original recipient after the notification address is cleared", async () => {
    const workspaceId = `email-manual-digest-retry-${randomUUID()}`;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Manual weekly digest retry test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "manual-digest-original@example.com",
      weeklyDigestEnabled: true,
    });

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "manual-weekly-digest-retry-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));

      const firstAttempt = await sendWeeklyDigest(workspaceId);
      expect(firstAttempt.delivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "manual-digest-original@example.com",
      });

      await db.update(notificationPreferencesTable)
        .set({ notificationEmail: "" })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      const [clearedPreferences] = await db.select().from(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      expect(clearedPreferences).toMatchObject({
        notificationEmail: "",
        weeklyDigestEnabled: true,
      });

      const retry = await sendWeeklyDigest(workspaceId);
      expect(retry.delivery).toMatchObject({
        id: firstAttempt.delivery.id,
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "manual-digest-original@example.com",
      });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      const retryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body)) as {
        to: string[];
      };
      expect(retryRequest.to).toEqual(["manual-digest-original@example.com"]);

      const deliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({
        id: firstAttempt.delivery.id,
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "manual-digest-original@example.com",
      });
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("records a rejected manual digest retry on the existing delivery", async () => {
    const workspaceId = `email-manual-digest-rejected-retry-${randomUUID()}`;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Rejected manual digest retry test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "manual-digest-saved@example.com",
      weeklyDigestEnabled: true,
    });

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "initial provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "recipient rejected during retry" }),
        { status: 422, headers: { "content-type": "application/json" } },
      )));

      const firstAttempt = await sendWeeklyDigest(workspaceId);
      expect(firstAttempt.delivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "manual-digest-saved@example.com",
      });

      await db.update(notificationPreferencesTable)
        .set({ notificationEmail: "" })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));

      const retry = await sendWeeklyDigest(workspaceId);
      expect(retry.delivery).toMatchObject({
        id: firstAttempt.delivery.id,
        status: "failed",
        attemptCount: 2,
        recipientEmail: "manual-digest-saved@example.com",
        failureReason: expect.stringContaining(
          'Resend returned HTTP 422: {"error":"recipient rejected during retry"}',
        ),
      });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      const retryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body)) as {
        to: string[];
      };
      expect(retryRequest.to).toEqual(["manual-digest-saved@example.com"]);

      const deliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({
        id: firstAttempt.delivery.id,
        status: "failed",
        attemptCount: 2,
        recipientEmail: "manual-digest-saved@example.com",
        failureReason: expect.stringContaining("recipient rejected during retry"),
      });
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("records a rejected scheduled digest retry on the existing delivery", async () => {
    const workspaceId = `email-scheduled-digest-rejected-retry-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-27T08:00:00.000Z");
    const retryAt = new Date("2026-10-27T08:06:00.000Z");
    const savedRecipient = "scheduled-digest-saved@example.com";
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Rejected scheduled digest retry test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "updated-scheduled-recipient@example.com",
      weeklyDigestEnabled: true,
    });

    try {
      const [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "weekly_digest",
        status: "failed",
        recipientEmail: savedRecipient,
        subject: "Previously failed weekly digest",
        summary: {
          unresolvedCount: 1,
          upcomingCount: 1,
          unresolvedChangeIds: [],
          upcomingChangeIds: [],
        },
        sentAt: firstAttemptAt,
        attemptCount: 1,
        failureReason: "Initial provider failure",
      }).returning();

      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "recipient rejected during scheduled retry" }),
        { status: 422, headers: { "content-type": "application/json" } },
      )));

      const retry = await retryFailedNotificationDeliveries(workspaceId, retryAt);
      expect(retry).toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const retryRequest = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)) as {
        to: string[];
      };
      expect(retryRequest.to).toEqual([savedRecipient]);

      const [persistedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(persistedDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "failed",
        attemptCount: 2,
        recipientEmail: savedRecipient,
        failureReason: expect.stringContaining(
          'Resend returned HTTP 422: {"error":"recipient rejected during scheduled retry"}',
        ),
        sentAt: retryAt,
      });

      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "scheduled-digest-final-retry-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      const nextAllowedRetry = await retryFailedNotificationDeliveries(
        workspaceId,
        new Date("2026-10-27T08:12:00.000Z"),
      );
      expect(nextAllowedRetry).toEqual({ retried: 1, skipped: 0 });
      const [recoveredDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(recoveredDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "accepted",
        attemptCount: 3,
        recipientEmail: savedRecipient,
      });
      const finalRetryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body)) as {
        to: string[];
      };
      expect(finalRetryRequest.to).toEqual([savedRecipient]);
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps a scheduled digest retry recoverable after a provider transport timeout", async () => {
    const workspaceId = `email-scheduled-digest-timeout-retry-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-27T08:00:00.000Z");
    const retryAt = new Date("2026-10-27T08:06:00.000Z");
    const nextRetryAt = new Date("2026-10-27T08:12:00.000Z");
    const savedRecipient = "scheduled-digest-timeout-saved@example.com";
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Timed out scheduled digest retry test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "updated-timeout-recipient@example.com",
      weeklyDigestEnabled: true,
    });

    try {
      const [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "weekly_digest",
        status: "failed",
        recipientEmail: savedRecipient,
        subject: "Previously failed weekly digest",
        summary: {
          unresolvedCount: 1,
          upcomingCount: 1,
          unresolvedChangeIds: [],
          upcomingChangeIds: [],
        },
        sentAt: firstAttemptAt,
        attemptCount: 1,
        failureReason: "Initial provider failure",
      }).returning();

      notificationProxy.mockClear();
      notificationProxy.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));

      const retry = await retryFailedNotificationDeliveries(workspaceId, retryAt);
      expect(retry).toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const timeoutRequest = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)) as {
        to: string[];
      };
      expect(timeoutRequest.to).toEqual([savedRecipient]);

      const [timedOutDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(timedOutDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "failed",
        attemptCount: 2,
        recipientEmail: savedRecipient,
        failureReason: "connect ETIMEDOUT",
        sentAt: retryAt,
      });

      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "scheduled-digest-timeout-recovered-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      const recovered = await retryFailedNotificationDeliveries(workspaceId, nextRetryAt);
      expect(recovered).toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      const [recoveredDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(recoveredDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "accepted",
        attemptCount: 3,
        recipientEmail: savedRecipient,
        providerMessageId: "scheduled-digest-timeout-recovered-message",
      });
      const recoveryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body)) as {
        to: string[];
      };
      expect(recoveryRequest.to).toEqual([savedRecipient]);
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("marks a scheduled digest retry failed at the configured provider timeout and recovers later", async () => {
    const workspaceId = `email-scheduled-digest-provider-timeout-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-27T08:00:00.000Z");
    const retryAt = new Date("2026-10-27T08:06:00.000Z");
    const nextRetryAt = new Date("2026-10-27T08:12:00.000Z");
    const savedRecipient = "scheduled-digest-provider-timeout-saved@example.com";
    const timeoutMs = 5_000;
    const originalEmailTimeout = process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Provider timeout scheduled digest retry test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "updated-provider-timeout-recipient@example.com",
      weeklyDigestEnabled: true,
    });

    try {
      const [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "weekly_digest",
        status: "failed",
        recipientEmail: savedRecipient,
        subject: "Previously failed weekly digest",
        summary: {
          unresolvedCount: 1,
          upcomingCount: 1,
          unresolvedChangeIds: [],
          upcomingChangeIds: [],
        },
        sentAt: firstAttemptAt,
        attemptCount: 1,
        failureReason: "Initial provider failure",
      }).returning();

      process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = String(timeoutMs);
      let markProviderStarted!: () => void;
      const providerStarted = new Promise<void>((resolve) => {
        markProviderStarted = resolve;
      });
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => {
        markProviderStarted();
        return new Promise<Response>(() => {});
      });

      vi.useFakeTimers();
      const retryAttempt = retryFailedNotificationDeliveries(workspaceId, retryAt);
      await providerStarted;
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(timeoutMs);
      await expect(retryAttempt).resolves.toEqual({ retried: 1, skipped: 0 });

      const timeoutRequest = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)) as {
        to: string[];
      };
      expect(timeoutRequest.to).toEqual([savedRecipient]);
      const [timedOutDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(timedOutDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "failed",
        attemptCount: 2,
        recipientEmail: savedRecipient,
        failureReason: "Resend email delivery timed out after 5 seconds",
        sentAt: retryAt,
      });

      vi.useRealTimers();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "scheduled-digest-provider-timeout-recovered-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      const recovered = await retryFailedNotificationDeliveries(workspaceId, nextRetryAt);
      expect(recovered).toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      const [recoveredDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(recoveredDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "accepted",
        attemptCount: 3,
        recipientEmail: savedRecipient,
        providerMessageId: "scheduled-digest-provider-timeout-recovered-message",
      });
      const recoveryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body)) as {
        to: string[];
      };
      expect(recoveryRequest.to).toEqual([savedRecipient]);
    } finally {
      vi.useRealTimers();
      if (originalEmailTimeout === undefined) {
        delete process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
      } else {
        process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = originalEmailTimeout;
      }
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("saves a first scheduled digest as failed after a provider timeout so it can be retried", async () => {
    const workspaceId = `email-first-scheduled-digest-provider-timeout-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    const savedRecipient = "first-scheduled-digest-timeout@example.com";
    const timeoutMs = 5_000;
    const originalEmailTimeout = process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "First scheduled digest timeout test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: savedRecipient,
      weeklyDigestEnabled: true,
    });

    try {
      process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = String(timeoutMs);
      let markProviderStarted!: () => void;
      const providerStarted = new Promise<void>((resolve) => {
        markProviderStarted = resolve;
      });
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => {
        markProviderStarted();
        return new Promise<Response>(() => {});
      });

      vi.useFakeTimers();
      let scheduledSendFinished = false;
      const scheduledSend = maybeSendScheduledWeeklyDigest(firstAttemptAt, workspaceId)
        .finally(() => {
          scheduledSendFinished = true;
        });
      await providerStarted;
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      expect(scheduledSendFinished).toBe(false);
      expect(await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId))).toEqual([]);

      await vi.advanceTimersByTimeAsync(timeoutMs);
      const result = await scheduledSend;
      expect(scheduledSendFinished).toBe(true);
      expect(result?.delivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: savedRecipient,
        failureReason: "Resend email delivery timed out after 5 seconds",
        sentAt: firstAttemptAt,
      });
      const [failedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(failedDelivery).toMatchObject({
        id: result?.delivery.id,
        status: "failed",
        attemptCount: 1,
        recipientEmail: savedRecipient,
        failureReason: "Resend email delivery timed out after 5 seconds",
        sentAt: firstAttemptAt,
      });

      vi.useRealTimers();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "first-scheduled-digest-timeout-recovered-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      const recovered = await retryNotificationDelivery(workspaceId, failedDelivery!.id, retryAt);
      expect(recovered).toMatchObject({
        outcome: "completed",
        result: { retried: 1, skipped: 0 },
      });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      const [recoveredDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(recoveredDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "accepted",
        attemptCount: 2,
        recipientEmail: savedRecipient,
        providerMessageId: "first-scheduled-digest-timeout-recovered-message",
      });
    } finally {
      vi.useRealTimers();
      if (originalEmailTimeout === undefined) {
        delete process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
      } else {
        process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = originalEmailTimeout;
      }
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("recovers a first scheduled digest rejection through the automatic retry sweep", async () => {
    const workspaceId = `email-first-scheduled-digest-provider-rejection-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:00:00.000Z");
    const beforeCooldownAt = new Date("2026-10-26T09:04:59.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    const savedRecipient = "first-scheduled-digest-rejection@example.com";
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "First scheduled digest rejection test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: savedRecipient,
      weeklyDigestEnabled: true,
    });

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "recipient rejected" }),
        { status: 422, headers: { "content-type": "application/json" } },
      )));
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "first-scheduled-digest-rejection-recovered-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));

      const firstAttempt = await maybeSendScheduledWeeklyDigest(firstAttemptAt, workspaceId);
      expect(firstAttempt?.delivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: savedRecipient,
        failureReason: 'Resend returned HTTP 422: {"error":"recipient rejected"}',
        sentAt: firstAttemptAt,
      });
      const [failedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(failedDelivery).toMatchObject({
        id: firstAttempt?.delivery.id,
        status: "failed",
        attemptCount: 1,
        recipientEmail: savedRecipient,
        failureReason: 'Resend returned HTTP 422: {"error":"recipient rejected"}',
        sentAt: firstAttemptAt,
      });

      const beforeCooldown = await retryFailedNotificationDeliveries(workspaceId, beforeCooldownAt);
      expect(beforeCooldown).toEqual({ retried: 0, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const recovered = await retryFailedNotificationDeliveries(workspaceId, retryAt);
      expect(recovered).toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      const [recoveredDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(recoveredDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "accepted",
        attemptCount: 2,
        recipientEmail: savedRecipient,
        providerMessageId: "first-scheduled-digest-rejection-recovered-message",
      });
      const persistedDeliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(persistedDeliveries).toHaveLength(1);
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("does not send or record a first scheduled digest when a concurrent opt-out wins", async () => {
    const workspaceId = `email-digest-first-opt-out-${randomUUID()}`;
    const scheduledAt = new Date("2026-10-26T09:00:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "First digest opt-out test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "first-digest-opt-out@example.com",
      weeklyDigestEnabled: true,
    });

    const optOutClient = await pool.connect();
    let optOutTransactionOpen = false;
    try {
      notificationProxy.mockClear();
      await optOutClient.query("BEGIN");
      optOutTransactionOpen = true;
      await optOutClient.query(
        "UPDATE notification_preferences SET weekly_digest_enabled = false WHERE workspace_id = $1",
        [workspaceId],
      );

      const digestPromise = maybeSendScheduledWeeklyDigest(scheduledAt, workspaceId);
      await waitForBlockedDigestPreferenceLock();
      await optOutClient.query("COMMIT");
      optOutTransactionOpen = false;

      expect(await digestPromise).toBeNull();
      expect(notificationProxy).not.toHaveBeenCalled();
      const deliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveries).toEqual([]);
    } finally {
      if (optOutTransactionOpen) await optOutClient.query("ROLLBACK");
      optOutClient.release();
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("does not send or record a manual digest when a concurrent opt-out wins", async () => {
    const workspaceId = `email-manual-digest-first-opt-out-${randomUUID()}`;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Manual digest opt-out test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "manual-digest-opt-out@example.com",
      weeklyDigestEnabled: true,
    });

    const optOutClient = await pool.connect();
    let optOutTransactionOpen = false;
    try {
      notificationProxy.mockClear();
      await optOutClient.query("BEGIN");
      optOutTransactionOpen = true;
      await optOutClient.query(
        "UPDATE notification_preferences SET weekly_digest_enabled = false WHERE workspace_id = $1",
        [workspaceId],
      );

      const digestPromise = sendWeeklyDigest(workspaceId);
      await waitForBlockedDigestPreferenceLock();
      await optOutClient.query("COMMIT");
      optOutTransactionOpen = false;

      await expect(digestPromise).rejects.toThrow("Weekly digest delivery is disabled");
      expect(notificationProxy).not.toHaveBeenCalled();
      const deliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveries).toEqual([]);
    } finally {
      if (optOutTransactionOpen) await optOutClient.query("ROLLBACK");
      optOutClient.release();
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("continues the scheduler after one workspace retry fails unexpectedly", async () => {
    const failedWorkspaceId = `email-scheduler-retry-failure-${randomUUID()}`;
    const healthyWorkspaceId = `email-scheduler-retry-healthy-${randomUUID()}`;
    const originalAttemptAt = new Date("2026-10-19T09:00:00.000Z");
    const schedulerAt = new Date("2026-10-26T09:06:00.000Z");
    const insertedWorkspaceIds = [failedWorkspaceId, healthyWorkspaceId];
    let triggerCreated = false;

    await db.insert(vendorWatchWorkspacesTable).values([
      { id: failedWorkspaceId, name: "Retry failure workspace", createdBy: "test" },
      { id: healthyWorkspaceId, name: "Healthy scheduler workspace", createdBy: "test" },
    ]);
    await db.insert(notificationPreferencesTable).values([
      {
        workspaceId: failedWorkspaceId,
        notificationEmail: "retry-failure@example.com",
        weeklyDigestEnabled: true,
      },
      {
        workspaceId: healthyWorkspaceId,
        notificationEmail: "retry-healthy@example.com",
        weeklyDigestEnabled: true,
      },
    ]);

    const [failedRetryDelivery] = await db.insert(notificationDeliveriesTable).values({
      workspaceId: failedWorkspaceId,
      type: "weekly_digest",
      status: "failed",
      recipientEmail: "retry-failure@example.com",
      subject: "Previously failed weekly digest",
      summary: {
        unresolvedCount: 0,
        upcomingCount: 0,
        unresolvedChangeIds: [],
        upcomingChangeIds: [],
      },
      sentAt: originalAttemptAt,
      attemptCount: 1,
      failureReason: "Initial provider failure",
    }).returning();

    try {
      activeWorkspaceIdsMock.mockResolvedValue(insertedWorkspaceIds);
      await db.execute(sql`
        create or replace function vendor_watch_test_fail_digest_retry()
        returns trigger
        language plpgsql
        as $function$
        begin
          if new.id = ${sql.raw(String(failedRetryDelivery!.id))} then
            raise exception 'forced notification retry persistence failure';
          end if;
          return new;
        end;
        $function$
      `);
      await db.execute(sql`
        create trigger vendor_watch_test_fail_digest_retry_trigger
        before update on notification_deliveries
        for each row execute function vendor_watch_test_fail_digest_retry()
      `);
      triggerCreated = true;
      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async (_service, _path, options) => {
        const body = JSON.parse(String(options?.body)) as { to: string[] };
        return new Response(
          JSON.stringify({ id: `scheduler-message-${body.to[0]}` }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const results = await runNotificationSchedulerCycle(schedulerAt);
      expect(results.filter(({ workspaceId }) => insertedWorkspaceIds.includes(workspaceId)))
        .toEqual([
          {
            workspaceId: failedWorkspaceId,
            retriedDeliveries: 0,
            skippedDeliveries: 0,
          },
          {
            workspaceId: healthyWorkspaceId,
            retriedDeliveries: 0,
            skippedDeliveries: 0,
          },
        ]);

      const failedWorkspaceDeliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, failedWorkspaceId));
      expect(failedWorkspaceDeliveries).toHaveLength(2);
      expect(failedWorkspaceDeliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: failedRetryDelivery!.id,
          status: "failed",
          attemptCount: 1,
          recipientEmail: "retry-failure@example.com",
          sentAt: originalAttemptAt,
          failureReason: "Initial provider failure",
        }),
        expect.objectContaining({
          workspaceId: failedWorkspaceId,
          status: "accepted",
          attemptCount: 1,
          recipientEmail: "retry-failure@example.com",
          sentAt: schedulerAt,
          providerMessageId: "scheduler-message-retry-failure@example.com",
        }),
      ]));

      const healthyWorkspaceDeliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, healthyWorkspaceId));
      expect(healthyWorkspaceDeliveries).toHaveLength(1);
      expect(healthyWorkspaceDeliveries[0]).toMatchObject({
        workspaceId: healthyWorkspaceId,
        status: "accepted",
        attemptCount: 1,
        recipientEmail: "retry-healthy@example.com",
        sentAt: schedulerAt,
        providerMessageId: "scheduler-message-retry-healthy@example.com",
      });
      expect(notificationProxy).toHaveBeenCalledTimes(3);
    } finally {
      activeWorkspaceIdsMock.mockReset();
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      if (triggerCreated) {
        await db.execute(sql`
          drop trigger if exists vendor_watch_test_fail_digest_retry_trigger
          on notification_deliveries
        `);
        await db.execute(sql`drop function if exists vendor_watch_test_fail_digest_retry()`);
      }
      await db.delete(notificationDeliveriesTable)
        .where(inArray(notificationDeliveriesTable.workspaceId, insertedWorkspaceIds));
      await db.delete(notificationPreferencesTable)
        .where(inArray(notificationPreferencesTable.workspaceId, insertedWorkspaceIds));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, insertedWorkspaceIds));
    }
  });

  it("does not send a scheduled weekly digest retry after digests are disabled", async () => {
    const workspaceId = `email-digest-disabled-retry-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Disabled weekly digest retry test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "disabled-digest-retry@example.com",
      weeklyDigestEnabled: true,
    });

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));

      const firstAttempt = await maybeSendScheduledWeeklyDigest(firstAttemptAt, workspaceId);
      expect(firstAttempt?.delivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
      });
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      await db.update(notificationPreferencesTable)
        .set({ weeklyDigestEnabled: false })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));

      const retry = await retryFailedNotificationDeliveries(workspaceId, retryAt);
      expect(retry).toEqual({ retried: 0, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const [persistedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, firstAttempt!.delivery.id));
      expect(persistedDelivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "disabled-digest-retry@example.com",
      });
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps disabled digests out of retry capacity when preferences change after loading", async () => {
    const workspaceId = `email-digest-retry-selection-race-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Digest retry selection race test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "digest-retry-race@example.com",
      urgentAlertsEnabled: true,
      weeklyDigestEnabled: true,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Digest retry selection race provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Digest retry selection race fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Urgent alert in the retry batch",
      summary: "The urgent alert must retry even when digests are disabled.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/digest-retry-selection-race",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));
      const failedAlert = await queueUrgentAlert(
        change!.id,
        workspaceId,
        db,
        firstAttemptAt,
      );
      expect(failedAlert).toMatchObject({ status: "failed", attemptCount: 1 });

      await db.insert(notificationDeliveriesTable).values(
        Array.from({ length: 20 }, (_, index) => ({
          workspaceId,
          type: "weekly_digest" as const,
          status: "failed" as const,
          recipientEmail: `digest-retry-race-${index}@example.com`,
          subject: `Previously failed digest ${index}`,
          summary: {
            unresolvedCount: 0,
            upcomingCount: 0,
            unresolvedChangeIds: [],
            upcomingChangeIds: [],
          },
          sentAt: firstAttemptAt,
          attemptCount: 1,
          failureReason: "Initial provider failure",
        })),
      );

      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "digest-retry-race-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      const racedDatabase = databaseThatDisablesDigestsAfterPreferenceRead(workspaceId);
      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt, racedDatabase))
        .toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      const [disabledPreferences] = await db.select().from(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      expect(disabledPreferences?.weeklyDigestEnabled).toBe(false);
      const [retriedAlert] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedAlert!.id));
      expect(retriedAlert).toMatchObject({ status: "accepted", attemptCount: 2 });

      await db.update(notificationPreferencesTable)
        .set({ weeklyDigestEnabled: true })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 20, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(22);
      const retriedDigests = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(retriedDigests.filter((delivery) => delivery.type === "weekly_digest")).toHaveLength(20);
      expect(retriedDigests.filter((delivery) =>
        delivery.type === "weekly_digest" && delivery.status === "accepted" && delivery.attemptCount === 2,
      )).toHaveLength(20);
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps disabled urgent alerts out of retry capacity and retries them after opt-in", async () => {
    const workspaceId = `email-urgent-disabled-retry-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Disabled urgent alert retry test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "urgent-disabled-retry@example.com",
      urgentAlertsEnabled: true,
      weeklyDigestEnabled: true,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Disabled urgent retry provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Disabled urgent alert retry fixture",
      accent: "#397c70",
    }).returning();
    const changes = await db.insert(changesTable).values(
      Array.from({ length: 20 }, (_, index) => ({
        vendorId: vendor!.id,
        title: `Failed urgent alert ${index}`,
        summary: "This alert should stay pending while urgent alerts are disabled.",
        category: "policy",
        severity: "high",
        score: 88,
        sourceType: "web",
        beforeText: "Previous policy",
        afterText: "Updated policy",
        evidenceUrl: `https://example.org/urgent-disabled-retry-${index}`,
        analysisStatus: "complete" as const,
        status: "needs_review",
      })),
    ).returning();
    let deliveryIds: number[] = [];

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));
      for (const change of changes) {
        const delivery = await queueUrgentAlert(change.id, workspaceId, db, firstAttemptAt);
        expect(delivery).toMatchObject({ status: "failed", attemptCount: 1 });
        deliveryIds.push(delivery!.id);
      }
      const failedDigest = await maybeSendScheduledWeeklyDigest(firstAttemptAt, workspaceId);
      expect(failedDigest?.delivery).toMatchObject({ status: "failed", attemptCount: 1 });
      expect(notificationProxy).toHaveBeenCalledTimes(21);

      await db.update(notificationPreferencesTable)
        .set({ urgentAlertsEnabled: false })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "digest-retry-while-alerts-disabled" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));

      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(22);
      const alertsWhileDisabled = await db.select().from(notificationDeliveriesTable)
        .where(inArray(notificationDeliveriesTable.id, deliveryIds));
      expect(alertsWhileDisabled).toHaveLength(20);
      expect(alertsWhileDisabled.every((delivery) =>
        delivery.status === "failed" && delivery.attemptCount === 1 && delivery.sentAt.getTime() === firstAttemptAt.getTime(),
      )).toBe(true);
      const [digestWhileDisabled] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDigest!.delivery.id));
      expect(digestWhileDisabled).toMatchObject({ status: "accepted", attemptCount: 2 });

      await db.update(notificationPreferencesTable)
        .set({ urgentAlertsEnabled: true })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "urgent-alert-opted-in-retry" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 20, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(42);
      const alertsAfterOptIn = await db.select().from(notificationDeliveriesTable)
        .where(inArray(notificationDeliveriesTable.id, deliveryIds));
      expect(alertsAfterOptIn).toHaveLength(20);
      expect(alertsAfterOptIn.every((delivery) =>
        delivery.status === "accepted" && delivery.attemptCount === 2,
      )).toBe(true);
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable)
        .where(inArray(changesTable.id, changes.map(({ id }) => id)));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps a failed digest retry pending when a concurrent opt-out wins", async () => {
    const workspaceId = `email-digest-concurrent-opt-out-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Concurrent digest opt-out test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "concurrent-digest-opt-out@example.com",
      weeklyDigestEnabled: true,
    });

    const optOutClient = await pool.connect();
    let optOutTransactionOpen = false;
    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));

      const firstAttempt = await maybeSendScheduledWeeklyDigest(firstAttemptAt, workspaceId);
      expect(firstAttempt?.delivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "concurrent-digest-opt-out@example.com",
      });

      await optOutClient.query("BEGIN");
      optOutTransactionOpen = true;
      await optOutClient.query(
        "UPDATE notification_preferences SET weekly_digest_enabled = false WHERE workspace_id = $1",
        [workspaceId],
      );

      const retryPromise = retryFailedNotificationDeliveries(workspaceId, retryAt);
      await waitForBlockedDigestPreferenceLock();
      await optOutClient.query("COMMIT");
      optOutTransactionOpen = false;

      expect(await retryPromise).toEqual({ retried: 0, skipped: 1 });
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const [failedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, firstAttempt!.delivery.id));
      expect(failedDelivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "concurrent-digest-opt-out@example.com",
      });

      await db.update(notificationPreferencesTable)
        .set({ weeklyDigestEnabled: true })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-opted-back-in-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));

      expect(await retryFailedNotificationDeliveries(workspaceId, retryAt))
        .toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).toHaveBeenCalledTimes(2);
      const [retriedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, firstAttempt!.delivery.id));
      expect(retriedDelivery).toMatchObject({
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "concurrent-digest-opt-out@example.com",
      });
    } finally {
      if (optOutTransactionOpen) await optOutClient.query("ROLLBACK");
      optOutClient.release();
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("uses a fixed clock and keeps failed urgent-alert retries on their recorded recipient", async () => {
    const workspaceId = `urgent-alert-recipient-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:15:00.000Z");
    const retryAt = new Date("2026-10-26T09:21:00.000Z");
    const nextAlertAt = new Date("2026-10-26T09:22:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Urgent alert recipient continuity test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "urgent-alert-original@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Urgent alert recipient test provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Urgent alert recipient continuity fixture",
      accent: "#397c70",
    }).returning();
    const modelId = `provider-model-${"x".repeat(120)}`;
    const [failedChange, newChange] = await db.insert(changesTable).values([
      { title: "Failed alert to retry", modelId },
      { title: "New alert after preference change", modelId: null },
    ].map(({ title, modelId: changeModelId }) => ({
      vendorId: vendor!.id,
      title,
      modelId: changeModelId,
      summary: "Urgent alert recipient continuity fixture.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: `https://example.org/${title.toLowerCase().replaceAll(" ", "-")}`,
      analysisStatus: "complete" as const,
      status: "needs_review" as const,
    }))).returning();

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));

      const firstAttempt = await queueUrgentAlert(
        failedChange!.id,
        workspaceId,
        db,
        firstAttemptAt,
      );
      expect(firstAttempt).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "urgent-alert-original@example.com",
      });
      const firstRequest = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body)) as {
        html: string;
        text: string;
      };
      expectPasteReadyModelId(firstRequest, modelId);
      expect(firstRequest.html).toContain("word-wrap:break-word");
      expect(firstRequest.html).toContain("overflow-wrap:anywhere");
      expect(firstRequest.text).toContain(`Model ID: ${modelId}`);

      await db.update(notificationPreferencesTable)
        .set({ notificationEmail: "urgent-alert-updated@example.com" })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.update(changesTable)
        .set({ modelId: "replacement-after-first-send" })
        .where(eq(changesTable.id, failedChange!.id));

      const retry = await retryNotificationDelivery(workspaceId, firstAttempt!.id, retryAt);
      expect(retry).toEqual({
        outcome: "completed",
        result: { retried: 1, skipped: 0 },
      });
      const [retriedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, firstAttempt!.id));
      expect(retriedDelivery).toMatchObject({
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "urgent-alert-original@example.com",
      });

      const retryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body)) as {
        to: string[];
        html: string;
        text: string;
      };
      expect(retryRequest.to).toEqual(["urgent-alert-original@example.com"]);
      expectPasteReadyModelId(retryRequest, modelId);
      expect(retryRequest.text).toContain(`Model ID: ${modelId}`);
      expect(retryRequest.text).not.toContain("replacement-after-first-send");

      const newDelivery = await queueUrgentAlert(newChange!.id, workspaceId, db, nextAlertAt);
      expect(newDelivery).toMatchObject({
        status: "accepted",
        attemptCount: 1,
        recipientEmail: "urgent-alert-updated@example.com",
      });
      const newAlertRequest = JSON.parse(String(notificationProxy.mock.calls[2]?.[2]?.body)) as {
        to: string[];
        html: string;
        text: string;
      };
      expect(newAlertRequest.to).toEqual(["urgent-alert-updated@example.com"]);
      expect(newAlertRequest.html).not.toContain("Model ID:");
      expect(newAlertRequest.text).not.toContain("Model ID:");
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(inArray(changesTable.id, [failedChange!.id, newChange!.id]));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  const runTimedOutUrgentAlertRetry = async (
    retryPath: "direct retry" | "scheduled retry sweep",
  ) => {
    const workspaceId = `urgent-alert-provider-timeout-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-27T09:00:00.000Z");
    const retryAt = new Date("2026-10-27T09:06:00.000Z");
    const savedRecipient = "urgent-alert-timeout-original@example.com";
    const timeoutMs = 5_000;
    const originalEmailTimeout = process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
    let cooldownWorker: ReturnType<typeof createDatabaseClient> | undefined;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Urgent alert timeout recovery test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: savedRecipient,
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Urgent alert timeout provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Urgent alert provider timeout recovery fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Original urgent alert title",
      summary: "Original urgent alert summary.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/urgent-alert-timeout",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = String(timeoutMs);
      let markProviderStarted!: () => void;
      const providerStarted = new Promise<void>((resolve) => {
        markProviderStarted = resolve;
      });
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => {
        markProviderStarted();
        return new Promise<Response>(() => {});
      });

      vi.useFakeTimers();
      const firstAttempt = queueUrgentAlert(change!.id, workspaceId, db, firstAttemptAt);
      await providerStarted;
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(timeoutMs);
      const failedDelivery = await firstAttempt;
      expect(failedDelivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: savedRecipient,
        failureReason: "Resend email delivery timed out after 5 seconds",
        sentAt: firstAttemptAt,
      });

      const [pendingRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(and(
          eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
          eq(urgentAlertDeliveryRecoveriesTable.changeId, change!.id),
        ));
      expect(pendingRecovery).toMatchObject({
        status: "pending",
        recipientEmail: savedRecipient,
        failureReason: "Resend email delivery timed out after 5 seconds",
        providerMessageId: null,
        acceptedAt: null,
        emailPayload: expect.objectContaining({
          subject: expect.stringContaining("Original urgent alert title"),
          html: expect.stringContaining("Original urgent alert summary."),
          text: expect.stringContaining("Original urgent alert summary."),
        }),
        idempotencyKey: expect.any(String),
      });

      const firstRequest = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body));
      const firstIdempotencyKey = (
        notificationProxy.mock.calls[0]?.[2]?.headers as Record<string, string>
      )["Idempotency-Key"];
      expect(firstIdempotencyKey).toBe(pendingRecovery!.idempotencyKey);

      await db.update(notificationPreferencesTable)
        .set({ notificationEmail: "urgent-alert-timeout-updated@example.com" })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.update(changesTable)
        .set({
          title: "Changed title after timeout",
          summary: "Changed summary after timeout.",
          evidenceUrl: "https://example.org/changed-after-timeout",
        })
        .where(eq(changesTable.id, change!.id));

      vi.useRealTimers();
      let acceptedAttemptIndex = 1;
      if (retryPath === "scheduled retry sweep") {
        let markRetryProviderStarted!: () => void;
        const retryProviderStarted = new Promise<void>((resolve) => {
          markRetryProviderStarted = resolve;
        });
        notificationProxy.mockImplementationOnce(() => {
          markRetryProviderStarted();
          return new Promise<Response>(() => {});
        });

        vi.useFakeTimers();
        const scheduledRetry = retryFailedNotificationDeliveries(workspaceId, retryAt);
        await retryProviderStarted;
        expect(notificationProxy).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(timeoutMs);
        expect(await scheduledRetry).toEqual({ retried: 0, skipped: 1 });

        const retryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body));
        const retryIdempotencyKey = (
          notificationProxy.mock.calls[1]?.[2]?.headers as Record<string, string>
        )["Idempotency-Key"];
        expect(retryRequest).toEqual(firstRequest);
        expect(retryRequest.to).toEqual([savedRecipient]);
        expect(retryIdempotencyKey).toBe(firstIdempotencyKey);

        const [stillPendingRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
          .where(and(
            eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
            eq(urgentAlertDeliveryRecoveriesTable.changeId, change!.id),
          ));
        expect(stillPendingRecovery).toMatchObject({
          status: "pending",
          recipientEmail: savedRecipient,
          idempotencyKey: firstIdempotencyKey,
          emailPayload: pendingRecovery!.emailPayload,
          failureReason: "Resend email delivery timed out after 5 seconds",
        });
        const [stillFailedDelivery] = await db.select().from(notificationDeliveriesTable)
          .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
        expect(stillFailedDelivery).toMatchObject({
          status: "failed",
          attemptCount: 1,
          recipientEmail: savedRecipient,
        });

        vi.useRealTimers();
        const beforeCooldownSweep = stillPendingRecovery!;
        const cooldownSweepAt = new Date(retryAt.getTime() + 4 * 60_000);
        cooldownWorker = createDatabaseClient();
        expect(cooldownWorker.pool).not.toBe(pool);
        expect(await retryFailedNotificationDeliveries(
          workspaceId,
          cooldownSweepAt,
          cooldownWorker.db,
        ))
          .toEqual({ retried: 0, skipped: 0 });
        expect(notificationProxy).toHaveBeenCalledTimes(2);
        const [recoveryDuringCooldown] = await db.select()
          .from(urgentAlertDeliveryRecoveriesTable)
          .where(and(
            eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
            eq(urgentAlertDeliveryRecoveriesTable.changeId, change!.id),
          ));
        expect(recoveryDuringCooldown).toEqual(beforeCooldownSweep);

        notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
          JSON.stringify({ id: "urgent-alert-timeout-recovered-message" }),
          { status: 200, headers: { "content-type": "application/json" } },
        )));
        const nextScheduledRetryAt = new Date(retryAt.getTime() + 6 * 60_000);
        expect(await retryFailedNotificationDeliveries(workspaceId, nextScheduledRetryAt))
          .toEqual({ retried: 1, skipped: 0 });
        expect(notificationProxy).toHaveBeenCalledTimes(3);
        acceptedAttemptIndex = 2;
      } else {
        notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
          JSON.stringify({ id: "urgent-alert-timeout-recovered-message" }),
          { status: 200, headers: { "content-type": "application/json" } },
        )));
        const retry = await retryNotificationDelivery(workspaceId, failedDelivery!.id, retryAt);
        expect(retry).toEqual({ outcome: "completed", result: { retried: 1, skipped: 0 } });
        expect(notificationProxy).toHaveBeenCalledTimes(2);
      }

      for (let attemptIndex = 1; attemptIndex <= acceptedAttemptIndex; attemptIndex += 1) {
        const attemptRequest = JSON.parse(String(notificationProxy.mock.calls[attemptIndex]?.[2]?.body));
        const attemptIdempotencyKey = (
          notificationProxy.mock.calls[attemptIndex]?.[2]?.headers as Record<string, string>
        )["Idempotency-Key"];
        expect(attemptRequest).toEqual(firstRequest);
        expect(attemptRequest.to).toEqual([savedRecipient]);
        expect(attemptIdempotencyKey).toBe(firstIdempotencyKey);
      }

      const [recoveredDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(recoveredDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "accepted",
        attemptCount: 2,
        recipientEmail: savedRecipient,
        providerMessageId: "urgent-alert-timeout-recovered-message",
        subject: pendingRecovery!.emailPayload.subject,
      });
      const [completedRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(and(
          eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
          eq(urgentAlertDeliveryRecoveriesTable.changeId, change!.id),
        ));
      expect(completedRecovery).toMatchObject({
        status: retryPath === "scheduled retry sweep" ? "completed" : "accepted",
        recipientEmail: savedRecipient,
        idempotencyKey: firstIdempotencyKey,
        emailPayload: pendingRecovery!.emailPayload,
      });
      expect(completedRecovery?.attemptCount).toBe(retryPath === "scheduled retry sweep" ? 4 : 2);

      if (retryPath === "scheduled retry sweep") {
        const laterScheduledSweepAt = new Date(retryAt.getTime() + 12 * 60_000);
        expect(await retryFailedNotificationDeliveries(workspaceId, laterScheduledSweepAt))
          .toEqual({ retried: 0, skipped: 0 });
        expect(notificationProxy).toHaveBeenCalledTimes(3);

        const urgentDeliveries = await db.select().from(notificationDeliveriesTable)
          .where(and(
            eq(notificationDeliveriesTable.workspaceId, workspaceId),
            eq(notificationDeliveriesTable.changeId, change!.id),
            eq(notificationDeliveriesTable.type, "urgent_alert"),
          ));
        expect(urgentDeliveries).toHaveLength(1);
        expect(urgentDeliveries[0]).toMatchObject({
          status: "accepted",
          providerMessageId: "urgent-alert-timeout-recovered-message",
        });

        const urgentRecoveries = await db.select().from(urgentAlertDeliveryRecoveriesTable)
          .where(and(
            eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
            eq(urgentAlertDeliveryRecoveriesTable.changeId, change!.id),
          ));
        expect(urgentRecoveries).toHaveLength(1);
        expect(urgentRecoveries[0]).toMatchObject({
          status: "completed",
          providerMessageId: "urgent-alert-timeout-recovered-message",
        });
      }
    } finally {
      vi.useRealTimers();
      if (originalEmailTimeout === undefined) {
        delete process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
      } else {
        process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = originalEmailTimeout;
      }
      await cooldownWorker?.pool.end();
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  };

  it.each(["direct retry", "scheduled retry sweep"] as const)(
    "recovers a first urgent alert after timeout through the %s with its saved payload and key",
    runTimedOutUrgentAlertRetry,
  );

  const runUncertainUrgentAlertRetry = async (
    retryPath: "admin retry" | "scheduled recovery",
  ) => {
    const workspaceId = `urgent-alert-uncertain-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:15:00.000Z");
    const retryAt = new Date("2026-10-26T09:21:00.000Z");
    const timeoutMs = 5_000;
    const originalEmailTimeout = process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
    let firstApiPool: typeof pool | undefined;
    let restartedApiPool: typeof pool | undefined;
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Uncertain urgent alert test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "uncertain-alert@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Uncertain urgent alert provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Uncertain urgent alert delivery fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Provider accepted an alert before the response was lost",
      summary: "The initial delivery response is lost after provider acceptance.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/urgent-alert-uncertain-outcome",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    const providerDeliveries = new Map<string, string>();
    let providerAcceptedDeliveries = 0;
    let loseFirstResponse = true;
    let markProviderAccepted!: () => void;
    const providerAccepted = new Promise<void>((resolve) => {
      markProviderAccepted = resolve;
    });
    try {
      process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = String(timeoutMs);
      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async (_service, _path, options) => {
        const headers = options?.headers as Record<string, string>;
        const idempotencyKey = headers["Idempotency-Key"];
        let providerMessageId = providerDeliveries.get(idempotencyKey);
        if (!providerMessageId) {
          providerMessageId = "accepted-before-response-loss";
          providerDeliveries.set(idempotencyKey, providerMessageId);
          providerAcceptedDeliveries += 1;
        }
        if (loseFirstResponse) {
          loseFirstResponse = false;
          markProviderAccepted();
          return new Promise<Response>(() => {});
        }
        return new Response(
          JSON.stringify({ id: providerMessageId }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      vi.useFakeTimers();
      let firstAttempt: ReturnType<typeof queueUrgentAlert>;
      if (retryPath === "scheduled recovery") {
        // Use a dedicated API pool so the scheduled recovery below can start
        // with a fresh module and pool after the first worker has stopped.
        vi.resetModules();
        const firstApiDatabase = await import("@workspace/db");
        const firstApiNotifications = await import("../src/lib/vendor-watch-notifications");
        firstApiPool = firstApiDatabase.pool;
        firstAttempt = firstApiNotifications.queueUrgentAlert(
          change!.id,
          workspaceId,
          firstApiDatabase.db,
          firstAttemptAt,
        );
      } else {
        firstAttempt = queueUrgentAlert(change!.id, workspaceId, db, firstAttemptAt);
      }
      await providerAccepted;
      expect(providerAcceptedDeliveries).toBe(1);
      await vi.advanceTimersByTimeAsync(timeoutMs);
      const failedDelivery = await firstAttempt;
      expect(failedDelivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "uncertain-alert@example.com",
        failureReason: "Resend email delivery timed out after 5 seconds",
      });
      vi.useRealTimers();

      if (retryPath === "admin retry") {
        const retry = await retryNotificationDelivery(workspaceId, failedDelivery!.id, retryAt);
        expect(retry).toEqual({
          outcome: "completed",
          result: { retried: 1, skipped: 0 },
        });
      } else {
        await db.update(notificationPreferencesTable)
          .set({ notificationEmail: "changed-after-api-restart@example.com" })
          .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
        await db.update(changesTable)
          .set({
            title: "Changed title after API restart",
            summary: "Changed summary after API restart.",
            evidenceUrl: "https://example.org/changed-after-api-restart",
            analysisStatus: "failed",
          })
          .where(eq(changesTable.id, change!.id));
        await firstApiPool?.end();
        firstApiPool = undefined;
        vi.resetModules();
        const restartedDatabase = await import("@workspace/db");
        const restartedNotifications = await import("../src/lib/vendor-watch-notifications");
        restartedApiPool = restartedDatabase.pool;
        expect(await restartedNotifications.retryFailedNotificationDeliveries(
          workspaceId,
          retryAt,
          restartedDatabase.db,
        ))
          .toEqual({ retried: 1, skipped: 0 });
      }
      expect(notificationProxy).toHaveBeenCalledTimes(2);
      expect(providerAcceptedDeliveries).toBe(1);
      expect(providerDeliveries.size).toBe(1);
      const initialKey = (notificationProxy.mock.calls[0]?.[2]?.headers as Record<string, string>)["Idempotency-Key"];
      const retryKey = (notificationProxy.mock.calls[1]?.[2]?.headers as Record<string, string>)["Idempotency-Key"];
      expect(initialKey).toBeTruthy();
      expect(retryKey).toBe(initialKey);
      const initialRequest = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body));
      const retryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body));
      expect(retryRequest).toEqual(initialRequest);

      const [persistedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(persistedDelivery).toMatchObject({
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "uncertain-alert@example.com",
        providerMessageId: "accepted-before-response-loss",
        failureReason: null,
      });
      const [recoveredRecord] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(recoveredRecord?.status).toBe(
        retryPath === "scheduled recovery" ? "completed" : "accepted",
      );
    } finally {
      vi.useRealTimers();
      await Promise.all([
        firstApiPool?.end(),
        restartedApiPool?.end(),
      ]);
      if (originalEmailTimeout === undefined) {
        delete process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS;
      } else {
        process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS = originalEmailTimeout;
      }
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  };

  it.each(["admin retry", "scheduled recovery"] as const)(
    "replays an uncertain urgent-alert send through %s without a second delivery",
    runUncertainUrgentAlertRetry,
  );

  it.each(["same process", "after a restart"] as const)(
    "reuses the saved request and key when scheduled recovery history cannot be saved %s",
    async (recoveryMode) => {
    const workspaceId = `urgent-alert-recovery-write-failure-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-27T09:15:00.000Z");
    const failedRecoveryAt = new Date("2026-10-27T09:21:00.000Z");
    const nextRecoveryAt = new Date("2026-10-27T09:27:00.000Z");
    let triggerCreated = false;
    let firstApiPool: typeof pool | undefined;
    let restartedApiPool: typeof pool | undefined;
    const functionName = `fail_urgent_alert_recovery_${randomUUID().replaceAll("-", "")}`;
    const triggerName = `${functionName}_trigger`;
    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS urgent_alert_delivery_recoveries (
        id serial PRIMARY KEY,
        workspace_id text NOT NULL,
        change_id integer NOT NULL,
        recipient_email text NOT NULL,
        idempotency_key text NOT NULL,
        email_payload jsonb NOT NULL,
        score integer,
        evidence_url text,
        effective_date date,
        recommendation text,
        status text NOT NULL DEFAULT 'pending',
        provider_message_id text,
        accepted_at timestamp with time zone,
        attempt_count integer NOT NULL DEFAULT 1,
        history_repair_attempt_count integer NOT NULL DEFAULT 0,
        last_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
        failure_reason text,
        created_at timestamp with time zone NOT NULL DEFAULT now(),
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      )
    `));
    await db.execute(sql.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_change_unique
      ON urgent_alert_delivery_recoveries (workspace_id, change_id)
    `));
    await db.execute(sql.raw(`
      CREATE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_retry_index
      ON urgent_alert_delivery_recoveries (workspace_id, status, last_attempt_at)
    `));

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Urgent alert recovery write failure test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "recovery-write-original@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Urgent recovery write failure provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Scheduled recovery database failure fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Scheduled alert accepted before recovery write failed",
      summary: "A repeated recovery must not deliver this alert twice.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/urgent-alert-recovery-write-failure",
      effectiveDate: "2026-11-15",
      recommendation: "Review the original data-retention terms.",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();
    const acceptedByKey = new Map<string, string>();
    const providerRequests: Array<{
      body: unknown;
      idempotencyKey: string;
    }> = [];
    let providerAcceptedDeliveries = 0;

    try {
      const firstApiDatabase = createDatabaseClient();
      firstApiPool = firstApiDatabase.pool;
      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async (_service, _path, options) => {
        const idempotencyKey = (
          options?.headers as Record<string, string>
        )["Idempotency-Key"];
        const body = JSON.parse(String(options?.body));
        providerRequests.push({ body, idempotencyKey });
        if (providerRequests.length === 1) {
          return new Response(
            JSON.stringify({ error: "temporary provider failure" }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        let providerMessageId = acceptedByKey.get(idempotencyKey);
        if (!providerMessageId) {
          providerMessageId = "single-scheduled-recovery-delivery";
          acceptedByKey.set(idempotencyKey, providerMessageId);
          providerAcceptedDeliveries += 1;
        }
        return new Response(
          JSON.stringify({ id: providerMessageId }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const failedDelivery = await queueUrgentAlert(
        change!.id,
        workspaceId,
        firstApiDatabase.db,
        firstAttemptAt,
      );
      expect(failedDelivery).toMatchObject({ status: "failed" });
      const [pendingRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(pendingRecovery).toMatchObject({
        status: "pending",
        recipientEmail: "recovery-write-original@example.com",
        idempotencyKey: expect.any(String),
      });
      const savedRequest = providerRequests[0]!.body;

      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.id = ${pendingRecovery!.id}
            AND OLD.status = 'pending'
            AND NEW.status = 'accepted' THEN
            RAISE EXCEPTION 'forced urgent alert recovery persistence failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON urgent_alert_delivery_recoveries
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));
      triggerCreated = true;

      const failedRecovery = await retryFailedNotificationDeliveries(
        workspaceId,
        failedRecoveryAt,
        firstApiDatabase.db,
      );
      expect(failedRecovery).toEqual({ retried: 0, skipped: 1 });
      expect(providerRequests).toHaveLength(2);
      expect(providerRequests[1]).toEqual({
        body: savedRequest,
        idempotencyKey: pendingRecovery!.idempotencyKey,
      });
      expect(providerAcceptedDeliveries).toBe(1);
      const [stillPendingRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(stillPendingRecovery).toMatchObject({
        status: "pending",
        idempotencyKey: pendingRecovery!.idempotencyKey,
      });
      const deliveriesAfterFailedRecovery = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.changeId, change!.id));
      expect(deliveriesAfterFailedRecovery).toHaveLength(1);
      expect(deliveriesAfterFailedRecovery[0]).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "recovery-write-original@example.com",
      });

      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON urgent_alert_delivery_recoveries`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      triggerCreated = false;

      let recovered: Awaited<ReturnType<typeof retryFailedNotificationDeliveries>>;
      if (recoveryMode === "after a restart") {
        // Close the original API database client before loading a fresh
        // notification service and database client.
        await firstApiPool.end();
        firstApiPool = undefined;
        vi.resetModules();
        const restartedDatabase = await import("@workspace/db");
        restartedApiPool = restartedDatabase.pool;
        const restartedNotifications = await import("../src/lib/vendor-watch-notifications");
        recovered = await restartedNotifications.retryFailedNotificationDeliveries(
          workspaceId,
          nextRecoveryAt,
          restartedDatabase.db,
        );
      } else {
        recovered = await retryFailedNotificationDeliveries(
          workspaceId,
          nextRecoveryAt,
          firstApiDatabase.db,
        );
      }
      expect(recovered).toEqual({ retried: 1, skipped: 0 });
      expect(providerRequests).toHaveLength(3);
      expect(providerRequests[2]).toEqual({
        body: savedRequest,
        idempotencyKey: pendingRecovery!.idempotencyKey,
      });
      expect(providerAcceptedDeliveries).toBe(1);

      const recordedDeliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.changeId, change!.id));
      expect(recordedDeliveries).toHaveLength(1);
      expect(recordedDeliveries[0]).toMatchObject({
        status: "accepted",
        recipientEmail: "recovery-write-original@example.com",
        providerMessageId: "single-scheduled-recovery-delivery",
      });
      const [completedRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(completedRecovery).toMatchObject({
        status: "completed",
        idempotencyKey: pendingRecovery!.idempotencyKey,
        emailPayload: pendingRecovery!.emailPayload,
      });
    } finally {
      await firstApiPool?.end();
      await restartedApiPool?.end();
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      if (triggerCreated) {
        await db.execute(sql.raw(
          `DROP TRIGGER IF EXISTS ${triggerName} ON urgent_alert_delivery_recoveries`,
        ));
        await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      }
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
    },
  );

  it("restores accepted urgent-alert history after paid access expires without another send", async () => {
    const workspaceId = `urgent-alert-history-failure-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:00:00.000Z");
    const secondAttemptAt = new Date("2026-10-26T09:06:00.000Z");
    let triggerCreated = false;
    let restartedApiPool: typeof pool | undefined;

    // The development database may lag checked-in migrations. Bootstrap only
    // the recovery table needed by this isolated integration fixture.
    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS urgent_alert_delivery_recoveries (
        id serial PRIMARY KEY,
        workspace_id text NOT NULL,
        change_id integer NOT NULL,
        recipient_email text NOT NULL,
        idempotency_key text NOT NULL,
        email_payload jsonb NOT NULL,
        score integer,
        evidence_url text,
        effective_date date,
        recommendation text,
        status text NOT NULL DEFAULT 'pending',
        provider_message_id text,
        accepted_at timestamp with time zone,
        attempt_count integer NOT NULL DEFAULT 1,
        history_repair_attempt_count integer NOT NULL DEFAULT 0,
        last_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
        failure_reason text,
        created_at timestamp with time zone NOT NULL DEFAULT now(),
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      )
    `));
    await db.execute(sql.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_change_unique
      ON urgent_alert_delivery_recoveries (workspace_id, change_id)
    `));
    await db.execute(sql.raw(`
      CREATE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_retry_index
      ON urgent_alert_delivery_recoveries (workspace_id, status, last_attempt_at)
    `));

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Urgent alert history failure test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "history-failure-alert@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "History failure test provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Urgent alert delivery history failure fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Provider accepted before history persistence failed",
      summary: "A retry must not create a second provider delivery.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/urgent-alert-history-failure",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();
    const providerDeliveries = new Map<string, string>();
    let providerAcceptedDeliveries = 0;
    const functionName = `fail_urgent_alert_history_${randomUUID().replaceAll("-", "")}`;
    const triggerName = `${functionName}_trigger`;
    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async (_service, _path, options) => {
        const headers = options?.headers as Record<string, string>;
        const idempotencyKey = headers["Idempotency-Key"];
        let providerMessageId = providerDeliveries.get(idempotencyKey);
        if (!providerMessageId) {
          providerMessageId = "accepted-before-history-failure";
          providerDeliveries.set(idempotencyKey, providerMessageId);
          providerAcceptedDeliveries += 1;
        }
        return new Response(
          JSON.stringify({ id: providerMessageId }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.change_id = ${change!.id} AND NEW.status = 'accepted' THEN
            RAISE EXCEPTION 'forced urgent alert history persistence failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE INSERT ON notification_deliveries
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));
      triggerCreated = true;

      await expect(
        queueUrgentAlert(change!.id, workspaceId, db, firstAttemptAt),
      ).rejects.toThrow();
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      expect(providerAcceptedDeliveries).toBe(1);

      const afterFailedInsert = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(afterFailedInsert).toHaveLength(0);
      const [pendingRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(pendingRecovery).toMatchObject({
        status: "accepted",
        recipientEmail: "history-failure-alert@example.com",
        providerMessageId: "accepted-before-history-failure",
        idempotencyKey: expect.any(String),
        emailPayload: expect.objectContaining({
          subject: expect.stringContaining("Provider accepted before history persistence failed"),
          html: expect.any(String),
          text: expect.any(String),
        }),
      });
      const initialKey = (
        notificationProxy.mock.calls[0]?.[2]?.headers as Record<string, string>
      )["Idempotency-Key"];
      expect(initialKey).toBe(pendingRecovery!.idempotencyKey);

      await db.execute(sql.raw(
        `DROP TRIGGER IF EXISTS ${triggerName} ON notification_deliveries`,
      ));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      triggerCreated = false;

      await db.update(changesTable)
        .set({ analysisStatus: "failed" })
        .where(eq(changesTable.id, change!.id));
      await db.update(notificationPreferencesTable)
        .set({ notificationEmail: "changed-after-acceptance@example.com" })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.update(vendorWatchSubscriptionsTable)
        .set({
          status: "expired",
          currentPeriodEndsAt: new Date(Date.now() - 1_000),
        })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      expect(await hasWorkspaceFeature(workspaceId, "urgent_alerts")).toBe(false);

      // Load a fresh service module and database client to model scheduled
      // recovery in a new API process. PostgreSQL remains the durable boundary.
      vi.resetModules();
      const restartedDatabase = await import("@workspace/db");
      restartedApiPool = restartedDatabase.pool;
      const restartedNotifications = await import("../src/lib/vendor-watch-notifications");
      notificationProxy.mockClear();
      const retry = await restartedNotifications.retryFailedNotificationDeliveries(
        workspaceId,
        secondAttemptAt,
        restartedDatabase.db,
      );
      expect(retry).toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).not.toHaveBeenCalled();
      expect(providerAcceptedDeliveries).toBe(1);

      const [persistedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(persistedDelivery).toMatchObject({
        status: "accepted",
        attemptCount: 1,
        recipientEmail: "history-failure-alert@example.com",
        providerMessageId: "accepted-before-history-failure",
        failureReason: null,
      });
      expect(persistedDelivery?.subject).toBe(pendingRecovery!.emailPayload.subject);
      expect(persistedDelivery?.sentAt).toEqual(pendingRecovery!.acceptedAt);
      expect(persistedDelivery?.changeId).toBe(change!.id);
      const [completedRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(completedRecovery?.status).toBe("completed");
      expect(completedRecovery?.idempotencyKey).toBe(pendingRecovery!.idempotencyKey);
      expect(completedRecovery?.idempotencyKey).toBe(initialKey);
      const [unchangedAnalysis] = await db.select({
        analysisStatus: changesTable.analysisStatus,
      }).from(changesTable)
        .where(eq(changesTable.id, change!.id));
      expect(unchangedAnalysis?.analysisStatus).toBe("failed");
    } finally {
      await restartedApiPool?.end();
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      if (triggerCreated) {
        await db.execute(sql.raw(
          `DROP TRIGGER IF EXISTS ${triggerName} ON notification_deliveries`,
        ));
        await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      }
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("moves accepted urgent-alert recovery backlogs through bounded scheduled batches", async () => {
    const workspaceId = `urgent-alert-recovery-batches-${randomUUID()}`;
    const attemptedAt = new Date("2026-10-26T09:00:00.000Z");
    const firstRecoveryAt = new Date("2026-10-26T09:06:00.000Z");
    const secondRecoveryAt = new Date("2026-10-26T09:12:00.000Z");
    const recoveryCount = 25;
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let changes: (typeof changesTable.$inferSelect)[] = [];
    let failureTriggerCreated = false;
    const functionName = `fail_urgent_alert_recovery_history_${randomUUID().replaceAll("-", "")}`;
    const triggerName = `${functionName}_trigger`;

    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS urgent_alert_delivery_recoveries (
        id serial PRIMARY KEY,
        workspace_id text NOT NULL,
        change_id integer NOT NULL,
        recipient_email text NOT NULL,
        idempotency_key text NOT NULL,
        email_payload jsonb NOT NULL,
        score integer,
        evidence_url text,
        effective_date date,
        recommendation text,
        status text NOT NULL DEFAULT 'pending',
        provider_message_id text,
        accepted_at timestamp with time zone,
        attempt_count integer NOT NULL DEFAULT 1,
        history_repair_attempt_count integer NOT NULL DEFAULT 0,
        last_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
        failure_reason text,
        created_at timestamp with time zone NOT NULL DEFAULT now(),
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      )
    `));
    await db.execute(sql.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_change_unique
      ON urgent_alert_delivery_recoveries (workspace_id, change_id)
    `));
    await db.execute(sql.raw(`
      CREATE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_retry_index
      ON urgent_alert_delivery_recoveries (workspace_id, status, last_attempt_at)
    `));

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Urgent alert recovery batch test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "recovery-batches@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Recovery batch test provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Accepted urgent-alert recovery batch fixture",
      accent: "#397c70",
    }).returning();

    try {
      changes = await db.insert(changesTable).values(
        Array.from({ length: recoveryCount }, (_, index) => ({
          vendorId: vendor!.id,
          title: `Recover accepted alert ${index}`,
          summary: "A previously accepted urgent alert needs history recovery.",
          category: "policy",
          severity: "high",
          score: 88,
          sourceType: "web",
          beforeText: "Previous policy",
          afterText: "Updated policy",
          evidenceUrl: `https://example.org/recovery-batch-${index}`,
          analysisStatus: "complete",
          status: "needs_review",
        })),
      ).returning();

      await db.insert(urgentAlertDeliveryRecoveriesTable).values(
        changes.map((change, index) => ({
          workspaceId,
          changeId: change.id,
          recipientEmail: `recovery-batch-${index}@example.com`,
          idempotencyKey: `accepted-recovery-batch-${workspaceId}-${index}`,
          emailPayload: {
            subject: `Previously accepted urgent alert ${index}`,
            html: `<p>Previously accepted alert ${index}</p>`,
            text: `Previously accepted alert ${index}`,
          },
          score: 88,
          evidenceUrl: `https://example.org/recovery-batch-${index}`,
          status: "accepted" as const,
          providerMessageId: `accepted-recovery-batch-${index}`,
          acceptedAt: attemptedAt,
          // Make the oldest 20 records deterministic while keeping the next
          // five eligible for the same scheduled window.
          lastAttemptAt: new Date(attemptedAt.getTime() + index),
          createdAt: attemptedAt,
          updatedAt: attemptedAt,
        })),
      );

      const failingChangeIds = changes.slice(0, 20).map(({ id }) => id).join(",");
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.change_id IN (${failingChangeIds}) THEN
            RAISE EXCEPTION 'forced urgent alert history persistence failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE INSERT ON notification_deliveries
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));
      failureTriggerCreated = true;

      notificationProxy.mockClear();

      expect(await retryFailedNotificationDeliveries(workspaceId, firstRecoveryAt))
        .toEqual({ retried: 0, skipped: 20 });
      let recoveries = await db.select()
        .from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(recoveries.filter(({ status }) => status === "accepted")).toHaveLength(25);
      expect(recoveries.filter(({ lastAttemptAt }) =>
        lastAttemptAt.getTime() === firstRecoveryAt.getTime(),
      )).toHaveLength(20);

      let deliveries = await db.select()
        .from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveries).toHaveLength(0);
      expect(notificationProxy).not.toHaveBeenCalled();

      expect(await retryFailedNotificationDeliveries(workspaceId, secondRecoveryAt))
        .toEqual({ retried: 5, skipped: 15 });
      recoveries = await db.select()
        .from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(recoveries.filter(({ status }) => status === "completed")).toHaveLength(5);
      expect(recoveries.filter(({ status }) => status === "accepted")).toHaveLength(20);

      deliveries = await db.select()
        .from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveries).toHaveLength(5);
      expect(notificationProxy).not.toHaveBeenCalled();

      await db.execute(sql.raw(
        `DROP TRIGGER IF EXISTS ${triggerName} ON notification_deliveries`,
      ));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      failureTriggerCreated = false;

      const thirdRecoveryAt = new Date("2026-10-26T09:18:00.000Z");
      expect(await retryFailedNotificationDeliveries(workspaceId, thirdRecoveryAt))
        .toEqual({ retried: 20, skipped: 0 });
      recoveries = await db.select()
        .from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(recoveries).toHaveLength(recoveryCount);
      expect(recoveries.every(({ status }) => status === "completed")).toBe(true);

      deliveries = await db.select()
        .from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveries).toHaveLength(recoveryCount);
      expect(new Set(deliveries.map(({ changeId }) => changeId)).size).toBe(recoveryCount);
      expect(deliveries.map(({ changeId }) => changeId).sort((left, right) => left - right))
        .toEqual(changes.map(({ id }) => id).sort((left, right) => left - right));
      expect(deliveries.every(({ status }) => status === "accepted")).toBe(true);
      expect(notificationProxy).not.toHaveBeenCalled();
    } finally {
      if (failureTriggerCreated) {
        await db.execute(sql.raw(
          `DROP TRIGGER IF EXISTS ${triggerName} ON notification_deliveries`,
        ));
        await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      }
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (changes.length > 0) {
        await db.delete(changesTable).where(inArray(
          changesTable.id,
          changes.map(({ id }) => id),
        ));
      }
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("stops retrying permanently failing accepted history and exposes a manual no-send repair", async () => {
    const workspaceId = `urgent-alert-terminal-repair-${randomUUID()}`;
    const acceptedAt = new Date("2026-10-27T09:00:00.000Z");
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;
    let triggerCreated = false;
    const functionName = `fail_urgent_alert_terminal_history_${randomUUID().replaceAll("-", "")}`;
    const triggerName = `${functionName}_trigger`;

    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS urgent_alert_delivery_recoveries (
        id serial PRIMARY KEY,
        workspace_id text NOT NULL,
        change_id integer NOT NULL,
        recipient_email text NOT NULL,
        idempotency_key text NOT NULL,
        email_payload jsonb NOT NULL,
        score integer,
        evidence_url text,
        effective_date date,
        recommendation text,
        status text NOT NULL DEFAULT 'pending',
        provider_message_id text,
        accepted_at timestamp with time zone,
        attempt_count integer NOT NULL DEFAULT 1,
        history_repair_attempt_count integer NOT NULL DEFAULT 0,
        last_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
        failure_reason text,
        created_at timestamp with time zone NOT NULL DEFAULT now(),
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      )
    `));
    await db.execute(sql.raw(`
      ALTER TABLE urgent_alert_delivery_recoveries
      ADD COLUMN IF NOT EXISTS history_repair_attempt_count integer NOT NULL DEFAULT 0
    `));
    await db.execute(sql.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_change_unique
      ON urgent_alert_delivery_recoveries (workspace_id, change_id)
    `));

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Accepted alert terminal repair test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "accepted-repair@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Accepted alert terminal repair provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Accepted alert history repair fixture",
      accent: "#397c70",
    }).returning();
    [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Already accepted urgent alert",
      summary: "The provider already accepted this alert.",
      category: "policy",
      severity: "high",
      score: 90,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/accepted-alert-terminal-repair",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      notificationProxy.mockClear();
      await db.insert(urgentAlertDeliveryRecoveriesTable).values({
        workspaceId,
        changeId: change!.id,
        recipientEmail: "accepted-repair@example.com",
        idempotencyKey: `accepted-terminal-${workspaceId}`,
        emailPayload: {
          subject: "Already accepted urgent alert",
          html: "<p>Already accepted</p>",
          text: "Already accepted",
        },
        score: 90,
        evidenceUrl: "https://example.org/accepted-alert-terminal-repair",
        status: "accepted",
        providerMessageId: "accepted-terminal-provider-message",
        acceptedAt,
        lastAttemptAt: acceptedAt,
        createdAt: acceptedAt,
        updatedAt: acceptedAt,
      });
      await db.execute(sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $trigger$
        BEGIN
          IF NEW.change_id = ${change!.id} THEN
            RAISE EXCEPTION 'forced accepted alert history persistence failure';
          END IF;
          RETURN NEW;
        END;
        $trigger$
      `));
      await db.execute(sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE INSERT ON notification_deliveries
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()
      `));
      triggerCreated = true;

      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const attemptAt = new Date(acceptedAt.getTime() + attempt * 6 * 60_000);
        expect(await retryFailedNotificationDeliveries(workspaceId, attemptAt))
          .toEqual({ retried: 0, skipped: 1 });
      }

      const [repair] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(repair).toMatchObject({
        status: "repair_required",
        historyRepairAttemptCount: 5,
        providerMessageId: "accepted-terminal-provider-message",
      });
      expect(await listAcceptedAlertHistoryRepairs(workspaceId)).toMatchObject([{
        id: repair!.id,
        changeId: change!.id,
        subject: "Already accepted urgent alert",
        historyRepairAttemptCount: 5,
        acceptedAt,
      }]);
      expect(await queueUrgentAlert(
        change!.id,
        workspaceId,
        db,
        new Date(acceptedAt.getTime() + 40 * 60_000),
      )).toBeNull();
      expect(await retryFailedNotificationDeliveries(
        workspaceId,
        new Date(acceptedAt.getTime() + 42 * 60_000),
      )).toEqual({ retried: 0, skipped: 0 });
      expect(notificationProxy).not.toHaveBeenCalled();

      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON notification_deliveries`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      triggerCreated = false;

      expect(await retryAcceptedAlertHistoryRepair(workspaceId, repair!.id))
        .toEqual({ outcome: "completed" });
      const [delivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(delivery).toMatchObject({
        status: "accepted",
        changeId: change!.id,
        providerMessageId: "accepted-terminal-provider-message",
        sentAt: acceptedAt,
      });
      expect(await listAcceptedAlertHistoryRepairs(workspaceId)).toEqual([]);
      expect(notificationProxy).not.toHaveBeenCalled();
    } finally {
      if (triggerCreated) {
        await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON notification_deliveries`));
        await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
      }
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("serializes concurrent repairs of completed accepted history across separate database pools", async () => {
    const workspaceId = `urgent-alert-concurrent-completed-repair-${randomUUID()}`;
    const acceptedAt = new Date("2026-10-27T09:00:00.000Z");
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;
    let releaseRecoveryLock: (() => void) | undefined;
    let signalRecoveryLockAcquired: (() => void) | undefined;
    let heldRecoveryTransaction: Promise<unknown> | undefined;
    let firstRepair: Promise<Awaited<ReturnType<typeof retryAcceptedAlertHistoryRepair>>> | undefined;
    let secondRepair: Promise<Awaited<ReturnType<typeof retryAcceptedAlertHistoryRepair>>> | undefined;
    const recoveryLockAcquired = new Promise<void>((resolve) => {
      signalRecoveryLockAcquired = resolve;
    });
    const recoveryLockReleased = new Promise<void>((resolve) => {
      releaseRecoveryLock = resolve;
    });

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Concurrent completed alert repair test",
        createdBy: "test",
      });
      [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Concurrent repair provider",
        slug: workspaceId,
        category: "Test provider",
        description: "Completed accepted alert history repair fixture",
        accent: "#397c70",
      }).returning();
      [change] = await db.insert(changesTable).values({
        vendorId: vendor!.id,
        title: "Restore missing accepted history",
        summary: "The completed recovery lost its history row.",
        category: "policy",
        severity: "high",
        score: 93,
        sourceType: "web",
        beforeText: "Previous policy",
        afterText: "Updated policy",
        evidenceUrl: "https://example.org/concurrent-completed-alert-repair",
        analysisStatus: "complete",
        status: "needs_review",
      }).returning();

      const [recovery] = await db.insert(urgentAlertDeliveryRecoveriesTable).values({
        workspaceId,
        changeId: change!.id,
        recipientEmail: "accepted-snapshot@example.com",
        idempotencyKey: `concurrent-completed-repair-${workspaceId}`,
        emailPayload: {
          subject: "Accepted recovery snapshot",
          html: "<p>Accepted recovery snapshot</p>",
          text: "Accepted recovery snapshot",
        },
        score: 93,
        evidenceUrl: "https://example.org/concurrent-completed-alert-repair",
        recommendation: "Restore the original accepted snapshot.",
        status: "completed",
        providerMessageId: "completed-recovery-provider-message",
        acceptedAt,
        lastAttemptAt: acceptedAt,
      }).returning();

      heldRecoveryTransaction = db.transaction(async (transaction) => {
        await transaction.select()
          .from(urgentAlertDeliveryRecoveriesTable)
          .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery!.id))
          .limit(1)
          .for("update");
        signalRecoveryLockAcquired?.();
        await recoveryLockReleased;
      });
      await recoveryLockAcquired;

      notificationProxy.mockClear();
      firstRepair = retryAcceptedAlertHistoryRepair(
        workspaceId,
        recovery!.id,
        new Date("2026-10-27T10:00:00.000Z"),
        firstInstance.db,
      );
      secondRepair = retryAcceptedAlertHistoryRepair(
        workspaceId,
        recovery!.id,
        new Date("2026-10-27T10:01:00.000Z"),
        secondInstance.db,
      );
      await waitForBlockedUrgentAlertRecoveryLocks(2);
      releaseRecoveryLock?.();
      await heldRecoveryTransaction;

      const outcomes = await Promise.all([firstRepair, secondRepair]);
      expect(outcomes).toEqual(expect.arrayContaining([
        { outcome: "completed" },
        { outcome: "already_completed" },
      ]));

      const acceptedHistory = await db.select().from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.changeId, change!.id),
          eq(notificationDeliveriesTable.type, "urgent_alert"),
          eq(notificationDeliveriesTable.status, "accepted"),
        ));
      expect(acceptedHistory).toHaveLength(1);
      expect(acceptedHistory[0]).toMatchObject({
        recipientEmail: "accepted-snapshot@example.com",
        subject: "Accepted recovery snapshot",
        score: 93,
        evidenceUrl: "https://example.org/concurrent-completed-alert-repair",
        recommendation: "Restore the original accepted snapshot.",
        sentAt: acceptedAt,
        providerMessageId: "completed-recovery-provider-message",
      });
      expect(notificationProxy).not.toHaveBeenCalled();
    } finally {
      releaseRecoveryLock?.();
      await heldRecoveryTransaction?.catch(() => undefined);
      await Promise.allSettled([firstRepair, secondRepair].filter(
        (repair): repair is NonNullable<typeof repair> => repair !== undefined,
      ));
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("repairs an existing failed urgent-alert row without resending the accepted alert", async () => {
    const workspaceId = `urgent-alert-failed-row-repair-${randomUUID()}`;
    const acceptedAt = new Date("2026-10-27T09:00:00.000Z");
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Failed alert history repair test",
      createdBy: "test",
    });
    [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Failed alert repair provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Failed urgent-alert history repair fixture",
      accent: "#397c70",
    }).returning();
    [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Repair an already accepted urgent alert",
      summary: "A failed history row must reflect the provider's acceptance.",
      category: "policy",
      severity: "high",
      score: 90,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/failed-row-alert-repair",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      notificationProxy.mockClear();
      const [recovery] = await db.insert(urgentAlertDeliveryRecoveriesTable).values({
        workspaceId,
        changeId: change!.id,
        recipientEmail: "failed-row-repair@example.com",
        idempotencyKey: `failed-row-repair-${workspaceId}`,
        emailPayload: {
          subject: "Accepted urgent alert",
          html: "<p>Accepted urgent alert</p>",
          text: "Accepted urgent alert",
        },
        score: 90,
        evidenceUrl: "https://example.org/failed-row-alert-repair",
        status: "repair_required",
        providerMessageId: "original-accepted-provider-message",
        acceptedAt,
        lastAttemptAt: acceptedAt,
      }).returning();
      const [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "urgent_alert",
        status: "failed",
        recipientEmail: "failed-row-repair@example.com",
        changeId: change!.id,
        subject: "Failed delivery history",
        score: 90,
        evidenceUrl: "https://example.org/failed-row-alert-repair",
        sentAt: new Date("2026-10-27T08:55:00.000Z"),
        attemptCount: 1,
        failureReason: "Delivery history was not reconciled",
      }).returning();

      expect(await retryAcceptedAlertHistoryRepair(workspaceId, recovery!.id))
        .toEqual({ outcome: "completed" });

      const [repairedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(repairedDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "accepted",
        attemptCount: 2,
        providerMessageId: "original-accepted-provider-message",
        sentAt: acceptedAt,
      });
      const [completedRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery!.id));
      expect(completedRecovery?.status).toBe("completed");
      expect(notificationProxy).not.toHaveBeenCalled();
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("leaves matching accepted urgent-alert history unchanged during manual repair", async () => {
    const workspaceId = `urgent-alert-accepted-row-manual-repair-${randomUUID()}`;
    const acceptedAt = new Date("2026-10-27T09:00:00.000Z");
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Accepted alert manual repair test",
      createdBy: "test",
    });
    [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Accepted alert repair provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Accepted urgent-alert manual repair fixture",
      accent: "#397c70",
    }).returning();
    [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Complete repair without rewriting accepted history",
      summary: "Manual repair should only complete its recovery record.",
      category: "policy",
      severity: "high",
      score: 90,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/accepted-row-manual-repair",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      notificationProxy.mockClear();
      const [recovery] = await db.insert(urgentAlertDeliveryRecoveriesTable).values({
        workspaceId,
        changeId: change!.id,
        recipientEmail: "recovery-snapshot@example.com",
        idempotencyKey: `accepted-row-manual-repair-${workspaceId}`,
        emailPayload: {
          subject: "Recovery snapshot subject",
          html: "<p>Recovery snapshot body</p>",
          text: "Recovery snapshot body",
        },
        score: 94,
        evidenceUrl: "https://example.org/recovery-snapshot",
        effectiveDate: "2026-12-15",
        recommendation: "Use the recovery snapshot.",
        status: "repair_required",
        providerMessageId: "recovery-snapshot-provider-id",
        acceptedAt,
        lastAttemptAt: acceptedAt,
      }).returning();
      const [originalDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "urgent_alert",
        status: "accepted",
        recipientEmail: "accepted-history@example.com",
        changeId: change!.id,
        subject: "Original accepted delivery subject",
        score: 81,
        evidenceUrl: "https://example.org/original-accepted-delivery",
        effectiveDate: "2026-11-30",
        recommendation: "Keep the original delivery details.",
        sentAt: new Date("2026-10-27T08:59:00.000Z"),
        attemptCount: 3,
        failureReason: null,
        providerMessageId: "original-accepted-provider-id",
      }).returning();

      expect(await listAcceptedAlertHistoryRepairs(workspaceId)).toEqual([]);
      expect(await retryAcceptedAlertHistoryRepair(workspaceId, recovery!.id))
        .toEqual({ outcome: "completed" });

      const [deliveryAfterRepair] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, originalDelivery!.id));
      expect(deliveryAfterRepair).toEqual(originalDelivery);
      const [completedRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery!.id));
      expect(completedRecovery?.status).toBe("completed");
      expect(notificationProxy).not.toHaveBeenCalled();
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("restores missing history for completed recoveries only within their workspace", async () => {
    const workspaceId = `completed-alert-history-repair-${randomUUID()}`;
    const otherWorkspaceId = `other-completed-alert-history-repair-${randomUUID()}`;
    const acceptedAt = new Date("2026-10-27T09:00:00.000Z");
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;

    await db.insert(vendorWatchWorkspacesTable).values([
      { id: workspaceId, name: "Completed alert history repair test", createdBy: "test" },
      { id: otherWorkspaceId, name: "Other alert repair workspace", createdBy: "test" },
    ]);
    [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Completed history repair provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Completed urgent-alert history repair fixture",
      accent: "#397c70",
    }).returning();
    [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Restore completed alert history",
      summary: "The accepted history row was later lost.",
      category: "policy",
      severity: "high",
      score: 90,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/completed-alert-history-repair",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      notificationProxy.mockClear();
      const [recovery] = await db.insert(urgentAlertDeliveryRecoveriesTable).values({
        workspaceId,
        changeId: change!.id,
        recipientEmail: "completed-repair@example.com",
        idempotencyKey: `completed-history-repair-${workspaceId}`,
        emailPayload: {
          subject: "Saved accepted alert",
          html: "<p>Saved accepted alert</p>",
          text: "Saved accepted alert",
        },
        score: 90,
        evidenceUrl: "https://example.org/completed-alert-history-repair",
        status: "completed",
        providerMessageId: "completed-repair-provider-message",
        acceptedAt,
        lastAttemptAt: acceptedAt,
      }).returning();

      expect(await listAcceptedAlertHistoryRepairs(workspaceId)).toMatchObject([{
        id: recovery!.id,
        changeId: change!.id,
        recipientEmail: "completed-repair@example.com",
        subject: "Saved accepted alert",
        acceptedAt,
      }]);
      expect(await listAcceptedAlertHistoryRepairs(otherWorkspaceId)).toEqual([]);
      expect(await retryAcceptedAlertHistoryRepair(otherWorkspaceId, recovery!.id))
        .toEqual({ outcome: "not_found" });
      expect(await retryAcceptedAlertHistoryRepair(workspaceId, recovery!.id))
        .toEqual({ outcome: "completed" });

      const [restoredDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(restoredDelivery).toMatchObject({
        workspaceId,
        type: "urgent_alert",
        status: "accepted",
        recipientEmail: "completed-repair@example.com",
        changeId: change!.id,
        subject: "Saved accepted alert",
        sentAt: acceptedAt,
        providerMessageId: "completed-repair-provider-message",
      });
      expect(await listAcceptedAlertHistoryRepairs(workspaceId)).toEqual([]);
      expect(notificationProxy).not.toHaveBeenCalled();
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(vendorWatchWorkspacesTable)
        .where(inArray(vendorWatchWorkspacesTable.id, [workspaceId, otherWorkspaceId]));
    }
  });

  it("serializes concurrent manual repairs without changing accepted urgent-alert history", async () => {
    const workspaceId = `urgent-alert-parallel-manual-repair-${randomUUID()}`;
    const acceptedAt = new Date("2026-10-27T09:00:00.000Z");
    const repairAt = new Date("2026-10-27T09:06:00.000Z");
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let releaseRecoveryLock: (() => void) | undefined;
    let signalRecoveryLockAcquired: (() => void) | undefined;
    const recoveryLockReleased = new Promise<void>((resolve) => {
      releaseRecoveryLock = resolve;
    });
    const recoveryLockAcquired = new Promise<void>((resolve) => {
      signalRecoveryLockAcquired = resolve;
    });
    let heldRecoveryTransaction: Promise<unknown> | undefined;
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;

    try {
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Concurrent accepted alert manual repair test",
        createdBy: "test",
      });
      [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Concurrent manual repair provider",
        slug: workspaceId,
        category: "Test provider",
        description: "Concurrent accepted urgent-alert manual repair fixture",
        accent: "#397c70",
      }).returning();
      [change] = await db.insert(changesTable).values({
        vendorId: vendor!.id,
        title: "Preserve concurrently repaired alert history",
        summary: "Concurrent repairs must not rewrite the accepted delivery.",
        category: "policy",
        severity: "high",
        score: 90,
        sourceType: "web",
        beforeText: "Previous policy",
        afterText: "Updated policy",
        evidenceUrl: "https://example.org/concurrent-manual-alert-repair",
        analysisStatus: "complete",
        status: "needs_review",
      }).returning();

      notificationProxy.mockClear();
      const [recovery] = await db.insert(urgentAlertDeliveryRecoveriesTable).values({
        workspaceId,
        changeId: change!.id,
        recipientEmail: "recovery-snapshot@example.com",
        idempotencyKey: `concurrent-manual-repair-${workspaceId}`,
        emailPayload: {
          subject: "Recovery snapshot subject",
          html: "<p>Recovery snapshot body</p>",
          text: "Recovery snapshot body",
        },
        score: 94,
        evidenceUrl: "https://example.org/recovery-snapshot",
        effectiveDate: "2026-12-15",
        recommendation: "Use the recovery snapshot.",
        status: "repair_required",
        providerMessageId: "recovery-snapshot-provider-id",
        acceptedAt,
        lastAttemptAt: acceptedAt,
      }).returning();
      const [originalDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "urgent_alert",
        status: "accepted",
        recipientEmail: "accepted-history@example.com",
        changeId: change!.id,
        subject: "Original accepted delivery subject",
        score: 81,
        evidenceUrl: "https://example.org/original-accepted-delivery",
        effectiveDate: "2026-11-30",
        recommendation: "Keep the original delivery details.",
        sentAt: new Date("2026-10-27T08:59:00.000Z"),
        attemptCount: 3,
        failureReason: null,
        providerMessageId: "original-accepted-provider-id",
      }).returning();

      heldRecoveryTransaction = db.transaction(async (transaction) => {
        await transaction.select()
          .from(urgentAlertDeliveryRecoveriesTable)
          .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery!.id))
          .limit(1)
          .for("update");
        signalRecoveryLockAcquired?.();
        await recoveryLockReleased;
      });
      await recoveryLockAcquired;

      const firstRepair = retryAcceptedAlertHistoryRepair(
        workspaceId,
        recovery!.id,
        repairAt,
        firstInstance.db,
      );
      const secondRepair = retryAcceptedAlertHistoryRepair(
        workspaceId,
        recovery!.id,
        repairAt,
        secondInstance.db,
      );
      await waitForBlockedUrgentAlertRecoveryLocks(2);
      releaseRecoveryLock?.();
      await heldRecoveryTransaction;

      expect(await Promise.all([firstRepair, secondRepair])).toEqual(expect.arrayContaining([
        { outcome: "completed" },
        { outcome: "already_completed" },
      ]));

      const [deliveryAfterRepair] = await db.select()
        .from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, originalDelivery!.id));
      expect(deliveryAfterRepair).toEqual(originalDelivery);
      const [completedRecovery] = await db.select()
        .from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery!.id));
      expect(completedRecovery).toMatchObject({
        status: "completed",
        failureReason: null,
        updatedAt: repairAt,
      });
      expect(await retryAcceptedAlertHistoryRepair(
        workspaceId,
        recovery!.id,
        repairAt,
      )).toEqual({ outcome: "already_completed" });
      expect(notificationProxy).not.toHaveBeenCalled();
    } finally {
      releaseRecoveryLock?.();
      await heldRecoveryTransaction?.catch(() => undefined);
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("preserves accepted urgent-alert history during scheduled recovery", async () => {
    const workspaceId = `urgent-alert-preserved-history-${randomUUID()}`;
    const attemptedAt = new Date("2026-10-26T09:00:00.000Z");
    const recoveryAt = new Date("2026-10-26T09:06:00.000Z");
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;

    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS urgent_alert_delivery_recoveries (
        id serial PRIMARY KEY,
        workspace_id text NOT NULL,
        change_id integer NOT NULL,
        recipient_email text NOT NULL,
        idempotency_key text NOT NULL,
        email_payload jsonb NOT NULL,
        score integer,
        evidence_url text,
        effective_date date,
        recommendation text,
        status text NOT NULL DEFAULT 'pending',
        provider_message_id text,
        accepted_at timestamp with time zone,
        attempt_count integer NOT NULL DEFAULT 1,
        history_repair_attempt_count integer NOT NULL DEFAULT 0,
        last_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
        failure_reason text,
        created_at timestamp with time zone NOT NULL DEFAULT now(),
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      )
    `));
    await db.execute(sql.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_change_unique
      ON urgent_alert_delivery_recoveries (workspace_id, change_id)
    `));
    await db.execute(sql.raw(`
      CREATE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_retry_index
      ON urgent_alert_delivery_recoveries (workspace_id, status, last_attempt_at)
    `));

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Preserved accepted alert history test",
      createdBy: "test",
    });
    [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Preserved history test provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Accepted alert recovery history fixture",
      accent: "#397c70",
    }).returning();
    [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Recover without rewriting accepted history",
      summary: "Scheduled recovery should leave accepted delivery details unchanged.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/preserved-alert-history",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      notificationProxy.mockClear();
      await db.insert(urgentAlertDeliveryRecoveriesTable).values({
        workspaceId,
        changeId: change!.id,
        recipientEmail: "recovery-snapshot@example.com",
        idempotencyKey: `preserved-history-${workspaceId}`,
        emailPayload: {
          subject: "Recovery snapshot subject",
          html: "<p>Recovery snapshot body</p>",
          text: "Recovery snapshot body",
        },
        score: 94,
        evidenceUrl: "https://example.org/recovery-snapshot",
        effectiveDate: "2026-12-15",
        recommendation: "Use the recovery snapshot.",
        status: "accepted",
        providerMessageId: "recovery-snapshot-provider-id",
        acceptedAt: attemptedAt,
        lastAttemptAt: attemptedAt,
        createdAt: attemptedAt,
        updatedAt: attemptedAt,
      });
      const [originalDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "urgent_alert",
        status: "accepted",
        recipientEmail: "saved-delivery@example.com",
        changeId: change!.id,
        subject: "Original saved delivery subject",
        score: 81,
        evidenceUrl: "https://example.org/original-saved-delivery",
        effectiveDate: "2026-11-30",
        recommendation: "Keep the original delivery details.",
        sentAt: new Date("2026-10-26T08:59:00.000Z"),
        attemptCount: 3,
        providerMessageId: "original-saved-delivery-provider-id",
      }).returning();

      expect(await retryFailedNotificationDeliveries(workspaceId, recoveryAt))
        .toEqual({ retried: 1, skipped: 0 });
      expect(notificationProxy).not.toHaveBeenCalled();

      const [deliveryAfterRecovery] = await db.select()
        .from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      expect(deliveryAfterRecovery).toEqual(originalDelivery);
      const [completedRecovery] = await db.select()
        .from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(completedRecovery?.status).toBe("completed");
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("records accepted urgent-alert history once when two API instances recover it concurrently", async () => {
    const workspaceId = `urgent-alert-parallel-recovery-${randomUUID()}`;
    const attemptedAt = new Date("2026-10-26T09:00:00.000Z");
    const recoveryAt = new Date("2026-10-26T09:06:00.000Z");
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let releaseRecoveryLock: (() => void) | undefined;
    let signalRecoveryLockAcquired: (() => void) | undefined;
    const recoveryLockReleased = new Promise<void>((resolve) => {
      releaseRecoveryLock = resolve;
    });
    const recoveryLockAcquired = new Promise<void>((resolve) => {
      signalRecoveryLockAcquired = resolve;
    });
    let heldRecoveryTransaction: Promise<unknown> | undefined;

    // Development databases can lag checked-in migrations; ensure this test's
    // durable recovery table exists when run independently.
    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS urgent_alert_delivery_recoveries (
        id serial PRIMARY KEY,
        workspace_id text NOT NULL,
        change_id integer NOT NULL,
        recipient_email text NOT NULL,
        idempotency_key text NOT NULL,
        email_payload jsonb NOT NULL,
        score integer,
        evidence_url text,
        effective_date date,
        recommendation text,
        status text NOT NULL DEFAULT 'pending',
        provider_message_id text,
        accepted_at timestamp with time zone,
        attempt_count integer NOT NULL DEFAULT 1,
        history_repair_attempt_count integer NOT NULL DEFAULT 0,
        last_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
        failure_reason text,
        created_at timestamp with time zone NOT NULL DEFAULT now(),
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      )
    `));
    await db.execute(sql.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_change_unique
      ON urgent_alert_delivery_recoveries (workspace_id, change_id)
    `));
    await db.execute(sql.raw(`
      CREATE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_retry_index
      ON urgent_alert_delivery_recoveries (workspace_id, status, last_attempt_at)
    `));

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Concurrent accepted alert recovery test",
      createdBy: "test",
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "concurrent-recovery@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Concurrent recovery test provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Accepted urgent-alert recovery concurrency fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Recover one accepted provider alert",
      summary: "Both API instances must record the accepted message only once.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/concurrent-accepted-alert-recovery",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      notificationProxy.mockClear();
      await db.insert(urgentAlertDeliveryRecoveriesTable).values({
        workspaceId,
        changeId: change!.id,
        recipientEmail: "concurrent-recovery@example.com",
        idempotencyKey: `accepted-alert-${workspaceId}`,
        emailPayload: {
          subject: "Accepted urgent alert",
          html: "<p>Already accepted by the provider</p>",
          text: "Already accepted by the provider",
        },
        score: 88,
        evidenceUrl: "https://example.org/concurrent-accepted-alert-recovery",
        status: "accepted",
        providerMessageId: "provider-accepted-concurrent-recovery",
        acceptedAt: attemptedAt,
        lastAttemptAt: attemptedAt,
        createdAt: attemptedAt,
        updatedAt: attemptedAt,
      });
      const [originalDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "urgent_alert",
        status: "accepted",
        recipientEmail: "original-concurrent-delivery@example.com",
        changeId: change!.id,
        subject: "Original concurrent delivery subject",
        score: 61,
        evidenceUrl: "https://example.org/original-concurrent-delivery",
        effectiveDate: "2026-11-08",
        recommendation: "Preserve this previously saved recommendation.",
        sentAt: new Date("2026-10-26T08:58:00.000Z"),
        attemptCount: 4,
        providerMessageId: "original-concurrent-delivery-provider-id",
      }).returning();

      heldRecoveryTransaction = db.transaction(async (transaction) => {
        await transaction.select()
          .from(urgentAlertDeliveryRecoveriesTable)
          .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId))
          .limit(1)
          .for("update");
        signalRecoveryLockAcquired?.();
        await recoveryLockReleased;
      });
      await recoveryLockAcquired;

      const firstRecovery = retryFailedNotificationDeliveries(
        workspaceId,
        recoveryAt,
        firstInstance.db,
      );
      const secondRecovery = retryFailedNotificationDeliveries(
        workspaceId,
        recoveryAt,
        secondInstance.db,
      );
      await waitForBlockedUrgentAlertRecoveryLocks(2);
      releaseRecoveryLock?.();
      await heldRecoveryTransaction;

      const results = await Promise.all([firstRecovery, secondRecovery]);
      expect(results).toEqual(expect.arrayContaining([
        { retried: 1, skipped: 0 },
        { retried: 0, skipped: 1 },
      ]));
      expect(notificationProxy).not.toHaveBeenCalled();

      const acceptedHistory = await db.select()
        .from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.changeId, change!.id),
          eq(notificationDeliveriesTable.type, "urgent_alert"),
          eq(notificationDeliveriesTable.status, "accepted"),
        ));
      expect(acceptedHistory).toHaveLength(1);
      expect(acceptedHistory[0]).toEqual(originalDelivery);
      const [completedRecovery] = await db.select()
        .from(urgentAlertDeliveryRecoveriesTable)
        .where(and(
          eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
          eq(urgentAlertDeliveryRecoveriesTable.changeId, change!.id),
        ));
      expect(completedRecovery).toMatchObject({
        status: "completed",
        updatedAt: recoveryAt,
      });
    } finally {
      releaseRecoveryLock?.();
      await heldRecoveryTransaction?.catch(() => undefined);
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("sends the saved message after a change edit and only once when recoveries overlap", async () => {
    const workspaceId = `urgent-alert-pending-parallel-recovery-${randomUUID()}`;
    const attemptedAt = new Date("2026-10-26T09:00:00.000Z");
    const recoveryAt = new Date("2026-10-26T09:06:00.000Z");
    const idempotencyKey = `pending-alert-${workspaceId}`;
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let releaseRecoveryLock: (() => void) | undefined;
    let signalRecoveryLockAcquired: (() => void) | undefined;
    const recoveryLockReleased = new Promise<void>((resolve) => {
      releaseRecoveryLock = resolve;
    });
    const recoveryLockAcquired = new Promise<void>((resolve) => {
      signalRecoveryLockAcquired = resolve;
    });
    let heldRecoveryTransaction: Promise<unknown> | undefined;
    const providerDeliveries = new Map<string, string>();
    let providerAcceptedDeliveries = 0;
    const savedPayload = {
      subject: "Original provider policy alert",
      html: "<p>Original saved policy message</p>",
      text: "Original saved policy message",
    };
    const providerRequests: Array<{
      recipient: string[];
      subject: string;
      html: string;
      text: string;
      idempotencyKey: string;
    }> = [];

    // Development databases can lag checked-in migrations; ensure this test's
    // durable recovery table exists when run independently.
    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS urgent_alert_delivery_recoveries (
        id serial PRIMARY KEY,
        workspace_id text NOT NULL,
        change_id integer NOT NULL,
        recipient_email text NOT NULL,
        idempotency_key text NOT NULL,
        email_payload jsonb NOT NULL,
        score integer,
        evidence_url text,
        effective_date date,
        recommendation text,
        status text NOT NULL DEFAULT 'pending',
        provider_message_id text,
        accepted_at timestamp with time zone,
        attempt_count integer NOT NULL DEFAULT 1,
        history_repair_attempt_count integer NOT NULL DEFAULT 0,
        last_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
        failure_reason text,
        created_at timestamp with time zone NOT NULL DEFAULT now(),
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      )
    `));
    await db.execute(sql.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_change_unique
      ON urgent_alert_delivery_recoveries (workspace_id, change_id)
    `));
    await db.execute(sql.raw(`
      CREATE INDEX IF NOT EXISTS urgent_alert_delivery_recoveries_workspace_retry_index
      ON urgent_alert_delivery_recoveries (workspace_id, status, last_attempt_at)
    `));

    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Concurrent pending alert recovery test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "pending-recovery@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Pending recovery test provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Pending urgent-alert recovery concurrency fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Recover one pending provider alert",
      summary: "Both API instances must not send the pending message twice.",
      category: "policy",
      severity: "high",
      score: 88,
      effectiveDate: "2026-11-30",
      recommendation: "Review the original policy change.",
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/concurrent-pending-alert-recovery",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async (_service, _path, options) => {
        const headers = options?.headers as Record<string, string>;
        const key = headers["Idempotency-Key"];
        const body = JSON.parse(String(options?.body)) as {
          to: string[];
          subject: string;
          html: string;
          text: string;
        };
        providerRequests.push({
          recipient: body.to,
          subject: body.subject,
          html: body.html,
          text: body.text,
          idempotencyKey: key,
        });
        let providerMessageId = providerDeliveries.get(key);
        if (!providerMessageId) {
          providerMessageId = "provider-accepted-pending-recovery";
          providerDeliveries.set(key, providerMessageId);
          providerAcceptedDeliveries += 1;
        }
        return new Response(
          JSON.stringify({ id: providerMessageId }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      await db.insert(urgentAlertDeliveryRecoveriesTable).values({
        workspaceId,
        changeId: change!.id,
        recipientEmail: "pending-recovery@example.com",
        idempotencyKey,
        emailPayload: savedPayload,
        score: 88,
        effectiveDate: "2026-11-30",
        recommendation: "Review the original policy change.",
        evidenceUrl: "https://example.org/concurrent-pending-alert-recovery",
        status: "pending",
        lastAttemptAt: attemptedAt,
        createdAt: attemptedAt,
        updatedAt: attemptedAt,
      });

      await db.update(notificationPreferencesTable)
        .set({ notificationEmail: "updated-pending-recovery@example.com" })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.update(changesTable)
        .set({
          title: "Edited provider policy",
          summary: "The change was edited after its alert was queued.",
          score: 42,
          effectiveDate: "2027-02-15",
          recommendation: "Review the edited policy instead.",
          evidenceUrl: "https://example.org/edited-pending-alert",
        })
        .where(eq(changesTable.id, change!.id));

      heldRecoveryTransaction = db.transaction(async (transaction) => {
        await transaction.select()
          .from(urgentAlertDeliveryRecoveriesTable)
          .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId))
          .limit(1)
          .for("update");
        signalRecoveryLockAcquired?.();
        await recoveryLockReleased;
      });
      await recoveryLockAcquired;

      const firstRecovery = retryFailedNotificationDeliveries(
        workspaceId,
        recoveryAt,
        firstInstance.db,
      );
      const secondRecovery = retryFailedNotificationDeliveries(
        workspaceId,
        recoveryAt,
        secondInstance.db,
      );
      await waitForBlockedUrgentAlertRecoveryLocks(2);
      releaseRecoveryLock?.();
      await heldRecoveryTransaction;

      const results = await Promise.all([firstRecovery, secondRecovery]);
      expect(results).toEqual(expect.arrayContaining([
        { retried: 1, skipped: 0 },
        { retried: 0, skipped: 1 },
      ]));
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      expect(providerAcceptedDeliveries).toBe(1);
      expect([...providerDeliveries.keys()]).toEqual([idempotencyKey]);
      expect(providerRequests).toEqual([{
        recipient: ["pending-recovery@example.com"],
        ...savedPayload,
        idempotencyKey,
      }]);

      const acceptedHistory = await db.select()
        .from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.changeId, change!.id),
          eq(notificationDeliveriesTable.type, "urgent_alert"),
          eq(notificationDeliveriesTable.status, "accepted"),
        ));
      expect(acceptedHistory).toHaveLength(1);
      expect(acceptedHistory[0]).toMatchObject({
        recipientEmail: "pending-recovery@example.com",
        providerMessageId: "provider-accepted-pending-recovery",
        subject: savedPayload.subject,
        score: 88,
        effectiveDate: "2026-11-30",
        recommendation: "Review the original policy change.",
        evidenceUrl: "https://example.org/concurrent-pending-alert-recovery",
      });

      const [completedRecovery] = await db.select()
        .from(urgentAlertDeliveryRecoveriesTable)
        .where(and(
          eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
          eq(urgentAlertDeliveryRecoveriesTable.changeId, change!.id),
        ));
      expect(completedRecovery).toMatchObject({
        status: "completed",
        idempotencyKey,
        providerMessageId: "provider-accepted-pending-recovery",
        acceptedAt: recoveryAt,
        attemptCount: 2,
      });
    } finally {
      releaseRecoveryLock?.();
      await heldRecoveryTransaction?.catch(() => undefined);
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("retries older failed urgent alerts without recovery history after the delivery cooldown", async () => {
    const workspaceId = `legacy-urgent-retry-${randomUUID()}`;
    const failedAt = new Date("2026-10-26T09:00:00.000Z");
    const earlyRetryAt = new Date("2026-10-26T09:04:00.000Z");
    const eligibleRetryAt = new Date("2026-10-26T09:06:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Legacy urgent alert retry test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "legacy-urgent-retry@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Legacy urgent alert provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Legacy urgent alert retry fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Previously failed urgent alert",
      summary: "A failed alert predating recovery history.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/legacy-urgent-retry",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      const [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "urgent_alert",
        status: "failed",
        recipientEmail: "legacy-urgent-retry@example.com",
        changeId: change!.id,
        subject: "Previously failed urgent alert",
        score: 88,
        evidenceUrl: "https://example.org/legacy-urgent-retry",
        sentAt: failedAt,
        attemptCount: 1,
        failureReason: "Temporary provider failure",
      }).returning();

      expect(await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId))).toEqual([]);

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "legacy-urgent-retry-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));

      expect(await retryNotificationDelivery(workspaceId, failedDelivery!.id, earlyRetryAt))
        .toEqual({
          outcome: "not_ready",
          reason: "Please wait five minutes between delivery attempts",
        });
      expect(notificationProxy).not.toHaveBeenCalled();

      expect(await retryNotificationDelivery(workspaceId, failedDelivery!.id, eligibleRetryAt))
        .toEqual({
          outcome: "completed",
          result: { retried: 1, skipped: 0 },
        });
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const [retriedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(retriedDelivery).toMatchObject({
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "legacy-urgent-retry@example.com",
        providerMessageId: "legacy-urgent-retry-accepted",
      });
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps the saved urgent-alert message when an admin retries after the change is edited", async () => {
    const workspaceId = `manual-urgent-disabled-retry-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Manual urgent alert retry test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "manual-urgent-retry@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Manual urgent retry provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Manual urgent alert retry fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Failed alert to retry manually",
      summary: "The failed alert must remain unchanged while urgent alerts are disabled.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/manual-urgent-disabled-retry",
      effectiveDate: "2026-11-15",
      recommendation: "Review the original retention terms.",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));
      const failedDelivery = await queueUrgentAlert(change!.id, workspaceId, db, firstAttemptAt);
      expect(failedDelivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "manual-urgent-retry@example.com",
        sentAt: firstAttemptAt,
      });
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const [pendingRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(pendingRecovery).toMatchObject({
        status: "pending",
        recipientEmail: "manual-urgent-retry@example.com",
        score: 88,
        evidenceUrl: "https://example.org/manual-urgent-disabled-retry",
        effectiveDate: "2026-11-15",
        recommendation: "Review the original retention terms.",
      });
      const originalPayload = pendingRecovery!.emailPayload;
      const originalRequest = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body));
      const originalIdempotencyKey =
        (notificationProxy.mock.calls[0]?.[2]?.headers as Record<string, string>)["Idempotency-Key"];
      expect(originalIdempotencyKey).toBe(pendingRecovery!.idempotencyKey);

      await db.update(notificationPreferencesTable)
        .set({ urgentAlertsEnabled: false })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      const retryWhileDisabled = await retryNotificationDelivery(
        workspaceId,
        failedDelivery!.id,
        retryAt,
      );
      expect(retryWhileDisabled).toEqual({
        outcome: "not_ready",
        reason: "Urgent alert delivery is disabled",
      });
      expect(notificationProxy).toHaveBeenCalledTimes(1);
      const [unchangedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(unchangedDelivery).toEqual(failedDelivery);

      await db.update(notificationPreferencesTable)
        .set({
          urgentAlertsEnabled: true,
          notificationEmail: "manual-urgent-updated@example.com",
        })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.update(changesTable)
        .set({
          title: "Edited alert after provider failure",
          summary: "This edited summary must not replace the saved alert.",
          score: 96,
          evidenceUrl: "https://example.org/manual-urgent-edited",
          effectiveDate: "2027-01-01",
          recommendation: "Use the edited retention terms.",
        })
        .where(eq(changesTable.id, change!.id));
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ id: "manual-urgent-alert-opted-in-retry" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      const retryAfterOptIn = await retryNotificationDelivery(
        workspaceId,
        failedDelivery!.id,
        retryAt,
      );
      expect(retryAfterOptIn).toEqual({
        outcome: "completed",
        result: { retried: 1, skipped: 0 },
      });
      expect(notificationProxy).toHaveBeenCalledTimes(2);
      const retryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body));
      const retryIdempotencyKey =
        (notificationProxy.mock.calls[1]?.[2]?.headers as Record<string, string>)["Idempotency-Key"];
      expect(retryRequest).toEqual(originalRequest);
      expect(retryRequest.to).toEqual(["manual-urgent-retry@example.com"]);
      expect(retryIdempotencyKey).toBe(originalIdempotencyKey);
      const [retriedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(retriedDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "manual-urgent-retry@example.com",
        providerMessageId: "manual-urgent-alert-opted-in-retry",
        subject: originalPayload.subject,
        score: 88,
        evidenceUrl: "https://example.org/manual-urgent-disabled-retry",
        effectiveDate: "2026-11-15",
        recommendation: "Review the original retention terms.",
        failureReason: null,
      });
      const [acceptedRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(acceptedRecovery).toMatchObject({
        status: "accepted",
        recipientEmail: "manual-urgent-retry@example.com",
        idempotencyKey: originalIdempotencyKey,
        emailPayload: originalPayload,
        score: 88,
        evidenceUrl: "https://example.org/manual-urgent-disabled-retry",
        effectiveDate: "2026-11-15",
        recommendation: "Review the original retention terms.",
      });
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("sends only one provider request when two admins retry the same urgent alert", async () => {
    const workspaceId = `manual-urgent-concurrent-retry-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Concurrent manual urgent retry test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "concurrent-urgent-retry@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Concurrent urgent retry provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Concurrent manual urgent alert retry fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Urgent alert for concurrent retry",
      summary: "Two administrators attempt to retry the same failed alert.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/concurrent-urgent-retry",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    let finishProviderRequest!: (response: Response) => void;
    let providerRequestStarted!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      providerRequestStarted = resolve;
    });
    const providerResponse = new Promise<Response>((resolve) => {
      finishProviderRequest = resolve;
    });

    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: "temporary provider failure" }),
        { status: 500, headers: { "content-type": "application/json" } },
      )));
      const failedDelivery = await queueUrgentAlert(change!.id, workspaceId, db, firstAttemptAt);
      expect(failedDelivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "concurrent-urgent-retry@example.com",
      });
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      const [legacyRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(legacyRecovery).toBeUndefined();

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async () => {
        providerRequestStarted();
        return providerResponse;
      });

      const firstRetry = retryNotificationDelivery(workspaceId, failedDelivery!.id, retryAt);
      await providerStarted;
      const secondRetry = retryNotificationDelivery(workspaceId, failedDelivery!.id, retryAt);
      await waitForBlockedNotificationDeliveryLock();

      expect(notificationProxy).toHaveBeenCalledTimes(1);
      finishProviderRequest(new Response(
        JSON.stringify({ id: "single-concurrent-urgent-retry-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));

      const [firstResult, secondResult] = await Promise.all([firstRetry, secondRetry]);
      expect(firstResult).toEqual({
        outcome: "completed",
        result: { retried: 1, skipped: 0 },
      });
      expect(secondResult).toEqual({
        outcome: "not_ready",
        reason: "The delivery must be repaired before it can be retried",
      });
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const [persistedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(persistedDelivery).toMatchObject({
        id: failedDelivery!.id,
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "concurrent-urgent-retry@example.com",
        providerMessageId: "single-concurrent-urgent-retry-message",
        failureReason: null,
      });
      const [acceptedRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(acceptedRecovery).toMatchObject({
        status: "accepted",
        recipientEmail: "concurrent-urgent-retry@example.com",
        providerMessageId: "single-concurrent-urgent-retry-message",
      });
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("sends a first urgent alert only once across separate API database pools", async () => {
    const workspaceId = `urgent-alert-parallel-first-send-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-27T09:00:00.000Z");
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;
    let finishProviderRequest!: (response: Response) => void;
    let providerRequestStarted!: () => void;
    const providerResponse = new Promise<Response>((resolve) => {
      finishProviderRequest = resolve;
    });
    const providerStarted = new Promise<void>((resolve) => {
      providerRequestStarted = resolve;
    });

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Cross-pool first urgent alert test",
        createdBy: "test",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-${workspaceId}`,
        currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "first-send@example.com",
        urgentAlertsEnabled: true,
        urgentThreshold: 75,
      });
      [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Cross-pool first urgent provider",
        slug: workspaceId,
        category: "Test provider",
        description: "Initial urgent alert sent by separate API pools",
        accent: "#397c70",
      }).returning();
      [change] = await db.insert(changesTable).values({
        vendorId: vendor!.id,
        title: "Initial alert processed by two workers",
        summary: "Separate workers must send a first urgent alert only once.",
        category: "policy",
        severity: "high",
        score: 88,
        sourceType: "web",
        beforeText: "Previous policy",
        afterText: "Updated policy",
        evidenceUrl: "https://example.org/parallel-first-urgent-alert",
        analysisStatus: "complete",
        status: "needs_review",
      }).returning();

      expect(await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId))).toEqual([]);
      expect(await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId))).toEqual([]);

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async () => {
        providerRequestStarted();
        return providerResponse;
      });

      const firstSend = queueUrgentAlert(
        change!.id,
        workspaceId,
        firstInstance.db,
        firstAttemptAt,
      );
      await Promise.race([
        providerStarted,
        firstSend.then(() => {
          throw new Error("The first urgent alert finished before contacting the provider");
        }),
      ]);
      const secondSend = queueUrgentAlert(
        change!.id,
        workspaceId,
        secondInstance.db,
        firstAttemptAt,
      );
      await waitForBlockedUrgentAlertLock();

      expect(notificationProxy).toHaveBeenCalledTimes(1);
      finishProviderRequest(new Response(
        JSON.stringify({ id: "parallel-first-urgent-alert-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));

      const [firstResult, secondResult] = await Promise.all([firstSend, secondSend]);
      expect(firstResult).toMatchObject({
        status: "accepted",
        recipientEmail: "first-send@example.com",
        providerMessageId: "parallel-first-urgent-alert-accepted",
      });
      expect(secondResult).toBeNull();
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const acceptedHistory = await db.select().from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.changeId, change!.id),
          eq(notificationDeliveriesTable.type, "urgent_alert"),
          eq(notificationDeliveriesTable.status, "accepted"),
        ));
      expect(acceptedHistory).toHaveLength(1);
      expect(acceptedHistory[0]).toMatchObject({
        recipientEmail: "first-send@example.com",
        providerMessageId: "parallel-first-urgent-alert-accepted",
      });
    } finally {
      finishProviderRequest?.(new Response(
        JSON.stringify({ id: "parallel-first-urgent-alert-cleanup" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("does not delay a different first urgent alert while one provider request is open", async () => {
    const workspaceId = `urgent-alert-independent-first-send-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-27T09:00:00.000Z");
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let firstChange: typeof changesTable.$inferSelect | undefined;
    let secondChange: typeof changesTable.$inferSelect | undefined;
    let finishFirstProviderRequest!: (response: Response) => void;
    let firstProviderRequestStarted!: () => void;
    let secondProviderRequestStarted!: () => void;
    const firstProviderResponse = new Promise<Response>((resolve) => {
      finishFirstProviderRequest = resolve;
    });
    const firstProviderStarted = new Promise<void>((resolve) => {
      firstProviderRequestStarted = resolve;
    });
    const secondProviderStarted = new Promise<void>((resolve) => {
      secondProviderRequestStarted = resolve;
    });
    let firstSend: Promise<typeof notificationDeliveriesTable.$inferSelect | null> | undefined;
    let secondSend: Promise<typeof notificationDeliveriesTable.$inferSelect | null> | undefined;

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Independent urgent alert first-send test",
        createdBy: "test",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-${workspaceId}`,
        currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "independent-first-send@example.com",
        urgentAlertsEnabled: true,
        urgentThreshold: 75,
      });
      [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Independent first-send provider",
        slug: workspaceId,
        category: "Test provider",
        description: "Urgent alerts for separate changes should not block each other",
        accent: "#397c70",
      }).returning();
      [firstChange, secondChange] = await db.insert(changesTable).values([
        {
          vendorId: vendor!.id,
          title: "Slow first alert",
          summary: "The first provider request stays open.",
          category: "policy",
          severity: "high",
          score: 88,
          sourceType: "web",
          beforeText: "Previous policy",
          afterText: "Updated policy",
          evidenceUrl: "https://example.org/slow-first-urgent-alert",
          analysisStatus: "complete",
          status: "needs_review",
        },
        {
          vendorId: vendor!.id,
          title: "Unrelated second alert",
          summary: "A separate change should send immediately.",
          category: "policy",
          severity: "high",
          score: 90,
          sourceType: "web",
          beforeText: "Previous terms",
          afterText: "Updated terms",
          evidenceUrl: "https://example.org/unrelated-second-urgent-alert",
          analysisStatus: "complete",
          status: "needs_review",
        },
      ]).returning();

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async () => {
        if (notificationProxy.mock.calls.length === 1) {
          firstProviderRequestStarted();
          return firstProviderResponse;
        }
        secondProviderRequestStarted();
        return new Response(
          JSON.stringify({ id: "unrelated-second-urgent-alert-accepted" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      firstSend = queueUrgentAlert(
        firstChange!.id,
        workspaceId,
        firstInstance.db,
        firstAttemptAt,
      );
      await Promise.race([
        firstProviderStarted,
        firstSend.then(() => {
          throw new Error("The first urgent alert finished before contacting the provider");
        }),
      ]);

      secondSend = queueUrgentAlert(
        secondChange!.id,
        workspaceId,
        secondInstance.db,
        firstAttemptAt,
      );
      let secondProviderTimeout: ReturnType<typeof setTimeout> | undefined;
      const secondProviderTimedOut = new Promise<never>((_, reject) => {
        secondProviderTimeout = setTimeout(
          () => reject(new Error("The unrelated urgent alert was blocked by the first provider request")),
          5_000,
        );
      });
      try {
        await Promise.race([
          secondProviderStarted,
          secondSend.then(() => {
            throw new Error("The second urgent alert finished before contacting the provider");
          }),
          secondProviderTimedOut,
        ]);
      } finally {
        if (secondProviderTimeout) clearTimeout(secondProviderTimeout);
      }

      expect(notificationProxy).toHaveBeenCalledTimes(2);
      await expect(secondSend).resolves.toMatchObject({
        status: "accepted",
        providerMessageId: "unrelated-second-urgent-alert-accepted",
      });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      finishFirstProviderRequest(new Response(
        JSON.stringify({ id: "slow-first-urgent-alert-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await expect(firstSend).resolves.toMatchObject({
        status: "accepted",
        providerMessageId: "slow-first-urgent-alert-accepted",
      });
    } finally {
      finishFirstProviderRequest?.(new Response(
        JSON.stringify({ id: "slow-first-urgent-alert-cleanup" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await Promise.allSettled([firstSend, secondSend].filter(
        (send): send is Promise<typeof notificationDeliveriesTable.$inferSelect | null> => Boolean(send),
      ));
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (firstChange) await db.delete(changesTable).where(eq(changesTable.id, firstChange.id));
      if (secondChange) await db.delete(changesTable).where(eq(changesTable.id, secondChange.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("keeps legacy urgent-alert retries single-send across separate API database pools", async () => {
    const workspaceId = `legacy-urgent-parallel-retry-${randomUUID()}`;
    const failedAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;
    let failedDelivery: typeof notificationDeliveriesTable.$inferSelect | undefined;
    let finishProviderRequest!: (response: Response) => void;
    let providerRequestStarted!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      providerRequestStarted = resolve;
    });
    const providerResponse = new Promise<Response>((resolve) => {
      finishProviderRequest = resolve;
    });

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Cross-pool legacy urgent retry test",
        createdBy: "test",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-${workspaceId}`,
        currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "legacy-parallel-retry@example.com",
        urgentAlertsEnabled: true,
        urgentThreshold: 75,
      });
      [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Cross-pool legacy urgent provider",
        slug: workspaceId,
        category: "Test provider",
        description: "Legacy urgent alert retried by separate API pools",
        accent: "#397c70",
      }).returning();
      [change] = await db.insert(changesTable).values({
        vendorId: vendor!.id,
        title: "Legacy alert retried across workers",
        summary: "Independent API workers must not send this legacy alert twice.",
        category: "policy",
        severity: "high",
        score: 88,
        sourceType: "web",
        beforeText: "Previous policy",
        afterText: "Updated policy",
        evidenceUrl: "https://example.org/legacy-parallel-retry",
        analysisStatus: "complete",
        status: "needs_review",
      }).returning();
      [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "urgent_alert",
        status: "failed",
        recipientEmail: "legacy-parallel-retry@example.com",
        changeId: change!.id,
        subject: "Legacy alert retried across workers",
        score: 88,
        evidenceUrl: "https://example.org/legacy-parallel-retry",
        sentAt: failedAt,
        attemptCount: 1,
        failureReason: "Temporary provider failure",
      }).returning();

      expect(await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId))).toEqual([]);

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async () => {
        providerRequestStarted();
        return providerResponse;
      });

      const firstRetry = retryNotificationDelivery(
        workspaceId,
        failedDelivery!.id,
        retryAt,
        firstInstance.db,
      );
      await providerStarted;
      const secondRetry = retryNotificationDelivery(
        workspaceId,
        failedDelivery!.id,
        retryAt,
        secondInstance.db,
      );
      await waitForBlockedNotificationDeliveryLock();

      expect(notificationProxy).toHaveBeenCalledTimes(1);
      finishProviderRequest(new Response(
        JSON.stringify({ id: "legacy-parallel-retry-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));

      const [firstResult, secondResult] = await Promise.all([firstRetry, secondRetry]);
      expect(firstResult).toEqual({
        outcome: "completed",
        result: { retried: 1, skipped: 0 },
      });
      expect(secondResult).toEqual({
        outcome: "not_ready",
        reason: "The delivery must be repaired before it can be retried",
      });
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const acceptedHistory = await db.select().from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.changeId, change!.id),
          eq(notificationDeliveriesTable.type, "urgent_alert"),
          eq(notificationDeliveriesTable.status, "accepted"),
        ));
      expect(acceptedHistory).toHaveLength(1);
      expect(acceptedHistory[0]).toMatchObject({
        id: failedDelivery!.id,
        attemptCount: 2,
        recipientEmail: "legacy-parallel-retry@example.com",
        providerMessageId: "legacy-parallel-retry-accepted",
        failureReason: null,
      });
    } finally {
      finishProviderRequest?.(new Response(
        JSON.stringify({ id: "legacy-parallel-retry-cleanup" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });

  it("keeps scheduled legacy urgent-alert retries single-send across separate API database pools", async () => {
    const workspaceId = `scheduled-urgent-parallel-retry-${randomUUID()}`;
    const failedAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    const firstInstance = createDatabaseClient();
    const secondInstance = createDatabaseClient();
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;
    let failedDelivery: typeof notificationDeliveriesTable.$inferSelect | undefined;
    let releaseDeliveryLock: (() => void) | undefined;
    let signalDeliveryLockAcquired: (() => void) | undefined;
    let heldDeliveryTransaction: Promise<unknown> | undefined;
    let finishProviderRequest!: (response: Response) => void;
    let providerRequestStarted!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      providerRequestStarted = resolve;
    });
    const providerResponse = new Promise<Response>((resolve) => {
      finishProviderRequest = resolve;
    });

    try {
      expect(firstInstance.pool).not.toBe(secondInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Cross-pool scheduled urgent retry test",
        createdBy: "test",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-${workspaceId}`,
        currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "scheduled-parallel-retry@example.com",
        urgentAlertsEnabled: true,
        urgentThreshold: 75,
      });
      [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Cross-pool scheduled urgent provider",
        slug: workspaceId,
        category: "Test provider",
        description: "Legacy urgent alert retried by separate scheduled workers",
        accent: "#397c70",
      }).returning();
      [change] = await db.insert(changesTable).values({
        vendorId: vendor!.id,
        title: "Legacy alert retried by scheduled workers",
        summary: "Independent scheduled workers must not send this legacy alert twice.",
        category: "policy",
        severity: "high",
        score: 88,
        sourceType: "web",
        beforeText: "Previous policy",
        afterText: "Updated policy",
        evidenceUrl: "https://example.org/scheduled-legacy-parallel-retry",
        analysisStatus: "complete",
        status: "needs_review",
      }).returning();
      [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "urgent_alert",
        status: "failed",
        recipientEmail: "scheduled-parallel-retry@example.com",
        changeId: change!.id,
        subject: "Legacy alert retried by scheduled workers",
        score: 88,
        evidenceUrl: "https://example.org/scheduled-legacy-parallel-retry",
        sentAt: failedAt,
        attemptCount: 1,
        failureReason: "Temporary provider failure",
      }).returning();

      expect(await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId))).toEqual([]);

      const deliveryLockReleased = new Promise<void>((resolve) => {
        releaseDeliveryLock = resolve;
      });
      const deliveryLockAcquired = new Promise<void>((resolve) => {
        signalDeliveryLockAcquired = resolve;
      });
      heldDeliveryTransaction = db.transaction(async (transaction) => {
        await transaction.select()
          .from(notificationDeliveriesTable)
          .where(eq(notificationDeliveriesTable.id, failedDelivery!.id))
          .limit(1)
          .for("update");
        signalDeliveryLockAcquired?.();
        await deliveryLockReleased;
      });
      await deliveryLockAcquired;

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async () => {
        providerRequestStarted();
        return providerResponse;
      });

      const firstRetry = retryFailedNotificationDeliveries(
        workspaceId,
        retryAt,
        firstInstance.db,
      );
      const secondRetry = retryFailedNotificationDeliveries(
        workspaceId,
        retryAt,
        secondInstance.db,
      );
      // The second worker has enumerated the failed row and is now waiting on
      // the held delivery lock too, proving both scheduled batches found it.
      await waitForBlockedNotificationDeliveryLock(2);
      releaseDeliveryLock?.();
      await heldDeliveryTransaction;
      await providerStarted;
      // Once one worker owns the row, the other must remain blocked through
      // the provider request until the accepted state is committed.
      await waitForBlockedNotificationDeliveryLock();

      expect(notificationProxy).toHaveBeenCalledTimes(1);
      finishProviderRequest(new Response(
        JSON.stringify({ id: "scheduled-parallel-retry-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));

      const results = await Promise.all([firstRetry, secondRetry]);
      expect(results).toEqual(expect.arrayContaining([
        { retried: 1, skipped: 0 },
        { retried: 0, skipped: 1 },
      ]));
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const acceptedHistory = await db.select().from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.changeId, change!.id),
          eq(notificationDeliveriesTable.type, "urgent_alert"),
          eq(notificationDeliveriesTable.status, "accepted"),
        ));
      expect(acceptedHistory).toHaveLength(1);
      expect(acceptedHistory[0]).toMatchObject({
        id: failedDelivery!.id,
        attemptCount: 2,
        recipientEmail: "scheduled-parallel-retry@example.com",
        providerMessageId: "scheduled-parallel-retry-accepted",
        failureReason: null,
      });
    } finally {
      releaseDeliveryLock?.();
      await heldDeliveryTransaction?.catch(() => undefined);
      finishProviderRequest?.(new Response(
        JSON.stringify({ id: "scheduled-parallel-retry-cleanup" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await Promise.all([firstInstance.pool.end(), secondInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("keeps admin and scheduled legacy urgent-alert retries single-send across separate API database pools", async () => {
    const workspaceId = `mixed-urgent-parallel-retry-${randomUUID()}`;
    const failedAt = new Date("2026-10-26T09:00:00.000Z");
    const retryAt = new Date("2026-10-26T09:06:00.000Z");
    const adminInstance = createDatabaseClient();
    const scheduledInstance = createDatabaseClient();
    let vendor: typeof vendorsTable.$inferSelect | undefined;
    let change: typeof changesTable.$inferSelect | undefined;
    let failedDelivery: typeof notificationDeliveriesTable.$inferSelect | undefined;
    let releaseDeliveryLock: (() => void) | undefined;
    let signalDeliveryLockAcquired: (() => void) | undefined;
    let heldDeliveryTransaction: Promise<unknown> | undefined;
    let finishProviderRequest!: (response: Response) => void;
    let providerRequestStarted!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      providerRequestStarted = resolve;
    });
    const providerResponse = new Promise<Response>((resolve) => {
      finishProviderRequest = resolve;
    });

    try {
      expect(adminInstance.pool).not.toBe(scheduledInstance.pool);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: workspaceId,
        name: "Cross-pool mixed urgent retry test",
        createdBy: "test",
      });
      await db.insert(vendorWatchSubscriptionsTable).values({
        workspaceId,
        plan: "pro",
        status: "active",
        paddleSubscriptionId: `sub-${workspaceId}`,
        currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
      });
      await db.insert(notificationPreferencesTable).values({
        workspaceId,
        notificationEmail: "mixed-parallel-retry@example.com",
        urgentAlertsEnabled: true,
        urgentThreshold: 75,
      });
      [vendor] = await db.insert(vendorsTable).values({
        workspaceId,
        name: "Cross-pool mixed urgent retry provider",
        slug: workspaceId,
        category: "Test provider",
        description: "Legacy urgent alert retried by admin and scheduled workers",
        accent: "#397c70",
      }).returning();
      [change] = await db.insert(changesTable).values({
        vendorId: vendor!.id,
        title: "Legacy alert retried by mixed workers",
        summary: "Admin and scheduled workers must not send this legacy alert twice.",
        category: "policy",
        severity: "high",
        score: 88,
        sourceType: "web",
        beforeText: "Previous policy",
        afterText: "Updated policy",
        evidenceUrl: "https://example.org/mixed-legacy-parallel-retry",
        analysisStatus: "complete",
        status: "needs_review",
      }).returning();
      [failedDelivery] = await db.insert(notificationDeliveriesTable).values({
        workspaceId,
        type: "urgent_alert",
        status: "failed",
        recipientEmail: "mixed-parallel-retry@example.com",
        changeId: change!.id,
        subject: "Legacy alert retried by mixed workers",
        score: 88,
        evidenceUrl: "https://example.org/mixed-legacy-parallel-retry",
        sentAt: failedAt,
        attemptCount: 1,
        failureReason: "Temporary provider failure",
      }).returning();

      expect(await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId))).toEqual([]);

      const deliveryLockReleased = new Promise<void>((resolve) => {
        releaseDeliveryLock = resolve;
      });
      const deliveryLockAcquired = new Promise<void>((resolve) => {
        signalDeliveryLockAcquired = resolve;
      });
      heldDeliveryTransaction = db.transaction(async (transaction) => {
        await transaction.select()
          .from(notificationDeliveriesTable)
          .where(eq(notificationDeliveriesTable.id, failedDelivery!.id))
          .limit(1)
          .for("update");
        signalDeliveryLockAcquired?.();
        await deliveryLockReleased;
      });
      await deliveryLockAcquired;

      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async () => {
        providerRequestStarted();
        return providerResponse;
      });

      const adminRetry = retryNotificationDelivery(
        workspaceId,
        failedDelivery!.id,
        retryAt,
        adminInstance.db,
      );
      const scheduledRetry = retryFailedNotificationDeliveries(
        workspaceId,
        retryAt,
        scheduledInstance.db,
      );
      // Both entry points must find the same legacy candidate and wait on its
      // database row before either can reach the email provider.
      await waitForBlockedNotificationDeliveryLock(2);
      expect(notificationProxy).not.toHaveBeenCalled();

      releaseDeliveryLock?.();
      await heldDeliveryTransaction;
      await providerStarted;
      // Keep the winning request pending until the other retry is observed
      // waiting on the same row, proving the lock spans provider delivery.
      await waitForBlockedNotificationDeliveryLock();
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      finishProviderRequest(new Response(
        JSON.stringify({ id: "mixed-parallel-retry-accepted" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));

      const [adminResult, scheduledResult] = await Promise.all([adminRetry, scheduledRetry]);
      const adminWon = adminResult.outcome === "completed"
        && adminResult.result.retried === 1
        && adminResult.result.skipped === 0;
      const scheduledWon = scheduledResult.retried === 1 && scheduledResult.skipped === 0;
      expect(Number(adminWon) + Number(scheduledWon)).toBe(1);
      if (adminWon) {
        expect(scheduledResult).toEqual({ retried: 0, skipped: 1 });
      } else {
        expect(adminResult).toEqual({
          outcome: "not_ready",
          reason: "The delivery must be repaired before it can be retried",
        });
      }
      expect(notificationProxy).toHaveBeenCalledTimes(1);

      const acceptedHistory = await db.select().from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.changeId, change!.id),
          eq(notificationDeliveriesTable.type, "urgent_alert"),
          eq(notificationDeliveriesTable.status, "accepted"),
        ));
      expect(acceptedHistory).toHaveLength(1);
      expect(acceptedHistory[0]).toMatchObject({
        id: failedDelivery!.id,
        attemptCount: 2,
        recipientEmail: "mixed-parallel-retry@example.com",
        providerMessageId: "mixed-parallel-retry-accepted",
        failureReason: null,
      });
    } finally {
      releaseDeliveryLock?.();
      await heldDeliveryTransaction?.catch(() => undefined);
      finishProviderRequest?.(new Response(
        JSON.stringify({ id: "mixed-parallel-retry-cleanup" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      await Promise.all([adminInstance.pool.end(), scheduledInstance.pool.end()]);
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      if (change) await db.delete(changesTable).where(eq(changesTable.id, change.id));
      if (vendor) await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  }, 30_000);

  it("keeps the original urgent-alert snapshot when an admin retries after scheduled recovery fails", async () => {
    const workspaceId = `scheduled-urgent-recipient-${randomUUID()}`;
    const firstAttemptAt = new Date("2026-10-27T09:15:00.000Z");
    const recoveryFailureAt = new Date("2026-10-27T09:21:00.000Z");
    const retryAt = new Date("2026-10-27T09:27:00.000Z");
    await db.insert(vendorWatchWorkspacesTable).values({
      id: workspaceId,
      name: "Scheduled urgent alert recipient test",
      createdBy: "test",
    });
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId,
      plan: "pro",
      status: "active",
      paddleSubscriptionId: `sub-${workspaceId}`,
      currentPeriodEndsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
    });
    await db.insert(notificationPreferencesTable).values({
      workspaceId,
      notificationEmail: "scheduled-alert-original@example.com",
      urgentAlertsEnabled: true,
      urgentThreshold: 75,
    });
    const [vendor] = await db.insert(vendorsTable).values({
      workspaceId,
      name: "Scheduled urgent alert recipient provider",
      slug: workspaceId,
      category: "Test provider",
      description: "Scheduled urgent alert recipient continuity fixture",
      accent: "#397c70",
    }).returning();
    const [change] = await db.insert(changesTable).values({
      vendorId: vendor!.id,
      title: "Scheduled alert to retry",
      summary: "Scheduled urgent alert recipient continuity fixture.",
      category: "policy",
      severity: "high",
      score: 88,
      sourceType: "web",
      beforeText: "Previous policy",
      afterText: "Updated policy",
      evidenceUrl: "https://example.org/scheduled-alert-to-retry",
      effectiveDate: "2026-11-15",
      recommendation: "Review the original data-retention terms.",
      analysisStatus: "complete",
      status: "needs_review",
    }).returning();

    let providerAttempts = 0;
    let providerAcceptedDeliveries = 0;
    try {
      notificationProxy.mockClear();
      notificationProxy.mockImplementation(async (_service, _path, options) => {
        providerAttempts += 1;
        if (providerAttempts <= 2) {
          return new Response(
            JSON.stringify({ error: "temporary provider failure" }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        providerAcceptedDeliveries += 1;
        return new Response(
          JSON.stringify({ id: "scheduled-alert-recovered-message" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const failedDelivery = await queueUrgentAlert(
        change!.id,
        workspaceId,
        db,
        firstAttemptAt,
      );
      expect(failedDelivery).toMatchObject({
        status: "failed",
        attemptCount: 1,
        recipientEmail: "scheduled-alert-original@example.com",
      });
      const [pendingRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(pendingRecovery).toMatchObject({
        status: "pending",
        recipientEmail: "scheduled-alert-original@example.com",
        score: 88,
        evidenceUrl: "https://example.org/scheduled-alert-to-retry",
        effectiveDate: "2026-11-15",
        recommendation: "Review the original data-retention terms.",
      });
      const originalPayload = pendingRecovery!.emailPayload;
      const originalRequest = JSON.parse(String(notificationProxy.mock.calls[0]?.[2]?.body));
      expect(originalRequest).toMatchObject({
        to: ["scheduled-alert-original@example.com"],
        subject: originalPayload.subject,
        html: originalPayload.html,
        text: originalPayload.text,
      });

      const failedRecovery = await retryFailedNotificationDeliveries(workspaceId, recoveryFailureAt);
      expect(failedRecovery).toEqual({ retried: 0, skipped: 1 });
      expect(notificationProxy).toHaveBeenCalledTimes(2);
      const scheduledRecoveryRequest = JSON.parse(String(notificationProxy.mock.calls[1]?.[2]?.body));
      const scheduledRecoveryKey =
        (notificationProxy.mock.calls[1]?.[2]?.headers as Record<string, string>)["Idempotency-Key"];
      expect(scheduledRecoveryRequest).toEqual(originalRequest);
      expect(scheduledRecoveryKey).toBe(pendingRecovery!.idempotencyKey);
      const [stillPendingRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(stillPendingRecovery?.status).toBe("pending");

      await db.update(notificationPreferencesTable)
        .set({ notificationEmail: "scheduled-alert-updated@example.com" })
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.update(changesTable)
        .set({
          title: "Edited alert after temporary provider failures",
          summary: "This changed summary must not be sent for the pending alert.",
          score: 96,
          evidenceUrl: "https://example.org/edited-scheduled-alert",
          effectiveDate: "2027-01-01",
          recommendation: "Use the edited recommendation.",
        })
        .where(eq(changesTable.id, change!.id));

      const retryDuringScheduledCooldown = await retryNotificationDelivery(
        workspaceId,
        failedDelivery!.id,
        new Date("2026-10-27T09:23:00.000Z"),
      );
      expect(retryDuringScheduledCooldown).toEqual({
        outcome: "not_ready",
        reason: "Please wait five minutes between delivery attempts",
      });
      expect(notificationProxy).toHaveBeenCalledTimes(2);

      const retry = await retryNotificationDelivery(workspaceId, failedDelivery!.id, retryAt);
      expect(retry).toEqual({
        outcome: "completed",
        result: { retried: 1, skipped: 0 },
      });
      expect(notificationProxy).toHaveBeenCalledTimes(3);
      expect(providerAcceptedDeliveries).toBe(1);

      const initialKey = (notificationProxy.mock.calls[0]?.[2]?.headers as Record<string, string>)["Idempotency-Key"];
      const retryKey = (notificationProxy.mock.calls[2]?.[2]?.headers as Record<string, string>)["Idempotency-Key"];
      expect(initialKey).toBeTruthy();
      expect(retryKey).toBe(initialKey);

      const finalRequest = JSON.parse(String(notificationProxy.mock.calls[2]?.[2]?.body));
      expect(finalRequest).toEqual(originalRequest);
      const [retriedDelivery] = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.id, failedDelivery!.id));
      expect(retriedDelivery).toMatchObject({
        status: "accepted",
        attemptCount: 2,
        recipientEmail: "scheduled-alert-original@example.com",
        subject: originalPayload.subject,
        score: 88,
        evidenceUrl: "https://example.org/scheduled-alert-to-retry",
        effectiveDate: "2026-11-15",
        recommendation: "Review the original data-retention terms.",
        providerMessageId: "scheduled-alert-recovered-message",
        failureReason: null,
      });

      const recordedDeliveries = await db.select().from(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.changeId, change!.id));
      expect(recordedDeliveries).toHaveLength(1);
      const [acceptedRecovery] = await db.select().from(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      expect(acceptedRecovery).toMatchObject({
        status: "accepted",
        recipientEmail: "scheduled-alert-original@example.com",
        idempotencyKey: pendingRecovery!.idempotencyKey,
        emailPayload: originalPayload,
        score: 88,
        evidenceUrl: "https://example.org/scheduled-alert-to-retry",
        effectiveDate: "2026-11-15",
        recommendation: "Review the original data-retention terms.",
      });
    } finally {
      notificationProxy.mockReset();
      notificationProxy.mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ id: "weekly-digest-test-message" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      await db.delete(notificationDeliveriesTable)
        .where(eq(notificationDeliveriesTable.workspaceId, workspaceId));
      await db.delete(urgentAlertDeliveryRecoveriesTable)
        .where(eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId));
      await db.delete(changesTable).where(eq(changesTable.id, change!.id));
      await db.delete(vendorsTable).where(eq(vendorsTable.id, vendor!.id));
      await db.delete(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId));
      await db.delete(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      await db.delete(vendorWatchWorkspacesTable).where(eq(vendorWatchWorkspacesTable.id, workspaceId));
    }
  });
});