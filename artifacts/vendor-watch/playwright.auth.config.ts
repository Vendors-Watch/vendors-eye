import { defineConfig, devices } from "@playwright/test";
import path from "node:path";

const baseURL = process.env.VENDOR_WATCH_E2E_BASE_URL;

export default defineConfig({
  testDir: path.resolve(import.meta.dirname, "test/e2e"),
  testMatch: "**/*.spec.ts",
  globalSetup: path.resolve(import.meta.dirname, "test/e2e/global-setup.ts"),
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
      },
    },
    {
      name: "firefox-storage-recovery",
      grep: /keeps notification recovery usable when browser storage is restricted|keeps the shared timezone and admin dates synchronized across open sessions and visibility-only restores|recovers a shared timezone save after a temporary API failure|keeps vendor monitoring and overview accurate after a pending save crosses a full workspace switch|recovers vendor monitoring and overview after a delayed save fails across a full workspace switch|keeps monitoring failure isolated when another workspace is active|refreshes an open member page through BroadcastChannel when localStorage is blocked|refreshes an open member page through storage events when BroadcastChannel is unavailable|recovers protected workspace access through a storage event when localStorage and BroadcastChannel are unavailable|keeps the latest member profile after rapid cross-tab workspace switches and a stale response through (BroadcastChannel with blocked localStorage|BroadcastChannel|storage events)|keeps the latest member profile after leaving and returning during a workspace change( through storage events when BroadcastChannel is unavailable)?|reloads the selected member workspace and profile after returning to settings when browser storage and BroadcastChannel are unavailable|keeps the selected member profile after returning to settings when an older response completes without browser storage or BroadcastChannel/,
      use: {
        ...devices["Desktop Firefox"],
      },
    },
  ],
  reporter: process.env.CI
    ? [["line"], ["html", { open: "never" }]]
    : [["list"], ["html", { open: "never" }]],
  outputDir: "test-results/auth",
});
