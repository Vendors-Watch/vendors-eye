import { createHash } from "node:crypto";
import { normalizeProviderModelId } from "./vendor-watch-model-identifiers";

export type AdvisoryProduct = {
  name: string;
  versions: string[];
};

export type SecurityAdvisoryRevision = {
  fingerprint: string;
  observedAt: string;
  sourceUrl?: string;
  title: string;
  description: string;
  publishedAt: string | null;
  updatedAt: string | null;
  severity: string | null;
  cves: string[];
  products: AdvisoryProduct[];
};

export type SecurityAdvisoryEvidence = {
  identity: string;
  publisher: "Google Cloud" | "AWS" | "Microsoft";
  publishedAt: string | null;
  updatedAt: string | null;
  severity: string | null;
  cves: string[];
  products: AdvisoryProduct[];
  applicability: "mapped" | "unknown";
  applicabilityEvidence: string | null;
  description: string;
  revisions: SecurityAdvisoryRevision[];
};

export type NormalizedSecurityAdvisory = Omit<
  SecurityAdvisoryRevision,
  "fingerprint" | "observedAt"
> & {
  identity: string;
  sourceUrl: string;
  fingerprint: string;
};

export type AdvisoryWorkspaceMapping = {
  serviceName: string;
  modelIds: string[];
};

export type AwsSecurityBulletinArchiveRecord = {
  identity: string;
  title: string;
  link: string;
  published: string;
};

export const AWS_SECURITY_BULLETIN_ARCHIVE_DIRECTORY_ID =
  "product-categories-security-identity-compliance-security-cards-interactive-security-bulletins";
export const AWS_SECURITY_BULLETIN_ARCHIVE_PAGE_SIZE = 100;

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/giu, "$1")
    .replace(/&#x([0-9a-f]+);/giu, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_match, decimal: string) =>
      String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&nbsp;|&#160;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'");
}

function plainText(value: string): string {
  return decodeXml(value)
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|tr|td|th|ul|ol)>/giu, "\n")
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
    .slice(0, 8_000);
}

function readTag(block: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(
    `<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}\\s*>`,
    "iu",
  ).exec(block);
  return match?.[1] ? decodeXml(match[1]).trim() : "";
}

function readAtomLink(block: string): string {
  for (const [, attributes] of block.matchAll(/<link\b([^>]*)\/?>/giu)) {
    const relation = /\brel=["']([^"']+)["']/iu.exec(attributes ?? "")?.[1];
    if (relation && relation !== "alternate") continue;
    const href = /\bhref=["']([^"']+)["']/iu.exec(attributes ?? "")?.[1];
    if (href) return decodeXml(href);
  }
  return "";
}

function parseDate(value: string): string | null {
  if (!value.trim()) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeAwsBulletinIdentity(value: string): string {
  const trimmed = value.trim();
  const match = /^(?:\d{4}-\d{3}-AWS|AWS-\d{4}-\d{3})(?:v\d+)?$/iu.exec(trimmed);
  return match ? trimmed.replace(/v\d+$/iu, "").toUpperCase() : trimmed;
}

function safeOfficialUrl(value: string, sourceType: string, fallback: string): string {
  try {
    const candidate = new URL(value, fallback);
    const awsSource = sourceType === "aws_security_advisories" ||
      sourceType === "aws_security_advisories_archive";
    const hosts = sourceType === "google_cloud_security_advisories"
      ? new Set(["cloud.google.com", "docs.cloud.google.com"])
      : awsSource
        ? new Set(["aws.amazon.com"])
        : new Set(["msrc.microsoft.com", "api.msrc.microsoft.com"]);
    return candidate.protocol === "https:" &&
      !candidate.username &&
      !candidate.password &&
      hosts.has(candidate.hostname)
      ? candidate.toString()
      : fallback;
  } catch {
    return fallback;
  }
}

function sourceProductPatterns(sourceType: string): Array<{ name: string; pattern: RegExp }> {
  if (
    sourceType === "aws_security_advisories" ||
    sourceType === "aws_security_advisories_archive"
  ) {
    return [
      { name: "Amazon Bedrock", pattern: /\b(?:Amazon\s+)?Bedrock\b/giu },
      { name: "Amazon SageMaker", pattern: /\b(?:Amazon\s+)?SageMaker(?:\s+AI)?\b/giu },
      { name: "Amazon Q", pattern: /\bAmazon\s+Q(?:\s+(?:Developer|Business))?\b/giu },
      { name: "Kiro", pattern: /\bKiro(?:\s+(?:Web|Crew))?\b/giu },
      { name: "Strands Agents", pattern: /\bStrands(?:\s+Agents?(?:\s+Tools?)?)?\b/giu },
    ];
  }
  if (sourceType === "microsoft_security_advisories") {
    return [
      { name: "Azure OpenAI", pattern: /\bAzure\s+OpenAI\b/giu },
      { name: "Azure AI Foundry", pattern: /\bAzure\s+AI\s+Foundry\b/giu },
      { name: "Azure Machine Learning", pattern: /\bAzure\s+Machine\s+Learning\b/giu },
      { name: "Azure AI Services", pattern: /\bAzure\s+AI\s+Services\b/giu },
      { name: "Microsoft 365 Copilot", pattern: /\bMicrosoft\s+365\s+Copilot\b/giu },
      { name: "Microsoft Copilot", pattern: /\bMicrosoft\s+Copilot(?:\s+(?:Studio|for\s+Security|for\s+Microsoft\s+365))?\b/giu },
      { name: "GitHub Copilot", pattern: /\bGitHub\s+Copilot\b/giu },
    ];
  }
  return [
    { name: "Gemini Enterprise Agent Platform", pattern: /\bGemini\s+Enterprise\s+Agent\s+Platform\b/giu },
    { name: "Vertex AI", pattern: /\bVertex\s+AI\b/giu },
    { name: "Vertex AI Experiments", pattern: /\bVertex\s+AI\s+Experiments\b/giu },
    { name: "Gemini", pattern: /\bGemini(?:\s+[A-Za-z][\w.-]*)?\b/giu },
  ];
}

function extractProducts(sourceType: string, text: string): AdvisoryProduct[] {
  const products: AdvisoryProduct[] = [];
  const seen = new Set<string>();
  for (const { name, pattern } of sourceProductPatterns(sourceType)) {
    for (const match of text.matchAll(pattern)) {
      const matchedName = (match[0] ?? name).trim();
      const key = matchedName.toLocaleLowerCase("en-US");
      if (seen.has(key)) continue;
      seen.add(key);
      const start = Math.max(0, (match.index ?? 0) - 180);
      const end = Math.min(text.length, (match.index ?? 0) + matchedName.length + 240);
      const context = text.slice(start, end);
      const versions = [...new Set(
        [...context.matchAll(/\b(?:versions?\s+(?:from\s+)?|before\s+|prior\s+to\s+|up\s+to\s+(?:but\s+not\s+including\s+)?)([\w.+-]+(?:\s+(?:up\s+to|through|before)\s+(?:\([^)]*\)\s*)?(?:version\s+)?[\w.+-]+)?)/giu)]
          .map((version) => version[0]!.trim())
          .filter((value) => value.length <= 180),
      )];
      products.push({ name: matchedName, versions });
    }
  }
  return products;
}

function extractCves(text: string): string[] {
  return [...new Set(text.match(/\bCVE-\d{4}-\d{4,}\b/giu) ?? [])]
    .map((cve) => cve.toUpperCase())
    .sort();
}

function extractSeverity(text: string): string | null {
  const explicit = /(?:severity|risk(?:\s+rating)?|bulletin\s+severity)\s*[:|]?\s*(critical|important|high|medium|moderate|low|informational|none)\b/iu.exec(text)?.[1];
  const tableValue = /\|\s*(critical|important|high|medium|moderate|low|informational)\s*\|/iu.exec(text)?.[1];
  const value = explicit ?? tableValue;
  return value ? value.toLocaleLowerCase("en-US") === "moderate"
    ? "medium"
    : value.toLocaleLowerCase("en-US") : null;
}

function normalizeRecord(
  sourceType: string,
  sourceUrl: string,
  raw: {
    identity: string;
    title: string;
    description: string;
    link: string;
    published: string;
    updated: string;
  },
): NormalizedSecurityAdvisory | null {
  const title = plainText(raw.title);
  const description = plainText(raw.description) || title;
  if (!raw.identity.trim() || !title) return null;
  const evidenceText = `${title}\n${description}`;
  const products = extractProducts(sourceType, evidenceText);
  if (
    (sourceType === "aws_security_advisories" ||
      sourceType === "aws_security_advisories_archive" ||
      sourceType === "microsoft_security_advisories") &&
    products.length === 0
  ) return null;

  const publishedAt = parseDate(raw.published);
  const updatedAt = parseDate(raw.updated);
  const cves = extractCves(evidenceText);
  const severity = extractSeverity(evidenceText);
  const sourceLink = safeOfficialUrl(raw.link, sourceType, sourceUrl);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({
      title,
      description,
      publishedAt,
      updatedAt,
      severity,
      cves,
      products,
    }))
    .digest("hex");
  return {
    identity: normalizeAwsBulletinIdentity(raw.identity).slice(0, 500),
    title,
    description,
    publishedAt,
    updatedAt,
    severity,
    cves,
    products,
    sourceUrl: sourceLink,
    fingerprint,
  };
}

function feedBlocks(raw: string, tagName: "item" | "entry"): string[] {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return [...raw.matchAll(new RegExp(
    `<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}\\s*>`,
    "giu",
  ))].map((match) => match[1] ?? "");
}

export function parseSecurityAdvisoryFeed(
  sourceType: string,
  raw: string,
  sourceUrl: string,
): NormalizedSecurityAdvisory[] {
  if (![
    "google_cloud_security_advisories",
    "aws_security_advisories",
    "microsoft_security_advisories",
  ].includes(sourceType)) {
    throw new Error(`Unsupported security advisory source type: ${sourceType}`);
  }
  if (!/<(?:rss|feed)\b/iu.test(raw)) {
    throw new Error("Security advisory source returned an invalid RSS or Atom document");
  }

  const google = sourceType === "google_cloud_security_advisories";
  const blocks = feedBlocks(raw, google ? "entry" : "item");
  const records: NormalizedSecurityAdvisory[] = [];
  for (const [index, block] of blocks.entries()) {
    const title = readTag(block, "title");
    const description = readTag(block, google ? "content" : "description") ||
      readTag(block, "summary");
    const link = google ? readAtomLink(block) : readTag(block, "link");
    const guid = readTag(block, google ? "id" : "guid");
    const identity = google
      ? (title.match(/\bGCP-\d{4}-\d{2,4}\b/iu)?.[0] ?? guid)
      : sourceType === "aws_security_advisories"
        ? ((guid || link || title).match(/\b(?:\d{4}-\d{3}-AWS|AWS-\d{4}-\d{3})(?:v\d+)?\b/iu)?.[0] ??
          (guid || link || title))
        : (title.match(/\bCVE-\d{4}-\d{4,}\b/iu)?.[0] ??
          link.match(/\/vulnerability\/([^/?#]+)/iu)?.[1] ??
          (guid || link || `${title}-${index}`));
    const published = readTag(block, "published") || readTag(block, "pubDate");
    const updated = readTag(block, "updated") || readTag(block, "dc:date");
    const normalized = normalizeRecord(sourceType, sourceUrl, {
      identity,
      title,
      description,
      link,
      published,
      updated,
    });
    if (normalized) records.push(normalized);
  }

  if (google) {
    const uniqueRevisions = new Map<string, NormalizedSecurityAdvisory>();
    for (const record of records) {
      const key = `${record.identity}\u0000${record.fingerprint}`;
      if (!uniqueRevisions.has(key)) uniqueRevisions.set(key, record);
    }
    return [...uniqueRevisions.values()];
  }

  const deduplicated = new Map<string, NormalizedSecurityAdvisory>();
  for (const record of records) {
    const existing = deduplicated.get(record.identity);
    if (!existing || (record.updatedAt ?? record.publishedAt ?? "") >=
      (existing.updatedAt ?? existing.publishedAt ?? "")) {
      deduplicated.set(record.identity, record);
    }
  }
  return [...deduplicated.values()];
}

export function hasExplicitAwsAiProductEvidence(text: string): boolean {
  return extractProducts("aws_security_advisories_archive", text).length > 0;
}

export function parseAwsSecurityBulletinArchivePage(
  raw: string,
): { records: AwsSecurityBulletinArchiveRecord[]; total: number } {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error("AWS security bulletin archive returned invalid JSON");
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("AWS security bulletin archive returned an invalid response");
  }
  const response = payload as {
    items?: unknown;
    metadata?: { totalHits?: unknown };
  };
  const total = response.metadata?.totalHits;
  if (
    !Array.isArray(response.items) ||
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0
  ) {
    throw new Error("AWS security bulletin archive returned an invalid response");
  }

  const records: AwsSecurityBulletinArchiveRecord[] = [];
  for (const entry of response.items) {
    if (!entry || typeof entry !== "object") {
      throw new Error("AWS security bulletin archive returned an invalid record");
    }
    const item = (entry as { item?: unknown }).item;
    if (!item || typeof item !== "object") {
      throw new Error("AWS security bulletin archive returned an invalid record");
    }
    const fields = item as {
      name?: unknown;
      additionalFields?: Record<string, unknown>;
    };
    const additionalFields = fields.additionalFields;
    const identity = typeof additionalFields?.namePerson === "string"
      ? additionalFields.namePerson
      : typeof fields.name === "string"
        ? fields.name
        : "";
    const title = additionalFields?.title;
    const link = additionalFields?.ctaLink;
    const published = additionalFields?.publishedDate;
    if (
      !/^(?:\d{4}-\d{3}-AWS|AWS-\d{4}-\d{3})(?:v\d+)?$/iu.test(identity) ||
      typeof title !== "string" ||
      !title.trim() ||
      typeof link !== "string" ||
      !link.trim() ||
      typeof published !== "string" ||
      !published.trim()
    ) {
      throw new Error("AWS security bulletin archive returned an incomplete record");
    }
    const identityYear = Number(/\d{4}/u.exec(identity)?.[0]);
    const publishedYear = new Date(published).getUTCFullYear();
    const calendarDate = additionalFields?.date;
    const publicationDate = Number.isFinite(identityYear) &&
      publishedYear !== identityYear &&
      typeof calendarDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/u.test(calendarDate)
      ? calendarDate
      : published;
    records.push({
      identity: normalizeAwsBulletinIdentity(identity),
      title: plainText(title),
      link,
      published: publicationDate,
    });
  }

  return { records, total };
}

function readAwsBulletinDetail(raw: string): {
  title: string;
  body: string;
} | null {
  for (const [, script] of raw.matchAll(
    /<script\b[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script\s*>/giu,
  )) {
    try {
      const payload = JSON.parse(script ?? "") as {
        data?: { items?: Array<{ fields?: Record<string, unknown> }> };
      };
      for (const item of payload.data?.items ?? []) {
        const title = item.fields?.itemHeading;
        const body = item.fields?.itemLongLoc;
        if (typeof title === "string" && typeof body === "string") {
          return { title, body };
        }
      }
    } catch {
      // AWS pages also include unrelated JSON script data; inspect the next block.
    }
  }
  return null;
}

export function parseAwsSecurityBulletinArchiveDetail(
  raw: string,
  record: AwsSecurityBulletinArchiveRecord,
  sourceUrl: string,
): NormalizedSecurityAdvisory | null {
  const detail = readAwsBulletinDetail(raw);
  if (!detail) {
    throw new Error("AWS security bulletin archive returned an invalid bulletin page");
  }
  const descriptionHtml = /<b>\s*Description\s*:\s*<\/b>/iu.test(detail.body)
    ? detail.body.replace(/^.*?<b>\s*Description\s*:\s*<\/b>/isu, "")
    : detail.body;
  return normalizeRecord("aws_security_advisories_archive", sourceUrl, {
    identity: record.identity,
    title: detail.title,
    description: descriptionHtml,
    link: record.link,
    published: record.published,
    updated: "",
  });
}

function normalizedName(value: string): string {
  return value.toLocaleLowerCase("en-US")
    .replace(/\bamazon\s+/gu, "")
    .replace(/\baws\s+/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function containsExactIdentifier(text: string, identifier: string): boolean {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const boundary = "A-Za-z0-9_./:-";
  return new RegExp(`(^|[^${boundary}])${escaped}(?=$|[^${boundary}])`, "iu").test(text);
}

const providerProducts: Record<string, string[]> = {
  "google-cloud": ["Vertex AI"],
  "aws-bedrock": ["Bedrock"],
  "azure-openai": ["Azure OpenAI"],
};

export function resolveAdvisoryApplicability(
  advisory: Pick<NormalizedSecurityAdvisory, "products" | "title" | "description">,
  vendorSlug: string,
  mappings: AdvisoryWorkspaceMapping[],
): Pick<SecurityAdvisoryEvidence, "applicability" | "applicabilityEvidence"> {
  const evidenceText = `${advisory.title}\n${advisory.description}`;
  const productNames = advisory.products.map(({ name }) => normalizedName(name));
  for (const product of providerProducts[vendorSlug] ?? []) {
    if (productNames.some((name) => name === normalizedName(product))) {
      return {
        applicability: "mapped",
        applicabilityEvidence: `Provider product mapping: ${product}`,
      };
    }
  }

  for (const mapping of mappings) {
    for (const productName of productNames) {
      if (productName && normalizedName(mapping.serviceName) === productName) {
        return {
          applicability: "mapped",
          applicabilityEvidence: `Workspace service mapping: ${mapping.serviceName}`,
        };
      }
    }
    for (const modelId of mapping.modelIds) {
      const normalizedModelId = normalizeProviderModelId(modelId);
      if (containsExactIdentifier(evidenceText, modelId) ||
        (normalizedModelId && containsExactIdentifier(evidenceText, normalizedModelId))) {
        return {
          applicability: "mapped",
          applicabilityEvidence: `Workspace model mapping: ${modelId}`,
        };
      }
    }
  }
  return { applicability: "unknown", applicabilityEvidence: null };
}

export function advisoryRevision(
  advisory: NormalizedSecurityAdvisory,
  observedAt = new Date().toISOString(),
): SecurityAdvisoryRevision {
  return {
    fingerprint: advisory.fingerprint,
    observedAt,
    sourceUrl: advisory.sourceUrl,
    title: advisory.title,
    description: advisory.description,
    publishedAt: advisory.publishedAt,
    updatedAt: advisory.updatedAt,
    severity: advisory.severity,
    cves: advisory.cves,
    products: advisory.products,
  };
}
