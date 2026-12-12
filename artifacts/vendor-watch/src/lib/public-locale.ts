export const publicLocales = [
  { code: "en", nativeName: "English" },
  { code: "fr", nativeName: "Français" },
  { code: "es", nativeName: "Español" },
  { code: "de", nativeName: "Deutsch" },
] as const;

export type PublicLocale = (typeof publicLocales)[number]["code"];
export type DraftLocale = Exclude<PublicLocale, "en">;

const supportedLocales = new Set<PublicLocale>(publicLocales.map(({ code }) => code));
const localeCookieName = "vendorseye.public-locale";
const suggestionDismissedKey = "vendorseye.public-locale-suggestion-dismissed";

export function parsePublicLocalePath(pathname: string): {
  locale: PublicLocale;
  routePath: string;
  isPrefixed: boolean;
} {
  const segments = pathname.split("/").filter(Boolean);
  const candidate = segments[0]?.toLowerCase();
  if (candidate && supportedLocales.has(candidate as PublicLocale) && candidate !== "en") {
    return {
      locale: candidate as PublicLocale,
      routePath: `/${segments.slice(1).join("/")}`,
      isPrefixed: true,
    };
  }
  return { locale: "en", routePath: pathname || "/", isPrefixed: false };
}

export function localizedPublicPath(pathname: string, locale: PublicLocale): string {
  const { routePath } = parsePublicLocalePath(pathname);
  const normalized = routePath.startsWith("/") ? routePath : `/${routePath}`;
  return locale === "en" ? normalized : `/${locale}${normalized === "/" ? "/" : normalized}`;
}

export function addUsdCurrencyCode(translation: string): string {
  return translation
    .replace(/\$([0-9]+)(?:\s*USD)?/g, "$1 USD")
    .replace(/\b([0-9]+)\s*\$US\b/gi, "$1 USD");
}

export function savePublicLocalePreference(locale: PublicLocale): void {
  if (typeof document === "undefined") return;
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${localeCookieName}=${locale}; Max-Age=31536000; Path=/; SameSite=Lax${secure}`;
}

export function getPublicLocalePreference(): PublicLocale | null {
  if (typeof document === "undefined") return null;
  const value = document.cookie
    .split(";")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(`${localeCookieName}=`))
    ?.slice(localeCookieName.length + 1);
  return value && supportedLocales.has(value as PublicLocale) ? (value as PublicLocale) : null;
}

export function browserLocaleSuggestion(languages: readonly string[]): PublicLocale | null {
  for (const language of languages) {
    const base = language.trim().toLowerCase().split("-")[0];
    if (supportedLocales.has(base as PublicLocale) && base !== "en") return base as PublicLocale;
  }
  return null;
}

export function wasLocaleSuggestionDismissed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(suggestionDismissedKey) === "true";
  } catch {
    return false;
  }
}

export function dismissLocaleSuggestion(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(suggestionDismissedKey, "true");
  } catch {
    // The suggestion remains dismissible for the current page even when storage is blocked.
  }
}

export function isPublicRoutePath(pathname: string): boolean {
  const { routePath } = parsePublicLocalePath(pathname);
  return ["/", "/pricing", "/help", "/contact", "/privacy", "/terms", "/refunds"].includes(routePath);
}
