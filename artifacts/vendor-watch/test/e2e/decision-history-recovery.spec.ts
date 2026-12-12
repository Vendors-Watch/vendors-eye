import { expect, test, type Locator, type Page } from "@playwright/test";

type HistoryEntry = {
  id: number;
  version: number;
  actorUserId: string;
  actorDisplayName: string;
  createdAt: string;
  beforeState: {
    ownerUserId: string | null;
    decision: string | null;
    mitigation: string | null;
    affectedServices: { id: number; name: string }[];
  };
  afterState: {
    ownerUserId: string | null;
    decision: string | null;
    mitigation: string | null;
    affectedServices: { id: number; name: string }[];
  };
};

type HistoryPage = {
  entries: HistoryEntry[];
  nextCursor: string | null;
  hasMore: boolean;
};

function entry(id: number, version: number, mitigation: string): HistoryEntry {
  return {
    id,
    version,
    actorUserId: "fixture-member",
    actorDisplayName: "Browser Tester",
    createdAt: "2026-09-01T10:00:00.000Z",
    beforeState: {
      ownerUserId: null,
      decision: null,
      mitigation: null,
      affectedServices: [],
    },
    afterState: {
      ownerUserId: "fixture-member",
      decision: "monitor",
      mitigation,
      affectedServices: [],
    },
  };
}

async function activateByKeyboard(page: Page, control: Locator, key: "Enter" | "Space" = "Enter") {
  await control.focus();
  await expect(control).toBeFocused();
  await page.keyboard.press(key);
}

test("decision history recovers after a first-page HTTP failure", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(3, 3, "Recovered first-page decision")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let firstPageFailures = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor: requestUrl.searchParams.get("cursor"),
    });

    if (firstPageFailures === 0) {
      firstPageFailures += 1;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Temporary history service failure" }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(firstPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  await expect(historySection.getByRole("heading", { name: "Decision history" })).toBeVisible();
  await expect(page.getByTestId("state-impact-history-error")).toContainText(
    "Decision history could not be loaded.",
  );
  await expect(page.getByTestId("impact-history-entry-3")).toHaveCount(0);
  expect(firstPageFailures).toBe(1);

  const retryButton = historySection.getByRole("button", { name: "Try again" });
  await retryButton.focus();
  await expect(retryButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("impact-history-entry-3")).toBeVisible();
  await expect(page.getByText("Recovered first-page decision")).toBeVisible();
  const historyHeading = historySection.getByRole("heading", { name: "Decision history" });
  await expect(historyHeading).toBeVisible();
  await expect(historyHeading).toBeFocused();
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);

  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
  ]);
});

for (const key of ["Enter", "Space"] as const) {
  test(`${key} retries keep focus on earlier-page recovery after repeated failures`, async ({ page }) => {
    const firstPage: HistoryPage = {
      entries: [entry(2, 2, "Saved recent decision")],
      nextCursor: "older-page",
      hasMore: true,
    };
    const olderPage: HistoryPage = {
      entries: [entry(1, 1, "Recovered earlier decision")],
      nextCursor: null,
      hasMore: false,
    };
    const historyRequests: { cursor: string | null }[] = [];
    let earlierPageAttempts = 0;

    await page.route("**/api/changes/42/impact/history**", async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get("cursor");
      historyRequests.push({ cursor });
      if (cursor === null) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(firstPage),
        });
        return;
      }

      earlierPageAttempts += 1;
      if (earlierPageAttempts <= 2) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Temporary history service failure" }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(olderPage),
      });
    });

    await page.goto("/test/e2e/history-export-fixture.html");
    const historySection = page.getByTestId("section-impact-history");
    const earlierEntry = page.getByTestId("impact-history-entry-1");
    const savedEntry = page.getByTestId("impact-history-entry-2");
    const loadEarlierButton = page.getByTestId("button-load-earlier-impact-history");
    await expect(savedEntry).toBeVisible();
    await activateByKeyboard(page, loadEarlierButton, key);

    const historyError = page.getByTestId("state-impact-history-error");
    const retryButton = historyError.getByRole("button", { name: "Try again" });
    await expect(historyError).toContainText("Earlier decisions could not be loaded.");
    await expect(savedEntry).toBeVisible();
    await expect(historySection.locator("li")).toHaveCount(1);
    await expect(retryButton).toBeFocused();

    await page.keyboard.press(key);
    await expect(historyError).toContainText("Earlier decisions could not be loaded.");
    await expect(savedEntry).toBeVisible();
    await expect(historySection.locator("li")).toHaveCount(1);
    await expect(retryButton).toBeEnabled();
    await expect(retryButton).toBeFocused();
    expect(earlierPageAttempts).toBe(2);

    await page.keyboard.press(key);
    await expect(earlierEntry).toBeVisible();
    await expect(earlierEntry).toBeFocused();
    await expect(savedEntry).toBeVisible();
    await expect(historySection.locator("li")).toHaveCount(2);
    await expect(historyError).toHaveCount(0);
    await expect(historySection.getByRole("status")).toHaveText("Loaded 1 earlier decision.");
    expect(historyRequests).toEqual([
      { cursor: null },
      { cursor: "older-page" },
      { cursor: "older-page" },
      { cursor: "older-page" },
    ]);
  });
}

test("decision history retries after an incomplete successful first-page response", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(3, 3, "Recovered incomplete first-page decision")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let firstPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor: requestUrl.searchParams.get("cursor"),
    });

    if (firstPageRequests === 0) {
      firstPageRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          entries: firstPage.entries,
          nextCursor: firstPage.nextCursor,
        }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(firstPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  await expect(historySection.getByRole("heading", { name: "Decision history" })).toBeVisible();
  await expect(page.getByTestId("state-impact-history-error")).toContainText(
    "Decision history could not be loaded.",
  );
  await expect(page.getByTestId("state-impact-history-empty")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-3")).toHaveCount(0);
  expect(firstPageRequests).toBe(1);

  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("impact-history-entry-3")).toBeVisible();
  await expect(page.getByText("Recovered incomplete first-page decision")).toBeVisible();
  await expect(historySection.getByRole("heading", { name: "Decision history" })).toBeVisible();
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  await expect(page.getByTestId("state-impact-history-empty")).toHaveCount(0);

  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
  ]);
});

test("decision history keeps a loaded empty state distinct from an incomplete refresh", async ({ page }) => {
  const emptyPage: HistoryPage = {
    entries: [],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let firstPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (cursor === null) {
      firstPageRequests += 1;
      if (firstPageRequests === 2) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            entries: emptyPage.entries,
            nextCursor: emptyPage.nextCursor,
          }),
        });
        return;
      }
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(emptyPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const emptyState = page.getByTestId("state-impact-history-empty");
  await expect(emptyState).toBeVisible();
  await expect(emptyState).toHaveText("No saved decisions yet.");

  await page.getByTestId("button-refresh-impact-history-fixture").click();
  const refreshError = page.getByTestId("state-impact-history-error");
  await expect(refreshError).toContainText(
    "Decision history could not be refreshed. Your loaded decisions are still available.",
  );
  await expect(refreshError).not.toContainText("Decision history could not be loaded.");
  await expect(page.getByTestId("state-impact-history-empty")).toBeVisible();

  await refreshError.getByRole("button", { name: "Refresh history" }).click();
  await expect(page.getByTestId("state-impact-history-empty")).toBeVisible();
  await expect(refreshError).toHaveCount(0);
  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
  ]);
});

test("keyboard retry returns focus to the history heading when refreshed decisions become empty", async ({ page }) => {
  const savedPage: HistoryPage = {
    entries: [entry(3, 3, "Previously saved decision")],
    nextCursor: null,
    hasMore: false,
  };
  const emptyPage: HistoryPage = {
    entries: [],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let firstPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor: requestUrl.searchParams.get("cursor"),
    });
    firstPageRequests += 1;

    if (firstPageRequests === 2) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Temporary history service failure" }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(firstPageRequests === 1 ? savedPage : emptyPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  const savedEntry = page.getByTestId("impact-history-entry-3");
  await expect(savedEntry).toBeVisible();
  await expect(page.getByText("Previously saved decision")).toBeVisible();

  await page.getByTestId("button-refresh-impact-history-fixture").click();
  const refreshError = page.getByTestId("state-impact-history-error");
  await expect(refreshError).toContainText(
    "Decision history could not be refreshed. Your loaded decisions are still available.",
  );
  await expect(savedEntry).toBeVisible();

  const retryButton = refreshError.getByRole("button", { name: "Refresh history" });
  await retryButton.focus();
  await expect(retryButton).toBeFocused();
  await page.keyboard.press("Enter");

  const emptyState = page.getByTestId("state-impact-history-empty");
  await expect(emptyState).toBeVisible();
  await expect(emptyState).toHaveText("No saved decisions yet.");
  await expect(savedEntry).toHaveCount(0);
  await expect(refreshError).toHaveCount(0);
  await expect(historySection.getByRole("heading", { name: "Decision history" })).toBeFocused();
  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
  ]);
});

test("keyboard users can reach decisions after repeated empty history pages", async ({ page }) => {
  const firstEmptyPage: HistoryPage = {
    entries: [],
    nextCursor: "empty-page-1",
    hasMore: true,
  };
  const secondEmptyPage: HistoryPage = {
    entries: [],
    nextCursor: "empty-page-2",
    hasMore: true,
  };
  const decisionPage: HistoryPage = {
    entries: [entry(1, 1, "Decision after empty pages")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { cursor: string | null }[] = [];

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    historyRequests.push({ cursor });
    const response = cursor === null
      ? firstEmptyPage
      : cursor === "empty-page-1"
        ? secondEmptyPage
        : decisionPage;

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(response),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  const emptyState = page.getByTestId("state-impact-history-empty");
  await expect(emptyState).toBeVisible();
  await expect(emptyState).toHaveText(
    "No saved decisions on this page. Load earlier decisions to check older history.",
  );

  const loadEarlierButton = page.getByTestId("button-load-earlier-impact-history");
  await expect(loadEarlierButton).toBeVisible();
  await loadEarlierButton.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => historyRequests.length).toBe(2);
  await expect(emptyState).toBeVisible();
  await expect(emptyState).toHaveText(
    "No saved decisions on this page. Load earlier decisions to check older history.",
  );
  await expect(loadEarlierButton).toBeVisible();
  await expect(loadEarlierButton).toBeFocused();
  await expect(historySection.getByRole("status")).toHaveText("Loaded 0 earlier decisions.");

  await page.keyboard.press("Enter");
  await expect.poll(() => historyRequests.length).toBe(3);
  await expect(page.getByTestId("impact-history-entry-1")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-1")).toBeFocused();
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
  expect(historyRequests).toEqual([
    { cursor: null },
    { cursor: "empty-page-1" },
    { cursor: "empty-page-2" },
  ]);
});

test("decision history keeps an empty-page warning and retry after an earlier page fails", async ({ page }) => {
  const emptyPage: HistoryPage = {
    entries: [],
    nextCursor: "empty-page",
    hasMore: true,
  };
  const olderPage: HistoryPage = {
    entries: [entry(1, 1, "Recovered decision after an empty page")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let earlierPageAttempts = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (cursor === null) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(emptyPage),
      });
      return;
    }

    earlierPageAttempts += 1;
    if (earlierPageAttempts <= 2) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Temporary history service failure" }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(olderPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  const emptyState = page.getByTestId("state-impact-history-empty");
  const emptyPageMessage =
    "No saved decisions on this page. Load earlier decisions to check older history.";
  await expect(emptyState).toBeVisible();
  await expect(emptyState).toHaveText(emptyPageMessage);

  const loadEarlierButton = page.getByTestId("button-load-earlier-impact-history");
  await loadEarlierButton.click();

  const historyError = page.getByTestId("state-impact-history-error");
  await expect(historyError).toContainText("Earlier decisions could not be loaded.");
  await expect(emptyState).toBeVisible();
  await expect(emptyState).toHaveText(emptyPageMessage);
  await expect(loadEarlierButton).toBeVisible();
  await expect(loadEarlierButton).toBeEnabled();
  expect(earlierPageAttempts).toBe(1);

  await historyError.getByRole("button", { name: "Try again" }).click();

  await expect(historyError).toContainText("Earlier decisions could not be loaded.");
  await expect(emptyState).toBeVisible();
  await expect(emptyState).toHaveText(emptyPageMessage);
  await expect(historyError.getByRole("button", { name: "Try again" })).toBeEnabled();
  await expect(loadEarlierButton).toBeVisible();
  await expect(loadEarlierButton).toBeEnabled();
  expect(earlierPageAttempts).toBe(2);
  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "empty-page" },
    { limit: "20", cursor: "empty-page" },
  ]);

  await historyError.getByRole("button", { name: "Try again" }).click();

  await expect(page.getByTestId("impact-history-entry-1")).toBeVisible();
  await expect(page.getByText("Recovered decision after an empty page")).toBeVisible();
  await expect(emptyState).toHaveCount(0);
  await expect(historyError).toHaveCount(0);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
  await expect(historySection.locator("li")).toHaveCount(1);
  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "empty-page" },
    { limit: "20", cursor: "empty-page" },
    { limit: "20", cursor: "empty-page" },
  ]);
});

test("mouse loading decisions after an empty history page does not move focus to a decision", async ({ page }) => {
  const emptyPage: HistoryPage = {
    entries: [],
    nextCursor: "empty-page",
    hasMore: true,
  };
  const decisionPage: HistoryPage = {
    entries: [entry(1, 1, "Decision after an empty page")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { cursor: string | null }[] = [];

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    historyRequests.push({ cursor });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(cursor === null ? emptyPage : decisionPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  await expect(page.getByTestId("state-impact-history-empty")).toBeVisible();
  await page.getByTestId("button-load-earlier-impact-history").click();

  const historySection = page.getByTestId("section-impact-history");
  await expect(page.getByTestId("impact-history-entry-1")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-1")).not.toBeFocused();
  await expect(historySection.getByRole("heading", { name: "Decision history" })).not.toBeFocused();
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
  expect(historyRequests).toEqual([
    { cursor: null },
    { cursor: "empty-page" },
  ]);
});

test("decision history recovers after repeated first-page connection drops", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(3, 3, "Recovered after dropped connection")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let droppedFirstPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor: requestUrl.searchParams.get("cursor"),
    });

    if (droppedFirstPageRequests < 2) {
      droppedFirstPageRequests += 1;
      await route.abort("failed");
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(firstPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  await expect(historySection.getByRole("heading", { name: "Decision history" })).toBeVisible();
  await expect(page.getByTestId("state-impact-history-error")).toContainText(
    "Decision history could not be loaded.",
  );
  await expect(page.getByTestId("state-impact-history-empty")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-3")).toHaveCount(0);
  expect(droppedFirstPageRequests).toBe(1);

  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("state-impact-history-error")).toContainText(
    "Decision history could not be loaded.",
  );
  await expect(page.getByTestId("state-impact-history-empty")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-3")).toHaveCount(0);
  expect(droppedFirstPageRequests).toBe(2);

  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("impact-history-entry-3")).toBeVisible();
  await expect(page.getByText("Recovered after dropped connection")).toBeVisible();
  await expect(historySection.getByRole("heading", { name: "Decision history" })).toBeVisible();
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  await expect(page.getByTestId("state-impact-history-empty")).toHaveCount(0);

  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
  ]);
});

test("decision history keeps loaded pages and restores keyboard focus to a recovered earlier decision", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const secondPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: "2:2",
    hasMore: true,
  };
  const finalPage: HistoryPage = {
    entries: [entry(1, 1, "Revision one")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let droppedFinalPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    const response = cursor === null
      ? firstPage
      : cursor === "4:4"
        ? secondPage
        : finalPage;

    if (cursor === "2:2" && droppedFinalPageRequests === 0) {
      droppedFinalPageRequests += 1;
      await route.abort("failed");
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(response),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  const historyStatus = historySection.getByRole("status");
  await expect(historyStatus).toHaveText("");

  await page.getByTestId("button-load-earlier-impact-history").click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historyStatus).toHaveText("Loaded 2 earlier decisions.");
  await expect(historySection.locator("li")).toHaveCount(4);

  await page.getByTestId("button-load-earlier-impact-history").click();
  await expect(page.getByTestId("state-impact-history-error")).toContainText(
    "Earlier decisions could not be loaded.",
  );
  await expect(historyStatus).toHaveText("");
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  expect(droppedFinalPageRequests).toBe(1);

  const retryButton = page.getByRole("button", { name: "Try again" });
  await retryButton.focus();
  await expect(retryButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("impact-history-entry-1")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-1")).toBeFocused();
  await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");
  await expect
    .poll(() =>
      historySection.locator("li").evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-testid")),
      ),
    )
    .toEqual([
      "impact-history-entry-5",
      "impact-history-entry-4",
      "impact-history-entry-3",
      "impact-history-entry-2",
      "impact-history-entry-1",
    ]);

  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: "2:2" },
    { limit: "20", cursor: "2:2" },
  ]);
  await expect(historySection.locator("li")).toHaveCount(5);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
});

test("keyboard loading the final decision history page focuses its first new entry", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const finalPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { cursor: string | null }[] = [];

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    historyRequests.push({ cursor });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(cursor === null ? firstPage : finalPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }

  const loadEarlierButton = page.getByTestId("button-load-earlier-impact-history");
  await loadEarlierButton.focus();
  await expect(loadEarlierButton).toBeFocused();
  await page.keyboard.press("Enter");

  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(page.getByTestId("impact-history-entry-3")).toBeFocused();
  await expect(historySection.locator("li")).toHaveCount(4);
  await expect(loadEarlierButton).toHaveCount(0);
  expect(historyRequests).toEqual([{ cursor: null }, { cursor: "4:4" }]);
});

test("mouse loading the final decision history page does not move focus to an entry", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const finalPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { cursor: string | null }[] = [];

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    historyRequests.push({ cursor });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(cursor === null ? firstPage : finalPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }

  const loadEarlierButton = page.getByTestId("button-load-earlier-impact-history");
  await loadEarlierButton.click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }

  await expect(page.getByTestId("impact-history-entry-3")).not.toBeFocused();
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
  expect(historyRequests).toEqual([{ cursor: null }, { cursor: "4:4" }]);
});

test("keyboard loading an empty final decision history page focuses the last visible entry", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const emptyFinalPage: HistoryPage = {
    entries: [],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { cursor: string | null }[] = [];

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    historyRequests.push({ cursor });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(cursor === null ? firstPage : emptyFinalPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }

  const loadEarlierButton = page.getByTestId("button-load-earlier-impact-history");
  await loadEarlierButton.focus();
  await expect(loadEarlierButton).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-4")).toBeFocused();
  await expect(historySection.locator("li")).toHaveCount(2);
  expect(historyRequests).toEqual([{ cursor: null }, { cursor: "4:4" }]);
});

test("mouse loading an empty final decision history page does not move focus into history", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const emptyFinalPage: HistoryPage = {
    entries: [],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { cursor: string | null }[] = [];

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    historyRequests.push({ cursor });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(cursor === null ? firstPage : emptyFinalPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }

  await page.getByTestId("button-load-earlier-impact-history").click();

  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-4")).not.toBeFocused();
  await expect(historySection.getByRole("heading", { name: "Decision history" })).not.toBeFocused();
  await expect(historySection.locator("li")).toHaveCount(2);
  expect(historyRequests).toEqual([{ cursor: null }, { cursor: "4:4" }]);
});

test("decision history keeps loaded decisions after a refresh failure and returns keyboard focus to history on recovery", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const secondPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let firstPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (cursor === null) {
      firstPageRequests += 1;
      if (firstPageRequests === 2) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Temporary history service failure" }),
        });
        return;
      }
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(cursor === null ? firstPage : secondPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  const historyStatus = historySection.getByRole("status");
  await expect(historyStatus).toHaveText("");
  await page.getByTestId("button-load-earlier-impact-history").click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historyStatus).toHaveText("Loaded 2 earlier decisions.");
  await expect(historySection.locator("li")).toHaveCount(4);

  await page.getByTestId("button-refresh-impact-history-fixture").click();
  const refreshError = page.getByTestId("state-impact-history-error");
  await expect(refreshError).toContainText(
    "Decision history could not be refreshed. Your loaded decisions are still available.",
  );
  await expect(refreshError).not.toContainText("Earlier decisions could not be loaded.");
  await expect(historyStatus).toHaveText("");
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);

  const retryButton = refreshError.getByRole("button", { name: "Refresh history" });
  await retryButton.focus();
  await expect(retryButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(historyStatus).toHaveText("");
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  await expect(refreshError).toHaveCount(0);
  await expect(historySection.getByRole("heading", { name: "Decision history" })).toBeFocused();
  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
  ]);
});

test("decision history keeps all saved decisions when a later page fails during refresh and retries from the first page", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const secondPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: null,
    hasMore: false,
  };
  const refreshedFirstPage: HistoryPage = {
    entries: [entry(7, 7, "Revision seven"), entry(6, 6, "Revision six")],
    nextCursor: "6:6",
    hasMore: true,
  };
  const refreshedSecondPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let laterPageRefreshFailures = 0;
  let refreshedFirstPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (cursor === null) {
      refreshedFirstPageRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(refreshedFirstPageRequests === 1 ? firstPage : refreshedFirstPage),
      });
      return;
    }

    if (cursor === "4:4") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(secondPage),
      });
      return;
    }

    if (cursor === "6:6" && laterPageRefreshFailures === 0) {
      laterPageRefreshFailures += 1;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Temporary later history page failure" }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(refreshedSecondPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await page.getByTestId("button-load-earlier-impact-history").click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);

  await page.getByTestId("button-refresh-impact-history-fixture").click();
  const refreshError = page.getByTestId("state-impact-history-error");
  await expect(refreshError).toContainText(
    "Decision history could not be refreshed. Your loaded decisions are still available.",
  );
  await expect(refreshError).not.toContainText("Earlier decisions could not be loaded.");
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  expect(laterPageRefreshFailures).toBe(1);

  await refreshError.getByRole("button", { name: "Refresh history" }).click();
  for (const id of [7, 6, 5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toHaveCount(0);
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  await expect(refreshError).toHaveCount(0);
  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: null },
    { limit: "20", cursor: "6:6" },
    { limit: "20", cursor: null },
    { limit: "20", cursor: "6:6" },
  ]);
});

test("decision history keeps loaded decisions after a malformed successful refresh and retries from the first page", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const secondPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let firstPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (cursor === null) {
      firstPageRequests += 1;
      if (firstPageRequests === 2) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: '{"entries":',
        });
        return;
      }
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(cursor === null ? firstPage : secondPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await page.getByTestId("button-load-earlier-impact-history").click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);

  await page.getByTestId("button-refresh-impact-history-fixture").click();
  const refreshError = page.getByTestId("state-impact-history-error");
  await expect(refreshError).toContainText(
    "Decision history could not be refreshed. Your loaded decisions are still available.",
  );
  await expect(refreshError).not.toContainText("Earlier decisions could not be loaded.");
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);

  await refreshError.getByRole("button", { name: "Refresh history" }).click();
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  await expect(refreshError).toHaveCount(0);
  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
  ]);
});

test("decision history keeps loaded decisions after an incomplete successful refresh and retries from the first page", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const secondPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let firstPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (cursor === null) {
      firstPageRequests += 1;
      if (firstPageRequests === 2) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ entries: firstPage.entries, nextCursor: firstPage.nextCursor }),
        });
        return;
      }
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(cursor === null ? firstPage : secondPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await page.getByTestId("button-load-earlier-impact-history").click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);

  await page.getByTestId("button-refresh-impact-history-fixture").click();
  const refreshError = page.getByTestId("state-impact-history-error");
  await expect(refreshError).toContainText(
    "Decision history could not be refreshed. Your loaded decisions are still available.",
  );
  await expect(refreshError).not.toContainText("Earlier decisions could not be loaded.");
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);

  await refreshError.getByRole("button", { name: "Refresh history" }).click();
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  await expect(refreshError).toHaveCount(0);
  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
  ]);
});

test("decision history keeps loaded decisions after a refresh connection drop and retries from the first page", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const secondPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let firstPageRequests = 0;
  let droppedRefreshRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (cursor === null) {
      firstPageRequests += 1;
      if (firstPageRequests === 2) {
        droppedRefreshRequests += 1;
        await route.abort("failed");
        return;
      }
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(cursor === null ? firstPage : secondPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await page.getByTestId("button-load-earlier-impact-history").click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);

  await page.getByTestId("button-refresh-impact-history-fixture").click();
  const refreshError = page.getByTestId("state-impact-history-error");
  await expect(refreshError).toContainText(
    "Decision history could not be refreshed. Your loaded decisions are still available.",
  );
  await expect(refreshError).not.toContainText("Earlier decisions could not be loaded.");
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  expect(droppedRefreshRequests).toBe(1);

  await refreshError.getByRole("button", { name: "Refresh history" }).click();
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  await expect(refreshError).toHaveCount(0);
  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: null },
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
  ]);
});

test("decision history follows refreshed page boundaries without duplicates or stale pages", async ({ page }) => {
  const initialPages: Record<string, HistoryPage> = {
    first: {
      entries: [entry(8, 8, "Initial revision eight"), entry(7, 7, "Initial revision seven")],
      nextCursor: "7:7",
      hasMore: true,
    },
    "7:7": {
      entries: [entry(6, 6, "Initial revision six"), entry(5, 5, "Initial revision five")],
      nextCursor: "5:5",
      hasMore: true,
    },
    "5:5": {
      entries: [entry(4, 4, "Initial revision four"), entry(3, 3, "Initial revision three")],
      nextCursor: null,
      hasMore: false,
    },
  };
  const refreshedPages: Record<string, HistoryPage> = {
    first: {
      entries: [entry(9, 9, "Refreshed revision nine"), entry(8, 8, "Refreshed revision eight")],
      nextCursor: "8:8",
      hasMore: true,
    },
    "8:8": {
      entries: [entry(7, 7, "Refreshed revision seven"), entry(6, 6, "Refreshed revision six")],
      nextCursor: "6:6",
      hasMore: true,
    },
    "6:6": {
      entries: [entry(5, 5, "Refreshed revision five"), entry(4, 4, "Refreshed revision four")],
      nextCursor: "4:4",
      hasMore: true,
    },
    "4:4": {
      entries: [entry(3, 3, "Refreshed revision three")],
      nextCursor: null,
      hasMore: false,
    },
  };
  const shortenedPages: Record<string, HistoryPage> = {
    first: {
      entries: [entry(11, 11, "Latest revision eleven"), entry(10, 10, "Latest revision ten")],
      nextCursor: null,
      hasMore: false,
    },
  };
  const historyRequests: { cursor: string | null }[] = [];
  let refreshVersion: "initial" | "shifted" | "shortened" = "initial";

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({ cursor });

    const pages = refreshVersion === "initial"
      ? initialPages
      : refreshVersion === "shifted"
        ? refreshedPages
        : shortenedPages;
    const response = pages[cursor ?? "first"];
    if (!response) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: `Unexpected cursor for ${refreshVersion} history: ${cursor}` }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(response),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  await expect(page.getByTestId("button-load-earlier-impact-history")).toBeVisible();
  for (const id of [8, 7]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }

  await page.getByTestId("button-load-earlier-impact-history").click();
  for (const id of [6, 5]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await page.getByTestId("button-load-earlier-impact-history").click();
  for (const id of [4, 3]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(6);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);

  refreshVersion = "shifted";
  await page.getByTestId("button-refresh-impact-history-fixture").click();
  await expect
    .poll(() =>
      historySection.locator("li").evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-testid")),
      ),
    )
    .toEqual([
      "impact-history-entry-9",
      "impact-history-entry-8",
      "impact-history-entry-7",
      "impact-history-entry-6",
      "impact-history-entry-5",
      "impact-history-entry-4",
    ]);
  await expect(historySection.locator("li")).toHaveCount(6);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toBeVisible();

  await page.getByTestId("button-load-earlier-impact-history").click();
  await expect(page.getByTestId("impact-history-entry-3")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(7);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);

  refreshVersion = "shortened";
  await page.getByTestId("button-refresh-impact-history-fixture").click();
  await expect
    .poll(() =>
      historySection.locator("li").evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-testid")),
      ),
    )
    .toEqual([
      "impact-history-entry-11",
      "impact-history-entry-10",
    ]);
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);

  expect(historyRequests).toEqual([
    { cursor: null },
    { cursor: "7:7" },
    { cursor: "5:5" },
    { cursor: null },
    { cursor: "8:8" },
    { cursor: "6:6" },
    { cursor: "4:4" },
    { cursor: null },
  ]);
});

test("decision history keeps its cursor and loaded entries after browser network failures", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const olderPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let abortedOlderPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (!cursor) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(firstPage),
      });
      return;
    }

    if (abortedOlderPageRequests < 2) {
      abortedOlderPageRequests += 1;
      await route.abort("failed");
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(olderPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(page.getByTestId("button-load-earlier-impact-history")).toBeVisible();

  await page.getByTestId("button-load-earlier-impact-history").click();
  await expect(page.getByTestId("state-impact-history-error")).toContainText(
    "Earlier decisions could not be loaded.",
  );
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(2);

  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("state-impact-history-error")).toContainText(
    "Earlier decisions could not be loaded.",
  );
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(2);
  expect(abortedOlderPageRequests).toBe(2);

  await page.getByRole("button", { name: "Try again" }).click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect
    .poll(() =>
      historySection.locator("li").evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-testid")),
      ),
    )
    .toEqual([
      "impact-history-entry-5",
      "impact-history-entry-4",
      "impact-history-entry-3",
      "impact-history-entry-2",
    ]);

  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: "4:4" },
  ]);
  await expect(historySection.locator("li")).toHaveCount(4);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
});

test("decision history keeps loaded entries when an earlier page is incomplete and retries the same cursor", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const olderPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let incompleteOlderPageRequests = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (cursor === null) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(firstPage),
      });
      return;
    }

    if (incompleteOlderPageRequests === 0) {
      incompleteOlderPageRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ entries: olderPage.entries, nextCursor: olderPage.nextCursor }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(olderPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }

  await page.getByTestId("button-load-earlier-impact-history").click();
  const historyError = page.getByTestId("state-impact-history-error");
  await expect(historyError).toContainText("Earlier decisions could not be loaded.");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(page.getByTestId("impact-history-entry-3")).toHaveCount(0);

  await page.getByRole("button", { name: "Try again" }).click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect
    .poll(() =>
      historySection.locator("li").evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-testid")),
      ),
    )
    .toEqual([
      "impact-history-entry-5",
      "impact-history-entry-4",
      "impact-history-entry-3",
      "impact-history-entry-2",
    ]);

  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: "4:4" },
  ]);
  await expect(historySection.locator("li")).toHaveCount(4);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
});

test("decision history preserves loaded pages through repeated later-page failures", async ({ page }) => {
  const firstPage: HistoryPage = {
    entries: [entry(5, 5, "Revision five"), entry(4, 4, "Revision four")],
    nextCursor: "4:4",
    hasMore: true,
  };
  const secondPage: HistoryPage = {
    entries: [entry(3, 3, "Revision three"), entry(2, 2, "Revision two")],
    nextCursor: "2:2",
    hasMore: true,
  };
  const thirdPage: HistoryPage = {
    entries: [entry(1, 1, "Revision one")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { limit: string | null; cursor: string | null }[] = [];
  let olderPageFailures = 0;

  await page.route("**/api/changes/42/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({
      limit: requestUrl.searchParams.get("limit"),
      cursor,
    });

    if (!cursor) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(firstPage),
      });
      return;
    }

    if (cursor === "4:4") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(secondPage),
      });
      return;
    }

    if (olderPageFailures < 2) {
      olderPageFailures += 1;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Temporary history service failure" }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(thirdPage),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  for (const id of [5, 4]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }

  await page.getByTestId("button-load-earlier-impact-history").click();
  for (const id of [3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);

  await page.getByTestId("button-load-earlier-impact-history").click();
  await expect(page.getByTestId("state-impact-history-error")).toContainText(
    "Earlier decisions could not be loaded.",
  );
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  expect(olderPageFailures).toBe(1);

  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("state-impact-history-error")).toContainText(
    "Earlier decisions could not be loaded.",
  );
  for (const id of [5, 4, 3, 2]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(4);
  expect(olderPageFailures).toBe(2);

  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("impact-history-entry-1")).toBeVisible();

  await expect
    .poll(() =>
      historySection.locator("li").evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-testid")),
      ),
    )
    .toEqual([
      "impact-history-entry-5",
      "impact-history-entry-4",
      "impact-history-entry-3",
      "impact-history-entry-2",
      "impact-history-entry-1",
    ]);

  expect(historyRequests).toEqual([
    { limit: "20", cursor: null },
    { limit: "20", cursor: "4:4" },
    { limit: "20", cursor: "2:2" },
    { limit: "20", cursor: "2:2" },
    { limit: "20", cursor: "2:2" },
  ]);
  await expect(historySection.locator("li")).toHaveCount(5);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
});

test("decision history switches assessments without carrying entries or cursors forward", async ({ page }) => {
  const firstAssessmentPages: Record<string, HistoryPage> = {
    first: {
      entries: [entry(42, 42, "Assessment 42 first page")],
      nextCursor: "assessment-42:page-2",
      hasMore: true,
    },
    "assessment-42:page-2": {
      entries: [entry(41, 41, "Assessment 42 second page"), entry(40, 40, "Assessment 42 third decision")],
      nextCursor: "assessment-42:page-3",
      hasMore: true,
    },
  };
  const secondAssessmentPages: Record<string, HistoryPage> = {
    first: {
      entries: [entry(84, 84, "Assessment 84 first page")],
      nextCursor: "assessment-84:page-2",
      hasMore: true,
    },
    "assessment-84:page-2": {
      entries: [entry(83, 83, "Assessment 84 second page")],
      nextCursor: null,
      hasMore: false,
    },
  };
  const historyRequests: { changeId: string; cursor: string | null }[] = [];

  await page.route("**/api/changes/84/impact", async (route) => {
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        changeId: 84,
        candidateServices: [{
          id: 1,
          name: "Assessment 84 fixture service",
          description: null,
          vendorIds: [],
          createdAt: now,
          updatedAt: now,
        }],
        affectedServiceIds: [],
        ownerUserId: null,
        decision: null,
        mitigation: null,
        updatedAt: null,
        updatedBy: null,
        version: 0,
      }),
    });
  });

  await page.route("**/api/changes/*/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const changeId = requestUrl.pathname.match(/\/changes\/(\d+)\/impact\/history/)?.[1];
    if (!changeId) throw new Error(`Unexpected history request: ${requestUrl.pathname}`);
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({ changeId, cursor });

    if (changeId === "84" && cursor === null) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    const pages = changeId === "42" ? firstAssessmentPages : secondAssessmentPages;
    const response = pages[cursor ?? "first"];
    if (!response) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: `Unexpected cursor: ${cursor}` }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(response),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  const historyStatus = historySection.getByRole("status");

  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await page.getByTestId("button-load-earlier-impact-history").click();
  await expect(page.getByTestId("impact-history-entry-41")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-40")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(3);
  await expect(historyStatus).toHaveText("Loaded 2 earlier decisions.");

  await page.getByTestId("button-history-assessment-84").click();
  await expect(page.getByTestId("state-impact-history-loading")).toBeVisible();
  await expect(historyStatus).toHaveText("");
  await expect(page.getByTestId("impact-history-entry-42")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-41")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-40")).toHaveCount(0);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);

  await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(1);
  await expect(page.getByTestId("button-load-earlier-impact-history")).toBeVisible();
  await page.getByTestId("button-load-earlier-impact-history").click();
  await expect(page.getByTestId("impact-history-entry-83")).toBeVisible();
  await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");

  await page.getByTestId("button-history-assessment-42").click();
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-41")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-40")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(3);
  await expect(historyStatus).toHaveText("");

  expect(historyRequests).toEqual([
    { changeId: "42", cursor: null },
    { changeId: "42", cursor: "assessment-42:page-2" },
    { changeId: "84", cursor: null },
    { changeId: "84", cursor: "assessment-84:page-2" },
    { changeId: "42", cursor: null },
    { changeId: "42", cursor: "assessment-42:page-2" },
  ]);
  await expect(historySection.locator("li")).toHaveCount(3);
});

test("Space-key refresh retries keep saved decisions and restore keyboard focus", async ({ page }) => {
  const assessment42FirstPage: HistoryPage = {
    entries: [entry(42, 42, "Saved assessment 42 first-page decision")],
    nextCursor: "assessment-42:page-2",
    hasMore: true,
  };
  const assessment42EarlierPage: HistoryPage = {
    entries: [entry(41, 41, "Saved assessment 42 earlier decision")],
    nextCursor: null,
    hasMore: false,
  };
  const assessment84FirstPage: HistoryPage = {
    entries: [entry(84, 84, "Assessment 84 first-page decision")],
    nextCursor: "assessment-84:page-2",
    hasMore: true,
  };
  const assessment84EarlierPage: HistoryPage = {
    entries: [entry(83, 83, "Assessment 84 earlier decision")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { changeId: string; cursor: string | null }[] = [];
  let assessment42FirstPageAttempts = 0;
  let resolveRefreshStarted!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {
    resolveRefreshStarted = resolve;
  });
  let releaseRefreshFailure!: () => void;
  const refreshFailureRelease = new Promise<void>((resolve) => {
    releaseRefreshFailure = resolve;
  });
  let resolveRefreshFailureDelivered!: () => void;
  const refreshFailureDelivered = new Promise<void>((resolve) => {
    resolveRefreshFailureDelivered = resolve;
  });

  await page.route("**/api/changes/84/impact", async (route) => {
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        changeId: 84,
        candidateServices: [{
          id: 1,
          name: "Assessment 84 fixture service",
          description: null,
          vendorIds: [],
          createdAt: now,
          updatedAt: now,
        }],
        affectedServiceIds: [],
        ownerUserId: null,
        decision: null,
        mitigation: null,
        updatedAt: null,
        updatedBy: null,
        version: 0,
      }),
    });
  });

  await page.route("**/api/changes/*/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const changeId = requestUrl.pathname.match(/\/changes\/(\d+)\/impact\/history/)?.[1];
    if (!changeId) throw new Error(`Unexpected history request: ${requestUrl.pathname}`);
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({ changeId, cursor });

    if (changeId === "42" && cursor === null) {
      assessment42FirstPageAttempts += 1;
      if (assessment42FirstPageAttempts === 2) {
        resolveRefreshStarted();
        await refreshFailureRelease;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Temporary history service failure" }),
        });
        resolveRefreshFailureDelivered();
        return;
      }
      if (assessment42FirstPageAttempts === 3) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Temporary history service failure" }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(assessment42FirstPage),
      });
      return;
    }

    const response = changeId === "42"
      ? assessment42EarlierPage
      : cursor === null ? assessment84FirstPage : assessment84EarlierPage;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(response),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  const historyStatus = historySection.getByRole("status");
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await page.getByTestId("button-load-earlier-impact-history").click();
  await expect(page.getByTestId("impact-history-entry-41")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");

  await activateByKeyboard(page, page.getByTestId("button-refresh-impact-history-fixture"), "Space");
  await refreshStarted;
  await page.getByTestId("button-history-assessment-84").click();
  await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
  await page.getByTestId("button-load-earlier-impact-history").click();
  await expect(page.getByTestId("impact-history-entry-83")).toBeVisible();
  await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");

  const failedRefreshResponse = page.waitForResponse((response) => {
    const responseUrl = new URL(response.url());
    return responseUrl.pathname === "/api/changes/42/impact/history"
      && responseUrl.searchParams.get("cursor") === null
      && response.status() === 503;
  });
  releaseRefreshFailure();
  const deliveredFailure = await failedRefreshResponse;
  await Promise.all([refreshFailureDelivered, deliveredFailure.finished()]);

  await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-83")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  expect(assessment42FirstPageAttempts).toBe(2);

  await page.getByTestId("button-history-assessment-42").click();
  const refreshError = page.getByTestId("state-impact-history-error");
  await expect(refreshError).toContainText(
    "Decision history could not be refreshed. Your loaded decisions are still available.",
  );
  await expect(refreshError).not.toContainText("Decision history could not be loaded.");
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-41")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(historySection.locator("li")).toHaveCount(2);
  expect(assessment42FirstPageAttempts).toBe(2);

  const retryButton = refreshError.getByRole("button", { name: "Refresh history" });
  const repeatedFailure = page.waitForResponse((response) => {
    const responseUrl = new URL(response.url());
    return responseUrl.pathname === "/api/changes/42/impact/history"
      && responseUrl.searchParams.get("cursor") === null
      && response.status() === 503;
  });
  await activateByKeyboard(page, retryButton, "Space");
  const repeatedFailureResponse = await repeatedFailure;
  await repeatedFailureResponse.finished();
  await expect(refreshError).toContainText(
    "Decision history could not be refreshed. Your loaded decisions are still available.",
  );
  await expect(refreshError).not.toContainText("Earlier decisions could not be loaded.");
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-41")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(retryButton).toBeFocused();
  expect(assessment42FirstPageAttempts).toBe(3);

  await activateByKeyboard(page, retryButton, "Space");
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-41")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  await expect(historySection.getByRole("heading", { name: "Decision history" })).toBeFocused();
  await expect(page.getByTestId("impact-history-entry-42")).not.toBeFocused();
  await expect(page.getByTestId("impact-history-entry-41")).not.toBeFocused();
  expect(assessment42FirstPageAttempts).toBe(4);
  expect(historyRequests).toEqual([
    { changeId: "42", cursor: null },
    { changeId: "42", cursor: "assessment-42:page-2" },
    { changeId: "42", cursor: null },
    { changeId: "84", cursor: null },
    { changeId: "84", cursor: "assessment-84:page-2" },
    { changeId: "42", cursor: null },
    { changeId: "42", cursor: null },
    { changeId: "42", cursor: "assessment-42:page-2" },
  ]);
});

test("a late history page remains available when returning to its original assessment", async ({ page }) => {
  const firstAssessmentPage: HistoryPage = {
    entries: [entry(42, 42, "Assessment 42 first page")],
    nextCursor: "assessment-42:page-2",
    hasMore: true,
  };
  const lateFirstAssessmentPage: HistoryPage = {
    entries: [entry(41, 41, "Late assessment 42 decision")],
    nextCursor: "assessment-42:page-3",
    hasMore: true,
  };
  const finalFirstAssessmentPage: HistoryPage = {
    entries: [entry(40, 40, "Assessment 42 final decision")],
    nextCursor: null,
    hasMore: false,
  };
  const secondAssessmentPage: HistoryPage = {
    entries: [entry(84, 84, "Assessment 84 first page")],
    nextCursor: "assessment-84:page-2",
    hasMore: true,
  };
  const secondAssessmentEarlierPage: HistoryPage = {
    entries: [entry(83, 83, "Assessment 84 second page"), entry(82, 82, "Assessment 84 third decision")],
    nextCursor: "assessment-84:page-3",
    hasMore: true,
  };
  const historyRequests: { changeId: string; cursor: string | null }[] = [];
  let latePageWasBlocked = false;
  let resolveLatePageStarted!: () => void;
  const latePageStarted = new Promise<void>((resolve) => {
    resolveLatePageStarted = resolve;
  });
  let releaseLatePage!: () => void;
  const latePageRelease = new Promise<void>((resolve) => {
    releaseLatePage = resolve;
  });
  let resolveLatePageDelivered!: () => void;
  const latePageDelivered = new Promise<void>((resolve) => {
    resolveLatePageDelivered = resolve;
  });

  await page.route("**/api/changes/84/impact", async (route) => {
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        changeId: 84,
        candidateServices: [{
          id: 1,
          name: "Assessment 84 fixture service",
          description: null,
          vendorIds: [],
          createdAt: now,
          updatedAt: now,
        }],
        affectedServiceIds: [],
        ownerUserId: null,
        decision: null,
        mitigation: null,
        updatedAt: null,
        updatedBy: null,
        version: 0,
      }),
    });
  });

  await page.route("**/api/changes/*/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const changeId = requestUrl.pathname.match(/\/changes\/(\d+)\/impact\/history/)?.[1];
    if (!changeId) throw new Error(`Unexpected history request: ${requestUrl.pathname}`);
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({ changeId, cursor });

    if (changeId === "42" && cursor === "assessment-42:page-2" && !latePageWasBlocked) {
      latePageWasBlocked = true;
      resolveLatePageStarted();
      await latePageRelease;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(lateFirstAssessmentPage),
      });
      resolveLatePageDelivered();
      return;
    }

    const response = changeId === "42"
      ? cursor === null
        ? firstAssessmentPage
        : cursor === "assessment-42:page-3"
          ? finalFirstAssessmentPage
          : lateFirstAssessmentPage
      : cursor === null
        ? secondAssessmentPage
        : secondAssessmentEarlierPage;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(response),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();

  const firstAssessmentLoadEarlier = page.getByTestId("button-load-earlier-impact-history");
  await activateByKeyboard(page, firstAssessmentLoadEarlier);
  await latePageStarted;

  await activateByKeyboard(page, page.getByTestId("button-history-assessment-84"));
  await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(1);
  await expect(page.getByTestId("impact-history-entry-42")).toHaveCount(0);

  const selectedAssessmentLoadEarlier = page.getByTestId("button-load-earlier-impact-history");
  const historyStatus = historySection.getByRole("status");
  await expect(historyStatus).toHaveText("");
  await activateByKeyboard(page, selectedAssessmentLoadEarlier);
  for (const id of [83, 82]) {
    await expect(page.getByTestId(`impact-history-entry-${id}`)).toBeVisible();
  }
  await expect(historySection.locator("li")).toHaveCount(3);
  await expect(historyStatus).toHaveText("Loaded 2 earlier decisions.");
  await expect(selectedAssessmentLoadEarlier).toBeFocused();

  await activateByKeyboard(page, page.getByTestId("button-history-assessment-42"));
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-41")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-83")).toHaveCount(0);
  await expect(historySection.locator("li")).toHaveCount(1);
  await expect(historyStatus).toHaveText("");
  const pendingAssessment42LoadEarlier = page.getByTestId("button-load-earlier-impact-history");
  await expect(pendingAssessment42LoadEarlier).toBeDisabled();
  await expect(pendingAssessment42LoadEarlier).toContainText("Loading earlier decisions…");
  expect(historyRequests.filter(({ changeId, cursor }) =>
    changeId === "42" && cursor === "assessment-42:page-2",
  )).toHaveLength(1);

  releaseLatePage();
  await latePageDelivered;

  await expect(page.getByTestId("impact-history-entry-41")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-83")).toHaveCount(0);
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");
  await expect(page.getByTestId("impact-history-entry-42")).toHaveCount(1);
  await expect(page.getByTestId("impact-history-entry-41")).toHaveCount(1);
  await expect(page.getByTestId("button-history-assessment-42")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("button-load-earlier-impact-history")).toBeVisible();
  await expect(page.getByTestId("button-load-earlier-impact-history")).toBeFocused();
  await expect(page.getByTestId("impact-history-entry-83")).toHaveCount(0);

  await activateByKeyboard(page, page.getByTestId("button-load-earlier-impact-history"));
  await expect(page.getByTestId("impact-history-entry-40")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(3);
  await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");
  await expect(page.getByTestId("button-load-earlier-impact-history")).toHaveCount(0);
  expect(historyRequests).toEqual([
    { changeId: "42", cursor: null },
    { changeId: "42", cursor: "assessment-42:page-2" },
    { changeId: "84", cursor: null },
    { changeId: "84", cursor: "assessment-84:page-2" },
    { changeId: "42", cursor: "assessment-42:page-3" },
  ]);
});

test("a late failed history page keeps its error and retry cursor with its original assessment", async ({ page }) => {
  const firstAssessmentPage: HistoryPage = {
    entries: [entry(42, 42, "Assessment 42 first page")],
    nextCursor: "assessment-42:page-2",
    hasMore: true,
  };
  const recoveredFirstAssessmentPage: HistoryPage = {
    entries: [entry(41, 41, "Recovered assessment 42 earlier decision")],
    nextCursor: null,
    hasMore: false,
  };
  const secondAssessmentPage: HistoryPage = {
    entries: [entry(84, 84, "Assessment 84 first page")],
    nextCursor: "assessment-84:page-2",
    hasMore: true,
  };
  const secondAssessmentEarlierPage: HistoryPage = {
    entries: [entry(83, 83, "Assessment 84 earlier decision")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { changeId: string; cursor: string | null }[] = [];
  let failedPageWasBlocked = false;
  let resolveFailedPageStarted!: () => void;
  const failedPageStarted = new Promise<void>((resolve) => {
    resolveFailedPageStarted = resolve;
  });
  let releaseFailedPage!: () => void;
  const failedPageRelease = new Promise<void>((resolve) => {
    releaseFailedPage = resolve;
  });
  let resolveFailedPageDelivered!: () => void;
  const failedPageDelivered = new Promise<void>((resolve) => {
    resolveFailedPageDelivered = resolve;
  });

  await page.route("**/api/changes/84/impact", async (route) => {
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        changeId: 84,
        candidateServices: [{
          id: 1,
          name: "Assessment 84 fixture service",
          description: null,
          vendorIds: [],
          createdAt: now,
          updatedAt: now,
        }],
        affectedServiceIds: [],
        ownerUserId: null,
        decision: null,
        mitigation: null,
        updatedAt: null,
        updatedBy: null,
        version: 0,
      }),
    });
  });

  await page.route("**/api/changes/*/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const changeId = requestUrl.pathname.match(/\/changes\/(\d+)\/impact\/history/)?.[1];
    if (!changeId) throw new Error(`Unexpected history request: ${requestUrl.pathname}`);
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({ changeId, cursor });

    if (changeId === "42" && cursor === "assessment-42:page-2" && !failedPageWasBlocked) {
      failedPageWasBlocked = true;
      resolveFailedPageStarted();
      await failedPageRelease;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Temporary history service failure" }),
      });
      resolveFailedPageDelivered();
      return;
    }

    const response = changeId === "42"
      ? cursor === null
        ? firstAssessmentPage
        : recoveredFirstAssessmentPage
      : cursor === null
        ? secondAssessmentPage
        : secondAssessmentEarlierPage;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(response),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  const historySection = page.getByTestId("section-impact-history");
  const historyStatus = historySection.getByRole("status");
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();

  await activateByKeyboard(page, page.getByTestId("button-load-earlier-impact-history"));
  await failedPageStarted;

  await activateByKeyboard(page, page.getByTestId("button-history-assessment-84"));
  await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(1);
  await expect(page.getByTestId("impact-history-entry-42")).toHaveCount(0);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);

  await activateByKeyboard(page, page.getByTestId("button-load-earlier-impact-history"));
  await expect(page.getByTestId("impact-history-entry-83")).toBeVisible();
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");

  await activateByKeyboard(page, page.getByTestId("button-history-assessment-42"));
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-83")).toHaveCount(0);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  await expect(historySection.locator("li")).toHaveCount(1);
  await expect(historyStatus).toHaveText("");
  const pendingAssessment42LoadEarlier = page.getByTestId("button-load-earlier-impact-history");
  await expect(pendingAssessment42LoadEarlier).toBeDisabled();
  await expect(pendingAssessment42LoadEarlier).toContainText("Loading earlier decisions…");
  expect(historyRequests.filter(({ changeId, cursor }) =>
    changeId === "42" && cursor === "assessment-42:page-2",
  )).toHaveLength(1);

  const failedPageResponse = page.waitForResponse((response) => {
    const responseUrl = new URL(response.url());
    return responseUrl.pathname === "/api/changes/42/impact/history"
      && responseUrl.searchParams.get("cursor") === "assessment-42:page-2"
      && response.status() === 503;
  });
  releaseFailedPage();
  const deliveredFailure = await failedPageResponse;
  await Promise.all([failedPageDelivered, deliveredFailure.finished()]);
  await page.waitForTimeout(0);
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-83")).toHaveCount(0);
  const earlierPageError = page.getByTestId("state-impact-history-error");
  await expect(earlierPageError).toContainText("Earlier decisions could not be loaded.");
  await expect(earlierPageError).not.toContainText("Decision history could not be loaded.");
  await expect(page.getByTestId("button-history-assessment-42")).toBeFocused();
  await expect(historySection.locator("li")).toHaveCount(1);
  await expect(historyStatus).toHaveText("");
  expect(historyRequests.filter(({ changeId, cursor }) =>
    changeId === "42" && cursor === "assessment-42:page-2",
  )).toHaveLength(1);

  await activateByKeyboard(page, page.getByTestId("button-history-assessment-84"));
  await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-83")).toBeVisible();
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(historyStatus).toHaveText("");

  await activateByKeyboard(page, page.getByTestId("button-history-assessment-42"));
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-83")).toHaveCount(0);
  await expect(earlierPageError).toContainText("Earlier decisions could not be loaded.");
  await expect(historyStatus).toHaveText("");
  expect(historyRequests.filter(({ changeId, cursor }) =>
    changeId === "42" && cursor === "assessment-42:page-2",
  )).toHaveLength(1);

  const retryButton = earlierPageError.getByRole("button", { name: "Try again" });
  const assessment42Button = page.getByTestId("button-history-assessment-42");
  await assessment42Button.focus();
  await expect(assessment42Button).toBeFocused();
  for (let tabPress = 0; tabPress < 60; tabPress += 1) {
    await page.keyboard.press("Tab");
    if (await retryButton.evaluate((button) => button === document.activeElement)) break;
  }
  await expect(retryButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("impact-history-entry-41")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-41")).toBeFocused();
  await expect(historySection.locator("li")).toHaveCount(2);
  await expect(historySection.locator('[data-testid="impact-history-entry-41"]')).toHaveCount(1);
  await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  expect(historyRequests).toEqual([
    { changeId: "42", cursor: null },
    { changeId: "42", cursor: "assessment-42:page-2" },
    { changeId: "84", cursor: null },
    { changeId: "84", cursor: "assessment-84:page-2" },
    { changeId: "84", cursor: null },
    { changeId: "84", cursor: "assessment-84:page-2" },
    { changeId: "42", cursor: "assessment-42:page-2" },
  ]);
});

for (const failureKind of ["HTTP failure", "invalid successful response"] as const) {
  test(`a late first-page ${failureKind} stays with its original assessment`, async ({ page }) => {
    const assessment42Recovered: HistoryPage = {
      entries: [entry(42, 42, "Recovered assessment 42 first page")],
      nextCursor: null,
      hasMore: false,
    };
    const assessment84FirstPage: HistoryPage = {
      entries: [entry(84, 84, "Assessment 84 first page")],
      nextCursor: "assessment-84:page-2",
      hasMore: true,
    };
    const assessment84EarlierPage: HistoryPage = {
      entries: [entry(83, 83, "Assessment 84 earlier decision")],
      nextCursor: null,
      hasMore: false,
    };
    const historyRequests: { changeId: string; cursor: string | null }[] = [];
    let assessment42FirstPageAttempts = 0;
    let resolveFirstPageStarted!: () => void;
    const firstPageStarted = new Promise<void>((resolve) => {
      resolveFirstPageStarted = resolve;
    });
    let releaseFirstPageFailure!: () => void;
    const firstPageFailureRelease = new Promise<void>((resolve) => {
      releaseFirstPageFailure = resolve;
    });
    let resolveFirstPageFailureDelivered!: () => void;
    const firstPageFailureDelivered = new Promise<void>((resolve) => {
      resolveFirstPageFailureDelivered = resolve;
    });

    await page.route("**/api/changes/84/impact", async (route) => {
      const now = new Date().toISOString();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          changeId: 84,
          candidateServices: [{
            id: 1,
            name: "Assessment 84 fixture service",
            description: null,
            vendorIds: [],
            createdAt: now,
            updatedAt: now,
          }],
          affectedServiceIds: [],
          ownerUserId: null,
          decision: null,
          mitigation: null,
          updatedAt: null,
          updatedBy: null,
          version: 0,
        }),
      });
    });

    await page.route("**/api/changes/*/impact/history**", async (route) => {
      const requestUrl = new URL(route.request().url());
      const changeId = requestUrl.pathname.match(/\/changes\/(\d+)\/impact\/history/)?.[1];
      if (!changeId) throw new Error(`Unexpected history request: ${requestUrl.pathname}`);
      const cursor = requestUrl.searchParams.get("cursor");
      historyRequests.push({ changeId, cursor });

      if (changeId === "42" && cursor === null) {
        assessment42FirstPageAttempts += 1;
        if (assessment42FirstPageAttempts === 1) {
          resolveFirstPageStarted();
          await firstPageFailureRelease;
          await route.fulfill(failureKind === "HTTP failure"
            ? {
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ error: "Temporary history service failure" }),
            }
            : {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ entries: assessment42Recovered.entries }),
            });
          resolveFirstPageFailureDelivered();
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(assessment42Recovered),
        });
        return;
      }

      const response = changeId === "84"
        ? cursor === null ? assessment84FirstPage : assessment84EarlierPage
        : assessment42Recovered;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(response),
      });
    });

    await page.goto("/test/e2e/history-export-fixture.html");
    await firstPageStarted;
    await page.getByTestId("button-history-assessment-84").click();

    const historySection = page.getByTestId("section-impact-history");
    const historyStatus = historySection.getByRole("status");
    await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
    await page.getByTestId("button-load-earlier-impact-history").click();
    await expect(page.getByTestId("impact-history-entry-83")).toBeVisible();
    await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");

    const failedFirstPageResponse = page.waitForResponse((response) => {
      const responseUrl = new URL(response.url());
      return responseUrl.pathname === "/api/changes/42/impact/history"
        && responseUrl.searchParams.get("cursor") === null
        && response.status() === (failureKind === "HTTP failure" ? 503 : 200);
    });
    releaseFirstPageFailure();
    const deliveredFailure = await failedFirstPageResponse;
    await Promise.all([firstPageFailureDelivered, deliveredFailure.finished()]);

    await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
    await expect(page.getByTestId("impact-history-entry-83")).toBeVisible();
    await expect(historySection.locator("li")).toHaveCount(2);
    await expect(historyStatus).toHaveText("Loaded 1 earlier decision.");
    await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
    expect(assessment42FirstPageAttempts).toBe(1);

    await page.getByTestId("button-history-assessment-42").click();
    const firstPageError = page.getByTestId("state-impact-history-error");
    await expect(firstPageError).toContainText("Decision history could not be loaded.");
    await expect(firstPageError).not.toContainText("Earlier decisions could not be loaded.");
    expect(assessment42FirstPageAttempts).toBe(1);
    await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
    await expect(page.getByTestId("impact-history-entry-42")).toHaveCount(0);

    await firstPageError.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
    await expect(page.getByText("Recovered assessment 42 first page")).toBeVisible();
    await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
    expect(assessment42FirstPageAttempts).toBe(2);

    await page.getByTestId("button-history-assessment-84").click();
    await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
    await expect(page.getByTestId("impact-history-entry-83")).toBeVisible();
    await expect(page.getByTestId("impact-history-entry-42")).toHaveCount(0);
    await expect(historySection.locator("li")).toHaveCount(2);
    await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
    expect(historyRequests.slice(0, 4)).toEqual([
      { changeId: "42", cursor: null },
      { changeId: "84", cursor: null },
      { changeId: "84", cursor: "assessment-84:page-2" },
      { changeId: "42", cursor: null },
    ]);
  });
}

test("a delayed first-page failure stays retryable when returning before it completes", async ({ page }) => {
  const assessment42Recovered: HistoryPage = {
    entries: [entry(42, 42, "Recovered assessment 42 first page")],
    nextCursor: null,
    hasMore: false,
  };
  const assessment84FirstPage: HistoryPage = {
    entries: [entry(84, 84, "Assessment 84 first page")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { changeId: string; cursor: string | null }[] = [];
  let assessment42FirstPageAttempts = 0;
  let resolveFirstPageStarted!: () => void;
  const firstPageStarted = new Promise<void>((resolve) => {
    resolveFirstPageStarted = resolve;
  });
  let releaseFirstPageFailure!: () => void;
  const firstPageFailureRelease = new Promise<void>((resolve) => {
    releaseFirstPageFailure = resolve;
  });
  let resolveFirstPageFailureDelivered!: () => void;
  const firstPageFailureDelivered = new Promise<void>((resolve) => {
    resolveFirstPageFailureDelivered = resolve;
  });

  await page.route("**/api/changes/84/impact", async (route) => {
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        changeId: 84,
        candidateServices: [{
          id: 1,
          name: "Assessment 84 fixture service",
          description: null,
          vendorIds: [],
          createdAt: now,
          updatedAt: now,
        }],
        affectedServiceIds: [],
        ownerUserId: null,
        decision: null,
        mitigation: null,
        updatedAt: null,
        updatedBy: null,
        version: 0,
      }),
    });
  });

  await page.route("**/api/changes/*/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const changeId = requestUrl.pathname.match(/\/changes\/(\d+)\/impact\/history/)?.[1];
    if (!changeId) throw new Error(`Unexpected history request: ${requestUrl.pathname}`);
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({ changeId, cursor });

    if (changeId === "42" && cursor === null) {
      assessment42FirstPageAttempts += 1;
      if (assessment42FirstPageAttempts === 1) {
        resolveFirstPageStarted();
        await firstPageFailureRelease;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Temporary history service failure" }),
        });
        resolveFirstPageFailureDelivered();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(assessment42Recovered),
      });
      return;
    }

    const response = changeId === "84" ? assessment84FirstPage : assessment42Recovered;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(response),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  await firstPageStarted;
  await page.getByTestId("button-history-assessment-84").click();

  await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
  expect(assessment42FirstPageAttempts).toBe(1);

  await page.getByTestId("button-history-assessment-42").click();
  await expect(page.getByTestId("button-history-assessment-42")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("state-impact-history-loading")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  expect(assessment42FirstPageAttempts).toBe(1);

  const failedFirstPageResponse = page.waitForResponse((response) => {
    const responseUrl = new URL(response.url());
    return responseUrl.pathname === "/api/changes/42/impact/history"
      && responseUrl.searchParams.get("cursor") === null
      && response.status() === 503;
  });
  releaseFirstPageFailure();
  const deliveredFailure = await failedFirstPageResponse;
  await Promise.all([firstPageFailureDelivered, deliveredFailure.finished()]);

  const firstPageError = page.getByTestId("state-impact-history-error");
  await expect(firstPageError).toContainText("Decision history could not be loaded.");
  await expect(firstPageError).not.toContainText("Earlier decisions could not be loaded.");
  await expect(page.getByTestId("impact-history-entry-42")).toHaveCount(0);
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  expect(assessment42FirstPageAttempts).toBe(1);
  await page.waitForTimeout(100);
  expect(assessment42FirstPageAttempts).toBe(1);

  await firstPageError.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByText("Recovered assessment 42 first page")).toBeVisible();
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  expect(assessment42FirstPageAttempts).toBe(2);
  expect(historyRequests).toEqual([
    { changeId: "42", cursor: null },
    { changeId: "84", cursor: null },
    { changeId: "42", cursor: null },
  ]);
});

test("a delayed first-page success stays visible when returning before it completes", async ({ page }) => {
  const assessment42FirstPage: HistoryPage = {
    entries: [entry(42, 42, "Assessment 42 delayed first-page success")],
    nextCursor: null,
    hasMore: false,
  };
  const assessment84FirstPage: HistoryPage = {
    entries: [entry(84, 84, "Assessment 84 first page")],
    nextCursor: null,
    hasMore: false,
  };
  const historyRequests: { changeId: string; cursor: string | null }[] = [];
  let assessment42FirstPageAttempts = 0;
  let resolveFirstPageStarted!: () => void;
  const firstPageStarted = new Promise<void>((resolve) => {
    resolveFirstPageStarted = resolve;
  });
  let releaseFirstPageSuccess!: () => void;
  const firstPageSuccessRelease = new Promise<void>((resolve) => {
    releaseFirstPageSuccess = resolve;
  });
  let resolveFirstPageSuccessDelivered!: () => void;
  const firstPageSuccessDelivered = new Promise<void>((resolve) => {
    resolveFirstPageSuccessDelivered = resolve;
  });

  await page.route("**/api/changes/84/impact", async (route) => {
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        changeId: 84,
        candidateServices: [{
          id: 1,
          name: "Assessment 84 fixture service",
          description: null,
          vendorIds: [],
          createdAt: now,
          updatedAt: now,
        }],
        affectedServiceIds: [],
        ownerUserId: null,
        decision: null,
        mitigation: null,
        updatedAt: null,
        updatedBy: null,
        version: 0,
      }),
    });
  });

  await page.route("**/api/changes/*/impact/history**", async (route) => {
    const requestUrl = new URL(route.request().url());
    const changeId = requestUrl.pathname.match(/\/changes\/(\d+)\/impact\/history/)?.[1];
    if (!changeId) throw new Error(`Unexpected history request: ${requestUrl.pathname}`);
    const cursor = requestUrl.searchParams.get("cursor");
    historyRequests.push({ changeId, cursor });

    if (changeId === "42" && cursor === null) {
      assessment42FirstPageAttempts += 1;
      if (assessment42FirstPageAttempts === 1) {
        resolveFirstPageStarted();
        await firstPageSuccessRelease;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(assessment42FirstPage),
        });
        resolveFirstPageSuccessDelivered();
        return;
      }
    }

    const response = changeId === "84" ? assessment84FirstPage : assessment42FirstPage;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(response),
    });
  });

  await page.goto("/test/e2e/history-export-fixture.html");
  await firstPageStarted;
  await page.getByTestId("button-history-assessment-84").click();

  await expect(page.getByTestId("impact-history-entry-84")).toBeVisible();
  expect(assessment42FirstPageAttempts).toBe(1);

  await page.getByTestId("button-history-assessment-42").click();
  await expect(page.getByTestId("button-history-assessment-42")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("state-impact-history-loading")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  expect(assessment42FirstPageAttempts).toBe(1);

  const successfulFirstPageResponse = page.waitForResponse((response) => {
    const responseUrl = new URL(response.url());
    return responseUrl.pathname === "/api/changes/42/impact/history"
      && responseUrl.searchParams.get("cursor") === null
      && response.status() === 200;
  });
  releaseFirstPageSuccess();
  const deliveredSuccess = await successfulFirstPageResponse;
  await Promise.all([firstPageSuccessDelivered, deliveredSuccess.finished()]);

  await expect(page.getByTestId("impact-history-entry-42")).toBeVisible();
  await expect(page.getByText("Assessment 42 delayed first-page success")).toBeVisible();
  await expect(page.getByTestId("impact-history-entry-42")).toHaveCount(1);
  await expect(page.getByTestId("impact-history-entry-84")).toHaveCount(0);
  await expect(page.getByTestId("section-impact-history").locator("li")).toHaveCount(1);
  await expect(page.getByTestId("state-impact-history-error")).toHaveCount(0);
  expect(assessment42FirstPageAttempts).toBe(1);

  await page.waitForTimeout(100);
  expect(assessment42FirstPageAttempts).toBe(1);
  expect(historyRequests).toEqual([
    { changeId: "42", cursor: null },
    { changeId: "84", cursor: null },
  ]);
});
