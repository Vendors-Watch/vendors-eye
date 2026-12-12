import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const notificationState = vi.hoisted(() => ({
  lastParams: undefined as unknown,
  digestMutation: vi.fn(),
  preferenceMutation: vi.fn(),
  adminDigestError: null as Error | null,
  notificationSettings: {
    sendTest: { isSuccess: false, isError: false, data: undefined as unknown },
    sendDigest: { isSuccess: false, isError: false, data: undefined as unknown },
    testMutation: vi.fn(),
    digestMutation: vi.fn(),
  },
  notificationCenter: {
    preferences: {
      notificationEmail: 'ops@example.com',
      urgentAlertsEnabled: true,
      weeklyDigestEnabled: true,
      analysisFallbackAlertsEnabled: false,
      urgentThreshold: 75,
    },
    digest: { unresolvedCount: 2, upcomingCount: 1 },
    deliveries: [{
      id: 2,
      type: 'test',
      status: 'failed',
      recipientEmail: 'ops@example.com',
      changeId: null,
      subject: 'Email delivery test',
      score: null,
      evidenceUrl: null,
      effectiveDate: null,
      recommendation: null,
      summary: null,
      providerMessageId: null,
      attemptCount: 1,
      sentAt: '2026-09-03T10:00:00.000Z',
      failureReason: 'Mailbox unavailable',
      quarantineReason: null,
      quarantinedAt: null,
    }],
  },
  retryNotificationsMutation: vi.fn(),
  acceptedHistoryRepairMutation: vi.fn(),
  acceptedHistoryRepairs: [] as Array<{
    id: number;
    changeId: number;
    recipientEmail: string;
    subject: string;
    providerMessageId: string | null;
    acceptedAt: string;
    historyRepairAttemptCount: number;
    failureReason: string | null;
    updatedAt: string;
  }>,
  backfillMutation: vi.fn(),
  backfillAuditError: false,
  backfillAuditFetching: false,
  backfillAuditRefetch: vi.fn(),
  workspaceConflictRefresh: vi.fn(),
  backfillAudit: {
    workspaceId: 'vendor-watch-default',
    findings: [] as Array<{ action: string }>,
  } as { workspaceId: string; findings: Array<{ action: string }> } | undefined,
  centers: {
    all: {
      deliveries: [{
        id: 1,
        type: 'weekly_digest',
        status: 'accepted',
        recipientEmail: 'ops@example.com',
        changeId: null,
        subject: 'Weekly digest',
        score: null,
        evidenceUrl: null,
        effectiveDate: null,
        recommendation: null,
        summary: null,
        providerMessageId: 'provider-1',
        attemptCount: 1,
        sentAt: '2026-09-03T10:00:00.000Z',
        failureReason: null,
        quarantineReason: null,
        quarantinedAt: null,
      }],
    },
    needs_repair: { deliveries: [] },
  },
}));

vi.mock('@workspace/api-client-react', () => ({
  getGetAuthSessionQueryKey: () => ['auth-session'],
  useGetNotificationCenter: () => ({
    data: notificationState.notificationCenter,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useGetAuthSession: () => ({
    data: { user: { workspaceId: 'vendor-watch-default' } },
  }),
  useUpdateNotificationPreferences: () => ({
    isPending: false,
    isError: false,
    mutate: notificationState.preferenceMutation,
  }),
  useSendNotificationTestEmail: () => ({
    ...notificationState.notificationSettings.sendTest,
    isPending: false,
    mutate: notificationState.notificationSettings.testMutation,
  }),
  useSendWeeklyDigest: () => ({
    ...notificationState.notificationSettings.sendDigest,
    isPending: false,
    mutate: notificationState.notificationSettings.digestMutation,
  }),
  useGetAdminNotifications: (params: unknown) => {
    notificationState.lastParams = params;
    const state = (params as { state: keyof typeof notificationState.centers }).state;
    return {
      data: notificationState.centers[state] ?? notificationState.centers.all,
      isLoading: false,
    };
  },
  useSendAdminWeeklyDigest: () => ({ isPending: false, mutate: notificationState.digestMutation, reset: vi.fn(), error: notificationState.adminDigestError }),
  useRetryAdminNotifications: () => ({ isPending: false, mutate: notificationState.retryNotificationsMutation, reset: vi.fn(), error: null }),
  useUpdateAdminNotification: () => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null }),
  useRetryAdminNotification: () => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null }),
  useGetAdminAcceptedAlertHistoryRepairs: () => ({
    data: notificationState.acceptedHistoryRepairs,
    isLoading: false,
    isError: false,
  }),
  useRetryAdminAcceptedAlertHistoryRepair: () => ({
    isPending: false,
    mutate: notificationState.acceptedHistoryRepairMutation,
    reset: vi.fn(),
    error: null,
  }),
  useGetAdminNotificationBackfillAudit: () => ({
    data: notificationState.backfillAudit,
    isError: notificationState.backfillAuditError,
    isFetching: notificationState.backfillAuditFetching,
    refetch: notificationState.backfillAuditRefetch,
  }),
  useBackfillAdminNotifications: () => ({ isPending: false, mutate: notificationState.backfillMutation, reset: vi.fn(), error: null }),
  getGetAdminNotificationsQueryKey: vi.fn(),
  getGetAdminOverviewQueryKey: vi.fn(),
  getListAdminAuditQueryKey: vi.fn(),
  getGetAdminNotificationBackfillAuditQueryKey: vi.fn(),
  getGetAdminAcceptedAlertHistoryRepairsQueryKey: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  QueryClient: class {
    setQueryDefaults() {}
  },
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ userId: 'notification-test-user' }),
}));

vi.mock('@/components/workspace/WorkspaceFlow', () => ({
  refreshWorkspaceAfterConflict: notificationState.workspaceConflictRefresh,
}));

import { NotificationSettingsPanel } from '../src/App';
import { NotificationsTab } from '../src/components/admin/NotificationsTab';

describe('admin notification filters', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
    vi.clearAllMocks();
    window.localStorage.clear();
    notificationState.lastParams = undefined;
    notificationState.digestMutation.mockReset();
    notificationState.preferenceMutation.mockReset();
    notificationState.adminDigestError = null;
    notificationState.notificationSettings.sendTest = {
      isSuccess: false,
      isError: false,
      data: undefined,
    };
    notificationState.notificationSettings.sendDigest = {
      isSuccess: false,
      isError: false,
      data: undefined,
    };
    notificationState.notificationSettings.testMutation.mockReset();
    notificationState.notificationSettings.digestMutation.mockReset();
    notificationState.retryNotificationsMutation.mockReset();
    notificationState.acceptedHistoryRepairMutation.mockReset();
    notificationState.acceptedHistoryRepairs = [];
    notificationState.notificationCenter.deliveries = [{
      id: 2,
      type: 'test',
      status: 'failed',
      recipientEmail: 'ops@example.com',
      changeId: null,
      subject: 'Email delivery test',
      score: null,
      evidenceUrl: null,
      effectiveDate: null,
      recommendation: null,
      summary: null,
      providerMessageId: null,
      attemptCount: 1,
      sentAt: '2026-09-03T10:00:00.000Z',
      failureReason: 'Mailbox unavailable',
      quarantineReason: null,
      quarantinedAt: null,
    }];
    notificationState.backfillMutation.mockReset();
    notificationState.backfillAuditError = false;
    notificationState.backfillAuditFetching = false;
    notificationState.backfillAuditRefetch.mockReset();
    notificationState.workspaceConflictRefresh.mockReset().mockResolvedValue(true);
    notificationState.backfillAudit = {
      workspaceId: 'vendor-watch-default',
      findings: [],
    };
    notificationState.centers.all.deliveries = [{
      id: 1,
      type: 'weekly_digest',
      status: 'accepted',
      recipientEmail: 'ops@example.com',
      changeId: null,
      subject: 'Weekly digest',
      score: null,
      evidenceUrl: null,
      effectiveDate: null,
      recommendation: null,
      summary: null,
      providerMessageId: 'provider-1',
      attemptCount: 1,
      sentAt: '2026-09-03T10:00:00.000Z',
      failureReason: null,
      quarantineReason: null,
      quarantinedAt: null,
    }];
  });

  it('keeps the email recovery link and delivery history guidance visible for failed sends', () => {
    notificationState.notificationSettings.sendTest = {
      isSuccess: true,
      isError: false,
      data: { delivery: { status: 'failed', recipientEmail: 'ops@example.com' } },
    };
    notificationState.notificationSettings.sendDigest = {
      isSuccess: true,
      isError: false,
      data: { delivery: { status: 'failed', recipientEmail: 'ops@example.com' } },
    };

    render(<NotificationSettingsPanel />);

    expect(screen.getByTestId('status-test-email-error')).toHaveTextContent(
      'provider response is recorded in recent sends',
    );
    expect(screen.getByTestId('status-digest-error')).toHaveTextContent(
      'provider error is recorded below',
    );
    expect(screen.getByRole('heading', { name: 'Recent sends' })).toBeInTheDocument();
    expect(screen.getByTestId('delivery-2')).toHaveTextContent('Mailbox unavailable');

    const recoveryLink = screen.getByTestId('link-email-troubleshooting');
    expect(recoveryLink).toHaveTextContent('Troubleshoot email delivery');
    expect(recoveryLink).toHaveAttribute('href', '/app/help#email');
  });

  it('lets workspace admins opt into repeated analysis fallback emails', () => {
    render(<NotificationSettingsPanel />);

    const fallbackAlerts = screen.getByTestId('button-alert-analysisFallbackAlertsEnabled');
    expect(fallbackAlerts).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(fallbackAlerts);
    expect(fallbackAlerts).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByTestId('button-save-notifications'));
    expect(notificationState.preferenceMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ analysisFallbackAlertsEnabled: true }),
      }),
      expect.any(Object),
    );
  });

  it('keeps email recovery visible after request errors without implying a delivery record', () => {
    notificationState.notificationCenter.deliveries = [];
    notificationState.notificationSettings.sendTest = {
      isSuccess: false,
      isError: true,
      data: undefined,
    };
    notificationState.notificationSettings.sendDigest = {
      isSuccess: false,
      isError: true,
      data: undefined,
    };

    render(<NotificationSettingsPanel />);

    expect(screen.getByTestId('status-test-email-error')).toHaveTextContent(
      'The test email request failed. Check the saved address and try again.',
    );
    expect(screen.getByTestId('status-digest-error')).toHaveTextContent(
      'Digest request failed. Check the routing settings and retry.',
    );
    expect(screen.getByTestId('state-deliveries-empty')).toHaveTextContent('No deliveries yet');
    expect(screen.queryByTestId('delivery-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('status-test-email-error')).not.toHaveTextContent(/recorded|recent sends|history/i);
    expect(screen.getByTestId('status-digest-error')).not.toHaveTextContent(/recorded|below|history/i);

    const recoveryLink = screen.getByTestId('link-email-troubleshooting');
    expect(recoveryLink).toHaveTextContent('Troubleshoot email delivery');
    expect(recoveryLink).toHaveAttribute('href', '/app/help#email');
  });

  it('keeps admin digest request failures actionable without claiming a delivery was recorded', () => {
    notificationState.centers.all.deliveries = [];
    const view = render(<NotificationsTab />);

    fireEvent.click(screen.getByRole('button', { name: 'Send Digest Now' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(notificationState.digestMutation).toHaveBeenCalled();
    notificationState.adminDigestError = new Error('Admin digest endpoint unavailable');
    view.rerender(<NotificationsTab />);

    expect(screen.getByTestId('modal-error')).toHaveTextContent('Admin digest endpoint unavailable');
    expect(screen.getByTestId('admin-digest-request-recovery')).toHaveTextContent(
      'No delivery record is shown for this failed request. Check the saved routing settings and retry.',
    );
    expect(screen.getByTestId('admin-digest-request-recovery')).not.toHaveTextContent(/recorded|history|below/i);
    expect(screen.getByTestId('admin-digest-email-troubleshooting')).toHaveAttribute('href', '/app/help#email');
    expect(screen.getByTestId('notifications-empty-state')).toHaveTextContent('No deliveries yet');
    expect(screen.queryByText('Weekly digest')).not.toBeInTheDocument();
  });

  it('shows the backfill audit loading state until a valid preview arrives', () => {
    notificationState.backfillAudit = undefined;
    notificationState.backfillAuditFetching = true;
    const view = render(<NotificationsTab />);

    expect(screen.getByTestId('backfill-audit-loading')).toHaveTextContent(
      'Queueing is unavailable until it finishes',
    );
    expect(screen.getByTestId('button-queue-backfill')).toBeDisabled();
    expect(screen.queryByText('The latest audit found no unsafe legacy delivery relationships.')).not.toBeInTheDocument();

    notificationState.backfillAudit = {
      workspaceId: 'vendor-watch-default',
      findings: [{ action: 'quarantine' }],
    };
    notificationState.backfillAuditFetching = false;
    view.rerender(<NotificationsTab />);

    expect(screen.queryByTestId('backfill-audit-loading')).not.toBeInTheDocument();
    expect(screen.getByText('1 failed delivery relationship need review.')).toBeInTheDocument();
    expect(screen.getByTestId('button-queue-backfill')).toBeEnabled();
  });

  it('keeps a valid backfill preview visible but unavailable during a background refresh', () => {
    notificationState.backfillAudit = {
      workspaceId: 'vendor-watch-default',
      findings: [{ action: 'quarantine' }],
    };
    const view = render(<NotificationsTab />);

    expect(screen.getByText('1 failed delivery relationship need review.')).toBeInTheDocument();
    expect(screen.getByTestId('button-queue-backfill')).toBeEnabled();

    notificationState.backfillAuditFetching = true;
    view.rerender(<NotificationsTab />);

    expect(screen.getByText('1 failed delivery relationship need review.')).toBeInTheDocument();
    expect(screen.getByTestId('button-queue-backfill')).toBeDisabled();
    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    expect(screen.queryByText('Queue')).not.toBeInTheDocument();
    expect(notificationState.backfillMutation).not.toHaveBeenCalled();

    notificationState.backfillAuditFetching = false;
    view.rerender(<NotificationsTab />);

    expect(screen.getByTestId('button-queue-backfill')).toBeEnabled();
    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    expect(screen.getByText('Queue')).toBeInTheDocument();
  });

  it('keeps an open backfill confirmation safe during refresh and recovers when the preview reloads', () => {
    notificationState.backfillAudit = {
      workspaceId: 'vendor-watch-default',
      findings: [{ action: 'quarantine' }],
    };
    const view = render(<NotificationsTab />);

    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    expect(screen.getByText('Queue')).toBeEnabled();

    notificationState.backfillAuditFetching = true;
    view.rerender(<NotificationsTab />);

    expect(screen.getByText(/preview is refreshing/)).toBeInTheDocument();
    expect(screen.getByText('Queue')).toBeDisabled();
    fireEvent.click(screen.getByText('Queue'));
    expect(notificationState.backfillMutation).not.toHaveBeenCalled();
    expect(screen.getByText('Queue Unsafe Legacy Records?')).toBeInTheDocument();

    notificationState.backfillAuditFetching = false;
    view.rerender(<NotificationsTab />);

    expect(screen.queryByText(/preview is refreshing/)).not.toBeInTheDocument();
    expect(screen.getByText('Queue')).toBeEnabled();
    fireEvent.click(screen.getByText('Queue'));
    expect(notificationState.backfillMutation).toHaveBeenCalledTimes(1);
    expect(notificationState.backfillMutation.mock.calls[0][0]).toEqual({
      data: { confirmed: true, workspaceId: 'vendor-watch-default' },
    });
  });

  it('requires a fresh backfill confirmation after the active workspace changes', () => {
    notificationState.backfillAudit = {
      workspaceId: 'workspace-a',
      findings: [{ action: 'quarantine' }],
    };
    const view = render(<NotificationsTab />);

    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    expect(screen.getByText('Queue Unsafe Legacy Records?')).toBeInTheDocument();

    notificationState.backfillAuditFetching = true;
    act(() => {
      view.rerender(<NotificationsTab />);
    });
    expect(screen.getByText('Queue')).toBeDisabled();
    fireEvent.click(screen.getByText('Queue'));
    expect(notificationState.backfillMutation).not.toHaveBeenCalled();

    notificationState.backfillAudit = {
      workspaceId: 'workspace-b',
      findings: [{ action: 'quarantine' }],
    };
    notificationState.backfillAuditFetching = false;
    act(() => {
      view.rerender(<NotificationsTab />);
    });

    expect(screen.queryByText('Queue Unsafe Legacy Records?')).not.toBeInTheDocument();
    expect(notificationState.backfillMutation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    expect(screen.getByText('Queue Unsafe Legacy Records?')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Queue'));

    expect(notificationState.backfillMutation).toHaveBeenCalledTimes(1);
    expect(notificationState.backfillMutation.mock.calls[0][0]).toEqual({
      data: { confirmed: true, workspaceId: 'workspace-b' },
    });
  });

  it('closes a rejected backfill confirmation and refreshes the current workspace', async () => {
    notificationState.backfillAudit = {
      workspaceId: 'workspace-a',
      findings: [{ action: 'quarantine' }],
    };
    render(<NotificationsTab />);

    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    fireEvent.click(screen.getByText('Queue'));
    const [, callbacks] = notificationState.backfillMutation.mock.calls[0];

    await act(async () => {
      callbacks.onError(Object.assign(
        new Error('HTTP 409: The active workspace changed after this preview was confirmed.'),
        {
          status: 409,
          data: {
            error: 'The active workspace changed after this preview was confirmed. Refresh the preview and confirm again.',
          },
        },
      ));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(notificationState.workspaceConflictRefresh).toHaveBeenCalledWith(
        expect.any(Object),
        'workspace-a',
      );
      expect(screen.getByTestId('backfill-workspace-conflict')).toHaveTextContent(
        'Review the refreshed preview and confirm again',
      );
    });
    expect(screen.queryByText('Queue Unsafe Legacy Records?')).not.toBeInTheDocument();
    expect(screen.queryByTestId('backfill-failure-state')).not.toBeInTheDocument();
  });

  it.each([
    {
      action: 'digest',
      openButton: 'Send Digest Now',
      confirmButton: 'Send',
      dialogTitle: 'Send Weekly Digest?',
      mutation: 'digestMutation',
    },
    {
      action: 'retry',
      openButton: 'Retry Failed',
      confirmButton: 'Retry',
      dialogTitle: 'Retry Failed Deliveries?',
      mutation: 'retryNotificationsMutation',
    },
  ] as const)(
    'requires a fresh $action confirmation after the active workspace changes',
    ({ openButton, confirmButton, dialogTitle, mutation }) => {
      notificationState.backfillAudit = {
        workspaceId: 'workspace-a',
        findings: [],
      };
      const view = render(<NotificationsTab />);

      fireEvent.click(screen.getByRole('button', { name: openButton }));
      expect(screen.getByText(dialogTitle)).toBeInTheDocument();

      notificationState.backfillAudit = {
        workspaceId: 'workspace-b',
        findings: [],
      };
      act(() => {
        view.rerender(<NotificationsTab />);
      });

      expect(screen.queryByText(dialogTitle)).not.toBeInTheDocument();
      expect(notificationState[mutation]).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: openButton }));
      expect(screen.getByText(dialogTitle)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: confirmButton }));

      expect(notificationState[mutation]).toHaveBeenCalledTimes(1);
      expect(notificationState[mutation]).toHaveBeenCalledWith(
        { data: { confirmed: true } },
        expect.objectContaining({ onSuccess: expect.any(Function) }),
      );
    },
  );

  it('explains a failed backfill preview, allows retry, and keeps backfill disabled until it loads', () => {
    notificationState.backfillAudit = {
      workspaceId: 'vendor-watch-default',
      findings: [{ action: 'quarantine' }],
    };
    notificationState.backfillAuditError = true;
    const view = render(<NotificationsTab />);

    expect(screen.getByText(/The legacy notification audit preview is unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/Backfill is unavailable until a valid preview loads/)).toBeInTheDocument();
    expect(screen.getByTestId('button-queue-backfill')).toBeDisabled();
    fireEvent.click(screen.getByTestId('button-retry-backfill-audit'));
    expect(notificationState.backfillAuditRefetch).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('button-queue-backfill')).toBeDisabled();

    notificationState.backfillAuditError = false;
    view.rerender(<NotificationsTab />);

    expect(screen.queryByTestId('backfill-audit-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('button-queue-backfill')).toBeEnabled();

    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    expect(screen.getByText('Queue')).toBeInTheDocument();
    notificationState.backfillAuditError = true;
    view.rerender(<NotificationsTab />);
    fireEvent.click(screen.getByText('Queue'));

    expect(notificationState.backfillMutation).not.toHaveBeenCalled();
    expect(screen.queryByText('Queue')).not.toBeInTheDocument();
  });

  it('sends the selected repair state to the request and explains filtered empty results', () => {
    render(<NotificationsTab />);

    expect(notificationState.lastParams).toEqual({ state: 'all' });
    expect(screen.getByText('Weekly digest')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('filter-notification-state'), {
      target: { value: 'needs_repair' },
    });

    expect(notificationState.lastParams).toEqual({ state: 'needs_repair' });
    expect(screen.getByText('No deliveries match this filter')).toBeInTheDocument();
    expect(screen.getByText('Try a different delivery state or clear the filter.')).toBeInTheDocument();
  });

  it('shows terminal accepted-alert repairs and retries history without resending', () => {
    notificationState.acceptedHistoryRepairs = [{
      id: 48,
      changeId: 321,
      recipientEmail: 'security@example.com',
      subject: 'Accepted alert history repair',
      providerMessageId: 'accepted-provider-message',
      acceptedAt: '2026-10-27T09:00:00.000Z',
      historyRepairAttemptCount: 5,
      failureReason: 'Administrator review is required.',
      updatedAt: '2026-10-27T09:30:00.000Z',
    }];

    render(<NotificationsTab />);

    expect(screen.getByTestId('accepted-alert-history-repairs')).toHaveTextContent(
      'never sends another alert',
    );
    expect(screen.getByText('Accepted alert history repair')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry history repair' }));

    expect(notificationState.acceptedHistoryRepairMutation).toHaveBeenCalledWith(
      { recoveryId: 48, data: { confirmed: true } },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  it('explains when the workspace has no notification records', () => {
    notificationState.centers.all.deliveries = [];
    render(<NotificationsTab />);

    expect(screen.getByText('No deliveries yet')).toBeInTheDocument();
    expect(screen.getByText(/after the first digest or alert is sent/)).toBeInTheDocument();
  });

  it('shows a safe cursor and retries from it after a rolled-back continuation', () => {
    notificationState.backfillAudit = {
      workspaceId: 'vendor-watch-default',
      findings: [{ action: 'quarantine' }],
    };
    render(<NotificationsTab />);

    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    fireEvent.click(screen.getByText('Queue'));
    const firstRequest = notificationState.backfillMutation.mock.calls[0];
    expect(firstRequest[0]).toEqual({
      data: { confirmed: true, workspaceId: 'vendor-watch-default' },
    });
    act(() => {
      firstRequest[1].onSuccess({
        workspaceId: 'vendor-watch-default',
        scanned: 1,
        findings: [],
        quarantined: 1,
        alreadyQuarantined: 0,
        quarantinedDeliveryIds: [42],
        remaining: 2,
        hasMore: true,
        nextCursor: 42,
        deliveriesChanged: true,
        batchSize: 100,
      });
    });

    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    fireEvent.click(screen.getByText('Queue'));
    const secondRequest = notificationState.backfillMutation.mock.calls[1];
    act(() => {
      secondRequest[1].onError({
        message: 'HTTP 500: forced backfill update failure',
        data: {
          error: 'forced backfill update failure',
          lastConfirmedCursor: 42,
          deliveriesChanged: false,
        },
      });
    });

    expect(screen.getByTestId('backfill-failure-state')).toHaveTextContent('last confirmed cursor is 42');
    expect(screen.getByTestId('backfill-failure-state')).toHaveTextContent('No delivery records changed');
    fireEvent.click(screen.getByTestId('button-retry-backfill'));
    expect(screen.getByText(/Retry from the last confirmed cursor \(42\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Retry'));

    expect(notificationState.backfillMutation.mock.calls[2][0]).toEqual({
      data: {
        confirmed: true,
        workspaceId: 'vendor-watch-default',
        cursor: 42,
      },
    });
  });

  it('restores saved progress after a refresh and clears it after the final batch', () => {
    notificationState.backfillAudit = {
      workspaceId: 'vendor-watch-default',
      findings: [{ action: 'quarantine' }],
    };
    render(<NotificationsTab />);

    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    fireEvent.click(screen.getByText('Queue'));
    const firstRequest = notificationState.backfillMutation.mock.calls[0];
    act(() => {
      firstRequest[1].onSuccess({
        workspaceId: 'vendor-watch-default',
        scanned: 1,
        findings: [],
        quarantined: 1,
        alreadyQuarantined: 0,
        quarantinedDeliveryIds: [42],
        remaining: 1,
        hasMore: true,
        nextCursor: 42,
        deliveriesChanged: true,
        batchSize: 1,
      });
    });
    expect(window.localStorage.getItem('vendor-watch-admin-notification-backfill:vendor-watch-default')).toContain('"cursor":42');

    cleanup();
    render(<NotificationsTab />);
    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    fireEvent.click(screen.getByText('Queue'));
    expect(notificationState.backfillMutation.mock.calls[1][0]).toEqual({
      data: {
        confirmed: true,
        workspaceId: 'vendor-watch-default',
        cursor: 42,
      },
    });

    act(() => {
      notificationState.backfillMutation.mock.calls[1][1].onError(Object.assign(
        new Error('HTTP 500: forced backfill update failure'),
        {
          data: {
            error: 'forced backfill update failure',
            lastConfirmedCursor: 42,
            deliveriesChanged: false,
          },
        },
      ));
    });
    cleanup();
    render(<NotificationsTab />);
    expect(screen.getByTestId('backfill-failure-state')).toHaveTextContent('forced backfill update failure');

    fireEvent.click(screen.getByTestId('button-retry-backfill'));
    fireEvent.click(screen.getByText('Retry'));
    const retryRequest = notificationState.backfillMutation.mock.calls[2];
    expect(retryRequest[0]).toEqual({
      data: {
        confirmed: true,
        workspaceId: 'vendor-watch-default',
        cursor: 42,
      },
    });

    act(() => {
      retryRequest[1].onSuccess({
        workspaceId: 'vendor-watch-default',
        scanned: 1,
        findings: [],
        quarantined: 1,
        alreadyQuarantined: 0,
        quarantinedDeliveryIds: [43],
        remaining: 0,
        hasMore: false,
        nextCursor: 43,
        deliveriesChanged: true,
        batchSize: 1,
      });
    });
    expect(window.localStorage.getItem('vendor-watch-admin-notification-backfill:vendor-watch-default')).toBeNull();
  });

  it('keeps recovery rendering safe when browser storage cannot be read', async () => {
    notificationState.backfillAudit = {
      workspaceId: 'vendor-watch-default',
      findings: [{ action: 'quarantine' }],
    };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Storage access denied');
    });

    render(<NotificationsTab />);

    expect(screen.getByTestId('button-queue-backfill')).toBeInTheDocument();
    expect(await screen.findByTestId('backfill-persistence-warning')).toHaveTextContent(
      'Browser storage is unavailable',
    );
    expect(screen.getByTestId('backfill-persistence-warning')).toHaveTextContent(
      'Current request cursor: the beginning',
    );
  });

  it('keeps the backfill result usable when browser storage cannot be written', () => {
    notificationState.backfillAudit = {
      workspaceId: 'vendor-watch-default',
      findings: [{ action: 'quarantine' }],
    };
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Storage quota exceeded');
    });

    render(<NotificationsTab />);
    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    fireEvent.click(screen.getByText('Queue'));
    const request = notificationState.backfillMutation.mock.calls[0];

    act(() => {
      request[1].onSuccess({
        workspaceId: 'vendor-watch-default',
        scanned: 1,
        findings: [],
        quarantined: 1,
        alreadyQuarantined: 0,
        quarantinedDeliveryIds: [42],
        remaining: 2,
        hasMore: true,
        nextCursor: 42,
        deliveriesChanged: true,
        batchSize: 100,
      });
    });

    expect(setItemSpy).toHaveBeenCalled();
    expect(screen.getByText('1 delivery record changed')).toBeInTheDocument();
    expect(screen.getByTestId('backfill-persistence-warning')).toHaveTextContent(
      'Current request cursor: 42',
    );
    expect(screen.queryByText('Queue Unsafe Legacy Records?')).not.toBeInTheDocument();
  });

  it('keeps recovery cursors isolated when the active workspace changes', () => {
    const workspaceA = 'workspace-a';
    const workspaceB = 'workspace-b';
    const recoveryForA = {
      cursor: 42,
      failure: {
        message: 'workspace A backfill failed',
        lastConfirmedCursor: 42,
      },
    };
    window.localStorage.setItem(
      `vendor-watch-admin-notification-backfill:${workspaceA}`,
      JSON.stringify(recoveryForA),
    );
    notificationState.backfillAudit = {
      workspaceId: workspaceA,
      findings: [{ action: 'quarantine' }],
    };

    const view = render(<NotificationsTab />);
    expect(screen.getByTestId('backfill-failure-state')).toHaveTextContent(
      'last confirmed cursor is 42',
    );

    notificationState.backfillAudit = {
      workspaceId: workspaceB,
      findings: [{ action: 'quarantine' }],
    };
    act(() => {
      view.rerender(<NotificationsTab />);
    });

    expect(screen.queryByTestId('backfill-failure-state')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('button-queue-backfill'));
    fireEvent.click(screen.getByText('Queue'));
    expect(notificationState.backfillMutation.mock.calls[0][0]).toEqual({
      data: { confirmed: true, workspaceId: workspaceB },
    });
    expect(window.localStorage.getItem(
      `vendor-watch-admin-notification-backfill:${workspaceB}`,
    )).toBeNull();

    notificationState.backfillAudit = {
      workspaceId: workspaceA,
      findings: [{ action: 'quarantine' }],
    };
    act(() => {
      view.rerender(<NotificationsTab />);
    });

    expect(screen.getByTestId('backfill-failure-state')).toHaveTextContent(
      'last confirmed cursor is 42',
    );
    fireEvent.click(screen.getByTestId('button-retry-backfill'));
    fireEvent.click(screen.getByText('Retry'));
    expect(notificationState.backfillMutation.mock.calls[1][0]).toEqual({
      data: { confirmed: true, workspaceId: workspaceA, cursor: 42 },
    });
  });

  it('does not let a late response replace the active workspace recovery state', () => {
    const workspaceA = 'workspace-a';
    const workspaceB = 'workspace-b';
    const recoveryForA = {
      cursor: 42,
      failure: {
        message: 'workspace A backfill failed',
        lastConfirmedCursor: 42,
      },
    };
    const recoveryForB = {
      cursor: 84,
      failure: {
        message: 'workspace B backfill failed',
        lastConfirmedCursor: 84,
      },
    };
    window.localStorage.setItem(
      `vendor-watch-admin-notification-backfill:${workspaceA}`,
      JSON.stringify(recoveryForA),
    );
    window.localStorage.setItem(
      `vendor-watch-admin-notification-backfill:${workspaceB}`,
      JSON.stringify(recoveryForB),
    );
    notificationState.backfillAudit = {
      workspaceId: workspaceA,
      findings: [{ action: 'quarantine' }],
    };

    const view = render(<NotificationsTab />);
    expect(screen.getByTestId('backfill-failure-state')).toHaveTextContent(
      'last confirmed cursor is 42',
    );

    fireEvent.click(screen.getByTestId('button-retry-backfill'));
    fireEvent.click(screen.getByText('Retry'));
    const requestFromWorkspaceA = notificationState.backfillMutation.mock.calls[0];

    notificationState.backfillAudit = {
      workspaceId: workspaceB,
      findings: [{ action: 'quarantine' }],
    };
    act(() => {
      view.rerender(<NotificationsTab />);
    });
    expect(screen.getByTestId('backfill-failure-state')).toHaveTextContent(
      'last confirmed cursor is 84',
    );

    act(() => {
      requestFromWorkspaceA[1].onError(Object.assign(
        new Error('late workspace A response'),
        {
          data: {
            error: 'late workspace A response',
            lastConfirmedCursor: 42,
            deliveriesChanged: false,
          },
        },
      ));
    });

    expect(screen.getByTestId('backfill-failure-state')).toHaveTextContent(
      'last confirmed cursor is 84',
    );
    expect(screen.getByTestId('backfill-failure-state')).not.toHaveTextContent(
      'late workspace A response',
    );
    expect(window.localStorage.getItem(
      `vendor-watch-admin-notification-backfill:${workspaceB}`,
    )).toBe(JSON.stringify(recoveryForB));
    expect(window.localStorage.getItem(
      `vendor-watch-admin-notification-backfill:${workspaceA}`,
    )).toContain('late workspace A response');
  });
});