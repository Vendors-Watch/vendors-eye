export interface PublicTranslationCatalog {
  locale: 'fr' | 'es' | 'de';
  text: Record<string, string>;
  attributes: Record<string, string>;
}

export function addUsdCurrencyCode(value: string): string;
export function localizedPublicPath(pathname: string, locale: 'en' | 'fr' | 'es' | 'de'): string;
export function translatePublicDom(
  root: Node,
  catalog: PublicTranslationCatalog,
  locale: 'fr' | 'es' | 'de',
  translatedNodes?: WeakMap<Node, string>,
): void;
export function translatePublicAttribute(
  element: Element,
  catalog: PublicTranslationCatalog,
  locale: 'fr' | 'es' | 'de',
  name: string,
): void;
export function translatePublicHtml(html: string, catalog: PublicTranslationCatalog, locale: 'fr' | 'es' | 'de', document: Document): string;
