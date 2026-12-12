import { useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowRight, CheckCircle2, Circle, RefreshCw } from 'lucide-react';
import {
  getGetNotificationCenterQueryKey,
  getGetSlackIntegrationStatusQueryKey,
  getGetSlackIntegrationUpdatesQueryKey,
  getListChangesQueryKey,
  getListServicesQueryKey,
  getListVendorsQueryKey,
  useGetNotificationCenter,
  useGetSlackIntegrationStatus,
  useGetSlackIntegrationUpdates,
  useListChanges,
  useListServices,
  useListVendors,
} from '@workspace/api-client-react';
import { Link } from 'wouter';

type StepState = 'ready' | 'needs-setup' | 'optional' | 'loading' | 'error';

const dismissedWorkspaces = new Set<string>();
const dismissalChannelName = (workspaceId: string) =>
  `vendors-eye-alerts-setup-dismissed:${workspaceId}`;

function announceDismissalState(workspaceId: string, dismissed: boolean) {
  try {
    const channel = new BroadcastChannel(dismissalChannelName(workspaceId));
    channel.postMessage({ workspaceId, dismissed });
    channel.close();
  } catch {
    // Storage events remain the cross-tab fallback when BroadcastChannel is unavailable.
  }
}

function SetupStep({
  href,
  testId,
  number,
  title,
  state,
  status,
  detail,
}: {
  href: string;
  testId: string;
  number: string;
  title: string;
  state: StepState;
  status: string;
  detail: string;
}) {
  const Icon = state === 'ready' ? CheckCircle2 : state === 'error' ? AlertCircle : Circle;
  const statusClass = state === 'ready'
    ? 'text-[#347b70]'
    : state === 'error'
      ? 'text-[#9b463a]'
      : state === 'loading'
        ? 'text-[#78847e]'
        : 'text-[#9a691d]';

  return (
    <Link href={href} data-testid={testId} className="group flex min-h-[154px] flex-col rounded-[11px] border border-[#d4e1d6] bg-[#f8fbf6] p-4 transition duration-200 hover:-translate-y-0.5 hover:border-[#9fc3b2] hover:shadow-[0_8px_20px_rgba(47,76,65,.07)]">
      <span className="font-mono text-[10px] uppercase tracking-[.12em] text-[#9a7337]">{number}</span>
      <span className="mt-2 block text-[14px] font-semibold tracking-[-.02em] text-[#315b53]">{title}</span>
      <span data-testid={`status-alert-setup-${testId.replace('link-alerts-setup-', '')}`} className={`mt-3 inline-flex items-center gap-1.5 text-[10px] font-semibold ${statusClass}`}>
        <Icon size={13} aria-hidden="true" />
        {status}
      </span>
      <span className="mt-1.5 block text-[11px] leading-[1.55] text-[#73847b]">{detail}</span>
      <ArrowRight size={14} aria-hidden="true" className="ml-auto mt-auto translate-x-0 text-[#91a99d] transition-transform group-hover:translate-x-1" />
    </Link>
  );
}

export default function WorkspaceAlertsSetupGuide({ workspaceId }: { workspaceId?: string | null }) {
  const [dismissed, setDismissed] = useState<{ workspaceId: string; value: boolean } | null>(null);
  const lastSlackUpdate = useRef<{ workspaceId: string; updatedAt: string | null } | null>(null);
  const storageKey = workspaceId ? `vendors-eye-alerts-setup-dismissed:${workspaceId}` : null;

  useEffect(() => {
    if (!workspaceId || !storageKey) return;
    let value = dismissedWorkspaces.has(workspaceId);
    try {
      value = window.localStorage.getItem(storageKey) === 'true' || value;
    } catch {
      // Keep the guide available when browser storage is restricted.
    }
    if (value) dismissedWorkspaces.add(workspaceId);
    setDismissed({ workspaceId, value });

    const syncDismissal = (event: StorageEvent) => {
      if (event.key === storageKey) {
        const dismissedNow = event.newValue === 'true';
        if (dismissedNow) dismissedWorkspaces.add(workspaceId);
        else dismissedWorkspaces.delete(workspaceId);
        setDismissed({ workspaceId, value: dismissedNow });
      }
    };
    const syncBroadcastDismissal = (event: MessageEvent<unknown>) => {
      if (
        typeof event.data === 'object' &&
        event.data !== null &&
        'workspaceId' in event.data &&
        event.data.workspaceId === workspaceId &&
        'dismissed' in event.data &&
        typeof event.data.dismissed === 'boolean'
      ) {
        const dismissedNow = event.data.dismissed;
        if (dismissedNow) dismissedWorkspaces.add(workspaceId);
        else dismissedWorkspaces.delete(workspaceId);
        setDismissed({ workspaceId, value: dismissedNow });
      }
    };
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(dismissalChannelName(workspaceId));
      channel.addEventListener('message', syncBroadcastDismissal);
    } catch {
      // Storage events remain the cross-tab fallback when BroadcastChannel is unavailable.
    }
    window.addEventListener('storage', syncDismissal);
    return () => {
      window.removeEventListener('storage', syncDismissal);
      channel?.close();
    };
  }, [workspaceId, storageKey]);

  const visible = Boolean(workspaceId && dismissed?.workspaceId === workspaceId && !dismissed.value);
  const queryOptions = { enabled: visible, refetchOnMount: 'always' as const, refetchOnWindowFocus: true };
  const vendors = useListVendors({
    query: { ...queryOptions, queryKey: [...getListVendorsQueryKey(), workspaceId] },
  });
  const services = useListServices({
    query: { ...queryOptions, queryKey: [...getListServicesQueryKey(), workspaceId] },
  });
  const changes = useListChanges(
    { status: 'all' },
    {
      query: {
        ...queryOptions,
        queryKey: [...getListChangesQueryKey({ status: 'all' }), workspaceId],
      },
    },
  );
  const notifications = useGetNotificationCenter({
    query: { ...queryOptions, queryKey: [...getGetNotificationCenterQueryKey(), workspaceId] },
  });
  const slack = useGetSlackIntegrationStatus({
    query: { ...queryOptions, queryKey: [...getGetSlackIntegrationStatusQueryKey(), workspaceId] },
  });
  const slackUpdates = useGetSlackIntegrationUpdates({
    query: {
      enabled: visible,
      queryKey: [...getGetSlackIntegrationUpdatesQueryKey(), workspaceId],
      refetchInterval: 3_000,
      refetchOnWindowFocus: true,
    },
  });

  useEffect(() => {
    if (!visible || !workspaceId || slackUpdates.isLoading || slackUpdates.isError || !slackUpdates.data) return;
    const updatedAt = slackUpdates.data.updatedAt;
    const previous = lastSlackUpdate.current;
    lastSlackUpdate.current = { workspaceId, updatedAt };
    if (previous?.workspaceId === workspaceId && previous.updatedAt !== updatedAt) {
      void slack.refetch();
    }
  }, [visible, workspaceId, slackUpdates.data?.updatedAt, slackUpdates.isLoading, slackUpdates.isError, slack.refetch]);

  const dismiss = () => {
    if (!workspaceId || !storageKey) return;
    dismissedWorkspaces.add(workspaceId);
    try {
      window.localStorage.setItem(storageKey, 'true');
    } catch {
      // Dismiss for this view even when browser storage is restricted.
    }
    setDismissed({ workspaceId, value: true });
    announceDismissalState(workspaceId, true);
  };

  const reopen = () => {
    if (!workspaceId || !storageKey) return;
    dismissedWorkspaces.delete(workspaceId);
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      // Reopen for this view even when browser storage is restricted.
    }
    setDismissed({ workspaceId, value: false });
    announceDismissalState(workspaceId, false);
  };

  if (!workspaceId || dismissed?.workspaceId !== workspaceId) return null;
  if (dismissed.value) {
    return (
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-[11px] border border-[#d7d4ca] bg-[#eeece5] px-4 py-3" data-testid="panel-dismissed-alerts-setup">
        <p className="text-[11px] text-[#687874]">Workspace guide is hidden.</p>
        <button type="button" onClick={reopen} data-testid="button-reopen-alerts-setup" className="rounded-[8px] px-2.5 py-1.5 text-[11px] font-semibold text-[#347b70] hover:bg-[#e2e8df]">
          Reopen workspace guide
        </button>
      </div>
    );
  }

  if (!visible) return null;

  const monitoredCount = vendors.data?.filter((vendor) => vendor.monitored).length ?? 0;
  const serviceCount = services.data?.length ?? 0;
  const reviewableChange = changes.data?.find((change) => change.status === 'needs_review');
  const resolvedChange = changes.data?.find((change) => change.status === 'resolved');
  const selectedChange = reviewableChange ?? resolvedChange;
  const savedEmail = notifications.data?.preferences.notificationEmail.trim() ?? '';
  const alertPreferences = notifications.data?.preferences;
  const alertsReady = Boolean(savedEmail && alertPreferences && (alertPreferences.urgentAlertsEnabled || alertPreferences.weeklyDigestEnabled));
  const slackReady = slack.data?.enabled && slack.data.configured && slack.data.status === 'connected' && Boolean(slack.data.channelId);
  const refreshStatuses = () => {
    void vendors.refetch();
    void services.refetch();
    void changes.refetch();
    void notifications.refetch();
    void slack.refetch();
  };

  const providerState: StepState = vendors.isError ? 'error' : vendors.isLoading ? 'loading' : monitoredCount > 0 ? 'ready' : 'needs-setup';
  const serviceState: StepState = services.isError ? 'error' : services.isLoading ? 'loading' : serviceCount > 0 ? 'ready' : 'needs-setup';
  const reviewState: StepState = changes.isError ? 'error' : changes.isLoading ? 'loading' : reviewableChange ? 'needs-setup' : resolvedChange ? 'ready' : 'optional';
  const alertState: StepState = notifications.isError ? 'error' : notifications.isLoading ? 'loading' : alertsReady ? 'ready' : 'needs-setup';
  const slackStatus = slack.isError
    ? 'Status unavailable'
    : slack.isLoading
      ? 'Checking…'
      : !slack.data?.enabled || !slack.data?.configured
        ? 'Unavailable · optional'
        : slackReady
          ? `Connected · #${slack.data.channelName || 'channel selected'}`
          : slack.data?.status === 'reauth_required'
            ? 'Reauthorization needed · optional'
            : slack.data?.status === 'connected'
              ? 'Choose a channel · optional'
              : 'Not connected · optional';

  const hasError = vendors.isError || services.isError || changes.isError || notifications.isError || slack.isError;
  const isFetching = vendors.isFetching || services.isFetching || changes.isFetching || notifications.isFetching || slack.isFetching;

  return (
    <section className="mb-5 overflow-hidden rounded-[15px] border border-[#c9dcd1] bg-[#edf4ed]" data-testid="panel-workspace-alerts-setup">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#d4e2d7] px-5 py-5 sm:px-6">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8a6b35]">A useful first pass / workspace guide</p>
          <h2 className="mt-1 font-display text-[21px] font-semibold tracking-[-.035em] text-[#2a4045]">Get to your first useful review.</h2>
          <p className="mt-2 max-w-[650px] text-[12px] leading-5 text-[#687b73]">Start with what you rely on, map one service, and inspect a real provider change. Delivery settings come last; this guide never changes your alert preferences.</p>
        </div>
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={refreshStatuses} data-testid="button-refresh-alerts-setup" className="inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[11px] font-semibold text-[#60736b] hover:bg-[#dfece1]">
            <RefreshCw size={12} /> Refresh
          </button>
          <button type="button" onClick={dismiss} data-testid="button-dismiss-alerts-setup" className="rounded-[8px] px-2.5 py-1.5 text-[11px] font-semibold text-[#60736b] hover:bg-[#dfece1]">Dismiss</button>
        </div>
      </div>

      <ol className="grid gap-3 px-5 py-5 sm:px-6 md:grid-cols-2 xl:grid-cols-4" aria-label="Workspace activation steps">
        <li>
          <SetupStep
            href="/app/vendors"
            testId="link-alerts-setup-providers"
            number="01 / Monitor"
            title="Choose providers"
            state={providerState}
            status={vendors.isError ? 'Status unavailable' : vendors.isLoading ? 'Checking…' : monitoredCount > 0 ? `${monitoredCount} monitored` : 'Choose providers'}
            detail={vendors.isError ? 'Provider monitoring could not be checked. Refresh to retry.' : monitoredCount > 0 ? 'Your watchlist is ready to surface provider movement.' : 'Select the AI providers your systems depend on.'}
          />
        </li>
        <li>
          <SetupStep
            href="/app/services"
            testId="link-alerts-setup-services"
            number="02 / Connect context"
            title="Map one system or service"
            state={serviceState}
            status={services.isError ? 'Status unavailable' : services.isLoading ? 'Checking…' : serviceCount > 0 ? `${serviceCount} mapped` : 'No systems mapped'}
            detail={services.isError ? 'Your dependency map could not be checked. Refresh to retry.' : serviceCount > 0 ? 'Linked dependencies help your team judge what a change could affect.' : 'Name one workflow or product and link its provider dependencies.'}
          />
        </li>
        <li>
          <SetupStep
            href={selectedChange ? `/app/changes/${selectedChange.id}` : '/app/changes'}
            testId="link-alerts-setup-review"
            number="03 / Inspect evidence"
            title="Review one provider change"
            state={reviewState}
            status={changes.isError ? 'Status unavailable' : changes.isLoading ? 'Checking…' : reviewableChange ? 'Ready for review' : resolvedChange ? 'Review complete' : 'No changes available'}
            detail={changes.isError ? 'The change feed could not be checked. Refresh to retry.' : reviewableChange ? `${reviewableChange.vendorName}: ${reviewableChange.title}` : resolvedChange ? `Latest reviewed signal: ${resolvedChange.vendorName}.` : 'There is no real change to review yet. New signals will appear in the review queue.'}
          />
        </li>
        <li>
          <SetupStep
            href="/app/settings"
            testId="link-alerts-setup-alerts"
            number="04 / Delivery"
            title="Configure alerts"
            state={alertState}
            status={notifications.isError ? 'Status unavailable' : notifications.isLoading ? 'Checking…' : alertsReady ? 'Alert preferences enabled' : savedEmail ? 'Choose alert preferences' : 'Set a destination and preferences'}
            detail={notifications.isError ? 'Alert preferences could not be checked. Refresh to retry.' : alertsReady ? 'Your saved destination and alert or digest preference are active.' : 'Choose a destination, then enable only the alerts or digest your team wants.'}
          />
        </li>
      </ol>

      <div className="flex flex-col gap-3 border-t border-[#d4e2d7] bg-[#e7efe8] px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold text-[#42645b]">Optional delivery · Slack</p>
          <p data-testid="status-alert-setup-slack" className={`mt-1 text-[10px] ${slack.isError ? 'text-[#9b463a]' : 'text-[#73847b]'}`}>{slackStatus}</p>
          <p className="mt-1 max-w-[620px] text-[10px] leading-4 text-[#73847b]">{slack.isError ? 'Slack status could not be loaded. Refresh to retry.' : slackReady ? 'Slack is optional; availability may depend on your workspace plan. Manage destinations and choose whether to send updates there.' : 'Slack is optional and may be unavailable or restricted by your plan. It is not required to complete this guide.'}</p>
        </div>
        <Link href="/app/settings/integrations" data-testid="link-alerts-setup-slack" className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-[8px] border border-[#c6d9cd] bg-[#f8fbf6] px-3 py-2 text-[10px] font-semibold text-[#39776e] hover:border-[#96bbb0] sm:self-center">
          Slack settings <ArrowRight size={12} />
        </Link>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-[10px] sm:px-6">
        <p data-testid="note-exposure-profile" className="text-[#73847b]">Exposure profile stays in <Link href="/app/settings" data-testid="link-exposure-profile-settings" className="font-semibold text-[#39776e] underline decoration-[#b8d0c2] underline-offset-2">Settings</Link>, outside this checklist.</p>
        {hasError && <p role="status" data-testid="status-alerts-setup-error" className="text-[#9b463a]">One or more setup statuses could not be checked. Use Refresh to try again.</p>}
        {isFetching && !vendors.isLoading && !services.isLoading && !changes.isLoading && !notifications.isLoading && !slack.isLoading && (
          <p data-testid="status-alerts-setup-refreshing" className="text-[#73847b]">Refreshing setup status…</p>
        )}
      </div>
    </section>
  );
}
