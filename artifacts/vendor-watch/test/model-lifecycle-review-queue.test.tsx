import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelLifecycleReview } from '@workspace/api-client-react';
import ModelLifecycleReviewQueue from '../src/components/ModelLifecycleReviewQueue';

const mock = vi.hoisted(() => ({
  reviews: [] as ModelLifecycleReview[],
  save: vi.fn(),
}));

vi.mock('@workspace/api-client-react', () => ({
  getGetDashboardQueryKey: () => ['dashboard'],
  getListModelLifecycleReviewsQueryKey: () => ['model-lifecycle-reviews'],
  useListAssignableMembers: () => ({
    data: [
      { userId: 'member-1', displayName: 'Morgan Lee', email: null },
      { userId: 'member-email-only', displayName: null, email: 'sam@example.com' },
      { userId: 'user_internal-secret', displayName: null, email: null },
    ],
    isLoading: false,
    isError: false,
  }),
  useListModelLifecycleReviews: () => ({
    data: mock.reviews,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useSaveModelLifecycleReview: () => ({
    isPending: false,
    mutateAsync: mock.save,
  }),
}));

const initialReview: ModelLifecycleReview = {
  serviceId: 12,
  serviceName: 'Customer support assistant',
  serviceDescription: 'Production-facing support workflow',
  vendorId: 7,
  vendorName: 'Anthropic',
  vendorSlug: 'anthropic',
  modelId: 'claude-sonnet-4-5-20250929',
  effectiveDate: '2026-11-30',
  dateQualifier: 'Tentative retirement',
  evidenceUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
  suggestedNextStep: 'Test a supported replacement before the date.',
  ownerUserId: null,
  nextStep: null,
  status: 'needs_review',
  version: 0,
  updatedAt: null,
};

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><ModelLifecycleReviewQueue /></QueryClientProvider>);
  return { ...view, client };
}

beforeEach(() => {
  mock.reviews = [];
  mock.save.mockReset();
  mock.save.mockResolvedValue({});
});

afterEach(cleanup);

describe('model lifecycle review queue', () => {
  it('does not show provider-wide lifecycle items without an exact mapped service', () => {
    mount();
    expect(screen.queryByTestId('panel-model-lifecycle-reviews')).not.toBeInTheDocument();
  });

  it('shows the deadline against the exact service and requires an owner before saving', async () => {
    mock.reviews = [initialReview];
    mount();

    expect(screen.getByText('Customer support assistant')).toBeInTheDocument();
    expect(screen.getByText('claude-sonnet-4-5-20250929')).toBeInTheDocument();
    expect(screen.getByText(/Tentative retirement: November 30, 2026/)).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Morgan Lee' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'sam@example.com' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Workspace member' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'user_internal-secret' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /official lifecycle source/i }))
      .toHaveAttribute('href', initialReview.evidenceUrl);

    fireEvent.click(screen.getByTestId('button-save-lifecycle-review-12'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose an active workspace member');
    expect(mock.save).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('select-lifecycle-owner-12'), { target: { value: 'member-1' } });
    fireEvent.click(screen.getByTestId('button-save-lifecycle-review-12'));
    await waitFor(() => expect(mock.save).toHaveBeenCalledWith({
      data: {
        serviceId: 12,
        vendorId: 7,
        modelId: 'claude-sonnet-4-5-20250929',
        ownerUserId: 'member-1',
        nextStep: 'Test a supported replacement before the date.',
        status: 'planned',
        expectedVersion: 0,
      },
    }));
  });

  it('lets the assigned owner mark a saved migration action complete', async () => {
    mock.reviews = [{
      ...initialReview,
      ownerUserId: 'member-1',
      nextStep: 'Test and deploy Claude Sonnet 4.6.',
      status: 'planned',
      version: 1,
    }];
    mount();

    fireEvent.click(screen.getByTestId('button-complete-lifecycle-review-12'));
    await waitFor(() => expect(mock.save).toHaveBeenCalledWith({
      data: {
        serviceId: 12,
        vendorId: 7,
        modelId: 'claude-sonnet-4-5-20250929',
        ownerUserId: 'member-1',
        nextStep: 'Test and deploy Claude Sonnet 4.6.',
        status: 'completed',
        expectedVersion: 1,
      },
    }));
  });
});
