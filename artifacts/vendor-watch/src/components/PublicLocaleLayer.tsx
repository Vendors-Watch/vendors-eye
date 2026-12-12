import { useEffect, useLayoutEffect } from "react";
import { translatePublicAttribute, translatePublicDom } from "../../../../scripts/public-translations.mjs";
import { publicLocaleCatalogs } from "../../../../scripts/public-site.mjs";
import type { PublicTranslationCatalog } from "../../../../scripts/public-translations.mjs";
import type { DraftLocale } from "@/lib/public-locale";

const catalogs: Record<DraftLocale, PublicTranslationCatalog> = publicLocaleCatalogs;

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function PublicLocaleLayer({ locale }: { locale: DraftLocale }) {
  const catalog = catalogs[locale];

  useIsomorphicLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.getElementById("root");
    if (!root) return;

    const originalLanguage = document.documentElement.lang;
    const translatedTextNodes = new WeakMap<Node, string>();
    document.documentElement.lang = locale;
    try {
      translatePublicDom(root, catalog, locale, translatedTextNodes);
    } finally {
      delete document.documentElement.dataset.localePending;
    }

    const allowEnglishAccountRoutes = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      if (!event.target.closest('a[data-locale-escape="true"]')) return;
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    root.addEventListener("click", allowEnglishAccountRoutes, true);

    const contentObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes" && record.target instanceof Element && record.attributeName) {
          translatePublicAttribute(record.target, catalog, locale, record.attributeName);
          continue;
        }
        record.addedNodes.forEach((node) => translatePublicDom(node, catalog, locale, translatedTextNodes));
      }
    });
    contentObserver.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-label", "title", "placeholder", "alt"],
    });

    return () => {
      contentObserver.disconnect();
      root.removeEventListener("click", allowEnglishAccountRoutes, true);
      document.documentElement.lang = originalLanguage;
    };
  }, [catalog, locale]);

  return null;
}
