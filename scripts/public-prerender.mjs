import fs from 'node:fs/promises';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { canonicalOrigin, metadataHtml, publicLocaleCatalogs, sitemapXml } from './public-site.mjs';
import { translatePublicDom } from './public-translations.mjs';

const rootMarker = '<div id="root"></div>';

export function renderDocument(template, page, pathname, body) {
  const locale = pathname?.match(/^\/(fr|es|de)(?=\/|$)/)?.[1] ?? 'en';
  // Remove shell metadata rather than emitting duplicate properties.
  const clean = template
    .replace(/<title>[\s\S]*?<\/title>/gi, '')
    .replace(/<meta\b[^>]*(?:name|property)=["'](?:description|robots|og:[^"']+|twitter:[^"']+)["'][^>]*>/gi, '')
    .replace(/<link\b[^>]*rel=["']canonical["'][^>]*>/gi, '');
  if (!page) {
    return clean.replace('</head>', '<title>Vendors Eye</title><meta name="robots" content="noindex, nofollow" /></head>');
  }
  if (!clean.includes(rootMarker)) throw new Error('Public prerender root marker is missing');
  const translatedBody = locale === 'en' ? body : (() => {
    const dom = new JSDOM(`<div id="root">${body}</div>`);
    const root = dom.window.document.getElementById('root');
    translatePublicDom(root, publicLocaleCatalogs[locale], locale);
    const translated = root.innerHTML;
    dom.window.close();
    return translated;
  })();
  const withLanguage = clean.replace(/<html\b([^>]*)>/i, (_tag, attributes) => {
    const withoutLanguage = attributes.replace(/\s+lang=(["']).*?\1/i, '');
    return `<html${withoutLanguage} lang="${locale}">`;
  });
  return withLanguage
    .replace('</head>', `${metadataHtml(page, pathname)}\n</head>`)
    .replace(rootMarker, `<div id="root" data-prerendered="true">${translatedBody}</div>`);
}

// Render real React source using Vite's SSR loader. No browser, authentication,
// API requests, or separate copy of the commercial/legal content is needed.
export function publicPrerender({ createServer, entry, discovery = false }) {
  let config;
  let devServer;
  const load = async (server) => {
    return server.ssrLoadModule(entry);
  };
  const pathnameFor = (url) => {
    const pathname = new URL(url, 'http://prerender.local').pathname;
    const base = config.base.replace(/\/$/, '');
    return (base && pathname.startsWith(base + '/') ? pathname.slice(base.length) : pathname).replace(/\/$/, '') || '/';
  };
  return {
    name: 'public-content-prerender',
    configResolved(resolved) { config = resolved; },
    configureServer(server) {
      devServer = server;
      if (discovery) server.middlewares.use((req, res, next) => {
        const pathname = pathnameFor(req.url || '/');
        if (pathname !== '/sitemap.xml' && pathname !== '/robots.txt') return next();
        res.setHeader('Content-Type', pathname === '/sitemap.xml' ? 'application/xml; charset=utf-8' : 'text/plain; charset=utf-8');
        res.end(pathname === '/sitemap.xml' ? sitemapXml() : `User-agent: *\nAllow: /\nSitemap: ${canonicalOrigin}/sitemap.xml\n`);
      });
    },
    transformIndexHtml: {
      order: 'pre',
      async handler(html, context) {
        if (config.command !== 'serve') return html;
        const module = await load(devServer);
        const pathname = pathnameFor(context.originalUrl || context.path);
        const page = module.pages[pathname];
        return renderDocument(html, page, config.base.replace(/\/$/, '') + (pathname === '/' ? '/' : pathname), page ? module.render(pathname) : '');
      },
    },
    async closeBundle() {
      if (config.command !== 'build' || config.build.ssr) return;
      const outDir = config.build.outDir;
      const template = await fs.readFile(path.join(outDir, 'index.html'), 'utf8');
      const server = await createServer({
        configFile: config.configFile,
        mode: config.mode,
        server: { middlewareMode: true, watch: null },
        optimizeDeps: { noDiscovery: true, include: [] },
        appType: 'custom',
        // The generated HTML must reflect production controls (no Sandbox checkout).
        define: { 'import.meta.env.DEV': 'false', 'import.meta.env.PROD': 'true' },
      });
      try {
        const module = await load(server);
        await fs.writeFile(path.join(outDir, 'app.html'), renderDocument(template));
        for (const [pathname, page] of Object.entries(module.pages)) {
          const filename = pathname === '/' ? 'index.html' : `${pathname.slice(1)}/index.html`;
          const output = path.join(outDir, filename);
          await fs.mkdir(path.dirname(output), { recursive: true });
          const canonicalPath = config.base.replace(/\/$/, '') + (pathname === '/' ? '/' : pathname);
          await fs.writeFile(output, renderDocument(template, page, canonicalPath, module.render(pathname)));
        }
        if (discovery) {
          await fs.writeFile(path.join(outDir, 'sitemap.xml'), sitemapXml());
          await fs.writeFile(path.join(outDir, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${canonicalOrigin}/sitemap.xml\n`);
        }
      } finally {
        await server.close();
      }
    },
  };
}
