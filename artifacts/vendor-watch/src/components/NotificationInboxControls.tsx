import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'wouter';
import {
  Bell,
  CalendarDays,
  Check,
  CircleAlert,
  Clock3,
  Inbox,
  RefreshCw,
  Sparkles,
  UserRound,
  X,
} from 'lucide-react';
import {
  getGetNotificationInboxQueryKey,
  useDismissProductAnnouncement,
  useGetNotificationInbox,
  useUpdateNotificationInboxState,
} from '@workspace/api-client-react';
import type { NotificationInbox } from '@workspace/api-client-react';

type NotificationInboxControlsProps = {
  workspaceId: string;
};

function formatDate(value: string) {
  const [year, month, day] = value.split('-').map(Number);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(year!, month! - 1, day!)
    : new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}

function SkeletonRows() {
  return (
    <div aria-label="Loading notifications" className="space-y-3 p-4" data-testid="status-notification-loading">
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex gap-3 rounded-[10px] border border-[#e5e2d9] p-3">
          <span className="skeleton mt-1 size-2 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="skeleton h-3 w-3/4 rounded" />
            <div className="skeleton h-2.5 w-full rounded" />
            <div className="skeleton h-2.5 w-2/5 rounded" />
          </div>
        </div>
      ))}
    </div>
  );
}

export default function NotificationInboxControls({ workspaceId }: NotificationInboxControlsProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const queryKey = useMemo(
    () => [...getGetNotificationInboxQueryKey(), workspaceId],
    [workspaceId],
  );
  const inboxQuery = useGetNotificationInbox({
    query: {
      queryKey,
      enabled: Boolean(workspaceId),
      refetchInterval: 60_000,
    },
  });
  const inbox: NotificationInbox | undefined = inboxQuery.data?.workspaceId === workspaceId
    ? inboxQuery.data
    : undefined;

  const invalidateInbox = () => queryClient.invalidateQueries({ queryKey });
  const updateState = useUpdateNotificationInboxState({
    mutation: {
      onSuccess: async () => {
        setMutationError(null);
        await invalidateInbox();
      },
      onError: (error) => {
        setMutationError(error instanceof Error ? error.message : 'That notification could not be updated. Try again.');
      },
    },
  });
  const dismissAnnouncement = useDismissProductAnnouncement({
    mutation: {
      onSuccess: async () => {
        setMutationError(null);
        await invalidateInbox();
      },
      onError: (error) => {
        setMutationError(error instanceof Error ? error.message : 'The update could not be dismissed. Try again.');
      },
    },
  });

  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [open]);

  const announcement = inbox?.announcements.find((item) =>
    item.status === 'published' && item.dismissedAt === null,
  );
  const pendingAction = updateState.isPending || dismissAnnouncement.isPending;

  return (
    <div className="relative z-30 flex shrink-0 items-center gap-2">
      {announcement && (
        <aside
          aria-label="Product update"
          className="fixed inset-x-3 top-[76px] z-30 mx-auto flex max-w-[720px] items-start gap-3 rounded-[12px] border border-[#e5d5b4] bg-[#fbf3df] px-4 py-3 text-[#594b31] shadow-[0_12px_30px_rgba(47,54,47,.11)] sm:static sm:mx-0 sm:max-w-[490px] sm:shadow-none"
          data-testid={`banner-product-announcement-${announcement.id}`}
        >
          <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-[8px] border border-[#ead5ab] bg-[#f6ead0] text-[#a16d2d]">
            <Sparkles size={14} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-display text-[12px] font-semibold leading-5">{announcement.title}</p>
            <p className="mt-0.5 text-[11px] leading-[1.55] text-[#746345]">{announcement.message}</p>
            <Link
              href={announcement.href}
              data-testid={`link-product-announcement-${announcement.id}`}
              className="mt-1.5 inline-flex min-h-8 items-center rounded-md text-[10px] font-semibold text-[#8a5a12] underline decoration-[#c7a46b] underline-offset-2 hover:text-[#64410c]"
            >
              Read the update
            </Link>
          </div>
          <button
            type="button"
            aria-label={`Dismiss announcement: ${announcement.title}`}
            data-testid={`button-dismiss-announcement-${announcement.id}`}
            onClick={() => {
              setMutationError(null);
              dismissAnnouncement.mutate({ announcementId: announcement.id });
            }}
            disabled={dismissAnnouncement.isPending}
            className="grid size-8 shrink-0 place-items-center rounded-full text-[#8b7957] transition hover:bg-[#f3e5c5] hover:text-[#594b31] disabled:cursor-wait disabled:opacity-50"
          >
            {dismissAnnouncement.isPending ? <RefreshCw size={14} className="animate-spin" /> : <X size={15} />}
          </button>
        </aside>
      )}

      <div className="relative">
        <button
          type="button"
          aria-label={inbox?.unreadCount ? `Open notifications, ${inbox.unreadCount} unread` : 'Open notifications'}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-controls="notification-inbox-panel"
          data-testid="button-open-notification-inbox"
          onClick={() => setOpen((value) => !value)}
          className={`relative grid size-9 place-items-center rounded-full border transition duration-200 ${
            open
              ? 'border-[#a9c9bd] bg-[#e7f0ec] text-[#28665d]'
              : 'border-[#d8d5cc] bg-[#f8f7f2] text-[#58716f] hover:border-[#a9c9bd] hover:bg-[#edf4ef] hover:text-[#2b756f]'
          }`}
        >
          <Bell size={16} strokeWidth={1.8} />
          {!!inbox?.unreadCount && (
            <span
              aria-label={`${inbox.unreadCount} unread`}
              data-testid="status-notification-unread-count"
              className="absolute -right-1 -top-1 grid min-h-[17px] min-w-[17px] place-items-center rounded-full border-2 border-[#f3f1eb] bg-[#b87931] px-1 font-mono text-[8px] font-bold leading-none text-[#fffaf0]"
            >
              {inbox.unreadCount > 99 ? '99+' : inbox.unreadCount}
            </span>
          )}
        </button>

        {open && (
          <>
            <button
              type="button"
              aria-label="Close notifications"
              data-testid="button-close-notification-inbox-backdrop"
              onClick={() => setOpen(false)}
              className="fixed inset-0 z-40 cursor-default bg-[#162b34]/10 md:hidden"
            />
            <section
              id="notification-inbox-panel"
              role="dialog"
              aria-label="Workspace notification inbox"
              className="fixed inset-x-3 top-[118px] z-50 max-h-[min(72dvh,640px)] overflow-hidden rounded-[14px] border border-[#d8d5cc] bg-[#f8f7f2] shadow-[0_18px_48px_rgba(35,54,56,.2)] sm:absolute sm:left-auto sm:right-0 sm:top-[calc(100%+12px)] sm:w-[min(440px,calc(100vw-32px))]"
              data-testid="panel-notification-inbox"
            >
              <div className="flex items-center justify-between gap-3 border-b border-[#e5e2d9] px-4 py-3.5">
                <div>
                  <p className="font-display text-[15px] font-semibold tracking-[-.025em] text-[#263a40]">Workspace inbox</p>
                  <p className="mt-0.5 font-mono text-[8px] uppercase tracking-[.14em] text-[#84918c]">
                    {inbox ? `${inbox.items.length} ${inbox.items.length === 1 ? 'item' : 'items'} · ${inbox.unreadCount} unread` : 'Review queue'}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Close notification inbox"
                  data-testid="button-close-notification-inbox"
                  onClick={() => setOpen(false)}
                  className="grid size-8 place-items-center rounded-full text-[#74817d] transition hover:bg-[#e9eee8] hover:text-[#2c5753]"
                >
                  <X size={15} />
                </button>
              </div>

              {mutationError && (
                <div role="alert" data-testid="status-notification-action-error" className="flex items-start gap-2 border-b border-[#e8c9c0] bg-[#f8e5df] px-4 py-2.5 text-[10px] leading-4 text-[#91483d]">
                  <CircleAlert size={14} className="mt-0.5 shrink-0" />
                  <span>{mutationError}</span>
                </div>
              )}

              <div className="custom-scrollbar max-h-[calc(min(72dvh,640px)-62px)] overflow-y-auto">
                {inboxQuery.isLoading && !inbox && <SkeletonRows />}
                {inboxQuery.isError && !inbox && (
                  <div className="px-5 py-9 text-center" role="alert" data-testid="status-notification-load-error">
                    <span className="mx-auto grid size-10 place-items-center rounded-full border border-[#e8c9c0] bg-[#f8e5df] text-[#a14c3f]">
                      <CircleAlert size={17} />
                    </span>
                    <p className="mt-3 font-display text-[13px] font-semibold text-[#3c4f50]">Inbox unavailable</p>
                    <p className="mx-auto mt-1 max-w-[270px] text-[10px] leading-4 text-[#77837e]">We couldn’t load this workspace’s notifications. Try again in a moment.</p>
                    <button
                      type="button"
                      data-testid="button-retry-notification-inbox"
                      onClick={() => void inboxQuery.refetch()}
                      disabled={inboxQuery.isFetching}
                      className="mt-4 inline-flex min-h-9 items-center gap-2 rounded-[8px] border border-[#c9d8ce] bg-[#edf4ef] px-3 text-[10px] font-semibold text-[#39766a] transition hover:bg-[#e2eee6] disabled:opacity-60"
                    >
                      <RefreshCw size={12} className={inboxQuery.isFetching ? 'animate-spin' : ''} />
                      Try loading again
                    </button>
                  </div>
                )}
                {inbox && inbox.items.length === 0 && (
                  <div className="px-5 py-10 text-center" data-testid="status-notification-inbox-empty">
                    <span className="mx-auto grid size-11 place-items-center rounded-full border border-[#cbded2] bg-[#e8f0e8] text-[#468074]">
                      <Inbox size={18} />
                    </span>
                    <p className="mt-3 font-display text-[13px] font-semibold text-[#3c5553]">Nothing needs your attention</p>
                    <p className="mx-auto mt-1 max-w-[260px] text-[10px] leading-4 text-[#78847e]">When a provider change or lifecycle review needs a next step, it will appear here.</p>
                  </div>
                )}
                {inbox && inbox.items.length > 0 && (
                  <ul className="divide-y divide-[#e8e5dc]">
                    {inbox.items.map((item) => (
                      <li key={item.id} data-testid={`row-notification-${item.id}`} className={`px-4 py-3.5 transition-colors ${item.readAt ? '' : 'bg-[#f2f5ee]'}`}>
                        <div className="flex gap-3">
                          <span className={`mt-[5px] size-2 shrink-0 rounded-full ${item.readAt ? 'bg-[#c7cec6]' : 'bg-[#b87931]'}`} aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-start justify-between gap-2">
                              <Link
                                href={item.href}
                                data-testid={`link-notification-${item.id}`}
                                className="font-display text-[12px] font-semibold leading-[1.4] tracking-[-.015em] text-[#2c4548] decoration-[#9bb8aa] underline-offset-2 transition hover:text-[#34776c] hover:underline"
                              >
                                {item.title}
                              </Link>
                              <span className={`shrink-0 pt-0.5 font-mono text-[8px] uppercase tracking-[.08em] ${item.readAt ? 'text-[#909a93]' : 'text-[#986c31]'}`}>
                                {item.readAt ? 'Read' : 'Unread'}
                              </span>
                            </div>
                            <p data-testid={`text-notification-detail-${item.id}`} className="mt-1 text-[10px] leading-[1.55] text-[#6d7b76]">{item.detail}</p>
                            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[8px] uppercase tracking-[.07em] text-[#89958d]">
                              {item.dueDate && <span className="inline-flex items-center gap-1"><CalendarDays size={11} /> Due {formatDate(item.dueDate)}</span>}
                              {item.ownerLabel && <span className="inline-flex items-center gap-1"><UserRound size={11} /> {item.ownerLabel}</span>}
                              {!item.dueDate && !item.ownerLabel && <span className="inline-flex items-center gap-1"><Clock3 size={11} /> Review action</span>}
                            </div>
                            <div className="mt-2.5 flex items-center gap-3">
                              {!item.readAt ? (
                                <button
                                  type="button"
                                  data-testid={`button-mark-notification-read-${item.id}`}
                                  onClick={() => {
                                    setMutationError(null);
                                    updateState.mutate({ data: { workspaceId, notificationId: item.id, action: 'read' } });
                                  }}
                                  disabled={pendingAction}
                                  className="inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 text-[9px] font-semibold text-[#36786d] transition hover:bg-[#e3eee7] disabled:cursor-wait disabled:opacity-50"
                                >
                                  {updateState.isPending && updateState.variables?.data.notificationId === item.id
                                    ? <RefreshCw size={11} className="animate-spin" />
                                    : <Check size={12} />}
                                  Mark read
                                </button>
                              ) : (
                                <span className="inline-flex min-h-8 items-center gap-1.5 px-2 text-[9px] text-[#84918c]"><Check size={11} /> Read</span>
                              )}
                              <button
                                type="button"
                                data-testid={`button-dismiss-notification-${item.id}`}
                                onClick={() => {
                                  setMutationError(null);
                                    updateState.mutate({ data: { workspaceId, notificationId: item.id, action: 'dismiss' } });
                                }}
                                disabled={pendingAction}
                                className="inline-flex min-h-8 items-center rounded-md px-2 text-[9px] font-semibold text-[#7b8580] transition hover:bg-[#eceae2] hover:text-[#405654] disabled:cursor-wait disabled:opacity-50"
                              >
                                Dismiss
                              </button>
                            </div>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="border-t border-[#e5e2d9] px-4 py-3">
                  <Link
                    href="/app/updates"
                    data-testid="link-all-product-updates"
                    onClick={() => setOpen(false)}
                    className="text-[10px] font-semibold text-[#39776e] underline decoration-[#b8d0c4] underline-offset-2 hover:text-[#9a691d]"
                  >
                    View all product updates
                  </Link>
                </div>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
