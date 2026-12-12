import { useEffect, useState, type MouseEvent } from "react";
import { useLocation } from "wouter";
import {
  browserLocaleSuggestion,
  dismissLocaleSuggestion,
  getPublicLocalePreference,
  localizedPublicPath,
  parsePublicLocalePath,
  publicLocales,
  savePublicLocalePreference,
  wasLocaleSuggestionDismissed,
  type PublicLocale,
} from "@/lib/public-locale";
import { usePublicLocale } from "@/lib/public-locale-context";

const suggestionCopy: Record<Exclude<PublicLocale, "en">, string> = {
  fr: "Votre navigateur est configuré en français.",
  es: "Tu navegador está configurado en español.",
  de: "Ihr Browser ist auf Deutsch eingestellt.",
};
const suggestionActionCopy: Record<Exclude<PublicLocale, "en">, string> = {
  fr: "Passer au français",
  es: "Cambiar a español",
  de: "Zu Deutsch wechseln",
};

export function PublicLanguageSelector() {
  const [suggestion, setSuggestion] = useState<Exclude<PublicLocale, "en"> | null>(null);
  const [routeSuffix, setRouteSuffix] = useState("");
  const [routePath] = useLocation();
  const locale = usePublicLocale();
  const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");
  const browserPath = typeof window === "undefined"
    ? null
    : basePath && window.location.pathname.startsWith(`${basePath}/`)
      ? window.location.pathname.slice(basePath.length)
      : window.location.pathname;
  const pathname = browserPath === null
    ? routePath || "/"
    : parsePublicLocalePath(browserPath).routePath;

  useEffect(() => {
    const updateRouteSuffix = () => setRouteSuffix(`${window.location.search}${window.location.hash}`);
    updateRouteSuffix();
    window.addEventListener("popstate", updateRouteSuffix);
    window.addEventListener("hashchange", updateRouteSuffix);
    return () => {
      window.removeEventListener("popstate", updateRouteSuffix);
      window.removeEventListener("hashchange", updateRouteSuffix);
    };
  }, []);

  useEffect(() => {
    if (locale !== "en" || getPublicLocalePreference() || wasLocaleSuggestionDismissed()) return;
    const suggested = browserLocaleSuggestion(navigator.languages);
    if (suggested && suggested !== "en") setSuggestion(suggested);
  }, [locale]);

  const currentRouteSuffix = typeof window === "undefined"
    ? routeSuffix
    : `${window.location.search}${window.location.hash}`;
  const updateLanguageLink = (event: MouseEvent<HTMLAnchorElement>, targetLocale: PublicLocale) => {
    event.currentTarget.href = `${localizedPublicPath(pathname, targetLocale)}${currentRouteSuffix}`;
    savePublicLocalePreference(targetLocale);
  };

  return (
    <>
      <details className="public-language-control" aria-label="Language" data-testid="select-public-language">
        <summary>{publicLocales.find(({ code }) => code === locale)?.nativeName}</summary>
        <div className="public-language-menu">
          {publicLocales.map(({ code, nativeName }) => (
            <a
              key={code}
              href={`${localizedPublicPath(pathname, code)}${routeSuffix}`}
              aria-current={locale === code ? "true" : undefined}
              onClick={(event) => updateLanguageLink(event, code)}
            >
              {nativeName}
            </a>
          ))}
        </div>
      </details>
      {suggestion && (
        <aside className="public-language-suggestion" data-testid="panel-language-suggestion">
          <span>{suggestionCopy[suggestion]}</span>
          <a
            href={`${localizedPublicPath(pathname, suggestion)}${routeSuffix}`}
            onClick={(event) => updateLanguageLink(event, suggestion)}
            data-testid="button-use-suggested-language"
          >
            {suggestionActionCopy[suggestion]}
          </a>
          <button
            type="button"
            aria-label="Dismiss language suggestion"
            onClick={() => {
              dismissLocaleSuggestion();
              setSuggestion(null);
            }}
            data-testid="button-dismiss-language-suggestion"
          >
            ×
          </button>
        </aside>
      )}
    </>
  );
}
