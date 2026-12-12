import { ArrowLeft, CalendarDays, RefreshCw, Sparkles } from "lucide-react";
import { getGetNotificationInboxQueryKey, useGetAuthSession, useGetNotificationInbox } from "@workspace/api-client-react";
import { Link } from "wouter";

function publishedDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeZone: "UTC" }).format(date);
}

export default function ProductUpdatesPage() {
  const session = useGetAuthSession();
  const workspaceId = session.data?.user.workspaceId ?? null;
  const inbox = useGetNotificationInbox({
    query: {
      queryKey: [...getGetNotificationInboxQueryKey(), workspaceId],
      enabled: workspaceId !== null,
    },
  });
  const updates = inbox.data?.workspaceId === workspaceId ? inbox.data.announcements : undefined;

  return (
    <div className="mx-auto max-w-[900px]" data-testid="page-product-updates">
      <Link
        href="/app"
        data-testid="link-product-updates-back"
        className="mb-6 inline-flex items-center gap-2 text-[11px] font-semibold text-[#39776e] underline decoration-[#b8d0c4] underline-offset-2 hover:text-[#9a691d]"
      >
        <ArrowLeft size={13} aria-hidden="true" /> Back to workspace
      </Link>
      <div className="mb-7 flex items-start gap-3">
        <span className="mt-1 grid size-10 shrink-0 place-items-center rounded-[11px] border border-[#e5d5b4] bg-[#fbf3df] text-[#9a691d]">
          <Sparkles size={18} aria-hidden="true" />
        </span>
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[.16em] text-[#9a7337]">Vendors Eye / product news</p>
          <h1 className="mt-1 font-display text-[clamp(28px,4vw,40px)] font-semibold leading-[1.05] tracking-[-.04em] text-[#1e3037]">
            Product updates
          </h1>
          <p className="mt-2 max-w-[640px] text-[13px] leading-6 text-[#6a7776]">
            A running log of notable changes to Vendors Eye. Workspace review alerts stay in the notification inbox.
          </p>
        </div>
      </div>

      {inbox.isLoading && !updates && (
        <div role="status" data-testid="status-product-updates-loading" className="space-y-3">
          <div className="skeleton h-28 rounded-[14px]" />
          <div className="skeleton h-28 rounded-[14px]" />
        </div>
      )}
      {inbox.isError && !updates && (
        <section role="alert" data-testid="status-product-updates-error" className="rounded-[14px] border border-[#e8c8bf] bg-[#fcf2ed] p-5">
          <p className="text-[12px] text-[#8b5148]">Product updates could not be loaded.</p>
          <button
            type="button"
            data-testid="button-retry-product-updates"
            onClick={() => void inbox.refetch()}
            disabled={inbox.isFetching}
            className="mt-3 inline-flex items-center gap-2 rounded-[8px] border border-[#d8b7ac] bg-[#fff8f3] px-3 py-2 text-[11px] font-semibold text-[#8b5148] disabled:opacity-60"
          >
            <RefreshCw size={12} className={inbox.isFetching ? "animate-spin" : ""} /> Try again
          </button>
        </section>
      )}
      {updates && updates.length === 0 && (
        <section data-testid="state-product-updates-empty" className="rounded-[14px] border border-[#dedbd1] bg-[#f8f7f2] px-6 py-10 text-center">
          <p className="font-display text-[16px] font-semibold text-[#354d4f]">No product updates yet</p>
          <p className="mt-2 text-[12px] leading-5 text-[#78847e]">Notable Vendors Eye releases will appear here.</p>
        </section>
      )}
      {updates && updates.length > 0 && (
        <ol className="space-y-3" data-testid="list-product-updates">
          {updates.map((update) => (
            <li key={update.id}>
              <article
                id={update.id}
                data-testid={`card-product-update-${update.id}`}
                className="rounded-[14px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <time dateTime={update.publishedAt} className="inline-flex items-center gap-1.5 font-mono text-[9px] uppercase tracking-[.11em] text-[#8a7652]">
                    <CalendarDays size={12} aria-hidden="true" /> {publishedDate(update.publishedAt)}
                  </time>
                  <span className={`rounded-full px-2.5 py-1 font-mono text-[8px] uppercase tracking-[.1em] ${
                    update.status === "archived"
                      ? "bg-[#e9e9e2] text-[#77817a]"
                      : update.dismissedAt
                        ? "bg-[#e9e9e2] text-[#77817a]"
                        : "bg-[#f6eccf] text-[#8b6a32]"
                  }`}>
                    {update.status === "archived"
                      ? "Archived"
                      : update.dismissedAt
                        ? "Dismissed from banner"
                        : "New"}
                  </span>
                </div>
                <h2 className="mt-3 font-display text-[18px] font-semibold tracking-[-.025em] text-[#2a3e44]">
                  {update.title}
                </h2>
                <p className="mt-2 max-w-[680px] text-[12px] leading-6 text-[#6b7974]">
                  {update.message}
                </p>
              </article>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
