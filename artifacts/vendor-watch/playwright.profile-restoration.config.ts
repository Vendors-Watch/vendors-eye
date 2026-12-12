import { defineConfig, devices } from "@playwright/test";
import path from "node:path";

const fixtureDir = path.resolve(
  import.meta.dirname,
  "test/e2e/profile-restoration-runner",
);

export default defineConfig({
  testDir: fixtureDir,
  testMatch: "**/*.spec.ts",
  globalSetup: path.join(fixtureDir, "global-setup.ts"),
  fullyParallel: false,
  retries: 0,
  workers: 1,
  timeout: 15_000,
  reporter: "line",
  outputDir: path.resolve(
    import.meta.dirname,
    "test-results/profile-restoration-runner",
  ),
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
      },
    },
  ],
});