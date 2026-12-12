import { chromium, firefox } from "@playwright/test";

const browsers = [
  ["Chromium", chromium],
  ["Firefox", firefox],
];
const failures = [];

for (const [name, browserType] of browsers) {
  let browser;
  try {
    browser = await browserType.launch({ headless: true });
    const page = await browser.newPage();
    await page.close();
    console.log(`${name} browser launch smoke check passed.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${name}: ${message}`);
  } finally {
    await browser?.close().catch(() => {});
  }
}

if (failures.length > 0) {
  console.error("Playwright browser launch smoke check failed.");
  console.error(
    "The browser binary may be installed while native host dependencies are missing.",
  );
  console.error(
    "Install the browsers with host dependencies using: pnpm --filter @workspace/vendor-watch exec playwright install --with-deps chromium firefox",
  );
  for (const failure of failures) {
    console.error(`\n${failure}`);
  }
  process.exitCode = 1;
}
