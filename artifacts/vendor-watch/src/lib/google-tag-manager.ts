export type AnalyticsConsent = 'accepted' | 'rejected';

const consentStorageKey = 'vendorseye.analytics-consent.v1';
const openPreferencesEvent = 'vendorseye:open-analytics-preferences';
const googleTagManagerId = 'GTM-NJ3FNW2R';
const googleTagManagerScriptId = 'vendorseye-google-tag-manager';

declare global {
  interface Window {
    dataLayer?: Array<Record<string, unknown>>;
  }
}

export function getAnalyticsConsent(): AnalyticsConsent | null {
  if (typeof window === 'undefined') return null;

  try {
    const value = window.localStorage.getItem(consentStorageKey);
    return value === 'accepted' || value === 'rejected' ? value : null;
  } catch {
    return null;
  }
}

export function saveAnalyticsConsent(consent: AnalyticsConsent): void {
  if (typeof window === 'undefined') return;

  try {
    window.localStorage.setItem(consentStorageKey, consent);
  } catch {
    // Consent still applies for this page view when browser storage is unavailable.
  }
}

export function loadGoogleTagManager(consentedForCurrentPage = false): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (!consentedForCurrentPage && getAnalyticsConsent() !== 'accepted') return;
  if (document.getElementById(googleTagManagerScriptId)) return;

  window.dataLayer = window.dataLayer ?? [];
  window.dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' });

  const script = document.createElement('script');
  script.id = googleTagManagerScriptId;
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtm.js?id=${googleTagManagerId}`;
  document.head.appendChild(script);
}

export function openAnalyticsPreferences(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(openPreferencesEvent));
}

export function getOpenAnalyticsPreferencesEventName(): string {
  return openPreferencesEvent;
}

export function clearGoogleAnalyticsCookies(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const cookieNames = document.cookie
    .split(';')
    .map((cookie) => cookie.trim().split('=')[0])
    .filter((name) => name === '_ga' || name === '_gid' || name.startsWith('_ga_') || name.startsWith('_gat'));
  const domains = new Set(['', window.location.hostname]);

  if (window.location.hostname === 'vendorseye.com' || window.location.hostname.endsWith('.vendorseye.com')) {
    domains.add('.vendorseye.com');
  }

  for (const name of cookieNames) {
    for (const domain of domains) {
      const domainAttribute = domain ? `; domain=${domain}` : '';
      document.cookie = `${name}=; Max-Age=0; path=/${domainAttribute}; SameSite=Lax`;
    }
  }
}
