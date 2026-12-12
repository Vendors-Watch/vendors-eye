import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  pool,
  changesTable,
  sourceSnapshotsTable,
  vendorStatusIncidentsTable,
  vendorSourcesTable,
  vendorsTable,
  vendorWatchScanRunsTable,
  vendorWatchScanProviderSelectionsTable,
} from "@workspace/db";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "csv-parse/sync";
import * as entitlements from "../src/lib/vendor-watch-entitlements";
import { logger } from "../src/lib/logger";
import { officialPolicySources } from "../src/lib/vendor-watch-policy-sources";
import {
  changedEvidence,
  describeSourceFailure,
  ensureWorkspaceCatalog,
  extractEffectiveDate,
  extractProviderModelId,
  fingerprintContent,
  isMeaningfulChange,
  normalizeSourceContent,
  persistVendorWatchScanProgress,
  providerCatalog,
  recoverAbandonedScanRuns,
  retryVendorWatchSource,
  runVendorWatchScan as runVendorWatchScanRaw,
  type RunVendorWatchScanOptions,
  type SourceFetcher,
  startInitialWorkspaceScan,
  startVendorWatchScheduler,
  tryAcquireWorkspaceScanLock,
  WorkspaceScanInProgressError,
} from "../src/lib/vendor-watch-collector";
import { getWorkspaceProviderScanCoverage } from "../src/lib/vendor-watch-scan-coverage";
import { isProviderStatusSourceType } from "../src/lib/vendor-watch-status";
import vendorWatchAdminRouter from "../src/routes/vendor-watch-admin";
import vendorWatchRouter from "../src/routes/vendor-watch";

const getActiveWorkspaceIdsMock = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/vendor-watch-workspaces", () => ({
  getActiveWorkspaceIds: getActiveWorkspaceIdsMock,
}));

vi.mock("../src/lib/vendor-watch-analysis", () => ({
  analyzeChange: vi.fn(async () => undefined),
}));

const concurrencyTestRunId = `${process.pid}-${Date.now()}-${Math.random()}`;
const concurrencyWorkspaceId = `collector-concurrency-${concurrencyTestRunId}`;
const catalogSourceCount = providerCatalog.reduce((total, provider) => total + provider.sources.length, 0);
const catalogStatusSourceCount = providerCatalog
  .flatMap((provider) => provider.sources)
  .filter((source) => isProviderStatusSourceType(source.sourceType))
  .length;
const catalogSecurityAdvisorySourceCount = providerCatalog
  .flatMap((provider) => provider.sources)
  .filter((source) => source.sourceType.includes("security_advisories"))
  .length;
const statusSourceTypeByUrl = new Map(
  providerCatalog.flatMap((provider) => provider.sources)
    .filter((source) => isProviderStatusSourceType(source.sourceType))
    .map((source) => [source.url, source.sourceType]),
);
const advisorySourceTypeByUrl = new Map(
  providerCatalog.flatMap((provider) => provider.sources)
    .filter((source) => source.sourceType.includes("security_advisories"))
    .map((source) => [source.url, source.sourceType]),
);

function withStatusFeedFixtures(fetcher?: SourceFetcher): SourceFetcher {
  return async (input, init) => {
    const requestedUrl = new URL(String(input));
    const advisorySourceType = [...advisorySourceTypeByUrl.entries()]
      .find(([url]) => {
        const sourceUrl = new URL(url);
        return sourceUrl.origin === requestedUrl.origin &&
          sourceUrl.pathname === requestedUrl.pathname;
      })?.[1];
    if (advisorySourceType === "aws_security_advisories_archive") {
      const response = fetcher ? await fetcher(input, init) : null;
      if (response && !response.ok) return response;
      return new Response(JSON.stringify({ items: [], metadata: { count: 0, totalHits: 0 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const response = await (fetcher ?? fetch)(input, init);
    if (advisorySourceType && response.ok) {
      const content = await response.clone().text();
      if (/^\s*(?:<!doctype\s+html|<html\b|<main\b|<article\b)/iu.test(content)) {
        return new Response(
          advisorySourceType === "google_cloud_security_advisories"
            ? "<feed xmlns=\"http://www.w3.org/2005/Atom\"></feed>"
            : "<rss><channel></channel></rss>",
          { status: 200, headers: { "content-type": "application/rss+xml" } },
        );
      }
      return response;
    }
    const sourceType = statusSourceTypeByUrl.get(String(input));
    if (!sourceType || !response.ok) return response;
    const content = await response.clone().text();
    if (!/^\s*(?:<!doctype\s+html|<html\b|<main\b|<article\b)/iu.test(content)) {
      return response;
    }
    if (sourceType === "statuspage_incidents") {
      return new Response(JSON.stringify({ incidents: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (sourceType === "statuspage_maintenance") {
      return new Response(JSON.stringify({ scheduled_maintenances: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (sourceType === "google_cloud_incidents") {
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("<rss><channel></channel></rss>", {
      status: 200,
      headers: { "content-type": "application/rss+xml" },
    });
  };
}

function runVendorWatchScan(
  workspaceId: string,
  fetcher?: SourceFetcher,
  options?: RunVendorWatchScanOptions,
) {
  return runVendorWatchScanRaw(workspaceId, withStatusFeedFixtures(fetcher), options);
}

function sourceRequestBaseUrl(input: RequestInfo | URL): string {
  const requestedUrl = new URL(String(input));
  if (requestedUrl.pathname === "/api/dirs/items/search") requestedUrl.search = "";
  return requestedUrl.toString();
}

async function setSourceEnabled(sourceId: number, enabled: boolean) {
  await db.update(vendorSourcesTable)
    .set({ enabled })
    .where(eq(vendorSourcesTable.id, sourceId));
}

beforeAll(async () => {
  // Development PostgreSQL may lag the checked-in migrations; bootstrap this
  // feature's test table with the migration's exact shape.
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "vendor_watch_scan_provider_selections" (
      "workspace_id" text PRIMARY KEY NOT NULL,
      "provider_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "updated_at" timestamptz NOT NULL DEFAULT now()
    )
  `));
  await db.execute(sql.raw(`
    ALTER TABLE "vendor_watch_scan_runs"
      ADD COLUMN IF NOT EXISTS "scanned_providers" jsonb,
      ADD COLUMN IF NOT EXISTS "excluded_providers" jsonb
  `));
  await db.execute(sql.raw(`
    ALTER TABLE "changes"
      ADD COLUMN IF NOT EXISTS "model_id" text,
      ADD COLUMN IF NOT EXISTS "advisory_identity" text,
      ADD COLUMN IF NOT EXISTS "security_advisory" jsonb
  `));
  await db.execute(sql.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS "changes_source_advisory_unique"
      ON "changes" ("source_id", "advisory_identity")
  `));
});

beforeEach(() => {
  // Collector coverage tests exercise the full catalog, not Starter's provider cap.
  vi.spyOn(entitlements, "getWorkspaceEntitlements").mockResolvedValue({
    plan: "pro", billingWorkspaceId: concurrencyWorkspaceId,
    maxMonitoredProviders: 5, visibleHistoryDays: 90, maxWorkspaces: 1,
    urgentAlerts: true, slackAlerts: true,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete(vendorWatchScanProviderSelectionsTable)
    .where(eq(vendorWatchScanProviderSelectionsTable.workspaceId, concurrencyWorkspaceId));
  await db.delete(vendorWatchScanRunsTable)
    .where(eq(vendorWatchScanRunsTable.workspaceId, concurrencyWorkspaceId));
  const vendors = await db
    .select({ id: vendorsTable.id })
    .from(vendorsTable)
    .where(eq(vendorsTable.workspaceId, concurrencyWorkspaceId));
  const vendorIds = vendors.map(({ id }) => id);
  if (vendorIds.length === 0) return;

  const sources = await db
    .select({ id: vendorSourcesTable.id })
    .from(vendorSourcesTable)
    .where(inArray(vendorSourcesTable.vendorId, vendorIds));
  const sourceIds = sources.map(({ id }) => id);
  if (sourceIds.length > 0) {
    await db.delete(vendorStatusIncidentsTable)
      .where(inArray(vendorStatusIncidentsTable.sourceId, sourceIds));
    await db.delete(sourceSnapshotsTable).where(inArray(sourceSnapshotsTable.sourceId, sourceIds));
  }
  await db.delete(changesTable).where(inArray(changesTable.vendorId, vendorIds));
  await db.delete(vendorSourcesTable).where(inArray(vendorSourcesTable.vendorId, vendorIds));
  await db.delete(vendorsTable).where(inArray(vendorsTable.id, vendorIds));
});

describe("source collection concurrency", () => {
  it("uses public first-party service status feeds for all five providers", () => {
    const requiredFeeds = [
      ["OpenAI service status", "https://status.openai.com/api/v2/incidents.json"],
      ["Anthropic service status", "https://status.claude.com/api/v2/incidents.json"],
      ["Google Cloud service status", "https://status.cloud.google.com/incidents.json"],
      ["AWS service status", "https://status.aws.amazon.com/rss/all.rss"],
      ["Microsoft Azure service status", "https://status.azure.com/en-us/status/feed/"],
    ];
    const catalog = providerCatalog.flatMap((provider) => provider.sources);
    for (const [name, url] of requiredFeeds) {
      expect(catalog).toContainEqual(expect.objectContaining({
        name,
        url,
        sourceType: expect.stringMatching(/incident|maintenance|rss/u),
      }));
    }
  });

  it("persists the effective provider coverage with manual scan history", async () => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    const providers = await db.select({
      id: vendorsTable.id,
      name: vendorsTable.name,
    }).from(vendorsTable)
      .where(eq(vendorsTable.workspaceId, concurrencyWorkspaceId))
      .orderBy(vendorsTable.name);
    const chosenProvider = providers.at(-1);
    expect(chosenProvider).toBeDefined();

    const starterEntitlements = {
      plan: "starter" as const,
      billingWorkspaceId: concurrencyWorkspaceId,
      maxMonitoredProviders: 2,
      visibleHistoryDays: 30,
      maxWorkspaces: 1,
      urgentAlerts: false,
      slackAlerts: false,
    };
    vi.mocked(entitlements.getWorkspaceEntitlements).mockResolvedValue(starterEntitlements);
    await db.insert(vendorWatchScanProviderSelectionsTable).values({
      workspaceId: concurrencyWorkspaceId,
      providerIds: [chosenProvider!.id],
    }).onConflictDoUpdate({
      target: vendorWatchScanProviderSelectionsTable.workspaceId,
      set: { providerIds: [chosenProvider!.id], updatedAt: new Date() },
    });
    const expectedCoverage = await getWorkspaceProviderScanCoverage(
      concurrencyWorkspaceId,
      starterEntitlements.maxMonitoredProviders,
    );

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `coverage-snapshot-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      request.log = logger;
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    const request = globalThis.fetch;
    const fetcher = vi.fn(async () => new Response(
      "<main><h1>Provider documentation</h1><p>Official provider information.</p></main>",
      { status: 200 },
    ));

    try {
      vi.stubGlobal("fetch", withStatusFeedFixtures(fetcher));
      const response = await request(`http://127.0.0.1:${address.port}/admin/scans`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      });
      const payload = await response.text();
      expect(response.status, payload).toBe(200);
      const run = JSON.parse(payload) as {
        id: number;
        status: string;
        scannedProviders: Array<{ id: number; name: string }> | null;
        excludedProviders: Array<{ id: number; name: string }> | null;
      };
      expect(run).toMatchObject({
        status: "completed",
        scannedProviders: expectedCoverage.scannedProviders,
        excludedProviders: expectedCoverage.excludedProviders,
      });
      expect(run.excludedProviders).toHaveLength(providers.length - 2);

      await db.update(vendorWatchScanProviderSelectionsTable)
        .set({ providerIds: [providers[0]!.id], updatedAt: new Date() })
        .where(eq(vendorWatchScanProviderSelectionsTable.workspaceId, concurrencyWorkspaceId));
      vi.mocked(entitlements.getWorkspaceEntitlements).mockResolvedValue({
        ...starterEntitlements,
        plan: "pro",
        maxMonitoredProviders: 5,
        visibleHistoryDays: 90,
        urgentAlerts: true,
        slackAlerts: true,
      });

      const overviewResponse = await request(`http://127.0.0.1:${address.port}/admin/overview`);
      const overviewPayload = await overviewResponse.text();
      expect(overviewResponse.status, overviewPayload).toBe(200);
      const overview = JSON.parse(overviewPayload) as {
        recentScan: typeof run;
      };
      expect(overview.recentScan).toMatchObject({
        id: run.id,
        scannedProviders: expectedCoverage.scannedProviders,
        excludedProviders: expectedCoverage.excludedProviders,
      });
    } finally {
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("stores status incidents by identity without creating product changes on status churn", async () => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    const [source] = await db
      .select({
        id: vendorSourcesTable.id,
        vendorId: vendorSourcesTable.vendorId,
        url: vendorSourcesTable.url,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorSourcesTable.name, "OpenAI service status"),
      ))
      .limit(1);
    expect(source).toBeDefined();

    const makeResponse = (status: string, updatedAt: string, body: string) => new Response(
      JSON.stringify({
        incidents: [{
          id: "openai-incident-test",
          name: "Elevated API errors",
          status,
          impact: "major",
          created_at: "2026-11-12T10:00:00Z",
          updated_at: updatedAt,
          resolved_at: status === "resolved" ? "2026-11-12T11:00:00Z" : null,
          incident_updates: [{
            id: `update-${status}`,
            status,
            body,
            created_at: updatedAt,
          }],
        }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const fetcher = vi.fn()
      .mockResolvedValueOnce(makeResponse(
        "investigating",
        "2026-11-12T10:05:00Z",
        "We are investigating elevated errors.",
      ))
      .mockResolvedValueOnce(makeResponse(
        "investigating",
        "2026-11-12T10:06:00Z",
        "We are investigating elevated errors.",
      ))
      .mockResolvedValueOnce(makeResponse(
        "monitoring",
        "2026-11-12T10:30:00Z",
        "A mitigation is in place while we monitor the service.",
      ))
      .mockResolvedValueOnce(makeResponse(
        "resolved",
        "2026-11-12T11:00:00Z",
        "The service is operating normally again.",
      ));

    const first = await retryVendorWatchSource(concurrencyWorkspaceId, source!.id, fetcher);
    expect(first).toMatchObject({ status: "ready", result: { status: "baseline" } });
    const second = await retryVendorWatchSource(concurrencyWorkspaceId, source!.id, fetcher);
    expect(second).toMatchObject({ status: "ready", result: { status: "unchanged" } });
    let incidents = await db.select().from(vendorStatusIncidentsTable)
      .where(eq(vendorStatusIncidentsTable.sourceId, source!.id));
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      incidentIdentity: "openai-incident-test",
      eventType: "new",
      lifecycle: "investigating",
    });

    await retryVendorWatchSource(concurrencyWorkspaceId, source!.id, fetcher);
    incidents = await db.select().from(vendorStatusIncidentsTable)
      .where(eq(vendorStatusIncidentsTable.sourceId, source!.id));
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ eventType: "update", lifecycle: "monitoring" });

    await retryVendorWatchSource(concurrencyWorkspaceId, source!.id, fetcher);
    incidents = await db.select().from(vendorStatusIncidentsTable)
      .where(eq(vendorStatusIncidentsTable.sourceId, source!.id));
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ eventType: "resolved", lifecycle: "resolved" });
    expect(await db.select({ id: changesTable.id }).from(changesTable)
      .where(eq(changesTable.vendorId, source!.vendorId))).toHaveLength(0);
    expect(await db.select({ id: sourceSnapshotsTable.id }).from(sourceSnapshotsTable)
      .where(eq(sourceSnapshotsTable.sourceId, source!.id))).toHaveLength(0);
    expect(source!.url).toBe("https://status.openai.com/api/v2/incidents.json");

    const app = express();
    app.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `status-reader-${concurrencyTestRunId}`,
        role: "member",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    app.use(vendorWatchRouter);
    const server: Server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/incidents`);
      expect(response.status).toBe(200);
      const body = await response.json() as Array<Record<string, unknown>>;
      expect(body).toHaveLength(1);
      expect(body[0]).toMatchObject({
        vendorSlug: "openai",
        incidentIdentity: "openai-incident-test",
        lifecycle: "resolved",
        sourceUrl: "https://status.openai.com/api/v2/incidents.json",
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("stores advisory revisions by stable identity and records unavailable-source health", async () => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    const [source] = await db.select({
      id: vendorSourcesTable.id,
      vendorId: vendorSourcesTable.vendorId,
      url: vendorSourcesTable.url,
    }).from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "aws-bedrock"),
        eq(vendorSourcesTable.sourceType, "aws_security_advisories"),
      ))
      .limit(1);
    expect(source).toBeDefined();

    const makeFeed = (
      description: string,
      bulletinUrl = "https://aws.amazon.com/security/security-bulletins/2026-204-aws/",
    ) => new Response(
      `<rss><channel><item>
        <title>CVE-2026-20401 - Kiro Crew security issue</title>
        <link>${bulletinUrl}</link>
        <guid>${bulletinUrl}</guid>
        <pubDate>Tue, 03 Feb 2026 12:00:00 +0000</pubDate>
        <description><![CDATA[${description}]]></description>
      </item></channel></rss>`,
      { status: 200, headers: { "content-type": "application/rss+xml" } },
    );
    const fetcher = vi.fn()
      .mockResolvedValueOnce(makeFeed("Kiro Crew issue CVE-2026-20401."))
      .mockResolvedValueOnce(makeFeed("Kiro Crew issue CVE-2026-20401."))
      .mockResolvedValueOnce(makeFeed(
        "Updated Kiro Crew issue CVE-2026-20401 with additional details.",
        "https://aws.amazon.com/security/security-bulletins/2026-204-aws/?revision=2",
      ));

    const first = await retryVendorWatchSource(concurrencyWorkspaceId, source!.id, fetcher);
    expect(first).toMatchObject({ status: "ready", result: { status: "changed" } });
    const [change] = await db.select().from(changesTable)
      .where(eq(changesTable.sourceId, source!.id));
    expect(change).toMatchObject({
      sourceType: "security_advisory",
      category: "security_advisory",
      advisoryIdentity: "2026-204-AWS",
      analysisStatus: "not_required",
      title: "CVE-2026-20401 - Kiro Crew security issue",
      securityAdvisory: {
        identity: "2026-204-AWS",
        publisher: "AWS",
        applicability: "unknown",
        cves: ["CVE-2026-20401"],
        products: [{ name: "Kiro Crew" }],
      },
      evidenceUrl: "https://aws.amazon.com/security/security-bulletins/2026-204-aws/",
    });
    expect(change?.securityAdvisory?.revisions).toHaveLength(1);
    expect(change?.securityAdvisory?.revisions[0]?.sourceUrl)
      .toBe("https://aws.amazon.com/security/security-bulletins/2026-204-aws/");

    const duplicate = await retryVendorWatchSource(concurrencyWorkspaceId, source!.id, fetcher);
    expect(duplicate).toMatchObject({ status: "ready", result: { status: "unchanged" } });
    expect(await db.select({ id: changesTable.id }).from(changesTable)
      .where(eq(changesTable.sourceId, source!.id))).toHaveLength(1);

    const update = await retryVendorWatchSource(concurrencyWorkspaceId, source!.id, fetcher);
    expect(update).toMatchObject({ status: "ready", result: { status: "changed" } });
    const [updated] = await db.select().from(changesTable)
      .where(eq(changesTable.sourceId, source!.id));
    expect(updated?.securityAdvisory?.revisions).toHaveLength(2);
    expect(updated?.securityAdvisory?.revisions[1]?.description)
      .toContain("additional details");
    expect(updated?.securityAdvisory?.revisions.map(({ sourceUrl }) => sourceUrl)).toEqual([
      "https://aws.amazon.com/security/security-bulletins/2026-204-aws/",
      "https://aws.amazon.com/security/security-bulletins/2026-204-aws/?revision=2",
    ]);
    expect(updated?.status).toBe("needs_review");
    const revisions = updated!.securityAdvisory!.revisions.map((revision, index) => {
      if (index === 0) {
        const legacyRevision = { ...revision };
        delete legacyRevision.sourceUrl;
        return { ...legacyRevision, title: "Older revision, no saved URL" };
      }
      return {
        ...revision,
        title: '+2+3, "unsafe title"',
        sourceUrl: '=HYPERLINK("https://example.test/path?a=1,b=2","open")',
      };
    });
    await db.update(changesTable)
      .set({ securityAdvisory: { ...updated!.securityAdvisory!, revisions } })
      .where(eq(changesTable.id, updated!.id));

    const app = express();
    app.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `advisory-reader-${concurrencyTestRunId}`,
        role: "member",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    app.use(express.json());
    app.use(vendorWatchRouter);
    const server: Server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    try {
      const revisionExportResponse = await fetch(
        `http://127.0.0.1:${address.port}/changes/${change!.id}/advisory/revisions.csv`,
      );
      expect(revisionExportResponse.status).toBe(200);
      expect(revisionExportResponse.headers.get("content-type")).toContain("text/csv");
      expect(revisionExportResponse.headers.get("content-disposition"))
        .toContain(`change-${change!.id}-advisory-revisions.csv`);
      const revisionExport = parse(await revisionExportResponse.text(), {
        bom: true,
        columns: true,
      }) as Array<Record<string, string>>;
      expect(revisionExport).toHaveLength(2);
      expect(revisionExport[0]?.["Captured date"]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(revisionExport[0]).toMatchObject({
        Title: "Older revision, no saved URL",
        "Source URL": "",
      });
      expect(revisionExport[1]).toMatchObject({
        Title: "'+2+3, \"unsafe title\"",
        "Source URL": "'=HYPERLINK(\"https://example.test/path?a=1,b=2\",\"open\")",
      });

      const restoredRevisions = revisions.map((revision, index) => (
        index === 1 ? updated!.securityAdvisory!.revisions[index]! : revision
      ));
      await db.update(changesTable)
        .set({
          securityAdvisory: { ...updated!.securityAdvisory!, revisions: restoredRevisions },
        })
        .where(eq(changesTable.id, updated!.id));
      const [advisoryResponse, providerResponse, analysisResponse] = await Promise.all([
        fetch(`http://127.0.0.1:${address.port}/changes?changeType=security_advisory`),
        fetch(`http://127.0.0.1:${address.port}/changes?changeType=provider_changes`),
        fetch(`http://127.0.0.1:${address.port}/changes/${change!.id}/analyze`, {
          method: "POST",
        }),
      ]);
      expect(advisoryResponse.status).toBe(200);
      expect(providerResponse.status).toBe(200);
      expect(analysisResponse.status).toBe(409);
      const advisoryChanges = await advisoryResponse.json() as Array<Record<string, unknown>>;
      const providerChanges = await providerResponse.json() as Array<Record<string, unknown>>;
      expect(advisoryChanges).toHaveLength(1);
      expect(advisoryChanges[0]).toMatchObject({
        id: change!.id,
        sourceType: "security_advisory",
        analysisStatus: "not_required",
        securityAdvisory: {
          applicability: "unknown",
          revisions: [
            expect.objectContaining({ title: "Older revision, no saved URL" }),
            expect.objectContaining({
              title: "CVE-2026-20401 - Kiro Crew security issue",
              sourceUrl: "https://aws.amazon.com/security/security-bulletins/2026-204-aws/?revision=2",
            }),
          ],
        },
      });
      expect(providerChanges).toEqual([]);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }

    const unavailable = await retryVendorWatchSource(
      concurrencyWorkspaceId,
      source!.id,
      vi.fn(async () => new Response("unavailable", { status: 503 })),
    );
    expect(unavailable).toMatchObject({
      status: "ready",
      result: { status: "failed", error: expect.stringContaining("HTTP 503") },
    });
    const [health] = await db.select({
      lastError: vendorSourcesTable.lastError,
      lastChecked: vendorSourcesTable.lastChecked,
    }).from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.id, source!.id));
    expect(health?.lastError).toContain("HTTP 503");
    expect(health?.lastChecked).toBeInstanceOf(Date);
  });

  it("paginates the AWS bulletin archive and merges its history with RSS by bulletin identity", async () => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    const sources = await db.select({
      id: vendorSourcesTable.id,
      sourceType: vendorSourcesTable.sourceType,
      url: vendorSourcesTable.url,
      vendorId: vendorSourcesTable.vendorId,
    }).from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "aws-bedrock"),
        inArray(vendorSourcesTable.sourceType, [
          "aws_security_advisories",
          "aws_security_advisories_archive",
        ]),
      ));
    const rssSource = sources.find(({ sourceType }) => sourceType === "aws_security_advisories");
    const archiveSource = sources.find(({ sourceType }) => sourceType === "aws_security_advisories_archive");
    expect(rssSource).toBeDefined();
    expect(archiveSource).toBeDefined();

    const identity = "2026-150-AWS";
    const archiveItem = (bulletinIdentity: string, title: string) => ({
      item: {
        name: bulletinIdentity.replace(/-AWS$/u, ""),
        additionalFields: {
          namePerson: bulletinIdentity,
          title,
          ctaLink: `/security/security-bulletins/${bulletinIdentity.toLowerCase().replace(/-aws$/u, "-aws")}/`,
          publishedDate: "2026-02-03T12:00:00Z",
        },
      },
      tags: [],
    });
    const olderIndexRecords = Array.from({ length: 100 }, (_value, index) =>
      archiveItem(
        `2026-${String(index + 1).padStart(3, "0")}-AWS`,
        `CVE-2026-${String(20000 + index)} - Unrelated storage issue`,
      ));
    const candidateTitle = "CVE-2026-15100 - Kiro Crew security issue";
    const page = (items: unknown[]) => JSON.stringify({
      items,
      metadata: { count: items.length, totalHits: 101 },
    });
    const rssFeed = `<rss><channel><item>
      <title>${candidateTitle}</title>
      <link>https://aws.amazon.com/security/security-bulletins/2026-150-aws/</link>
      <guid>https://aws.amazon.com/security/security-bulletins/2026-150-aws/</guid>
      <pubDate>Tue, 03 Feb 2026 12:00:00 +0000</pubDate>
      <description><![CDATA[Kiro Crew security issue CVE-2026-15100.]]></description>
    </item></channel></rss>`;
    const bulletinPage = `<script type="application/json">${JSON.stringify({
      data: {
        items: [{
          fields: {
            itemHeading: candidateTitle,
            itemLongLoc: "<p><b>Bulletin ID:</b> 2026-150-AWS</p><p><br><b>Description:</b></p><p>Kiro Crew security issue CVE-2026-15100. Updated attack details.</p>",
          },
        }],
      },
    })}</script>`;
    const archivePages: string[] = [];
    const fetcher: SourceFetcher = async (input) => {
      const url = new URL(String(input));
      if (url.toString() === rssSource!.url) {
        return new Response(rssFeed, { status: 200 });
      }
      if (url.pathname === "/api/dirs/items/search") {
        const pageNumber = url.searchParams.get("page");
        archivePages.push(pageNumber ?? "");
        return new Response(pageNumber === "0"
          ? page(olderIndexRecords)
          : page([archiveItem(identity, candidateTitle)]), { status: 200 });
      }
      if (url.pathname === "/security/security-bulletins/2026-150-aws/") {
        return new Response(bulletinPage, { status: 200 });
      }
      throw new Error(`Unexpected AWS test request: ${url}`);
    };

    const rssResult = await retryVendorWatchSource(
      concurrencyWorkspaceId,
      rssSource!.id,
      fetcher,
    );
    expect(rssResult).toMatchObject({ status: "ready", result: { status: "changed" } });
    const archiveResult = await retryVendorWatchSource(
      concurrencyWorkspaceId,
      archiveSource!.id,
      fetcher,
    );
    expect(archiveResult).toMatchObject({ status: "ready", result: { status: "changed" } });
    expect(archivePages).toEqual(["0", "1"]);

    const [merged] = await db.select().from(changesTable)
      .where(and(
        eq(changesTable.vendorId, rssSource!.vendorId),
        eq(changesTable.advisoryIdentity, identity),
      ));
    expect(merged?.securityAdvisory?.revisions).toHaveLength(2);
    expect(merged?.securityAdvisory?.revisions[1]?.description)
      .toContain("Updated attack details");
    expect(await db.select({ id: changesTable.id }).from(changesTable)
      .where(and(
        eq(changesTable.vendorId, rssSource!.vendorId),
        eq(changesTable.advisoryIdentity, identity),
      ))).toHaveLength(1);

    const repeat = await retryVendorWatchSource(
      concurrencyWorkspaceId,
      archiveSource!.id,
      fetcher,
    );
    expect(repeat).toMatchObject({ status: "ready", result: { status: "unchanged" } });
    const [unchanged] = await db.select().from(changesTable)
      .where(and(
        eq(changesTable.vendorId, rssSource!.vendorId),
        eq(changesTable.advisoryIdentity, identity),
      ));
    expect(unchanged?.securityAdvisory?.revisions).toHaveLength(2);
    expect(archivePages).toEqual(["0", "1", "0", "1"]);

    const unavailable = await retryVendorWatchSource(
      concurrencyWorkspaceId,
      archiveSource!.id,
      vi.fn(async () => new Response("unavailable", { status: 503 })),
    );
    expect(unavailable).toMatchObject({
      status: "ready",
      result: { status: "failed", error: expect.stringContaining("HTTP 503") },
    });
    const [archiveHealth] = await db.select({
      lastError: vendorSourcesTable.lastError,
    }).from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.id, archiveSource!.id));
    expect(archiveHealth?.lastError).toContain("HTTP 503");
  });

  it.each([
    {
      scenario: "the same bulletin revision",
      rssDescription: "Kiro Crew security issue CVE-2026-19301.",
      archiveDescription: "Kiro Crew security issue CVE-2026-19301.",
      expectedStatuses: ["changed", "unchanged"],
      expectedDescriptions: ["Kiro Crew security issue CVE-2026-19301."],
    },
    {
      scenario: "two different bulletin revisions",
      rssDescription: "Kiro Crew security issue CVE-2026-19301. Initial details.",
      archiveDescription: "Kiro Crew security issue CVE-2026-19301. Updated attack details.",
      rssUpdatedAt: "2026-02-03T12:00:00Z",
      archivePublishedAt: "2026-02-03T12:00:00Z",
      expectedStatuses: ["changed", "changed"],
      expectedDescriptions: [
        "Kiro Crew security issue CVE-2026-19301. Initial details.",
        "Kiro Crew security issue CVE-2026-19301. Updated attack details.",
      ],
    },
    {
      scenario: "a newer bulletin revision is persisted before an older revision",
      rssDescription: "Kiro Crew security issue CVE-2026-19301. Older details.",
      archiveDescription: "Kiro Crew security issue CVE-2026-19301. Newer details.",
      rssTitle: "CVE-2026-19301 - Kiro Crew older bulletin",
      archiveTitle: "CVE-2026-19301 - Kiro Crew newer bulletin",
      rssUpdatedAt: "2026-02-04T12:00:00Z",
      archivePublishedAt: "2026-02-05T12:00:00Z",
      persistArchiveFirst: true,
      expectedCurrentTitle: "CVE-2026-19301 - Kiro Crew newer bulletin",
      expectedStatuses: ["changed", "changed"],
      expectedDescriptions: [
        "Kiro Crew security issue CVE-2026-19301. Older details.",
        "Kiro Crew security issue CVE-2026-19301. Newer details.",
      ],
    },
    {
      scenario: "same-date revisions are persisted RSS first",
      rssDescription: "Kiro Crew security issue CVE-2026-19301. RSS revision details.",
      archiveDescription: "Kiro Crew security issue CVE-2026-19301. Archive revision details.",
      rssTitle: "CVE-2026-19301 - Kiro Crew RSS bulletin revision",
      archiveTitle: "CVE-2026-19301 - Kiro Crew archive bulletin revision",
      persistRssFirst: true,
      assertCurrentMatchesSortedHistory: true,
      expectedStatuses: ["changed", "changed"],
      expectedDescriptions: [
        "Kiro Crew security issue CVE-2026-19301. RSS revision details.",
        "Kiro Crew security issue CVE-2026-19301. Archive revision details.",
      ],
    },
    {
      scenario: "same-date revisions are persisted archive first",
      rssDescription: "Kiro Crew security issue CVE-2026-19301. RSS revision details.",
      archiveDescription: "Kiro Crew security issue CVE-2026-19301. Archive revision details.",
      rssTitle: "CVE-2026-19301 - Kiro Crew RSS bulletin revision",
      archiveTitle: "CVE-2026-19301 - Kiro Crew archive bulletin revision",
      persistArchiveFirst: true,
      assertCurrentMatchesSortedHistory: true,
      expectedStatuses: ["changed", "changed"],
      expectedDescriptions: [
        "Kiro Crew security issue CVE-2026-19301. RSS revision details.",
        "Kiro Crew security issue CVE-2026-19301. Archive revision details.",
      ],
    },
  ])("keeps concurrent AWS RSS and archive scans for $scenario", async ({
    rssDescription,
    archiveDescription,
    rssTitle,
    archiveTitle,
    rssUpdatedAt = "2026-02-03T12:00:00Z",
    archivePublishedAt = "2026-02-03T12:00:00Z",
    persistArchiveFirst = false,
    persistRssFirst = false,
    assertCurrentMatchesSortedHistory = false,
    expectedCurrentTitle,
    expectedStatuses,
    expectedDescriptions,
  }) => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    const sources = await db.select({
      id: vendorSourcesTable.id,
      sourceType: vendorSourcesTable.sourceType,
      url: vendorSourcesTable.url,
      vendorId: vendorSourcesTable.vendorId,
    }).from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "aws-bedrock"),
        inArray(vendorSourcesTable.sourceType, [
          "aws_security_advisories",
          "aws_security_advisories_archive",
        ]),
      ));
    const rssSource = sources.find(({ sourceType }) => sourceType === "aws_security_advisories");
    const archiveSource = sources.find(({ sourceType }) => sourceType === "aws_security_advisories_archive");
    expect(rssSource).toBeDefined();
    expect(archiveSource).toBeDefined();

    const identity = "2026-193-AWS";
    const title = "CVE-2026-19301 - Kiro Crew security issue";
    const olderTitle = rssTitle ?? title;
    const newerTitle = archiveTitle ?? title;
    const rssFeed = `<rss><channel><item>
      <title>${olderTitle}</title>
      <link>https://aws.amazon.com/security/security-bulletins/2026-193-aws/</link>
      <guid>https://aws.amazon.com/security/security-bulletins/2026-193-aws/</guid>
      <pubDate>Tue, 03 Feb 2026 12:00:00 +0000</pubDate>
      ${persistArchiveFirst ? `<updated>${rssUpdatedAt}</updated>` : ""}
      <description><![CDATA[${rssDescription}]]></description>
    </item></channel></rss>`;
    const archivePage = JSON.stringify({
      items: [{
        item: {
          name: "2026-193",
          additionalFields: {
            namePerson: identity,
            title: newerTitle,
            ctaLink: "/security/security-bulletins/2026-193-aws/",
            publishedDate: archivePublishedAt,
          },
        },
        tags: [],
      }],
      metadata: { count: 1, totalHits: 1 },
    });
    const bulletinPage = `<script type="application/json">${JSON.stringify({
      data: {
        items: [{
          fields: {
            itemHeading: newerTitle,
            itemLongLoc: `<p><b>Bulletin ID:</b> ${identity}</p><p><br><b>Description:</b></p><p>${archiveDescription}</p>`,
          },
        }],
      },
    })}</script>`;
    let readyCount = 0;
    let releaseFetches!: () => void;
    const fetchesReady = new Promise<void>((resolve) => {
      releaseFetches = resolve;
    });
    let releaseOlderRss!: () => void;
    let markOlderRssStarted!: () => void;
    const olderRssGate = new Promise<void>((resolve) => {
      releaseOlderRss = resolve;
    });
    const olderRssStarted = new Promise<void>((resolve) => {
      markOlderRssStarted = resolve;
    });
    const rendezvous = async () => {
      readyCount += 1;
      if (readyCount === 2) releaseFetches();
      await fetchesReady;
    };
    const fetcher: SourceFetcher = async (input) => {
      const url = new URL(String(input));
      if (url.toString() === rssSource!.url) {
        if (persistArchiveFirst) {
          markOlderRssStarted();
          await olderRssGate;
        } else if (!persistRssFirst) {
          await rendezvous();
        }
        return new Response(rssFeed, { status: 200 });
      }
      if (url.pathname === "/api/dirs/items/search") {
        return new Response(archivePage, { status: 200 });
      }
      if (url.pathname === "/security/security-bulletins/2026-193-aws/") {
        if (!persistArchiveFirst && !persistRssFirst) await rendezvous();
        return new Response(bulletinPage, { status: 200 });
      }
      throw new Error(`Unexpected AWS test request: ${url}`);
    };

    let rssResult;
    let archiveResult;
    if (persistArchiveFirst) {
      const olderRssScan = retryVendorWatchSource(
        concurrencyWorkspaceId,
        rssSource!.id,
        fetcher,
      );
      await olderRssStarted;
      archiveResult = await retryVendorWatchSource(
        concurrencyWorkspaceId,
        archiveSource!.id,
        fetcher,
      );
      releaseOlderRss();
      rssResult = await olderRssScan;
    } else if (persistRssFirst) {
      rssResult = await retryVendorWatchSource(
        concurrencyWorkspaceId,
        rssSource!.id,
        fetcher,
      );
      archiveResult = await retryVendorWatchSource(
        concurrencyWorkspaceId,
        archiveSource!.id,
        fetcher,
      );
    } else {
      [rssResult, archiveResult] = await Promise.all([
        retryVendorWatchSource(concurrencyWorkspaceId, rssSource!.id, fetcher),
        retryVendorWatchSource(concurrencyWorkspaceId, archiveSource!.id, fetcher),
      ]);
    }
    expect([rssResult, archiveResult]).toEqual([
      expect.objectContaining({ status: "ready" }),
      expect.objectContaining({ status: "ready" }),
    ]);
    expect([
      rssResult.result?.status,
      archiveResult.result?.status,
    ].sort()).toEqual(expectedStatuses);

    const matchingChanges = await db.select().from(changesTable)
      .where(and(
        eq(changesTable.vendorId, rssSource!.vendorId),
        eq(changesTable.advisoryIdentity, identity),
      ));
    expect(matchingChanges).toHaveLength(1);
    const revisions = matchingChanges[0]?.securityAdvisory?.revisions ?? [];
    expect(revisions.map(({ description: revisionDescription }) => revisionDescription).sort())
      .toEqual([...expectedDescriptions].sort());
    if (persistArchiveFirst) {
      expect(revisions.map(({ description: revisionDescription }) => revisionDescription))
        .toEqual(expectedDescriptions);
    }
    expect(new Set(revisions.map(({ fingerprint }) => fingerprint)).size)
      .toBe(revisions.length);
    if (assertCurrentMatchesSortedHistory) {
      const finalRevision = revisions.at(-1)!;
      expect(matchingChanges[0]).toMatchObject({
        title: finalRevision.title,
        summary: finalRevision.description,
      });
    }
    if (persistArchiveFirst && expectedCurrentTitle) {
      expect(matchingChanges[0]).toMatchObject({
        title: expectedCurrentTitle,
        summary: archiveDescription,
        afterText: archiveDescription,
        securityAdvisory: {
          description: archiveDescription,
          publishedAt: new Date(archivePublishedAt).toISOString(),
        },
      });
    }
  });

  it("keeps three same-date Google Cloud bulletin revisions ordered across arrival orders", async () => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    const [source] = await db.select({
      id: vendorSourcesTable.id,
      sourceType: vendorSourcesTable.sourceType,
      url: vendorSourcesTable.url,
      vendorId: vendorSourcesTable.vendorId,
    }).from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "google-cloud"),
        eq(vendorSourcesTable.sourceType, "google_cloud_security_advisories"),
      ))
      .limit(1);
    expect(source).toBeDefined();

    const revisions = {
      A: {
        description: "Severity: low. Vertex AI security issue CVE-2026-21401. Revision A details.",
      },
      B: {
        description: "Severity: critical. Gemini Enterprise Agent Platform issue CVE-2026-21402. Revision B details.",
      },
      C: {
        description: "Severity: medium. Vertex AI Experiments issue CVE-2026-21403. Revision C details.",
      },
    };
    const arrivalOrders = [
      ["A", "B", "C"],
      ["C", "A", "B"],
      ["B", "C", "A"],
    ] as const;
    const publishedAt = "2026-02-03T12:00:00Z";
    const snapshots: Array<{ revisions: unknown[]; advisory: unknown }> = [];

    for (const [orderIndex, order] of arrivalOrders.entries()) {
      const identity = "GCP-2026-214";
      if (orderIndex > 0) {
        await db.delete(changesTable).where(and(
          eq(changesTable.sourceId, source!.id),
          eq(changesTable.advisoryIdentity, identity),
        ));
      }
      const entries = order.map((key) => {
        const revision = revisions[key];
        return `<entry>
          <id>tag:google.com,2016:vertex-ai-security-bulletins#${identity.toLowerCase()}</id>
          <title>${identity} revision ${key}</title>
          <link rel="alternate" href="https://docs.cloud.google.com/vertex-ai/docs/security-bulletins#${identity.toLowerCase()}" />
          <published>${publishedAt}</published>
          <updated>${publishedAt}</updated>
          <content type="html"><![CDATA[${revision.description}]]></content>
        </entry>`;
      }).join("");
      const feed = `<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
      const result = await retryVendorWatchSource(
        concurrencyWorkspaceId,
        source!.id,
        vi.fn(async () => new Response(feed, { status: 200 })),
      );
      expect(result, `arrival order ${order.join(" → ")}`)
        .toMatchObject({ status: "ready", result: { status: "changed" } });

      const [change] = await db.select().from(changesTable)
        .where(and(
          eq(changesTable.vendorId, source!.vendorId),
          eq(changesTable.advisoryIdentity, identity),
        ));
      const savedRevisions = change?.securityAdvisory?.revisions ?? [];
      expect(savedRevisions).toHaveLength(3);
      expect(new Set(savedRevisions.map(({ fingerprint }) => fingerprint)).size).toBe(3);
      const latestRevision = savedRevisions.at(-1)!;
      expect(change).toMatchObject({
        title: latestRevision.title,
        summary: latestRevision.description,
      });
      expect(change?.securityAdvisory).toMatchObject({
        publishedAt: latestRevision.publishedAt,
        updatedAt: latestRevision.updatedAt,
        severity: latestRevision.severity,
        cves: latestRevision.cves,
        products: latestRevision.products,
        description: latestRevision.description,
        ...(latestRevision.products.some(({ name }) => name === "Vertex AI")
          ? {
            applicability: "mapped",
            applicabilityEvidence: "Provider product mapping: Vertex AI",
          }
          : {
            applicability: "unknown",
            applicabilityEvidence: null,
          }),
      });
      snapshots.push({
        revisions: savedRevisions.map(({
          description,
          severity,
          cves,
          products,
        }) => ({ description, severity, cves, products })),
        advisory: {
          summary: change?.summary,
          publishedAt: change?.securityAdvisory?.publishedAt,
          updatedAt: change?.securityAdvisory?.updatedAt,
          severity: change?.securityAdvisory?.severity,
          cves: change?.securityAdvisory?.cves,
          products: change?.securityAdvisory?.products,
          applicability: change?.securityAdvisory?.applicability,
          applicabilityEvidence: change?.securityAdvisory?.applicabilityEvidence,
          description: change?.securityAdvisory?.description,
        },
      });
    }

    expect(snapshots).toHaveLength(arrivalOrders.length);
    expect(snapshots[1]).toEqual(snapshots[0]);
    expect(snapshots[2]).toEqual(snapshots[0]);
  });

  it("stores repeated Google Cloud entries once and reports an unchanged rescan", async () => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    const [source] = await db.select({
      id: vendorSourcesTable.id,
      url: vendorSourcesTable.url,
      vendorId: vendorSourcesTable.vendorId,
    }).from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "google-cloud"),
        eq(vendorSourcesTable.sourceType, "google_cloud_security_advisories"),
      ))
      .limit(1);
    expect(source).toBeDefined();

    const identity = "GCP-2026-215";
    const entry = (title: string, description: string, updatedAt: string) => `<entry>
      <id>tag:google.com,2016:vertex-ai-security-bulletins#${identity.toLowerCase()}</id>
      <title>${title}</title>
      <link rel="alternate" href="https://docs.cloud.google.com/vertex-ai/docs/security-bulletins#${identity.toLowerCase()}" />
      <published>2026-02-04T12:00:00Z</published>
      <updated>${updatedAt}</updated>
      <content type="html"><![CDATA[${description}]]></content>
    </entry>`;
    const originalEntry = entry(
      `${identity} initial revision`,
      "Severity: low. Vertex AI security issue CVE-2026-21501. Initial details.",
      "2026-02-04T12:00:00Z",
    );
    const revisedEntry = entry(
      `${identity} revised bulletin`,
      "Severity: high. Vertex AI security issue CVE-2026-21501. Revised details.",
      "2026-02-05T12:00:00Z",
    );
    const feed = `<feed xmlns="http://www.w3.org/2005/Atom">${originalEntry}${originalEntry}${revisedEntry}</feed>`;
    const fetcher = vi.fn(async () => new Response(feed, { status: 200 }));

    const first = await retryVendorWatchSource(concurrencyWorkspaceId, source!.id, fetcher);
    expect(first).toMatchObject({ status: "ready", result: { status: "changed" } });
    const [change] = await db.select().from(changesTable)
      .where(and(
        eq(changesTable.vendorId, source!.vendorId),
        eq(changesTable.advisoryIdentity, identity),
      ));
    const savedRevisions = change?.securityAdvisory?.revisions ?? [];
    expect(savedRevisions).toHaveLength(2);
    expect(new Set(savedRevisions.map(({ fingerprint }) => fingerprint)).size).toBe(2);
    expect(savedRevisions.map(({ description }) => description)).toEqual([
      "Severity: low. Vertex AI security issue CVE-2026-21501. Initial details.",
      "Severity: high. Vertex AI security issue CVE-2026-21501. Revised details.",
    ]);

    const second = await retryVendorWatchSource(concurrencyWorkspaceId, source!.id, fetcher);
    expect(second).toMatchObject({ status: "ready", result: { status: "unchanged" } });
    const [unchanged] = await db.select().from(changesTable)
      .where(and(
        eq(changesTable.vendorId, source!.vendorId),
        eq(changesTable.advisoryIdentity, identity),
      ));
    expect(unchanged?.securityAdvisory?.revisions).toHaveLength(2);
  });

  it("keeps three same-date AWS bulletin revisions ordered across repeated merges", async () => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    const sources = await db.select({
      id: vendorSourcesTable.id,
      sourceType: vendorSourcesTable.sourceType,
      url: vendorSourcesTable.url,
      vendorId: vendorSourcesTable.vendorId,
    }).from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "aws-bedrock"),
        inArray(vendorSourcesTable.sourceType, [
          "aws_security_advisories",
          "aws_security_advisories_archive",
        ]),
      ));
    const rssSource = sources.find(({ sourceType }) => sourceType === "aws_security_advisories");
    const archiveSource = sources.find(({ sourceType }) => sourceType === "aws_security_advisories_archive");
    expect(rssSource).toBeDefined();
    expect(archiveSource).toBeDefined();

    const revisions = {
      A: {
        title: "Kiro Crew AWS security bulletin revision A",
        description: "Kiro Crew security issue. Severity: low. CVE-2026-19301. Revision A details.",
      },
      B: {
        title: "Kiro Crew AWS security bulletin revision B",
        description: "Amazon Bedrock security issue. Severity: critical. CVE-2026-19302. Revision B details.",
      },
      C: {
        title: "Kiro Crew AWS security bulletin revision C",
        description: "Amazon SageMaker AI security issue. Severity: medium. CVE-2026-19303. Revision C details.",
      },
    };
    const arrivalOrders = [
      ["A", "B", "C"],
      ["C", "A", "B"],
      ["B", "C", "A"],
    ] as const;
    const publishedAt = "2026-02-03T12:00:00Z";
    const finalSnapshots: Array<{
      revisions: unknown[];
      advisory: unknown;
    }> = [];

    for (const [orderIndex, order] of arrivalOrders.entries()) {
      const identity = `2026-${String(194 + orderIndex).padStart(3, "0")}-AWS`;
      let currentRevision: (typeof revisions)[keyof typeof revisions];
      const fetcher: SourceFetcher = async (input) => {
        const url = new URL(String(input));
        if (url.toString() === rssSource!.url) {
          return new Response(`<rss><channel><item>
            <title>${currentRevision.title}</title>
            <link>https://aws.amazon.com/security/security-bulletins/${identity.toLowerCase()}/</link>
            <guid>https://aws.amazon.com/security/security-bulletins/${identity.toLowerCase()}/</guid>
            <pubDate>Tue, 03 Feb 2026 12:00:00 +0000</pubDate>
            <description><![CDATA[${currentRevision.description}]]></description>
          </item></channel></rss>`, { status: 200 });
        }
        if (url.pathname === "/api/dirs/items/search") {
          return new Response(JSON.stringify({
            items: [{
              item: {
                name: identity.replace(/-AWS$/u, ""),
                additionalFields: {
                  namePerson: identity,
                  title: currentRevision.title,
                  ctaLink: `/security/security-bulletins/${identity.toLowerCase()}/`,
                  publishedDate: publishedAt,
                },
              },
              tags: [],
            }],
            metadata: { count: 1, totalHits: 1 },
          }), { status: 200 });
        }
        if (url.pathname === `/security/security-bulletins/${identity.toLowerCase()}/`) {
          return new Response(`<script type="application/json">${JSON.stringify({
            data: {
              items: [{
                fields: {
                  itemHeading: currentRevision.title,
                  itemLongLoc: `<p><b>Description:</b></p><p>${currentRevision.description}</p>`,
                },
              }],
            },
          })}</script>`, { status: 200 });
        }
        throw new Error(`Unexpected AWS test request: ${url}`);
      };

      for (const [revisionIndex, revisionKey] of order.entries()) {
        currentRevision = revisions[revisionKey];
        const sourceId = revisionIndex % 2 === 0 ? rssSource!.id : archiveSource!.id;
        const result = await retryVendorWatchSource(
          concurrencyWorkspaceId,
          sourceId,
          fetcher,
        );
        expect(result, `arrival order ${order.join(" → ")} at revision ${revisionKey}`)
          .toMatchObject({ status: "ready", result: { status: "changed" } });

        const [change] = await db.select().from(changesTable)
          .where(and(
            eq(changesTable.vendorId, rssSource!.vendorId),
            eq(changesTable.advisoryIdentity, identity),
          ));
        const savedRevisions = change?.securityAdvisory?.revisions ?? [];
        expect(savedRevisions).toHaveLength(revisionIndex + 1);
        const latestRevision = savedRevisions.at(-1)!;
        expect(change).toMatchObject({
          title: latestRevision.title,
          summary: latestRevision.description,
        });

        if (revisionIndex === order.length - 1) {
          expect(new Set(savedRevisions.map(({ fingerprint }) => fingerprint)).size).toBe(3);
          expect(savedRevisions.map(({ description }) => description).sort())
            .toEqual(order.map((key) => revisions[key].description).sort());
          expect(new Set(savedRevisions.map(({ publishedAt: revisionDate }) => revisionDate)))
            .toEqual(new Set([new Date(publishedAt).toISOString()]));
          expect(change?.securityAdvisory).toMatchObject({
            publishedAt: latestRevision.publishedAt,
            updatedAt: latestRevision.updatedAt,
            severity: latestRevision.severity,
            cves: latestRevision.cves,
            products: latestRevision.products,
            description: latestRevision.description,
            ...(latestRevision.products.some(({ name }) => /bedrock/iu.test(name))
              ? {
                applicability: "mapped",
                applicabilityEvidence: "Provider product mapping: Bedrock",
              }
              : {
                applicability: "unknown",
                applicabilityEvidence: null,
              }),
          });
          finalSnapshots.push({
            revisions: savedRevisions.map(({
              title,
              description,
              severity,
              cves,
              products,
            }) => ({ title, description, severity, cves, products })),
            advisory: {
              title: change?.title,
              summary: change?.summary,
              publishedAt: change?.securityAdvisory?.publishedAt,
              updatedAt: change?.securityAdvisory?.updatedAt,
              severity: change?.securityAdvisory?.severity,
              cves: change?.securityAdvisory?.cves,
              products: change?.securityAdvisory?.products,
              applicability: change?.securityAdvisory?.applicability,
              applicabilityEvidence: change?.securityAdvisory?.applicabilityEvidence,
              description: change?.securityAdvisory?.description,
            },
          });
        }
      }
    }
    expect(finalSnapshots).toHaveLength(arrivalOrders.length);
    expect(finalSnapshots[1]).toEqual(finalSnapshots[0]);
    expect(finalSnapshots[2]).toEqual(finalSnapshots[0]);
  });

  it("persists provider coverage for the first workspace scan", async () => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    const providers = await db.select({
      id: vendorsTable.id,
      name: vendorsTable.name,
    }).from(vendorsTable)
      .where(eq(vendorsTable.workspaceId, concurrencyWorkspaceId))
      .orderBy(vendorsTable.name);
    const preferredProvider = providers.at(-1);
    expect(preferredProvider).toBeDefined();

    const starterEntitlements = {
      plan: "starter" as const,
      billingWorkspaceId: concurrencyWorkspaceId,
      maxMonitoredProviders: 2,
      visibleHistoryDays: 30,
      maxWorkspaces: 1,
      urgentAlerts: false,
      slackAlerts: false,
    };
    vi.mocked(entitlements.getWorkspaceEntitlements).mockResolvedValue(starterEntitlements);
    await db.insert(vendorWatchScanProviderSelectionsTable).values({
      workspaceId: concurrencyWorkspaceId,
      providerIds: [preferredProvider!.id],
    }).onConflictDoUpdate({
      target: vendorWatchScanProviderSelectionsTable.workspaceId,
      set: { providerIds: [preferredProvider!.id], updatedAt: new Date() },
    });
    const expectedCoverage = await getWorkspaceProviderScanCoverage(
      concurrencyWorkspaceId,
      starterEntitlements.maxMonitoredProviders,
    );
    const expectedSourceRows = await db.select({ id: vendorSourcesTable.id })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.monitored, true),
        eq(vendorSourcesTable.enabled, true),
        inArray(vendorsTable.id, expectedCoverage.scannedProviders.map(({ id }) => id)),
      ));

    const fetcher = vi.fn(async () => {
      throw new Error("Provider unavailable during initial setup");
    });

    expect(startInitialWorkspaceScan(concurrencyWorkspaceId, fetcher)).toBeUndefined();

    let initialRun: typeof vendorWatchScanRunsTable.$inferSelect | undefined;
    await vi.waitFor(async () => {
      [initialRun] = await db.select()
        .from(vendorWatchScanRunsTable)
        .where(eq(vendorWatchScanRunsTable.workspaceId, concurrencyWorkspaceId));
      expect(initialRun?.status).toBe("completed");
    }, { timeout: 10_000, interval: 25 });

    expect(initialRun).toMatchObject({
      status: "completed",
      actorUserId: null,
      scannedProviders: expectedCoverage.scannedProviders,
      excludedProviders: expectedCoverage.excludedProviders,
      failed: expectedSourceRows.length,
    });
    expect(initialRun?.excludedProviders).toHaveLength(providers.length - 2);
    expect(fetcher).toHaveBeenCalledTimes(expectedSourceRows.length);

    await db.update(vendorWatchScanProviderSelectionsTable)
      .set({ providerIds: [providers[0]!.id], updatedAt: new Date() })
      .where(eq(vendorWatchScanProviderSelectionsTable.workspaceId, concurrencyWorkspaceId));
    vi.mocked(entitlements.getWorkspaceEntitlements).mockResolvedValue({
      ...starterEntitlements,
      plan: "pro",
      maxMonitoredProviders: 5,
      visibleHistoryDays: 90,
      urgentAlerts: true,
      slackAlerts: true,
    });

    const [savedRun] = await db.select()
      .from(vendorWatchScanRunsTable)
      .where(eq(vendorWatchScanRunsTable.id, initialRun!.id));
    expect(savedRun).toMatchObject({
      scannedProviders: expectedCoverage.scannedProviders,
      excludedProviders: expectedCoverage.excludedProviders,
    });
  });

  it("retires the obsolete AWS updates source without deleting its evidence history", async () => {
    const [awsVendor] = await db.insert(vendorsTable).values({
      workspaceId: concurrencyWorkspaceId,
      name: "AWS Bedrock",
      slug: "aws-bedrock",
      category: "Cloud AI platform",
      description: "AWS Bedrock test catalog provider.",
      accent: "#d47a2c",
    }).returning({ id: vendorsTable.id });
    const [legacySource] = await db.insert(vendorSourcesTable).values({
      vendorId: awsVendor!.id,
      name: "AWS machine learning updates",
      url: "https://aws.amazon.com/about-aws/whats-new/machine-learning/",
      sourceType: "release",
      enabled: true,
    }).returning({ id: vendorSourcesTable.id });
    const historicalContent = "A prior AWS machine learning update.";
    await db.insert(sourceSnapshotsTable).values({
      sourceId: legacySource!.id,
      fingerprint: fingerprintContent(historicalContent),
      content: historicalContent,
      fetchedAt: new Date(),
      effectiveDate: null,
      normalizationVersion: 5,
    });

    await ensureWorkspaceCatalog(concurrencyWorkspaceId);

    const [retiredSource] = await db.select({
      enabled: vendorSourcesTable.enabled,
      name: vendorSourcesTable.name,
      url: vendorSourcesTable.url,
    }).from(vendorSourcesTable).where(eq(vendorSourcesTable.id, legacySource!.id));
    const history = await db.select({ id: sourceSnapshotsTable.id })
      .from(sourceSnapshotsTable)
      .where(eq(sourceSnapshotsTable.sourceId, legacySource!.id));
    expect(retiredSource).toEqual({
      enabled: false,
      name: "AWS machine learning updates (retired)",
      url: "https://aws.amazon.com/about-aws/whats-new/machine-learning/",
    });
    expect(history).toHaveLength(1);
  });

  it("pins provider requests to English and keeps localized navigation out of fingerprints", async () => {
    const englishPage = `
      <nav>Documentation</nav>
      <main>
        <h1>API pricing</h1>
        <p>Pricing is $10 per million tokens for the standard model tier.</p>
      </main>
      <footer>Contact support</footer>
    `;
    const localizedChromePage = `
      <nav>Documentation française</nav>
      <main>
        <h1>API pricing</h1>
        <p>Pricing is $10 per million tokens for the standard model tier.</p>
      </main>
      <footer>Contacter le support</footer>
    `;
    const fetcher = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("accept-language")).toBe(
        "en-US,en;q=0.9",
      );
      return new Response(englishPage, { status: 200 });
    });

    const scan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);

    expect(scan.sourcesChecked).toBe(catalogSourceCount);
    expect(fingerprintContent(normalizeSourceContent(englishPage))).toBe(
      fingerprintContent(normalizeSourceContent(localizedChromePage)),
    );
    expect(fetcher).toHaveBeenCalledTimes(catalogSourceCount);
  });

  it("scans the selected providers instead of the alphabetically first providers", async () => {
    await ensureWorkspaceCatalog(concurrencyWorkspaceId);
    await db.update(vendorsTable)
      .set({ monitored: true })
      .where(eq(vendorsTable.workspaceId, concurrencyWorkspaceId));
    const providers = await db.select({ id: vendorsTable.id, name: vendorsTable.name })
      .from(vendorsTable)
      .where(eq(vendorsTable.workspaceId, concurrencyWorkspaceId))
      .orderBy(vendorsTable.name);
    const selectedProvider = providers.at(-1);
    expect(selectedProvider).toBeDefined();
    const selectedSources = await db.select({ url: vendorSourcesTable.url })
      .from(vendorSourcesTable)
      .where(and(
        eq(vendorSourcesTable.vendorId, selectedProvider!.id),
        eq(vendorSourcesTable.enabled, true),
      ));
    expect(selectedSources.length).toBeGreaterThan(0);
    await db.insert(vendorWatchScanProviderSelectionsTable).values({
      workspaceId: concurrencyWorkspaceId,
      providerIds: [selectedProvider!.id],
    });
    vi.spyOn(entitlements, "getWorkspaceEntitlements").mockResolvedValue({
      plan: "starter",
      billingWorkspaceId: concurrencyWorkspaceId,
      maxMonitoredProviders: 1,
      visibleHistoryDays: 30,
      maxWorkspaces: 1,
      urgentAlerts: false,
      slackAlerts: false,
    });
    const fetcher = vi.fn(async () => new Response("<main>Stable provider page</main>", { status: 200 }));

    const scan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);

    expect(scan.sourcesChecked).toBe(selectedSources.length);
    expect(fetcher.mock.calls.map(([url]) => sourceRequestBaseUrl(url)).sort())
      .toEqual(selectedSources.map(({ url }) => url).sort());
  });

  it("persists focused provider evidence from a completed scan", async () => {
    const baseline = `
      <main>
        <h1>API pricing</h1>
        <p>Pricing is $10 per million tokens for the standard model tier.</p>
        <p>Quota is 500 requests per minute for production accounts.</p>
        <p>Regional support remains available in the same two regions.</p>
      </main>
    `;
    const updated = `
      <main>
        <h1>API pricing</h1>
        <p>Pricing is $20 per million tokens for the standard model tier.</p>
        <p>Quota is 750 requests per minute for production accounts.</p>
        <p>Regional support remains available in the same two regions.</p>
      </main>
    `;
    let content = baseline;
    const fetcher = vi.fn(async () => new Response(content, { status: 200 }));

    const initialScan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(initialScan.changesDetected).toBe(0);

    content = updated;
    const changedScan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(changedScan.changesDetected).toBe(
      catalogSourceCount - catalogStatusSourceCount - catalogSecurityAdvisorySourceCount,
    );
    const expectedEvidence = changedEvidence(
      normalizeSourceContent(baseline),
      normalizeSourceContent(updated),
    );

    const [persisted] = await db
      .select({
        beforeText: changesTable.beforeText,
        afterText: changesTable.afterText,
      })
      .from(changesTable)
      .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(changesTable.sourceType, "pricing"),
      ))
      .limit(1);

    expect(persisted).toEqual(expectedEvidence);
    expect(persisted!.beforeText).not.toContain("Regional support");
    expect(persisted!.afterText).not.toContain("Regional support");
  });

  it("skips disabled sources in manual and scheduled scans", async () => {
    const page = "<main><h1>Provider documentation</h1><p>Official service, pricing, and support details.</p></main>";
    const seedFetcher = vi.fn(async () => new Response(page, { status: 200 }));
    await runVendorWatchScan(concurrencyWorkspaceId, seedFetcher);

    const sources = await db
      .select({
        id: vendorSourcesTable.id,
        url: vendorSourcesTable.url,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(eq(vendorsTable.workspaceId, concurrencyWorkspaceId));
    expect(sources).toHaveLength(catalogSourceCount);
    const disabledSource = sources[0]!;
    const enabledSources = sources.filter((source) => source.id !== disabledSource.id);
    const disabledLastChecked = new Date(Date.now() - 60_000);
    const disabledLastError = "A previous provider request failed";

    await db
      .update(vendorSourcesTable)
      .set({
        enabled: false,
        lastChecked: disabledLastChecked,
        lastError: disabledLastError,
      })
      .where(eq(vendorSourcesTable.id, disabledSource.id));

    const manualFetcher = vi.fn(async () => new Response(page, { status: 200 }));
    const manualScan = await runVendorWatchScan(concurrencyWorkspaceId, manualFetcher);

    expect(manualFetcher).toHaveBeenCalledTimes(enabledSources.length);
    expect(manualFetcher.mock.calls.map(([url]) => sourceRequestBaseUrl(url)).sort()).toEqual(
      enabledSources.map(({ url }) => url).sort(),
    );
    expect(manualScan).toMatchObject({
      sourcesChecked: enabledSources.length,
      failed: 0,
    });
    expect(manualScan.results.some((result) => result.url === disabledSource.url)).toBe(false);

    const [afterManualScan] = await db
      .select({
        enabled: vendorSourcesTable.enabled,
        lastChecked: vendorSourcesTable.lastChecked,
        lastError: vendorSourcesTable.lastError,
      })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.id, disabledSource.id));
    expect(afterManualScan).toEqual({
      enabled: false,
      lastChecked: disabledLastChecked,
      lastError: disabledLastError,
    });

    const scheduledFetcher = vi.fn(async () => new Response(page, { status: 200 }));
    const scanCompleted = vi.spyOn(logger, "info");
    getActiveWorkspaceIdsMock.mockResolvedValue([concurrencyWorkspaceId]);
    vi.stubGlobal("fetch", withStatusFeedFixtures(scheduledFetcher));
    const timer = startVendorWatchScheduler();

    try {
      await vi.waitFor(() => {
        expect(scanCompleted).toHaveBeenCalledWith(
          expect.objectContaining({
            workspaceId: concurrencyWorkspaceId,
            sourcesChecked: enabledSources.length,
            failed: 0,
          }),
          "Vendor source scan completed",
        );
      });
    } finally {
      clearInterval(timer);
      vi.unstubAllGlobals();
      scanCompleted.mockRestore();
    }

    expect(scheduledFetcher).toHaveBeenCalledTimes(enabledSources.length);
    expect(scheduledFetcher.mock.calls.map(([url]) => sourceRequestBaseUrl(url)).sort()).toEqual(
      enabledSources.map(({ url }) => url).sort(),
    );
    const [afterScheduledScan] = await db
      .select({
        enabled: vendorSourcesTable.enabled,
        lastChecked: vendorSourcesTable.lastChecked,
        lastError: vendorSourcesTable.lastError,
      })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.id, disabledSource.id));
    expect(afterScheduledScan).toEqual({
      enabled: false,
      lastChecked: disabledLastChecked,
      lastError: disabledLastError,
    });
  });

  it("does not contact a paused vendor when retrying one of its sources", async () => {
    const page =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(page, { status: 200 })),
    );

    const [source] = await db
      .select({ id: vendorSourcesTable.id, vendorId: vendorSourcesTable.vendorId })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorSourcesTable.sourceType, "pricing"),
      ))
      .limit(1);
    expect(source).toBeDefined();
    await db
      .update(vendorsTable)
      .set({ monitored: false })
      .where(eq(vendorsTable.id, source!.vendorId));

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `retry-paused-vendor-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    const request = fetch;
    const fetcher = vi.fn(async () => new Response(page, { status: 200 }));
    vi.stubGlobal("fetch", withStatusFeedFixtures(fetcher));

    try {
      const response = await request(
        `http://127.0.0.1:${address.port}/admin/sources/${source!.id}/retry`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true }),
        },
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: "Vendor monitoring is paused",
      });
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("continues retrying an enabled source when its vendor is monitored", async () => {
    const page =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(page, { status: 200 })),
    );

    const [source] = await db
      .select({ id: vendorSourcesTable.id })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorSourcesTable.sourceType, "pricing"),
      ))
      .limit(1);
    expect(source).toBeDefined();

    const fetcher = vi.fn(async () => new Response(page, { status: 200 }));
    const retry = await retryVendorWatchSource(
      concurrencyWorkspaceId,
      source!.id,
      fetcher,
    );

    expect(retry.status).toBe("ready");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not persist a manual retry response after its vendor is paused", async () => {
    const originalPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    const delayedPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $20 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(originalPage, { status: 200 })),
    );

    const [targetSource] = await db
      .select({
        id: vendorSourcesTable.id,
        url: vendorSourcesTable.url,
        vendorId: vendorsTable.id,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorSourcesTable.sourceType, "pricing"),
      ))
      .limit(1);
    expect(targetSource).toBeDefined();

    const unchangedLastChecked = new Date(Date.now() - 120_000);
    const unchangedLastError = "Prior source health must remain untouched";
    await db
      .update(vendorSourcesTable)
      .set({
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      })
      .where(eq(vendorSourcesTable.id, targetSource!.id));
    const snapshotsBefore = await db
      .select({
        fingerprint: sourceSnapshotsTable.fingerprint,
        content: sourceSnapshotsTable.content,
        fetchedAt: sourceSnapshotsTable.fetchedAt,
      })
      .from(sourceSnapshotsTable)
      .where(eq(sourceSnapshotsTable.sourceId, targetSource!.id));
    const [vendorBefore] = await db
      .select({
        monitored: vendorsTable.monitored,
        lastChecked: vendorsTable.lastChecked,
      })
      .from(vendorsTable)
      .where(eq(vendorsTable.id, targetSource!.vendorId));

    let releaseDelayedFetch: ((response: Response) => void) | undefined;
    let markProviderRequestStarted!: () => void;
    const providerRequestStarted = new Promise<void>((resolve) => {
      markProviderRequestStarted = resolve;
    });
    const delayedFetcher = vi.fn(async () => {
      markProviderRequestStarted();
      return await new Promise<Response>((resolve) => {
        releaseDelayedFetch = resolve;
      });
    });

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `pause-vendor-retry-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    const request = fetch;
    let retryPromise: Promise<Response> | undefined;

    try {
      vi.stubGlobal("fetch", withStatusFeedFixtures(delayedFetcher));
      retryPromise = request(
        `http://127.0.0.1:${address.port}/admin/sources/${targetSource!.id}/retry`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true }),
        },
      );
      await providerRequestStarted;

      const pauseResponse = await request(
        `http://127.0.0.1:${address.port}/admin/vendors/${targetSource!.vendorId}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true, monitored: false }),
        },
      );
      const pausePayload = await pauseResponse.text();
      expect(pauseResponse.status, pausePayload).toBe(200);
      expect(JSON.parse(pausePayload)).toMatchObject({
        id: targetSource!.vendorId,
        monitored: false,
      });

      releaseDelayedFetch!(new Response(delayedPage, { status: 200 }));
      const retryResponse = await retryPromise;
      const retryPayload = await retryResponse.text();
      expect(retryResponse.status, retryPayload).toBe(200);
      expect(JSON.parse(retryPayload)).toMatchObject({ id: targetSource!.id });
      expect(delayedFetcher).toHaveBeenCalledTimes(1);

      const [sourceAfter] = await db
        .select({
          enabled: vendorSourcesTable.enabled,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
        })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, targetSource!.id));
      expect(sourceAfter).toEqual({
        enabled: true,
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      });
      const snapshotsAfter = await db
        .select({
          fingerprint: sourceSnapshotsTable.fingerprint,
          content: sourceSnapshotsTable.content,
          fetchedAt: sourceSnapshotsTable.fetchedAt,
        })
        .from(sourceSnapshotsTable)
        .where(eq(sourceSnapshotsTable.sourceId, targetSource!.id));
      expect(snapshotsAfter).toEqual(snapshotsBefore);
      expect(snapshotsAfter[0]!.content).toContain("Pricing is $10 per million tokens.");
      expect(snapshotsAfter[0]!.content).not.toContain("Pricing is $20 per million tokens.");

      const [vendorAfter] = await db
        .select({
          monitored: vendorsTable.monitored,
          lastChecked: vendorsTable.lastChecked,
        })
        .from(vendorsTable)
        .where(eq(vendorsTable.id, targetSource!.vendorId));
      expect(vendorAfter).toEqual({
        monitored: false,
        lastChecked: vendorBefore!.lastChecked,
      });
    } finally {
      releaseDelayedFetch?.(new Response(delayedPage, { status: 200 }));
      if (retryPromise) await retryPromise.catch(() => undefined);
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  const assertFailedManualRetryDoesNotPersistAfterPause = async (
    failureMode: "HTTP failure" | "network rejection",
  ) => {
    const originalPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(originalPage, { status: 200 })),
    );

    const [targetSource] = await db
      .select({
        id: vendorSourcesTable.id,
        vendorId: vendorsTable.id,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorSourcesTable.sourceType, "pricing"),
      ))
      .limit(1);
    expect(targetSource).toBeDefined();

    const unchangedLastChecked = new Date(Date.now() - 120_000);
    const unchangedLastError = "Prior source health must remain untouched";
    await db
      .update(vendorSourcesTable)
      .set({
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      })
      .where(eq(vendorSourcesTable.id, targetSource!.id));
    const snapshotsBefore = await db
      .select({
        fingerprint: sourceSnapshotsTable.fingerprint,
        content: sourceSnapshotsTable.content,
        fetchedAt: sourceSnapshotsTable.fetchedAt,
      })
      .from(sourceSnapshotsTable)
      .where(eq(sourceSnapshotsTable.sourceId, targetSource!.id));
    const [vendorBefore] = await db
      .select({
        lastChecked: vendorsTable.lastChecked,
      })
      .from(vendorsTable)
      .where(eq(vendorsTable.id, targetSource!.vendorId));

    let finishDelayedFetch: (() => void) | undefined;
    let markProviderRequestStarted!: () => void;
    const providerRequestStarted = new Promise<void>((resolve) => {
      markProviderRequestStarted = resolve;
    });
    const delayedFetcher = vi.fn(async () => {
      markProviderRequestStarted();
      return await new Promise<Response>((resolve, reject) => {
        finishDelayedFetch = () => {
          if (failureMode === "network rejection") {
            reject(new TypeError("fetch failed"));
          } else {
            resolve(new Response("Provider unavailable", { status: 503 }));
          }
        };
      });
    });

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `pause-failed-vendor-retry-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    const request = fetch;
    let retryPromise: Promise<Response> | undefined;

    try {
      vi.stubGlobal("fetch", withStatusFeedFixtures(delayedFetcher));
      retryPromise = request(
        `http://127.0.0.1:${address.port}/admin/sources/${targetSource!.id}/retry`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true }),
        },
      );
      await providerRequestStarted;

      const pauseResponse = await request(
        `http://127.0.0.1:${address.port}/admin/vendors/${targetSource!.vendorId}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true, monitored: false }),
        },
      );
      const pausePayload = await pauseResponse.text();
      expect(pauseResponse.status, pausePayload).toBe(200);
      expect(JSON.parse(pausePayload)).toMatchObject({
        id: targetSource!.vendorId,
        monitored: false,
      });

      finishDelayedFetch!();
      const retryResponse = await retryPromise;
      const retryPayload = await retryResponse.text();
      expect(retryResponse.status, retryPayload).toBe(200);
      expect(JSON.parse(retryPayload)).toMatchObject({ id: targetSource!.id });
      expect(delayedFetcher).toHaveBeenCalledTimes(1);

      const [sourceAfter] = await db
        .select({
          enabled: vendorSourcesTable.enabled,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
        })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, targetSource!.id));
      expect(sourceAfter).toEqual({
        enabled: true,
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      });
      const snapshotsAfter = await db
        .select({
          fingerprint: sourceSnapshotsTable.fingerprint,
          content: sourceSnapshotsTable.content,
          fetchedAt: sourceSnapshotsTable.fetchedAt,
        })
        .from(sourceSnapshotsTable)
        .where(eq(sourceSnapshotsTable.sourceId, targetSource!.id));
      expect(snapshotsAfter).toEqual(snapshotsBefore);

      const [vendorAfter] = await db
        .select({
          monitored: vendorsTable.monitored,
          lastChecked: vendorsTable.lastChecked,
        })
        .from(vendorsTable)
        .where(eq(vendorsTable.id, targetSource!.vendorId));
      expect(vendorAfter).toEqual({
        monitored: false,
        lastChecked: vendorBefore!.lastChecked,
      });
    } finally {
      finishDelayedFetch?.();
      if (retryPromise) await retryPromise.catch(() => undefined);
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  };

  it.each(["HTTP failure", "network rejection"] as const)(
    "does not persist a failed manual retry after its vendor is paused (%s)",
    async (failureMode) => {
      await assertFailedManualRetryDoesNotPersistAfterPause(failureMode);
    },
  );

  it("keeps a source disabled and preserves its health after a failed manual retry", async () => {
    const originalPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(originalPage, { status: 200 })),
    );

    const [targetSource] = await db
      .select({
        id: vendorSourcesTable.id,
        vendorId: vendorsTable.id,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorSourcesTable.sourceType, "pricing"),
      ))
      .limit(1);
    expect(targetSource).toBeDefined();

    const unchangedLastChecked = new Date(Date.now() - 120_000);
    const unchangedLastError = "Prior source health must remain untouched";
    await db
      .update(vendorSourcesTable)
      .set({
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      })
      .where(eq(vendorSourcesTable.id, targetSource!.id));
    const snapshotsBefore = await db
      .select()
      .from(sourceSnapshotsTable)
      .where(eq(sourceSnapshotsTable.sourceId, targetSource!.id));
    expect(snapshotsBefore).toHaveLength(1);

    let releaseDelayedFetch: ((response: Response) => void) | undefined;
    let markProviderRequestStarted!: () => void;
    const providerRequestStarted = new Promise<void>((resolve) => {
      markProviderRequestStarted = resolve;
    });
    const delayedFetcher = vi.fn(async () => {
      markProviderRequestStarted();
      return await new Promise<Response>((resolve) => {
        releaseDelayedFetch = resolve;
      });
    });

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `disable-source-retry-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    const request = fetch;
    let retryPromise: Promise<Response> | undefined;

    try {
      vi.stubGlobal("fetch", withStatusFeedFixtures(delayedFetcher));
      retryPromise = request(
        `http://127.0.0.1:${address.port}/admin/sources/${targetSource!.id}/retry`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true }),
        },
      );
      await providerRequestStarted;
      expect(delayedFetcher).toHaveBeenCalledTimes(1);
      expect(releaseDelayedFetch).toBeDefined();
      const [sourceWhileRetryIsWaiting] = await db
        .select({
          enabled: vendorSourcesTable.enabled,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
        })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, targetSource!.id));
      expect(sourceWhileRetryIsWaiting).toEqual({
        enabled: true,
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      });

      await setSourceEnabled(targetSource!.id, false);

      releaseDelayedFetch!(new Response("Provider unavailable", { status: 503 }));
      const retryResponse = await retryPromise;
      const retryPayload = await retryResponse.text();
      expect(retryResponse.status, retryPayload).toBe(200);
      expect(JSON.parse(retryPayload)).toMatchObject({
        id: targetSource!.id,
        enabled: false,
      });
      expect(delayedFetcher).toHaveBeenCalledTimes(1);

      const [sourceAfter] = await db
        .select({
          enabled: vendorSourcesTable.enabled,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
        })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, targetSource!.id));
      expect(sourceAfter).toEqual({
        enabled: false,
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      });

      const snapshotsAfter = await db
        .select()
        .from(sourceSnapshotsTable)
        .where(eq(sourceSnapshotsTable.sourceId, targetSource!.id));
      expect(snapshotsAfter).toEqual(snapshotsBefore);
    } finally {
      releaseDelayedFetch?.(new Response("Provider unavailable", { status: 503 }));
      if (retryPromise) await retryPromise.catch(() => undefined);
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("does not persist a provider response paused mid-scan", async () => {
    const originalPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    const delayedPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $20 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(originalPage, { status: 200 })),
    );

    const targetUrl = providerCatalog[0]!.sources[0]!.url;
    const [targetSource] = await db
      .select({ id: vendorSourcesTable.id })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorSourcesTable.url, targetUrl),
      ));
    expect(targetSource).toBeDefined();

    const unchangedLastChecked = new Date(Date.now() - 120_000);
    const unchangedLastError =
      "Provider returned HTTP 503. Verify the source URL and provider availability.";
    await db
      .update(vendorSourcesTable)
      .set({
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      })
      .where(eq(vendorSourcesTable.id, targetSource!.id));

    let releaseDelayedFetch: ((response: Response) => void) | undefined;
    let markTargetFetchStarted!: () => void;
    const targetFetchStarted = new Promise<void>((resolve) => {
      markTargetFetchStarted = resolve;
    });
    const delayedFetcher = vi.fn(async (input: string | URL) => {
      if (String(input) === targetUrl) {
        markTargetFetchStarted();
        return await new Promise<Response>((resolve) => {
          releaseDelayedFetch = resolve;
        });
      }
      return new Response(originalPage, { status: 200 });
    });

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `pause-active-scan-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    let scanPromise: ReturnType<typeof runVendorWatchScan> | undefined;
    let releaseFailedFetch: ((response: Response) => void) | undefined;

    try {
      scanPromise = runVendorWatchScan(concurrencyWorkspaceId, delayedFetcher);
      await targetFetchStarted;

      await setSourceEnabled(targetSource!.id, false);

      releaseDelayedFetch!(new Response(delayedPage, { status: 200 }));
      const scan = await scanPromise;
      expect(scan).toMatchObject({
        sourcesChecked: catalogSourceCount - 1,
        changesDetected: 0,
        unchanged: catalogSourceCount - 1,
        failed: 0,
      });
      expect(scan.results.find((result) => result.sourceId === targetSource!.id))
        .toMatchObject({ status: "disabled" });
      expect(delayedFetcher).toHaveBeenCalledTimes(catalogSourceCount);
      expect(scan.results.filter((result) => result.status === "disabled")).toHaveLength(1);

      const [afterScan] = await db
        .select({
          enabled: vendorSourcesTable.enabled,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
        })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, targetSource!.id));
      expect(afterScan).toEqual({
        enabled: false,
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      });
      const snapshots = await db
        .select({ content: sourceSnapshotsTable.content })
        .from(sourceSnapshotsTable)
        .where(eq(sourceSnapshotsTable.sourceId, targetSource!.id));
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]!.content).toContain("Pricing is $10 per million tokens.");
      expect(snapshots[0]!.content).not.toContain("Pricing is $20 per million tokens.");

      await setSourceEnabled(targetSource!.id, true);

      let markFailedFetchStarted!: () => void;
      const failedFetchStarted = new Promise<void>((resolve) => {
        markFailedFetchStarted = resolve;
      });
      const delayedFailureFetcher = vi.fn(async (input: string | URL) => {
        if (String(input) === targetUrl) {
          markFailedFetchStarted();
          return await new Promise<Response>((resolve) => {
            releaseFailedFetch = resolve;
          });
        }
        return new Response(originalPage, { status: 200 });
      });
      scanPromise = runVendorWatchScan(concurrencyWorkspaceId, delayedFailureFetcher);
      await failedFetchStarted;

      await setSourceEnabled(targetSource!.id, false);

      releaseFailedFetch!(new Response("Provider unavailable", { status: 503 }));
      const pausedFailureScan = await scanPromise;
      expect(pausedFailureScan).toMatchObject({
        sourcesChecked: catalogSourceCount - 1,
        changesDetected: 0,
        unchanged: catalogSourceCount - 1,
        failed: 0,
      });
      expect(pausedFailureScan.results.find((result) => result.sourceId === targetSource!.id))
        .toMatchObject({ status: "disabled" });
      expect(delayedFailureFetcher).toHaveBeenCalledTimes(catalogSourceCount);

      const [afterPausedFailure] = await db
        .select({
          enabled: vendorSourcesTable.enabled,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
        })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, targetSource!.id));
      expect(afterPausedFailure).toEqual({
        enabled: false,
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      });
      const snapshotsAfterFailure = await db
        .select({ content: sourceSnapshotsTable.content })
        .from(sourceSnapshotsTable)
        .where(eq(sourceSnapshotsTable.sourceId, targetSource!.id));
      expect(snapshotsAfterFailure).toHaveLength(1);
    } finally {
      releaseDelayedFetch?.(new Response(delayedPage, { status: 200 }));
      releaseFailedFetch?.(new Response("Provider unavailable", { status: 503 }));
      if (scanPromise) await scanPromise.catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("stops collecting a vendor paused through the admin endpoint mid-scan", async () => {
    const originalPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    const delayedPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $20 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(originalPage, { status: 200 })),
    );

    const [openAiVendor] = await db
      .select({ id: vendorsTable.id })
      .from(vendorsTable)
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "openai"),
      ));
    expect(openAiVendor).toBeDefined();
    const openAiSources = await db
      .select({
        id: vendorSourcesTable.id,
        url: vendorSourcesTable.url,
      })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.vendorId, openAiVendor!.id));
    const openAiUrls = new Set(
      providerCatalog.find((vendor) => vendor.slug === "openai")!.sources.map(({ url }) => url),
    );
    expect(openAiSources.length).toBeGreaterThan(1);

    const unchangedLastChecked = new Date(Date.now() - 120_000);
    const unchangedLastError = "Prior source health must remain untouched";
    await db
      .update(vendorSourcesTable)
      .set({
        lastChecked: unchangedLastChecked,
        lastError: unchangedLastError,
      })
      .where(eq(vendorSourcesTable.vendorId, openAiVendor!.id));
    const snapshotsBefore = await db
      .select({
        sourceId: sourceSnapshotsTable.sourceId,
        fingerprint: sourceSnapshotsTable.fingerprint,
        content: sourceSnapshotsTable.content,
        fetchedAt: sourceSnapshotsTable.fetchedAt,
      })
      .from(sourceSnapshotsTable)
      .where(inArray(
        sourceSnapshotsTable.sourceId,
        openAiSources.map(({ id }) => id),
      ));
    const sourceHealthBefore = await db
      .select({
        id: vendorSourcesTable.id,
        lastChecked: vendorSourcesTable.lastChecked,
        lastError: vendorSourcesTable.lastError,
      })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.vendorId, openAiVendor!.id));

    let releaseDelayedFetch: ((response: Response) => void) | undefined;
    let markTargetFetchStarted!: (url: string) => void;
    const targetFetchStarted = new Promise<string>((resolve) => {
      markTargetFetchStarted = resolve;
    });
    let targetUrl: string | undefined;
    const fetcher = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (!targetUrl && openAiUrls.has(url)) {
        targetUrl = url;
        markTargetFetchStarted(url);
        return await new Promise<Response>((resolve) => {
          releaseDelayedFetch = resolve;
        });
      }
      return new Response(originalPage, { status: 200 });
    });

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `pause-vendor-active-scan-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    let scanPromise: ReturnType<typeof runVendorWatchScan> | undefined;

    try {
      scanPromise = runVendorWatchScan(concurrencyWorkspaceId, fetcher);
      await targetFetchStarted;

      const pauseResponse = await fetch(
        `http://127.0.0.1:${address.port}/admin/vendors/${openAiVendor!.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true, monitored: false }),
        },
      );
      const pausePayload = await pauseResponse.text();
      expect(pauseResponse.status, pausePayload).toBe(200);
      expect(JSON.parse(pausePayload)).toMatchObject({
        id: openAiVendor!.id,
        monitored: false,
      });

      releaseDelayedFetch!(new Response(delayedPage, { status: 200 }));
      const scan = await scanPromise;
      const checkedOtherVendorSources = catalogSourceCount - openAiSources.length;
      expect(scan).toMatchObject({
        sourcesChecked: checkedOtherVendorSources,
        changesDetected: 0,
        unchanged: checkedOtherVendorSources,
        failed: 0,
      });
      expect(scan.results.find((result) => result.url === targetUrl))
        .toMatchObject({ status: "disabled" });
      expect(scan.results.filter((result) => openAiUrls.has(result.url)))
        .toHaveLength(openAiSources.length);
      expect(scan.results.filter((result) =>
        openAiUrls.has(result.url) && result.status !== "disabled",
      )).toHaveLength(0);
      const requestedUrls = fetcher.mock.calls.map(([url]) => String(url));
      expect(requestedUrls.filter((url) => openAiUrls.has(url))).toEqual([targetUrl]);
      expect(requestedUrls).toContain(
        providerCatalog.find((vendor) => vendor.slug === "anthropic")!.sources[0]!.url,
      );
      expect(fetcher).toHaveBeenCalledTimes(checkedOtherVendorSources + 1);

      const snapshotsAfter = await db
        .select({
          sourceId: sourceSnapshotsTable.sourceId,
          fingerprint: sourceSnapshotsTable.fingerprint,
          content: sourceSnapshotsTable.content,
          fetchedAt: sourceSnapshotsTable.fetchedAt,
        })
        .from(sourceSnapshotsTable)
        .where(inArray(
          sourceSnapshotsTable.sourceId,
          openAiSources.map(({ id }) => id),
        ));
      expect(snapshotsAfter).toEqual(snapshotsBefore);
      const sourceHealthAfter = await db
        .select({
          id: vendorSourcesTable.id,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
        })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.vendorId, openAiVendor!.id));
      expect(sourceHealthAfter).toEqual(
        sourceHealthBefore.map((source) => ({
          ...source,
          lastChecked: unchangedLastChecked,
          lastError: unchangedLastError,
        })),
      );
    } finally {
      releaseDelayedFetch?.(new Response(delayedPage, { status: 200 }));
      if (scanPromise) await scanPromise.catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("does not count a vendor paused before an in-flight network failure as a scan failure", async () => {
    const originalPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(originalPage, { status: 200 })),
    );

    const [openAiVendor] = await db
      .select({ id: vendorsTable.id })
      .from(vendorsTable)
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "openai"),
      ));
    expect(openAiVendor).toBeDefined();
    const openAiSources = await db
      .select({ id: vendorSourcesTable.id, url: vendorSourcesTable.url })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.vendorId, openAiVendor!.id));
    const openAiUrls = new Set(
      providerCatalog.find((vendor) => vendor.slug === "openai")!.sources.map(({ url }) => url),
    );

    const priorCheckedAt = new Date(Date.now() - 120_000);
    const priorError = "Prior source health must remain unchanged";
    await db
      .update(vendorSourcesTable)
      .set({ lastChecked: priorCheckedAt, lastError: priorError })
      .where(eq(vendorSourcesTable.vendorId, openAiVendor!.id));
    const sourceHealthBefore = await db
      .select({
        id: vendorSourcesTable.id,
        enabled: vendorSourcesTable.enabled,
        lastChecked: vendorSourcesTable.lastChecked,
        lastError: vendorSourcesTable.lastError,
      })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.vendorId, openAiVendor!.id));
    const snapshotsBefore = await db
      .select()
      .from(sourceSnapshotsTable)
      .where(inArray(
        sourceSnapshotsTable.sourceId,
        openAiSources.map(({ id }) => id),
      ));

    let rejectDelayedFetch: ((error: Error) => void) | undefined;
    let markTargetFetchStarted!: (url: string) => void;
    const targetFetchStarted = new Promise<string>((resolve) => {
      markTargetFetchStarted = resolve;
    });
    let targetUrl: string | undefined;
    const fetcher = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (!targetUrl && openAiUrls.has(url)) {
        targetUrl = url;
        markTargetFetchStarted(url);
        return await new Promise<Response>((_resolve, reject) => {
          rejectDelayedFetch = reject;
        });
      }
      return new Response(originalPage, { status: 200 });
    });

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `pause-vendor-network-failure-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    let scanPromise: ReturnType<typeof runVendorWatchScan> | undefined;

    try {
      scanPromise = runVendorWatchScan(concurrencyWorkspaceId, fetcher);
      await targetFetchStarted;

      const pauseResponse = await fetch(
        `http://127.0.0.1:${address.port}/admin/vendors/${openAiVendor!.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true, monitored: false }),
        },
      );
      const pausePayload = await pauseResponse.text();
      expect(pauseResponse.status, pausePayload).toBe(200);
      expect(JSON.parse(pausePayload)).toMatchObject({
        id: openAiVendor!.id,
        monitored: false,
      });

      rejectDelayedFetch!(new TypeError("fetch failed"));
      const scan = await scanPromise;
      const checkedOtherVendorSources = catalogSourceCount - openAiSources.length;
      expect(scan).toMatchObject({
        sourcesChecked: checkedOtherVendorSources,
        changesDetected: 0,
        unchanged: checkedOtherVendorSources,
        failed: 0,
      });
      expect(scan.results.find((result) => result.url === targetUrl))
        .toMatchObject({ status: "disabled" });
      expect(scan.results.filter((result) => openAiUrls.has(result.url)))
        .toHaveLength(openAiSources.length);
      expect(scan.results.filter((result) =>
        openAiUrls.has(result.url) && result.status === "failed",
      )).toHaveLength(0);
      expect(fetcher).toHaveBeenCalledTimes(checkedOtherVendorSources + 1);

      const [vendorAfter] = await db
        .select({ monitored: vendorsTable.monitored })
        .from(vendorsTable)
        .where(eq(vendorsTable.id, openAiVendor!.id));
      expect(vendorAfter?.monitored).toBe(false);
      const sourceHealthAfter = await db
        .select({
          id: vendorSourcesTable.id,
          enabled: vendorSourcesTable.enabled,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
        })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.vendorId, openAiVendor!.id));
      expect(sourceHealthAfter).toEqual(sourceHealthBefore);
      const snapshotsAfter = await db
        .select()
        .from(sourceSnapshotsTable)
        .where(inArray(
          sourceSnapshotsTable.sourceId,
          openAiSources.map(({ id }) => id),
        ));
      expect(snapshotsAfter).toEqual(snapshotsBefore);
    } finally {
      rejectDelayedFetch?.(new TypeError("fetch failed"));
      if (scanPromise) await scanPromise.catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("keeps admin scan checkpoints and saved totals accurate when a vendor is paused during a failed request", async () => {
    const originalPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(originalPage, { status: 200 })),
    );

    const [openAiVendor] = await db
      .select({ id: vendorsTable.id })
      .from(vendorsTable)
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "openai"),
      ));
    expect(openAiVendor).toBeDefined();
    const openAiSources = await db
      .select({ id: vendorSourcesTable.id, url: vendorSourcesTable.url })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.vendorId, openAiVendor!.id));
    const openAiUrls = new Set(
      providerCatalog.find((vendor) => vendor.slug === "openai")!.sources.map(({ url }) => url),
    );

    let rejectPendingFetch: ((error: Error) => void) | undefined;
    let markPendingFetchStarted!: (url: string) => void;
    const pendingFetchStarted = new Promise<string>((resolve) => {
      markPendingFetchStarted = resolve;
    });
    let targetUrl: string | undefined;
    const fetcher = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (!targetUrl && openAiUrls.has(url)) {
        targetUrl = url;
        markPendingFetchStarted(url);
        return await new Promise<Response>((_resolve, reject) => {
          rejectPendingFetch = reject;
        });
      }
      return new Response(originalPage, { status: 200 });
    });

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `pause-vendor-admin-scan-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      request.log = logger;
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    const request = globalThis.fetch;
    let scanResponsePromise: Promise<Response> | undefined;

    try {
      vi.stubGlobal("fetch", withStatusFeedFixtures(fetcher));
      scanResponsePromise = request(
        `http://127.0.0.1:${address.port}/admin/scans`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true }),
        },
      );
      const observedTargetUrl = await pendingFetchStarted;
      expect(openAiUrls.has(observedTargetUrl)).toBe(true);

      const runningRuns = await db
        .select()
        .from(vendorWatchScanRunsTable)
        .where(and(
          eq(vendorWatchScanRunsTable.workspaceId, concurrencyWorkspaceId),
          eq(vendorWatchScanRunsTable.status, "running"),
        ));
      expect(runningRuns).toHaveLength(1);
      const runningRun = runningRuns[0]!;
      expect(runningRun.sourcesChecked).toBeLessThan(catalogSourceCount);
      expect(runningRun.sourcesChecked).toBe(fetcher.mock.calls.length - 1);
      expect(runningRun.unchanged).toBe(runningRun.sourcesChecked);
      expect(runningRun.failed).toBe(0);

      const pauseResponse = await request(
        `http://127.0.0.1:${address.port}/admin/vendors/${openAiVendor!.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true, monitored: false }),
        },
      );
      const pausePayload = await pauseResponse.text();
      expect(pauseResponse.status, pausePayload).toBe(200);
      expect(JSON.parse(pausePayload)).toMatchObject({
        id: openAiVendor!.id,
        monitored: false,
      });

      const [checkpointAfterPause] = await db
        .select()
        .from(vendorWatchScanRunsTable)
        .where(eq(vendorWatchScanRunsTable.id, runningRun.id));
      expect(checkpointAfterPause).toMatchObject({
        status: "running",
        sourcesChecked: runningRun.sourcesChecked,
        changesDetected: runningRun.changesDetected,
        unchanged: runningRun.unchanged,
        failed: 0,
      });

      rejectPendingFetch!(new TypeError("fetch failed"));
      const scanResponse = await scanResponsePromise;
      const scanPayload = await scanResponse.text();
      expect(scanResponse.status, scanPayload).toBe(200);
      const returnedRun = JSON.parse(scanPayload) as {
        id: number;
        status: string;
        sourcesChecked: number;
        changesDetected: number;
        unchanged: number;
        failed: number;
      };
      const checkedOtherVendorSources = catalogSourceCount - openAiSources.length;
      expect(returnedRun).toMatchObject({
        id: runningRun.id,
        status: "completed",
        sourcesChecked: checkedOtherVendorSources,
        changesDetected: 0,
        unchanged: checkedOtherVendorSources,
        failed: 0,
      });
      expect(fetcher).toHaveBeenCalledTimes(checkedOtherVendorSources + 1);

      const [completedRun] = await db
        .select()
        .from(vendorWatchScanRunsTable)
        .where(eq(vendorWatchScanRunsTable.id, runningRun.id));
      expect(completedRun).toMatchObject({
        id: returnedRun.id,
        status: returnedRun.status,
        sourcesChecked: returnedRun.sourcesChecked,
        changesDetected: returnedRun.changesDetected,
        unchanged: returnedRun.unchanged,
        failed: returnedRun.failed,
      });
      expect(completedRun).toMatchObject({
        status: "completed",
        sourcesChecked: checkedOtherVendorSources,
        changesDetected: 0,
        unchanged: checkedOtherVendorSources,
        failed: 0,
      });
    } finally {
      rejectPendingFetch?.(new TypeError("fetch failed"));
      if (scanResponsePromise) await scanResponsePromise.catch(() => undefined);
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("marks an admin scan failed when a progress checkpoint cannot be saved", async () => {
    const triggerSuffix = `${process.pid}_${Date.now()}`;
    const triggerName = `fail_scan_progress_${triggerSuffix}`;
    const functionName = `fail_scan_progress_fn_${triggerSuffix}`;
    await pool.query(`
      CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.workspace_id = TG_ARGV[0]
          AND OLD.status = 'running'
          AND NEW.status = 'running'
          AND OLD.sources_checked >= 1
          AND NEW.sources_checked > OLD.sources_checked THEN
          RAISE EXCEPTION 'Injected progress persistence failure';
        END IF;
        RETURN NEW;
      END;
      $$
    `);
    await pool.query(`
      CREATE TRIGGER ${triggerName}
      BEFORE UPDATE ON vendor_watch_scan_runs
      FOR EACH ROW EXECUTE FUNCTION ${functionName}('${concurrencyWorkspaceId}')
    `);

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `failed-progress-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      request.log = logger;
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    const request = globalThis.fetch;
    let scanResponsePromise: Promise<Response> | undefined;

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(
          "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>",
          { status: 200 },
        )),
      );
      scanResponsePromise = request(`http://127.0.0.1:${address.port}/admin/scans`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      });
      const response = await scanResponsePromise;
      const responseText = await response.text();
      expect(response.status, responseText).toBe(502);
      const payload = JSON.parse(responseText) as {
        error: string;
        run: {
          id: number;
          status: string;
          sourcesChecked: number;
          changesDetected: number;
          unchanged: number;
          failed: number;
          error: string | null;
          completedAt: string | null;
        };
      };
      expect(payload.error).toBe("Injected progress persistence failure");
      expect(responseText).not.toContain("Failed query:");
      expect(responseText).not.toContain("params:");
      expect(payload.error).not.toContain(concurrencyWorkspaceId);
      expect(payload.run).toMatchObject({
        status: "failed",
        sourcesChecked: 1,
        changesDetected: 0,
        unchanged: 1,
        failed: 0,
        error: payload.error,
      });
      expect(payload.run.completedAt).toEqual(expect.any(String));

      const [savedRun] = await db
        .select()
        .from(vendorWatchScanRunsTable)
        .where(eq(vendorWatchScanRunsTable.id, payload.run.id));
      expect(savedRun).toMatchObject({
        status: "failed",
        sourcesChecked: 1,
        changesDetected: 0,
        unchanged: 1,
        failed: 0,
        error: payload.error,
        completedAt: expect.any(Date),
      });
      expect(savedRun.error).toBe("Injected progress persistence failure");
      expect(savedRun.error).not.toContain(concurrencyWorkspaceId);
      const runningRuns = await db
        .select({ id: vendorWatchScanRunsTable.id })
        .from(vendorWatchScanRunsTable)
        .where(and(
          eq(vendorWatchScanRunsTable.workspaceId, concurrencyWorkspaceId),
          eq(vendorWatchScanRunsTable.status, "running"),
        ));
      expect(runningRuns).toHaveLength(0);
    } finally {
      if (scanResponsePromise) await scanResponsePromise.catch(() => undefined);
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON vendor_watch_scan_runs`);
      await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
    }
  });

  it("keeps a re-enabled source failed until a successful scheduled collection", async () => {
    const originalPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $10 per million tokens.</p></main>";
    const updatedPage =
      "<main><h1>Provider pricing</h1><p>Pricing is $20 per million tokens.</p></main>";
    await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async () => new Response(originalPage, { status: 200 })),
    );

    const targetUrl = providerCatalog[0]!.sources[0]!.url;
    const failureScan = await runVendorWatchScan(
      concurrencyWorkspaceId,
      vi.fn(async (input: string | URL) => String(input) === targetUrl
        ? new Response("Provider unavailable", { status: 503 })
        : new Response(originalPage, { status: 200 })),
    );
    expect(failureScan.results.find((result) => result.url === targetUrl)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("HTTP 503"),
    });
    const [pausedSource] = await db
      .select({
        id: vendorSourcesTable.id,
        url: vendorSourcesTable.url,
        lastError: vendorSourcesTable.lastError,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorSourcesTable.url, targetUrl),
      ));
    expect(pausedSource).toBeDefined();
    expect(pausedSource!.lastError).toContain("HTTP 503");
    const failedLastChecked = await db
      .select({ lastChecked: vendorSourcesTable.lastChecked })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.id, pausedSource!.id))
      .then(([source]) => source!.lastChecked);

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `reenable-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;

    try {
      await setSourceEnabled(pausedSource!.id, false);
      const [disabledSource] = await db.select({
        enabled: vendorSourcesTable.enabled,
        lastError: vendorSourcesTable.lastError,
      }).from(vendorSourcesTable).where(eq(vendorSourcesTable.id, pausedSource!.id));
      expect(disabledSource).toMatchObject({
        enabled: false,
        lastError: expect.stringContaining("HTTP 503"),
      });

      await setSourceEnabled(pausedSource!.id, true);
      const [reenabledSource] = await db.select({
        enabled: vendorSourcesTable.enabled,
        lastError: vendorSourcesTable.lastError,
      }).from(vendorSourcesTable).where(eq(vendorSourcesTable.id, pausedSource!.id));
      expect(reenabledSource).toMatchObject({
        enabled: true,
        lastError: expect.stringContaining("HTTP 503"),
      });

      const failedOverviewResponse = await fetch(
        `http://127.0.0.1:${address.port}/admin/overview`,
      );
      const failedOverviewPayload = await failedOverviewResponse.text();
      expect(failedOverviewResponse.status, failedOverviewPayload).toBe(200);
      const failedOverview = JSON.parse(failedOverviewPayload) as {
        failedSources: Array<{
          id: number;
          enabled: boolean;
          lastError: string | null;
        }>;
      };
      expect(failedOverview.failedSources.find((source) => source.id === pausedSource!.id))
        .toMatchObject({
          enabled: true,
          lastError: expect.stringContaining("HTTP 503"),
        });

      const scheduledFetcher = vi.fn(async (input: string | URL) => new Response(
        String(input) === targetUrl ? updatedPage : originalPage,
        { status: 200 },
      ));
      const scanCompleted = vi.spyOn(logger, "info");
      getActiveWorkspaceIdsMock.mockResolvedValue([concurrencyWorkspaceId]);
      vi.stubGlobal("fetch", withStatusFeedFixtures(scheduledFetcher));
      const timer = startVendorWatchScheduler();

      try {
        await vi.waitFor(() => {
          expect(scanCompleted).toHaveBeenCalledWith(
            expect.objectContaining({
              workspaceId: concurrencyWorkspaceId,
              sourcesChecked: catalogSourceCount,
              changesDetected: 1,
              failed: 0,
            }),
            "Vendor source scan completed",
          );
        });
      } finally {
        clearInterval(timer);
        vi.unstubAllGlobals();
        scanCompleted.mockRestore();
      }

      expect(scheduledFetcher.mock.calls.map(([url]) => String(url))).toContain(targetUrl);
      expect(scheduledFetcher).toHaveBeenCalledTimes(catalogSourceCount);
      const [collectedSource] = await db
        .select({
          enabled: vendorSourcesTable.enabled,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
        })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, pausedSource!.id));
      expect(collectedSource).toMatchObject({
        enabled: true,
        lastError: null,
      });
      expect(collectedSource!.lastChecked.getTime()).toBeGreaterThan(
        failedLastChecked!.getTime(),
      );

      const recoveredOverviewResponse = await fetch(
        `http://127.0.0.1:${address.port}/admin/overview`,
      );
      const recoveredOverviewPayload = await recoveredOverviewResponse.text();
      expect(recoveredOverviewResponse.status, recoveredOverviewPayload).toBe(200);
      const recoveredOverview = JSON.parse(recoveredOverviewPayload) as {
        failedSources: Array<{ id: number }>;
      };
      expect(recoveredOverview.failedSources.find((source) => source.id === pausedSource!.id))
        .toBeUndefined();

      const snapshots = await db
        .select({ content: sourceSnapshotsTable.content })
        .from(sourceSnapshotsTable)
        .where(eq(sourceSnapshotsTable.sourceId, pausedSource!.id));
      expect(snapshots).toHaveLength(2);
      expect(snapshots.map(({ content }) => content).join(" "))
        .toContain("Pricing is $20 per million tokens.");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("marks unfinished scan runs abandoned only after the workspace lock is available", async () => {
    const [run] = await db.insert(vendorWatchScanRunsTable).values({
      workspaceId: concurrencyWorkspaceId,
      status: "running",
      actorUserId: "interrupted-worker",
      sourcesChecked: 4,
      changesDetected: 2,
      unchanged: 1,
      failed: 1,
      startedAt: new Date(Date.now() - 60_000),
    }).returning();

    const recovered = await recoverAbandonedScanRuns(concurrencyWorkspaceId);

    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      id: run!.id,
      status: "abandoned",
      sourcesChecked: 4,
      changesDetected: 2,
      unchanged: 1,
      failed: 1,
      error: "Scan was abandoned because its worker stopped before completing.",
    });
    expect(recovered[0]!.completedAt).toBeInstanceOf(Date);
  });

  it("captures actual policy clauses even when announcements provide no detail", async () => {
    const policyUrl = officialPolicySources.anthropic[0].url;
    let requirement = "Human review is optional.";
    const fetcher = vi.fn(async (input: string | URL) => new Response(
      String(input) === policyUrl
        ? `<main><header><h1>Usage Policy</h1></header><article><h2>High-risk applications</h2><p>${requirement}</p><p>This applies to automated decisions.</p></article></main>`
        : "<main><h1>Service documentation</h1><p>Official pricing and service announcements are unchanged.</p></main>",
      { status: 200 },
    ));
    const baseline = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(baseline.changesDetected).toBe(0);
    requirement = "Human review is required.";
    const scan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(scan.changesDetected).toBe(1);
    const [change] = await db.select({
      sourceType: changesTable.sourceType,
      beforeText: changesTable.beforeText,
      afterText: changesTable.afterText,
      evidenceUrl: changesTable.evidenceUrl,
    }).from(changesTable)
      .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
      .where(eq(vendorsTable.workspaceId, concurrencyWorkspaceId));
    expect(change).toMatchObject({ sourceType: "policy", evidenceUrl: policyUrl });
    expect(change!.beforeText).toContain("Human review is optional.");
    expect(change!.afterText).toContain("Human review is required.");
    expect(change!.afterText).toContain("High-risk applications");
  });

  it("keeps a recently failed first capture null and stale in admin coverage", async () => {
    const policyUrl = officialPolicySources.openai[0].url;
    const fetcher = vi.fn(async (input: string | URL) => (
      String(input) === policyUrl
        ? new Response("Temporarily unavailable", { status: 503 })
        : new Response(
          "<main><h1>Provider documentation</h1><p>Official service, pricing, and support details.</p></main>",
          { status: 200 },
        )
    ));
    const attemptStartedAt = Date.now();

    const scan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(scan.results.find((result) => result.url === policyUrl)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("HTTP 503"),
    });

    const [policySource] = await db
      .select({
        id: vendorSourcesTable.id,
        lastChecked: vendorSourcesTable.lastChecked,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorSourcesTable.url, policyUrl),
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
      ));
    expect(policySource).toBeDefined();
    expect(policySource!.lastChecked.getTime()).toBeGreaterThanOrEqual(attemptStartedAt);
    const snapshots = await db
      .select({ fetchedAt: sourceSnapshotsTable.fetchedAt })
      .from(sourceSnapshotsTable)
      .where(eq(sourceSnapshotsTable.sourceId, policySource!.id));
    expect(snapshots).toEqual([]);

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `first-capture-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;

    try {
      const [providersResponse, overviewResponse] = await Promise.all([
        fetch(`http://127.0.0.1:${address.port}/admin/providers`),
        fetch(`http://127.0.0.1:${address.port}/admin/overview`),
      ]);
      const overviewPayload = await overviewResponse.text();
      expect(providersResponse.status).toBe(200);
      expect(overviewResponse.status, overviewPayload).toBe(200);

      const providers = await providersResponse.json() as Array<{
        sources: Array<{
          id: number;
          lastChecked: string | null;
          lastSuccessfulSnapshotAt: string | null;
        }>;
      }>;
      const exposedPolicy = providers
        .flatMap((provider) => provider.sources)
        .find((source) => source.id === policySource!.id);
      expect(exposedPolicy).toMatchObject({
        lastSuccessfulSnapshotAt: null,
      });
      expect(new Date(exposedPolicy!.lastChecked!).getTime()).toBeGreaterThanOrEqual(
        attemptStartedAt,
      );

      const overview = JSON.parse(overviewPayload) as {
        healthySources: Array<{
          id: number;
          lastSuccessfulSnapshotAt: string | null;
        }>;
        failedSources: Array<{
          id: number;
          lastSuccessfulSnapshotAt: string | null;
        }>;
        staleSources: Array<{
          id: number;
          lastSuccessfulSnapshotAt: string | null;
        }>;
      };
      expect(overview.healthySources.find((source) => source.id === policySource!.id))
        .toBeUndefined();
      expect(overview.failedSources.find((source) => source.id === policySource!.id))
        .toMatchObject({ lastSuccessfulSnapshotAt: null });
      expect(overview.staleSources.find((source) => source.id === policySource!.id))
        .toMatchObject({ lastSuccessfulSnapshotAt: null });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("limits admin freshness groups to enabled sources", async () => {
    const fetcher = vi.fn(async () => new Response(
      "<main><h1>Provider documentation</h1><p>Official service, pricing, and support details.</p></main>",
      { status: 200 },
    ));
    await runVendorWatchScan(concurrencyWorkspaceId, fetcher);

    const sources = await db
      .select({ id: vendorSourcesTable.id })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(eq(vendorsTable.workspaceId, concurrencyWorkspaceId))
      .limit(4);
    expect(sources).toHaveLength(4);
    const [healthySource, failedSource, staleSource, disabledSource] = sources;
    expect(healthySource).toBeDefined();
    expect(failedSource).toBeDefined();
    expect(staleSource).toBeDefined();
    expect(disabledSource).toBeDefined();

    await db.update(vendorSourcesTable)
      .set({ lastError: "Enabled provider request failed" })
      .where(eq(vendorSourcesTable.id, failedSource!.id));
    await db.update(sourceSnapshotsTable)
      .set({ fetchedAt: new Date(Date.now() - 48 * 60 * 60 * 1000) })
      .where(eq(sourceSnapshotsTable.sourceId, staleSource!.id));
    await db.update(vendorSourcesTable)
      .set({ enabled: false, lastError: "Disabled provider request failed" })
      .where(eq(vendorSourcesTable.id, disabledSource!.id));
    await db.update(sourceSnapshotsTable)
      .set({ fetchedAt: new Date(Date.now() - 48 * 60 * 60 * 1000) })
      .where(eq(sourceSnapshotsTable.sourceId, disabledSource!.id));

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `freshness-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/admin/overview`);
      const payload = await response.text();
      expect(response.status, payload).toBe(200);
      const overview = JSON.parse(payload) as {
        health: { sourceCount: number; enabledSourceCount: number };
        healthySources: Array<{ id: number; enabled: boolean }>;
        failedSources: Array<{ id: number; enabled: boolean }>;
        staleSources: Array<{ id: number; enabled: boolean }>;
      };

      expect(overview.health).toMatchObject({
        sourceCount: catalogSourceCount,
        enabledSourceCount: catalogSourceCount - 1,
      });
      expect(overview.healthySources.find((source) => source.id === healthySource!.id))
        .toMatchObject({ enabled: true });
      expect(overview.failedSources.find((source) => source.id === failedSource!.id))
        .toMatchObject({ enabled: true });
      expect(overview.staleSources.find((source) => source.id === staleSource!.id))
        .toMatchObject({ enabled: true });
      for (const group of [
        overview.healthySources,
        overview.failedSources,
        overview.staleSources,
      ]) {
        expect(group.find((source) => source.id === disabledSource!.id)).toBeUndefined();
        expect(group.every((source) => source.enabled)).toBe(true);
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("keeps OpenAI policy coverage visibly blocked until scheduled collection recovers", async () => {
    const policyUrl = officialPolicySources.openai[0].url;
    const policyHtml = `<main><article>
      <h1>Usage policies</h1>
      <p>Effective: October 29, 2025</p>
      <h2>Universal policies</h2>
      <p>Users must not use OpenAI services to harm themselves or others.</p>
      <h2>Service-specific policies</h2>
      <p>API developers must follow the safeguards that apply to their use case.</p>
      <p>OpenAI may update these policies to address new risks and protect users.</p>
    </article></main>`;
    let policyBlocked = false;
    const fetcher = vi.fn(async (input: string | URL) => (
      String(input) === policyUrl
        ? policyBlocked
          ? new Response("Access denied", { status: 403 })
          : new Response(policyHtml, { status: 200 })
        : new Response("<main><h1>Provider documentation</h1><p>Official service, pricing, and support details.</p></main>", { status: 200 })
    ));

    const baselineScan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(baselineScan.results.find((result) => result.url === policyUrl)).toMatchObject({
      status: "baseline",
    });
    const [policySource] = await db
      .select({
        id: vendorSourcesTable.id,
        name: vendorSourcesTable.name,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorSourcesTable.url, policyUrl),
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
      ));
    expect(policySource).toBeDefined();
    const capturedAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await db.update(sourceSnapshotsTable)
      .set({ fetchedAt: capturedAt })
      .where(eq(sourceSnapshotsTable.sourceId, policySource!.id));

    policyBlocked = true;
    const blockedScan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    const blockedPolicy = blockedScan.results.find((result) => result.url === policyUrl);
    expect(blockedPolicy).toMatchObject({
      status: "failed",
      error: expect.stringContaining("HTTP 403"),
    });
    expect(blockedPolicy?.error).toContain("Policy coverage is unavailable.");
    expect(blockedPolicy?.error).toContain("Ask OpenAI for an approved collection path");
    expect(describeSourceFailure(new Error(blockedPolicy!.error!))).toBe(blockedPolicy?.error);

    const [blockedSource] = await db
      .select({
        id: vendorSourcesTable.id,
        lastChecked: vendorSourcesTable.lastChecked,
        lastError: vendorSourcesTable.lastError,
      })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.id, policySource!.id));
    expect(blockedSource?.lastError).toBe(blockedPolicy?.error);
    expect(blockedSource?.lastChecked.getTime()).toBeGreaterThan(capturedAt.getTime());
    const blockedSnapshots = await db
      .select({ fetchedAt: sourceSnapshotsTable.fetchedAt })
      .from(sourceSnapshotsTable)
      .where(eq(sourceSnapshotsTable.sourceId, blockedSource!.id));
    expect(blockedSnapshots).toEqual([{ fetchedAt: capturedAt }]);

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `coverage-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;

    try {
      const [providersResponse, overviewResponse] = await Promise.all([
        fetch(`http://127.0.0.1:${address.port}/admin/providers`),
        fetch(`http://127.0.0.1:${address.port}/admin/overview`),
      ]);
      const overviewPayload = await overviewResponse.text();
      expect(providersResponse.status).toBe(200);
      expect(overviewResponse.status, overviewPayload).toBe(200);
      const providers = await providersResponse.json() as Array<{
        sources: Array<{
          id: number;
          lastChecked: string | null;
          lastSuccessfulSnapshotAt: string | null;
          lastError: string | null;
        }>;
      }>;
      const exposedPolicy = providers
        .flatMap((provider) => provider.sources)
        .find((source) => source.id === policySource!.id);
      expect(exposedPolicy).toMatchObject({
        lastSuccessfulSnapshotAt: capturedAt.toISOString(),
        lastError: blockedPolicy?.error,
      });
      expect(new Date(exposedPolicy!.lastChecked!).getTime()).toBeGreaterThan(
        capturedAt.getTime(),
      );

      const overview = JSON.parse(overviewPayload) as {
        failedSources: Array<{
          id: number;
          lastChecked: string | null;
          lastSuccessfulSnapshotAt: string | null;
        }>;
        staleSources: Array<{
          id: number;
          lastSuccessfulSnapshotAt: string | null;
        }>;
      };
      expect(overview.failedSources.find((source) => source.id === policySource!.id))
        .toMatchObject({
          lastSuccessfulSnapshotAt: capturedAt.toISOString(),
          lastChecked: exposedPolicy!.lastChecked,
        });
      expect(overview.staleSources.find((source) => source.id === policySource!.id))
        .toMatchObject({
          lastSuccessfulSnapshotAt: capturedAt.toISOString(),
        });

      policyBlocked = false;
      const recoveredScan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
      expect(recoveredScan.results.find((result) => result.url === policyUrl)).toMatchObject({
        status: "unchanged",
      });
      const [recoveredSource] = await db
        .select({ lastError: vendorSourcesTable.lastError })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, blockedSource!.id));
      expect(recoveredSource?.lastError).toBeNull();
      const recoveredSnapshots = await db
        .select({ fetchedAt: sourceSnapshotsTable.fetchedAt })
        .from(sourceSnapshotsTable)
        .where(eq(sourceSnapshotsTable.sourceId, blockedSource!.id));
      expect(recoveredSnapshots).toEqual([{ fetchedAt: capturedAt }]);

      const [recoveredProvidersResponse, recoveredOverviewResponse] = await Promise.all([
        fetch(`http://127.0.0.1:${address.port}/admin/providers`),
        fetch(`http://127.0.0.1:${address.port}/admin/overview`),
      ]);
      const recoveredOverviewPayload = await recoveredOverviewResponse.text();
      expect(recoveredProvidersResponse.status).toBe(200);
      expect(recoveredOverviewResponse.status, recoveredOverviewPayload).toBe(200);

      const recoveredProviders = await recoveredProvidersResponse.json() as Array<{
        sources: Array<{
          id: number;
          lastError: string | null;
          lastSuccessfulSnapshotAt: string | null;
        }>;
      }>;
      const recoveredExposedPolicy = recoveredProviders
        .flatMap((provider) => provider.sources)
        .find((source) => source.id === policySource!.id);
      expect(recoveredExposedPolicy).toMatchObject({
        lastError: null,
        lastSuccessfulSnapshotAt: capturedAt.toISOString(),
      });

      const recoveredOverview = JSON.parse(recoveredOverviewPayload) as {
        healthySources: Array<{
          id: number;
          lastSuccessfulSnapshotAt: string | null;
        }>;
        failedSources: Array<{ id: number }>;
        staleSources: Array<{
          id: number;
          lastSuccessfulSnapshotAt: string | null;
        }>;
      };
      expect(recoveredOverview.failedSources.find((source) => source.id === policySource!.id))
        .toBeUndefined();
      expect(recoveredOverview.healthySources.find((source) => source.id === policySource!.id))
        .toBeUndefined();
      expect(recoveredOverview.staleSources.find((source) => source.id === policySource!.id))
        .toMatchObject({
          lastSuccessfulSnapshotAt: capturedAt.toISOString(),
        });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }

    const stableScan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(stableScan.results.find((result) => result.url === policyUrl)).toMatchObject({
      status: "unchanged",
    });
    expect(fetcher.mock.calls.filter(([input]) => String(input) === policyUrl)).toHaveLength(4);
  });

  it("persists changed provider content and clears admin failure after recovery", async () => {
    const policyUrl = officialPolicySources.openai[0].url;
    const baselinePolicyHtml = `<main><article>
      <h1>Usage policies</h1>
      <p>Effective: October 29, 2025</p>
      <h2>Universal policies</h2>
      <p>Users must not use OpenAI services to harm themselves or others.</p>
      <h2>Service-specific policies</h2>
      <p>Human review is optional.</p>
      <p>OpenAI may update these policies to address new risks and protect users.</p>
    </article></main>`;
    const changedPolicyHtml = baselinePolicyHtml.replace(
      "Human review is optional.",
      "Human review is required.",
    );
    let policyState: "baseline" | "failed" | "changed" = "baseline";
    const fetcher = vi.fn(async (input: string | URL) => (
      String(input) === policyUrl
        ? policyState === "failed"
          ? new Response("Access denied", { status: 403 })
          : new Response(
            policyState === "changed" ? changedPolicyHtml : baselinePolicyHtml,
            { status: 200 },
          )
        : new Response(
          "<main><h1>Provider documentation</h1><p>Official service, pricing, and support details.</p></main>",
          { status: 200 },
        )
    ));

    const baselineScan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(baselineScan.results.find((result) => result.url === policyUrl)).toMatchObject({
      status: "baseline",
    });
    const [policySource] = await db
      .select({ id: vendorSourcesTable.id })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorSourcesTable.url, policyUrl),
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
      ));
    expect(policySource).toBeDefined();

    const previousSnapshotAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await db.update(sourceSnapshotsTable)
      .set({ fetchedAt: previousSnapshotAt })
      .where(eq(sourceSnapshotsTable.sourceId, policySource!.id));

    policyState = "failed";
    const failedScan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    const failedPolicy = failedScan.results.find((result) => result.url === policyUrl);
    expect(failedPolicy).toMatchObject({
      status: "failed",
      error: expect.stringContaining("HTTP 403"),
    });
    const [failedSource] = await db
      .select({ lastError: vendorSourcesTable.lastError })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.id, policySource!.id));
    expect(failedSource?.lastError).toBe(failedPolicy?.error);
    const snapshotsAfterFailure = await db
      .select({
        fetchedAt: sourceSnapshotsTable.fetchedAt,
        content: sourceSnapshotsTable.content,
      })
      .from(sourceSnapshotsTable)
      .where(eq(sourceSnapshotsTable.sourceId, policySource!.id));
    expect(snapshotsAfterFailure).toHaveLength(1);
    expect(snapshotsAfterFailure[0]).toMatchObject({
      fetchedAt: previousSnapshotAt,
    });
    expect(snapshotsAfterFailure[0]?.content).toContain("Human review is optional.");

    policyState = "changed";
    const recoveredScan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(recoveredScan.results.find((result) => result.url === policyUrl)).toMatchObject({
      status: "changed",
    });

    const recoveredSnapshots = await db
      .select({
        fetchedAt: sourceSnapshotsTable.fetchedAt,
        fingerprint: sourceSnapshotsTable.fingerprint,
        content: sourceSnapshotsTable.content,
      })
      .from(sourceSnapshotsTable)
      .where(eq(sourceSnapshotsTable.sourceId, policySource!.id))
      .orderBy(sourceSnapshotsTable.fetchedAt);
    expect(recoveredSnapshots).toHaveLength(2);
    expect(recoveredSnapshots[0]).toMatchObject({
      fetchedAt: previousSnapshotAt,
      content: expect.stringContaining("Human review is optional."),
    });
    expect(recoveredSnapshots[1]?.fetchedAt.getTime()).toBeGreaterThan(
      previousSnapshotAt.getTime(),
    );
    expect(recoveredSnapshots[1]?.content).toContain("Human review is required.");
    expect(recoveredSnapshots[1]?.fingerprint).not.toBe(recoveredSnapshots[0]?.fingerprint);

    const [savedChange] = await db
      .select({
        sourceType: changesTable.sourceType,
        beforeFingerprint: changesTable.beforeFingerprint,
        afterFingerprint: changesTable.afterFingerprint,
        beforeText: changesTable.beforeText,
        afterText: changesTable.afterText,
      })
      .from(changesTable)
      .where(eq(changesTable.sourceId, policySource!.id));
    expect(savedChange).toMatchObject({
      sourceType: "policy",
      beforeFingerprint: recoveredSnapshots[0]?.fingerprint,
      afterFingerprint: recoveredSnapshots[1]?.fingerprint,
    });
    expect(savedChange?.beforeText).toContain("Human review is optional.");
    expect(savedChange?.afterText).toContain("Human review is required.");

    const [recoveredSource] = await db
      .select({ lastError: vendorSourcesTable.lastError })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.id, policySource!.id));
    expect(recoveredSource?.lastError).toBeNull();

    const adminApp = express();
    adminApp.use((request, _response, next) => {
      request.vendorWatchUser = {
        id: `changed-recovery-admin-${concurrencyTestRunId}`,
        role: "admin",
        workspaceId: concurrencyWorkspaceId,
      };
      next();
    });
    adminApp.use(express.json());
    adminApp.use(vendorWatchAdminRouter);
    const server: Server = adminApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address() as AddressInfo;
    const recoveredAt = recoveredSnapshots[1]!.fetchedAt;
    const currentOverviewResponse = await fetch(
      `http://127.0.0.1:${address.port}/admin/overview`,
    );
    const currentOverviewPayload = await currentOverviewResponse.text();
    expect(currentOverviewResponse.status, currentOverviewPayload).toBe(200);
    const currentOverview = JSON.parse(currentOverviewPayload) as {
      healthySources: Array<{
        id: number;
        lastSuccessfulSnapshotAt: string | null;
      }>;
      failedSources: Array<{ id: number }>;
      staleSources: Array<{ id: number }>;
    };
    expect(currentOverview.healthySources.find((source) => source.id === policySource!.id))
      .toMatchObject({
        lastSuccessfulSnapshotAt: recoveredAt.toISOString(),
      });
    expect(currentOverview.failedSources.find((source) => source.id === policySource!.id))
      .toBeUndefined();
    expect(currentOverview.staleSources.find((source) => source.id === policySource!.id))
      .toBeUndefined();
    // Advance only the overview cutoff so the recovered timestamp is exposed in staleSources.
    const overviewClock = vi.spyOn(Date, "now")
      .mockReturnValue(recoveredAt.getTime() + 48 * 60 * 60 * 1000);

    try {
      const [providersResponse, overviewResponse] = await Promise.all([
        fetch(`http://127.0.0.1:${address.port}/admin/providers`),
        fetch(`http://127.0.0.1:${address.port}/admin/overview`),
      ]);
      const overviewPayload = await overviewResponse.text();
      expect(providersResponse.status).toBe(200);
      expect(overviewResponse.status, overviewPayload).toBe(200);

      const providers = await providersResponse.json() as Array<{
        sources: Array<{
          id: number;
          lastError: string | null;
          lastSuccessfulSnapshotAt: string | null;
        }>;
      }>;
      const exposedPolicy = providers
        .flatMap((provider) => provider.sources)
        .find((source) => source.id === policySource!.id);
      expect(exposedPolicy).toMatchObject({
        lastError: null,
        lastSuccessfulSnapshotAt: recoveredAt.toISOString(),
      });

      const overview = JSON.parse(overviewPayload) as {
        failedSources: Array<{ id: number }>;
        staleSources: Array<{
          id: number;
          lastSuccessfulSnapshotAt: string | null;
        }>;
      };
      expect(overview.failedSources.find((source) => source.id === policySource!.id))
        .toBeUndefined();
      expect(overview.staleSources.find((source) => source.id === policySource!.id))
        .toMatchObject({ lastSuccessfulSnapshotAt: recoveredAt.toISOString() });
    } finally {
      overviewClock.mockRestore();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("leaves a scan run running while another worker owns the workspace lock", async () => {
    const lock = await tryAcquireWorkspaceScanLock(concurrencyWorkspaceId);
    expect(lock).not.toBeNull();
    const [run] = await db.insert(vendorWatchScanRunsTable).values({
      workspaceId: concurrencyWorkspaceId,
      status: "running",
      actorUserId: "active-worker",
      startedAt: new Date(Date.now() - 60_000),
    }).returning();

    try {
      expect(await recoverAbandonedScanRuns(concurrencyWorkspaceId)).toEqual([]);
      const [unchanged] = await db
        .select()
        .from(vendorWatchScanRunsTable)
        .where(eq(vendorWatchScanRunsTable.id, run!.id));
      expect(unchanged).toMatchObject({ status: "running", completedAt: null });
    } finally {
      await lock!.release();
    }
  });

  it("does not start a second workspace scan while another worker owns the lock", async () => {
    let releaseFirstFetch!: () => void;
    const firstFetchReleased = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve;
    });
    let firstFetchStarted!: () => void;
    const firstFetchObserved = new Promise<void>((resolve) => {
      firstFetchStarted = resolve;
    });
    const fetcher = vi.fn(async () => {
      firstFetchStarted();
      await firstFetchReleased;
      return new Response(
        "<main><h1>API pricing</h1><p>Pricing, quota, model availability, and service support details.</p></main>",
        { status: 200 },
      );
    });

    const firstScan = runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    await firstFetchObserved;

    await expect(runVendorWatchScan(concurrencyWorkspaceId, fetcher)).rejects.toBeInstanceOf(
      WorkspaceScanInProgressError,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);

    releaseFirstFetch();
    await firstScan;
  });

  it("releases the workspace lock after the scan finishes", async () => {
    const fetcher = vi.fn(async () => new Response(
      "<main><h1>API pricing</h1><p>Pricing, quota, model availability, and service support details.</p></main>",
      { status: 200 },
    ));

    const lock = await tryAcquireWorkspaceScanLock(concurrencyWorkspaceId);
    expect(lock).not.toBeNull();
    await lock!.release();

    const reacquiredLock = await tryAcquireWorkspaceScanLock(concurrencyWorkspaceId);
    expect(reacquiredLock).not.toBeNull();
    await reacquiredLock!.release();

    await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(catalogSourceCount);
  });

  it("persists progress after each source", async () => {
    const progress: Array<{
      sourcesChecked: number;
      changesDetected: number;
      unchanged: number;
      failed: number;
    }> = [];
    const fetcher = vi.fn(async () => new Response(
      "<main><h1>API pricing</h1><p>Pricing, quota, model availability, and service support details.</p></main>",
      { status: 200 },
    ));

    await runVendorWatchScan(concurrencyWorkspaceId, fetcher, {
      onProgress: async (checkpoint) => {
        progress.push(checkpoint);
      },
    });

    expect(progress).toHaveLength(catalogSourceCount);
    expect(progress[0]).toEqual({
      sourcesChecked: 1,
      changesDetected: 0,
      unchanged: 1,
      failed: 0,
    });
    expect(progress.at(-1)).toEqual({
      sourcesChecked: catalogSourceCount,
      changesDetected: 0,
      unchanged: catalogSourceCount,
      failed: 0,
    });
  });

  it("keeps newer progress when checkpoints arrive out of order", async () => {
    const [run] = await db.insert(vendorWatchScanRunsTable).values({
      workspaceId: concurrencyWorkspaceId,
      status: "running",
      actorUserId: "progress-worker",
    }).returning();

    await Promise.all([
      persistVendorWatchScanProgress(concurrencyWorkspaceId, run!.id, {
        sourcesChecked: 5,
        changesDetected: 3,
        unchanged: 1,
        failed: 1,
      }),
      persistVendorWatchScanProgress(concurrencyWorkspaceId, run!.id, {
        sourcesChecked: 2,
        changesDetected: 1,
        unchanged: 4,
        failed: 0,
      }),
    ]);

    const [updated] = await db
      .select()
      .from(vendorWatchScanRunsTable)
      .where(eq(vendorWatchScanRunsTable.id, run!.id));
    expect(updated).toMatchObject({
      sourcesChecked: 5,
      changesDetected: 3,
      unchanged: 4,
      failed: 1,
      status: "running",
    });
  });

  it("does not leave a workspace locked after its owning connection is destroyed", async () => {
    const owner = await pool.connect();
    await owner.query(
      "select pg_advisory_lock(hashtextextended($1, 0::bigint))",
      [`vendor-watch:workspace-scan:${concurrencyWorkspaceId}`],
    );
    owner.release(true);

    const lock = await tryAcquireWorkspaceScanLock(concurrencyWorkspaceId);
    expect(lock).not.toBeNull();
    await lock!.release();
  });

  it("does not fetch a source while a workspace scan already owns its lock", async () => {
    let releaseFirstFetch!: () => void;
    const firstFetchReleased = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve;
    });
    let firstFetchStarted!: () => void;
    const firstFetchObserved = new Promise<void>((resolve) => {
      firstFetchStarted = resolve;
    });
    const fetcher = vi.fn(async () => {
      if (fetcher.mock.calls.length === 1) {
        firstFetchStarted();
        await firstFetchReleased;
      }
      return new Response(
        "<main><h1>API pricing</h1><p>Pricing, quota, model availability, and service support details.</p></main>",
        { status: 200 },
      );
    });

    const scanPromise = runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    await firstFetchObserved;
    const [lockedSource] = await db
      .select({ id: vendorSourcesTable.id, url: vendorSourcesTable.url })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorSourcesTable.url, String(fetcher.mock.calls[0]?.[0])),
      ))
      .limit(1);

    expect(lockedSource).toBeDefined();
    const retry = await retryVendorWatchSource(
      concurrencyWorkspaceId,
      lockedSource!.id,
      fetcher,
    );

    expect(retry).toEqual({ status: "in_progress" });
    expect(fetcher).toHaveBeenCalledTimes(1);

    releaseFirstFetch();
    const scan = await scanPromise;
    expect(scan.sourcesChecked).toBe(catalogSourceCount);
    expect(fetcher).toHaveBeenCalledTimes(catalogSourceCount);
  });
});

describe("lifecycle effective-date extraction", () => {
  it("extracts Anthropic's tentative retirement date from its model status row", () => {
    const sourceRow = [
      "claude-sonnet-4-5-20250929",
      "Deprecated",
      "September 30, 2026",
      "Tentative retirement date: November 30, 2026",
    ].join(" | ");

    expect(extractEffectiveDate(sourceRow)).toBe("2026-11-30");
  });

  it("does not mistake the deprecation date for the retirement date", () => {
    const sourceRow = [
      "Deprecated: September 30, 2026",
      "Tentative retirement date: November 30, 2026",
    ].join(" | ");

    expect(extractEffectiveDate(sourceRow)).toBe("2026-11-30");
  });

  it("extracts the shutdown date when lifecycle table headers are absent from a changed row", () => {
    const sourceRow =
      "Jan 11, 2027 | GPT-5.2, GPT-5.4, and GPT-5.4 mini | Deprecated | Standard processing remains available | Nov 18, 2026";

    expect(extractEffectiveDate(sourceRow)).toBe("2027-01-11");
  });

  it("stores the model ID when a lifecycle source identifies one", async () => {
    const lifecycleSource = providerCatalog
      .find(({ slug }) => slug === "anthropic")!
      .sources.find(({ sourceType }) => sourceType === "lifecycle")!;
    const modelId = "claude-sonnet-4-5-20250929";
    const previousLifecycleContent = `<main><h1>Model lifecycle</h1><p>The Claude model ${modelId} remains available through September 30, 2026.</p></main>`;
    let lifecycleContent = previousLifecycleContent;
    const fetcher: SourceFetcher = async (input) => new Response(
      String(input) === lifecycleSource.url
        ? lifecycleContent
        : "<main><h1>Provider information</h1><p>Official provider documentation remains available.</p></main>",
      { status: 200 },
    );

    await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    lifecycleContent = `<main><h1>Model lifecycle</h1><p>The Claude model ${modelId} is deprecated.</p><p>Tentative retirement date: November 30, 2026.</p></main>`;
    const normalizedBefore = normalizeSourceContent(previousLifecycleContent);
    const normalizedAfter = normalizeSourceContent(lifecycleContent);
    expect(isMeaningfulChange(normalizedBefore, normalizedAfter, "lifecycle")).toBe(true);
    const scan = await runVendorWatchScan(concurrencyWorkspaceId, fetcher);
    expect(scan.results.find(({ url }) => url === lifecycleSource.url)).toMatchObject({
      status: "changed",
    });
    expect(scan.changesDetected).toBe(1);

    const [change] = await db.select({
      modelId: changesTable.modelId,
      afterText: changesTable.afterText,
    }).from(changesTable)
      .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, concurrencyWorkspaceId),
        eq(vendorsTable.slug, "anthropic"),
        eq(changesTable.sourceType, "lifecycle"),
      ));
    expect(change).toEqual(expect.objectContaining({
      modelId,
      afterText: expect.stringContaining(modelId),
    }));
  });
});

describe("provider model ID extraction", () => {
  it("keeps a single explicit model ID from source evidence", () => {
    expect(extractProviderModelId(
      "claude-sonnet-4-5-20250929. Deprecated; retirement follows.",
    )).toBe("claude-sonnet-4-5-20250929");
    expect(extractProviderModelId("Amazon Ergo model ID: amazon.ergo-1.0")).toBe("amazon.ergo-1.0");
    expect(extractProviderModelId(
      "Model IDs: us.amazon.ergo-1.0 and global.amazon.ergo-1.0",
    )).toBe("amazon.ergo-1.0");
    expect(extractProviderModelId("Amazon Ergo-1.0 regional availability changed"))
      .toBe("amazon.ergo-1.0");
  });

  it("leaves generic or multi-model provider changes provider-only", () => {
    expect(extractProviderModelId("General provider pricing and API terms changed")).toBeNull();
    expect(extractProviderModelId("gpt-4o and gemini-2.5-pro have new pricing")).toBeNull();
  });
});

describe("describeSourceFailure", () => {
  it("turns provider and normalization failures into actionable safe messages", () => {
    expect(describeSourceFailure(new Error("Source returned HTTP 503"))).toBe(
      "Provider returned HTTP 503. Verify the source URL and provider availability.",
    );
    expect(
      describeSourceFailure(new Error("Could not normalize an unclosed table: <script>secret</script>")),
    ).toBe(
      "The provider page structure changed and could not be normalized safely. Review the source format.",
    );
    expect(describeSourceFailure(new Error("provider payload: <html>secret</html>"))).toBe(
      "The provider response could not be collected safely. Verify the source URL and provider availability.",
    );
  });

  it("does not rewrite an already-safe failure message", () => {
    const safeMessage =
      "Provider returned HTTP 503. Verify the source URL and provider availability.";
    expect(describeSourceFailure(new Error(safeMessage))).toBe(safeMessage);
  });
});

describe("normalizeSourceContent", () => {
  it("keeps pricing table rows as separate readable blocks", () => {
    const before = normalizeSourceContent(`
      <main>
        <h1>API pricing</h1>
        <table>
          <thead><tr><th>Model</th><th>Input</th><th>Output</th></tr></thead>
          <tbody>
            <tr><td>Model Alpha</td><td>$10 / 1M tokens</td><td>$30 / 1M tokens</td></tr>
            <tr><td>Model Beta</td><td>$5 / 1M tokens</td><td>$15 / 1M tokens</td></tr>
          </tbody>
        </table>
      </main>
    `);

    expect(before).toBe(
      "API pricing\nModel | Input | Output\nModel Alpha | $10 / 1M tokens | $30 / 1M tokens\nModel Beta | $5 / 1M tokens | $15 / 1M tokens",
    );
  });

  it("keeps quota list items and headings as separate blocks without layout noise", () => {
    const normalized = normalizeSourceContent(`
      <nav>Navigation that should not be monitored</nav>
      <article>
        <h2>Quota limits</h2>
        <ul>
          <li>Requests per minute: 500</li>
          <li>Tokens per minute: 100000</li>
        </ul>
      </article>
      <footer>Footer links</footer>
    `);

    expect(normalized).toBe(
      "Quota limits\nRequests per minute: 500\nTokens per minute: 100000",
    );
  });

  it("keeps nested table-cell markup in the same row", () => {
    const normalized = normalizeSourceContent(`
      <article>
        <h1>API pricing</h1>
        <table>
          <tbody>
            <tr>
              <th><span>Model</span></th>
              <th><strong>Input</strong></th>
              <th><em>Output</em></th>
            </tr>
            <tr>
              <td><div class="cell-label"><span>Model Alpha</span></div></td>
              <td><div class="price"><strong>$10</strong> / 1M tokens</div></td>
              <td><span>$30 / 1M tokens</span></td>
            </tr>
          </tbody>
        </table>
      </article>
    `);

    expect(normalized).toBe(
      "API pricing\nModel | Input | Output\nModel Alpha | $10 / 1M tokens | $30 / 1M tokens",
    );
  });

  it("recovers omitted cell and row closes without merging neighboring rows", () => {
    const normalized = normalizeSourceContent(`
      <article>
        <h1>API pricing</h1>
        <table>
          <tr><th>Model<th>Input<th>Output
          <tr><td>Model Alpha<td>$10 / 1M tokens<td>$30 / 1M tokens
          <tr><td>Model Beta<td>$5 / 1M tokens<td>$15 / 1M tokens</table>
      </article>
    `);

    expect(normalized).toBe(
      "API pricing\nModel | Input | Output\nModel Alpha | $10 / 1M tokens | $30 / 1M tokens\nModel Beta | $5 / 1M tokens | $15 / 1M tokens",
    );
  });

  it("keeps mixed header and data cells isolated when row markup is irregular", () => {
    const before = normalizeSourceContent(`
      <main>
        <table>
          <tr><th>Limit</th><td>Standard</td><th>Enterprise</th>
          <tr><td>Requests per minute</td><th>500</th><td>1000</td>
          <tr><td>Tokens per minute</td><td>100000</td><td>200000</td>
        </table>
      </main>
    `);
    const after = before.replace(
      "Requests per minute | 500 | 1000",
      "Requests per minute | 800 | 1000",
    );

    const evidence = changedEvidence(before, after);

    expect(before).toContain("Limit | Standard | Enterprise");
    expect(evidence.beforeText).toContain("Requests per minute | 500 | 1000");
    expect(evidence.afterText).toContain("Requests per minute | 800 | 1000");
    expect(evidence.beforeText).not.toContain("Tokens per minute");
    expect(evidence.afterText).not.toContain("Tokens per minute");
  });

  it("rejects a table whose boundary cannot be normalized safely", () => {
    expect(() =>
      normalizeSourceContent(`
        <article>
          <table><tr><td>Model Alpha<td>$10 / 1M tokens
        </article>
      `),
    ).toThrow("Could not normalize an unclosed table");
  });

  it("rejects cells without row boundaries instead of merging unknown rows", () => {
    expect(() =>
      normalizeSourceContent(`
        <article>
          <table><td>Model Alpha<td>$10 / 1M tokens</table>
        </article>
      `),
    ).toThrow("Could not normalize a table without row boundaries");
  });

  it("keeps definition-list entries separate through nested layout markup", () => {
    const before = normalizeSourceContent(`
      <article>
        <h2>Model lifecycle</h2>
        <dl>
          <dt><code>Model Alpha</code></dt>
          <dd><div class="description"><span>Retires on January 1, 2027.</span></div></dd>
          <dt><code>Model Beta</code></dt>
          <dd>Remains available.</dd>
        </dl>
      </article>
    `);
    const after = normalizeSourceContent(`
      <article>
        <h2>Model lifecycle</h2>
        <dl class="stacked">
          <dt><span><code>Model Alpha</code></span></dt>
          <dd><section><strong>Retires on March 1, 2027.</strong></section></dd>
          <dt><code>Model Beta</code></dt>
          <dd>Remains available.</dd>
        </dl>
      </article>
    `);

    expect(before).toBe(
      "Model lifecycle\nModel Alpha\nRetires on January 1, 2027.\nModel Beta\nRemains available.",
    );
    expect(after).toBe(
      "Model lifecycle\nModel Alpha\nRetires on March 1, 2027.\nModel Beta\nRemains available.",
    );
  });

  it("preserves SDK code examples with their language and removes rendering controls", () => {
    const normalized = normalizeSourceContent(`
      <article>
        <h2>Retry configuration</h2>
        <p>Configure retries on the client.</p>
        <pre data-language="python"><code><span class="line-number">1</span><span>client = OpenAI(max_retries=0)</span>
<span class="line-number">2</span><span>client.responses.create(model="gpt-6.2")</span></code><button>Copy code</button></pre>
        <pre><code class="language-ruby">client = OpenAI::Client.new(max_retries: 0)
client.responses.create(model: "gpt-6.2")</code><button>Copied!</button></pre>
      </article>
    `);

    expect(normalized).toContain(
      "Code example (python):\n```python\nclient = OpenAI(max_retries=0)\nclient.responses.create(model=\"gpt-6.2\")\n```",
    );
    expect(normalized).toContain(
      "Code example (ruby):\n```ruby\nclient = OpenAI::Client.new(max_retries: 0)\nclient.responses.create(model: \"gpt-6.2\")\n```",
    );
    expect(normalized).not.toContain("Copy code");
    expect(normalized).not.toContain("Copied!");
    expect(normalized).not.toContain("line-number");
  });

  it("keeps changed language-specific SDK examples isolated in the comparison", () => {
    const before = normalizeSourceContent(`
      <article>
        <p>OpenAI's client libraries support retry configuration.</p>
        <pre data-language="python"><code>client = OpenAI(max_retries=2)</code></pre>
        <pre data-language="ruby"><code>client = OpenAI::Client.new(max_retries: 2)</code></pre>
      </article>
    `);
    const after = normalizeSourceContent(`
      <article>
        <p>OpenAI's client libraries support retry configuration.</p>
        <pre data-language="python"><code>client = OpenAI(max_retries=0)</code></pre>
        <pre data-language="ruby"><code>client = OpenAI::Client.new(max_retries: 2)</code></pre>
      </article>
    `);

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain("Code example (python)");
    expect(evidence.afterText).toContain("Code example (python)");
    expect(evidence.beforeText).toContain("max_retries=2");
    expect(evidence.afterText).toContain("max_retries=0");
    expect(evidence.beforeText).not.toContain("ruby");
    expect(evidence.afterText).not.toContain("ruby");
  });

  it("decodes encoded markup without treating tags as provider evidence", () => {
    const before = normalizeSourceContent(`
      <main>
        &lt;h2&gt;Quota limits&lt;/h2&gt;
        &lt;ul&gt;
          &lt;li&gt;&lt;span&gt;Requests per minute: 500&lt;/span&gt;&lt;/li&gt;
          &lt;li&gt;Tokens per minute: 100000&lt;/li&gt;
        &lt;/ul&gt;
      </main>
    `);
    const after = normalizeSourceContent(`
      <main>
        &lt;h2&gt;Quota limits&lt;/h2&gt;
        &lt;ul class=&quot;compact&quot;&gt;
          &lt;li&gt;&lt;div class=&quot;value&quot;&gt;Requests per minute: 800&lt;/div&gt;&lt;/li&gt;
          &lt;li&gt;Tokens per minute: 100000&lt;/li&gt;
        &lt;/ul&gt;
      </main>
    `);

    expect(before).toBe(
      "Quota limits\nRequests per minute: 500\nTokens per minute: 100000",
    );
    expect(after).toBe(
      "Quota limits\nRequests per minute: 800\nTokens per minute: 100000",
    );
  });
});

describe("changedEvidence", () => {
  it("keeps long evidence excerpts within word boundaries and marks truncation", () => {
    const prefix = "Stable provider documentation. ".repeat(40);
    const suffix = "Remaining quota reference material. ".repeat(180);
    const before = `${prefix}billing policy was automatic. ${suffix}`;
    const after = `${prefix}billing policy now supports opt out. ${suffix}`;

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText.startsWith("…")).toBe(true);
    expect(evidence.afterText.startsWith("…")).toBe(true);
    expect(evidence.beforeText.endsWith("…")).toBe(true);
    expect(evidence.afterText.endsWith("…")).toBe(true);
    expect(evidence.beforeText.length).toBeLessThanOrEqual(4_000);
    expect(evidence.afterText.length).toBeLessThanOrEqual(4_000);
    expect(evidence.beforeText).toContain("billing policy was automatic.");
    expect(evidence.afterText).toContain("billing policy now supports opt out.");
    expect(evidence.beforeText.slice(1)).toMatch(/^[A-Za-z]/);
  });

  it("centers evidence on an inserted section", () => {
    const before = "Overview. Pricing remains usage based. Regional support is unchanged.";
    const after =
      "Overview. Pricing remains usage based. New quota limits apply at 500 requests per minute. Regional support is unchanged.";

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).not.toBe("(No previous content was captured.)");
    expect(evidence.beforeText).toContain("Pricing remains usage based.");
    expect(evidence.beforeText).toContain("Regional support is unchanged.");
    expect(evidence.afterText).toContain(
      "New quota limits apply at 500 requests per minute.",
    );
    expect(evidence.afterText).not.toContain("Overview.");
  });

  it("uses neighboring sentences for the after evidence when a section is deleted", () => {
    const before =
      "Overview. Pricing remains usage based. Legacy model access ends on January 1, 2027. Regional support is unchanged.";
    const after = "Overview. Pricing remains usage based. Regional support is unchanged.";

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain(
      "Legacy model access ends on January 1, 2027.",
    );
    expect(evidence.afterText).not.toBe("(The source is now empty.)");
    expect(evidence.afterText).toContain("Pricing remains usage based.");
    expect(evidence.afterText).toContain("Regional support is unchanged.");
  });

  it("does not treat reordered boilerplate as changed evidence", () => {
    const before =
      "Documentation home. Legal terms apply. Pricing is $10 per million tokens. Contact support for help.";
    const after =
      "Contact support for help. Documentation home. Pricing is $12 per million tokens. Legal terms apply.";

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain("Pricing is $10 per million tokens.");
    expect(evidence.afterText).toContain("Pricing is $12 per million tokens.");
    expect(evidence.beforeText.match(/Documentation home\./g) ?? []).toHaveLength(0);
    expect(evidence.afterText.match(/Documentation home\./g) ?? []).toHaveLength(0);
    expect(evidence.beforeText.match(/Contact support for help\./g) ?? []).toHaveLength(0);
    expect(evidence.afterText.match(/Contact support for help\./g) ?? []).toHaveLength(0);
  });

  it("keeps long URLs intact while focusing availability changes", () => {
    const url =
      "https://docs.example.com/platform/reference/models/availability?region=us-east-1&model=provider-model-version-2026-09-12";
    const before = `At ${url}, the model is available in two regions.`;
    const after = `At ${url}, the model is available in five regions.`;

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain(url);
    expect(evidence.afterText).toContain(url);
    expect(evidence.beforeText).toContain("available in two regions");
    expect(evidence.afterText).toContain("available in five regions");
  });

  it("omits large unchanged context around a lifecycle change", () => {
    const leading = Array.from(
      { length: 100 },
      (_, index) => `Stable introduction sentence ${index}.`,
    ).join(" ");
    const trailing = Array.from(
      { length: 100 },
      (_, index) => `Stable appendix sentence ${index}.`,
    ).join(" ");
    const before = `${leading} Model Alpha retires on January 1, 2027. ${trailing}`;
    const after = `${leading} Model Alpha retires on March 1, 2027. ${trailing}`;

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain(
      "Model Alpha retires on January 1, 2027.",
    );
    expect(evidence.afterText).toContain(
      "Model Alpha retires on March 1, 2027.",
    );
    expect(evidence.beforeText).not.toContain("Stable introduction sentence 0.");
    expect(evidence.afterText).not.toContain("Stable appendix sentence 99.");
    expect(evidence.beforeText.length).toBeLessThan(500);
    expect(evidence.afterText.length).toBeLessThan(500);
  });

  it("keeps a changed sentence when the preceding sentence exceeds the evidence limit", () => {
    const oversizedContext = `${"unchanged context ".repeat(300)}.`;
    const before = `${oversizedContext} Pricing is $10 per million tokens. Stable ending.`;
    const after = `${oversizedContext} Pricing is $12 per million tokens. Stable ending.`;

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain("Pricing is $10 per million tokens.");
    expect(evidence.afterText).toContain("Pricing is $12 per million tokens.");
    expect(evidence.beforeText.length).toBeLessThanOrEqual(4_000);
    expect(evidence.afterText.length).toBeLessThanOrEqual(4_000);
  });

  it("keeps multiple distant changed sentences in the evidence", () => {
    const stableMiddle = Array.from(
      { length: 150 },
      (_, index) => `Stable middle sentence ${index}.`,
    ).join(" ");
    const before =
      `Pricing is $10 per million tokens. ${stableMiddle} Model Alpha retires on January 1, 2027.`;
    const after =
      `Pricing is $12 per million tokens. ${stableMiddle} Model Alpha retires on March 1, 2027.`;

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain("Pricing is $10 per million tokens.");
    expect(evidence.beforeText).toContain(
      "Model Alpha retires on January 1, 2027.",
    );
    expect(evidence.afterText).toContain("Pricing is $12 per million tokens.");
    expect(evidence.afterText).toContain(
      "Model Alpha retires on March 1, 2027.",
    );
    expect(evidence.beforeText).not.toContain("Stable middle sentence 75.");
    expect(evidence.afterText).not.toContain("Stable middle sentence 75.");
  });

  it("focuses a pricing-table change on the changed row", () => {
    const before = normalizeSourceContent(`
      <article>
        <h1>API pricing</h1>
        <table>
          <tr><th>Model</th><th>Input</th><th>Output</th></tr>
          <tr><td>Model Alpha</td><td>$10 / 1M tokens</td><td>$30 / 1M tokens</td></tr>
          <tr><td>Model Beta</td><td>$5 / 1M tokens</td><td>$15 / 1M tokens</td></tr>
        </table>
      </article>
    `);
    const after = before.replace(
      "Model Alpha | $10 / 1M tokens | $30 / 1M tokens",
      "Model Alpha | $12 / 1M tokens | $36 / 1M tokens",
    );

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain(
      "Model Alpha | $10 / 1M tokens | $30 / 1M tokens",
    );
    expect(evidence.afterText).toContain(
      "Model Alpha | $12 / 1M tokens | $36 / 1M tokens",
    );
    expect(evidence.beforeText).not.toContain("Model Beta");
    expect(evidence.afterText).not.toContain("Model Beta");
    expect(evidence.beforeText).not.toContain("API pricing");
  });

  it("focuses a quota-list change on the changed item", () => {
    const before = normalizeSourceContent(`
      <main>
        <h2>Quota limits</h2>
        <ul>
          <li>Requests per minute: 500</li>
          <li>Tokens per minute: 100000</li>
          <li>Concurrent jobs: 10</li>
        </ul>
      </main>
    `);
    const after = before.replace(
      "Requests per minute: 500",
      "Requests per minute: 800",
    );

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain("Requests per minute: 500");
    expect(evidence.afterText).toContain("Requests per minute: 800");
    expect(evidence.beforeText).not.toContain("Tokens per minute");
    expect(evidence.afterText).not.toContain("Tokens per minute");
    expect(evidence.beforeText).not.toContain("Quota limits");
  });

  it("focuses a nested table change on one changed row", () => {
    const before = normalizeSourceContent(`
      <article>
        <table>
          <tr><th><span>Model</span></th><th>Input</th></tr>
          <tr><td><div><strong>Model Alpha</strong></div></td><td><span>$10 / 1M tokens</span></td></tr>
          <tr><td><div>Model Beta</div></td><td>$5 / 1M tokens</td></tr>
        </table>
      </article>
    `);
    const after = normalizeSourceContent(`
      <article>
        <table class="compact">
          <tr><th><strong>Model</strong></th><th><em>Input</em></th></tr>
          <tr><td><section><strong>Model Alpha</strong></section></td><td><div>$12 / 1M tokens</div></td></tr>
          <tr><td><div>Model Beta</div></td><td>$5 / 1M tokens</td></tr>
        </table>
      </article>
    `);

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain(
      "Model Alpha | $10 / 1M tokens",
    );
    expect(evidence.afterText).toContain(
      "Model Alpha | $12 / 1M tokens",
    );
    expect(evidence.beforeText).not.toContain("Model Beta");
    expect(evidence.afterText).not.toContain("Model Beta");
    expect(evidence.beforeText).not.toContain("Model | Input");
    expect(evidence.afterText).not.toContain("Model | Input");
  });

  it("keeps a changed row isolated when cells and rows omit closing tags", () => {
    const before = normalizeSourceContent(`
      <article>
        <table>
          <tr><th>Model<th>Input
          <tr><td>Model Alpha<td>$10 / 1M tokens
          <tr><td>Model Beta<td>$5 / 1M tokens</table>
      </article>
    `);
    const after = before.replace(
      "Model Alpha | $10 / 1M tokens",
      "Model Alpha | $12 / 1M tokens",
    );

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain("Model Alpha | $10 / 1M tokens");
    expect(evidence.afterText).toContain("Model Alpha | $12 / 1M tokens");
    expect(evidence.beforeText).not.toContain("Model Beta");
    expect(evidence.afterText).not.toContain("Model Beta");
    expect(evidence.beforeText).not.toContain("Model | Input");
    expect(evidence.afterText).not.toContain("Model | Input");
  });

  it("focuses a definition-list change on one changed entry", () => {
    const before = normalizeSourceContent(`
      <dl>
        <dt><code>Standard tier</code></dt>
        <dd><div>500 requests per minute.</div></dd>
        <dt><code>Enterprise tier</code></dt>
        <dd>5,000 requests per minute.</dd>
      </dl>
    `);
    const after = normalizeSourceContent(`
      <dl class="definitions">
        <dt><span><code>Standard tier</code></span></dt>
        <dd><section><strong>800 requests per minute.</strong></section></dd>
        <dt><code>Enterprise tier</code></dt>
        <dd>5,000 requests per minute.</dd>
      </dl>
    `);

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain("500 requests per minute.");
    expect(evidence.afterText).toContain("800 requests per minute.");
    expect(evidence.beforeText).not.toContain("Enterprise tier");
    expect(evidence.afterText).not.toContain("Enterprise tier");
  });

  it("does not let a long punctuation-free list item crowd out a changed item", () => {
    const unchangedItems = Array.from(
      { length: 80 },
      (_, index) => `<li>Stable quota category ${index} with unchanged allocation details</li>`,
    ).join("");
    const before = normalizeSourceContent(`
      <article>
        <h2>Quota limits</h2>
        <ul>
          ${unchangedItems}
          <li>Requests per minute: 500 for the standard API tier</li>
        </ul>
      </article>
    `);
    const after = before.replace(
      "Requests per minute: 500 for the standard API tier",
      "Requests per minute: 800 for the standard API tier",
    );

    const evidence = changedEvidence(before, after);

    expect(evidence.beforeText).toContain(
      "Requests per minute: 500 for the standard API tier",
    );
    expect(evidence.afterText).toContain(
      "Requests per minute: 800 for the standard API tier",
    );
    expect(evidence.beforeText).not.toContain("Stable quota category 0");
    expect(evidence.afterText).not.toContain("Stable quota category 79");
  });
});

describe("isMeaningfulChange", () => {
  it.each([
    ["Pricing is $10 per million tokens.", "Pricing is $12 per million tokens."],
    ["The API quota is 500 requests per minute.", "The API quota is 800 requests per minute."],
    ["Model Alpha retires on January 1, 2027.", "Model Alpha retires on March 1, 2027."],
    ["The service is available in two regions.", "The service is available in five regions."],
  ])("detects meaningful provider changes", (before, after) => {
    expect(isMeaningfulChange(before, after)).toBe(true);
  });

  it("ignores a pure sentence reorder", () => {
    const before =
      "Documentation home. Legal terms apply to this service. Contact support for API help.";
    const after =
      "Contact support for API help. Documentation home. Legal terms apply to this service.";

    expect(isMeaningfulChange(before, after)).toBe(false);
  });
});