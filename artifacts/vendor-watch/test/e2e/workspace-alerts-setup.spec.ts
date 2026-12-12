import { expect, test } from "@playwright/test";

test("alert setup recovers when provider and email status requests fail without changing preferences", async ({ page }) => {
  let providerRequests = 0;
  let notificationRequests = 0;
  const providerMethods: string[] = [];
  const notificationMethods: string[] = [];

  await page.route("**/api/vendors", (route) => {
    providerRequests += 1;
    providerMethods.push(route.request().method());
    if (providerRequests === 1) {
      return route.fulfill({ status: 503, json: { message: "Temporary status failure" } });
    }
    return route.fulfill({ json: [{ id: 1, monitored: true }] });
  });
  await page.route("**/api/notifications", (route) => {
    notificationRequests += 1;
    notificationMethods.push(route.request().method());
    if (notificationRequests === 1) {
      return route.fulfill({ status: 503, json: { message: "Temporary status failure" } });
    }
    return route.fulfill({
      json: {
        preferences: {
          notificationEmail: "alerts@example.com",
          urgentAlertsEnabled: false,
          weeklyDigestEnabled: false,
        },
      },
    });
  });
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        status: "connected",
        channelId: "channel-1",
        channelName: "vendor-alerts",
      },
    }),
  );

  await page.goto("/test/e2e/workspace-alerts-setup-fixture.html");
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
  await expect(page.getByTestId("status-alerts-setup-error")).toContainText(
    "Use Refresh to try again.",
  );
  await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Status unavailable");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Status unavailable");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #vendor-alerts");

  await page.getByTestId("button-refresh-alerts-setup").click();

  await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Ready · 1 monitored");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Ready · address saved");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #vendor-alerts");
  await expect(page.getByTestId("status-alerts-setup-error")).toHaveCount(0);
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
  await expect.poll(() => providerRequests).toBe(2);
  await expect.poll(() => notificationRequests).toBe(2);
  expect(providerMethods).toEqual(["GET", "GET"]);
  expect(notificationMethods).toEqual(["GET", "GET"]);
});

test("Slack channel rate limits show the wait time beside Retry and reload channels when retried", async ({ page }) => {
  let channelRequests = 0;
  const channelMethods: string[] = [];
  let signalRetryStarted!: () => void;
  const retryStarted = new Promise<void>((resolve) => {
    signalRetryStarted = resolve;
  });
  let releaseRetry!: () => void;
  const delayedRetry = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: "2026-10-14T00:00:00.000Z" } }),
  );
  await page.route("**/api/integrations/slack/channels", (route) => {
    channelRequests += 1;
    channelMethods.push(route.request().method());
    if (channelRequests === 1) {
      return route.fulfill({
        status: 502,
        json: {
          error: "Slack is temporarily rate-limiting channel browsing. Wait at least 120 seconds, then retry loading the channel list.",
        },
      });
    }
    if (channelRequests === 2) {
      signalRetryStarted();
      return delayedRetry.then(() =>
        route.fulfill({
          status: 503,
          json: { error: "Slack channel browsing is still unavailable." },
        }),
      );
    }
    return route.fulfill({
      json: {
        channels: [{ id: "channel-1", name: "vendor-alerts", isPrivate: false }],
      },
    });
  });
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        canManage: true,
        status: "connected",
        teamName: "Example workspace",
        channelId: "channel-1",
        channelName: "vendor-alerts",
        criticalEnabled: true,
        highEnabled: true,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
        deliveries: [],
      },
    }),
  );

  await page.goto("/test/e2e/slack-settings-fixture.html");
  const channelError = page.getByTestId("status-slack-channel-load-error");
  await expect(channelError).toContainText(
    "Wait at least 120 seconds, then retry loading the channel list.",
  );
  const waitGuidance = channelError.getByText(
    "Slack is temporarily rate-limiting channel browsing. Wait at least 120 seconds, then retry loading the channel list.",
  );
  const retryButton = channelError.getByTestId("button-slack-retry-channels");
  await expect(waitGuidance).toBeVisible();
  await expect(retryButton).toBeVisible();
  await expect(waitGuidance).toBeInViewport();
  await expect(retryButton).toBeInViewport();
  await expect.poll(() => channelRequests).toBe(1);

  await retryButton.click();
  await retryStarted;
  await expect(retryButton).toHaveText(/Loading channels/);
  await expect(retryButton).toBeDisabled();
  await expect(retryButton).toHaveAttribute("aria-busy", "true");
  await retryButton.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await expect.poll(() => channelRequests).toBe(2);

  releaseRetry();
  await expect(retryButton).toBeEnabled();
  await expect(retryButton).toHaveText(/Retry/);
  await expect(channelError).toContainText("Slack channel browsing is still unavailable.");
  expect(channelRequests).toBe(2);

  await retryButton.click();

  await expect(page.getByTestId("select-slack-channel")).toBeVisible();
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-1");
  await expect.poll(() => channelRequests).toBe(3);
  expect(channelMethods).toEqual(["GET", "GET", "GET"]);
});

test("Slack test results show the confirmed destination when channel browsing is unavailable", async ({ page }) => {
  const testRequests: { method: string; postData: string | null }[] = [];
  const testResponseChannelIds: string[] = [];
  const deliveries = [
    {
      id: 17,
      type: "test",
      status: "accepted",
      channelId: "channel-confirmed",
      attemptCount: 1,
      failureReason: null,
      createdAt: "2026-10-14T00:00:00.000Z",
    },
    {
      id: 18,
      type: "test",
      status: "unknown",
      channelId: "channel-uncertain",
      attemptCount: 1,
      failureReason: null,
      createdAt: "2026-10-14T00:00:00.000Z",
    },
    {
      id: 19,
      type: "test",
      status: "failed",
      channelId: "channel-failed",
      channelName: "retired-alerts",
      attemptCount: 1,
      failureReason: "channel_not_found",
      createdAt: "2026-10-14T00:00:00.000Z",
    },
  ];
  const historyDeliveries = structuredClone(deliveries);
  let savedChannelId = "channel-1";
  let savedChannelName = "vendor-alerts";
  let settingsRequests = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/integrations/slack/settings")) settingsRequests += 1;
  });
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: "2026-10-14T00:00:00.000Z" } }),
  );
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({
      status: 503,
      json: { error: "Slack channel browsing is temporarily unavailable." },
    }),
  );
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        canManage: true,
        status: "connected",
        teamName: "Example workspace",
        channelId: savedChannelId,
        channelName: savedChannelName,
        criticalEnabled: true,
        highEnabled: true,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
        deliveries: historyDeliveries,
      },
    }),
  );
  await page.route("**/api/integrations/slack/test", async (route) => {
    testRequests.push({
      method: route.request().method(),
      postData: route.request().postData(),
    });
    const delivery = deliveries.shift();
    if (!delivery) throw new Error("Unexpected extra Slack test-send request.");
    testResponseChannelIds.push(delivery.channelId);
    await route.fulfill({
      json: delivery,
    });
  });

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await expect(page.getByTestId("status-slack-channel-load-error")).toContainText(
    "Slack channel browsing is temporarily unavailable.",
  );
  await expect(page.getByTestId("text-slack-saved-channel")).toContainText("#vendor-alerts");
  await expect(page.getByTestId("text-slack-team")).toContainText("posting to #vendor-alerts");
  await expect(page.getByTestId("text-slack-delivery-channel-17")).toContainText("Destination: channel-confirmed");
  await expect(page.getByTestId("text-slack-delivery-channel-18")).toContainText("Destination: channel-uncertain");
  await expect(page.getByTestId("text-slack-delivery-channel-19")).toContainText("#retired-alerts");
  await expect(page.getByTestId("text-slack-delivery-channel-19")).toContainText("channel-failed");
  await expect(page.getByTestId("row-slack-delivery-17")).toContainText("Accepted by Slack");
  await expect(page.getByTestId("row-slack-delivery-18")).toContainText("Outcome unknown");
  await expect(page.getByTestId("row-slack-delivery-19")).toContainText("Failed");
  await expect(page.getByTestId("button-slack-retry-test-19")).toBeVisible();
  await expect(page.getByTestId("button-slack-retry-test-18")).toHaveCount(0);

  savedChannelId = "channel-after-change";
  savedChannelName = "new-vendor-alerts";
  await page.getByTestId("button-slack-refresh").click();
  await expect(page.getByTestId("text-slack-saved-channel")).toContainText("#new-vendor-alerts");
  await expect(page.getByTestId("text-slack-delivery-channel-17")).toContainText("Destination: channel-confirmed");
  await expect(page.getByTestId("text-slack-delivery-channel-18")).toContainText("Destination: channel-uncertain");
  await expect(page.getByTestId("text-slack-delivery-channel-19")).toContainText("#retired-alerts");
  await expect(page.getByTestId("text-slack-delivery-channel-19")).toContainText("channel-failed");

  let retryRequest: { method: string; url: string; postData: string | null } | null = null;
  await page.route("**/api/integrations/slack/deliveries/19/retry", async (route) => {
    retryRequest = {
      method: route.request().method(),
      url: route.request().url(),
      postData: route.request().postData(),
    };
    const retriedDelivery = historyDeliveries.find((delivery) => delivery.id === 19);
    if (!retriedDelivery) throw new Error("Expected the failed Slack test delivery in history.");
    retriedDelivery.status = "accepted";
    retriedDelivery.attemptCount = 2;
    retriedDelivery.failureReason = null;
    await route.fulfill({
      json: {
        ...retriedDelivery,
      },
    });
  });
  await page.getByTestId("button-slack-retry-test-19").click();
  const retryConfirmation = page.getByTestId("panel-slack-old-channel-confirm");
  await expect(retryConfirmation).toContainText("#retired-alerts");
  await expect(retryConfirmation).toContainText("channel-failed");
  await expect(retryConfirmation).toContainText("#new-vendor-alerts");
  expect(retryRequest).toBeNull();
  await page.getByTestId("button-slack-retry-historical-cancel").click();
  await expect(retryConfirmation).toHaveCount(0);
  expect(retryRequest).toBeNull();

  await page.getByTestId("button-slack-retry-test-19").click();
  await page.getByTestId("button-slack-retry-historical-confirm").click();
  await expect(page.getByTestId("row-slack-delivery-19")).toContainText("Accepted by Slack");
  await expect(page.getByTestId("text-slack-delivery-channel-19")).toContainText("#retired-alerts");
  await expect(page.getByTestId("text-slack-delivery-channel-19")).toContainText("channel-failed");
  expect(retryRequest).toMatchObject({
    method: "POST",
    url: expect.stringContaining("/api/integrations/slack/deliveries/19/retry"),
    postData: null,
  });

  const sendTest = page.getByTestId("button-slack-test");
  await expect(sendTest).toBeEnabled();
  await sendTest.click();

  await expect(page.getByTestId("status-slack-notice")).toContainText(
    "Test message accepted by Slack for channel ID channel-confirmed.",
  );
  await expect(page.getByTestId("status-slack-notice")).not.toContainText("channel-1");
  await expect(page.getByTestId("text-slack-saved-channel")).toContainText("#new-vendor-alerts");
  await sendTest.click();
  await expect(page.getByTestId("status-slack-notice")).toHaveText("Test message: outcome unknown.");
  await expect(page.getByTestId("status-slack-notice")).not.toContainText("accepted");
  await sendTest.click();
  await expect(page.getByTestId("status-slack-notice")).toHaveText("Test message: failed.");
  await expect(page.getByTestId("status-slack-notice")).not.toContainText("accepted");
  expect(testRequests).toEqual([
    { method: "POST", postData: null },
    { method: "POST", postData: null },
    { method: "POST", postData: null },
  ]);
  expect(testResponseChannelIds).toEqual([
    "channel-confirmed",
    "channel-uncertain",
    "channel-failed",
  ]);
  expect(settingsRequests).toBe(0);
});

test("admins can load older Slack deliveries with their saved destinations", async ({ page }) => {
  const latestDeliveries = Array.from({ length: 10 }, (_, index) => ({
    id: 40 - index,
    type: "test",
    status: "accepted",
    channelId: `C${40 - index}`,
    channelName: `recent-${40 - index}`,
    attemptCount: 1,
    failureReason: null,
    createdAt: "2026-10-14T00:00:00.000Z",
  }));
  const olderRequests: string[] = [];

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: "2026-10-14T00:00:00.000Z" } }),
  );
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({ json: { channels: [{ id: "C40", name: "recent-40", isPrivate: false }] } }),
  );
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        canManage: true,
        status: "connected",
        teamName: "Example workspace",
        channelId: "C40",
        channelName: "recent-40",
        criticalEnabled: true,
        highEnabled: true,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
        deliveries: latestDeliveries,
        deliveriesNextCursor: "older-page-cursor",
      },
    }),
  );
  await page.route("**/api/integrations/slack/deliveries**", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor") ?? "";
    olderRequests.push(cursor);
    await route.fulfill({
      json: {
        deliveries: [
          {
            id: 20,
            type: "change_alert",
            status: "failed",
            channelId: "C20",
            channelName: "incident-archive",
            attemptCount: 2,
            failureReason: "channel_not_found",
            createdAt: "2026-09-01T12:00:00.000Z",
          },
          {
            id: 19,
            type: "weekly_digest",
            status: "accepted",
            channelId: "C19",
            channelName: "legacy-digests",
            attemptCount: 1,
            failureReason: null,
            createdAt: "2026-08-01T12:00:00.000Z",
          },
        ],
        nextCursor: null,
      },
    });
  });

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await expect(page.getByTestId("row-slack-delivery-40")).toBeVisible();
  const loadOlder = page.getByTestId("button-slack-load-older");
  await expect(loadOlder).toHaveText("Load older deliveries");
  await loadOlder.click();

  await expect(page.getByTestId("row-slack-delivery-20")).toContainText("Failed");
  await expect(page.getByTestId("row-slack-delivery-19")).toContainText("Accepted by Slack");
  await expect(page.getByTestId("text-slack-delivery-channel-20")).toContainText("#incident-archive");
  await expect(page.getByTestId("text-slack-delivery-channel-20")).toContainText("C20");
  await expect(page.getByTestId("text-slack-delivery-channel-19")).toContainText("#legacy-digests");
  await expect(page.getByTestId("text-slack-delivery-channel-19")).toContainText("C19");
  await expect(page.getByTestId("end-slack-deliveries")).toContainText("all recorded deliveries");
  expect(olderRequests).toEqual(["older-page-cursor"]);
});

test("a stalled Slack channel request is cancelled before Retry starts a recoverable request", async ({ page }) => {
  test.setTimeout(45_000);

  let channelRequests = 0;
  let signalInitialRequestStarted!: () => void;
  const initialRequestStarted = new Promise<void>((resolve) => {
    signalInitialRequestStarted = resolve;
  });
  let signalInitialRequestAborted!: () => void;
  const initialRequestAborted = new Promise<void>((resolve) => {
    signalInitialRequestAborted = resolve;
  });
  let signalRetryStarted!: () => void;
  const retryStarted = new Promise<void>((resolve) => {
    signalRetryStarted = resolve;
  });
  let releaseRetryResponse!: () => void;
  const retryResponseReleased = new Promise<void>((resolve) => {
    releaseRetryResponse = resolve;
  });

  page.on("requestfailed", (request) => {
    if (request.url().includes("/api/integrations/slack/channels")) {
      signalInitialRequestAborted();
    }
  });
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: "2026-10-14T00:00:00.000Z" } }),
  );
  await page.route("**/api/integrations/slack/channels", (route) => {
    channelRequests += 1;
    if (channelRequests === 1) {
      signalInitialRequestStarted();
      return new Promise<void>(() => {});
    }
    signalRetryStarted();
    return retryResponseReleased.then(() =>
      route.fulfill({
        json: {
          channels: [{ id: "channel-1", name: "vendor-alerts", isPrivate: false }],
        },
      }),
    );
  });
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        canManage: true,
        status: "connected",
        teamName: "Example workspace",
        channelId: "channel-1",
        channelName: "vendor-alerts",
        criticalEnabled: true,
        highEnabled: true,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
        deliveries: [],
      },
    }),
  );

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await initialRequestStarted;
  const channelError = page.getByTestId("status-slack-channel-load-error");
  const retryButton = page.getByTestId("button-slack-retry-channels");
  await expect(retryButton).toBeDisabled();
  await expect(channelError).toContainText("Loading channels took too long", { timeout: 25_000 });
  const savedChannel = page.getByTestId("text-slack-saved-channel");
  await expect(savedChannel).toContainText("Saved destination: #vendor-alerts");
  await expect(savedChannel).toContainText("Your saved routing is unchanged");
  await initialRequestAborted;
  await expect(retryButton).toBeEnabled();
  await expect(retryButton).toContainText("Retry");

  await retryButton.click();
  await retryStarted;
  await expect(retryButton).toBeDisabled();
  await expect(savedChannel).toContainText("#vendor-alerts");
  await retryButton.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(channelRequests).toBe(2);

  releaseRetryResponse();
  await expect(page.getByTestId("select-slack-channel")).toBeVisible();
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-1");
  await expect(savedChannel).toHaveCount(0);
  expect(channelRequests).toBe(2);
});

test("a stalled Slack status request times out and retries without overlapping requests", async ({ page }) => {
  let statusRequests = 0;
  let signalInitialRequestStarted!: () => void;
  const initialRequestStarted = new Promise<void>((resolve) => {
    signalInitialRequestStarted = resolve;
  });
  let signalRetryStarted!: () => void;
  const retryStarted = new Promise<void>((resolve) => {
    signalRetryStarted = resolve;
  });
  let releaseRetry!: () => void;
  const retryResponseReleased = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  let signalInitialRequestAborted!: () => void;
  const initialRequestAborted = new Promise<void>((resolve) => {
    signalInitialRequestAborted = resolve;
  });

  page.on("requestfailed", (request) => {
    if (new URL(request.url()).pathname === "/api/integrations/slack") {
      signalInitialRequestAborted();
    }
  });
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: "2026-10-14T00:00:00.000Z" } }),
  );
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({ json: { channels: [{ id: "channel-1", name: "vendor-alerts", isPrivate: false }] } }),
  );
  await page.route("**/api/integrations/slack", async (route) => {
    statusRequests += 1;
    if (statusRequests === 1) {
      signalInitialRequestStarted();
      return new Promise<void>(() => {});
    }
    if (statusRequests === 2) {
      signalRetryStarted();
      await retryResponseReleased;
    }
    return route.fulfill({
      json: {
        enabled: true,
        configured: true,
        canManage: true,
        status: "connected",
        teamName: "Example workspace",
        channelId: "channel-1",
        channelName: "vendor-alerts",
        criticalEnabled: true,
        highEnabled: true,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
        deliveries: [],
      },
    });
  });

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await initialRequestStarted;
  const retryButton = page.getByTestId("button-slack-retry");
  await expect(page.getByTestId("state-error")).toContainText(
    "Loading Slack status took too long",
    { timeout: 25_000 },
  );
  await initialRequestAborted;
  expect(statusRequests).toBe(1);
  await expect(retryButton).toBeEnabled();

  await retryButton.click();
  await retryStarted;
  await expect(retryButton).toBeDisabled();
  await retryButton.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(statusRequests).toBe(2);

  releaseRetry();
  await expect(page.getByTestId("section-slack-connection")).toBeVisible();
  await expect(page.getByTestId("status-slack-connection")).toContainText("Connected");
  expect(statusRequests).toBe(2);
});

test("a failed retry keeps stale Slack settings visible and can recover on another retry", async ({ page }) => {
  await page.clock.install();
  let statusRequests = 0;
  let signalBackgroundRefreshStarted!: () => void;
  const backgroundRefreshStarted = new Promise<void>((resolve) => {
    signalBackgroundRefreshStarted = resolve;
  });
  let signalRetryStarted!: () => void;
  const retryStarted = new Promise<void>((resolve) => {
    signalRetryStarted = resolve;
  });
  let releaseFailedRetry!: () => void;
  const failedRetryResponseReleased = new Promise<void>((resolve) => {
    releaseFailedRetry = resolve;
  });
  let signalRecoveryStarted!: () => void;
  const recoveryStarted = new Promise<void>((resolve) => {
    signalRecoveryStarted = resolve;
  });
  let releaseRetry!: () => void;
  const retryResponseReleased = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  let updateRequests = 0;
  const statusResponse = (teamName: string, channelName: string) => ({
    enabled: true,
    configured: true,
    canManage: true,
    status: "connected",
    teamName,
    channelId: "channel-1",
    channelName,
    criticalEnabled: true,
    highEnabled: true,
    mediumEnabled: false,
    lowEnabled: false,
    weeklyDigestEnabled: false,
    deliveries: [],
  });

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) => {
    updateRequests += 1;
    return route.fulfill({
      json: { updatedAt: updateRequests === 1 ? "2026-10-14T00:00:00.000Z" : "2026-10-15T00:00:00.000Z" },
    });
  });
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({ json: { channels: [{ id: "channel-1", name: "vendor-alerts", isPrivate: false }] } }),
  );
  await page.route("**/api/integrations/slack", async (route) => {
    statusRequests += 1;
    if (statusRequests === 2) {
      signalBackgroundRefreshStarted();
      return new Promise<void>(() => {});
    }
    if (statusRequests === 3) {
      signalRetryStarted();
      await failedRetryResponseReleased;
      return route.fulfill({ status: 503, json: { message: "Slack status retry failed" } });
    }
    if (statusRequests === 4) {
      signalRecoveryStarted();
      await retryResponseReleased;
      return route.fulfill({
        json: { ...statusResponse("Recovered workspace", "vendor-alerts"), weeklyDigestEnabled: true },
      });
    }
    return route.fulfill({ json: statusResponse("Example workspace", "vendor-alerts") });
  });

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await expect(page.getByTestId("section-slack-connection")).toBeVisible();
  await expect(page.getByTestId("text-slack-team")).toContainText("Example workspace");
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-1");

  await page.clock.fastForward(3_001);
  await backgroundRefreshStarted;
  await page.clock.fastForward(15_001);

  const staleNotice = page.getByTestId("state-slack-status-stale");
  await expect(staleNotice).toContainText("may be out of date");
  await expect(page.getByTestId("section-slack-connection")).toBeVisible();
  await expect(page.getByTestId("text-slack-team")).toContainText("Example workspace");
  await expect(page.getByTestId("text-slack-team")).toContainText("posting to #vendor-alerts");
  await expect(page.getByTestId("section-slack-settings")).toBeVisible();
  await expect(page.getByTestId("switch-slack-criticalEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "false");
  expect(statusRequests).toBe(2);

  const retryButton = page.getByTestId("button-slack-retry-stale");
  await retryButton.click();
  await retryStarted;
  await expect(retryButton).toBeDisabled();
  await expect(page.getByTestId("section-slack-connection")).toBeVisible();
  await expect(page.getByTestId("section-slack-settings")).toBeVisible();
  await releaseFailedRetry();
  await expect(staleNotice).toContainText("Slack status retry failed.");
  await expect(staleNotice).toContainText("The last known connection and routing settings are still shown below.");
  await expect(retryButton).toContainText("Try again");
  await expect(retryButton).toBeEnabled();
  await expect(page.getByTestId("text-slack-team")).toContainText("Example workspace");
  await expect(page.getByTestId("text-slack-team")).toContainText("posting to #vendor-alerts");
  await expect(page.getByTestId("section-slack-settings")).toBeVisible();
  await expect(page.getByTestId("switch-slack-criticalEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "false");

  await retryButton.click();
  await recoveryStarted;
  await expect(retryButton).toBeDisabled();
  await expect(page.getByTestId("text-slack-team")).toContainText("Example workspace");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "false");
  releaseRetry();
  await expect(staleNotice).toHaveCount(0);
  await expect(page.getByTestId("text-slack-team")).toContainText("Recovered workspace");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "true");
  expect(statusRequests).toBe(4);
});

test("Slack settings refresh other admins' changes without replacing local edits", async ({ page }) => {
  let slackUpdatedAt = "2026-10-14T00:00:00.000Z";
  let slackStatus = {
    enabled: true,
    configured: true,
    canManage: true,
    status: "connected",
    teamName: "Example workspace",
    channelId: "channel-1",
    channelName: "vendor-alerts",
    criticalEnabled: true,
    highEnabled: true,
    mediumEnabled: false,
    lowEnabled: false,
    weeklyDigestEnabled: false,
    deliveries: [],
  };

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: slackUpdatedAt } }),
  );
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({
      json: {
        channels: [
          { id: "channel-1", name: "vendor-alerts", isPrivate: false },
          { id: "channel-2", name: "new-alerts", isPrivate: false },
          { id: "channel-local", name: "local-draft", isPrivate: false },
        ],
      },
    }),
  );
  await page.route("**/api/integrations/slack/settings", async (route) => {
    const body = route.request().postDataJSON();
    slackStatus = {
      ...slackStatus,
      ...body,
      channelName: body.channelId === "channel-2" ? "new-alerts" : "vendor-alerts",
    };
    slackUpdatedAt = new Date(Date.parse(slackUpdatedAt) + 3_000).toISOString();
    await route.fulfill({ json: slackStatus });
  });
  await page.route("**/api/integrations/slack", async (route) => {
    if (route.request().method() === "DELETE") {
      slackStatus = {
        ...slackStatus,
        status: "disconnected",
        teamName: null,
        channelId: null,
        channelName: null,
      };
      slackUpdatedAt = new Date(Date.parse(slackUpdatedAt) + 3_000).toISOString();
    }
    await route.fulfill({ json: slackStatus });
  });

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-1");
  await page.getByTestId("select-slack-channel").selectOption("channel-local");
  await page.getByTestId("switch-slack-weeklyDigestEnabled").click();
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-local");
  await expect(page.getByTestId("text-slack-unsaved")).toBeVisible();

  await page.evaluate(async () => {
    const response = await fetch("/api/integrations/slack/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channelId: "channel-2",
        criticalEnabled: true,
        highEnabled: false,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
      }),
    });
    if (!response.ok) throw new Error("Other admin's Slack settings save failed");
  });

  await expect(page.getByTestId("text-slack-team")).toContainText("#new-alerts");
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-local");
  await expect(page.getByTestId("switch-slack-highEnabled")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("text-slack-unsaved")).toBeVisible();
  await expect(page.getByTestId("text-slack-routing-conflict")).toContainText(
    "Another administrator changed saved Slack settings: Channel, High alerts.",
  );
  await expect(page.getByTestId("text-slack-routing-conflict")).toContainText(
    "Your edits are still here. Saving will apply them alongside the latest saved values.",
  );

  await page.getByTestId("select-slack-channel").selectOption("channel-2");
  await page.getByTestId("switch-slack-weeklyDigestEnabled").click();
  await expect(page.getByTestId("text-slack-unsaved")).toHaveCount(0);
  await expect(page.getByTestId("text-slack-routing-conflict")).toHaveCount(0);
  await page.getByTestId("switch-slack-weeklyDigestEnabled").click();
  await page.evaluate(async () => {
    const response = await fetch("/api/integrations/slack/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channelId: "channel-2",
        criticalEnabled: false,
        highEnabled: false,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
      }),
    });
    if (!response.ok) throw new Error("Other admin's Slack settings save failed");
  });
  await expect(page.getByTestId("text-slack-routing-conflict")).toContainText("Critical alerts");
  await expect(page.getByTestId("switch-slack-criticalEnabled")).toHaveAttribute("aria-checked", "false");
  await page.getByTestId("button-slack-save").click();
  await expect(page.getByTestId("status-slack-notice")).toContainText("Slack settings saved.");
  await expect(page.getByTestId("text-slack-routing-conflict")).toHaveCount(0);
  await expect(page.getByTestId("text-slack-unsaved")).toHaveCount(0);
  await page.evaluate(async () => {
    const response = await fetch("/api/integrations/slack", { method: "DELETE" });
    if (!response.ok) throw new Error("Other admin's Slack disconnect failed");
  });

  await expect(page.getByTestId("status-slack-connection")).toContainText("Not connected");
  await expect(page.getByTestId("section-slack-settings")).toHaveCount(0);
});

test("Slack settings clear a local channel draft when another admin changes workspaces", async ({ page }) => {
  let slackUpdatedAt = "2026-10-14T00:00:00.000Z";
  let slackStatus: Record<string, unknown> = {
    enabled: true,
    configured: true,
    canManage: true,
    status: "connected",
    teamName: "Example workspace",
    channelId: "channel-1",
    channelName: "vendor-alerts",
    criticalEnabled: false,
    highEnabled: true,
    mediumEnabled: true,
    lowEnabled: false,
    weeklyDigestEnabled: true,
    deliveries: [],
  };

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: slackUpdatedAt } }),
  );
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({
      json: {
        channels: [
          { id: "channel-1", name: "vendor-alerts", isPrivate: false },
          { id: "channel-2", name: "local-draft", isPrivate: false },
        ],
      },
    }),
  );
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({ json: slackStatus }),
  );

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-1");
  await page.getByTestId("select-slack-channel").selectOption("channel-2");
  await expect(page.getByTestId("text-slack-unsaved")).toBeVisible();

  slackStatus = {
    ...slackStatus,
    teamName: "Different workspace",
    channelId: null,
    channelName: null,
  };
  slackUpdatedAt = new Date(Date.parse(slackUpdatedAt) + 3_000).toISOString();

  await expect(page.getByTestId("select-slack-channel")).toHaveValue("", { timeout: 5_000 });
  await expect(page.getByTestId("text-slack-team")).not.toContainText("#vendor-alerts");
  await expect(page.getByTestId("text-slack-channel-required")).toBeVisible();
  await expect(page.getByTestId("switch-slack-criticalEnabled")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("switch-slack-highEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("switch-slack-mediumEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("switch-slack-lowEnabled")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "true");
});

test("Slack settings recover from an update-signal outage without replacing local edits", async ({ page }) => {
  let slackUpdatedAt = "2026-10-14T00:00:00.000Z";
  let signalAvailable = true;
  let signalRequests = 0;
  let signalFailures = 0;
  let successfulSignalRequests = 0;
  let statusRequests = 0;
  let slackStatus: Record<string, unknown> = {
    enabled: true,
    configured: true,
    canManage: true,
    status: "connected",
    teamName: "Example workspace",
    channelId: "channel-1",
    channelName: "vendor-alerts",
    criticalEnabled: true,
    highEnabled: true,
    mediumEnabled: false,
    lowEnabled: false,
    weeklyDigestEnabled: false,
    deliveries: [],
  };

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) => {
    signalRequests += 1;
    if (!signalAvailable) {
      signalFailures += 1;
      return route.fulfill({ status: 503, json: { message: "Temporary status failure" } });
    }
    successfulSignalRequests += 1;
    return route.fulfill({ json: { updatedAt: slackUpdatedAt } });
  });
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({
      json: {
        channels: [
          { id: "channel-1", name: "vendor-alerts", isPrivate: false },
          { id: "channel-2", name: "new-alerts", isPrivate: false },
          { id: "channel-local", name: "local-draft", isPrivate: false },
        ],
      },
    }),
  );
  await page.route("**/api/integrations/slack/settings", async (route) => {
    const body = route.request().postDataJSON();
    slackStatus = {
      ...slackStatus,
      ...body,
      teamName: "Updated workspace",
      channelName: body.channelId === "channel-2" ? "new-alerts" : "vendor-alerts",
    };
    slackUpdatedAt = new Date(Date.parse(slackUpdatedAt) + 3_000).toISOString();
    await route.fulfill({ json: slackStatus });
  });
  await page.route("**/api/integrations/slack", async (route) => {
    statusRequests += 1;
    await route.fulfill({ json: slackStatus });
  });

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await expect(page.getByTestId("text-slack-team")).toContainText("#vendor-alerts");
  await expect.poll(() => successfulSignalRequests).toBe(1);
  await page.getByTestId("select-slack-channel").selectOption("channel-local");
  await page.getByTestId("switch-slack-weeklyDigestEnabled").click();
  await expect(page.getByTestId("text-slack-unsaved")).toBeVisible();

  signalAvailable = false;
  await expect.poll(() => signalFailures).toBe(1);
  expect(signalRequests).toBe(2);

  await page.evaluate(async () => {
    const response = await fetch("/api/integrations/slack/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channelId: "channel-2",
        criticalEnabled: true,
        highEnabled: false,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
      }),
    });
    if (!response.ok) throw new Error("Other admin's Slack settings save failed");
  });
  expect(statusRequests).toBe(1);
  await expect(page.getByTestId("text-slack-team")).toContainText("#vendor-alerts");

  signalAvailable = true;
  await expect.poll(() => successfulSignalRequests).toBe(2);
  await expect.poll(() => statusRequests).toBe(2);
  await expect(page.getByTestId("text-slack-team")).toContainText("Updated workspace");
  await expect(page.getByTestId("text-slack-team")).toContainText("#new-alerts");
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-local");
  await expect(page.getByTestId("switch-slack-highEnabled")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("text-slack-unsaved")).toBeVisible();
  await expect(page.getByTestId("text-slack-routing-conflict")).toContainText(
    "Another administrator changed saved Slack settings: Channel, High alerts.",
  );
});

test("Slack settings keep a cleared draft cleared after disconnect and reconnect", async ({ page }) => {
  let slackUpdatedAt = "2026-10-14T00:00:00.000Z";
  let signalAvailable = true;
  let signalRequests = 0;
  let signalFailures = 0;
  let successfulSignalRequests = 0;
  let statusRequests = 0;
  let slackStatus: Record<string, unknown> = {
    enabled: true,
    configured: true,
    canManage: true,
    status: "connected",
    teamName: "Example workspace",
    channelId: "channel-1",
    channelName: "vendor-alerts",
    criticalEnabled: true,
    highEnabled: true,
    mediumEnabled: false,
    lowEnabled: false,
    weeklyDigestEnabled: false,
    deliveries: [],
  };

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) => {
    signalRequests += 1;
    if (!signalAvailable) {
      signalFailures += 1;
      return route.fulfill({ status: 503, json: { message: "Temporary status failure" } });
    }
    successfulSignalRequests += 1;
    return route.fulfill({ json: { updatedAt: slackUpdatedAt } });
  });
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({
      json: {
        channels: [
          { id: "channel-1", name: "vendor-alerts", isPrivate: false },
          { id: "channel-local", name: "local-draft", isPrivate: false },
        ],
      },
    }),
  );
  await page.route("**/api/integrations/slack", async (route) => {
    statusRequests += 1;
    await route.fulfill({ json: slackStatus });
  });

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await expect(page.getByTestId("text-slack-team")).toContainText("#vendor-alerts");
  await expect.poll(() => successfulSignalRequests).toBe(1);
  await page.getByTestId("select-slack-channel").selectOption("channel-local");
  await page.getByTestId("switch-slack-weeklyDigestEnabled").click();
  await expect(page.getByTestId("text-slack-unsaved")).toBeVisible();

  signalAvailable = false;
  await expect.poll(() => signalFailures).toBe(1);
  expect(signalRequests).toBe(2);

  slackStatus = {
    ...slackStatus,
    status: "disconnected",
    teamName: null,
    channelId: null,
    channelName: null,
  };
  slackUpdatedAt = new Date(Date.parse(slackUpdatedAt) + 3_000).toISOString();
  expect(statusRequests).toBe(1);
  await expect(page.getByTestId("text-slack-team")).toContainText("#vendor-alerts");

  signalAvailable = true;
  await expect.poll(() => successfulSignalRequests).toBe(2);
  await expect.poll(() => statusRequests).toBe(2);
  await expect(page.getByTestId("status-slack-connection")).toContainText("Not connected");
  await expect(page.getByTestId("text-slack-team")).toContainText(
    "Connect Slack to choose a channel.",
  );
  await expect(page.getByTestId("text-slack-team")).not.toContainText("#vendor-alerts");
  await expect(page.getByTestId("text-slack-team")).not.toContainText("#local-draft");
  await expect(page.getByTestId("section-slack-settings")).toHaveCount(0);
  await expect(page.getByTestId("text-slack-unsaved")).toHaveCount(0);

  slackStatus = {
    ...slackStatus,
    status: "connected",
    teamName: "Reconnected workspace",
    channelId: "channel-1",
    channelName: "vendor-alerts",
    weeklyDigestEnabled: false,
  };
  slackUpdatedAt = new Date(Date.parse(slackUpdatedAt) + 3_000).toISOString();
  await expect.poll(() => successfulSignalRequests).toBe(3);
  await expect.poll(() => statusRequests).toBe(3);
  await expect(page.getByTestId("text-slack-team")).toContainText("Reconnected workspace");
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-1");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("text-slack-unsaved")).toHaveCount(0);
  await expect(page.getByTestId("text-slack-routing-conflict")).toHaveCount(0);
});

test("Slack reauthorization keeps the saved channel and alert routing", async ({ page }) => {
  let slackUpdatedAt = "2026-10-14T00:00:00.000Z";
  let slackStatus = {
    enabled: true,
    configured: true,
    canManage: true,
    status: "reauth_required",
    teamName: "Example workspace",
    teamId: "T123",
    channelId: "channel-1",
    channelName: "vendor-alerts",
    criticalEnabled: false,
    highEnabled: true,
    mediumEnabled: true,
    lowEnabled: false,
    weeklyDigestEnabled: true,
    deliveries: [],
  };

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: slackUpdatedAt } }),
  );
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({
      json: {
        channels: [
          { id: "channel-1", name: "vendor-alerts", isPrivate: false },
          { id: "channel-2", name: "other-alerts", isPrivate: false },
        ],
      },
    }),
  );
  await page.route("**/api/integrations/slack/oauth/start", (route) =>
    route.fulfill({
      json: {
        authorizationUrl:
          "http://127.0.0.1:4179/api/integrations/slack/oauth/callback?code=oauth-code&state=oauth-state",
      },
    }),
  );
  await page.route("**/api/integrations/slack/oauth/callback**", (route) => {
    const authorizedTeamId = "T123";
    slackStatus = {
      ...slackStatus,
      status: "connected",
      teamId: authorizedTeamId,
      teamName: "Reauthorized workspace",
      ...(slackStatus.teamId !== authorizedTeamId ? { channelId: null, channelName: null } : {}),
    };
    slackUpdatedAt = new Date(Date.parse(slackUpdatedAt) + 3_000).toISOString();
    return route.fulfill({
      status: 302,
      headers: { Location: "/test/e2e/slack-settings-fixture.html?slack=connected" },
    });
  });
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({ json: slackStatus }),
  );

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await expect(page.getByTestId("status-slack-connection")).toContainText("Reauthorization needed");
  await expect(page.getByTestId("button-slack-connect")).toContainText("Reauthorize Slack");
  await page.getByTestId("button-slack-connect").click();

  await expect(page.getByTestId("status-slack-callback-connected")).toContainText(
    "Slack connected successfully. Review your routing settings below.",
  );
  await expect(page.getByTestId("status-slack-connection")).toContainText("Connected");
  await expect(page.getByTestId("text-slack-team")).toContainText("Reauthorized workspace");
  await expect(page.getByTestId("text-slack-team")).toContainText("#vendor-alerts");
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("channel-1");
  await expect(page.getByTestId("switch-slack-criticalEnabled")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("switch-slack-highEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("switch-slack-mediumEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("switch-slack-lowEnabled")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("text-slack-unsaved")).toHaveCount(0);
  await expect(page.getByTestId("text-slack-routing-conflict")).toHaveCount(0);
});

test("Slack reauthorization requires a new channel after switching Slack workspaces", async ({ page }) => {
  let slackUpdatedAt = "2026-10-14T00:00:00.000Z";
  let slackStatus = {
    enabled: true,
    configured: true,
    canManage: true,
    status: "reauth_required",
    teamName: "Example workspace",
    teamId: "T123",
    channelId: "channel-1",
    channelName: "vendor-alerts",
    criticalEnabled: false,
    highEnabled: true,
    mediumEnabled: true,
    lowEnabled: false,
    weeklyDigestEnabled: true,
    deliveries: [],
  };

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        workspaceAccessRevoked: false,
        user: { id: "fixture-admin", role: "admin", status: "active", workspaceId: "workspace-a" },
      },
    }),
  );
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: slackUpdatedAt } }),
  );
  await page.route("**/api/integrations/slack/channels", (route) =>
    route.fulfill({
      json: {
        channels: [
          { id: "channel-2", name: "new-workspace-alerts", isPrivate: false },
        ],
      },
    }),
  );
  await page.route("**/api/integrations/slack/oauth/start", (route) =>
    route.fulfill({
      json: {
        authorizationUrl:
          "http://127.0.0.1:4179/api/integrations/slack/oauth/callback?code=oauth-code&state=oauth-state",
      },
    }),
  );
  await page.route("**/api/integrations/slack/oauth/callback**", (route) => {
    const authorizedTeamId = "T456";
    slackStatus = {
      ...slackStatus,
      status: "connected",
      teamId: authorizedTeamId,
      teamName: "Different workspace",
      ...(slackStatus.teamId !== authorizedTeamId ? { channelId: null, channelName: null } : {}),
    };
    slackUpdatedAt = new Date(Date.parse(slackUpdatedAt) + 3_000).toISOString();
    return route.fulfill({
      status: 302,
      headers: { Location: "/test/e2e/slack-settings-fixture.html?slack=connected" },
    });
  });
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({ json: slackStatus }),
  );

  await page.goto("/test/e2e/slack-settings-fixture.html");
  await expect(page.getByTestId("status-slack-connection")).toContainText("Reauthorization needed");
  await page.getByTestId("button-slack-connect").click();

  await expect(page.getByTestId("status-slack-connection")).toContainText("Connected");
  await expect(page.getByTestId("text-slack-team")).toContainText("Different workspace");
  await expect(page.getByTestId("text-slack-team")).not.toContainText("#vendor-alerts");
  await expect(page.getByTestId("select-slack-channel")).toHaveValue("");
  await expect(page.getByTestId("text-slack-channel-required")).toContainText(
    "Choose a channel in this Slack workspace before sending.",
  );
  await expect(page.getByTestId("button-slack-save")).toBeDisabled();
  await expect(page.getByTestId("button-slack-test")).toBeDisabled();
  await expect(page.getByTestId("button-slack-digest")).toBeDisabled();
  await expect(page.getByTestId("switch-slack-criticalEnabled")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("switch-slack-highEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("switch-slack-mediumEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("switch-slack-lowEnabled")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("switch-slack-weeklyDigestEnabled")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("text-slack-unsaved")).toHaveCount(0);
});

test("alert setup keeps retry guidance when only the provider status recovers", async ({ page }) => {
  let providerRequests = 0;
  let notificationRequests = 0;
  const providerMethods: string[] = [];
  const notificationMethods: string[] = [];

  await page.route("**/api/vendors", (route) => {
    providerRequests += 1;
    providerMethods.push(route.request().method());
    if (providerRequests === 1) {
      return route.fulfill({ status: 503, json: { message: "Temporary status failure" } });
    }
    return route.fulfill({ json: [{ id: 1, monitored: true }] });
  });
  await page.route("**/api/notifications", (route) => {
    notificationRequests += 1;
    notificationMethods.push(route.request().method());
    return route.fulfill({ status: 503, json: { message: "Temporary status failure" } });
  });
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        status: "connected",
        channelId: "channel-1",
        channelName: "vendor-alerts",
      },
    }),
  );

  await page.goto("/test/e2e/workspace-alerts-setup-fixture.html");
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
  await expect(page.getByTestId("status-alerts-setup-error")).toContainText(
    "Use Refresh to try again.",
  );
  await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Status unavailable");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Status unavailable");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #vendor-alerts");

  await page.getByTestId("button-refresh-alerts-setup").click();

  await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Ready · 1 monitored");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Status unavailable");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #vendor-alerts");
  await expect(page.getByTestId("status-alerts-setup-error")).toContainText(
    "Use Refresh to try again.",
  );
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
  await expect.poll(() => providerRequests).toBe(2);
  await expect.poll(() => notificationRequests).toBe(2);
  expect(providerMethods).toEqual(["GET", "GET"]);
  expect(notificationMethods).toEqual(["GET", "GET"]);
});

test("alert setup keeps ready provider and email checks when Slack status fails, then clears retry guidance after recovery", async ({ page }) => {
  let providerRequests = 0;
  let notificationRequests = 0;
  let slackRequests = 0;
  const providerMethods: string[] = [];
  const notificationMethods: string[] = [];
  const slackMethods: string[] = [];
  const preferences = {
    notificationEmail: "alerts@example.com",
    urgentAlertsEnabled: false,
    weeklyDigestEnabled: false,
  };

  await page.route("**/api/vendors", (route) => {
    providerRequests += 1;
    providerMethods.push(route.request().method());
    return route.fulfill({ json: [{ id: 1, monitored: true }] });
  });
  await page.route("**/api/notifications", (route) => {
    notificationRequests += 1;
    notificationMethods.push(route.request().method());
    return route.fulfill({ json: { preferences } });
  });
  await page.route("**/api/integrations/slack", (route) => {
    slackRequests += 1;
    slackMethods.push(route.request().method());
    if (slackRequests === 1) {
      return route.fulfill({ status: 503, json: { message: "Temporary status failure" } });
    }
    return route.fulfill({
      json: {
        enabled: true,
        configured: true,
        status: "connected",
        channelId: "channel-1",
        channelName: "vendor-alerts",
      },
    });
  });

  await page.goto("/test/e2e/workspace-alerts-setup-fixture.html");
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
  await expect(page.getByTestId("status-alerts-setup-error")).toContainText(
    "Use Refresh to try again.",
  );
  await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Ready · 1 monitored");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Ready · address saved");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Status unavailable");
  await expect(page.getByTestId("link-alerts-setup-slack")).toContainText(
    "Slack connection and channel status could not be loaded.",
  );

  await page.getByTestId("button-refresh-alerts-setup").click();

  await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Ready · 1 monitored");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Ready · address saved");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #vendor-alerts");
  await expect(page.getByTestId("status-alerts-setup-error")).toHaveCount(0);
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
  await expect.poll(() => providerRequests).toBe(2);
  await expect.poll(() => notificationRequests).toBe(2);
  await expect.poll(() => slackRequests).toBe(2);
  expect(providerMethods).toEqual(["GET", "GET"]);
  expect(notificationMethods).toEqual(["GET", "GET"]);
  expect(slackMethods).toEqual(["GET", "GET"]);
  expect(preferences).toEqual({
    notificationEmail: "alerts@example.com",
    urgentAlertsEnabled: false,
    weeklyDigestEnabled: false,
  });
});

test("alert setup refreshes Slack readiness when another admin reconnects in a separate session", async ({ browser, page }) => {
  let slackConnected = false;
  let slackUpdatedAt = "2026-10-14T00:00:00.000Z";
  let slackRequests = 0;
  let providerRequests = 0;
  let notificationRequests = 0;
  const preferences = {
    notificationEmail: "alerts@example.com",
    urgentAlertsEnabled: false,
    weeklyDigestEnabled: false,
  };

  await page.route("**/api/vendors", (route) => {
    providerRequests += 1;
    return route.fulfill({ json: [{ id: 1, monitored: true }] });
  });
  await page.route("**/api/notifications", (route) => {
    notificationRequests += 1;
    return route.fulfill({ json: { preferences } });
  });
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: slackUpdatedAt } }),
  );
  await page.route("**/api/integrations/slack", (route) => {
    slackRequests += 1;
    if (!slackConnected) {
      return route.fulfill({ status: 503, json: { message: "Temporary status failure" } });
    }
    return route.fulfill({
      json: {
        enabled: true,
        configured: true,
        status: "connected",
        channelId: "channel-1",
        channelName: "vendor-alerts",
      },
    });
  });

  await page.goto("/test/e2e/workspace-alerts-setup-fixture.html");
  await expect(page.getByTestId("status-alerts-setup-error")).toContainText("Use Refresh to try again.");
  await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Ready · 1 monitored");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Ready · address saved");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Status unavailable");
  await expect(page.getByTestId("link-alerts-setup-slack")).toContainText(
    "Slack connection and channel status could not be loaded.",
  );

  const reconnectContext = await browser.newContext();
  try {
    await reconnectContext.route("**/api/integrations/slack/oauth/callback**", async (route) => {
      slackConnected = true;
      slackUpdatedAt = "2026-10-14T00:00:03.000Z";
      await route.fulfill({ status: 200, body: "Slack authorization completed." });
    });
    const reconnectPage = await reconnectContext.newPage();
    await reconnectPage.goto(
      "/api/integrations/slack/oauth/callback?code=oauth-code&state=oauth-state",
    );
    await expect(reconnectPage.locator("body")).toContainText("Slack authorization completed.");

    await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #vendor-alerts");
    await expect(page.getByTestId("status-alerts-setup-error")).toHaveCount(0);
    await expect(page.getByTestId("link-alerts-setup-slack")).not.toContainText(
      "Slack connection and channel status could not be loaded.",
    );
    await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Ready · 1 monitored");
    await expect(page.getByTestId("status-alert-setup-email")).toContainText("Ready · address saved");
    await expect.poll(() => slackRequests).toBe(2);
    expect(providerRequests).toBe(1);
    expect(notificationRequests).toBe(1);
    expect(preferences).toEqual({
      notificationEmail: "alerts@example.com",
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    });
  } finally {
    await reconnectContext.close();
  }
});

test("alert setup refreshes Slack after another admin saves settings without a focus change", async ({ browser, page }) => {
  let slackUpdatedAt = "2026-10-14T00:00:00.000Z";
  let slackRequests = 0;
  let providerRequests = 0;
  let notificationRequests = 0;
  const preferences = {
    notificationEmail: "alerts@example.com",
    urgentAlertsEnabled: false,
    weeklyDigestEnabled: false,
  };
  const slackStatus = {
    enabled: true,
    configured: true,
    status: "connected",
    channelId: "channel-1",
    channelName: "vendor-alerts",
    criticalEnabled: true,
    highEnabled: true,
    mediumEnabled: false,
    lowEnabled: false,
    weeklyDigestEnabled: false,
    deliveries: [],
  };

  await page.route("**/api/vendors", (route) => {
    providerRequests += 1;
    return route.fulfill({ json: [{ id: 1, monitored: true }] });
  });
  await page.route("**/api/notifications", (route) => {
    notificationRequests += 1;
    return route.fulfill({ json: { preferences } });
  });
  await page.route("**/api/integrations/slack/updates", (route) =>
    route.fulfill({ json: { updatedAt: slackUpdatedAt } }),
  );
  await page.route("**/api/integrations/slack", (route) => {
    slackRequests += 1;
    return route.fulfill({ json: slackStatus });
  });

  await page.goto("/test/e2e/workspace-alerts-setup-fixture.html");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #vendor-alerts");
  const reconnectContext = await browser.newContext();
  try {
    await reconnectContext.route("**/api/vendors", (route) =>
      route.fulfill({ json: [{ id: 1, monitored: true }] }),
    );
    await reconnectContext.route("**/api/notifications", (route) =>
      route.fulfill({ json: { preferences } }),
    );
    await reconnectContext.route("**/api/integrations/slack/updates", (route) =>
      route.fulfill({ json: { updatedAt: slackUpdatedAt } }),
    );
    await reconnectContext.route("**/api/integrations/slack", (route) =>
      route.fulfill({ json: slackStatus }),
    );
    await reconnectContext.route("**/api/integrations/slack/settings", async (route) => {
      slackUpdatedAt = "2026-10-14T00:00:03.000Z";
      await route.fulfill({ json: slackStatus });
    });
    const settingsPage = await reconnectContext.newPage();
    await settingsPage.goto("/test/e2e/workspace-alerts-setup-fixture.html");
    await settingsPage.evaluate(async () => {
      const response = await fetch("/api/integrations/slack/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channelId: "channel-1",
          criticalEnabled: true,
          highEnabled: true,
          mediumEnabled: false,
          lowEnabled: false,
          weeklyDigestEnabled: false,
        }),
      });
      if (!response.ok) throw new Error("Slack settings save failed");
    });

    await expect.poll(() => slackRequests).toBe(2);
    expect(providerRequests).toBe(1);
    expect(notificationRequests).toBe(1);
    await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #vendor-alerts");
    await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Ready · 1 monitored");
    await expect(page.getByTestId("status-alert-setup-email")).toContainText("Ready · address saved");
    expect(preferences).toEqual({
      notificationEmail: "alerts@example.com",
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    });
  } finally {
    await reconnectContext.close();
  }
});

test("Slack retry recovery stays with its workspace after switching", async ({ page }) => {
  let activeWorkspace = "workspace-a";
  let slackRequestsA = 0;
  let slackRequestsB = 0;
  const notificationMethods: string[] = [];
  const preferencesByWorkspace = {
    "workspace-a": {
      notificationEmail: "team-a@example.com",
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    },
    "workspace-b": {
      notificationEmail: "team-b@example.com",
      urgentAlertsEnabled: true,
      weeklyDigestEnabled: true,
    },
  };

  await page.route("**/api/vendors", (route) =>
    route.fulfill({ json: [{ id: 1, monitored: true }] }),
  );
  await page.route("**/api/notifications", (route) => {
    notificationMethods.push(route.request().method());
    return route.fulfill({
      json: { preferences: preferencesByWorkspace[activeWorkspace] },
    });
  });
  await page.route("**/api/integrations/slack", (route) => {
    if (activeWorkspace === "workspace-a") {
      slackRequestsA += 1;
      if (slackRequestsA < 3) {
        return route.fulfill({ status: 503, json: { message: "Temporary status failure" } });
      }
      return route.fulfill({
        json: {
          enabled: true,
          configured: true,
          status: "connected",
          channelId: "channel-a",
          channelName: "team-a-alerts",
        },
      });
    }
    slackRequestsB += 1;
    return route.fulfill({
      json: {
        enabled: false,
        configured: false,
        status: "disconnected",
        channelId: null,
        channelName: null,
      },
    });
  });

  await page.goto("/test/e2e/workspace-alerts-setup-fixture.html");
  await expect(page.getByTestId("status-alerts-setup-error")).toContainText("Use Refresh to try again.");
  await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Ready · 1 monitored");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Ready · address saved");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Status unavailable");

  activeWorkspace = "workspace-b";
  await page.getByTestId("button-select-workspace-b").click();
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Unavailable · optional");
  await expect(page.getByTestId("status-alerts-setup-error")).toHaveCount(0);
  await expect(page.getByTestId("link-alerts-setup-slack")).not.toContainText(
    "Slack connection and channel status could not be loaded.",
  );

  activeWorkspace = "workspace-a";
  await page.getByTestId("button-select-workspace-a").click();
  await expect(page.getByTestId("status-alerts-setup-error")).toContainText("Use Refresh to try again.");
  await expect(page.getByTestId("status-alert-setup-providers")).toContainText("Ready · 1 monitored");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Ready · address saved");
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Status unavailable");

  await page.getByTestId("button-refresh-alerts-setup").click();
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #team-a-alerts");
  await expect(page.getByTestId("status-alerts-setup-error")).toHaveCount(0);
  await expect(page.getByTestId("link-alerts-setup-slack")).not.toContainText(
    "Slack connection and channel status could not be loaded.",
  );
  await expect.poll(() => slackRequestsA).toBe(3);

  activeWorkspace = "workspace-b";
  await page.getByTestId("button-select-workspace-b").click();
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Unavailable · optional");
  await expect(page.getByTestId("status-alert-setup-email")).toContainText("Ready · address saved");
  await expect(page.getByTestId("status-alerts-setup-error")).toHaveCount(0);
  await expect.poll(() => slackRequestsB).toBe(2);
  expect(preferencesByWorkspace["workspace-b"]).toEqual({
    notificationEmail: "team-b@example.com",
    urgentAlertsEnabled: true,
    weeklyDigestEnabled: true,
  });
  expect(notificationMethods.length).toBeGreaterThanOrEqual(4);
  expect(notificationMethods.every((method) => method === "GET")).toBe(true);
});

test("a delayed Slack response cannot replace the selected workspace status or retry guidance", async ({ page }) => {
  let activeWorkspace = "workspace-a";
  let slackRequestsA = 0;
  let slackRequestsB = 0;
  let signalARequestStarted!: () => void;
  const aRequestStarted = new Promise<void>((resolve) => {
    signalARequestStarted = resolve;
  });
  let releaseAResponse!: () => void;
  const holdAResponse = new Promise<void>((resolve) => {
    releaseAResponse = resolve;
  });
  let aResponseCompleted = false;
  const preferencesByWorkspace = {
    "workspace-a": {
      notificationEmail: "team-a@example.com",
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    },
    "workspace-b": {
      notificationEmail: "team-b@example.com",
      urgentAlertsEnabled: true,
      weeklyDigestEnabled: true,
    },
  };

  await page.route("**/api/vendors", (route) =>
    route.fulfill({ json: [{ id: 1, monitored: true }] }),
  );
  await page.route("**/api/notifications", (route) =>
    route.fulfill({
      json: { preferences: preferencesByWorkspace[activeWorkspace] },
    }),
  );
  await page.route("**/api/integrations/slack", async (route) => {
    const requestedWorkspace = activeWorkspace;
    if (requestedWorkspace === "workspace-a") {
      slackRequestsA += 1;
      if (slackRequestsA === 1) {
        signalARequestStarted();
        await holdAResponse;
        await route.fulfill({ status: 503, json: { message: "Workspace A status unavailable" } });
        aResponseCompleted = true;
        return;
      }
      return route.fulfill({
        json: {
          enabled: true,
          configured: true,
          status: "connected",
          channelId: "channel-a",
          channelName: "team-a-alerts",
        },
      });
    }

    slackRequestsB += 1;
    return route.fulfill({
      json: {
        enabled: false,
        configured: false,
        status: "disconnected",
        channelId: null,
        channelName: null,
      },
    });
  });

  await page.goto("/test/e2e/workspace-alerts-setup-fixture.html");
  await aRequestStarted;

  activeWorkspace = "workspace-b";
  await page.getByTestId("button-select-workspace-b").click();
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Unavailable · optional");
  await expect.poll(() => slackRequestsB).toBe(1);
  await expect(page.getByTestId("status-alerts-setup-error")).toHaveCount(0);
  await expect(page.getByTestId("link-alerts-setup-slack")).not.toContainText(
    "Slack connection and channel status could not be loaded.",
  );

  releaseAResponse();
  await expect.poll(() => aResponseCompleted).toBe(true);
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Unavailable · optional");
  await expect(page.getByTestId("status-alerts-setup-error")).toHaveCount(0);
  await expect(page.getByTestId("link-alerts-setup-slack")).not.toContainText(
    "Slack connection and channel status could not be loaded.",
  );

  activeWorkspace = "workspace-a";
  await page.getByTestId("button-select-workspace-a").click();
  await expect(page.getByTestId("status-alert-setup-slack")).toContainText("Ready · #team-a-alerts");
  await expect(page.getByTestId("status-alerts-setup-error")).toHaveCount(0);
  await expect(page.getByTestId("link-alerts-setup-slack")).not.toContainText(
    "Slack connection and channel status could not be loaded.",
  );
  await expect.poll(() => slackRequestsA).toBe(2);
});

test("reopened alert setup stays visible after reload and remains workspace-specific", async ({ page }) => {
  await page.route("**/api/vendors", (route) =>
    route.fulfill({ json: [{ id: 1, monitored: true }] }),
  );
  await page.route("**/api/notifications", (route) =>
    route.fulfill({ json: { preferences: { notificationEmail: "" } } }),
  );
  await page.route("**/api/integrations/slack", (route) =>
    route.fulfill({
      json: {
        enabled: false,
        configured: false,
        status: "disconnected",
        channelId: null,
        channelName: null,
      },
    }),
  );

  const storageKey = (workspaceId: string) =>
    `vendors-eye-alerts-setup-dismissed:${workspaceId}`;

  await page.goto("/test/e2e/workspace-alerts-setup-fixture.html");
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();

  await page.getByTestId("button-dismiss-alerts-setup").click();
  await expect(page.getByTestId("button-reopen-alerts-setup")).toBeVisible();
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), storageKey("workspace-a"))).toBe("true");

  await page.getByTestId("button-select-workspace-b").click();
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
  await page.getByTestId("button-dismiss-alerts-setup").click();
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), storageKey("workspace-b"))).toBe("true");

  await page.getByTestId("button-select-workspace-a").click();
  await page.getByTestId("button-reopen-alerts-setup").click();
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
  expect(await page.evaluate((key) => localStorage.getItem(key), storageKey("workspace-a"))).toBeNull();
  expect(await page.evaluate((key) => localStorage.getItem(key), storageKey("workspace-b"))).toBe("true");

  await page.reload();
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
  expect(await page.evaluate((key) => localStorage.getItem(key), storageKey("workspace-a"))).toBeNull();
  expect(await page.evaluate((key) => localStorage.getItem(key), storageKey("workspace-b"))).toBe("true");

  await page.getByTestId("button-select-workspace-b").click();
  await expect(page.getByTestId("button-reopen-alerts-setup")).toBeVisible();
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toHaveCount(0);
  await page.getByTestId("button-select-workspace-a").click();
  await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
});
