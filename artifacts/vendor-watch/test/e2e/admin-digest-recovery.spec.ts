import { expect, test } from "@playwright/test";

const helpTopics = [
  "first-setup",
  "providers",
  "review-changes",
  "sign-in-trouble",
  "email",
  "slack",
  "teammates",
  "billing",
  "monitoring-trouble",
  "contact",
] as const;

async function mockHelpPageApi(page: import("@playwright/test").Page, authenticated = true) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/auth/session" && request.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          authenticated,
          workspaceAccessRevoked: false,
          user: authenticated ? {
            id: "browser-admin",
            role: "admin",
            status: "active",
            workspaceId: "browser-workspace",
          } : null,
        }),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: `Unexpected fixture request: ${request.method()} ${url.pathname}` }),
    });
  });
}

test("admin digest request failures stay actionable without creating delivery history", async ({ page }) => {
  const digestRequests: { method: string; body: unknown }[] = [];

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (url.pathname === "/api/auth/session" && request.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          authenticated: true,
          workspaceAccessRevoked: false,
          user: {
            id: "browser-admin",
            role: "admin",
            status: "active",
            workspaceId: "browser-workspace",
          },
        }),
      });
      return;
    }

    if (url.pathname === "/api/workspaces" && request.method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
      return;
    }

    if (url.pathname === "/api/admin/settings" && request.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ adminTimezone: "UTC" }),
      });
      return;
    }

    if (url.pathname === "/api/admin/notifications" && request.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          preferences: {
            notificationEmail: "admin@example.com",
            urgentAlertsEnabled: false,
            weeklyDigestEnabled: true,
            urgentThreshold: 75,
          },
          digest: {
            generatedAt: "2026-11-11T12:00:00.000Z",
            unresolvedCount: 0,
            upcomingCount: 0,
            unresolvedChanges: [],
            upcomingChanges: [],
          },
          deliveries: [],
        }),
      });
      return;
    }

    if (url.pathname === "/api/admin/notifications/accepted-history-repairs" && request.method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
      return;
    }

    if (url.pathname === "/api/admin/notifications/backfill/audit" && request.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ workspaceId: "browser-workspace", scanned: 0, findings: [] }),
      });
      return;
    }

    if (url.pathname === "/api/admin/notifications/digest/send" && request.method() === "POST") {
      digestRequests.push({
        method: request.method(),
        body: request.postDataJSON(),
      });
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Browser fixture forced digest request failure" }),
      });
      return;
    }

    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: `Unexpected fixture request: ${request.method()} ${url.pathname}` }),
    });
  });

  await page.goto("/app/admin/notifications");

  await expect(page.getByRole("heading", { name: "Administration" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Weekly Digest" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Delivery History" })).toBeVisible();
  await expect(page.getByTestId("notifications-empty-state")).toContainText("No deliveries yet");

  await page.getByRole("button", { name: "Send Digest Now" }).click();
  await expect(page.getByRole("heading", { name: "Send Weekly Digest?" })).toBeVisible();
  await page.getByRole("button", { name: "Send", exact: true }).click();

  await expect(page.getByTestId("modal-error")).toContainText(
    "Browser fixture forced digest request failure",
  );
  await expect(page.getByTestId("admin-digest-request-recovery")).toContainText(
    "No delivery record is shown for this failed request.",
  );
  await expect(page.getByRole("heading", { name: "Delivery History" })).toBeVisible();
  await expect(page.getByTestId("notifications-empty-state")).toContainText("No deliveries yet");
  await expect(page.getByTestId("notifications-empty-state")).not.toContainText("failed request");
  await expect(page.getByRole("row")).toHaveCount(0);

  const troubleshootingLink = page.getByTestId("admin-digest-email-troubleshooting");
  await expect(troubleshootingLink).toBeVisible();
  await expect(troubleshootingLink).toHaveAttribute("href", "/app/help#email");
  await troubleshootingLink.click();

  await expect(page).toHaveURL(/\/app\/help#email$/);
  const emailSection = page.getByTestId("section-help-email");
  await expect(emailSection).toBeInViewport();
  await expect(page.getByTestId("panel-help-email-troubleshooting")).toContainText(
    "If a test email is missing or fails",
  );

  expect(digestRequests).toEqual([{ method: "POST", body: { confirmed: true } }]);
});

for (const topicId of helpTopics) {
  test(`${topicId} help deep link remains visible after a page refresh`, async ({ page }) => {
    await mockHelpPageApi(page);

    const section = page.getByTestId(`section-help-${topicId}`);
    const helpUrl = `/app/help#${topicId}`;

    await page.goto(helpUrl);
    await expect(page).toHaveURL(new RegExp(`/app/help#${topicId}$`));
    await expect(section).toBeInViewport();

    await page.reload();
    await expect(page).toHaveURL(new RegExp(`/app/help#${topicId}$`));
    await expect(section).toBeInViewport();
  });

  test(`${topicId} public help deep link remains visible after a page refresh`, async ({ page }) => {
    await mockHelpPageApi(page, false);

    const section = page.getByTestId(`section-help-${topicId}`);
    const helpUrl = `/help#${topicId}`;

    await page.goto(helpUrl);
    await expect(page).toHaveURL(new RegExp(`/help#${topicId}$`));
    await expect(page.getByTestId("page-help-center")).toBeVisible();
    await expect(section).toBeInViewport();

    await page.reload();
    await expect(page).toHaveURL(new RegExp(`/help#${topicId}$`));
    await expect(section).toBeInViewport();
  });
}

test("signed-out visitors can open every public help topic using the keyboard", async ({ page }) => {
  await mockHelpPageApi(page, false);
  await page.goto("/help");
  await expect(page.getByTestId("page-help-center")).toBeVisible();

  for (const [index, topicId] of helpTopics.entries()) {
    await page.getByTestId("link-help-browse-topics").focus();
    for (let tab = 0; tab <= index; tab += 1) {
      await page.keyboard.press("Tab");
    }

    const topicLink = page.getByTestId(`link-help-topic-${topicId}`);
    await expect(topicLink).toBeFocused();
    await expect(topicLink).toHaveCSS("outline-style", "solid");
    const outlineWidth = Number.parseFloat(
      await topicLink.evaluate((element) => getComputedStyle(element).outlineWidth),
    );
    expect(outlineWidth).toBeGreaterThanOrEqual(2);
    expect(outlineWidth).toBeLessThanOrEqual(3);

    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/help#${topicId}$`));
    await expect(page.getByTestId(`section-help-${topicId}`)).toBeInViewport();
  }
});

test("signed-out public Help exposes screen-reader-friendly topic names and page structure", async ({ page }) => {
  await mockHelpPageApi(page, false);
  await page.goto("/help");

  const mainLandmark = page.getByRole("main", { name: "Help guides", exact: true });
  await expect(
    mainLandmark,
    'The public Help page should expose one main landmark named "Help guides".',
  ).toHaveCount(1);
  await expect(mainLandmark).toBeVisible();

  const topicComplementary = page.getByRole("complementary", {
    name: "Help topics",
    exact: true,
  });
  await expect(
    topicComplementary,
    'The topic sidebar should expose a complementary landmark named "Help topics".',
  ).toHaveCount(1);
  const topicNavigation = topicComplementary.getByRole("navigation", {
    name: "Help topic navigation",
    exact: true,
  });
  await expect(
    topicNavigation,
    'The sidebar should expose a navigation landmark named "Help topic navigation".',
  ).toHaveCount(1);

  await expect(
    page.getByRole("heading", { level: 1, name: "A clear path through your signal room.", exact: true }),
    "The public Help page should have its expected level-one page heading.",
  ).toHaveCount(1);
  await expect(
    mainLandmark.getByRole("heading", {
      level: 2,
      name: "What are you trying to do?",
      exact: true,
    }),
    'The main landmark should include the level-two heading "What are you trying to do?".',
  ).toHaveCount(1);

  const topicNames = [
    "First setup",
    "Monitor providers",
    "Review a change",
    "Troubleshoot sign-in",
    "Configure email",
    "Set up Slack",
    "Invite a teammate",
    "Manage billing",
    "Troubleshoot monitoring",
    "Get help",
  ];
  await expect(
    topicNavigation.getByRole("link"),
    "The Help topic navigation should contain exactly one link for each topic.",
  ).toHaveCount(topicNames.length);
  for (const [index, topicId] of helpTopics.entries()) {
    const topicLink = page.getByTestId(`link-help-topic-${topicId}`);
    await expect(
      topicLink,
      `The "${topicNames[index]}" topic link should have that exact accessible name.`,
    ).toHaveAccessibleName(topicNames[index], { exact: true });
  }

  const topicHeadingNames = [
    "First setup",
    "Monitor providers",
    "Review a detected change",
    "Troubleshoot sign-in",
    "Configure email",
    "Set up Slack",
    "Invite a teammate",
    "Manage billing",
    "Troubleshoot provider monitoring",
    "Get help",
  ];
  await expect(
    mainLandmark.getByRole("heading", { level: 3 }),
    "The main landmark should contain exactly one level-three heading per topic.",
  ).toHaveCount(topicHeadingNames.length);
  for (const headingName of topicHeadingNames) {
    await expect(
      mainLandmark.getByRole("heading", { level: 3, name: headingName, exact: true }),
      `The main landmark should contain a level-three topic heading named "${headingName}".`,
    ).toHaveCount(1);
  }
});
