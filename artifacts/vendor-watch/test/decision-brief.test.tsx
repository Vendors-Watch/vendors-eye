import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeDetail, ChangeImpact } from '@workspace/api-client-react';
import DecisionEditor from '../src/components/DecisionEditor';
import ChangeDetailBrief, { PriorityAssessment, scoreLabel } from '../src/components/ChangeDetailBrief';
import { buildExcerptComparison, compareWords } from '../src/lib/evidence-diff';

const saveMock = vi.hoisted(() => vi.fn());
vi.mock('@workspace/api-client-react', () => ({
  useSaveChangeImpact: () => ({ isPending: false, mutateAsync: saveMock }),
  getGetChangeImpactQueryKey: (id: number) => ['impact', id],
  getGetChangeImpactHistoryQueryKey: (id: number) => ['history', id],
  getGetChangeQueryKey: (id: number) => ['change', id],
  getGetDashboardQueryKey: () => ['dashboard'],
  getListChangesQueryKey: () => ['changes'],
}));
const initial: ChangeImpact = {
  changeId: 42, version: 0, reviewStatus: 'needs_review', candidateServices: [
    { id: 1, name: 'Support assistant', description: null, vendorIds: [7], createdAt: '', updatedAt: '' },
  ], affectedServiceIds: [], ownerUserId: null, decision: null, mitigation: null, updatedAt: null, updatedBy: null,
};
const members = [{ userId: 'member-1', displayName: 'Morgan', email: null }];
function mount(impact = initial, refetchLatest = vi.fn().mockResolvedValue({ data: impact, isError: false })) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['change', 42], { status: 'needs_review' });
  const ui = (value: ChangeImpact) => <QueryClientProvider client={client}><DecisionEditor impact={value} members={members} refetchLatest={refetchLatest} /></QueryClientProvider>;
  const view = render(ui(impact));
  return { client, rerender: (value: ChangeImpact) => view.rerender(ui(value)) };
}
beforeEach(() => {
  saveMock.mockReset();
  saveMock.mockImplementation(async ({ data }) => ({
    ...initial, ...data, version: data.expectedVersion + 1, ownerUserId: data.ownerUserId ?? 'member-1',
    reviewStatus: data.completeMitigation || ['no_action', 'not_affected'].includes(data.decision) ? 'resolved' : 'needs_review',
    updatedAt: '2026-10-03T10:00:00Z',
  }));
});
afterEach(cleanup);

describe('unified change decision', () => {
  it('starts without a decision or inferred service selection and does not change queue state for drafts', () => {
    const { client } = mount();
    expect(screen.getByTestId('button-save-impact')).toBeDisabled();
    expect(screen.getAllByRole('radio').every(radio => !(radio as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(screen.getByTestId('radio-decision-mitigate'));
    expect(screen.getByTestId('checkbox-impact-service-1')).not.toBeChecked();
    expect(client.getQueryData(['change', 42])).toEqual({ status: 'needs_review' });
    expect(saveMock).not.toHaveBeenCalled();
  });
  it('saves monitoring in one request with the queue baseline and implicit actor owner', async () => {
    const { client } = mount();
    fireEvent.click(screen.getByTestId('radio-decision-monitor'));
    fireEvent.click(screen.getByTestId('button-save-impact'));
    await waitFor(() => expect(screen.getByTestId('status-impact-success')).toBeInTheDocument());
    expect(saveMock).toHaveBeenCalledWith({ changeId: 42, data: {
      decision: 'monitor', ownerUserId: null, mitigation: null, affectedServiceIds: [],
      expectedVersion: 0, expectedReviewStatus: 'needs_review', updateReviewStatus: true, completeMitigation: false,
    } });
    expect(client.getQueryData(['change', 42])).toEqual({ status: 'needs_review' });
  });
  it('requires a dismissal reason, clears services only for not-affected, and updates status only after save', async () => {
    const { client } = mount({ ...initial, affectedServiceIds: [1] });
    fireEvent.click(screen.getByTestId('radio-decision-dismiss'));
    expect(screen.getByTestId('button-save-impact')).toBeDisabled();
    fireEvent.change(screen.getByTestId('select-dismissal-reason'), { target: { value: 'not_affected' } });
    expect(client.getQueryData(['change', 42])).toEqual({ status: 'needs_review' });
    fireEvent.click(screen.getByTestId('button-save-impact'));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock.mock.calls[0][0].data).toMatchObject({ decision: 'not_affected', affectedServiceIds: [] });
    await waitFor(() => expect(client.getQueryData(['change', 42])).toEqual({ status: 'resolved' }));
  });
  it('keeps previously confirmed service links when dismissing with no action needed', async () => {
    mount({ ...initial, affectedServiceIds: [1] });
    fireEvent.click(screen.getByTestId('radio-decision-dismiss'));
    fireEvent.change(screen.getByTestId('select-dismissal-reason'), { target: { value: 'no_action' } });
    fireEvent.click(screen.getByTestId('button-save-impact'));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock.mock.calls[0][0].data).toMatchObject({ decision: 'no_action', affectedServiceIds: [1] });
  });
  it('requires action details and saves action separately from explicit completion', async () => {
    const view = mount();
    fireEvent.click(screen.getByTestId('radio-decision-mitigate'));
    expect(screen.getByTestId('button-save-impact')).toBeDisabled();
    fireEvent.change(screen.getByTestId('select-impact-owner'), { target: { value: 'member-1' } });
    fireEvent.change(screen.getByTestId('input-impact-mitigation'), { target: { value: 'Deploy replacement' } });
    fireEvent.click(screen.getByTestId('button-save-impact'));
    await waitFor(() => expect(screen.getByTestId('status-impact-success')).toBeInTheDocument());
    expect(saveMock.mock.calls[0][0].data).toMatchObject({ decision: 'mitigate', completeMitigation: false });
    view.rerender({ ...initial, version: 1, decision: 'mitigate', ownerUserId: 'member-1', mitigation: 'Deploy replacement' });
    fireEvent.click(screen.getByTestId('button-complete-mitigation'));
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
    expect(saveMock.mock.calls[1][0].data).toMatchObject({ decision: 'mitigate', expectedVersion: 1, completeMitigation: true });
  });
  it('preserves unsaved edits and blocks saving when a polling result changes queue state', () => {
    const view = mount({ ...initial, version: 1, decision: 'monitor' });
    fireEvent.change(screen.getByTestId('input-impact-mitigation'), { target: { value: 'Keep this draft' } });
    view.rerender({ ...initial, version: 1, decision: 'monitor', reviewStatus: 'resolved' });
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('Keep this draft');
    expect(screen.getByTestId('status-impact-conflict')).toBeInTheDocument();
    expect(screen.getByTestId('button-save-impact')).toBeDisabled();
    fireEvent.click(screen.getByTestId('button-discard-impact-edits'));
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('');
    expect(screen.queryByTestId('status-impact-conflict')).not.toBeInTheDocument();
  });
  it('retains drafts after failed saves and recovers a conflict only after loading the latest decision', async () => {
    const latest = { ...initial, version: 1, decision: 'monitor' as const };
    saveMock.mockRejectedValueOnce(new Error('Network')).mockRejectedValueOnce({ status: 409 });
    const refetch = vi.fn().mockResolvedValue({ data: latest, isError: false });
    const view = mount(initial, refetch);
    fireEvent.click(screen.getByTestId('radio-decision-monitor'));
    fireEvent.change(screen.getByTestId('input-impact-mitigation'), { target: { value: 'My draft' } });
    fireEvent.click(screen.getByTestId('button-save-impact'));
    await waitFor(() => expect(screen.getByTestId('status-impact-error')).toBeInTheDocument());
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('My draft');
    fireEvent.click(screen.getByTestId('button-save-impact'));
    await waitFor(() => expect(refetch).toHaveBeenCalled());
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('My draft');
    view.rerender(latest);
    await waitFor(() => expect(screen.getByTestId('button-discard-impact-edits')).toBeEnabled());
    fireEvent.click(screen.getByTestId('button-discard-impact-edits'));
    expect(screen.getByTestId('input-impact-mitigation')).toHaveValue('');
  });
});

describe('priority and real evidence', () => {
  it('uses the approved priority boundaries', () => {
    expect([0, 49, 50, 74, 75, 100].map(scoreLabel)).toEqual(['Lower priority', 'Lower priority', 'Worth a look', 'Worth a look', 'Review soon', 'Review soon']);
  });
  it('explains that a zero score means no impact was confirmed, not that there is no risk or value', () => {
    const change = {
      analysisStatus: 'complete',
      score: 0,
      confidence: 85,
      scoreBreakdown: { availability: 0, cost: 0, leadTime: 0, confidence: 85 },
    } as ChangeDetail;
    render(<PriorityAssessment change={change} />);
    expect(screen.getByText(/A score of 0 means no evidence-backed operational impact was confirmed/)).toBeInTheDocument();
    expect(screen.getByText(/not a guarantee of no risk/)).toBeInTheDocument();
  });
  it('never exposes a stored score or signals while analysis is pending or failed', () => {
    const change = {
      analysisStatus: 'failed',
      analyzedAt: null,
      summary: null,
      score: 88,
      scoreBreakdown: { availability: 90, cost: 24, leadTime: 80, confidence: 91 },
    } as ChangeDetail;
    const view = render(<PriorityAssessment change={change} />);
    expect(screen.getByTestId('text-detail-score')).toHaveTextContent('—');
    expect(screen.queryByRole('meter')).not.toBeInTheDocument();
    view.rerender(<PriorityAssessment change={{ ...change, analysisStatus: 'pending' }} />);
    expect(screen.getByTestId('text-detail-score')).toHaveTextContent('—');
  });
  it('marks a high priority with three zero impact signals as unsupported and shows its rationale cautiously', () => {
    const change = {
      analysisStatus: 'complete',
      score: 60,
      confidence: 82,
      scoreBreakdown: { availability: 0, cost: 0, leadTime: 0, confidence: 82 },
      whyItMatters: 'The captured notice says the feature will be removed next month.',
    } as ChangeDetail;
    render(<PriorityAssessment change={change} />);
    expect(screen.getByTestId('status-score-breakdown-unavailable')).toHaveTextContent('Supporting breakdown unavailable');
    expect(screen.getByTestId('status-score-breakdown-unavailable')).toHaveTextContent('This assessment is 60/100');
    expect(screen.getByTestId('status-score-breakdown-unavailable')).toHaveTextContent('not independently verified');
    expect(screen.getByTestId('status-score-breakdown-unavailable')).toHaveTextContent(change.whyItMatters);
    expect(screen.queryByText('Availability')).not.toBeInTheDocument();
    expect(screen.queryByText('Cost pressure')).not.toBeInTheDocument();
    expect(screen.queryByText('Lead time')).not.toBeInTheDocument();
    expect(screen.getByText('Analysis confidence')).toBeInTheDocument();
    expect(screen.getByTestId('panel-score-breakdown')).toHaveTextContent(
      'Analysis confidence describes how strongly the captured evidence supports the assessment; it is not the likelihood that your services are affected.',
    );
  });
  it('continues to show zero impact signals when the score is below the elevated-priority threshold', () => {
    const change = {
      analysisStatus: 'complete',
      score: 20,
      confidence: 40,
      scoreBreakdown: { availability: 0, cost: 0, leadTime: 0, confidence: 40 },
    } as ChangeDetail;
    render(<PriorityAssessment change={change} />);
    expect(screen.queryByTestId('status-score-breakdown-unavailable')).not.toBeInTheDocument();
    expect(screen.getByText('Availability')).toBeInTheDocument();
    expect(screen.getByText('Cost pressure')).toBeInTheDocument();
    expect(screen.getByText('Lead time')).toBeInTheDocument();
  });
  it('shows source links per advisory revision and keeps older revisions without links readable', () => {
    const change = {
      id: 123,
      sourceType: 'security_advisory',
      evidenceUrl: 'https://provider.example/current',
      securityAdvisory: {
        identity: 'GCP-2026-012',
        publisher: 'Google Cloud',
        publishedAt: null,
        updatedAt: null,
        severity: null,
        cves: [],
        products: [],
        applicability: 'unknown',
        applicabilityEvidence: null,
        description: 'Current bulletin.',
        revisions: [
          {
            fingerprint: 'old',
            observedAt: '2026-02-20T00:00:00Z',
            title: 'Older bulletin wording',
            description: 'Saved before revision URLs were recorded.',
            publishedAt: null,
            updatedAt: null,
            severity: null,
            cves: [],
            products: [],
          },
          {
            fingerprint: 'new',
            observedAt: '2026-02-21T00:00:00Z',
            sourceUrl: 'https://provider.example/revision',
            title: 'Updated bulletin wording',
            description: 'The latest captured wording.',
            publishedAt: null,
            updatedAt: null,
            severity: null,
            cves: [],
            products: [],
          },
        ],
      },
    } as ChangeDetail;
    render(<ChangeDetailBrief change={change} badges={null} analysisPanel={null}>{null}</ChangeDetailBrief>);

    fireEvent.click(screen.getByTestId('button-show-advisory-revisions'));
    expect(screen.getByText('Older bulletin wording')).toBeInTheDocument();
    expect(screen.getByText('Saved before revision URLs were recorded.')).toBeInTheDocument();
    expect(screen.getAllByTestId('link-advisory-revision-source')).toHaveLength(1);
    expect(screen.getByTestId('link-advisory-revision-source')).toHaveAttribute(
      'href',
      'https://provider.example/revision',
    );
    expect(screen.getByTestId('link-download-advisory-revisions')).toHaveAttribute(
      'href',
      '/api/changes/123/advisory/revisions.csv',
    );
  });
  it('highlights actual replaced wording without changing either source', () => {
    const before = 'Retires on 31 December 2026.';
    const after = 'Retires on 30 November 2026.';
    const diff = compareWords(before, after);
    expect(diff.old.map(part => part.text).join('')).toBe(before);
    expect(diff.fresh.map(part => part.text).join('')).toBe(after);
    expect(diff.old.filter(part => part.changed).map(part => part.text).join('')).toContain('December');
    expect(diff.fresh.filter(part => part.changed).map(part => part.text).join('')).toContain('November');
    const excerpt = buildExcerptComparison(`Context\n\n${before}\n\nFooter`, `Context\n\n${after}\n\nFooter`);
    expect(excerpt.shared).toEqual(['Context', 'Footer']);
    expect(excerpt.rows).toHaveLength(1);
    expect(buildExcerptComparison('', after).rows[0].fresh.every(part => part.changed)).toBe(true);
    expect(buildExcerptComparison(before, before).rows).toHaveLength(0);
  });
  it('hides unchanged passages between separate edits and aligns inserted paragraphs', () => {
    const diff = buildExcerptComparison('Old date\n\nUnchanged middle\n\nOld model', 'New date\n\nUnchanged middle\n\nNew model');
    expect(diff.shared).toEqual(['Unchanged middle']);
    expect(diff.rows).toHaveLength(2);
    const inserted = buildExcerptComparison('First\n\nLast', 'First\n\nInserted\n\nLast');
    expect(inserted.shared).toEqual(['First', 'Last']);
    expect(inserted.rows).toHaveLength(1);
    expect(inserted.rows[0].old).toEqual([]);
    expect(inserted.rows[0].fresh).toEqual([{ text: 'Inserted', changed: true }]);
  });
});