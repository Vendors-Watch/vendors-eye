import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const feedbackState = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(),
  lastListParams: undefined as unknown,
  platformFeedback: [
    {
      id: 7,
      workspaceId: 'vendor-watch-default',
      userId: 'user_engineer',
      companyName: 'Pilot Engineering',
      workspaceName: 'Engineering Workspace',
      category: 'data_quality' as const,
      rating: 4,
      message: 'The evidence was useful, but the confidence explanation needs more detail.',
      contextPath: '/app/changes',
      status: 'new' as const,
      internalNote: null,
      statusUpdatedBy: null,
      statusUpdatedAt: null,
      createdAt: '2026-09-03T10:00:00.000Z',
    },
  ],
}));

const analytics = vi.hoisted(() => ({
  trackCampaignEvent: vi.fn(),
}));

vi.mock('@workspace/api-client-react', () => ({
  useCreateFeedback: () => ({
    isPending: false,
    isError: false,
    reset: feedbackState.reset,
    mutate: feedbackState.mutate,
  }),
  useListPlatformFeedback: (params: unknown) => {
    feedbackState.lastListParams = params;
    return {
      data: feedbackState.platformFeedback,
      isLoading: false,
      isError: false,
    };
  },
  useUpdatePlatformFeedback: () => ({
    isPending: false,
    isError: false,
    mutate: feedbackState.mutate,
  }),
  getListPlatformFeedbackQueryKey: vi.fn(),
  getListPlatformAuditQueryKey: vi.fn(),
}));

vi.mock('../src/lib/analytics', () => ({
  trackCampaignEvent: analytics.trackCampaignEvent,
}));

import FeedbackPage from '../src/components/FeedbackPage';
import PlatformFeedbackInbox from '../src/components/platform/PlatformFeedbackInbox';

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
  }),
}));

describe('in-app feedback', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    feedbackState.lastListParams = undefined;
    feedbackState.mutate.mockImplementation((_variables, callbacks) => callbacks?.onSuccess?.());
  });

  it('submits categorized feedback with rating and product area', () => {
    render(<FeedbackPage />);

    fireEvent.change(screen.getByTestId('select-feedback-category'), {
      target: { value: 'feature_request' },
    });
    fireEvent.change(screen.getByTestId('select-feedback-area'), {
      target: { value: '/app/vendors' },
    });
    fireEvent.click(screen.getByTestId('button-feedback-rating-5'));
    fireEvent.change(screen.getByTestId('input-feedback-message'), {
      target: { value: 'Please add a clearer provider coverage breakdown for platform teams.' },
    });
    fireEvent.click(screen.getByTestId('button-submit-feedback'));

    expect(feedbackState.mutate).toHaveBeenCalledWith(
      {
        data: {
          category: 'feature_request',
          rating: 5,
          message: 'Please add a clearer provider coverage breakdown for platform teams.',
          contextPath: '/app/vendors',
        },
      },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
    expect(analytics.trackCampaignEvent).toHaveBeenCalledWith('feedback_submitted', {
      category: 'feature_request',
      has_rating: true,
    });
    expect(screen.getByTestId('status-feedback-success')).toBeInTheDocument();
  });

  it('shows the operator the feedback with workspace and company context', () => {
    render(<PlatformFeedbackInbox />);

    expect(screen.getByTestId('platform-feedback-7')).toHaveTextContent('Pilot Engineering');
    expect(screen.getByTestId('platform-feedback-7')).toHaveTextContent('Engineering Workspace');
    expect(screen.getByTestId('platform-feedback-7')).toHaveTextContent('confidence explanation needs more detail');
    expect(screen.getByLabelText('4 out of 5')).toBeInTheDocument();
    expect(screen.getByTestId('select-platform-feedback-status-7')).toHaveValue('new');
    expect(screen.getByTestId('input-platform-feedback-note-7')).toHaveAttribute('placeholder', expect.stringContaining('next steps'));
  });

  it('filters platform feedback and saves an operator-only review update', () => {
    render(<PlatformFeedbackInbox />);

    fireEvent.change(screen.getByTestId('filter-platform-feedback-status'), { target: { value: 'reviewing' } });
    fireEvent.change(screen.getByTestId('filter-platform-feedback-category'), { target: { value: 'bug' } });
    fireEvent.change(screen.getByTestId('filter-platform-feedback-rating'), { target: { value: '4' } });
    fireEvent.change(screen.getByTestId('filter-platform-feedback-area'), { target: { value: '/app/changes' } });

    expect(feedbackState.lastListParams).toEqual({
      status: 'reviewing',
      category: 'bug',
      rating: '4',
      contextPath: '/app/changes',
    });

    feedbackState.mutate.mockImplementationOnce((_variables, callbacks) => callbacks?.onSuccess?.({
      ...feedbackState.platformFeedback[0],
      status: 'planned',
      internalNote: 'Add this to the next planning cycle.',
      statusUpdatedBy: 'admin_operator',
      statusUpdatedAt: '2026-09-03T11:00:00.000Z',
    }));
    fireEvent.change(screen.getByTestId('select-platform-feedback-status-7'), { target: { value: 'planned' } });
    fireEvent.change(screen.getByTestId('input-platform-feedback-note-7'), { target: { value: 'Add this to the next planning cycle.' } });
    fireEvent.click(screen.getByTestId('button-save-platform-feedback-7'));

    expect(feedbackState.mutate).toHaveBeenLastCalledWith(
      {
        feedbackId: 7,
        data: {
          status: 'planned',
          internalNote: 'Add this to the next planning cycle.',
        },
      },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });
});