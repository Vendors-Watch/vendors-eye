import type { Change } from "@workspace/db";

function text(value: string | null | undefined, limit = 1500): string {
  return (value || "Not specified").slice(0, limit).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function section(value: string) { return { type: "section", text: { type: "mrkdwn", text: value } }; }
function link(origin: string, path: string): string { return new URL(path, origin).toString(); }

export function buildSlackChangeMessage(change: Change, vendorName: string, origin: string) {
  const severity = (change.severity || "unclassified").toUpperCase();
  const url = link(origin, `/app/changes/${change.id}`);
  const title = `Vendors Eye — ${severity} vendor change`;
  const before = change.beforeText.replace(/\s+/g, " ").trim();
  const after = change.afterText.replace(/\s+/g, " ").trim();
  const modelId = change.modelId?.trim();
  const difference = before && after && before !== after
    ? section(`*What changed*\n*Previously:* ${text(before, 300)}\n*Now:* ${text(after, 300)}`)
    : null;
  let evidenceLink: string;
  try {
    const evidence = new URL(change.evidenceUrl);
    evidenceLink = ["https:", "http:"].includes(evidence.protocol)
      ? `Source evidence: <${evidence.toString().replaceAll(">", "%3E").replaceAll("<", "%3C").replaceAll("|", "%7C")}|Open provider source>`
      : "Source evidence: Open the change detail";
  } catch {
    evidenceLink = "Source evidence: Open the change detail";
  }
  return {
    text: `${title}: ${vendorName} — ${change.title}. ${url}`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: title.slice(0, 150) } },
      section(`*${text(vendorName, 100)} · ${text(change.title, 300)}*\n${text(change.summary)}`),
      ...(modelId ? [section(`*Model ID:* ${text(modelId, 200)}`)] : []),
      ...(difference ? [difference] : []),
      section(`*Category:* ${text(change.category, 100)}   *Impact score:* ${change.score ?? "—"}/100\n*Effective date:* ${text(change.effectiveDate, 100)}\n*Impacted areas:* ${text(change.impactedAreas?.join(", "), 400)}`),
      section(`*Why it matters*\n${text(change.whyItMatters)}\n\n*Recommended action*\n${text(change.recommendation, 1000)}`),
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Review change" }, url, action_id: "review_change" }] },
      { type: "context", elements: [{ type: "mrkdwn", text: `${evidenceLink} · Detected ${change.detectedAt.toISOString().slice(0, 10)}` }] },
    ],
  };
}

export function buildSlackDigestMessage(
  digest: {
    unresolvedCount: number;
    upcomingCount: number;
    unresolvedChanges: { id: number; title: string; vendorName: string; severity: string | null; modelId?: string | null }[];
  },
  origin: string,
) {
  const counts = ["critical", "high", "medium", "low"].map(severity =>
    `${severity}: ${digest.unresolvedChanges.filter(change => change.severity === severity).length}`).join(" · ");
  const url = link(origin, "/app");
  return {
    text: `Vendors Eye weekly digest: ${digest.unresolvedCount} changes awaiting review, ${digest.upcomingCount} upcoming. ${url}`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: "Vendors Eye — Weekly vendor digest" } },
      section(`*${digest.unresolvedCount} changes awaiting review* · *${digest.upcomingCount} upcoming*\n${counts}\nThis is the current unresolved backlog, not only changes detected this week.`),
      ...digest.unresolvedChanges.slice(0, 5).map(change => section(
        `*${text(change.vendorName, 100)} · ${text(change.severity, 30)}*\n<${link(origin, `/app/changes/${change.id}`)}|${text(change.title, 300)}>${change.modelId?.trim() ? `\nModel ID: ${text(change.modelId.trim(), 200)}` : ""}`,
      )),
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open dashboard" }, url, action_id: "open_dashboard" }] },
    ],
  };
}
