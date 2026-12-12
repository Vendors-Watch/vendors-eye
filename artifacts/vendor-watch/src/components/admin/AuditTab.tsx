import {
  getGetPaddleBillingSummaryQueryKey,
  getListAdminAuditQueryKey,
  getListPaddleIgnoredEventsQueryKey,
  listAllPaddleRecoveryHistory,
  listPaddleIgnoredEventsPage,
  useListAdminAudit,
  useGetAuthSession,
  useRecoverPaddleIgnoredEvent,
} from '@workspace/api-client-react';
import { useInfiniteQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Download, RefreshCw, RotateCcw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminTable } from './AdminUi';
import { useAdminDateFormatter } from './adminDate';
import {
  getWorkspaceChangeRevision,
  listenForWorkspaceChanges,
} from '../workspace/workspaceChange';

const pendingWorkspaceConfirmations = new WeakSet<QueryClient>();
const failedWorkspaceConfirmations = new WeakSet<QueryClient>();
const workspaceRefreshesInFlight = new WeakMap<QueryClient, Promise<{
  succeeded: boolean;
  revision: number;
}>>();

const providerLabels: Record<string, string> = {
  replicate: 'Replicate',
  openai: 'OpenAI',
};

function providerLabel(value: unknown): string {
  if (value === null || value === undefined || value === '') return 'None';
  return providerLabels[String(value)] ?? String(value);
}

function actionLabel(action: string): string {
  if (action === 'ai.routing_updated') return 'AI routing updated';
  if (action === 'billing.paddle_event_recovery') return 'Paddle event recovery';
  return action;
}

function csvCell(value: string): string {
  const spreadsheetSafeValue = /^[\t\r\n ]*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${spreadsheetSafeValue.replaceAll('"', '""')}"`;
}

function paddleRecoveryStatus(event: {
  canRecover: boolean;
  priceId: string | null;
}): string {
  if (event.canRecover) return 'Ready to recover';
  return event.priceId ? 'Price not configured' : 'Price unavailable';
}

function paddleHistoryStatus(event: {
  status: 'pending' | 'applied' | 'superseded';
  canRecover: boolean;
  priceId: string | null;
}): string {
  if (event.status === 'applied') return 'Applied';
  if (event.status === 'superseded') return 'Superseded';
  return paddleRecoveryStatus(event);
}

function paddleBillingHistoryCsv(events: Array<{
  eventId: string;
  eventType: string;
  occurredAt: string;
  priceId: string | null;
  canRecover: boolean;
  status: 'pending' | 'applied' | 'superseded';
}>): string {
  const rows = [
    ['Event ID', 'Event type', 'Date', 'Price ID', 'Recovery status'],
    ...events.map(event => [
      event.eventId,
      event.eventType,
      event.occurredAt,
      event.priceId ?? '',
      paddleHistoryStatus(event),
    ]),
  ];
  return `\uFEFF${rows.map(row => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

function RoutingMetadata({ metadata }: { metadata: Record<string, unknown> }) {
  const previous = metadata.previous as Record<string, unknown> | undefined;
  const next = metadata.next as Record<string, unknown> | undefined;

  if (!previous || !next) {
    return (
      <pre className="text-[9px] text-[#6a7776] bg-[#eeece6] p-1.5 rounded">
        {JSON.stringify(metadata, null, 2)}
      </pre>
    );
  }

  return (
    <div className="space-y-1 text-[10px] text-[#6a7776]">
      <div>
        <span className="font-semibold text-[#425b5b]">Primary:</span>{' '}
        {providerLabel(previous.primaryProvider)} → {providerLabel(next.primaryProvider)}
      </div>
      <div>
        <span className="font-semibold text-[#425b5b]">Fallback:</span>{' '}
        {providerLabel(previous.fallbackProvider)} → {providerLabel(next.fallbackProvider)}
      </div>
    </div>
  );
}

export function AuditTab() {
  const formatAdminDate = useAdminDateFormatter();
  const queryClient = useQueryClient();
  const sessionQuery = useGetAuthSession();
  const { data: session } = sessionQuery;
  const workspaceId = session?.user.workspaceId ?? '';
  const [workspaceRefreshPending, setWorkspaceRefreshPending] = useState(
    () => pendingWorkspaceConfirmations.has(queryClient),
  );
  const [workspaceRefreshFailed, setWorkspaceRefreshFailed] = useState(
    () => failedWorkspaceConfirmations.has(queryClient),
  );
  const isMounted = useRef(false);
  const exportAbortController = useRef<AbortController | null>(null);
  const exportInProgress = useRef(false);
  const currentWorkspaceId = useRef(workspaceId);
  currentWorkspaceId.current = workspaceId;
  const [exportingHistory, setExportingHistory] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const refreshWorkspaceSession = useCallback(async () => {
    const refreshedSession = await sessionQuery.refetch();
    if (refreshedSession.isError) throw new Error('Could not refresh the active workspace');
    const confirmedWorkspaceId = refreshedSession.data?.user.workspaceId;
    if (!confirmedWorkspaceId) throw new Error('The active workspace could not be confirmed');
    const confirmedQueryKey = [
      ...getListPaddleIgnoredEventsQueryKey(),
      { workspaceId: confirmedWorkspaceId },
    ];
    await queryClient.cancelQueries({ queryKey: confirmedQueryKey, exact: true });
    queryClient.removeQueries({ queryKey: confirmedQueryKey, exact: true });
  }, [queryClient, sessionQuery.refetch]);

  const processWorkspaceRefreshes = useCallback(async () => {
    let refresh = workspaceRefreshesInFlight.get(queryClient);
    if (!refresh) {
      refresh = (async () => {
        while (true) {
          const revisionBeingProcessed = getWorkspaceChangeRevision();
          try {
            await refreshWorkspaceSession();
          } catch {
            if (revisionBeingProcessed !== getWorkspaceChangeRevision()) continue;
            return { succeeded: false, revision: revisionBeingProcessed };
          }

          if (revisionBeingProcessed !== getWorkspaceChangeRevision()) continue;
          return { succeeded: true, revision: revisionBeingProcessed };
        }
      })();
      workspaceRefreshesInFlight.set(queryClient, refresh);
    }
    const completedRefresh = refresh;
    const result = await completedRefresh;
    if (workspaceRefreshesInFlight.get(queryClient) === completedRefresh) {
      workspaceRefreshesInFlight.delete(queryClient);
    }

    if (result.succeeded && result.revision === getWorkspaceChangeRevision()) {
      if (!isMounted.current) return;
      pendingWorkspaceConfirmations.delete(queryClient);
      failedWorkspaceConfirmations.delete(queryClient);
      setWorkspaceRefreshPending(false);
      setWorkspaceRefreshFailed(false);
      return;
    }
    if (!result.succeeded && result.revision === getWorkspaceChangeRevision()) {
      pendingWorkspaceConfirmations.delete(queryClient);
      failedWorkspaceConfirmations.add(queryClient);
      if (!isMounted.current) return;
      setWorkspaceRefreshPending(false);
      setWorkspaceRefreshFailed(true);
      return;
    }
    if (!isMounted.current) return;
    setWorkspaceRefreshPending(true);
    setWorkspaceRefreshFailed(false);
    void processWorkspaceRefreshes();
  }, [queryClient, refreshWorkspaceSession]);

  const requestWorkspaceRefresh = useCallback(() => {
    exportAbortController.current?.abort();
    failedWorkspaceConfirmations.delete(queryClient);
    pendingWorkspaceConfirmations.add(queryClient);
    setWorkspaceRefreshPending(true);
    setWorkspaceRefreshFailed(false);
    const queryKey = [...getListPaddleIgnoredEventsQueryKey(), { workspaceId }];
    void (async () => {
      await queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.removeQueries({ queryKey, exact: true });
      await processWorkspaceRefreshes();
    })();
  }, [processWorkspaceRefreshes, queryClient, workspaceId]);

  useEffect(() => listenForWorkspaceChanges(requestWorkspaceRefresh), [requestWorkspaceRefresh]);
  useEffect(() => {
    isMounted.current = true;
    if (pendingWorkspaceConfirmations.has(queryClient)) {
      void processWorkspaceRefreshes();
    }
    return () => {
      isMounted.current = false;
      exportAbortController.current?.abort();
    };
  }, []);
  const workspaceUnconfirmed = workspaceRefreshPending || workspaceRefreshFailed;
  const exportPaddleBillingHistory = useCallback(async () => {
    if (
      !workspaceId ||
      workspaceRefreshPending ||
      workspaceRefreshFailed ||
      exportingHistory ||
      exportInProgress.current
    ) return;

    exportInProgress.current = true;
    const exportWorkspaceId = workspaceId;
    const workspaceRevision = getWorkspaceChangeRevision();
    const controller = new AbortController();
    exportAbortController.current = controller;
    setExportingHistory(true);
    setExportError(null);

    try {
      const events = await listAllPaddleRecoveryHistory(exportWorkspaceId, { signal: controller.signal });
      if (
        controller.signal.aborted ||
        currentWorkspaceId.current !== exportWorkspaceId ||
        workspaceRevision !== getWorkspaceChangeRevision()
      ) return;

      const csv = paddleBillingHistoryCsv(events);
      const objectUrl = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `paddle-billing-history-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
    } catch {
      if (!controller.signal.aborted && isMounted.current) {
        setExportError('Billing history could not be exported. Confirm the active workspace and try again.');
      }
    } finally {
      if (exportAbortController.current === controller) exportAbortController.current = null;
      exportInProgress.current = false;
      if (isMounted.current) setExportingHistory(false);
    }
  }, [exportingHistory, workspaceId, workspaceRefreshFailed, workspaceRefreshPending]);
  const ignoredEvents = useInfiniteQuery({
    queryKey: [...getListPaddleIgnoredEventsQueryKey(), { workspaceId }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listPaddleIgnoredEventsPage({
      workspaceId,
      ...(pageParam === undefined ? {} : { cursor: pageParam }),
    }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(workspaceId) && !workspaceRefreshPending && !workspaceRefreshFailed,
    refetchOnWindowFocus: true,
    staleTime: 30_000,
  });
  const recoveryEvents = workspaceUnconfirmed
    ? []
    : ignoredEvents.data?.pages.flatMap((page) => page.events) ?? [];
  const recoverEvent = useRecoverPaddleIgnoredEvent();
  const [recoveryMessage, setRecoveryMessage] = useState<string | null>(null);
  const {
    data: audit,
    dataUpdatedAt,
    isLoading,
    isError,
    isFetching,
    refetch,
  } = useListAdminAudit();
  const lastRefreshedAt = dataUpdatedAt ? new Date(dataUpdatedAt).toISOString() : null;

  if (isLoading) return <div className="text-[12px] text-[#6a7776]">Loading audit log...</div>;

  return (
    <div className="flex flex-col gap-6">
      <p className="text-[12px] leading-5 text-[#6a7776]">
        This log covers actions in the active workspace only. Vendors Eye operators have a separate platform activity log for global configuration changes.
      </p>
      <section
        className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5"
        aria-labelledby="paddle-recovery-heading"
        data-testid="panel-paddle-event-recovery"
      >
        <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 id="paddle-recovery-heading" className="font-display text-[16px] font-semibold text-[#1e3037]">
              Billing events needing review
            </h2>
            <p className="mt-1 max-w-2xl text-[11px] leading-5 text-[#6a7776]">
              Verified Paddle subscription events ignored because their price was not configured.
              Recovery is available after that price is configured.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2 self-start">
            <button
              type="button"
              onClick={() => void exportPaddleBillingHistory()}
              disabled={!workspaceId || workspaceUnconfirmed || exportingHistory}
              className="inline-flex items-center justify-center gap-2 rounded-[7px] border border-[#8aab9d] bg-[#edf5ef] px-3 py-2 text-[11px] font-semibold text-[#28685f] hover:bg-[#e1eee5] disabled:cursor-wait disabled:opacity-60"
              data-testid="button-export-paddle-events"
            >
              <Download size={13} />
              {exportingHistory ? 'Exporting…' : 'Export CSV'}
            </button>
            {exportingHistory && (
              <button
                type="button"
                onClick={() => exportAbortController.current?.abort()}
                className="inline-flex items-center justify-center gap-2 rounded-[7px] border border-[#d8d5cc] bg-[#fbfaf6] px-3 py-2 text-[11px] font-semibold text-[#425b5b] hover:bg-[#f0efe9]"
                data-testid="button-cancel-paddle-export"
              >
                <X size={13} />
                Cancel export
              </button>
            )}
            <button
              type="button"
              onClick={() => void ignoredEvents.refetch()}
              disabled={ignoredEvents.isFetching || workspaceUnconfirmed}
              className="inline-flex items-center justify-center gap-2 rounded-[7px] border border-[#d8d5cc] bg-[#fbfaf6] px-3 py-2 text-[11px] font-semibold text-[#425b5b] hover:bg-[#f0efe9] disabled:cursor-wait disabled:opacity-60"
              data-testid="button-refresh-paddle-events"
            >
              <RefreshCw size={13} className={ignoredEvents.isFetching ? 'animate-spin' : undefined} />
              {ignoredEvents.isFetching ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>
        {exportError && (
          <p role="alert" className="mb-3 rounded-md border border-[#e8c8bf] bg-[#fcf2ed] px-3 py-2 text-[11px] text-[#8e3f35]">
            {exportError}
          </p>
        )}
        {recoveryMessage && (
          <p role="status" className="mb-3 rounded-md border border-[#b8d0c4] bg-[#edf5ef] px-3 py-2 text-[11px] text-[#28685f]">
            {recoveryMessage}
          </p>
        )}
        {recoverEvent.isError && (
          <p role="alert" className="mb-3 rounded-md border border-[#e8c8bf] bg-[#fcf2ed] px-3 py-2 text-[11px] text-[#8e3f35]">
            Recovery could not be completed. Refresh and confirm the current subscription before trying again.
          </p>
        )}
        {workspaceRefreshPending ? (
          <p role="status" className="text-[11px] text-[#6a7776]">Checking the active workspace…</p>
        ) : workspaceRefreshFailed ? (
          <div className="rounded-md border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[11px] text-[#8e3f35]" role="alert">
            <p>The active workspace could not be refreshed. Billing history is hidden until the workspace is confirmed.</p>
            <button
              type="button"
              onClick={requestWorkspaceRefresh}
              className="mt-2 font-semibold underline"
              data-testid="button-retry-workspace-refresh"
            >
              Retry workspace check
            </button>
          </div>
        ) : ignoredEvents.isError && !ignoredEvents.data ? (
          <div className="rounded-md border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[11px] text-[#8e3f35]" role="alert">
            <p>Ignored billing events could not be loaded.</p>
            <button
              type="button"
              onClick={() => void ignoredEvents.refetch()}
              className="mt-2 font-semibold underline"
              data-testid="button-retry-paddle-events"
            >
              Retry loading
            </button>
          </div>
        ) : ignoredEvents.isLoading ? (
          <p role="status" className="text-[11px] text-[#6a7776]">Loading ignored billing events…</p>
        ) : !recoveryEvents.length ? (
          <p className="rounded-md bg-[#f0efe9] px-3 py-3 text-[11px] text-[#6a7776]" data-testid="paddle-events-empty">
            No recoverable Paddle billing events were found for this workspace.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-left text-[11px]">
              <thead>
                <tr className="border-b border-[#dfdcd2] text-[9px] uppercase tracking-[.12em] text-[#8a9994]">
                  <th className="px-3 py-2 font-semibold">Received</th>
                  <th className="px-3 py-2 font-semibold">Paddle event</th>
                  <th className="px-3 py-2 font-semibold">Price ID</th>
                  <th className="px-3 py-2 font-semibold">Recovery</th>
                </tr>
              </thead>
              <tbody>
                {recoveryEvents.map(event => (
                  <tr key={event.eventId} className="border-b border-[#ece9e0] last:border-0" data-testid={`paddle-event-row-${event.eventId}`}>
                    <td className="whitespace-nowrap px-3 py-3 text-[#6a7776]">{formatAdminDate(event.occurredAt)}</td>
                    <td className="px-3 py-3">
                      <strong className="font-semibold text-[#425b5b]">{event.eventType}</strong>
                      <div className="mt-1 max-w-[270px] truncate font-mono text-[9px] text-[#8a9994]" title={event.eventId}>
                        {event.eventId}
                      </div>
                    </td>
                    <td className="px-3 py-3 font-mono text-[10px] text-[#425b5b]">{event.priceId ?? 'Price unavailable'}</td>
                    <td className="px-3 py-3">
                      {event.canRecover ? (
                        <button
                          type="button"
                          disabled={recoverEvent.isPending}
                          onClick={() => {
                            setRecoveryMessage(null);
                            recoverEvent.mutate({ eventId: event.eventId }, {
                              onSuccess: (result) => {
                                setRecoveryMessage(result.outcome === 'applied'
                                  ? `Event ${result.eventId} was applied.`
                                  : `Event ${result.eventId} was not applied because a newer subscription or event supersedes it.`);
                                void queryClient.invalidateQueries({ queryKey: getListPaddleIgnoredEventsQueryKey() });
                                void queryClient.invalidateQueries({ queryKey: getListAdminAuditQueryKey() });
                                void queryClient.invalidateQueries({ queryKey: getGetPaddleBillingSummaryQueryKey() });
                              },
                            });
                          }}
                          className="inline-flex items-center gap-1.5 rounded-[6px] border border-[#8aab9d] bg-[#edf5ef] px-2.5 py-1.5 font-semibold text-[#28685f] hover:bg-[#e1eee5] disabled:cursor-wait disabled:opacity-60"
                          data-testid={`button-recover-paddle-event-${event.eventId}`}
                        >
                          <RotateCcw size={12} className={recoverEvent.isPending ? 'animate-spin' : undefined} />
                          {recoverEvent.isPending && recoverEvent.variables?.eventId === event.eventId ? 'Recovering…' : 'Recover'}
                        </button>
                      ) : (
                        <span className="text-[#8a6a3b]" data-testid={`paddle-event-unconfigured-${event.eventId}`}>
                          Configure price first
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!workspaceUnconfirmed && ignoredEvents.isFetchNextPageError && (
          <p className="mt-3 rounded-md border border-[#e8c8bf] bg-[#fcf2ed] px-3 py-2 text-[11px] text-[#8e3f35]" role="alert">
            Older billing events could not be loaded.{' '}
            <button
              type="button"
              onClick={() => void ignoredEvents.fetchNextPage()}
              className="font-semibold underline"
              data-testid="button-retry-paddle-events-next-page"
            >
              Try again
            </button>
          </p>
        )}
        {!workspaceUnconfirmed && ignoredEvents.isRefetchError && ignoredEvents.data && !ignoredEvents.isFetchNextPageError && (
          <p className="mt-3 rounded-md border border-[#e8c8bf] bg-[#fcf2ed] px-3 py-2 text-[11px] text-[#8e3f35]" role="alert">
            Billing events could not be refreshed. Use Refresh to retry.
          </p>
        )}
        {!workspaceUnconfirmed && ignoredEvents.hasNextPage && (
          <button
            type="button"
            onClick={() => void ignoredEvents.fetchNextPage()}
            disabled={ignoredEvents.isFetchingNextPage}
            className="mt-3 inline-flex items-center gap-2 rounded-[7px] border border-[#d8d5cc] bg-[#fbfaf6] px-3 py-2 text-[11px] font-semibold text-[#425b5b] hover:bg-[#f0efe9] disabled:cursor-wait disabled:opacity-60"
            data-testid="button-load-older-paddle-events"
          >
            {ignoredEvents.isFetchingNextPage && <RefreshCw size={13} className="animate-spin" />}
            {ignoredEvents.isFetchingNextPage ? 'Loading older events…' : 'Load older events'}
          </button>
        )}
      </section>
      <div className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
        <div className="mb-4 flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
          <h2 className="font-display text-[16px] font-semibold text-[#1e3037]">Audit History</h2>
          {lastRefreshedAt && (
            <p className="text-[11px] text-[#6a7776]" data-testid="audit-last-refreshed">
              Last refreshed {formatAdminDate(lastRefreshedAt)}
            </p>
          )}
        </div>
        {isError && (
          <div
            className="mb-4 flex flex-col gap-3 rounded-[9px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[12px] text-[#8e3f35] sm:flex-row sm:items-center sm:justify-between"
            role="alert"
            data-testid="audit-refresh-error"
          >
            <p className="leading-5">
              Audit history could not refresh. The saved routing may still be active, but this
              view may be out of date. Retry to check for the latest change.
            </p>
            <button
              type="button"
              onClick={() => void refetch()}
              disabled={isFetching}
              className="inline-flex shrink-0 items-center justify-center gap-2 self-start rounded-[7px] border border-[#c98778] bg-[#fff8f4] px-3 py-2 text-[11px] font-semibold text-[#8e3f35] transition hover:bg-[#f8e5df] disabled:cursor-not-allowed disabled:opacity-60 sm:self-auto"
              data-testid="button-retry-audit-refresh"
            >
              <RefreshCw size={13} className={isFetching ? 'animate-spin' : undefined} />
              {isFetching ? 'Refreshing…' : 'Retry refresh'}
            </button>
          </div>
        )}
        <AdminTable headers={['Time', 'Actor', 'Action', 'Target', 'Metadata']}>
          {audit?.map(log => (
            <tr key={log.id} data-testid={`audit-row-${log.id}`}>
              <td className="px-4 py-3 whitespace-nowrap text-[#6a7776]">{formatAdminDate(log.createdAt)}</td>
              <td className="px-4 py-3 font-mono text-[10px] text-[#1e3037]">{log.actorUserId}</td>
              <td className="px-4 py-3 font-semibold text-[#28685f]">{actionLabel(log.action)}</td>
              <td className="px-4 py-3 font-mono text-[10px]">
                <span className="text-[#8a9994]">{log.targetType}:</span> {log.targetId}
              </td>
              <td className="px-4 py-3">
                {log.action === 'ai.routing_updated' ? (
                  <RoutingMetadata metadata={log.metadata} />
                ) : (
                  <pre className="text-[9px] text-[#6a7776] bg-[#eeece6] p-1.5 rounded">
                    {JSON.stringify(log.metadata, null, 2)}
                  </pre>
                )}
              </td>
            </tr>
          ))}
        </AdminTable>
      </div>
    </div>
  );
}
