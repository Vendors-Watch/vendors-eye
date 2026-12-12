import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditTab } from '../src/components/admin/AuditTab';
import { listenForWorkspaceChanges } from '../src/components/workspace/workspaceChange';
import {
  listPaddleIgnoredEventsPage,
  useGetAuthSession,
  useListAdminAudit,
  useRecoverPaddleIgnoredEvent,
} from '@workspace/api-client-react';

const workspaceIds = {
  first: 'paddle-history-workspace-first',
  second: 'paddle-history-workspace-second',
  third: 'paddle-history-workspace-third',
};

let activeWorkspaceId = workspaceIds.first;
let confirmedSessionWorkspaceId = workspaceIds.first;
let sessionRefreshOutcomes: boolean[] = [];
let deferredSessionRefreshes: Array<() => Promise<{ workspaceId: string; isError: boolean }>> = [];
let keepSessionWorkspaceOnRefreshFailure = false;
let stopWorkspaceShellListener: (() => void) | undefined;

vi.mock('@workspace/api-client-react', () => ({
  getGetPaddleBillingSummaryQueryKey: () => ['/api/billing/paddle/summary'],
  getListAdminAuditQueryKey: () => ['/api/admin/audit'],
  getListPaddleIgnoredEventsQueryKey: () => ['/api/billing/paddle/ignored-events'],
  listPaddleIgnoredEventsPage: vi.fn(),
  useGetAuthSession: vi.fn(),
  useListAdminAudit: vi.fn(),
  useRecoverPaddleIgnoredEvent: vi.fn(),
}));

function billingEvent(eventId: string) {
  return {
    eventId,
    eventType: 'subscription.updated',
    occurredAt: '2026-10-19T10:00:00.000Z',
    priceId: `price-${eventId}`,
    canRecover: true,
  };
}

describe('Paddle billing history workspace isolation', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(listPaddleIgnoredEventsPage).mockResolvedValue({
      events: [],
      nextCursor: null,
    });
    activeWorkspaceId = workspaceIds.first;
    confirmedSessionWorkspaceId = workspaceIds.first;
    sessionRefreshOutcomes = [];
    deferredSessionRefreshes = [];
    keepSessionWorkspaceOnRefreshFailure = false;
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    vi.mocked(useGetAuthSession).mockImplementation(() => {
      const [, setConfirmedWorkspaceId] = useState(confirmedSessionWorkspaceId);
      return {
        data: {
          user: {
            workspaceId: keepSessionWorkspaceOnRefreshFailure ? confirmedSessionWorkspaceId : activeWorkspaceId,
            role: 'admin',
            status: 'active',
          },
        },
        isLoading: false,
        isError: false,
        refetch: async () => {
          const deferredRefresh = deferredSessionRefreshes.shift();
          if (deferredRefresh) {
            const result = await deferredRefresh();
            if (result.isError) {
              keepSessionWorkspaceOnRefreshFailure = true;
              return {
                data: { user: { workspaceId: confirmedSessionWorkspaceId, role: 'admin', status: 'active' } },
                isError: true,
              };
            }
            keepSessionWorkspaceOnRefreshFailure = result.workspaceId !== activeWorkspaceId;
            confirmedSessionWorkspaceId = result.workspaceId;
            setConfirmedWorkspaceId(result.workspaceId);
            return {
              data: { user: { workspaceId: result.workspaceId, role: 'admin', status: 'active' } },
              isError: false,
            };
          }
          if (sessionRefreshOutcomes.shift()) {
            keepSessionWorkspaceOnRefreshFailure = true;
            return {
              data: { user: { workspaceId: confirmedSessionWorkspaceId, role: 'admin', status: 'active' } },
              isError: true,
            };
          }
          keepSessionWorkspaceOnRefreshFailure = false;
          confirmedSessionWorkspaceId = activeWorkspaceId;
          setConfirmedWorkspaceId(activeWorkspaceId);
          return {
            data: { user: { workspaceId: activeWorkspaceId, role: 'admin', status: 'active' } },
            isError: false,
          };
        },
      } as any;
    });
    vi.mocked(useListAdminAudit).mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      isFetching: false,
      dataUpdatedAt: 0,
      refetch: vi.fn(),
    } as any);
    vi.mocked(useRecoverPaddleIgnoredEvent).mockReturnValue({
      isPending: false,
      isError: false,
      mutate: vi.fn(),
    } as any);
  });

  afterEach(() => {
    stopWorkspaceShellListener?.();
    stopWorkspaceShellListener = undefined;
    cleanup();
    queryClient.clear();
  });

  it('replaces loaded pages on a workspace switch and uses only the new workspace cursor', async () => {
    const requests: Array<{ workspaceId: string; cursor?: string }> = [];
    vi.mocked(listPaddleIgnoredEventsPage).mockImplementation(async (options?: {
      workspaceId?: string;
      cursor?: string;
    }) => {
      const workspaceId = activeWorkspaceId;
      const cursor = options?.cursor;
      requests.push({ workspaceId, cursor });
      if (workspaceId === workspaceIds.first) {
        return cursor
          ? { events: [billingEvent('first-older')], nextCursor: null }
          : { events: [billingEvent('first-newer')], nextCursor: 'first-workspace-cursor' };
      }
      return cursor
        ? { events: [billingEvent('second-older')], nextCursor: null }
        : { events: [billingEvent('second-newer')], nextCursor: 'second-workspace-cursor' };
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <AuditTab />
      </QueryClientProvider>,
    );

    await screen.findByTestId('paddle-event-row-first-newer');
    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-first-older');

    activeWorkspaceId = workspaceIds.second;
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <AuditTab />
      </QueryClientProvider>,
    );

    await screen.findByTestId('paddle-event-row-second-newer');
    expect(screen.queryByTestId('paddle-event-row-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-first-older')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-second-older');

    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'first-workspace-cursor' },
      { workspaceId: workspaceIds.second, cursor: undefined },
      { workspaceId: workspaceIds.second, cursor: 'second-workspace-cursor' },
    ]);
  });

  it('does not show an older-page response from the previous workspace after switching', async () => {
    let resolveFirstWorkspaceOlderPage!: (page: {
      events: ReturnType<typeof billingEvent>[];
      nextCursor: null;
    }) => void;
    const firstWorkspaceOlderPage = new Promise<{
      events: ReturnType<typeof billingEvent>[];
      nextCursor: null;
    }>((resolve) => {
      resolveFirstWorkspaceOlderPage = resolve;
    });

    const requests: Array<{ workspaceId: string; cursor?: string }> = [];
    vi.mocked(listPaddleIgnoredEventsPage).mockImplementation(async (options?: { cursor?: string }) => {
      const workspaceId = activeWorkspaceId;
      requests.push({ workspaceId, cursor: options?.cursor });
      if (workspaceId === workspaceIds.first) {
        return options?.cursor
          ? firstWorkspaceOlderPage
          : { events: [billingEvent('late-first-newer')], nextCursor: 'late-first-cursor' };
      }
      return { events: [billingEvent('late-second-newer')], nextCursor: 'late-second-cursor' };
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <AuditTab />
      </QueryClientProvider>,
    );

    await screen.findByTestId('paddle-event-row-late-first-newer');
    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await waitFor(() => expect(listPaddleIgnoredEventsPage).toHaveBeenCalledWith({
      workspaceId: workspaceIds.first,
      cursor: 'late-first-cursor',
    }));

    activeWorkspaceId = workspaceIds.second;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-other-tab-switch', sourceId: 'other-tab' }),
      }));
    });
    await screen.findByTestId('paddle-event-row-late-second-newer');
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'late-first-cursor' },
      { workspaceId: workspaceIds.second, cursor: undefined },
    ]);

    await act(async () => {
      resolveFirstWorkspaceOlderPage({
        events: [billingEvent('late-first-older')],
        nextCursor: null,
      });
    });

    expect(screen.queryByTestId('paddle-event-row-late-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-late-first-older')).not.toBeInTheDocument();
    expect(screen.getByTestId('paddle-event-row-late-second-newer')).toBeInTheDocument();
    expect(listPaddleIgnoredEventsPage).toHaveBeenCalledWith({ workspaceId: workspaceIds.second });
  });

  it('keeps the latest workspace selected when an earlier session refresh finishes late', async () => {
    let signalFirstRefreshStarted!: () => void;
    const firstRefreshStarted = new Promise<void>((resolve) => {
      signalFirstRefreshStarted = resolve;
    });
    let resolveFirstRefresh!: (result: { workspaceId: string; isError: boolean }) => void;
    const firstRefresh = new Promise<{ workspaceId: string; isError: boolean }>((resolve) => {
      resolveFirstRefresh = resolve;
    });
    let signalSecondRefreshStarted!: () => void;
    const secondRefreshStarted = new Promise<void>((resolve) => {
      signalSecondRefreshStarted = resolve;
    });
    let resolveSecondRefresh!: (result: { workspaceId: string; isError: boolean }) => void;
    const secondRefresh = new Promise<{ workspaceId: string; isError: boolean }>((resolve) => {
      resolveSecondRefresh = resolve;
    });
    const requests: Array<{ workspaceId: string; cursor?: string }> = [];
    vi.mocked(listPaddleIgnoredEventsPage).mockImplementation(async (options?: { cursor?: string }) => {
      const workspaceId = activeWorkspaceId;
      const cursor = options?.cursor;
      requests.push({ workspaceId, cursor });
      if (workspaceId === workspaceIds.first) {
        return cursor
          ? { events: [billingEvent('rapid-first-older')], nextCursor: null }
          : { events: [billingEvent('rapid-first-newer')], nextCursor: 'rapid-first-cursor' };
      }
      if (workspaceId === workspaceIds.third) {
        return cursor
          ? { events: [billingEvent('rapid-third-older')], nextCursor: null }
          : { events: [billingEvent('rapid-third-newer')], nextCursor: 'rapid-third-cursor' };
      }
      return {
        events: [billingEvent('rapid-second-newer')],
        nextCursor: 'rapid-second-cursor',
      };
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AuditTab />
      </QueryClientProvider>,
    );

    await screen.findByTestId('paddle-event-row-rapid-first-newer');
    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-rapid-first-older');
    deferredSessionRefreshes = [
      () => {
        signalFirstRefreshStarted();
        return firstRefresh;
      },
      () => {
        signalSecondRefreshStarted();
        return secondRefresh;
      },
    ];

    activeWorkspaceId = workspaceIds.second;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-rapid-switch-second', sourceId: 'other-tab' }),
      }));
    });
    await firstRefreshStarted;

    activeWorkspaceId = workspaceIds.third;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-rapid-switch-third', sourceId: 'other-tab' }),
      }));
    });
    expect(screen.getByText('Checking the active workspace…')).toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-rapid-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-rapid-first-older')).not.toBeInTheDocument();

    await act(async () => {
      resolveFirstRefresh({ workspaceId: workspaceIds.second, isError: false });
      await firstRefresh;
    });
    await secondRefreshStarted;

    expect(screen.queryByTestId('paddle-event-row-rapid-second-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('button-load-older-paddle-events')).not.toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'rapid-first-cursor' },
    ]);

    await act(async () => {
      resolveSecondRefresh({ workspaceId: workspaceIds.third, isError: false });
      await secondRefresh;
    });
    await screen.findByTestId('paddle-event-row-rapid-third-newer');
    expect(screen.queryByTestId('paddle-event-row-rapid-second-newer')).not.toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'rapid-first-cursor' },
      { workspaceId: workspaceIds.third, cursor: undefined },
    ]);

    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-rapid-third-older');
    expect(requests.at(-1)).toEqual({
      workspaceId: workspaceIds.third,
      cursor: 'rapid-third-cursor',
    });
  });

  it('keeps prior pages and pagination hidden after a failed workspace check and failed retry, then loads only the confirmed workspace first page', async () => {
    const requests: Array<{ workspaceId: string; cursor?: string }> = [];
    vi.mocked(listPaddleIgnoredEventsPage).mockImplementation(async (options?: { cursor?: string }) => {
      const workspaceId = activeWorkspaceId;
      const cursor = options?.cursor;
      requests.push({ workspaceId, cursor });
      if (workspaceId === workspaceIds.first) {
        return cursor
          ? { events: [billingEvent('failure-first-older')], nextCursor: null }
          : { events: [billingEvent('failure-first-newer')], nextCursor: 'failure-first-cursor' };
      }
      return {
        events: [billingEvent('failure-second-newer')],
        nextCursor: 'failure-second-cursor',
      };
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <AuditTab />
      </QueryClientProvider>,
    );

    await screen.findByTestId('paddle-event-row-failure-first-newer');
    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-failure-first-older');

    activeWorkspaceId = workspaceIds.second;
    sessionRefreshOutcomes = [true, true, false];
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-failed-switch', sourceId: 'other-tab' }),
      }));
    });

    await screen.findByTestId('button-retry-workspace-refresh');
    expect(screen.queryByTestId('paddle-event-row-failure-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-failure-first-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('button-load-older-paddle-events')).not.toBeInTheDocument();
    expect(screen.getByTestId('button-refresh-paddle-events')).toBeDisabled();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'failure-first-cursor' },
    ]);

    fireEvent.click(screen.getByTestId('button-retry-workspace-refresh'));
    await screen.findByTestId('button-retry-workspace-refresh');
    expect(screen.queryByTestId('paddle-event-row-failure-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-failure-first-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-failure-second-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('button-load-older-paddle-events')).not.toBeInTheDocument();
    expect(screen.getByTestId('button-refresh-paddle-events')).toBeDisabled();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'failure-first-cursor' },
    ]);

    fireEvent.click(screen.getByTestId('button-retry-workspace-refresh'));
    await screen.findByTestId('paddle-event-row-failure-second-newer');
    expect(screen.queryByTestId('paddle-event-row-failure-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-failure-first-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-failure-second-older')).not.toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'failure-first-cursor' },
      { workspaceId: workspaceIds.second, cursor: undefined },
    ]);
  });

  it('keeps cached history hidden when a workspace check fails while billing history is unmounted', async () => {
    let signalFailedRefreshStarted!: () => void;
    const failedRefreshStarted = new Promise<void>((resolve) => {
      signalFailedRefreshStarted = resolve;
    });
    let resolveFailedRefresh!: (result: { workspaceId: string; isError: boolean }) => void;
    const failedRefresh = new Promise<{ workspaceId: string; isError: boolean }>((resolve) => {
      resolveFailedRefresh = resolve;
    });

    const requests: Array<{ workspaceId: string; cursor?: string }> = [];
    vi.mocked(listPaddleIgnoredEventsPage).mockImplementation(async (options?: { cursor?: string }) => {
      const workspaceId = activeWorkspaceId;
      const cursor = options?.cursor;
      requests.push({ workspaceId, cursor });
      if (workspaceId === workspaceIds.first) {
        return cursor
          ? { events: [billingEvent('closed-failure-first-older')], nextCursor: null }
          : { events: [billingEvent('closed-failure-first-newer')], nextCursor: 'closed-failure-first-cursor' };
      }
      return cursor
        ? { events: [billingEvent('closed-failure-second-older')], nextCursor: null }
        : { events: [billingEvent('closed-failure-second-newer')], nextCursor: 'closed-failure-second-cursor' };
    });

    function BillingTabNavigation() {
      const [showBillingTab, setShowBillingTab] = useState(true);
      return (
        <>
          <button
            type="button"
            data-testid={showBillingTab ? 'button-leave-billing-tab' : 'button-return-billing-tab'}
            onClick={() => setShowBillingTab((show) => !show)}
          >
            {showBillingTab ? 'Leave billing history' : 'Return to billing history'}
          </button>
          {showBillingTab && <AuditTab />}
        </>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <BillingTabNavigation />
      </QueryClientProvider>,
    );

    await screen.findByTestId('paddle-event-row-closed-failure-first-newer');
    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-closed-failure-first-older');

    deferredSessionRefreshes = [() => {
      signalFailedRefreshStarted();
      return failedRefresh;
    }];
    activeWorkspaceId = workspaceIds.second;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-closed-failed-switch', sourceId: 'other-tab' }),
      }));
    });
    await failedRefreshStarted;
    fireEvent.click(screen.getByTestId('button-leave-billing-tab'));

    await act(async () => {
      resolveFailedRefresh({ workspaceId: workspaceIds.first, isError: true });
      await failedRefresh;
    });

    fireEvent.click(screen.getByTestId('button-return-billing-tab'));
    await screen.findByTestId('button-retry-workspace-refresh');
    expect(screen.queryByTestId('paddle-event-row-closed-failure-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-closed-failure-first-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('button-load-older-paddle-events')).not.toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'closed-failure-first-cursor' },
    ]);

    let signalRetryStarted!: () => void;
    const retryStarted = new Promise<void>((resolve) => {
      signalRetryStarted = resolve;
    });
    let resolveRetry!: (result: { workspaceId: string; isError: boolean }) => void;
    const retryRefresh = new Promise<{ workspaceId: string; isError: boolean }>((resolve) => {
      resolveRetry = resolve;
    });
    deferredSessionRefreshes = [() => {
      signalRetryStarted();
      return retryRefresh;
    }];
    fireEvent.click(screen.getByTestId('button-retry-workspace-refresh'));
    await retryStarted;
    expect(screen.queryByTestId('paddle-event-row-closed-failure-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('button-load-older-paddle-events')).not.toBeInTheDocument();

    await act(async () => {
      resolveRetry({ workspaceId: workspaceIds.second, isError: false });
      await retryRefresh;
    });
    await screen.findByTestId('paddle-event-row-closed-failure-second-newer');

    expect(screen.queryByTestId('paddle-event-row-closed-failure-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-closed-failure-first-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-closed-failure-second-older')).not.toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'closed-failure-first-cursor' },
      { workspaceId: workspaceIds.second, cursor: undefined },
    ]);

    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-closed-failure-second-older');
    expect(requests.at(-1)).toEqual({
      workspaceId: workspaceIds.second,
      cursor: 'closed-failure-second-cursor',
    });
  });

  it('keeps retry failure visible and cached pages hidden when the retry finishes while billing history is unmounted', async () => {
    let signalRetryStarted!: () => void;
    const retryStarted = new Promise<void>((resolve) => {
      signalRetryStarted = resolve;
    });
    let resolveRetry!: (result: { workspaceId: string; isError: boolean }) => void;
    const retryRefresh = new Promise<{ workspaceId: string; isError: boolean }>((resolve) => {
      resolveRetry = resolve;
    });

    const requests: Array<{ workspaceId: string; cursor?: string }> = [];
    vi.mocked(listPaddleIgnoredEventsPage).mockImplementation(async (options?: { cursor?: string }) => {
      const workspaceId = activeWorkspaceId;
      const cursor = options?.cursor;
      requests.push({ workspaceId, cursor });
      return cursor
        ? { events: [billingEvent('offscreen-retry-older')], nextCursor: null }
        : { events: [billingEvent('offscreen-retry-newer')], nextCursor: 'offscreen-retry-cursor' };
    });

    function BillingTabNavigation() {
      const [showBillingTab, setShowBillingTab] = useState(true);
      return (
        <>
          <button
            type="button"
            data-testid={showBillingTab ? 'button-leave-billing-tab' : 'button-return-billing-tab'}
            onClick={() => setShowBillingTab((show) => !show)}
          >
            {showBillingTab ? 'Leave billing history' : 'Return to billing history'}
          </button>
          {showBillingTab && <AuditTab />}
        </>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <BillingTabNavigation />
      </QueryClientProvider>,
    );

    await screen.findByTestId('paddle-event-row-offscreen-retry-newer');
    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-offscreen-retry-older');

    activeWorkspaceId = workspaceIds.second;
    sessionRefreshOutcomes = [true];
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-offscreen-retry-failed-switch', sourceId: 'other-tab' }),
      }));
    });

    await screen.findByTestId('button-retry-workspace-refresh');
    expect(screen.queryByTestId('paddle-event-row-offscreen-retry-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-offscreen-retry-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('button-load-older-paddle-events')).not.toBeInTheDocument();

    deferredSessionRefreshes = [() => {
      signalRetryStarted();
      return retryRefresh;
    }];
    fireEvent.click(screen.getByTestId('button-retry-workspace-refresh'));
    await retryStarted;
    fireEvent.click(screen.getByTestId('button-leave-billing-tab'));

    await act(async () => {
      resolveRetry({ workspaceId: workspaceIds.second, isError: true });
      await retryRefresh;
    });

    fireEvent.click(screen.getByTestId('button-return-billing-tab'));
    await screen.findByTestId('button-retry-workspace-refresh');
    expect(screen.getByText(
      'The active workspace could not be refreshed. Billing history is hidden until the workspace is confirmed.',
    )).toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-offscreen-retry-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-offscreen-retry-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('button-load-older-paddle-events')).not.toBeInTheDocument();
    expect(screen.getByTestId('button-refresh-paddle-events')).toBeDisabled();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'offscreen-retry-cursor' },
    ]);
  });

  it('hides cached history after returning from a tab unmounted during a stale workspace check', async () => {
    let signalOldRefreshStarted!: () => void;
    const oldRefreshStarted = new Promise<void>((resolve) => {
      signalOldRefreshStarted = resolve;
    });
    let resolveOldRefresh!: (result: { workspaceId: string; isError: boolean }) => void;
    const oldRefresh = new Promise<{ workspaceId: string; isError: boolean }>((resolve) => {
      resolveOldRefresh = resolve;
    });

    const requests: Array<{ workspaceId: string; cursor?: string }> = [];
    vi.mocked(listPaddleIgnoredEventsPage).mockImplementation(async (options?: { cursor?: string }) => {
      const workspaceId = activeWorkspaceId;
      const cursor = options?.cursor;
      requests.push({ workspaceId, cursor });
      if (workspaceId === workspaceIds.first) {
        return cursor
          ? { events: [billingEvent('remount-first-older')], nextCursor: null }
          : { events: [billingEvent('remount-first-newer')], nextCursor: 'remount-first-cursor' };
      }
      return cursor
        ? { events: [billingEvent('remount-second-older')], nextCursor: null }
        : { events: [billingEvent('remount-second-newer')], nextCursor: 'remount-second-cursor' };
    });

    function BillingTabNavigation() {
      const [showBillingTab, setShowBillingTab] = useState(true);
      return (
        <>
          <button
            type="button"
            data-testid={showBillingTab ? 'button-leave-billing-tab' : 'button-return-billing-tab'}
            onClick={() => setShowBillingTab((show) => !show)}
          >
            {showBillingTab ? 'Leave billing history' : 'Return to billing history'}
          </button>
          {showBillingTab && <AuditTab />}
        </>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <BillingTabNavigation />
      </QueryClientProvider>,
    );

    await screen.findByTestId('paddle-event-row-remount-first-newer');
    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-remount-first-older');

    deferredSessionRefreshes = [() => {
      signalOldRefreshStarted();
      return oldRefresh;
    }];
    activeWorkspaceId = workspaceIds.second;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-unmounted-switch', sourceId: 'other-tab' }),
      }));
    });
    await oldRefreshStarted;
    fireEvent.click(screen.getByTestId('button-leave-billing-tab'));

    await act(async () => {
      resolveOldRefresh({ workspaceId: workspaceIds.first, isError: false });
      await oldRefresh;
    });

    let signalReturnRefreshStarted!: () => void;
    const returnRefreshStarted = new Promise<void>((resolve) => {
      signalReturnRefreshStarted = resolve;
    });
    let resolveReturnRefresh!: (result: { workspaceId: string; isError: boolean }) => void;
    const returnRefresh = new Promise<{ workspaceId: string; isError: boolean }>((resolve) => {
      resolveReturnRefresh = resolve;
    });
    deferredSessionRefreshes = [() => {
      signalReturnRefreshStarted();
      return returnRefresh;
    }];

    fireEvent.click(screen.getByTestId('button-return-billing-tab'));
    await returnRefreshStarted;

    expect(screen.getByText('Checking the active workspace…')).toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-remount-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-remount-first-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('button-load-older-paddle-events')).not.toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'remount-first-cursor' },
    ]);

    await act(async () => {
      resolveReturnRefresh({ workspaceId: workspaceIds.second, isError: false });
      await returnRefresh;
    });
    await screen.findByTestId('paddle-event-row-remount-second-newer');

    expect(screen.queryByTestId('paddle-event-row-remount-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-remount-first-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-remount-second-older')).not.toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'remount-first-cursor' },
      { workspaceId: workspaceIds.second, cursor: undefined },
    ]);

    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-remount-second-older');
    expect(requests.at(-1)).toEqual({
      workspaceId: workspaceIds.second,
      cursor: 'remount-second-cursor',
    });
  });

  it('confirms only the final workspace after several switches while billing history is unmounted', async () => {
    stopWorkspaceShellListener = listenForWorkspaceChanges(() => {});
    let signalOldRefreshStarted!: () => void;
    const oldRefreshStarted = new Promise<void>((resolve) => {
      signalOldRefreshStarted = resolve;
    });
    let resolveOldRefresh!: (result: { workspaceId: string; isError: boolean }) => void;
    const oldRefresh = new Promise<{ workspaceId: string; isError: boolean }>((resolve) => {
      resolveOldRefresh = resolve;
    });
    let signalFinalRefreshStarted!: () => void;
    const finalRefreshStarted = new Promise<void>((resolve) => {
      signalFinalRefreshStarted = resolve;
    });
    let resolveFinalRefresh!: (result: { workspaceId: string; isError: boolean }) => void;
    const finalRefresh = new Promise<{ workspaceId: string; isError: boolean }>((resolve) => {
      resolveFinalRefresh = resolve;
    });
    const requests: Array<{ workspaceId: string; cursor?: string }> = [];
    vi.mocked(listPaddleIgnoredEventsPage).mockImplementation(async (options?: { cursor?: string }) => {
      const workspaceId = activeWorkspaceId;
      const cursor = options?.cursor;
      requests.push({ workspaceId, cursor });
      if (workspaceId === workspaceIds.first) {
        return cursor
          ? { events: [billingEvent('closed-first-older')], nextCursor: null }
          : { events: [billingEvent('closed-first-newer')], nextCursor: 'closed-first-cursor' };
      }
      if (workspaceId === workspaceIds.third) {
        return cursor
          ? { events: [billingEvent('closed-third-older')], nextCursor: null }
          : { events: [billingEvent('closed-third-newer')], nextCursor: 'closed-third-cursor' };
      }
      return {
        events: [billingEvent('closed-second-newer')],
        nextCursor: 'closed-second-cursor',
      };
    });

    function BillingTabNavigation() {
      const [showBillingTab, setShowBillingTab] = useState(true);
      return (
        <>
          <button
            type="button"
            data-testid={showBillingTab ? 'button-leave-billing-tab' : 'button-return-billing-tab'}
            onClick={() => setShowBillingTab((show) => !show)}
          >
            {showBillingTab ? 'Leave billing history' : 'Return to billing history'}
          </button>
          {showBillingTab && <AuditTab />}
        </>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <BillingTabNavigation />
      </QueryClientProvider>,
    );

    await screen.findByTestId('paddle-event-row-closed-first-newer');
    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-closed-first-older');
    deferredSessionRefreshes = [
      () => {
        signalOldRefreshStarted();
        return oldRefresh;
      },
      () => {
        signalFinalRefreshStarted();
        return finalRefresh;
      },
    ];
    activeWorkspaceId = workspaceIds.second;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-closed-switch-second', sourceId: 'other-tab' }),
      }));
    });
    await oldRefreshStarted;
    fireEvent.click(screen.getByTestId('button-leave-billing-tab'));

    activeWorkspaceId = workspaceIds.second;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-closed-switch-again', sourceId: 'other-tab' }),
      }));
    });
    activeWorkspaceId = workspaceIds.third;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({ eventId: 'paddle-history-closed-switch-final', sourceId: 'other-tab' }),
      }));
    });
    fireEvent.click(screen.getByTestId('button-return-billing-tab'));

    expect(screen.getByText('Checking the active workspace…')).toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'closed-first-cursor' },
    ]);

    await act(async () => {
      resolveOldRefresh({ workspaceId: workspaceIds.second, isError: false });
      await oldRefresh;
    });
    await finalRefreshStarted;
    expect(screen.getByText('Checking the active workspace…')).toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'closed-first-cursor' },
    ]);

    await act(async () => {
      resolveFinalRefresh({ workspaceId: workspaceIds.third, isError: false });
      await finalRefresh;
    });
    await screen.findByTestId('paddle-event-row-closed-third-newer');

    expect(screen.queryByTestId('paddle-event-row-closed-first-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-closed-second-newer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-closed-first-older')).not.toBeInTheDocument();
    expect(screen.queryByTestId('paddle-event-row-closed-third-older')).not.toBeInTheDocument();
    expect(requests).toEqual([
      { workspaceId: workspaceIds.first, cursor: undefined },
      { workspaceId: workspaceIds.first, cursor: 'closed-first-cursor' },
      { workspaceId: workspaceIds.third, cursor: undefined },
    ]);

    fireEvent.click(screen.getByTestId('button-load-older-paddle-events'));
    await screen.findByTestId('paddle-event-row-closed-third-older');
    expect(requests.at(-1)).toEqual({
      workspaceId: workspaceIds.third,
      cursor: 'closed-third-cursor',
    });
  });
});
