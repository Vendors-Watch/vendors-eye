import { and, desc, eq, gte, isNull, ne, or, sql } from "drizzle-orm";
import { Router, type IRouter } from "express";
import {
  db,
  changesTable,
  vendorStatusIncidentsTable,
  exposureProfilesTable,
  notificationPreferencesTable,
  workspaceExposureProfilesTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorWatchAdminAuditLogsTable,
  vendorWatchFeedbackTable,
  vendorWatchScanProviderSelectionsTable,
  vendorSourcesTable,
  vendorsTable,
} from "@workspace/db";
import {
  AnalyzeChangeParams,
  AnalyzeChangeResponse,
  CreateFeedbackBody,
  CreateFeedbackResponse,
  GetChangeParams,
  GetChangeResponse,
  GetDashboardResponse,
  GetProviderWatchLimitResponse,
  UpdateProviderScanCoverageBody,
  GetExposureProfileResponse,
  ListChangesQueryParams,
  ListChangesResponse,
  ListProviderIncidentsResponse,
  ListSourcesResponse,
  ListVendorsResponse,
  ReviewChangeBody,
  ReviewChangeParams,
  ReviewChangeResponse,
  UpdateExposureProfileBody,
  UpdateExposureProfileResponse,
  UpdateVendorMonitoringBody,
  UpdateVendorMonitoringParams,
  UpdateVendorMonitoringResponse,
  GetNotificationCenterResponse,
  SendNotificationTestEmailResponse,
  UpdateNotificationPreferencesBody,
  UpdateNotificationPreferencesResponse,
  SendWeeklyDigestResponse,
  GetNotificationInboxResponse,
  UpdateNotificationInboxStateBody,
  UpdateNotificationInboxStateResponse,
  DismissProductAnnouncementParams,
  DismissProductAnnouncementResponseSchema,
} from "@workspace/api-zod";
import {
  analyzeChange,
  AnalysisInProgressError,
  AnalysisNotAbandonedError,
} from "../lib/vendor-watch-analysis";
import {
  rateLimitVendorWatchAnalysis,
  requireVendorWatchAdmin,
} from "../lib/vendor-watch-auth";
import {
  getOrCreateWorkspaceExposureProfile,
} from "../lib/vendor-watch-exposure-profile";
import { describeSourceFailure } from "../lib/vendor-watch-collector";
import {
  getNotificationCenter,
  getOrCreateNotificationPreferences,
  sendNotificationTestEmail,
  sendWeeklyDigest,
} from "../lib/vendor-watch-notifications";
import {
  dismissProductAnnouncement,
  getNotificationInbox,
  updateWorkspaceInboxState,
} from "../lib/vendor-watch-inbox";
import { getWorkspaceEntitlements } from "../lib/vendor-watch-entitlements";
import { getWorkspaceProviderScanCoverage } from "../lib/vendor-watch-scan-coverage";
import { listWorkspaceModelLifecycleReviews } from "../lib/vendor-watch-lifecycle-reviews";

const router: IRouter = Router();

type VendorRow = typeof vendorsTable.$inferSelect;
type ChangeRow = typeof changesTable.$inferSelect;

const SAFE_ANALYSIS_FAILURE_SUMMARIES = new Set([
  "The prior attempt did not finish before recovery.",
  "Provider request timed out.",
  "The response did not pass Vendors Eye's evidence or formatting checks after retry.",
  "Provider request failed; check provider availability and configuration.",
  "Analysis could not be completed because of an internal error.",
]);

function safeAnalysisFailureSummary(summary: string | null | undefined) {
  return summary && SAFE_ANALYSIS_FAILURE_SUMMARIES.has(summary) ? summary : null;
}

function safeAnalysisAttempts(change: ChangeRow) {
  return (change.analysisAttempts ?? []).map((attempt) => {
    const provider =
      attempt.provider === "replicate" || attempt.provider === "openai"
        ? attempt.provider
        : null;
    const model =
      provider === "replicate" && attempt.model === "openai/gpt-oss-20b"
        ? attempt.model
        : provider === "openai" && attempt.model === "gpt-5-mini"
          ? attempt.model
          : null;
    return {
      startedAt: attempt.startedAt,
      outcome: attempt.outcome,
      failureSummary: safeAnalysisFailureSummary(attempt.failureSummary),
      provider: model ? provider : null,
      model,
      providerAttempts: (attempt.providerAttempts ?? []).map((providerAttempt) => {
        const provider =
          providerAttempt.provider === "replicate" || providerAttempt.provider === "openai"
            ? providerAttempt.provider
            : null;
        const model =
          provider === "replicate" && providerAttempt.model === "openai/gpt-oss-20b"
            ? providerAttempt.model
            : provider === "openai" && providerAttempt.model === "gpt-5-mini"
              ? providerAttempt.model
              : null;
        return {
          provider: model ? provider : null,
          model,
          outcome: providerAttempt.outcome,
          failureSummary: safeAnalysisFailureSummary(providerAttempt.failureSummary),
        };
      }),
    };
  });
}

function changeWithVendor(
  change: ChangeRow,
  vendor?: VendorRow,
  exposeAnalysisInternals = false,
  includeAnalysisAttempts = false,
) {
  const hasAssessment =
    change.analysisStatus === "complete" ||
    (change.analyzedAt !== null && change.summary !== null);
  return {
    id: change.id,
    vendorId: change.vendorId,
    vendorName: vendor?.name ?? "Unknown provider",
    vendorSlug: vendor?.slug ?? "unknown",
    modelId: change.modelId,
    title: change.title,
    summary: hasAssessment ? change.summary : null,
    category: hasAssessment ? change.category : null,
    severity: hasAssessment ? change.severity : null,
    score: hasAssessment ? change.score : null,
    status: change.status,
    detectedAt: change.detectedAt,
    effectiveDate: change.effectiveDate,
    confidence: hasAssessment ? change.confidence : null,
    sourceType: change.sourceType,
    securityAdvisory: change.securityAdvisory,
    beforeText: change.beforeText,
    afterText: change.afterText,
    whyItMatters: hasAssessment ? change.whyItMatters : null,
    recommendation: hasAssessment ? change.recommendation : null,
    evidenceBasis: hasAssessment ? change.evidenceBasis : null,
    evidenceUrl: change.evidenceUrl,
    impactedAreas: hasAssessment ? change.impactedAreas : null,
    scoreBreakdown: hasAssessment ? change.scoreBreakdown : null,
    analysisStatus: change.analysisStatus,
    analysisError: exposeAnalysisInternals
      ? change.analysisError
      : change.analysisStatus === "failed"
        ? "The AI analysis could not be completed."
        : null,
    analysisProvider: exposeAnalysisInternals ? change.analysisProvider : null,
    analysisModel: exposeAnalysisInternals ? change.analysisModel : null,
    analysisStartedAt: change.analysisStartedAt,
    analysisRecoveryReason: exposeAnalysisInternals ? change.analysisRecoveryReason : null,
    analysisAttempts: includeAnalysisAttempts ? safeAnalysisAttempts(change) : [],
    analyzedAt: change.analyzedAt,
    reviewer: change.reviewer,
    reviewNote: change.reviewNote,
  };
}

async function loadChanges(workspaceId: string, filters?: {
  status?: string;
  severity?: string;
  modelId?: string;
  changeType?: string;
  limit?: number;
}, exposeAnalysisInternals = false) {
  const entitlements = await getWorkspaceEntitlements(workspaceId);
  const conditions = [];
  conditions.push(eq(vendorsTable.workspaceId, workspaceId));
  conditions.push(gte(
    changesTable.detectedAt,
    new Date(Date.now() - entitlements.visibleHistoryDays * 24 * 60 * 60 * 1_000),
  ));
  if (filters?.status && filters.status !== "all") {
    conditions.push(eq(changesTable.status, filters.status));
  }
  if (filters?.severity && filters.severity !== "all") {
    conditions.push(eq(changesTable.severity, filters.severity));
  }
  if (filters?.modelId) {
    conditions.push(eq(changesTable.modelId, filters.modelId));
  }
  if (filters?.changeType === "security_advisory") {
    conditions.push(eq(changesTable.sourceType, "security_advisory"));
  } else if (filters?.changeType === "provider_changes") {
    conditions.push(ne(changesTable.sourceType, "security_advisory"));
  }

  const rows = await db
    .select({ change: changesTable, vendor: vendorsTable })
    .from(changesTable)
    .leftJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(changesTable.detectedAt))
    .limit(filters?.limit ?? 100);

  return rows.map(({ change, vendor }) =>
    changeWithVendor(change, vendor ?? undefined, exposeAnalysisInternals));
}

router.get("/dashboard", async (req, res): Promise<void> => {
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const exposeAnalysisInternals = req.vendorWatchUser?.platformOperator === true;
  const [vendors, changes, recentChanges, lifecycleReviews] = await Promise.all([
    db.select().from(vendorsTable)
      .where(eq(vendorsTable.workspaceId, workspaceId))
      .orderBy(vendorsTable.name),
    loadChanges(workspaceId, undefined, exposeAnalysisInternals),
    loadChanges(workspaceId, { limit: 4 }, exposeAnalysisInternals),
    listWorkspaceModelLifecycleReviews(workspaceId),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const upcomingChanges = changes.filter(
    (change) => change.effectiveDate !== null && change.effectiveDate >= today,
  );
  const upcomingChangeKeys = new Set(upcomingChanges
    .filter((change) => change.modelId)
    .map((change) => `${change.vendorId}:${change.modelId}:${change.effectiveDate}`));
  const unrepresentedLifecycleReviews = lifecycleReviews.filter((review) =>
    review.status !== "completed"
    && review.effectiveDate >= today
    && !upcomingChangeKeys.has(`${review.vendorId}:${review.modelId}:${review.effectiveDate}`),
  );

  const riskDistribution = {
    critical: changes.filter((change) => change.severity === "critical").length,
    high: changes.filter((change) => change.severity === "high").length,
    medium: changes.filter((change) => change.severity === "medium").length,
    low: changes.filter((change) => change.severity === "low").length,
  };

  const data = {
    monitoredVendors: vendors.filter((vendor) => vendor.monitored).length,
    totalVendors: vendors.length,
    needsReview: changes.filter((change) => change.status === "needs_review").length,
    highImpact: changes.filter(
      (change) =>
        change.severity === "critical" || change.severity === "high",
    ).length,
    upcoming: upcomingChanges.length + unrepresentedLifecycleReviews.length,
    lastScan: vendors.reduce(
      (latest, vendor) =>
        vendor.lastChecked > latest ? vendor.lastChecked : latest,
      new Date(0),
    ),
    riskDistribution,
    recentChanges,
    coverage: {
      sources: vendors.reduce((total, vendor) => total + vendor.sourceCount, 0),
      documents: vendors.reduce((total, vendor) => total + vendor.sourceCount, 0),
      reliability: 97,
    },
  };

  req.log.info({ changeCount: changes.length }, "Dashboard loaded");
  res.json(GetDashboardResponse.parse(data));
});

router.get("/incidents", async (req, res): Promise<void> => {
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const entitlements = await getWorkspaceEntitlements(workspaceId);
  const cutoff = new Date(Date.now() - entitlements.visibleHistoryDays * 24 * 60 * 60 * 1_000);
  const incidents = await db
    .select({
      id: vendorStatusIncidentsTable.id,
      vendorId: vendorStatusIncidentsTable.vendorId,
      vendorName: vendorsTable.name,
      vendorSlug: vendorsTable.slug,
      incidentIdentity: vendorStatusIncidentsTable.incidentIdentity,
      kind: vendorStatusIncidentsTable.kind,
      eventType: vendorStatusIncidentsTable.eventType,
      lifecycle: vendorStatusIncidentsTable.lifecycle,
      title: vendorStatusIncidentsTable.title,
      summary: vendorStatusIncidentsTable.summary,
      impact: vendorStatusIncidentsTable.impact,
      startedAt: vendorStatusIncidentsTable.startedAt,
      providerUpdatedAt: vendorStatusIncidentsTable.providerUpdatedAt,
      resolvedAt: vendorStatusIncidentsTable.resolvedAt,
      sourceUrl: vendorStatusIncidentsTable.sourceUrl,
      updates: vendorStatusIncidentsTable.updates,
      detectedAt: vendorStatusIncidentsTable.detectedAt,
    })
    .from(vendorStatusIncidentsTable)
    .innerJoin(vendorsTable, eq(vendorStatusIncidentsTable.vendorId, vendorsTable.id))
    .where(and(
      eq(vendorsTable.workspaceId, workspaceId),
      or(
        isNull(vendorStatusIncidentsTable.resolvedAt),
        gte(sql`coalesce(${vendorStatusIncidentsTable.providerUpdatedAt}, ${vendorStatusIncidentsTable.detectedAt})`, cutoff),
      ),
    ))
    .orderBy(desc(sql`coalesce(${vendorStatusIncidentsTable.providerUpdatedAt}, ${vendorStatusIncidentsTable.detectedAt})`))
    .limit(200);

  res.json(ListProviderIncidentsResponse.parse(incidents));
});

router.get("/vendors", async (req, res): Promise<void> => {
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const vendors = await db.select().from(vendorsTable)
    .where(eq(vendorsTable.workspaceId, workspaceId))
    .orderBy(vendorsTable.name);
  res.json(ListVendorsResponse.parse(vendors));
});

async function providerWatchLimitData(workspaceId: string) {
  const entitlements = await getWorkspaceEntitlements(workspaceId);
  const coverage = await getWorkspaceProviderScanCoverage(
    workspaceId,
    entitlements.maxMonitoredProviders,
  );
  return GetProviderWatchLimitResponse.parse({
    workspaceId,
    plan: entitlements.plan,
    maxMonitoredProviders: entitlements.maxMonitoredProviders,
    monitoredProviders: coverage.monitoredProviders.length,
    overLimit: coverage.monitoredProviders.length > entitlements.maxMonitoredProviders,
    scannedProviders: coverage.scannedProviders,
    excludedProviders: coverage.excludedProviders,
  });
}

router.get("/workspace/provider-watch-limit", async (req, res): Promise<void> => {
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  res.json(await providerWatchLimitData(workspaceId));
});

router.patch(
  "/workspace/provider-watch-limit",
  requireVendorWatchAdmin,
  async (req, res): Promise<void> => {
    const body = UpdateProviderScanCoverageBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }

    const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
    const entitlements = await getWorkspaceEntitlements(workspaceId);
    const coverage = await getWorkspaceProviderScanCoverage(
      workspaceId,
      entitlements.maxMonitoredProviders,
    );
    const providerIds = body.data.providerIds;
    const requiredSelectionCount = Math.min(
      entitlements.maxMonitoredProviders,
      coverage.monitoredProviders.length,
    );
    const monitoredIds = new Set(coverage.monitoredProviders.map((provider) => provider.id));
    if (
      new Set(providerIds).size !== providerIds.length
      || providerIds.length !== requiredSelectionCount
      || providerIds.some((id) => !monitoredIds.has(id))
    ) {
      res.status(400).json({
        error: `Choose exactly ${requiredSelectionCount} active provider${requiredSelectionCount === 1 ? "" : "s"} for this workspace.`,
      });
      return;
    }

    await db.transaction(async (tx) => {
      await tx.insert(vendorWatchScanProviderSelectionsTable)
        .values({
          workspaceId,
          providerIds,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: vendorWatchScanProviderSelectionsTable.workspaceId,
          set: { providerIds, updatedAt: new Date() },
        });
      await tx.insert(vendorWatchAdminAuditLogsTable).values({
        workspaceId,
        actorUserId: req.vendorWatchUser!.id,
        action: "provider.scan_coverage_updated",
        targetType: "workspace",
        targetId: workspaceId,
        metadata: { providerIds },
      });
    });

    res.json(await providerWatchLimitData(workspaceId));
  },
);

router.get("/sources", async (req, res): Promise<void> => {
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const sources = await db
    .select({
      id: vendorSourcesTable.id,
      vendorId: vendorSourcesTable.vendorId,
      vendorName: vendorsTable.name,
      vendorSlug: vendorsTable.slug,
      name: vendorSourcesTable.name,
      url: vendorSourcesTable.url,
      sourceType: vendorSourcesTable.sourceType,
      enabled: vendorSourcesTable.enabled,
      lastChecked: vendorSourcesTable.lastChecked,
      lastError: vendorSourcesTable.lastError,
    })
    .from(vendorSourcesTable)
    .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
    .where(eq(vendorsTable.workspaceId, workspaceId))
    .orderBy(vendorsTable.name, vendorSourcesTable.name);
  res.json(ListSourcesResponse.parse(sources.map((source) => ({
    ...source,
    lastError: source.lastError ? describeSourceFailure(new Error(source.lastError)) : null,
  }))));
});

router.patch("/vendors/:vendorId/monitoring", async (req, res): Promise<void> => {
  const params = UpdateVendorMonitoringParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const body = UpdateVendorMonitoringBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const entitlements = await getWorkspaceEntitlements(workspaceId);
  if (body.data.monitored) {
    const [existingVendor] = await db.select({ monitored: vendorsTable.monitored })
      .from(vendorsTable)
      .where(and(
        eq(vendorsTable.id, params.data.vendorId),
        eq(vendorsTable.workspaceId, workspaceId),
      ))
      .limit(1);
    if (!existingVendor) {
      res.status(404).json({ error: "Vendor not found" });
      return;
    }
    if (!existingVendor.monitored) {
      const monitoredVendors = await db.select({ id: vendorsTable.id })
        .from(vendorsTable)
        .where(and(
          eq(vendorsTable.workspaceId, workspaceId),
          eq(vendorsTable.monitored, true),
        ));
      if (monitoredVendors.length >= entitlements.maxMonitoredProviders) {
        res.status(403).json({
          error: `This plan allows up to ${entitlements.maxMonitoredProviders} monitored providers.`,
        });
        return;
      }
    }
  }
  const [vendor] = await db
    .update(vendorsTable)
    .set({ monitored: body.data.monitored })
    .where(and(
      eq(vendorsTable.id, params.data.vendorId),
      eq(vendorsTable.workspaceId, workspaceId),
    ))
    .returning();

  if (!vendor) {
    res.status(404).json({ error: "Vendor not found" });
    return;
  }

  res.json(UpdateVendorMonitoringResponse.parse(vendor));
});

router.get("/changes", async (req, res): Promise<void> => {
  const query = ListChangesQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const changes = await loadChanges(
    workspaceId,
    query.data,
    req.vendorWatchUser?.platformOperator === true,
  );
  res.json(ListChangesResponse.parse(changes));
});

router.get("/changes/:changeId", async (req, res): Promise<void> => {
  const params = GetChangeParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const entitlements = await getWorkspaceEntitlements(workspaceId);
  const [row] = await db
    .select({ change: changesTable, vendor: vendorsTable })
    .from(changesTable)
    .leftJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(changesTable.id, params.data.changeId),
      eq(vendorsTable.workspaceId, workspaceId),
      gte(
        changesTable.detectedAt,
        new Date(Date.now() - entitlements.visibleHistoryDays * 24 * 60 * 60 * 1_000),
      ),
    ));

  if (!row) {
    res.status(404).json({ error: "Change not found" });
    return;
  }

  res.json(GetChangeResponse.parse(changeWithVendor(
    row.change,
    row.vendor ?? undefined,
    req.vendorWatchUser?.platformOperator === true,
    req.vendorWatchUser?.role === "admin" || req.vendorWatchUser?.platformOperator === true,
  )));
});

router.get("/changes/:changeId/advisory/revisions.csv", async (req, res): Promise<void> => {
  const params = GetChangeParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const entitlements = await getWorkspaceEntitlements(workspaceId);
  const [row] = await db
    .select({ change: changesTable })
    .from(changesTable)
    .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(changesTable.id, params.data.changeId),
      eq(vendorsTable.workspaceId, workspaceId),
      gte(
        changesTable.detectedAt,
        new Date(Date.now() - entitlements.visibleHistoryDays * 24 * 60 * 60 * 1_000),
      ),
    ));
  const advisory = row?.change.securityAdvisory;
  if (!row || row.change.sourceType !== "security_advisory" || !advisory) {
    res.status(404).json({ error: "Security advisory not found" });
    return;
  }

  const csvCell = (value: string) => {
    let text = value;
    if (/^[\u0000-\u0020]*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  };
  const rows = [
    ["Captured date", "Title", "Source URL"],
    ...advisory.revisions.map((revision) => [
      revision.observedAt,
      revision.title,
      revision.sourceUrl ?? "",
    ]),
  ];
  const csv = `\uFEFF${rows.map((cells) => cells.map(csvCell).join(",")).join("\r\n")}\r\n`;

  res
    .status(200)
    .set({
      "Cache-Control": "no-store",
      "Content-Disposition": `attachment; filename="change-${params.data.changeId}-advisory-revisions.csv"`,
      "Content-Type": "text/csv; charset=utf-8",
    })
    .send(csv);
});

router.post(
  "/changes/:changeId/analyze",
  rateLimitVendorWatchAnalysis,
  async (req, res): Promise<void> => {
  const params = AnalyzeChangeParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const entitlements = await getWorkspaceEntitlements(workspaceId);
  const visibleHistoryCutoff = new Date(
    Date.now() - entitlements.visibleHistoryDays * 24 * 60 * 60 * 1_000,
  );
  const [existing] = await db
    .select({ id: changesTable.id, sourceType: changesTable.sourceType })
    .from(changesTable)
    .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(changesTable.id, params.data.changeId),
      eq(vendorsTable.workspaceId, workspaceId),
      gte(changesTable.detectedAt, visibleHistoryCutoff),
    ));
  if (!existing) {
    res.status(404).json({ error: "Change not found" });
    return;
  }
  if (existing.sourceType === "security_advisory") {
    res.status(409).json({
      error: "Security advisories use source evidence and workspace mappings, not AI analysis.",
    });
    return;
  }

  try {
    await analyzeChange(params.data.changeId);
  } catch (error) {
    if (error instanceof AnalysisInProgressError || error instanceof AnalysisNotAbandonedError) {
      res.status(409).json({ error: error.message });
      return;
    }
    const message = req.vendorWatchUser?.platformOperator === true && error instanceof Error
      ? error.message
      : "The AI analysis could not be completed. Try again; if it continues, contact your workspace administrator.";
    res.status(502).json({ error: message });
    return;
  }

  const currentEntitlements = await getWorkspaceEntitlements(workspaceId);
  const currentVisibleHistoryCutoff = new Date(
    Date.now() - currentEntitlements.visibleHistoryDays * 24 * 60 * 60 * 1_000,
  );
  const [row] = await db
    .select({ change: changesTable, vendor: vendorsTable })
    .from(changesTable)
    .leftJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(changesTable.id, params.data.changeId),
      eq(vendorsTable.workspaceId, workspaceId),
      gte(changesTable.detectedAt, currentVisibleHistoryCutoff),
    ));
  if (!row) {
    res.status(404).json({ error: "Change not found" });
    return;
  }
  res.json(AnalyzeChangeResponse.parse(changeWithVendor(
    row.change,
    row.vendor ?? undefined,
    req.vendorWatchUser?.platformOperator === true,
    req.vendorWatchUser?.role === "admin" || req.vendorWatchUser?.platformOperator === true,
  )));
  },
);

router.patch("/changes/:changeId/review", async (req, res): Promise<void> => {
  const params = ReviewChangeParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const body = ReviewChangeBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const [existing] = await db
    .select({ change: changesTable, vendor: vendorsTable })
    .from(changesTable)
    .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(changesTable.id, params.data.changeId),
      eq(vendorsTable.workspaceId, workspaceId),
    ));
  if (!existing) {
    res.status(404).json({ error: "Change not found" });
    return;
  }

  const entitlements = await getWorkspaceEntitlements(workspaceId);
  const cutoff = new Date(Date.now() - entitlements.visibleHistoryDays * 24 * 60 * 60 * 1_000);
  if (existing.change.detectedAt < cutoff) {
    res.status(404).json({ error: "Change not found" });
    return;
  }

  const [updated] = await db
    .update(changesTable)
    .set({
      status: body.data.status,
      reviewer: body.data.reviewer ?? null,
      reviewNote: body.data.reviewNote ?? null,
    })
    .where(eq(changesTable.id, existing.change.id))
    .returning();

  if (!updated) {
    res.status(404).json({ error: "Change not found" });
    return;
  }

  res.json(ReviewChangeResponse.parse(changeWithVendor(
    updated,
    existing.vendor,
    req.vendorWatchUser?.platformOperator === true,
  )));
});

router.get("/profile", async (req, res): Promise<void> => {
  const userId = req.vendorWatchUser?.id;
  if (!userId) {
    res.status(401).json({ error: "Authentication is required" });
    return;
  }
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const profile = await getOrCreateWorkspaceExposureProfile(workspaceId);
  let canImportLegacyProfile = false;
  if (
    workspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID &&
    !profile.onboardingComplete
  ) {
    const [legacyProfile] = await db
      .select({ id: exposureProfilesTable.id })
      .from(exposureProfilesTable)
      .where(and(
        eq(exposureProfilesTable.userId, userId),
        eq(exposureProfilesTable.onboardingComplete, true),
      ))
      .limit(1);
    canImportLegacyProfile = Boolean(legacyProfile);
  }
  res.json(GetExposureProfileResponse.parse({
    ...profile,
    canImportLegacyProfile,
  }));
});

router.patch("/profile", async (req, res): Promise<void> => {
  const body = UpdateExposureProfileBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  if (!req.vendorWatchUser?.id) {
    res.status(401).json({ error: "Authentication is required" });
    return;
  }
  const workspaceId = req.vendorWatchUser.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const existingProfile = await getOrCreateWorkspaceExposureProfile(workspaceId);
  const profileConditions = [
    eq(workspaceExposureProfilesTable.workspaceId, workspaceId),
  ];
  if (!existingProfile.onboardingComplete) {
    profileConditions.push(eq(workspaceExposureProfilesTable.onboardingComplete, false));
  }
  const [profile] = await db
    .update(workspaceExposureProfilesTable)
    .set({ ...body.data, onboardingComplete: true })
    .where(and(...profileConditions))
    .returning();

  if (!profile) {
    res.status(409).json({
      error: "The workspace profile was configured by another setup action",
    });
    return;
  }

  res.json(UpdateExposureProfileResponse.parse({
    ...profile,
    canImportLegacyProfile: false,
  }));
});

router.post("/profile/import-legacy", async (req, res): Promise<void> => {
  const userId = req.vendorWatchUser?.id;
  if (!userId) {
    res.status(401).json({ error: "Authentication is required" });
    return;
  }
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  if (workspaceId !== VENDOR_WATCH_DEFAULT_WORKSPACE_ID) {
    res.status(409).json({ error: "Personal profiles cannot be imported into this workspace" });
    return;
  }

  const [profile, legacyProfile] = await Promise.all([
    getOrCreateWorkspaceExposureProfile(workspaceId),
    db
      .select()
      .from(exposureProfilesTable)
      .where(and(
        eq(exposureProfilesTable.userId, userId),
        eq(exposureProfilesTable.onboardingComplete, true),
      ))
      .limit(1)
      .then((rows) => rows[0]),
  ]);
  if (profile.onboardingComplete) {
    res.status(409).json({ error: "The workspace profile has already been configured" });
    return;
  }
  if (!legacyProfile) {
    res.status(404).json({ error: "No completed personal profile is available to import" });
    return;
  }

  const [imported] = await db
    .update(workspaceExposureProfilesTable)
    .set({
      companyName: legacyProfile.companyName,
      environment: legacyProfile.environment,
      dataTypes: legacyProfile.dataTypes,
      trafficTier: legacyProfile.trafficTier,
      fallbackProvider: legacyProfile.fallbackProvider,
      onboardingComplete: true,
    })
    .where(and(
      eq(workspaceExposureProfilesTable.workspaceId, workspaceId),
      eq(workspaceExposureProfilesTable.onboardingComplete, false),
    ))
    .returning();
  if (!imported) {
    res.status(409).json({
      error: "The workspace profile was configured by another setup action",
    });
    return;
  }

  res.json(UpdateExposureProfileResponse.parse({
    ...imported,
    canImportLegacyProfile: false,
  }));
});

router.post("/feedback", async (req, res): Promise<void> => {
  const body = CreateFeedbackBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const user = req.vendorWatchUser;
  if (!user) {
    res.status(401).json({ error: "Authentication is required" });
    return;
  }

  const [feedback] = await db
    .insert(vendorWatchFeedbackTable)
    .values({
      workspaceId: user.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      userId: user.id,
      category: body.data.category,
      rating: body.data.rating ?? null,
      message: body.data.message.trim(),
      contextPath: body.data.contextPath ?? null,
    })
    .returning();

  req.log.info(
    { feedbackId: feedback!.id, category: feedback!.category },
    "Vendors Eye feedback recorded",
  );
  res.status(201).json(CreateFeedbackResponse.parse(feedback));
});

router.get("/notifications", async (req, res): Promise<void> => {
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  try {
    res.json(GetNotificationCenterResponse.parse(await getNotificationCenter(workspaceId)));
  } catch (error) {
    if (error instanceof Error && error.message.includes("Notification recipient is not configured")) {
      res.status(409).json({ error: error.message });
      return;
    }
    throw error;
  }
});

router.get("/notifications/inbox", async (req, res): Promise<void> => {
  const userId = req.vendorWatchUser?.id;
  if (!userId) {
    res.status(401).json({ error: "Authentication is required" });
    return;
  }
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  res.json(GetNotificationInboxResponse.parse(
    await getNotificationInbox(workspaceId, userId),
  ));
});

router.post("/notifications/inbox/state", async (req, res): Promise<void> => {
  const body = UpdateNotificationInboxStateBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const userId = req.vendorWatchUser?.id;
  if (!userId) {
    res.status(401).json({ error: "Authentication is required" });
    return;
  }
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  if (body.data.workspaceId !== workspaceId) {
    res.status(409).json({ error: "Active workspace changed before the inbox action completed" });
    return;
  }
  const updated = await updateWorkspaceInboxState(
    workspaceId,
    userId,
    body.data.notificationId,
    body.data.action,
  );
  if (!updated) {
    res.status(404).json({ error: "Active workspace inbox item not found" });
    return;
  }
  res.json(UpdateNotificationInboxStateResponse.parse(updated));
});

router.post(
  "/notifications/announcements/:announcementId/dismiss",
  async (req, res): Promise<void> => {
    const params = DismissProductAnnouncementParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    const userId = req.vendorWatchUser?.id;
    if (!userId) {
      res.status(401).json({ error: "Authentication is required" });
      return;
    }
    const dismissed = await dismissProductAnnouncement(userId, params.data.announcementId);
    if (!dismissed) {
      res.status(404).json({ error: "Product announcement not found" });
      return;
    }
    res.json(DismissProductAnnouncementResponseSchema.parse({
      announcementId: params.data.announcementId,
      dismissed: true,
    }));
  },
);

router.patch(
  "/notifications/preferences",
  requireVendorWatchAdmin,
  async (req, res): Promise<void> => {
    const body = UpdateNotificationPreferencesBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }

    const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
    let [updated] = await db
      .update(notificationPreferencesTable)
      .set({ ...body.data, updatedAt: new Date() })
      .where(eq(notificationPreferencesTable.workspaceId, workspaceId))
      .returning();
    if (!updated) {
      [updated] = await db
        .insert(notificationPreferencesTable)
        .values({ ...body.data, workspaceId })
        .onConflictDoUpdate({
          target: notificationPreferencesTable.workspaceId,
          set: { ...body.data, updatedAt: new Date() },
        })
        .returning();
    }
    res.json(UpdateNotificationPreferencesResponse.parse(updated));
  },
);

router.post("/notifications/test/send", async (req, res): Promise<void> => {
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  try {
    res.json(SendNotificationTestEmailResponse.parse(
      await sendNotificationTestEmail(workspaceId),
    ));
  } catch (error) {
    if (error instanceof Error && error.message.includes("Notification recipient is not configured")) {
      res.status(409).json({ error: error.message });
      return;
    }
    throw error;
  }
});

router.post("/notifications/digest/send", async (req, res): Promise<void> => {
  const workspaceId = req.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  let preferences;
  try {
    preferences = await getOrCreateNotificationPreferences(workspaceId);
  } catch (error) {
    if (error instanceof Error && error.message.includes("Notification recipient is not configured")) {
      res.status(409).json({ error: error.message });
      return;
    }
    throw error;
  }
  if (!preferences.notificationEmail.trim()) {
    res.status(409).json({
      error: "Notification recipient is not configured for this workspace",
    });
    return;
  }
  if (!preferences.weeklyDigestEnabled) {
    res.status(409).json({ error: "Weekly digest delivery is disabled" });
    return;
  }
  res.json(SendWeeklyDigestResponse.parse(await sendWeeklyDigest(workspaceId)));
});

export default router;