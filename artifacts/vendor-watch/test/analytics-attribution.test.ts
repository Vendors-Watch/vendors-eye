import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureCampaignAttribution,
  consumeAuthIntent,
  getCampaignAttribution,
  rememberAuthIntent,
  trackCampaignEvent,
} from '../src/lib/analytics';

const tracker = vi.fn();

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  window.umami = { track: tracker };
  tracker.mockReset();
});

afterEach(() => {
  delete window.umami;
});

describe('Product Hunt campaign attribution', () => {
  it('keeps attribution through the signup auth return without sending user-entered data', () => {
    window.history.replaceState(
      {},
      '',
      '/?utm_source=Product%20Hunt&utm_campaign=november-launch',
    );
    captureCampaignAttribution();
    rememberAuthIntent('sign_up');

    // OAuth returns to the app without the original landing-page query string.
    window.history.replaceState({}, '', '/app');

    expect(consumeAuthIntent()).toBe('sign_up');
    trackCampaignEvent('account_signed_up');
    trackCampaignEvent('workspace_created');
    trackCampaignEvent('onboarding_completed');
    trackCampaignEvent('feedback_submitted', {
      category: 'feature_request',
      has_rating: true,
    });

    expect(tracker.mock.calls).toEqual([
      ['account_signed_up', { campaign_source: 'producthunt', campaign: 'november-launch' }],
      ['workspace_created', { campaign_source: 'producthunt', campaign: 'november-launch' }],
      ['onboarding_completed', { campaign_source: 'producthunt', campaign: 'november-launch' }],
      ['feedback_submitted', {
        campaign_source: 'producthunt',
        campaign: 'november-launch',
        category: 'feature_request',
        has_rating: true,
      }],
    ]);
    const serializedEvents = JSON.stringify(tracker.mock.calls);
    expect(serializedEvents).not.toContain('browser@example.com');
    expect(serializedEvents).not.toContain('Browser Supply Co');
    expect(serializedEvents).not.toContain('Please add a clearer provider coverage breakdown');
  });

  it('restores safe campaign attribution when verification opens in another tab', () => {
    // The verification tab has its own empty session storage.
    window.sessionStorage.clear();
    window.history.replaceState(
      {},
      '',
      '/verify-email?utm_source=producthunt&utm_campaign=november-launch#token=one-time-token',
    );
    captureCampaignAttribution();
    rememberAuthIntent('sign_up');

    expect(getCampaignAttribution()).toEqual({
      campaign_source: 'producthunt',
      campaign: 'november-launch',
    });

    window.history.replaceState({}, '', '/app');
    expect(consumeAuthIntent()).toBe('sign_up');
    trackCampaignEvent('account_signed_up');

    expect(tracker.mock.calls).toEqual([
      ['account_signed_up', { campaign_source: 'producthunt', campaign: 'november-launch' }],
    ]);
    expect(JSON.stringify(tracker.mock.calls)).not.toContain('one-time-token');
  });

  it('ignores other sources and rejects free-form campaign values', () => {
    window.history.replaceState({}, '', '/?utm_source=example&utm_campaign=launch');
    captureCampaignAttribution();
    trackCampaignEvent('account_signed_up');

    window.history.replaceState(
      {},
      '',
      '/?utm_source=producthunt&utm_campaign=team%40example.com',
    );
    captureCampaignAttribution();
    trackCampaignEvent('feedback_submitted', { category: 'general', has_rating: false });

    expect(tracker.mock.calls).toEqual([
      ['account_signed_up', undefined],
      ['feedback_submitted', {
        campaign_source: 'producthunt',
        category: 'general',
        has_rating: false,
      }],
    ]);
  });
});
