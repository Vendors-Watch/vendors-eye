import { Link } from 'wouter';
import { BrandMark } from '@/components/BrandMark';
import { openAnalyticsPreferences } from '@/lib/google-tag-manager';
import { isPublicPricingEnabled } from '../../../../scripts/public-site.mjs';

const footerGroups = [
  {
    label: 'Product',
    links: [
      ...(isPublicPricingEnabled ? [{ label: 'Pricing', href: '/pricing', testId: 'link-footer-pricing' }] : []),
      { label: 'Help center', href: '/help', testId: 'link-footer-help' },
      { label: 'Contact', href: '/contact', testId: 'link-footer-contact' },
    ],
  },
  {
    label: 'Account',
    links: [
      { label: 'Sign in', href: '/sign-in', testId: 'link-footer-sign-in' },
      { label: 'Create account', href: '/sign-up', testId: 'link-footer-sign-up' },
    ],
  },
  {
    label: 'Legal',
    links: [
      { label: 'Privacy policy', href: '/privacy', testId: 'link-footer-privacy' },
      { label: 'Terms of service', href: '/terms', testId: 'link-footer-terms' },
      { label: 'Refund policy', href: '/refunds', testId: 'link-footer-refunds' },
    ],
  },
];

export function PublicSiteFooter() {
  return (
    <footer className="public-footer">
      <div className="public-footer-inner">
        <div className="public-footer-main">
          <div className="public-footer-about">
            <Link href="/" className="public-footer-brand" data-testid="link-footer-brand">
              <BrandMark />
              <span>Vendors Eye</span>
            </Link>
            <p>Provider change intelligence for teams that depend on AI.</p>
          </div>

          <nav className="public-footer-nav" aria-label="Footer">
            {footerGroups.map((group) => (
              <div className="public-footer-group" key={group.label}>
                <h2>{group.label}</h2>
                <ul>
                  {group.links.map((link) => (
                    <li key={link.href}>
                      <Link
                        href={link.href}
                        className={group.label === 'Account' ? 'public-footer-account-link' : undefined}
                        data-testid={link.testId}
                      >
                        {link.label}
                      </Link>
                    </li>
                  ))}
                  {group.label === 'Legal' && (
                    <li>
                      <button type="button" onClick={openAnalyticsPreferences} data-testid="button-footer-cookie-settings">
                        Cookie settings
                      </button>
                    </li>
                  )}
                </ul>
              </div>
            ))}
          </nav>
        </div>

        <div className="public-footer-bottom">
          <span className="public-footer-note">© {new Date().getFullYear()} Vendors Eye</span>
          <span>Clearer decisions when AI providers change.</span>
        </div>
      </div>
    </footer>
  );
}
