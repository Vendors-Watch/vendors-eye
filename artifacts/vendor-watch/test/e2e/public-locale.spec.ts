import { expect, test } from "@playwright/test";

const queryAndFragment = "?campaign=locale-check#locale-check";
const languages = [
  { code: "fr", label: "Français" },
  { code: "es", label: "Español" },
  { code: "de", label: "Deutsch" },
  { code: "en", label: "English" },
] as const;
const translatedLinkLanguages = languages.filter(
  (language) => language.code !== "en",
);

function localizedPath(languageCode: string, path: string) {
  return languageCode === "en" ? path : `/${languageCode}${path}`;
}

const publicPages = [
  { name: "Home", path: "/", marker: ".landing-hero" },
  { name: "Help", path: "/help", marker: '[data-testid="page-help-center"]' },
  { name: "Pricing", path: "/pricing", marker: "#plans" },
  { name: "Contact", path: "/contact", marker: '[data-testid="form-contact-message"]' },
  { name: "Privacy", path: "/privacy", marker: '[data-testid="button-privacy-cookie-settings"]' },
  { name: "Terms", path: "/terms", marker: '[data-testid="link-terms-refunds"]' },
  { name: "Refunds", path: "/refunds", marker: '[data-testid="link-refunds-question-contact"]' },
] as const;

async function dismissCookiePreferences(page: import("@playwright/test").Page) {
  const savedConsent = await page.evaluate(() => localStorage.getItem("vendorseye.analytics-consent.v1"));
  if (savedConsent) return;
  const preferences = page.getByLabel("Cookie and tracking preferences");
  await expect(preferences).toBeVisible();
  const rejectButton = preferences.getByRole("button").first();
  await rejectButton.click();
}

async function expectEnglishAccountPageAfterReload(
  page: import("@playwright/test").Page,
  path: RegExp,
  testId: string,
) {
  await page.reload();
  await expect(page).toHaveURL(path);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByTestId(testId)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.pathname === "/api/auth/session" && route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          authenticated: false,
          workspaceAccessRevoked: false,
          user: null,
        }),
      });
      return;
    }

    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: "Unexpected API request" }),
    });
  });
});

for (const publicPage of publicPages) {
  test(`${publicPage.name} keeps its route, query, and fragment across languages and reloads`, async ({ page }) => {
    await page.goto(`${publicPage.path}${queryAndFragment}`);
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.locator(publicPage.marker)).toBeVisible();

    for (const language of languages) {
      const expectedLocation = `${localizedPath(language.code, publicPage.path)}${queryAndFragment}`;

      await page.getByTestId("select-public-language").locator("summary").click();
      await page.getByRole("link", { name: language.label, exact: true }).click();

      await expect.poll(() => page.evaluate(() => (
        `${window.location.pathname}${window.location.search}${window.location.hash}`
      ))).toBe(expectedLocation);
      await expect(page.locator("html")).toHaveAttribute("lang", language.code);
      await expect(page.locator(publicPage.marker)).toBeVisible();

      if (language.code !== "en") {
        await page.reload();
        await expect.poll(() => page.evaluate(() => (
          `${window.location.pathname}${window.location.search}${window.location.hash}`
        ))).toBe(expectedLocation);
        await expect(page.locator("html")).toHaveAttribute("lang", language.code);
        await expect(page.locator(publicPage.marker)).toBeVisible();
      }
    }
  });
}

test("repeated public language changes restore every page through browser back and forward", async ({ page }) => {
  const englishLocation = `/privacy${queryAndFragment}`;
  const privacyHeading = page.getByRole("heading", { level: 1 });
  const historyEntries = [
    { code: "en", label: "English", location: englishLocation, heading: "Privacy policy" },
    {
      code: "fr",
      label: "Français",
      location: `/fr/privacy${queryAndFragment}`,
      heading: "Politique de confidentialité",
    },
    {
      code: "es",
      label: "Español",
      location: `/es/privacy${queryAndFragment}`,
      heading: "Política de privacidad",
    },
    {
      code: "de",
      label: "Deutsch",
      location: `/de/privacy${queryAndFragment}`,
      heading: "Datenschutzrichtlinie",
    },
  ] as const;
  const expectHistoryEntry = async (entry: (typeof historyEntries)[number]) => {
    await expect.poll(() => page.evaluate(() => (
      `${window.location.pathname}${window.location.search}${window.location.hash}`
    ))).toBe(entry.location);
    await expect(page.locator("html")).toHaveAttribute("lang", entry.code);
    await expect(privacyHeading).toHaveText(entry.heading);
  };

  await page.goto(englishLocation);
  await expectHistoryEntry(historyEntries[0]);
  await dismissCookiePreferences(page);

  for (const entry of historyEntries.slice(1)) {
    const languageSelector = page.getByTestId("select-public-language");
    const selectorIsOpen = await languageSelector.evaluate(
      (element) => (element as HTMLDetailsElement).open,
    );
    if (!selectorIsOpen) await languageSelector.locator("summary").click();
    await expect(languageSelector).toHaveJSProperty("open", true);
    const languageLink = page.getByRole("link", { name: entry.label, exact: true });
    await expect(languageLink).toBeVisible();
    await languageLink.click();
    await expectHistoryEntry(entry);
  }

  for (const entry of [...historyEntries].reverse().slice(1)) {
    await page.goBack();
    await expectHistoryEntry(entry);
  }

  for (const entry of historyEntries.slice(1)) {
    await page.goForward();
    await expectHistoryEntry(entry);
  }
});

test("browser back and forward restore language across public route changes", async ({ page }) => {
  const historyEntries = [
    {
      code: "en",
      pathname: "/privacy",
      heading: "Privacy policy",
    },
    {
      code: "fr",
      pathname: "/fr/privacy",
      heading: "Politique de confidentialité",
    },
    {
      code: "fr",
      pathname: "/fr/help",
      heading: "Un chemin clair dans votre salle de signal.",
    },
    {
      code: "es",
      pathname: "/es/help",
      heading: "Un camino claro por su sala de señales.",
    },
  ] as const;
  const expectHistoryEntry = async (entry: (typeof historyEntries)[number]) => {
    await expect.poll(() => page.evaluate(() => window.location.pathname)).toBe(entry.pathname);
    await expect.poll(() => page.evaluate(() => window.location.search)).toBe("?campaign=locale-check");
    await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("#locale-check");
    await expect(page.locator("html")).toHaveAttribute("lang", entry.code);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(entry.heading);
  };

  await page.goto(`${historyEntries[0].pathname}${queryAndFragment}`);
  await expectHistoryEntry(historyEntries[0]);

  await page.getByTestId("select-public-language").locator("summary").click();
  await page.getByRole("link", { name: "Français", exact: true }).click();
  await expectHistoryEntry(historyEntries[1]);

  await page.goto(`${historyEntries[2].pathname}${queryAndFragment}`);
  await expectHistoryEntry(historyEntries[2]);
  await dismissCookiePreferences(page);

  await page.getByTestId("select-public-language").locator("summary").click();
  await page.getByRole("link", { name: "Español", exact: true }).click();
  await expectHistoryEntry(historyEntries[3]);

  await page.reload();
  await expectHistoryEntry(historyEntries[3]);

  for (const entry of [...historyEntries].reverse().slice(1)) {
    await page.goBack();
    await expectHistoryEntry(entry);
  }

  for (const entry of historyEntries.slice(1)) {
    await page.goForward();
    await expectHistoryEntry(entry);
  }
});

for (const language of translatedLinkLanguages) {
  test(`${language.label} account links open the intended English routes`, async ({ page }) => {
    await page.goto(localizedPath(language.code, "/privacy"));
    const signInLink = page.getByTestId("link-sign-in");
    const signUpLink = page.getByTestId("link-public-start");

    await expect(signInLink).toHaveAttribute("href", "/sign-in");
    await expect(signUpLink).toHaveAttribute("href", "/sign-up");

    await signInLink.click();
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByTestId("page-sign-in")).toBeVisible();
    if (language.code === "fr") {
      await expectEnglishAccountPageAfterReload(page, /\/sign-in$/, "page-sign-in");
    }

    await page.goto(localizedPath(language.code, "/privacy"));
    await page.getByTestId("link-public-start").click();
    await expect(page).toHaveURL(/\/sign-up$/);
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByTestId("page-sign-up")).toBeVisible();
    if (language.code === "fr") {
      await expectEnglishAccountPageAfterReload(page, /\/sign-up$/, "page-sign-up");
    }
  });
}

for (const accountRoute of [
  { name: "sign-in", testId: "link-sign-in", path: "/sign-in", marker: "page-sign-in" },
  { name: "sign-up", testId: "link-public-start", path: "/sign-up", marker: "page-sign-up" },
] as const) {
  test(`French ${accountRoute.name} link survives browser back and forward`, async ({ page }) => {
    await page.goto("/fr/privacy");
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(page.locator('[data-testid="button-privacy-cookie-settings"]')).toBeVisible();

    await page.getByTestId(accountRoute.testId).click();
    await expect(page).toHaveURL(new RegExp(`${accountRoute.path}$`));
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByTestId(accountRoute.marker)).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/fr\/privacy$/);
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(page.locator('[data-testid="button-privacy-cookie-settings"]')).toBeVisible();

    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`${accountRoute.path}$`));
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByTestId(accountRoute.marker)).toBeVisible();
  });
}

const publicPagesWithAccountLinks = publicPages.filter(
  (publicPage) => publicPage.path !== "/privacy",
);

for (const language of translatedLinkLanguages) {
  for (const publicPage of publicPagesWithAccountLinks) {
    test(`${language.label} account links from ${publicPage.name} open the intended English routes`, async ({ page }) => {
      const sourcePath = localizedPath(language.code, publicPage.path);
      const signUpTestId = publicPage.path === "/" ? "link-sign-up" : "link-public-start";

      await page.goto(sourcePath);
      await expect(page.locator(publicPage.marker)).toBeVisible();

      const signInLink = page.getByTestId("link-sign-in");
      await expect(signInLink).toHaveAttribute("href", "/sign-in");
      await signInLink.click();
      await expect(page).toHaveURL(/\/sign-in$/);
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await expect(page.getByTestId("page-sign-in")).toBeVisible();
      if (language.code === "fr") {
        await expectEnglishAccountPageAfterReload(page, /\/sign-in$/, "page-sign-in");
      }

      await page.goto(sourcePath);
      await expect(page.locator(publicPage.marker)).toBeVisible();
      const signUpLink = page.getByTestId(signUpTestId);
      await expect(signUpLink).toHaveAttribute("href", "/sign-up");
      await signUpLink.click();
      await expect(page).toHaveURL(/\/sign-up$/);
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await expect(page.getByTestId("page-sign-up")).toBeVisible();
      if (language.code === "fr") {
        await expectEnglishAccountPageAfterReload(page, /\/sign-up$/, "page-sign-up");
      }
    });
  }
}

const headerLinks = [
  { name: "Contact", testId: "link-public-contact", path: "/contact", marker: '[data-testid="form-contact-message"]' },
  { name: "Pricing", testId: "link-public-pricing", path: "/pricing", marker: "#plans" },
  { name: "Home", testId: "link-public-brand", path: "/", marker: ".landing-hero" },
  { name: "How it works", testId: "link-landing-how-it-works", path: "/#how-it-works", marker: "#how-it-works" },
] as const;

for (const language of translatedLinkLanguages) {
  for (const link of headerLinks) {
    test(`${language.label} header ${link.name} link keeps the selected language`, async ({ page }) => {
      const expectedPath = localizedPath(language.code, link.path);
      await page.goto(localizedPath(language.code, "/privacy"));
      await dismissCookiePreferences(page);

      await page.getByTestId(link.testId).click();
      await expect.poll(() => page.evaluate(() => `${location.pathname}${location.hash}`)).toBe(expectedPath);
      await expect(page.locator("html")).toHaveAttribute("lang", language.code);
      await expect(page.locator(link.marker)).toBeVisible();
    });
  }
}

const footerLinks = [
  { testId: "link-footer-help", path: "/help", marker: '[data-testid="page-help-center"]' },
  { testId: "link-footer-contact", path: "/contact", marker: '[data-testid="form-contact-message"]' },
  { testId: "link-footer-privacy", path: "/privacy", marker: '[data-testid="button-privacy-cookie-settings"]' },
  { testId: "link-footer-terms", path: "/terms", marker: '[data-testid="link-terms-refunds"]' },
  { testId: "link-footer-refunds", path: "/refunds", marker: '[data-testid="link-refunds-question-contact"]' },
] as const;

const footerAccountLinks = [
  { name: "sign-in", testId: "link-footer-sign-in", path: "/sign-in", marker: "page-sign-in" },
  { name: "create-account", testId: "link-footer-sign-up", path: "/sign-up", marker: "page-sign-up" },
] as const;

async function tabToLink(
  page: import("@playwright/test").Page,
  link: import("@playwright/test").Locator,
) {
  for (let tabCount = 0; tabCount < 100; tabCount += 1) {
    await page.keyboard.press("Tab");
    if (await link.evaluate((element) => document.activeElement === element)) return;
  }

  await expect(link).toBeFocused();
}

for (const language of translatedLinkLanguages) {
  for (const accountLink of footerAccountLinks) {
    test(`${language.label} footer ${accountLink.name} link opens the intended English account page`, async ({ page }) => {
      await page.goto(localizedPath(language.code, "/privacy"));
      await dismissCookiePreferences(page);

      const link = page.getByTestId(accountLink.testId);
      await expect(link).toHaveAttribute("href", accountLink.path);
      await link.click();

      await expect(page).toHaveURL(new RegExp(`${accountLink.path}$`));
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await expect(page.getByTestId(accountLink.marker)).toBeVisible();
    });

    for (const publicPage of publicPages) {
      test(`${language.label} footer ${accountLink.name} supports keyboard activation from ${publicPage.name}`, async ({ page }) => {
        const sourcePath = localizedPath(language.code, publicPage.path);
        const expectSourcePage = async () => {
          await expect.poll(() => page.evaluate(() => location.pathname)).toBe(sourcePath);
          await expect(page.locator("html")).toHaveAttribute("lang", language.code);
          await expect(page.locator(publicPage.marker)).toBeVisible();
        };

        await page.goto(sourcePath);
        await expectSourcePage();
        await dismissCookiePreferences(page);
        await page.reload();
        await expectSourcePage();

        const link = page.getByTestId(accountLink.testId);
        await expect(link).toHaveAttribute("href", accountLink.path);
        await tabToLink(page, link);
        await expect(link).toBeFocused();
        await expect(link).toHaveCSS("outline-style", "solid");
        await expect(link).toHaveCSS("outline-width", "3px");
        await expect(link).toHaveCSS("outline-color", "rgb(240, 207, 137)");
        await expect(link).toHaveCSS("outline-offset", "3px");
        await page.keyboard.press("Enter");

        await expect(page).toHaveURL(new RegExp(`${accountLink.path}$`));
        await expect(page.locator("html")).toHaveAttribute("lang", "en");
        await expect(page.getByTestId(accountLink.marker)).toBeVisible();

        await page.goBack();
        await expectSourcePage();
      });
    }

    for (const publicPage of publicPages) {
      test(`${language.label} footer ${accountLink.name} link survives browser back and forward from ${publicPage.name}`, async ({ page }) => {
        const sourcePath = localizedPath(language.code, publicPage.path);
        const expectSourcePage = async () => {
          await expect.poll(() => page.evaluate(() => location.pathname)).toBe(sourcePath);
          await expect(page.locator("html")).toHaveAttribute("lang", language.code);
          await expect(page.locator(publicPage.marker)).toBeVisible();
        };
        const expectAccountPage = async () => {
          await expect.poll(() => page.evaluate(() => location.pathname)).toBe(accountLink.path);
          await expect(page.locator("html")).toHaveAttribute("lang", "en");
          await expect(page.getByTestId(accountLink.marker)).toBeVisible();
        };

        await page.goto(sourcePath);
        await expectSourcePage();
        await dismissCookiePreferences(page);
        const link = page.getByTestId(accountLink.testId);
        await expect(link).toHaveAttribute("href", accountLink.path);
        await link.click();
        await expectAccountPage();

        await page.goBack();
        await expectSourcePage();

        await page.goForward();
        await expectAccountPage();
      });
    }
  }
}

for (const language of translatedLinkLanguages) {
  test(`${language.label} footer links keep the selected language`, async ({ page }) => {
    const sourcePath = localizedPath(language.code, "/privacy");
    for (const link of footerLinks) {
      await page.goto(sourcePath);
      await dismissCookiePreferences(page);
      await page.getByTestId(link.testId).click();
      await expect.poll(() => page.evaluate(() => location.pathname)).toBe(
        localizedPath(language.code, link.path),
      );
      await expect(page.locator("html")).toHaveAttribute("lang", language.code);
      await expect(page.locator(link.marker)).toBeVisible();
    }
  });
}

const legalLinks = [
  { source: "/terms", testId: "link-terms-refunds", path: "/refunds", marker: '[data-testid="link-refunds-question-contact"]' },
  { source: "/terms", testId: "link-terms-privacy", path: "/privacy", marker: '[data-testid="button-privacy-cookie-settings"]' },
  { source: "/privacy", testId: "link-legal-contact", path: "/contact", marker: '[data-testid="form-contact-message"]' },
  { source: "/refunds", testId: "link-legal-contact", path: "/contact", marker: '[data-testid="form-contact-message"]' },
  { source: "/contact", testId: "link-contact-privacy", path: "/privacy", marker: '[data-testid="button-privacy-cookie-settings"]' },
] as const;

for (const language of translatedLinkLanguages) {
  test(`${language.label} legal cross-links keep the selected language`, async ({ page }) => {
    for (const link of legalLinks) {
      await page.goto(localizedPath(language.code, link.source));
      await dismissCookiePreferences(page);
      await page.getByTestId(link.testId).click();
      await expect.poll(() => page.evaluate(() => location.pathname)).toBe(
        localizedPath(language.code, link.path),
      );
      await expect(page.locator("html")).toHaveAttribute("lang", language.code);
      await expect(page.locator(link.marker)).toBeVisible();
    }
  });
}

for (const language of translatedLinkLanguages) {
  test(`${language.label} cookie preference privacy link keeps the selected language`, async ({ page }) => {
    await page.goto(localizedPath(language.code, "/privacy"));
    const preferences = page.getByLabel("Cookie and tracking preferences");
    const privacyLink = preferences.locator(
      `a[href="${localizedPath(language.code, "/privacy")}"]`,
    );

    await expect(privacyLink).toBeVisible();
    await privacyLink.click();
    await expect.poll(() => page.evaluate(() => location.pathname)).toBe(
      localizedPath(language.code, "/privacy"),
    );
    await expect(page.locator("html")).toHaveAttribute("lang", language.code);
    await expect(page.locator('[data-testid="button-privacy-cookie-settings"]')).toBeVisible();
  });
}

test("the language selector supports keyboard use at desktop and phone widths", async ({ page }) => {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/privacy");

    const selector = page.getByTestId("select-public-language");
    const summary = selector.locator("summary");
    const englishOption = page.getByRole("link", { name: "English", exact: true });
    const frenchOption = page.getByRole("link", { name: "Français", exact: true });

    await expect(summary).toBeVisible();
    await expect(summary).toBeInViewport();
    await summary.focus();
    await expect(summary).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(selector).toHaveJSProperty("open", true);

    await page.keyboard.press("Tab");
    await expect(englishOption).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(frenchOption).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(/\/fr\/privacy$/);
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  }
});
