import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useGetAdminNotifications, useSendAdminWeeklyDigest, useRetryAdminNotifications, useUpdateAdminNotification, useRetryAdminNotification, useGetAdminNotificationBackfillAudit, useBackfillAdminNotifications, getGetAdminNotificationsQueryKey, getGetAdminOverviewQueryKey, getListAdminAuditQueryKey, getGetAdminNotificationBackfillAuditQueryKey, useGetAdminAcceptedAlertHistoryRepairs, useRetryAdminAcceptedAlertHistoryRepair, getGetAdminAcceptedAlertHistoryRepairsQueryKey } from '@workspace/api-client-react';
import { Send, RotateCcw, ShieldAlert, Wrench } from 'lucide-react';
import { Link } from 'wouter';
import { ConfirmModal, AdminTable } from './AdminUi';
import { useAdminDateFormatter } from './adminDate';
import { refreshWorkspaceAfterConflict } from '@/components/workspace/WorkspaceFlow';

type RepairMode = 'repair' | 'quarantine';
type NotificationState = 'all' | 'accepted' | 'failed' | 'needs_repair' | 'quarantined';
type BackfillFailure = {
  message: string;
  lastConfirmedCursor: number | null;
};
type BackfillRecovery = {
  cursor: number | null;
  failure: BackfillFailure | null;
};
type BackfillRecoveryStorage = {
  recovery: BackfillRecovery;
  available: boolean;
};

const backfillRecoveryStorageKey = 'vendor-watch-admin-notification-backfill';
const emptyBackfillRecovery: BackfillRecovery = { cursor: null, failure: null };

function readBackfillRecovery(storageKey = backfillRecoveryStorageKey): BackfillRecoveryStorage {
  if (typeof window === 'undefined') {
    return { recovery: emptyBackfillRecovery, available: false };
  }

  let stored: string | null;
  try {
    stored = window.localStorage.getItem(storageKey);
  } catch {
    return { recovery: emptyBackfillRecovery, available: false };
  }

  if (!stored) {
    return { recovery: emptyBackfillRecovery, available: true };
  }

  try {
    const parsed = JSON.parse(stored) as {
      cursor?: unknown;
      failure?: unknown;
    };
    if (!parsed || typeof parsed !== 'object') {
      return { recovery: emptyBackfillRecovery, available: true };
    }
    const cursor = parsed.cursor === null || typeof parsed.cursor === 'undefined'
      ? null
      : typeof parsed.cursor === 'number' && Number.isInteger(parsed.cursor) && parsed.cursor >= 0
        ? parsed.cursor
        : null;
    const failure = parsed.failure && typeof parsed.failure === 'object'
      ? parsed.failure as { message?: unknown; lastConfirmedCursor?: unknown }
      : null;
    const lastConfirmedCursor = failure?.lastConfirmedCursor === null ||
      typeof failure?.lastConfirmedCursor === 'undefined'
      ? null
      : typeof failure?.lastConfirmedCursor === 'number' &&
          Number.isInteger(failure.lastConfirmedCursor) &&
          failure.lastConfirmedCursor >= 0
        ? failure.lastConfirmedCursor
        : null;

    return {
      recovery: {
        cursor,
        failure: typeof failure?.message === 'string'
          ? { message: failure.message, lastConfirmedCursor }
          : null,
      },
      available: true,
    };
  } catch {
    return { recovery: emptyBackfillRecovery, available: true };
  }
}

function writeBackfillRecovery(recovery: BackfillRecovery, storageKey = backfillRecoveryStorageKey) {
  if (typeof window === 'undefined') return false;

  try {
    if (recovery.cursor === null && recovery.failure === null) {
      window.localStorage.removeItem(storageKey);
      return true;
    }

    window.localStorage.setItem(storageKey, JSON.stringify(recovery));
    return true;
  } catch {
    return false;
  }
}

function isActiveWorkspaceConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const response = error as { status?: unknown; data?: unknown };
  if (response.status !== 409 || !response.data || typeof response.data !== 'object') {
    return false;
  }
  const message = (response.data as { error?: unknown }).error;
  return typeof message === 'string' && message.includes('active workspace changed');
}

const notificationStateLabels: Record<NotificationState, string> = {
  all: 'All delivery states',
  accepted: 'Delivered',
  failed: 'Failed',
  needs_repair: 'Needs repair',
  quarantined: 'Quarantined',
};

export function NotificationsTab() {
  const formatAdminDate = useAdminDateFormatter();
  const [notificationState, setNotificationState] = useState<NotificationState>('all');
  const { data: center, isLoading } = useGetAdminNotifications({ state: notificationState });
  const {
    data: acceptedHistoryRepairs,
    isLoading: acceptedHistoryRepairsLoading,
    isError: acceptedHistoryRepairsError,
  } = useGetAdminAcceptedAlertHistoryRepairs();
  const retryAcceptedHistoryRepair = useRetryAdminAcceptedAlertHistoryRepair();
  const queryClient = useQueryClient();
  const sendDigest = useSendAdminWeeklyDigest();
  const retryNotifications = useRetryAdminNotifications();
  const updateNotification = useUpdateAdminNotification();
  const retryNotification = useRetryAdminNotification();
  const {
    data: backfillAudit,
    isError: backfillAuditError,
    isFetching: backfillAuditFetching,
    refetch: refetchBackfillAudit,
  } = useGetAdminNotificationBackfillAudit();
  const backfillNotifications = useBackfillAdminNotifications();
  const backfillWorkspaceId = backfillAudit?.workspaceId ?? null;
  const workspaceRecoveryStorageKey = backfillAudit?.workspaceId
    ? `${backfillRecoveryStorageKey}:${backfillAudit.workspaceId}`
    : null;
  const activeWorkspaceIdRef = useRef(backfillWorkspaceId);
  activeWorkspaceIdRef.current = backfillWorkspaceId;

  const [action, setAction] = useState<'digest' | 'retry' | 'backfill' | null>(null);
  const [confirmationWorkspaceId, setConfirmationWorkspaceId] = useState<string | null>(null);
  const [retrySummary, setRetrySummary] = useState<{ retried: number; skipped: number } | null>(null);
  const [backfillSummary, setBackfillSummary] = useState<{
    quarantined: number;
    alreadyQuarantined: number;
    remaining: number;
    hasMore: boolean;
    nextCursor: number | null;
    deliveriesChanged: boolean;
  } | null>(null);
  const [initialRecoveryStorage] = useState<BackfillRecoveryStorage>(() =>
    workspaceRecoveryStorageKey
      ? readBackfillRecovery(workspaceRecoveryStorageKey)
      : { recovery: emptyBackfillRecovery, available: true },
  );
  const [backfillRecovery, setBackfillRecovery] = useState<BackfillRecovery>(initialRecoveryStorage.recovery);
  const [loadedRecoveryStorageKey, setLoadedRecoveryStorageKey] = useState<string | null>(workspaceRecoveryStorageKey);
  const [recoveryStorageAvailable, setRecoveryStorageAvailable] = useState(initialRecoveryStorage.available);
  const recoveryBelongsToActiveWorkspace = loadedRecoveryStorageKey === workspaceRecoveryStorageKey;
  const activeBackfillRecovery = recoveryBelongsToActiveWorkspace ? backfillRecovery : emptyBackfillRecovery;
  const activeRecoveryStorageAvailable = recoveryBelongsToActiveWorkspace ? recoveryStorageAvailable : true;
  const backfillCursor = activeBackfillRecovery.cursor;
  const backfillFailure = activeBackfillRecovery.failure;
  const [repairDeliveryId, setRepairDeliveryId] = useState<number | null>(null);
  const [repairMode, setRepairMode] = useState<RepairMode>('repair');
  const [repairChangeId, setRepairChangeId] = useState('');
  const [repairWorkspaceId, setRepairWorkspaceId] = useState('');
  const [repairReason, setRepairReason] = useState('');
  const [workspaceConflictNotice, setWorkspaceConflictNotice] = useState('');
  const [acceptedRepairNotice, setAcceptedRepairNotice] = useState('');
  const hasNotificationFilter = notificationState !== 'all';

  useEffect(() => {
    const recoveryStorage = workspaceRecoveryStorageKey
      ? readBackfillRecovery(workspaceRecoveryStorageKey)
      : { recovery: emptyBackfillRecovery, available: true };
    setLoadedRecoveryStorageKey(workspaceRecoveryStorageKey);
    setBackfillRecovery(recoveryStorage.recovery);
    setRecoveryStorageAvailable(recoveryStorage.available);
  }, [workspaceRecoveryStorageKey]);

  useEffect(() => {
    if (
      action &&
      confirmationWorkspaceId !== backfillWorkspaceId
    ) {
      setAction(null);
      setConfirmationWorkspaceId(null);
    }
  }, [action, confirmationWorkspaceId, backfillWorkspaceId]);

  if (isLoading) return <div className="text-[12px] text-[#6a7776]">Loading this workspace’s notification delivery…</div>;

  const invalidateViews = () => {
    queryClient.invalidateQueries({ queryKey: getGetAdminNotificationsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetAdminOverviewQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListAdminAuditQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetAdminNotificationBackfillAuditQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetAdminAcceptedAlertHistoryRepairsQueryKey() });
  };

  const persistBackfillRecovery = (
    recovery: BackfillRecovery,
    storageKey: string | null,
    workspaceId: string | null,
  ) => {
    const persisted = storageKey ? writeBackfillRecovery(recovery, storageKey) : true;
    if (activeWorkspaceIdRef.current === workspaceId) {
      setRecoveryStorageAvailable(persisted);
    }
  };

  const handleConfirm = () => {
    if (
      !action ||
      !confirmationWorkspaceId ||
      confirmationWorkspaceId !== backfillWorkspaceId
    ) {
      setAction(null);
      setConfirmationWorkspaceId(null);
      return;
    }

    if (action === 'digest') {
      sendDigest.mutate({ data: { confirmed: true } }, {
        onSuccess: () => {
          setAction(null);
          setConfirmationWorkspaceId(null);
          invalidateViews();
        }
      });
    } else if (action === 'retry') {
      retryNotifications.mutate({ data: { confirmed: true } }, {
        onSuccess: (result) => {
          setRetrySummary(result);
          setAction(null);
          setConfirmationWorkspaceId(null);
          invalidateViews();
        }
      });
    } else if (action === 'backfill') {
      if (
        !backfillAudit ||
        confirmationWorkspaceId !== backfillAudit.workspaceId ||
        confirmationWorkspaceId !== backfillWorkspaceId ||
        backfillAuditError ||
        !backfillAudit.findings.some((finding) => finding.action === 'quarantine')
      ) {
        setAction(null);
        setConfirmationWorkspaceId(null);
        return;
      }
      if (backfillAuditFetching) return;
      const cursorForRequest = backfillCursor;
      const workspaceIdForRequest = confirmationWorkspaceId;
      const storageKeyForRequest = workspaceRecoveryStorageKey;
      backfillNotifications.mutate({
        data: {
          confirmed: true,
          workspaceId: workspaceIdForRequest,
          ...(cursorForRequest === null ? {} : { cursor: cursorForRequest }),
        },
      }, {
        onSuccess: (result) => {
          setBackfillSummary({
            quarantined: result.quarantined,
            alreadyQuarantined: result.alreadyQuarantined,
            remaining: result.remaining,
            hasMore: result.hasMore,
            nextCursor: result.nextCursor,
            deliveriesChanged: result.deliveriesChanged,
          });
          const recovery = {
            cursor: result.hasMore ? result.nextCursor : null,
            failure: null,
          };
          if (activeWorkspaceIdRef.current === workspaceIdForRequest) {
            setBackfillRecovery(recovery);
            setLoadedRecoveryStorageKey(storageKeyForRequest);
          }
          persistBackfillRecovery(recovery, storageKeyForRequest, workspaceIdForRequest);
          setAction(null);
          setConfirmationWorkspaceId(null);
          invalidateViews();
        },
        onError: (error) => {
          if (isActiveWorkspaceConflict(error)) {
            setAction(null);
            setConfirmationWorkspaceId(null);
            setBackfillSummary(null);
            setWorkspaceConflictNotice('The active workspace changed. Your old confirmation was closed; refreshing the current workspace preview…');
            backfillNotifications.reset();
            void (async () => {
              try {
                const workspaceChanged = await refreshWorkspaceAfterConflict(
                  queryClient,
                  workspaceIdForRequest,
                );
                if (!workspaceChanged) await refetchBackfillAudit();
                setWorkspaceConflictNotice('The active workspace changed. Review the refreshed preview and confirm again.');
              } catch {
                setWorkspaceConflictNotice('The active workspace changed, but the current preview could not be refreshed. Retry the preview before confirming.');
                await refetchBackfillAudit();
              }
            })();
            return;
          }

          const responseData = error && typeof error === 'object' && 'data' in error
            ? (error as { data?: unknown }).data
            : null;
          const responseCursor = responseData && typeof responseData === 'object' &&
            'lastConfirmedCursor' in responseData &&
            (typeof responseData.lastConfirmedCursor === 'number' || responseData.lastConfirmedCursor === null)
            ? responseData.lastConfirmedCursor
            : cursorForRequest;
          const failure = {
            message: error instanceof Error ? error.message : 'Failed to backfill legacy notifications.',
            lastConfirmedCursor: responseCursor,
          };
          const recovery = { cursor: responseCursor, failure };
          if (activeWorkspaceIdRef.current === workspaceIdForRequest) {
            setBackfillRecovery(recovery);
            setLoadedRecoveryStorageKey(storageKeyForRequest);
          }
          persistBackfillRecovery(recovery, storageKeyForRequest, workspaceIdForRequest);
          setAction(null);
          setConfirmationWorkspaceId(null);
        },
      });
    }
  };

  const openRepair = (delivery: NonNullable<typeof center>['deliveries'][number], mode: RepairMode) => {
    setRepairDeliveryId(delivery.id);
    setRepairMode(mode);
    setRepairChangeId(delivery.changeId?.toString() ?? '');
    setRepairWorkspaceId('');
    setRepairReason('');
    updateNotification.reset();
  };

  const handleRepair = () => {
    if (repairDeliveryId == null) return;
    updateNotification.mutate({
      deliveryId: repairDeliveryId,
      data: {
        confirmed: true,
        action: repairMode,
        changeId: repairMode === 'repair' && repairChangeId.trim() ? Number(repairChangeId) : null,
        workspaceId: repairMode === 'repair' && repairWorkspaceId.trim() ? repairWorkspaceId.trim() : null,
        reason: repairReason.trim() || null,
      },
    }, {
      onSuccess: () => {
        setRepairDeliveryId(null);
        invalidateViews();
      },
    });
  };

  const handleSingleRetry = (deliveryId: number) => {
    retryNotification.mutate({ deliveryId, data: { confirmed: true } }, {
      onSuccess: (result) => {
        setRetrySummary(result);
        invalidateViews();
      },
    });
  };

  const handleAcceptedHistoryRepair = (recoveryId: number) => {
    setAcceptedRepairNotice('');
    retryAcceptedHistoryRepair.mutate({
      recoveryId,
      data: { confirmed: true },
    }, {
      onSuccess: () => {
        setAcceptedRepairNotice('History was restored. The accepted alert was not sent again.');
        invalidateViews();
      },
    });
  };

  const errorMessage = 
    action === 'digest' && sendDigest.error ? (sendDigest.error as Error).message || 'Failed to send digest.' 
    : action === 'retry' && retryNotifications.error ? (retryNotifications.error as Error).message || 'Failed to retry notifications.'
    : action === 'backfill' && backfillNotifications.error ? (backfillNotifications.error as Error).message || 'Failed to backfill legacy notifications.'
    : null;
  const repairError = updateNotification.error
    ? (updateNotification.error as Error).message || 'Failed to update the delivery.'
    : null;
  const singleRetryError = retryNotification.error
    ? (retryNotification.error as Error).message || 'Failed to retry the delivery.'
    : null;
  const acceptedHistoryRepairError = retryAcceptedHistoryRepair.error
    ? (retryAcceptedHistoryRepair.error as Error).message || 'Failed to restore accepted alert history.'
    : null;
  const pendingBackfillCount = backfillAudit?.findings.filter(
    (finding) => finding.action === 'quarantine',
  ).length ?? 0;
  const backfillAuditLoading = !backfillAudit && !backfillAuditError;
  const canQueueBackfill = Boolean(
    backfillAudit &&
    !backfillAuditError &&
    !backfillAuditFetching &&
    pendingBackfillCount > 0,
  );
  const backfillCursorLabel = backfillFailure?.lastConfirmedCursor === null
    ? 'the beginning'
    : backfillFailure?.lastConfirmedCursor;

  return (
    <div className="flex flex-col gap-6" data-testid="page-workspace-notification-operations">
      <p className="text-[12px] leading-5 text-[#6a7776]">Delivery history and recovery actions below are limited to the active workspace. Sender credentials and platform-wide delivery configuration are managed by Vendors Eye operators.</p>
      <div className="flex items-center justify-between rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
        <div>
          <h3 className="font-display text-[16px] font-semibold text-[#1e3037]">Weekly Digest</h3>
          <p className="mt-1 text-[12px] text-[#6a7776]">Manually trigger the weekly email digest delivery.</p>
        </div>
        <button onClick={() => { setConfirmationWorkspaceId(backfillWorkspaceId); setAction('digest'); }} className="inline-flex items-center gap-2 rounded-[8px] border border-[#b8d0c4] bg-[#e8f1eb] px-3.5 py-2 text-[12px] font-semibold text-[#28685f] transition hover:border-[#397c70]">
          <Send size={14} /> Send Digest Now
        </button>
      </div>

      <div className="flex items-center justify-between rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
        <div>
          <h3 className="font-display text-[16px] font-semibold text-[#1e3037]">Legacy Safety Queue</h3>
          <p className="mt-1 text-[12px] text-[#6a7776]">
            {backfillAuditError
              ? 'The latest audit preview could not be loaded. Backfill is unavailable until a valid preview loads.'
              : backfillAuditLoading
              ? 'The legacy notification audit preview is loading.'
              : pendingBackfillCount
              ? `${pendingBackfillCount} failed delivery relationship${pendingBackfillCount === 1 ? '' : 's'} need review.`
              : 'The latest audit found no unsafe legacy delivery relationships.'}
          </p>
          {backfillAuditLoading && (
            <p
              className="mt-3 text-[11px] text-[#6a7776]"
              role="status"
              data-testid="backfill-audit-loading"
            >
              Loading the legacy notification audit preview. Queueing is unavailable until it finishes.
            </p>
          )}
          {backfillAuditError && (
            <div
              className="mt-3 flex flex-col gap-3 rounded-[8px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[11px] text-[#a74b3e] sm:flex-row sm:items-center sm:justify-between"
              role="alert"
              data-testid="backfill-audit-error"
            >
              <p>The legacy notification audit preview is unavailable. Retry loading it before queueing unsafe records.</p>
              <button
                type="button"
                onClick={() => void refetchBackfillAudit()}
                disabled={backfillAuditFetching}
                className="inline-flex shrink-0 items-center justify-center gap-2 self-start rounded-[7px] border border-[#c98778] bg-[#fff8f4] px-3 py-2 text-[11px] font-semibold text-[#8e3f35] transition hover:bg-[#f8e5df] disabled:cursor-not-allowed disabled:opacity-60 sm:self-auto"
                data-testid="button-retry-backfill-audit"
              >
                <RotateCcw size={13} className={backfillAuditFetching ? 'animate-spin' : undefined} />
                {backfillAuditFetching ? 'Loading preview…' : 'Retry preview'}
              </button>
            </div>
          )}
          {workspaceConflictNotice && (
            <p
              className="mt-3 rounded-[8px] border border-[#c9dcd1] bg-[#edf4ed] p-3 text-[11px] text-[#315b53]"
              role="status"
              data-testid="backfill-workspace-conflict"
            >
              {workspaceConflictNotice}
            </p>
          )}
          {backfillSummary && (
            <p className="mt-2 text-[11px] text-[#6a7776]">
              Last backfill: <strong className={backfillSummary.deliveriesChanged ? 'text-[#8a5a12]' : 'text-[#28685f]'}>
                {backfillSummary.deliveriesChanged
                  ? `${backfillSummary.quarantined} delivery record${backfillSummary.quarantined === 1 ? '' : 's'} changed`
                  : 'No delivery records changed'}
              </strong>
              {backfillSummary.alreadyQuarantined > 0 && <> · {backfillSummary.alreadyQuarantined} already queued</>}
              {backfillSummary.hasMore && <> · {backfillSummary.remaining} remaining; continue from cursor {backfillSummary.nextCursor}</>}
            </p>
          )}
          {backfillFailure && (
            <div className="mt-3 rounded-[8px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[11px] text-[#a74b3e]" data-testid="backfill-failure-state">
              <p className="font-semibold">Backfill failed. No delivery records changed.</p>
              <p className="mt-1">
                The last confirmed cursor is <strong>{backfillCursorLabel}</strong>. Retry will start after that cursor, so no deliveries will be skipped.
              </p>
              <p className="mt-1 text-[#8b5a50]">{backfillFailure.message}</p>
            </div>
          )}
          {workspaceRecoveryStorageKey && !activeRecoveryStorageAvailable && (
            <div className="mt-3 rounded-[8px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[11px] text-[#a74b3e]" data-testid="backfill-persistence-warning">
              <p className="font-semibold">Browser storage is unavailable. Recovery progress cannot be saved.</p>
              <p className="mt-1">
                Current request cursor: <strong>{backfillCursor === null ? 'the beginning' : backfillCursor}</strong>.
                {backfillFailure
                  ? ' The latest backfill request failed; retry from this cursor while this page remains open.'
                  : backfillSummary?.hasMore
                    ? ' The last batch completed; continue from this cursor while this page remains open.'
                    : ' Keep this page open if you need to continue or retry.'}
              </p>
            </div>
          )}
        </div>
        <button
          onClick={() => {
            setWorkspaceConflictNotice('');
            setConfirmationWorkspaceId(backfillWorkspaceId);
            setAction('backfill');
          }}
          disabled={!canQueueBackfill}
          data-testid={backfillFailure ? 'button-retry-backfill' : 'button-queue-backfill'}
          className="inline-flex items-center gap-2 rounded-[8px] bg-[#f4dfb7] px-3.5 py-2 text-[12px] font-semibold text-[#8a5a12] transition hover:bg-[#e8c16d] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {backfillFailure ? <RotateCcw size={14} /> : <ShieldAlert size={14} />}
          {backfillFailure
            ? activeRecoveryStorageAvailable ? 'Retry From Saved Cursor' : 'Retry From Current Cursor'
            : 'Queue Unsafe Records'}
        </button>
      </div>

      <div className="flex items-center justify-between rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
        <div>
          <h3 className="font-display text-[16px] font-semibold text-[#1e3037]">Failed Deliveries</h3>
          <p className="mt-1 text-[12px] text-[#6a7776]">Retry sending notifications that recently failed.</p>
          {retrySummary && (
            <p className="mt-2 text-[11px] text-[#6a7776]">
              Last retry: <strong className="text-[#28685f]">{retrySummary.retried} retried</strong>
              {retrySummary.skipped > 0 && (
                <> · <strong className="text-[#8a5a12]">{retrySummary.skipped} not completed</strong></>
              )}
            </p>
          )}
        </div>
        <button onClick={() => { setConfirmationWorkspaceId(backfillWorkspaceId); setAction('retry'); }} className="inline-flex items-center gap-2 rounded-[8px] bg-[#f4dfb7] px-3.5 py-2 text-[12px] font-semibold text-[#8a5a12] transition hover:bg-[#e8c16d]">
          <RotateCcw size={14} /> Retry Failed
        </button>
      </div>

      <section
        className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5"
        aria-labelledby="coverage-notice-deliveries-title"
        data-testid="coverage-notice-deliveries"
      >
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
          <div>
            <h3
              id="coverage-notice-deliveries-title"
              className="font-display text-[16px] font-semibold text-[#1e3037]"
            >
              Scan Coverage Notices
            </h3>
            <p className="mt-1 text-[12px] text-[#6a7776]">
              Review notices sent when a billing change reduces provider scan coverage. Failed notices are included in Retry Failed.
            </p>
          </div>
        </div>
        {!center?.coverageNotices?.length ? (
          <p className="mt-3 text-[11px] text-[#6a7776]">No scan coverage notices have been recorded for this workspace.</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <AdminTable headers={['Recipient', 'Subject', 'Status', 'Attempts', 'Last result']}>
              {center.coverageNotices?.map((notice) => (
                <tr key={notice.id} data-testid={`coverage-notice-${notice.id}`}>
                  <td className="px-4 py-3">{notice.recipientEmail}</td>
                  <td className="max-w-[260px] truncate px-4 py-3" title={notice.subject}>{notice.subject}</td>
                  <td className="px-4 py-3">
                    <span className={`rounded-full px-2 py-1 font-mono text-[9px] uppercase ${
                      notice.status === 'accepted'
                        ? 'bg-[#e1efe8] text-[#347b70]'
                        : notice.status === 'failed'
                          ? 'bg-[#f7dfd8] text-[#a5483c]'
                          : 'bg-[#f2ead8] text-[#8a5a12]'
                    }`}>{notice.status}</span>
                  </td>
                  <td className="px-4 py-3 text-center">{notice.attemptCount}</td>
                  <td className="max-w-[280px] px-4 py-3 text-[#6a7776]">
                    {notice.failureReason
                      ? <span className="text-[#a5483c]">{notice.failureReason}</span>
                      : notice.acceptedAt
                        ? formatAdminDate(notice.acceptedAt)
                        : `Next attempt ${formatAdminDate(notice.nextAttemptAt)}`}
                  </td>
                </tr>
              ))}
            </AdminTable>
          </div>
        )}
      </section>

      <section
        className="rounded-[11px] border border-[#e2c58e] bg-[#fff8e9] p-5"
        aria-labelledby="accepted-history-repairs-title"
        data-testid="accepted-alert-history-repairs"
      >
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
          <div>
            <h3
              id="accepted-history-repairs-title"
              className="font-display text-[16px] font-semibold text-[#684c1e]"
            >
              Accepted Alerts Needing History Repair
            </h3>
            <p className="mt-1 text-[12px] text-[#786849]">
              These alerts were accepted by the email provider, but their accepted delivery history is missing. This can include a completed recovery whose history was later lost. Repair restores it from the saved record and never sends another alert.
            </p>
          </div>
          {acceptedHistoryRepairsLoading && (
            <span className="text-[11px] text-[#786849]" role="status">Loading repair queue…</span>
          )}
        </div>
        {acceptedHistoryRepairsError ? (
          <p className="mt-3 rounded-[8px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[11px] text-[#a74b3e]" role="alert">
            The accepted-alert repair queue could not be loaded. Refresh the page to try again.
          </p>
        ) : !acceptedHistoryRepairsLoading && !acceptedHistoryRepairs?.length ? (
          <p className="mt-3 text-[11px] text-[#786849]">No accepted alerts are missing delivery history.</p>
        ) : acceptedHistoryRepairs?.length ? (
          <div className="mt-4 overflow-x-auto">
            <AdminTable headers={['Recipient', 'Subject', 'Change ID', 'Accepted At', 'Repair Failures', 'Action']}>
              {acceptedHistoryRepairs.map((repair) => (
                <tr key={repair.id}>
                  <td className="px-4 py-3">{repair.recipientEmail}</td>
                  <td className="max-w-[260px] truncate px-4 py-3" title={repair.subject}>{repair.subject}</td>
                  <td className="px-4 py-3 font-mono text-[10px]">{repair.changeId}</td>
                  <td className="px-4 py-3 text-[#6a7776]">{formatAdminDate(repair.acceptedAt)}</td>
                  <td className="px-4 py-3 text-center">{repair.historyRepairAttemptCount}</td>
                  <td className="px-4 py-3">
                    <button
                      type="button"
                      onClick={() => handleAcceptedHistoryRepair(repair.id)}
                      disabled={retryAcceptedHistoryRepair.isPending}
                      className="inline-flex items-center gap-1 rounded-md border border-[#b8d0c4] bg-[#e8f1eb] px-2 py-1 text-[10px] font-semibold text-[#28685f] hover:border-[#397c70] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Wrench size={11} />
                      {retryAcceptedHistoryRepair.isPending ? 'Repairing…' : 'Retry history repair'}
                    </button>
                  </td>
                </tr>
              ))}
            </AdminTable>
          </div>
        ) : null}
        {acceptedRepairNotice && (
          <p className="mt-3 rounded-[8px] border border-[#b8d0c4] bg-[#e8f1eb] p-3 text-[11px] text-[#28685f]" role="status">
            {acceptedRepairNotice}
          </p>
        )}
        {acceptedHistoryRepairError && (
          <p className="mt-2 text-[11px] text-[#a74b3e]" role="alert">{acceptedHistoryRepairError}</p>
        )}
      </section>

      <div className="mt-4">
        <div className="mb-3 flex flex-col justify-between gap-2 sm:flex-row sm:items-end">
          <div>
            <h3 className="font-display text-[16px] font-semibold text-[#1e3037]">Delivery History</h3>
            <p className="mt-1 text-[12px] text-[#6a7776]">
              {center?.deliveries.length ?? 0} deliver{center?.deliveries.length === 1 ? 'y' : 'ies'}
              {hasNotificationFilter ? ' match this filter' : ', newest first'}.
            </p>
          </div>
          {hasNotificationFilter && (
            <button
              type="button"
              onClick={() => setNotificationState('all')}
              className="text-left text-[11px] font-semibold text-[#397c70] hover:text-[#28685f]"
            >
              Clear filter
            </button>
          )}
        </div>
        <div className="mb-4 max-w-[260px] rounded-[10px] border border-[#dfdcd2] bg-[#eeece6] p-3">
          <label className="text-[10px] font-semibold uppercase tracking-[.1em] text-[#657474]">
            Delivery state
            <select
              value={notificationState}
              onChange={(event) => setNotificationState(event.target.value as NotificationState)}
              data-testid="filter-notification-state"
              className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2 text-[11px] text-[#3d5558]"
            >
              {Object.entries(notificationStateLabels).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </label>
        </div>
        {!center?.deliveries.length ? (
          <div className="rounded-[14px] border border-dashed border-[#cfd5ce] bg-[#fbfaf6] p-10 text-center" data-testid="notifications-empty-state">
            <ShieldAlert className="mx-auto text-[#7d918c]" size={24} />
            <h2 className="mt-4 font-display text-[18px] font-semibold text-[#1e3037]">
              {hasNotificationFilter ? 'No deliveries match this filter' : 'No deliveries yet'}
            </h2>
            <p className="mt-2 text-[12px] text-[#6a7776]">
              {hasNotificationFilter
                ? 'Try a different delivery state or clear the filter.'
                : 'Notification deliveries will appear here after the first digest or alert is sent.'}
            </p>
          </div>
        ) : (
          <AdminTable headers={['Recipient', 'Type', 'Subject', 'Status', 'Sent At', 'Attempts', 'Action']}>
          {center.deliveries.map(d => (
            <tr key={d.id}>
              <td className="px-4 py-3">
                {d.quarantineReason ? <span className="text-[#8b8174]">Recipient hidden</span> : d.recipientEmail}
              </td>
              <td className="px-4 py-3 font-mono text-[10px]">{d.type}</td>
              <td className="px-4 py-3 truncate max-w-[200px]" title={d.subject}>{d.subject}</td>
              <td className="px-4 py-3">
                <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[9px] uppercase tracking-[.1em] ${d.quarantineReason ? 'bg-[#f4dfb7] text-[#8a5a12]' : d.status === 'accepted' ? 'bg-[#d9ede4] text-[#1e4d4a]' : 'bg-[#f8e5df] text-[#9b463a]'}`}>
                  {d.quarantineReason && <ShieldAlert size={11} />}
                  {d.status === 'quarantined' ? 'quarantined' : d.quarantineReason ? 'needs repair' : d.status}
                </span>
                {d.failureReason && <p className="mt-1 text-[9px] text-[#a74b3e]">{d.failureReason}</p>}
                {d.quarantineReason && <p className="mt-1 text-[9px] text-[#8a5a12]">{d.quarantineReason.replaceAll('_', ' ')}</p>}
              </td>
              <td className="px-4 py-3 text-[#6a7776]">{formatAdminDate(d.sentAt)}</td>
              <td className="px-4 py-3 text-center">{d.attemptCount}</td>
              <td className="px-4 py-3">
                <div className="flex items-center gap-2 whitespace-nowrap">
                  {d.quarantineReason ? (
                    <>
                      <button onClick={() => openRepair(d, 'repair')} className="inline-flex items-center gap-1 rounded-md border border-[#b8d0c4] bg-[#e8f1eb] px-2 py-1 text-[10px] font-semibold text-[#28685f] hover:border-[#397c70]">
                        <Wrench size={11} /> Repair
                      </button>
                      {d.status !== 'quarantined' && (
                        <button onClick={() => openRepair(d, 'quarantine')} className="rounded-md border border-[#e8c8bf] px-2 py-1 text-[10px] font-semibold text-[#a74b3e] hover:bg-[#fcf2ed]">
                          Quarantine
                        </button>
                      )}
                    </>
                  ) : d.status === 'failed' ? (
                    <button onClick={() => handleSingleRetry(d.id)} disabled={retryNotification.isPending} className="inline-flex items-center gap-1 rounded-md border border-[#b8d0c4] px-2 py-1 text-[10px] font-semibold text-[#28685f] hover:bg-[#e8f1eb] disabled:opacity-50">
                      <RotateCcw size={11} /> Retry
                    </button>
                  ) : <span className="text-[#9aa39e]">—</span>}
                </div>
                {singleRetryError && d.status === 'failed' && <p className="mt-1 max-w-[180px] text-[9px] text-[#a74b3e]">{singleRetryError}</p>}
              </td>
            </tr>
          ))}
          </AdminTable>
        )}
      </div>

      {repairDeliveryId !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#162b34]/30 p-4 backdrop-blur-[2px]">
          <div className="w-full max-w-[460px] rounded-[16px] border border-[#dedbd1] bg-[#f8f7f2] p-6 shadow-[0_22px_50px_rgba(47,54,47,.12)]">
            <h3 className="font-display text-[20px] font-semibold tracking-[-.025em] text-[#1e3037]">
              {repairMode === 'repair' ? 'Repair notification delivery' : 'Quarantine notification delivery'}
            </h3>
            <p className="mt-2 text-[13px] leading-5 text-[#6a7776]">
              {repairMode === 'repair'
                ? 'Provide a valid change reference and, only when needed, its owning workspace. The delivery will stay failed until you retry it.'
                : 'This keeps the delivery out of automated retries until an administrator deliberately repairs it.'}
            </p>
            {repairMode === 'repair' && (
              <div className="mt-5 flex flex-col gap-3">
                <label className="text-[11px] font-semibold uppercase tracking-[.08em] text-[#657474]">
                  Change reference
                  <input value={repairChangeId} onChange={(event) => setRepairChangeId(event.target.value)} inputMode="numeric" placeholder="Existing change ID" className="mt-1.5 w-full rounded-lg border border-[#d5d2c8] bg-white px-3 py-2 text-[13px] text-[#1e3037] outline-none focus:border-[#397c70]" />
                </label>
                <label className="text-[11px] font-semibold uppercase tracking-[.08em] text-[#657474]">
                  Owning workspace (optional)
                  <input value={repairWorkspaceId} onChange={(event) => setRepairWorkspaceId(event.target.value)} placeholder="Leave blank to keep current workspace" className="mt-1.5 w-full rounded-lg border border-[#d5d2c8] bg-white px-3 py-2 text-[13px] text-[#1e3037] outline-none focus:border-[#397c70]" />
                </label>
              </div>
            )}
            <label className="mt-4 block text-[11px] font-semibold uppercase tracking-[.08em] text-[#657474]">
              Operator note (optional)
              <textarea value={repairReason} onChange={(event) => setRepairReason(event.target.value)} maxLength={500} placeholder="Why was this record repaired or quarantined?" className="mt-1.5 min-h-[70px] w-full rounded-lg border border-[#d5d2c8] bg-white px-3 py-2 text-[13px] text-[#1e3037] outline-none focus:border-[#397c70]" />
            </label>
            {repairError && <div className="mt-4 rounded-[8px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[12px] text-[#a74b3e]">{repairError}</div>}
            <div className="mt-7 flex justify-end gap-3">
              <button type="button" onClick={() => { setRepairDeliveryId(null); updateNotification.reset(); }} disabled={updateNotification.isPending} className="rounded-lg px-4 py-2 text-[12px] font-semibold text-[#5d706d] hover:bg-[#e6e3db]">Cancel</button>
              <button type="button" onClick={handleRepair} disabled={updateNotification.isPending} className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-[12px] font-semibold text-[#eff7f1] disabled:opacity-60 ${repairMode === 'repair' ? 'bg-[#397c70] hover:bg-[#28685f]' : 'bg-[#a74b3e] hover:bg-[#8e3f35]'}`}>
                {repairMode === 'repair' ? <Wrench size={14} /> : <ShieldAlert size={14} />}
                {repairMode === 'repair' ? 'Save Repair' : 'Quarantine'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal 
        open={!!action}
        title={action === 'digest' ? "Send Weekly Digest?" : action === 'backfill' ? "Queue Unsafe Legacy Records?" : "Retry Failed Deliveries?"}
        description={action === 'digest'
          ? <>
              <p>This will compile and dispatch the weekly summary to all members who have the digest enabled.</p>
              {sendDigest.error && (
                <div
                  className="mt-3 rounded-[8px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[11px] text-[#a74b3e]"
                  data-testid="admin-digest-request-recovery"
                >
                  <p>No delivery record is shown for this failed request. Check the saved routing settings and retry.</p>
                  <Link
                    href="/app/help#email"
                    data-testid="admin-digest-email-troubleshooting"
                    className="mt-2 inline-flex font-semibold text-[#8e3f35] underline underline-offset-2"
                  >
                    Troubleshoot email delivery
                  </Link>
                </div>
              )}
            </>
          : action === 'backfill'
            ? backfillAuditFetching
              ? "The legacy notification audit preview is refreshing. Queueing will be available again when the latest preview loads."
              : backfillAuditError
                ? "The latest audit preview could not be loaded. Close this confirmation and retry the preview before queueing."
                : !pendingBackfillCount
                  ? "The latest audit preview found no unsafe legacy delivery relationships to queue."
                  : backfillFailure
                    ? <>The previous continuation was rolled back, so no deliveries changed. Retry from the last confirmed cursor ({backfillCursorLabel}) without skipping deliveries.</>
                    : "This only records quarantine reasons for unsafe legacy relationships. It will not send any messages."
            : "This will attempt to resend all notifications currently in a failed status."}
        confirmText={action === 'digest' ? "Send" : action === 'backfill' ? backfillFailure ? "Retry" : "Queue" : "Retry"}
        pending={sendDigest.isPending || retryNotifications.isPending || backfillNotifications.isPending}
        confirmDisabled={
          !confirmationWorkspaceId ||
          confirmationWorkspaceId !== backfillWorkspaceId ||
          (action === 'backfill' && backfillAuditFetching)
        }
        error={errorMessage}
        onConfirm={handleConfirm}
        onCancel={() => { 
          setAction(null); 
          setConfirmationWorkspaceId(null);
          sendDigest.reset();
          retryNotifications.reset();
          backfillNotifications.reset();
        }}
      />
    </div>
  );
}
