import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("intentionally fails after profile setup", async ({ page }) => {
  const fixturePath = process.env.VENDOR_WATCH_PROFILE_RESTORE_FIXTURE;
  expect(fixturePath).toBeTruthy();
  const state = JSON.parse(
    await readFile(fixturePath!, "utf8"),
  ) as { profile: { companyName: string } | null };
  expect(state.profile?.companyName).toBe("Temporary browser profile");

  await page.setContent("<main>Profile setup completed</main>");
  await expect(page.locator("main")).toHaveText("Profile setup completed");

  throw new Error("Intentional browser failure after profile setup");
});