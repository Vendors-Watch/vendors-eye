// Decision-brief email templates for Vendors Eye. Tables + inline styles only.

export type UrgentAlertEmailInput = {
  workspaceName: string;
  vendorName: string;
  title: string;
  modelId?: string | null;
  summary: string | null;
  whyItMatters: string | null;
  recommendation: string | null;
  score: number;
  threshold: number;
  effectiveDate: string | null;
  detectedAt: Date;
  severity: string | null;
  confidence: number | null;
  category: string | null;
  impactedAreas: string[] | null;
  evidenceUrl: string;
};

export type WeeklyDigestChange = {
  id: number;
  vendorName: string;
  title: string;
  modelId?: string | null;
  summary: string | null;
  whyItMatters?: string | null;
  category: string | null;
  severity: string | null;
  score: number | null;
  effectiveDate: string | null;
  confidence: number | null;
  analysisStatus: string;
  reviewStatus?: string | null;
  ownerName?: string | null;
  mappedServices?: string[];
  assignedNextStep?: string | null;
  servicePlans?: Array<{
    serviceName: string;
    ownerName: string | null;
    status: string;
    effectiveDate: string;
    nextStep: string;
  }>;
  recommendation?: string | null;
  evidenceUrl?: string;
};

export type WeeklyDigestEmailInput = {
  workspaceName: string;
  generatedAt: Date;
  timeZone?: string;
  unresolvedCount: number;
  upcomingCount: number;
  changes: WeeklyDigestChange[];
};

export type RenderedEmail = { subject: string; html: string; text: string };

const C = {
  ink: "#1c343a", muted: "#5d716f", paper: "#f6f3eb", card: "#fbfbf4",
  line: "#d9d9cf", teal: "#2e786c", deep: "#173f44", gold: "#d39d46",
  goldBg: "#faf3df", goldLine: "#ead7af", red: "#a8372f", redBg: "#f8e6e3",
};
const DARK = {
  page: "#10191b", card: "#1c2a2c", ink: "#f2f3ed", muted: "#bdcbc5",
  line: "#465657", header: "#102b2e", headerBrand: "#f2f3ed", headerAccent: "#f2cf83",
  headerMuted: "#bdcbc5", pill: "#254641", pillText: "#bde5d4", pillVendor: "#254641",
  pillVendorText: "#d5e9dc", pillGold: "#493a1c", pillGoldText: "#f2cf83",
  pillRed: "#542521", pillRedText: "#ffd2cc", pillNeutral: "#2b3a37",
  pillNeutralText: "#c5d6ce", action: "#3e351f", actionBorder: "#75643c",
  actionAccent: "#f2cf83", link: "#83d9c7", button: "#23695d", buttonText: "#ffffff",
  buttonSecondaryText: "#a7e4d7", unavailable: "#ffaaa1", upcoming: "#493a1c",
  upcomingEdge: "#f2cf83", failedText: "#ffd2cc", pendingText: "#f2cf83",
  countGreen: "#203b31",
};
const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const MONO = "'SFMono-Regular',Menlo,Consolas,monospace";

const DARK_MODE_RULES: Array<[string, string]> = [
  [".ve-page", `background-color:${DARK.page}`],
  [".ve-shell", `color:${DARK.ink}`],
  [".ve-header", `background-color:${DARK.header}`],
  [".ve-header-brand", `color:${DARK.headerBrand}`],
  [".ve-header-accent", `color:${DARK.headerAccent}`],
  [".ve-header-muted", `color:${DARK.headerMuted}`],
  [".ve-card", `background-color:${DARK.card};border-color:${DARK.line};color:${DARK.ink}`],
  [".ve-ink", `color:${DARK.ink}`],
  [".ve-muted", `color:${DARK.muted}`],
  [".ve-line", `border-color:${DARK.line}`],
  [".ve-pill", `background-color:${DARK.pill};color:${DARK.pillText}`],
  [".ve-pill-vendor", `background-color:${DARK.pillVendor};color:${DARK.pillVendorText}`],
  [".ve-pill-gold", `background-color:${DARK.pillGold};color:${DARK.pillGoldText}`],
  [".ve-pill-red", `background-color:${DARK.pillRed};color:${DARK.pillRedText}`],
  [".ve-pill-neutral", `background-color:${DARK.pillNeutral};color:${DARK.pillNeutralText}`],
  [".ve-action", `background-color:${DARK.action};border-color:${DARK.actionBorder}`],
  [".ve-action-accent", `color:${DARK.actionAccent}`],
  [".ve-link", `color:${DARK.link}`],
  [".ve-button", `background-color:${DARK.button};border-color:${DARK.button}`],
  [".ve-button a", `color:${DARK.buttonText}`],
  [".ve-button-secondary", `background-color:${DARK.card};border-color:${DARK.button}`],
  [".ve-button-secondary a", `color:${DARK.buttonSecondaryText}`],
  [".ve-unavailable", `color:${DARK.unavailable}`],
  [".ve-upcoming", `background-color:${DARK.upcoming};border-color:${DARK.actionBorder}`],
  [".ve-upcoming-edge", `border-left-color:${DARK.upcomingEdge}`],
  [".ve-change-failed", `background-color:${DARK.pillRed};border-color:${DARK.line}`],
  [".ve-failed", `background-color:${DARK.pillRed};color:${DARK.failedText}`],
  [".ve-pending", `background-color:${DARK.pillGold};color:${DARK.pendingText}`],
  [".ve-count-green", `background-color:${DARK.countGreen};border-color:${DARK.line}`],
];
const MOBILE_EMAIL_CSS =
  "@media screen and (min-width:481px){.ve-digest-total{display:table-cell!important;width:50%!important;padding:0 6px 0 0!important}.ve-digest-total-last{padding:0 0 0 6px!important}}";
const darkModeCss = (selectorPrefix: string) =>
  DARK_MODE_RULES.map(([selector, declarations]) =>
    `${selectorPrefix} ${selector}{${declarations.split(";").map((declaration) => `${declaration} !important`).join(";")}}`,
  ).join("");

const esc = (v: unknown) =>
  String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const clean = (v: unknown) =>
  String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/[\r\n]+/g, " ").trim();
const safeUrl = (u: string | null | undefined) => {
  try {
    const p = new URL(String(u ?? "").trim());
    return p.protocol === "http:" || p.protocol === "https:" ? p.toString() : null;
  } catch { return null; }
};
const label = (v: string | null | undefined) => {
  const s = clean(v).replace(/[_-]+/g, " ");
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : null;
};
const pct = (c: number | null) =>
  c == null || !Number.isFinite(c) ? null : `${Math.round(c)}%`;
function safeTimeZone(timeZone?: string | null) {
  if (!timeZone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(0));
    return timeZone;
  } catch {
    return "UTC";
  }
}
const day = (d: Date, timeZone?: string) => {
  if (Number.isNaN(d.getTime())) return "unknown time";
  if (!timeZone) return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: safeTimeZone(timeZone),
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d);
};
function dateOnlyDayNumber(value: string | null | undefined): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean(value));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const timestamp = Date.UTC(year, month - 1, date);
  const parsed = new Date(timestamp);
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== date) {
    return null;
  }
  return Math.floor(timestamp / 86_400_000);
}
function localDayNumber(value: Date, timeZone?: string): number | null {
  if (Number.isNaN(value.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value;
  const key = `${part("year")}-${part("month")}-${part("day")}`;
  return dateOnlyDayNumber(key);
}
function formatEffectiveDate(
  date: string | null | undefined,
  generatedAt: Date,
  timeZone?: string,
) {
  const dayNumber = dateOnlyDayNumber(date);
  if (dayNumber === null) return "No effective date found";
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(dayNumber * 86_400_000));
  const today = localDayNumber(generatedAt, timeZone);
  if (today === null) return formatted;
  const difference = dayNumber - today;
  if (difference === 0) return `${formatted} (today)`;
  if (difference === 1) return `${formatted} (tomorrow)`;
  if (difference > 1) return `${formatted} (in ${difference} days)`;
  if (difference === -1) return `${formatted} (1 day past)`;
  return `${formatted} (${Math.abs(difference)} days past)`;
}
const num = (n: number | null) => (n == null || !Number.isFinite(n) ? null : String(Math.round(n)));

const NOTE = "Impact score is an automated assessment of how much a change may matter. It is not a confirmed incident or outage.";

function modelIdMarkup(modelId: string) {
  return `<p class="ve-muted" style="margin:8px 0 0;font-size:14px;line-height:20px;color:${C.muted};"><strong>Model ID:</strong> <span style="display:inline-block;max-width:100%;font-family:${MONO};word-break:break-all;overflow-wrap:anywhere;word-wrap:break-word;">${esc(modelId)}</span></p>`;
}

function shell(preheader: string, workspace: string, kicker: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><style type="text/css">${MOBILE_EMAIL_CSS}@media (prefers-color-scheme:dark){${darkModeCss("")}}${darkModeCss("[data-ogsc]")}</style><title>${esc(kicker)}</title></head>
<body class="ve-page" style="margin:0;padding:0;background:${C.paper};"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.paper};font-size:1px;line-height:1px;">${esc(preheader)}${"&nbsp;&zwnj;".repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="ve-page" style="background:${C.paper};"><tr><td align="center" style="padding:20px 12px;">
<!--[if mso]><table role="presentation" width="640" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="ve-shell" style="max-width:640px;font-family:${SANS};color:${C.ink};">
<tr><td class="ve-header" style="background:${C.deep};padding:16px 22px;border-radius:10px 10px 0 0;"><span class="ve-header-brand" style="font-size:16px;font-weight:700;color:#e8f0e7;">Vendors Eye</span> <span class="ve-header-accent" style="font-family:${MONO};font-size:11px;letter-spacing:1px;text-transform:uppercase;color:${C.gold};">&nbsp;/ ${esc(kicker)}</span><div class="ve-header-muted" style="font-size:13px;color:#abc2ba;padding-top:4px;overflow-wrap:anywhere;word-break:break-word;">Workspace: ${esc(workspace)}</div></td></tr>
<tr><td class="ve-card" style="background:${C.card};border:1px solid ${C.line};border-top:0;border-radius:0 0 10px 10px;padding:24px 22px;">${body}</td></tr>
<tr><td class="ve-muted" style="padding:16px 6px;font-size:12px;line-height:18px;color:${C.muted};overflow-wrap:anywhere;word-break:break-word;">${esc(NOTE)} You receive this because notifications are enabled for ${esc(workspace)}.</td></tr>
</table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`;
}

function pill(text: string, bg = "#e1ede5", fg = C.teal, variant = "ve-pill") {
  return `<span class="${variant}" style="display:inline-block;max-width:100%;box-sizing:border-box;overflow-wrap:anywhere;word-break:break-word;background:${bg};color:${fg};font-family:${MONO};font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;padding:4px 8px;border-radius:4px;margin:0 6px 6px 0;">${esc(text)}</span>`;
}
function section(title: string, inner: string, tone = C.muted) {
  return `<p class="ve-muted" style="margin:22px 0 6px;font-family:${MONO};font-size:11px;letter-spacing:1px;text-transform:uppercase;color:${tone};">${esc(title)}</p>${inner}`;
}
const para = (t: string) => `<p class="ve-ink" style="margin:0;font-size:16px;line-height:24px;color:${C.ink};">${esc(t)}</p>`;
function button(url: string, text: string, primary = true) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:14px 0 4px;"><tr><td class="${primary ? "ve-button" : "ve-button-secondary"}" style="background:${primary ? C.teal : C.card};border:2px solid ${C.teal};border-radius:7px;padding:13px 20px;"><a href="${esc(url)}" style="display:inline-block;font-size:16px;font-weight:700;color:${primary ? "#f1f5ee" : C.teal};text-decoration:none;">${esc(text)}</a></td></tr></table>`;
}
function facts(rows: Array<[string, string]>) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="ve-line" style="border-top:1px solid ${C.line};margin-top:8px;">${rows.map(([k, v]) =>
    `<tr><td class="ve-line" style="padding:10px 0;border-bottom:1px solid ${C.line};font-size:14px;line-height:20px;"><span class="ve-muted" style="display:block;font-family:${MONO};font-size:11px;letter-spacing:.8px;text-transform:uppercase;color:${C.muted};">${esc(k)}</span><span class="ve-ink" style="font-size:16px;color:${C.ink};">${esc(v)}</span></td></tr>`).join("")}</table>`;
}

export function renderUrgentAlertEmail(i: UrgentAlertEmailInput): RenderedEmail {
  const vendor = clean(i.vendorName) || "Unknown vendor";
  const title = clean(i.title) || "Untitled change";
  const modelId = clean(i.modelId) || null;
  const sev = label(i.severity);
  const conf = pct(i.confidence);
  const url = safeUrl(i.evidenceUrl);
  const areas = (i.impactedAreas ?? []).map(clean).filter(Boolean);
  const eff = clean(i.effectiveDate) || null;
  const cat = label(i.category);
  const summary = clean(i.summary) || null;
  const why = clean(i.whyItMatters) || null;
  const rec = clean(i.recommendation) || null;
  const score = num(i.score) ?? "not available";
  const thr = num(i.threshold) ?? "not available";
  const subject = `${sev ? sev + ": " : "Review: "}${vendor} - ${title}`.slice(0, 180);
  const pre = `${vendor}${sev ? ", " + sev.toLowerCase() + " severity" : ""}. ${rec ? "Suggested next step: " + rec : "Open the source to review the change."}`.slice(0, 200);
  const none = "Not provided";

  const body = `
<p style="margin:0 0 10px;">${pill(vendor, C.deep, "#e8f0e7", "ve-pill-vendor")}${pill(sev ? `Severity: ${sev}` : "Severity not provided", C.goldBg, "#95651f", "ve-pill-gold")}${pill(`Impact ${score}/100`)}${cat ? pill(cat, "#e7eeea", C.muted, "ve-pill-neutral") : ""}</p>
<h1 class="ve-ink" style="margin:0;font-size:26px;line-height:32px;font-weight:700;color:${C.ink};">${esc(title)}</h1>
<p class="ve-muted" style="margin:8px 0 0;font-size:14px;line-height:21px;color:${C.muted};">Effective date: ${esc(eff ?? "not specified")}<br>Detected ${esc(day(i.detectedAt))}</p>
${modelId ? modelIdMarkup(modelId) : ""}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;"><tr><td class="ve-action" style="background:${C.goldBg};border:1px solid ${C.goldLine};border-left:5px solid ${C.gold};border-radius:7px;padding:16px;">
<span class="ve-action-accent" style="font-family:${MONO};font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#95651f;">Suggested next action</span>
<p class="ve-ink" style="margin:6px 0 0;font-size:18px;line-height:26px;font-weight:700;color:${C.ink};">${esc(rec ?? "No recommendation was provided. Review the source evidence and decide whether this affects your use.")}</p></td></tr></table>
${url ? button(url, "Read the source evidence") : `<p class="ve-unavailable" style="margin:12px 0 0;font-size:15px;color:${C.red};">Source link unavailable or invalid.</p>`}
${section("Evidence-based summary", para(summary ?? "No analyzed summary is available for this change."))}
${section("Analysis", para(why ?? "No explanation of why this matters was provided.") + (areas.length ? `<p class="ve-muted" style="margin:12px 0 4px;font-size:14px;color:${C.muted};">Possibly affected areas</p><p style="margin:0;">${areas.map((a) => pill(a)).join("")}</p>` : `<p class="ve-muted" style="margin:12px 0 0;font-size:14px;color:${C.muted};">Impacted areas: not provided.</p>`))}
${section("Key facts", facts([
    ["Impact score", `${score} of 100. Alert triggers at ${thr} or higher.`],
    ["Confidence in analysis", conf ?? none],
    ["Effective date", eff ?? "No effective date found"],
  ]))}`;

  const text = [
    `VENDORS EYE urgent alert - ${clean(i.workspaceName)}`, "",
    `${vendor}: ${title}`, `Severity: ${sev ?? none}`, `Category: ${cat ?? none}`, `Detected: ${day(i.detectedAt)}`, "",
    ...(modelId ? [`Model ID: ${modelId}`, ""] : []),
    "SUGGESTED NEXT ACTION", rec ?? "No recommendation was provided. Review the source evidence and decide whether this affects your use.", "",
    "EVIDENCE-BASED SUMMARY", summary ?? "No analyzed summary is available for this change.", "",
    "ANALYSIS", why ?? "No explanation of why this matters was provided.",
    `Possibly affected areas: ${areas.length ? areas.join(", ") : "not provided"}`, "",
    "KEY FACTS", `Impact score: ${score} of 100 (alert triggers at ${thr} or higher)`,
    `Confidence in analysis: ${conf ?? none}`, `Effective date: ${eff ?? "No effective date found"}`, "",
    `Source evidence: ${url ?? "unavailable"}`, "", NOTE,
  ].join("\n");
  return { subject, html: shell(pre, clean(i.workspaceName), "Urgent alert", body), text };
}

const analysisRank = (c: WeeklyDigestChange) =>
  c.analysisStatus === "complete" ? 0 : c.analysisStatus === "failed" ? 2 : 1;

export function renderWeeklyDigestEmail(i: WeeklyDigestEmailInput): RenderedEmail {
  const ws = clean(i.workspaceName);
  const timeZone = safeTimeZone(i.timeZone);
  const documentationChanges = i.changes.filter((change) => change.category === "documentation");
  const changes = i.changes.filter((change) => change.category !== "documentation").sort((a, b) => {
    const statusOrder = analysisRank(a) - analysisRank(b);
    if (statusOrder) return statusOrder;
    const aDays = dateOnlyDayNumber(a.effectiveDate);
    const bDays = dateOnlyDayNumber(b.effectiveDate);
    const today = localDayNumber(i.generatedAt, timeZone);
    const aNearDeadline = aDays !== null && today !== null && aDays - today <= 30;
    const bNearDeadline = bDays !== null && today !== null && bDays - today <= 30;
    if (aNearDeadline !== bNearDeadline) return aNearDeadline ? -1 : 1;
    if (aNearDeadline && bNearDeadline && aDays !== bDays) return (aDays ?? 0) - (bDays ?? 0);
    const scoreDifference = (b.score ?? -1) - (a.score ?? -1);
    if (scoreDifference) return scoreDifference;
    if (aDays !== null && bDays !== null && aDays !== bDays) return aDays - bDays;
    return a.id - b.id;
  });
  const mainChanges = changes.slice(0, 5);
  const empty = i.unresolvedCount === 0;
  const subject = empty
    ? "Vendors Eye weekly digest: nothing needs review"
    : `Vendors Eye weekly digest: ${i.unresolvedCount} unresolved, ${i.upcomingCount} with upcoming dates`;
  const lead = mainChanges[0] ?? documentationChanges[0];
  const pre = empty
    ? "No unresolved vendor changes this week."
    : `${mainChanges.length} prioritized changes. ${lead ? `Review: ${clean(lead.vendorName)} - ${clean(lead.title)}` : "Documentation updates and analysis status are summarized below."}`.slice(0, 200);

  const item = (c: WeeklyDigestChange) => {
    const done = c.analysisStatus === "complete";
    const failed = c.analysisStatus === "failed";
    const url = safeUrl(c.evidenceUrl);
    const sev = done ? label(c.severity) : null;
    const sc = done ? num(c.score) : null;
    const conf = done ? pct(c.confidence) : null;
    const rec = done ? clean(c.recommendation) : "";
    const modelId = clean(c.modelId) || null;
    const bg = done ? C.card : failed ? C.redBg : "#eeeee5";
    const edge = done ? C.teal : failed ? C.red : C.gold;
    const status = done ? null : failed ? "Analysis failed. No score or recommendation available." : "Analysis pending. No score or recommendation yet.";
    const cardClass = failed ? "ve-change-card ve-change-failed" : done ? "ve-change-card ve-card" : "ve-change-card ve-upcoming";
    const edgeClass = done ? "" : "ve-upcoming-edge";
    const date = formatEffectiveDate(c.effectiveDate, i.generatedAt, timeZone);
    const reviewStatus = label(c.reviewStatus ?? "needs_review") ?? "Needs review";
    const owner = clean(c.ownerName) || "Unassigned";
    const mappedServices = (c.mappedServices ?? []).map(clean).filter(Boolean);
    const nextStep = clean(c.assignedNextStep) || rec || "Review the evidence, confirm applicability, and assign an owner.";
    const servicePlans = c.servicePlans ?? [];
    const nextStepLabel = clean(c.assignedNextStep)
      ? "Assigned next step"
      : servicePlans.length > 1
        ? "Per-service next steps"
        : "Next step";
    const changeUrl = `https://vendorseye.com/app/changes/${c.id}`;
    const impactContext = mappedServices.length
      ? `Mapped services to check: ${mappedServices.join(", ")}. This mapping indicates possible relevance, not confirmed impact.`
      : "No mapped service is currently linked to this change.";
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;"><tr><td class="${cardClass} ${edgeClass}" style="background:${bg};border:1px solid ${C.line};border-left:5px solid ${edge};border-radius:7px;padding:16px;">
<p style="margin:0 0 8px;">${pill(clean(c.vendorName) || "Unknown vendor", C.deep, "#e8f0e7", "ve-pill-vendor")}${sev ? pill(`Severity: ${sev}`, C.goldBg, "#95651f", "ve-pill-gold") : ""}${sc !== null ? pill(`Impact ${sc}/100`) : ""}${label(c.category) ? pill(label(c.category) as string, "#e7eeea", C.muted, "ve-pill-neutral") : ""}${status ? pill(failed ? "Analysis failed" : "Analysis pending", failed ? C.red : C.gold, "#fff", failed ? "ve-pill-red" : "ve-pill-gold") : ""}</p>
<p class="ve-ink" style="margin:0;font-size:19px;line-height:25px;font-weight:700;color:${C.ink};">${esc(clean(c.title) || "Untitled change")}</p>
${modelId ? modelIdMarkup(modelId) : ""}
<p class="ve-ink" style="margin:8px 0 0;font-size:15px;line-height:22px;color:${C.ink};">${done ? `<span class="ve-muted" style="color:${C.muted};">Evidence-based summary: </span>${esc(clean(c.summary) || "No analyzed summary available.")}` : "A validated summary is not available until analysis completes. Review the source evidence."}</p>
${done && clean(c.whyItMatters) ? `<p class="ve-muted" style="margin:8px 0 0;font-size:14px;line-height:21px;color:${C.muted};"><strong>Scope and conditions:</strong> ${esc(clean(c.whyItMatters))}</p>` : ""}
${status ? `<p class="${failed ? "ve-failed" : "ve-pending"}" style="margin:8px 0 0;font-size:14px;line-height:20px;font-weight:700;color:${failed ? C.red : "#95651f"};">${esc(status)}</p>` : ""}
<p class="ve-muted" style="margin:10px 0 0;font-size:14px;line-height:21px;color:${C.muted};"><strong>Review:</strong> ${esc(reviewStatus)} · <strong>Owner:</strong> ${esc(owner)}</p>
<p class="ve-muted" style="margin:6px 0 0;font-size:14px;line-height:21px;color:${C.muted};">${esc(impactContext)}</p>
${servicePlans.length ? `<p class="ve-muted" style="margin:8px 0 0;font-size:13px;line-height:20px;color:${C.muted};"><strong>Service review plans:</strong></p><ul style="margin:2px 0 0;padding-left:20px;">${servicePlans.map((plan) => `<li class="ve-muted" style="margin:0 0 5px;font-size:13px;line-height:20px;color:${C.muted};"><strong>${esc(plan.serviceName)}</strong> — ${esc(label(plan.status) ?? "Needs review")}; owner ${esc(clean(plan.ownerName) || "Unassigned")}; effective ${esc(formatEffectiveDate(plan.effectiveDate, i.generatedAt, timeZone))}. Next step: ${esc(plan.nextStep)}</li>`).join("")}</ul>` : ""}
<p class="ve-ink" style="margin:8px 0 0;font-size:15px;line-height:22px;"><strong class="ve-action-accent" style="color:#95651f;">${esc(nextStepLabel)}: </strong>${esc(servicePlans.length > 1 && !clean(c.assignedNextStep) ? "See the service review plans above." : nextStep)}</p>
<p class="ve-muted" style="margin:8px 0 0;font-size:13px;line-height:19px;color:${C.muted};"><strong>Effective date:</strong> ${esc(date)}${done ? ` · <strong>Evidence confidence:</strong> ${esc(conf ?? "not provided")}` : ""}</p>
${done ? `<p class="ve-muted" style="margin:6px 0 0;font-size:12px;line-height:18px;color:${C.muted};">Evidence confidence reflects support for the analysis, not the probability that your mapped service is affected.</p>` : ""}
<p style="margin:10px 0 0;font-size:15px;"><a class="ve-link" href="${esc(changeUrl)}" style="color:${C.teal};font-weight:700;">Open change review</a>${url ? ` · <a class="ve-link" href="${esc(url)}" style="color:${C.teal};font-weight:700;">Read source evidence</a>` : ""}</p>
</td></tr></table>`;
  };

  const summaryBlock = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td class="ve-digest-total" style="display:block;width:100%;padding:0 0 8px;"><div class="ve-action" style="background:${C.goldBg};border:1px solid ${C.goldLine};border-radius:7px;padding:12px;"><span class="ve-ink" style="font-size:32px;font-weight:700;color:${C.ink};">${i.unresolvedCount}</span><br><span class="ve-muted" style="font-size:14px;color:${C.muted};">unresolved changes</span></div></td>
<td class="ve-digest-total ve-digest-total-last" style="display:block;width:100%;padding:0;"><div class="ve-count-green" style="background:#e1ede5;border:1px solid #c7d9ce;border-radius:7px;padding:12px;"><span class="ve-ink" style="font-size:32px;font-weight:700;color:${C.ink};">${i.upcomingCount}</span><br><span class="ve-muted" style="font-size:14px;color:${C.muted};">with upcoming effective dates</span></div></td></tr></table>`;

  const docsBlock = documentationChanges.length
    ? section("Documentation-only updates", `<ul style="margin:6px 0 0;padding-left:20px;">${documentationChanges.map((change) => {
      const url = safeUrl(change.evidenceUrl);
      const changeUrl = `https://vendorseye.com/app/changes/${change.id}`;
      return `<li class="ve-muted" style="margin:0 0 7px;font-size:14px;line-height:20px;color:${C.muted};"><strong>${esc(clean(change.vendorName) || "Unknown vendor")}</strong> — <a class="ve-link" href="${esc(changeUrl)}" style="color:${C.teal};">${esc(clean(change.title) || "Documentation update")}</a>${url ? ` · <a class="ve-link" href="${esc(url)}" style="color:${C.teal};">source</a>` : ""}</li>`;
    }).join("")}</ul>`)
    : "";
  const allChangesLink = `<p style="margin:18px 0 0;font-size:15px;"><a class="ve-link" href="https://vendorseye.com/app/changes" style="color:${C.teal};font-weight:700;">View the complete change log (${i.unresolvedCount} open changes)</a></p>`;
  const body = empty
    ? `<h1 class="ve-ink" style="margin:0;font-size:26px;line-height:32px;color:${C.ink};">Nothing needs review</h1>${para("No unresolved vendor changes were open when this digest was generated. This is a snapshot of your review queue, not a guarantee that providers are risk-free. Urgent alerts follow your workspace notification settings.")}<p class="ve-muted" style="margin:14px 0 0;font-size:14px;color:${C.muted};">Generated ${esc(day(i.generatedAt, timeZone))}</p>`
    : `<h1 class="ve-ink" style="margin:0;font-size:26px;line-height:32px;color:${C.ink};">Weekly decision brief</h1><p class="ve-muted" style="margin:8px 0 16px;font-size:14px;color:${C.muted};">Generated ${esc(day(i.generatedAt, timeZone))}. The first five non-documentation changes are prioritized by evidence readiness, near-term effective dates, and impact score. Documentation-only items are grouped below.</p>${summaryBlock}
<p class="ve-muted" style="margin:12px 0 0;font-size:13px;line-height:19px;color:${C.muted};">Analysis confidence measures how strongly source evidence supports the assessment; it is not the likelihood that a mapped service is affected. A service mapping indicates possible relevance, not confirmed impact.</p>
${section("Prioritized changes", mainChanges.map(item).join(""))}
${changes.length > mainChanges.length ? `<p class="ve-muted" style="margin:4px 0 0;font-size:14px;color:${C.muted};">${changes.length - mainChanges.length} additional non-documentation changes are in the complete change log.</p>` : ""}
${docsBlock}${allChangesLink}`;

  const tItem = (c: WeeklyDigestChange, n: number) => {
    const done = c.analysisStatus === "complete";
    const failed = c.analysisStatus === "failed";
    const textNextStep = done
      ? clean(c.assignedNextStep) ||
        ((c.servicePlans?.length ?? 0) > 1
          ? "See the per-service plans above."
          : clean(c.recommendation) || "Review the evidence, confirm applicability, and assign an owner.")
      : "Retry the analysis, then review the source evidence.";
    return [
      `${n}. ${clean(c.vendorName)}: ${clean(c.title)}`,
      ...(clean(c.modelId) ? [`   Model ID: ${clean(c.modelId)}`] : []),
      done
        ? `   Evidence-based summary: ${clean(c.summary) || "No analyzed summary available."}`
        : "   A validated summary is not available until analysis completes. Review the source evidence.",
      done
        ? `   Severity: ${label(c.severity) ?? "not provided"} | Impact: ${num(c.score) ?? "not provided"}/100 | Evidence confidence: ${pct(c.confidence) ?? "not provided"}`
        : `   ${failed ? "Analysis failed" : "Analysis pending"}. No score or recommendation available.`,
      done
        ? `   Scope and conditions: ${clean(c.whyItMatters) || clean(c.summary) || "Not provided"}`
        : "   Scope and conditions: Not available until analysis completes.",
      `   Review: ${label(c.reviewStatus ?? "needs_review") ?? "Needs review"} | Owner: ${clean(c.ownerName) || "Unassigned"}`,
      `   Mapped services to check: ${c.mappedServices?.length ? c.mappedServices.join(", ") : "No mapped service is linked"}`,
      ...(c.servicePlans?.length ? [
        "   Service review plans:",
        ...c.servicePlans.map((plan) =>
          `     ${plan.serviceName} — ${label(plan.status) ?? "Needs review"}; owner ${clean(plan.ownerName) || "Unassigned"}; effective ${formatEffectiveDate(plan.effectiveDate, i.generatedAt, timeZone)}; next step: ${plan.nextStep}`,
        ),
      ] : []),
      `   ${clean(c.assignedNextStep) ? "Assigned next step" : "Next step"}: ${textNextStep}`,
      `   Category: ${label(c.category) ?? "not provided"} | Effective date: ${formatEffectiveDate(c.effectiveDate, i.generatedAt, timeZone)}`,
      `   Source evidence: ${safeUrl(c.evidenceUrl) ?? "unavailable"}`,
      `   Change review: https://vendorseye.com/app/changes/${c.id}`,
    ].join("\n");
  };
  const textDocumentation = documentationChanges.map((change) =>
    `- ${clean(change.vendorName) || "Unknown vendor"}: ${clean(change.title) || "Documentation update"} | https://vendorseye.com/app/changes/${change.id}${safeUrl(change.evidenceUrl) ? ` | Source: ${safeUrl(change.evidenceUrl)}` : ""}`,
  );
  const text = [
    `VENDORS EYE weekly digest - ${ws}`, `Generated ${day(i.generatedAt, timeZone)}`, "",
    `Unresolved changes: ${i.unresolvedCount}`, `With upcoming effective dates: ${i.upcomingCount}`, "",
    ...(empty ? ["Nothing needs review. No unresolved vendor changes were open. This queue snapshot is not a guarantee that providers are risk-free. Urgent alerts follow your workspace notification settings."] : [
      `Prioritized changes (${mainChanges.length} shown; maximum 5)`,
      "",
      ...mainChanges.map((c, n) => tItem(c, n + 1) + "\n"),
      ...(changes.length > mainChanges.length ? [`${changes.length - mainChanges.length} additional non-documentation changes are in the complete change log.`] : []),
      ...(textDocumentation.length ? ["DOCUMENTATION-ONLY UPDATES", ...textDocumentation] : []),
      `Complete change log: https://vendorseye.com/app/changes`,
      "Analysis confidence measures source-evidence support, not the likelihood that a mapped service is affected. Service mappings indicate possible relevance, not confirmed impact.",
    ]),
    NOTE,
  ].join("\n");
  return { subject, html: shell(pre, ws, "Weekly digest", body), text };
}
