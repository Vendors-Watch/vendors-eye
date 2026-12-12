// Run after building the public Vendors Eye web artifact:
// node --test scripts/test-public-build.mjs
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { canonicalOrigin, canonicalPathname, publicPages, socialImagePath } from './public-site.mjs';
import { renderDocument } from './public-prerender.mjs';

const web = new URL('../artifacts/vendor-watch/', import.meta.url);
const read = (root, filename) => readFile(new URL(filename, root), 'utf8');
const parse = (html) => new JSDOM(html).window.document;

function englishRoute(pathname) {
  const match = pathname.match(/^\/(fr|es|de)(?=\/|$)/);
  return match ? pathname.slice(match[0].length) || '/' : pathname;
}

function localizedRoute(route, locale) {
  if (locale === 'en') return route;
  return route === '/' ? `/${locale}` : `/${locale}${route}`;
}

function checkMetadata(document, page, pathname) {
  const get = (selector) => {
    const nodes = document.querySelectorAll(selector);
    assert.equal(nodes.length, 1, selector);
    return nodes[0].getAttribute('content') ?? nodes[0].getAttribute('href');
  };
  assert.equal(document.title, page.title);
  assert.equal(get('meta[name="description"]'), page.description);
  assert.equal(get('meta[property="og:title"]'), page.title);
  assert.equal(get('meta[name="twitter:title"]'), page.title);
  assert.equal(get('meta[property="og:description"]'), page.description);
  assert.equal(get('meta[name="twitter:description"]'), page.description);
  assert.equal(get('meta[property="og:site_name"]'), 'Vendors Eye');
  const canonicalUrl = canonicalOrigin + canonicalPathname(pathname);
  assert.equal(get('meta[property="og:url"]'), canonicalUrl);
  assert.equal(get('link[rel="canonical"]'), canonicalUrl);
  assert.equal(get('meta[property="og:image"]'), canonicalOrigin + socialImagePath);
  assert.equal(get('meta[name="twitter:image"]'), canonicalOrigin + socialImagePath);
  for (const locale of ['en', 'fr', 'es', 'de']) {
    const alternatePath = canonicalOrigin + canonicalPathname(localizedRoute(englishRoute(pathname), locale));
    const link = document.querySelector(`link[rel="alternate"][hreflang="${locale}"]`);
    assert.ok(link, `hreflang=${locale}`);
    assert.equal(link.href, alternatePath);
  }
  assert.equal(document.querySelectorAll('link[rel="alternate"][hreflang]').length, 5);
  assert.equal(
    document.querySelector('link[rel="alternate"][hreflang="x-default"]')?.href,
    canonicalOrigin + englishRoute(pathname),
  );
}

for (const [pathname, page] of Object.entries(publicPages)) {
  test(`built ${pathname} contains real public content and unique initial metadata`, async () => {
    const file = pathname === '/' ? 'index.html' : `${pathname.slice(1).replace(/\/$/, '')}/index.html`;
    const document = parse(await read(web, `dist/public/${file}`));
    checkMetadata(document, page, pathname);
    assert.equal(document.querySelector('meta[name="robots"]').content, 'index, follow');
    const locale = pathname.match(/^\/(fr|es|de)(?=\/|$)/)?.[1] ?? 'en';
    assert.equal(document.documentElement.lang, locale);
    const consentLabels = {
      fr: 'Paramètres des cookies',
      es: 'Configuración de cookies',
      de: 'Cookie-Einstellungen',
    };
    const languageLabels = { fr: 'Langue', es: 'Idioma', de: 'Sprache' };
    if (locale !== 'en') {
      assert.ok(document.body.textContent.includes(consentLabels[locale]), `${locale} consent controls`);
      assert.equal(
        document.querySelector('details.public-language-control')?.getAttribute('aria-label'),
        languageLabels[locale],
      );
    }
    assert.equal(document.querySelectorAll('h1').length, 1);
    const minimumContentLength = pathname.endsWith('/contact') ? 300 : 500;
    assert.ok(document.querySelector('main').textContent.length > minimumContentLength);
    const prefix = locale === 'en' ? '' : `/${locale}`;
    for (const route of ['/pricing', '/help', '/privacy', '/terms', '/refunds']) {
      assert.ok(document.querySelector(`a[href="${prefix}${route}"]`), `${prefix}${route}`);
    }
    if (pathname.endsWith('/help')) {
      for (const topic of ['first-setup', 'providers', 'review-changes', 'email', 'slack', 'teammates', 'billing', 'contact']) {
        assert.ok(document.querySelector(`[data-testid="section-help-${topic}"]`), topic);
      }
      assert.ok(document.querySelector('a[href="mailto:contact@vendorseye.com"]'));
    }
    assert.ok(document.querySelector('#root[data-prerendered]'));
    assert.ok(document.querySelector('script[type="module"][src*="/assets/"]'));
    assert.doesNotMatch(document.body.textContent, /Checking your signal room/);
    if (pathname.endsWith('/pricing')) {
      const prices = locale === 'en' ? ['$19', '$199', '$39', '$399'] : ['19 USD', '199 USD', '39 USD', '399 USD'];
      for (const price of prices) assert.ok(document.body.textContent.includes(price), price);
      assert.equal(document.querySelector('[data-testid="button-pricing-pro"]').disabled, true);
      assert.equal(document.querySelector('[data-testid="button-pricing-team"]').disabled, true);
    }
  });
}

test('sitemap is valid XML and includes only canonical indexable routes', async () => {
  const xml = await read(web, 'dist/public/sitemap.xml');
  const document = new JSDOM(xml, { contentType: 'application/xml' }).window.document;
  assert.equal(document.documentElement.namespaceURI, 'http://www.sitemaps.org/schemas/sitemap/0.9');
  assert.deepEqual([...document.querySelectorAll('loc')].map((node) => node.textContent),
    Object.keys(publicPages).map((route) => canonicalOrigin + canonicalPathname(route)));
  assert.doesNotMatch(xml, /vendor-watch-pitch-deck|sign-in|sign-up|invite|admin|\/app/);
  assert.ok((await read(web, 'dist/public/robots.txt')).includes(`Sitemap: ${canonicalOrigin}/sitemap.xml`));
});

test('French, Spanish, and German reviewed catalogs cover every published public page', async () => {
  const locales = ['fr', 'es', 'de'];
  const englishRoutes = Object.keys(publicPages).filter((route) => !/^\/(fr|es|de)(\/|$)/.test(route));
  const reviewRecord = await readFile(new URL('../docs/vendor-watch-locale-review.md', import.meta.url), 'utf8');
  assert.match(reviewRecord, /qualified reviewers have approved the French, Spanish, and German policy translations/);
  for (const locale of locales) {
    const catalog = JSON.parse(await read(web, `src/locales/reviewed/${locale}.json`));
    assert.equal(catalog.locale, locale);
    assert.equal(catalog.status, 'qualified_reviewed');
    assert.equal(catalog.sourceLocale, 'en');
    assert.deepEqual(Object.keys(catalog.metadata).sort(), [...englishRoutes].sort());

    for (const route of englishRoutes) {
      const filename = route === '/' ? 'index.html' : `${route.slice(1)}/index.html`;
      const document = parse(await read(web, `dist/public/${filename}`));
      const root = document.querySelector('#root');
      const walker = document.createTreeWalker(root, 4);
      let node;
      while ((node = walker.nextNode())) {
        const source = node.nodeValue.trim();
        if (source) {
          assert.ok(catalog.text[source]?.trim(), `${locale} text for ${route}: ${source}`);
        }
      }
      root.querySelectorAll('*').forEach((element) => {
        for (const attribute of ['aria-label', 'title', 'placeholder', 'alt']) {
          const source = element.getAttribute(attribute)?.trim();
          if (source) assert.ok(catalog.attributes[source]?.trim(), `${locale} ${attribute} for ${route}: ${source}`);
        }
      });
      assert.ok(catalog.metadata[route].title);
      assert.ok(catalog.metadata[route].description);

      const localizedPath = localizedRoute(route, locale);
      const localizedFilename = `${localizedPath.slice(1)}/index.html`;
      const localizedDocument = parse(await read(web, `dist/public/${localizedFilename}`));
      assert.equal(localizedDocument.documentElement.lang, locale);
      assert.equal(localizedDocument.title, catalog.metadata[route].title);
      assert.notEqual(
        localizedDocument.querySelector('main h1').textContent.trim(),
        document.querySelector('main h1').textContent.trim(),
        `${locale} must not serve English fallback for ${route}`,
      );
    }
  }

  const shell = parse(await read(web, 'dist/public/index.html'));
  const modulePath = shell.querySelector('script[type="module"][src]').getAttribute('src').replace(/^\//, '');
  const productionBundle = await read(web, `dist/public/${modulePath}`);
  assert.doesNotMatch(productionBundle, /Traduction provisoire|Traducción preliminar|Entwurfsübersetzung/);
});

test('public social image is a real 1200 by 630 JPEG', async () => {
  const buffer = await readFile(new URL('dist/public/social-preview.jpg', web));
  assert.deepEqual(buffer.subarray(0, 3), Buffer.from([255, 216, 255]));
  let offset = 2;
  let dimensions;
  while (offset < buffer.length) {
    const marker = buffer[offset + 1];
    const length = buffer.readUInt16BE(offset + 2);
    if (marker === 0xc0 || marker === 0xc2) {
      dimensions = [buffer.readUInt16BE(offset + 7), buffer.readUInt16BE(offset + 5)];
      break;
    }
    offset += 2 + length;
  }
  assert.deepEqual(dimensions, [1200, 630]);
});

test('production routing serves public HTML and keeps authentication/workspace routes on an empty noindex shell', async () => {
  const config = await read(web, '.replit-artifact/artifact.toml');
  assert.ok(config.includes('from = "/"\nto = "/index.html"'));
  for (const pathname of Object.keys(publicPages).filter((route) => route !== '/')) {
    assert.ok(config.includes(`from = "${pathname}"\nto = "${pathname}/index.html"`));
    assert.ok(config.includes(`from = "${pathname}/"\nto = "${pathname}/index.html"`));
  }
  assert.ok(config.includes('from = "/*"\nto = "/app.html"'));
  const shell = parse(await read(web, 'dist/public/app.html'));
  assert.equal(shell.querySelector('#root').children.length, 0);
  assert.equal(shell.querySelector('meta[name="robots"]').content, 'noindex, nofollow');
  assert.equal(shell.querySelector('link[rel="canonical"]'), null);
});

test('document generation fails explicitly if the root marker is removed', () => {
  assert.throws(() => renderDocument('<html><head></head><body></body></html>', publicPages['/'], '/', '<h1>Public</h1>'),
    /root marker is missing/);
});
