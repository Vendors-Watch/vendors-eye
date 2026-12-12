import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getGetDashboardQueryKey, getListVendorsQueryKey } from '@workspace/api-client-react';
import type { Vendor } from '@workspace/api-client-react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  captureMutationContext,
  invalidateCurrentWorkspaceMutations,
  isCurrentMutationContext,
  setCurrentClerkIdentity,
  setCurrentWorkspaceId,
} from '../src/lib/mutation-identity';
import { applyVendorMonitoringSuccessIfCurrent } from '../src/lib/vendor-monitoring-cache';
import { useEffect, useRef } from 'react';

const vendor = (workspaceId: string, monitored: boolean): Vendor => ({
  id: 7,
  workspaceId,
  name: 'Cedar AI',
  slug: 'cedar-ai',
  category: 'Models',
  description: 'A provider used by this workspace.',
  accent: '#4f9d8d',
  monitored,
  sourceCount: 2,
  lastChecked: new Date('2026-10-01T12:00:00.000Z'),
  changeCount: 1,
});

let resolvePendingResponse!: (response: Vendor) => void;
let rejectPendingResponse!: (error: Error) => void;

function PendingVendorMonitoring({ workspaceId }: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const { data: vendors = [] } = useQuery<Vendor[]>({
    queryKey: getListVendorsQueryKey(),
    queryFn: async () => [],
    enabled: false,
  });
  const mutation = useMutation({
    mutationFn: () => new Promise<Vendor>((resolve, reject) => {
      resolvePendingResponse = resolve;
      rejectPendingResponse = reject;
    }),
  });
  const lastMutationContext = useRef<ReturnType<typeof captureMutationContext> | null>(null);
  const showMutationError = mutation.isError
    && lastMutationContext.current?.workspaceId === workspaceId
    && isCurrentMutationContext(lastMutationContext.current);

  useEffect(() => setCurrentWorkspaceId(workspaceId), [workspaceId]);

  const startMonitoringChange = () => {
    const context = captureMutationContext('member-1', workspaceId);
    lastMutationContext.current = context;
    mutation.mutate(undefined, {
      onSuccess: (updated) => {
        applyVendorMonitoringSuccessIfCurrent(queryClient, context, updated);
      },
    });
  };

  return (
    <section>
      <button type="button" onClick={startMonitoringChange}>Change monitoring</button>
      <span data-testid="vendor-mutation-state">{mutation.isPending ? 'pending' : 'idle'}</span>
      {vendors.map((item) => (
        <p key={item.id} data-testid="vendor-monitoring-state">
          {item.name}: {item.monitored ? 'watching' : 'paused'} ({item.workspaceId})
        </p>
      ))}
      {showMutationError && <p role="alert" data-testid="status-vendor-mutation-error">Monitoring update failed.</p>}
    </section>
  );
}

describe('vendor monitoring workspace isolation', () => {
  let client: QueryClient;

  beforeEach(() => {
    setCurrentClerkIdentity('member-1');
    setCurrentWorkspaceId('workspace-a');
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(getListVendorsQueryKey(), [vendor('workspace-a', true)]);
  });

  afterEach(() => {
    cleanup();
    client.clear();
    setCurrentWorkspaceId(undefined);
    setCurrentClerkIdentity(undefined);
  });

  it('keeps the refreshed workspace vendor row when a previous monitoring response arrives late', async () => {
    const view = render(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-a" />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Change monitoring' }));
    await waitFor(() => expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('pending'));

    view.rerender(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-b" />
      </QueryClientProvider>,
    );
    await act(async () => {
      client.setQueryData(getListVendorsQueryKey(), [vendor('workspace-b', true)]);
    });
    const workspaceBDashboard = { workspaceId: 'workspace-b', changeCount: 12 };
    await act(async () => {
      client.setQueryData(getGetDashboardQueryKey(), workspaceBDashboard);
    });
    await waitFor(() => expect(screen.getByTestId('vendor-monitoring-state')).toHaveTextContent(
      'Cedar AI: watching (workspace-b)',
    ));

    await act(async () => {
      resolvePendingResponse(vendor('workspace-a', false));
    });

    await waitFor(() => expect(screen.getByTestId('vendor-monitoring-state')).toHaveTextContent(
      'Cedar AI: watching (workspace-b)',
    ));
    expect(client.getQueryData(getListVendorsQueryKey())).toEqual([
      vendor('workspace-b', true),
    ]);
    expect(client.getQueryData(getGetDashboardQueryKey())).toBe(workspaceBDashboard);
    expect(client.getQueryState(getGetDashboardQueryKey())?.isInvalidated).toBe(false);
  });

  it('keeps refreshed monitoring data when returning to the original workspace before a save completes', async () => {
    const view = render(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-a" />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Change monitoring' }));
    await waitFor(() => expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('pending'));

    invalidateCurrentWorkspaceMutations();
    view.rerender(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-b" />
      </QueryClientProvider>,
    );
    await act(async () => {
      client.setQueryData(getListVendorsQueryKey(), [vendor('workspace-b', true)]);
      client.setQueryData(getGetDashboardQueryKey(), { workspaceId: 'workspace-b', changeCount: 12 });
    });
    await waitFor(() => expect(screen.getByTestId('vendor-monitoring-state')).toHaveTextContent(
      'Cedar AI: watching (workspace-b)',
    ));

    invalidateCurrentWorkspaceMutations();
    view.rerender(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-a" />
      </QueryClientProvider>,
    );
    const refreshedDashboard = { workspaceId: 'workspace-a', changeCount: 18 };
    await act(async () => {
      client.setQueryData(getListVendorsQueryKey(), [vendor('workspace-a', true)]);
      client.setQueryData(getGetDashboardQueryKey(), refreshedDashboard);
    });
    await waitFor(() => expect(screen.getByTestId('vendor-monitoring-state')).toHaveTextContent(
      'Cedar AI: watching (workspace-a)',
    ));

    await act(async () => {
      resolvePendingResponse(vendor('workspace-a', false));
    });

    await waitFor(() => expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('idle'));
    expect(screen.getByTestId('vendor-monitoring-state')).toHaveTextContent(
      'Cedar AI: watching (workspace-a)',
    );
    expect(client.getQueryData(getListVendorsQueryKey())).toEqual([
      vendor('workspace-a', true),
    ]);
    expect(client.getQueryData(getGetDashboardQueryKey())).toEqual(refreshedDashboard);
    expect(client.getQueryState(getGetDashboardQueryKey())?.isInvalidated).toBe(false);
  });

  it('invalidates dashboard data when the monitoring save belongs to the active workspace', async () => {
    render(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-a" />
      </QueryClientProvider>,
    );
    const dashboard = { workspaceId: 'workspace-a', changeCount: 4 };
    client.setQueryData(getGetDashboardQueryKey(), dashboard);

    fireEvent.click(screen.getByRole('button', { name: 'Change monitoring' }));
    await waitFor(() => expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('pending'));

    await act(async () => {
      resolvePendingResponse(vendor('workspace-a', false));
    });

    await waitFor(() => expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('idle'));
    expect(client.getQueryData(getGetDashboardQueryKey())).toBe(dashboard);
    expect(client.getQueryState(getGetDashboardQueryKey())?.isInvalidated).toBe(true);
  });

  it('keeps the prior monitoring state after a failed save and clears the error after a successful retry', async () => {
    const dashboard = { monitoredVendors: 1, totalVendors: 1 };
    client.setQueryData(getGetDashboardQueryKey(), dashboard);
    render(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-a" />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Change monitoring' }));
    await waitFor(() =>
      expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('pending'),
    );
    await act(async () => {
      rejectPendingResponse(new Error('Monitoring update failed.'));
    });

    await waitFor(() =>
      expect(screen.getByTestId('status-vendor-mutation-error')).toHaveTextContent(
        'Monitoring update failed.',
      ),
    );
    expect(screen.getByTestId('vendor-monitoring-state')).toHaveTextContent(
      'Cedar AI: watching (workspace-a)',
    );
    expect(client.getQueryData(getGetDashboardQueryKey())).toBe(dashboard);
    expect(client.getQueryState(getGetDashboardQueryKey())?.isInvalidated).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Change monitoring' }));
    await waitFor(() =>
      expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('pending'),
    );
    await act(async () => {
      resolvePendingResponse(vendor('workspace-a', false));
    });

    await waitFor(() =>
      expect(screen.getByTestId('vendor-monitoring-state')).toHaveTextContent(
        'Cedar AI: paused (workspace-a)',
      ),
    );
    expect(screen.queryByTestId('status-vendor-mutation-error')).not.toBeInTheDocument();
    expect(client.getQueryData(getListVendorsQueryKey())).toEqual([
      vendor('workspace-a', false),
    ]);
    expect(client.getQueryState(getGetDashboardQueryKey())?.isInvalidated).toBe(true);
  });

  it('does not show an old workspace monitoring failure or change the new workspace vendor cache', async () => {
    const view = render(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-a" />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Change monitoring' }));
    await waitFor(() => expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('pending'));

    view.rerender(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-b" />
      </QueryClientProvider>,
    );
    await act(async () => {
      client.setQueryData(getListVendorsQueryKey(), [vendor('workspace-b', true)]);
    });
    await waitFor(() => expect(screen.getByTestId('vendor-monitoring-state')).toHaveTextContent(
      'Cedar AI: watching (workspace-b)',
    ));

    await act(async () => {
      rejectPendingResponse(new Error('workspace-a monitoring request failed'));
    });

    await waitFor(() => expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('idle'));
    expect(screen.queryByTestId('status-vendor-mutation-error')).not.toBeInTheDocument();
    expect(client.getQueryData(getListVendorsQueryKey())).toEqual([
      vendor('workspace-b', true),
    ]);
  });

  it('does not restore provider status when a pending save completes after access is revoked', async () => {
    render(
      <QueryClientProvider client={client}>
        <PendingVendorMonitoring workspaceId="workspace-a" />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Change monitoring' }));
    await waitFor(() => expect(screen.getByTestId('vendor-mutation-state')).toHaveTextContent('pending'));

    setCurrentWorkspaceId(null);
    await act(async () => {
      resolvePendingResponse(vendor('workspace-a', false));
    });

    expect(applyVendorMonitoringSuccessIfCurrent(
      client,
      captureMutationContext('member-1', 'workspace-a'),
      vendor('workspace-a', false),
    )).toBe(false);
    expect(client.getQueryData(getListVendorsQueryKey())).toEqual([
      vendor('workspace-a', true),
    ]);
    expect(screen.getByTestId('vendor-monitoring-state')).toHaveTextContent(
      'Cedar AI: watching (workspace-a)',
    );
  });
});
