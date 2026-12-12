import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const expectedCsv = "Actor,Revision\n'=1+1,1\n\"Reviewed \"\"Northstar, Inc.\"\"\nafter the outage\",2\n";
const expectedHistoryValue = 'Reviewed "Northstar, Inc."\nafter the outage';
const largeRowCount = 50_000;
const expectedLargeCsv = [
  "Actor,Revision",
  "First Saved Decision,1",
  ...Array.from({ length: largeRowCount - 2 }, (_, index) => {
    const revision = index + 2;
    return `Saved decision ${revision},${revision}`;
  }),
  `Last Saved Decision,${largeRowCount}`,
].join("\n") + "\n";

function parseCsv(csv: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let afterClosingQuote = false;

  for (let index = 0; index < csv.length; index += 1) {
    const character = csv[index];

    if (inQuotes) {
      if (character === '"') {
        if (csv[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
          afterClosingQuote = true;
        }
      } else {
        field += character;
      }
      continue;
    }

    if (character === "," || character === "\n" || character === "\r") {
      record.push(field);
      field = "";
      afterClosingQuote = false;
      if (character === ",") {
        continue;
      }

      records.push(record);
      record = [];
      if (character === "\r" && csv[index + 1] === "\n") index += 1;
      continue;
    }

    if (afterClosingQuote) {
      throw new Error("Unexpected character after a quoted CSV field");
    }
    if (character === '"') {
      if (field.length > 0) throw new Error("Unexpected quote in an unquoted CSV field");
      inQuotes = true;
    } else {
      field += character;
    }
  }

  if (inQuotes) throw new Error("Unterminated quoted CSV field");
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  return records;
}

function createHistoryResponseGate() {
  let markStarted!: () => void;
  let releaseResponse!: () => void;
  return {
    started: new Promise<void>((resolve) => {
      markStarted = resolve;
    }),
    response: new Promise<void>((resolve) => {
      releaseResponse = resolve;
    }),
    markStarted: () => markStarted(),
    releaseResponse: () => releaseResponse(),
  };
}

test("truncated history export saves no partial file and complete small and large exports download", async ({ page }) => {
  const downloads: string[] = [];
  page.on("download", (download) => downloads.push(download.suggestedFilename()));

  await page.goto("/test/e2e/history-export-fixture.html");
  const downloadButton = page.getByTestId("button-impact-history-csv");
  await expect(downloadButton).toBeVisible();
  const getExportState = async () => {
    const response = await page.request.get("/__test/exports/state");
    return response.json() as Promise<{
      csvRequestCount: number;
      truncatedCsvResponseCount: number;
      truncatedLargeCsvResponseCount: number;
      truncatedLargeCsvBytesSent: number;
      completeCsvResponseCount: number;
      largeCsvResponseCount: number;
    }>;
  };
  const initialExportState = await getExportState();
  await page.request.post("/__test/exports/truncate-next");

  await downloadButton.focus();
  await page.keyboard.press("Enter");
  const exportError = page.getByTestId("status-impact-history-csv-error");
  await expect(exportError).toHaveAttribute("role", "alert");
  await expect(exportError).toHaveText(
    "The CSV download failed or was interrupted. No file was saved. Please try again.",
  );
  await expect(downloadButton).toBeEnabled();
  await expect(downloadButton).toBeFocused();
  await expect
    .poll(async () => (await getExportState()).truncatedCsvResponseCount)
    .toBe(initialExportState.truncatedCsvResponseCount + 1);
  expect(downloads).toEqual([]);

  const completeDownload = page.waitForEvent("download");
  await page.keyboard.press("Enter");
  const download = await completeDownload;

  expect(download.suggestedFilename()).toBe("change-42-impact-history.csv");
  expect(downloads).toEqual(["change-42-impact-history.csv"]);
  const downloadedFile = await download.path();
  expect(downloadedFile).not.toBeNull();
  const downloadedCsv = await readFile(downloadedFile!, "utf8");
  expect(downloadedCsv).toBe(expectedCsv);
  expect(parseCsv(downloadedCsv)).toEqual([
    ["Actor", "Revision"],
    ["'=1+1", "1"],
    [expectedHistoryValue, "2"],
  ]);
  await expect(page.getByTestId("status-impact-history-csv-error")).toHaveCount(0);
  await expect
    .poll(async () => (await getExportState()).csvRequestCount)
    .toBeGreaterThanOrEqual(initialExportState.csvRequestCount + 2);
  await expect
    .poll(async () => (await getExportState()).completeCsvResponseCount)
    .toBeGreaterThanOrEqual(initialExportState.completeCsvResponseCount + 1);

  const largeExportState = await getExportState();
  await page.request.post("/__test/exports/large-next");
  const largeDownloadEvent = page.waitForEvent("download");
  await downloadButton.click();
  const largeDownload = await largeDownloadEvent;

  expect(largeDownload.suggestedFilename()).toBe("change-42-impact-history.csv");
  expect(downloads).toEqual([
    "change-42-impact-history.csv",
    "change-42-impact-history.csv",
  ]);
  const largeDownloadedFile = await largeDownload.path();
  expect(largeDownloadedFile).not.toBeNull();
  const downloadedLargeCsv = await readFile(largeDownloadedFile!, "utf8");
  expect(downloadedLargeCsv).toBe(expectedLargeCsv);
  expect(Buffer.byteLength(downloadedLargeCsv)).toBeGreaterThan(1_000_000);
  const downloadedRows = downloadedLargeCsv.split("\n");
  expect(downloadedRows[1]).toBe("First Saved Decision,1");
  expect(downloadedRows.at(-2)).toBe(`Last Saved Decision,${largeRowCount}`);
  expect(downloadedRows).toHaveLength(largeRowCount + 2);
  await expect
    .poll(async () => (await getExportState()).largeCsvResponseCount)
    .toBe(largeExportState.largeCsvResponseCount + 1);

  const interruptedLargeExportState = await getExportState();
  await page.request.post("/__test/exports/large-next");
  await page.request.post("/__test/exports/truncate-next");
  await downloadButton.click();

  await expect(page.getByTestId("status-impact-history-csv-error")).toHaveText(
    "The CSV download failed or was interrupted. No file was saved. Please try again.",
  );
  expect(downloads).toEqual([
    "change-42-impact-history.csv",
    "change-42-impact-history.csv",
  ]);
  await expect
    .poll(async () => (await getExportState()).truncatedCsvResponseCount)
    .toBe(interruptedLargeExportState.truncatedCsvResponseCount + 1);
  await expect
    .poll(async () => (await getExportState()).truncatedLargeCsvResponseCount)
    .toBe(interruptedLargeExportState.truncatedLargeCsvResponseCount + 1);
  const interruptedLargeCsvByteCount = (await getExportState()).truncatedLargeCsvBytesSent;
  expect(interruptedLargeCsvByteCount).toBeGreaterThan(Buffer.byteLength(expectedLargeCsv) * 0.95);
  expect(interruptedLargeCsvByteCount).toBeLessThan(Buffer.byteLength(expectedLargeCsv));

  await page.request.post("/__test/exports/large-next");
  const retryDownloadEvent = page.waitForEvent("download");
  await downloadButton.click();
  const retriedLargeDownload = await retryDownloadEvent;

  expect(retriedLargeDownload.suggestedFilename()).toBe("change-42-impact-history.csv");
  expect(downloads).toEqual([
    "change-42-impact-history.csv",
    "change-42-impact-history.csv",
    "change-42-impact-history.csv",
  ]);
  const retriedLargeDownloadedFile = await retriedLargeDownload.path();
  expect(retriedLargeDownloadedFile).not.toBeNull();
  const retriedLargeCsv = await readFile(retriedLargeDownloadedFile!, "utf8");
  expect(retriedLargeCsv).toBe(expectedLargeCsv);
  expect(Buffer.byteLength(retriedLargeCsv)).toBeGreaterThan(1_000_000);
  const retriedLargeRows = retriedLargeCsv.split("\n");
  expect(retriedLargeRows[1]).toBe("First Saved Decision,1");
  expect(retriedLargeRows.at(-2)).toBe(`Last Saved Decision,${largeRowCount}`);
  expect(retriedLargeRows).toHaveLength(largeRowCount + 2);
  await expect(page.getByTestId("status-impact-history-csv-error")).toHaveCount(0);
  await expect
    .poll(async () => (await getExportState()).largeCsvResponseCount)
    .toBe(interruptedLargeExportState.largeCsvResponseCount + 1);
  await expect
    .poll(async () => (await getExportState()).csvRequestCount)
    .toBeGreaterThanOrEqual(interruptedLargeExportState.csvRequestCount + 2);
});

test("a signed-in administrator can download every page of billing history as CSV, including when history is empty", async ({ page }) => {
  const workspaceId = "billing-history-browser-workspace";
  const switchedWorkspaceId = "billing-history-switched-workspace";
  const thirdWorkspaceId = "billing-history-third-workspace";
  const historyRequests: { workspaceId: string | null; cursor: string | null }[] = [];
  const authResponses: string[] = [];
  const downloads: string[] = [];
  const failedHistoryRequests: string[] = [];
  let activeWorkspaceId = workspaceId;
  let returnEmptyHistory = false;
  let failNextHistoryRequest = false;
  let delayNextHistoryResponse = true;
  let delayNextOlderPageResponse = false;
  let multiPageSwitchedExport = false;
  let historyResponseGate = createHistoryResponseGate();
  let olderPageResponseGate = createHistoryResponseGate();
  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  page.on("requestfailed", (request) => {
    if (new URL(request.url()).pathname === "/api/billing/paddle/recovery-history") {
      failedHistoryRequests.push(request.failure()?.errorText ?? "unknown");
    }
  });
  const firstPage = [{
    eventId: "evt-current-page",
    eventType: "subscription.updated",
    occurredAt: "2026-10-20T10:00:00.000Z",
    priceId: "pri-configured",
    canRecover: true,
    status: "pending",
  }];
  const olderPage = [{
    eventId: "evt-older-page",
    eventType: "subscription.canceled",
    occurredAt: "2026-10-19T10:00:00.000Z",
    priceId: null,
    canRecover: false,
    status: "applied",
  }];

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/auth/session") {
      authResponses.push(request.url());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          authenticated: true,
          workspaceAccessRevoked: false,
          user: {
            id: "billing-history-browser-admin",
            role: "admin",
            status: "active",
            workspaceId: activeWorkspaceId,
          },
        }),
      });
      return;
    }
    if (request.method() === "GET" && url.pathname === "/api/workspaces") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            workspace: {
              id: workspaceId,
              name: "Billing history browser workspace",
              organizationSize: null,
              organizationLevel: null,
            },
            role: "admin",
            status: "active",
          },
          {
            workspace: {
              id: switchedWorkspaceId,
              name: "Switched billing history workspace",
              organizationSize: null,
              organizationLevel: null,
            },
            role: "admin",
            status: "active",
          },
          {
            workspace: {
              id: thirdWorkspaceId,
              name: "Third billing history workspace",
              organizationSize: null,
              organizationLevel: null,
            },
            role: "admin",
            status: "active",
          },
        ]),
      });
      return;
    }
    if (request.method() === "GET" && url.pathname === "/api/admin/settings") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ adminTimezone: "UTC" }),
      });
      return;
    }
    if (request.method() === "GET" && url.pathname === "/api/admin/audit") {
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
      return;
    }
    if (request.method() === "GET" && url.pathname === "/api/billing/paddle/ignored-events") {
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
      return;
    }
    if (request.method() === "GET" && url.pathname === "/api/billing/paddle/recovery-history") {
      const cursor = url.searchParams.get("cursor");
      const requestedWorkspaceId = url.searchParams.get("workspaceId");
      historyRequests.push({
        workspaceId: requestedWorkspaceId,
        cursor,
      });
      if (cursor === null) {
        if (failNextHistoryRequest) {
          failNextHistoryRequest = false;
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "Temporary billing history failure" }),
          });
          return;
        }
        if (returnEmptyHistory) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: "[]",
          });
          return;
        }
        if (requestedWorkspaceId === switchedWorkspaceId) {
          const includeOlderPage = multiPageSwitchedExport;
          multiPageSwitchedExport = false;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            ...(includeOlderPage
              ? { headers: { "X-Next-Cursor": "billing-history-switched-older-page" } }
              : {}),
            body: JSON.stringify([{
              eventId: "evt-switched-workspace",
              eventType: "subscription.created",
              occurredAt: "2026-10-21T10:00:00.000Z",
              priceId: "pri-switched",
              canRecover: true,
              status: "pending",
            }]),
          });
          return;
        }
        if (delayNextHistoryResponse) {
          delayNextHistoryResponse = false;
          const responseGate = historyResponseGate;
          responseGate.markStarted();
          await responseGate.response;
        }
        try {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "X-Next-Cursor": "billing-history-older-page" },
            body: JSON.stringify(firstPage),
          });
        } catch (error) {
          if (!request.failure()) throw error;
        }
      } else {
        if (delayNextOlderPageResponse) {
          delayNextOlderPageResponse = false;
          const responseGate = olderPageResponseGate;
          responseGate.markStarted();
          await responseGate.response;
        }
        try {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(olderPage),
          });
        } catch (error) {
          if (!request.failure()) throw error;
        }
      }
      return;
    }

    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({
        error: `Unexpected browser fixture request: ${request.method()} ${url.pathname}`,
      }),
    });
  });

  await page.goto("/app/admin/audit");
  await expect.poll(() => authResponses.length).toBeGreaterThan(0);
  await expect(page.getByRole("heading", { name: "Administration" })).toBeVisible();
  await expect(page.getByTestId("panel-paddle-event-recovery")).toBeVisible();
  await expect(page.getByTestId("button-export-paddle-events")).toBeEnabled();

  const downloadEvent = page.waitForEvent("download");
  const exportButton = page.getByTestId("button-export-paddle-events");
  await exportButton.click();
  await historyResponseGate.started;
  await expect(exportButton).toBeDisabled();
  await expect(exportButton).toHaveText("Exporting…");
  await exportButton.dispatchEvent("click");
  await exportButton.dispatchEvent("click");
  await expect.poll(() => historyRequests.length).toBe(1);
  expect(historyRequests).toEqual([{ workspaceId, cursor: null }]);
  historyResponseGate.releaseResponse();
  const download = await downloadEvent;

  expect(download.suggestedFilename()).toMatch(/^paddle-billing-history-\d{4}-\d{2}-\d{2}\.csv$/);
  expect(downloads).toEqual([download.suggestedFilename()]);
  await expect(exportButton).toBeEnabled();
  const downloadedFile = await download.path();
  expect(downloadedFile).not.toBeNull();
  expect(await readFile(downloadedFile!, "utf8")).toBe(
    '\uFEFF"Event ID","Event type","Date","Price ID","Recovery status"\r\n' +
    '"evt-current-page","subscription.updated","2026-10-20T10:00:00.000Z","pri-configured","Ready to recover"\r\n' +
    '"evt-older-page","subscription.canceled","2026-10-19T10:00:00.000Z","","Applied"\r\n',
  );
  expect(historyRequests).toEqual([
    { workspaceId, cursor: null },
    { workspaceId, cursor: "billing-history-older-page" },
  ]);

  const laterPageCancelGate = createHistoryResponseGate();
  olderPageResponseGate = laterPageCancelGate;
  delayNextOlderPageResponse = true;
  const downloadsBeforeLaterPageCancel = [...downloads];
  const failedRequestsBeforeLaterPageCancel = failedHistoryRequests.length;
  await exportButton.click();
  await laterPageCancelGate.started;
  expect(historyRequests.slice(-2)).toEqual([
    { workspaceId, cursor: null },
    { workspaceId, cursor: "billing-history-older-page" },
  ]);

  const cancelLaterPageExportButton = page.getByTestId("button-cancel-paddle-export");
  await expect(cancelLaterPageExportButton).toBeVisible();
  await cancelLaterPageExportButton.click();
  await expect.poll(() => failedHistoryRequests.length).toBeGreaterThan(failedRequestsBeforeLaterPageCancel);
  expect(failedHistoryRequests.at(-1)).toMatch(/(?:ERR_ABORTED|NS_BINDING_ABORTED|abort(?:ed)?|cancel(?:led|ed))/i);
  laterPageCancelGate.releaseResponse();
  await expect(exportButton).toBeEnabled();
  await expect(exportButton).toHaveText("Export CSV");
  await expect(page.getByTestId("button-cancel-paddle-export")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(downloads).toEqual(downloadsBeforeLaterPageCancel);

  const manualCancelGate = createHistoryResponseGate();
  historyResponseGate = manualCancelGate;
  delayNextHistoryResponse = true;
  const downloadsBeforeManualCancel = [...downloads];
  const failedRequestsBeforeManualCancel = failedHistoryRequests.length;
  await exportButton.click();
  await manualCancelGate.started;
  const cancelExportButton = page.getByTestId("button-cancel-paddle-export");
  await expect(cancelExportButton).toBeVisible();
  await cancelExportButton.click();
  await expect.poll(() => failedHistoryRequests.length).toBeGreaterThan(failedRequestsBeforeManualCancel);
  expect(failedHistoryRequests.at(-1)).toMatch(/(?:ERR_ABORTED|NS_BINDING_ABORTED|abort(?:ed)?|cancel(?:led|ed))/i);
  manualCancelGate.releaseResponse();
  await expect(exportButton).toBeEnabled();
  await expect(exportButton).toHaveText("Export CSV");
  await expect(page.getByTestId("button-cancel-paddle-export")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(downloads).toEqual(downloadsBeforeManualCancel);

  const abortedResponseGate = createHistoryResponseGate();
  historyResponseGate = abortedResponseGate;
  delayNextHistoryResponse = true;
  const downloadsBeforeNavigation = [...downloads];
  const failedRequestsBeforeNavigation = failedHistoryRequests.length;
  await page.getByTestId("button-export-paddle-events").click();
  await abortedResponseGate.started;
  await expect(page.getByTestId("button-export-paddle-events")).toBeDisabled();
  await page.getByRole("link", { name: "Delivery history" }).click();
  await expect(page.getByTestId("button-export-paddle-events")).toHaveCount(0);
  await expect.poll(() => failedHistoryRequests.length).toBeGreaterThan(failedRequestsBeforeNavigation);
  expect(failedHistoryRequests.at(-1)).toMatch(/(?:ERR_ABORTED|NS_BINDING_ABORTED|abort(?:ed)?|cancel(?:led|ed))/i);
  abortedResponseGate.releaseResponse();

  await page.getByRole("link", { name: "Audit Log" }).click();
  const returnedExportButton = page.getByTestId("button-export-paddle-events");
  await expect(returnedExportButton).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const returnedDownloadEvent = page.waitForEvent("download");
  await returnedExportButton.click();
  const returnedDownload = await returnedDownloadEvent;
  expect(returnedDownload.suggestedFilename()).toMatch(/^paddle-billing-history-\d{4}-\d{2}-\d{2}\.csv$/);
  expect(downloads).toEqual([...downloadsBeforeNavigation, returnedDownload.suggestedFilename()]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  const returnedFile = await returnedDownload.path();
  expect(returnedFile).not.toBeNull();
  expect(await readFile(returnedFile!, "utf8")).toContain('"evt-current-page"');

  returnEmptyHistory = true;
  const emptyHistoryDownloadEvent = page.waitForEvent("download");
  await page.getByTestId("button-export-paddle-events").click();
  const emptyHistoryDownload = await emptyHistoryDownloadEvent;

  expect(emptyHistoryDownload.suggestedFilename()).toMatch(/^paddle-billing-history-\d{4}-\d{2}-\d{2}\.csv$/);
  expect(downloads).toEqual([
    ...downloadsBeforeNavigation,
    returnedDownload.suggestedFilename(),
    emptyHistoryDownload.suggestedFilename(),
  ]);
  const emptyHistoryFile = await emptyHistoryDownload.path();
  expect(emptyHistoryFile).not.toBeNull();
  expect(await readFile(emptyHistoryFile!, "utf8")).toBe(
    '\uFEFF"Event ID","Event type","Date","Price ID","Recovery status"\r\n',
  );
  expect(historyRequests.slice(-1)).toEqual([{ workspaceId, cursor: null }]);

  returnEmptyHistory = false;
  failNextHistoryRequest = true;
  const downloadsBeforeFailure = [...downloads];
  await page.getByTestId("button-export-paddle-events").click();

  const exportError = page.getByRole("alert").filter({
    hasText: "Billing history could not be exported. Confirm the active workspace and try again.",
  });
  await expect(exportError).toBeVisible();
  await expect(page.getByTestId("button-export-paddle-events")).toBeEnabled();
  expect(downloads).toEqual(downloadsBeforeFailure);
  expect(historyRequests.at(-1)).toEqual({ workspaceId, cursor: null });

  const retryDownloadEvent = page.waitForEvent("download");
  await page.getByTestId("button-export-paddle-events").click();
  const retryDownload = await retryDownloadEvent;

  expect(retryDownload.suggestedFilename()).toMatch(/^paddle-billing-history-\d{4}-\d{2}-\d{2}\.csv$/);
  expect(downloads).toEqual([...downloadsBeforeFailure, retryDownload.suggestedFilename()]);
  await expect(exportError).toHaveCount(0);
  await expect(page.getByTestId("button-export-paddle-events")).toBeEnabled();
  expect(historyRequests.slice(-3)).toEqual([
    { workspaceId, cursor: null },
    { workspaceId, cursor: null },
    { workspaceId, cursor: "billing-history-older-page" },
  ]);
  const retriedHistoryFile = await retryDownload.path();
  expect(retriedHistoryFile).not.toBeNull();
  expect(await readFile(retriedHistoryFile!, "utf8")).toContain('"evt-current-page"');

  const workspaceSwitchGate = createHistoryResponseGate();
  historyResponseGate = workspaceSwitchGate;
  delayNextHistoryResponse = true;
  const downloadsBeforeWorkspaceSwitch = [...downloads];
  const requestsBeforeWorkspaceSwitch = historyRequests.length;
  const failedRequestsBeforeWorkspaceSwitch = failedHistoryRequests.length;
  await page.getByTestId("button-export-paddle-events").click();
  await workspaceSwitchGate.started;
  expect(historyRequests.at(-1)).toEqual({ workspaceId, cursor: null });

  activeWorkspaceId = switchedWorkspaceId;
  await page.evaluate(() => {
    const channel = new BroadcastChannel("vendors-eye-workspace-change");
    channel.postMessage({
      eventId: `billing-export-workspace-switch-${Date.now()}`,
      sourceId: "billing-export-workspace-switch-test",
    });
    channel.close();
  });

  await expect.poll(() => failedHistoryRequests.length).toBeGreaterThan(failedRequestsBeforeWorkspaceSwitch);
  expect(failedHistoryRequests.at(-1)).toMatch(/(?:ERR_ABORTED|NS_BINDING_ABORTED|abort(?:ed)?|cancel(?:led|ed))/i);
  workspaceSwitchGate.releaseResponse();
  await expect(page.getByTestId("button-export-paddle-events")).toBeEnabled();
  await page.waitForTimeout(100);
  expect(downloads).toEqual(downloadsBeforeWorkspaceSwitch);

  const switchedDownloadEvent = page.waitForEvent("download");
  await page.getByTestId("button-export-paddle-events").click();
  const switchedDownload = await switchedDownloadEvent;
  expect(switchedDownload.suggestedFilename()).toMatch(/^paddle-billing-history-\d{4}-\d{2}-\d{2}\.csv$/);
  const switchedFile = await switchedDownload.path();
  expect(switchedFile).not.toBeNull();
  const switchedCsv = await readFile(switchedFile!, "utf8");
  expect(switchedCsv).toContain('"evt-switched-workspace"');
  expect(switchedCsv).not.toContain('"evt-current-page"');
  expect(downloads).toEqual([...downloadsBeforeWorkspaceSwitch, switchedDownload.suggestedFilename()]);
  expect(historyRequests.slice(requestsBeforeWorkspaceSwitch)).toEqual([
    { workspaceId, cursor: null },
    { workspaceId: switchedWorkspaceId, cursor: null },
  ]);

  const laterPageGate = createHistoryResponseGate();
  olderPageResponseGate = laterPageGate;
  delayNextOlderPageResponse = true;
  multiPageSwitchedExport = true;
  const downloadsBeforeLaterPageSwitch = [...downloads];
  const failedRequestsBeforeLaterPageSwitch = failedHistoryRequests.length;
  await page.getByTestId("button-export-paddle-events").click();
  await laterPageGate.started;
  expect(historyRequests.slice(-2)).toEqual([
    { workspaceId: switchedWorkspaceId, cursor: null },
    { workspaceId: switchedWorkspaceId, cursor: "billing-history-switched-older-page" },
  ]);

  activeWorkspaceId = thirdWorkspaceId;
  await page.evaluate(() => {
    const channel = new BroadcastChannel("vendors-eye-workspace-change");
    channel.postMessage({
      eventId: `billing-export-later-page-workspace-switch-${Date.now()}`,
      sourceId: "billing-export-later-page-workspace-switch-test",
    });
    channel.close();
  });

  await expect.poll(() => failedHistoryRequests.length).toBeGreaterThan(failedRequestsBeforeLaterPageSwitch);
  expect(failedHistoryRequests.at(-1)).toMatch(/(?:ERR_ABORTED|NS_BINDING_ABORTED|abort(?:ed)?|cancel(?:led|ed))/i);
  laterPageGate.releaseResponse();
  await expect(page.getByTestId("button-export-paddle-events")).toBeEnabled();
  await page.waitForTimeout(100);
  expect(downloads).toEqual(downloadsBeforeLaterPageSwitch);
});
