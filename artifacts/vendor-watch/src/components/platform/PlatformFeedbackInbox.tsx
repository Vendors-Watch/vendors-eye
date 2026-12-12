import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getListPlatformAuditQueryKey,
  getListPlatformFeedbackQueryKey,
  useListPlatformFeedback,
  useUpdatePlatformFeedback,
} from "@workspace/api-client-react";
import type { PlatformFeedbackSubmission } from "@workspace/api-client-react";
import { Check, MessageSquareText, RefreshCw, Save, Star } from "lucide-react";
import { useAdminDateFormatter } from "@/components/admin/adminDate";

const categoryLabels: Record<string, string> = {
  general: "General",
  usability: "Ease of use",
  data_quality: "Data quality",
  bug: "Bug",
  feature_request: "Feature request",
};

const areaLabels: Record<string, string> = {
  "/app": "Overview",
  "/app/changes": "Change log",
  "/app/vendors": "Provider monitoring",
  "/app/settings": "Profile & notifications",
  "/app/onboarding": "Onboarding",
  "/app/other": "Other",
};

const statusLabels = {
  new: "New",
  reviewing: "Reviewing",
  planned: "Planned",
  closed: "Closed",
} as const;

type FeedbackStatus = keyof typeof statusLabels;
type Filters = {
  status: "all" | FeedbackStatus;
  category: "all" | "general" | "usability" | "data_quality" | "bug" | "feature_request";
  rating: "all" | "unrated" | "1" | "2" | "3" | "4" | "5";
  contextPath: "all" | "/app" | "/app/changes" | "/app/vendors" | "/app/settings" | "/app/onboarding" | "/app/other";
};

const initialFilters: Filters = {
  status: "all",
  category: "all",
  rating: "all",
  contextPath: "all",
};

const filterSelectClass = "mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2 text-[11px] text-[#3d5558]";

function statusClass(status: FeedbackStatus): string {
  if (status === "closed") return "border-[#cfd5ce] bg-[#eeece6] text-[#687571]";
  if (status === "planned") return "border-[#d8c795] bg-[#fbefd3] text-[#8a641c]";
  if (status === "reviewing") return "border-[#b9d4d1] bg-[#e4f0ef] text-[#28685f]";
  return "border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]";
}

function FeedbackCard({ item }: { item: PlatformFeedbackSubmission }) {
  const queryClient = useQueryClient();
  const updateFeedback = useUpdatePlatformFeedback();
  const formatDate = useAdminDateFormatter();
  const [status, setStatus] = useState<FeedbackStatus>(item.status);
  const [internalNote, setInternalNote] = useState(item.internalNote ?? "");
  const [saved, setSaved] = useState(false);

  const saveReview = () => {
    setSaved(false);
    updateFeedback.mutate(
      {
        feedbackId: item.id,
        data: { status, internalNote: internalNote.trim() || null },
      },
      {
        onSuccess: (updated) => {
          setStatus(updated.status);
          setInternalNote(updated.internalNote ?? "");
          setSaved(true);
          void queryClient.invalidateQueries({ queryKey: getListPlatformFeedbackQueryKey() });
          void queryClient.invalidateQueries({ queryKey: getListPlatformAuditQueryKey() });
        },
      },
    );
  };

  return (
    <article className="rounded-[13px] border border-[#dfdcd2] bg-[#fbfaf6] p-5" data-testid={`platform-feedback-${item.id}`}>
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full border border-[#bfd6cd] bg-[#e7f0ec] px-2.5 py-1 font-mono text-[9px] uppercase tracking-[.08em] text-[#2f766b]">
            {categoryLabels[item.category] ?? item.category}
          </span>
          <span className="text-[11px] text-[#7d8985]">{areaLabels[item.contextPath ?? ""] ?? "Unspecified area"}</span>
        </div>
        <time className="whitespace-nowrap text-[10px] text-[#8b9691]" dateTime={item.createdAt}>{formatDate(item.createdAt)}</time>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        {item.rating !== null ? (
          <div className="flex items-center gap-1 text-[#ad7830]" aria-label={`${item.rating} out of 5`}>
            {[1, 2, 3, 4, 5].map((value) => (
              <Star key={value} size={13} fill={value <= item.rating! ? "currentColor" : "none"} className={value <= item.rating! ? "" : "text-[#ccd1cc]"} />
            ))}
          </div>
        ) : <span className="text-[10px] text-[#9aa39e]">No rating provided</span>}
        <label className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[.08em] text-[#6c7d78]">
          Status
          <select
            value={status}
            onChange={(event) => { setStatus(event.target.value as FeedbackStatus); setSaved(false); }}
            data-testid={`select-platform-feedback-status-${item.id}`}
            className={`rounded-full border px-3 py-1.5 text-[10px] font-semibold normal-case tracking-normal outline-none ${statusClass(status)}`}
          >
            {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>

      <p className="mt-3 whitespace-pre-wrap text-[13px] leading-6 text-[#3e5558]">{item.message}</p>
      <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 border-t border-[#ebe8df] pt-3 text-[10px] text-[#89958f]">
        <span data-testid={`text-feedback-workspace-${item.id}`}>{item.companyName || item.workspaceName}</span>
        <span>{item.workspaceName} · {item.workspaceId}</span>
      </div>

      <div className="mt-4 rounded-[10px] border border-[#e2dfd5] bg-[#f5f3ed] p-3.5">
        <label htmlFor={`feedback-note-${item.id}`} className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[.1em] text-[#657474]">
          Internal note
          <span className="font-normal normal-case tracking-normal text-[#9aa39e]">Operators only</span>
        </label>
        <textarea
          id={`feedback-note-${item.id}`}
          value={internalNote}
          onChange={(event) => { setInternalNote(event.target.value); setSaved(false); }}
          maxLength={2000}
          rows={2}
          placeholder="Capture next steps or context for the team…"
          data-testid={`input-platform-feedback-note-${item.id}`}
          className="mt-2 w-full resize-y rounded-[7px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2 text-[12px] leading-5 text-[#3d5558] placeholder:text-[#a1aaa3]"
        />
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div className="text-[10px] text-[#89958f]">
            {item.statusUpdatedBy && item.statusUpdatedAt
              ? `Last updated by ${item.statusUpdatedBy} · ${formatDate(item.statusUpdatedAt)}`
              : "Not reviewed yet"}
          </div>
          <button
            type="button"
            onClick={saveReview}
            disabled={updateFeedback.isPending}
            data-testid={`button-save-platform-feedback-${item.id}`}
            className="inline-flex items-center gap-1.5 rounded-[8px] bg-[#397c70] px-3 py-2 text-[11px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {updateFeedback.isPending ? <RefreshCw size={13} className="animate-spin" /> : saved ? <Check size={13} /> : <Save size={13} />}
            {updateFeedback.isPending ? "Saving…" : saved ? "Saved" : "Save review"}
          </button>
        </div>
        {updateFeedback.isError && <p className="mt-2 text-[11px] text-[#a74b3e]">This review update could not be saved. Try again.</p>}
      </div>
    </article>
  );
}

export default function PlatformFeedbackInbox() {
  const [filters, setFilters] = useState<Filters>(initialFilters);
  const feedback = useListPlatformFeedback(filters);
  const hasFilters = Object.values(filters).some((value) => value !== "all");

  const updateFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => {
    setFilters((current) => ({ ...current, [key]: value }));
  };

  if (feedback.isLoading) return <p className="text-[12px] text-[#6a7776]">Loading customer feedback…</p>;
  if (feedback.isError) {
    return <div role="alert" className="rounded-[10px] border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#a74b3e]">The platform feedback inbox could not be loaded.</div>;
  }

  return (
    <main data-testid="platform-feedback-inbox" className="space-y-4">
      <header>
        <p className="font-mono text-[9px] uppercase tracking-[.14em] text-[#9a7337]">Vendors Eye operations</p>
        <h1 data-testid="heading-platform-feedback" className="mt-1 font-display text-[25px] font-semibold tracking-[-.035em] text-[#20383d]">Customer feedback</h1>
        <p className="mt-2 text-[12px] leading-5 text-[#687973]">Review product feedback from customer workspaces. This queue and its internal notes are visible only to Vendors Eye operators.</p>
      </header>
      <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-end">
        <p className="text-[12px] text-[#6a7776]">{feedback.data?.length ?? 0} submission{feedback.data?.length === 1 ? "" : "s"}{hasFilters ? " match these filters" : ", newest first"}.</p>
        <div className="flex items-center gap-3">
          {hasFilters && <button type="button" onClick={() => setFilters(initialFilters)} className="text-left text-[11px] font-semibold text-[#397c70] hover:text-[#28685f]">Clear filters</button>}
          <button type="button" onClick={() => void feedback.refetch()} disabled={feedback.isFetching} data-testid="button-refresh-platform-feedback" className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#d8d5cb] px-2.5 py-1.5 text-[11px] font-semibold text-[#397c70] hover:bg-[#f5f3ed] disabled:opacity-50">
            <RefreshCw size={12} className={feedback.isFetching ? "animate-spin" : ""} /> Refresh
          </button>
        </div>
      </div>
      <div className="grid gap-3 rounded-[12px] border border-[#dfdcd2] bg-[#eeece6] p-4 sm:grid-cols-2 xl:grid-cols-4" data-testid="platform-feedback-filters">
        <label className="text-[10px] font-semibold uppercase tracking-[.1em] text-[#657474]">
          Status
          <select value={filters.status} onChange={(event) => updateFilter("status", event.target.value as Filters["status"])} data-testid="filter-platform-feedback-status" className={filterSelectClass}>
            <option value="all">All statuses</option>
            {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="text-[10px] font-semibold uppercase tracking-[.1em] text-[#657474]">
          Category
          <select value={filters.category} onChange={(event) => updateFilter("category", event.target.value as Filters["category"])} data-testid="filter-platform-feedback-category" className={filterSelectClass}>
            <option value="all">All categories</option>
            {Object.entries(categoryLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="text-[10px] font-semibold uppercase tracking-[.1em] text-[#657474]">
          Rating
          <select value={filters.rating} onChange={(event) => updateFilter("rating", event.target.value as Filters["rating"])} data-testid="filter-platform-feedback-rating" className={filterSelectClass}>
            <option value="all">Any rating</option>
            <option value="unrated">Unrated</option>
            {[1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value} star{value === 1 ? "" : "s"}</option>)}
          </select>
        </label>
        <label className="text-[10px] font-semibold uppercase tracking-[.1em] text-[#657474]">
          Product area
          <select value={filters.contextPath} onChange={(event) => updateFilter("contextPath", event.target.value as Filters["contextPath"])} data-testid="filter-platform-feedback-area" className={filterSelectClass}>
            <option value="all">All product areas</option>
            {Object.entries(areaLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>

      {!feedback.data?.length ? (
        <div className="rounded-[14px] border border-dashed border-[#cfd5ce] bg-[#fbfaf6] p-10 text-center">
          <MessageSquareText className="mx-auto text-[#7d918c]" size={24} />
          <h2 className="mt-4 font-display text-[18px] font-semibold text-[#1e3037]">{hasFilters ? "No feedback matches" : "No feedback yet"}</h2>
          <p className="mt-2 text-[12px] text-[#6a7776]">{hasFilters ? "Try a different combination of filters." : "Customer submissions will appear here when they use in-app feedback."}</p>
        </div>
      ) : (
        feedback.data.map((item) => <FeedbackCard key={item.id} item={item} />)
      )}
    </main>
  );
}
