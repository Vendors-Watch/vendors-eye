import { useEffect, useState } from 'react';
import {
  clearGoogleAnalyticsCookies,
  getAnalyticsConsent,
  getOpenAnalyticsPreferencesEventName,
  loadGoogleTagManager,
  saveAnalyticsConsent,
  type AnalyticsConsent,
} from '@/lib/google-tag-manager';
import { localizedPublicPath } from '@/lib/public-locale';
import { usePublicLocale } from '@/lib/public-locale-context';

export function AnalyticsConsentManager() {
  const locale = usePublicLocale();
  const [consent, setConsent] = useState<AnalyticsConsent | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    const savedConsent = getAnalyticsConsent();
    setConsent(savedConsent);
    setIsOpen(savedConsent === null);
    setIsReady(true);

    if (savedConsent === 'accepted') loadGoogleTagManager();

    const eventName = getOpenAnalyticsPreferencesEventName();
    const openPreferences = () => setIsOpen(true);
    window.addEventListener(eventName, openPreferences);
    return () => window.removeEventListener(eventName, openPreferences);
  }, []);

  const choose = (nextConsent: AnalyticsConsent) => {
    const wasAccepted = consent === 'accepted';
    saveAnalyticsConsent(nextConsent);
    setConsent(nextConsent);
    setIsOpen(false);

    if (nextConsent === 'accepted') {
      loadGoogleTagManager(true);
    } else if (wasAccepted) {
      clearGoogleAnalyticsCookies();
      window.location.reload();
    }
  };
  const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
  const privacyHref = `${basePath}${localizedPublicPath('/privacy', locale)}`;

  if (!isReady || !isOpen) return null;

  return (
    <aside className="analytics-consent" aria-label="Cookie and tracking preferences" aria-live="polite">
      <div className="analytics-consent-copy">
        <strong>Cookies and similar technologies</strong>
        <p>
          We use essential cookies to keep the site secure and working. With your permission, Vendors Eye
          and its service providers may use optional cookies and similar technologies for analytics and
          other purposes described in our Privacy policy. You can reject optional technologies or change
          your choice later in Cookie settings.
          Read our <a href={privacyHref}>Privacy policy</a>.
        </p>
      </div>
      <div className="analytics-consent-actions">
        <button type="button" className="analytics-consent-secondary" onClick={() => choose('rejected')}>
          Reject optional
        </button>
        <button type="button" className="analytics-consent-primary" onClick={() => choose('accepted')}>
          Allow optional
        </button>
        {consent && (
          <button type="button" className="analytics-consent-close" onClick={() => setIsOpen(false)}>
            Close
          </button>
        )}
      </div>
    </aside>
  );
}
