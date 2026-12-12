import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ServicesPage from '../src/components/ServicesPage';
import ChangeImpactPanel from '../src/components/ChangeImpactPanel';

type TestHistoryEntry = {
  id: number; version: number; actorUserId: string | null; actorDisplayName: string | null; createdAt: string;
  beforeState: { ownerUserId: string | null; ownerDisplayName?: string | null; decision: string | null; mitigation: string | null; affectedServices: { id: number; name: string }[] };
  afterState: { ownerUserId: string | null; ownerDisplayName?: string | null; decision: string | null; mitigation: string | null; affectedServices: { id: number; name: string }[] };
};
type TestHistoryPage = { entries: TestHistoryEntry[]; nextCursor: string | null; hasMore: boolean };

const state = vi.hoisted(() => ({
  services: [] as { id: number; name: string; description: string | null; vendorIds: number[]; providerModels?: { vendorId: number; modelIds: string[] }[]; createdAt: string; updatedAt: string }[],
  impact: { changeId: 42, version: 0, candidateServices: [{ id: 1, name: 'Support assistant', description: null as string | null, vendorIds: [7], providerModels: [] as { vendorId: number; modelIds: string[] }[], createdAt: '', updatedAt: '' }], affectedServiceIds: [] as number[], ownerUserId: null as string | null, decision: null as string | null, mitigation: null as string | null, updatedAt: null as string | null, updatedBy: null as string | null },
  history: [] as TestHistoryEntry[],
  historyPages: [] as { cursor: string | null; response: TestHistoryPage }[],
  historyRequests: [] as ({ cursor?: string; limit?: number } | undefined)[],
  historyFetcher: null as ((changeId: number, params?: { cursor?: string; limit?: number }) => Promise<TestHistoryPage>) | null,
  conflictNext: false, refetchCount: 0,
  createCalls: [] as unknown[], updateCalls: [] as unknown[], saveCalls: [] as unknown[],
}));

vi.mock('@workspace/api-client-react', () => ({
  getListServicesQueryKey: () => ['services'], getListVendorsQueryKey: () => ['vendors'],
  getGetChangeImpactQueryKey: (id: number) => ['impact', id],
  getGetChangeImpactHistoryQueryKey: (id: number) => ['impact-history', id],
  getChangeImpactHistory: async (_id: number, params?: { cursor?: string; limit?: number }) => {
    state.historyRequests.push(params);
    if (state.historyFetcher) return state.historyFetcher(_id, params);
    return state.historyPages.find((page) => page.cursor === (params?.cursor ?? null))?.response ?? {
      entries: state.history, nextCursor: null, hasMore: false,
    };
  },
  getListAssignableMembersQueryKey: () => ['members'],
  useListServices: () => ({ data: state.services, isLoading: false, isError: false }),
  useListVendors: () => ({ data: [{ id: 7, name: 'Cedar AI', monitored: true }, { id: 8, name: 'Northstar Models', monitored: true }], isLoading: false, isError: false }),
  useCreateService: () => ({ isPending: false, mutateAsync: async ({ data }: { data: { name: string; description: string | null; vendorIds: number[]; providerModels?: { vendorId: number; modelIds: string[] }[] } }) => { state.createCalls.push(data); state.services.push({ ...data, id: 1, createdAt: '', updatedAt: '' }); } }),
  useUpdateService: () => ({ isPending: false, mutateAsync: async ({ serviceId, data }: { serviceId: number; data: { name: string; description: string | null; vendorIds: number[]; providerModels?: { vendorId: number; modelIds: string[] }[] } }) => { state.updateCalls.push({ serviceId, data }); state.services = state.services.map((s) => s.id === serviceId ? { ...s, ...data } : s); } }),
  useGetChangeImpact: () => ({ data: state.impact, isLoading: false, isError: false, refetch: async () => { state.refetchCount++; return { data: state.impact, isError: false }; } }),
  useListAssignableMembers: () => ({ data: [{ userId: 'member-1', displayName: 'Morgan Lee', email: null }], isLoading: false, isError: false }),
  useSaveChangeImpact: () => ({ isPending: false, mutateAsync: async ({ data }: { data: Record<string, unknown> }) => { state.saveCalls.push(data); if (state.conflictNext) { state.conflictNext = false; state.impact = { ...state.impact, version: state.impact.version + 1, decision: 'monitor', ownerUserId: 'member-1', mitigation: 'Other member decision' }; throw Object.assign(new Error('Conflict'), { status: 409 }); } state.impact = { ...state.impact, ...data, version: state.impact.version + 1, updatedAt: '2026-09-01T10:00:00Z' } as typeof state.impact; return state.impact; } }),
}));

function mount(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>), client };
}

beforeEach(() => {
  state.services = []; state.history = []; state.historyPages = []; state.historyRequests = []; state.historyFetcher = null; state.createCalls = []; state.updateCalls = []; state.saveCalls = []; state.conflictNext = false; state.refetchCount = 0;
  state.impact = { changeId: 42, version: 0, candidateServices: [{ id: 1, name: 'Support assistant', description: null, vendorIds: [7], providerModels: [], createdAt: '', updatedAt: '' }], affectedServiceIds: [], ownerUserId: null, decision: null, mitigation: null, updatedAt: null, updatedBy: null };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('workspace dependencies', () => {
  it('creates a mapped service, edits its details, and unlinks all vendors', async () => {
    const view = mount(<ServicesPage />);
    expect(screen.getByTestId('heading-page-title')).toHaveTextContent('Systems & services, mapped.');
    expect(screen.getByTestId('panel-service-workflow')).toHaveTextContent('Map dependencies.');
    view.client.setQueryData(['/api/changes/42/impact'], state.impact);
    view.client.setQueryData(['/api/changes/89/impact'], state.impact);
    const invalidate = vi.spyOn(view.client, 'invalidateQueries');
    fireEvent.click(screen.getByTestId('button-add-service'));
    fireEvent.change(screen.getByTestId('input-service-name'), { target: { value: 'Support assistant' } });
    fireEvent.click(screen.getByTestId('checkbox-service-vendor-7'));
    fireEvent.change(screen.getByTestId('input-service-model-ids-7'), { target: { value: ' cedar-v2, cedar-v3 ' } });
    fireEvent.click(screen.getByTestId('button-save-service'));
    await waitFor(() => expect(state.createCalls).toEqual([{
      name: 'Support assistant',
      description: null,
      vendorIds: [7],
      providerModels: [{ vendorId: 7, modelIds: ['cedar-v2', 'cedar-v3'] }],
    }]));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ predicate: expect.any(Function) })));
    const predicate = invalidate.mock.calls.find(([options]) => options?.predicate)?.[0]?.predicate;
    expect(predicate?.({ queryKey: ['/api/changes/42/impact'] } as never)).toBe(true);
    expect(predicate?.({ queryKey: ['/api/changes/89/impact'] } as never)).toBe(true);
    expect(predicate?.({ queryKey: ['/api/changes/42'] } as never)).toBe(false);
    view.rerender(<QueryClientProvider client={new QueryClient()}><ServicesPage /></QueryClientProvider>);
    fireEvent.click(screen.getByTestId('button-edit-service-1'));
    fireEvent.change(screen.getByTestId('input-service-name'), { target: { value: 'Support desk' } });
    fireEvent.change(screen.getByTestId('input-service-description'), { target: { value: 'Customer assistance' } });
    fireEvent.click(screen.getByTestId('checkbox-service-vendor-7'));
    fireEvent.click(screen.getByTestId('button-save-service'));
    await waitFor(() => expect(state.updateCalls).toEqual([{
      serviceId: 1,
      data: { name: 'Support desk', description: 'Customer assistance', vendorIds: [], providerModels: [] },
    }]));
  });

  it('requires an owner and mitigation, then persists and reloads the assessment', async () => {
    const view = mount(<ChangeImpactPanel changeId={42} />);
    expect(screen.getByText('Provider linked; model usage not recorded.')).toBeInTheDocument();
    const invalidate = vi.spyOn(view.client, 'invalidateQueries');
    fireEvent.click(screen.getByTestId('checkbox-impact-service-1'));
    fireEvent.change(screen.getByTestId('select-impact-decision'), { target: { value: 'mitigate' } });
    fireEvent.click(screen.getByTestId('button-save-impact'));
    expect(await screen.findByText('Choose an active workspace member to own this decision.')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('select-impact-owner'), { target: { value: 'member-1' } });
    fireEvent.click(screen.getByTestId('button-save-impact'));
    expect(await screen.findByText('Describe the mitigation before saving.')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('input-impact-mitigation'), { target: { value: 'Test fallback routing before rollout.' } });
    fireEvent.click(screen.getByTestId('button-save-impact'));
    await waitFor(() => expect(state.saveCalls).toEqual([{ affectedServiceIds: [1], ownerUserId: 'member-1', decision: 'mitigate', mitigation: 'Test fallback routing before rollout.', expectedVersion: 0 }]));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['impact-history', 42] });
    view.unmount();
    mount(<ChangeImpactPanel changeId={42} />);
    expect(screen.getByTestId('checkbox-impact-service-1')).toBeChecked();
    expect(screen.getByTestId('select-impact-owner')).toHaveValue('member-1');
    expect(screen.getByTestId('select-impact-decision')).toHaveValue('mitigate');
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('Test fallback routing before rollout.');
  });

  it('shows saved decision history with the actor and before/after values', async () => {
    state.history = [{
      id: 7, version: 2, actorUserId: 'member-1', actorDisplayName: 'Morgan Lee', createdAt: '2026-09-01T10:00:00Z',
      beforeState: { ownerUserId: null, decision: null, mitigation: null, affectedServices: [] },
      afterState: { ownerUserId: 'member-1', ownerDisplayName: 'Former Morgan', decision: 'monitor', mitigation: 'Review next quarter', affectedServices: [{ id: 1, name: 'Support assistant' }] },
    }];
    mount(<ChangeImpactPanel changeId={42} />);
    await screen.findByTestId('impact-history-entry-7');
    expect(screen.getByTestId('impact-history-entry-7')).toHaveTextContent('Morgan Lee');
    expect(screen.getByTestId('impact-history-entry-7')).toHaveTextContent('Before');
    expect(screen.getByTestId('impact-history-entry-7')).toHaveTextContent('After');
    expect(screen.getByTestId('impact-history-entry-7')).toHaveTextContent('Review next quarter');
    expect(screen.getByTestId('impact-history-entry-7')).toHaveTextContent('Support assistant');
    expect(screen.getByTestId('impact-history-entry-7')).toHaveTextContent(/Owner:\s*Former Morgan/);
  });

  it('loads older history pages in order without changing the current assessment', async () => {
    state.impact = { ...state.impact, version: 3, mitigation: 'Current assessment' };
    const entry = (id: number, version: number, mitigation: string): TestHistoryEntry => ({
      id, version, actorUserId: 'member-1', actorDisplayName: 'Morgan Lee', createdAt: '2026-09-01T10:00:00Z',
      beforeState: { ownerUserId: null, decision: null, mitigation: null, affectedServices: [] },
      afterState: { ownerUserId: 'member-1', decision: 'monitor', mitigation, affectedServices: [] },
    });
    state.historyPages = [
      { cursor: null, response: { entries: [entry(3, 3, 'Revision three'), entry(2, 2, 'Revision two')], nextCursor: '2:2', hasMore: true } },
      { cursor: '2:2', response: { entries: [entry(1, 1, 'Revision one')], nextCursor: null, hasMore: false } },
    ];
    mount(<ChangeImpactPanel changeId={42} />);
    await screen.findByTestId('impact-history-entry-3');
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('Current assessment');

    fireEvent.click(screen.getByTestId('button-load-earlier-impact-history'));
    await screen.findByTestId('impact-history-entry-1');

    const historySection = screen.getByTestId('section-impact-history');
    expect([...historySection.querySelectorAll('li')].map((item) => item.getAttribute('data-testid'))).toEqual([
      'impact-history-entry-3', 'impact-history-entry-2', 'impact-history-entry-1',
    ]);
    expect(state.historyRequests).toContainEqual({ limit: 20, cursor: '2:2' });
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('Current assessment');
  });

  it('keeps the first history page visible and retries only the failed older page', async () => {
    const entry = (id: number, version: number): TestHistoryEntry => ({
      id, version, actorUserId: 'member-1', actorDisplayName: 'Morgan Lee', createdAt: '2026-09-01T10:00:00Z',
      beforeState: { ownerUserId: null, decision: null, mitigation: null, affectedServices: [] },
      afterState: { ownerUserId: 'member-1', decision: 'monitor', mitigation: `Revision ${version}`, affectedServices: [] },
    });
    const firstPage: TestHistoryPage = {
      entries: [entry(3, 3), entry(2, 2)],
      nextCursor: '2:2',
      hasMore: true,
    };
    const olderPage: TestHistoryPage = {
      entries: [entry(1, 1)],
      nextCursor: null,
      hasMore: false,
    };
    let olderPageAttempts = 0;
    state.historyFetcher = async (_changeId, params) => {
      if (!params?.cursor) return firstPage;
      olderPageAttempts += 1;
      if (olderPageAttempts === 1) throw new Error('Temporary history request failure');
      return olderPage;
    };

    mount(<ChangeImpactPanel changeId={42} />);
    await screen.findByTestId('impact-history-entry-3');
    fireEvent.click(screen.getByTestId('button-load-earlier-impact-history'));

    const historySection = screen.getByTestId('section-impact-history');
    expect(await screen.findByTestId('state-impact-history-error')).toHaveTextContent('Earlier decisions could not be loaded.');
    expect([...historySection.querySelectorAll('li')].map((item) => item.getAttribute('data-testid'))).toEqual([
      'impact-history-entry-3', 'impact-history-entry-2',
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByTestId('impact-history-entry-1');

    expect([...historySection.querySelectorAll('li')].map((item) => item.getAttribute('data-testid'))).toEqual([
      'impact-history-entry-3', 'impact-history-entry-2', 'impact-history-entry-1',
    ]);
    expect(new Set([...historySection.querySelectorAll('li')].map((item) => item.getAttribute('data-testid'))).size).toBe(3);
    expect(state.historyRequests).toEqual([
      { limit: 20 },
      { limit: 20, cursor: '2:2' },
      { limit: 20, cursor: '2:2' },
    ]);
  });

  it('loads duplicate revisions through the generated browser client using the composite cursor', async () => {
    const entry = (id: number, version: number, mitigation: string): TestHistoryEntry => ({
      id, version, actorUserId: 'member-1', actorDisplayName: 'Morgan Lee', createdAt: '2026-09-01T10:00:00Z',
      beforeState: { ownerUserId: null, decision: null, mitigation: null, affectedServices: [] },
      afterState: { ownerUserId: 'member-1', decision: 'monitor', mitigation, affectedServices: [] },
    });
    const firstPage: TestHistoryPage = {
      entries: [entry(12, 8, 'Revision eight'), entry(11, 7, 'Revision seven row one')],
      nextCursor: '7:11',
      hasMore: true,
    };
    const secondPage: TestHistoryPage = {
      entries: [entry(10, 7, 'Revision seven row two'), entry(9, 6, 'Revision six')],
      nextCursor: null,
      hasMore: false,
    };
    const apiClient = await vi.importActual<typeof import('@workspace/api-client-react')>('@workspace/api-client-react');
    state.historyFetcher = (changeId, params) => apiClient.getChangeImpactHistory(changeId, params);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const requestUrl = new URL(String(input), window.location.origin);
      const page = requestUrl.searchParams.get('cursor') === '7:11' ? secondPage : firstPage;
      return new Response(JSON.stringify(page), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    mount(<ChangeImpactPanel changeId={42} />);
    await screen.findByTestId('impact-history-entry-12');
    fireEvent.click(screen.getByTestId('button-load-earlier-impact-history'));
    await screen.findByTestId('impact-history-entry-9');

    const historySection = screen.getByTestId('section-impact-history');
    expect([...historySection.querySelectorAll('li')].map((item) => item.getAttribute('data-testid'))).toEqual([
      'impact-history-entry-12', 'impact-history-entry-11', 'impact-history-entry-10', 'impact-history-entry-9',
    ]);
    expect(screen.getByTestId('impact-history-entry-11')).toHaveTextContent('Revision seven row one');
    expect(screen.getByTestId('impact-history-entry-10')).toHaveTextContent('Revision seven row two');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const requestedUrls = fetchMock.mock.calls.map(([input]) => new URL(String(input), window.location.origin));
    expect(requestedUrls[0]?.searchParams.get('limit')).toBe('20');
    expect(requestedUrls[0]?.searchParams.has('cursor')).toBe(false);
    expect(requestedUrls[1]?.searchParams.get('limit')).toBe('20');
    expect(requestedUrls[1]?.searchParams.get('cursor')).toBe('7:11');
  });

  it('downloads the complete CSV with the expected filename using same-origin authentication', async () => {
    mount(<ChangeImpactPanel changeId={42} />);
    const csv = new Blob(['Actor,Revision\nMorgan Lee,1\n'], { type: 'text/csv' });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'text/csv; charset=utf-8' },
      blob: vi.fn().mockResolvedValue(csv),
    });
    const createObjectURL = vi.fn(() => 'blob:impact-history');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    let clickedLink: HTMLAnchorElement | undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      if (this.tagName.toLowerCase() === 'a') clickedLink = this;
    });

    fireEvent.click(screen.getByTestId('button-impact-history-csv'));

    await waitFor(() => expect(clickedLink).toBeDefined());
    expect(fetchMock).toHaveBeenCalledWith('/api/changes/42/impact/history.csv', { credentials: 'same-origin' });
    expect(createObjectURL).toHaveBeenCalledWith(csv);
    expect(clickedLink).toHaveAttribute('download', 'change-42-impact-history.csv');
    expect(clickedLink).toHaveAttribute('href', 'blob:impact-history');
    expect(screen.queryByTestId('status-impact-history-csv-error')).not.toBeInTheDocument();
  });

  it('reports an interrupted CSV response without saving a partial file', async () => {
    mount(<ChangeImpactPanel changeId={42} />);
    const createObjectURL = vi.fn(() => 'blob:impact-history');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'text/csv; charset=utf-8' },
      blob: vi.fn().mockRejectedValue(new TypeError('Response body was interrupted')),
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    let downloaded = false;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      if (this.tagName.toLowerCase() === 'a') downloaded = true;
    });

    fireEvent.click(screen.getByTestId('button-impact-history-csv'));

    expect(await screen.findByTestId('status-impact-history-csv-error')).toHaveTextContent(
      'The CSV download failed or was interrupted. No file was saved. Please try again.',
    );
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(downloaded).toBe(false);
  });

  it('retains a stale draft after 409 and requires explicit discard before saving at the new revision', async () => {
    state.impact = { ...state.impact, version: 2 };
    const view = mount(<ChangeImpactPanel changeId={42} />);
    fireEvent.change(screen.getByTestId('select-impact-owner'), { target: { value: 'member-1' } });
    fireEvent.change(screen.getByTestId('select-impact-decision'), { target: { value: 'mitigate' } });
    fireEvent.change(screen.getByTestId('input-impact-mitigation'), { target: { value: 'My unsaved mitigation' } });
    state.conflictNext = true;
    fireEvent.click(screen.getByTestId('button-save-impact'));
    await waitFor(() => expect(state.refetchCount).toBe(1));
    view.rerender(<QueryClientProvider client={view.client}><ChangeImpactPanel changeId={42} /></QueryClientProvider>);
    expect(screen.getByTestId('status-impact-conflict')).toHaveTextContent('Someone else saved');
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('My unsaved mitigation');
    expect(screen.getByTestId('button-save-impact')).toBeDisabled();
    expect(state.saveCalls).toHaveLength(1);
    expect(state.saveCalls[0]).toMatchObject({ expectedVersion: 2 });
    fireEvent.click(screen.getByTestId('button-discard-impact-edits'));
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('Other member decision');
    expect(screen.getByTestId('select-impact-decision')).toHaveValue('monitor');
    fireEvent.change(screen.getByTestId('input-impact-mitigation'), { target: { value: 'Revised decision' } });
    fireEvent.click(screen.getByTestId('button-save-impact'));
    await waitFor(() => expect(state.saveCalls).toHaveLength(2));
    expect(state.saveCalls[1]).toMatchObject({ expectedVersion: 3, mitigation: 'Revised decision' });
    await waitFor(() => expect(screen.getByTestId('status-impact-success')).toBeInTheDocument());
  });

  it('loads clean refetches and protects a dirty form when a newer revision arrives', async () => {
    const view = mount(<ChangeImpactPanel changeId={42} />);
    state.impact = { ...state.impact, version: 4, ownerUserId: 'member-1', decision: 'monitor', mitigation: 'Updated elsewhere' };
    view.rerender(<QueryClientProvider client={view.client}><ChangeImpactPanel changeId={42} /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('Updated elsewhere'));
    expect(screen.getByTestId('select-impact-decision')).toHaveValue('monitor');
    fireEvent.change(screen.getByTestId('input-impact-mitigation'), { target: { value: 'My local draft' } });
    state.impact = { ...state.impact, version: 5, decision: 'no_action', mitigation: 'Another revision' };
    view.rerender(<QueryClientProvider client={view.client}><ChangeImpactPanel changeId={42} /></QueryClientProvider>);
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('My local draft');
    expect(screen.getByTestId('status-impact-conflict')).toHaveTextContent('newer assessment');
    expect(screen.getByTestId('button-save-impact')).toBeDisabled();
    fireEvent.click(screen.getByTestId('button-discard-impact-edits'));
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('Another revision');
    expect(screen.getByTestId('select-impact-decision')).toHaveValue('no_action');
  });
});