import { defineConfig, devices } from "@playwright/test";

const baseURL = "http://127.0.0.1:4179";

export default defineConfig({
  testDir: "test/e2e",
  testMatch: [
    "history-export.spec.ts",
    "decision-history-recovery.spec.ts",
    "workspace-alerts-setup.spec.ts",
    "admin-digest-recovery.spec.ts",
  ],
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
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
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
      },
    },
    {
      name: "webkit",
      use: {
        ...devices["Desktop Safari"],
      },
    },
  ],
  reporter: process.env.CI
    ? [["line"], ["html", { open: "never" }]]
    : [["list"], ["html", { open: "never" }]],
  outputDir: "test-results/history-export",
  webServer: {
    command: "pnpm exec vite --config test/e2e/history-export.vite.config.ts",
    url: `${baseURL}/test/e2e/history-export-fixture.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    env: {
      BASE_PATH: "/",
      PORT: "4179",
    },
  },
});