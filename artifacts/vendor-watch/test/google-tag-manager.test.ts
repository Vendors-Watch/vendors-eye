import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getAnalyticsConsent,
  getOpenAnalyticsPreferencesEventName,
  loadGoogleTagManager,
  openAnalyticsPreferences,
  saveAnalyticsConsent,
} from '../src/lib/google-tag-manager';

const scriptId = 'vendorseye-google-tag-manager';

beforeEach(() => {
  window.localStorage.clear();
  document.getElementById(scriptId)?.remove();
  delete window.dataLayer;
});

afterEach(() => {
  document.getElementById(scriptId)?.remove();
  delete window.dataLayer;
});

describe('Google Tag Manager consent', () => {
  it('does not assume consent and stores the visitor choice', () => {
    expect(getAnalyticsConsent()).toBeNull();

    saveAnalyticsConsent('rejected');
    expect(getAnalyticsConsent()).toBe('rejected');

    saveAnalyticsConsent('accepted');
    expect(getAnalyticsConsent()).toBe('accepted');
  });

  it('loads the supplied GTM container once when consent is granted', () => {
    loadGoogleTagManager();
    expect(document.getElementById(scriptId)).toBeNull();

    saveAnalyticsConsent('accepted');
    loadGoogleTagManager();
    loadGoogleTagManager();

    const script = document.getElementById(scriptId) as HTMLScriptElement;
    expect(script.async).toBe(true);
    expect(script.src).toBe('https://www.googletagmanager.com/gtm.js?id=GTM-NJ3FNW2R');
    expect(window.dataLayer).toHaveLength(1);
    expect(window.dataLayer?.[0]).toMatchObject({ event: 'gtm.js' });
  });

  it('announces when the visitor opens cookie preferences', () => {
    const eventName = getOpenAnalyticsPreferencesEventName();
    let received = false;
    window.addEventListener(eventName, () => { received = true; }, { once: true });

    openAnalyticsPreferences();

    expect(received).toBe(true);
  });
});
