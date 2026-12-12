import { expect, test } from "@playwright/test";
import {
  renderUrgentAlertEmail,
  renderWeeklyDigestEmail,
} from "../src/lib/vendor-watch-email-templates";
import { renderVendorWatchTransactionalEmail } from "../src/lib/vendor-watch-transactional-email-templates";

const digest = renderWeeklyDigestEmail({
  workspaceName: "Acme engineering",
  generatedAt: new Date("2026-10-02T09:15:00Z"),
  unresolvedCount: 1_234_567,
  upcomingCount: 9_876_543,
  changes: [{
    id: 1,
    vendorName: "Example AI",
    title: "Standard model retires on 30 November",
    summary: "The standard endpoint is being retired.",
    category: "deprecation",
    severity: "high",
    score: 88,
    effectiveDate: "2026-11-30",
    confidence: 91,
    analysisStatus: "complete",
    recommendation: "Test the replacement in staging.",
  }],
});
const transactionalEmail = renderVendorWatchTransactionalEmail({
  subject: "Finish setting up Northstar Engineering in Vendors Eye",
  preheader: "Your provider monitoring setup is ready to continue.",
  heading: "Your setup is ready when you are",
  introduction: "Your Northstar Engineering workspace is waiting for a few setup choices.",
  actionLabel: "Continue workspace setup",
  actionUrl: "https://vendorseye.com/",
  details: ["Choose providers, map one service, review one change, then configure alerts."],
  footnote: "This is the only setup reminder we’ll send.",
});

const commonInboxWidths = [280, 300, 320, 375, 414, 600];
const compactUrgentWidths = [240, 280, 300];
const longModelId = "provider-family/very-long-model-identifier-with-build-region-and-version-details-2026-10-02-production-release-candidate";
const urgentAlert = renderUrgentAlertEmail({
  workspaceName: "Acme engineering",
  vendorName: "Example AI",
  title: "Standard model retires on 30 November",
  modelId: longModelId,
  summary: "The standard endpoint is being retired.",
  whyItMatters: "Existing integrations may stop working after the retirement date.",
  recommendation: "Test the replacement in staging before the retirement date.",
  score: 88,
  threshold: 80,
  effectiveDate: "2026-11-30",
  detectedAt: new Date("2026-10-02T09:15:00Z"),
  severity: "high",
  confidence: 91,
  category: "deprecation",
  impactedAreas: ["API compatibility"],
  evidenceUrl: "https://example.com/provider/retirement-notice",
});

const longProviderName = "provider-name-that-is-deliberately-too-long-to-fit-without-wrapping-".repeat(3);
const longWorkspaceName = "workspace-name-that-is-deliberately-too-long-to-fit-without-wrapping-".repeat(3);
const longNameUrgentAlert = renderUrgentAlertEmail({
  workspaceName: longWorkspaceName,
  vendorName: longProviderName,
  title: "Standard model retires on 30 November",
  modelId: longModelId,
  summary: "The standard endpoint is being retired.",
  whyItMatters: "Existing integrations may stop working after the retirement date.",
  recommendation: "Test the replacement in staging before the retirement date.",
  score: 88,
  threshold: 80,
  effectiveDate: "2026-11-30",
  detectedAt: new Date("2026-10-02T09:15:00Z"),
  severity: "high",
  confidence: 91,
  category: "deprecation",
  impactedAreas: ["API compatibility"],
  evidenceUrl: "https://example.com/provider/retirement-notice",
});
const longNameWeeklyDigest = renderWeeklyDigestEmail({
  workspaceName: longWorkspaceName,
  generatedAt: new Date("2026-10-02T09:15:00Z"),
  unresolvedCount: 1,
  upcomingCount: 1,
  changes: [{
    id: 1,
    vendorName: longProviderName,
    title: "Standard model retires on 30 November",
    modelId: longModelId,
    summary: "The standard endpoint is being retired.",
    category: "deprecation",
    severity: "high",
    score: 88,
    effectiveDate: "2026-11-30",
    confidence: 91,
    analysisStatus: "complete",
    recommendation: "Test the replacement in staging.",
  }],
});

for (const width of [280, 320, 375, 600]) {
  test(`keeps the branded account email readable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(transactionalEmail.html);

    const layout = await page.evaluate(() => {
      const heading = document.querySelector("h1")!;
      const action = document.querySelector('a[href="https://vendorseye.com/"]')!;
      const support = document.querySelector('a[href="mailto:contact@vendorseye.com"]')!;
      const rect = (element: Element) => {
        const bounds = element.getBoundingClientRect();
        return { left: bounds.left, right: bounds.right, width: bounds.width, height: bounds.height };
      };
      return {
        viewportWidth: window.innerWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        heading: rect(heading),
        action: rect(action),
        support: rect(support),
        actionText: action.textContent?.trim(),
      };
    });

    expect(layout.viewportWidth).toBe(width);
    expect(layout.documentScrollWidth).toBeLessThanOrEqual(width);
    expect(layout.bodyScrollWidth).toBeLessThanOrEqual(width);
    expect(layout.actionText).toBe("Continue workspace setup");
    for (const element of [layout.heading, layout.action, layout.support]) {
      expect(element.width).toBeGreaterThan(0);
      expect(element.height).toBeGreaterThan(0);
      expect(element.left).toBeGreaterThanOrEqual(0);
      expect(element.right).toBeLessThanOrEqual(width);
    }
  });
}

for (const width of compactUrgentWidths) {
  test(`keeps the full long urgent alert model ID visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(urgentAlert.html);

    const layout = await page.evaluate(() => {
      const modelIdLine = Array.from(document.querySelectorAll("p"))
        .find((element) => element.textContent?.trim().startsWith("Model ID:"));
      const modelId = modelIdLine?.querySelector("span");
      if (!modelIdLine || !modelId) {
        throw new Error("Urgent alert model ID line was not rendered");
      }
      const rect = (element: Element) => {
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          width: bounds.width,
          height: bounds.height,
        };
      };
      const range = document.createRange();
      range.selectNodeContents(modelId);

      return {
        viewportWidth: window.innerWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        modelIdText: modelId.textContent,
        line: rect(modelIdLine),
        value: rect(modelId),
        valueClientWidth: modelId.clientWidth,
        valueScrollWidth: modelId.scrollWidth,
        textLines: Array.from(range.getClientRects(), (bounds) => ({
          left: bounds.left,
          right: bounds.right,
          width: bounds.width,
          height: bounds.height,
        })),
      };
    });

    expect(layout.viewportWidth).toBe(width);
    expect(layout.documentScrollWidth, "the urgent alert must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.bodyScrollWidth, "the urgent alert body must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.modelIdText).toBe(longModelId);
    expect(layout.line.width).toBeGreaterThan(0);
    expect(layout.line.height).toBeGreaterThan(0);
    expect(layout.line.left).toBeGreaterThanOrEqual(0);
    expect(layout.line.right).toBeLessThanOrEqual(width);
    expect(layout.value.width).toBeGreaterThan(0);
    expect(layout.value.height).toBeGreaterThan(0);
    expect(layout.valueScrollWidth).toBeLessThanOrEqual(layout.valueClientWidth);
    expect(layout.textLines.length).toBeGreaterThan(1);

    for (const line of layout.textLines) {
      expect(line.width).toBeGreaterThan(0);
      expect(line.height).toBeGreaterThan(0);
      expect(line.left).toBeGreaterThanOrEqual(0);
      expect(line.right).toBeLessThanOrEqual(width);
    }
  });

  test(`keeps urgent alert content and action visible without overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(urgentAlert.html);

    const layout = await page.evaluate(() => {
      const rect = (element: Element) => {
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          width: bounds.width,
          height: bounds.height,
        };
      };
      const visible = (element: Element) => {
        const style = getComputedStyle(element);
        const bounds = element.getBoundingClientRect();
        return style.display !== "none"
          && style.visibility !== "hidden"
          && style.opacity !== "0"
          && bounds.width > 0
          && bounds.height > 0;
      };
      const title = document.querySelector("h1")!;
      const nextAction = document.querySelector(".ve-action p")!;
      const evidenceAction = document.querySelector('a[href="https://example.com/provider/retirement-notice"]')!;
      const summaryLabel = Array.from(document.querySelectorAll("p"))
        .find((element) => element.textContent?.trim() === "Evidence-based summary")!;
      const summary = summaryLabel.nextElementSibling!;

      return {
        viewportWidth: window.innerWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        content: [
          { text: title.textContent?.trim(), bounds: rect(title), visible: visible(title) },
          { text: nextAction.textContent?.trim(), bounds: rect(nextAction), visible: visible(nextAction) },
          { text: evidenceAction.textContent?.trim(), bounds: rect(evidenceAction), visible: visible(evidenceAction) },
          { text: summary.textContent?.trim(), bounds: rect(summary), visible: visible(summary) },
        ],
      };
    });

    expect(layout.viewportWidth).toBe(width);
    expect(layout.documentScrollWidth, "the urgent email must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.bodyScrollWidth, "the urgent email body must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.content.map(({ text }) => text)).toEqual([
      "Standard model retires on 30 November",
      "Test the replacement in staging before the retirement date.",
      "Read the source evidence",
      "The standard endpoint is being retired.",
    ]);

    for (const item of layout.content) {
      expect(item.visible).toBe(true);
      expect(item.bounds.width).toBeGreaterThan(0);
      expect(item.bounds.height).toBeGreaterThan(0);
      expect(item.bounds.left).toBeGreaterThanOrEqual(0);
      expect(item.bounds.right).toBeLessThanOrEqual(width);
    }
  });

  test(`wraps long provider and workspace names without overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(longNameUrgentAlert.html);

    const layout = await page.evaluate(() => {
      const inspect = (element: Element) => {
        const bounds = element.getBoundingClientRect();
        return {
          text: element.textContent?.trim() ?? "",
          left: bounds.left,
          right: bounds.right,
          width: bounds.width,
          height: bounds.height,
          clientWidth: (element as HTMLElement).clientWidth,
          scrollWidth: (element as HTMLElement).scrollWidth,
        };
      };
      const provider = document.querySelector(".ve-pill-vendor")!;
      const headerWorkspace = document.querySelector(".ve-header-muted")!;
      const footer = Array.from(document.querySelectorAll(".ve-muted"))
        .find((element) => element.textContent?.includes("You receive this because notifications are enabled"))!;
      return {
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        provider: inspect(provider),
        headerWorkspace: inspect(headerWorkspace),
        footer: inspect(footer),
      };
    });

    expect(layout.documentScrollWidth, "the urgent email must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.bodyScrollWidth, "the urgent email body must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.provider.text).toBe(longProviderName);
    expect(layout.headerWorkspace.text).toContain(longWorkspaceName);
    expect(layout.footer.text).toContain(longWorkspaceName);

    for (const element of [layout.provider, layout.headerWorkspace, layout.footer]) {
      expect(element.width).toBeGreaterThan(0);
      expect(element.height).toBeGreaterThan(0);
      expect(element.left).toBeGreaterThanOrEqual(0);
      expect(element.right).toBeLessThanOrEqual(width);
      expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
    }
  });
}

for (const width of compactUrgentWidths) {
  test(`keeps the full long weekly digest model ID visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(longNameWeeklyDigest.html);

    const layout = await page.evaluate(() => {
      const modelIdLine = Array.from(document.querySelectorAll("p"))
        .find((element) => element.textContent?.trim().startsWith("Model ID:"));
      const modelId = modelIdLine?.querySelector("span");
      if (!modelIdLine || !modelId) {
        throw new Error("Weekly digest model ID line was not rendered");
      }
      const rect = (element: Element) => {
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          width: bounds.width,
          height: bounds.height,
        };
      };
      const range = document.createRange();
      range.selectNodeContents(modelId);

      return {
        viewportWidth: window.innerWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        modelIdText: modelId.textContent,
        line: rect(modelIdLine),
        value: rect(modelId),
        valueClientWidth: modelId.clientWidth,
        valueScrollWidth: modelId.scrollWidth,
        textLines: Array.from(range.getClientRects(), (bounds) => ({
          left: bounds.left,
          right: bounds.right,
          width: bounds.width,
          height: bounds.height,
        })),
      };
    });

    expect(layout.viewportWidth).toBe(width);
    expect(layout.documentScrollWidth, "the digest must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.bodyScrollWidth, "the digest body must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.modelIdText).toBe(longModelId);
    expect(layout.line.width).toBeGreaterThan(0);
    expect(layout.line.height).toBeGreaterThan(0);
    expect(layout.line.left).toBeGreaterThanOrEqual(0);
    expect(layout.line.right).toBeLessThanOrEqual(width);
    expect(layout.value.width).toBeGreaterThan(0);
    expect(layout.value.height).toBeGreaterThan(0);
    expect(layout.valueScrollWidth).toBeLessThanOrEqual(layout.valueClientWidth);
    expect(layout.textLines.length).toBeGreaterThan(1);

    for (const line of layout.textLines) {
      expect(line.width).toBeGreaterThan(0);
      expect(line.height).toBeGreaterThan(0);
      expect(line.left).toBeGreaterThanOrEqual(0);
      expect(line.right).toBeLessThanOrEqual(width);
    }
  });
}

for (const width of commonInboxWidths) {
  test(`keeps both weekly digest totals visible without overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(digest.html);

    const layout = await page.evaluate(() => {
      const rect = (element: Element) => {
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          width: bounds.width,
          height: bounds.height,
        };
      };
      const totals = Array.from(document.querySelectorAll(".ve-digest-total"), (cell) => {
        const card = cell.querySelector("div")!;
        const value = cell.querySelector(".ve-ink")!;
        const label = cell.querySelector(".ve-muted")!;
        const valueStyle = getComputedStyle(value);
        const labelStyle = getComputedStyle(label);

        return {
          card: rect(card),
          cardClientWidth: card.clientWidth,
          cardScrollWidth: card.scrollWidth,
          value: value.textContent?.trim(),
          valueRect: rect(value),
          valueVisible: valueStyle.display !== "none"
            && valueStyle.visibility !== "hidden"
            && valueStyle.opacity !== "0",
          label: label.textContent?.trim(),
          labelRect: rect(label),
          labelVisible: labelStyle.display !== "none"
            && labelStyle.visibility !== "hidden"
            && labelStyle.opacity !== "0",
        };
      });

      return {
        viewportWidth: window.innerWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        totals,
      };
    });

    expect(layout.viewportWidth).toBe(width);
    expect(layout.documentScrollWidth, "the rendered email must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.bodyScrollWidth, "the rendered email body must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.totals).toHaveLength(2);
    expect(layout.totals.map(({ value }) => value)).toEqual(["1234567", "9876543"]);
    expect(layout.totals.map(({ label }) => label)).toEqual([
      "unresolved changes",
      "with upcoming effective dates",
    ]);

    for (const total of layout.totals) {
      expect(total.card.width).toBeGreaterThan(0);
      expect(total.card.height).toBeGreaterThan(0);
      expect(total.card.left).toBeGreaterThanOrEqual(0);
      expect(total.card.right).toBeLessThanOrEqual(width);
      expect(total.cardScrollWidth).toBeLessThanOrEqual(total.cardClientWidth);
      expect(total.valueVisible).toBe(true);
      expect(total.valueRect.left).toBeGreaterThanOrEqual(total.card.left);
      expect(total.valueRect.right).toBeLessThanOrEqual(total.card.right);
      expect(total.valueRect.width).toBeGreaterThan(0);
      expect(total.valueRect.height).toBeGreaterThan(0);
      expect(total.labelVisible).toBe(true);
      expect(total.labelRect.width).toBeGreaterThan(0);
      expect(total.labelRect.height).toBeGreaterThan(0);
      expect(total.labelRect.left).toBeGreaterThanOrEqual(total.card.left);
      expect(total.labelRect.right).toBeLessThanOrEqual(total.card.right);
    }
  });
}

for (const width of compactUrgentWidths) {
  test(`wraps long weekly digest provider and workspace names at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(longNameWeeklyDigest.html);

    const layout = await page.evaluate(() => {
      const inspect = (element: Element) => {
        const bounds = element.getBoundingClientRect();
        return {
          text: element.textContent?.trim() ?? "",
          left: bounds.left,
          right: bounds.right,
          width: bounds.width,
          height: bounds.height,
          clientWidth: (element as HTMLElement).clientWidth,
          scrollWidth: (element as HTMLElement).scrollWidth,
        };
      };
      const provider = document.querySelector(".ve-pill-vendor")!;
      const headerWorkspace = document.querySelector(".ve-header-muted")!;
      const footer = Array.from(document.querySelectorAll(".ve-muted"))
        .find((element) => element.textContent?.includes("You receive this because notifications are enabled"))!;
      const changeCard = document.querySelector(".ve-change-card")!;
      return {
        viewportWidth: window.innerWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        provider: inspect(provider),
        headerWorkspace: inspect(headerWorkspace),
        footer: inspect(footer),
        changeCard: inspect(changeCard),
      };
    });

    expect(layout.viewportWidth).toBe(width);
    expect(layout.documentScrollWidth, "the digest must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.bodyScrollWidth, "the digest body must not widen the viewport").toBeLessThanOrEqual(width);
    expect(layout.provider.text).toBe(longProviderName);
    expect(layout.headerWorkspace.text).toContain(longWorkspaceName);
    expect(layout.footer.text).toContain(longWorkspaceName);

    for (const element of [
      layout.provider,
      layout.headerWorkspace,
      layout.footer,
      layout.changeCard,
    ]) {
      expect(element.width).toBeGreaterThan(0);
      expect(element.height).toBeGreaterThan(0);
      expect(element.left).toBeGreaterThanOrEqual(0);
      expect(element.right).toBeLessThanOrEqual(width);
      expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
    }
  });
}
