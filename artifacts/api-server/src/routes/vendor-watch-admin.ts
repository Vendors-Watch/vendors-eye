import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Router, type IRouter, type Request } from "express";
import {
  db,
  changesTable,
  notificationDeliveriesTable,
  vendorSourcesTable,
  vendorsTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorWatchAdminAuditLogsTable,
  vendorWatchMembersTable,
  vendorWatchScanRunsTable,
  notificationPreferencesTable,
  sourceSnapshotsTable,
} from "@workspace/db";
import {
  CreateAdminScanBody,
  CreateAdminScanResponse,
  GetAdminNotificationBackfillAuditResponse,
  GetAdminNotificationsResponse,
  GetAdminOverviewResponse,
  ListAdminAuditResponse,
  GetAdminNotificationsQueryParams,
  ListAdminMembersResponse,
  ListAdminProvidersResponse,
  RetryAdminNotificationBody,
  RetryAdminNotificationParams,
  RetryAdminNotificationResponse,
  RetryAdminAcceptedAlertHistoryRepairBody,
  RetryAdminAcceptedAlertHistoryRepairParams,
  RetryAdminAcceptedAlertHistoryRepairResponse,
  GetAdminAcceptedAlertHistoryRepairsResponse,
  RetryAdminNotificationsBody,
  RetryAdminNotificationsResponse,
  BackfillAdminNotificationsBody,
  BackfillAdminNotificationsResponse,
  SendAdminWeeklyDigestBody,
  SendAdminWeeklyDigestResponse,
  UpdateAdminNotificationBody,
  UpdateAdminNotificationParams,
  UpdateAdminNotificationResponse,
  UpdateAdminMemberBody,
  UpdateAdminMemberParams,
  UpdateAdminMemberResponse,
  RetryAdminSourceBody,
  RetryAdminSourceParams,
  RetryAdminSourceResponse,
  UpdateAdminVendorBody,
  UpdateAdminVendorParams,
  UpdateAdminVendorResponse,
  GetAdminSettingsResponse,
  UpdateAdminSettingsBody,
  UpdateAdminSettingsResponse,
} from "@workspace/api-zod";
import {
  describeSourceFailure,
  persistVendorWatchScanCoverage,
  persistVendorWatchScanProgress,
  recoverAbandonedScanRuns,
  retryVendorWatchSource,
  runVendorWatchScan,
  tryAcquireWorkspaceScanLock,
} from "../lib/vendor-watch-collector";
import {
  getNotificationCenter,
  getOrCreateNotificationPreferences,
  listAcceptedAlertHistoryRepairs,
  auditLegacyNotificationDeliveries,
  backfillLegacyNotificationDeliveries,
  retryNotificationDelivery,
  retryAcceptedAlertHistoryRepair,
  retryFailedNotificationDeliveries,
  retryFailedCoverageNoticeDeliveries,
  listCoverageNoticeDeliveries,
  sanitizeNotificationDeliveryForAdmin,
  sendWeeklyDigest,
} from "../lib/vendor-watch-notifications";
import { getWorkspaceEntitlements } from "../lib/vendor-watch-entitlements";

const router: IRouter = Router();

function activeWorkspaceId(request: Request): string {
  return request.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
}

function adminScanFailureMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Vendors Eye scan failed";

  let underlying: unknown = error;
  const seen = new Set<Error>();
  while (
    underlying instanceof Error
    && underlying.message.startsWith("Failed query:")
    && !seen.has(underlying)
  ) {
    seen.add(underlying);
    underlying = underlying.cause;
  }

  if (
    underlying instanceof Error
    && !underlying.message.startsWith("Failed query:")
    && underlying.message.trim()
  ) {
    return underlying.message.replace(/\s+/g, " ").trim().slice(0, 300);
  }
  return error.message.startsWith("Failed query:")
    ? "Vendors Eye scan progress could not be saved"
    : error.message;
}

function isValidAdminTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

const latestSnapshotAt = sql<string | null>`(
  select max(${sourceSnapshotsTable.fetchedAt})
  from ${sourceSnapshotsTable}
  where ${sourceSnapshotsTable.sourceId} = ${vendorSourcesTable.id}
)`;

function sourceRow(row: {
  source: typeof vendorSourcesTable.$inferSelect;
  vendor: typeof vendorsTable.$inferSelect;
  lastSuccessfulSnapshotAt: string | null;
}) {
  return {
    ...row.source,
    lastError: row.source.lastError ? describeSourceFailure(new Error(row.source.lastError)) : null,
    vendorName: row.vendor.name,
    vendorSlug: row.vendor.slug,
    lastSuccessfulSnapshotAt: row.lastSuccessfulSnapshotAt
      ? new Date(row.lastSuccessfulSnapshotAt)
      : null,
  };
}

async function sourcesWithVendors(workspaceId: string) {
  return (await db
    .select({
      source: vendorSourcesTable,
      vendor: vendorsTable,
      lastSuccessfulSnapshotAt: latestSnapshotAt,
    })
    .from(vendorSourcesTable)
    .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
    .where(eq(vendorsTable.workspaceId, workspaceId))
    .orderBy(vendorsTable.name, vendorSourcesTable.name))
    .map(sourceRow);
}

async function writeAudit(
  workspaceId: string,
  actorUserId: string,
  action: string,
  targetType: string,
  targetId: string,
  metadata: Record<string, unknown>,
) {
  await db.insert(vendorWatchAdminAuditLogsTable).values({
    workspaceId,
    actorUserId,
    action,
    targetType,
    targetId,
    metadata,
  });
}

router.get("/admin/overview", async (req, res): Promise<void> => {
  const workspaceId = activeWorkspaceId(req);
  const [vendors, sources, members, deliveries, scans] = await Promise.all([
    db.select().from(vendorsTable)
      .where(eq(vendorsTable.workspaceId, workspaceId)),
    sourcesWithVendors(workspaceId),
    db.select().from(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, workspaceId)),
    db.select().from(notificationDeliveriesTable)
      .where(eq(notificationDeliveriesTable.workspaceId, workspaceId)),
    db.select().from(vendorWatchScanRunsTable)
      .where(eq(vendorWatchScanRunsTable.workspaceId, workspaceId))
      .orderBy(desc(vendorWatchScanRunsTable.startedAt)).limit(10),
  ]);
  const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
  const enabledSources = sources.filter((source) => source.enabled);
  const data = {
    checkpointConfirmedAt: new Date(),
    health: { vendorCount: vendors.length, sourceCount: sources.length, enabledSourceCount: enabledSources.length },
    currentScan: scans.find((scan) => scan.status === "running") ?? null,
    recentScan: scans.find((scan) => scan.status !== "running") ?? null,
    healthySources: enabledSources.filter((source) =>
      source.lastError === null &&
      source.lastSuccessfulSnapshotAt !== null &&
      source.lastSuccessfulSnapshotAt.getTime() >= staleBefore,
    ),
    failedSources: enabledSources.filter((source) => source.lastError !== null),
    staleSources: enabledSources.filter((source) =>
      !source.lastSuccessfulSnapshotAt ||
      source.lastSuccessfulSnapshotAt.getTime() < staleBefore,
    ),
    notifications: {
      accepted: deliveries.filter((delivery) => delivery.status === "accepted").length,
      failed: deliveries.filter((delivery) => delivery.status === "failed").length,
      needsRepair: deliveries.filter((delivery) =>
        delivery.status === "failed" && delivery.quarantineReason !== null,
      ).length,
      quarantined: deliveries.filter((delivery) => delivery.status === "quarantined").length,
    },
    members: {
      active: members.filter((member) => member.status === "active").length,
      suspended: members.filter((member) => member.status === "suspended").length,
      admins: members.filter((member) => member.status === "active" && member.role === "admin").length,
    },
  };
  res.json(GetAdminOverviewResponse.parse(data));
});

router.get("/admin/settings", async (req, res): Promise<void> => {
  const preferences = await getOrCreateNotificationPreferences(activeWorkspaceId(req));
  res.json(GetAdminSettingsResponse.parse({
    adminTimezone: isValidAdminTimezone(preferences.adminTimezone)
      ? preferences.adminTimezone
      : "UTC",
  }));
});

router.patch("/admin/settings", async (req, res): Promise<void> => {
  const body = UpdateAdminSettingsBody.safeParse(req.body);
  if (!body.success || !isValidAdminTimezone(body.success ? body.data.adminTimezone : "")) {
    res.status(400).json({ error: "Choose a valid IANA timezone." });
    return;
  }

  const workspaceId = activeWorkspaceId(req);
  const existing = await getOrCreateNotificationPreferences(workspaceId);
  if (existing.adminTimezone === body.data.adminTimezone) {
    res.json(UpdateAdminSettingsResponse.parse({
      adminTimezone: existing.adminTimezone,
    }));
    return;
  }

  const updated = await db.transaction(async (tx) => {
    const [updatedPreferences] = await tx
      .update(notificationPreferencesTable)
      .set({ adminTimezone: body.data.adminTimezone, updatedAt: new Date() })
      .where(and(
        eq(notificationPreferencesTable.id, existing.id),
        eq(notificationPreferencesTable.workspaceId, workspaceId),
      ))
      .returning({ adminTimezone: notificationPreferencesTable.adminTimezone });

    if (!updatedPreferences) {
      throw new Error("Notification preferences could not be updated");
    }

    await tx.insert(vendorWatchAdminAuditLogsTable).values({
      workspaceId,
      actorUserId: req.vendorWatchUser!.id,
      action: "admin.settings_timezone_updated",
      targetType: "admin_settings",
      targetId: workspaceId,
      metadata: { adminTimezone: updatedPreferences.adminTimezone },
    });

    return updatedPreferences;
  });

  res.json(UpdateAdminSettingsResponse.parse({
    adminTimezone: updated.adminTimezone,
  }));
});

router.get("/admin/members", async (req, res): Promise<void> => {
  const workspaceId = activeWorkspaceId(req);
  const members = await db.select().from(vendorWatchMembersTable)
    .where(eq(vendorWatchMembersTable.workspaceId, workspaceId))
    .orderBy(vendorWatchMembersTable.createdAt);
  res.json(ListAdminMembersResponse.parse(members));
});

router.patch("/admin/members/:userId", async (req, res): Promise<void> => {
  const params = UpdateAdminMemberParams.safeParse(req.params);
  const body = UpdateAdminMemberBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: !params.success ? params.error.message : body.error!.message });
    return;
  }
  const actor = req.vendorWatchUser?.id;
  if (!actor) { res.status(401).json({ error: "Authentication is required" }); return; }
  const workspaceId = activeWorkspaceId(req);
  const { confirmed: _confirmed, ...update } = body.data;
  const result = await db.transaction(async (transaction) => {
    await transaction.execute(sql`
      select pg_advisory_xact_lock(
        hashtextextended(${`vendor-watch:admin-members:${workspaceId}`}, 0::bigint)
      )
    `);
    const [member] = await transaction.select().from(vendorWatchMembersTable).where(and(
      eq(vendorWatchMembersTable.workspaceId, workspaceId),
      eq(vendorWatchMembersTable.userId, params.data.userId),
    ));
    if (!member) return { kind: "not_found" as const };
    if (
      member.userId === actor &&
      (body.data.role === "member" || body.data.status === "suspended")
    ) {
      return { kind: "self_demotion" as const };
    }
    const removesActiveAdmin = member.role === "admin" && member.status === "active" &&
      (body.data.role === "member" || body.data.status === "suspended");
    if (removesActiveAdmin) {
      const activeAdmins = await transaction.select().from(vendorWatchMembersTable).where(and(
        eq(vendorWatchMembersTable.workspaceId, workspaceId),
        eq(vendorWatchMembersTable.role, "admin"),
        eq(vendorWatchMembersTable.status, "active"),
      ));
      if (activeAdmins.length <= 1) return { kind: "last_admin" as const };
    }
    const [updated] = await transaction
      .update(vendorWatchMembersTable)
      .set({ ...update, updatedAt: new Date() })
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, workspaceId),
        eq(vendorWatchMembersTable.userId, member.userId),
      ))
      .returning();
    return updated
      ? { kind: "updated" as const, member: updated }
      : { kind: "not_found" as const };
  });
  if (result.kind === "not_found") {
    res.status(404).json({ error: "Member not found" });
    return;
  }
  if (result.kind === "self_demotion") {
    res.status(409).json({ error: "Administrators cannot demote or suspend themselves" });
    return;
  }
  if (result.kind === "last_admin") {
    res.status(409).json({ error: "The workspace must retain an active administrator" });
    return;
  }
  await writeAudit(workspaceId, actor, "member.updated", "member", result.member.userId, update);
  res.json(UpdateAdminMemberResponse.parse(result.member));
});

router.get("/admin/providers", async (req, res): Promise<void> => {
  const workspaceId = activeWorkspaceId(req);
  const [vendors, sources] = await Promise.all([
    db.select().from(vendorsTable)
      .where(eq(vendorsTable.workspaceId, workspaceId))
      .orderBy(vendorsTable.name),
    sourcesWithVendors(workspaceId),
  ]);
  res.json(ListAdminProvidersResponse.parse(vendors.map((vendor) => ({ vendor, sources: sources.filter((source) => source.vendorId === vendor.id) }))));
});

router.patch("/admin/vendors/:vendorId", async (req, res): Promise<void> => {
  const params = UpdateAdminVendorParams.safeParse(req.params); const body = UpdateAdminVendorBody.safeParse(req.body);
  if (!params.success || !body.success) { res.status(400).json({ error: !params.success ? params.error.message : body.error!.message }); return; }
  const workspaceId = activeWorkspaceId(req);
  const entitlements = await getWorkspaceEntitlements(workspaceId);
  if (body.data.monitored) {
    const [existingVendor] = await db.select({ monitored: vendorsTable.monitored }).from(vendorsTable).where(and(
      eq(vendorsTable.id, params.data.vendorId),
      eq(vendorsTable.workspaceId, workspaceId),
    )).limit(1);
    if (!existingVendor) { res.status(404).json({ error: "Vendor not found" }); return; }
    if (!existingVendor.monitored) {
      const monitoredVendors = await db.select({ id: vendorsTable.id }).from(vendorsTable).where(and(
        eq(vendorsTable.workspaceId, workspaceId),
        eq(vendorsTable.monitored, true),
      ));
      if (monitoredVendors.length >= entitlements.maxMonitoredProviders) {
        res.status(403).json({ error: `This plan allows up to ${entitlements.maxMonitoredProviders} monitored providers.` });
        return;
      }
    }
  }
  const [vendor] = await db.update(vendorsTable).set({ monitored: body.data.monitored }).where(and(
    eq(vendorsTable.id, params.data.vendorId),
    eq(vendorsTable.workspaceId, workspaceId),
  )).returning();
  if (!vendor) { res.status(404).json({ error: "Vendor not found" }); return; }
  await writeAudit(workspaceId, req.vendorWatchUser!.id, "vendor.monitoring_updated", "vendor", String(vendor.id), { monitored: vendor.monitored });
  res.json(UpdateAdminVendorResponse.parse(vendor));
});

router.post("/admin/sources/:sourceId/retry", async (req, res): Promise<void> => {
  const params = RetryAdminSourceParams.safeParse(req.params);
  const body = RetryAdminSourceBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: !params.success ? params.error.message : body.error!.message });
    return;
  }

  const workspaceId = activeWorkspaceId(req);
  const retry = await retryVendorWatchSource(workspaceId, params.data.sourceId);
  if (retry.status === "not_found") {
    res.status(404).json({ error: "Source not found" });
    return;
  }
  if (retry.status === "disabled") {
    res.status(409).json({
      error:
        retry.reason === "vendor"
          ? "Vendor monitoring is paused"
          : "Source is disabled",
    });
    return;
  }
  if (retry.status === "in_progress") {
    res.status(409).json({
      error: "Source is already being checked by another Vendors Eye scan",
    });
    return;
  }

  const [updated] = await db
    .select({
      source: vendorSourcesTable,
      vendor: vendorsTable,
      lastSuccessfulSnapshotAt: latestSnapshotAt,
    })
    .from(vendorSourcesTable)
    .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(vendorSourcesTable.id, params.data.sourceId),
      eq(vendorsTable.workspaceId, workspaceId),
    ));
  if (!updated) {
    res.status(404).json({ error: "Source not found" });
    return;
  }

  await writeAudit(
    workspaceId,
    req.vendorWatchUser!.id,
    "source.retry",
    "source",
    String(params.data.sourceId),
    { status: retry.result.status, error: retry.result.error ?? null },
  );
  res.json(RetryAdminSourceResponse.parse(sourceRow(updated)));
});

router.post("/admin/scans", async (req, res): Promise<void> => {
  const body = CreateAdminScanBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const actor = req.vendorWatchUser!.id;
  const workspaceId = activeWorkspaceId(req);
  const lock = await tryAcquireWorkspaceScanLock(workspaceId);
  if (!lock) {
    res.status(409).json({ error: "A Vendors Eye scan is already running" });
    return;
  }

  let run: typeof vendorWatchScanRunsTable.$inferSelect | undefined;
  try {
    await recoverAbandonedScanRuns(workspaceId, { lock });
    [run] = await db.insert(vendorWatchScanRunsTable).values({ workspaceId, status: "running", actorUserId: actor }).returning();
    if (!run) throw new Error("Could not create Vendors Eye scan run");
    const scanRun = run;
    const result = await runVendorWatchScan(workspaceId, undefined, {
      lock,
      onCoverage: (coverage) => persistVendorWatchScanCoverage(workspaceId, scanRun.id, coverage),
      onProgress: async (progress) => {
        const updated = await persistVendorWatchScanProgress(workspaceId, scanRun.id, progress);
        if (!updated) {
          throw new Error("Vendors Eye scan run is no longer active");
        }
      },
    });
    const [completed] = await db.update(vendorWatchScanRunsTable).set({
      status: "completed",
      sourcesChecked: sql`greatest(${vendorWatchScanRunsTable.sourcesChecked}, ${result.sourcesChecked})`,
      changesDetected: sql`greatest(${vendorWatchScanRunsTable.changesDetected}, ${result.changesDetected})`,
      unchanged: sql`greatest(${vendorWatchScanRunsTable.unchanged}, ${result.unchanged})`,
      failed: sql`greatest(${vendorWatchScanRunsTable.failed}, ${result.failed})`,
      completedAt: result.completedAt,
    }).where(and(
      eq(vendorWatchScanRunsTable.id, scanRun.id),
      eq(vendorWatchScanRunsTable.workspaceId, workspaceId),
      eq(vendorWatchScanRunsTable.status, "running"),
    )).returning();
    if (!completed) throw new Error("Could not complete Vendors Eye scan run");
    await writeAudit(workspaceId, actor, "scan.completed", "scan_run", String(scanRun.id), { sourcesChecked: result.sourcesChecked, failed: result.failed });
    req.log.info({ runId: scanRun.id }, "Admin Vendors Eye scan completed");
    res.json(CreateAdminScanResponse.parse(completed));
  } catch (error) {
    const message = adminScanFailureMessage(error);
    const [failed] = run
      ? await db.update(vendorWatchScanRunsTable).set({ status: "failed", error: message, completedAt: new Date() }).where(and(
        eq(vendorWatchScanRunsTable.id, run.id),
        eq(vendorWatchScanRunsTable.workspaceId, workspaceId),
        eq(vendorWatchScanRunsTable.status, "running"),
      )).returning()
      : [];
    if (run) {
      await writeAudit(workspaceId, actor, "scan.failed", "scan_run", String(run.id), { error: message });
    }
    req.log.error({ err: error, runId: run?.id }, "Admin Vendors Eye scan failed");
    res.status(502).json({ error: message, run: CreateAdminScanResponse.parse(failed) });
  } finally {
    await lock.release();
  }
});

router.get("/admin/notifications", async (req, res): Promise<void> => {
  const query = GetAdminNotificationsQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  const workspaceId = activeWorkspaceId(req);
  const conditions = [eq(notificationDeliveriesTable.workspaceId, workspaceId)];
  if (query.data.state === "accepted") {
    conditions.push(eq(notificationDeliveriesTable.status, "accepted"));
  } else if (query.data.state === "failed") {
    conditions.push(
      eq(notificationDeliveriesTable.status, "failed"),
      isNull(notificationDeliveriesTable.quarantineReason),
    );
  } else if (query.data.state === "needs_repair") {
    conditions.push(
      eq(notificationDeliveriesTable.status, "failed"),
      isNotNull(notificationDeliveriesTable.quarantineReason),
    );
  } else if (query.data.state === "quarantined") {
    conditions.push(eq(notificationDeliveriesTable.status, "quarantined"));
  }

  const [center, coverageNotices] = await Promise.all([
    getNotificationCenter(workspaceId, conditions),
    listCoverageNoticeDeliveries(workspaceId),
  ]);
  res.json(GetAdminNotificationsResponse.parse({ ...center, coverageNotices }));
});

router.get("/admin/notifications/accepted-history-repairs", async (req, res): Promise<void> => {
  const repairs = await listAcceptedAlertHistoryRepairs(activeWorkspaceId(req));
  res.json(GetAdminAcceptedAlertHistoryRepairsResponse.parse(repairs));
});

router.post(
  "/admin/notifications/accepted-history-repairs/:recoveryId/retry",
  async (req, res): Promise<void> => {
    const params = RetryAdminAcceptedAlertHistoryRepairParams.safeParse(req.params);
    const body = RetryAdminAcceptedAlertHistoryRepairBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: !params.success ? params.error.message : body.error!.message });
      return;
    }

    const workspaceId = activeWorkspaceId(req);
    const result = await retryAcceptedAlertHistoryRepair(
      workspaceId,
      params.data.recoveryId,
    );
    if (result.outcome === "not_found") {
      res.status(404).json({ error: "Accepted alert repair record not found" });
      return;
    }
    if (result.outcome === "not_repairable") {
      res.status(409).json({ error: "Record is not an accepted alert requiring manual repair" });
      return;
    }
    if (result.outcome === "failed") {
      res.status(500).json({ error: "Accepted alert history repair could not be completed" });
      return;
    }
    await writeAudit(
      workspaceId,
      req.vendorWatchUser!.id,
      "notification.accepted_history_repaired",
      "urgent_alert_recovery",
      String(params.data.recoveryId),
      {
        providerResent: false,
        alreadyCompleted: result.outcome === "already_completed",
      },
    );
    res.json(RetryAdminAcceptedAlertHistoryRepairResponse.parse({ outcome: "completed" }));
  },
);

router.get("/admin/notifications/backfill/audit", async (req, res): Promise<void> => {
  const workspaceId = activeWorkspaceId(req);
  let audit: Awaited<ReturnType<typeof auditLegacyNotificationDeliveries>>;
  try {
    audit = await auditLegacyNotificationDeliveries(workspaceId);
  } catch (error) {
    req.log.error({ err: error }, "Admin Vendors Eye notification backfill audit read failed");
    res.status(500).json({
      error: "Legacy notification backfill audit could not be read",
    });
    return;
  }
  res.json(GetAdminNotificationBackfillAuditResponse.parse(audit));
});

router.post("/admin/notifications/backfill", async (req, res): Promise<void> => {
  const body = BackfillAdminNotificationsBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }

  const workspaceId = activeWorkspaceId(req);
  if (body.data.workspaceId !== workspaceId) {
    res.status(409).json({
      error: "The active workspace changed after this preview was confirmed. Refresh the preview and confirm again.",
    });
    return;
  }
  let result: Awaited<ReturnType<typeof backfillLegacyNotificationDeliveries>>;
  try {
    result = await backfillLegacyNotificationDeliveries(workspaceId, db, {
      afterDeliveryId: body.data.cursor,
      batchSize: body.data.batchSize,
    });
  } catch (error) {
    const lastConfirmedCursor = body.data.cursor ?? null;
    req.log.error(
      { err: error, lastConfirmedCursor },
      "Admin Vendors Eye notification backfill rolled back",
    );
    res.status(500).json({
      error: "Legacy notification backfill could not be saved",
      lastConfirmedCursor,
      deliveriesChanged: false,
    });
    return;
  }
  await writeAudit(
    workspaceId,
    req.vendorWatchUser!.id,
    "notification.legacy_backfill",
    "notification_backfill",
    workspaceId,
    {
      scanned: result.scanned,
      quarantined: result.quarantined,
      alreadyQuarantined: result.alreadyQuarantined,
      nextCursor: result.nextCursor,
      hasMore: result.hasMore,
      remaining: result.remaining,
      batchSize: result.batchSize,
      deliveriesChanged: result.deliveriesChanged,
      findings: result.findings.map((finding) => ({
        deliveryId: finding.deliveryId,
        expectedQuarantineReason: finding.expectedQuarantineReason,
        action: finding.action,
      })),
    },
  );
  res.json(BackfillAdminNotificationsResponse.parse(result));
});

router.post("/admin/notifications/digest/send", async (req, res): Promise<void> => {
  const body = SendAdminWeeklyDigestBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const workspaceId = activeWorkspaceId(req);
  const preferences = await getOrCreateNotificationPreferences(workspaceId);
  if (!preferences.notificationEmail.trim()) {
    res.status(409).json({
      error: "Notification recipient is not configured for this workspace",
    });
    return;
  }
  if (!preferences.weeklyDigestEnabled) { res.status(409).json({ error: "Weekly digest delivery is disabled" }); return; }
  const sent = await sendWeeklyDigest(workspaceId);
  await writeAudit(workspaceId, req.vendorWatchUser!.id, "notification.digest_sent", "notification", String(sent.delivery.id), {});
  res.json(SendAdminWeeklyDigestResponse.parse(sent));
});

router.post("/admin/notifications/retry", async (req, res): Promise<void> => {
  const body = RetryAdminNotificationsBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const workspaceId = activeWorkspaceId(req);
  const [notificationRetries, coverageNoticeRetries] = await Promise.all([
    retryFailedNotificationDeliveries(workspaceId),
    retryFailedCoverageNoticeDeliveries(workspaceId),
  ]);
  const retryResult = {
    retried: notificationRetries.retried + coverageNoticeRetries.retried,
    skipped: notificationRetries.skipped + coverageNoticeRetries.skipped,
  };
  await writeAudit(
    workspaceId,
    req.vendorWatchUser!.id,
    "notification.retry",
    "notification",
    "failed_deliveries",
    retryResult,
  );
  res.json(RetryAdminNotificationsResponse.parse(retryResult));
});

router.patch("/admin/notifications/:deliveryId", async (req, res): Promise<void> => {
  const params = UpdateAdminNotificationParams.safeParse(req.params);
  const body = UpdateAdminNotificationBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: !params.success ? params.error.message : body.error!.message });
    return;
  }

  const actor = req.vendorWatchUser?.id;
  if (!actor) {
    res.status(401).json({ error: "Authentication is required" });
    return;
  }

  const workspaceId = activeWorkspaceId(req);
  const updated = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(notificationDeliveriesTable)
      .where(and(
        eq(notificationDeliveriesTable.id, params.data.deliveryId),
        eq(notificationDeliveriesTable.workspaceId, workspaceId),
      ))
      .limit(1);
    if (!existing) return { kind: "not_found" as const };

    if (body.data.action === "quarantine") {
      const [quarantined] = await tx
        .update(notificationDeliveriesTable)
        .set({
          status: "quarantined",
          quarantineReason: "admin_quarantine",
          quarantinedAt: new Date(),
        })
        .where(and(
          eq(notificationDeliveriesTable.id, existing.id),
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
        ))
        .returning();
      await tx.insert(vendorWatchAdminAuditLogsTable).values({
        workspaceId,
        actorUserId: actor,
        action: "notification.quarantined",
        targetType: "notification",
        targetId: String(existing.id),
        metadata: {
          previousStatus: existing.status,
          previousQuarantineReason: existing.quarantineReason,
          reason: body.data.reason ?? "admin_quarantine",
        },
      });
      return { kind: "updated" as const, delivery: quarantined! };
    }

    const targetChangeId = body.data.changeId === undefined
      ? existing.changeId
      : body.data.changeId;
    const targetWorkspaceId = body.data.workspaceId === undefined || body.data.workspaceId === null
      ? existing.workspaceId
      : body.data.workspaceId;

    if (targetWorkspaceId !== workspaceId) {
      return {
        kind: "invalid" as const,
        reason: "Notification deliveries can only be repaired in their active workspace",
      };
    }

    let changeOwnerWorkspaceId: string | null = null;
    if (existing.type === "urgent_alert") {
      if (targetChangeId == null) {
        return { kind: "invalid" as const, reason: "An urgent alert must reference a change" };
      }
      const [changeOwner] = await tx
        .select({ workspaceId: vendorsTable.workspaceId })
        .from(changesTable)
        .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
        .where(eq(changesTable.id, targetChangeId))
        .limit(1);
      if (!changeOwner) {
        return { kind: "invalid" as const, reason: "The referenced change does not exist" };
      }
      changeOwnerWorkspaceId = changeOwner.workspaceId;
      if (changeOwnerWorkspaceId !== targetWorkspaceId) {
        return {
          kind: "invalid" as const,
          reason: "The delivery workspace must match the referenced change workspace",
        };
      }
      const [conflictingDelivery] = await tx
        .select({ id: notificationDeliveriesTable.id })
        .from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.changeId, targetChangeId),
          eq(notificationDeliveriesTable.type, existing.type),
        ))
        .limit(1);
      if (conflictingDelivery && conflictingDelivery.id !== existing.id) {
        return {
          kind: "invalid" as const,
          reason: "Another delivery already references this change",
        };
      }
    } else if (targetChangeId !== null) {
      return { kind: "invalid" as const, reason: "Weekly digest deliveries cannot reference a change" };
    }

    const [repaired] = await tx
      .update(notificationDeliveriesTable)
      .set({
        workspaceId: targetWorkspaceId,
        changeId: targetChangeId,
        status: "failed",
        attemptCount: 1,
        failureReason: null,
        quarantineReason: null,
        quarantinedAt: null,
      })
      .where(and(
        eq(notificationDeliveriesTable.id, existing.id),
        eq(notificationDeliveriesTable.workspaceId, workspaceId),
      ))
      .returning();
    await tx.insert(vendorWatchAdminAuditLogsTable).values({
      workspaceId,
      actorUserId: actor,
      action: "notification.repaired",
      targetType: "notification",
      targetId: String(existing.id),
      metadata: {
        previousWorkspaceId: existing.workspaceId,
        workspaceId: repaired!.workspaceId,
        previousChangeId: existing.changeId,
        changeId: repaired!.changeId,
        changeOwnerWorkspaceId,
        note: body.data.reason ?? null,
      },
    });
    return { kind: "updated" as const, delivery: repaired! };
  });

  if (updated.kind === "not_found") {
    res.status(404).json({ error: "Notification delivery not found" });
    return;
  }
  if (updated.kind === "invalid") {
    res.status(409).json({ error: updated.reason });
    return;
  }
  res.json(UpdateAdminNotificationResponse.parse(
    sanitizeNotificationDeliveryForAdmin(updated.delivery),
  ));
});

router.post("/admin/notifications/:deliveryId/retry", async (req, res): Promise<void> => {
  const params = RetryAdminNotificationParams.safeParse(req.params);
  const body = RetryAdminNotificationBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: !params.success ? params.error.message : body.error!.message });
    return;
  }

  const workspaceId = activeWorkspaceId(req);
  const result = await retryNotificationDelivery(workspaceId, params.data.deliveryId);
  if (result.outcome === "not_found") {
    res.status(404).json({ error: "Notification delivery not found" });
    return;
  }
  if (result.outcome === "not_ready") {
    res.status(409).json({ error: result.reason });
    return;
  }
  await writeAudit(
    workspaceId,
    req.vendorWatchUser!.id,
    "notification.retry",
    "notification",
    String(params.data.deliveryId),
    result.result,
  );
  res.json(RetryAdminNotificationResponse.parse(result.result));
});

router.get("/admin/audit", async (req, res): Promise<void> => {
  const workspaceId = activeWorkspaceId(req);
  const rows = await db.select().from(vendorWatchAdminAuditLogsTable)
    .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, workspaceId))
    .orderBy(desc(vendorWatchAdminAuditLogsTable.createdAt)).limit(100);
  res.json(ListAdminAuditResponse.parse(rows));
});

export default router;