import frCatalog from '../artifacts/vendor-watch/src/locales/reviewed/fr.json' with { type: 'json' };
import esCatalog from '../artifacts/vendor-watch/src/locales/reviewed/es.json' with { type: 'json' };
import deCatalog from '../artifacts/vendor-watch/src/locales/reviewed/de.json' with { type: 'json' };

// Canonical origin verified against the project's configured production domain.
// Do not derive this from the development preview host.
export const canonicalOrigin = 'https://vendorseye.com';
export const isPublicPricingEnabled = true;
const englishPublicPages = {
  '/': {
    title: 'Vendors Eye — AI Provider Change Intelligence',
    description: 'Monitor AI provider changes, understand operational risk, and act before pricing, rate-limit, deprecation, or policy changes reach production.',
  },
  ...(isPublicPricingEnabled ? {
    '/pricing': {
      title: 'Pricing | Vendors Eye',
      description: 'Compare Vendors Eye plans for engineering and risk teams, including monitored providers, workspace capacity, alerts, and history.',
    },
  } : {}),
  '/help': {
    title: 'Help Center | Vendors Eye',
    description: 'Step-by-step help for setting up a Vendors Eye workspace, monitoring providers, reviewing changes, configuring alerts, and managing billing.',
  },
  '/contact': {
    title: 'Contact | Vendors Eye',
    description: 'Contact the Vendors Eye team about the product, support, partnerships, or your account.',
  },
  '/privacy': {
    title: 'Privacy policy | Vendors Eye',
    description: 'How Vendors Eye handles account and workspace information, monitoring data, notifications, service providers, and privacy requests.',
  },
  '/terms': {
    title: 'Terms and conditions | Vendors Eye',
    description: 'Read the terms for using Vendors Eye, including accounts, subscriptions, service availability, responsibilities, and customer rights.',
  },
  '/refunds': {
    title: 'Refund policy | Vendors Eye',
    description: 'Understand Vendors Eye subscription cancellation, payment availability, refund terms, and how to request billing support.',
  },
};
export const publicLocaleCatalogs = { fr: frCatalog, es: esCatalog, de: deCatalog };

function routeKey(locale, route) {
  if (locale === 'en') return route;
  return route === '/' ? `/${locale}` : `/${locale}${route}`;
}

function splitLocalePath(pathname) {
  const match = pathname.match(/^\/(fr|es|de)(?=\/|$)/);
  if (!match) return { locale: 'en', route: pathname || '/' };
  return { locale: match[1], route: pathname.slice(match[0].length) || '/' };
}

export function canonicalPathname(pathname) {
  const { locale, route } = splitLocalePath(pathname);
  if (locale === 'en') return route;
  return route === '/' ? `/${locale}/` : `/${locale}${route}`;
}

export const publicPages = {
  ...englishPublicPages,
  ...Object.fromEntries(
    Object.entries(publicLocaleCatalogs).flatMap(([locale, catalog]) =>
      Object.keys(englishPublicPages).map((route) => {
        const localized = catalog.metadata[route];
        return [routeKey(locale, route), {
          title: localized.title,
          description: localized.description,
          ogImageAlt: localized.ogImageAlt,
        }];
      }),
    ),
  ),
};

export const deckPage = {
  title: 'Vendors Eye Pitch Deck',
  description: 'Explore the Vendors Eye pitch deck: AI-provider change intelligence that helps engineering teams assess pricing, limits, deprecations, and operational risk.',
};
export const socialImagePath = '/social-preview.jpg';

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

export function metadataHtml(page, pathname) {
  const canonicalPath = canonicalPathname(pathname);
  const url = canonicalOrigin + canonicalPath;
  const image = canonicalOrigin + socialImagePath;
  const { route } = splitLocalePath(pathname);
  const alternateLanguages = [
    ['en', routeKey('en', route)],
    ...Object.keys(publicLocaleCatalogs).map((locale) => [locale, routeKey(locale, route)]),
  ].filter(([language, alternatePath]) => publicPages[alternatePath]);
  const alternateTags = [
    ...alternateLanguages.map(([language, alternatePath]) =>
      `<link rel="alternate" hreflang="${language}" href="${escapeHtml(canonicalOrigin + canonicalPathname(alternatePath))}" />`),
    `<link rel="alternate" hreflang="x-default" href="${escapeHtml(canonicalOrigin + route)}" />`,
  ];
  const imageAlt = page.ogImageAlt ?? 'Vendors Eye — AI provider change intelligence for engineering teams.';
  const meta = (name, content, property = false) =>
    `<meta ${property ? 'property' : 'name'}="${name}" content="${escapeHtml(content)}" />`;
  return [
    `<title>${escapeHtml(page.title)}</title>`,
    meta('description', page.description),
    meta('robots', 'index, follow'),
    `<link rel="canonical" href="${escapeHtml(url)}" />`,
    ...alternateTags,
    meta('og:title', page.title, true),
    meta('og:description', page.description, true),
    meta('og:type', 'website', true),
    meta('og:site_name', 'Vendors Eye', true),
    meta('og:url', url, true),
    meta('og:image', image, true),
    meta('og:image:type', 'image/jpeg', true),
    meta('og:image:width', '1200', true),
    meta('og:image:height', '630', true),
    meta('og:image:alt', imageAlt, true),
    meta('twitter:card', 'summary_large_image'),
    meta('twitter:title', page.title),
    meta('twitter:description', page.description),
    meta('twitter:image', image),
    meta('twitter:image:alt', imageAlt),
  ].join('\n');
}

export function sitemapXml() {
  const paths = Object.keys(publicPages);
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + paths.map((pathname) => `  <url><loc>${escapeHtml(canonicalOrigin + canonicalPathname(pathname))}</loc></url>`).join('\n')
    + '\n</urlset>\n';
}
