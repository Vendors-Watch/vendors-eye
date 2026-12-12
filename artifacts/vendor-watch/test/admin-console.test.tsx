import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parse as parseCsv } from 'csv-parse/sync';
import { useInfiniteQuery } from '@tanstack/react-query';
import AdminConsole from '../src/components/admin/AdminConsole';
import { AuditTab } from '../src/components/admin/AuditTab';
import { MembersTab } from '../src/components/admin/MembersTab';
import { NotificationsTab } from '../src/components/admin/NotificationsTab';
import { OverviewTab } from '../src/components/admin/OverviewTab';
import { ProvidersTab } from '../src/components/admin/ProvidersTab';
import { AiRoutingTab } from '../src/components/admin/AiRoutingTab';
import { formatAdminDate } from '../src/components/admin/adminDate';
import { enterWorkspace } from '../src/components/workspace/WorkspaceFlow';
import {
  useGetAuthSession,
  useListMyWorkspaces,
  useSelectActiveWorkspace,
  useGetAdminSettings,
  useUpdateAdminSettings,
  useGetAdminOverview,
  useGetAdminNotificationBackfillAudit,
  useGetAdminNotifications,
  useGetAdminAcceptedAlertHistoryRepairs,
  useListAdminMembers,
  useListWorkspaceInvitations,
  useListWorkspaceAccessRequests,
  useGetMyWorkspaceEmailVerification,
  useInviteWorkspaceMember,
  useMarkWorkspaceAccessRequestInvited,
  useRestartWorkspaceAccessRequestAlert,
  useRevokeWorkspaceInvitation,
  useRetryAdminAcceptedAlertHistoryRepair,
  useRetryAdminSource,
  useListAdminAudit,
  useRecoverPaddleIgnoredEvent,
  listAllPaddleRecoveryHistory,
  listPaddleIgnoredEventsPage,
  useListAdminProviders,
  useUpdateAdminVendor,
  useCreateAdminScan,
  useSendAdminWeeklyDigest,
  useRetryAdminNotifications,
  useBackfillAdminNotifications,
  useUpdateAdminNotification,
  useRetryAdminNotification,
  useUpdateAdminMember,
  useGetPlatformAiProviderSettings,
  useUpdatePlatformAiProviderSettings,
  getGetAdminOverviewQueryKey,
  getGetAdminSettingsQueryKey,
  getListAdminMembersQueryKey,
  getListAdminProvidersQueryKey,
  getGetAdminNotificationsQueryKey,
  getGetAdminNotificationBackfillAuditQueryKey,
  getGetAdminAcceptedAlertHistoryRepairsQueryKey,
  getGetPlatformAiProviderSettingsQueryKey,
  getListAdminAuditQueryKey,
  getListPaddleIgnoredEventsQueryKey,
  getGetPaddleBillingSummaryQueryKey,
  getListWorkspaceInvitationsQueryKey,
  getListWorkspaceAccessRequestsQueryKey,
  getGetMyWorkspaceEmailVerificationQueryKey,
  getListWorkspaceInvitationHistoryQueryKey,
  type WorkspaceInvitationHistoryPage,
  type WorkspaceAccessRequestAdminView,
} from '@workspace/api-client-react';

const queryClient = vi.hoisted(() => ({
  invalidateQueries: vi.fn(),
  setQueryData: vi.fn(),
  cancelQueries: vi.fn(),
  clear: vi.fn(),
}));

const defaultAdminSettings = vi.hoisted(() => ({ adminTimezone: 'UTC' }));
const defaultAdminOverview = vi.hoisted(() => ({
  health: { vendorCount: 0, sourceCount: 0, enabledSourceCount: 0 },
  members: { active: 0, admins: 0 },
  notifications: { accepted: 0, failed: 0, needsRepair: 0, quarantined: 0 },
  currentScan: null,
  recentScan: null,
  failedSources: [],
  staleSources: [],
  healthySources: [],
}));

const infiniteQueryMock = vi.hoisted(() => vi.fn(() => ({
  data: { pages: [], pageParams: [] },
  isLoading: false,
  isError: false,
  isFetching: false,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  hasNextPage: false,
  refetch: vi.fn(),
  fetchNextPage: vi.fn(),
})));

vi.mock('@workspace/api-client-react', () => ({
  useGetAuthSession: vi.fn(),
  useListMyWorkspaces: vi.fn(() => ({ data: [], isLoading: false, isError: false })),
  useSelectActiveWorkspace: vi.fn(() => ({ isPending: false, mutateAsync: vi.fn().mockResolvedValue({}) })),
  useGetAdminSettings: vi.fn(() => ({ data: defaultAdminSettings, isLoading: false, refetch: vi.fn() })),
  useUpdateAdminSettings: vi.fn(() => ({ isPending: false, mutate: vi.fn() })),
  useGetAdminOverview: vi.fn(() => ({
    data: defaultAdminOverview,
    isLoading: false,
    isError: false,
  })),
  useListAdminMembers: vi.fn(() => ({ data: [], isLoading: false })),
  useListWorkspaceInvitations: vi.fn(() => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() })),
  useListWorkspaceAccessRequests: vi.fn(() => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() })),
  useGetMyWorkspaceEmailVerification: vi.fn(() => ({
    data: { hasVerifiedEmail: true },
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  })),
  useMarkWorkspaceAccessRequestInvited: vi.fn(() => ({ isPending: false, mutateAsync: vi.fn() })),
  useRestartWorkspaceAccessRequestAlert: vi.fn(() => ({ isPending: false, mutateAsync: vi.fn() })),
  useRevokeWorkspaceInvitation: vi.fn(() => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null })),
  useInviteWorkspaceMember: vi.fn(() => ({ isPending: false, mutateAsync: vi.fn() })),
  useGetAdminNotifications: vi.fn(() => ({ data: null, isLoading: false })),
  useGetAdminAcceptedAlertHistoryRepairs: vi.fn(() => ({ data: [], isLoading: false, isError: false })),
  useRetryAdminAcceptedAlertHistoryRepair: vi.fn(() => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null })),
  useGetAdminNotificationBackfillAudit: vi.fn(() => ({ data: null, isLoading: false })),
  useListAdminAudit: vi.fn(() => ({ data: [], isLoading: false })),
  useRecoverPaddleIgnoredEvent: vi.fn(() => ({ isPending: false, isError: false, mutate: vi.fn() })),
  listAllPaddleRecoveryHistory: vi.fn(),
  listPaddleIgnoredEventsPage: vi.fn(),
  useListAdminProviders: vi.fn(() => ({ data: [], isLoading: false })),
  useUpdateAdminVendor: vi.fn(() => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null })),
  useRetryAdminSource: vi.fn(() => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null })),
  useUpdateAdminMember: vi.fn(),
  useGetPlatformAiProviderSettings: vi.fn(),
  useUpdatePlatformAiProviderSettings: vi.fn(() => ({ isPending: false, mutate: vi.fn(), error: null, isError: false })),
  useCreateAdminScan: vi.fn(() => ({ isPending: false, mutate: vi.fn(), error: null })),
  useSendAdminWeeklyDigest: vi.fn(() => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null })),
  useRetryAdminNotifications: vi.fn(() => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null })),
  useBackfillAdminNotifications: vi.fn(() => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null })),
  useUpdateAdminNotification: vi.fn(() => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null })),
  useRetryAdminNotification: vi.fn(() => ({ isPending: false, mutate: vi.fn(), reset: vi.fn(), error: null })),
  getGetAdminOverviewQueryKey: vi.fn(),
  getGetAdminSettingsQueryKey: vi.fn(),
  getListAdminMembersQueryKey: vi.fn(),
  getListAdminProvidersQueryKey: vi.fn(),
  getGetAdminNotificationsQueryKey: vi.fn(),
  getListAdminAuditQueryKey: vi.fn(),
  getListPaddleIgnoredEventsQueryKey: vi.fn(() => ['/api/billing/paddle/ignored-events']),
  getGetPaddleBillingSummaryQueryKey: vi.fn(() => ['/api/billing/paddle/summary']),
  getListWorkspaceInvitationsQueryKey: vi.fn(),
  getListWorkspaceAccessRequestsQueryKey: (workspaceId: string) => [`/api/workspaces/${workspaceId}/access-requests`],
  getGetMyWorkspaceEmailVerificationQueryKey: (workspaceId: string) => [`/api/workspaces/${workspaceId}/my-email-verification`],
  getListWorkspaceInvitationHistoryQueryKey: vi.fn(),
  getGetAdminNotificationBackfillAuditQueryKey: vi.fn(),
  getGetAdminAcceptedAlertHistoryRepairsQueryKey: vi.fn(),
  getGetPlatformAiProviderSettingsQueryKey: vi.fn(),
}));

vi.mock('../src/components/workspace/WorkspaceFlow', () => ({
  enterWorkspace: vi.fn(async () => {}),
}));

vi.mock('wouter', () => ({
  useLocation: () => ['/app/admin'],
  Link: ({ children, href }: any) => <a href={href}>{children}</a>,
  Redirect: ({ to }: any) => <a data-testid="test-redirect" href={to}>Redirecting</a>,
  Route: ({ component: Component, path, children }: any) => {
    // Basic mock router for this test
    if (path === '/app/admin' && Component) return <Component />;
    if (path === '/app/admin' && children) return children;
    return null;
  },
  Switch: ({ children }: any) => <div>{children}</div>
}));

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: vi.fn(() => queryClient),
  useInfiniteQuery: infiniteQueryMock,
}));

function resetAdminQueryMocks() {
  vi.mocked(useGetAuthSession).mockReset().mockReturnValue({
    data: null,
    isLoading: false,
    isError: false,
  } as any);
  vi.mocked(useListMyWorkspaces).mockReset().mockReturnValue({ data: [], isLoading: false, isError: false } as any);
  vi.mocked(useGetAdminSettings).mockReset().mockReturnValue({
    data: defaultAdminSettings,
    isLoading: false,
    refetch: vi.fn(),
  } as any);
  vi.mocked(useGetAdminOverview).mockReset().mockReturnValue({
    data: defaultAdminOverview,
    isLoading: false,
    isError: false,
  } as any);
  vi.mocked(useGetAdminNotificationBackfillAudit).mockReset().mockReturnValue({
    data: null,
    isLoading: false,
  } as any);
  vi.mocked(useGetAdminNotifications).mockReset().mockReturnValue({ data: null, isLoading: false } as any);
  vi.mocked(useGetAdminAcceptedAlertHistoryRepairs).mockReset().mockReturnValue({
    data: [],
    isLoading: false,
    isError: false,
  } as any);
  vi.mocked(useListAdminMembers).mockReset().mockReturnValue({ data: [], isLoading: false, isError: false } as any);
  vi.mocked(useListWorkspaceInvitations).mockReset().mockReturnValue({
    data: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  } as any);
  vi.mocked(useListWorkspaceAccessRequests).mockReset().mockReturnValue({
    data: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  } as any);
  vi.mocked(useGetMyWorkspaceEmailVerification).mockReset().mockReturnValue({
    data: { hasVerifiedEmail: true },
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  } as any);
  vi.mocked(useListAdminAudit).mockReset().mockReturnValue({ data: [], isLoading: false } as any);
  vi.mocked(useListAdminProviders).mockReset().mockReturnValue({ data: [], isLoading: false } as any);
  vi.mocked(useGetPlatformAiProviderSettings).mockReset().mockReturnValue({
    data: null,
    isLoading: false,
    isError: false,
  } as any);

  vi.mocked(listAllPaddleRecoveryHistory).mockReset().mockResolvedValue([]);
  vi.mocked(listPaddleIgnoredEventsPage).mockReset().mockResolvedValue({ events: [], nextCursor: null } as any);

  vi.mocked(getGetAdminOverviewQueryKey).mockReset().mockReturnValue(['/api/admin/overview'] as any);
  vi.mocked(getGetAdminSettingsQueryKey).mockReset().mockReturnValue(['/api/admin/settings'] as any);
  vi.mocked(getListAdminMembersQueryKey).mockReset().mockReturnValue(['/api/admin/members'] as any);
  vi.mocked(getListAdminProvidersQueryKey).mockReset().mockReturnValue(['/api/admin/providers'] as any);
  vi.mocked(getGetAdminNotificationsQueryKey).mockReset().mockReturnValue(['/api/admin/notifications'] as any);
  vi.mocked(getGetAdminNotificationBackfillAuditQueryKey).mockReset().mockReturnValue([
    '/api/admin/notifications/backfill-audit',
  ] as any);
  vi.mocked(getGetAdminAcceptedAlertHistoryRepairsQueryKey).mockReset().mockReturnValue([
    '/api/admin/notifications/accepted-alert-history-repairs',
  ] as any);
  vi.mocked(getGetPlatformAiProviderSettingsQueryKey).mockReset().mockReturnValue([
    '/api/admin/ai-provider-settings',
  ] as any);
  vi.mocked(getListAdminAuditQueryKey).mockReset().mockReturnValue(['/api/admin/audit'] as any);
  vi.mocked(getListPaddleIgnoredEventsQueryKey).mockReset().mockReturnValue(['/api/billing/paddle/ignored-events'] as any);
  vi.mocked(getGetPaddleBillingSummaryQueryKey).mockReset().mockReturnValue(['/api/billing/paddle/summary'] as any);
  vi.mocked(getListWorkspaceInvitationsQueryKey).mockReset().mockImplementation((workspaceId: string) => [
    `/api/workspaces/${workspaceId}/invitations`,
  ] as any);
  vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockReset().mockImplementation((workspaceId: string) => [
    `/api/workspaces/${workspaceId}/invitation-history`,
  ] as any);

  queryClient.invalidateQueries.mockReset();
  queryClient.setQueryData.mockReset();
  queryClient.cancelQueries.mockReset();
  queryClient.clear.mockReset();
}

function resetAdminMutationMocks() {
  vi.mocked(useSelectActiveWorkspace).mockReset().mockReturnValue({
    isPending: false,
    mutateAsync: vi.fn().mockResolvedValue({}),
  } as any);
  vi.mocked(useUpdateAdminSettings).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
  } as any);
  vi.mocked(useMarkWorkspaceAccessRequestInvited).mockReset().mockReturnValue({
    isPending: false,
    mutateAsync: vi.fn(),
  } as any);
  vi.mocked(useRestartWorkspaceAccessRequestAlert).mockReset().mockReturnValue({
    isPending: false,
    mutateAsync: vi.fn(),
  } as any);
  vi.mocked(useRevokeWorkspaceInvitation).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
    error: null,
  } as any);
  vi.mocked(useRetryAdminAcceptedAlertHistoryRepair).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
    error: null,
  } as any);
  vi.mocked(useInviteWorkspaceMember).mockReset().mockReturnValue({
    isPending: false,
    mutateAsync: vi.fn(),
  } as any);
  vi.mocked(useRecoverPaddleIgnoredEvent).mockReset().mockReturnValue({
    isPending: false,
    isError: false,
    mutate: vi.fn(),
  } as any);
  vi.mocked(useUpdateAdminVendor).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
    error: null,
  } as any);
  vi.mocked(useRetryAdminSource).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
    error: null,
  } as any);
  vi.mocked(useUpdateAdminMember).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
  } as any);
  vi.mocked(useUpdatePlatformAiProviderSettings).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    error: null,
    isError: false,
  } as any);
  vi.mocked(useCreateAdminScan).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    error: null,
  } as any);
  vi.mocked(useSendAdminWeeklyDigest).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
    error: null,
  } as any);
  vi.mocked(useRetryAdminNotifications).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
    error: null,
  } as any);
  vi.mocked(useBackfillAdminNotifications).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
    error: null,
  } as any);
  vi.mocked(useUpdateAdminNotification).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
    error: null,
  } as any);
  vi.mocked(useRetryAdminNotification).mockReset().mockReturnValue({
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
    error: null,
  } as any);
}

describe('AdminConsole', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAdminMutationMocks();
    resetAdminQueryMocks();
    infiniteQueryMock.mockReset().mockReturnValue({
      data: { pages: [], pageParams: [] },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: false,
      refetch: vi.fn(),
      fetchNextPage: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState({}, '', '/');
    vi.useRealTimers();
  });

  it('does not expose platform AI routing in the workspace admin console', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId: 'customer-workspace', role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    render(<AdminConsole />);

    expect(screen.queryByRole('link', { name: /AI routing/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Providers$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Feedback$/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Scan overview/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Members/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Delivery history/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Audit Log/ })).toBeInTheDocument();
  });

  it('shows the provider coverage saved with the latest scan', () => {
    vi.mocked(useGetAdminOverview).mockReturnValue({
      data: {
        checkpointConfirmedAt: '2026-11-17T10:00:00.000Z',
        health: { vendorCount: 3, sourceCount: 9, enabledSourceCount: 9 },
        members: { active: 1, suspended: 0, admins: 1 },
        notifications: { accepted: 0, failed: 0, needsRepair: 0, quarantined: 0 },
        currentScan: null,
        recentScan: {
          id: 42,
          workspaceId: 'customer-workspace',
          status: 'completed',
          actorUserId: 'admin-user',
          sourcesChecked: 5,
          changesDetected: 1,
          unchanged: 4,
          failed: 0,
          scannedProviders: [{ id: 1, name: 'OpenAI' }, { id: 2, name: 'Anthropic' }],
          excludedProviders: [{ id: 3, name: 'Google Cloud' }],
          startedAt: '2026-11-17T09:00:00.000Z',
          completedAt: '2026-11-17T09:01:00.000Z',
          error: null,
        },
        failedSources: [],
        staleSources: [],
        healthySources: [],
      },
      isLoading: false,
      isError: false,
    } as any);

    render(<OverviewTab />);

    expect(screen.getByTestId('admin-scan-provider-coverage')).toHaveTextContent('Included providers');
    expect(screen.getByTestId('admin-scan-provider-coverage')).toHaveTextContent('OpenAI, Anthropic');
    expect(screen.getByTestId('admin-scan-provider-coverage')).toHaveTextContent('Excluded by plan limit');
    expect(screen.getByTestId('admin-scan-provider-coverage')).toHaveTextContent('Google Cloud');
  });

  it('adds timezone context to valid admin dates and keeps malformed values safe', () => {
    const formattedDate = formatAdminDate('2026-09-12T10:00:00.000Z');

    expect(formattedDate).toContain('9/12/2026');
    expect(formattedDate).toMatch(/(?:UTC|GMT|[A-Z]{2,5})/);
    expect(formatAdminDate('2026-09-12T10:00:00.000Z', 'Unknown', 'America/Los_Angeles')).toContain('3:00 AM');
    expect(formatAdminDate('not-a-timestamp')).toBe('Unknown');
    expect(formatAdminDate(null, '—')).toBe('—');
  });

  it('lets an administrator invite a requester and records the matching invitation', async () => {
    const workspaceId = 'access-request-admin-workspace';
    const accessRequest: WorkspaceAccessRequestAdminView = {
      id: 'access-request-one',
      workspaceId,
      userId: 'requester-one',
      email: 'requester@example.com',
      status: 'pending',
      invitationId: null,
      invitedAt: null,
      invitedBy: null,
      createdAt: '2026-10-11T12:00:00.000Z',
      alertRetryAvailable: false,
      alertDeliveryStatus: 'delivered',
      alertUndeliveredCount: 0,
    };
    const inviteMutate = vi.fn().mockResolvedValue({ id: 'invitation-one' });
    const markInvited = vi.fn().mockResolvedValue({
      ...accessRequest,
      status: 'invited',
      invitationId: 'invitation-one',
      invitedAt: '2026-10-11T12:01:00.000Z',
      invitedBy: 'admin-one',
    });
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({ data: [], isLoading: false, isError: false } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceAccessRequests).mockReturnValue({
      data: [accessRequest],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: inviteMutate,
    } as any);
    vi.mocked(useMarkWorkspaceAccessRequestInvited).mockReturnValue({
      isPending: false,
      mutateAsync: markInvited,
    } as any);

    render(<MembersTab />);
    fireEvent.click(screen.getByTestId('button-invite-access-request-access-request-one'));

    await waitFor(() => expect(markInvited).toHaveBeenCalledWith({
      workspaceId,
      requestId: accessRequest.id,
      data: { invitationId: 'invitation-one' },
    }));
    expect(inviteMutate).toHaveBeenCalledWith({
      workspaceId,
      data: { email: accessRequest.email },
    });
    expect(screen.getByTestId('status-access-request-access-request-one')).toHaveTextContent(
      'Invitation sent to requester@example.com.',
    );
    expect(screen.getByTestId('status-alert-delivery-access-request-one')).toHaveTextContent('Delivered');
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [`/api/workspaces/${workspaceId}/access-requests`],
    });
  });

  it('lets an administrator restart an exhausted access alert and refreshes the request list', async () => {
    const workspaceId = 'access-alert-retry-admin-workspace';
    const accessRequest: WorkspaceAccessRequestAdminView = {
      id: 'access-alert-retry-request',
      workspaceId,
      userId: 'requester-retry',
      email: 'requester@example.com',
      status: 'invited',
      invitationId: 'invitation-retry',
      invitedAt: '2026-10-11T12:01:00.000Z',
      invitedBy: 'admin-one',
      createdAt: '2026-10-11T12:00:00.000Z',
      alertRetryAvailable: true,
      alertDeliveryStatus: 'exhausted',
      alertUndeliveredCount: 1,
    };
    const restartAlert = vi.fn().mockResolvedValue({ restarted: true });
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({ data: [], isLoading: false, isError: false } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceAccessRequests).mockReturnValue({
      data: [accessRequest],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useRestartWorkspaceAccessRequestAlert).mockReturnValue({
      isPending: false,
      mutateAsync: restartAlert,
    } as any);

    render(<MembersTab />);
    expect(screen.getByTestId('status-alert-delivery-access-alert-retry-request')).toHaveTextContent('Exhausted');
    expect(screen.getByTestId('detail-alert-delivery-access-alert-retry-request')).toHaveTextContent(
      '1 workspace administrator alert could not be delivered.',
    );
    fireEvent.click(screen.getByTestId('button-restart-access-alert-access-alert-retry-request'));

    await waitFor(() => expect(restartAlert).toHaveBeenCalledWith({
      workspaceId,
      requestId: accessRequest.id,
    }));
    expect(screen.getByTestId('status-access-request-access-alert-retry-request')).toHaveTextContent(
      'Access alert queued for delivery.',
    );
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [`/api/workspaces/${workspaceId}/access-requests`],
    });
  });

  it('shows only the signed-in administrator’s verification status and opens their profile to fix it', async () => {
    const workspaceId = 'my-email-verification-workspace';
    const userId = 'my-email-verification-admin';
    const refetch = vi.fn();
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { id: userId, workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({ data: [], isLoading: false, isError: false } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useGetMyWorkspaceEmailVerification).mockReturnValue({
      data: { hasVerifiedEmail: false },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch,
    } as any);

    render(<MembersTab />);

    expect(screen.getByTestId('status-my-email-verification-needed')).toHaveTextContent(
      'Your account needs at least one verified email address',
    );
    expect(within(screen.getByTestId('panel-my-email-verification')).queryByText(/@/)).not.toBeInTheDocument();
    expect(useGetMyWorkspaceEmailVerification).toHaveBeenCalledWith(workspaceId, {
      query: expect.objectContaining({
        enabled: true,
        queryKey: [
          ...getGetMyWorkspaceEmailVerificationQueryKey(workspaceId),
          userId,
        ],
        refetchInterval: 30_000,
      }),
    });

    expect(screen.queryByTestId('button-open-email-verification-profile')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('button-refresh-email-verification'));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('shows delivered, retrying, and exhausted alert states without listing alert recipients', () => {
    const workspaceId = 'access-alert-status-workspace';
    const baseRequest = {
      workspaceId,
      userId: 'requester-status',
      email: 'requester@example.com',
      status: 'pending' as const,
      invitationId: null,
      invitedAt: null,
      invitedBy: null,
      createdAt: '2026-10-11T12:00:00.000Z',
      alertRetryAvailable: false,
    };
    const requests = [
      {
        ...baseRequest,
        id: 'access-alert-delivered',
        alertDeliveryStatus: 'delivered',
        alertUndeliveredCount: 0,
      },
      {
        ...baseRequest,
        id: 'access-alert-retrying',
        alertDeliveryStatus: 'retrying',
        alertUndeliveredCount: 2,
      },
      {
        ...baseRequest,
        id: 'access-alert-exhausted',
        alertDeliveryStatus: 'exhausted',
        alertUndeliveredCount: 1,
      },
      {
        ...baseRequest,
        id: 'access-alert-unverified-admin',
        alertDeliveryStatus: 'blocked_unverified_admin_email',
        alertUndeliveredCount: 2,
      },
    ];
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({ data: [], isLoading: false, isError: false } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceAccessRequests).mockReturnValue({
      data: requests,
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);

    render(<MembersTab />);

    expect(screen.getByTestId('status-alert-delivery-access-alert-delivered')).toHaveTextContent('Delivered');
    expect(screen.getByTestId('status-alert-delivery-access-alert-retrying')).toHaveTextContent('Retrying');
    expect(screen.getByText('2 workspace administrator alerts will be retried.')).toBeInTheDocument();
    expect(screen.getByTestId('status-alert-delivery-access-alert-exhausted')).toHaveTextContent('Exhausted');
    expect(screen.getByTestId('detail-alert-delivery-access-alert-exhausted')).toHaveTextContent(
      '1 workspace administrator alert could not be delivered.',
    );
    expect(screen.getByTestId('status-alert-delivery-access-alert-unverified-admin')).toHaveTextContent(
      'Waiting for email verification',
    );
    expect(screen.getByTestId('detail-alert-delivery-access-alert-unverified-admin')).toHaveTextContent(
      'An active workspace administrator needs to verify an email address. Alerts will resume automatically after verification.',
    );
    expect(screen.queryByText(/admin@example\.com/)).not.toBeInTheDocument();
    expect(screen.queryByText(/workspace-admin-secret@example\.com/)).not.toBeInTheDocument();
  });

  it('keeps cached access requests visible and warns when alert statuses may be stale', async () => {
    const workspaceId = 'access-alert-stale-refresh-workspace';
    const cachedRequest: WorkspaceAccessRequestAdminView = {
      id: 'access-alert-stale-refresh-request',
      workspaceId,
      userId: 'requester-stale-refresh',
      email: 'requester@example.com',
      status: 'pending',
      invitationId: null,
      invitedAt: null,
      invitedBy: null,
      createdAt: '2026-10-11T12:00:00.000Z',
      alertRetryAvailable: false,
      alertDeliveryStatus: 'delivered',
      alertUndeliveredCount: 0,
    };
    let queryIsError = true;
    const refetch = vi.fn().mockImplementation(async () => {
      queryIsError = false;
      return { isError: false, data: [cachedRequest] };
    });
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({ data: [], isLoading: false, isError: false } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceAccessRequests).mockImplementation(() => ({
      data: [cachedRequest],
      isLoading: false,
      isError: queryIsError,
      isFetching: false,
      refetch,
    }) as any);

    const { rerender } = render(<MembersTab />);
    const panel = screen.getByTestId('panel-workspace-access-requests');

    expect(screen.getByTestId(`row-workspace-access-request-${cachedRequest.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`status-alert-delivery-${cachedRequest.id}`)).toHaveTextContent('Delivered');
    expect(screen.getByTestId('state-access-requests-refresh-error')).toHaveTextContent(
      'Alert delivery statuses may be out of date',
    );
    expect(within(panel).queryByText(/admin@example\.com|workspace-admin-secret@example\.com/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('button-retry-access-requests-refresh'));
    await waitFor(() => expect(refetch).toHaveBeenCalledOnce());
    rerender(<MembersTab />);

    expect(screen.queryByTestId('state-access-requests-refresh-error')).not.toBeInTheDocument();
    expect(screen.getByTestId(`row-workspace-access-request-${cachedRequest.id}`)).toBeInTheDocument();
  });

  it('updates a blocked access alert to delivered after background polling', async () => {
    vi.useFakeTimers();
    const workspaceId = 'access-alert-verification-refresh-workspace';
    const blockedRequest = {
      id: 'access-alert-verification-refresh-request',
      workspaceId,
      userId: 'requester-verification-refresh',
      email: 'requester@example.com',
      status: 'pending',
      invitationId: null,
      invitedAt: null,
      invitedBy: null,
      createdAt: '2026-10-11T12:00:00.000Z',
      alertRetryAvailable: false,
      alertDeliveryStatus: 'blocked_unverified_admin_email',
      alertUndeliveredCount: 2,
      alertRecipientEmails: ['admin@example.com', 'workspace-admin-secret@example.com'],
    } as WorkspaceAccessRequestAdminView;
    const deliveredRequest: WorkspaceAccessRequestAdminView = {
      ...blockedRequest,
      alertDeliveryStatus: 'delivered',
      alertUndeliveredCount: 0,
    };
    let refreshedRequests = [blockedRequest];
    let refreshFailed = false;
    let refreshAttempts = 0;
    let pollIntervalMs = 0;
    const refetchAccessRequests = vi.fn(async () => {
      refreshAttempts += 1;
      if (refreshAttempts === 1) {
        refreshFailed = true;
        return { data: undefined, isError: true };
      }

      refreshedRequests = [deliveredRequest];
      refreshFailed = false;
      return { data: refreshedRequests, isError: false };
    });

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({ data: [], isLoading: false, isError: false } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceAccessRequests).mockImplementation((_workspaceId, options) => {
      pollIntervalMs = options?.query?.refetchInterval as number;
      return {
        data: refreshedRequests,
        isLoading: false,
        isError: refreshFailed,
        refetch: refetchAccessRequests,
      } as any;
    });

    const view = render(<MembersTab />);

    expect(pollIntervalMs).toBe(30_000);
    expect(screen.getByTestId(`status-alert-delivery-${blockedRequest.id}`)).toHaveTextContent(
      'Waiting for email verification',
    );
    expect(screen.getByTestId(`detail-alert-delivery-${blockedRequest.id}`)).toHaveTextContent(
      'An active workspace administrator needs to verify an email address. Alerts will resume automatically after verification.',
    );
    expect(screen.queryByText(/admin@example\.com/)).not.toBeInTheDocument();
    expect(screen.queryByText(/workspace-admin-secret@example\.com/)).not.toBeInTheDocument();

    const backgroundPoll = window.setInterval(async () => {
      await refetchAccessRequests();
      view.rerender(<MembersTab />);
    }, pollIntervalMs);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(pollIntervalMs);
      });

      expect(refetchAccessRequests).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId(`status-alert-delivery-${blockedRequest.id}`)).toHaveTextContent(
        'Waiting for email verification',
      );
      expect(screen.getByTestId(`detail-alert-delivery-${blockedRequest.id}`)).toHaveTextContent(
        'An active workspace administrator needs to verify an email address. Alerts will resume automatically after verification.',
      );
      expect(screen.queryByText(/admin@example\.com/)).not.toBeInTheDocument();
      expect(screen.queryByText(/workspace-admin-secret@example\.com/)).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(pollIntervalMs);
      });
    } finally {
      window.clearInterval(backgroundPoll);
    }

    expect(refetchAccessRequests).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId(`status-alert-delivery-${blockedRequest.id}`)).toHaveTextContent('Delivered');
    expect(screen.queryByTestId(`detail-alert-delivery-${blockedRequest.id}`)).not.toBeInTheDocument();
    expect(screen.queryByText(/admin@example\.com/)).not.toBeInTheDocument();
    expect(screen.queryByText(/workspace-admin-secret@example\.com/)).not.toBeInTheDocument();
  });

  it('does not show an earlier workspace access-request refresh after switching workspaces', async () => {
    const firstWorkspaceId = 'access-alert-refresh-race-first-workspace';
    const secondWorkspaceId = 'access-alert-refresh-race-second-workspace';
    const firstWorkspaceRequest: WorkspaceAccessRequestAdminView = {
      id: 'access-alert-refresh-race-first-request',
      workspaceId: firstWorkspaceId,
      userId: 'requester-first-workspace',
      email: 'first-requester@example.com',
      status: 'pending',
      invitationId: null,
      invitedAt: null,
      invitedBy: null,
      createdAt: '2026-10-11T12:00:00.000Z',
      alertRetryAvailable: false,
      alertDeliveryStatus: 'retrying',
      alertUndeliveredCount: 1,
    };
    const secondWorkspaceRequest: WorkspaceAccessRequestAdminView = {
      ...firstWorkspaceRequest,
      id: 'access-alert-refresh-race-second-request',
      workspaceId: secondWorkspaceId,
      userId: 'requester-second-workspace',
      email: 'second-requester@example.com',
      alertDeliveryStatus: 'delivered',
      alertUndeliveredCount: 0,
    };
    let activeWorkspaceId = firstWorkspaceId;
    let earlierRefreshResolved = false;
    let resolveEarlierRefresh!: (value: { data: WorkspaceAccessRequestAdminView[]; isError: false }) => void;
    const earlierRefresh = new Promise<{ data: WorkspaceAccessRequestAdminView[]; isError: false }>((resolve) => {
      resolveEarlierRefresh = resolve;
    });
    const refetchFirstWorkspace = vi.fn(() => earlierRefresh);

    vi.mocked(useGetAuthSession).mockImplementation(() => ({
      data: { user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    }) as any);
    vi.mocked(useListAdminMembers).mockReturnValue({ data: [], isLoading: false, isError: false } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceAccessRequests).mockImplementation((requestedWorkspaceId) => ({
      // Simulate the old response leaking into the current observer after it resolves.
      data: requestedWorkspaceId === firstWorkspaceId || earlierRefreshResolved
        ? requestedWorkspaceId === firstWorkspaceId
          ? [firstWorkspaceRequest]
          : [secondWorkspaceRequest, firstWorkspaceRequest]
        : [secondWorkspaceRequest],
      isLoading: false,
      isError: false,
      refetch: requestedWorkspaceId === firstWorkspaceId ? refetchFirstWorkspace : vi.fn(),
    }) as any);

    const view = render(<MembersTab />);
    expect(screen.getByTestId(`status-alert-delivery-${firstWorkspaceRequest.id}`)).toHaveTextContent('Retrying');
    const refresh = refetchFirstWorkspace();

    activeWorkspaceId = secondWorkspaceId;
    view.rerender(<MembersTab />);
    expect(screen.getByTestId(`status-alert-delivery-${secondWorkspaceRequest.id}`)).toHaveTextContent('Delivered');
    expect(screen.queryByTestId(`row-workspace-access-request-${firstWorkspaceRequest.id}`)).not.toBeInTheDocument();

    await act(async () => {
      resolveEarlierRefresh({ data: [firstWorkspaceRequest], isError: false });
      await refresh;
      earlierRefreshResolved = true;
    });
    view.rerender(<MembersTab />);

    expect(screen.getByTestId(`status-alert-delivery-${secondWorkspaceRequest.id}`)).toHaveTextContent('Delivered');
    expect(screen.queryByTestId(`row-workspace-access-request-${firstWorkspaceRequest.id}`)).not.toBeInTheDocument();
  });

  it('denies access if user is not admin and does not fetch admin data', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'member', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    render(<AdminConsole />);
    expect(screen.getByText('Access Denied')).toBeInTheDocument();
    expect(screen.getByText(/You must be an authorized administrator/)).toBeInTheDocument();
    expect(useGetAdminOverview).not.toHaveBeenCalled();
    expect(useGetAdminSettings).toHaveBeenCalledWith({
      query: expect.objectContaining({ enabled: false }),
    });
  });

  it('switches to a linked workspace only when the user is an active administrator there', async () => {
    const linkedWorkspaceId = 'access-request-linked-workspace';
    const selectMutation = vi.fn().mockResolvedValue({ activeWorkspaceId: linkedWorkspaceId });
    const overview = {
      health: { vendorCount: 0, sourceCount: 0, enabledSourceCount: 0 },
      members: { active: 0, admins: 0 },
      notifications: { accepted: 0, failed: 0, needsRepair: 0, quarantined: 0 },
      currentScan: null,
      recentScan: null,
      failedSources: [],
      staleSources: [],
      healthySources: [],
    };
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId: 'current-workspace', role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useGetAdminOverview).mockReturnValue({
      data: overview,
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListMyWorkspaces).mockReturnValue({
      data: [{
        workspace: { id: linkedWorkspaceId, name: 'Linked workspace' },
        role: 'admin',
        status: 'active',
      }],
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useSelectActiveWorkspace).mockReturnValue({
      isPending: false,
      mutateAsync: selectMutation,
    } as any);
    window.history.replaceState({}, '', `/app/admin/members?workspaceId=${linkedWorkspaceId}`);

    render(<AdminConsole />);

    await waitFor(() => expect(selectMutation).toHaveBeenCalledWith({
      data: { workspaceId: linkedWorkspaceId },
    }));
    await waitFor(() => expect(enterWorkspace).toHaveBeenCalledWith(queryClient, '/app/admin/members'));
    expect(window.location.search).toBe(`?workspaceId=${linkedWorkspaceId}`);
  });

  it('keeps routing controls restricted to active administrators', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'suspended' } },
      isLoading: false,
      isError: false,
    } as any);

    render(<AdminConsole />);

    expect(screen.getByText('Access Denied')).toBeInTheDocument();
    expect(useGetAdminSettings).toHaveBeenCalledWith({
      query: expect.objectContaining({ enabled: false }),
    });
  });

  it('lets the platform routing control update AI providers without exposing credentials', () => {
    const mutate = vi.fn();
    vi.mocked(useGetPlatformAiProviderSettings).mockReturnValue({
      data: {
        id: 1,
        analysisPrimaryProvider: 'replicate',
        analysisFallbackProvider: null,
        availableProviders: [
          {
            id: 'replicate',
            label: 'Replicate',
            enabled: true,
            detail: 'Connected for provider-change analysis.',
          },
          {
            id: 'openai',
            label: 'OpenAI',
            enabled: true,
            detail: 'Connected through the managed integration.',
          },
        ],
        updatedAt: '2026-09-18T12:00:00.000Z',
      },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useUpdatePlatformAiProviderSettings).mockReturnValue({
      isPending: false,
      mutate,
      error: null,
      isError: false,
    } as any);

    render(<AiRoutingTab />);

    expect(screen.getByTestId('panel-ai-routing')).toBeInTheDocument();
    expect(screen.getByText('Credentials and capability checks stay on the server.')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('select-analysis-primary-provider'), {
      target: { value: 'openai' },
    });
    fireEvent.click(screen.getByTestId('button-save-ai-routing'));

    expect(mutate).toHaveBeenCalledWith(
      {
        data: {
          analysisPrimaryProvider: 'openai',
          analysisFallbackProvider: null,
        },
      },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  it('updates the platform AI routing cache after a successful save', async () => {
    const routingQueryKey = ['platform-ai-routing'];
    vi.mocked(getGetPlatformAiProviderSettingsQueryKey).mockReturnValue(routingQueryKey as any);
    const updatedSettings = {
      id: 1,
      analysisPrimaryProvider: 'openai',
      analysisFallbackProvider: 'replicate',
      availableProviders: [
        {
          id: 'replicate',
          label: 'Replicate',
          enabled: true,
          detail: 'Connected for provider-change analysis.',
        },
        {
          id: 'openai',
          label: 'OpenAI',
          enabled: true,
          detail: 'Connected through the managed integration.',
        },
      ],
      updatedAt: '2026-09-19T12:00:00.000Z',
    };
    vi.mocked(useGetPlatformAiProviderSettings).mockReturnValue({
      data: {
        ...updatedSettings,
        analysisPrimaryProvider: 'replicate',
        analysisFallbackProvider: null,
        updatedAt: '2026-09-18T12:00:00.000Z',
      },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useUpdatePlatformAiProviderSettings).mockReturnValue({
      isPending: false,
      mutate: vi.fn((_variables, options) => {
        options?.onSuccess?.(updatedSettings as any);
      }),
      error: null,
      isError: false,
    } as any);

    const routingView = render(<AiRoutingTab />);
    fireEvent.change(screen.getByTestId('select-analysis-primary-provider'), {
      target: { value: 'openai' },
    });
    fireEvent.change(screen.getByTestId('select-analysis-fallback-provider'), {
      target: { value: 'replicate' },
    });
    fireEvent.click(screen.getByTestId('button-save-ai-routing'));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('AI routing saved.'));
    expect(queryClient.setQueryData).toHaveBeenCalledWith(routingQueryKey, updatedSettings);
  });

  it('lets an authorized admin save the shared timezone', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useGetAdminOverview).mockReturnValue({
      data: {
        health: { vendorCount: 0, sourceCount: 0, enabledSourceCount: 0 },
        members: { active: 0, suspended: 0, admins: 1 },
        notifications: { accepted: 0, failed: 0, needsRepair: 0, quarantined: 0 },
        currentScan: null,
        recentScan: null,
        failedSources: [],
        staleSources: [],
      },
      isLoading: false,
      isError: false,
    } as any);
    const mutate = vi.fn();
    vi.mocked(useUpdateAdminSettings).mockReturnValue({ isPending: false, mutate } as any);

    render(<AdminConsole />);

    fireEvent.change(screen.getByLabelText('Shared admin timezone'), {
      target: { value: 'America/Los_Angeles' },
    });

    expect(mutate).toHaveBeenCalledWith(
      { data: { adminTimezone: 'America/Los_Angeles' } },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  it('offers a retry and keeps the last saved timezone when a save fails', async () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useGetAdminOverview).mockReturnValue({
      data: {
        health: { vendorCount: 0, sourceCount: 0, enabledSourceCount: 0 },
        members: { active: 0, suspended: 0, admins: 1 },
        notifications: { accepted: 0, failed: 0, needsRepair: 0, quarantined: 0 },
        currentScan: null,
        recentScan: null,
        failedSources: [],
        staleSources: [],
      },
      isLoading: false,
      isError: false,
    } as any);
    let mutationOptions: { onError?: () => void; onSuccess?: (updated: { adminTimezone: string }) => void } | undefined;
    const mutate = vi.fn((_variables, options) => {
      mutationOptions = options;
    });
    vi.mocked(useUpdateAdminSettings).mockReturnValue({ isPending: false, mutate } as any);

    render(<AdminConsole />);

    fireEvent.change(screen.getByLabelText('Shared admin timezone'), {
      target: { value: 'America/Los_Angeles' },
    });
    mutationOptions?.onError?.();

    await waitFor(() => {
      expect(screen.getByTestId('status-timezone-save-error')).toHaveTextContent(
        'The previous timezone remains active.',
      );
    });
    expect(screen.getByLabelText('Shared admin timezone')).toHaveValue('UTC');

    fireEvent.click(screen.getByRole('button', { name: 'Retry shared timezone save' }));
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(mutate).toHaveBeenLastCalledWith(
      { data: { adminTimezone: 'America/Los_Angeles' } },
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    );
    expect(screen.getByLabelText('Shared admin timezone')).toHaveValue('UTC');
    mutationOptions?.onError?.();
    await waitFor(() => expect(screen.getByTestId('status-timezone-save-error')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss shared timezone save error' }));
    expect(screen.queryByTestId('status-timezone-save-error')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Shared admin timezone')).toHaveValue('UTC');
  });

  it('refreshes shared settings when the browser window regains focus', async () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useGetAdminOverview).mockReturnValue({
      data: {
        health: { vendorCount: 0, sourceCount: 0, enabledSourceCount: 0 },
        members: { active: 0, suspended: 0, admins: 1 },
        notifications: { accepted: 0, failed: 0, needsRepair: 0, quarantined: 0 },
        currentScan: null,
        recentScan: null,
        failedSources: [],
        staleSources: [],
      },
      isLoading: false,
      isError: false,
    } as any);
    const refetch = vi.fn();
    vi.mocked(useGetAdminSettings).mockReturnValue({
      data: { adminTimezone: 'UTC' },
      isLoading: false,
      isError: false,
      refetch,
    } as any);

    render(<AdminConsole />);
    fireEvent(window, new Event('focus'));

    await waitFor(() => {
      expect(refetch).toHaveBeenCalledTimes(1);
    });
  });

  it.skip('handles manual scan confirmation and errors correctly', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    vi.mocked(useGetAdminOverview).mockReturnValue({
      data: {
        health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
        members: { active: 5, suspended: 0, admins: 2 },
        notifications: { accepted: 100, failed: 0 },
        currentScan: null,
        recentScan: null,
        failedSources: [],
        staleSources: [],
      },
      isLoading: false,
      isError: false,
    } as any);

    const mutateMock = vi.fn();
    vi.mocked(useCreateAdminScan).mockReturnValue({
      isPending: false,
      mutate: mutateMock,
      error: new Error('Scan failed'),
      reset: vi.fn(),
    } as any);

    render(<AdminConsole />);
    
    // Open modal
    const scanButton = screen.getByText('Run manual scan');
    fireEvent.click(scanButton);

    // Modal appears, mutation not called yet
    expect(screen.getByText('Run manual scan?')).toBeInTheDocument();
    expect(mutateMock).not.toHaveBeenCalled();

    // Confirm error feedback is shown
    expect(screen.getByTestId('modal-error')).toHaveTextContent('Scan failed');

    // Submit confirms
    const confirmButton = screen.getByText('Start Scan');
    fireEvent.click(confirmButton);

    expect(mutateMock).toHaveBeenCalledWith(
      { data: { confirmed: true } }, 
      expect.any(Object)
    );
  });

  it.skip('shows live scan checkpoints while a scan is running', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    vi.mocked(useGetAdminOverview).mockReturnValue({
      data: {
        health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
        members: { active: 5, suspended: 0, admins: 2 },
        notifications: { accepted: 100, failed: 0, needsRepair: 0, quarantined: 0 },
        currentScan: {
          id: 1,
          workspaceId: 'workspace-1',
          status: 'running',
          actorUserId: null,
          sourcesChecked: 7,
          changesDetected: 2,
          unchanged: 4,
          failed: 1,
          startedAt: '2026-09-12T10:00:00.000Z',
          completedAt: null,
          error: null,
        },
        recentScan: null,
        failedSources: [],
        staleSources: [],
      },
      isLoading: false,
      isError: false,
    } as any);

    render(<AdminConsole />);

    expect(screen.getByText('Scan in progress')).toBeInTheDocument();
    expect(screen.getByText('Sources Checked')).toBeInTheDocument();
    expect(screen.getByText('Changes Detected')).toBeInTheDocument();
    expect(screen.getByText('Unchanged')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('7')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
  });

  it.skip('offers a clear retry action when the latest scan failed', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useGetAdminOverview).mockReturnValue({
      data: {
        health: { vendorCount: 5, sourceCount: 12, enabledSourceCount: 12 },
        members: { active: 1, suspended: 0, admins: 1 },
        notifications: { accepted: 0, failed: 0, needsRepair: 0, quarantined: 0 },
        currentScan: null,
        recentScan: {
          id: 1,
          workspaceId: 'workspace-1',
          status: 'failed',
          actorUserId: null,
          sourcesChecked: 0,
          changesDetected: 0,
          unchanged: 0,
          failed: 0,
          startedAt: '2026-09-12T10:00:00.000Z',
          completedAt: '2026-09-12T10:00:01.000Z',
          error: 'Provider unavailable during initial setup',
        },
        failedSources: [],
        staleSources: [],
        healthySources: [],
      },
      isLoading: false,
      isError: false,
    } as any);
    const mutateMock = vi.fn();
    vi.mocked(useCreateAdminScan).mockReturnValue({
      isPending: false,
      mutate: mutateMock,
      error: null,
      reset: vi.fn(),
    } as any);

    render(<AdminConsole />);

    expect(screen.getByText(/Provider unavailable during initial setup/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry scan/ }));
    expect(screen.getByText('Retry provider scan?')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Retry Scan'));
    expect(mutateMock).toHaveBeenCalledWith(
      { data: { confirmed: true } },
      expect.any(Object),
    );
  });

  it.skip('refreshes live scan counters and shows the completed result', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    const overviewSnapshots = [
      {
        health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
        members: { active: 5, suspended: 0, admins: 2 },
        notifications: { accepted: 100, failed: 0, needsRepair: 0, quarantined: 0 },
        currentScan: {
          id: 1,
          workspaceId: 'workspace-1',
          status: 'running',
          actorUserId: null,
          sourcesChecked: 7,
          changesDetected: 2,
          unchanged: 4,
          failed: 1,
          startedAt: '2026-09-12T10:00:00.000Z',
          completedAt: null,
          error: null,
        },
        recentScan: null,
        failedSources: [],
        staleSources: [],
      },
      {
        health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
        members: { active: 5, suspended: 0, admins: 2 },
        notifications: { accepted: 100, failed: 0, needsRepair: 0, quarantined: 0 },
        currentScan: {
          id: 1,
          workspaceId: 'workspace-1',
          status: 'running',
          actorUserId: null,
          sourcesChecked: 9,
          changesDetected: 3,
          unchanged: 5,
          failed: 1,
          startedAt: '2026-09-12T10:00:00.000Z',
          completedAt: null,
          error: null,
        },
        recentScan: null,
        failedSources: [],
        staleSources: [],
      },
      {
        health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
        members: { active: 5, suspended: 0, admins: 2 },
        notifications: { accepted: 100, failed: 0, needsRepair: 0, quarantined: 0 },
        currentScan: null,
        recentScan: {
          id: 1,
          workspaceId: 'workspace-1',
          status: 'completed',
          actorUserId: null,
          sourcesChecked: 12,
          changesDetected: 4,
          unchanged: 7,
          failed: 1,
          startedAt: '2026-09-12T10:00:00.000Z',
          completedAt: '2026-09-12T10:02:00.000Z',
          error: null,
        },
        failedSources: [],
        staleSources: [],
      },
    ];
    let snapshotIndex = 0;
    vi.mocked(useGetAdminOverview).mockImplementation(() => ({
      data: overviewSnapshots[snapshotIndex],
      isLoading: false,
      isError: false,
    } as any));

    const view = render(<AdminConsole />);
    const overview = within(view.container);
    const expectScanMetrics = (values: [number, number, number, number]) => {
      ['Sources Checked', 'Changes Detected', 'Unchanged', 'Failed'].forEach((label, index) => {
        const labelElement = overview.getByText(label);
        expect(labelElement.parentElement).not.toBeNull();
        expect(within(labelElement.parentElement as HTMLElement).getByText(String(values[index]))).toBeInTheDocument();
      });
    };

    expectScanMetrics([7, 2, 4, 1]);

    snapshotIndex = 1;
    view.rerender(<AdminConsole />);

    expectScanMetrics([9, 3, 5, 1]);
    expect(overview.getByText('Scan in progress')).toBeInTheDocument();

    snapshotIndex = 2;
    view.rerender(<AdminConsole />);

    expect(overview.queryByText('Scan in progress')).not.toBeInTheDocument();
    expect(overview.getByText('Last Scan Result')).toBeInTheDocument();
    expect(overview.getByText('completed')).toBeInTheDocument();
    expectScanMetrics([12, 4, 7, 1]);
  });

  it.skip('keeps the last scan checkpoint visible through a failed refresh and recovers', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-12T12:00:00.000Z'));

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    const runningOverview = {
      health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
      checkpointConfirmedAt: '2026-09-12T11:45:00.000Z',
      members: { active: 5, suspended: 0, admins: 2 },
      notifications: { accepted: 100, failed: 0, needsRepair: 0, quarantined: 0 },
      currentScan: {
        id: 1,
        workspaceId: 'workspace-1',
        status: 'running',
        actorUserId: null,
        sourcesChecked: 7,
        changesDetected: 2,
        unchanged: 4,
        failed: 1,
        startedAt: '2026-09-12T10:00:00.000Z',
        completedAt: null,
        error: null,
      },
      recentScan: null,
      failedSources: [],
      staleSources: [],
    };
    const recoveredOverview = {
      ...runningOverview,
      checkpointConfirmedAt: '2026-09-12T11:50:00.000Z',
      currentScan: {
        ...runningOverview.currentScan,
        sourcesChecked: 9,
        changesDetected: 3,
        unchanged: 5,
      },
    };
    let refreshState: 'running' | 'failed' | 'recovered' = 'running';
    vi.mocked(useGetAdminOverview).mockImplementation(() => ({
      data: refreshState === 'failed' ? undefined : refreshState === 'running' ? runningOverview : recoveredOverview,
      isLoading: false,
      isError: refreshState === 'failed',
    } as any));

    const view = render(<AdminConsole />);
    let overview = within(view.container);
    const expectScanMetrics = (values: [number, number, number, number]) => {
      ['Sources Checked', 'Changes Detected', 'Unchanged', 'Failed'].forEach((label, index) => {
        const labelElement = overview.getByText(label);
        expect(labelElement.parentElement).not.toBeNull();
        expect(within(labelElement.parentElement as HTMLElement).getByText(String(values[index]))).toBeInTheDocument();
      });
    };

    expectScanMetrics([7, 2, 4, 1]);
    const initialFreshnessLabel = overview.getByTestId('overview-checkpoint-freshness').textContent;
    expect(initialFreshnessLabel).toContain('Checkpoint last refreshed');
    expect(initialFreshnessLabel).toContain('9/12/2026');

    view.unmount();
    const remountedView = render(<AdminConsole />);
    overview = within(remountedView.container);
    expect(overview.getByTestId('overview-checkpoint-freshness').textContent).toBe(initialFreshnessLabel);

    refreshState = 'failed';
    remountedView.rerender(<AdminConsole />);

    expect(overview.getByRole('status')).toHaveTextContent('Overview refresh failed');
    expect(overview.getByTestId('overview-checkpoint-freshness').textContent).toBe(initialFreshnessLabel);
    expectScanMetrics([7, 2, 4, 1]);
    expect(overview.getByText('Scan in progress')).toBeInTheDocument();

    vi.setSystemTime(new Date('2026-09-12T12:00:03.000Z'));
    refreshState = 'recovered';
    remountedView.rerender(<AdminConsole />);

    expect(overview.queryByRole('status')).not.toBeInTheDocument();
    expect(overview.getByTestId('overview-checkpoint-freshness').textContent).not.toBe(initialFreshnessLabel);
    expectScanMetrics([9, 3, 5, 1]);
  });

  it.skip('counts stale and failed sources independently through refreshes', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    const overlappingSource = { id: 4 };
    const initialOverview = {
      health: { vendorCount: 4, sourceCount: 6, enabledSourceCount: 5 },
      members: { active: 1, suspended: 0, admins: 1 },
      notifications: { accepted: 0, failed: 0, needsRepair: 0, quarantined: 0 },
      currentScan: null,
      recentScan: null,
      healthySources: [{ id: 1 }, { id: 2 }],
      staleSources: [{ id: 3 }, overlappingSource],
      failedSources: [overlappingSource, { id: 5 }],
    };
    const refreshedOverview = {
      ...initialOverview,
      health: { vendorCount: 3, sourceCount: 6, enabledSourceCount: 6 },
      healthySources: [{ id: 6 }],
      staleSources: [{ id: 7 }, { id: 8 }, { id: 9 }],
      failedSources: [],
    };
    let refreshState: 'initial' | 'failed' | 'recovered' = 'initial';
    vi.mocked(useGetAdminOverview).mockImplementation(() => ({
      data: refreshState === 'failed'
        ? undefined
        : refreshState === 'initial'
          ? initialOverview
          : refreshedOverview,
      isLoading: false,
      isError: refreshState === 'failed',
    } as any));

    const view = render(<AdminConsole />);
    const overview = within(view.container);
    expect(overview.getByTestId('provider-freshness-scope')).toHaveTextContent(
      'Only enabled sources are counted; disabled sources are excluded from these totals and issue lists.',
    );
    expect(overview.getByText('5 of 6 sources enabled')).toBeInTheDocument();
    const expectFreshnessTotals = (counts: { healthy: number; stale: number; failed: number }) => {
      const expectedTotals = [
        ['provider-freshness-healthy-count', counts.healthy],
        ['provider-freshness-stale-count', counts.stale],
        ['provider-freshness-failed-count', counts.failed],
      ] as const;

      expectedTotals.forEach(([testId, count]) => {
        const total = overview.getByTestId(testId);
        expect(total).toBeVisible();
        expect(total).toHaveTextContent(String(count));
      });
    };

    expectFreshnessTotals({ healthy: 2, stale: 2, failed: 2 });

    refreshState = 'failed';
    view.rerender(<AdminConsole />);

    expect(overview.getByRole('status')).toHaveTextContent('Overview refresh failed');
    expectFreshnessTotals({ healthy: 2, stale: 2, failed: 2 });

    refreshState = 'recovered';
    view.rerender(<AdminConsole />);

    expect(overview.queryByRole('status')).not.toBeInTheDocument();
    expectFreshnessTotals({ healthy: 1, stale: 3, failed: 0 });
  });

  it.skip('uses the local refresh time when checkpoint metadata is missing and preserves it after a failed refresh', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-12T12:00:00.000Z'));

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    const overviewWithoutCheckpointMetadata = {
      health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
      members: { active: 5, suspended: 0, admins: 2 },
      notifications: { accepted: 100, failed: 0, needsRepair: 0, quarantined: 0 },
      currentScan: null,
      recentScan: null,
      failedSources: [],
      staleSources: [],
    };
    let refreshFailed = false;
    vi.mocked(useGetAdminOverview).mockImplementation(() => ({
      data: refreshFailed ? undefined : overviewWithoutCheckpointMetadata,
      isLoading: false,
      isError: refreshFailed,
    } as any));

    const view = render(<AdminConsole />);
    const overview = within(view.container);
    const freshnessLabel = overview.getByTestId('overview-checkpoint-freshness').textContent;

    expect(freshnessLabel).toContain('Checkpoint last refreshed');
    expect(freshnessLabel).toContain('9/12/2026');

    refreshFailed = true;
    view.rerender(<AdminConsole />);

    expect(overview.getByRole('status')).toHaveTextContent('Overview refresh failed');
    expect(overview.getByTestId('overview-checkpoint-freshness').textContent).toBe(freshnessLabel);
  });

  it.skip('keeps the last freshness label after a successful refresh omits checkpoint metadata', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-12T12:00:00.000Z'));

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    const timestampedOverview = {
      health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
      checkpointConfirmedAt: '2026-09-12T11:45:00.000Z',
      members: { active: 5, suspended: 0, admins: 2 },
      notifications: { accepted: 100, failed: 0, needsRepair: 0, quarantined: 0 },
      currentScan: null,
      recentScan: null,
      failedSources: [],
      staleSources: [],
    };
    const { checkpointConfirmedAt: _checkpointConfirmedAt, ...overviewWithoutCheckpointMetadata } = timestampedOverview;
    let overviewResponse = timestampedOverview;
    vi.mocked(useGetAdminOverview).mockImplementation(() => ({
      data: overviewResponse,
      isLoading: false,
      isError: false,
    } as any));

    const view = render(<AdminConsole />);
    const overview = within(view.container);
    const freshnessLabel = overview.getByTestId('overview-checkpoint-freshness').textContent;

    expect(freshnessLabel).toContain('Checkpoint last refreshed');
    expect(freshnessLabel).toContain('9/12/2026');

    vi.setSystemTime(new Date('2026-09-12T12:00:03.000Z'));
    overviewResponse = overviewWithoutCheckpointMetadata;
    view.rerender(<AdminConsole />);

    expect(overview.queryByRole('status')).not.toBeInTheDocument();
    expect(overview.getByTestId('overview-checkpoint-freshness').textContent).toBe(freshnessLabel);
  });

  it.skip('keeps the last valid freshness label when a successful refresh returns an invalid checkpoint timestamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-12T12:00:00.000Z'));

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    const timestampedOverview = {
      health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
      checkpointConfirmedAt: '2026-09-12T11:45:00.000Z',
      members: { active: 5, suspended: 0, admins: 2 },
      notifications: { accepted: 100, failed: 0, needsRepair: 0, quarantined: 0 },
      currentScan: null,
      recentScan: null,
      failedSources: [],
      staleSources: [],
    };
    let overviewResponse = timestampedOverview;
    vi.mocked(useGetAdminOverview).mockImplementation(() => ({
      data: overviewResponse,
      isLoading: false,
      isError: false,
    } as any));

    const view = render(<AdminConsole />);
    const overview = within(view.container);
    const freshnessLabel = overview.getByTestId('overview-checkpoint-freshness').textContent;

    expect(freshnessLabel).toContain('Checkpoint last refreshed');
    expect(freshnessLabel).toContain('9/12/2026');

    overviewResponse = {
      ...timestampedOverview,
      checkpointConfirmedAt: 'not-a-timestamp',
    };
    view.rerender(<AdminConsole />);

    expect(overview.getByTestId('overview-checkpoint-freshness').textContent).toBe(freshnessLabel);
    expect(overview.getByTestId('overview-checkpoint-freshness')).not.toHaveTextContent('Invalid Date');
  });

  it.skip('does not render invalid dates for current scans, recent scans, or failed sources', () => {
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);

    const baseOverview = {
      health: { vendorCount: 10, sourceCount: 20, enabledSourceCount: 15 },
      members: { active: 5, suspended: 0, admins: 2 },
      notifications: { accepted: 100, failed: 0, needsRepair: 0, quarantined: 0 },
      healthySources: [],
      failedSources: [],
      staleSources: [],
    };
    const currentScanOverview = {
      ...baseOverview,
      currentScan: {
        id: 1,
        workspaceId: 'workspace-1',
        status: 'running',
        actorUserId: null,
        sourcesChecked: 7,
        changesDetected: 2,
        unchanged: 4,
        failed: 1,
        startedAt: 'not-a-timestamp',
        completedAt: null,
        error: null,
      },
      recentScan: null,
    };
    const recentScanOverview = {
      ...baseOverview,
      currentScan: null,
      recentScan: {
        id: 1,
        workspaceId: 'workspace-1',
        status: 'completed',
        actorUserId: null,
        sourcesChecked: 12,
        changesDetected: 4,
        unchanged: 7,
        failed: 1,
        startedAt: '2026-09-12T10:00:00.000Z',
        completedAt: 'not-a-timestamp',
        error: null,
      },
    };
    const failedSourceOverview = {
      ...baseOverview,
      currentScan: null,
      recentScan: null,
      failedSources: [{
        id: 1,
        vendorName: 'Acme',
        name: 'Status page',
        url: 'https://example.com/status',
        lastError: 'Collection failed',
        lastChecked: 'not-a-timestamp',
        lastSuccessfulSnapshotAt: '2026-09-01T10:00:00.000Z',
      }],
      staleSources: [{
        id: 1,
        vendorName: 'Acme',
        name: 'Status page',
        url: 'https://example.com/status',
        lastError: 'Collection failed',
        lastChecked: 'not-a-timestamp',
        lastSuccessfulSnapshotAt: '2026-09-01T10:00:00.000Z',
      }],
    };
    const healthySourceOverview = {
      ...baseOverview,
      currentScan: null,
      recentScan: null,
      staleSources: [{
        id: 3,
        vendorName: 'Acme',
        name: 'Terms page',
        url: 'https://example.com/terms',
        lastError: null,
        lastChecked: '2026-09-01T11:55:00.000Z',
        lastSuccessfulSnapshotAt: '2026-09-01T11:55:00.000Z',
      }],
      healthySources: [{
        id: 2,
        vendorName: 'Acme',
        name: 'Status page',
        url: 'https://example.com/status',
        lastError: null,
        lastChecked: '2026-09-12T11:55:00.000Z',
        lastSuccessfulSnapshotAt: '2026-09-12T11:55:00.000Z',
      }],
    };

    let overviewResponse = currentScanOverview;
    vi.mocked(useGetAdminOverview).mockImplementation(() => ({
      data: overviewResponse,
      isLoading: false,
      isError: false,
    } as any));

    const view = render(<AdminConsole />);
    let overview = within(view.container);
    expect(overview.getByTestId('provider-freshness-healthy-count')).toHaveTextContent('0');
    expect(overview.getByTestId('provider-freshness-stale-count')).toHaveTextContent('0');
    expect(overview.getByTestId('provider-freshness-failed-count')).toHaveTextContent('0');
    expect(overview.getByText('Started Unknown')).toBeInTheDocument();
    expect(view.container).not.toHaveTextContent('Invalid Date');

    overviewResponse = recentScanOverview;
    view.rerender(<AdminConsole />);
    overview = within(view.container);
    expect(overview.getByText('—')).toBeInTheDocument();
    expect(view.container).not.toHaveTextContent('Invalid Date');

    overviewResponse = failedSourceOverview;
    view.rerender(<AdminConsole />);
    overview = within(view.container);
    expect(overview.getByTestId('provider-freshness-healthy-count')).toHaveTextContent('0');
    expect(overview.getByTestId('provider-freshness-stale-count')).toHaveTextContent('1');
    expect(overview.getByTestId('provider-freshness-failed-count')).toHaveTextContent('1');
    expect(overview.getByText('Unknown')).toBeInTheDocument();
    expect(overview.getByText('Last Attempt')).toBeInTheDocument();
    expect(overview.getAllByText('Last Successful Snapshot')).toHaveLength(2);
    expect(overview.getAllByText(formatAdminDate('2026-09-01T10:00:00.000Z'))).toHaveLength(2);
    expect(view.container).not.toHaveTextContent('Invalid Date');

    overviewResponse = healthySourceOverview;
    view.rerender(<AdminConsole />);
    overview = within(view.container);
    expect(overview.getByTestId('provider-freshness-healthy-count')).toHaveTextContent('1');
    expect(overview.getByTestId('provider-freshness-stale-count')).toHaveTextContent('1');
    expect(overview.getByTestId('provider-freshness-failed-count')).toHaveTextContent('0');
    expect(overview.getByTestId('admin-healthy-sources')).toHaveTextContent('Healthy');
    expect(overview.getByText('Healthy Sources')).toBeInTheDocument();
    expect(overview.getByText(formatAdminDate('2026-09-12T11:55:00.000Z'))).toBeInTheDocument();
    expect(overview.getByTestId('admin-stale-sources')).toHaveTextContent('Snapshot stale');
    expect(overview.getByTestId('admin-stale-sources')).toHaveTextContent(
      formatAdminDate('2026-09-01T11:55:00.000Z'),
    );
    expect(view.container).not.toHaveTextContent('Invalid Date');
  });

  it('does not render invalid dates across the remaining admin tabs', () => {
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [
        {
          userId: 'member-invalid-date',
          displayName: 'Malformed Member Date',
          role: 'member',
          status: 'active',
          createdAt: 'not-a-timestamp',
        },
        {
          userId: 'member-valid-date',
          displayName: 'Valid Member Date',
          role: 'member',
          status: 'active',
          createdAt: '2026-09-12T10:00:00.000Z',
        },
      ],
      isLoading: false,
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    const membersView = render(<MembersTab />);
    const members = within(membersView.container);
    expect(members.getByText('Unknown')).toBeInTheDocument();
    expect(members.getByText(formatAdminDate('2026-09-12T10:00:00.000Z'))).toBeInTheDocument();
    expect(membersView.container).not.toHaveTextContent('Invalid Date');
    membersView.unmount();

    vi.mocked(useListAdminProviders).mockReturnValue({
      data: [{
        vendor: { id: 1, name: 'Acme', slug: 'acme', monitored: true },
        sources: [{
          id: 1,
          name: 'Status page',
          sourceType: 'html',
          url: 'https://example.com/status',
          enabled: true,
          lastError: null,
          lastChecked: 'not-a-timestamp',
          lastSuccessfulSnapshotAt: '2026-09-11T10:00:00.000Z',
        }],
      }],
      isLoading: false,
    } as any);
    const providersView = render(<ProvidersTab />);
    expect(providersView.getAllByText('Unknown')).toHaveLength(1);
    expect(providersView.getByText('Last Attempt')).toBeInTheDocument();
    expect(providersView.getByText('Last Successful Snapshot')).toBeInTheDocument();
    expect(providersView.getByText(formatAdminDate('2026-09-11T10:00:00.000Z'))).toBeInTheDocument();
    expect(providersView.container).not.toHaveTextContent('Invalid Date');
    providersView.unmount();

    vi.mocked(useGetAdminNotifications).mockReturnValue({
      data: {
        deliveries: [{
          id: 1,
          recipientEmail: 'operator@example.com',
          type: 'weekly_digest',
          subject: 'Weekly digest',
          status: 'accepted',
          sentAt: 'not-a-timestamp',
          attemptCount: 1,
          failureReason: null,
          quarantineReason: null,
          changeId: null,
        }],
        coverageNotices: [{
          id: 14,
          eventId: 'billing-event-14',
          recipientEmail: 'coverage-admin@example.com',
          subject: 'Scan coverage changes for Acme',
          status: 'failed',
          attemptCount: 2,
          nextAttemptAt: 'not-a-timestamp',
          failureReason: 'Resend returned HTTP 503',
          providerMessageId: null,
          createdAt: '2026-11-17T10:00:00.000Z',
          acceptedAt: null,
        }],
      },
      isLoading: false,
    } as any);
    const notificationsView = render(<NotificationsTab />);
    expect(notificationsView.getAllByText('Unknown')).toHaveLength(1);
    expect(notificationsView.getByText('coverage-admin@example.com')).toBeInTheDocument();
    expect(notificationsView.getByText('Resend returned HTTP 503')).toBeInTheDocument();
    expect(notificationsView.container).not.toHaveTextContent('Invalid Date');
    notificationsView.unmount();

    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [{
        id: 1,
        createdAt: 'not-a-timestamp',
        actorUserId: 'admin-1',
        action: 'feedback.reviewed',
        targetType: 'feedback',
        targetId: '1',
        metadata: {},
      }],
      isLoading: false,
    } as any);
    const auditView = render(<AuditTab />);
    expect(auditView.getAllByText('Unknown')).toHaveLength(1);
    expect(auditView.container).not.toHaveTextContent('Invalid Date');
  });

  it.skip('shows Never for a failed source that has never had a successful snapshot', () => {
    vi.mocked(useListAdminProviders).mockReturnValue({
      data: [{
        vendor: { id: 1, name: 'Acme', slug: 'acme', monitored: true },
        sources: [{
          id: 7,
          name: 'Policy document',
          sourceType: 'policy',
          url: 'https://example.com/policy',
          enabled: true,
          lastError: 'Provider returned HTTP 503.',
          lastChecked: '2026-09-12T10:00:00.000Z',
          lastSuccessfulSnapshotAt: null,
        }],
      }],
      isLoading: false,
    } as any);

    const view = render(<ProvidersTab />);
    const sourceRow = view.getByText('Policy document').closest('tr');
    expect(sourceRow).not.toBeNull();
    expect(within(sourceRow!).getByText('Never')).toBeInTheDocument();
    expect(within(sourceRow!).getByText(formatAdminDate('2026-09-12T10:00:00.000Z'))).toBeInTheDocument();
    expect(sourceRow).not.toHaveTextContent('Unknown');
  });

  it('renders AI routing audit entries with readable provider names', () => {
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [{
        id: 2,
        createdAt: '2026-09-19T12:00:00.000Z',
        actorUserId: 'admin-1',
        action: 'ai.routing_updated',
        targetType: 'ai_provider_settings',
        targetId: '1',
        metadata: {
          previous: {
            primaryProvider: 'openai',
            fallbackProvider: null,
          },
          next: {
            primaryProvider: 'replicate',
            fallbackProvider: null,
          },
        },
      }],
      isLoading: false,
    } as any);

    render(<AuditTab />);

    expect(screen.getByText('AI routing updated')).toBeInTheDocument();
    expect(screen.getByText('Primary:').parentElement).toHaveTextContent('OpenAI → Replicate');
    expect(screen.getByText('Fallback:').parentElement).toHaveTextContent('None → None');
  });

  it('shows ignored billing events and refreshes the audit after an admin recovers one', async () => {
    const ignoredEventQueryKey = ['/api/billing/paddle/ignored-events'];
    const billingSummaryQueryKey = ['/api/billing/paddle/summary'];
    const workspaceId = 'paddle-recovery-workspace';
    const olderEvent = {
      eventId: 'evt-older',
      eventType: 'subscription.updated',
      occurredAt: '2026-10-18T10:00:00.000Z',
      priceId: 'pri-older',
      canRecover: true,
    };
    const fetchNextPage = vi.fn();
    const refetch = vi.fn();
    let paddleQueryOptions: any;
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(getListPaddleIgnoredEventsQueryKey).mockReturnValue(ignoredEventQueryKey as any);
    vi.mocked(getGetPaddleBillingSummaryQueryKey).mockReturnValue(billingSummaryQueryKey as any);
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [{
        id: 88,
        createdAt: '2026-10-19T12:00:00.000Z',
        actorUserId: 'admin-1',
        action: 'billing.paddle_event_recovery',
        targetType: 'paddle_event',
        targetId: 'evt-older-recovery',
        metadata: { outcome: 'superseded' },
      }],
      isLoading: false,
    } as any);
    vi.mocked(listPaddleIgnoredEventsPage).mockResolvedValue({
      events: [],
      nextCursor: null,
    });
    infiniteQueryMock.mockImplementationOnce((options) => {
      paddleQueryOptions = options;
      return {
        data: {
          pages: [
            {
              events: [
                {
                  eventId: 'evt-recoverable',
                  eventType: 'subscription.created',
                  occurredAt: '2026-10-19T10:00:00.000Z',
                  priceId: 'pri-configured-later',
                  canRecover: true,
                },
                {
                  eventId: 'evt-still-unconfigured',
                  eventType: 'subscription.updated',
                  occurredAt: '2026-10-19T11:00:00.000Z',
                  priceId: 'pri-not-configured',
                  canRecover: false,
                },
              ],
              nextCursor: 'workspace-bound-cursor',
            },
            { events: [olderEvent], nextCursor: null },
          ],
        },
        isLoading: false,
        isError: false,
        isFetching: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        isRefetchError: false,
        hasNextPage: true,
        refetch,
        fetchNextPage,
      };
    });
    const mutate = vi.fn((variables, options) => {
      options?.onSuccess?.({ eventId: variables.eventId, outcome: 'applied' });
    });
    vi.mocked(useRecoverPaddleIgnoredEvent).mockReturnValue({
      isPending: false,
      isError: false,
      mutate,
    } as any);

    render(<AuditTab />);

    expect(screen.getByText('Paddle event recovery')).toBeInTheDocument();
    expect(screen.getByTestId('audit-row-88')).toHaveTextContent('"outcome": "superseded"');
    expect(screen.getByText('pri-configured-later')).toBeInTheDocument();
    expect(screen.getByText('pri-older')).toBeInTheDocument();
    expect(screen.getByTestId('button-load-older-paddle-events')).toBeInTheDocument();
    expect(screen.getByTestId('paddle-event-unconfigured-evt-still-unconfigured')).toBeInTheDocument();
    expect(screen.queryByTestId('button-recover-paddle-event-evt-still-unconfigured')).not.toBeInTheDocument();
    expect(paddleQueryOptions.queryKey).toContainEqual({ workspaceId });
    expect(paddleQueryOptions.getNextPageParam({ nextCursor: 'next-cursor' })).toBe('next-cursor');
    expect(paddleQueryOptions.getNextPageParam({ nextCursor: null })).toBeUndefined();
    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    expect(fetchNextPage).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('button-refresh-paddle-events'));
    expect(refetch).toHaveBeenCalled();

    await expect(paddleQueryOptions.queryFn({ pageParam: 'workspace-bound-cursor' })).resolves.toEqual({
      events: [],
      nextCursor: null,
    });
    expect(listPaddleIgnoredEventsPage).toHaveBeenCalledWith({
      workspaceId,
      cursor: 'workspace-bound-cursor',
    });
    fireEvent.click(screen.getByTestId('button-recover-paddle-event-evt-older'));

    expect(mutate).toHaveBeenCalledWith(
      { eventId: 'evt-older' },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
    expect(screen.getByRole('status')).toHaveTextContent('Event evt-older was applied.');
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ignoredEventQueryKey });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: billingSummaryQueryKey });
  });

  it('exports the confirmed workspace billing history instead of only the loaded page', async () => {
    const workspaceId = 'paddle-export-workspace';
    const exportEvents = [
      {
        eventId: 'evt-current-page',
        eventType: 'subscription.created',
        occurredAt: '2026-10-20T10:00:00.000Z',
        priceId: 'pri-configured',
        canRecover: true,
        status: 'pending' as const,
      },
      {
        eventId: 'evt-older-page',
        eventType: 'subscription.updated',
        occurredAt: '2026-10-19T10:00:00.000Z',
        priceId: 'pri-unconfigured',
        canRecover: false,
        status: 'pending' as const,
      },
      {
        eventId: 'evt, "quoted" value',
        eventType: 'subscription.updated',
        occurredAt: '2026-10-18T12:00:00.000Z',
        priceId: 'pri-configured',
        canRecover: true,
        status: 'pending' as const,
      },
      {
        eventId: 'evt-multiline',
        eventType: 'subscription.updated\nwith additional detail',
        occurredAt: '2026-10-18T11:00:00.000Z',
        priceId: 'pri-configured',
        canRecover: true,
        status: 'pending' as const,
      },
      {
        eventId: 'evt-crlf-multiline',
        eventType: 'subscription.updated\r\nwith Windows-style line break',
        occurredAt: '2026-10-18T10:30:00.000Z',
        priceId: 'pri-configured',
        canRecover: true,
        status: 'pending' as const,
      },
      {
        eventId: 'evt-missing-price',
        eventType: 'subscription.updated',
        occurredAt: '2026-10-18T10:00:00.000Z',
        priceId: null,
        canRecover: false,
        status: 'pending' as const,
      },
      {
        eventId: 'evt-applied',
        eventType: 'subscription.created',
        occurredAt: '2026-10-17T10:00:00.000Z',
        priceId: 'pri-configured',
        canRecover: true,
        status: 'applied' as const,
      },
      {
        eventId: 'evt-superseded',
        eventType: 'subscription.updated',
        occurredAt: '2026-10-16T10:00:00.000Z',
        priceId: 'pri-configured',
        canRecover: true,
        status: 'superseded' as const,
      },
      {
        eventId: '=1+1',
        eventType: 'subscription.updated',
        occurredAt: '2026-10-15T10:00:00.000Z',
        priceId: 'pri-configured',
        canRecover: true,
        status: 'pending' as const,
      },
      {
        eventId: 'evt-formula-price',
        eventType: 'subscription.updated',
        occurredAt: '2026-10-14T10:00:00.000Z',
        priceId: '@SUM(1,1)',
        canRecover: false,
        status: 'pending' as const,
      },
    ];
    const originalCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:paddle-history'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      vi.mocked(useGetAuthSession).mockReturnValue({
        data: { user: { workspaceId, role: 'admin', status: 'active' } },
        isLoading: false,
        isError: false,
      } as any);
      vi.mocked(listAllPaddleRecoveryHistory).mockResolvedValue(exportEvents);
      infiniteQueryMock.mockReturnValue({
        data: { pages: [{ events: [exportEvents[0], exportEvents[6], exportEvents[8]], nextCursor: 'older-cursor' }], pageParams: [undefined] },
        isLoading: false,
        isError: false,
        isFetching: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        isRefetchError: false,
        hasNextPage: true,
        refetch: vi.fn(),
        fetchNextPage: vi.fn(),
      });

      render(<AuditTab />);
      expect(screen.getByText('=1+1', { exact: true })).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('button-export-paddle-events'));

      await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledOnce());
      expect(listAllPaddleRecoveryHistory).toHaveBeenCalledWith(workspaceId, expect.objectContaining({
        signal: expect.any(AbortSignal),
      }));
      expect(anchorClick).toHaveBeenCalledOnce();
      const csvBlob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
      const csv = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(csvBlob);
      });
      expect(csv).toContain('evt-older-page');
      expect(csv).toContain('"Ready to recover"');
      expect(csv).toContain('"Price not configured"');
      expect(csv).toContain('"Price unavailable"');
      expect(csv).toContain('"Applied"');
      expect(csv).toContain('"Superseded"');
      expect(csv).toContain('"Event ID","Event type","Date","Price ID","Recovery status"');
      const rows = parseCsv(csv, { bom: true, columns: true }) as Array<Record<string, string>>;
      expect(rows).toHaveLength(exportEvents.length);
      expect(rows.map(row => row['Event ID'])).toContain('evt-current-page');
      expect(rows.find(row => row['Event ID'] === 'evt-current-page')?.['Price ID']).toBe('pri-configured');
      expect(rows.find(row => row['Event ID'] === 'evt, "quoted" value')?.['Event ID']).toBe('evt, "quoted" value');
      expect(rows.find(row => row['Event ID'] === 'evt-multiline')?.['Event type'])
        .toBe('subscription.updated\nwith additional detail');
      expect(rows.find(row => row['Event ID'] === 'evt-crlf-multiline')?.['Event type'])
        .toBe('subscription.updated\r\nwith Windows-style line break');
      expect(rows.find(row => row['Event ID'] === "'=1+1")?.['Event ID']).toBe("'=1+1");
      expect(rows.find(row => row['Event ID'] === 'evt-formula-price')?.['Price ID']).toBe("'@SUM(1,1)");
    } finally {
      anchorClick.mockRestore();
      if (originalCreateObjectUrl) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectUrl);
      else delete (URL as Partial<typeof URL>).createObjectURL;
      if (originalRevokeObjectUrl) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectUrl);
      else delete (URL as Partial<typeof URL>).revokeObjectURL;
    }
  });

  it('shows a billing history export error and allows a successful retry', async () => {
    const workspaceId = 'paddle-export-retry-workspace';
    const recoveredEvent = {
      eventId: 'evt-retried-export',
      eventType: 'subscription.updated',
      occurredAt: '2026-10-19T10:00:00.000Z',
      priceId: 'pri-configured',
      canRecover: true,
      status: 'pending' as const,
    };
    const originalCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:paddle-history-retry'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      vi.mocked(useGetAuthSession).mockReturnValue({
        data: { user: { workspaceId, role: 'admin', status: 'active' } },
        isLoading: false,
        isError: false,
      } as any);
      vi.mocked(listAllPaddleRecoveryHistory)
        .mockRejectedValueOnce(new Error('Temporary billing history failure'))
        .mockResolvedValueOnce([recoveredEvent]);

      render(<AuditTab />);

      const exportButton = screen.getByTestId('button-export-paddle-events');
      fireEvent.click(exportButton);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Billing history could not be exported. Confirm the active workspace and try again.',
      );
      expect(exportButton).toBeEnabled();
      expect(exportButton).toHaveTextContent('Export CSV');

      fireEvent.click(exportButton);

      await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledOnce());
      expect(listAllPaddleRecoveryHistory).toHaveBeenCalledTimes(2);
      expect(anchorClick).toHaveBeenCalledOnce();
      const csvBlob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
      const csv = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(csvBlob);
      });
      expect(csv).toContain('evt-retried-export');
    } finally {
      anchorClick.mockRestore();
      if (originalCreateObjectUrl) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectUrl);
      else delete (URL as Partial<typeof URL>).createObjectURL;
      if (originalRevokeObjectUrl) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectUrl);
      else delete (URL as Partial<typeof URL>).revokeObjectURL;
    }
  });

  it('preserves the last successful refresh time through a failed retry and updates it after recovery', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-19T12:00:00.000Z'));

    const existingEntry = {
      id: 3,
      createdAt: '2026-09-19T11:59:00.000Z',
      actorUserId: 'admin-1',
      action: 'ai.routing_updated',
      targetType: 'ai_provider_settings',
      targetId: '1',
      metadata: {},
    };
    const refreshedEntry = {
      ...existingEntry,
      id: 4,
      action: 'feedback.reviewed',
      targetType: 'feedback',
      targetId: '22',
    };

    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [existingEntry],
      dataUpdatedAt: Date.now(),
      isLoading: false,
      isError: false,
      isFetching: false,
    } as any);
    const view = render(<AuditTab />);

    expect(screen.getByTestId('audit-last-refreshed')).toHaveTextContent('Last refreshed');
    const initialRefreshLabel = screen.getByTestId('audit-last-refreshed').textContent;

    vi.setSystemTime(new Date('2026-09-19T12:05:00.000Z'));
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [existingEntry],
      dataUpdatedAt: Date.parse('2026-09-19T12:00:00.000Z'),
      isLoading: false,
      isError: true,
      isFetching: false,
    } as any);
    view.rerender(<AuditTab />);

    expect(screen.getByTestId('audit-refresh-error')).toBeInTheDocument();
    expect(screen.getByTestId('audit-last-refreshed')).toHaveTextContent(initialRefreshLabel!);
    expect(screen.getByText('AI routing updated')).toBeInTheDocument();

    vi.setSystemTime(new Date('2026-09-19T12:10:00.000Z'));
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [refreshedEntry],
      dataUpdatedAt: Date.parse('2026-09-19T12:10:00.000Z'),
      isLoading: false,
      isError: false,
      isFetching: false,
    } as any);
    view.rerender(<AuditTab />);

    expect(screen.queryByTestId('audit-refresh-error')).not.toBeInTheDocument();
    expect(screen.getByText('feedback.reviewed')).toBeInTheDocument();
    expect(screen.getByTestId('audit-last-refreshed').textContent).not.toBe(initialRefreshLabel);
  });

  it('keeps cached audit freshness through navigation and updates after a successful refetch', () => {
    vi.useFakeTimers();
    const cachedUpdatedAt = Date.parse('2026-09-19T12:00:00.000Z');
    const auditEntry = {
      id: 5,
      createdAt: '2026-09-19T11:59:00.000Z',
      actorUserId: 'admin-1',
      action: 'ai.routing_updated',
      targetType: 'ai_provider_settings',
      targetId: '1',
      metadata: {},
    };

    vi.setSystemTime(new Date('2026-09-19T12:00:00.000Z'));
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [auditEntry],
      dataUpdatedAt: cachedUpdatedAt,
      isLoading: false,
      isError: false,
      isFetching: false,
    } as any);

    const auditView = render(<AuditTab />);
    const cachedRefreshLabel = screen.getByTestId('audit-last-refreshed').textContent;

    auditView.unmount();
    vi.setSystemTime(new Date('2026-09-19T12:05:00.000Z'));
    const remountedAuditView = render(<AuditTab />);

    expect(screen.getByTestId('audit-last-refreshed').textContent).toBe(cachedRefreshLabel);

    vi.setSystemTime(new Date('2026-09-19T12:10:00.000Z'));
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [auditEntry],
      dataUpdatedAt: Date.parse('2026-09-19T12:10:00.000Z'),
      isLoading: false,
      isError: false,
      isFetching: false,
    } as any);
    remountedAuditView.rerender(<AuditTab />);

    expect(screen.getByTestId('audit-last-refreshed').textContent).not.toBe(cachedRefreshLabel);
  });

  it('keeps audit history usable after repeated failed refreshes', async () => {
    const existingEntry = {
      id: 3,
      createdAt: '2026-09-19T12:00:00.000Z',
      actorUserId: 'admin-1',
      action: 'ai.routing_updated',
      targetType: 'ai_provider_settings',
      targetId: '1',
      metadata: {
        previous: {
          primaryProvider: 'replicate',
          fallbackProvider: null,
        },
        next: {
          primaryProvider: 'openai',
          fallbackProvider: 'replicate',
        },
      },
    };
    const refreshedEntry = {
      ...existingEntry,
      id: 4,
      action: 'feedback.reviewed',
      targetType: 'feedback',
      targetId: '22',
    };
    const refetch = vi.fn();
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [existingEntry],
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch,
    } as any);

    const view = render(<AuditTab />);

    expect(screen.getByTestId('audit-refresh-error')).toHaveTextContent(
      'The saved routing may still be active',
    );
    expect(screen.getByText('AI routing updated')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('button-retry-audit-refresh'));

    await waitFor(() => expect(refetch).toHaveBeenCalledTimes(1));
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [existingEntry],
      isLoading: false,
      isError: true,
      isFetching: true,
      refetch,
    } as any);
    view.rerender(<AuditTab />);

    expect(screen.getByText('AI routing updated')).toBeInTheDocument();
    expect(screen.getByTestId('button-retry-audit-refresh')).toBeDisabled();
    expect(screen.getByTestId('button-retry-audit-refresh')).toHaveTextContent('Refreshing…');

    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [existingEntry],
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch,
    } as any);
    view.rerender(<AuditTab />);

    expect(screen.getByTestId('audit-refresh-error')).toBeInTheDocument();
    expect(screen.getByText('AI routing updated')).toBeInTheDocument();
    expect(screen.getByTestId('button-retry-audit-refresh')).toBeEnabled();

    fireEvent.click(screen.getByTestId('button-retry-audit-refresh'));

    await waitFor(() => expect(refetch).toHaveBeenCalledTimes(2));
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [existingEntry],
      isLoading: false,
      isError: true,
      isFetching: true,
      refetch,
    } as any);
    view.rerender(<AuditTab />);

    expect(screen.getByText('AI routing updated')).toBeInTheDocument();
    expect(screen.getByTestId('button-retry-audit-refresh')).toBeDisabled();
    expect(screen.getByTestId('button-retry-audit-refresh')).toHaveTextContent('Refreshing…');

    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [refreshedEntry],
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch,
    } as any);
    view.rerender(<AuditTab />);

    await waitFor(() => {
      expect(screen.queryByTestId('audit-refresh-error')).not.toBeInTheDocument();
      expect(screen.getByText('feedback.reviewed')).toBeInTheDocument();
    });
    expect(screen.queryByText('AI routing updated')).not.toBeInTheDocument();
  });

  it('clears an invitation email draft when the selected workspace changes', () => {
    let activeWorkspaceId = 'workspace-invite-draft-first';
    vi.mocked(useGetAuthSession).mockImplementation(() => ({
      data: { user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    }) as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      mutate: vi.fn(),
      error: null,
    } as any);

    const view = render(<MembersTab />);
    const emailInput = screen.getByTestId('input-invite-member-email');
    fireEvent.change(emailInput, { target: { value: 'first-workspace@example.com' } });
    expect(emailInput).toHaveValue('first-workspace@example.com');

    activeWorkspaceId = 'workspace-invite-draft-second';
    view.rerender(<MembersTab />);

    expect(screen.getByTestId('input-invite-member-email')).toHaveValue('');
  });

  it('shows expired invitations and lets admins safely send a replacement', async () => {
    const workspaceId = 'workspace-invitations-test';
    const invitation = {
      id: 'invitation-to-revoke',
      workspaceId,
      email: 'teammate@example.com',
      expiresAt: '2026-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: true,
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const historicalInvitation = {
      id: 'accepted-invitation-history',
      workspaceId,
      email: 'accepted@example.com',
      status: 'accepted' as const,
      createdAt: '2026-10-01T10:00:00.000Z',
      expiresAt: '2026-10-08T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: true,
      acceptedAt: '2026-10-02T10:00:00.000Z',
      acceptedBy: 'new-workspace-member',
      revokedAt: null,
      revokedBy: null,
      supersededBy: null,
    };
    const revokedHistoryInvitation = {
      id: 'revoked-invitation-history',
      workspaceId,
      email: 'revoked@example.com',
      status: 'revoked' as const,
      createdAt: '2026-09-30T10:00:00.000Z',
      expiresAt: '2026-10-07T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: true,
      acceptedAt: null,
      acceptedBy: null,
      revokedAt: '2026-10-01T10:00:00.000Z',
      revokedBy: 'workspace-admin',
      supersededBy: null,
    };
    const expiredHistoryInvitation = {
      id: 'expired-invitation-history',
      workspaceId,
      email: 'replacement@example.com',
      status: 'expired' as const,
      createdAt: '2026-09-29T10:00:00.000Z',
      expiresAt: '2026-09-30T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: true,
      acceptedAt: null,
      acceptedBy: null,
      revokedAt: null,
      revokedBy: null,
      supersededBy: null,
    };
    const supersessionFixtureItems = (['accepted', 'revoked', 'expired'] as const).flatMap(
      (successorStatus, index) => {
        const sourceId = `expired-invitation-superseded-${successorStatus}`;
        const successorId = `${successorStatus}-successor-history`;
        const successorCreatedAt = `2026-10-0${index + 1}T10:00:00.000Z`;
        const successorEmail = `${successorStatus}-superseded@example.com`;
        return [
          {
            id: sourceId,
            workspaceId,
            email: successorEmail,
            status: 'expired' as const,
            createdAt: '2026-09-28T10:00:00.000Z',
            expiresAt: '2026-09-29T10:00:00.000Z',
            actorUserId: 'workspace-admin',
            deliveryUnknown: false,
            acceptedAt: null,
            acceptedBy: null,
            revokedAt: null,
            revokedBy: null,
            supersededBy: {
              id: successorId,
              status: successorStatus,
              createdAt: successorCreatedAt,
            },
          },
          {
            id: successorId,
            workspaceId,
            email: successorEmail,
            status: successorStatus,
            createdAt: successorCreatedAt,
            expiresAt: '2026-10-08T10:00:00.000Z',
            actorUserId: 'workspace-admin',
            deliveryUnknown: false,
            acceptedAt: successorStatus === 'accepted' ? '2026-10-02T10:00:00.000Z' : null,
            acceptedBy: successorStatus === 'accepted' ? 'workspace-member' : null,
            revokedAt: successorStatus === 'revoked' ? '2026-10-02T10:00:00.000Z' : null,
            revokedBy: successorStatus === 'revoked' ? 'workspace-admin' : null,
            supersededBy: null,
          },
        ];
      },
    );
    const activeEmailExpiredInvitation = {
      ...expiredHistoryInvitation,
      id: 'expired-invitation-with-current-pending',
      email: invitation.email,
    };
    const historyApiResponse: WorkspaceInvitationHistoryPage = {
      items: [
        historicalInvitation,
        revokedHistoryInvitation,
        expiredHistoryInvitation,
        activeEmailExpiredInvitation,
        ...supersessionFixtureItems,
      ],
      nextCursor: 'older-history-cursor',
    };
    const mutate = vi.fn((_variables: unknown, options?: { onSuccess?: () => void }) => {
      options?.onSuccess?.();
    });
    const inviteMutateAsync = vi.fn()
      .mockRejectedValueOnce({
        status: 503,
        data: {
          error: 'Invitation email could not be delivered; no invitation was retained',
        },
      })
      .mockResolvedValueOnce({});
    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockReturnValue({
      data: [invitation],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    const fetchNextPage = vi.fn();
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: {
        pages: [historyApiResponse],
        pageParams: [undefined],
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: true,
      refetch: vi.fn(),
      fetchNextPage,
    } as any);
    vi.mocked(useRevokeWorkspaceInvitation).mockReturnValue({
      isPending: false,
      mutate,
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: inviteMutateAsync,
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);
    vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations/history`,
    ] as any);

    render(<MembersTab />);

    expect(screen.getByTestId('text-invitation-email-invitation-to-revoke')).toHaveTextContent(
      'teammate@example.com',
    );
    expect(screen.getByTestId('text-invitation-expiration-invitation-to-revoke')).toHaveTextContent(
      formatAdminDate(invitation.expiresAt),
    );
    expect(screen.getByTestId('row-invitation-history-accepted-invitation-history')).toHaveTextContent(
      'accepted@example.com',
    );
    expect(screen.getByTestId('row-invitation-history-accepted-invitation-history')).toHaveTextContent(
      formatAdminDate(historicalInvitation.acceptedAt),
    );
    expect(screen.getByTestId('row-invitation-history-accepted-invitation-history')).toHaveTextContent(
      'workspace-admin',
    );
    expect(screen.getByTestId(
      'status-invitation-history-delivery-unknown-accepted-invitation-history',
    )).toHaveTextContent('This invitation may already have been emailed.');
    expect(screen.getByTestId('row-invitation-history-revoked-invitation-history')).toHaveTextContent(
      'revoked@example.com',
    );
    expect(screen.getByTestId(
      'status-invitation-history-delivery-unknown-revoked-invitation-history',
    )).toHaveTextContent('This invitation may already have been emailed.');
    expect(screen.getByTestId('row-invitation-history-expired-invitation-history')).toHaveTextContent(
      'replacement@example.com',
    );
    expect(screen.getByTestId(
      'status-invitation-history-delivery-unknown-expired-invitation-history',
    )).toHaveTextContent('This invitation may already have been emailed.');
    for (const successorStatus of ['accepted', 'revoked', 'expired'] as const) {
      const sourceId = `expired-invitation-superseded-${successorStatus}`;
      const successorId = `${successorStatus}-successor-history`;
      expect(screen.getByTestId(`status-invitation-superseded-${sourceId}`))
        .toHaveTextContent(`Superseded by a ${successorStatus} invitation`);
      expect(screen.getByTestId(`link-invitation-successor-${sourceId}`))
        .toHaveAttribute('href', `#invitation-record-${successorId}`);
      expect(screen.queryByTestId(`button-send-replacement-${sourceId}`))
        .not.toBeInTheDocument();
    }
    expect(screen.getByTestId('button-send-replacement-expired-invitation-history')).toBeEnabled();
    expect(screen.queryByTestId('button-send-replacement-expired-invitation-with-current-pending')).not.toBeInTheDocument();
    expect(screen.getByTestId('status-replacement-blocked-expired-invitation-with-current-pending')).toHaveTextContent(
      'A current invitation may already have been emailed.',
    );
    fireEvent.click(screen.getByTestId('button-send-replacement-expired-invitation-history'));
    await waitFor(() => {
      expect(inviteMutateAsync).toHaveBeenCalledWith({
        workspaceId,
        data: {
          email: expiredHistoryInvitation.email,
          replacesInvitationId: expiredHistoryInvitation.id,
        },
      });
      expect(screen.getByTestId(
        'status-replacement-error-expired-invitation-history',
      )).toHaveTextContent(
        'The invitation email was rejected. No invitation was retained, so you can safely try again.',
      );
      expect(screen.getByTestId(
        'row-invitation-history-expired-invitation-history',
      )).toHaveTextContent('expired');
      expect(screen.getByTestId(
        'button-send-replacement-expired-invitation-history',
      )).toBeEnabled();
      expect(within(screen.getByTestId('panel-pending-invitations')).queryByText(
        expiredHistoryInvitation.email,
      )).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('button-send-replacement-expired-invitation-history'));
    await waitFor(() => {
      expect(inviteMutateAsync).toHaveBeenCalledTimes(2);
      expect(inviteMutateAsync).toHaveBeenNthCalledWith(2, {
        workspaceId,
        data: {
          email: expiredHistoryInvitation.email,
          replacesInvitationId: expiredHistoryInvitation.id,
        },
      });
      expect(screen.getByTestId('status-replacement-success-expired-invitation-history')).toHaveTextContent(
        'The expired invitation remains in history.',
      );
    });
    inviteMutateAsync.mockRejectedValueOnce({
      status: 409,
      data: {
        error: 'The expired invitation changed or is no longer available. Refresh invitation history before trying again',
      },
    });
    fireEvent.click(screen.getByTestId('button-send-replacement-expired-invitation-history'));
    await waitFor(() => {
      expect(screen.getByTestId(
        'status-replacement-error-expired-invitation-history',
      )).toHaveTextContent(
        'The expired invitation has changed or is no longer available. Refresh invitation history before trying again.',
      );
      expect(screen.getByTestId('status-invitation-action-recovery')).toHaveTextContent(
        'review their current status before trying again',
      );
    });
    fireEvent.click(screen.getByTestId('button-load-more-invitation-history'));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('button-revoke-invitation-invitation-to-revoke'));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke invitation' }));

    expect(mutate).toHaveBeenCalledWith(
      { workspaceId, invitationId: invitation.id },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [`/api/workspaces/${workspaceId}/invitations`],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [`/api/workspaces/${workspaceId}/invitations/history`],
    });
    expect(screen.queryByText('Revoke this invitation?')).not.toBeInTheDocument();
  });

  it.each([
    { settlementOrder: ['first', 'second'] as const },
    { settlementOrder: ['second', 'first'] as const },
  ])(
    'keeps both workspaces’ invitation results visible when requests settle $settlementOrder',
    async ({ settlementOrder }) => {
      const firstWorkspaceId = 'workspace-overlapping-invitations-first';
      const secondWorkspaceId = 'workspace-overlapping-invitations-second';
      let activeWorkspaceId = firstWorkspaceId;
      const createDeferredRequest = () => {
        let resolve!: (value: unknown) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
          resolve = resolvePromise;
          reject = rejectPromise;
        });
        return { promise, resolve, reject };
      };
      const deferredRequests = new Map([
        [firstWorkspaceId, createDeferredRequest()],
        [secondWorkspaceId, createDeferredRequest()],
      ]);
      const mutateAsync = vi.fn((variables: { workspaceId: string }) => (
        deferredRequests.get(variables.workspaceId)!.promise
      ));

      vi.mocked(useGetAuthSession).mockImplementation(() => ({
        data: {
          user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' },
        },
        isLoading: false,
        isError: false,
      }) as any);
      vi.mocked(useListAdminMembers).mockReturnValue({
        data: [],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      } as any);
      vi.mocked(useUpdateAdminMember).mockReturnValue({
        isPending: false,
        mutate: vi.fn(),
        reset: vi.fn(),
        error: null,
      } as any);
      vi.mocked(useListWorkspaceInvitations).mockReturnValue({
        data: [],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      } as any);
      vi.mocked(useInviteWorkspaceMember).mockReturnValue({
        isPending: false,
        mutateAsync,
      } as any);
      vi.mocked(useInfiniteQuery).mockImplementation(() => ({
        data: {
          pages: [{ items: [], nextCursor: null }],
          pageParams: [undefined],
        },
        isLoading: false,
        isError: false,
        isFetching: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        hasNextPage: false,
        refetch: vi.fn(),
        fetchNextPage: vi.fn(),
      }) as any);

      const view = render(<MembersTab />);
      fireEvent.change(screen.getByTestId('input-invite-member-email'), {
        target: { value: 'first-workspace@example.com' },
      });
      fireEvent.click(screen.getByTestId('button-invite-member'));
      await waitFor(() => {
        expect(mutateAsync).toHaveBeenCalledWith({
          workspaceId: firstWorkspaceId,
          data: { email: 'first-workspace@example.com' },
        });
      });

      activeWorkspaceId = secondWorkspaceId;
      view.rerender(<MembersTab />);
      fireEvent.change(screen.getByTestId('input-invite-member-email'), {
        target: { value: 'second-workspace@example.com' },
      });
      fireEvent.click(screen.getByTestId('button-invite-member'));
      await waitFor(() => {
        expect(mutateAsync).toHaveBeenCalledWith({
          workspaceId: secondWorkspaceId,
          data: { email: 'second-workspace@example.com' },
        });
      });

      for (const workspace of settlementOrder) {
        const request = deferredRequests.get(
          workspace === 'first' ? firstWorkspaceId : secondWorkspaceId,
        )!;
        await act(async () => {
          if (workspace === 'first') {
            request.reject({
              status: 503,
              data: {
                error: 'Invitation email delivery status is unknown; the invitation was retained to protect any link already sent',
                invitationId: 'retained-first-workspace-invitation',
              },
            });
          } else {
            request.resolve({});
          }
          await request.promise.catch(() => undefined);
        });
      }

      activeWorkspaceId = firstWorkspaceId;
      view.rerender(<MembersTab />);
      expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
        'Do not retry automatically',
      );
      expect(screen.queryByTestId('status-invite-success')).not.toBeInTheDocument();

      activeWorkspaceId = secondWorkspaceId;
      view.rerender(<MembersTab />);
      expect(screen.getByTestId('status-invite-success')).toHaveTextContent(
        'Invitation created for second-workspace@example.com.',
      );
      expect(screen.queryByTestId('status-invite-error')).not.toBeInTheDocument();

      activeWorkspaceId = firstWorkspaceId;
      view.rerender(<MembersTab />);
      expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
        'Do not retry automatically',
      );
    },
  );

  it.each([
    { settlementOrder: ['first', 'second'] as const },
    { settlementOrder: ['second', 'first'] as const },
  ])(
    'keeps concurrent replacement warnings with the correct workspace when requests settle $settlementOrder',
    async ({ settlementOrder }) => {
      const firstWorkspaceId = 'workspace-replacement-feedback-first';
      const secondWorkspaceId = 'workspace-replacement-feedback-second';
      const invitationId = 'expired-invitation-shared-id';
      const firstExpiredInvitation = {
        id: invitationId,
        workspaceId: firstWorkspaceId,
        email: 'first-replacement@example.com',
        status: 'expired' as const,
        createdAt: '2026-09-01T10:00:00.000Z',
        expiresAt: '2026-09-02T10:00:00.000Z',
        actorUserId: 'workspace-admin',
        deliveryUnknown: false,
        acceptedAt: null,
        acceptedBy: null,
        revokedAt: null,
        revokedBy: null,
      };
      const secondExpiredInvitation = {
        ...firstExpiredInvitation,
        workspaceId: secondWorkspaceId,
        email: 'second-replacement@example.com',
      };
      let activeWorkspaceId = firstWorkspaceId;
      const deferredRequests = new Map<string, {
        promise: Promise<unknown>;
        resolve: (value: unknown) => void;
        reject: (error: unknown) => void;
      }>();
      const mutateAsync = vi.fn(({ workspaceId }: { workspaceId: string }) => {
        let resolve!: (value: unknown) => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
          resolve = resolvePromise;
          reject = rejectPromise;
        });
        deferredRequests.set(workspaceId, { promise, resolve, reject });
        return promise;
      });

      vi.mocked(useGetAuthSession).mockImplementation(() => ({
        data: {
          user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' },
        },
        isLoading: false,
        isError: false,
      }) as any);
      vi.mocked(useListAdminMembers).mockReturnValue({
        data: [],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      } as any);
      vi.mocked(useUpdateAdminMember).mockReturnValue({
        isPending: false,
        mutate: vi.fn(),
        reset: vi.fn(),
        error: null,
      } as any);
      vi.mocked(useListWorkspaceInvitations).mockReturnValue({
        data: [],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      } as any);
      vi.mocked(useInviteWorkspaceMember).mockReturnValue({
        isPending: false,
        mutateAsync,
      } as any);
      vi.mocked(getListWorkspaceInvitationsQueryKey).mockImplementation((requestedWorkspaceId: string) => [
        `/api/workspaces/${requestedWorkspaceId}/invitations`,
      ] as any);
      vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockImplementation((requestedWorkspaceId: string) => [
        `/api/workspaces/${requestedWorkspaceId}/invitations/history`,
      ] as any);
      vi.mocked(useInfiniteQuery).mockImplementation((options: any) => {
        const historyQueryKey = options.queryKey[0] as string;
        const historyItems = historyQueryKey.includes(firstWorkspaceId)
          ? [firstExpiredInvitation]
          : [secondExpiredInvitation];
        return {
          data: {
            pages: [{ items: historyItems, nextCursor: null }],
            pageParams: [undefined],
          },
          isLoading: false,
          isError: false,
          isFetching: false,
          isFetchingNextPage: false,
          isFetchNextPageError: false,
          hasNextPage: false,
          refetch: vi.fn(),
          fetchNextPage: vi.fn(),
        } as any;
      });

      const view = render(<MembersTab />);
      fireEvent.click(screen.getByTestId(`button-send-replacement-${invitationId}`));
      await waitFor(() => {
        expect(mutateAsync).toHaveBeenCalledWith({
          workspaceId: firstWorkspaceId,
          data: {
            email: firstExpiredInvitation.email,
            replacesInvitationId: firstExpiredInvitation.id,
          },
        });
      });

      activeWorkspaceId = secondWorkspaceId;
      view.rerender(<MembersTab />);
      fireEvent.click(screen.getByTestId(`button-send-replacement-${invitationId}`));
      await waitFor(() => {
        expect(mutateAsync).toHaveBeenCalledWith({
          workspaceId: secondWorkspaceId,
          data: {
            email: secondExpiredInvitation.email,
            replacesInvitationId: secondExpiredInvitation.id,
          },
        });
      });

      for (const workspace of settlementOrder) {
        const request = deferredRequests.get(
          workspace === 'first' ? firstWorkspaceId : secondWorkspaceId,
        )!;
        await act(async () => {
          if (workspace === 'first') {
            request.reject({
              status: 503,
              data: {
                error: 'Invitation email delivery status is unknown; the invitation was retained to protect any link already sent',
                invitationId: 'retained-first-workspace-replacement',
              },
            });
          } else {
            request.resolve({});
          }
          await request.promise.catch(() => undefined);
        });
      }

      activeWorkspaceId = firstWorkspaceId;
      view.rerender(<MembersTab />);
      expect(screen.getByTestId(`status-replacement-error-${invitationId}`)).toHaveTextContent(
        'The replacement may already have been emailed. It remains pending;',
      );
      expect(screen.queryByTestId(`status-replacement-success-${invitationId}`)).not.toBeInTheDocument();

      activeWorkspaceId = secondWorkspaceId;
      view.rerender(<MembersTab />);
      expect(screen.getByTestId(`status-replacement-success-${invitationId}`)).toHaveTextContent(
        'Replacement invitation created for second-replacement@example.com.',
      );
      expect(screen.queryByTestId(`status-replacement-error-${invitationId}`)).not.toBeInTheDocument();

      activeWorkspaceId = firstWorkspaceId;
      view.rerender(<MembersTab />);
      expect(screen.getByTestId(`status-replacement-error-${invitationId}`)).toHaveTextContent(
        'The replacement may already have been emailed. It remains pending;',
      );
    },
  );

  it.each([
    { requestType: 'create', outcome: 'success' },
    { requestType: 'create', outcome: 'error' },
    { requestType: 'replacement', outcome: 'success' },
    { requestType: 'replacement', outcome: 'error' },
  ] as const)(
    'keeps a delayed $requestType $outcome result with its originating workspace',
    async ({ requestType, outcome }) => {
      const firstWorkspaceId = 'workspace-delayed-invitation-result-first';
      const secondWorkspaceId = 'workspace-delayed-invitation-result-second';
      const invitationId = 'expired-invitation-for-replacement';
      const firstExpiredInvitation = {
        id: invitationId,
        workspaceId: firstWorkspaceId,
        email: 'first-replacement@example.com',
        status: 'expired' as const,
        createdAt: '2026-09-01T10:00:00.000Z',
        expiresAt: '2026-09-02T10:00:00.000Z',
        actorUserId: 'workspace-admin',
        deliveryUnknown: false,
        acceptedAt: null,
        acceptedBy: null,
        revokedAt: null,
        revokedBy: null,
      };
      // Reuse the invitation id to prove feedback is scoped to the workspace as well as the row.
      const secondExpiredInvitation = {
        ...firstExpiredInvitation,
        workspaceId: secondWorkspaceId,
        email: 'second-replacement@example.com',
      };
      let activeWorkspaceId = firstWorkspaceId;
      let resolveRequest!: (value: unknown) => void;
      let rejectRequest!: (error: unknown) => void;
      const delayedRequest = new Promise<unknown>((resolve, reject) => {
        resolveRequest = resolve;
        rejectRequest = reject;
      });
      let invitationMutationPending = false;
      const mutateAsync = vi.fn(() => {
        invitationMutationPending = true;
        return delayedRequest;
      });

      vi.mocked(useGetAuthSession).mockImplementation(() => ({
        data: {
          user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' },
        },
        isLoading: false,
        isError: false,
      }) as any);
      vi.mocked(useListAdminMembers).mockReturnValue({
        data: [],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      } as any);
      vi.mocked(useUpdateAdminMember).mockReturnValue({
        isPending: false,
        mutate: vi.fn(),
        reset: vi.fn(),
        error: null,
      } as any);
      vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
        data: [],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      }) as any);
      vi.mocked(useInviteWorkspaceMember).mockReturnValue({
        get isPending() {
          return invitationMutationPending;
        },
        mutateAsync,
      } as any);
      vi.mocked(getListWorkspaceInvitationsQueryKey).mockImplementation((requestedWorkspaceId: string) => [
        `/api/workspaces/${requestedWorkspaceId}/invitations`,
      ] as any);
      vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockImplementation((requestedWorkspaceId: string) => [
        `/api/workspaces/${requestedWorkspaceId}/invitations/history`,
      ] as any);
      vi.mocked(useInfiniteQuery).mockImplementation((options: any) => {
        const historyQueryKey = options.queryKey[0] as string;
        const historyItems = historyQueryKey.includes(firstWorkspaceId)
          ? [firstExpiredInvitation]
          : [secondExpiredInvitation];
        return {
          data: {
            pages: [{ items: historyItems, nextCursor: null }],
            pageParams: [undefined],
          },
          isLoading: false,
          isError: false,
          isFetching: false,
          isFetchingNextPage: false,
          isFetchNextPageError: false,
          hasNextPage: false,
          refetch: vi.fn(),
          fetchNextPage: vi.fn(),
        } as any;
      });

      const view = render(<MembersTab />);
      if (requestType === 'create') {
        fireEvent.change(screen.getByTestId('input-invite-member-email'), {
          target: { value: 'new-member@example.com' },
        });
        fireEvent.click(screen.getByTestId('button-invite-member'));
      } else {
        fireEvent.click(screen.getByTestId(`button-send-replacement-${invitationId}`));
      }

      await waitFor(() => {
        expect(mutateAsync).toHaveBeenCalledWith({
          workspaceId: firstWorkspaceId,
          data: requestType === 'create'
            ? { email: 'new-member@example.com' }
            : {
              email: firstExpiredInvitation.email,
              replacesInvitationId: firstExpiredInvitation.id,
            },
        });
      });
      view.rerender(<MembersTab />);
      const firstWorkspaceInviteButton = screen.getByTestId('button-invite-member');
      const firstWorkspaceReplacementButton = screen.getByTestId(
        `button-send-replacement-${invitationId}`,
      );
      expect(firstWorkspaceInviteButton).toBeDisabled();
      expect(firstWorkspaceInviteButton).toHaveTextContent('Creating invitation…');
      expect(firstWorkspaceReplacementButton).toBeDisabled();
      expect(firstWorkspaceReplacementButton).toHaveTextContent('Sending…');

      activeWorkspaceId = secondWorkspaceId;
      view.rerender(<MembersTab />);
      const secondWorkspaceDraft = 'second-workspace-draft@example.com';
      const secondWorkspaceInviteButton = screen.getByTestId('button-invite-member');
      const secondWorkspaceReplacementButton = screen.getByTestId(
        `button-send-replacement-${invitationId}`,
      );
      expect(secondWorkspaceInviteButton).toBeEnabled();
      expect(secondWorkspaceInviteButton).toHaveTextContent('Invite member');
      expect(secondWorkspaceReplacementButton).toBeEnabled();
      expect(secondWorkspaceReplacementButton).toHaveTextContent('Send replacement');

      activeWorkspaceId = firstWorkspaceId;
      view.rerender(<MembersTab />);
      expect(screen.getByTestId('button-invite-member')).toBeDisabled();
      expect(screen.getByTestId('button-invite-member')).toHaveTextContent('Creating invitation…');
      expect(screen.getByTestId(`button-send-replacement-${invitationId}`)).toBeDisabled();
      expect(screen.getByTestId(`button-send-replacement-${invitationId}`)).toHaveTextContent(
        'Sending…',
      );

      activeWorkspaceId = secondWorkspaceId;
      view.rerender(<MembersTab />);
      if (requestType === 'create') {
        fireEvent.change(screen.getByTestId('input-invite-member-email'), {
          target: { value: secondWorkspaceDraft },
        });
      }
      await act(async () => {
        invitationMutationPending = false;
        if (outcome === 'success') {
          resolveRequest({});
        } else {
          rejectRequest({
            status: 409,
            data: { error: 'A pending invitation already exists for this email in this workspace' },
          });
        }
        await delayedRequest.catch(() => undefined);
      });

      if (requestType === 'create') {
        expect(screen.queryByTestId('status-invite-success')).not.toBeInTheDocument();
        expect(screen.queryByTestId('status-invite-error')).not.toBeInTheDocument();
      } else {
        expect(screen.queryByTestId(`status-replacement-success-${invitationId}`)).not.toBeInTheDocument();
        expect(screen.queryByTestId(`status-replacement-error-${invitationId}`)).not.toBeInTheDocument();
      }
      if (requestType === 'create') {
        expect(screen.getByTestId('input-invite-member-email')).toHaveValue(
          secondWorkspaceDraft,
        );
      }

      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
        queryKey: [`/api/workspaces/${firstWorkspaceId}/invitations`],
      });
      expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: [`/api/workspaces/${secondWorkspaceId}/invitations`],
      });
      if (requestType === 'replacement' && outcome === 'success') {
        expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
          queryKey: [`/api/workspaces/${firstWorkspaceId}/invitations/history`],
        });
        expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
          queryKey: [`/api/workspaces/${secondWorkspaceId}/invitations/history`],
        });
      }

      activeWorkspaceId = firstWorkspaceId;
      view.rerender(<MembersTab />);
      if (requestType === 'create' && outcome === 'success') {
        expect(screen.getByTestId('status-invite-success')).toHaveTextContent(
          'Invitation created for new-member@example.com.',
        );
      } else if (requestType === 'create') {
        expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
          'A pending invitation already exists for this email in this workspace',
        );
      } else if (outcome === 'success') {
        expect(screen.getByTestId(`status-replacement-success-${invitationId}`)).toHaveTextContent(
          'The expired invitation remains in history.',
        );
      } else {
        expect(screen.getByTestId(`status-replacement-error-${invitationId}`)).toHaveTextContent(
          'A pending invitation already exists for this email in this workspace',
        );
      }
    },
  );

  it.each([
    { firstRequestToFinish: 'first' as const },
    { firstRequestToFinish: 'second' as const },
  ] as const)(
    'keeps simultaneous create and replacement progress isolated when the $firstRequestToFinish request finishes first',
    async ({ firstRequestToFinish }) => {
      const firstWorkspaceId = 'workspace-simultaneous-invitation-first';
      const secondWorkspaceId = 'workspace-simultaneous-invitation-second';
      const firstExpiredInvitation = {
        id: 'first-expired-invitation',
        workspaceId: firstWorkspaceId,
        email: 'first-expired@example.com',
        status: 'expired' as const,
        createdAt: '2026-09-01T10:00:00.000Z',
        expiresAt: '2026-09-02T10:00:00.000Z',
        actorUserId: 'workspace-admin',
        deliveryUnknown: false,
        acceptedAt: null,
        acceptedBy: null,
        revokedAt: null,
        revokedBy: null,
      };
      const secondExpiredInvitation = {
        ...firstExpiredInvitation,
        id: 'second-expired-invitation',
        workspaceId: secondWorkspaceId,
        email: 'second-expired@example.com',
      };
      let activeWorkspaceId = firstWorkspaceId;
      const deferredRequests = new Map<string, {
        promise: Promise<unknown>;
        resolve: (value: unknown) => void;
        reject: (error: unknown) => void;
      }>();
      const mutateAsync = vi.fn(({ workspaceId }: { workspaceId: string }) => {
        let resolve!: (value: unknown) => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
          resolve = resolvePromise;
          reject = rejectPromise;
        });
        deferredRequests.set(workspaceId, { promise, resolve, reject });
        return promise;
      });

      vi.mocked(useGetAuthSession).mockImplementation(() => ({
        data: {
          user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' },
        },
        isLoading: false,
        isError: false,
      }) as any);
      vi.mocked(useListAdminMembers).mockReturnValue({
        data: [],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      } as any);
      vi.mocked(useUpdateAdminMember).mockReturnValue({
        isPending: false,
        mutate: vi.fn(),
        reset: vi.fn(),
        error: null,
      } as any);
      vi.mocked(useListWorkspaceInvitations).mockReturnValue({
        data: [],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      } as any);
      vi.mocked(useInviteWorkspaceMember).mockReturnValue({
        isPending: false,
        mutateAsync,
      } as any);
      vi.mocked(getListWorkspaceInvitationsQueryKey).mockImplementation((workspaceId: string) => [
        `/api/workspaces/${workspaceId}/invitations`,
      ] as any);
      vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockImplementation((workspaceId: string) => [
        `/api/workspaces/${workspaceId}/invitations/history`,
      ] as any);
      vi.mocked(useInfiniteQuery).mockImplementation((options: any) => {
        const historyQueryKey = options.queryKey[0] as string;
        const historyItems = historyQueryKey.includes(firstWorkspaceId)
          ? [firstExpiredInvitation]
          : [secondExpiredInvitation];
        return {
          data: {
            pages: [{ items: historyItems, nextCursor: null }],
            pageParams: [undefined],
          },
          isLoading: false,
          isError: false,
          isFetching: false,
          isFetchingNextPage: false,
          isFetchNextPageError: false,
          hasNextPage: false,
          refetch: vi.fn(),
          fetchNextPage: vi.fn(),
        } as any;
      });

      const view = render(<MembersTab />);
      fireEvent.change(screen.getByTestId('input-invite-member-email'), {
        target: { value: 'new-member@example.com' },
      });
      fireEvent.click(screen.getByTestId('button-invite-member'));
      await waitFor(() => {
        expect(mutateAsync).toHaveBeenNthCalledWith(1, {
          workspaceId: firstWorkspaceId,
          data: { email: 'new-member@example.com' },
        });
      });
      expect(screen.getByTestId('button-invite-member')).toBeDisabled();
      expect(screen.getByTestId('button-invite-member')).toHaveTextContent('Creating invitation…');

      activeWorkspaceId = secondWorkspaceId;
      view.rerender(<MembersTab />);
      expect(screen.getByTestId('button-invite-member')).toBeEnabled();
      fireEvent.click(screen.getByTestId(`button-send-replacement-${secondExpiredInvitation.id}`));
      await waitFor(() => {
        expect(mutateAsync).toHaveBeenNthCalledWith(2, {
          workspaceId: secondWorkspaceId,
          data: {
            email: secondExpiredInvitation.email,
            replacesInvitationId: secondExpiredInvitation.id,
          },
        });
      });

      const expectWorkspacePending = (pending: boolean) => {
        const inviteButton = screen.getByTestId('button-invite-member');
        const replacementButton = screen.getByTestId(
          `button-send-replacement-${activeWorkspaceId === firstWorkspaceId
            ? firstExpiredInvitation.id
            : secondExpiredInvitation.id}`,
        );
        if (pending) {
          expect(inviteButton).toBeDisabled();
          expect(replacementButton).toBeDisabled();
        } else {
          expect(inviteButton).toBeEnabled();
          expect(replacementButton).toBeEnabled();
        }
        expect(inviteButton).toHaveTextContent(pending ? 'Creating invitation…' : 'Invite member');
        expect(replacementButton).toHaveTextContent(pending ? 'Sending…' : 'Send replacement');
      };
      expectWorkspacePending(true);

      const firstToFinishWorkspaceId = firstRequestToFinish === 'first'
        ? firstWorkspaceId
        : secondWorkspaceId;
      const stillPendingWorkspaceId = firstRequestToFinish === 'first'
        ? secondWorkspaceId
        : firstWorkspaceId;
      activeWorkspaceId = firstToFinishWorkspaceId;
      view.rerender(<MembersTab />);
      await act(async () => {
        const request = deferredRequests.get(firstToFinishWorkspaceId)!;
        request.reject({
          status: 409,
          data: { error: 'A pending invitation already exists for this email in this workspace' },
        });
        await request.promise.catch(() => undefined);
      });
      await waitFor(() => expectWorkspacePending(false));

      if (firstToFinishWorkspaceId === firstWorkspaceId) {
        expect(await screen.findByTestId('status-invite-error')).toHaveTextContent(
          'A pending invitation already exists for this email in this workspace',
        );
      } else {
        expect(await screen.findByTestId(
          `status-replacement-error-${secondExpiredInvitation.id}`,
        )).toHaveTextContent(
          'A pending invitation already exists for this email in this workspace',
        );
      }

      activeWorkspaceId = stillPendingWorkspaceId;
      view.rerender(<MembersTab />);
      expectWorkspacePending(true);
      await act(async () => {
        const request = deferredRequests.get(stillPendingWorkspaceId)!;
        request.resolve({});
        await request.promise;
      });
      await waitFor(() => expectWorkspacePending(false));

      if (stillPendingWorkspaceId === firstWorkspaceId) {
        expect(await screen.findByTestId('status-invite-success')).toHaveTextContent(
          'Invitation created for new-member@example.com.',
        );
      } else {
        expect(await screen.findByTestId(
          `status-replacement-success-${secondExpiredInvitation.id}`,
        )).toHaveTextContent('The expired invitation remains in history.');
      }
    },
  );

  it('refreshes the selected workspace while another workspace refresh is still pending', async () => {
    let resolveWorkspaceAInvitationRefresh!: (result: { isError: boolean }) => void;
    let resolveWorkspaceAHistoryRefresh!: (result: { isError: boolean }) => void;
    const workspaceAInvitationRequest = new Promise<{ isError: boolean }>((resolve) => {
      resolveWorkspaceAInvitationRefresh = resolve;
    });
    const workspaceAHistoryRequest = new Promise<{ isError: boolean }>((resolve) => {
      resolveWorkspaceAHistoryRefresh = resolve;
    });
    let resolveWorkspaceBInvitationRefresh!: (result: { isError: boolean }) => void;
    let resolveWorkspaceBHistoryRefresh!: (result: { isError: boolean }) => void;
    const workspaceBInvitationRequest = new Promise<{ isError: boolean }>((resolve) => {
      resolveWorkspaceBInvitationRefresh = resolve;
    });
    const workspaceBHistoryRequest = new Promise<{ isError: boolean }>((resolve) => {
      resolveWorkspaceBHistoryRefresh = resolve;
    });
    const refreshWorkspaceAInvitations = vi.fn(() => workspaceAInvitationRequest);
    const refreshWorkspaceAHistory = vi.fn(() => workspaceAHistoryRequest);
    const refreshWorkspaceBInvitations = vi.fn()
      .mockResolvedValueOnce({ isError: true })
      .mockImplementationOnce(() => workspaceBInvitationRequest);
    const refreshWorkspaceBHistory = vi.fn()
      .mockResolvedValueOnce({ isError: true })
      .mockImplementationOnce(() => workspaceBHistoryRequest);

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId: 'workspace-A', role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: vi.fn(),
    } as any);
    vi.mocked(useRevokeWorkspaceInvitation).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockImplementation((workspaceId: string) => [
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);
    vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockImplementation((workspaceId: string) => [
      `/api/workspaces/${workspaceId}/invitations/history`,
    ] as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation((workspaceId: string) => ({
      data: [],
      isLoading: false,
      isError: false,
      refetch: workspaceId === 'workspace-A'
        ? refreshWorkspaceAInvitations
        : refreshWorkspaceBInvitations,
    }) as any);
    vi.mocked(useInfiniteQuery).mockImplementation((options: any) => {
      const historyQueryKey = options.queryKey[0] as string;
      return {
        data: { pages: [], pageParams: [] },
        isLoading: false,
        isError: false,
        isFetching: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        hasNextPage: false,
        refetch: historyQueryKey.includes('workspace-A')
          ? refreshWorkspaceAHistory
          : refreshWorkspaceBHistory,
        fetchNextPage: vi.fn(),
      } as any;
    });

    const view = render(<MembersTab />);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(refreshWorkspaceAInvitations).toHaveBeenCalledTimes(1);
    expect(refreshWorkspaceAHistory).toHaveBeenCalledTimes(1);

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId: 'workspace-B', role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    view.rerender(<MembersTab />);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(refreshWorkspaceBInvitations).toHaveBeenCalledTimes(1);
    expect(refreshWorkspaceBHistory).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByTestId('button-retry-invitation-expiry-refresh')).toBeEnabled();
    });

    fireEvent.click(screen.getByTestId('button-retry-invitation-expiry-refresh'));
    expect(refreshWorkspaceBInvitations).toHaveBeenCalledTimes(2);
    expect(refreshWorkspaceBHistory).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('button-retry-invitation-expiry-refresh')).toBeDisabled();

    await act(async () => {
      resolveWorkspaceAInvitationRefresh({ isError: false });
      resolveWorkspaceAHistoryRefresh({ isError: false });
      await Promise.resolve();
    });
    expect(screen.getByTestId('button-retry-invitation-expiry-refresh')).toBeDisabled();

    await act(async () => {
      resolveWorkspaceBInvitationRefresh({ isError: false });
      resolveWorkspaceBHistoryRefresh({ isError: false });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('state-invitation-expiry-refresh-error')).not.toBeInTheDocument();
    });
  });

  it('rechecks invitation expiry after a browser clock change without losing loaded history pages', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-04T10:00:00.000Z'));

    const workspaceId = 'workspace-expiring-invitation-test';
    const pendingInvitation = {
      id: 'invitation-expiring-soon',
      workspaceId,
      email: 'teammate@example.com',
      expiresAt: '2026-10-04T10:00:10.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const acceptedInvitation = {
      id: 'accepted-invitation-history',
      workspaceId,
      email: 'accepted@example.com',
      status: 'accepted' as const,
      createdAt: '2026-10-02T10:00:00.000Z',
      expiresAt: '2026-10-09T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: '2026-10-03T10:00:00.000Z',
      acceptedBy: 'workspace-member',
      revokedAt: null,
      revokedBy: null,
      supersededBy: null,
    };
    const olderInvitation = {
      ...acceptedInvitation,
      id: 'older-invitation-history',
      email: 'older@example.com',
      createdAt: '2026-10-01T10:00:00.000Z',
    };
    const expiredInvitation = {
      ...pendingInvitation,
      status: 'expired' as const,
      acceptedBy: null,
      revokedAt: null,
      revokedBy: null,
      supersededBy: null,
    };
    const apiClockLagMs = 30_000;
    let pendingInvitations = [pendingInvitation];
    let historyPages: WorkspaceInvitationHistoryPage[] = [
      { items: [acceptedInvitation], nextCursor: 'older-history-cursor' },
      { items: [olderInvitation], nextCursor: 'oldest-history-cursor' },
    ];
    const refetchInvitations = vi.fn(async () => {
      if (Date.now() - apiClockLagMs >= Date.parse(pendingInvitation.expiresAt)) {
        pendingInvitations = [];
      }
      return { isError: false, data: pendingInvitations };
    });
    const refetchInvitationHistory = vi.fn(async () => {
      if (pendingInvitations.length === 0) {
        historyPages = [
          { items: [expiredInvitation, acceptedInvitation], nextCursor: 'older-history-cursor' },
          { items: [olderInvitation], nextCursor: 'oldest-history-cursor' },
        ];
      }
      return { isError: false, data: { pages: historyPages, pageParams: [] } };
    });
    const fetchNextPage = vi.fn();

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: pendingInvitations,
      isLoading: false,
      isError: false,
      refetch: refetchInvitations,
    }) as any);
    vi.mocked(useInfiniteQuery).mockImplementation(() => ({
      data: { pages: historyPages, pageParams: [undefined, 'older-history-cursor'] },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: true,
      refetch: refetchInvitationHistory,
      fetchNextPage,
    }) as any);
    vi.mocked(useRevokeWorkspaceInvitation).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: vi.fn(),
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);
    vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations/history`,
    ] as any);

    const view = render(<MembersTab />);

    expect(screen.getByTestId('row-pending-invitation-invitation-expiring-soon')).toBeInTheDocument();
    expect(screen.queryByTestId('row-invitation-history-invitation-expiring-soon')).not.toBeInTheDocument();
    expect(screen.getByTestId('row-invitation-history-accepted-invitation-history')).toBeInTheDocument();
    expect(screen.getByTestId('row-invitation-history-older-invitation-history')).toBeInTheDocument();

    // The original check is scheduled for just after expiry. Move the browser
    // clock back so that check has to recover instead of waiting an hour.
    vi.setSystemTime(new Date('2026-10-04T09:00:00.000Z'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.resolve();
    });
    expect(refetchInvitations).not.toHaveBeenCalled();
    expect(refetchInvitationHistory).not.toHaveBeenCalled();

    // Move the device clock forward past expiry after the check was rescheduled.
    vi.setSystemTime(new Date('2026-10-04T10:00:10.000Z'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.resolve();
    });
    view.rerender(<MembersTab />);

    expect(refetchInvitations).toHaveBeenCalledTimes(1);
    expect(refetchInvitationHistory).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('row-pending-invitation-invitation-expiring-soon')).toBeInTheDocument();
    expect(screen.queryByTestId('row-invitation-history-invitation-expiring-soon')).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.resolve();
    });
    view.rerender(<MembersTab />);

    expect(refetchInvitations).toHaveBeenCalledTimes(2);
    expect(refetchInvitationHistory).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('row-pending-invitation-invitation-expiring-soon')).not.toBeInTheDocument();
    expect(screen.getByTestId('row-invitation-history-invitation-expiring-soon')).toHaveTextContent('expired');
    expect(screen.getByTestId('button-send-replacement-invitation-expiring-soon')).toBeEnabled();
    expect(screen.getAllByTestId('row-invitation-history-accepted-invitation-history')).toHaveLength(1);
    expect(screen.getAllByTestId('row-invitation-history-older-invitation-history')).toHaveLength(1);
    expect(screen.getByTestId('button-load-more-invitation-history')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('button-load-more-invitation-history'));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      failedFirst: 'pending invitations',
      pendingFailures: [true, false, false],
      historyFailures: [false, true, false],
    },
    {
      failedFirst: 'invitation history',
      pendingFailures: [false, true, false],
      historyFailures: [true, false, false],
    },
  ])(
    'keeps the invitation warning until both refreshes succeed when $failedFirst fails first',
    async ({ pendingFailures, historyFailures }) => {
      const workspaceId = 'workspace-one-sided-invitation-refresh-test';
      const pendingInvitation = {
        id: 'cached-pending-invitation',
        workspaceId,
        email: 'pending@example.com',
        expiresAt: '2027-10-06T10:00:00.000Z',
        actorUserId: 'workspace-admin',
        deliveryUnknown: false,
        acceptedAt: null,
        createdAt: '2026-10-05T10:00:00.000Z',
      };
      const historyInvitation = {
        id: 'cached-history-invitation',
        workspaceId,
        email: 'history@example.com',
        status: 'accepted' as const,
        createdAt: '2026-10-04T10:00:00.000Z',
        expiresAt: '2026-10-11T10:00:00.000Z',
        actorUserId: 'workspace-admin',
        deliveryUnknown: false,
        acceptedAt: '2026-10-05T10:00:00.000Z',
        acceptedBy: 'workspace-member',
        revokedAt: null,
        revokedBy: null,
      };
      let pendingAttempt = 0;
      let historyAttempt = 0;
      const refetchInvitations = vi.fn(async () => ({
        isError: pendingFailures[pendingAttempt++] ?? false,
      }));
      const refetchInvitationHistory = vi.fn(async () => ({
        isError: historyFailures[historyAttempt++] ?? false,
      }));

      vi.mocked(useGetAuthSession).mockReturnValue({
        data: { user: { workspaceId, role: 'admin', status: 'active' } },
        isLoading: false,
        isError: false,
      } as any);
      vi.mocked(useUpdateAdminMember).mockReturnValue({
        isPending: false,
        mutate: vi.fn(),
        reset: vi.fn(),
        error: null,
      } as any);
      vi.mocked(useListWorkspaceInvitations).mockReturnValue({
        data: [pendingInvitation],
        isLoading: false,
        isError: false,
        refetch: refetchInvitations,
      } as any);
      vi.mocked(useInfiniteQuery).mockReturnValue({
        data: { pages: [{ items: [historyInvitation], nextCursor: null }], pageParams: [undefined] },
        isLoading: false,
        isError: false,
        isFetching: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        hasNextPage: false,
        refetch: refetchInvitationHistory,
        fetchNextPage: vi.fn(),
      } as any);

      render(<MembersTab />);

      const expectCachedRowsVisible = () => {
        expect(screen.getByTestId(`row-pending-invitation-${pendingInvitation.id}`)).toBeInTheDocument();
        expect(screen.getByTestId(`row-invitation-history-${historyInvitation.id}`)).toBeInTheDocument();
      };
      const retry = async () => {
        await act(async () => {
          fireEvent.click(screen.getByTestId('button-retry-invitation-expiry-refresh'));
          await Promise.resolve();
          await Promise.resolve();
        });
      };

      expectCachedRowsVisible();
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('state-invitation-expiry-refresh-error')).toBeInTheDocument();
      expectCachedRowsVisible();

      await retry();
      expect(screen.getByTestId('state-invitation-expiry-refresh-error')).toBeInTheDocument();
      expectCachedRowsVisible();

      await retry();
      expect(screen.queryByTestId('state-invitation-expiry-refresh-error')).not.toBeInTheDocument();
      expectCachedRowsVisible();
      expect(refetchInvitations).toHaveBeenCalledTimes(3);
      expect(refetchInvitationHistory).toHaveBeenCalledTimes(3);
    },
  );

  it('warns about cached pending invitations after a background refresh fails and clears after retry', async () => {
    const workspaceId = 'workspace-background-invitation-refresh-error-test';
    const cachedInvitation = {
      id: 'cached-background-pending-invitation',
      workspaceId,
      email: 'pending@example.com',
      expiresAt: '2027-10-06T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: true,
      acceptedAt: null,
      createdAt: '2026-10-05T10:00:00.000Z',
    };
    const cachedExpiredInvitation = {
      id: 'cached-background-expired-invitation',
      workspaceId,
      email: 'expired@example.com',
      status: 'expired' as const,
      expiresAt: '2026-10-01T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: null,
      acceptedBy: null,
      createdAt: '2026-09-30T10:00:00.000Z',
      revokedAt: null,
      revokedBy: null,
    };
    let pendingQueryError = true;
    const refetchInvitations = vi.fn(async () => {
      pendingQueryError = false;
      return { isError: false, data: [cachedInvitation] };
    });
    const refetchInvitationHistory = vi.fn(async () => ({ isError: false }));

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: [cachedInvitation],
      isLoading: false,
      isError: pendingQueryError,
      refetch: refetchInvitations,
    }) as any);
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: { pages: [{ items: [cachedExpiredInvitation], nextCursor: null }], pageParams: [undefined] },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: false,
      refetch: refetchInvitationHistory,
      fetchNextPage: vi.fn(),
    } as any);

    render(<MembersTab />);

    expect(screen.getByTestId('state-invitation-expiry-refresh-error')).toHaveTextContent(
      'revoke controls and delivery guidance may be stale',
    );
    expect(screen.getByTestId(`row-pending-invitation-${cachedInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`button-revoke-invitation-${cachedInvitation.id}`)).toBeDisabled();
    expect(screen.getByTestId(`button-send-replacement-${cachedExpiredInvitation.id}`)).toBeDisabled();
    expect(screen.getByTestId(`status-invitation-delivery-stale-${cachedInvitation.id}`)).toHaveTextContent(
      'Delivery details may have changed.',
    );
    expect(screen.queryByTestId(`status-invitation-delivery-unknown-${cachedInvitation.id}`)).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('button-retry-invitation-expiry-refresh'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(refetchInvitations).toHaveBeenCalledTimes(1);
    expect(refetchInvitationHistory).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('state-invitation-expiry-refresh-error')).not.toBeInTheDocument();
    expect(screen.getByTestId(`row-pending-invitation-${cachedInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`button-revoke-invitation-${cachedInvitation.id}`)).toBeEnabled();
    expect(screen.getByTestId(`button-send-replacement-${cachedExpiredInvitation.id}`)).toBeEnabled();
    expect(screen.getByTestId(`status-invitation-delivery-unknown-${cachedInvitation.id}`)).toBeInTheDocument();
  });

  it('refreshes an open revoke confirmation before acting on stale invitation data', async () => {
    const workspaceId = 'workspace-stale-revoke-confirmation-test';
    const invitation = {
      id: 'invitation-stale-revoke-confirmation',
      workspaceId,
      email: 'pending@example.com',
      expiresAt: '2027-10-06T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: null,
      createdAt: '2026-10-05T10:00:00.000Z',
    };
    let visibleInvitations = [invitation];
    let pendingQueryError = false;
    const refetchInvitations = vi.fn(async () => {
      visibleInvitations = [];
      pendingQueryError = false;
      return { isError: false, data: [] };
    });
    const refetchInvitationHistory = vi.fn(async () => ({
      isError: false,
      data: { pages: [], pageParams: [] },
    }));
    const revokeMutate = vi.fn();

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: visibleInvitations,
      isLoading: false,
      isError: pendingQueryError,
      refetch: refetchInvitations,
    }) as any);
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: { pages: [], pageParams: [] },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: false,
      refetch: refetchInvitationHistory,
      fetchNextPage: vi.fn(),
    } as any);
    vi.mocked(useRevokeWorkspaceInvitation).mockReturnValue({
      isPending: false,
      mutate: revokeMutate,
      reset: vi.fn(),
      error: null,
    } as any);

    const view = render(<MembersTab />);

    fireEvent.click(screen.getByTestId(`button-revoke-invitation-${invitation.id}`));
    expect(screen.getByRole('button', { name: 'Revoke invitation' })).toBeInTheDocument();

    pendingQueryError = true;
    view.rerender(<MembersTab />);
    expect(screen.getByTestId('state-invitation-expiry-refresh-error')).toBeInTheDocument();
    expect(screen.getByTestId(`row-pending-invitation-${invitation.id}`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke invitation' }));
    await waitFor(() => {
      expect(refetchInvitations).toHaveBeenCalledTimes(1);
      expect(refetchInvitationHistory).toHaveBeenCalledTimes(1);
      expect(revokeMutate).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Revoke invitation' })).not.toBeInTheDocument();
      expect(screen.getByTestId('status-invitation-action-recovery')).toHaveTextContent(
        'This invitation is no longer pending.',
      );
      expect(screen.queryByTestId(`row-pending-invitation-${invitation.id}`)).not.toBeInTheDocument();
    });
  });

  it('clears the cached invitation warning after the automatic poll recovers', async () => {
    vi.useFakeTimers();

    const workspaceId = 'workspace-automatic-invitation-refresh-recovery-test';
    const cachedInvitation = {
      id: 'cached-automatic-pending-invitation',
      workspaceId,
      email: 'cached-pending@example.com',
      expiresAt: '2027-10-06T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: null,
      createdAt: '2026-10-05T10:00:00.000Z',
    };
    const refreshedInvitation = {
      ...cachedInvitation,
      id: 'refreshed-automatic-pending-invitation',
      email: 'refreshed-pending@example.com',
    };
    let pendingQueryError = true;
    let pendingInvitations = [cachedInvitation];
    let pollIntervalMs = 0;
    const refetchInvitations = vi.fn(async () => {
      pendingQueryError = false;
      pendingInvitations = [cachedInvitation, refreshedInvitation];
      return { isError: false, data: pendingInvitations };
    });
    const refetchInvitationHistory = vi.fn(async () => ({ isError: false }));

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation((_workspaceId, options) => {
      pollIntervalMs = options?.query?.refetchInterval as number;
      return {
        data: pendingInvitations,
        isLoading: false,
        isError: pendingQueryError,
        refetch: refetchInvitations,
      } as any;
    });
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: { pages: [], pageParams: [] },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: false,
      refetch: refetchInvitationHistory,
      fetchNextPage: vi.fn(),
    } as any);

    const view = render(<MembersTab />);

    expect(pollIntervalMs).toBe(30_000);
    expect(screen.getByTestId('state-invitation-expiry-refresh-error')).toBeInTheDocument();
    expect(screen.getByTestId(`row-pending-invitation-${cachedInvitation.id}`)).toBeInTheDocument();

    const automaticPoll = window.setInterval(() => {
      void refetchInvitations();
      view.rerender(<MembersTab />);
    }, pollIntervalMs);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(pollIntervalMs);
      });
    } finally {
      window.clearInterval(automaticPoll);
    }

    expect(refetchInvitations).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('button-retry-invitation-expiry-refresh')).not.toBeInTheDocument();
    expect(screen.queryByTestId('state-invitation-expiry-refresh-error')).not.toBeInTheDocument();
    expect(screen.getByTestId(`row-pending-invitation-${cachedInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`row-pending-invitation-${refreshedInvitation.id}`)).toBeInTheDocument();
  });

  it('shows expiry refresh failures without hiding loaded pages and lets admins retry successfully', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-06T10:00:00.000Z'));

    const workspaceId = 'workspace-expiry-refresh-retry-test';
    const pendingInvitation = {
      id: 'pending-expiring-invitation',
      workspaceId,
      email: 'pending@example.com',
      expiresAt: '2026-10-06T10:00:05.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: null,
      createdAt: '2026-10-05T10:00:00.000Z',
    };
    const firstHistoryInvitation = {
      id: 'first-history-page-invitation',
      workspaceId,
      email: 'first-history@example.com',
      status: 'accepted' as const,
      createdAt: '2026-10-04T10:00:00.000Z',
      expiresAt: '2026-10-11T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: '2026-10-05T10:00:00.000Z',
      acceptedBy: 'workspace-member',
      revokedAt: null,
      revokedBy: null,
      supersededBy: null,
    };
    const olderHistoryInvitation = {
      ...firstHistoryInvitation,
      id: 'older-history-page-invitation',
      email: 'older-history@example.com',
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const expiredInvitation = {
      ...pendingInvitation,
      status: 'expired' as const,
      acceptedBy: null,
      revokedAt: null,
      revokedBy: null,
      supersededBy: null,
    };
    let pendingInvitations = [pendingInvitation];
    let pendingQueryError = false;
    let historyQueryError = false;
    let recovered = false;
    let historyPages: WorkspaceInvitationHistoryPage[] = [
      { items: [firstHistoryInvitation], nextCursor: 'older-history-cursor' },
      { items: [olderHistoryInvitation], nextCursor: 'oldest-history-cursor' },
    ];
    const refetchInvitations = vi.fn(async () => {
      if (!recovered) {
        pendingQueryError = true;
        return { isError: true };
      }
      pendingInvitations = [];
      pendingQueryError = false;
      return { isError: false };
    });
    const refetchInvitationHistory = vi.fn(async () => {
      if (!recovered) {
        historyQueryError = true;
        return { isError: true };
      }
      historyPages = [
        {
          items: [expiredInvitation, firstHistoryInvitation],
          nextCursor: 'older-history-cursor',
        },
        { items: [olderHistoryInvitation], nextCursor: 'oldest-history-cursor' },
      ];
      historyQueryError = false;
      return { isError: false };
    });
    const fetchNextPage = vi.fn();

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: pendingInvitations,
      isLoading: false,
      isError: pendingQueryError,
      refetch: refetchInvitations,
    }) as any);
    vi.mocked(useInfiniteQuery).mockImplementation(() => ({
      data: { pages: historyPages, pageParams: [undefined, 'older-history-cursor'] },
      isLoading: false,
      isError: historyQueryError,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: true,
      refetch: refetchInvitationHistory,
      fetchNextPage,
    }) as any);

    const view = render(<MembersTab />);
    expect(screen.getByTestId(`row-pending-invitation-${pendingInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`row-invitation-history-${firstHistoryInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`row-invitation-history-${olderHistoryInvitation.id}`)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    view.rerender(<MembersTab />);

    expect(screen.getByTestId('state-invitation-expiry-refresh-error')).toHaveTextContent(
      'Pending invitations and history may be out of date.',
    );
    expect(screen.getByTestId(`row-pending-invitation-${pendingInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`row-invitation-history-${firstHistoryInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`row-invitation-history-${olderHistoryInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId('button-load-more-invitation-history')).toBeInTheDocument();

    recovered = true;
    await act(async () => {
      fireEvent.click(screen.getByTestId('button-retry-invitation-expiry-refresh'));
      await Promise.resolve();
      await Promise.resolve();
    });
    view.rerender(<MembersTab />);

    expect(refetchInvitations).toHaveBeenCalledTimes(2);
    expect(refetchInvitationHistory).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('state-invitation-expiry-refresh-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId(`row-pending-invitation-${pendingInvitation.id}`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`row-invitation-history-${expiredInvitation.id}`)).toHaveTextContent('expired');
    expect(screen.getByTestId(`row-invitation-history-${firstHistoryInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`row-invitation-history-${olderHistoryInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId('button-load-more-invitation-history')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('button-load-more-invitation-history'));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('warns when a manual history refresh fails and clears the warning after retry succeeds', async () => {
    const workspaceId = 'workspace-manual-history-refresh-test';
    const cachedHistoryInvitation = {
      id: 'cached-history-refresh-invitation',
      workspaceId,
      email: 'cached-history@example.com',
      status: 'accepted' as const,
      createdAt: '2026-10-04T10:00:00.000Z',
      expiresAt: '2026-10-11T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: '2026-10-05T10:00:00.000Z',
      acceptedBy: 'workspace-member',
      revokedAt: null,
      revokedBy: null,
    };
    const refetchInvitationHistory = vi.fn()
      .mockResolvedValueOnce({ isError: true })
      .mockResolvedValueOnce({ isError: false });

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: {
        pages: [{ items: [cachedHistoryInvitation], nextCursor: null }],
        pageParams: [undefined],
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: false,
      refetch: refetchInvitationHistory,
      fetchNextPage: vi.fn(),
    } as any);

    render(<MembersTab />);

    expect(screen.getByTestId(`row-invitation-history-${cachedHistoryInvitation.id}`)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('button-refresh-invitation-history'));

    await waitFor(() => {
      expect(screen.getByTestId('state-invitation-history-refresh-error')).toHaveTextContent(
        'The rows below may be out of date.',
      );
    });
    expect(screen.getByTestId(`row-invitation-history-${cachedHistoryInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId('button-retry-invitation-history-refresh')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('button-retry-invitation-history-refresh'));

    await waitFor(() => {
      expect(screen.queryByTestId('state-invitation-history-refresh-error')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId(`row-invitation-history-${cachedHistoryInvitation.id}`)).toBeInTheDocument();
    expect(refetchInvitationHistory).toHaveBeenCalledTimes(2);
  });

  it('does not show a delayed history refresh failure after switching workspaces', async () => {
    const firstWorkspaceId = 'workspace-delayed-history-refresh-first';
    const secondWorkspaceId = 'workspace-delayed-history-refresh-second';
    const firstHistoryInvitation = {
      id: 'first-workspace-history-invitation',
      workspaceId: firstWorkspaceId,
      email: 'first@example.com',
      status: 'accepted' as const,
      createdAt: '2026-10-04T10:00:00.000Z',
      expiresAt: '2026-10-11T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: '2026-10-05T10:00:00.000Z',
      acceptedBy: 'workspace-member',
      revokedAt: null,
      revokedBy: null,
    };
    const secondHistoryInvitation = {
      ...firstHistoryInvitation,
      id: 'second-workspace-history-invitation',
      workspaceId: secondWorkspaceId,
      email: 'second@example.com',
    };
    let activeWorkspaceId = firstWorkspaceId;
    let resolveDelayedRefresh!: (result: { isError: boolean }) => void;
    const delayedRefreshResult = new Promise<{ isError: boolean }>((resolve) => {
      resolveDelayedRefresh = resolve;
    });
    const refetchFirstWorkspaceHistory = vi.fn(() => delayedRefreshResult);
    const refetchSecondWorkspaceHistory = vi.fn().mockResolvedValue({ isError: false });

    vi.mocked(useGetAuthSession).mockImplementation(() => ({
      data: {
        user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' },
      },
      isLoading: false,
      isError: false,
    }) as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useInfiniteQuery).mockImplementation(() => ({
      data: {
        pages: [{
          items: [activeWorkspaceId === firstWorkspaceId
            ? firstHistoryInvitation
            : secondHistoryInvitation],
          nextCursor: null,
        }],
        pageParams: [undefined],
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: false,
      refetch: activeWorkspaceId === firstWorkspaceId
        ? refetchFirstWorkspaceHistory
        : refetchSecondWorkspaceHistory,
      fetchNextPage: vi.fn(),
    }) as any);

    const view = render(<MembersTab />);
    fireEvent.click(screen.getByTestId('button-refresh-invitation-history'));

    activeWorkspaceId = secondWorkspaceId;
    view.rerender(<MembersTab />);
    expect(screen.getByTestId(`row-invitation-history-${secondHistoryInvitation.id}`)).toBeInTheDocument();

    await act(async () => {
      resolveDelayedRefresh({ isError: true });
      await delayedRefreshResult;
    });

    expect(screen.queryByTestId('state-invitation-history-refresh-error')).not.toBeInTheDocument();
    expect(refetchFirstWorkspaceHistory).toHaveBeenCalledTimes(1);
    expect(refetchSecondWorkspaceHistory).not.toHaveBeenCalled();
  });

  it('does not show a delayed automatic invitation refresh failure after switching workspaces', async () => {
    const firstWorkspaceId = 'workspace-delayed-automatic-refresh-first';
    const secondWorkspaceId = 'workspace-delayed-automatic-refresh-second';
    const firstPendingInvitation = {
      id: 'first-workspace-pending-invitation',
      workspaceId: firstWorkspaceId,
      email: 'first-pending@example.com',
      expiresAt: '2027-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: null,
      createdAt: '2026-10-05T10:00:00.000Z',
    };
    const secondPendingInvitation = {
      ...firstPendingInvitation,
      id: 'second-workspace-pending-invitation',
      workspaceId: secondWorkspaceId,
      email: 'second-pending@example.com',
    };
    const firstHistoryInvitation = {
      id: 'first-workspace-history-invitation',
      workspaceId: firstWorkspaceId,
      email: 'first-history@example.com',
      status: 'accepted' as const,
      createdAt: '2026-10-04T10:00:00.000Z',
      expiresAt: '2026-10-11T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: '2026-10-05T10:00:00.000Z',
      acceptedBy: 'workspace-member',
      revokedAt: null,
      revokedBy: null,
    };
    const secondHistoryInvitation = {
      ...firstHistoryInvitation,
      id: 'second-workspace-history-invitation',
      workspaceId: secondWorkspaceId,
      email: 'second-history@example.com',
    };
    let activeWorkspaceId = firstWorkspaceId;
    let rejectDelayedRefresh!: (error: Error) => void;
    const delayedInvitationRefresh = new Promise<{ isError: boolean }>((_resolve, reject) => {
      rejectDelayedRefresh = reject;
    });
    const refetchFirstWorkspaceInvitations = vi.fn(() => delayedInvitationRefresh);
    const refetchSecondWorkspaceInvitations = vi.fn().mockResolvedValue({ isError: false });
    const refetchFirstWorkspaceHistory = vi.fn().mockResolvedValue({ isError: false });
    const refetchSecondWorkspaceHistory = vi.fn().mockResolvedValue({ isError: false });

    vi.mocked(useGetAuthSession).mockImplementation(() => ({
      data: {
        user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' },
      },
      isLoading: false,
      isError: false,
    }) as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: activeWorkspaceId === firstWorkspaceId
        ? [firstPendingInvitation]
        : [secondPendingInvitation],
      isLoading: false,
      isError: false,
      refetch: activeWorkspaceId === firstWorkspaceId
        ? refetchFirstWorkspaceInvitations
        : refetchSecondWorkspaceInvitations,
    }) as any);
    vi.mocked(useInfiniteQuery).mockImplementation(() => ({
      data: {
        pages: [{
          items: [activeWorkspaceId === firstWorkspaceId
            ? firstHistoryInvitation
            : secondHistoryInvitation],
          nextCursor: null,
        }],
        pageParams: [undefined],
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: false,
      refetch: activeWorkspaceId === firstWorkspaceId
        ? refetchFirstWorkspaceHistory
        : refetchSecondWorkspaceHistory,
      fetchNextPage: vi.fn(),
    }) as any);

    const view = render(<MembersTab />);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });

    expect(refetchFirstWorkspaceInvitations).toHaveBeenCalledTimes(1);
    expect(refetchFirstWorkspaceHistory).toHaveBeenCalledTimes(1);

    activeWorkspaceId = secondWorkspaceId;
    view.rerender(<MembersTab />);
    expect(screen.getByTestId(`row-pending-invitation-${secondPendingInvitation.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId('state-invitation-expiry-refresh-error')).not.toBeInTheDocument();

    await act(async () => {
      rejectDelayedRefresh(new Error('First workspace invitation refresh failed'));
      await delayedInvitationRefresh.catch(() => undefined);
      await Promise.resolve();
    });

    expect(screen.queryByTestId('state-invitation-expiry-refresh-error')).not.toBeInTheDocument();
    expect(screen.getByTestId(`row-pending-invitation-${secondPendingInvitation.id}`)).toBeInTheDocument();
    expect(refetchSecondWorkspaceInvitations).not.toHaveBeenCalled();
    expect(refetchSecondWorkspaceHistory).not.toHaveBeenCalled();
  });

  it('refreshes pending invitations and loaded history when the page returns from the background', async () => {
    const workspaceId = 'workspace-invitation-visibility-test';
    const pendingInvitation = {
      id: 'pending-before-restore',
      workspaceId,
      email: 'pending@example.com',
      expiresAt: '2027-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const refreshedPendingInvitation = {
      ...pendingInvitation,
      id: 'pending-after-restore',
      email: 'new-pending@example.com',
    };
    const historyInvitation = {
      id: 'history-after-restore',
      workspaceId,
      email: 'history@example.com',
      status: 'accepted' as const,
      createdAt: '2026-10-02T10:00:00.000Z',
      expiresAt: '2026-10-09T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: '2026-10-03T10:00:00.000Z',
      acceptedBy: 'workspace-member',
      revokedAt: null,
      revokedBy: null,
      supersededBy: null,
    };
    const refreshedHistoryInvitation = {
      ...historyInvitation,
      id: 'new-history-after-restore',
      email: 'new-history@example.com',
    };
    const olderHistoryInvitation = {
      ...historyInvitation,
      id: 'older-history-after-restore',
      email: 'older@example.com',
      createdAt: '2026-10-01T10:00:00.000Z',
    };
    let pendingInvitations = [pendingInvitation];
    let historyPages: WorkspaceInvitationHistoryPage[] = [
      { items: [historyInvitation], nextCursor: 'older-history-cursor' },
      { items: [olderHistoryInvitation], nextCursor: 'oldest-history-cursor' },
    ];
    const refetchInvitations = vi.fn(async () => {
      pendingInvitations = [refreshedPendingInvitation];
    });
    const refetchInvitationHistory = vi.fn(async () => {
      historyPages = [
        {
          items: [refreshedHistoryInvitation, historyInvitation],
          nextCursor: 'older-history-cursor',
        },
        { items: [olderHistoryInvitation], nextCursor: 'oldest-history-cursor' },
      ];
    });
    const fetchNextPage = vi.fn();

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: pendingInvitations,
      isLoading: false,
      isError: false,
      refetch: refetchInvitations,
    }) as any);
    vi.mocked(useInfiniteQuery).mockImplementation(() => ({
      data: {
        pages: historyPages,
        pageParams: [undefined, 'older-history-cursor'],
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: true,
      refetch: refetchInvitationHistory,
      fetchNextPage,
    }) as any);

    const view = render(<MembersTab />);
    const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    try {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      fireEvent(document, new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });
      fireEvent(document, new Event('visibilitychange'));

      await waitFor(() => {
        expect(refetchInvitations).toHaveBeenCalledTimes(1);
        expect(refetchInvitationHistory).toHaveBeenCalledTimes(1);
      });
      view.rerender(<MembersTab />);

      expect(screen.getByTestId(`row-pending-invitation-${refreshedPendingInvitation.id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`row-invitation-history-${refreshedHistoryInvitation.id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`row-invitation-history-${historyInvitation.id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`row-invitation-history-${olderHistoryInvitation.id}`)).toBeInTheDocument();
      expect(screen.getByTestId('button-load-more-invitation-history')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('button-load-more-invitation-history'));
      expect(fetchNextPage).toHaveBeenCalledTimes(1);

      fireEvent.blur(window);
      fireEvent.focus(window);
      await waitFor(() => {
        expect(refetchInvitations).toHaveBeenCalledTimes(2);
        expect(refetchInvitationHistory).toHaveBeenCalledTimes(2);
      });
    } finally {
      if (originalVisibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', originalVisibilityDescriptor);
      } else {
        delete (document as Document & { visibilityState?: DocumentVisibilityState }).visibilityState;
      }
    }
  });

  it('keeps two open administrator views current as another admin creates and revokes invitations', async () => {
    const workspaceId = 'workspace-shared-invitation-refresh-test';
    const initialInvitation = {
      id: 'invitation-revoked-by-another-admin',
      workspaceId,
      email: 'initial@example.com',
      expiresAt: '2027-10-10T10:00:00.000Z',
      actorUserId: 'admin-one',
      deliveryUnknown: false,
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const remoteInvitation = {
      ...initialInvitation,
      id: 'invitation-created-by-another-admin',
      email: 'remote@example.com',
      actorUserId: 'admin-two',
      deliveryUnknown: true,
      deliveryRejectedCleanupPending: false,
    };
    let pendingInvitations = [initialInvitation];
    let sessionCall = 0;
    const refetchInvitations = vi.fn(async () => ({
      isError: false,
      data: pendingInvitations,
    }));
    const invitationQueryOptions: unknown[] = [];

    vi.mocked(useGetAuthSession).mockImplementation(() => {
      const adminId = sessionCall++ % 2 === 0 ? 'admin-one' : 'admin-two';
      return {
        data: { user: { id: adminId, workspaceId, role: 'admin', status: 'active' } },
        isLoading: false,
        isError: false,
      } as any;
    });
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation((_workspaceId, options) => {
      invitationQueryOptions.push(options?.query);
      return {
        data: pendingInvitations,
        isLoading: false,
        isError: false,
        refetch: refetchInvitations,
      } as any;
    });
    vi.mocked(useRevokeWorkspaceInvitation).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: vi.fn(),
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockImplementation((id: string) => [
      `/api/workspaces/${id}/invitations`,
    ] as any);
    vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockImplementation((id: string) => [
      `/api/workspaces/${id}/invitations/history`,
    ] as any);

    const view = render(
      <>
        <MembersTab />
        <MembersTab />
      </>,
    );

    const initialQueryOptions = invitationQueryOptions.slice(0, 2) as Array<{
      queryKey: unknown;
      refetchInterval?: number;
    }>;
    expect(initialQueryOptions).toHaveLength(2);
    expect(initialQueryOptions[0].queryKey).toEqual(initialQueryOptions[1].queryKey);
    expect(initialQueryOptions.map((options) => options.refetchInterval)).toEqual([30_000, 30_000]);
    expect(screen.getAllByTestId(
      `button-revoke-invitation-${initialInvitation.id}`,
    )).toHaveLength(2);

    pendingInvitations = [initialInvitation, remoteInvitation];
    await act(async () => {
      await refetchInvitations();
    });
    view.rerender(
      <>
        <MembersTab />
        <MembersTab />
      </>,
    );

    expect(screen.getAllByTestId(`row-pending-invitation-${remoteInvitation.id}`)).toHaveLength(2);
    expect(screen.getAllByTestId(
      `status-invitation-delivery-unknown-${remoteInvitation.id}`,
    )).toHaveLength(2);
    expect(screen.getAllByTestId(
      `button-revoke-invitation-${remoteInvitation.id}`,
    )).toHaveLength(2);

    pendingInvitations = [remoteInvitation];
    await act(async () => {
      await refetchInvitations();
    });
    view.rerender(
      <>
        <MembersTab />
        <MembersTab />
      </>,
    );

    expect(screen.queryAllByTestId(
      `row-pending-invitation-${initialInvitation.id}`,
    )).toHaveLength(0);
    expect(screen.queryAllByTestId(
      `button-revoke-invitation-${initialInvitation.id}`,
    )).toHaveLength(0);
    expect(screen.getAllByTestId(
      `status-invitation-delivery-unknown-${remoteInvitation.id}`,
    )).toHaveLength(2);
  });

  it('shows the server conflict and refreshed pending invitation after a duplicate invite', async () => {
    const workspaceId = 'workspace-duplicate-invitation-test';
    const invitation = {
      id: 'existing-pending-invitation',
      workspaceId,
      email: 'teammate@example.com',
      expiresAt: '2026-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const conflictMessage = 'A pending invitation already exists for this email in this workspace';
    let pendingInvitations: typeof invitation[] = [];

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: pendingInvitations,
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any));
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: vi.fn().mockRejectedValue({
        status: 409,
        data: {
          error: conflictMessage,
          existingInvitationId: invitation.id,
          expiresAt: invitation.expiresAt,
        },
      }),
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);
    queryClient.invalidateQueries.mockImplementation(async () => {
      pendingInvitations = [invitation];
    });

    render(<MembersTab />);

    fireEvent.change(screen.getByTestId('input-invite-member-email'), {
      target: { value: invitation.email },
    });
    fireEvent.click(screen.getByTestId('button-invite-member'));

    await waitFor(() => {
      expect(screen.getByTestId('status-invite-error')).toHaveTextContent(conflictMessage);
    });
    await waitFor(() => {
      expect(screen.getByTestId(`text-invitation-email-${invitation.id}`)).toHaveTextContent(
        invitation.email,
      );
    });
    expect(screen.getByTestId(`button-revoke-invitation-${invitation.id}`)).toBeInTheDocument();
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [`/api/workspaces/${workspaceId}/invitations`],
    });
  });

  it('highlights a rejected invitation retained after cleanup failure so admins can revoke and retry', async () => {
    const workspaceId = 'workspace-rejected-invitation-cleanup-test';
    const invitation = {
      id: 'rejected-invitation-needs-revoke',
      workspaceId,
      email: 'teammate@example.com',
      expiresAt: '2026-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const rejectedCleanupError = {
      status: 503,
      data: {
        error: 'Invitation email was rejected; automatic cleanup is queued and may take time. Revoke the retained invitation before retrying',
        invitationId: invitation.id,
      },
    };
    const revoke = vi.fn((_variables: unknown, options?: { onSuccess?: () => void }) => {
      options?.onSuccess?.();
    });
    const inviteMutateAsync = vi.fn()
      .mockRejectedValueOnce(rejectedCleanupError)
      .mockResolvedValueOnce({});

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockReturnValue({
      data: [invitation],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useRevokeWorkspaceInvitation).mockReturnValue({
      isPending: false,
      mutate: revoke,
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: inviteMutateAsync,
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);
    vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations/history`,
    ] as any);

    render(<MembersTab />);

    fireEvent.change(screen.getByTestId('input-invite-member-email'), {
      target: { value: invitation.email },
    });
    fireEvent.click(screen.getByTestId('button-invite-member'));

    await waitFor(() => {
      expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
        'Automatic cleanup is queued and may take some time',
      );
      expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
        'revoke the highlighted pending invitation below if you need to retry sooner',
      );
      expect(screen.getByTestId(
        `status-invitation-rejected-cleanup-failed-${invitation.id}`,
      )).toHaveTextContent('Automatic cleanup is queued and may take some time');
    });
    expect(screen.getByTestId(`button-revoke-invitation-${invitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId('input-invite-member-email')).toHaveValue(invitation.email);

    fireEvent.click(screen.getByTestId(`button-revoke-invitation-${invitation.id}`));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke invitation' }));
    expect(revoke).toHaveBeenCalledWith(
      { workspaceId, invitationId: invitation.id },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId(
        `status-invitation-rejected-cleanup-failed-${invitation.id}`,
      )).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('button-invite-member'));
    await waitFor(() => {
      expect(inviteMutateAsync).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('status-invite-success')).toHaveTextContent(
        `Invitation created for ${invitation.email}.`,
      );
    });
  });

  it('restores confirmed-rejection cleanup guidance after remount and removes it after revocation', async () => {
    const workspaceId = 'workspace-rejected-invitation-remount-test';
    const invitation = {
      id: 'rejected-invitation-restored-from-api',
      workspaceId,
      email: 'rejected@example.com',
      expiresAt: '2026-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      deliveryRejectedCleanupPending: true,
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    let pendingInvitations = [invitation];
    const revoke = vi.fn((_variables: unknown, options?: { onSuccess?: () => void }) => {
      pendingInvitations = [];
      options?.onSuccess?.();
    });

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: pendingInvitations,
      isLoading: false,
      isError: false,
      refetch: vi.fn(async () => ({ isError: false, data: pendingInvitations })),
    }) as any);
    vi.mocked(useRevokeWorkspaceInvitation).mockReturnValue({
      isPending: false,
      mutate: revoke,
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: vi.fn(),
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);
    vi.mocked(getListWorkspaceInvitationHistoryQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations/history`,
    ] as any);

    const firstRender = render(<MembersTab />);
    expect(screen.getByTestId(
      `status-invitation-rejected-cleanup-failed-${invitation.id}`,
    )).toHaveTextContent('Automatic cleanup is queued and may take some time');

    firstRender.unmount();
    render(<MembersTab />);
    expect(screen.getByTestId(
      `status-invitation-rejected-cleanup-failed-${invitation.id}`,
    )).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`button-revoke-invitation-${invitation.id}`));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke invitation' }));
    await waitFor(() => {
      expect(revoke).toHaveBeenCalledWith(
        { workspaceId, invitationId: invitation.id },
        expect.objectContaining({ onSuccess: expect.any(Function) }),
      );
      expect(screen.queryByTestId(
        `status-invitation-rejected-cleanup-failed-${invitation.id}`,
      )).not.toBeInTheDocument();
    });
  });

  it('keeps queued cleanup warnings after failed refreshes and clears them after a successful refresh', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-07T10:00:00.000Z'));

    const workspaceId = 'workspace-rejected-cleanup-refresh-test';
    const rejectedInvitation = {
      id: 'rejected-invitation-removed-by-worker',
      workspaceId,
      email: 'rejected@example.com',
      expiresAt: '2026-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      deliveryRejectedCleanupPending: true,
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const unknownDeliveryInvitation = {
      ...rejectedInvitation,
      id: 'unknown-delivery-stays-pending',
      email: 'unknown@example.com',
      deliveryUnknown: true,
      deliveryRejectedCleanupPending: false,
    };
    const unrelatedInvitation = {
      ...rejectedInvitation,
      id: 'unrelated-pending-invitation',
      email: 'other@example.com',
      deliveryRejectedCleanupPending: false,
    };
    let pendingInvitations = [
      rejectedInvitation,
      unknownDeliveryInvitation,
      unrelatedInvitation,
    ];
    let refreshAttempts = 0;
    const refetchInvitations = vi.fn(async () => {
      refreshAttempts += 1;
      if (refreshAttempts === 1) {
        throw new Error('Temporary invitation refresh failure');
      }
      if (refreshAttempts === 2) {
        return { isError: true, data: pendingInvitations };
      }
      return { isError: false, data: pendingInvitations };
    });
    const rejectedCleanupError = {
      status: 503,
      data: {
        error: 'Invitation email was rejected; automatic cleanup is queued and may take time. Revoke the retained invitation before retrying',
        invitationId: rejectedInvitation.id,
      },
    };

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: pendingInvitations,
      isLoading: false,
      isError: false,
      refetch: refetchInvitations,
    }) as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: vi.fn().mockRejectedValue(rejectedCleanupError),
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);

    const initialRender = render(<MembersTab />);
    fireEvent.change(screen.getByTestId('input-invite-member-email'), {
      target: { value: rejectedInvitation.email },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('button-invite-member'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId(
      `status-invitation-rejected-cleanup-failed-${rejectedInvitation.id}`,
    )).toBeInTheDocument();
    expect(screen.getByTestId('status-invite-error')).toHaveTextContent('Automatic cleanup is queued');
    expect(refetchInvitations).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId(
      `status-invitation-rejected-cleanup-failed-${rejectedInvitation.id}`,
    )).toBeInTheDocument();

    initialRender.unmount();
    const restoredRender = render(<MembersTab />);
    expect(screen.getByTestId(
      `status-invitation-rejected-cleanup-failed-${rejectedInvitation.id}`,
    )).toBeInTheDocument();
    expect(refetchInvitations).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(refetchInvitations).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId(
      `status-invitation-rejected-cleanup-failed-${rejectedInvitation.id}`,
    )).toBeInTheDocument();

    pendingInvitations = [unknownDeliveryInvitation, unrelatedInvitation];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(refetchInvitations).toHaveBeenCalledTimes(5);
    restoredRender.rerender(<MembersTab />);
    expect(screen.queryByTestId(
      `status-invitation-rejected-cleanup-failed-${rejectedInvitation.id}`,
    )).not.toBeInTheDocument();
    expect(screen.queryByTestId('status-invite-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId(`row-pending-invitation-${rejectedInvitation.id}`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`row-pending-invitation-${unknownDeliveryInvitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(
      `status-invitation-delivery-unknown-${unknownDeliveryInvitation.id}`,
    )).toHaveTextContent('This invitation may already have been emailed.');
    expect(screen.getByTestId(`row-pending-invitation-${unrelatedInvitation.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(
      `status-invitation-rejected-cleanup-failed-${unrelatedInvitation.id}`,
    )).not.toBeInTheDocument();
  });

  it('keeps the selected workspace cleanup warning when an earlier workspace refresh resolves', async () => {
    const firstWorkspaceId = 'workspace-rejected-cleanup-race-first';
    const secondWorkspaceId = 'workspace-rejected-cleanup-race-second';
    const firstInvitation = {
      id: 'first-workspace-rejected-invitation',
      workspaceId: firstWorkspaceId,
      email: 'first-rejected@example.com',
      expiresAt: '2026-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: false,
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const secondInvitation = {
      ...firstInvitation,
      id: 'second-workspace-rejected-invitation',
      workspaceId: secondWorkspaceId,
      email: 'second-rejected@example.com',
    };
    const rejectedCleanupError = (invitationId: string) => ({
      status: 503,
      data: {
        error: 'Invitation email was rejected; automatic cleanup is queued and may take time. Revoke the retained invitation before retrying',
        invitationId,
      },
    });
    let activeWorkspaceId = firstWorkspaceId;
    let resolveFirstRefresh!: (result: { isError: boolean; data: typeof firstInvitation[] }) => void;
    const firstRefresh = new Promise<{ isError: boolean; data: typeof firstInvitation[] }>((resolve) => {
      resolveFirstRefresh = resolve;
    });
    const refetchFirstWorkspace = vi.fn(() => firstRefresh);
    const refetchSecondWorkspace = vi.fn().mockResolvedValue({
      isError: false,
      data: [secondInvitation],
    });

    vi.mocked(useGetAuthSession).mockImplementation(() => ({
      data: { user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    }) as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation((workspaceId: string) => ({
      data: workspaceId === firstWorkspaceId ? [firstInvitation] : [secondInvitation],
      isLoading: false,
      isError: false,
      refetch: workspaceId === firstWorkspaceId ? refetchFirstWorkspace : refetchSecondWorkspace,
    }) as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: vi.fn(({ workspaceId }: { workspaceId: string }) => Promise.reject(
        rejectedCleanupError(workspaceId === firstWorkspaceId
          ? firstInvitation.id
          : secondInvitation.id),
      )),
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockImplementation((workspaceId: string) => [
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);

    const view = render(<MembersTab />);
    fireEvent.change(screen.getByTestId('input-invite-member-email'), {
      target: { value: firstInvitation.email },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('button-invite-member'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(refetchFirstWorkspace).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId(
      `status-invitation-rejected-cleanup-failed-${firstInvitation.id}`,
    )).toBeInTheDocument();

    activeWorkspaceId = secondWorkspaceId;
    view.rerender(<MembersTab />);
    fireEvent.change(screen.getByTestId('input-invite-member-email'), {
      target: { value: secondInvitation.email },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('button-invite-member'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(refetchSecondWorkspace).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
      'Automatic cleanup is queued and may take some time',
    );
    expect(screen.getByTestId(
      `status-invitation-rejected-cleanup-failed-${secondInvitation.id}`,
    )).toBeInTheDocument();

    await act(async () => {
      resolveFirstRefresh({ isError: false, data: [] });
      await firstRefresh;
    });

    expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
      'Automatic cleanup is queued and may take some time',
    );
    expect(screen.getByTestId(
      `status-invitation-rejected-cleanup-failed-${secondInvitation.id}`,
    )).toBeInTheDocument();
    expect(screen.getByTestId(`row-pending-invitation-${secondInvitation.id}`)).toBeInTheDocument();
  });

  it('refreshes pending invitations and explains an unknown email delivery result', async () => {
    const workspaceId = 'workspace-unknown-invitation-delivery-test';
    const invitation = {
      id: 'retained-pending-invitation',
      workspaceId,
      email: 'teammate@example.com',
      expiresAt: '2026-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    let pendingInvitations: typeof invitation[] = [];

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockImplementation(() => ({
      data: pendingInvitations,
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any));
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync: vi.fn().mockRejectedValue({
        status: 503,
        data: {
          error: 'Invitation email delivery status is unknown; the invitation was retained to protect any link already sent',
          invitationId: invitation.id,
        },
      }),
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);
    queryClient.invalidateQueries.mockImplementation(async () => {
      pendingInvitations = [invitation];
    });

    render(<MembersTab />);

    fireEvent.change(screen.getByTestId('input-invite-member-email'), {
      target: { value: invitation.email },
    });
    fireEvent.click(screen.getByTestId('button-invite-member'));

    await waitFor(() => {
      expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
        'the invitation may already have been emailed',
      );
      expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
        'Do not retry automatically',
      );
    });
    expect(await screen.findByTestId(`text-invitation-email-${invitation.id}`)).toHaveTextContent(
      invitation.email,
    );
    expect(screen.getByTestId(`button-revoke-invitation-${invitation.id}`)).toBeInTheDocument();
    expect(screen.getByTestId('input-invite-member-email')).toHaveValue(invitation.email);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [`/api/workspaces/${workspaceId}/invitations`],
    });
  });

  it('shows the saved unknown-delivery warning from the pending list without an in-session send error', () => {
    const workspaceId = 'workspace-persisted-unknown-invitation-test';
    const invitation = {
      id: 'persisted-unknown-invitation',
      workspaceId,
      email: 'teammate@example.com',
      expiresAt: '2026-10-10T10:00:00.000Z',
      actorUserId: 'workspace-admin',
      deliveryUnknown: true,
      acceptedAt: null,
      createdAt: '2026-10-03T10:00:00.000Z',
    };

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockReturnValue({
      data: [invitation],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);

    render(<MembersTab />);

    expect(screen.queryByTestId('status-invite-error')).not.toBeInTheDocument();
    expect(screen.getByTestId(`status-invitation-delivery-unknown-${invitation.id}`)).toHaveTextContent(
      'This invitation may already have been emailed.',
    );
    expect(screen.getByTestId(`status-invitation-delivery-unknown-${invitation.id}`)).toHaveTextContent(
      'Do not retry automatically',
    );
    expect(screen.getByTestId(`button-revoke-invitation-${invitation.id}`)).toBeInTheDocument();
  });

  it('keeps a second workspace invitation draft when an earlier delivery outcome is unknown', async () => {
    const firstWorkspaceId = 'workspace-unknown-delivery-draft-first';
    const secondWorkspaceId = 'workspace-unknown-delivery-draft-second';
    let activeWorkspaceId = firstWorkspaceId;
    let rejectRequest!: (error: unknown) => void;
    const delayedRequest = new Promise<unknown>((_resolve, reject) => {
      rejectRequest = reject;
    });
    const mutateAsync = vi.fn(() => delayedRequest);

    vi.mocked(useGetAuthSession).mockImplementation(() => ({
      data: {
        user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' },
      },
      isLoading: false,
      isError: false,
    }) as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: true,
      mutateAsync,
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockImplementation((workspaceId: string) => [
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);

    const view = render(<MembersTab />);
    fireEvent.change(screen.getByTestId('input-invite-member-email'), {
      target: { value: 'first-workspace@example.com' },
    });
    fireEvent.click(screen.getByTestId('button-invite-member'));

    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith({
        workspaceId: firstWorkspaceId,
        data: { email: 'first-workspace@example.com' },
      });
    });

    activeWorkspaceId = secondWorkspaceId;
    view.rerender(<MembersTab />);
    const secondWorkspaceDraft = 'second-workspace-draft@example.com';
    fireEvent.change(screen.getByTestId('input-invite-member-email'), {
      target: { value: secondWorkspaceDraft },
    });

    await act(async () => {
      rejectRequest({
        status: 503,
        data: {
          error: 'Invitation email delivery status is unknown; the invitation was retained to protect any link already sent',
          invitationId: 'retained-first-workspace-invitation',
        },
      });
      await delayedRequest.catch(() => undefined);
    });

    expect(screen.getByTestId('input-invite-member-email')).toHaveValue(secondWorkspaceDraft);
    expect(screen.queryByTestId('status-invite-error')).not.toBeInTheDocument();
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [`/api/workspaces/${firstWorkspaceId}/invitations`],
    });
    expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: [`/api/workspaces/${secondWorkspaceId}/invitations`],
    });

    activeWorkspaceId = firstWorkspaceId;
    view.rerender(<MembersTab />);
    expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
      'the invitation may already have been emailed',
    );
    expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
      'Do not retry automatically',
    );
  });

  it('explains confirmed invitation rejection and falls back safely for an unexpected response', async () => {
    const workspaceId = 'workspace-rejected-invitation-delivery-test';
    const mutateAsync = vi.fn()
      .mockRejectedValueOnce({
        status: 503,
        data: {
          error: 'Invitation email could not be delivered; no invitation was retained',
        },
      })
      .mockRejectedValueOnce({
        status: 503,
        data: {
          error: 'An unrecognized invitation response',
          invitationId: 'retained-but-unrecognized',
        },
      });

    vi.mocked(useGetAuthSession).mockReturnValue({
      data: { user: { workspaceId, role: 'admin', status: 'active' } },
      isLoading: false,
      isError: false,
    } as any);
    vi.mocked(useListAdminMembers).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useUpdateAdminMember).mockReturnValue({
      isPending: false,
      mutate: vi.fn(),
      reset: vi.fn(),
      error: null,
    } as any);
    vi.mocked(useListWorkspaceInvitations).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useInviteWorkspaceMember).mockReturnValue({
      isPending: false,
      mutateAsync,
    } as any);
    vi.mocked(getListWorkspaceInvitationsQueryKey).mockReturnValue([
      `/api/workspaces/${workspaceId}/invitations`,
    ] as any);

    render(<MembersTab />);

    fireEvent.change(screen.getByTestId('input-invite-member-email'), {
      target: { value: 'teammate@example.com' },
    });
    fireEvent.click(screen.getByTestId('button-invite-member'));

    await waitFor(() => {
      expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
        'No invitation was retained, so you can safely try again.',
      );
    });

    fireEvent.click(screen.getByTestId('button-invite-member'));
    await waitFor(() => {
      expect(screen.getByTestId('status-invite-error')).toHaveTextContent(
        'The invitation outcome could not be confirmed. Refresh pending invitations before trying again.',
      );
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [`/api/workspaces/${workspaceId}/invitations`],
    });
  });
});
