import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { MailPlus, RefreshCw } from 'lucide-react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import {
  useGetAuthSession,
  useGetMyWorkspaceEmailVerification,
  useInviteWorkspaceMember,
  useListWorkspaceAccessRequests,
  useRestartWorkspaceAccessRequestAlert,
  useListAdminMembers,
  useListWorkspaceInvitations,
  listWorkspaceInvitationHistory,
  useMarkWorkspaceAccessRequestInvited,
  useRevokeWorkspaceInvitation,
  useUpdateAdminMember,
  getListAdminMembersQueryKey,
  getGetAdminOverviewQueryKey,
  getListAdminAuditQueryKey,
  getGetAuthSessionQueryKey,
  getGetMyWorkspaceEmailVerificationQueryKey,
  getListWorkspaceInvitationsQueryKey,
  getListWorkspaceAccessRequestsQueryKey,
  getListWorkspaceInvitationHistoryQueryKey,
  type WorkspaceInvitationHistoryPage,
  AdminMemberUpdateRole,
  AdminMemberUpdateStatus,
  type WorkspaceInvitation,
  type WorkspaceAccessRequest,
  type WorkspaceInvitationDeliveryRejectedCleanupFailed,
  type WorkspaceInvitationDeliveryRejected,
  type WorkspaceInvitationDeliveryUnknown,
} from '@workspace/api-client-react';
import { Form } from '@/components/ui/form';
import { ConfirmModal, AdminTable } from './AdminUi';
import { useAdminDateFormatter } from './adminDate';
import { announceWorkspaceChange } from '@/components/workspace/workspaceChange';

function invitationCreateErrorMessage(error: unknown): string {
  if (isInvitationServiceUnavailable(error)) {
    return 'The invitation outcome could not be confirmed. Refresh pending invitations before trying again.';
  }
  const conflictMessage = invitationConflictMessage(error);
  if (conflictMessage?.includes('expired invitation changed')) {
    return 'The expired invitation has changed or is no longer available. Refresh invitation history before trying again.';
  }
  if (conflictMessage?.includes('pending invitation already exists')) {
    return 'A pending invitation already exists for this email in this workspace. Refresh pending invitations and review it before trying again.';
  }
  if (error && typeof error === 'object' && 'data' in error) {
    const data = error.data;
    if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string') {
      return data.error;
    }
  }
  return 'The invitation could not be created. Check the email address and try again.';
}

function isInvitationConflict(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'status' in error &&
      error.status === 409,
  );
}

function invitationConflictMessage(error: unknown): string | null {
  if (!isInvitationConflict(error) || !error || typeof error !== 'object' || !('data' in error)) {
    return null;
  }
  const data = error.data;
  return data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
    ? data.error
    : null;
}

function isInvitationServiceUnavailable(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'status' in error &&
      error.status === 503,
  );
}

type InvitationDeliveryOutcome =
  | WorkspaceInvitationDeliveryRejectedCleanupFailed
  | WorkspaceInvitationDeliveryRejected
  | WorkspaceInvitationDeliveryUnknown;

function isInvitationDeliveryOutcome(value: unknown): value is InvitationDeliveryOutcome {
  if (!value || typeof value !== 'object' || !('error' in value)) {
    return false;
  }
  if (value.error === 'Invitation email could not be delivered; no invitation was retained') {
    return true;
  }
  if (
    value.error === 'Invitation email was rejected; automatic cleanup is queued and may take time. Revoke the retained invitation before retrying'
    && 'invitationId' in value
    && typeof value.invitationId === 'string'
    && value.invitationId.length > 0
  ) {
    return true;
  }
  return value.error === 'Invitation email delivery status is unknown; the invitation was retained to protect any link already sent'
    && 'invitationId' in value
    && typeof value.invitationId === 'string'
    && value.invitationId.length > 0;
}

function getInvitationDeliveryOutcome(error: unknown): InvitationDeliveryOutcome | null {
  if (
    !error ||
    typeof error !== 'object' ||
    !('status' in error) ||
    error.status !== 503 ||
    !('data' in error) ||
    !isInvitationDeliveryOutcome(error.data)
  ) {
    return null;
  }
  return error.data;
}

export function MembersTab() {
  const formatAdminDate = useAdminDateFormatter();
  const { data: members, isLoading, isError, refetch } = useListAdminMembers();
  const { data: session } = useGetAuthSession();
  const queryClient = useQueryClient();
  const updateMember = useUpdateAdminMember();
  const invite = useInviteWorkspaceMember();
  const markAccessRequestInvited = useMarkWorkspaceAccessRequestInvited();
  const restartAccessRequestAlert = useRestartWorkspaceAccessRequestAlert();
  const workspaceId = session?.user.workspaceId ?? '';
  const emailVerificationQuery = useGetMyWorkspaceEmailVerification(workspaceId, {
    query: {
      enabled: Boolean(workspaceId && session?.user.id),
      queryKey: [
        ...getGetMyWorkspaceEmailVerificationQueryKey(workspaceId),
        session?.user.id ?? '',
      ],
      refetchInterval: 30_000,
    },
  });
  const accessRequestsQuery = useListWorkspaceAccessRequests(workspaceId, {
    query: {
      enabled: Boolean(workspaceId),
      queryKey: getListWorkspaceAccessRequestsQueryKey(workspaceId),
      refetchInterval: 30_000,
    },
  });
  const accessRequests = accessRequestsQuery.data?.filter(
    (accessRequest) => accessRequest.workspaceId === workspaceId,
  ) ?? [];
  const [accessRequestFeedback, setAccessRequestFeedback] = useState<Map<string, {
    kind: 'success' | 'error';
    message: string;
  }>>(() => new Map());
  const [invitingAccessRequestId, setInvitingAccessRequestId] = useState<string | null>(null);
  const [restartingAccessAlertRequestId, setRestartingAccessAlertRequestId] = useState<string | null>(null);
  const [pendingInvitationRequestCounts, setPendingInvitationRequestCounts] = useState<Map<string, number>>(
    () => new Map(),
  );
  const invitationRequestPending = (pendingInvitationRequestCounts.get(workspaceId) ?? 0) > 0;
  const currentWorkspaceId = useRef(workspaceId);
  currentWorkspaceId.current = workspaceId;
  const [invitationRefreshFailed, setInvitationRefreshFailed] = useState(false);
  const [invitationRefreshPendingWorkspaceIds, setInvitationRefreshPendingWorkspaceIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [invitationActionNoticeByWorkspace, setInvitationActionNoticeByWorkspace] = useState<Map<string, string>>(
    () => new Map(),
  );
  const invitationRefreshPending = invitationRefreshPendingWorkspaceIds.has(workspaceId);
  const invitationRefreshInProgress = useRef(new Set<string>());
  const {
    data: invitations,
    isLoading: invitationsLoading,
    isError: invitationsError,
    refetch: refetchInvitations,
  } = useListWorkspaceInvitations(workspaceId, {
    query: {
      enabled: Boolean(workspaceId),
      queryKey: getListWorkspaceInvitationsQueryKey(workspaceId),
      refetchInterval: 30_000,
    },
  });
  const invitationHistoryQuery = useInfiniteQuery<
    WorkspaceInvitationHistoryPage,
    Error,
    { pages: WorkspaceInvitationHistoryPage[]; pageParams: (string | undefined)[] },
    ReturnType<typeof getListWorkspaceInvitationHistoryQueryKey>,
    string | undefined
  >({
    queryKey: getListWorkspaceInvitationHistoryQueryKey(workspaceId),
    initialPageParam: undefined,
    queryFn: ({ pageParam }) => listWorkspaceInvitationHistory(
      workspaceId,
      pageParam === undefined ? undefined : { cursor: pageParam },
    ),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(workspaceId),
  });
  const invitationHistory = invitationHistoryQuery.data?.pages.flatMap((page) => page.items);
  const invitationHistoryLoading = invitationHistoryQuery.isLoading;
  const invitationHistoryError = invitationHistoryQuery.isError && !invitationHistoryQuery.data;
  const refetchInvitationHistory = invitationHistoryQuery.refetch;
  const invitationStatusMayBeStale = invitationRefreshFailed || (invitationsError && Boolean(invitations));
  const [invitationHistoryRefreshFailed, setInvitationHistoryRefreshFailed] = useState(false);
  const refreshInvitationHistoryManually = useCallback(async () => {
    const requestWorkspaceId = workspaceId;
    try {
      const result = await refetchInvitationHistory();
      if (currentWorkspaceId.current === requestWorkspaceId) {
        setInvitationHistoryRefreshFailed(result.isError);
      }
    } catch {
      if (currentWorkspaceId.current === requestWorkspaceId) {
        setInvitationHistoryRefreshFailed(true);
      }
    }
  }, [refetchInvitationHistory, workspaceId]);
  const refreshInvitationStatus = useCallback(async (): Promise<WorkspaceInvitation[] | null> => {
    const requestWorkspaceId = workspaceId;
    if (invitationRefreshInProgress.current.has(requestWorkspaceId)) return null;
    invitationRefreshInProgress.current.add(requestWorkspaceId);
    setInvitationRefreshPendingWorkspaceIds((pendingWorkspaceIds) => {
      const nextPendingWorkspaceIds = new Set(pendingWorkspaceIds);
      nextPendingWorkspaceIds.add(requestWorkspaceId);
      return nextPendingWorkspaceIds;
    });
    try {
      const results = await Promise.allSettled([
        refetchInvitations(),
        refetchInvitationHistory(),
      ]);
      const succeeded = results.every(
        (result) => result.status === 'fulfilled' && result.value?.isError === false,
      );
      if (currentWorkspaceId.current === requestWorkspaceId) {
        setInvitationRefreshFailed(!succeeded);
      }
      const pendingResult = results[0];
      return succeeded &&
        pendingResult.status === 'fulfilled' &&
        Array.isArray(pendingResult.value?.data)
        ? pendingResult.value.data
        : null;
    } catch {
      if (currentWorkspaceId.current === requestWorkspaceId) {
        setInvitationRefreshFailed(true);
      }
      return null;
    } finally {
      invitationRefreshInProgress.current.delete(requestWorkspaceId);
      setInvitationRefreshPendingWorkspaceIds((pendingWorkspaceIds) => {
        const nextPendingWorkspaceIds = new Set(pendingWorkspaceIds);
        nextPendingWorkspaceIds.delete(requestWorkspaceId);
        return nextPendingWorkspaceIds;
      });
    }
  }, [refetchInvitations, refetchInvitationHistory, workspaceId]);
  useEffect(() => {
    setInvitationRefreshFailed(false);
  }, [workspaceId]);
  useEffect(() => {
    setInvitationHistoryRefreshFailed(false);
  }, [workspaceId]);
  useEffect(() => {
    if (!workspaceId) return;

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refreshInvitationStatus();
      }
    };
    const handleFocus = () => {
      void refreshInvitationStatus();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
    };
  }, [workspaceId, refreshInvitationStatus]);
  useEffect(() => {
    if (!workspaceId || !invitations?.length) return;

    const retryIntervalMs = 30_000;
    const earliestExpiration = invitations.reduce((earliest, invitation) => {
      const expiresAt = Date.parse(invitation.expiresAt);
      return Number.isFinite(expiresAt) ? Math.min(earliest, expiresAt) : earliest;
    }, Number.POSITIVE_INFINITY);
    if (!Number.isFinite(earliestExpiration)) return;

    let timeoutId: number | undefined;
    let retryIntervalId: number | undefined;
    const scheduleExpiryRefresh = () => {
      const remainingUntilExpiry = earliestExpiration - Date.now();
      timeoutId = window.setTimeout(() => {
        if (Date.now() < earliestExpiration) {
          scheduleExpiryRefresh();
          return;
        }

        void refreshInvitationStatus();
        // The browser may reach the displayed expiry before the API server does.
        // Keep checking until its pending response removes the invitation.
        retryIntervalId = window.setInterval(() => {
          void refreshInvitationStatus();
        }, retryIntervalMs);
      }, Math.min(Math.max(remainingUntilExpiry, 0) + 1_000, retryIntervalMs));
    };

    scheduleExpiryRefresh();

    return () => {
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId);
      }
      if (retryIntervalId !== undefined) {
        window.clearInterval(retryIntervalId);
      }
    };
  }, [workspaceId, invitations, refreshInvitationStatus]);
  const revokeInvitation = useRevokeWorkspaceInvitation();
  const inviteForm = useForm<{email: string}>({ defaultValues: { email: '' } });
  useLayoutEffect(() => {
    inviteForm.reset({ email: '' });
  }, [inviteForm.reset, workspaceId]);
  const [inviteFeedbackByWorkspace, setInviteFeedbackByWorkspace] = useState<Map<string, {
    invitedEmail?: string;
    error?: string;
    rejectedInvitationId?: string;
  }>>(() => new Map());
  const [invitationToRevoke, setInvitationToRevoke] = useState<WorkspaceInvitation | null>(null);
  const [revokePreflightPending, setRevokePreflightPending] = useState(false);
  const [revokeRecoveryError, setRevokeRecoveryError] = useState<string | null>(null);
  const [replacementFeedbackByWorkspace, setReplacementFeedbackByWorkspace] = useState<Map<string, {
    workspaceId: string;
    invitationId: string;
    rejectedInvitationId?: string;
    kind: 'success' | 'error';
    message: string;
  }>>(() => new Map());
  const activeInviteFeedback = inviteFeedbackByWorkspace.get(workspaceId) ?? null;
  const replacementFeedback = replacementFeedbackByWorkspace.get(workspaceId) ?? null;
  const rejectedInviteId = activeInviteFeedback?.rejectedInvitationId;
  const rejectedReplacementId = replacementFeedback?.rejectedInvitationId;
  const persistedRejectedInvitationIds = invitations
    ?.filter((invitation) => invitation.deliveryRejectedCleanupPending)
    .map((invitation) => invitation.id)
    .sort() ?? [];
  const persistedRejectedInvitationKey = JSON.stringify(persistedRejectedInvitationIds);
  useEffect(() => {
    const rejectedInvitationIds = new Set(
      [rejectedInviteId, rejectedReplacementId, ...persistedRejectedInvitationIds].filter(
        (id): id is string => typeof id === 'string',
      ),
    );
    if (!workspaceId || rejectedInvitationIds.size === 0) return;

    let disposed = false;
    const refreshRejectedInvitations = async () => {
      try {
        const result = await refetchInvitations();
        if (
          disposed ||
          currentWorkspaceId.current !== workspaceId ||
          result.isError ||
          !Array.isArray(result.data)
        ) {
          return;
        }

        const pendingInvitationIds = new Set(result.data.map((invitation) => invitation.id));
        const removedRejectedIds = new Set(
          [...rejectedInvitationIds].filter((id) => !pendingInvitationIds.has(id)),
        );
        if (removedRejectedIds.size === 0) return;

        setInviteFeedbackByWorkspace((feedbackByWorkspace) => {
          const feedback = feedbackByWorkspace.get(workspaceId);
          if (!feedback?.rejectedInvitationId || !removedRejectedIds.has(feedback.rejectedInvitationId)) {
            return feedbackByWorkspace;
          }
          const nextFeedbackByWorkspace = new Map(feedbackByWorkspace);
          nextFeedbackByWorkspace.delete(workspaceId);
          return nextFeedbackByWorkspace;
        });
        setReplacementFeedbackByWorkspace((feedbackByWorkspace) => {
          const feedback = feedbackByWorkspace.get(workspaceId);
          if (!feedback?.rejectedInvitationId || !removedRejectedIds.has(feedback.rejectedInvitationId)) {
            return feedbackByWorkspace;
          }
          const nextFeedbackByWorkspace = new Map(feedbackByWorkspace);
          nextFeedbackByWorkspace.delete(workspaceId);
          return nextFeedbackByWorkspace;
        });
      } catch {
        // Keep the warning visible until a successful refresh confirms cleanup.
      }
    };

    void refreshRejectedInvitations();
    const refreshIntervalId = window.setInterval(() => {
      void refreshRejectedInvitations();
    }, 30_000);

    return () => {
      disposed = true;
      window.clearInterval(refreshIntervalId);
    };
  }, [
    workspaceId,
    refetchInvitations,
    rejectedInviteId,
    rejectedReplacementId,
    persistedRejectedInvitationKey,
  ]);
  
  const [action, setAction] = useState<{userId: string, role?: AdminMemberUpdateRole, status?: AdminMemberUpdateStatus} | null>(null);

  if (isLoading) return <div data-testid="state-members-loading" className="space-y-3 rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5"><div className="skeleton h-5 w-36 rounded" /><div className="skeleton h-12 rounded" /><div className="skeleton h-12 rounded" /></div>;
  if (isError) return <div data-testid="state-members-error" className="rounded-[11px] border border-[#e8c8bf] bg-[#fcf2ed] p-5 text-[12px] text-[#8b5e56]">Members could not be loaded. <button type="button" data-testid="button-retry-members" onClick={() => void refetch()} className="font-semibold underline">Try again</button></div>;

  const handleConfirm = () => {
    if (!action) return;
    updateMember.mutate({ 
      userId: action.userId, 
      data: { role: action.role, status: action.status, confirmed: true } 
    }, {
      onSuccess: () => {
        setAction(null);
        announceWorkspaceChange();
        queryClient.invalidateQueries({ queryKey: getListAdminMembersQueryKey() });
        queryClient.invalidateQueries({ queryKey: getGetAdminOverviewQueryKey() });
        queryClient.invalidateQueries({ queryKey: getListAdminAuditQueryKey() });
        queryClient.invalidateQueries({ queryKey: getGetAuthSessionQueryKey() });
      }
    });
  };

  const errorMessage = updateMember.error ? (updateMember.error as Error).message || 'Failed to update member.' : null;
  const revokeErrorMessage = revokeRecoveryError ?? (
    revokeInvitation.error
      ? isInvitationConflict(revokeInvitation.error)
        ? 'This invitation changed or expired before it could be revoked. Refresh pending invitations and history before trying again.'
        : (revokeInvitation.error as Error).message || 'The invitation could not be revoked.'
      : null
  );
  const activeAdmins = members?.filter(member => member.role === 'admin' && member.status === 'active').length ?? 0;
  const runInvitationRequest = async <T,>(
    requestWorkspaceId: string,
    request: () => Promise<T>,
  ): Promise<T> => {
    setPendingInvitationRequestCounts((counts) => {
      const nextCounts = new Map(counts);
      nextCounts.set(requestWorkspaceId, (nextCounts.get(requestWorkspaceId) ?? 0) + 1);
      return nextCounts;
    });
    try {
      return await request();
    } finally {
      setPendingInvitationRequestCounts((counts) => {
        const nextCounts = new Map(counts);
        const pendingCount = nextCounts.get(requestWorkspaceId) ?? 0;
        if (pendingCount <= 1) {
          nextCounts.delete(requestWorkspaceId);
        } else {
          nextCounts.set(requestWorkspaceId, pendingCount - 1);
        }
        return nextCounts;
      });
    }
  };
  const sendInvite = inviteForm.handleSubmit(async ({email}) => {
    const requestWorkspaceId = workspaceId;
    setInviteFeedbackByWorkspace((feedbackByWorkspace) => {
      const nextFeedbackByWorkspace = new Map(feedbackByWorkspace);
      nextFeedbackByWorkspace.delete(requestWorkspaceId);
      return nextFeedbackByWorkspace;
    });
    if (!requestWorkspaceId) {
      setInviteFeedbackByWorkspace((feedbackByWorkspace) => new Map(feedbackByWorkspace).set(requestWorkspaceId, {
        error: 'No active workspace is selected. Refresh and try again.',
      }));
      return;
    }
    try {
      await runInvitationRequest(requestWorkspaceId, () => invite.mutateAsync({
        workspaceId: requestWorkspaceId,
        data: { email: email.trim() },
      }));
      void queryClient.invalidateQueries({
        queryKey: getListWorkspaceInvitationsQueryKey(requestWorkspaceId),
      });
      void queryClient.invalidateQueries({ queryKey: getListAdminAuditQueryKey() });
      setInviteFeedbackByWorkspace((feedbackByWorkspace) => new Map(feedbackByWorkspace).set(requestWorkspaceId, {
        invitedEmail: email.trim(),
      }));
      if (currentWorkspaceId.current === requestWorkspaceId) {
        inviteForm.reset();
      }
    } catch (error) {
      const deliveryOutcome = getInvitationDeliveryOutcome(error);
      const confirmedRejection = deliveryOutcome?.error ===
        'Invitation email could not be delivered; no invitation was retained';
      const rejectedCleanupFailed = deliveryOutcome?.error ===
        'Invitation email was rejected; automatic cleanup is queued and may take time. Revoke the retained invitation before retrying';
      const unknownDelivery = deliveryOutcome?.error ===
        'Invitation email delivery status is unknown; the invitation was retained to protect any link already sent';
      if (isInvitationConflict(error) || (error && typeof error === 'object' && 'status' in error && error.status === 503 && !confirmedRejection)) {
        void queryClient.invalidateQueries({
          queryKey: getListWorkspaceInvitationsQueryKey(requestWorkspaceId),
        });
      }
      setInviteFeedbackByWorkspace((feedbackByWorkspace) => new Map(feedbackByWorkspace).set(requestWorkspaceId, {
        rejectedInvitationId: rejectedCleanupFailed && deliveryOutcome && 'invitationId' in deliveryOutcome
          ? deliveryOutcome.invitationId
          : undefined,
        error: unknownDelivery
          ? 'Delivery is uncertain; the invitation may already have been emailed. Do not retry automatically. It remains pending until it expires or you revoke it.'
          : rejectedCleanupFailed
            ? 'The email provider confirmed this invitation was rejected. Automatic cleanup is queued and may take some time; revoke the highlighted pending invitation below if you need to retry sooner.'
          : confirmedRejection
            ? 'The invitation email was rejected. No invitation was retained, so you can safely try again.'
            : invitationCreateErrorMessage(error),
      }));
    }
  });

  const inviteAccessRequest = async (accessRequest: WorkspaceAccessRequest) => {
    const requestWorkspaceId = workspaceId;
    if (!requestWorkspaceId || accessRequest.status !== 'pending') return;
    setInvitingAccessRequestId(accessRequest.id);
    setAccessRequestFeedback((feedback) => {
      const next = new Map(feedback);
      next.delete(accessRequest.id);
      return next;
    });
    try {
      let invitationId: string;
      try {
        const invitation = await runInvitationRequest(requestWorkspaceId, () => invite.mutateAsync({
          workspaceId: requestWorkspaceId,
          data: { email: accessRequest.email },
        })) as WorkspaceInvitation;
        invitationId = invitation.id;
      } catch (error) {
        const errorData = error && typeof error === 'object' && 'data' in error
          ? error.data
          : null;
        const existingInvitationId = isInvitationConflict(error)
          && errorData && typeof errorData === 'object'
          && 'existingInvitationId' in errorData
          && typeof errorData.existingInvitationId === 'string'
          ? errorData.existingInvitationId
          : null;
        if (!existingInvitationId) throw error;
        invitationId = existingInvitationId;
      }
      try {
        await markAccessRequestInvited.mutateAsync({
          workspaceId: requestWorkspaceId,
          requestId: accessRequest.id,
          data: { invitationId },
        });
      } catch {
        void queryClient.invalidateQueries({
          queryKey: getListWorkspaceInvitationsQueryKey(requestWorkspaceId),
        });
        throw new Error('The invitation may be sent, but the request status could not be updated. Refresh before retrying.');
      }
      void queryClient.invalidateQueries({
        queryKey: getListWorkspaceAccessRequestsQueryKey(requestWorkspaceId),
      });
      void queryClient.invalidateQueries({
        queryKey: getListWorkspaceInvitationsQueryKey(requestWorkspaceId),
      });
      setAccessRequestFeedback((feedback) => new Map(feedback).set(accessRequest.id, {
        kind: 'success',
        message: `Invitation sent to ${accessRequest.email}.`,
      }));
    } catch (error) {
      setAccessRequestFeedback((feedback) => new Map(feedback).set(accessRequest.id, {
        kind: 'error',
        message: error instanceof Error && error.message.startsWith('The invitation may be sent')
          ? error.message
          : invitationCreateErrorMessage(error),
      }));
      if (
        error && typeof error === 'object' && 'status' in error &&
        (error.status === 409 || error.status === 503)
      ) {
        void queryClient.invalidateQueries({
          queryKey: getListWorkspaceInvitationsQueryKey(requestWorkspaceId),
        });
      }
    } finally {
      setInvitingAccessRequestId(null);
    }
  };

  const restartAccessAlert = async (accessRequest: WorkspaceAccessRequest) => {
    const requestWorkspaceId = workspaceId;
    if (!requestWorkspaceId || !accessRequest.alertRetryAvailable) return;
    setRestartingAccessAlertRequestId(accessRequest.id);
    setAccessRequestFeedback((feedback) => {
      const next = new Map(feedback);
      next.delete(accessRequest.id);
      return next;
    });
    try {
      await restartAccessRequestAlert.mutateAsync({
        workspaceId: requestWorkspaceId,
        requestId: accessRequest.id,
      });
      await queryClient.invalidateQueries({
        queryKey: getListWorkspaceAccessRequestsQueryKey(requestWorkspaceId),
      });
      setAccessRequestFeedback((feedback) => new Map(feedback).set(accessRequest.id, {
        kind: 'success',
        message: 'Access alert queued for delivery.',
      }));
    } catch (error) {
      const errorData = error && typeof error === 'object' && 'data' in error
        ? error.data
        : null;
      const message = errorData && typeof errorData === 'object'
        && 'error' in errorData && typeof errorData.error === 'string'
        ? errorData.error
        : 'The access alert could not be restarted. Refresh the request and try again.';
      setAccessRequestFeedback((feedback) => new Map(feedback).set(accessRequest.id, {
        kind: 'error',
        message,
      }));
    } finally {
      setRestartingAccessAlertRequestId(null);
    }
  };

  const sendReplacementInvitation = async (invitationId: string, email: string) => {
    const requestWorkspaceId = workspaceId;
    if (!requestWorkspaceId) {
      setReplacementFeedbackByWorkspace((feedbackByWorkspace) => new Map(feedbackByWorkspace).set(requestWorkspaceId, {
        workspaceId: requestWorkspaceId,
        invitationId,
        kind: 'error',
        message: 'No active workspace is selected. Refresh and try again.',
      }));
      return;
    }
    setReplacementFeedbackByWorkspace((feedbackByWorkspace) => {
      const nextFeedbackByWorkspace = new Map(feedbackByWorkspace);
      nextFeedbackByWorkspace.delete(requestWorkspaceId);
      return nextFeedbackByWorkspace;
    });
    try {
      await runInvitationRequest(requestWorkspaceId, () => invite.mutateAsync({
        workspaceId: requestWorkspaceId,
        data: { email: email.trim(), replacesInvitationId: invitationId },
      }));
      void queryClient.invalidateQueries({
        queryKey: getListWorkspaceInvitationsQueryKey(requestWorkspaceId),
      });
      void queryClient.invalidateQueries({
        queryKey: getListWorkspaceInvitationHistoryQueryKey(requestWorkspaceId),
      });
      void queryClient.invalidateQueries({ queryKey: getListAdminAuditQueryKey() });
      setReplacementFeedbackByWorkspace((feedbackByWorkspace) => new Map(feedbackByWorkspace).set(requestWorkspaceId, {
        workspaceId: requestWorkspaceId,
        invitationId,
        kind: 'success',
        message: `Replacement invitation created for ${email}. The expired invitation remains in history.`,
      }));
    } catch (error) {
      const deliveryOutcome = getInvitationDeliveryOutcome(error);
      const conflictMessage = invitationConflictMessage(error);
      const confirmedRejection = deliveryOutcome?.error ===
        'Invitation email could not be delivered; no invitation was retained';
      const rejectedCleanupFailed = deliveryOutcome?.error ===
        'Invitation email was rejected; automatic cleanup is queued and may take time. Revoke the retained invitation before retrying';
      const unknownDelivery = deliveryOutcome?.error ===
        'Invitation email delivery status is unknown; the invitation was retained to protect any link already sent';
      if (
        isInvitationConflict(error) ||
        (error && typeof error === 'object' && 'status' in error &&
          error.status === 503 && !confirmedRejection)
      ) {
        void queryClient.invalidateQueries({
          queryKey: getListWorkspaceInvitationsQueryKey(requestWorkspaceId),
        });
        if (isInvitationConflict(error)) {
          void queryClient.invalidateQueries({
            queryKey: getListWorkspaceInvitationHistoryQueryKey(requestWorkspaceId),
          });
        }
      }
      if (conflictMessage?.includes('expired invitation changed')) {
        setInvitationActionNoticeByWorkspace((notices) => new Map(notices).set(
          requestWorkspaceId,
          'The expired invitation changed or is no longer available. Invitation history and pending invitations are being refreshed; review their current status before trying again.',
        ));
      }
      setReplacementFeedbackByWorkspace((feedbackByWorkspace) => new Map(feedbackByWorkspace).set(requestWorkspaceId, {
        workspaceId: requestWorkspaceId,
        invitationId,
        rejectedInvitationId: rejectedCleanupFailed && deliveryOutcome && 'invitationId' in deliveryOutcome
          ? deliveryOutcome.invitationId
          : undefined,
        kind: 'error',
        message: unknownDelivery
          ? 'The replacement may already have been emailed. It remains pending; do not retry automatically while delivery is uncertain.'
          : rejectedCleanupFailed
            ? 'The email provider confirmed this invitation was rejected. Automatic cleanup is queued and may take some time; revoke the highlighted pending invitation below if you need to retry sooner.'
          : confirmedRejection
            ? 'The invitation email was rejected. No invitation was retained, so you can safely try again.'
            : invitationCreateErrorMessage(error),
      }));
    }
  };

  const confirmRevokeInvitation = async () => {
    if (!invitationToRevoke || !workspaceId) return;
    setRevokeRecoveryError(null);
    if (invitationStatusMayBeStale) {
      setRevokePreflightPending(true);
      const latestInvitations = await refreshInvitationStatus();
      setRevokePreflightPending(false);
      if (!latestInvitations) {
        setRevokeRecoveryError('The latest invitation status could not be confirmed. Retry the refresh before revoking.');
        return;
      }
      const stillPending = latestInvitations.some(
        (invitation) => invitation.id === invitationToRevoke.id,
      );
      if (!stillPending) {
        setInvitationToRevoke(null);
        setInvitationActionNoticeByWorkspace((notices) => new Map(notices).set(
          workspaceId,
          'This invitation is no longer pending. The latest list and history have been refreshed; review the current status before taking another action.',
        ));
        return;
      }
    }
    revokeInvitation.mutate({
      workspaceId,
      invitationId: invitationToRevoke.id,
    }, {
      onSuccess: () => {
        setInvitationToRevoke(null);
        setInvitationActionNoticeByWorkspace((notices) => {
          if (!notices.has(workspaceId)) return notices;
          const nextNotices = new Map(notices);
          nextNotices.delete(workspaceId);
          return nextNotices;
        });
        setInviteFeedbackByWorkspace((feedbackByWorkspace) => {
          const feedback = feedbackByWorkspace.get(workspaceId);
          if (feedback?.rejectedInvitationId !== invitationToRevoke.id) return feedbackByWorkspace;
          const nextFeedbackByWorkspace = new Map(feedbackByWorkspace);
          nextFeedbackByWorkspace.delete(workspaceId);
          return nextFeedbackByWorkspace;
        });
        setReplacementFeedbackByWorkspace((feedbackByWorkspace) => {
          const feedback = feedbackByWorkspace.get(workspaceId);
          if (feedback?.rejectedInvitationId !== invitationToRevoke.id) return feedbackByWorkspace;
          const nextFeedbackByWorkspace = new Map(feedbackByWorkspace);
          nextFeedbackByWorkspace.delete(workspaceId);
          return nextFeedbackByWorkspace;
        });
        queryClient.invalidateQueries({
          queryKey: getListWorkspaceInvitationsQueryKey(workspaceId),
        });
        queryClient.invalidateQueries({
          queryKey: getListWorkspaceInvitationHistoryQueryKey(workspaceId),
        });
      },
    });
  };

  return (
    <div className="flex flex-col gap-6">
      <section
        className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5"
        data-testid="panel-my-email-verification"
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 className="font-display text-[16px] font-semibold text-[#1e3037]">Your email verification</h2>
            {!workspaceId ? (
              <p className="mt-1 text-[12px] leading-5 text-[#6a7776]">Select a workspace to check your alert eligibility.</p>
            ) : emailVerificationQuery.isLoading ? (
              <p data-testid="status-my-email-verification-loading" className="mt-1 text-[12px] leading-5 text-[#6a7776]">
                Checking your account’s email verification…
              </p>
            ) : emailVerificationQuery.isError || !emailVerificationQuery.data ? (
              <p data-testid="status-my-email-verification-error" role="alert" className="mt-1 text-[12px] leading-5 text-[#8b5e56]">
                Your email verification status could not be checked. Try again.
              </p>
            ) : emailVerificationQuery.data.hasVerifiedEmail ? (
              <p data-testid="status-my-email-verification-verified" className="mt-1 text-[12px] leading-5 text-[#28685f]">
                Your account has a verified email address. Access alerts remain blocked until every active workspace administrator has a verified email.
              </p>
            ) : (
              <p data-testid="status-my-email-verification-needed" className="mt-1 text-[12px] leading-5 text-[#8b4b40]">
                Your account needs at least one verified email address to receive access-request alerts.
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            {workspaceId && (
              <button
                type="button"
                data-testid="button-refresh-email-verification"
                disabled={emailVerificationQuery.isFetching}
                onClick={() => void emailVerificationQuery.refetch()}
                className="inline-flex items-center gap-1 rounded-md border border-[#397c70] px-3 py-2 text-[11px] font-semibold text-[#28685f] disabled:opacity-60"
              >
                {emailVerificationQuery.isFetching && <RefreshCw size={12} className="animate-spin" />}
                Check again
              </button>
            )}
          </div>
        </div>
      </section>
      <section className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5" data-testid="panel-workspace-access-requests">
        <div className="mb-4">
          <h2 className="font-display text-[16px] font-semibold text-[#1e3037]">Workspace access requests</h2>
          <p className="mt-1 text-[12px] leading-5 text-[#6a7776]">Review requests from people with no active workspace membership. Alert delivery status shows whether workspace administrators were notified. Sending an invitation does not add them until they accept it.</p>
        </div>
        {workspaceId && accessRequestsQuery.isError && accessRequestsQuery.data !== undefined && (
          <p data-testid="state-access-requests-refresh-error" role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
            <span>Could not refresh access requests. Alert delivery statuses may be out of date; this does not confirm whether any alert was delivered.</span>
            <button
              type="button"
              data-testid="button-retry-access-requests-refresh"
              disabled={accessRequestsQuery.isFetching}
              onClick={() => void accessRequestsQuery.refetch()}
              className="inline-flex items-center gap-1 font-semibold underline disabled:cursor-wait disabled:opacity-60"
            >
              <RefreshCw size={12} className={accessRequestsQuery.isFetching ? 'animate-spin' : ''} />
              {accessRequestsQuery.isFetching ? 'Refreshing…' : 'Retry refresh'}
            </button>
          </p>
        )}
        {!workspaceId ? (
          <p data-testid="state-access-requests-no-workspace" className="rounded-lg border border-dashed border-[#d8d5cb] p-4 text-[12px] text-[#6a7776]">Select a workspace to review access requests.</p>
        ) : accessRequestsQuery.isLoading ? (
          <div data-testid="state-access-requests-loading" className="space-y-3"><div className="skeleton h-10 rounded" /><div className="skeleton h-10 rounded" /></div>
        ) : accessRequestsQuery.isError && accessRequestsQuery.data === undefined ? (
          <p data-testid="state-access-requests-error" role="alert" className="rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
            Access requests could not be loaded. <button type="button" className="font-semibold underline" onClick={() => void accessRequestsQuery.refetch()}>Try again</button>
          </p>
        ) : accessRequests.length === 0 ? (
          <p data-testid="state-access-requests-empty" className="rounded-lg border border-dashed border-[#d8d5cb] p-4 text-[12px] text-[#6a7776]">There are no workspace access requests.</p>
        ) : (
          <AdminTable headers={['Email address', 'Requested', 'Request status', 'Alert delivery', 'Actions']}>
            {accessRequests.map((accessRequest) => {
              const feedback = accessRequestFeedback.get(accessRequest.id);
              const inviting = invitingAccessRequestId === accessRequest.id;
              const restartingAlert = restartingAccessAlertRequestId === accessRequest.id;
              const alertStatusStyle = accessRequest.alertDeliveryStatus === 'delivered'
                ? 'border-[#b8d0c4] bg-[#eef6ef] text-[#28685f]'
                : accessRequest.alertDeliveryStatus === 'blocked_unverified_admin_email'
                  ? 'border-[#e8c8bf] bg-[#fcf2ed] text-[#8b4b40]'
                : accessRequest.alertDeliveryStatus === 'retrying'
                  ? 'border-[#e6d6a8] bg-[#fbf6e8] text-[#80661e]'
                  : accessRequest.alertDeliveryStatus === 'exhausted'
                    ? 'border-[#e8c8bf] bg-[#fcf2ed] text-[#8b4b40]'
                    : 'border-[#d8d5cb] bg-[#f5f4ef] text-[#6a7776]';
              const alertStatusLabel = accessRequest.alertDeliveryStatus === 'not_sent'
                ? 'No alert sent'
                : accessRequest.alertDeliveryStatus === 'delivered'
                  ? 'Delivered'
                  : accessRequest.alertDeliveryStatus === 'blocked_unverified_admin_email'
                    ? 'Waiting for email verification'
                  : accessRequest.alertDeliveryStatus === 'retrying'
                    ? 'Retrying'
                    : 'Exhausted';
              return (
                <tr key={accessRequest.id} data-testid={`row-workspace-access-request-${accessRequest.id}`}>
                  <td className="px-4 py-3 font-semibold text-[#1e3037]">{accessRequest.email}</td>
                  <td className="px-4 py-3 text-[#6a7776]">{formatAdminDate(accessRequest.createdAt)}</td>
                  <td className="px-4 py-3 text-[#6a7776]">{accessRequest.status === 'pending' ? 'Awaiting review' : 'Invitation sent'}</td>
                  <td className="px-4 py-3">
                    <span
                      data-testid={`status-alert-delivery-${accessRequest.id}`}
                      className={`inline-flex rounded-full border px-2 py-1 text-[10px] font-semibold ${alertStatusStyle}`}
                    >
                      {alertStatusLabel}
                    </span>
                    {accessRequest.alertDeliveryStatus === 'retrying' && (
                      <p className="mt-1 max-w-[230px] text-[10px] leading-4 text-[#80661e]">
                        {accessRequest.alertUndeliveredCount > 0
                          ? `${accessRequest.alertUndeliveredCount} workspace administrator alert${accessRequest.alertUndeliveredCount === 1 ? '' : 's'} will be retried.`
                          : 'The system will retry the administrator lookup.'}
                      </p>
                    )}
                    {accessRequest.alertDeliveryStatus === 'blocked_unverified_admin_email' && (
                      <p
                        data-testid={`detail-alert-delivery-${accessRequest.id}`}
                        className="mt-1 max-w-[230px] text-[10px] leading-4 text-[#8b4b40]"
                      >
                        An active workspace administrator needs to verify an email address. Alerts will resume automatically after verification.
                      </p>
                    )}
                    {accessRequest.alertDeliveryStatus === 'exhausted' && (
                      <p
                        data-testid={`detail-alert-delivery-${accessRequest.id}`}
                        className="mt-1 max-w-[230px] text-[10px] leading-4 text-[#8b4b40]"
                      >
                        {accessRequest.alertUndeliveredCount > 0
                          ? `${accessRequest.alertUndeliveredCount} workspace administrator alert${accessRequest.alertUndeliveredCount === 1 ? '' : 's'} could not be delivered.`
                          : 'The system could not confirm workspace administrators’ email addresses.'}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {accessRequest.status === 'pending' ? (
                      <div className="flex flex-wrap gap-2">
                        <button type="button" disabled={inviting || invitingAccessRequestId !== null} data-testid={`button-invite-access-request-${accessRequest.id}`} onClick={() => void inviteAccessRequest(accessRequest)} className="inline-flex items-center gap-1 rounded-md bg-[#397c70] px-3 py-2 text-[11px] font-semibold text-[#eff7f1] disabled:opacity-60">
                          {inviting && <RefreshCw size={12} className="animate-spin" />}{inviting ? 'Inviting…' : 'Invite'}
                        </button>
                        {accessRequest.alertRetryAvailable && (
                          <button
                            type="button"
                            disabled={restartingAlert || restartingAccessAlertRequestId !== null}
                            data-testid={`button-restart-access-alert-${accessRequest.id}`}
                            onClick={() => void restartAccessAlert(accessRequest)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#397c70] px-3 py-2 text-[11px] font-semibold text-[#28685f] disabled:opacity-60"
                          >
                            {restartingAlert && <RefreshCw size={12} className="animate-spin" />}
                            {restartingAlert ? 'Restarting…' : 'Retry alert'}
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] text-[#28685f]">{accessRequest.invitedAt ? formatAdminDate(accessRequest.invitedAt) : 'Invited'}</span>
                        {accessRequest.alertRetryAvailable && (
                          <button
                            type="button"
                            disabled={restartingAlert || restartingAccessAlertRequestId !== null}
                            data-testid={`button-restart-access-alert-${accessRequest.id}`}
                            onClick={() => void restartAccessAlert(accessRequest)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#397c70] px-3 py-2 text-[11px] font-semibold text-[#28685f] disabled:opacity-60"
                          >
                            {restartingAlert && <RefreshCw size={12} className="animate-spin" />}
                            {restartingAlert ? 'Restarting…' : 'Retry alert'}
                          </button>
                        )}
                      </div>
                    )}
                    {feedback && <p role={feedback.kind === 'error' ? 'alert' : 'status'} data-testid={`status-access-request-${accessRequest.id}`} className={`mt-2 text-[11px] leading-5 ${feedback.kind === 'error' ? 'text-[#a5483c]' : 'text-[#28685f]'}`}>{feedback.message}</p>}
                  </td>
                </tr>
              );
            })}
          </AdminTable>
        )}
      </section>
      <section className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5" data-testid="panel-invite-member">
        <div className="flex items-start gap-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-[9px] bg-[#d9ede4] text-[#28685f]"><MailPlus size={17} /></div>
          <div><h2 className="font-display text-[16px] font-semibold text-[#1e3037]">Invite a teammate</h2><p className="mt-1 text-[12px] leading-5 text-[#6a7776]">Add someone to this organization’s shared workspace. They can accept when the invited address is verified on their account. New members join with member access; admins can promote them below.</p></div>
        </div>
        <Form {...inviteForm}><form onSubmit={sendInvite} className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="flex-1 text-[11px] font-semibold text-[#405b5d]">Email address
            <input type="email" autoComplete="email" required maxLength={320} {...inviteForm.register('email', { required: true })} data-testid="input-invite-member-email" placeholder="teammate@organization.com" className="mt-2 block w-full rounded-[8px] border border-[#d8d5cb] bg-[#f8f7f2] px-3 py-2.5 text-[13px] text-[#263a40] outline-none focus:border-[#397c70]" />
          </label>
          <button type="submit" disabled={invitationRequestPending || !session?.user.workspaceId} data-testid="button-invite-member" className="inline-flex items-center justify-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] hover:bg-[#28685f] disabled:opacity-60">{invitationRequestPending ? <RefreshCw size={14} className="animate-spin" /> : <MailPlus size={14} />}{invitationRequestPending ? 'Creating invitation…' : 'Invite member'}</button>
        </form></Form>
        {activeInviteFeedback?.invitedEmail && <p role="status" data-testid="status-invite-success" className="mt-3 text-[12px] text-[#28685f]">Invitation created for {activeInviteFeedback.invitedEmail}.</p>}
        {activeInviteFeedback?.error && <p role="alert" data-testid="status-invite-error" className="mt-3 text-[12px] text-[#a5483c]">{activeInviteFeedback.error}</p>}
      </section>
      <section className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5" data-testid="panel-pending-invitations">
        <div className="mb-4">
          <h2 className="font-display text-[16px] font-semibold text-[#1e3037]">Pending invitations</h2>
          <p className="mt-1 text-[12px] leading-5 text-[#6a7776]">Review invitations that have not been accepted and revoke access before someone joins.</p>
        </div>
        {invitationStatusMayBeStale && (
          <p data-testid="state-invitation-expiry-refresh-error" role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
            <span>
              {invitationsError && invitations && !invitationRefreshFailed
                ? 'Could not confirm the latest pending invitation status. The list below may be out of date, so revoke controls and delivery guidance may be stale. Actions are disabled until refresh succeeds.'
                : 'Could not refresh invitation status. Pending invitations and history may be out of date. Actions are disabled until refresh succeeds.'}
            </span>
            <button
              type="button"
              data-testid="button-retry-invitation-expiry-refresh"
              onClick={() => void refreshInvitationStatus()}
              disabled={invitationRefreshPending}
              className="inline-flex items-center gap-1 font-semibold underline disabled:cursor-wait disabled:opacity-60"
            >
              <RefreshCw size={12} className={invitationRefreshPending ? 'animate-spin' : ''} />
              {invitationRefreshPending ? 'Refreshing…' : 'Retry refresh'}
            </button>
          </p>
        )}
        {invitationActionNoticeByWorkspace.get(workspaceId) && (
          <p data-testid="status-invitation-action-recovery" role="alert" className="mb-4 rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
            {invitationActionNoticeByWorkspace.get(workspaceId)}
          </p>
        )}
        {!workspaceId ? (
          <p data-testid="state-invitations-no-workspace" className="rounded-lg border border-dashed border-[#d8d5cb] p-4 text-[12px] text-[#6a7776]">Select a workspace to review invitations.</p>
        ) : invitationsLoading ? (
          <div data-testid="state-invitations-loading" className="space-y-3"><div className="skeleton h-10 rounded" /><div className="skeleton h-10 rounded" /></div>
        ) : invitationsError && !invitations ? (
          <p data-testid="state-invitations-error" role="alert" className="rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
            Pending invitations could not be loaded. <button type="button" data-testid="button-retry-invitations" onClick={() => void refetchInvitations()} className="font-semibold underline">Try again</button>
          </p>
        ) : invitations?.length === 0 ? (
          <p data-testid="state-invitations-empty" className="rounded-lg border border-dashed border-[#d8d5cb] p-4 text-[12px] text-[#6a7776]">There are no pending invitations.</p>
        ) : (
          <AdminTable headers={['Email address', 'Sent', 'Expires', 'Actions']}>
            {invitations?.map(invitation => (
              <tr id={`invitation-record-${invitation.id}`} key={invitation.id} data-testid={`row-pending-invitation-${invitation.id}`}>
                <td className="px-4 py-3 font-semibold text-[#1e3037]" data-testid={`text-invitation-email-${invitation.id}`}>
                  {invitation.email}
                  {invitationStatusMayBeStale ? (
                    (invitation.deliveryRejectedCleanupPending ||
                      invitation.deliveryUnknown ||
                      activeInviteFeedback?.rejectedInvitationId === invitation.id ||
                      replacementFeedback?.rejectedInvitationId === invitation.id) && (
                      <p
                        role="note"
                        data-testid={`status-invitation-delivery-stale-${invitation.id}`}
                        className="mt-1 max-w-[30rem] text-[11px] font-normal leading-5 text-[#8b5e56]"
                      >
                        Delivery details may have changed. Refresh invitation status before relying on delivery guidance.
                      </p>
                    )
                  ) : (
                    <>
                      {(invitation.deliveryRejectedCleanupPending ||
                        activeInviteFeedback?.rejectedInvitationId === invitation.id ||
                        replacementFeedback?.rejectedInvitationId === invitation.id) && (
                        <p
                          role="note"
                          data-testid={`status-invitation-rejected-cleanup-failed-${invitation.id}`}
                          className="mt-1 max-w-[30rem] text-[11px] font-normal leading-5 text-[#8b5e56]"
                        >
                          The provider confirmed that this email was rejected. Automatic cleanup is queued and may take some time; revoke this invitation if you need to retry sooner.
                        </p>
                      )}
                      {invitation.deliveryUnknown && (
                        <p
                          role="note"
                          data-testid={`status-invitation-delivery-unknown-${invitation.id}`}
                          className="mt-1 max-w-[30rem] text-[11px] font-normal leading-5 text-[#8b5e56]"
                        >
                          Delivery status is unknown. This invitation may already have been emailed. Do not retry automatically; revoke it before creating a replacement.
                        </p>
                      )}
                    </>
                  )}
                </td>
                <td className="px-4 py-3 text-[#6a7776]">{formatAdminDate(invitation.createdAt)}</td>
                <td className="px-4 py-3 text-[#6a7776]" data-testid={`text-invitation-expiration-${invitation.id}`}>{formatAdminDate(invitation.expiresAt)}</td>
                <td className="px-4 py-3">
                  <button
                    type="button"
                    data-testid={`button-revoke-invitation-${invitation.id}`}
                    disabled={invitationStatusMayBeStale || revokeInvitation.isPending}
                    onClick={() => {
                      revokeInvitation.reset();
                      setRevokeRecoveryError(null);
                      setInvitationToRevoke(invitation);
                    }}
                    className="text-[11px] font-semibold text-[#a74b3e] hover:text-[#8e3f35] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Revoke
                  </button>
                </td>
              </tr>
            ))}
          </AdminTable>
        )}
      </section>
      <section className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5" data-testid="panel-invitation-history">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-[16px] font-semibold text-[#1e3037]">Invitation history</h2>
            <p className="mt-1 text-[12px] leading-5 text-[#6a7776]">Accepted, revoked, and expired invitations for this workspace. Expired invitations can be replaced with a new link to the same address; the expired record is kept.</p>
          </div>
          <button
            type="button"
            data-testid="button-refresh-invitation-history"
            onClick={() => void refreshInvitationHistoryManually()}
            disabled={!workspaceId || invitationHistoryQuery.isFetching}
            className="inline-flex items-center gap-2 rounded-lg border border-[#d8d5cb] px-3 py-2 text-[11px] font-semibold text-[#397c70] hover:bg-[#f1f0e9] disabled:opacity-50"
          >
            <RefreshCw size={13} className={invitationHistoryQuery.isFetching ? 'animate-spin' : ''} />
            Refresh history
          </button>
        </div>
        {invitationHistoryRefreshFailed && invitationHistory && invitationHistory.length > 0 && (
          <p data-testid="state-invitation-history-refresh-error" role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
            <span>Could not refresh invitation history. The rows below may be out of date.</span>
            <button
              type="button"
              data-testid="button-retry-invitation-history-refresh"
              onClick={() => void refreshInvitationHistoryManually()}
              disabled={invitationHistoryQuery.isFetching}
              className="font-semibold underline disabled:cursor-wait disabled:opacity-60"
            >
              Try again
            </button>
          </p>
        )}
        {!workspaceId ? (
          <p data-testid="state-invitation-history-no-workspace" className="rounded-lg border border-dashed border-[#d8d5cb] p-4 text-[12px] text-[#6a7776]">Select a workspace to review invitation history.</p>
        ) : invitationHistoryLoading ? (
          <div data-testid="state-invitation-history-loading" className="space-y-3"><div className="skeleton h-10 rounded" /><div className="skeleton h-10 rounded" /></div>
        ) : invitationHistoryError ? (
          <p data-testid="state-invitation-history-error" role="alert" className="rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
            Invitation history could not be loaded. <button type="button" data-testid="button-retry-invitation-history" onClick={() => void refetchInvitationHistory()} className="font-semibold underline">Try again</button>
          </p>
        ) : invitationHistory?.length === 0 ? (
          <p data-testid="state-invitation-history-empty" className="rounded-lg border border-dashed border-[#d8d5cb] p-4 text-[12px] text-[#6a7776]">There are no accepted, revoked, or expired invitations yet.</p>
        ) : (
          <>
            <AdminTable headers={['Email address', 'Status', 'Sent', 'Resolved / expired', 'Invited by', 'Resolved by', 'Actions']}>
              {invitationHistory?.map(invitation => (
                <tr id={`invitation-record-${invitation.id}`} key={invitation.id} data-testid={`row-invitation-history-${invitation.id}`}>
                  <td className="px-4 py-3 font-semibold text-[#1e3037]">
                    {invitation.email}
                    {invitation.deliveryUnknown && (
                      <p
                        role="note"
                        data-testid={`status-invitation-history-delivery-unknown-${invitation.id}`}
                        className="mt-1 max-w-[24rem] text-[11px] font-normal leading-5 text-[#8b5e56]"
                      >
                        Delivery status was unknown. This invitation may already have been emailed.
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex rounded-full px-2 py-0.5 font-mono text-[9px] uppercase tracking-[.1em] ${invitation.status === 'accepted' ? 'bg-[#d9ede4] text-[#1e4d4a]' : invitation.status === 'expired' ? 'bg-[#f4dfb7] text-[#8a5a12]' : 'bg-[#f8e5df] text-[#9b463a]'}`}>{invitation.status}</span>
                  </td>
                  <td className="px-4 py-3 text-[#6a7776]">{formatAdminDate(invitation.createdAt)}</td>
                  <td className="px-4 py-3 text-[#6a7776]">{formatAdminDate(invitation.acceptedAt ?? invitation.revokedAt ?? (invitation.status === 'expired' ? invitation.expiresAt : null))}</td>
                  <td className="px-4 py-3 font-mono text-[10px] text-[#6a7776] break-all">{invitation.actorUserId}</td>
                  <td className="px-4 py-3 font-mono text-[10px] text-[#6a7776] break-all">{invitation.acceptedBy ?? invitation.revokedBy ?? '—'}</td>
                  <td className="px-4 py-3">
                    {invitation.status === 'expired' ? (() => {
                      const currentInvitation = invitations?.find(
                        (pending) => pending.email.trim().toLowerCase() === invitation.email.trim().toLowerCase(),
                      );
                      return (
                        <>
                          {invitation.supersededBy ? (
                            <p
                              role="note"
                              data-testid={`status-invitation-superseded-${invitation.id}`}
                              className="max-w-[15rem] text-[10px] leading-4 text-[#6a7776]"
                            >
                              Superseded by a{' '}
                              <a
                                href={`#invitation-record-${invitation.supersededBy.id}`}
                                data-testid={`link-invitation-successor-${invitation.id}`}
                                className="font-semibold text-[#397c70] underline hover:text-[#28685f]"
                              >
                                {invitation.supersededBy.status} invitation
                              </a>
                              {' '}sent {formatAdminDate(invitation.supersededBy.createdAt)}.
                            </p>
                          ) : currentInvitation ? (
                            <p
                              role="note"
                              data-testid={`status-replacement-blocked-${invitation.id}`}
                              className="max-w-[15rem] text-[10px] leading-4 text-[#8b5e56]"
                            >
                              {currentInvitation.deliveryUnknown
                                ? 'A current invitation may already have been emailed. Do not replace it while it is pending.'
                                : 'A current invitation already exists for this address.'}
                            </p>
                          ) : (
                            <button
                              type="button"
                              data-testid={`button-send-replacement-${invitation.id}`}
                              disabled={invitationRequestPending || invitationStatusMayBeStale}
                              onClick={() => void sendReplacementInvitation(invitation.id, invitation.email)}
                              className="text-[11px] font-semibold text-[#397c70] hover:text-[#28685f] disabled:cursor-wait disabled:opacity-50"
                            >
                              {invitationRequestPending ? 'Sending…' : 'Send replacement'}
                            </button>
                          )}
                          {replacementFeedback?.workspaceId === workspaceId &&
                            replacementFeedback.invitationId === invitation.id && (
                            <p
                              role={replacementFeedback.kind === 'error' ? 'alert' : 'status'}
                              data-testid={`status-replacement-${replacementFeedback.kind}-${invitation.id}`}
                              className={`mt-1 max-w-[18rem] text-[10px] leading-4 ${replacementFeedback.kind === 'error' ? 'text-[#a5483c]' : 'text-[#28685f]'}`}
                            >
                              {replacementFeedback.message}
                            </p>
                          )}
                        </>
                      );
                    })() : '—'}
                  </td>
                </tr>
              ))}
            </AdminTable>
            {invitationHistoryQuery.isFetchNextPageError && (
              <p data-testid="state-invitation-history-next-page-error" role="alert" className="mt-3 rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[12px] text-[#8b5e56]">
                Older invitation history could not be loaded. <button type="button" data-testid="button-retry-invitation-history-next-page" onClick={() => void invitationHistoryQuery.fetchNextPage()} className="font-semibold underline">Try again</button>
              </p>
            )}
            {invitationHistoryQuery.hasNextPage && (
              <button
                type="button"
                data-testid="button-load-more-invitation-history"
                onClick={() => void invitationHistoryQuery.fetchNextPage()}
                disabled={invitationHistoryQuery.isFetchingNextPage}
                className="mt-4 rounded-lg border border-[#d8d5cb] px-3 py-2 text-[11px] font-semibold text-[#397c70] hover:bg-[#f1f0e9] disabled:cursor-wait disabled:opacity-60"
              >
                {invitationHistoryQuery.isFetchingNextPage ? 'Loading older invitations…' : 'Load older invitations'}
              </button>
            )}
          </>
        )}
      </section>
      <div className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
        <h2 className="mb-4 font-display text-[16px] font-semibold text-[#1e3037]">Workspace Access</h2>
        {members?.length === 0 && <p data-testid="state-members-empty" className="mb-4 rounded-lg border border-dashed border-[#d8d5cb] p-5 text-[12px] text-[#6a7776]">No members found in this workspace yet. Invite your first teammate above.</p>}
        <AdminTable headers={['User', 'Role', 'Status', 'Joined', 'Actions']}>
          {members?.map(member => (
            <tr key={member.userId}>
              <td className="px-4 py-3">
                <span className="block font-semibold text-[#1e3037]">{member.displayName || 'Unknown User'}</span>
                <span className="mt-0.5 block font-mono text-[9px] text-[#8a9994]">{member.userId}</span>
              </td>
              <td className="px-4 py-3">
                <span className={`inline-flex rounded-full px-2 py-0.5 font-mono text-[9px] uppercase tracking-[.1em] ${member.role === 'admin' ? 'bg-[#f4dfb7] text-[#8a5a12]' : 'bg-[#e0e3df] text-[#5d706d]'}`}>
                  {member.role}
                </span>
              </td>
              <td className="px-4 py-3">
                <span className={`inline-flex rounded-full px-2 py-0.5 font-mono text-[9px] uppercase tracking-[.1em] ${member.status === 'active' ? 'bg-[#d9ede4] text-[#1e4d4a]' : 'bg-[#f8e5df] text-[#9b463a]'}`}>
                  {member.status}
                </span>
              </td>
              <td className="px-4 py-3 text-[#6a7776]">{formatAdminDate(member.createdAt)}</td>
              <td className="px-4 py-3">
                <div className="flex items-center gap-3">
                  {member.role === 'member' ? (
                    <button type="button" data-testid={`button-promote-member-${member.userId}`} onClick={() => setAction({ userId: member.userId, role: 'admin' })} className="text-[11px] font-semibold text-[#397c70] hover:text-[#28685f]">Promote</button>
                  ) : (
                    <button type="button" data-testid={`button-demote-member-${member.userId}`} disabled={member.status === 'active' && activeAdmins <= 1} title={member.status === 'active' && activeAdmins <= 1 ? 'At least one active admin is required' : undefined} onClick={() => setAction({ userId: member.userId, role: 'member' })} className="text-[11px] font-semibold text-[#8a5a12] hover:text-[#6b440e] disabled:cursor-not-allowed disabled:opacity-40">Demote</button>
                  )}
                  
                  {member.status === 'active' ? (
                    <button type="button" data-testid={`button-suspend-member-${member.userId}`} disabled={member.role === 'admin' && activeAdmins <= 1} title={member.role === 'admin' && activeAdmins <= 1 ? 'At least one active admin is required' : undefined} onClick={() => setAction({ userId: member.userId, status: 'suspended' })} className="text-[11px] font-semibold text-[#a74b3e] hover:text-[#8e3f35] disabled:cursor-not-allowed disabled:opacity-40">Suspend</button>
                  ) : (
                    <button type="button" data-testid={`button-restore-member-${member.userId}`} onClick={() => setAction({ userId: member.userId, status: 'active' })} className="text-[11px] font-semibold text-[#397c70] hover:text-[#28685f]">Restore</button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </AdminTable>
      </div>

      <ConfirmModal 
        open={!!action}
        title="Update member access?"
        description="Changing a member's role or status will immediately affect their access to the control room and signal data."
        confirmText="Update Member"
        intent={action?.status === 'suspended' || action?.role === 'member' ? 'danger' : 'primary'}
        pending={updateMember.isPending}
        error={errorMessage}
        onConfirm={handleConfirm}
        onCancel={() => { setAction(null); updateMember.reset(); }}
      />
      <ConfirmModal
        open={!!invitationToRevoke}
        title="Revoke this invitation?"
        description={invitationToRevoke
          ? `The invitation sent to ${invitationToRevoke.email} will no longer be accepted.`
          : ''}
        confirmText="Revoke invitation"
        intent="danger"
        pending={revokeInvitation.isPending || revokePreflightPending}
        error={revokeErrorMessage}
        onConfirm={confirmRevokeInvitation}
        onCancel={() => {
          setInvitationToRevoke(null);
          revokeInvitation.reset();
        }}
      />
    </div>
  );
}
