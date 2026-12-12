import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  pool,
  changesTable,
  sourceSnapshotsTable,
  vendorSourcesTable,
  vendorsTable,
  vendorWatchScanRunsTable,
  vendorStatusIncidentsTable,
  servicesTable,
  serviceVendorDependenciesTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  type SecurityAdvisoryEvidence,
  type Vendor,
} from "@workspace/db";
import { logger } from "./logger";
import { analyzeChange } from "./vendor-watch-analysis";
import { extractEffectiveDate } from "./vendor-watch-lifecycle";
import { getActiveWorkspaceIds } from "./vendor-watch-workspaces";
import { getWorkspaceEntitlements } from "./vendor-watch-entitlements";
import {
  normalizeProviderModelId,
  providerModelIdsIn,
} from "./vendor-watch-model-identifiers";
import {
  getWorkspaceProviderScanCoverage,
  type WorkspaceProviderScanCoverage,
} from "./vendor-watch-scan-coverage";
import { assertOfficialPolicyResponse, officialPolicySources, policyDocumentHtml } from "./vendor-watch-policy-sources";
import {
  isProviderStatusSourceType,
  parseProviderStatusFeed,
  providerIncidentHasMeaningfulUpdate,
  type NormalizedProviderIncident,
} from "./vendor-watch-status";
import {
  advisoryRevision,
  AWS_SECURITY_BULLETIN_ARCHIVE_DIRECTORY_ID,
  AWS_SECURITY_BULLETIN_ARCHIVE_PAGE_SIZE,
  hasExplicitAwsAiProductEvidence,
  parseAwsSecurityBulletinArchiveDetail,
  parseAwsSecurityBulletinArchivePage,
  parseSecurityAdvisoryFeed,
  resolveAdvisoryApplicability,
  type NormalizedSecurityAdvisory,
  type AwsSecurityBulletinArchiveRecord,
} from "./vendor-watch-security-advisories";

export { extractEffectiveDate } from "./vendor-watch-lifecycle";

export const providerCatalog = [
  {
    name: "OpenAI",
    slug: "openai",
    category: "Model platform",
    description: "API pricing, lifecycle, and official usage policies. No verified dedicated public security-advisory feed.",
    accent: "#5b8def",
    sources: [
      {
        name: "OpenAI API pricing",
        url: "https://developers.openai.com/api/docs/pricing",
        sourceType: "pricing",
      },
      {
        name: "OpenAI API deprecations",
        url: "https://platform.openai.com/docs/deprecations",
        sourceType: "lifecycle",
      },
      {
        name: "OpenAI API changelog",
        url: "https://developers.openai.com/api/docs/changelog",
        sourceType: "release",
      },
      {
        name: "OpenAI API rate limits",
        url: "https://developers.openai.com/api/docs/guides/rate-limits",
        sourceType: "limits",
      },
      ...officialPolicySources.openai,
      {
        name: "OpenAI service status",
        url: "https://status.openai.com/api/v2/incidents.json",
        sourceType: "statuspage_incidents",
      },
    ],
  },
  {
    name: "Anthropic",
    slug: "anthropic",
    category: "Model platform",
    description: "Claude API pricing, announcements, and official usage policy. No verified dedicated public security-advisory feed.",
    accent: "#c27a4b",
    sources: [
      {
        name: "Anthropic API pricing",
        url: "https://docs.anthropic.com/en/docs/about-claude/pricing",
        sourceType: "pricing",
      },
      {
        name: "Anthropic news",
        url: "https://www.anthropic.com/news",
        sourceType: "release",
      },
      {
        name: "Anthropic model deprecations",
        url: "https://platform.claude.com/docs/en/about-claude/model-deprecations",
        sourceType: "lifecycle",
      },
      {
        name: "Anthropic API rate limits",
        url: "https://platform.claude.com/docs/en/api/rate-limits",
        sourceType: "limits",
        timeoutMs: 30_000,
      },
      ...officialPolicySources.anthropic,
      {
        name: "Anthropic service status",
        url: "https://status.claude.com/api/v2/incidents.json",
        sourceType: "statuspage_incidents",
      },
      {
        name: "Anthropic planned maintenance",
        url: "https://status.claude.com/api/v2/scheduled-maintenances.json",
        sourceType: "statuspage_maintenance",
      },
    ],
  },
  {
    name: "Google Cloud",
    slug: "google-cloud",
    category: "Cloud AI platform",
    description: "Vertex AI pricing, release notes, official policies, and dedicated AI security bulletins.",
    accent: "#4f86c5",
    sources: [
      {
        name: "Vertex AI generative AI pricing",
        url: "https://cloud.google.com/vertex-ai/generative-ai/pricing?hl=en",
        sourceType: "pricing",
      },
      {
        name: "Vertex AI release notes",
        url: "https://cloud.google.com/vertex-ai/docs/release-notes?hl=en",
        sourceType: "release",
      },
      {
        name: "Google Cloud AI model lifecycle",
        url: "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/model-versions?hl=en",
        sourceType: "lifecycle",
      },
      {
        name: "Google Cloud AI quotas",
        url: "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/quotas?hl=en",
        sourceType: "limits",
      },
      ...officialPolicySources.googleCloud,
      {
        name: "Google Cloud AI security bulletins",
        url: "https://cloud.google.com/feeds/generative-ai-on-vertex-ai-security-bulletins.xml",
        sourceType: "google_cloud_security_advisories",
      },
      {
        name: "Google Cloud service status",
        url: "https://status.cloud.google.com/incidents.json",
        sourceType: "google_cloud_incidents",
      },
    ],
  },
  {
    name: "AWS Bedrock",
    slug: "aws-bedrock",
    category: "Cloud AI platform",
    description: "Bedrock pricing, service updates, official policies, and AI-product-filtered AWS security bulletins.",
    accent: "#d47a2c",
    sources: [
      {
        name: "Amazon Bedrock pricing",
        url: "https://aws.amazon.com/bedrock/pricing/",
        sourceType: "pricing",
      },
      {
        name: "Amazon Bedrock documentation updates",
        url: "https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock-ug-doc-history.html",
        sourceType: "release",
      },
      {
        name: "Amazon Bedrock model lifecycle",
        url: "https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle.html",
        sourceType: "lifecycle",
      },
      {
        name: "Amazon Ergo-1.0 model card",
        url: "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html",
        sourceType: "release",
      },
      {
        name: "Amazon Bedrock quotas",
        url: "https://docs.aws.amazon.com/bedrock/latest/userguide/quotas.html",
        sourceType: "limits",
      },
      ...officialPolicySources.awsBedrock,
      {
        name: "AWS security bulletins",
        url: "https://aws.amazon.com/security/security-bulletins/rss/feed/",
        sourceType: "aws_security_advisories",
      },
      {
        name: "AWS security bulletin archive",
        url: "https://aws.amazon.com/api/dirs/items/search",
        sourceType: "aws_security_advisories_archive",
      },
      {
        name: "AWS service status",
        url: "https://status.aws.amazon.com/rss/all.rss",
        sourceType: "aws_status_rss",
      },
    ],
  },
  {
    name: "Azure OpenAI",
    slug: "azure-openai",
    category: "Cloud AI platform",
    description: "Azure OpenAI quotas, service announcements, and Microsoft AI Code of Conduct. Security bulletins are filtered by named AI product.",
    accent: "#3876a8",
    sources: [
      {
        name: "Azure OpenAI quotas and limits",
        url: "https://learn.microsoft.com/en-us/azure/ai-services/openai/quotas-limits",
        sourceType: "limits",
      },
      {
        name: "Azure OpenAI what's new",
        url: "https://learn.microsoft.com/en-us/azure/ai-services/openai/whats-new",
        sourceType: "release",
      },
      {
        name: "Azure OpenAI model retirements",
        url: "https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirements",
        sourceType: "lifecycle",
      },
      {
        name: "Azure OpenAI pricing",
        url: "https://azure.microsoft.com/en-us/pricing/details/azure-openai/",
        sourceType: "pricing",
      },
      ...officialPolicySources.azureOpenai,
      {
        name: "Microsoft AI security advisories",
        url: "https://api.msrc.microsoft.com/update-guide/rss",
        sourceType: "microsoft_security_advisories",
      },
      {
        name: "Microsoft Azure service status",
        url: "https://status.azure.com/en-us/status/feed/",
        sourceType: "azure_status_rss",
      },
    ],
  },
] as const;

export const retiredProviderCatalogSources = [
  { vendorSlug: "aws-bedrock", name: "AWS machine learning updates" },
] as const;

export const DEFAULT_SOURCE_REQUEST_TIMEOUT_MS = 15_000;

export function sourceRequestTimeoutMs(
  vendorSlug: string,
  sourceName: string,
  sourceUrl: string,
): number {
  const source = providerCatalog
    .find((provider) => provider.slug === vendorSlug)
    ?.sources.find((candidate) => candidate.name === sourceName && candidate.url === sourceUrl);
  return source && "timeoutMs" in source && typeof source.timeoutMs === "number"
    ? source.timeoutMs
    : DEFAULT_SOURCE_REQUEST_TIMEOUT_MS;
}

const MAX_SOURCE_CONTENT_LENGTH = 2_000_000;
const MAX_EVIDENCE_LENGTH = 4_000;
const DEFAULT_SCAN_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const NORMALIZATION_VERSION = 6;
const OPENAI_POLICY_ACCESS_FAILURE =
  "OpenAI's official Usage Policies source returned HTTP 403 to the scheduled collector. Policy coverage is unavailable. Ask OpenAI for an approved collection path or configure a provider-documented public endpoint; keep this source flagged until substantive policy content is retrieved.";

export function describeSourceFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const httpStatus = message.match(/^Source returned HTTP (\d{3})$/)?.[1];

  if (
    message === OPENAI_POLICY_ACCESS_FAILURE ||
    /^Provider returned HTTP \d{3}\. Verify the source URL and provider availability\.$/.test(
      message,
    ) ||
    message === "No readable content was found. Verify the source URL and provider page format." ||
    message === "The provider page structure changed and could not be normalized safely. Review the source format." ||
    message === "The source request timed out. Verify provider availability and try the next scan." ||
    message === "The provider response could not be collected safely. Verify the source URL and provider availability."
  ) {
    return message;
  }
  if (httpStatus) {
    return `Provider returned HTTP ${httpStatus}. Verify the source URL and provider availability.`;
  }
  if (message === "Source returned no readable content") {
    return "No readable content was found. Verify the source URL and provider page format.";
  }
  if (message.startsWith("Could not normalize")) {
    return "The provider page structure changed and could not be normalized safely. Review the source format.";
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return "The source request timed out. Verify provider availability and try the next scan.";
  }

  return "The provider response could not be collected safely. Verify the source URL and provider availability.";
}

export type SourceFetcher = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type ScanSourceResult = {
  sourceId: number;
  vendorSlug: string;
  sourceName: string;
  url: string;
  status: "baseline" | "unchanged" | "changed" | "failed" | "in_progress" | "disabled";
  changeId?: number;
  error?: string;
};

export type ScanResult = {
  startedAt: Date;
  completedAt: Date;
  sourcesChecked: number;
  changesDetected: number;
  unchanged: number;
  failed: number;
  results: ScanSourceResult[];
};

export type ScanProgress = Pick<
  ScanResult,
  "sourcesChecked" | "changesDetected" | "unchanged" | "failed"
>;

export type WorkspaceScanLock = {
  release: () => Promise<void>;
};

export const ABANDONED_SCAN_RUN_ERROR =
  "Scan was abandoned because its worker stopped before completing.";

export class WorkspaceScanInProgressError extends Error {
  constructor(public readonly workspaceId: string) {
    super("A Vendors Eye scan is already running");
    this.name = "WorkspaceScanInProgressError";
  }
}

// Keep this lock on a dedicated pool session for the full scan. PostgreSQL
// releases session advisory locks when a worker or its connection disappears.
export async function tryAcquireWorkspaceScanLock(
  workspaceId: string,
): Promise<WorkspaceScanLock | null> {
  const client = await pool.connect();
  const lockKey = `vendor-watch:workspace-scan:${workspaceId}`;

  try {
    const result = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(hashtextextended($1, 0::bigint)) as locked",
      [lockKey],
    );
    if (!result.rows[0]?.locked) {
      client.release();
      return null;
    }

    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        try {
          await client.query(
            "select pg_advisory_unlock(hashtextextended($1, 0::bigint))",
            [lockKey],
          );
          client.release();
        } catch (error) {
          // Destroy a broken session rather than returning it to the pool with
          // an unknown lock state. Closing the session also releases the lock.
          client.release(true);
          logger.warn({ err: error, workspaceId }, "Could not release workspace scan lock cleanly");
        }
      },
    };
  } catch (error) {
    client.release(true);
    throw error;
  }
}

export async function recoverAbandonedScanRuns(
  workspaceId: string,
  options: { lock?: WorkspaceScanLock } = {},
): Promise<Array<typeof vendorWatchScanRunsTable.$inferSelect>> {
  const ownsLock = !options.lock;
  const lock = options.lock ?? await tryAcquireWorkspaceScanLock(workspaceId);
  if (!lock) return [];

  try {
    return await db
      .update(vendorWatchScanRunsTable)
      .set({
        status: "abandoned",
        error: ABANDONED_SCAN_RUN_ERROR,
        completedAt: new Date(),
      })
      .where(and(
        eq(vendorWatchScanRunsTable.workspaceId, workspaceId),
        eq(vendorWatchScanRunsTable.status, "running"),
      ))
      .returning();
  } finally {
    if (ownsLock) await lock.release();
  }
}

export async function persistVendorWatchScanProgress(
  workspaceId: string,
  runId: number,
  progress: ScanProgress,
): Promise<typeof vendorWatchScanRunsTable.$inferSelect | undefined> {
  const [updated] = await db
    .update(vendorWatchScanRunsTable)
    .set({
      // A delayed checkpoint must not make a run appear to have gone
      // backwards after a newer checkpoint has already committed.
      sourcesChecked: sql`greatest(${vendorWatchScanRunsTable.sourcesChecked}, ${progress.sourcesChecked})`,
      changesDetected: sql`greatest(${vendorWatchScanRunsTable.changesDetected}, ${progress.changesDetected})`,
      unchanged: sql`greatest(${vendorWatchScanRunsTable.unchanged}, ${progress.unchanged})`,
      failed: sql`greatest(${vendorWatchScanRunsTable.failed}, ${progress.failed})`,
    })
    .where(and(
      eq(vendorWatchScanRunsTable.id, runId),
      eq(vendorWatchScanRunsTable.workspaceId, workspaceId),
      eq(vendorWatchScanRunsTable.status, "running"),
    ))
    .returning();

  return updated;
}

export function startInitialWorkspaceScan(
  workspaceId: string,
  fetcher?: SourceFetcher,
): void {
  setImmediate(() => {
    void runInitialWorkspaceScan(workspaceId, fetcher);
  });
}

async function runInitialWorkspaceScan(
  workspaceId: string,
  fetcher?: SourceFetcher,
): Promise<void> {
  let lock: WorkspaceScanLock | null;
  try {
    lock = await tryAcquireWorkspaceScanLock(workspaceId);
  } catch (error) {
    logger.error({ err: error, workspaceId }, "Could not start initial vendor scan");
    return;
  }

  if (!lock) {
    logger.info({ workspaceId }, "Skipping initial vendor scan because a workspace scan is already running");
    return;
  }

  let run: typeof vendorWatchScanRunsTable.$inferSelect | undefined;
  try {
    await recoverAbandonedScanRuns(workspaceId, { lock });
    [run] = await db.insert(vendorWatchScanRunsTable)
      .values({ workspaceId, status: "running", actorUserId: null })
      .returning();
    if (!run) throw new Error("Could not create initial Vendors Eye scan run");

    const scanRunId = run.id;
    const result = await runVendorWatchScan(workspaceId, fetcher, {
      lock,
      onCoverage: (coverage) => persistVendorWatchScanCoverage(workspaceId, scanRunId, coverage),
      onProgress: async (progress) => {
        const updated = await persistVendorWatchScanProgress(workspaceId, scanRunId, progress);
        if (!updated) throw new Error("Initial Vendors Eye scan run is no longer active");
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
      eq(vendorWatchScanRunsTable.id, run.id),
      eq(vendorWatchScanRunsTable.workspaceId, workspaceId),
      eq(vendorWatchScanRunsTable.status, "running"),
    )).returning();
    if (!completed) throw new Error("Could not complete initial Vendors Eye scan run");
    logger.info(
      { workspaceId, runId: run.id, sourcesChecked: result.sourcesChecked, failed: result.failed },
      "Initial vendor scan completed",
    );
  } catch (error) {
    if (run) {
      try {
        const message = error instanceof Error
          ? error.message.replace(/\s+/g, " ").trim().slice(0, 300)
          : "Vendors Eye scan failed";
        await db.update(vendorWatchScanRunsTable).set({
          status: "failed",
          error: message,
          completedAt: new Date(),
        }).where(and(
          eq(vendorWatchScanRunsTable.id, run.id),
          eq(vendorWatchScanRunsTable.workspaceId, workspaceId),
          eq(vendorWatchScanRunsTable.status, "running"),
        ));
      } catch (persistError) {
        logger.error({ err: persistError, workspaceId, runId: run.id }, "Could not record initial vendor scan failure");
      }
    }
    logger.error({ err: error, workspaceId, runId: run?.id }, "Initial vendor scan failed");
  } finally {
    await lock.release();
  }
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (match, code: string) => {
      const codePoint = Number.parseInt(code, 10);
      return codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint)
        : match;
    })
    .replace(/&#x([0-9a-f]+);/gi, (match, code: string) => {
      const codePoint = Number.parseInt(code, 16);
      return codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint)
        : match;
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

type CodeExample = {
  language: string;
  source: string;
};

const codeExampleSlotPattern = /\uE000VE_CODE_EXAMPLE_SLOT_(\d+)\uE001/g;

function readHtmlAttribute(attributes: string, name: string): string | null {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return attributes.match(
    new RegExp(`\\b${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"),
  )?.slice(1).find((value) => value !== undefined) ?? null;
}

function codeExampleLanguage(attributes: string, codeMarkup: string): string {
  const codeAttributes = codeMarkup.match(/<code\b([^>]*)>/i)?.[1] ?? "";
  const combinedAttributes = `${attributes} ${codeAttributes}`;
  const explicitLanguage = readHtmlAttribute(combinedAttributes, "data-language") ??
    readHtmlAttribute(combinedAttributes, "data-lang") ??
    readHtmlAttribute(combinedAttributes, "lang");
  const classLanguage = combinedAttributes.match(
    /\b(?:language|lang|source)-([a-z0-9_+#.-]+)/i,
  )?.[1];
  const language = (explicitLanguage ?? classLanguage ?? "unknown")
    .replace(/[^a-z0-9_+#.-]/gi, "")
    .slice(0, 32);
  return language ? language.toLocaleLowerCase("en-US") : "unknown";
}

function extractCodeExampleMarkup(rawContent: string): {
  content: string;
  examples: CodeExample[];
} {
  const examples: CodeExample[] = [];
  const content = rawContent.replace(
    /<pre\b([^>]*)>([\s\S]*?)<\/pre\s*>/gi,
    (_match, attributes: string, markup: string) => {
      const language = codeExampleLanguage(attributes, markup);
      const source = decodeEntities(
        markup
          .replace(/<button\b[^>]*>[\s\S]*?<\/button\s*>/gi, "")
          .replace(
            /<span\b([^>]*)>[\s\S]*?<\/span\s*>/gi,
            (span, spanAttributes: string) =>
              /\b(?:line[-_ ]?number|gutter|copy[-_ ]?button)\b/i.test(spanAttributes)
                ? ""
                : span.replace(/^<span\b[^>]*>|<\/span\s*>$/gi, ""),
          )
          .replace(/<br\b[^>]*\/?>/gi, "\n")
          .replace(/<\/?(?:code|div|p|span)\b[^>]*>/gi, "")
          .replace(/<\/?[A-Za-z][^>]*>/g, ""),
      )
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .filter((line) => !/^\s*(?:copy(?: code)?|copied|show code)\s*$/i.test(line))
        .join("\n")
        .replace(/[ \t]+$/gm, "")
        .trim();

      if (!source) return "\n";
      const index = examples.push({ language, source }) - 1;
      return `\n\uE000VE_CODE_EXAMPLE_SLOT_${index}\uE001\n`;
    },
  );
  return { content, examples };
}

const blockTagPattern =
  /<\/?(?:address|article|blockquote|caption|dd|div|dl|dt|figcaption|figure|h[1-6]|li|main|ol|p|section|table|tbody|tfoot|thead|tr|ul)\b[^>]*>/gi;
const structuralEntryPattern =
  /<(?:li|dt|dd)\b[^>]*>([\s\S]*?)<\/(?:li|dt|dd)\s*>/gi;
const tableTagPattern = /<\/?table\b[^>]*>/gi;
const tableStructureTagPattern = /<\/?(?:table|tr|t[dh])\b[^>]*>/gi;

function canonicalizeSourceText(content: string): string {
  const decodedContent = decodeEntities(content);
  const canonicalInlineContent = (inlineContent: string): string =>
    inlineContent
      .replace(/<br\b[^>]*\/?>/gi, " ")
      .replace(/<\/?[A-Za-z][^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  let canonical = normalizeTables(decodedContent, canonicalInlineContent)
    .replace(
      structuralEntryPattern,
      (_, entryContent: string) =>
        `\n${canonicalInlineContent(entryContent)}\n`,
    )
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(blockTagPattern, "\n")
    .replace(/<\/?[A-Za-z][^>]*>/g, " ");

  if (canonical.includes("Google Cloud Documentation")) {
    const bodyStart = canonical.indexOf("Send feedback");
    if (bodyStart >= 0) canonical = canonical.slice(bodyStart);
  }

  return canonical
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/\s+/g, " ")
        .replace(/\s+\|\s*$/, "")
        .trim(),
    )
    .filter((line) => line.length > 0)
    .join("\n");
}

type TableRow = string[];

function normalizeTable(
  tableContent: string,
  canonicalInlineContent: (content: string) => string,
): string {
  const rows: TableRow[] = [];
  let currentRow: TableRow | null = null;
  let currentCell: string[] | null = null;
  let cursor = 0;
  let sawRowTag = false;

  const finishCell = () => {
    if (currentCell === null) return;
    currentRow ??= [];
    currentRow.push(canonicalInlineContent(currentCell.join("")));
    currentCell = null;
  };
  const finishRow = () => {
    finishCell();
    if (currentRow && currentRow.length > 0) rows.push(currentRow);
    currentRow = null;
  };

  for (const match of tableContent.matchAll(tableStructureTagPattern)) {
    const tag = match[0];
    const tagStart = match.index ?? 0;
    if (currentCell !== null) {
      currentCell.push(tableContent.slice(cursor, tagStart));
    }
    cursor = tagStart + tag.length;

    const isClosing = /^<\//.test(tag);
    const tagName = tag.match(/^<\/?\s*([a-z]+)/i)?.[1]?.toLowerCase();
    if (!tagName) continue;

    if (tagName === "table") {
      throw new Error("Could not normalize a nested table");
    }
    if (tagName === "tr") {
      sawRowTag = true;
      if (isClosing) {
        finishRow();
      } else {
        finishRow();
        currentRow = [];
      }
      continue;
    }
    if (isClosing) {
      if (currentCell === null) {
        throw new Error(
          "Could not normalize a table with an unmatched cell close",
        );
      }
      finishCell();
      continue;
    }

    currentRow ??= [];
    finishCell();
    currentCell = [];
  }

  if (currentCell !== null) {
    currentCell.push(tableContent.slice(cursor));
  }
  finishRow();

  if (rows.length > 0 && !sawRowTag) {
    throw new Error("Could not normalize a table without row boundaries");
  }
  if (rows.length === 0) {
    const tableText = tableContent
      .replace(/<\/?[A-Za-z][^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (tableText) {
      throw new Error("Could not normalize a table without readable cells");
    }
    return "\n";
  }

  return `\n${rows.map((row) => row.join(" | ")).join("\n")}\n`;
}

function normalizeTables(
  content: string,
  canonicalInlineContent: (content: string) => string,
): string {
  let normalized = "";
  let cursor = 0;
  let openTableContentStart: number | null = null;
  let tableDepth = 0;

  for (const match of content.matchAll(tableTagPattern)) {
    const tag = match[0];
    const tagStart = match.index ?? 0;
    const isClosing = /^<\//.test(tag);

    if (!isClosing) {
      if (tableDepth === 0) {
        normalized += content.slice(cursor, tagStart);
        openTableContentStart = tagStart + tag.length;
      }
      tableDepth += 1;
      continue;
    }

    if (tableDepth === 0 || openTableContentStart === null) {
      throw new Error("Could not normalize a table with an unmatched close");
    }
    tableDepth -= 1;
    if (tableDepth === 0) {
      const tableEnd = tagStart + tag.length;
      normalized += normalizeTable(
        content.slice(openTableContentStart, tagStart),
        canonicalInlineContent,
      );
      cursor = tableEnd;
      openTableContentStart = null;
    }
  }

  if (tableDepth !== 0 || openTableContentStart !== null) {
    throw new Error("Could not normalize an unclosed table");
  }
  return normalized + content.slice(cursor);
}

export function normalizeSourceContent(rawContent: string): string {
  const { content: withCodeSlots, examples } = extractCodeExampleMarkup(rawContent);
  const withoutNoise = decodeEntities(withCodeSlots)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<button\b[^>]*>[\s\S]*?<\/button\s*>/gi, " ")
    .replace(/<(?:nav|header|footer|aside)\b[\s\S]*?<\/(?:nav|header|footer|aside)>/gi, " ");
  const primaryContent =
    withoutNoise.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ??
    withoutNoise.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ??
    withoutNoise;

  const canonical = canonicalizeSourceText(primaryContent.replace(/\r?\n/g, " "))
    .replace(codeExampleSlotPattern, (_slot, rawIndex: string) => {
      const example = examples[Number(rawIndex)];
      if (!example) return "";
      return `\n\nCode example (${example.language}):\n\`\`\`${example.language}\n${example.source}\n\`\`\`\n\n`;
    })
    .slice(0, MAX_SOURCE_CONTENT_LENGTH)
    .trim();
  return canonical;
}

export function fingerprintContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function extractProviderModelId(content: string): string | null {
  const modelIdPattern =
    /(?<![A-Za-z0-9_])((?:(?:global|us)\.)?amazon\.ergo-1\.0|(?:[A-Za-z][A-Za-z0-9-]*\.)?(?:claude|gpt|gemini)-[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?::\d+)?)(?=$|[^A-Za-z0-9_/:.-]|[.](?=\s|$))/gi;
  const modelIds = new Set(
    [...content.matchAll(modelIdPattern)].map(([, modelId]) => normalizeProviderModelId(modelId!)),
  );
  for (const modelId of providerModelIdsIn(content)) modelIds.add(modelId);
  return modelIds.size === 1 ? [...modelIds][0]! : null;
}

type EvidenceUnit = {
  text: string;
  key: string;
};

const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });

function evidenceUnits(content: string): EvidenceUnit[] {
  const urls: string[] = [];
  const protectedContent = content.replace(/\bhttps?:\/\/[^\s]+/gi, (url) => {
    const trailingPunctuation = url.match(/[.!?,;:]+$/)?.[0] ?? "";
    const protectedUrl = trailingPunctuation
      ? url.slice(0, -trailingPunctuation.length)
      : url;
    const placeholder = `URLTOKEN${urls.length}`;
    urls.push(protectedUrl);
    return `${placeholder}${trailingPunctuation}`;
  });

  const codeBlocks = new Map<string, string>();
  const contentWithCodeSlots = protectedContent.replace(
    /Code example \(([^)\n]{1,32})\):\s*\n```([^\n]*)\n([\s\S]*?)\n```/gi,
    (_block, language: string, fenceLanguage: string, source: string) => {
      const placeholder = `CODEEXAMPLETOKEN${codeBlocks.size}`;
      codeBlocks.set(
        placeholder,
        `Code example (${language}):\n\`\`\`${fenceLanguage || language}\n${source}\n\`\`\``,
      );
      return placeholder;
    },
  );

  return contentWithCodeSlots
    .split(/\r?\n/)
    .flatMap((block) =>
      Array.from(sentenceSegmenter.segment(block), ({ segment }) => {
        const text = segment
          .replace(/URLTOKEN(\d+)/g, (_, index: string) => urls[Number(index)])
          .replace(/CODEEXAMPLETOKEN(\d+)/g, (_, index: string) =>
            codeBlocks.get(`CODEEXAMPLETOKEN${index}`) ?? "",
          )
          .trim();
        return {
          text,
          key: text.replace(/\s+/g, " ").toLocaleLowerCase("en-US"),
        };
      }),
    )
    .filter(({ text }) => text.length > 0);
}

function unmatchedUnitIndexes(
  units: EvidenceUnit[],
  comparison: EvidenceUnit[],
): Set<number> {
  const remaining = new Map<string, number>();
  for (const unit of comparison) {
    remaining.set(unit.key, (remaining.get(unit.key) ?? 0) + 1);
  }

  const unmatched = new Set<number>();
  units.forEach((unit, index) => {
    const available = remaining.get(unit.key) ?? 0;
    if (available > 0) {
      remaining.set(unit.key, available - 1);
    } else {
      unmatched.add(index);
    }
  });
  return unmatched;
}

function changedUnitSets(before: string, after: string) {
  const beforeUnits = evidenceUnits(before);
  const afterUnits = evidenceUnits(after);
  return {
    beforeUnits,
    afterUnits,
    beforeChanged: unmatchedUnitIndexes(beforeUnits, afterUnits),
    afterChanged: unmatchedUnitIndexes(afterUnits, beforeUnits),
  };
}

function changedBlocks(before: string, after: string): {
  beforeText: string;
  afterText: string;
} {
  const { beforeUnits, afterUnits, beforeChanged, afterChanged } =
    changedUnitSets(before, after);
  return {
    beforeText: beforeUnits
      .filter((_, index) => beforeChanged.has(index))
      .map(({ text }) => text)
      .join(" "),
    afterText: afterUnits
      .filter((_, index) => afterChanged.has(index))
      .map(({ text }) => text)
      .join(" "),
  };
}

function cappedUnit(content: string, maximumLength: number): string {
  if (content.length <= maximumLength) return content;
  if (maximumLength <= 1) return "…".slice(0, maximumLength);

  let end = maximumLength - 1;
  const previousWordBoundary = content.lastIndexOf(" ", end);
  if (previousWordBoundary > 0) end = previousWordBoundary;
  return `${content.slice(0, end).trim()}…`;
}

function focusedEvidence(
  units: EvidenceUnit[],
  selected: Set<number>,
): string {
  if (selected.size === 0) return "";

  const indexes = [...selected].sort((left, right) => left - right);
  const prefix = indexes[0] > 0 ? "…" : "";
  const suffix = indexes[indexes.length - 1] < units.length - 1 ? "…" : "";
  const separators = indexes.length - 1;
  const fixedLength = prefix.length + suffix.length + separators * 3;
  const unitBudget = Math.max(
    1,
    Math.floor((MAX_EVIDENCE_LENGTH - fixedLength) / indexes.length),
  );
  const excerpts = indexes.map((index) =>
    cappedUnit(units[index].text, unitBudget)
  );
  return `${prefix}${excerpts.join(" … ")}${suffix}`;
}

function counterpartContextIndexes(
  units: EvidenceUnit[],
  changedUnits: EvidenceUnit[],
  changed: Set<number>,
): Set<number> {
  const contextKeys = new Set<string>();
  for (const changedIndex of changed) {
    for (let index = changedIndex - 1; index >= 0; index -= 1) {
      if (!changed.has(index)) {
        contextKeys.add(changedUnits[index].key);
        break;
      }
    }
    for (let index = changedIndex + 1; index < changedUnits.length; index += 1) {
      if (!changed.has(index)) {
        contextKeys.add(changedUnits[index].key);
        break;
      }
    }
  }

  const indexes = new Set<number>();
  units.forEach((unit, index) => {
    if (contextKeys.has(unit.key)) indexes.add(index);
  });
  return indexes;
}

export function changedEvidence(before: string, after: string, sourceType?: string): {
  beforeText: string;
  afterText: string;
} {
  const { beforeUnits, afterUnits, beforeChanged, afterChanged } =
    changedUnitSets(before, after);
  const beforeFocus = beforeChanged.size > 0
    ? beforeChanged
    : counterpartContextIndexes(beforeUnits, afterUnits, afterChanged);
  const afterFocus = afterChanged.size > 0
    ? afterChanged
    : counterpartContextIndexes(afterUnits, beforeUnits, beforeChanged);
  if (sourceType === "policy") {
    // Include nearby scope/requirements, so a changed clause is not analyzed in
    // isolation as if it applied universally. Full snapshots remain stored.
    for (const [units, focus] of [[beforeUnits, beforeFocus], [afterUnits, afterFocus]] as const) {
      for (const index of [...focus]) {
        if (index > 0) focus.add(index - 1);
        if (index + 1 < units.length) focus.add(index + 1);
      }
    }
  }
  return {
    beforeText: focusedEvidence(beforeUnits, beforeFocus) ||
      "(No previous content was captured.)",
    afterText: focusedEvidence(afterUnits, afterFocus) ||
      "(The source is now empty.)",
  };
}

export function isMeaningfulChange(before: string, after: string, sourceType?: string): boolean {
  const delta = changedBlocks(before, after);
  const changedText = `${delta.beforeText} ${delta.afterText}`;
  // A policy clause need not repeat words such as "API" or "policy" to matter.
  if (sourceType === "policy") {
    return delta.beforeText !== delta.afterText &&
      changedText.trim().length >= 20 && /[a-z]{3}/i.test(changedText);
  }
  return (
    delta.beforeText !== delta.afterText &&
    changedText.trim().length >= 40 &&
    /\b(api|availability|billing|cost|deprecat|effective|launch|limit|model|policy|price|pricing|quota|region|release|retire|service|sunset|support|token)\b/i.test(
      changedText,
    )
  );
}

const SECURITY_ADVISORY_SOURCE_TYPES = new Set([
  "google_cloud_security_advisories",
  "aws_security_advisories",
  "aws_security_advisories_archive",
  "microsoft_security_advisories",
]);
const SECURITY_ADVISORY_PUBLISHERS: Record<
  string,
  SecurityAdvisoryEvidence["publisher"]
> = {
  google_cloud_security_advisories: "Google Cloud",
  aws_security_advisories: "AWS",
  aws_security_advisories_archive: "AWS",
  microsoft_security_advisories: "Microsoft",
};

export function isSecurityAdvisorySourceType(sourceType: string): boolean {
  return SECURITY_ADVISORY_SOURCE_TYPES.has(sourceType);
}

type VendorCatalogDatabase = Pick<typeof db, "insert" | "select" | "update">;

export async function ensureWorkspaceCatalog(
  workspaceId: string,
  database: VendorCatalogDatabase = db,
): Promise<void> {
  if (workspaceId !== VENDOR_WATCH_DEFAULT_WORKSPACE_ID) {
    await ensureWorkspaceCatalog(VENDOR_WATCH_DEFAULT_WORKSPACE_ID, database);
  }

  for (const provider of providerCatalog) {
    let [vendor] = await database
      .insert(vendorsTable)
      .values({
        workspaceId,
        name: provider.name,
        slug: provider.slug,
        category: provider.category,
        description: provider.description,
        accent: provider.accent,
      })
      .onConflictDoNothing({
        target: [vendorsTable.workspaceId, vendorsTable.slug],
      })
      .returning();

    if (!vendor) {
      [vendor] = await database
        .select()
        .from(vendorsTable)
        .where(and(
          eq(vendorsTable.workspaceId, workspaceId),
          eq(vendorsTable.slug, provider.slug),
        ))
        .limit(1);
    }
    if (!vendor) {
      throw new Error(`Could not initialize provider ${provider.slug}`);
    }

    for (const source of provider.sources) {
      let platformEnabled = true;
      if (workspaceId !== VENDOR_WATCH_DEFAULT_WORKSPACE_ID) {
        const [platformVendor] = await database
          .select({ id: vendorsTable.id })
          .from(vendorsTable)
          .where(and(
            eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
            eq(vendorsTable.slug, provider.slug),
          ))
          .limit(1);
        if (!platformVendor) {
          throw new Error(`Could not initialize platform provider ${provider.slug}`);
        }
        const [platformSource] = await database
          .select({ enabled: vendorSourcesTable.enabled })
          .from(vendorSourcesTable)
          .where(and(
            eq(vendorSourcesTable.vendorId, platformVendor.id),
            eq(vendorSourcesTable.name, source.name),
          ))
          .limit(1);
        if (!platformSource) {
          throw new Error(`Could not initialize platform source ${source.name}`);
        }
        platformEnabled = platformSource.enabled;
      }

      await database
        .insert(vendorSourcesTable)
        .values({
          vendorId: vendor.id,
          name: source.name,
          url: source.url,
          sourceType: source.sourceType,
          ...(workspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID
            ? {}
            : { enabled: platformEnabled }),
        })
        .onConflictDoUpdate({
          target: [vendorSourcesTable.vendorId, vendorSourcesTable.name],
          set: {
            url: source.url,
            sourceType: source.sourceType,
          },
        });
    }

    const sources = await database
      .select({ id: vendorSourcesTable.id })
      .from(vendorSourcesTable)
      .where(eq(vendorSourcesTable.vendorId, vendor.id));
    await database
      .update(vendorsTable)
      .set({ sourceCount: sources.length })
      .where(eq(vendorsTable.id, vendor.id));
  }

  // Retain the old row and its evidence history, but stop collecting a source
  // whose former AWS What's New URL now redirects to a generic AWS page.
  for (const retired of retiredProviderCatalogSources) {
    const rows = await database
      .select({ id: vendorSourcesTable.id })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, workspaceId),
        eq(vendorsTable.slug, retired.vendorSlug),
        eq(vendorSourcesTable.name, retired.name),
      ));
    if (rows.length > 0) {
      await database
        .update(vendorSourcesTable)
        .set({ enabled: false, name: `${retired.name} (retired)` })
        .where(inArray(vendorSourcesTable.id, rows.map(({ id }) => id)));
    }
  }
}

async function collectSource(
  source: typeof vendorSourcesTable.$inferSelect & { vendorSlug: string },
  fetcher: SourceFetcher,
): Promise<ScanSourceResult> {
  if (isSecurityAdvisorySourceType(source.sourceType)) {
    return collectSecurityAdvisories(source, fetcher);
  }
  if (isProviderStatusSourceType(source.sourceType)) {
    return collectProviderStatus(source, fetcher);
  }
  const baseResult = {
    sourceId: source.id,
    vendorSlug: source.vendorSlug,
    sourceName: source.name,
    url: source.url,
  };

  const lockSourceIfCollectable = async (
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  ): Promise<boolean> => {
    // Do not hold the vendor row while fetching. Lock it only at the persistence
    // boundary so an administrator can pause a slow request immediately, while
    // a pause cannot race with a result being committed.
    const [vendor] = await tx
      .select({ monitored: vendorsTable.monitored })
      .from(vendorsTable)
      .where(eq(vendorsTable.id, source.vendorId))
      .for("update");
    if (!vendor?.monitored) return false;

    const [current] = await tx
      .select({
        enabled: vendorSourcesTable.enabled,
        vendorSlug: vendorsTable.slug,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(eq(vendorSourcesTable.id, source.id))
      .for("update");
    if (!current?.enabled) return false;
    const [globalSource] = await tx
      .select({ enabled: vendorSourcesTable.enabled })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
        eq(vendorsTable.slug, current.vendorSlug),
        eq(vendorSourcesTable.name, source.name),
      ))
      .limit(1);
    return globalSource?.enabled ?? false;
  };

  try {
    const [globalSource] = await db
      .select({ enabled: vendorSourcesTable.enabled })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
        eq(vendorsTable.slug, source.vendorSlug),
        eq(vendorSourcesTable.name, source.name),
      ))
      .limit(1);
    if (!globalSource?.enabled) {
      return { ...baseResult, status: "disabled" };
    }
    const result = await db.transaction(async (tx) => {
      const lockResult = await tx.execute(
        sql`select pg_try_advisory_xact_lock(hashtext(${`vendor-watch-source:${source.id}`})) as locked`,
      );
      const lock = lockResult.rows[0] as { locked?: boolean } | undefined;
      if (!lock?.locked) {
        return { ...baseResult, status: "in_progress" as const };
      }

      try {
        const response = await fetcher(source.url, {
          headers: {
            accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
            "accept-language": "en-US,en;q=0.9",
            "user-agent": "VendorWatch/1.0 (+source-monitor)",
          },
          signal: AbortSignal.timeout(
            sourceRequestTimeoutMs(source.vendorSlug, source.name, source.url),
          ),
        });
        if (!response.ok) {
          if (
            response.status === 403 &&
            source.vendorSlug === "openai" &&
            source.sourceType === "policy"
          ) {
            throw new Error(OPENAI_POLICY_ACCESS_FAILURE);
          }
          throw new Error(`Source returned HTTP ${response.status}`);
        }

        if (source.sourceType === "policy") {
          assertOfficialPolicyResponse(source.url, response.url);
        }
        const raw = await response.text();
        const content = normalizeSourceContent(
          source.sourceType === "policy" ? policyDocumentHtml(raw, source.url) : raw,
        );
        if (!content) throw new Error("Source returned no readable content");
        const fingerprint = fingerprintContent(content);
        const observedEffectiveDate = extractEffectiveDate(content);
        const now = new Date();

        // Leave source and vendor rows unlocked during the request so an
        // administrator can pause either immediately. Re-check under row locks
        // before persisting.
        if (!(await lockSourceIfCollectable(tx))) {
          return { ...baseResult, status: "disabled" as const };
        }

        const [previous] = await tx
          .select()
          .from(sourceSnapshotsTable)
          .where(eq(sourceSnapshotsTable.sourceId, source.id))
          .orderBy(desc(sourceSnapshotsTable.fetchedAt))
          .limit(1);

        if (
          previous?.fingerprint === fingerprint &&
          previous.normalizationVersion === NORMALIZATION_VERSION
        ) {
          await tx
            .update(vendorSourcesTable)
            .set({ lastChecked: now, lastError: null })
            .where(eq(vendorSourcesTable.id, source.id));
          return { ...baseResult, status: "unchanged" as const };
        }

        await tx.insert(sourceSnapshotsTable).values({
          sourceId: source.id,
          fingerprint,
          content,
          fetchedAt: now,
          effectiveDate: observedEffectiveDate,
          normalizationVersion: NORMALIZATION_VERSION,
        });

        await tx
          .update(vendorSourcesTable)
          .set({ lastChecked: now, lastError: null })
          .where(eq(vendorSourcesTable.id, source.id));
        await tx
          .update(vendorsTable)
          .set({ lastChecked: now })
          .where(eq(vendorsTable.id, source.vendorId));

        if (
          !previous ||
          previous.normalizationVersion !== NORMALIZATION_VERSION
        ) {
          return { ...baseResult, status: "baseline" as const };
        }
        // Snapshot content is already normalized when it is persisted. Re-running
        // HTML normalization over it would strip code-looking text from preserved
        // SDK examples and make the evidence differ from what was collected.
        const previousContent = previous.content;
        if (!isMeaningfulChange(previousContent, content, source.sourceType)) {
          return { ...baseResult, status: "unchanged" as const };
        }

        const evidence = changedEvidence(previousContent, content, source.sourceType);
        const delta = changedBlocks(previousContent, content);
        const [change] = await tx
          .insert(changesTable)
          .values({
            vendorId: source.vendorId,
            sourceId: source.id,
            beforeFingerprint: previous.fingerprint,
            afterFingerprint: fingerprint,
            modelId: extractProviderModelId(`${evidence.beforeText}\n${evidence.afterText}`),
            title: `Source update: ${source.name}`,
            status: "needs_review",
            detectedAt: now,
            effectiveDate: extractEffectiveDate(delta.afterText),
            sourceType: source.sourceType,
            beforeText: evidence.beforeText,
            afterText: evidence.afterText,
            evidenceUrl: source.url,
            analysisStatus: "pending",
          })
          .onConflictDoNothing({
            target: [
              changesTable.sourceId,
              changesTable.beforeFingerprint,
              changesTable.afterFingerprint,
            ],
          })
          .returning({ id: changesTable.id });

        if (!change) {
          return { ...baseResult, status: "unchanged" as const };
        }

        await tx
          .update(vendorsTable)
          .set({ changeCount: await countChanges(tx, source.vendorId) })
          .where(eq(vendorsTable.id, source.vendorId));
        return { ...baseResult, status: "changed" as const, changeId: change.id };
      } catch (error) {
        if (!(await lockSourceIfCollectable(tx))) {
          return { ...baseResult, status: "disabled" as const };
        }
        const message = describeSourceFailure(error);
        const checkedAt = new Date();
        await tx
          .update(vendorSourcesTable)
          .set({ lastChecked: checkedAt, lastError: message })
          .where(eq(vendorSourcesTable.id, source.id));
        await tx
          .update(vendorsTable)
          .set({ lastChecked: checkedAt })
          .where(eq(vendorsTable.id, source.vendorId));
        return { ...baseResult, status: "failed" as const, error: message };
      }
    });

    if (result.status === "changed" && result.changeId) {
      try {
        await analyzeChange(result.changeId);
      } catch (error) {
        logger.error(
          { err: error, changeId: result.changeId },
          "Provider change analysis failed; the change remains retryable",
        );
      }
    }
    return result;
  } catch (error) {
    const message = describeSourceFailure(error);
    const checkedAt = new Date();
    try {
      const recorded = await db.transaction(async (tx) => {
        if (!(await lockSourceIfCollectable(tx))) return false;
        await tx
          .update(vendorSourcesTable)
          .set({ lastChecked: checkedAt, lastError: message })
          .where(eq(vendorSourcesTable.id, source.id));
        await tx
          .update(vendorsTable)
          .set({ lastChecked: checkedAt })
          .where(eq(vendorsTable.id, source.vendorId));
        return true;
      });
      if (!recorded) return { ...baseResult, status: "disabled" as const };
    } catch (updateError) {
      logger.error(
        { err: updateError, sourceId: source.id, vendorId: source.vendorId },
        "Could not record source failure",
      );
    }
    return { ...baseResult, status: "failed" as const, error: message };
  }
}

async function collectAwsSecurityBulletinArchive(
  source: typeof vendorSourcesTable.$inferSelect & { vendorSlug: string },
  fetcher: SourceFetcher,
): Promise<NormalizedSecurityAdvisory[]> {
  const request = async (url: string, accept: string): Promise<string> => {
    const response = await fetcher(url, {
      headers: {
        accept,
        "accept-language": "en-US,en;q=0.9",
        "user-agent": "VendorWatch/1.0 (+source-monitor)",
      },
      signal: AbortSignal.timeout(sourceRequestTimeoutMs(source.vendorSlug, source.name, url)),
    });
    if (!response.ok) throw new Error(`Source returned HTTP ${response.status}`);
    const raw = await response.text();
    if (raw.length > MAX_SOURCE_CONTENT_LENGTH) {
      throw new Error("AWS security bulletin archive exceeded the supported response size");
    }
    return raw;
  };

  const indexedRecords: AwsSecurityBulletinArchiveRecord[] = [];
  let expectedTotal: number | null = null;
  let fetchedCount = 0;
  for (let page = 0; ; page += 1) {
    const pageUrl = new URL(source.url);
    pageUrl.searchParams.set("item.directoryId", AWS_SECURITY_BULLETIN_ARCHIVE_DIRECTORY_ID);
    pageUrl.searchParams.set("item.locale", "en_US");
    pageUrl.searchParams.set("sort_by", "item.additionalFields.publishedDate");
    pageUrl.searchParams.set("sort_order", "desc");
    pageUrl.searchParams.set("size", String(AWS_SECURITY_BULLETIN_ARCHIVE_PAGE_SIZE));
    pageUrl.searchParams.set("page", String(page));

    const parsedPage = parseAwsSecurityBulletinArchivePage(
      await request(pageUrl.toString(), "application/json"),
    );
    if (expectedTotal === null) expectedTotal = parsedPage.total;
    if (parsedPage.total !== expectedTotal) {
      throw new Error("AWS security bulletin archive changed while pages were being collected");
    }
    if (parsedPage.records.length === 0 && fetchedCount < expectedTotal) {
      throw new Error("AWS security bulletin archive pagination ended before all records were read");
    }
    indexedRecords.push(...parsedPage.records);
    fetchedCount += parsedPage.records.length;
    if (fetchedCount >= expectedTotal) break;
    if (page >= Math.ceil(expectedTotal / AWS_SECURITY_BULLETIN_ARCHIVE_PAGE_SIZE)) {
      throw new Error("AWS security bulletin archive pagination exceeded its reported total");
    }
  }

  if (fetchedCount !== expectedTotal) {
    throw new Error("AWS security bulletin archive returned an incomplete record set");
  }

  const uniqueRecords = new Map<string, AwsSecurityBulletinArchiveRecord>();
  for (const record of indexedRecords) uniqueRecords.set(record.identity, record);
  const productCandidates = [...uniqueRecords.values()]
    .filter((record) => hasExplicitAwsAiProductEvidence(record.title));
  const advisories: NormalizedSecurityAdvisory[] = [];
  const detailBatchSize = 8;
  for (let start = 0; start < productCandidates.length; start += detailBatchSize) {
    const batch = productCandidates.slice(start, start + detailBatchSize);
    const results = await Promise.all(batch.map(async (record) => {
      const detailUrl = new URL(record.link, "https://aws.amazon.com");
      if (
        detailUrl.protocol !== "https:" ||
        detailUrl.hostname !== "aws.amazon.com" ||
        !detailUrl.pathname.startsWith("/security/security-bulletins/")
      ) {
        throw new Error("AWS security bulletin archive returned a non-official bulletin link");
      }
      const raw = await request(detailUrl.toString(), "text/html,application/xhtml+xml;q=0.9");
      return parseAwsSecurityBulletinArchiveDetail(raw, record, source.url);
    }));
    advisories.push(...results.filter(
      (advisory): advisory is NormalizedSecurityAdvisory => advisory !== null,
    ));
  }
  return advisories;
}

async function collectSecurityAdvisories(
  source: typeof vendorSourcesTable.$inferSelect & { vendorSlug: string },
  fetcher: SourceFetcher,
): Promise<ScanSourceResult> {
  const baseResult = {
    sourceId: source.id,
    vendorSlug: source.vendorSlug,
    sourceName: source.name,
    url: source.url,
  };
  const failure = async (error: unknown): Promise<ScanSourceResult> => {
    const message = describeSourceFailure(error);
    const checkedAt = new Date();
    try {
      const recorded = await db.transaction(async (tx) => {
        const [vendor] = await tx.select({ monitored: vendorsTable.monitored })
          .from(vendorsTable)
          .where(eq(vendorsTable.id, source.vendorId))
          .for("update");
        if (!vendor?.monitored) return false;
        const [currentSource] = await tx.select({ enabled: vendorSourcesTable.enabled })
          .from(vendorSourcesTable)
          .where(eq(vendorSourcesTable.id, source.id))
          .for("update");
        if (!currentSource?.enabled) return false;
        const [globalSource] = await tx.select({ enabled: vendorSourcesTable.enabled })
          .from(vendorSourcesTable)
          .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
          .where(and(
            eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
            eq(vendorsTable.slug, source.vendorSlug),
            eq(vendorSourcesTable.name, source.name),
          ))
          .limit(1);
        if (!globalSource?.enabled) return false;
        await tx.update(vendorSourcesTable)
          .set({ lastChecked: checkedAt, lastError: message })
          .where(eq(vendorSourcesTable.id, source.id));
        await tx.update(vendorsTable)
          .set({ lastChecked: checkedAt })
          .where(eq(vendorsTable.id, source.vendorId));
        return true;
      });
      if (!recorded) return { ...baseResult, status: "disabled" };
    } catch (persistError) {
      logger.error(
        { err: persistError, sourceId: source.id, vendorId: source.vendorId },
        "Could not record security advisory source failure",
      );
    }
    return { ...baseResult, status: "failed", error: message };
  };

  try {
    const [globalSource] = await db.select({ enabled: vendorSourcesTable.enabled })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
        eq(vendorsTable.slug, source.vendorSlug),
        eq(vendorSourcesTable.name, source.name),
      ))
      .limit(1);
    if (!globalSource?.enabled || !source.enabled) {
      return { ...baseResult, status: "disabled" };
    }
    const publisher = SECURITY_ADVISORY_PUBLISHERS[source.sourceType];
    if (!publisher) {
      throw new Error("Security advisory source has no publisher mapping");
    }

    const advisories = source.sourceType === "aws_security_advisories_archive"
      ? await collectAwsSecurityBulletinArchive(source, fetcher)
      : await (async () => {
        const response = await fetcher(source.url, {
          headers: {
            accept: "application/atom+xml,application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8",
            "accept-language": "en-US,en;q=0.9",
            "user-agent": "VendorWatch/1.0 (+source-monitor)",
          },
          signal: AbortSignal.timeout(sourceRequestTimeoutMs(source.vendorSlug, source.name, source.url)),
        });
        if (!response.ok) throw new Error(`Source returned HTTP ${response.status}`);
        const raw = await response.text();
        if (raw.length > MAX_SOURCE_CONTENT_LENGTH) {
          throw new Error("Security advisory feed exceeded the supported response size");
        }
        return parseSecurityAdvisoryFeed(source.sourceType, raw, source.url);
      })();

    const result = await db.transaction(async (tx) => {
      const lockResult = await tx.execute(
        sql`select pg_try_advisory_xact_lock(hashtext(${`vendor-watch-source:${source.id}`})) as locked`,
      );
      const lock = lockResult.rows[0] as { locked?: boolean } | undefined;
      if (!lock?.locked) return { ...baseResult, status: "in_progress" as const };

      const [vendor] = await tx.select({
        monitored: vendorsTable.monitored,
        workspaceId: vendorsTable.workspaceId,
      }).from(vendorsTable)
        .where(eq(vendorsTable.id, source.vendorId))
        .for("update");
      const [currentSource] = await tx.select({ enabled: vendorSourcesTable.enabled })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, source.id))
        .for("update");
      const [latestGlobalSource] = await tx.select({ enabled: vendorSourcesTable.enabled })
        .from(vendorSourcesTable)
        .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
        .where(and(
          eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
          eq(vendorsTable.slug, source.vendorSlug),
          eq(vendorSourcesTable.name, source.name),
        ))
        .limit(1);
      if (!vendor?.monitored || !currentSource?.enabled || !latestGlobalSource?.enabled) {
        return { ...baseResult, status: "disabled" as const };
      }

      const mappings = await tx.select({
        serviceName: servicesTable.name,
        modelIds: serviceVendorDependenciesTable.modelIds,
      }).from(serviceVendorDependenciesTable)
        .innerJoin(servicesTable, and(
          eq(servicesTable.id, serviceVendorDependenciesTable.serviceId),
          eq(servicesTable.workspaceId, serviceVendorDependenciesTable.workspaceId),
        ))
        .where(and(
          eq(serviceVendorDependenciesTable.workspaceId, vendor.workspaceId),
          eq(serviceVendorDependenciesTable.vendorId, source.vendorId),
        ));
      const now = new Date();
      let changed = false;
      let firstChangeId: number | undefined;

      for (const advisory of advisories) {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`vendor-watch-advisory:${source.vendorId}:${advisory.identity}`}))`,
        );
        const revision = advisoryRevision(advisory, now.toISOString());
        const [existing] = await tx.select()
          .from(changesTable)
          .where(and(
            eq(changesTable.vendorId, source.vendorId),
            eq(changesTable.advisoryIdentity, advisory.identity),
          ))
          .limit(1);
        if (existing?.securityAdvisory?.revisions.some(
          (savedRevision) => savedRevision.fingerprint === advisory.fingerprint,
        )) continue;

        const revisions = [...(existing?.securityAdvisory?.revisions ?? []), revision]
          .sort((left, right) => {
            const leftDate = left.updatedAt ?? left.publishedAt ?? left.observedAt;
            const rightDate = right.updatedAt ?? right.publishedAt ?? right.observedAt;
            return leftDate.localeCompare(rightDate) ||
              (left.fingerprint < right.fingerprint ? -1 : left.fingerprint > right.fingerprint ? 1 : 0);
          });
        const latestRevision = revisions.at(-1)!;
        const latestAdvisory = { ...advisory, ...latestRevision };
        const latestApplicability = resolveAdvisoryApplicability(
          latestAdvisory,
          source.vendorSlug,
          mappings,
        );
        const securityAdvisory: SecurityAdvisoryEvidence = {
          identity: advisory.identity,
          publisher,
          publishedAt: latestRevision.publishedAt,
          updatedAt: latestRevision.updatedAt,
          severity: latestRevision.severity,
          cves: latestRevision.cves,
          products: latestRevision.products,
          ...latestApplicability,
          description: latestRevision.description,
          revisions,
        };
        if (existing) {
          await tx.update(changesTable).set({
            title: latestRevision.title,
            summary: latestRevision.description,
            status: "needs_review",
            ...(latestRevision.fingerprint === revision.fingerprint
              ? {
                beforeText: existing.afterText,
                afterText: latestRevision.description,
                evidenceUrl: advisory.sourceUrl,
              }
              : {}),
            securityAdvisory,
          }).where(eq(changesTable.id, existing.id));
          firstChangeId ??= existing.id;
        } else {
          const [created] = await tx.insert(changesTable).values({
            vendorId: source.vendorId,
            sourceId: source.id,
            advisoryIdentity: advisory.identity,
            securityAdvisory,
            title: advisory.title,
            summary: advisory.description,
            category: "security_advisory",
            status: "needs_review",
            detectedAt: now,
            sourceType: "security_advisory",
            beforeText: "(No earlier advisory version was captured.)",
            afterText: advisory.description,
            evidenceUrl: advisory.sourceUrl,
            analysisStatus: "not_required",
          }).returning({ id: changesTable.id });
          if (created) firstChangeId ??= created.id;
        }
        changed = true;
      }

      await tx.update(vendorSourcesTable)
        .set({ lastChecked: now, lastError: null })
        .where(eq(vendorSourcesTable.id, source.id));
      await tx.update(vendorsTable)
        .set({
          lastChecked: now,
          ...(changed ? { changeCount: await countChanges(tx, source.vendorId) } : {}),
        })
        .where(eq(vendorsTable.id, source.vendorId));
      return changed
        ? { ...baseResult, status: "changed" as const, ...(firstChangeId ? { changeId: firstChangeId } : {}) }
        : { ...baseResult, status: "unchanged" as const };
    });
    return result;
  } catch (error) {
    return failure(error);
  }
}

async function collectProviderStatus(
  source: typeof vendorSourcesTable.$inferSelect & { vendorSlug: string },
  fetcher: SourceFetcher,
): Promise<ScanSourceResult> {
  const baseResult = {
    sourceId: source.id,
    vendorSlug: source.vendorSlug,
    sourceName: source.name,
    url: source.url,
  };
  try {
    const [globalSource] = await db
      .select({ enabled: vendorSourcesTable.enabled })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(and(
        eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
        eq(vendorsTable.slug, source.vendorSlug),
        eq(vendorSourcesTable.name, source.name),
      ))
      .limit(1);
    if (!globalSource?.enabled) return { ...baseResult, status: "disabled" };

    return await db.transaction(async (tx) => {
      const lockResult = await tx.execute(
        sql`select pg_try_advisory_xact_lock(hashtext(${`vendor-watch-source:${source.id}`})) as locked`,
      );
      const lock = lockResult.rows[0] as { locked?: boolean } | undefined;
      if (!lock?.locked) return { ...baseResult, status: "in_progress" as const };

      const [initialSource] = await tx
        .select({ enabled: vendorSourcesTable.enabled })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, source.id));
      const [initialVendor] = await tx
        .select({ monitored: vendorsTable.monitored })
        .from(vendorsTable)
        .where(eq(vendorsTable.id, source.vendorId));
      if (!initialSource?.enabled || !initialVendor?.monitored) {
        return { ...baseResult, status: "disabled" as const };
      }

      const response = await fetcher(source.url, {
        headers: {
          accept: "application/json,application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
          "user-agent": "VendorWatch/1.0 (+source-monitor)",
        },
        signal: AbortSignal.timeout(DEFAULT_SOURCE_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`Source returned HTTP ${response.status}`);
      const raw = await response.text();
      if (raw.length > MAX_SOURCE_CONTENT_LENGTH) {
        throw new Error("Provider status feed exceeded the supported response size");
      }
      const incidents = parseProviderStatusFeed(source.sourceType, raw, source.url);

      // Keep provider and source rows free during the network request, then
      // re-check under lock so an operator can pause promptly.
      const [latestVendor] = await tx
        .select({ monitored: vendorsTable.monitored })
        .from(vendorsTable)
        .where(eq(vendorsTable.id, source.vendorId))
        .for("update");
      if (!latestVendor?.monitored) return { ...baseResult, status: "disabled" as const };
      const [latestSource] = await tx
        .select({ enabled: vendorSourcesTable.enabled })
        .from(vendorSourcesTable)
        .where(eq(vendorSourcesTable.id, source.id))
        .for("update");
      if (!latestSource?.enabled) return { ...baseResult, status: "disabled" as const };
      const [latestGlobalSource] = await tx
        .select({ enabled: vendorSourcesTable.enabled })
        .from(vendorSourcesTable)
        .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
        .where(and(
          eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
          eq(vendorsTable.slug, source.vendorSlug),
          eq(vendorSourcesTable.name, source.name),
        ))
        .limit(1);
      if (!latestGlobalSource?.enabled) {
        return { ...baseResult, status: "disabled" as const };
      }

      const previous = await tx
        .select()
        .from(vendorStatusIncidentsTable)
        .where(eq(vendorStatusIncidentsTable.sourceId, source.id));
      const previousByIdentity = new Map(
        previous.map((incident) => [incident.incidentIdentity, incident]),
      );
      const now = new Date();

      for (const incident of incidents) {
        const existing = previousByIdentity.get(incident.incidentIdentity);
        const meaningfulUpdate = existing
          ? providerIncidentHasMeaningfulUpdate(existing as NormalizedProviderIncident, incident)
          : true;
        const eventType = incident.kind === "maintenance" && incident.lifecycle !== "resolved"
          ? "maintenance"
          : incident.lifecycle === "resolved" && (!existing || existing.lifecycle !== "resolved")
            ? "resolved"
            : existing
              ? "update"
              : "new";
        const values = {
          vendorId: source.vendorId,
          sourceId: source.id,
          incidentIdentity: incident.incidentIdentity,
          kind: incident.kind,
          eventType: eventType as "new" | "update" | "resolved" | "maintenance",
          lifecycle: incident.lifecycle,
          title: incident.title,
          summary: incident.summary,
          impact: incident.impact,
          startedAt: incident.startedAt,
          providerUpdatedAt: incident.providerUpdatedAt,
          resolvedAt: incident.resolvedAt,
          sourceUrl: incident.sourceUrl,
          updates: incident.updates,
          detectedAt: existing?.detectedAt ?? now,
          lastSeenAt: now,
        };
        if (!existing) {
          await tx.insert(vendorStatusIncidentsTable).values(values).onConflictDoNothing({
            target: [
              vendorStatusIncidentsTable.sourceId,
              vendorStatusIncidentsTable.incidentIdentity,
            ],
          });
        } else if (meaningfulUpdate) {
          await tx.update(vendorStatusIncidentsTable)
            .set(values)
            .where(eq(vendorStatusIncidentsTable.id, existing.id));
        } else {
          await tx.update(vendorStatusIncidentsTable)
            .set({
              lastSeenAt: now,
              providerUpdatedAt: incident.providerUpdatedAt,
              sourceUrl: incident.sourceUrl,
            })
            .where(eq(vendorStatusIncidentsTable.id, existing.id));
        }
      }

      await tx.update(vendorSourcesTable)
        .set({ lastChecked: now, lastError: null })
        .where(eq(vendorSourcesTable.id, source.id));
      await tx.update(vendorsTable)
        .set({ lastChecked: now })
        .where(eq(vendorsTable.id, source.vendorId));

      // Availability changes remain separate from policy/product change counts.
      return {
        ...baseResult,
        status: previous.length === 0 ? "baseline" as const : "unchanged" as const,
      };
    });
  } catch (error) {
    const message = describeSourceFailure(error);
    const checkedAt = new Date();
    try {
      const recorded = await db.transaction(async (tx) => {
        const [vendor] = await tx
          .select({ monitored: vendorsTable.monitored })
          .from(vendorsTable)
          .where(eq(vendorsTable.id, source.vendorId))
          .for("update");
        const [currentSource] = await tx
          .select({ enabled: vendorSourcesTable.enabled })
          .from(vendorSourcesTable)
          .where(eq(vendorSourcesTable.id, source.id))
          .for("update");
        const [globalSource] = await tx
          .select({ enabled: vendorSourcesTable.enabled })
          .from(vendorSourcesTable)
          .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
          .where(and(
            eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
            eq(vendorsTable.slug, source.vendorSlug),
            eq(vendorSourcesTable.name, source.name),
          ))
          .limit(1);
        if (!vendor?.monitored || !currentSource?.enabled || !globalSource?.enabled) {
          return false;
        }
        await tx.update(vendorSourcesTable)
          .set({ lastChecked: checkedAt, lastError: message })
          .where(eq(vendorSourcesTable.id, source.id));
        await tx.update(vendorsTable)
          .set({ lastChecked: checkedAt })
          .where(eq(vendorsTable.id, source.vendorId));
        return true;
      });
      if (!recorded) return { ...baseResult, status: "disabled" };
    } catch (updateError) {
      logger.error(
        { err: updateError, sourceId: source.id, vendorId: source.vendorId },
        "Could not record provider status source failure",
      );
    }
    return { ...baseResult, status: "failed", error: message };
  }
}

export type TargetedSourceRetry =
  | { status: "not_found" }
  | { status: "disabled"; reason: "source" | "vendor" }
  | { status: "in_progress" }
  | { status: "ready"; result: ScanSourceResult };

export async function retryVendorWatchSource(
  workspaceId: string,
  sourceId: number,
  fetcher: SourceFetcher = fetch,
): Promise<TargetedSourceRetry> {
  const [source] = await db
    .select({
      id: vendorSourcesTable.id,
      vendorId: vendorSourcesTable.vendorId,
      name: vendorSourcesTable.name,
      url: vendorSourcesTable.url,
      sourceType: vendorSourcesTable.sourceType,
      enabled: vendorSourcesTable.enabled,
      lastChecked: vendorSourcesTable.lastChecked,
      lastError: vendorSourcesTable.lastError,
      vendorSlug: vendorsTable.slug,
      vendorMonitored: vendorsTable.monitored,
    })
    .from(vendorSourcesTable)
    .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
    .where(
      and(
        eq(vendorSourcesTable.id, sourceId),
        eq(vendorsTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);

  if (!source) return { status: "not_found" };
  if (!source.enabled) return { status: "disabled", reason: "source" };
  if (!source.vendorMonitored) return { status: "disabled", reason: "vendor" };

  const result = await collectSource(source, fetcher);
  if (result.status === "in_progress") {
    return { status: "in_progress" };
  }
  return { status: "ready", result };
}

async function countChanges(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  vendorId: number,
): Promise<number> {
  const rows = await tx
    .select({ id: changesTable.id })
    .from(changesTable)
    .where(eq(changesTable.vendorId, vendorId));
  return rows.length;
}

export type RunVendorWatchScanOptions = {
  lock?: WorkspaceScanLock;
  onProgress?: (progress: ScanProgress) => Promise<void>;
  onCoverage?: (coverage: WorkspaceProviderScanCoverage) => Promise<void>;
};

export async function persistVendorWatchScanCoverage(
  workspaceId: string,
  runId: number,
  coverage: WorkspaceProviderScanCoverage,
): Promise<void> {
  const [updated] = await db.update(vendorWatchScanRunsTable).set({
    scannedProviders: coverage.scannedProviders,
    excludedProviders: coverage.excludedProviders,
  }).where(and(
    eq(vendorWatchScanRunsTable.id, runId),
    eq(vendorWatchScanRunsTable.workspaceId, workspaceId),
    eq(vendorWatchScanRunsTable.status, "running"),
  )).returning({ id: vendorWatchScanRunsTable.id });
  if (!updated) {
    throw new Error("Vendors Eye scan run is no longer active");
  }
}

export function runVendorWatchScan(fetcher?: SourceFetcher): Promise<ScanResult>;
export function runVendorWatchScan(
  workspaceId: string,
  fetcher?: SourceFetcher,
  options?: RunVendorWatchScanOptions,
): Promise<ScanResult>;
export async function runVendorWatchScan(
  workspaceIdOrFetcher: string | SourceFetcher = VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  fetcher: SourceFetcher = fetch,
  options: RunVendorWatchScanOptions = {},
): Promise<ScanResult> {
  const workspaceId =
    typeof workspaceIdOrFetcher === "string"
      ? workspaceIdOrFetcher
      : VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const sourceFetcher =
    typeof workspaceIdOrFetcher === "string" ? fetcher : workspaceIdOrFetcher;
  const lock = options.lock ?? await tryAcquireWorkspaceScanLock(workspaceId);
  if (!lock) {
    throw new WorkspaceScanInProgressError(workspaceId);
  }

  try {
    if (!options.lock) {
      await recoverAbandonedScanRuns(workspaceId, { lock });
    }
    const startedAt = new Date();
    await ensureWorkspaceCatalog(workspaceId);
    const entitlements = await getWorkspaceEntitlements(workspaceId);
    const coverage = await getWorkspaceProviderScanCoverage(
      workspaceId,
      entitlements.maxMonitoredProviders,
    );
    await options.onCoverage?.(coverage);
    const allowedVendorIds = coverage.scannedProviders.map((vendor) => vendor.id);
    const sources = await db
      .select({
        id: vendorSourcesTable.id,
        vendorId: vendorSourcesTable.vendorId,
        name: vendorSourcesTable.name,
        url: vendorSourcesTable.url,
        sourceType: vendorSourcesTable.sourceType,
        enabled: vendorSourcesTable.enabled,
        lastChecked: vendorSourcesTable.lastChecked,
        lastError: vendorSourcesTable.lastError,
        vendorSlug: vendorsTable.slug,
      })
      .from(vendorSourcesTable)
      .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
      .where(
        and(
          eq(vendorSourcesTable.enabled, true),
          eq(vendorsTable.monitored, true),
          eq(vendorsTable.workspaceId, workspaceId),
          ...(allowedVendorIds.length > 0 ? [inArray(vendorsTable.id, allowedVendorIds)] : []),
        ),
      );

    const results: ScanSourceResult[] = [];
    const pausedVendorIds = new Set<number>();
    for (const source of sources) {
      const disabledResult = {
        sourceId: source.id,
        vendorSlug: source.vendorSlug,
        sourceName: source.name,
        url: source.url,
        status: "disabled" as const,
      };
      if (pausedVendorIds.has(source.vendorId)) {
        results.push(disabledResult);
      } else {
        const [vendor] = await db
          .select({ monitored: vendorsTable.monitored })
          .from(vendorsTable)
          .where(eq(vendorsTable.id, source.vendorId));
        if (!vendor?.monitored) {
          pausedVendorIds.add(source.vendorId);
          results.push(disabledResult);
        } else {
          results.push(await collectSource(source, sourceFetcher));
        }
      }
      if (options.onProgress) {
        const completedResults = results.filter(
          (result) => result.status !== "in_progress" && result.status !== "disabled",
        );
        await options.onProgress({
          sourcesChecked: completedResults.length,
          changesDetected: results.filter((result) => result.status === "changed").length,
          unchanged: results.filter(
            (result) => result.status === "unchanged" || result.status === "baseline",
          ).length,
          failed: results.filter((result) => result.status === "failed").length,
        });
      }
    }

    const completedAt = new Date();
    const completedResults = results.filter(
      (result) => result.status !== "in_progress" && result.status !== "disabled",
    );
    return {
      startedAt,
      completedAt,
      sourcesChecked: completedResults.length,
      changesDetected: results.filter((result) => result.status === "changed").length,
      unchanged: results.filter(
        (result) => result.status === "unchanged" || result.status === "baseline",
      ).length,
      failed: results.filter((result) => result.status === "failed").length,
      results,
    };
  } finally {
    if (!options.lock) {
      await lock.release();
    }
  }
}

export function vendorWatchScanIntervalMs(): number {
  const configuredInterval = Number(process.env.VENDOR_WATCH_SCAN_INTERVAL_MS);
  return Number.isFinite(configuredInterval) && configuredInterval >= 60_000
    ? configuredInterval
    : DEFAULT_SCAN_INTERVAL_MS;
}

export async function runScheduledVendorWatchScans(): Promise<void> {
  const workspaceIds = await getActiveWorkspaceIds();
  // Preserve pool headroom and the existing per-workspace/source DB locks.
  for (let index = 0; index < workspaceIds.length; index += 2) {
    await Promise.all(workspaceIds.slice(index, index + 2).map(async (workspaceId) => {
      try {
        const result = await runVendorWatchScan(workspaceId);
        logger.info({
          workspaceId,
          sourcesChecked: result.sourcesChecked,
          changesDetected: result.changesDetected,
          failed: result.failed,
        }, "Vendor source scan completed");
      } catch (error) {
        if (error instanceof WorkspaceScanInProgressError) {
          logger.warn({ workspaceId }, "Skipping scheduled vendor scan because the workspace is already running");
        } else {
          logger.error({ err: error, workspaceId }, "Vendor source scan failed");
        }
      }
    }));
  }
}

export function startVendorWatchScheduler(): NodeJS.Timeout {
  const interval = vendorWatchScanIntervalMs();
  let running = false;

  const run = async () => {
    if (running) {
      logger.warn("Skipping scheduled vendor scan because the previous scan is still running");
      return;
    }
    running = true;
    try {
      await runScheduledVendorWatchScans();
    } catch (error) {
      logger.error({ err: error }, "Vendor workspace discovery failed");
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(run, interval);
  timer.unref();
  return timer;
}

export type VendorCatalogEntry = (typeof providerCatalog)[number];
export type VendorRow = Vendor;