export interface PublicPage { title: string; description: string; ogImageAlt?: string }
export const publicLocaleCatalogs: Record<'fr' | 'es' | 'de', {
  locale: 'fr' | 'es' | 'de';
  status: 'qualified_reviewed';
  sourceLocale: 'en';
  text: Record<string, string>;
  attributes: Record<string, string>;
  metadata: Record<string, PublicPage>;
}>;
export const canonicalOrigin: string;
export const isPublicPricingEnabled: boolean;
export const publicPages: Record<string, PublicPage>;
export const deckPage: PublicPage;
export const socialImagePath: string;
export function canonicalPathname(pathname: string): string;
export function escapeHtml(value: unknown): string;
export function metadataHtml(page: PublicPage, pathname: string): string;
export function sitemapXml(): string;
