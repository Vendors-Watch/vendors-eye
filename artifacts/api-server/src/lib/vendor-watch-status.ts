import type { VendorStatusIncidentUpdate } from "@workspace/db";

export const PROVIDER_STATUS_SOURCE_TYPES = [
  "statuspage_incidents",
  "statuspage_maintenance",
  "google_cloud_incidents",
  "aws_status_rss",
  "azure_status_rss",
] as const;

export type ProviderStatusSourceType = (typeof PROVIDER_STATUS_SOURCE_TYPES)[number];

export type NormalizedProviderIncident = {
  incidentIdentity: string;
  kind: "incident" | "maintenance";
  lifecycle: string;
  title: string;
  summary: string;
  impact: string | null;
  startedAt: Date | null;
  providerUpdatedAt: Date | null;
  resolvedAt: Date | null;
  sourceUrl: string;
  updates: VendorStatusIncidentUpdate[];
};

function decodeEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, "$1")
    .replace(/&#x([0-9a-f]+);/giu, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_match, decimal: string) =>
      String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'");
}

function plainText(value: unknown): string {
  if (typeof value !== "string") return "";
  return decodeEntities(value)
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:p|div|li|h[1-6])\s*>/giu, "\n")
    .replace(/<[^>]*>/gu, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/^\s{0,3}#{1,6}\s*/gmu, "")
    .replace(/[*`]/gu, "")
    .replace(/[ \t]+/gu, " ")
    .replace(/\s+([,.;:!?])/gu, "$1")
    .replace(/\n[ \t]+/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
    .slice(0, 12_000);
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function safeEvidenceUrl(value: unknown, sourceUrl: string): string {
  if (typeof value !== "string") return sourceUrl;
  try {
    const candidate = new URL(value);
    const sourceHost = new URL(sourceUrl).hostname;
    const allowedHosts = new Set([
      sourceHost,
      "stspg.io",
      "status.aws.amazon.com",
      "status.azure.com",
      "azure.status.microsoft",
    ]);
    return candidate.protocol === "https:" &&
      !candidate.username &&
      !candidate.password &&
      allowedHosts.has(candidate.hostname)
      ? candidate.toString()
      : sourceUrl;
  } catch {
    return sourceUrl;
  }
}

function newestFirst(updates: VendorStatusIncidentUpdate[]): VendorStatusIncidentUpdate[] {
  return updates.sort((left, right) =>
    (right.createdAt ?? "").localeCompare(left.createdAt ?? ""));
}

function normalizedLifecycle(value: unknown, summary: string, resolvedAt: Date | null): string {
  const status = typeof value === "string" ? value.toLowerCase().replaceAll(" ", "_") : "";
  if (
    resolvedAt ||
    ["resolved", "complete", "completed", "closed"].includes(status) ||
    /\b(resolved|operating normally|service restored|returned to normal|recovered)\b/iu.test(summary)
  ) return "resolved";
  if (["scheduled", "upcoming", "planned"].includes(status)) return "scheduled";
  if (["in_progress", "in progress", "ongoing"].includes(status)) return "in_progress";
  if (["investigating", "identified", "monitoring", "verifying"].includes(status)) return status;
  if (status.includes("outage") || status.includes("disruption")) return "investigating";
  return status || "unknown";
}

function inferredKind(title: string, summary: string, impact?: unknown): "incident" | "maintenance" {
  const impactText = typeof impact === "string" ? impact : "";
  return /maintenance|planned work|scheduled work/iu.test(`${title} ${impactText}`) ||
    /(?:scheduled|planned)\s+maintenance|planned work|scheduled work/iu.test(summary.slice(0, 1_000))
    ? "maintenance"
    : "incident";
}

function statusPageRecords(
  sourceType: "statuspage_incidents" | "statuspage_maintenance",
  payload: unknown,
  sourceUrl: string,
): NormalizedProviderIncident[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Provider status feed returned an invalid document");
  }
  const record = payload as Record<string, unknown>;
  const key = sourceType === "statuspage_maintenance" ? "scheduled_maintenances" : "incidents";
  const items = record[key];
  if (!Array.isArray(items)) throw new Error("Provider status feed is missing its incident list");

  return items.flatMap((rawItem): NormalizedProviderIncident[] => {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return [];
    const item = rawItem as Record<string, unknown>;
    const identity = typeof item.id === "string" || typeof item.id === "number"
      ? String(item.id)
      : "";
    const title = plainText(item.name);
    if (!identity || !title) return [];
    const updates = Array.isArray(item.incident_updates)
      ? newestFirst(item.incident_updates.flatMap((rawUpdate, index): VendorStatusIncidentUpdate[] => {
          if (!rawUpdate || typeof rawUpdate !== "object" || Array.isArray(rawUpdate)) return [];
          const update = rawUpdate as Record<string, unknown>;
          const body = plainText(update.body);
          if (!body) return [];
          return [{
            id: String(update.id ?? `${identity}-${index}`),
            status: String(update.status ?? item.status ?? "unknown"),
            body,
            createdAt: parseDate(update.created_at)?.toISOString() ?? null,
          }];
        })).slice(0, 50)
      : [];
    const summary = updates[0]?.body ?? title;
    const resolvedAt = parseDate(item.resolved_at);
    const kind = sourceType === "statuspage_maintenance"
      ? "maintenance"
      : inferredKind(title, summary, item.impact);
    const inferredLifecycle = normalizedLifecycle(item.status, summary, resolvedAt);
    const lifecycle = kind === "maintenance" && inferredLifecycle === "unknown"
      ? "scheduled"
      : inferredLifecycle;
    return [{
      incidentIdentity: identity,
      kind,
      lifecycle,
      title,
      summary,
      impact: typeof item.impact === "string" ? item.impact : null,
      startedAt: parseDate(item.started_at) ?? parseDate(item.created_at),
      providerUpdatedAt: parseDate(item.updated_at),
      resolvedAt,
      sourceUrl: safeEvidenceUrl(item.shortlink, sourceUrl),
      updates,
    }];
  });
}

function readXmlTag(block: string, tagName: string): string {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}\\s*>`, "iu").exec(block);
  return match?.[1] ? decodeEntities(match[1]).trim() : "";
}

function xmlFeedRecords(sourceType: "aws_status_rss" | "azure_status_rss", raw: string, sourceUrl: string) {
  if (!/<(?:rss|feed)\b/iu.test(raw)) throw new Error("Provider status feed returned an invalid RSS document");
  const items = [...raw.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item\s*>/giu)];
  const parsed: NormalizedProviderIncident[] = [];

  for (const [index, match] of items.entries()) {
    const block = match[1] ?? "";
    const title = plainText(readXmlTag(block, "title"));
    const description = plainText(
      readXmlTag(block, "description") || readXmlTag(block, "content:encoded"),
    );
    const link = plainText(readXmlTag(block, "link"));
    const guid = plainText(readXmlTag(block, "guid"));
    const stableSourceIdentity = sourceType === "aws_status_rss"
      ? (guid || link || `${title}-${index}`).replace(/_\d{9,}$/u, "")
      : (link || guid || `${title}-${index}`).replace(/[?#].*$/u, "");
    if (!title || !stableSourceIdentity) continue;

    const published = parseDate(readXmlTag(block, "pubDate")) ??
      parseDate(readXmlTag(block, "published")) ??
      parseDate(readXmlTag(block, "updated"));
    const kind = inferredKind(title, description);
    const inferredLifecycle = normalizedLifecycle(null, `${title} ${description}`, null);
    const lifecycle = kind === "maintenance" && inferredLifecycle === "unknown"
      ? "scheduled"
      : inferredLifecycle;
    parsed.push({
      incidentIdentity: stableSourceIdentity.slice(0, 500),
      kind,
      lifecycle,
      title,
      summary: description || title,
      impact: null,
      startedAt: published,
      providerUpdatedAt: published,
      resolvedAt: lifecycle === "resolved" ? published : null,
      sourceUrl: safeEvidenceUrl(link, sourceUrl),
      updates: [{
        id: guid || `${stableSourceIdentity}-${published?.toISOString() ?? index}`,
        status: lifecycle,
        body: description || title,
        createdAt: published?.toISOString() ?? null,
      }],
    });
  }

  // AWS publishes a new RSS item for each update, with the incident identity
  // in the GUID fragment and the update timestamp as its final suffix.
  const byIdentity = new Map<string, NormalizedProviderIncident>();
  for (const incident of parsed) {
    const previous = byIdentity.get(incident.incidentIdentity);
    if (!previous) {
      byIdentity.set(incident.incidentIdentity, incident);
      continue;
    }
    const allUpdates = [...previous.updates, ...incident.updates]
      .sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? ""))
      .slice(0, 50);
    const latest = allUpdates[0];
    byIdentity.set(incident.incidentIdentity, {
      ...incident,
      ...(latest ? {
        summary: latest.body,
        lifecycle: latest.status,
      } : {}),
      updates: allUpdates,
      startedAt: previous.startedAt && incident.startedAt
        ? new Date(Math.min(previous.startedAt.getTime(), incident.startedAt.getTime()))
        : previous.startedAt ?? incident.startedAt,
    });
  }
  return [...byIdentity.values()];
}

export function parseProviderStatusFeed(
  sourceType: string,
  raw: string,
  sourceUrl: string,
): NormalizedProviderIncident[] {
  if (sourceType === "statuspage_incidents" || sourceType === "statuspage_maintenance") {
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error("Provider status feed returned invalid JSON");
    }
    return statusPageRecords(sourceType, payload, sourceUrl);
  }
  if (sourceType === "google_cloud_incidents") {
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error("Provider status feed returned invalid JSON");
    }
    if (!Array.isArray(payload)) throw new Error("Google Cloud status feed returned an invalid incident list");
    return payload.flatMap((rawItem): NormalizedProviderIncident[] => {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return [];
      const item = rawItem as Record<string, unknown>;
      const identity = String(item.id ?? item.number ?? "");
      const updates = Array.isArray(item.updates)
        ? newestFirst(item.updates.flatMap((rawUpdate, index): VendorStatusIncidentUpdate[] => {
            if (!rawUpdate || typeof rawUpdate !== "object" || Array.isArray(rawUpdate)) return [];
            const update = rawUpdate as Record<string, unknown>;
            const body = plainText(update.text);
            if (!body) return [];
            return [{
              id: `${identity}-${String(update.created ?? index)}`,
              status: String(update.status ?? "update"),
              body,
              createdAt: parseDate(update.modified)?.toISOString() ??
                parseDate(update.created)?.toISOString() ?? null,
            }];
          })).slice(0, 50)
        : [];
      const summary = updates[0]?.body ?? plainText(item.external_desc);
      const resolvedAt = parseDate(item.end);
      const title = plainText(item.external_desc) || `Google Cloud incident ${identity}`;
      if (!identity) return [];
      const kind = inferredKind(title, summary, item.status_impact);
      const inferredLifecycle = normalizedLifecycle(item.status_impact, `${summary} ${title}`, resolvedAt);
      const lifecycle = kind === "maintenance" && inferredLifecycle === "unknown"
        ? "scheduled"
        : inferredLifecycle;
      return [{
        incidentIdentity: identity,
        kind,
        lifecycle,
        title,
        summary: summary || title,
        impact: typeof item.status_impact === "string" ? item.status_impact : null,
        startedAt: parseDate(item.begin) ?? parseDate(item.created),
        providerUpdatedAt: parseDate(item.modified),
        resolvedAt,
        sourceUrl,
        updates,
      }];
    });
  }
  if (sourceType === "aws_status_rss" || sourceType === "azure_status_rss") {
    return xmlFeedRecords(sourceType, raw, sourceUrl);
  }
  throw new Error(`Unsupported provider status source type: ${sourceType}`);
}

export function isProviderStatusSourceType(value: string): value is ProviderStatusSourceType {
  return (PROVIDER_STATUS_SOURCE_TYPES as readonly string[]).includes(value);
}

export function providerIncidentHasMeaningfulUpdate(
  previous: Pick<
    NormalizedProviderIncident,
    "kind" | "lifecycle" | "title" | "summary" | "impact" | "resolvedAt" | "updates"
  >,
  next: Pick<
    NormalizedProviderIncident,
    "kind" | "lifecycle" | "title" | "summary" | "impact" | "resolvedAt" | "updates"
  >,
): boolean {
  const comparable = (incident: typeof previous) => ({
    kind: incident.kind,
    lifecycle: incident.lifecycle,
    title: incident.title,
    summary: incident.summary,
    impact: incident.impact,
    resolvedAt: incident.resolvedAt?.toISOString() ?? null,
    updates: incident.updates.map(({ status, body }) => ({ status, body })),
  });
  return JSON.stringify(comparable(previous)) !== JSON.stringify(comparable(next));
}
