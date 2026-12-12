import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { Router } from "wouter";
import { PublicLocaleLayer } from "../src/components/PublicLocaleLayer";
import { PublicLanguageSelector } from "../src/components/PublicLanguageSelector";
import {
  addUsdCurrencyCode,
  browserLocaleSuggestion,
  getPublicLocalePreference,
  localizedPublicPath,
  parsePublicLocalePath,
  savePublicLocalePreference,
} from "../src/lib/public-locale";
import { PublicLocaleProvider } from "../src/lib/public-locale-context";

afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
  document.cookie = "vendorseye.public-locale=; Max-Age=0; Path=/";
  document.documentElement.lang = "en";
  document.head.querySelector('meta[name="robots"]')?.remove();
  document.head.querySelector('link[rel="canonical"]')?.remove();
});

describe("public locale routing and preference", () => {
  it("normalizes localized public paths without changing English URLs", () => {
    expect(parsePublicLocalePath("/fr/pricing")).toEqual({
      locale: "fr",
      routePath: "/pricing",
      isPrefixed: true,
    });
    expect(parsePublicLocalePath("/de")).toEqual({
      locale: "de",
      routePath: "/",
      isPrefixed: true,
    });
    expect(parsePublicLocalePath("/pricing")).toEqual({
      locale: "en",
      routePath: "/pricing",
      isPrefixed: false,
    });
  });

  it("switches locales while retaining the current public page", () => {
    expect(localizedPublicPath("/pricing", "fr")).toBe("/fr/pricing");
    expect(localizedPublicPath("/fr/help", "de")).toBe("/de/help");
    expect(localizedPublicPath("/es/contact", "en")).toBe("/contact");
    expect(localizedPublicPath("/", "fr")).toBe("/fr/");
  });

  it("maps regional browser preferences to supported base languages", () => {
    expect(browserLocaleSuggestion(["fr-CA", "en-US"])).toBe("fr");
    expect(browserLocaleSuggestion(["pt-BR", "de-DE"])).toBe("de");
    expect(browserLocaleSuggestion(["en-GB"])).toBeNull();
  });

  it("persists only an explicit language choice in a first-party cookie", () => {
    expect(getPublicLocalePreference()).toBeNull();
    savePublicLocalePreference("es");
    expect(getPublicLocalePreference()).toBe("es");
    document.cookie = "vendorseye.public-locale=unsupported; Path=/";
    expect(getPublicLocalePreference()).toBeNull();
  });
});

describe("draft pricing labels", () => {
  it("keeps every translated dollar amount explicitly in USD", () => {
    expect(addUsdCurrencyCode("$19")).toBe("19 USD");
    expect(addUsdCurrencyCode("19 $US")).toBe("19 USD");
    expect(addUsdCurrencyCode("$19 USD / month or $199 USD / year"))
      .toBe("19 USD / month or 199 USD / year");
  });
});

describe("reviewed public locale rendering", () => {
  it("translates public copy while preserving production metadata", async () => {
    const container = document.createElement("div");
    container.id = "root";
    document.body.appendChild(container);
    const canonical = document.createElement("link");
    canonical.rel = "canonical";
    canonical.href = "https://vendorseye.com/privacy";
    document.head.appendChild(canonical);
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "index, follow";
    document.head.appendChild(robots);

    render(
      <Router base="/fr">
        <PublicLocaleLayer locale="fr" />
        <p>Privacy policy</p>
        <a href="/fr/sign-up">Create an account</a>
      </Router>,
      { container },
    );

    await waitFor(() => expect(container.textContent).toContain("Politique de confidentialité"));
    expect(document.documentElement.lang).toBe("fr");
    expect(document.querySelector('meta[name="robots"]')).toHaveAttribute("content", "index, follow");
    expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute("href", "https://vendorseye.com/privacy");
    expect(container.querySelector("a")).toHaveAttribute("href", "/sign-up");
    expect(container.querySelector("a")).toHaveAttribute("data-locale-escape", "true");

    const dynamicContent = document.createElement("span");
    dynamicContent.textContent = "Cookie settings";
    container.appendChild(dynamicContent);
    await waitFor(() => expect(dynamicContent.textContent).toBe("Paramètres des cookies"));
  });

  it("labels unchanged dollar prices as USD in translated previews", async () => {
    const container = document.createElement("div");
    container.id = "root";
    document.body.appendChild(container);

    render(
      <Router base="/es">
        <PublicLocaleLayer locale="es" />
        <p>$19</p>
      </Router>,
      { container },
    );

    await waitFor(() => expect(container.textContent).toContain("19 USD"));
  });

  it("keeps the current public route when the selector changes languages", () => {
    window.history.replaceState({}, "", "/fr/privacy");
    render(
      <PublicLocaleProvider locale="fr">
        <Router base="/fr" ssrPath="/fr/privacy">
          <PublicLanguageSelector />
        </Router>
      </PublicLocaleProvider>,
    );

    expect(screen.getByRole("link", { name: "Deutsch" })).toHaveAttribute("href", "/de/privacy");
  });
});
