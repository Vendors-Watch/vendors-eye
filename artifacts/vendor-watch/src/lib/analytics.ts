type AnalyticsData = Record<string, string | number | boolean>;

type AuthIntent = 'sign_in' | 'sign_up';
type CampaignAttribution = {
  campaign_source: 'producthunt';
  campaign?: string;
};

const authIntentStorageKey = 'vendor_watch_auth_intent';
const campaignAttributionStorageKey = 'vendor_watch_campaign_attribution';

function normalizeProductHuntCampaign(value: string | null): string | undefined {
  if (!value) return undefined;
  const campaign = value.trim().toLowerCase();
  return campaign.length <= 40 && /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(campaign)
    ? campaign
    : undefined;
}

export function getCampaignAttribution(): CampaignAttribution | null {
  if (typeof window === 'undefined') return null;

  try {
    const stored = window.sessionStorage.getItem(campaignAttributionStorageKey);
    if (!stored) return null;
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== 'object' || parsed === null || !('campaign_source' in parsed)) return null;
    const candidate = parsed as { campaign_source?: unknown; campaign?: unknown };
    if (candidate.campaign_source !== 'producthunt') return null;
    const campaign = typeof candidate.campaign === 'string'
      ? normalizeProductHuntCampaign(candidate.campaign)
      : undefined;
    return { campaign_source: 'producthunt', ...(campaign ? { campaign } : {}) };
  } catch {
    return null;
  }
}

declare global {
  interface Window {
    umami?: {
      track(name: string, data?: AnalyticsData): void;
    };
  }
}

export type AnalyticsEvent =
  | 'account_signed_in'
  | 'account_signed_up'
  | 'workspace_created'
  | 'onboarding_completed'
  | 'account_signed_out'
  | 'feedback_submitted'
  | 'slack_connect_started'
  | 'slack_connected'
  | 'slack_channel_selected'
  | 'slack_test_sent'
  | 'slack_notification_sent'
  | 'slack_notification_failed'
  | 'slack_disconnected';

export function trackEvent(name: AnalyticsEvent, data?: AnalyticsData): void {
  if (typeof window === 'undefined') return;

  try {
    window.umami?.track(name, data);
  } catch {
    // Analytics must never break the app.
  }
}

export function captureCampaignAttribution(search?: string): void {
  if (typeof window === 'undefined') return;

  const query = search ?? window.location.search;
  const params = new URLSearchParams(query);
  const source = params.get('utm_source')?.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (source !== 'producthunt') return;

  const campaign = normalizeProductHuntCampaign(params.get('utm_campaign'));
  const attribution: CampaignAttribution = {
    campaign_source: 'producthunt',
    ...(campaign ? { campaign } : {}),
  };
  try {
    window.sessionStorage.setItem(campaignAttributionStorageKey, JSON.stringify(attribution));
  } catch {
    // Private browsing modes may deny session storage.
  }
}

export function trackCampaignEvent(name: AnalyticsEvent, data?: AnalyticsData): void {
  if (typeof window === 'undefined') return;

  captureCampaignAttribution();
  const attribution = getCampaignAttribution();
  trackEvent(name, attribution ? { ...attribution, ...data } : data);
}

export function rememberAuthIntent(intent: AuthIntent): void {
  if (typeof window === 'undefined') return;

  try {
    window.sessionStorage.setItem(authIntentStorageKey, intent);
  } catch {
    // Private browsing modes may deny session storage.
  }
}

export function consumeAuthIntent(): AuthIntent | null {
  if (typeof window === 'undefined') return null;

  try {
    const intent = window.sessionStorage.getItem(authIntentStorageKey);
    window.sessionStorage.removeItem(authIntentStorageKey);
    return intent === 'sign_in' || intent === 'sign_up' ? intent : null;
  } catch {
    return null;
  }
}