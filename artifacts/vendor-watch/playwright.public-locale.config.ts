import { defineConfig, devices } from "@playwright/test";

const baseURL = "http://127.0.0.1:4178";

export default defineConfig({
  testDir: "test/e2e",
  testMatch: ["public-locale.spec.ts"],
  fullyParallel: true,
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
      name: "firefox-public-locale",
      grep: /keeps its route, query, and fragment across languages and reloads|browser back and forward restore language across public route changes|repeated public language changes restore every page through browser back and forward|account links.*open the intended English routes|header .* link keeps the selected language|footer links keep the selected language|footer .* link opens the intended English account page|footer .* supports keyboard activation|footer .* link survives browser back and forward|legal cross-links keep the selected language|link survives browser back and forward/,
      use: {
        ...devices["Desktop Firefox"],
      },
    },
  ],
  reporter: process.env.CI
    ? [["line"], ["html", { open: "never" }]]
    : [["list"], ["html", { open: "never" }]],
  outputDir: "test-results/public-locale",
  webServer: {
    command: "pnpm exec vite --config vite.config.ts",
    url: `${baseURL}/privacy`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    env: {
      BASE_PATH: "/",
      PORT: "4178",
    },
  },
});
