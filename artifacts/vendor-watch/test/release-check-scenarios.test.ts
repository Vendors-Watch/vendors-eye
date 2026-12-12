import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const packageJsonPath = resolve(import.meta.dirname, "../package.json");
const playwrightConfigPath = resolve(
  import.meta.dirname,
  "../playwright.auth.config.ts",
);
const e2eSpecPath = resolve(
  import.meta.dirname,
  "./e2e/clerk-account-journeys.spec.ts",
);
const browserSmokePath = resolve(
  import.meta.dirname,
  "./e2e/browser-launch-smoke.mjs",
);

const releaseCriticalTag = "@release-critical";
const storageRecoveryFilter = "browser storage is restricted";
const lifecycleFilter =
  "shared timezone and admin dates synchronized across open sessions and visibility-only restores";
const storageRecoveryJourney =
  "keeps notification recovery usable when browser storage is restricted";
const lifecycleJourney =
  "keeps the shared timezone and admin dates synchronized across open sessions and visibility-only restores";
const pendingMonitoringWorkspaceJourney =
  "keeps vendor monitoring and overview accurate after a pending save crosses a full workspace switch";
const failedMonitoringWorkspaceJourney =
  "recovers vendor monitoring and overview after a delayed save fails across a full workspace switch";
const isolatedMonitoringFailureJourney =
  "keeps monitoring failure isolated when another workspace is active";
const blockedStorageWorkspaceJourney =
  "refreshes an open member page through BroadcastChannel when localStorage is blocked";
const storageEventWorkspaceJourney =
  "refreshes an open member page through storage events when BroadcastChannel is unavailable";

const expectedReleaseFilters = [
  releaseCriticalTag,
  storageRecoveryFilter,
  lifecycleFilter,
];
const retryJourney = "recovers a shared timezone save after a temporary API failure";
const expectedFirefoxFilters = [
  storageRecoveryJourney,
  lifecycleJourney,
  retryJourney,
  pendingMonitoringWorkspaceJourney,
  failedMonitoringWorkspaceJourney,
  isolatedMonitoringFailureJourney,
  blockedStorageWorkspaceJourney,
  storageEventWorkspaceJourney,
  "recovers protected workspace access through a storage event when localStorage and BroadcastChannel are unavailable",
  "keeps the latest member profile after rapid cross-tab workspace switches and a stale response through (BroadcastChannel with blocked localStorage|BroadcastChannel|storage events)",
  "keeps the latest member profile after leaving and returning during a workspace change( through storage events when BroadcastChannel is unavailable)?",
  "reloads the selected member workspace and profile after returning to settings when browser storage and BroadcastChannel are unavailable",
  "keeps the selected member profile after returning to settings when an older response completes without browser storage or BroadcastChannel",
];

function splitFilters(expression: string): string[] {
  const filters: string[] = [];
  let currentFilter = "";
  let groupDepth = 0;

  for (const character of expression) {
    if (character === "(") groupDepth += 1;
    if (character === ")" && groupDepth > 0) groupDepth -= 1;

    if (character === "|" && groupDepth === 0) {
      if (currentFilter.trim()) filters.push(currentFilter.trim());
      currentFilter = "";
    } else {
      currentFilter += character;
    }
  }

  if (currentFilter.trim()) filters.push(currentFilter.trim());
  return filters;
}

function projectSource(source: string, projectName: string): string {
  const projectStart = source.indexOf(`name: "${projectName}"`);
  if (projectStart === -1) {
    throw new Error(
      `Release-check contract could not find the ${projectName} Playwright project.`,
    );
  }

  const nextProject = source.indexOf('name: "', projectStart + 1);
  return source.slice(
    projectStart,
    nextProject === -1 ? source.length : nextProject,
  );
}

function projectFilters(source: string, projectName: string): string[] {
  const project = projectSource(source, projectName);
  const grep = project.match(/grep:\s*\/([^/]+)\//)?.[1];
  return grep ? splitFilters(grep) : [];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("release-check scenario contract", () => {
  it("keeps the release command, Chromium, Firefox, and E2E journey titles aligned", () => {
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    const releaseCommand = packageJson.scripts?.["test:e2e:release-check"];
    if (!releaseCommand) {
      throw new Error(
        "Release-check contract could not find scripts.test:e2e:release-check in artifacts/vendor-watch/package.json.",
      );
    }
    expect(packageJson.scripts?.["pretest:e2e:release-check"]).toBe(
      "pnpm run test:e2e:install-browsers",
    );
    expect(packageJson.scripts?.["test:e2e:install-browsers"]).toBe(
      "playwright install chromium firefox",
    );
    expect(packageJson.scripts?.["test:e2e:smoke-browsers"]).toBe(
      "node test/e2e/browser-launch-smoke.mjs",
    );
    const browserSmoke = readFileSync(browserSmokePath, "utf8");
    expect(browserSmoke).not.toMatch(/CLERK|DATABASE|VENDOR_WATCH_E2E/);
    expect(browserSmoke).not.toContain("fetch(");
    expect(browserSmoke).toContain("chromium");
    expect(browserSmoke).toContain("firefox");

    const releaseFilterExpression = releaseCommand.match(/-g "([^"]+)"/)?.[1];
    if (!releaseFilterExpression) {
      throw new Error(
        "Release-check contract could not find the -g scenario filter in artifacts/vendor-watch/package.json.",
      );
    }
    const releaseFilters = splitFilters(releaseFilterExpression);
    expect(
      releaseFilters,
      "The release command's targeted journeys changed; update this contract and both browser projects together.",
    ).toEqual(expectedReleaseFilters);

    const playwrightConfig = readFileSync(playwrightConfigPath, "utf8");
    const chromiumFilters = projectFilters(playwrightConfig, "chromium");
    const firefoxFilters = projectFilters(
      playwrightConfig,
      "firefox-storage-recovery",
    );

    expect(
      chromiumFilters,
      "Chromium must inherit the release command's global -g filter instead of defining a separate project filter.",
    ).toEqual([]);
    expect(
      releaseFilters,
      "Chromium's effective release-check filter no longer matches the release command's targeted journeys.",
    ).toEqual(expectedReleaseFilters);
    expect(
      firefoxFilters,
      "Firefox's storage-recovery project filter must keep the full recovery and lifecycle E2E titles in sync.",
    ).toEqual(expectedFirefoxFilters);
    for (const releaseFilter of [
      storageRecoveryFilter,
      lifecycleFilter,
      retryJourney,
      failedMonitoringWorkspaceJourney,
      isolatedMonitoringFailureJourney,
      blockedStorageWorkspaceJourney,
      storageEventWorkspaceJourney,
    ]) {
      expect(
        firefoxFilters.some((filter) => filter.includes(releaseFilter)),
        `Firefox's project filter no longer matches the release command's "${releaseFilter}" journey.`,
      ).toBe(true);
    }

    const e2eSpec = readFileSync(e2eSpecPath, "utf8");
    expect(
      e2eSpec,
      `The release-check lifecycle journey is missing or renamed: "${lifecycleJourney}".`,
    ).toMatch(new RegExp(`test\\("${escapeRegExp(lifecycleJourney)}"`));
    expect(
      e2eSpec,
      `The release-check storage-recovery journey is missing or renamed: "${storageRecoveryJourney}".`,
    ).toMatch(new RegExp(`test\\("${escapeRegExp(storageRecoveryJourney)}"`));
    expect(
      e2eSpec,
      `The pending monitoring workspace-switch journey is missing or no longer release-critical: "${pendingMonitoringWorkspaceJourney}".`,
    ).toContain(pendingMonitoringWorkspaceJourney);
    expect(e2eSpec).toContain(
      "test(`@release-critical ${scenario.title}`",
    );
    expect(
      e2eSpec,
      `The failed monitoring workspace-switch journey is missing or no longer release-critical: "${failedMonitoringWorkspaceJourney}".`,
    ).toContain(failedMonitoringWorkspaceJourney);
    expect(
      e2eSpec,
      `The isolated monitoring-failure journey is missing or no longer release-critical: "${isolatedMonitoringFailureJourney}".`,
    ).toContain(isolatedMonitoringFailureJourney);
    expect(
      e2eSpec,
      `The blocked-storage workspace-refresh journey is missing or renamed: "${blockedStorageWorkspaceJourney}".`,
    ).toContain(blockedStorageWorkspaceJourney);
    expect(
      e2eSpec,
      `The storage-event workspace-refresh journey is missing or renamed: "${storageEventWorkspaceJourney}".`,
    ).toContain(storageEventWorkspaceJourney);
    expect(
      e2eSpec,
      `The release-critical journey tag is missing from ${e2eSpecPath}.`,
    ).toContain(`test("${releaseCriticalTag}`);
  });
});
