import { createContext, useContext, type ReactNode } from "react";
import type { PublicLocale } from "./public-locale";

const PublicLocaleContext = createContext<PublicLocale>("en");

export function PublicLocaleProvider({
  locale,
  children,
}: {
  locale: PublicLocale;
  children: ReactNode;
}) {
  return <PublicLocaleContext.Provider value={locale}>{children}</PublicLocaleContext.Provider>;
}

export function usePublicLocale(): PublicLocale {
  return useContext(PublicLocaleContext);
}
