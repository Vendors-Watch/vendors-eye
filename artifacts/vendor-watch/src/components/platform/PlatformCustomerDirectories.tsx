import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CircleHelp,
  CreditCard,
  LockKeyhole,
  RefreshCw,
  Search,
  ShieldAlert,
  UserRound,
  UsersRound,
} from "lucide-react";
import {
  getGetPlatformOverviewQueryKey,
  getListPlatformUsersQueryKey,
  getListPlatformWorkspacesQueryKey,
  useListPlatformUsers,
  useListPlatformWorkspaces,
  useUpdatePlatformUserAccess,
} from "@workspace/api-client-react";
import type {
  PlatformSubscriptionRecord,
  PlatformUser,
  PlatformWorkspace,
} from "@workspace/api-client-react";

const PAGE_SIZE = 12;
const fmtDate = (value?: string | null) => {
  if (!value) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(date);
};
const count = new Intl.NumberFormat("en");

function SubscriptionSummary({ record, id }: { record: PlatformSubscriptionRecord | null; id: string }) {
  if (!record) {
    return <div data-testid={`status-subscription-none-${id}`} className="text-[12px] text-[#83908a]">No subscription record</div>;
  }
  const fromWebhook = record.source === "paddle_webhook";
  const cancellationScheduled = record.cancelAtPeriodEnd && record.status.toLowerCase() !== "canceled";
  return (
    <div data-testid={`record-subscription-${id}`} className="rounded-[10px] border border-[#e4e5db] bg-[#f4f4ec] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <CreditCard size={14} className="text-[#4d8275]" />
          <span data-testid={`text-subscription-plan-${id}`} className="font-display text-[13px] font-semibold capitalize text-[#294541]">{record.plan}</span>
        </div>
        <span data-testid={`status-subscription-${id}`} className="rounded-full border border-[#c9ddd1] bg-[#e8f0e9] px-2 py-1 font-mono text-[9px] uppercase tracking-[.1em] text-[#3e7668]">{record.status.replaceAll("_", " ")}</span>
      </div>
      <p data-testid={`text-subscription-source-${id}`} className="mt-2 text-[11px] leading-4 text-[#697972]">
        {fromWebhook
          ? `Webhook-synced record · provider event ${fmtDate(record.providerEventAt)}`
          : "Local subscription record · not verified against Paddle"}
      </p>
      <p data-testid={`text-subscription-updated-${id}`} className="mt-1 font-mono text-[9px] text-[#84918a]">Record updated {fmtDate(record.updatedAt)}</p>
      {record.currentPeriodEndsAt && <p data-testid={`text-subscription-period-end-${id}`} className="mt-1 text-[10px] text-[#77847e]">Current period ends {fmtDate(record.currentPeriodEndsAt)}</p>}
      {cancellationScheduled && <p data-testid={`text-subscription-cancellation-${id}`} className="mt-1 text-[10px] font-medium text-[#a5483c]">
        Cancellation scheduled for {record.currentPeriodEndsAt ? fmtDate(record.currentPeriodEndsAt) : "the end of the current period (date not recorded)"}
      </p>}
    </div>
  );
}

function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(page * pageSize, total);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#e5e5dc] px-4 py-3 sm:px-5">
      <p data-testid="text-directory-range" className="font-mono text-[10px] text-[#7a8981]">Showing {count.format(start)}–{count.format(end)} of {count.format(total)}</p>
      <div className="flex items-center gap-2">
        <button type="button" data-testid="button-directory-previous" disabled={page <= 1} onClick={() => onPage(page - 1)} className="inline-flex min-h-8 items-center gap-1 rounded-[7px] border border-[#d9ddd2] px-2.5 text-[10px] font-semibold text-[#536b62] transition hover:bg-[#edf2eb] disabled:cursor-not-allowed disabled:opacity-40"><ArrowLeft size={12} /> Previous</button>
        <span data-testid="text-directory-page" className="min-w-[76px] text-center font-mono text-[10px] text-[#74827c]">Page {page} / {pages}</span>
        <button type="button" data-testid="button-directory-next" disabled={page >= pages} onClick={() => onPage(page + 1)} className="inline-flex min-h-8 items-center gap-1 rounded-[7px] border border-[#d9ddd2] px-2.5 text-[10px] font-semibold text-[#536b62] transition hover:bg-[#edf2eb] disabled:cursor-not-allowed disabled:opacity-40">Next <ArrowRight size={12} /></button>
      </div>
    </div>
  );
}

function SearchField({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  return (
    <label className="flex min-h-10 w-full items-center gap-2.5 rounded-[8px] border border-[#d8dbd1] bg-[#fbfaf5] px-3 text-[#74827b] transition focus-within:border-[#78a394] focus-within:ring-2 focus-within:ring-[#78a394]/20 sm:max-w-[360px]">
      <Search size={15} />
      <input data-testid={`input-search-${label}`} value={value} onChange={(event) => onChange(event.target.value)} placeholder={`Search ${label}…`} aria-label={`Search ${label}`} className="min-w-0 flex-1 bg-transparent text-[12px] text-[#294541] outline-none placeholder:text-[#9aa39b]" />
      {value && <button type="button" data-testid={`button-clear-search-${label}`} aria-label={`Clear ${label} search`} onClick={() => onChange("")} className="rounded p-1 text-[#819087] hover:bg-[#e8ece4]">×</button>}
    </label>
  );
}

function LoadingRows() {
  return <div data-testid="state-directory-loading" role="status" className="space-y-2 p-4">{[0, 1, 2, 3, 4].map((i) => <div key={i} className="skeleton h-[58px] rounded-[8px]" />)}<span className="sr-only">Customer records are loading.</span></div>;
}

function AccessDialog({ user, onClose, onConfirm, pending, error }: { user: PlatformUser; onClose: () => void; onConfirm: (reason: string) => void; pending: boolean; error: string | null }) {
  const action = user.accessStatus === "active" ? "suspend" : "restore";
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const suspend = action === "suspend";
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[#1b3434]/35 p-4 backdrop-blur-[2px]" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !pending) onClose(); }}>
      <section role="dialog" aria-modal="true" aria-labelledby="access-dialog-title" data-testid="dialog-account-access" className="w-full max-w-[480px] rounded-[14px] border border-[#d8d8cc] bg-[#fbfaf5] p-5 shadow-[0_22px_65px_rgba(29,52,48,.22)] sm:p-6">
        <div className="flex items-start gap-3">
          <span className={`grid size-9 shrink-0 place-items-center rounded-[10px] ${suspend ? "bg-[#f7e8df] text-[#a25d41]" : "bg-[#e3eee7] text-[#397c70]"}`}>{suspend ? <ShieldAlert size={18} /> : <Check size={18} />}</span>
          <div className="min-w-0">
            <p className="font-mono text-[9px] uppercase tracking-[.14em] text-[#9a7a4b]">Account access control</p>
            <h2 id="access-dialog-title" className="mt-1 font-display text-[21px] font-semibold tracking-[-.04em] text-[#263f3b]">{suspend ? "Suspend this account?" : "Restore this account?"}</h2>
            <p data-testid="text-access-target" className="mt-1 break-all text-[12px] text-[#718078]">{user.email ?? `Account ${user.id}`}</p>
          </div>
        </div>
        <div className="mt-4 rounded-[8px] border border-[#e4e3d8] bg-[#f3f2ea] px-3 py-2.5 text-[11px] leading-5 text-[#65756d]">
          {suspend ? "Suspension restricts this account's platform access. Existing customer records remain unchanged. This action can be reversed." : "Restoring re-enables this account's access. Customer workspace records remain unchanged."}
        </div>
        <label className="mt-4 block text-[11px] font-semibold text-[#49605a]" htmlFor="access-reason">Reason <span className="font-normal text-[#8a958e]">· required</span></label>
        <textarea id="access-reason" data-testid="input-access-reason" value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} rows={3} placeholder="Document why this access change is being made." className="mt-1.5 w-full resize-y rounded-[8px] border border-[#d8dbd1] bg-[#fffef9] px-3 py-2.5 text-[12px] leading-5 text-[#294541] outline-none transition focus:border-[#78a394] focus:ring-2 focus:ring-[#78a394]/20" />
        <div className="mt-2 flex items-center justify-between gap-3">
          <p data-testid="text-access-reason-count" className="font-mono text-[9px] text-[#89958d]">{reason.trim().length}/500 · at least 3 characters</p>
          <label className="flex items-center gap-2 text-[10px] text-[#62726b]"><input data-testid="checkbox-confirm-access-change" type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="accent-[#397c70]" />I understand this access change</label>
        </div>
        {error && <p data-testid="status-access-error" role="alert" className="mt-3 rounded-[7px] bg-[#f8e9e2] px-3 py-2 text-[11px] text-[#994d3b]">{error}</p>}
        <div className="mt-5 flex flex-col-reverse justify-end gap-2 sm:flex-row">
          <button type="button" data-testid="button-cancel-access-change" onClick={onClose} disabled={pending} className="min-h-9 rounded-[7px] border border-[#d7d9d0] px-4 text-[11px] font-semibold text-[#60716a] transition hover:bg-[#eff0e9] disabled:opacity-50">Cancel</button>
          <button type="button" data-testid={`button-confirm-${action}-account`} onClick={() => onConfirm(reason.trim())} disabled={!confirmed || reason.trim().length < 3 || pending} className={`inline-flex min-h-9 items-center justify-center gap-2 rounded-[7px] px-4 text-[11px] font-semibold text-white transition disabled:cursor-not-allowed disabled:opacity-45 ${suspend ? "bg-[#9c5742] hover:bg-[#854632]" : "bg-[#34776a] hover:bg-[#28675d]"}`}>
            {pending && <RefreshCw size={12} className="animate-spin" />}{pending ? "Saving…" : suspend ? "Confirm suspension" : "Confirm restoration"}
          </button>
        </div>
      </section>
    </div>
  );
}

export function PlatformUsersDirectory() {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialogUser, setDialogUser] = useState<PlatformUser | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const params = useMemo(() => ({ q: search.trim() || undefined, page, pageSize: PAGE_SIZE }), [search, page]);
  const query = useListPlatformUsers(params);
  const updateAccess = useUpdatePlatformUserAccess();
  const data = query.data;
  const runAccessChange = (reason: string) => {
    if (!dialogUser) return;
    setMutationError(null);
    updateAccess.mutate({ userId: dialogUser.id, data: { action: dialogUser.accessStatus === "active" ? "suspend" : "restore", reason } }, {
      onSuccess: async () => {
        setDialogUser(null);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: getListPlatformUsersQueryKey() }),
          queryClient.invalidateQueries({ queryKey: getGetPlatformOverviewQueryKey() }),
        ]);
      },
      onError: (error) => setMutationError(error instanceof Error ? error.message : "The access change could not be saved. Try again."),
    });
  };
  const updateSearch = (value: string) => { setSearch(value); setPage(1); setSelectedId(null); };
  return (
    <main data-testid="platform-users-directory" className="min-h-[65vh] pb-8 text-[#263d39]">
      <header className="mb-6 flex flex-col justify-between gap-4 border-b border-[#dedfd5] pb-5 sm:flex-row sm:items-end">
        <div>
          <p className="font-mono text-[9px] uppercase tracking-[.18em] text-[#a07840]">Customer records / 01</p>
          <h1 data-testid="heading-platform-users" className="mt-1.5 font-display text-[clamp(28px,4vw,40px)] font-semibold leading-none tracking-[-.055em] text-[#263f3b]">Customer accounts</h1>
          <p className="mt-2 max-w-[600px] text-[12px] leading-5 text-[#6e7b75]">Account identity and workspace access, with reversible access controls. No customer session or impersonation.</p>
        </div>
        <SearchField value={search} onChange={updateSearch} label="accounts" />
      </header>
      <div className="mb-3 flex items-center gap-2 text-[10px] text-[#819087]"><LockKeyhole size={12} /><span>Operator view · customer data only · no account entry</span></div>
      <section className="overflow-hidden rounded-[12px] border border-[#dedfd5] bg-[#fbfaf5] shadow-[0_3px_14px_rgba(40,59,48,.035)]">
        <div className="grid grid-cols-[minmax(0,1fr)_90px_95px] gap-2 border-b border-[#e4e5db] bg-[#f3f3eb] px-4 py-2.5 font-mono text-[9px] uppercase tracking-[.11em] text-[#87928a] sm:grid-cols-[minmax(0,1.4fr)_100px_130px_90px] sm:px-5">
          <span>Account</span><span className="hidden sm:block">Created</span><span>Access</span><span className="text-right">Workspaces</span>
        </div>
        {query.isLoading ? <LoadingRows /> : query.isError ? (
          <div data-testid="state-users-error" role="alert" className="p-8 text-center"><AlertCircle size={20} className="mx-auto text-[#a85e49]" /><p className="mt-2 font-display text-[15px] font-semibold text-[#593f39]">Account directory unavailable</p><p className="mt-1 text-[11px] text-[#8a726b]">Customer accounts could not be loaded.</p><button type="button" data-testid="button-retry-users" onClick={() => void query.refetch()} className="mt-3 rounded-[7px] border border-[#d8b6a8] px-3 py-2 text-[10px] font-semibold text-[#8b4f3e] hover:bg-[#f7e9e1]">Try again</button></div>
        ) : data?.items.length ? (
          <div>
            {data.items.map((user) => {
              const isOpen = user.id === selectedId;
              return (
                <div key={user.id} data-testid={`record-user-${user.id}`} className="border-b border-[#e8e8df] last:border-0">
                  <div className={`grid grid-cols-[minmax(0,1fr)_90px_95px] items-center gap-2 px-4 py-3 transition-colors sm:grid-cols-[minmax(0,1.4fr)_100px_130px_90px] sm:px-5 ${isOpen ? "bg-[#edf3ec]" : "hover:bg-[#f7f7f0]"}`}>
                    <button type="button" data-testid={`button-open-user-${user.id}`} aria-expanded={isOpen} onClick={() => setSelectedId(isOpen ? null : user.id)} className="flex min-w-0 items-center gap-3 text-left">
                      <span className="grid size-8 shrink-0 place-items-center rounded-[9px] border border-[#d8e1d8] bg-[#eaf0e8] text-[#47776b]"><UserRound size={15} /></span>
                      <span className="min-w-0"><span data-testid={`text-user-email-${user.id}`} className="block truncate text-[12px] font-semibold text-[#344c47]">{user.email ?? "Email not recorded"}</span><span data-testid={`text-user-id-${user.id}`} className="mt-0.5 block truncate font-mono text-[9px] text-[#929c94]">{user.id}</span></span>
                    </button>
                    <span data-testid={`text-user-created-${user.id}`} className="hidden text-[10px] text-[#7e8b83] sm:block">{fmtDate(user.createdAt)}</span>
                    <span data-testid={`status-user-access-${user.id}`} className={`inline-flex w-fit items-center gap-1.5 rounded-full border px-2 py-1 font-mono text-[9px] uppercase tracking-[.08em] ${user.accessStatus === "suspended" ? "border-[#e5c3b4] bg-[#f7e9e2] text-[#a1533d]" : "border-[#cbded2] bg-[#eaf2eb] text-[#3c796a]"}`}><i className={`size-1.5 rounded-full ${user.accessStatus === "suspended" ? "bg-[#b7654c]" : "bg-[#4b967f]"}`} />{user.accessStatus}</span>
                    <span data-testid={`text-user-workspace-count-${user.id}`} className="text-right font-mono text-[11px] tabular-nums text-[#586e65]">{user.memberships.length}</span>
                  </div>
                  {isOpen && <div className="border-t border-[#dce4da] bg-[#f7f8f1] px-4 py-4 sm:px-6">
                    <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                      <div><p className="font-mono text-[9px] uppercase tracking-[.12em] text-[#9a7c4d]">Account detail</p><p className="mt-1 text-[11px] text-[#687971]">Created {fmtDate(user.createdAt)}{user.suspendedAt ? ` · suspended ${fmtDate(user.suspendedAt)}` : ""}</p></div>
                      <button type="button" data-testid={`button-request-${user.accessStatus === "active" ? "suspend" : "restore"}-${user.id}`} onClick={() => { setMutationError(null); setDialogUser(user); }} className={`inline-flex min-h-8 items-center gap-1.5 rounded-[7px] border px-3 text-[10px] font-semibold transition ${user.accessStatus === "active" ? "border-[#dfb9a8] bg-[#fbf0e9] text-[#984f3b] hover:bg-[#f5e4d9]" : "border-[#bbd3c5] bg-[#eaf2eb] text-[#347467] hover:bg-[#dcebe1]"}`}>{user.accessStatus === "active" ? <ShieldAlert size={12} /> : <Check size={12} />}{user.accessStatus === "active" ? "Suspend account" : "Restore account"}</button>
                    </div>
                    {user.memberships.length ? <div className="space-y-2">{user.memberships.map((membership) => <article key={membership.workspaceId} data-testid={`record-membership-${user.id}-${membership.workspaceId}`} className="rounded-[9px] border border-[#e0e3d9] bg-[#fcfbf6] p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2"><Building2 size={14} className="text-[#4d8375]" /><span data-testid={`text-membership-workspace-${membership.workspaceId}`} className="font-display text-[13px] font-semibold text-[#34504a]">{membership.workspaceName}</span>{membership.isOwner && <span data-testid={`status-membership-owner-${membership.workspaceId}`} className="rounded bg-[#f4ecd9] px-1.5 py-0.5 font-mono text-[8px] uppercase tracking-[.08em] text-[#8c6c35]">Owner</span>}</div>
                        <span data-testid={`status-membership-${membership.workspaceId}`} className="font-mono text-[9px] uppercase tracking-[.09em] text-[#728179]">{membership.role} · {membership.status}</span>
                      </div>
                      <div className="mt-2 grid gap-2 sm:grid-cols-2">
                        <p data-testid={`status-onboarding-${membership.workspaceId}`} className="text-[10px] text-[#748179]">Onboarding: {membership.onboardingComplete === null ? "Not started" : membership.onboardingComplete ? "Complete" : "Incomplete"}</p>
                        <SubscriptionSummary record={membership.subscription} id={`membership-${membership.workspaceId}`} />
                      </div>
                    </article>)}</div> : <p data-testid={`state-user-no-memberships-${user.id}`} className="rounded-[8px] border border-dashed border-[#d9ddd2] px-3 py-4 text-[11px] text-[#818e86]">No workspace memberships are recorded for this account.</p>}
                  </div>}
                </div>
              );
            })}
          </div>
        ) : <div data-testid="state-users-empty" className="px-5 py-12 text-center"><span className="mx-auto grid size-10 place-items-center rounded-[12px] border border-[#dce2d8] bg-[#edf2e9] text-[#608276]"><CircleHelp size={18} /></span><p className="mt-3 font-display text-[15px] font-semibold text-[#3a514b]">{search ? "No accounts match that search" : "No customer accounts to show"}</p><p className="mt-1 text-[11px] text-[#7d8981]">{search ? "Try an email address or account identifier." : "The directory is currently empty."}</p></div>}
        <Pager page={data?.page ?? page} pageSize={data?.pageSize ?? PAGE_SIZE} total={data?.total ?? 0} onPage={setPage} />
      </section>
      {dialogUser && <AccessDialog user={dialogUser} onClose={() => setDialogUser(null)} onConfirm={runAccessChange} pending={updateAccess.isPending} error={mutationError} />}
    </main>
  );
}

function OnboardingState({ value, id }: { value: boolean | null; id: string }) {
  const label = value === null ? "Not started" : value ? "Complete" : "Incomplete";
  const tone = value === true ? "border-[#cbded2] bg-[#eaf2eb] text-[#3c796a]" : value === false ? "border-[#e7d4ae] bg-[#f7f0df] text-[#8b6a31]" : "border-[#dddcd2] bg-[#f0efe8] text-[#77837d]";
  return <span data-testid={`status-workspace-onboarding-${id}`} className={`inline-flex w-fit rounded-full border px-2 py-1 font-mono text-[9px] uppercase tracking-[.08em] ${tone}`}>{label}</span>;
}

export function PlatformWorkspacesDirectory() {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const updateSearch = (value: string) => { setSearch(value); setPage(1); setSelectedId(null); };
  const params = useMemo(() => ({ q: search.trim() || undefined, page, pageSize: PAGE_SIZE }), [search, page]);
  const query = useListPlatformWorkspaces(params);
  const data = query.data;
  const selected = data?.items.find((workspace) => workspace.id === selectedId) ?? null;
  return (
    <main data-testid="platform-workspaces-directory" className="min-h-[65vh] pb-8 text-[#263d39]">
      <header className="mb-6 flex flex-col justify-between gap-4 border-b border-[#dedfd5] pb-5 sm:flex-row sm:items-end">
        <div>
          <p className="font-mono text-[9px] uppercase tracking-[.18em] text-[#a07840]">Customer records / 02</p>
          <h1 data-testid="heading-platform-workspaces" className="mt-1.5 font-display text-[clamp(28px,4vw,40px)] font-semibold leading-none tracking-[-.055em] text-[#263f3b]">Customer workspaces</h1>
          <p className="mt-2 max-w-[600px] text-[12px] leading-5 text-[#6e7b75]">Organizations, account ownership, membership totals, onboarding state and recorded billing source.</p>
        </div>
        <SearchField value={search} onChange={updateSearch} label="workspaces" />
      </header>
      <div className="mb-3 flex items-center gap-2 text-[10px] text-[#819087]"><LockKeyhole size={12} /><span>Organization view · linked ownership, no customer account access</span></div>
      <section className="overflow-hidden rounded-[12px] border border-[#dedfd5] bg-[#fbfaf5] shadow-[0_3px_14px_rgba(40,59,48,.035)]">
        <div className="grid grid-cols-[minmax(0,1fr)_90px_92px] gap-2 border-b border-[#e4e5db] bg-[#f3f3eb] px-4 py-2.5 font-mono text-[9px] uppercase tracking-[.11em] text-[#87928a] sm:grid-cols-[minmax(0,1.35fr)_110px_110px_100px] sm:px-5">
          <span>Organization</span><span className="hidden sm:block">Onboarding</span><span>Members</span><span className="text-right">Billing</span>
        </div>
        {query.isLoading ? <LoadingRows /> : query.isError ? (
          <div data-testid="state-workspaces-error" role="alert" className="p-8 text-center"><AlertCircle size={20} className="mx-auto text-[#a85e49]" /><p className="mt-2 font-display text-[15px] font-semibold text-[#593f39]">Workspace directory unavailable</p><p className="mt-1 text-[11px] text-[#8a726b]">Customer organizations could not be loaded.</p><button type="button" data-testid="button-retry-workspaces" onClick={() => void query.refetch()} className="mt-3 rounded-[7px] border border-[#d8b6a8] px-3 py-2 text-[10px] font-semibold text-[#8b4f3e] hover:bg-[#f7e9e1]">Try again</button></div>
        ) : data?.items.length ? (
          <div>
            {data.items.map((workspace) => {
              const isOpen = workspace.id === selectedId;
              return <article key={workspace.id} data-testid={`record-workspace-${workspace.id}`} className="border-b border-[#e8e8df] last:border-0">
                <button type="button" data-testid={`button-open-workspace-${workspace.id}`} aria-expanded={isOpen} onClick={() => setSelectedId(isOpen ? null : workspace.id)} className={`grid w-full grid-cols-[minmax(0,1fr)_90px_92px] items-center gap-2 px-4 py-3 text-left transition-colors sm:grid-cols-[minmax(0,1.35fr)_110px_110px_100px] sm:px-5 ${isOpen ? "bg-[#edf3ec]" : "hover:bg-[#f7f7f0]"}`}>
                  <span className="flex min-w-0 items-center gap-3"><span className="grid size-8 shrink-0 place-items-center rounded-[9px] border border-[#d8e1d8] bg-[#eaf0e8] text-[#47776b]"><Building2 size={15} /></span><span className="min-w-0"><span data-testid={`text-workspace-name-${workspace.id}`} className="block truncate text-[12px] font-semibold text-[#344c47]">{workspace.name}</span><span data-testid={`text-workspace-company-${workspace.id}`} className="mt-0.5 block truncate text-[10px] text-[#8a958d]">{workspace.companyName ?? "Company name not recorded"}</span></span></span>
                  <span className="hidden sm:block"><OnboardingState value={workspace.onboardingComplete} id={workspace.id} /></span>
                  <span data-testid={`text-workspace-member-count-${workspace.id}`} className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums text-[#586e65]"><UsersRound size={12} />{count.format(workspace.memberCount)}</span>
                  <span data-testid={`status-workspace-subscription-${workspace.id}`} className="text-right font-mono text-[9px] uppercase text-[#728179]">{workspace.subscription?.status.replaceAll("_", " ") ?? "No record"}</span>
                </button>
                {isOpen && <div className="border-t border-[#dce4da] bg-[#f7f8f1] px-4 py-4 sm:px-6">
                  <div className="mb-4 flex items-center justify-between gap-3"><div><p className="font-mono text-[9px] uppercase tracking-[.12em] text-[#9a7c4d]">Organization record</p><p data-testid={`text-workspace-created-${workspace.id}`} className="mt-1 text-[11px] text-[#718078]">Created {fmtDate(workspace.createdAt)}</p></div><span className="rounded-[7px] border border-[#dce1d7] bg-[#fcfbf6] px-2.5 py-1.5 font-mono text-[9px] text-[#829087]">ID · {workspace.id}</span></div>
                  <div className="grid gap-3 lg:grid-cols-[1fr_1fr]">
                    <div className="rounded-[9px] border border-[#e0e3d9] bg-[#fcfbf6] p-3">
                      <p className="mb-2 font-mono text-[9px] uppercase tracking-[.11em] text-[#9a855a]">Ownership & membership</p>
                      <div className="grid gap-2 text-[11px] sm:grid-cols-2">
                        <div><p className="text-[9px] uppercase tracking-[.08em] text-[#89948c]">Owner email</p><p data-testid={`text-workspace-owner-email-${workspace.id}`} className="mt-1 break-all font-semibold text-[#47615a]">{workspace.ownerEmail ?? "Not recorded"}</p></div>
                        <div><p className="text-[9px] uppercase tracking-[.08em] text-[#89948c]">Owner account ID</p><p data-testid={`text-workspace-owner-id-${workspace.id}`} className="mt-1 break-all font-mono text-[10px] text-[#65776f]">{workspace.ownerUserId}</p></div>
                        <div><p className="text-[9px] uppercase tracking-[.08em] text-[#89948c]">Members</p><p className="mt-1 text-[#47615a]">{count.format(workspace.memberCount)} customer members</p></div>
                        <div><p className="text-[9px] uppercase tracking-[.08em] text-[#89948c]">Onboarding</p><div className="mt-1"><OnboardingState value={workspace.onboardingComplete} id={`detail-${workspace.id}`} /></div></div>
                      </div>
                    </div>
                    <div className="rounded-[9px] border border-[#e0e3d9] bg-[#fcfbf6] p-3">
                      <p className="mb-2 font-mono text-[9px] uppercase tracking-[.11em] text-[#9a855a]">Billing relationship</p>
                      {workspace.billingOwnerWorkspaceId ? <div className="mb-3 rounded-[7px] bg-[#f2f2e9] px-2.5 py-2"><p className="text-[9px] uppercase tracking-[.08em] text-[#89948c]">Billing owner</p><p data-testid={`text-billing-owner-name-${workspace.id}`} className="mt-1 text-[11px] font-semibold text-[#47615a]">{workspace.billingOwnerWorkspaceName ?? "Workspace name not recorded"}</p><p data-testid={`text-billing-owner-id-${workspace.id}`} className="mt-0.5 break-all font-mono text-[9px] text-[#89948c]">{workspace.billingOwnerWorkspaceId}</p></div> : <p data-testid={`text-billing-owner-${workspace.id}`} className="mb-3 text-[10px] text-[#829087]">This workspace is the recorded billing owner, or no separate billing owner is recorded.</p>}
                      <SubscriptionSummary record={workspace.subscription} id={`workspace-${workspace.id}`} />
                    </div>
                  </div>
                </div>}
              </article>;
            })}
          </div>
        ) : <div data-testid="state-workspaces-empty" className="px-5 py-12 text-center"><span className="mx-auto grid size-10 place-items-center rounded-[12px] border border-[#dce2d8] bg-[#edf2e9] text-[#608276]"><CircleHelp size={18} /></span><p className="mt-3 font-display text-[15px] font-semibold text-[#3a514b]">{search ? "No workspaces match that search" : "No customer workspaces to show"}</p><p className="mt-1 text-[11px] text-[#7d8981]">{search ? "Try an organization name or owner email." : "The directory is currently empty."}</p></div>}
        <Pager page={data?.page ?? page} pageSize={data?.pageSize ?? PAGE_SIZE} total={data?.total ?? 0} onPage={setPage} />
      </section>
      {selected && <div className="sr-only" aria-live="polite" data-testid={`status-workspace-selected-${selected.id}`}>Showing details for {selected.name}</div>}
    </main>
  );
}
