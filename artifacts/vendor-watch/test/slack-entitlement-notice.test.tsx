import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Router } from 'wouter';
import SlackIntegrationPage from '../src/components/SlackIntegrationPage';

const slackPageState = vi.hoisted(() => ({
  statusData: {
    enabled: false,
    configured: true,
    canManage: true,
    status: 'disconnected',
    teamName: null,
    channelId: null,
    channelName: null,
    criticalEnabled: true,
    highEnabled: true,
    mediumEnabled: false,
    lowEnabled: false,
    weeklyDigestEnabled: true,
    deliveries: [],
    deliveriesNextCursor: null,
  },
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ userId: 'slack-page-test-user' }),
}));

vi.mock('@/lib/analytics', () => ({
  trackEvent: vi.fn(),
}));

vi.mock('@/lib/mutation-identity', () => ({
  captureMutationContext: vi.fn(),
  isCurrentMutationContext: vi.fn(() => true),
}));

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    cancelQueries: vi.fn(),
    invalidateQueries: vi.fn(),
    setQueryData: vi.fn(),
  }),
}));

vi.mock('@workspace/api-client-react', () => ({
  getGetSlackIntegrationStatusQueryKey: () => ['slack-status'],
  getGetSlackIntegrationUpdatesQueryKey: () => ['slack-updates'],
  getListSlackDeliveryHistoryQueryKey: () => ['slack-deliveries'],
  getListSlackChannelsQueryKey: () => ['slack-channels'],
  useGetAuthSession: () => ({
    data: { user: { workspaceId: 'billing-workspace' } },
  }),
  useGetSlackIntegrationUpdates: () => ({
    data: { updatedAt: null },
    isError: false,
    isLoading: false,
  }),
  useGetSlackIntegrationStatus: () => ({
    data: slackPageState.statusData,
    dataUpdatedAt: 1,
    isError: false,
    isFetching: false,
    isLoading: false,
    isSuccess: true,
    refetch: vi.fn(),
  }),
  useListSlackChannels: () => ({
    data: { channels: [] },
    dataUpdatedAt: 1,
    isError: false,
    isFetching: false,
    isLoading: false,
    isSuccess: true,
    refetch: vi.fn(),
  }),
  useListSlackDeliveryHistory: () => ({
    data: undefined,
    isError: false,
    isFetching: false,
    isLoading: false,
    isSuccess: true,
    isPlaceholderData: false,
    refetch: vi.fn(),
  }),
  useDisconnectSlack: () => ({ isPending: false, mutate: vi.fn() }),
  useRetrySlackTestDelivery: () => ({ isPending: false, mutate: vi.fn() }),
  useSendSlackDigest: () => ({ isPending: false, mutate: vi.fn() }),
  useSendSlackTest: () => ({ isPending: false, mutate: vi.fn() }),
  useStartSlackOAuth: () => ({ isPending: false, mutate: vi.fn() }),
  useUpdateSlackSettings: () => ({ isPending: false, mutate: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  slackPageState.statusData.canManage = true;
  window.history.pushState({}, '', '/app/settings/integrations');
});

describe('Slack paid-plan notice', () => {
  it('directs workspace admins to the in-workspace billing options', () => {
    slackPageState.statusData.canManage = true;

    render(<Router><SlackIntegrationPage /></Router>);

    expect(screen.getByText('Get Slack alerts with a paid plan')).toBeInTheDocument();
    expect(screen.getByTestId('text-slack-workspace-billing')).toHaveTextContent(
      'Your Vendors Eye plan unlocks this integration; your organization manages its Slack billing, members, and channel permissions.',
    );
    expect(screen.getByText(/Pro is \$19\/month for one workspace; Team is \$39\/month/)).toBeInTheDocument();
    expect(screen.getByTestId('link-slack-upgrade-settings')).toHaveAttribute('href', '/app/settings');
    expect(screen.queryByTestId('text-slack-upgrade-admin-required')).not.toBeInTheDocument();
  });

  it('shows non-admins plan details and explains that an admin must purchase', () => {
    slackPageState.statusData.canManage = false;

    render(<Router><SlackIntegrationPage /></Router>);

    expect(screen.getByText(/Slack is not enabled for this workspace right now/)).toBeInTheDocument();
    expect(screen.getByText(/Slack delivery requires an active Pro or Team subscription/)).toBeInTheDocument();
    expect(screen.getByTestId('link-slack-paid-plans')).toHaveAttribute('href', '/pricing');
    expect(screen.getByTestId('text-slack-upgrade-admin-required')).toHaveTextContent(
      'Only a workspace administrator can purchase or change its plan.',
    );
    expect(screen.getByText(/urgent email and Slack alerts require an active paid plan/)).toBeInTheDocument();
  });
});
