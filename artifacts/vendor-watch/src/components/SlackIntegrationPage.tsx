import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth-context';
import { Link } from 'wouter';
import { AlertCircle, ArrowLeft, CheckCircle2, Clock3, HelpCircle, Hash, Lock, RefreshCw, Send, Unplug, XCircle } from 'lucide-react';
import {
  getGetSlackIntegrationStatusQueryKey,
  getGetSlackIntegrationUpdatesQueryKey,
  getListSlackDeliveryHistoryQueryKey,
  getListSlackChannelsQueryKey,
  useDisconnectSlack,
  useGetSlackIntegrationStatus,
  useGetSlackIntegrationUpdates,
  useGetAuthSession,
  useListSlackDeliveryHistory,
  useListSlackChannels,
  useRetrySlackTestDelivery,
  useSendSlackDigest,
  useSendSlackTest,
  useStartSlackOAuth,
  useUpdateSlackSettings,
} from '@workspace/api-client-react';
import type { SlackDelivery, SlackIntegrationStatus } from '@workspace/api-client-react';
import { trackEvent } from '@/lib/analytics';
import { captureMutationContext, isCurrentMutationContext } from '@/lib/mutation-identity';

type Toggles = { criticalEnabled: boolean; highEnabled: boolean; mediumEnabled: boolean; lowEnabled: boolean; weeklyDigestEnabled: boolean };
type SlackFormState = { channelId: string; toggles: Toggles };
type SlackFormBaseline = { workspaceId: string; form: SlackFormState };
type SlackSettingKey = 'channelId' | keyof Toggles;

const SEVERITIES: { key: keyof Toggles; label: string; hint: string }[] = [
  { key: 'criticalEnabled', label: 'Critical', hint: 'Outages, deprecations with short notice, security-impacting changes.' },
  { key: 'highEnabled', label: 'High', hint: 'Pricing, limits, or contract terms that need a decision soon.' },
  { key: 'mediumEnabled', label: 'Medium', hint: 'Notable changes worth reviewing this week.' },
  { key: 'lowEnabled', label: 'Low', hint: 'Minor documentation or informational updates.' },
  { key: 'weeklyDigestEnabled', label: 'Weekly digest', hint: 'One summary of unresolved and upcoming changes each week.' },
];

const card = 'rounded-[15px] border border-[#dfdcd2] bg-[#f8f7f2] p-5';
const btn = 'inline-flex items-center gap-2 rounded-[9px] border border-[#cfcbc1] bg-[#f8f7f2] px-3.5 py-2.5 text-[12px] font-semibold text-[#4d6262] transition hover:border-[#96bbb0] hover:bg-[#edf4ef] disabled:cursor-not-allowed disabled:opacity-55';
const btnPrimary = 'inline-flex items-center gap-2 rounded-[9px] bg-[#397c70] px-3.5 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:cursor-not-allowed disabled:opacity-55';
const eyebrow = 'font-mono text-[10px] uppercase tracking-[.16em] text-[#ad7830]';
const CHANNEL_REQUEST_TIMEOUT_MS = 15_000;
const STATUS_REQUEST_TIMEOUT_MS = 15_000;

function fmt(value: string) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d);
}

function channelListErrorMessage(error: unknown) {
  if (error && typeof error === 'object' && 'data' in error) {
    const data = error.data;
    if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string') {
      return data.error;
    }
  }
  return 'Channels could not be loaded.';
}

function deliveryMeta(d: SlackDelivery) {
  const type = d.type === 'change_alert' ? 'Change alert' : d.type === 'weekly_digest' ? 'Weekly digest' : 'Test message';
  const map = {
    accepted: { label: 'Accepted by Slack', cls: 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]', Icon: CheckCircle2, note: '' },
    pending: { label: 'Pending', cls: 'border-[#e7c987] bg-[#fbf0d7] text-[#8a5a12]', Icon: Clock3, note: 'Still being sent. Refresh in a moment.' },
    failed: { label: 'Failed', cls: 'border-[#e1b8ae] bg-[#f8e5df] text-[#9b463a]', Icon: XCircle, note: 'Slack rejected this message. Check the channel and reconnect if the problem repeats.' },
    cancelled: { label: 'Cancelled', cls: 'border-[#d8d5cb] bg-[#eeece6] text-[#657474]', Icon: XCircle, note: '' },
    unknown: { label: 'Outcome unknown', cls: 'border-[#e7c987] bg-[#fbf0d7] text-[#8a5a12]', Icon: HelpCircle, note: 'We could not confirm whether Slack received this. Check the channel before resending to avoid duplicates.' },
  } as const;
  return { type, ...map[d.status] };
}

function testDeliveryNotice(d: SlackDelivery) {
  if (d.status === 'accepted') {
    return `Test message accepted by Slack for channel ID ${d.channelId}.`;
  }
  return `Test message: ${deliveryMeta(d).label.toLowerCase()}.`;
}

function Switch({ on, disabled, onChange, id }: { on: boolean; disabled: boolean; onChange: (v: boolean) => void; id: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} disabled={disabled} data-testid={`switch-slack-${id}`} onClick={() => onChange(!on)}
      className={`relative h-6 w-11 shrink-0 rounded-full border transition disabled:cursor-not-allowed disabled:opacity-55 ${on ? 'border-[#397c70] bg-[#397c70]' : 'border-[#cfcbc1] bg-[#e6e3db]'}`}>
      <span className={`absolute top-0.5 size-4 rounded-full bg-[#f8f7f2] transition-transform ${on ? 'translate-x-[22px]' : 'translate-x-0.5'}`} />
    </button>
  );
}

export default function SlackIntegrationPage() {
  const qc = useQueryClient();
  const { userId } = useAuth();
  const session = useGetAuthSession();
  const activeWorkspaceId = session.data?.user.workspaceId ?? null;
  const slackUpdates = useGetSlackIntegrationUpdates({
    query: {
      enabled: !!activeWorkspaceId,
      queryKey: [...getGetSlackIntegrationUpdatesQueryKey(), activeWorkspaceId],
      refetchInterval: 3_000,
      refetchOnMount: 'always',
      refetchOnWindowFocus: true,
    },
  });
  const status = useGetSlackIntegrationStatus({
    query: {
      enabled: !!activeWorkspaceId,
      queryKey: [...getGetSlackIntegrationStatusQueryKey(), activeWorkspaceId],
      refetchOnMount: 'always',
      refetchOnWindowFocus: true,
    },
  });
  const data = status.data;
  const connected = data?.status === 'connected';
  const canManage = !!data?.canManage && !!data?.enabled && !!data?.configured;
  const channels = useListSlackChannels({
    query: {
      enabled: connected && canManage,
      queryKey: [...getListSlackChannelsQueryKey(), activeWorkspaceId],
    },
  });
  const oauth = useStartSlackOAuth();
  const update = useUpdateSlackSettings();
  const test = useSendSlackTest();
  const digest = useSendSlackDigest();
  const retryTestDelivery = useRetrySlackTestDelivery();
  const disconnect = useDisconnectSlack();

  const [channelId, setChannelId] = useState('');
  const [toggles, setToggles] = useState<Toggles>({ criticalEnabled: true, highEnabled: true, mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: false });
  const [confirming, setConfirming] = useState(false);
  const [pendingRetry, setPendingRetry] = useState<SlackDelivery | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [callback, setCallback] = useState<string | null>(null);
  const [formBaseline, setFormBaseline] = useState<SlackFormBaseline | null>(null);
  const [remoteChangedSettings, setRemoteChangedSettings] = useState<SlackSettingKey[]>([]);
  const [retryingChannels, setRetryingChannels] = useState(false);
  const [timedOutChannelRequest, setTimedOutChannelRequest] = useState<{ workspaceId: string; dataUpdatedAt: number } | null>(null);
  const [retryingStatus, setRetryingStatus] = useState(false);
  const [timedOutStatusRequest, setTimedOutStatusRequest] = useState<{ workspaceId: string; dataUpdatedAt: number } | null>(null);
  const [olderDeliveries, setOlderDeliveries] = useState<SlackDelivery[]>([]);
  const [nextHistoryCursor, setNextHistoryCursor] = useState<string | null>(null);
  const [historyCursorInitialized, setHistoryCursorInitialized] = useState(false);
  const [requestedHistoryCursor, setRequestedHistoryCursor] = useState<string | null>(null);
  const formBaselineRef = useRef<SlackFormBaseline | null>(null);
  const channelIdRef = useRef(channelId);
  const togglesRef = useRef(toggles);
  const lastSlackUpdate = useRef<{ workspaceId: string; updatedAt: string | null } | null>(null);
  const channelRetryInFlight = useRef(false);
  const statusRetryInFlight = useRef(false);
  const channelRetryPending = retryingChannels || channels.isFetching;
  const statusRetryPending = retryingStatus || status.isFetching;
  const statusRequestTimedOut =
    !!activeWorkspaceId &&
    timedOutStatusRequest?.workspaceId === activeWorkspaceId &&
    status.dataUpdatedAt <= timedOutStatusRequest.dataUpdatedAt;
  const historyPage = useListSlackDeliveryHistory(
    { cursor: requestedHistoryCursor ?? '' },
    {
      query: {
        enabled: !!activeWorkspaceId && canManage && !!requestedHistoryCursor,
        queryKey: [
          ...getListSlackDeliveryHistoryQueryKey({ cursor: requestedHistoryCursor ?? '' }),
          activeWorkspaceId,
        ],
      },
    },
  );
  const channelRequestTimedOut =
    !!activeWorkspaceId &&
    timedOutChannelRequest?.workspaceId === activeWorkspaceId &&
    channels.dataUpdatedAt <= timedOutChannelRequest.dataUpdatedAt;

  const retryChannelList = async () => {
    if (channelRetryInFlight.current || channels.isFetching) return;
    channelRetryInFlight.current = true;
    setRetryingChannels(true);
    setTimedOutChannelRequest(null);
    try {
      await channels.refetch();
    } catch {
      // The query error state below provides the user-facing failure and retry control.
    } finally {
      channelRetryInFlight.current = false;
      setRetryingChannels(false);
    }
  };

  const retryStatus = async () => {
    if (statusRetryInFlight.current || status.isFetching || !activeWorkspaceId) return;
    statusRetryInFlight.current = true;
    setRetryingStatus(true);
    try {
      const queryKey = [...getGetSlackIntegrationStatusQueryKey(), activeWorkspaceId];
      await qc.cancelQueries({ queryKey, exact: true });
      await status.refetch();
    } catch {
      // The query error state below provides the user-facing failure and retry control.
    } finally {
      statusRetryInFlight.current = false;
      setRetryingStatus(false);
    }
  };

  useEffect(() => {
    if (!activeWorkspaceId || !status.isFetching) return;
    const queryKey = [...getGetSlackIntegrationStatusQueryKey(), activeWorkspaceId];
    const timeout = window.setTimeout(() => {
      setTimedOutStatusRequest({ workspaceId: activeWorkspaceId, dataUpdatedAt: status.dataUpdatedAt });
      void qc.cancelQueries({ queryKey, exact: true });
    }, STATUS_REQUEST_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [activeWorkspaceId, qc, status.data, status.dataUpdatedAt, status.isFetching]);

  useEffect(() => {
    if (
      timedOutStatusRequest?.workspaceId === activeWorkspaceId &&
      status.isSuccess &&
      !status.isFetching &&
      status.dataUpdatedAt > timedOutStatusRequest.dataUpdatedAt
    ) {
      setTimedOutStatusRequest(null);
    }
  }, [activeWorkspaceId, status.dataUpdatedAt, status.isFetching, status.isSuccess, timedOutStatusRequest]);

  useEffect(() => {
    if (!activeWorkspaceId || !canManage || !channels.isFetching) return;
    const queryKey = [...getListSlackChannelsQueryKey(), activeWorkspaceId];
    const timeout = window.setTimeout(() => {
      setTimedOutChannelRequest({ workspaceId: activeWorkspaceId, dataUpdatedAt: channels.dataUpdatedAt });
      void qc.cancelQueries({ queryKey, exact: true });
    }, CHANNEL_REQUEST_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [activeWorkspaceId, canManage, channels.dataUpdatedAt, channels.isFetching, qc]);

  useEffect(() => {
    if (
      timedOutChannelRequest?.workspaceId === activeWorkspaceId &&
      channels.isSuccess &&
      !channels.isFetching &&
      channels.dataUpdatedAt > timedOutChannelRequest.dataUpdatedAt
    ) {
      setTimedOutChannelRequest(null);
    }
  }, [activeWorkspaceId, channels.dataUpdatedAt, channels.isFetching, channels.isSuccess, timedOutChannelRequest]);

  useEffect(() => {
    const v = new URLSearchParams(window.location.search).get('slack');
    if (v === 'connected' || v === 'error' || v === 'cancelled') {
      setCallback(v);
      if (v === 'connected') trackEvent('slack_connected');
      const url = new URL(window.location.href);
      url.searchParams.delete('slack');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, []);

  useEffect(() => {
    formBaselineRef.current = null;
    setFormBaseline(null);
    channelIdRef.current = '';
    togglesRef.current = { criticalEnabled: true, highEnabled: true, mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: false };
    setChannelId('');
    setToggles({ criticalEnabled: true, highEnabled: true, mediumEnabled: false, lowEnabled: false, weeklyDigestEnabled: false });
    setNotice(null);
    setConfirming(false);
    setPendingRetry(null);
    setOlderDeliveries([]);
    setNextHistoryCursor(null);
    setHistoryCursorInitialized(false);
    setRequestedHistoryCursor(null);
  }, [activeWorkspaceId]);

  useEffect(() => {
    if (!activeWorkspaceId || !data || historyCursorInitialized) return;
    setNextHistoryCursor(data.deliveriesNextCursor);
    setHistoryCursorInitialized(true);
  }, [activeWorkspaceId, data, historyCursorInitialized]);

  useEffect(() => {
    if (!requestedHistoryCursor || !historyPage.data) return;
    setOlderDeliveries((current) => {
      const knownIds = new Set(current.map((delivery) => delivery.id));
      return [...current, ...historyPage.data.deliveries.filter((delivery) => !knownIds.has(delivery.id))];
    });
    setNextHistoryCursor(historyPage.data.nextCursor);
    setRequestedHistoryCursor(null);
  }, [historyPage.data, requestedHistoryCursor]);

  useEffect(() => {
    if (!data || !activeWorkspaceId) return;
    const incoming: SlackFormState = {
      channelId: data.channelId ?? '',
      toggles: {
        criticalEnabled: data.criticalEnabled,
        highEnabled: data.highEnabled,
        mediumEnabled: data.mediumEnabled,
        lowEnabled: data.lowEnabled,
        weeklyDigestEnabled: data.weeklyDigestEnabled,
      },
    };
    const previous = formBaselineRef.current;
    let nextChannelId = channelIdRef.current;
    let nextToggles = togglesRef.current;

    if (!previous || previous.workspaceId !== activeWorkspaceId || data.status === 'disconnected') {
      setRemoteChangedSettings([]);
      nextChannelId = incoming.channelId;
      nextToggles = incoming.toggles;
    } else {
      const hasLocalEdits =
        channelIdRef.current !== previous.form.channelId ||
        SEVERITIES.some((severity) => togglesRef.current[severity.key] !== previous.form.toggles[severity.key]);
      if (hasLocalEdits) {
        const changedSettings: SlackSettingKey[] = [];
        if (incoming.channelId !== previous.form.channelId) changedSettings.push('channelId');
        for (const severity of SEVERITIES) {
          if (incoming.toggles[severity.key] !== previous.form.toggles[severity.key]) {
            changedSettings.push(severity.key);
          }
        }
        if (changedSettings.length) {
          setRemoteChangedSettings((current) => [...new Set([...current, ...changedSettings])]);
        }
      }
      if (!incoming.channelId && previous.form.channelId) {
        // A cleared server destination (for example, after authorizing a
        // different Slack workspace) invalidates even an unsaved local
        // channel draft. Never keep presenting that old destination.
        nextChannelId = '';
      } else if (channelIdRef.current === previous.form.channelId) {
        nextChannelId = incoming.channelId;
      }
      nextToggles = { ...togglesRef.current };
      for (const severity of SEVERITIES) {
        if (togglesRef.current[severity.key] === previous.form.toggles[severity.key]) {
          nextToggles[severity.key] = incoming.toggles[severity.key];
        }
      }
    }

    const nextBaseline = { workspaceId: activeWorkspaceId, form: incoming };
    formBaselineRef.current = nextBaseline;
    channelIdRef.current = nextChannelId;
    togglesRef.current = nextToggles;
    setFormBaseline(nextBaseline);
    setChannelId(nextChannelId);
    setToggles(nextToggles);
  }, [activeWorkspaceId, data]);

  const refresh = useCallback(() => {
    if (!activeWorkspaceId) return;
    void qc.invalidateQueries({ queryKey: [...getGetSlackIntegrationStatusQueryKey(), activeWorkspaceId], exact: true });
    void qc.invalidateQueries({ queryKey: [...getListSlackChannelsQueryKey(), activeWorkspaceId], exact: true });
  }, [activeWorkspaceId, qc]);

  useEffect(() => {
    if (!activeWorkspaceId || slackUpdates.isLoading || slackUpdates.isError || !slackUpdates.data) return;
    const updatedAt = slackUpdates.data.updatedAt;
    const previous = lastSlackUpdate.current;
    lastSlackUpdate.current = { workspaceId: activeWorkspaceId, updatedAt };
    if (previous?.workspaceId === activeWorkspaceId && previous.updatedAt !== updatedAt) refresh();
  }, [activeWorkspaceId, refresh, slackUpdates.data?.updatedAt, slackUpdates.isLoading, slackUpdates.isError]);
  const fail = (text: string) => setNotice({ tone: 'err', text });
  const ok = (text: string) => setNotice({ tone: 'ok', text });

  const dirty = formBaseline?.workspaceId === activeWorkspaceId && (
    channelId !== formBaseline.form.channelId ||
    SEVERITIES.some((s) => toggles[s.key] !== formBaseline.form.toggles[s.key])
  );
  useEffect(() => {
    if (!dirty) setRemoteChangedSettings([]);
  }, [dirty]);
  const busy = update.isPending || test.isPending || digest.isPending || retryTestDelivery.isPending || disconnect.isPending || !!pendingRetry;
  const list = channels.data?.channels ?? [];
  const channelMissing = !!channelId && !list.some((c) => c.id === channelId);
  const deliveryRows = data
    ? [...data.deliveries, ...olderDeliveries.filter((delivery) => !data.deliveries.some((latest) => latest.id === delivery.id))]
    : [];
  const historyHasMore = historyCursorInitialized
    ? nextHistoryCursor !== null
    : data?.deliveriesNextCursor != null;

  const connect = () => {
    setNotice(null);
    oauth.mutate(undefined, { onSuccess: ({ authorizationUrl }) => { trackEvent('slack_connect_started'); window.location.assign(authorizationUrl); }, onError: () => fail('Could not start the Slack authorization. Try again.') });
  };
  const save = () => {
    setNotice(null);
    const mutationContext = captureMutationContext(userId ?? null, activeWorkspaceId);
    update.mutate(
      { data: { channelId, ...toggles } },
      {
        onSuccess: () => {
          if (!isCurrentMutationContext(mutationContext)) return;
          if (channelId !== data?.channelId) trackEvent('slack_channel_selected');
          setRemoteChangedSettings([]);
          ok('Slack settings saved.');
          refresh();
        },
        onError: () => {
          if (!isCurrentMutationContext(mutationContext)) return;
          fail('Settings were not saved. Check the channel and try again.');
        },
      },
    );
  };
  const sendTest = () => {
    setNotice(null);
    test.mutate(undefined, {
      onSuccess: (d: SlackDelivery) => {
        if (d.status === 'accepted') {
          trackEvent('slack_test_sent');
          trackEvent('slack_notification_sent', { type: 'test' });
        } else {
          trackEvent('slack_notification_failed', { type: 'test' });
        }
        (d.status === 'accepted' ? ok : fail)(testDeliveryNotice(d));
        refresh();
      },
      onError: () => { fail('The test message could not be sent.'); refresh(); },
    });
  };
  const sendDigest = () => {
    setNotice(null);
    digest.mutate(undefined, {
      onSuccess: (d: SlackDelivery) => { trackEvent(d.status === 'accepted' ? 'slack_notification_sent' : 'slack_notification_failed', { type: 'weekly_digest' }); (d.status === 'accepted' ? ok : fail)(`Digest: ${deliveryMeta(d).label.toLowerCase()}.`); refresh(); },
      onError: () => { fail('The digest could not be sent.'); refresh(); },
    });
  };
  const executeRetryTest = (deliveryId: number) => {
    retryTestDelivery.mutate(
      { id: deliveryId },
      {
        onSuccess: (delivery: SlackDelivery) => {
          setOlderDeliveries((current) => current.map((item) => item.id === delivery.id ? delivery : item));
          const queryKey = [...getGetSlackIntegrationStatusQueryKey(), activeWorkspaceId];
          qc.setQueryData<SlackIntegrationStatus | undefined>(queryKey, (current) => current
            ? { ...current, deliveries: current.deliveries.map((item) => item.id === delivery.id ? delivery : item) }
            : current);
          (delivery.status === 'accepted' ? ok : fail)(`Test message retry: ${deliveryMeta(delivery).label.toLowerCase()}.`);
          refresh();
        },
        onError: () => {
          fail('This test delivery could not be retried. It may no longer be eligible, or Slack may need to be reconnected.');
          refresh();
        },
      },
    );
  };
  const retryTest = (deliveryId: number) => {
    const delivery = deliveryRows.find((item) => item.id === deliveryId);
    if (delivery && data?.channelId !== delivery.channelId) {
      setNotice(null);
      setPendingRetry(delivery);
      return;
    }
    executeRetryTest(deliveryId);
  };
  const doDisconnect = () => {
    disconnect.mutate(undefined, {
      onSuccess: () => { trackEvent('slack_disconnected'); setConfirming(false); ok('Slack disconnected. No further messages will be sent.'); refresh(); },
      onError: () => fail('Slack could not be disconnected. Try again.'),
    });
  };

  const pill = (cls: string, text: string) => <span data-testid="status-slack-connection" className={`inline-flex items-center rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[.1em] ${cls}`}>{text}</span>;

  return (
    <div className="mx-auto max-w-[860px]" data-testid="page-slack-integration">
      <Link href="/app/settings" data-testid="link-slack-back" className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#52716d] hover:text-[#28665d]"><ArrowLeft size={14} /> Settings</Link>
      <div className="mb-6 mt-4">
        <p className={eyebrow}>Integrations</p>
        <h1 data-testid="heading-page-title" className="mt-2 font-display text-[clamp(28px,4vw,40px)] font-semibold leading-[1.05] tracking-[-.045em] text-[#1e3037]">Slack delivery</h1>
        <p className="mt-3 max-w-[620px] text-[14px] leading-6 text-[#6a7776]">Route change alerts and the weekly digest to one Slack channel. Slack delivery requires an active Pro or Team subscription; Starter includes the weekly email digest.</p>
        <p data-testid="text-slack-workspace-billing" className="mt-2 max-w-[620px] text-[12px] leading-5 text-[#74817d]">When connected, messages go to a channel in your organization’s Slack workspace. Your Vendors Eye plan unlocks this integration; your organization manages its Slack billing, members, and channel permissions.</p>
        <p className="mt-2 text-[12px] text-[#74817d]">Having trouble connecting or delivering? <Link href="/app/help#slack" data-testid="link-slack-troubleshooting" className="font-semibold text-[#397c70] underline decoration-[#b8d0c4] underline-offset-2">Read Slack troubleshooting</Link>.</p>
      </div>

      {callback && (
        <div role="status" data-testid={`status-slack-callback-${callback}`} className={`mb-4 flex items-start justify-between gap-3 rounded-[10px] border p-3 text-[12px] ${callback === 'connected' ? 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]' : 'border-[#e1b8ae] bg-[#f8e5df] text-[#9b463a]'}`}>
          <span>{callback === 'connected' ? 'Slack connected successfully. Review your routing settings below.' : callback === 'cancelled' ? 'Slack authorization was cancelled. No settings were changed.' : 'Slack authorization did not complete. You can try connecting again.'}</span>
          <button type="button" data-testid="button-slack-dismiss-callback" onClick={() => setCallback(null)} className="font-semibold underline">Dismiss</button>
        </div>
      )}
      {notice && (
        <div role="status" data-testid="status-slack-notice" className={`mb-4 rounded-[10px] border p-3 text-[12px] ${notice.tone === 'ok' ? 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]' : 'border-[#e1b8ae] bg-[#f8e5df] text-[#9b463a]'}`}>{notice.text}</div>
      )}

      {status.isLoading && !statusRequestTimedOut && (
        <div className="space-y-3" data-testid="state-loading">
          <div className="skeleton h-28 rounded-[15px]" /><div className="skeleton h-64 rounded-[15px]" />
        </div>
      )}

      {(status.isError || (statusRequestTimedOut && !data)) && (
        <div className="rounded-[15px] border border-[#e8c8bf] bg-[#fcf2ed] p-6" data-testid="state-error">
          <p className="font-display text-[16px] font-semibold text-[#713c36]">
            {statusRequestTimedOut && !status.isError
              ? 'Loading Slack status took too long. The request was stopped; try again.'
              : 'Slack status could not be loaded'}
          </p>
          <button type="button" data-testid="button-slack-retry" onClick={() => void retryStatus()} disabled={statusRetryPending} aria-busy={statusRetryPending} className="mt-4 inline-flex items-center gap-2 rounded-lg bg-[#a74b3e] px-3.5 py-2 text-[12px] font-semibold text-[#fff6f0] disabled:cursor-wait disabled:opacity-60">
            <RefreshCw size={14} className={statusRetryPending ? 'animate-spin' : ''} /> {statusRetryPending ? 'Checking Slack status…' : 'Try again'}
          </button>
        </div>
      )}

      {data && statusRequestTimedOut && (
        <div role="alert" data-testid="state-slack-status-stale" className="rounded-[12px] border border-[#e7c987] bg-[#fbf0d7] p-4 text-[#755117]">
          <p className="text-[12px] font-semibold">
            {status.isError ? 'Slack status retry failed.' : 'Slack status refresh took too long.'}
          </p>
          <p className="mt-1 text-[11px] leading-5">
            {status.isError
              ? 'The last known connection and routing settings are still shown below. You can retry the status refresh.'
              : 'The connection and settings below show the last known status and may be out of date.'}
          </p>
          <button type="button" data-testid="button-slack-retry-stale" onClick={() => void retryStatus()} disabled={statusRetryPending} aria-busy={statusRetryPending} className="mt-3 inline-flex items-center gap-2 rounded-lg bg-[#8a5a12] px-3.5 py-2 text-[12px] font-semibold text-[#fffaf0] disabled:cursor-wait disabled:opacity-60">
            <RefreshCw size={14} className={statusRetryPending ? 'animate-spin' : ''} /> {statusRetryPending ? 'Checking Slack status…' : status.isError ? 'Try again' : 'Retry refresh'}
          </button>
        </div>
      )}

      {data && !data.enabled && (
        <section className={`${card} border-[#d8be8f] bg-[#fbf7ec]`} data-testid="state-slack-unavailable" aria-labelledby="slack-plan-gate-title">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="max-w-[590px]">
              {pill('border-[#e5cd9d] bg-[#fffaf0] text-[#80642d]', 'Pro and Team feature')}
              <h2 id="slack-plan-gate-title" className="mt-3 font-display text-[18px] font-semibold text-[#2a3e44]">
                Get Slack alerts with a paid plan
              </h2>
              <p className="mt-2 text-[13px] leading-6 text-[#5f6d68]">
                Slack is not enabled for this workspace right now. Slack change alerts and Slack digests are included with an active Pro or Team subscription. Pro is $19/month for one workspace; Team is $39/month for up to two dedicated workspaces.
              </p>
              <p className="mt-2 text-[12px] leading-5 text-[#74827c]">
                Starter includes the weekly email digest; urgent email and Slack alerts require an active paid plan. If this workspace already has Pro or Team, ask an administrator to check its billing status.
              </p>
            </div>
            <div className="flex shrink-0 flex-col items-start gap-2">
              {data.canManage ? (
                <Link href="/app/settings" data-testid="link-slack-upgrade-settings" className="inline-flex min-h-10 items-center gap-2 rounded-[9px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f]">
                  <Lock size={14} /> View workspace plans
                </Link>
              ) : (
                <Link href="/pricing" data-testid="link-slack-paid-plans" className="inline-flex min-h-10 items-center gap-2 rounded-[9px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f]">
                  <Lock size={14} /> Compare Pro and Team
                </Link>
              )}
              {!data.canManage && (
                <p className="max-w-[230px] text-[11px] leading-4 text-[#74827c]" data-testid="text-slack-upgrade-admin-required">
                  Only a workspace administrator can purchase or change its plan. Share this with your admin to request Slack alerts.
                </p>
              )}
            </div>
          </div>
        </section>
      )}

      {data && data.enabled && !data.configured && (
        <div className="rounded-[10px] border border-[#d8be8f] bg-[#fbf3df] p-4 text-[#594b31]" data-testid="state-slack-unconfigured">
          <p className="text-[12px] font-semibold">Server setup is needed before Slack can connect.</p>
          <p className="mt-1 text-[11px] leading-5">The Slack app credentials have not been configured on the server. Ask whoever hosts Vendors Eye to add them, then return here.</p>
        </div>
      )}

      {data && data.enabled && data.configured && (
        <div className="space-y-4">
          <section className={card} data-testid="section-slack-connection">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p className={eyebrow}>Connection</p>
                <div className="mt-2 flex items-center gap-3">
                  {data.status === 'connected' && pill('border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]', 'Connected')}
                  {data.status === 'disconnected' && pill('border-[#d8d5cb] bg-[#eeece6] text-[#657474]', 'Not connected')}
                  {data.status === 'reauth_required' && pill('border-[#e7c987] bg-[#fbf0d7] text-[#8a5a12]', 'Reauthorization needed')}
                </div>
                <p data-testid="text-slack-team" className="mt-3 text-[13px] leading-6 text-[#6a7776]">
                  {data.status === 'connected' && <>Workspace <b className="text-[#263a40]">{data.teamName ?? 'Slack'}</b>{data.channelName ? <>, posting to <b className="text-[#263a40]">#{data.channelName}</b></> : ', no channel chosen yet'}.</>}
                  {data.status === 'disconnected' && 'Connect Slack to choose a channel. Only administrators can do this.'}
                  {data.status === 'reauth_required' && 'Slack authorization needs to be renewed. Messages are paused until an administrator reauthorizes.'}
                </p>
              </div>
              {canManage && data.status !== 'connected' && (
                <button type="button" data-testid="button-slack-connect" onClick={connect} disabled={oauth.isPending} className={btnPrimary}>
                  {oauth.isPending && <RefreshCw size={14} className="animate-spin" />}
                  {data.status === 'reauth_required' ? 'Reauthorize Slack' : 'Connect Slack'}
                </button>
              )}
              {canManage && data.status === 'connected' && !confirming && (
                <button type="button" data-testid="button-slack-disconnect" onClick={() => setConfirming(true)} className={`${btn} !text-[#9b463a]`}><Unplug size={14} /> Disconnect</button>
              )}
            </div>
            {!data.canManage && (
              <p data-testid="text-slack-readonly" className="mt-4 flex items-center gap-2 border-t border-[#e5e2d9] pt-3 text-[11px] text-[#74817d]"><Lock size={13} /> Read-only. Ask a workspace administrator to change Slack settings.</p>
            )}
            {confirming && (
              <div role="alertdialog" aria-label="Confirm disconnect" data-testid="panel-slack-disconnect-confirm" className="mt-4 rounded-[10px] border border-[#e1b8ae] bg-[#fcf2ed] p-4">
                <p className="text-[12px] font-semibold text-[#713c36]">Disconnect Slack?</p>
                <p className="mt-1 text-[11px] leading-5 text-[#8b5e56]">Alerts and digests stop immediately and the saved channel is removed. Past deliveries stay in the history. You can reconnect later.</p>
                <div className="mt-3 flex gap-2">
                  <button type="button" data-testid="button-slack-disconnect-confirm" onClick={doDisconnect} disabled={disconnect.isPending} className="rounded-[8px] bg-[#a74b3e] px-3 py-2 text-[11px] font-semibold text-[#fff6f0] disabled:opacity-60">{disconnect.isPending ? 'Disconnecting…' : 'Yes, disconnect'}</button>
                  <button type="button" data-testid="button-slack-disconnect-cancel" onClick={() => setConfirming(false)} disabled={disconnect.isPending} className={btn}>Keep connected</button>
                </div>
              </div>
            )}
          </section>

          {connected && (
            <section className={card} data-testid="section-slack-settings">
              <p className={eyebrow}>Routing</p>
              <label htmlFor="slack-channel" className="mt-3 block text-[12px] font-semibold text-[#5d706d]">Channel</label>
              {channels.isLoading && !channelRetryPending && !channelRequestTimedOut ? <div className="skeleton mt-2 h-10 rounded-lg" /> : channels.isError || channelRetryPending || channelRequestTimedOut ? (
                <div data-testid="status-slack-channel-load-error" role={channelRetryPending ? 'status' : 'alert'} className="mt-2 text-[12px] leading-5 text-[#9b463a]">
                  <p>{channelRetryPending ? 'Loading channels…' : channelRequestTimedOut ? 'Loading channels took too long. The request was stopped; retry to load the channel list.' : channelListErrorMessage(channels.error)}</p>
                  {data.channelId && (
                    <p data-testid="text-slack-saved-channel" className="mt-1 text-[#5d706d]">
                      Saved destination: <b className="text-[#263a40]">{data.channelName ? `#${data.channelName}` : data.channelId}</b>. Your saved routing is unchanged while channel browsing recovers.
                    </p>
                  )}
                  <button type="button" data-testid="button-slack-retry-channels" onClick={() => void retryChannelList()} disabled={channelRetryPending} aria-busy={channelRetryPending} className="mt-2 inline-flex min-h-10 items-center gap-2 rounded-lg bg-[#a74b3e] px-3.5 py-2 text-[12px] font-semibold leading-4 text-[#fff6f0] transition hover:bg-[#8f3d33] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#713c36] disabled:cursor-wait disabled:opacity-60">
                    <RefreshCw size={14} className={channelRetryPending ? 'animate-spin' : ''} /> {channelRetryPending ? 'Loading channels…' : 'Retry'}
                  </button>
                </div>
              ) : (
                <select id="slack-channel" data-testid="select-slack-channel" value={channelId} disabled={!canManage || busy} onChange={(e) => {
                  channelIdRef.current = e.target.value;
                  setChannelId(e.target.value);
                }}
                  className="mt-2 w-full rounded-[9px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[13px] text-[#3d5558] disabled:opacity-70">
                  <option value="">Select a channel</option>
                  {channelMissing && <option value={channelId}>{data.channelName ? `#${data.channelName}` : channelId}</option>}
                  {list.map((c) => <option key={c.id} value={c.id}>{c.isPrivate ? 'Private: ' : '#'}{c.name}</option>)}
                </select>
              )}
              {!data.channelId && connected && (
                <p data-testid="text-slack-channel-required" className="mt-2 text-[11px] leading-5 text-[#8a5a12]">
                  Choose a channel in this Slack workspace before sending. Your alert-routing toggles are unchanged.
                </p>
              )}
              <p className="mt-2 flex items-center gap-1.5 text-[11px] text-[#74817d]"><Hash size={12} /> Private channels only appear after you invite the Vendors Eye app to them in Slack.</p>
              {canManage && dirty && remoteChangedSettings.length > 0 && (
                <div data-testid="text-slack-routing-conflict" role="status" className="mt-3 rounded-lg border border-[#e7c987] bg-[#fbf0d7] px-3 py-2.5 text-[11px] leading-5 text-[#755117]">
                  <p className="font-semibold">Another administrator changed saved Slack settings: {remoteChangedSettings.map((key) => {
                    if (key === 'channelId') return 'Channel';
                    if (key === 'weeklyDigestEnabled') return 'Weekly digest';
                    return `${SEVERITIES.find((severity) => severity.key === key)?.label ?? key} alerts`;
                  }).join(', ')}.</p>
                  <p>Your edits are still here. Saving will apply them alongside the latest saved values.</p>
                </div>
              )}

              <div className="mt-5 divide-y divide-[#e5e2d9] border-t border-[#e5e2d9]">
                {SEVERITIES.map((s) => (
                  <div key={s.key} className="flex items-center justify-between gap-4 py-3">
                    <div>
                      <p className="text-[13px] font-semibold text-[#263a40]">{s.label}</p>
                      <p className="text-[11px] leading-5 text-[#74817d]">{s.hint}</p>
                    </div>
                    <Switch id={s.key} on={toggles[s.key]} disabled={!canManage || busy} onChange={(v) => setToggles((t) => {
                      const next = { ...t, [s.key]: v };
                      togglesRef.current = next;
                      return next;
                    })} />
                  </div>
                ))}
              </div>

              {canManage && (
                <>
                <div className="mt-4 flex flex-wrap items-center gap-2.5 border-t border-[#e5e2d9] pt-4">
                  <button type="button" data-testid="button-slack-save" onClick={save} disabled={!dirty || !channelId || channelMissing || busy} className={btnPrimary}>{update.isPending ? 'Saving…' : 'Save settings'}</button>
                  <button type="button" data-testid="button-slack-test" onClick={sendTest} disabled={dirty || !data.channelId || busy} className={btn}><Send size={14} /> {test.isPending ? 'Sending…' : 'Send test'}</button>
                  <button type="button" data-testid="button-slack-digest" onClick={sendDigest} disabled={dirty || !data.channelId || !data.weeklyDigestEnabled || busy} className={btn}>{digest.isPending ? 'Sending…' : 'Send digest now'}</button>
                  {dirty && <span data-testid="text-slack-unsaved" className="text-[11px] text-[#8a5a12]">Unsaved changes. Save before sending.</span>}
                </div>
                <p data-testid="text-slack-test-note" className="mt-2 text-[10px] leading-4 text-[#74817d]">Send test posts one confirmation to the saved channel. It does not send a change alert or turn on alerts or the weekly digest.</p>
                </>
              )}
            </section>
          )}

          <section className={card} data-testid="section-slack-deliveries">
            <div className="flex items-center justify-between">
              <p className={eyebrow}>Delivery history</p>
              <button type="button" data-testid="button-slack-refresh" onClick={refresh} className="text-[11px] font-semibold text-[#52716d] hover:underline">Refresh</button>
            </div>
            {deliveryRows.length === 0 ? (
              <p data-testid="empty-slack-deliveries" className="mt-3 text-[12px] leading-5 text-[#74817d]">Nothing sent yet. Send a test message once a channel is saved to confirm routing.</p>
            ) : (
              <ul className="mt-3 divide-y divide-[#e5e2d9]">
                {deliveryRows.map((d) => {
                  const m = deliveryMeta(d);
                  const Icon = m.Icon;
                  return (
                    <li key={d.id} data-testid={`row-slack-delivery-${d.id}`} className="py-3">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="text-[13px] font-semibold text-[#263a40]">{m.type}</span>
                        <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-[.08em] ${m.cls}`}><Icon size={11} />{m.label}</span>
                        <span className="ml-auto font-mono text-[10px] text-[#8a9690]">{fmt(d.createdAt)} / {d.attemptCount} {d.attemptCount === 1 ? 'attempt' : 'attempts'}</span>
                      </div>
                      <p data-testid={`text-slack-delivery-channel-${d.id}`} className="mt-1.5 flex items-center gap-1.5 text-[11px] text-[#74817d]">
                        <Hash size={12} className="shrink-0" /> Destination: <span className="break-all text-[#526461]">
                          {d.channelName ? <><span className="font-semibold">#{d.channelName}</span> <span aria-hidden="true">·</span> </> : null}
                          <span className="font-mono">{d.channelId}</span>
                        </span>
                      </p>
                      {(m.note || d.failureReason) && (
                        <p className="mt-1.5 flex items-start gap-1.5 text-[11px] leading-5 text-[#74817d]"><AlertCircle size={12} className="mt-1 shrink-0" />{m.note}{d.failureReason ? ` Reason: ${d.failureReason}` : ''}</p>
                      )}
                      {pendingRetry?.id === d.id && (
                        <div role="alertdialog" aria-label="Confirm retry to historical Slack channel" data-testid="panel-slack-old-channel-confirm" className="mt-3 rounded-[10px] border border-[#e7c987] bg-[#fbf3df] p-4">
                          <p className="text-[12px] font-semibold text-[#594b31]">This retry uses the original Slack destination.</p>
                          <p className="mt-1 text-[11px] leading-5 text-[#6f6044]">
                            Historical destination: <b>{d.channelName ? `#${d.channelName}` : 'Unnamed channel'}</b>{' '}
                            <span className="font-mono">{d.channelId}</span>.
                            Current routing: {data?.channelId
                              ? <><b>{data.channelName ? `#${data.channelName}` : 'Unnamed channel'}</b>{' '}<span className="font-mono">{data.channelId}</span></>
                              : 'no channel selected'}.
                          </p>
                          <p className="mt-1 text-[11px] leading-5 text-[#6f6044]">Slack will receive this test in the historical destination above, not the current routing channel.</p>
                          <div className="mt-3 flex flex-wrap gap-2">
                            <button type="button" data-testid="button-slack-retry-historical-confirm" onClick={() => {
                              const deliveryId = pendingRetry.id;
                              setPendingRetry(null);
                              executeRetryTest(deliveryId);
                            }} disabled={retryTestDelivery.isPending} className="rounded-[8px] bg-[#a8792e] px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-60">Send test to historical destination</button>
                            <button type="button" data-testid="button-slack-retry-historical-cancel" onClick={() => setPendingRetry(null)} disabled={retryTestDelivery.isPending} className={btn}>Cancel</button>
                          </div>
                        </div>
                      )}
                      {data.canManage && d.type === 'test' && d.status === 'failed' && (
                        <button
                          type="button"
                          data-testid={`button-slack-retry-test-${d.id}`}
                          onClick={() => retryTest(d.id)}
                          disabled={retryTestDelivery.isPending}
                          aria-busy={retryTestDelivery.isPending}
                          className={`${btn} mt-2`}
                        >
                          <RefreshCw size={13} className={retryTestDelivery.isPending ? 'animate-spin' : ''} />
                          {retryTestDelivery.isPending ? 'Retrying test…' : 'Retry test'}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {data.canManage && historyHasMore && (
              <button
                type="button"
                data-testid="button-slack-load-older"
                onClick={() => {
                  if (historyPage.isError && requestedHistoryCursor) {
                    void historyPage.refetch();
                  } else if (nextHistoryCursor) {
                    setRequestedHistoryCursor(nextHistoryCursor);
                  }
                }}
                disabled={!nextHistoryCursor || historyPage.isFetching}
                aria-busy={historyPage.isFetching}
                className={`${btn} mt-3`}
              >
                {historyPage.isFetching ? 'Loading older deliveries…' : historyPage.isError ? 'Retry loading older deliveries' : 'Load older deliveries'}
              </button>
            )}
            {data.canManage && historyPage.isError && (
              <p role="alert" data-testid="error-slack-delivery-history" className="mt-2 text-[11px] text-[#9b463a]">
                Older delivery history could not be loaded. Try again.
              </p>
            )}
            {!data.canManage && data.deliveriesNextCursor && (
              <p data-testid="text-slack-older-admin-only" className="mt-3 text-[11px] text-[#74817d]">
                Older delivery records are available to workspace administrators.
              </p>
            )}
            {deliveryRows.length > 0 && !historyHasMore && (
              <p data-testid="end-slack-deliveries" className="mt-3 text-[11px] text-[#74817d]">You’re viewing all recorded deliveries.</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
