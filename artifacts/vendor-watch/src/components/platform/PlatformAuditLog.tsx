import { useListPlatformAudit } from "@workspace/api-client-react";
import { AdminTable } from "@/components/admin/AdminUi";

function formatDate(value: string | Date) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function actionLabel(action: string) {
  switch (action) {
    case "ai.routing_updated": return "AI routing updated";
    case "platform.source_availability_updated": return "Global source availability updated";
    case "platform.feedback_review_updated": return "Customer feedback reviewed";
    case "platform.user_access_suspended": return "Customer account access suspended";
    case "platform.user_access_restored": return "Customer account access restored";
    case "platform.announcement_published": return "Product update published";
    case "platform.announcement_edited": return "Product update edited";
    case "platform.announcement_archived": return "Product update archived";
    default: return action;
  }
}

function accessChangeDetail(entry: {
  action: string;
  metadata: Record<string, unknown>;
}) {
  if (
    entry.action !== "platform.user_access_suspended"
    && entry.action !== "platform.user_access_restored"
  ) return null;
  const reason = typeof entry.metadata.reason === "string" ? entry.metadata.reason : null;
  const result = typeof entry.metadata.result === "string" ? entry.metadata.result : null;
  return [result, reason].filter(Boolean).join(" · ") || null;
}

function targetLabel(entry: {
  targetType: string;
  targetId: string;
  metadata: Record<string, unknown>;
}) {
  if (entry.targetType === "product_announcement") {
    const title = typeof entry.metadata.title === "string" ? entry.metadata.title : entry.targetId;
    return `Product update · ${title} (${entry.targetId})`;
  }
  return `${entry.targetType} · ${entry.targetId}`;
}

function changedFieldLabels(entry: {
  action: string;
  targetType: string;
  metadata: Record<string, unknown>;
}) {
  if (entry.action !== "platform.announcement_edited" || entry.targetType !== "product_announcement") {
    return [];
  }

  const fieldLabels: Record<string, string> = {
    title: "Title",
    message: "Message",
    href: "Link",
  };
  const changedFields = entry.metadata.changedFields;
  if (!Array.isArray(changedFields)) return [];

  return changedFields
    .filter((field): field is string => typeof field === "string" && field in fieldLabels)
    .map((field) => fieldLabels[field]);
}

export default function PlatformAuditLog() {
  const { data: entries, isLoading, isError, refetch } = useListPlatformAudit();

  if (isLoading) return <p className="text-[12px] text-[#6a7776]">Loading platform activity…</p>;
  if (isError) {
    return (
      <section role="alert" data-testid="state-platform-audit-error" className="rounded-[12px] border border-[#e8c8bf] bg-[#fcf2ed] p-5 text-[12px] text-[#8b5e56]">
        Platform activity could not be loaded.
        <button type="button" onClick={() => void refetch()} className="ml-2 font-semibold underline">Try again</button>
      </section>
    );
  }

  return (
    <main data-testid="page-platform-audit" className="space-y-4">
      <header>
        <p className="font-mono text-[9px] uppercase tracking-[.14em] text-[#9a7337]">Vendors Eye operations</p>
        <h1 data-testid="heading-platform-audit" className="mt-1 font-display text-[25px] font-semibold tracking-[-.035em] text-[#20383d]">Platform activity log</h1>
        <p className="mt-2 text-[12px] leading-5 text-[#687973]">Platform configuration and product-feedback review actions. Customer workspace audit records remain private to their respective workspaces.</p>
      </header>
      <AdminTable headers={["When", "Action", "Target", "Operator"]}>
        {entries?.map((entry) => (
          <tr key={entry.id} data-testid={`row-platform-audit-${entry.id}`}>
            <td className="whitespace-nowrap px-4 py-3 text-[11px] text-[#687973]">{formatDate(entry.createdAt)}</td>
            <td className="px-4 py-3 font-medium">{actionLabel(entry.action)}</td>
            <td className="px-4 py-3 text-[11px] text-[#687973]">
              <div>{targetLabel(entry)}</div>
              {changedFieldLabels(entry).length > 0 && (
                <p data-testid={`text-platform-audit-changed-fields-${entry.id}`} className="mt-1 text-[#526762]">
                  Changed: {changedFieldLabels(entry).join(", ")}
                </p>
              )}
              {accessChangeDetail(entry) && (
                <p data-testid={`text-platform-audit-access-detail-${entry.id}`} className="mt-1 max-w-[480px] text-[#526762]">
                  {accessChangeDetail(entry)}
                </p>
              )}
            </td>
            <td className="px-4 py-3 text-[11px] text-[#687973]">{entry.actorUserId}</td>
          </tr>
        ))}
      </AdminTable>
      {entries?.length === 0 && <p data-testid="state-platform-audit-empty" className="rounded-[10px] border border-[#dedbd1] bg-[#faf9f3] p-4 text-[12px] text-[#6a7776]">No platform-wide changes have been recorded yet.</p>}
    </main>
  );
}
