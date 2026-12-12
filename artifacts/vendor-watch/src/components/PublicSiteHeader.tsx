import { useId, useState } from 'react';
import { ArrowRight, Menu, X } from 'lucide-react';
import { Link } from 'wouter';
import { BrandMark } from '@/components/BrandMark';
import { PublicLanguageSelector } from '@/components/PublicLanguageSelector';
import { localizedPublicPath } from '@/lib/public-locale';
import { usePublicLocale } from '@/lib/public-locale-context';

interface PublicSiteHeaderProps {
  active?: string;
  isLandingPage: boolean;
  showPricing: boolean;
}

export function PublicSiteHeader({ active, isLandingPage, showPricing }: PublicSiteHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const navigationId = useId();
  const locale = usePublicLocale();
  const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
  const publicHref = (path: string) => `${basePath}${localizedPublicPath(path, locale)}`;
  const sectionHref = (section: string) => isLandingPage
    ? `#${section}`
    : `${basePath}${localizedPublicPath('/', locale)}#${section}`;

  return (
    <header className="landing-nav">
      <div className="landing-nav-inner">
        <Link href="/" className="landing-brand" data-testid={isLandingPage ? 'link-landing-brand' : 'link-public-brand'} onClick={() => setMenuOpen(false)}>
          <BrandMark />
          <span>Vendors Eye</span>
        </Link>
        <nav id={navigationId} className={`landing-nav-links ${menuOpen ? 'is-open' : ''}`} aria-label="Main navigation">
          <a href={sectionHref('how-it-works')} data-testid="link-landing-how-it-works" onClick={() => setMenuOpen(false)}>How it works</a>
          <a href={sectionHref('coverage')} data-testid="link-landing-coverage" onClick={() => setMenuOpen(false)}>Coverage</a>
          <a href={sectionHref('operational-signal')} data-testid="link-landing-signal" onClick={() => setMenuOpen(false)}>The signal</a>
          {showPricing && (
            <a
              href={publicHref('/pricing')}
              className={active === 'pricing' ? 'is-active' : ''}
              data-testid={isLandingPage ? 'link-landing-pricing' : 'link-public-pricing'}
              onClick={() => setMenuOpen(false)}
            >
              Pricing
            </a>
          )}
          <a
            href={publicHref('/contact')}
            className={active === 'contact' ? 'is-active' : ''}
            data-testid={isLandingPage ? 'link-landing-contact' : 'link-public-contact'}
            onClick={() => setMenuOpen(false)}
          >
            Contact
          </a>
        </nav>
        <div className="landing-nav-actions">
          <PublicLanguageSelector />
          <Link href="/sign-in" data-testid="link-sign-in" className="landing-sign-in">Sign in</Link>
          <Link href="/sign-up" data-testid={isLandingPage ? 'link-sign-up' : 'link-public-start'} className="landing-nav-cta">Create a free workspace <ArrowRight size={14} /></Link>
          <button type="button" aria-label={menuOpen ? 'Close menu' : 'Open menu'} aria-expanded={menuOpen} aria-controls={navigationId} data-testid="button-landing-menu" className="landing-menu-button" onClick={() => setMenuOpen((open) => !open)}>
            {menuOpen ? <X size={19} /> : <Menu size={19} />}
          </button>
        </div>
      </div>
    </header>
  );
}
