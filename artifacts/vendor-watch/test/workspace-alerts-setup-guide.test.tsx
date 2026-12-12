import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorkspaceAlertsSetupGuide from '../src/components/WorkspaceAlertsSetupGuide';

const queryMocks = vi.hoisted(() => ({
  useListVendors: vi.fn(),
  useListServices: vi.fn(),
  useListChanges: vi.fn(),
  useGetNotificationCenter: vi.fn(),
  useGetSlackIntegrationStatus: vi.fn(),
  useGetSlackIntegrationUpdates: vi.fn(),
}));

vi.mock('@workspace/api-client-react', () => ({
  getGetNotificationCenterQueryKey: () => ['/api/notifications'],
  getGetSlackIntegrationStatusQueryKey: () => ['/api/integrations/slack'],
  getGetSlackIntegrationUpdatesQueryKey: () => ['/api/integrations/slack/updates'],
  getListChangesQueryKey: (params?: unknown) => ['/api/changes', ...(params ? [params] : [])],
  getListServicesQueryKey: () => ['/api/services'],
  getListVendorsQueryKey: () => ['/api/vendors'],
  ...queryMocks,
}));

const settledQuery = <T,>(data: T) => ({
  data,
  isError: false,
  isLoading: false,
  isFetching: false,
  refetch: vi.fn(),
});

function setReadiness({
  monitored = true,
  email = 'alerts@example.com',
  slackStatus = 'connected',
  channelId = 'channel-1',
  channelName = 'vendor-alerts',
  slackEnabled = true,
  slackConfigured = true,
}: {
  monitored?: boolean;
  email?: string;
  slackStatus?: 'connected' | 'disconnected' | 'reauth_required';
  channelId?: string | null;
  channelName?: string | null;
  slackEnabled?: boolean;
  slackConfigured?: boolean;
} = {}) {
  queryMocks.useListVendors.mockReturnValue(settledQuery([{ id: 1, monitored }]));
  queryMocks.useListServices.mockReturnValue(settledQuery([]));
  queryMocks.useListChanges.mockReturnValue(settledQuery([]));
  queryMocks.useGetNotificationCenter.mockReturnValue(settledQuery({
    preferences: {
      notificationEmail: email,
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    },
  }));
  queryMocks.useGetSlackIntegrationStatus.mockReturnValue(settledQuery({
    enabled: slackEnabled,
    configured: slackConfigured,
    status: slackStatus,
    channelId,
    channelName,
  }));
  queryMocks.useGetSlackIntegrationUpdates.mockReturnValue(settledQuery({
    updatedAt: '2026-10-14T00:00:00.000Z',
  }));
}

describe('workspace alerts setup guide', () => {
  beforeEach(() => {
    window.localStorage.clear();
    setReadiness();
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('links to the ordered activation steps and explains that the guide does not change preferences', async () => {
    render(<WorkspaceAlertsSetupGuide workspaceId="workspace-a" />);

    expect(await screen.findByTestId('panel-workspace-alerts-setup')).toBeInTheDocument();
    expect(screen.getByTestId('link-alerts-setup-providers')).toHaveAttribute('href', '/app/vendors');
    expect(screen.getByTestId('link-alerts-setup-alerts')).toHaveAttribute('href', '/app/settings');
    expect(screen.getByTestId('link-alerts-setup-slack')).toHaveAttribute('href', '/app/settings/integrations');
    expect(screen.getByText(/this guide never changes your alert preferences/)).toBeInTheDocument();
    expect(screen.getByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Connected · #vendor-alerts');

    expect(queryMocks.useListVendors).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({
        queryKey: ['/api/vendors', 'workspace-a'],
        refetchOnMount: 'always',
        refetchOnWindowFocus: true,
      }),
    }));
    expect(queryMocks.useGetNotificationCenter).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({
        queryKey: ['/api/notifications', 'workspace-a'],
        refetchOnMount: 'always',
        refetchOnWindowFocus: true,
      }),
    }));
    expect(queryMocks.useGetSlackIntegrationStatus).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({
        queryKey: ['/api/integrations/slack', 'workspace-a'],
        refetchOnMount: 'always',
        refetchOnWindowFocus: true,
      }),
    }));
    expect(queryMocks.useGetSlackIntegrationUpdates).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({
        queryKey: ['/api/integrations/slack/updates', 'workspace-a'],
        enabled: true,
        refetchInterval: 3_000,
        refetchOnWindowFocus: true,
      }),
    }));
  });

  it('refreshes only Slack when the workspace update signal changes', async () => {
    let updatedAt = '2026-10-14T00:00:00.000Z';
    const slackRefetch = vi.fn();
    queryMocks.useGetSlackIntegrationStatus.mockReturnValue({
      ...settledQuery({
        enabled: true,
        configured: true,
        status: 'disconnected',
        channelId: null,
        channelName: null,
      }),
      refetch: slackRefetch,
    });
    queryMocks.useGetSlackIntegrationUpdates.mockImplementation(() =>
      settledQuery({ updatedAt }),
    );

    const view = render(<WorkspaceAlertsSetupGuide workspaceId="workspace-a" />);
    await screen.findByTestId('panel-workspace-alerts-setup');
    updatedAt = '2026-10-14T00:00:03.000Z';
    view.rerender(<WorkspaceAlertsSetupGuide workspaceId="workspace-a" />);

    await waitFor(() => expect(slackRefetch).toHaveBeenCalledTimes(1));
    expect(queryMocks.useListVendors.mock.results.at(-1)?.value.refetch).not.toHaveBeenCalled();
    expect(queryMocks.useGetNotificationCenter.mock.results.at(-1)?.value.refetch).not.toHaveBeenCalled();
  });

  it('does not treat another workspace signal as a change for the current workspace', async () => {
    const slackRefetch = vi.fn();
    const updatedAtByWorkspace: Record<string, string> = {
      'workspace-a': '2026-10-14T00:00:00.000Z',
      'workspace-b': '2026-10-14T00:00:03.000Z',
    };
    queryMocks.useGetSlackIntegrationStatus.mockReturnValue({
      ...settledQuery({
        enabled: true,
        configured: true,
        status: 'connected',
        channelId: 'channel-1',
        channelName: 'vendor-alerts',
      }),
      refetch: slackRefetch,
    });
    queryMocks.useGetSlackIntegrationUpdates.mockImplementation((options) => {
      const requestedWorkspace = options.query.queryKey.at(-1) as string;
      return settledQuery({ updatedAt: updatedAtByWorkspace[requestedWorkspace] });
    });

    const view = render(<WorkspaceAlertsSetupGuide workspaceId="workspace-a" />);
    await screen.findByTestId('panel-workspace-alerts-setup');
    view.rerender(<WorkspaceAlertsSetupGuide workspaceId="workspace-b" />);

    await waitFor(() => expect(queryMocks.useGetSlackIntegrationUpdates).toHaveBeenLastCalledWith(expect.objectContaining({
      query: expect.objectContaining({
        queryKey: ['/api/integrations/slack/updates', 'workspace-b'],
      }),
    })));
    expect(slackRefetch).not.toHaveBeenCalled();
  });

  it('shows incomplete providers and channel routing without changing alert choices', async () => {
    setReadiness({
      monitored: false,
      email: '',
      channelId: null,
      channelName: null,
      slackStatus: 'connected',
    });
    render(<WorkspaceAlertsSetupGuide workspaceId="workspace-b" />);

    expect(await screen.findByTestId('status-alert-setup-providers')).toHaveTextContent('Choose providers');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Set a destination and preferences');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Choose a channel · optional');
  });

  it('keeps Slack status retry guidance when Slack is unavailable without changing alert preferences', async () => {
    const preferences = {
      notificationEmail: 'alerts@example.com',
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    };
    const providerRefetch = vi.fn().mockResolvedValue({ data: [{ id: 1, monitored: true }] });
    const notificationRefetch = vi.fn().mockResolvedValue({ data: { preferences } });
    const slackRefetch = vi.fn().mockResolvedValue({ error: new Error('Temporary status failure') });

    queryMocks.useListVendors.mockReturnValue({
      ...settledQuery([{ id: 1, monitored: true }]),
      refetch: providerRefetch,
    });
    queryMocks.useGetNotificationCenter.mockReturnValue({
      ...settledQuery({ preferences }),
      refetch: notificationRefetch,
    });
    queryMocks.useGetSlackIntegrationStatus.mockReturnValue({
      ...settledQuery(undefined),
      isError: true,
      refetch: slackRefetch,
    });

    const view = render(<WorkspaceAlertsSetupGuide workspaceId="slack-status-failure-workspace" />);
    expect(await screen.findByTestId('status-alerts-setup-error')).toHaveTextContent(
      'One or more setup statuses could not be checked. Use Refresh to try again.',
    );
    expect(screen.getByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Status unavailable');
    expect(screen.getByText('Slack status could not be loaded. Refresh to retry.')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('button-refresh-alerts-setup'));
    expect(providerRefetch).toHaveBeenCalledTimes(1);
    expect(notificationRefetch).toHaveBeenCalledTimes(1);
    expect(slackRefetch).toHaveBeenCalledTimes(1);

    view.rerender(<WorkspaceAlertsSetupGuide workspaceId="slack-status-failure-workspace" />);
    expect(screen.getByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Status unavailable');
    expect(screen.getByTestId('status-alerts-setup-error')).toHaveTextContent('Use Refresh to try again.');
    expect(screen.getByTestId('panel-workspace-alerts-setup')).toBeInTheDocument();
    expect(window.localStorage.getItem('vendors-eye-alerts-setup-dismissed:slack-status-failure-workspace')).toBeNull();
    expect(preferences).toEqual({
      notificationEmail: 'alerts@example.com',
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    });
  });

  it('shows a Slack reconnect from another admin without changing provider or email readiness', async () => {
    const preferences = {
      notificationEmail: 'alerts@example.com',
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    };
    const slackRefetch = vi.fn();
    let slackError = true;
    let slackData: {
      enabled: boolean;
      configured: boolean;
      status: 'connected';
      channelId: string;
      channelName: string;
    } | undefined;
    queryMocks.useListVendors.mockReturnValue(settledQuery([{ id: 1, monitored: true }]));
    queryMocks.useGetNotificationCenter.mockReturnValue(settledQuery({ preferences }));
    queryMocks.useGetSlackIntegrationStatus.mockImplementation(() => ({
      ...settledQuery(slackData),
      isError: slackError,
      refetch: slackRefetch,
    }));

    const view = render(<WorkspaceAlertsSetupGuide workspaceId="reconnected-slack-workspace" />);
    expect(await screen.findByTestId('status-alerts-setup-error')).toHaveTextContent(
      'Use Refresh to try again.',
    );
    expect(screen.getByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Status unavailable');
    expect(screen.getByText('Slack status could not be loaded. Refresh to retry.')).toBeInTheDocument();

    slackError = false;
    slackData = {
      enabled: true,
      configured: true,
      status: 'connected',
      channelId: 'channel-1',
      channelName: 'vendor-alerts',
    };
    view.rerender(<WorkspaceAlertsSetupGuide workspaceId="reconnected-slack-workspace" />);

    expect(await screen.findByTestId('status-alert-setup-slack')).toHaveTextContent('Connected · #vendor-alerts');
    expect(screen.queryByTestId('status-alerts-setup-error')).not.toBeInTheDocument();
    expect(screen.queryByText('Slack status could not be loaded. Refresh to retry.')).not.toBeInTheDocument();
    expect(screen.getByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');
    expect(preferences).toEqual({
      notificationEmail: 'alerts@example.com',
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    });
  });

  it('recovers all setup statuses after provider and email status failures without changing alert preferences', async () => {
    const providerRefetch = vi.fn().mockResolvedValue({ data: [{ id: 1, monitored: true }] });
    const notificationData = {
      preferences: {
        notificationEmail: 'alerts@example.com',
        urgentAlertsEnabled: false,
        weeklyDigestEnabled: false,
      },
    };
    const notificationRefetch = vi.fn().mockResolvedValue({ data: notificationData });
    const slackData = {
      enabled: true,
      configured: true,
      status: 'connected',
      channelId: 'channel-1',
      channelName: 'vendor-alerts',
    };
    const slackRefetch = vi.fn().mockResolvedValue({ data: slackData });

    queryMocks.useListVendors.mockReturnValue({
      ...settledQuery(undefined),
      isError: true,
      refetch: providerRefetch,
    });
    queryMocks.useGetNotificationCenter.mockReturnValue({
      ...settledQuery(undefined),
      isError: true,
      refetch: notificationRefetch,
    });
    queryMocks.useGetSlackIntegrationStatus.mockReturnValue({
      ...settledQuery(slackData),
      refetch: slackRefetch,
    });

    const view = render(<WorkspaceAlertsSetupGuide workspaceId="recovery-workspace" />);
    expect(await screen.findByTestId('status-alerts-setup-error')).toHaveTextContent(
      'One or more setup statuses could not be checked. Use Refresh to try again.',
    );
    expect(screen.getByTestId('status-alert-setup-providers')).toHaveTextContent('Status unavailable');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Status unavailable');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Connected · #vendor-alerts');
    expect(screen.getByTestId('panel-workspace-alerts-setup')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('button-refresh-alerts-setup'));
    expect(providerRefetch).toHaveBeenCalledTimes(1);
    expect(notificationRefetch).toHaveBeenCalledTimes(1);
    expect(slackRefetch).toHaveBeenCalledTimes(1);

    queryMocks.useListVendors.mockReturnValue({
      ...settledQuery([{ id: 1, monitored: true }]),
      refetch: providerRefetch,
    });
    queryMocks.useGetNotificationCenter.mockReturnValue({
      ...settledQuery(notificationData),
      refetch: notificationRefetch,
    });
    view.rerender(<WorkspaceAlertsSetupGuide workspaceId="recovery-workspace" />);

    expect(await screen.findByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Connected · #vendor-alerts');
    expect(screen.queryByTestId('status-alerts-setup-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-workspace-alerts-setup')).toBeInTheDocument();
    expect(notificationData.preferences).toEqual({
      notificationEmail: 'alerts@example.com',
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    });
  });

  it('keeps the remaining setup failure visible when only providers recover without changing alert preferences', async () => {
    const providerRefetch = vi.fn().mockResolvedValue({ data: [{ id: 1, monitored: true }] });
    const preferences = {
      notificationEmail: 'alerts@example.com',
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    };
    const notificationData = { preferences };
    const notificationRefetch = vi.fn().mockResolvedValue({ error: new Error('Temporary status failure') });
    const slackData = {
      enabled: true,
      configured: true,
      status: 'connected',
      channelId: 'channel-1',
      channelName: 'vendor-alerts',
    };
    const slackRefetch = vi.fn().mockResolvedValue({ data: slackData });

    queryMocks.useListVendors.mockReturnValue({
      ...settledQuery(undefined),
      isError: true,
      refetch: providerRefetch,
    });
    queryMocks.useGetNotificationCenter.mockReturnValue({
      ...settledQuery(notificationData),
      isError: true,
      refetch: notificationRefetch,
    });
    queryMocks.useGetSlackIntegrationStatus.mockReturnValue({
      ...settledQuery(slackData),
      refetch: slackRefetch,
    });

    const view = render(<WorkspaceAlertsSetupGuide workspaceId="partial-recovery-workspace" />);
    expect(await screen.findByTestId('status-alerts-setup-error')).toHaveTextContent(
      'One or more setup statuses could not be checked. Use Refresh to try again.',
    );
    expect(screen.getByTestId('status-alert-setup-providers')).toHaveTextContent('Status unavailable');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Status unavailable');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Connected · #vendor-alerts');

    fireEvent.click(screen.getByTestId('button-refresh-alerts-setup'));
    expect(providerRefetch).toHaveBeenCalledTimes(1);
    expect(notificationRefetch).toHaveBeenCalledTimes(1);
    expect(slackRefetch).toHaveBeenCalledTimes(1);

    queryMocks.useListVendors.mockReturnValue({
      ...settledQuery([{ id: 1, monitored: true }]),
      refetch: providerRefetch,
    });
    queryMocks.useGetNotificationCenter.mockReturnValue({
      ...settledQuery(notificationData),
      isError: true,
      refetch: notificationRefetch,
    });
    view.rerender(<WorkspaceAlertsSetupGuide workspaceId="partial-recovery-workspace" />);

    expect(await screen.findByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Status unavailable');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Connected · #vendor-alerts');
    expect(screen.getByTestId('status-alerts-setup-error')).toHaveTextContent('Use Refresh to try again.');
    expect(screen.getByTestId('panel-workspace-alerts-setup')).toBeInTheDocument();
    expect(window.localStorage.getItem('vendors-eye-alerts-setup-dismissed:partial-recovery-workspace')).toBeNull();
    expect(notificationData.preferences).toBe(preferences);
    expect(preferences).toEqual({
      notificationEmail: 'alerts@example.com',
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    });
  });

  it('shows the selected workspace readiness when switching away and back', async () => {
    const readinessByWorkspace = {
      'workspace-a': {
        vendors: [{ id: 1, monitored: true }],
        email: 'team-a@example.com',
        slack: {
          enabled: true,
          configured: true,
          status: 'connected',
          channelId: 'channel-a',
          channelName: 'team-a-alerts',
        },
      },
      'workspace-b': {
        vendors: [{ id: 2, monitored: false }],
        email: '',
        slack: {
          enabled: false,
          configured: false,
          status: 'disconnected',
          channelId: null,
          channelName: null,
        },
      },
    };
    const readinessFor = (options: { query: { queryKey: unknown[] } }) =>
      readinessByWorkspace[options.query.queryKey.at(-1) as keyof typeof readinessByWorkspace];
    queryMocks.useListVendors.mockImplementation((options) =>
      settledQuery(readinessFor(options).vendors),
    );
    queryMocks.useGetNotificationCenter.mockImplementation((options) =>
      settledQuery({
        preferences: {
          notificationEmail: readinessFor(options).email,
          urgentAlertsEnabled: false,
          weeklyDigestEnabled: false,
        },
      }),
    );
    queryMocks.useGetSlackIntegrationStatus.mockImplementation((options) =>
      settledQuery(readinessFor(options).slack),
    );

    const renderGuide = (workspaceId: keyof typeof readinessByWorkspace) => (
      <WorkspaceAlertsSetupGuide key={workspaceId} workspaceId={workspaceId} />
    );
    const view = render(renderGuide('workspace-a'));
    expect(await screen.findByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Connected · #team-a-alerts');

    view.rerender(renderGuide('workspace-b'));
    expect(await screen.findByTestId('status-alert-setup-providers')).toHaveTextContent('Choose providers');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Set a destination and preferences');
    expect(screen.getByText('Unavailable · optional')).toBeInTheDocument();

    view.rerender(renderGuide('workspace-a'));
    expect(await screen.findByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Connected · #team-a-alerts');
  });

  it('keeps a delayed Slack failure and its retry guidance with the workspace that requested it', async () => {
    type SlackResult = {
      isLoading: boolean;
      isError: boolean;
      data?: {
        enabled: boolean;
        configured: boolean;
        status: 'connected' | 'disconnected';
        channelId: string | null;
        channelName: string | null;
      };
    };
    const slackByWorkspace: Record<'workspace-a' | 'workspace-b', SlackResult> = {
      'workspace-a': { isLoading: true, isError: false },
      'workspace-b': {
        isLoading: false,
        isError: false,
        data: {
          enabled: false,
          configured: false,
          status: 'disconnected',
          channelId: null,
          channelName: null,
        },
      },
    };
    let resolveWorkspaceAResponse!: (result: SlackResult) => void;
    const delayedWorkspaceAResponse = new Promise<SlackResult>((resolve) => {
      resolveWorkspaceAResponse = resolve;
    });
    const applyWorkspaceAResponse = delayedWorkspaceAResponse.then((result) => {
      slackByWorkspace['workspace-a'] = result;
    });

    queryMocks.useListVendors.mockReturnValue(settledQuery([{ id: 1, monitored: true }]));
    queryMocks.useGetNotificationCenter.mockReturnValue(settledQuery({
      preferences: {
        notificationEmail: 'team@example.com',
        urgentAlertsEnabled: false,
        weeklyDigestEnabled: false,
      },
    }));
    queryMocks.useGetSlackIntegrationStatus.mockImplementation((options) => {
      const workspaceId = options.query.queryKey.at(-1) as keyof typeof slackByWorkspace;
      const status = slackByWorkspace[workspaceId];
      return {
        ...settledQuery(status.data),
        isLoading: status.isLoading,
        isError: status.isError,
      };
    });

    const renderGuide = (workspaceId: keyof typeof slackByWorkspace) => (
      <WorkspaceAlertsSetupGuide key={workspaceId} workspaceId={workspaceId} />
    );
    const view = render(renderGuide('workspace-a'));
    expect(await screen.findByTestId('status-alert-setup-slack')).toHaveTextContent('Checking…');

    view.rerender(renderGuide('workspace-b'));
    expect(await screen.findByTestId('status-alert-setup-slack')).toHaveTextContent('Unavailable · optional');
    expect(screen.queryByTestId('status-alerts-setup-error')).not.toBeInTheDocument();
    expect(screen.queryByText('Slack status could not be loaded. Refresh to retry.')).not.toBeInTheDocument();

    resolveWorkspaceAResponse({ isLoading: false, isError: true });
    await applyWorkspaceAResponse;
    view.rerender(renderGuide('workspace-b'));
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Unavailable · optional');
    expect(screen.queryByTestId('status-alerts-setup-error')).not.toBeInTheDocument();
    expect(screen.queryByText('Slack status could not be loaded. Refresh to retry.')).not.toBeInTheDocument();

    view.rerender(renderGuide('workspace-a'));
    expect(await screen.findByTestId('status-alert-setup-slack')).toHaveTextContent('Status unavailable');
    expect(screen.getByTestId('status-alerts-setup-error')).toHaveTextContent('Use Refresh to try again.');
    expect(screen.getByText('Slack status could not be loaded. Refresh to retry.')).toBeInTheDocument();
  });

  it('keeps Slack status failures isolated and retries only the failed workspace', async () => {
    const preferencesByWorkspace = {
      'workspace-a': {
        notificationEmail: 'team-a@example.com',
        urgentAlertsEnabled: false,
        weeklyDigestEnabled: false,
      },
      'workspace-b': {
        notificationEmail: 'team-b@example.com',
        urgentAlertsEnabled: true,
        weeklyDigestEnabled: true,
      },
    };
    const slackByWorkspace = {
      'workspace-a': {
        error: true,
        data: undefined,
      },
      'workspace-b': {
        error: false,
        data: {
          enabled: false,
          configured: false,
          status: 'disconnected',
          channelId: null,
          channelName: null,
        },
      },
    };
    const slackRefetchByWorkspace = {
      'workspace-a': vi.fn().mockImplementation(() => {
        slackByWorkspace['workspace-a'] = {
          error: false,
          data: {
            enabled: true,
            configured: true,
            status: 'connected',
            channelId: 'channel-a',
            channelName: 'team-a-alerts',
          },
        };
        return Promise.resolve({ data: slackByWorkspace['workspace-a'].data });
      }),
      'workspace-b': vi.fn(),
    };
    queryMocks.useListVendors.mockReturnValue(settledQuery([{ id: 1, monitored: true }]));
    queryMocks.useGetNotificationCenter.mockImplementation((options) => {
      const workspaceId = options.query.queryKey.at(-1) as keyof typeof preferencesByWorkspace;
      return settledQuery({ preferences: preferencesByWorkspace[workspaceId] });
    });
    queryMocks.useGetSlackIntegrationStatus.mockImplementation((options) => {
      const workspaceId = options.query.queryKey.at(-1) as keyof typeof slackByWorkspace;
      const status = slackByWorkspace[workspaceId];
      return {
        ...settledQuery(status.data),
        isError: status.error,
        refetch: slackRefetchByWorkspace[workspaceId],
      };
    });

    const renderGuide = (workspaceId: keyof typeof slackByWorkspace) => (
      <WorkspaceAlertsSetupGuide key={workspaceId} workspaceId={workspaceId} />
    );
    const view = render(renderGuide('workspace-a'));
    expect(await screen.findByTestId('status-alerts-setup-error')).toHaveTextContent(
      'Use Refresh to try again.',
    );
    expect(screen.getByTestId('status-alert-setup-providers')).toHaveTextContent('1 monitored');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Status unavailable');

    view.rerender(renderGuide('workspace-b'));
    expect(await screen.findByTestId('status-alert-setup-slack')).toHaveTextContent('Unavailable · optional');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Alert preferences enabled');
    expect(screen.queryByTestId('status-alerts-setup-error')).not.toBeInTheDocument();
    expect(screen.queryByText('Slack status could not be loaded. Refresh to retry.')).not.toBeInTheDocument();

    view.rerender(renderGuide('workspace-a'));
    expect(await screen.findByTestId('status-alerts-setup-error')).toHaveTextContent(
      'Use Refresh to try again.',
    );
    expect(screen.getByTestId('status-alert-setup-slack')).toHaveTextContent('Status unavailable');
    fireEvent.click(screen.getByTestId('button-refresh-alerts-setup'));
    expect(slackRefetchByWorkspace['workspace-a']).toHaveBeenCalledTimes(1);
    view.rerender(renderGuide('workspace-a'));
    expect(await screen.findByTestId('status-alert-setup-slack')).toHaveTextContent('Connected · #team-a-alerts');
    expect(screen.queryByTestId('status-alerts-setup-error')).not.toBeInTheDocument();
    expect(screen.queryByText('Slack status could not be loaded. Refresh to retry.')).not.toBeInTheDocument();

    view.rerender(renderGuide('workspace-b'));
    expect(await screen.findByTestId('status-alert-setup-slack')).toHaveTextContent('Unavailable · optional');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Alert preferences enabled');
    expect(screen.queryByTestId('status-alerts-setup-error')).not.toBeInTheDocument();
    expect(slackRefetchByWorkspace['workspace-b']).not.toHaveBeenCalled();
    expect(preferencesByWorkspace['workspace-b']).toEqual({
      notificationEmail: 'team-b@example.com',
      urgentAlertsEnabled: true,
      weeklyDigestEnabled: true,
    });
  });

  it('lets admins reopen the guide for one workspace without changing another workspace', async () => {
    const workspaceA = 'reopen-workspace-a';
    const workspaceB = 'reopen-workspace-b';
    const view = render(<WorkspaceAlertsSetupGuide workspaceId={workspaceA} />);
    expect(await screen.findByTestId('panel-workspace-alerts-setup')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('button-dismiss-alerts-setup'));
    expect(screen.queryByTestId('panel-workspace-alerts-setup')).not.toBeInTheDocument();
    expect(await screen.findByTestId('button-reopen-alerts-setup')).toBeInTheDocument();
    expect(window.localStorage.getItem(`vendors-eye-alerts-setup-dismissed:${workspaceA}`)).toBe('true');

    view.rerender(<WorkspaceAlertsSetupGuide workspaceId={workspaceB} />);
    expect(await screen.findByTestId('panel-workspace-alerts-setup')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('button-dismiss-alerts-setup'));
    expect(await screen.findByTestId('button-reopen-alerts-setup')).toBeInTheDocument();
    expect(window.localStorage.getItem(`vendors-eye-alerts-setup-dismissed:${workspaceB}`)).toBe('true');

    view.rerender(<WorkspaceAlertsSetupGuide workspaceId={workspaceA} />);
    fireEvent.click(await screen.findByTestId('button-reopen-alerts-setup'));
    expect(await screen.findByTestId('panel-workspace-alerts-setup')).toBeInTheDocument();
    expect(window.localStorage.getItem(`vendors-eye-alerts-setup-dismissed:${workspaceA}`)).toBeNull();
    expect(window.localStorage.getItem(`vendors-eye-alerts-setup-dismissed:${workspaceB}`)).toBe('true');

    view.rerender(<WorkspaceAlertsSetupGuide workspaceId={workspaceB} />);
    expect(await screen.findByTestId('button-reopen-alerts-setup')).toBeInTheDocument();
    expect(screen.queryByTestId('panel-workspace-alerts-setup')).not.toBeInTheDocument();
  });
});

describe('workspace activation checklist', () => {
  beforeEach(() => {
    window.localStorage.clear();
    setReadiness();
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('orders provider selection, service mapping, change review, and alert configuration', async () => {
    render(<WorkspaceAlertsSetupGuide workspaceId="activation-order" />);
    const list = await screen.findByRole('list', { name: 'Workspace activation steps' });
    expect(Array.from(list.querySelectorAll('li')).map((step) => step.textContent)).toEqual([
      expect.stringContaining('Choose providers'),
      expect.stringContaining('Map one system or service'),
      expect.stringContaining('Review one provider change'),
      expect.stringContaining('Configure alerts'),
    ]);
    expect(screen.getByTestId('link-exposure-profile-settings')).toHaveAttribute('href', '/app/settings');
  });

  it('reports an empty service map and an unavailable change review without inventing sample data', async () => {
    queryMocks.useListServices.mockReturnValue(settledQuery([]));
    queryMocks.useListChanges.mockReturnValue(settledQuery([]));
    render(<WorkspaceAlertsSetupGuide workspaceId="activation-empty" />);
    expect(await screen.findByTestId('status-alert-setup-services')).toHaveTextContent('No systems mapped');
    expect(screen.getByTestId('status-alert-setup-review')).toHaveTextContent('No changes available');
    expect(screen.getByTestId('link-alerts-setup-review')).toHaveAttribute('href', '/app/changes');
  });

  it('links to real pending and resolved changes and reflects alert setup state', async () => {
    queryMocks.useListServices.mockReturnValue(settledQuery([{ id: 7 }]));
    queryMocks.useListChanges.mockReturnValue(settledQuery([
      { id: 96, title: 'API change for review', status: 'needs_review', vendorName: 'OpenAI' },
    ]));
    const view = render(<WorkspaceAlertsSetupGuide workspaceId="activation-pending" />);
    expect(await screen.findByTestId('status-alert-setup-services')).toHaveTextContent('1 mapped');
    expect(screen.getByTestId('link-alerts-setup-review')).toHaveAttribute('href', '/app/changes/96');
    expect(screen.getByTestId('status-alert-setup-review')).toHaveTextContent('Ready for review');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Choose alert preferences');

    queryMocks.useListChanges.mockReturnValue(settledQuery([
      { id: 97, title: 'Reviewed provider update', status: 'resolved', vendorName: 'Anthropic' },
    ]));
    queryMocks.useGetNotificationCenter.mockReturnValue(settledQuery({
      preferences: {
        notificationEmail: 'alerts@example.com',
        urgentAlertsEnabled: true,
        weeklyDigestEnabled: false,
      },
    }));
    view.rerender(<WorkspaceAlertsSetupGuide workspaceId="activation-pending" />);
    expect(await screen.findByTestId('status-alert-setup-review')).toHaveTextContent('Review complete');
    expect(screen.getByTestId('link-alerts-setup-review')).toHaveAttribute('href', '/app/changes/97');
    expect(screen.getByTestId('status-alert-setup-alerts')).toHaveTextContent('Alert preferences enabled');
  });
});
