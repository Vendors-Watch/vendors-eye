import { expect, test as base } from "@playwright/test";
import type { BrowserContext, Page, Route } from "@playwright/test";
import { parse } from "csv-parse/sync";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  assertClerkE2EEmailIsUnverified,
  assertClerkE2EIdentity,
  findClerkUser,
  previewPath,
  revokeClerkUserSessions,
  signInAs,
} from "./clerk.js";

type Diagnostics = {
  console: string[];
  pageErrors: string[];
  network: string[];
};

const test = base.extend<{ diagnostics: Diagnostics }>({
  diagnostics: [
    async ({ page }, use, testInfo) => {
      const diagnostics: Diagnostics = {
        console: [],
        pageErrors: [],
        network: [],
      };
      page.on("console", (message) => {
        diagnostics.console.push(`[${message.type()}] ${message.text()}`);
      });
      page.on("pageerror", (error) => {
        diagnostics.pageErrors.push(error.stack ?? error.message);
      });
      page.on("requestfailed", (request) => {
        diagnostics.network.push(
          `${request.method()} ${sanitizeUrl(request.url())} failed: ${request.failure()?.errorText ?? "unknown"}`,
        );
      });
      page.on("response", (response) => {
        if (response.status() >= 400) {
          diagnostics.network.push(
            `${response.request().method()} ${sanitizeUrl(response.url())} -> ${response.status()}`,
          );
        }
      });

      await use(diagnostics);
      await testInfo.attach("browser-console.log", {
        body:
          diagnostics.console.concat(diagnostics.pageErrors).join("\n") ||
          "No browser console errors.",
        contentType: "text/plain",
      });
      await testInfo.attach("network-errors.log", {
        body:
          diagnostics.network.join("\n") ||
          "No failed requests or error responses.",
        contentType: "text/plain",
      });
    },
    { auto: true },
  ],
});

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}. See test/e2e/README.md.`);
  return value;
}

function sanitizeUrl(value: string): string {
  const url = new URL(value);
  for (const key of [...url.searchParams.keys()]) {
    if (/token|ticket|secret|code|assertion/i.test(key)) {
      url.searchParams.set(key, "[redacted]");
    }
  }
  return url.toString();
}

type InvitationFixture = {
  id: string;
  token: string;
  workspaceId: string;
};

type BillingWorkspaceFixture = {
  billingWorkspaceId: string;
  childWorkspaceId: string;
  periodEndsAt: string;
};

async function seedBillingWorkspaceFixture(
  administratorId: string,
): Promise<BillingWorkspaceFixture> {
  const database = await import("@workspace/db");
  const client = await database.pool.connect();
  const fixture: BillingWorkspaceFixture = {
    billingWorkspaceId: `vendor-watch-e2e-billing-${randomUUID()}`,
    childWorkspaceId: `vendor-watch-e2e-billing-child-${randomUUID()}`,
    periodEndsAt: "2040-03-15T12:00:00.000Z",
  };
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO "vendor_watch_workspaces" ("id", "name", "created_by")
       VALUES ($1, $2, $3)`,
      [fixture.billingWorkspaceId, "Billing Browser Test Workspace", administratorId],
    );
    await client.query(
      `INSERT INTO "vendor_watch_workspaces"
         ("id", "name", "created_by", "billing_owner_workspace_id")
       VALUES ($1, $2, $3, $4)`,
      [
        fixture.childWorkspaceId,
        "Inherited Billing Browser Test Workspace",
        administratorId,
        fixture.billingWorkspaceId,
      ],
    );
    await client.query(
      `INSERT INTO "vendor_watch_members" ("workspace_id", "user_id", "role", "status")
       VALUES ($1, $3, 'admin', 'active'), ($2, $3, 'admin', 'active')`,
      [fixture.billingWorkspaceId, fixture.childWorkspaceId, administratorId],
    );
    await client.query(
      `INSERT INTO "workspace_exposure_profiles"
         ("workspace_id", "company_name", "environment", "data_types", "traffic_tier", "onboarding_complete")
       VALUES ($1, 'Billing Browser Test', 'production', ARRAY['customer data'], 'medium', true),
              ($2, 'Billing Browser Test Child', 'production', ARRAY['customer data'], 'medium', true)`,
      [fixture.billingWorkspaceId, fixture.childWorkspaceId],
    );
    await client.query(
      `INSERT INTO "vendor_watch_subscriptions"
         ("workspace_id", "plan", "status", "paddle_customer_id", "paddle_subscription_id",
          "current_period_ends_at", "cancel_at_period_end")
       VALUES ($1, 'team', 'active', $2, $3, $4, true)`,
      [
        fixture.billingWorkspaceId,
        `ctm-e2e-${randomUUID()}`,
        `sub-e2e-${randomUUID()}`,
        fixture.periodEndsAt,
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return fixture;
}

async function removeBillingWorkspaceFixture(
  fixture: BillingWorkspaceFixture,
): Promise<void> {
  const database = await import("@workspace/db");
  const client = await database.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM "vendor_watch_members"
       WHERE "workspace_id" = ANY($1::text[])`,
      [[fixture.childWorkspaceId, fixture.billingWorkspaceId]],
    );
    await client.query(
      `DELETE FROM "vendor_watch_workspaces" WHERE "id" = $1`,
      [fixture.childWorkspaceId],
    );
    await client.query(
      `DELETE FROM "vendor_watch_workspaces" WHERE "id" = $1`,
      [fixture.billingWorkspaceId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function seedInvitationFixture(
  email: string,
  actorUserId: string,
  expiresAt = new Date(Date.now() + 60 * 60 * 1000),
): Promise<InvitationFixture> {
  const database = await import("@workspace/db");
  const client = await database.pool.connect();
  const fixture: InvitationFixture = {
    id: randomUUID(),
    token: randomBytes(32).toString("base64url"),
    workspaceId: database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  };
  try {
    await client.query(
      `INSERT INTO "vendor_watch_invitations"
         ("id", "workspace_id", "email", "token_hash", "expires_at", "actor_user_id")
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        fixture.id,
        fixture.workspaceId,
        email.trim().toLowerCase(),
        createHash("sha256").update(fixture.token).digest("hex"),
        expiresAt,
        actorUserId,
      ],
    );
  } finally {
    client.release();
  }
  return fixture;
}

async function removeInvitationFixtures(
  fixtures: InvitationFixture[],
  userIds: string[],
): Promise<void> {
  if (fixtures.length === 0) return;
  const database = await import("@workspace/db");
  const client = await database.pool.connect();
  try {
    for (const userId of userIds) {
      await client.query(
        `DELETE FROM "vendor_watch_members"
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [fixtures[0].workspaceId, userId],
      );
    }
    await client.query(
      `DELETE FROM "vendor_watch_invitations"
       WHERE "id" = ANY($1::text[]) AND "workspace_id" = $2`,
      [fixtures.map(({ id }) => id), fixtures[0].workspaceId],
    );
  } finally {
    client.release();
  }
}

async function expectPublicAccess(
  page: Parameters<typeof signInAs>[0],
): Promise<void> {
  await expect(page.getByTestId("link-sign-in")).toBeVisible();
  await expect(page.getByTestId("link-sign-up")).toBeVisible();
  await expect(page.getByTestId("page-overview")).not.toBeVisible();
  await expect(page.getByTestId("page-settings")).not.toBeVisible();
}

test.describe("legacy Clerk email verification journeys", () => {
  test("verifies an invitee, rejects expired and revoked links, accepts the original link, and lets admins request a replacement", async ({
    browser,
    page,
  }) => {
    test.skip(true, "Google OAuth now supplies verified email addresses; Clerk email verification is no longer part of the sign-in flow.");

    const inviteeEmail = env("VENDOR_WATCH_E2E_INVITATION_EMAIL");
    const invitee = await findClerkUser(inviteeEmail);
    assertClerkE2EIdentity(invitee, inviteeEmail, "invitation");
    assertClerkE2EEmailIsUnverified(invitee, inviteeEmail);
    const mismatchedEmail = env("VENDOR_WATCH_E2E_INVITATION_MISMATCH_EMAIL");
    const mismatchedIdentity = await findClerkUser(mismatchedEmail);
    assertClerkE2EIdentity(
      mismatchedIdentity,
      mismatchedEmail,
      "invitation-mismatch",
    );
    const administrator = await findClerkUser(
      env("VENDOR_WATCH_E2E_ADMIN_EMAIL"),
    );
    const inviteeContext = await browser.newContext();
    const inviteePage = await inviteeContext.newPage();
    const mismatchedContext = await browser.newContext();
    const mismatchedPage = await mismatchedContext.newPage();
    let fixture: InvitationFixture | undefined;
    let expiredFixture: InvitationFixture | undefined;
    let revokedFixture: InvitationFixture | undefined;

    try {
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await page.goto(previewPath("/app/admin/members"));
      await expect(page.getByTestId("panel-invite-member")).toBeVisible();

      fixture = await seedInvitationFixture(inviteeEmail, administrator.id);
      const invitationUrl = previewPath(
        `/invite#token=${encodeURIComponent(fixture.token)}`,
      );
      const acceptanceTokens: string[] = [];
      const mismatchedAcceptanceTokens: string[] = [];
      inviteePage.on("request", (request) => {
        if (
          request.method() === "POST" &&
          new URL(request.url()).pathname.endsWith(
            "/workspace-invitations/accept",
          )
        ) {
          const body = request.postDataJSON() as { token?: unknown };
          if (typeof body.token === "string") {
            acceptanceTokens.push(body.token);
          }
        }
      });
      mismatchedPage.on("request", (request) => {
        if (
          request.method() === "POST" &&
          new URL(request.url()).pathname.endsWith(
            "/workspace-invitations/accept",
          )
        ) {
          const body = request.postDataJSON() as { token?: unknown };
          if (typeof body.token === "string") {
            mismatchedAcceptanceTokens.push(body.token);
          }
        }
      });

      await signInAs(mismatchedPage, mismatchedEmail, "INVITATION_MISMATCH");
      await mismatchedPage.goto(invitationUrl);
      await expect(
        mismatchedPage.getByTestId("button-accept-invitation"),
      ).toBeVisible();
      const mismatchedAcceptance = mismatchedPage.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith(
            "/workspace-invitations/accept",
          ),
      );
      await mismatchedPage.getByTestId("button-accept-invitation").click();
      const mismatchedResponse = await mismatchedAcceptance;
      expect(mismatchedResponse.status()).toBe(409);
      await expect(mismatchedResponse.json()).resolves.toMatchObject({
        code: "INVITATION_EMAIL_MISMATCH",
        error: "The invited email address is not on this account",
      });
      await expect(
        mismatchedPage.getByTestId("status-invitation-error"),
      ).toContainText("not on this account");
      await expect
        .poll(() =>
          mismatchedPage.evaluate(() =>
            sessionStorage.getItem("vendors-eye-pending-invitation"),
          ),
        )
        .toBe(fixture.token);
      expect(mismatchedAcceptanceTokens).toEqual([fixture.token]);

      const database = await import("@workspace/db");
      const mismatchMembership = await database.pool.query(
        `SELECT "user_id"
         FROM "vendor_watch_members"
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [fixture.workspaceId, mismatchedIdentity.id],
      );
      expect(mismatchMembership.rows).toEqual([]);
      const stillPendingInvitation = await database.pool.query(
        `SELECT "accepted_at" AS "acceptedAt", "accepted_by" AS "acceptedBy"
         FROM "vendor_watch_invitations"
         WHERE "id" = $1 AND "workspace_id" = $2`,
        [fixture.id, fixture.workspaceId],
      );
      expect(stillPendingInvitation.rows).toEqual([
        { acceptedAt: null, acceptedBy: null },
      ]);

      await signInAs(inviteePage, inviteeEmail, "INVITATION");
      await inviteePage.goto(invitationUrl);
      await expect(
        inviteePage.getByTestId("button-accept-invitation"),
      ).toBeVisible();

      const rejectedAcceptance = inviteePage.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith(
            "/workspace-invitations/accept",
          ),
      );
      await inviteePage.getByTestId("button-accept-invitation").click();
      const unverifiedResponse = await rejectedAcceptance;
      expect(unverifiedResponse.status()).toBe(403);
      await expect(
        inviteePage.getByTestId("status-invitation-error"),
      ).toContainText("invited email address");
      await expect
        .poll(() =>
          inviteePage.evaluate(() =>
            sessionStorage.getItem("vendors-eye-pending-invitation"),
          ),
        )
        .toBe(fixture.token);

      await inviteePage
        .getByTestId("button-invitation-verify-email")
        .click();
      const profile = inviteePage.getByRole("dialog");
      await expect(profile).toBeVisible();
      await expect(profile).toContainText(inviteeEmail);
      await profile
        .getByRole("button", { name: /^verify$/i })
        .click();
      const verificationCode = profile.locator(
        'input[autocomplete="one-time-code"], input[name="code"]',
      ).first();
      await expect(verificationCode).toBeVisible();
      await verificationCode.fill("424242");
      await profile
        .getByRole("button", { name: /verify|continue/i })
        .click();

      await expect
        .poll(async () => {
          const refreshedInvitee = await findClerkUser(inviteeEmail);
          return refreshedInvitee.email_addresses?.find(
            (address) =>
              address.email_address.toLowerCase() ===
              inviteeEmail.toLowerCase(),
          )?.verification?.status;
        })
        .toBe("verified");
      await profile.getByRole("button", { name: /close/i }).click();
      await expect(profile).not.toBeVisible();
      await expect(inviteePage).toHaveURL(invitationUrl);
      await expect(
        inviteePage.getByTestId("button-accept-invitation"),
      ).toBeVisible();
      await expect
        .poll(() =>
          inviteePage.evaluate(() =>
            sessionStorage.getItem("vendors-eye-pending-invitation"),
          ),
        )
        .toBe(fixture.token);

      revokedFixture = await seedInvitationFixture(
        inviteeEmail,
        administrator.id,
      );
      const revokedInvitationUpdate = await database.pool.query(
        `UPDATE "vendor_watch_invitations"
         SET "revoked_at" = NOW(), "revoked_by" = $1
         WHERE "id" = $2 AND "workspace_id" = $3
         RETURNING "revoked_at" AS "revokedAt"`,
        [administrator.id, revokedFixture.id, revokedFixture.workspaceId],
      );
      expect(revokedInvitationUpdate.rows).toHaveLength(1);
      expect(revokedInvitationUpdate.rows[0].revokedAt).toBeInstanceOf(Date);

      const revokedInvitationUrl = previewPath(
        `/invite#token=${encodeURIComponent(revokedFixture.token)}`,
      );
      await inviteePage.goto(revokedInvitationUrl);
      await expect(
        inviteePage.getByTestId("button-accept-invitation"),
      ).toBeVisible();

      const revokedAcceptancePromise = inviteePage.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith(
            "/workspace-invitations/accept",
          ),
      );
      await inviteePage.getByTestId("button-accept-invitation").click();
      const revokedResponse = await revokedAcceptancePromise;
      expect(revokedResponse.status()).toBe(409);
      await expect(revokedResponse.json()).resolves.toMatchObject({
        code: "INVITATION_UNAVAILABLE",
        error: "Invitation is expired, accepted, revoked, or unavailable",
      });
      await expect(
        inviteePage.getByTestId("status-invitation-error"),
      ).toContainText(
        "Contact the workspace administrator for a new link.",
      );
      await expect
        .poll(() =>
          inviteePage.evaluate(() =>
            sessionStorage.getItem("vendors-eye-pending-invitation"),
          ),
        )
        .toBe(revokedFixture.token);
      expect(acceptanceTokens).toEqual([fixture.token, revokedFixture.token]);

      const revokedMembership = await database.pool.query(
        `SELECT "user_id"
         FROM "vendor_watch_members"
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [revokedFixture.workspaceId, invitee.id],
      );
      expect(revokedMembership.rows).toEqual([]);
      const unconsumedRevokedInvitation = await database.pool.query(
        `SELECT "accepted_at" AS "acceptedAt",
                "accepted_by" AS "acceptedBy",
                "revoked_at" AS "revokedAt"
         FROM "vendor_watch_invitations"
         WHERE "id" = $1 AND "workspace_id" = $2`,
        [revokedFixture.id, revokedFixture.workspaceId],
      );
      expect(unconsumedRevokedInvitation.rows).toHaveLength(1);
      expect(unconsumedRevokedInvitation.rows[0]).toMatchObject({
        acceptedAt: null,
        acceptedBy: null,
      });
      expect(unconsumedRevokedInvitation.rows[0].revokedAt).toBeInstanceOf(
        Date,
      );

      expiredFixture = await seedInvitationFixture(
        inviteeEmail,
        administrator.id,
        new Date(Date.now() - 60 * 1000),
      );
      const expiredInvitationUrl = previewPath(
        `/invite#token=${encodeURIComponent(expiredFixture.token)}`,
      );
      await inviteePage.goto(expiredInvitationUrl);
      await expect(
        inviteePage.getByTestId("button-accept-invitation"),
      ).toBeVisible();

      const expiredAcceptancePromise = inviteePage.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith(
            "/workspace-invitations/accept",
          ),
      );
      await inviteePage.getByTestId("button-accept-invitation").click();
      const expiredResponse = await expiredAcceptancePromise;
      expect(expiredResponse.status()).toBe(409);
      await expect(expiredResponse.json()).resolves.toMatchObject({
        code: "INVITATION_UNAVAILABLE",
        error: "Invitation is expired, accepted, revoked, or unavailable",
      });
      await expect(
        inviteePage.getByTestId("status-invitation-error"),
      ).toContainText("Contact the workspace administrator for a new link.");
      await expect
        .poll(() =>
          inviteePage.evaluate(() =>
            sessionStorage.getItem("vendors-eye-pending-invitation"),
          ),
        )
        .toBe(expiredFixture.token);
      expect(acceptanceTokens).toEqual([
        fixture.token,
        revokedFixture.token,
        expiredFixture.token,
      ]);

      const expiredMembership = await database.pool.query(
        `SELECT "user_id"
         FROM "vendor_watch_members"
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [expiredFixture.workspaceId, invitee.id],
      );
      expect(expiredMembership.rows).toEqual([]);
      const unconsumedExpiredInvitation = await database.pool.query(
        `SELECT "accepted_at" AS "acceptedAt", "accepted_by" AS "acceptedBy"
         FROM "vendor_watch_invitations"
         WHERE "id" = $1 AND "workspace_id" = $2`,
        [expiredFixture.id, expiredFixture.workspaceId],
      );
      expect(unconsumedExpiredInvitation.rows).toEqual([
        { acceptedAt: null, acceptedBy: null },
      ]);

      await inviteePage.goto(invitationUrl);
      await expect(
        inviteePage.getByTestId("button-accept-invitation"),
      ).toBeVisible();
      await inviteePage.reload();
      await expect(
        inviteePage.getByTestId("button-accept-invitation"),
      ).toBeVisible();
      await expect
        .poll(() =>
          inviteePage.evaluate(() =>
            sessionStorage.getItem("vendors-eye-pending-invitation"),
          ),
        )
        .toBe(fixture.token);

      const acceptedResponsePromise = inviteePage.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith(
            "/workspace-invitations/accept",
          ),
      );
      await inviteePage.getByTestId("button-accept-invitation").click();
      const acceptedResponse = await acceptedResponsePromise;
      expect(acceptedResponse.status()).toBe(200);
      await expect(acceptedResponse.json()).resolves.toMatchObject({
        workspace: { id: fixture.workspaceId },
        role: "member",
        status: "active",
      });
      expect(acceptanceTokens).toEqual([
        fixture.token,
        revokedFixture.token,
        expiredFixture.token,
        fixture.token,
      ]);
      const membership = await database.pool.query(
        `SELECT "role", "status"
         FROM "vendor_watch_members"
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [fixture.workspaceId, invitee.id],
      );
      expect(membership.rows).toEqual([{ role: "member", status: "active" }]);

      if (!expiredFixture) {
        throw new Error("The expired invitation fixture was not created.");
      }
      await page.reload();
      await expect(page.getByTestId("panel-invite-member")).toBeVisible();
      await expect(
        page.getByTestId(`row-invitation-history-${expiredFixture.id}`),
      ).toContainText("expired");

      let replacementRequestBody: unknown;
      await page.route(/\/api\/workspaces\/[^/]+\/invitations$/, async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        replacementRequestBody = route.request().postDataJSON();
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            id: "browser-test-replacement-invitation",
            workspaceId: expiredFixture!.workspaceId,
            email: inviteeEmail.trim().toLowerCase(),
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000).toISOString(),
            actorUserId: administrator.id,
            deliveryUnknown: false,
            acceptedAt: null,
            createdAt: new Date().toISOString(),
          }),
        });
      });
      const replacementResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith("/invitations"),
      );
      await page
        .getByTestId(`button-send-replacement-${expiredFixture.id}`)
        .click();
      const replacementResponse = await replacementResponsePromise;
      expect(replacementResponse.status()).toBe(201);
      expect(replacementRequestBody).toEqual({ email: inviteeEmail.trim() });
      await expect(
        page.getByTestId(`status-replacement-success-${expiredFixture.id}`),
      ).toContainText("The expired invitation remains in history.");

      const expiredRecordAfterReplacement = await database.pool.query(
        `SELECT "accepted_at" AS "acceptedAt",
                "revoked_at" AS "revokedAt",
                "delivery_unknown" AS "deliveryUnknown"
         FROM "vendor_watch_invitations"
         WHERE "id" = $1 AND "workspace_id" = $2`,
        [expiredFixture.id, expiredFixture.workspaceId],
      );
      expect(expiredRecordAfterReplacement.rows).toEqual([
        {
          acceptedAt: null,
          revokedAt: null,
          deliveryUnknown: false,
        },
      ]);
    } finally {
      try {
        await removeInvitationFixtures(
          [fixture, expiredFixture, revokedFixture].filter(
            (item): item is InvitationFixture => item !== undefined,
          ),
          [invitee.id, mismatchedIdentity.id],
        );
      } finally {
        try {
          await Promise.all([
            revokeClerkUserSessions(invitee),
            revokeClerkUserSessions(mismatchedIdentity),
          ]);
        } finally {
          await Promise.all([
            inviteeContext.close(),
            mismatchedContext.close(),
          ]);
        }
      }
    }
  });

  test("@release-critical keeps Google sign-in readable on phone and desktop", async ({
    page,
  }) => {
    const viewports = [
      { name: "phone", width: 390, height: 844 },
      { name: "desktop", width: 1280, height: 900 },
    ];

    for (const viewport of viewports) {
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.height,
      });

      for (const route of [
        { path: "/sign-in", pageId: "page-sign-in", copy: "Sign in to access your signal room." },
        { path: "/sign-up", pageId: "page-sign-up", copy: "Set up your secure signal room with Google or email." },
      ]) {
        await page.goto(previewPath(route.path));
        await expect(page.getByTestId(route.pageId)).toBeVisible();
        const button = page.getByTestId("button-google-auth");
        await expect(button).toBeVisible();
        await expect(button).toHaveAttribute("href", /\/api\/auth\/google\/start/);
        await expect(button).toContainText("Continue with Google");
        const googleMark = button.locator('[data-testid="google-brand-mark"]');
        await expect(googleMark).toBeVisible();
        await expect(googleMark.locator("path").first()).toBeAttached();
        await expect(page.getByText(route.copy, { exact: true })).toBeVisible();

        const presentation = await button.evaluate((element) => {
          const buttonStyle = getComputedStyle(element);
          const main = element.closest("main");
          const mainStyle = main ? getComputedStyle(main) : null;
          const mark = element.querySelector('[data-testid="google-brand-mark"]');
          const buttonRect = element.getBoundingClientRect();
          const markRect = mark?.getBoundingClientRect();
          const mainRect = main?.getBoundingClientRect();
          const mainContentWidth = main && mainStyle
            ? main.clientWidth - parseFloat(mainStyle.paddingLeft) - parseFloat(mainStyle.paddingRight)
            : 0;
          return {
            buttonWidth: buttonRect.width,
            mainContentWidth,
            buttonHeight: buttonRect.height,
            buttonColor: buttonStyle.color,
            buttonBackground: buttonStyle.backgroundColor,
            buttonTop: buttonRect.top,
            mainTop: mainRect?.top ?? 0,
            previousText: element.previousElementSibling?.textContent?.trim() ?? "",
            nextText: element.nextElementSibling?.textContent?.trim() ?? "",
            markTag: mark?.tagName.toLowerCase() ?? "",
            markPathCount: mark?.querySelectorAll("path").length ?? 0,
            markWidth: markRect?.width ?? 0,
            visible: buttonRect.width > 0 && buttonRect.height > 0,
          };
        });

        expect(presentation.visible, `${route.path} should show the Google option at ${viewport.name} width`).toBe(true);
        expect(Math.abs(presentation.buttonWidth - presentation.mainContentWidth))
          .toBeLessThanOrEqual(2);
        expect(presentation.buttonHeight).toBeGreaterThanOrEqual(48);
        expect(presentation.buttonTop).toBeGreaterThan(presentation.mainTop);
        expect(presentation.previousText).toBe(route.copy);
        expect(presentation.nextText).toContain(
          route.path === "/sign-in" ? "New to Vendors Eye?" : "Already have an account?",
        );
        expect(presentation.markTag).toBe("svg");
        expect(presentation.markPathCount).toBeGreaterThan(0);
        expect(presentation.markWidth).toBeGreaterThanOrEqual(20);

        const contrastRatio = await button.evaluate((element) => {
          const toLinear = (value: number) => {
            const channel = value / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          };
          const luminance = (color: string) => {
            const channels = color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [];
            if (channels.length !== 3) return 0;
            return 0.2126 * toLinear(channels[0]!) +
              0.7152 * toLinear(channels[1]!) +
              0.0722 * toLinear(channels[2]!);
          };
          const style = getComputedStyle(element);
          const foreground = luminance(style.color);
          const background = luminance(style.backgroundColor);
          return (Math.max(foreground, background) + 0.05) /
            (Math.min(foreground, background) + 0.05);
        });
        expect(contrastRatio, `${route.path} button label should meet WCAG AA at ${viewport.name} width`)
          .toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("@release-critical allows an approved Clerk identity into the signal room", async ({
    page,
  }) => {
    await signInAs(page, env("VENDOR_WATCH_E2E_ALLOWED_EMAIL"), "ALLOWED");
    await expect
      .poll(
        async () =>
          (await page
            .getByTestId("page-overview")
            .isVisible()
            .catch(() => false)) ||
          (await page
            .getByTestId("page-onboarding")
            .isVisible()
            .catch(() => false)),
      )
      .toBe(true);
  });

  test("@release-critical keeps a rejected Clerk identity out of protected content", async ({
    page,
  }) => {
    await signInAs(page, env("VENDOR_WATCH_E2E_REJECTED_EMAIL"), "REJECTED");
    await expect(page.getByTestId("status-auth-error")).toContainText(
      "not authorized",
    );
    await expect(page.getByText("Access needs approval.")).toBeVisible();
    await expect(page.getByTestId("page-overview")).not.toBeVisible();
  });

  test("@release-critical shows inherited billing plans without child management controls and blocks members", async ({
    browser,
    page,
  }) => {
    const administrator = await findClerkUser(
      env("VENDOR_WATCH_E2E_ADMIN_EMAIL"),
    );
    const fixture = await seedBillingWorkspaceFixture(administrator.id);
    let memberContext: BrowserContext | undefined;

    try {
      memberContext = await browser.newContext();
      const memberPage = await memberContext.newPage();
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await expect(page.getByTestId("page-overview")).toBeVisible();

      await page.getByTestId("button-workspace-switcher").click();
      await expect(
        page.getByTestId(`button-switch-workspace-${fixture.billingWorkspaceId}`),
      ).toBeVisible();
      await page
        .getByTestId(`button-switch-workspace-${fixture.billingWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Billing Browser Test Workspace",
      );

      const billingPanel = page.getByTestId("panel-settings-billing");
      const billingSummaryResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/billing/paddle/summary",
      );
      await page.getByTestId("link-nav-settings").click();
      await expect(billingPanel).toBeVisible();
      const rootSummaryResponse = await billingSummaryResponse;
      expect(rootSummaryResponse.status()).toBe(200);
      expect(await rootSummaryResponse.json()).toMatchObject({
        workspaceId: fixture.billingWorkspaceId,
        billingWorkspaceName: "Billing Browser Test Workspace",
        inherited: false,
        plan: "team",
        status: "active",
        cancelAtPeriodEnd: true,
        currentPeriodEndsAt: fixture.periodEndsAt,
        canManageSubscription: true,
      });
      await expect(billingPanel).toContainText("Plan");
      await expect(billingPanel).toContainText("team");
      await expect(billingPanel).toContainText("Subscription status");
      await expect(billingPanel).toContainText("active");
      const expectedPeriodEnd = await page.evaluate(
        (periodEndsAt) =>
          new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
            new Date(periodEndsAt),
          ),
        fixture.periodEndsAt,
      );
      await expect(billingPanel).toContainText(expectedPeriodEnd);
      await expect(billingPanel).toContainText(
        `Scheduled for ${expectedPeriodEnd}`,
      );
      await expect(
        page.getByTestId("button-settings-manage-billing"),
      ).toBeVisible();

      await page.getByTestId("button-workspace-switcher").click();
      const childSummaryResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/billing/paddle/summary",
      );
      await page
        .getByTestId(`button-switch-workspace-${fixture.childWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Inherited Billing Browser Test Workspace",
      );
      await expect(billingPanel).toBeVisible();
      const childSummaryResponse = await childSummaryResponsePromise;
      expect(childSummaryResponse.status()).toBe(200);
      expect(await childSummaryResponse.json()).toMatchObject({
        workspaceId: fixture.childWorkspaceId,
        billingWorkspaceName: "Billing Browser Test Workspace",
        inherited: true,
        plan: "team",
        status: "active",
        cancelAtPeriodEnd: true,
        currentPeriodEndsAt: fixture.periodEndsAt,
        canManageSubscription: false,
      });
      await expect(billingPanel).toContainText("team");
      await expect(billingPanel).toContainText("active");
      await expect(billingPanel).toContainText(
        `Billing is managed by Billing Browser Test Workspace.`,
      );
      await expect(billingPanel).toContainText(
        `Scheduled for ${expectedPeriodEnd}`,
      );
      await expect(
        page.getByTestId("button-settings-manage-billing"),
      ).toHaveCount(0);

      await signInAs(
        memberPage,
        env("VENDOR_WATCH_E2E_MEMBER_EMAIL"),
        "MEMBER",
      );
      await expect(memberPage.getByTestId("page-overview")).toBeVisible();
      await memberPage.goto(previewPath("/app/settings"));
      await expect(memberPage.getByTestId("page-settings")).toBeVisible();
      await expect(
        memberPage.getByTestId("panel-settings-billing"),
      ).toHaveCount(0);
      const memberSummaryStatus = await memberPage.evaluate(async () => {
        const response = await fetch("/api/billing/paddle/summary");
        return response.status;
      });
      expect(memberSummaryStatus).toBe(403);
    } finally {
      try {
        await memberContext?.close();
      } finally {
        await removeBillingWorkspaceFixture(fixture);
      }
    }
  });

  test("@release-critical keeps checkout export tied to the workspace confirmed after a cross-tab switch", async ({
    context,
    page,
  }) => {
    const workspaceA = "vendor-watch-e2e-checkout-export-a";
    const workspaceB = "vendor-watch-e2e-checkout-export-b";
    let activeWorkspaceId = workspaceA;
    let holdSessionRefresh = false;
    let holdWorkspaceBSummary = false;
    let holdWorkspaceBHistory = false;
    let releaseSessionRefresh!: () => void;
    let releaseWorkspaceBSummary!: () => void;
    let releaseWorkspaceBHistory!: () => void;
    let resolveSessionRefreshStarted!: () => void;
    let resolveWorkspaceBSummaryStarted!: () => void;
    let resolveWorkspaceBHistoryStarted!: () => void;
    const sessionRefreshRelease = new Promise<void>((resolve) => {
      releaseSessionRefresh = resolve;
    });
    const workspaceBSummaryRelease = new Promise<void>((resolve) => {
      releaseWorkspaceBSummary = resolve;
    });
    const workspaceBHistoryRelease = new Promise<void>((resolve) => {
      releaseWorkspaceBHistory = resolve;
    });
    const sessionRefreshStarted = new Promise<void>((resolve) => {
      resolveSessionRefreshStarted = resolve;
    });
    const workspaceBSummaryStarted = new Promise<void>((resolve) => {
      resolveWorkspaceBSummaryStarted = resolve;
    });
    const workspaceBHistoryStarted = new Promise<void>((resolve) => {
      resolveWorkspaceBHistoryStarted = resolve;
    });
    const secondTab = await context.newPage();
    const fulfillJson = (route: Route, body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    const historyEntry = (
      workspaceId: string,
      id: number,
      transactionId?: string,
    ) => ({
      id,
      transactionId:
        transactionId ??
        (workspaceId === workspaceB
          ? `txn-${workspaceId}, "quoted"\ncontinued`
          : `txn-${workspaceId}`),
      plan: "pro",
      cadence: "monthly",
      environment: "sandbox",
      outcome: "canceled",
      terminalState: "canceled",
      createdAt: `2026-11-07T${id === 101 ? "09" : "10"}:00:00.000Z`,
    });

    await context.route("**/api/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const { pathname } = url;
      const method = request.method();
      const requestPage = request.frame().page();

      if (pathname === "/api/auth/session" && method === "GET") {
        if (requestPage === page && holdSessionRefresh) {
          holdSessionRefresh = false;
          resolveSessionRefreshStarted();
          await sessionRefreshRelease;
        }
        await fulfillJson(route, {
          authenticated: true,
          user: {
            id: "vendor-watch-e2e-checkout-export-admin",
            role: "admin",
            status: "active",
            workspaceId: activeWorkspaceId,
          },
        });
        return;
      }

      if (pathname === "/api/workspaces" && method === "GET") {
        await fulfillJson(route, [workspaceA, workspaceB].map((id, index) => ({
          workspace: {
            id,
            name: `Checkout Export Workspace ${index === 0 ? "A" : "B"}`,
            organizationSize: null,
            organizationLevel: null,
          },
          role: "admin",
          status: "active",
        })));
        return;
      }

      if (pathname === "/api/workspaces/select" && method === "POST") {
        activeWorkspaceId = (request.postDataJSON() as { workspaceId: string }).workspaceId;
        await fulfillJson(route, { activeWorkspaceId });
        return;
      }

      if (pathname === "/api/profile" && method === "GET") {
        await fulfillJson(route, {
          companyName: "Checkout Export Team",
          environment: "production",
          dataTypes: ["customer data"],
          trafficTier: "medium",
          fallbackProvider: null,
          onboardingComplete: true,
          canImportLegacyProfile: false,
        });
        return;
      }

      if (pathname === "/api/billing/paddle/summary" && method === "GET") {
        const requestedWorkspaceId = activeWorkspaceId;
        if (
          requestPage === page &&
          requestedWorkspaceId === workspaceB &&
          holdWorkspaceBSummary
        ) {
          holdWorkspaceBSummary = false;
          resolveWorkspaceBSummaryStarted();
          await workspaceBSummaryRelease;
        }
        await fulfillJson(route, {
          workspaceId: requestedWorkspaceId,
          billingWorkspaceName: `Checkout Export Workspace ${requestedWorkspaceId === workspaceA ? "A" : "B"}`,
          inherited: false,
          plan: "team",
          status: "active",
          cancelAtPeriodEnd: false,
          currentPeriodEndsAt: null,
          canManageSubscription: true,
          pendingCheckout: null,
        });
        return;
      }

      if (pathname === "/api/billing/paddle/checkout-history" && method === "GET") {
        const requestedWorkspaceId = url.searchParams.get("workspaceId");
        if (
          requestPage === page &&
          requestedWorkspaceId === workspaceB &&
          holdWorkspaceBHistory
        ) {
          holdWorkspaceBHistory = false;
          resolveWorkspaceBHistoryStarted();
          await workspaceBHistoryRelease;
        }
        await fulfillJson(
          route,
          requestedWorkspaceId === workspaceA
            ? [historyEntry(workspaceA, 101)]
            : [
                historyEntry(workspaceB, 102),
                historyEntry(
                  workspaceB,
                  103,
                  '=HYPERLINK("https://example.invalid","Open")',
                ),
                historyEntry(workspaceB, 104, "+1+1"),
                historyEntry(workspaceB, 105, "-1+1"),
                historyEntry(workspaceB, 106, "@SUM(1,1)"),
                historyEntry(workspaceB, 107, " \t=1+1"),
              ],
        );
        return;
      }

      await route.continue();
    });

    try {
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await page.goto(previewPath("/app/settings"));
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Checkout Export Workspace A",
      );
      await expect(page.getByTestId("list-settings-checkout-history")).toContainText(
        `txn-${workspaceA}`,
      );
      await expect(page.getByTestId("button-settings-export-checkout-history")).toBeVisible();

      // Warm both workspace query caches so the delayed B summary has stale,
      // same-workspace data available while it refreshes.
      await page.getByTestId("button-workspace-switcher").click();
      await page.getByTestId(`button-switch-workspace-${workspaceB}`).click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Checkout Export Workspace B",
      );
      await expect(page.getByTestId("list-settings-checkout-history")).toContainText(
        `txn-${workspaceB}`,
      );
      await page.getByTestId("button-workspace-switcher").click();
      await page.getByTestId(`button-switch-workspace-${workspaceA}`).click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Checkout Export Workspace A",
      );
      await expect(page.getByTestId("list-settings-checkout-history")).toContainText(
        `txn-${workspaceA}`,
      );

      await secondTab.goto(previewPath("/app"));
      await expect(secondTab.getByTestId("text-active-workspace")).toHaveText(
        "Checkout Export Workspace A",
      );

      holdSessionRefresh = true;
      holdWorkspaceBSummary = true;
      holdWorkspaceBHistory = true;
      await secondTab.getByTestId("button-workspace-switcher").click();
      await secondTab
        .getByTestId(`button-switch-workspace-${workspaceB}`)
        .click();
      await expect(secondTab.getByTestId("text-active-workspace")).toHaveText(
        "Checkout Export Workspace B",
      );
      await sessionRefreshStarted;
      await expect(
        page.getByTestId("button-settings-export-checkout-history"),
      ).toHaveCount(0);

      releaseSessionRefresh();
      await Promise.all([workspaceBSummaryStarted, workspaceBHistoryStarted]);
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Checkout Export Workspace B",
      );
      await expect(
        page.getByTestId("button-settings-export-checkout-history"),
      ).toHaveCount(0);

      const workspaceBHistoryResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/billing/paddle/checkout-history" &&
          new URL(response.url()).searchParams.get("workspaceId") === workspaceB,
      );
      releaseWorkspaceBHistory();
      expect((await workspaceBHistoryResponse).status()).toBe(200);
      await expect(
        page.getByTestId("button-settings-export-checkout-history"),
      ).toHaveCount(0);
      releaseWorkspaceBSummary();

      await expect(page.getByTestId("list-settings-checkout-history")).toContainText(
        `txn-${workspaceB}`,
      );
      await expect(page.getByTestId("list-settings-checkout-history")).toContainText(
        '=HYPERLINK("https://example.invalid","Open")',
      );
      await expect(page.getByTestId("list-settings-checkout-history")).not.toContainText(
        `txn-${workspaceA}`,
      );
      const downloadEvent = page.waitForEvent("download");
      await page.getByTestId("button-settings-export-checkout-history").click();
      const download = await downloadEvent;
      const downloadedFile = await download.path();
      expect(downloadedFile).not.toBeNull();
      const csv = await readFile(downloadedFile!, "utf8");
      const rows = parse(csv, { bom: true, columns: true }) as Record<string, string>[];
      expect(rows.map((row) => row.transaction_id)).toEqual([
        `txn-${workspaceB}, "quoted"\ncontinued`,
        `'=HYPERLINK("https://example.invalid","Open")`,
        "'+1+1",
        "'-1+1",
        "'@SUM(1,1)",
        "' \t=1+1",
      ]);
      expect(csv).not.toContain(`"txn-${workspaceA}"`);
    } finally {
      releaseSessionRefresh();
      releaseWorkspaceBSummary();
      releaseWorkspaceBHistory();
      await secondTab.close();
    }
  });

  test("@release-critical opens subscription management from workspace settings and recovers from a portal error", async ({
    page,
  }) => {
    const administrator = await findClerkUser(
      env("VENDOR_WATCH_E2E_ADMIN_EMAIL"),
    );
    const fixture = await seedBillingWorkspaceFixture(administrator.id);

    try {
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await expect(page.getByTestId("page-overview")).toBeVisible();

      await page.getByTestId("button-workspace-switcher").click();
      await page
        .getByTestId(`button-switch-workspace-${fixture.billingWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Billing Browser Test Workspace",
      );
      await page.getByTestId("link-nav-settings").click();

      const billingPanel = page.getByTestId("panel-settings-billing");
      const manageSubscriptionButton = page.getByTestId(
        "button-settings-manage-billing",
      );
      await expect(billingPanel).toBeVisible();
      await expect(manageSubscriptionButton).toBeVisible();

      let portalSessionRequestCount = 0;
      await page.route(
        "**/api/billing/paddle/portal-session",
        async (route) => {
          portalSessionRequestCount += 1;
          await route.fulfill({
            status: portalSessionRequestCount === 1 ? 502 : 200,
            contentType: "application/json",
            body:
              portalSessionRequestCount === 1
                ? JSON.stringify({ error: "Temporary billing service failure." })
                : JSON.stringify({
                    portalUrl:
                      "https://customer-portal.paddle.com/test-session?token=e2e",
                  }),
          });
        },
      );
      await page.route(
        "https://customer-portal.paddle.com/test-session**",
        async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "<main>Test subscription management portal</main>",
          });
        },
      );

      const failedPortalResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            "/api/billing/paddle/portal-session",
      );
      await manageSubscriptionButton.click();
      const failedResponse = await failedPortalResponse;
      expect(failedResponse.status()).toBe(502);
      expect(portalSessionRequestCount).toBe(1);
      await expect(billingPanel).toBeVisible();
      await expect(page.getByTestId("page-settings")).toBeVisible();
      await expect(
        page.getByTestId("status-settings-billing-error"),
      ).toHaveText("Billing management could not be opened. Please try again.");
      await expect(manageSubscriptionButton).toBeEnabled();

      const successfulPortalResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            "/api/billing/paddle/portal-session",
      );
      const portalNavigation = page.waitForURL(
        "https://customer-portal.paddle.com/test-session?token=e2e",
      );
      await manageSubscriptionButton.click();
      const successfulResponse = await successfulPortalResponse;
      expect(successfulResponse.status()).toBe(200);
      expect(portalSessionRequestCount).toBe(2);
      expect(await successfulResponse.json()).toEqual({
        portalUrl: "https://customer-portal.paddle.com/test-session?token=e2e",
      });
      await portalNavigation;
      await expect(
        page.getByText("Test subscription management portal"),
      ).toBeVisible();
    } finally {
      await removeBillingWorkspaceFixture(fixture);
    }
  });

  test("@release-critical prevents repeated billing clicks from opening duplicate portal sessions", async ({
    page,
  }) => {
    const administrator = await findClerkUser(
      env("VENDOR_WATCH_E2E_ADMIN_EMAIL"),
    );
    const fixture = await seedBillingWorkspaceFixture(administrator.id);
    let releasePortalResponse: (() => void) | undefined;
    let signalPortalRequestStarted: (() => void) | undefined;
    const portalResponseGate = new Promise<void>((resolve) => {
      releasePortalResponse = resolve;
    });
    const portalRequestStarted = new Promise<void>((resolve) => {
      signalPortalRequestStarted = resolve;
    });
    let portalSessionRequestCount = 0;
    let portalNavigationCount = 0;
    const portalUrl =
      "https://customer-portal.paddle.com/single-session?token=e2e";

    try {
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await expect(page.getByTestId("page-overview")).toBeVisible();

      await page.getByTestId("button-workspace-switcher").click();
      await page
        .getByTestId(`button-switch-workspace-${fixture.billingWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Billing Browser Test Workspace",
      );
      await page.getByTestId("link-nav-settings").click();

      const manageSubscriptionButton = page.getByTestId(
        "button-settings-manage-billing",
      );
      await expect(manageSubscriptionButton).toBeVisible();

      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame() && frame.url() === portalUrl) {
          portalNavigationCount += 1;
        }
      });
      await page.route(
        "**/api/billing/paddle/portal-session",
        async (route) => {
          portalSessionRequestCount += 1;
          signalPortalRequestStarted?.();
          await portalResponseGate;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ portalUrl }),
          });
        },
      );
      await page.route("https://customer-portal.paddle.com/**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<main>Test subscription management portal</main>",
        });
      });

      const firstPortalRequest = page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname ===
            "/api/billing/paddle/portal-session",
      );
      await manageSubscriptionButton.click();
      await firstPortalRequest;
      await portalRequestStarted;
      await expect(manageSubscriptionButton).toBeDisabled();

      for (let click = 0; click < 5; click += 1) {
        await manageSubscriptionButton.dispatchEvent("click");
      }
      await page.waitForTimeout(100);
      expect(portalSessionRequestCount).toBe(1);

      const portalResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            "/api/billing/paddle/portal-session",
      );
      releasePortalResponse?.();
      const response = await portalResponse;
      expect(response.status()).toBe(200);
      expect(portalSessionRequestCount).toBe(1);

      await expect(
        page.getByText("Test subscription management portal"),
      ).toBeVisible();
      expect(portalNavigationCount).toBe(1);
    } finally {
      releasePortalResponse?.();
      await removeBillingWorkspaceFixture(fixture);
    }
  });

  test("@release-critical shares one in-flight billing portal session between administrator tabs", async ({
    page,
  }) => {
    const administrator = await findClerkUser(
      env("VENDOR_WATCH_E2E_ADMIN_EMAIL"),
    );
    const fixture = await seedBillingWorkspaceFixture(administrator.id);
    let releasePortalResponse: (() => void) | undefined;
    let signalPortalRequestStarted: (() => void) | undefined;
    const portalResponseGate = new Promise<void>((resolve) => {
      releasePortalResponse = resolve;
    });
    const portalRequestStarted = new Promise<void>((resolve) => {
      signalPortalRequestStarted = resolve;
    });
    let portalSessionRequestCount = 0;
    let secondTab: Page | undefined;
    const portalUrl =
      "https://customer-portal.paddle.com/shared-session?token=e2e";

    try {
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await expect(page.getByTestId("page-overview")).toBeVisible();

      await page.getByTestId("button-workspace-switcher").click();
      await page
        .getByTestId(`button-switch-workspace-${fixture.billingWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Billing Browser Test Workspace",
      );
      await page.getByTestId("link-nav-settings").click();
      const firstTabButton = page.getByTestId("button-settings-manage-billing");
      await expect(firstTabButton).toBeVisible();

      secondTab = await page.context().newPage();
      await secondTab.goto(previewPath("/app"));
      await expect(secondTab.getByTestId("page-overview")).toBeVisible();
      await secondTab.getByTestId("link-nav-settings").click();
      const secondTabButton = secondTab.getByTestId(
        "button-settings-manage-billing",
      );
      await expect(secondTabButton).toBeVisible();

      await page.context().route(
        "**/api/billing/paddle/portal-session",
        async (route) => {
          portalSessionRequestCount += 1;
          signalPortalRequestStarted?.();
          await portalResponseGate;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ portalUrl }),
          });
        },
      );
      await page.context().route(
        "https://customer-portal.paddle.com/**",
        async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "<main>Shared test subscription management portal</main>",
          });
        },
      );

      const firstPortalRequest = page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname ===
            "/api/billing/paddle/portal-session",
      );
      await firstTabButton.click();
      await firstPortalRequest;
      await portalRequestStarted;

      await secondTabButton.click();
      await expect(secondTabButton).toBeDisabled();
      await page.waitForTimeout(100);
      expect(portalSessionRequestCount).toBe(1);

      const firstTabNavigation = page.waitForURL(portalUrl);
      const secondTabNavigation = secondTab.waitForURL(portalUrl);
      releasePortalResponse?.();
      await Promise.all([firstTabNavigation, secondTabNavigation]);
      expect(portalSessionRequestCount).toBe(1);
      await expect(
        page.getByText("Shared test subscription management portal"),
      ).toBeVisible();
      await expect(
        secondTab.getByText("Shared test subscription management portal"),
      ).toBeVisible();
    } finally {
      releasePortalResponse?.();
      await secondTab?.close();
      await removeBillingWorkspaceFixture(fixture);
    }
  });

  test("@release-critical lets administrators retry after a billing portal request stalls", async ({
    page,
  }) => {
    const administrator = await findClerkUser(
      env("VENDOR_WATCH_E2E_ADMIN_EMAIL"),
    );
    const fixture = await seedBillingWorkspaceFixture(administrator.id);
    let releaseStalledPortalResponse: (() => void) | undefined;
    let signalPortalRequestStarted: (() => void) | undefined;
    const portalRequestStarted = new Promise<void>((resolve) => {
      signalPortalRequestStarted = resolve;
    });
    const stalledPortalResponseGate = new Promise<void>((resolve) => {
      releaseStalledPortalResponse = resolve;
    });
    let releaseRetryPortalNavigation: (() => void) | undefined;
    let signalRetryPortalNavigationStarted: (() => void) | undefined;
    const retryPortalNavigationStarted = new Promise<void>((resolve) => {
      signalRetryPortalNavigationStarted = resolve;
    });
    const retryPortalNavigationGate = new Promise<void>((resolve) => {
      releaseRetryPortalNavigation = resolve;
    });
    let portalSessionRequestCount = 0;
    const latePortalUrl =
      "https://customer-portal.paddle.com/stale-session?token=e2e";
    const portalUrl =
      "https://customer-portal.paddle.com/retried-session?token=e2e";

    try {
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await expect(page.getByTestId("page-overview")).toBeVisible();

      await page.getByTestId("button-workspace-switcher").click();
      await page
        .getByTestId(`button-switch-workspace-${fixture.billingWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Billing Browser Test Workspace",
      );
      await page.getByTestId("link-nav-settings").click();

      const billingPanel = page.getByTestId("panel-settings-billing");
      const manageSubscriptionButton = page.getByTestId(
        "button-settings-manage-billing",
      );
      await expect(billingPanel).toBeVisible();
      await expect(manageSubscriptionButton).toBeVisible();

      // Exercise a transport that still delivers a response after its abort
      // signal fires. The UI must rely on the timed-out attempt being stale.
      await page.evaluate(() => {
        const nativeFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const inputUrl = typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
          if (
            new URL(inputUrl, window.location.href).pathname
              === "/api/billing/paddle/portal-session"
            && init?.method === "POST"
          ) {
            return nativeFetch(input, { ...init, signal: undefined });
          }
          return nativeFetch(input, init);
        };
      });

      await page.route(
        "**/api/billing/paddle/portal-session",
        async (route) => {
          portalSessionRequestCount += 1;
          if (portalSessionRequestCount === 1) {
            signalPortalRequestStarted?.();
            await stalledPortalResponseGate;
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ portalUrl: latePortalUrl }),
            }).catch(() => {
              // Cleanup may close the page before this deliberately late reply.
            });
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ portalUrl }),
          });
        },
      );
      await page.route("https://customer-portal.paddle.com/**", async (route) => {
        if (new URL(route.request().url()).pathname === "/retried-session") {
          signalRetryPortalNavigationStarted?.();
          await retryPortalNavigationGate;
        }
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<main>Test subscription management portal</main>",
        });
      });
      await page.clock.install();

      const firstPortalRequest = page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname ===
            "/api/billing/paddle/portal-session",
      );
      await manageSubscriptionButton.click();
      await firstPortalRequest;
      await portalRequestStarted;
      await expect(manageSubscriptionButton).toBeDisabled();
      expect(portalSessionRequestCount).toBe(1);

      await page.clock.fastForward(10_000);
      await expect(
        page.getByTestId("status-settings-billing-error"),
      ).toHaveText(
        "The billing portal request timed out. Please try again.",
      );
      await expect(manageSubscriptionButton).toBeEnabled();
      await expect(manageSubscriptionButton).toHaveText("Try again");
      expect(portalSessionRequestCount).toBe(1);

      const successfulPortalResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            "/api/billing/paddle/portal-session",
      );
      await manageSubscriptionButton.click();
      const response = await successfulPortalResponse;
      expect(response.status()).toBe(200);
      expect(portalSessionRequestCount).toBe(2);
      await retryPortalNavigationStarted;

      const latePortalResponse = page.waitForResponse(
        (lateResponse) =>
          lateResponse.request().method() === "POST" &&
          new URL(lateResponse.url()).pathname
            === "/api/billing/paddle/portal-session",
      );
      const unexpectedStaleNavigation = page
        .waitForURL(latePortalUrl, { timeout: 1_000 })
        .then(
          () => true,
          () => false,
        );
      releaseStalledPortalResponse?.();
      const lateResponse = await latePortalResponse;
      expect(lateResponse.status()).toBe(200);
      expect(await lateResponse.json()).toEqual({ portalUrl: latePortalUrl });
      expect(await unexpectedStaleNavigation).toBe(false);
      await expect(page).toHaveURL(/\/app\/settings$/);
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Billing Browser Test Workspace",
      );
      await expect(
        page.getByTestId("status-settings-billing-error"),
      ).toHaveCount(0);

      const portalNavigation = page.waitForURL(portalUrl);
      releaseRetryPortalNavigation?.();
      await portalNavigation;
      await expect(
        page.getByText("Test subscription management portal"),
      ).toBeVisible();
    } finally {
      releaseStalledPortalResponse?.();
      releaseRetryPortalNavigation?.();
      await removeBillingWorkspaceFixture(fixture);
    }
  });

  test("@release-critical ignores a late billing portal response after switching workspaces", async ({
    page,
  }) => {
    const administrator = await findClerkUser(
      env("VENDOR_WATCH_E2E_ADMIN_EMAIL"),
    );
    const fixture = await seedBillingWorkspaceFixture(administrator.id);
    let releasePortalResponse: (() => void) | undefined;
    let signalPortalRequestStarted: (() => void) | undefined;
    const portalRequestStarted = new Promise<void>((resolve) => {
      signalPortalRequestStarted = resolve;
    });
    const portalResponseGate = new Promise<void>((resolve) => {
      releasePortalResponse = resolve;
    });
    const portalUrl =
      "https://customer-portal.paddle.com/stale-workspace-session?token=e2e";

    try {
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await expect(page.getByTestId("page-overview")).toBeVisible();

      await page.getByTestId("button-workspace-switcher").click();
      await page
        .getByTestId(`button-switch-workspace-${fixture.billingWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Billing Browser Test Workspace",
      );
      await page.getByTestId("link-nav-settings").click();

      const billingPanel = page.getByTestId("panel-settings-billing");
      const manageSubscriptionButton = page.getByTestId(
        "button-settings-manage-billing",
      );
      await expect(billingPanel).toBeVisible();
      await expect(manageSubscriptionButton).toBeVisible();

      await page.route(
        "**/api/billing/paddle/portal-session",
        async (route) => {
          signalPortalRequestStarted?.();
          await portalResponseGate;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ portalUrl }),
          });
        },
      );
      await page.route("https://customer-portal.paddle.com/**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<main>Test subscription management portal</main>",
        });
      });

      const portalSessionResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            "/api/billing/paddle/portal-session",
      );
      await manageSubscriptionButton.click();
      await portalRequestStarted;

      await page.getByTestId("button-workspace-switcher").click();
      await page
        .getByTestId(`button-switch-workspace-${fixture.childWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Inherited Billing Browser Test Workspace",
      );
      await expect(billingPanel).toBeVisible();
      const settingsUrl = page.url();

      const unexpectedPortalNavigation = page
        .waitForURL(portalUrl, { timeout: 1_000 })
        .then(
          () => true,
          () => false,
        );
      releasePortalResponse?.();
      const portalSessionResponse = await portalSessionResponsePromise;
      expect(portalSessionResponse.status()).toBe(200);
      expect(await portalSessionResponse.json()).toEqual({ portalUrl });
      expect(await unexpectedPortalNavigation).toBe(false);
      await expect(page).toHaveURL(settingsUrl);
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Inherited Billing Browser Test Workspace",
      );
      await expect(billingPanel).toContainText(
        "Billing is managed by Billing Browser Test Workspace.",
      );
    } finally {
      releasePortalResponse?.();
      await removeBillingWorkspaceFixture(fixture);
    }
  });

  test("@release-critical keeps a late billing error out of the newly selected workspace", async ({
    page,
  }) => {
    const administrator = await findClerkUser(
      env("VENDOR_WATCH_E2E_ADMIN_EMAIL"),
    );
    const sourceFixture = await seedBillingWorkspaceFixture(administrator.id);
    let destinationFixture: BillingWorkspaceFixture | undefined;
    let releasePortalResponse: (() => void) | undefined;
    let signalPortalRequestStarted: (() => void) | undefined;
    const portalRequestStarted = new Promise<void>((resolve) => {
      signalPortalRequestStarted = resolve;
    });
    const portalResponseGate = new Promise<void>((resolve) => {
      releasePortalResponse = resolve;
    });

    try {
      destinationFixture = await seedBillingWorkspaceFixture(administrator.id);
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await expect(page.getByTestId("page-overview")).toBeVisible();

      await page.getByTestId("button-workspace-switcher").click();
      await page
        .getByTestId(`button-switch-workspace-${sourceFixture.billingWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Billing Browser Test Workspace",
      );
      await page.getByTestId("link-nav-settings").click();

      const billingPanel = page.getByTestId("panel-settings-billing");
      const manageSubscriptionButton = page.getByTestId(
        "button-settings-manage-billing",
      );
      await expect(manageSubscriptionButton).toBeVisible();
      await page.route(
        "**/api/billing/paddle/portal-session",
        async (route) => {
          signalPortalRequestStarted?.();
          await portalResponseGate;
          await route.fulfill({
            status: 502,
            contentType: "application/json",
            body: JSON.stringify({ error: "Temporary billing service failure." }),
          });
        },
      );

      const portalSessionResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            "/api/billing/paddle/portal-session",
      );
      await manageSubscriptionButton.click();
      await portalRequestStarted;

      await page.getByTestId("button-workspace-switcher").click();
      const destinationSummaryResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/billing/paddle/summary",
      );
      await page
        .getByTestId(`button-switch-workspace-${destinationFixture.billingWorkspaceId}`)
        .click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Billing Browser Test Workspace",
      );
      await expect(billingPanel).toBeVisible();
      const destinationSummaryResponse =
        await destinationSummaryResponsePromise;
      expect(destinationSummaryResponse.status()).toBe(200);
      expect(await destinationSummaryResponse.json()).toMatchObject({
        workspaceId: destinationFixture.billingWorkspaceId,
        inherited: false,
        canManageSubscription: true,
      });
      await expect(
        page.getByTestId("button-settings-manage-billing"),
      ).toBeVisible();
      releasePortalResponse?.();

      const portalSessionResponse = await portalSessionResponsePromise;
      expect(portalSessionResponse.status()).toBe(502);
      await expect(
        page.getByTestId("status-settings-billing-error"),
      ).toHaveCount(0);
      await expect(
        page.getByTestId("button-settings-manage-billing"),
      ).toBeEnabled();
    } finally {
      releasePortalResponse?.();
      try {
        if (destinationFixture) {
          await removeBillingWorkspaceFixture(destinationFixture);
        }
      } finally {
        await removeBillingWorkspaceFixture(sourceFixture);
      }
    }
  });

  test("@release-critical recovers when two members race to set up their shared workspace profile", async ({
    browser,
    page,
  }) => {
    const memberContext = await browser.newContext();
    const memberPage = await memberContext.newPage();

    try {
      await Promise.all([
        signInAs(
          page,
          env("VENDOR_WATCH_E2E_ONBOARDING_EMAIL"),
          "ONBOARDING",
        ),
        signInAs(
          memberPage,
          env("VENDOR_WATCH_E2E_MEMBER_EMAIL"),
          "MEMBER",
        ),
      ]);
      await expect(page.getByTestId("page-onboarding")).toBeVisible();
      await expect(memberPage.getByTestId("page-onboarding")).toBeVisible();
      await expect(
        memberPage.getByTestId("panel-import-legacy-profile"),
      ).toBeVisible();

      await page.getByTestId("input-onboarding-company").fill("Browser Supply Co");
      await page.getByTestId("button-onboarding-next").click();
      await page.getByTestId("button-onboarding-next").click();
      await page
        .getByTestId("checkbox-onboarding-data-type-customer-prompts")
        .check();
      await page
        .getByTestId("checkbox-onboarding-data-type-source-code")
        .check();
      await page.getByTestId("button-onboarding-next").click();
      await page.getByTestId("button-onboarding-traffic-high").click();
      await page.getByTestId("button-onboarding-next").click();

      let releaseActions!: () => void;
      const actionGate = new Promise<void>((resolve) => {
        releaseActions = resolve;
      });
      let releaseArrivals!: () => void;
      const bothActionsArrived = new Promise<void>((resolve) => {
        releaseArrivals = resolve;
      });
      let actionCount = 0;
      const holdSetupRequest = async (route: Route) => {
        const request = route.request();
        const pathname = new URL(request.url()).pathname;
        const isManualSetup =
          request.method() === "PATCH" && pathname.endsWith("/profile");
        const isLegacyImport =
          request.method() === "POST" &&
          pathname.endsWith("/profile/import-legacy");

        if (!isManualSetup && !isLegacyImport) {
          await route.continue();
          return;
        }

        actionCount += 1;
        if (actionCount === 2) {
          releaseArrivals();
          releaseActions();
        }
        await actionGate;
        await route.continue();
      };
      await Promise.all([
        page.route("**/profile**", holdSetupRequest),
        memberPage.route("**/profile**", holdSetupRequest),
      ]);

      const manualResponsePromise = page.waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === "PATCH" &&
          new URL(response.url()).pathname.endsWith("/profile")
        );
      });
      const importResponsePromise = memberPage.waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === "POST" &&
          new URL(response.url()).pathname.endsWith("/profile/import-legacy")
        );
      });
      await Promise.all([
        page.getByTestId("button-complete-onboarding").click(),
        memberPage.getByTestId("button-import-legacy-profile").click(),
      ]);
      await bothActionsArrived;
      const [manualResponse, importResponse] = await Promise.all([
        manualResponsePromise,
        importResponsePromise,
      ]);
      await Promise.all([
        page.unroute("**/profile**"),
        memberPage.unroute("**/profile**"),
      ]);

      expect([manualResponse.status(), importResponse.status()].sort()).toEqual([
        200,
        409,
      ]);
      const manualBody = await manualResponse.json();
      const importBody = await importResponse.json();
      const manualWon = manualResponse.status() === 200;
      const winnerPage = manualWon ? page : memberPage;
      const losingPage = manualWon ? memberPage : page;
      const winningCompany = manualWon
        ? "Browser Supply Co"
        : "Vendor Watch E2E";
      const winnerBody = manualWon ? manualBody : importBody;
      const loserBody = manualWon ? importBody : manualBody;
      expect(winnerBody).toMatchObject({
        companyName: winningCompany,
        onboardingComplete: true,
      });
      expect(loserBody).toMatchObject({
        error: "The workspace profile was configured by another setup action",
      });
      await expect(winnerPage.getByTestId("page-overview")).toBeVisible();
      await expect(losingPage.getByTestId("page-onboarding")).toBeVisible();
      await expect(
        losingPage.getByTestId("status-onboarding-conflict"),
      ).toContainText("Another member finished setting up this workspace first.");
      await expect(
        losingPage.getByTestId("status-onboarding-saved-company"),
      ).toContainText(winningCompany);

      await losingPage
        .getByTestId("status-onboarding-use-saved-profile")
        .click();
      const companyInput = losingPage.getByTestId("input-onboarding-company");
      await expect(companyInput).toHaveValue(winningCompany);
      const editedCompany = `${winningCompany} updated by losing member`;
      await companyInput.fill(editedCompany);
      await losingPage.getByTestId("button-onboarding-next").click();
      await losingPage.getByTestId("button-onboarding-next").click();
      await losingPage.getByTestId("button-onboarding-next").click();
      await losingPage.getByTestId("button-onboarding-next").click();
      const editResponsePromise = losingPage.waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === "PATCH" &&
          new URL(response.url()).pathname.endsWith("/profile")
        );
      });
      await losingPage.getByTestId("button-complete-onboarding").click();
      const editResponse = await editResponsePromise;
      expect(editResponse.status()).toBe(200);
      await expect(editResponse.json()).resolves.toMatchObject({
        companyName: editedCompany,
        onboardingComplete: true,
      });
      await expect(losingPage.getByTestId("page-overview")).toBeVisible();

      const refreshedProfilePromise = winnerPage.waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === "GET" &&
          new URL(response.url()).pathname.endsWith("/profile")
        );
      });
      await winnerPage.reload();
      await expect(winnerPage.getByTestId("page-overview")).toBeVisible();
      const refreshedProfile = await refreshedProfilePromise;
      expect(refreshedProfile.status()).toBe(200);
      await expect(
        refreshedProfile.json(),
      ).resolves.toMatchObject({
        companyName: editedCompany,
        onboardingComplete: true,
      });
    } finally {
      await memberContext.close();
    }
  });

  test("rejects an expired app-managed session", async ({
    page,
  }) => {
    const email = env("VENDOR_WATCH_E2E_EXPIRED_EMAIL");
    await signInAs(page, email, "EXPIRED");
    await expectPublicAccess(page);
  });

  test("signs out and clears protected content", async ({ page }) => {
    await signInAs(page, env("VENDOR_WATCH_E2E_ALLOWED_EMAIL"), "ALLOWED");
    await expect
      .poll(
        async () =>
          (await page
            .getByTestId("page-overview")
            .isVisible()
            .catch(() => false)) ||
          (await page
            .getByTestId("page-onboarding")
            .isVisible()
            .catch(() => false)),
      )
      .toBe(true);
    await page.getByTestId("button-sign-out").click();
    await expectPublicAccess(page);
  });

  test("@release-critical keeps source diagnostics out of workspace administration", async ({
    page,
  }) => {
    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await expect(page.getByTestId("page-overview")).toBeVisible();
    await expect(page.getByTestId("link-nav-administration")).toBeVisible();

    await page.goto(previewPath("/app/admin"));
    await expect(page.getByRole("heading", { name: "Administration" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Members" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Delivery history" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Audit Log" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Providers" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Feedback" })).toHaveCount(0);

    await page.goto(previewPath("/app/admin/providers"));
    await expect(page).toHaveURL(/\/app\/vendors$/);
    await expect(page.getByTestId("page-vendors")).toBeVisible();
    await expect(page.getByText("Last checked", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Last Successful Snapshot", { exact: true })).toHaveCount(0);
  });

  test("refreshes alert readiness after provider, email, and Slack settings change in another tab", async ({
    page,
  }) => {
    const now = new Date().toISOString();
    const vendor = {
      id: 991,
      name: "Browser Test Provider",
      slug: "browser-test-provider",
      category: "AI infrastructure",
      description: "A provider used only by the alert readiness browser test.",
      accent: "#397c70",
      monitored: false,
      sourceCount: 1,
      lastChecked: now,
      changeCount: 0,
    };
    let notificationPreferences = {
      id: 1,
      notificationEmail: "",
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
      urgentThreshold: 75,
      updatedAt: now,
    };
    let slackStatus = {
      enabled: true,
      configured: true,
      canManage: true,
      status: "connected",
      teamName: "Browser Test Workspace",
      channelId: null as string | null,
      channelName: null as string | null,
      criticalEnabled: false,
      highEnabled: false,
      mediumEnabled: false,
      lowEnabled: false,
      weeklyDigestEnabled: false,
      deliveries: [] as unknown[],
    };
    const providerSaves: boolean[] = [];
    const emailSaves: Array<typeof notificationPreferences> = [];
    const slackSaves: Array<Record<string, unknown>> = [];

    await page.context().route("**/api/vendors", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ json: [vendor] });
        return;
      }
      await route.continue();
    });
    await page.context().route("**/api/vendors/991/monitoring", async (route) => {
      const body = route.request().postDataJSON() as { monitored: boolean };
      providerSaves.push(body.monitored);
      vendor.monitored = body.monitored;
      await route.fulfill({ json: vendor });
    });
    await page.context().route("**/api/notifications", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          json: {
            preferences: notificationPreferences,
            digest: {
              generatedAt: now,
              unresolvedCount: 0,
              upcomingCount: 0,
              unresolvedChanges: [],
              upcomingChanges: [],
            },
            deliveries: [],
          },
        });
        return;
      }
      await route.continue();
    });
    await page.context().route("**/api/notifications/preferences", async (route) => {
      notificationPreferences = {
        ...(route.request().postDataJSON() as typeof notificationPreferences),
        id: notificationPreferences.id,
        updatedAt: new Date().toISOString(),
      };
      emailSaves.push({ ...notificationPreferences });
      await route.fulfill({ json: notificationPreferences });
    });
    await page.context().route("**/api/integrations/slack", async (route) => {
      await route.fulfill({ json: slackStatus });
    });
    await page.context().route("**/api/integrations/slack/channels", async (route) => {
      await route.fulfill({
        json: {
          channels: [
            { id: "browser-test-channel", name: "vendor-alerts", isPrivate: false },
          ],
        },
      });
    });
    await page.context().route("**/api/integrations/slack/settings", async (route) => {
      const body = route.request().postDataJSON() as {
        channelId: string;
        criticalEnabled: boolean;
        highEnabled: boolean;
        mediumEnabled: boolean;
        lowEnabled: boolean;
        weeklyDigestEnabled: boolean;
      };
      slackSaves.push({ ...body });
      slackStatus = {
        ...slackStatus,
        ...body,
        channelId: body.channelId,
        channelName: "vendor-alerts",
      };
      await route.fulfill({ json: slackStatus });
    });

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await expect(page.getByTestId("page-overview")).toBeVisible();
    await expect(page.getByText("Choose providers")).toBeVisible();
    await expect(page.getByText("Add a team address")).toBeVisible();
    await expect(page.getByText("Choose a channel")).toBeVisible();

    const settingsTab = await page.context().newPage();
    await settingsTab.goto(previewPath("/app"));
    await expect(settingsTab.getByTestId("page-overview")).toBeVisible();

    await settingsTab.getByTestId("link-alerts-setup-providers").click();
    await expect(settingsTab.getByTestId("card-vendor-991")).toBeVisible();
    await settingsTab.getByRole("button", {
      name: "Enable monitoring for Browser Test Provider",
    }).click();
    await expect(settingsTab.getByTestId("status-vendor-mutation-success")).toBeVisible();
    await page.bringToFront();
    await expect(page.getByText("Ready · 1 monitored")).toBeVisible();

    await settingsTab.bringToFront();
    await settingsTab.getByTestId("link-nav-overview").click();
    await settingsTab.getByTestId("link-alerts-setup-email").click();
    await expect(settingsTab.getByTestId("input-notification-email")).toBeVisible();
    await settingsTab.getByTestId("input-notification-email").fill("team@example.com");
    await expect(
      settingsTab.getByTestId("button-alert-urgentAlertsEnabled"),
    ).toHaveAttribute("aria-pressed", "false");
    await expect(
      settingsTab.getByTestId("button-alert-weeklyDigestEnabled"),
    ).toHaveAttribute("aria-pressed", "false");
    await settingsTab.getByTestId("button-save-notifications").click();
    await expect(settingsTab.getByTestId("status-notifications-success")).toBeVisible();
    await page.bringToFront();
    await expect(page.getByText("Ready · address saved")).toBeVisible();

    await settingsTab.bringToFront();
    await settingsTab.getByTestId("link-nav-overview").click();
    await settingsTab.getByTestId("link-alerts-setup-slack").click();
    await expect(settingsTab.getByTestId("select-slack-channel")).toBeVisible();
    const slackSwitches = settingsTab.locator('[data-testid^="switch-slack-"]');
    await expect(slackSwitches).toHaveCount(5);
    for (let index = 0; index < 5; index += 1) {
      await expect(slackSwitches.nth(index)).toHaveAttribute("aria-checked", "false");
    }
    await settingsTab.getByTestId("select-slack-channel").selectOption("browser-test-channel");
    await settingsTab.getByTestId("button-slack-save").click();
    await expect(settingsTab.getByTestId("status-slack-notice")).toContainText(
      "Slack settings saved.",
    );
    await page.bringToFront();
    await expect(page.getByText("Ready · #vendor-alerts")).toBeVisible();

    expect(providerSaves).toEqual([true]);
    expect(emailSaves).toHaveLength(1);
    expect(emailSaves[0]).toMatchObject({
      notificationEmail: "team@example.com",
      urgentAlertsEnabled: false,
      weeklyDigestEnabled: false,
    });
    expect(slackSaves).toEqual([
      {
        channelId: "browser-test-channel",
        criticalEnabled: false,
        highEnabled: false,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
      },
    ]);
    await settingsTab.bringToFront();
    await settingsTab.getByTestId("link-nav-overview").click();
    await settingsTab.getByTestId("link-nav-settings").click();
    await expect(
      settingsTab.getByTestId("button-alert-urgentAlertsEnabled"),
    ).toHaveAttribute("aria-pressed", "false");
    await expect(
      settingsTab.getByTestId("button-alert-weeklyDigestEnabled"),
    ).toHaveAttribute("aria-pressed", "false");
    await settingsTab.getByTestId("link-slack-integrations").click();
    for (let index = 0; index < 5; index += 1) {
      await expect(slackSwitches.nth(index)).toHaveAttribute("aria-checked", "false");
    }
  });

  test("@release-critical syncs alert setup dismissal through workspace storage events without BroadcastChannel", async ({
    page,
  }) => {
    const workspaceA = "vendor-watch-e2e-alert-dismissal-storage-a";
    const workspaceB = "vendor-watch-e2e-alert-dismissal-storage-b";
    const storageKeyA = `vendors-eye-alerts-setup-dismissed:${workspaceA}`;
    const storageKeyB = `vendors-eye-alerts-setup-dismissed:${workspaceB}`;
    let activeWorkspaceId = workspaceA;
    await page.context().addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", {
        configurable: true,
        value: undefined,
      });
    });

    const fulfillJson = (route: Route, body: unknown) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    await page.context().route("**/api/**", async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname === "/api/auth/session" && request.method() === "GET") {
        await fulfillJson(route, {
          authenticated: true,
          user: {
            id: "vendor-watch-e2e-alert-dismissal-admin",
            role: "admin",
            status: "active",
            workspaceId: activeWorkspaceId,
          },
        });
        return;
      }
      if (pathname === "/api/workspaces" && request.method() === "GET") {
        await fulfillJson(route, [
          {
            workspace: { id: workspaceA, name: "Alert Dismissal Workspace A" },
            role: "admin",
            status: "active",
          },
          {
            workspace: { id: workspaceB, name: "Alert Dismissal Workspace B" },
            role: "admin",
            status: "active",
          },
        ]);
        return;
      }
      if (pathname === "/api/workspaces/select" && request.method() === "POST") {
        activeWorkspaceId = (
          request.postDataJSON() as { workspaceId: string }
        ).workspaceId;
        await fulfillJson(route, { activeWorkspaceId });
        return;
      }
      if (pathname === "/api/vendors" && request.method() === "GET") {
        await fulfillJson(route, [
          {
            id: 994,
            name: "Alert Dismissal Provider",
            slug: "alert-dismissal-provider",
            category: "AI infrastructure",
            description: "Provider used to render the alert setup guide.",
            accent: "#397c70",
            monitored: true,
            sourceCount: 1,
            lastChecked: "2026-10-01T12:00:00.000Z",
            changeCount: 0,
          },
        ]);
        return;
      }
      if (pathname === "/api/notifications" && request.method() === "GET") {
        await fulfillJson(route, {
          preferences: {
            id: 1,
            notificationEmail: "",
            urgentAlertsEnabled: false,
            weeklyDigestEnabled: false,
            urgentThreshold: 75,
            updatedAt: "2026-10-01T12:00:00.000Z",
          },
          digest: {
            generatedAt: null,
            unresolvedCount: 0,
            upcomingCount: 0,
            unresolvedChanges: [],
            upcomingChanges: [],
          },
          deliveries: [],
        });
        return;
      }
      if (pathname === "/api/integrations/slack" && request.method() === "GET") {
        await fulfillJson(route, {
          enabled: false,
          configured: false,
          canManage: true,
          status: "disconnected",
          teamName: null,
          channelId: null,
          channelName: null,
          criticalEnabled: false,
          highEnabled: false,
          mediumEnabled: false,
          lowEnabled: false,
          weeklyDigestEnabled: false,
          deliveries: [],
        });
        return;
      }
      if (pathname === "/api/dashboard" && request.method() === "GET") {
        await fulfillJson(route, {
          monitoredVendors: 1,
          totalVendors: 1,
          needsReview: 0,
          highImpact: 0,
          upcoming: 0,
          lastScan: "2026-10-01T12:00:00.000Z",
          riskDistribution: { critical: 0, high: 0, medium: 0, low: 0 },
          recentChanges: [],
          coverage: { sources: 1, documents: 1, reliability: 100 },
        });
        return;
      }
      await route.continue();
    });

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await expect(page.getByTestId("page-overview")).toBeVisible();
    await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
    expect(await page.evaluate(() => typeof window.BroadcastChannel)).toBe(
      "undefined",
    );
    expect(
      await page.evaluate(() => {
        try {
          window.localStorage.setItem("vendor-watch-storage-check", "available");
          window.localStorage.removeItem("vendor-watch-storage-check");
          return true;
        } catch {
          return false;
        }
      }),
    ).toBe(true);

    let secondTab: Page | undefined;
    try {
      secondTab = await page.context().newPage();
      await secondTab.goto(previewPath("/app"));
      await expect(
        secondTab.getByTestId("panel-workspace-alerts-setup"),
      ).toBeVisible();
      expect(
        await secondTab.evaluate(() => typeof window.BroadcastChannel),
      ).toBe("undefined");

      await page.getByTestId("button-dismiss-alerts-setup").click();
      await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeHidden();
      await expect(
        secondTab.getByTestId("panel-workspace-alerts-setup"),
      ).toBeHidden();
      expect(
        await page.evaluate(
          (key) => window.localStorage.getItem(key),
          storageKeyA,
        ),
      ).toBe("true");
      expect(
        await page.evaluate(
          (key) => window.localStorage.getItem(key),
          storageKeyB,
        ),
      ).toBeNull();
      expect(
        await page.evaluate((prefix) =>
          Object.keys(window.localStorage).filter((key) =>
            key.startsWith(prefix),
          ),
        "vendors-eye-alerts-setup-dismissed:"),
      ).toEqual([storageKeyA]);

      await secondTab.close();
      await page.reload();
      await expect(page.getByTestId("page-overview")).toBeVisible();
      await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeHidden();

      await page.getByTestId("button-workspace-switcher").click();
      await page.getByTestId(`button-switch-workspace-${workspaceB}`).click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Alert Dismissal Workspace B",
      );
      await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();
      await page.reload();
      await expect(page.getByTestId("page-overview")).toBeVisible();
      await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeVisible();

      await page.getByTestId("button-dismiss-alerts-setup").click();
      await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeHidden();
      expect(
        await page.evaluate(
          (key) => window.localStorage.getItem(key),
          storageKeyB,
        ),
      ).toBe("true");
      await page.reload();
      await expect(page.getByTestId("page-overview")).toBeVisible();
      await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeHidden();

      await page.getByTestId("button-workspace-switcher").click();
      await page.getByTestId(`button-switch-workspace-${workspaceA}`).click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Alert Dismissal Workspace A",
      );
      await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeHidden();
    } finally {
      if (secondTab && !secondTab.isClosed()) await secondTab.close();
    }
  });

  test("@release-critical keeps alert readiness accurate across tabs with restricted dismissal storage", async ({
    page,
  }) => {
    const workspaceA = "vendor-watch-e2e-alert-readiness-a";
    const workspaceB = "vendor-watch-e2e-alert-readiness-b";
    await page.context().addInitScript(() => {
      const storageKeyPrefix = "vendors-eye-alerts-setup-dismissed:";
      const originalGetItem = Storage.prototype.getItem;
      const originalSetItem = Storage.prototype.setItem;
      const isSetupDismissalKey = (storage: Storage, key: string) =>
        storage === window.localStorage && key.startsWith(storageKeyPrefix);

      Storage.prototype.getItem = function getItem(key) {
        if (isSetupDismissalKey(this, key)) {
          throw new DOMException("Storage access is blocked", "SecurityError");
        }
        return originalGetItem.call(this, key);
      };
      Storage.prototype.setItem = function setItem(key, value) {
        if (isSetupDismissalKey(this, key)) {
          throw new DOMException("Storage access is blocked", "SecurityError");
        }
        return originalSetItem.call(this, key, value);
      };
    });
    let activeWorkspaceId = workspaceA;
    const vendorByWorkspace: Record<
      string,
      {
        id: number;
        name: string;
        slug: string;
        category: string;
        description: string;
        accent: string;
        monitored: boolean;
        sourceCount: number;
        lastChecked: string;
        changeCount: number;
      }
    > = {
      [workspaceA]: {
        id: 992,
        name: "Workspace A Provider",
        slug: "workspace-a-provider",
        category: "AI infrastructure",
        description: "Provider readiness for workspace A.",
        accent: "#397c70",
        monitored: true,
        sourceCount: 1,
        lastChecked: "2026-10-01T12:00:00.000Z",
        changeCount: 0,
      },
      [workspaceB]: {
        id: 993,
        name: "Workspace B Provider",
        slug: "workspace-b-provider",
        category: "AI infrastructure",
        description: "Provider readiness for workspace B.",
        accent: "#628793",
        monitored: false,
        sourceCount: 1,
        lastChecked: "2026-10-01T12:00:00.000Z",
        changeCount: 0,
      },
    };
    const workspaceIds = [workspaceA, workspaceB];
    const notificationPreferencesByWorkspace: Record<
      string,
      {
        id: number;
        notificationEmail: string;
        urgentAlertsEnabled: boolean;
        weeklyDigestEnabled: boolean;
        urgentThreshold: number;
        updatedAt: string;
      }
    > = {
      [workspaceA]: {
        id: 1,
        notificationEmail: "team-a@example.com",
        urgentAlertsEnabled: false,
        weeklyDigestEnabled: false,
        urgentThreshold: 75,
        updatedAt: "2026-10-01T12:00:00.000Z",
      },
      [workspaceB]: {
        id: 2,
        notificationEmail: "",
        urgentAlertsEnabled: false,
        weeklyDigestEnabled: false,
        urgentThreshold: 75,
        updatedAt: "2026-10-01T12:00:00.000Z",
      },
    };
    const workspaceBPreferencesBefore = {
      ...notificationPreferencesByWorkspace[workspaceB],
    };
    const emailSaveWorkspaceIds: string[] = [];
    let markEmailSaveStarted: (() => void) | undefined;
    const emailSaveStarted = new Promise<void>((resolve) => {
      markEmailSaveStarted = resolve;
    });
    let releaseEmailSave: (() => void) | undefined;
    const emailSaveCanComplete = new Promise<void>((resolve) => {
      releaseEmailSave = resolve;
    });
    let markEmailSaveCompleted: (() => void) | undefined;
    const emailSaveCompleted = new Promise<void>((resolve) => {
      markEmailSaveCompleted = resolve;
    });
    const slackSettingsByWorkspace: Record<
      string,
      {
        channelId: string | null;
        channelName: string | null;
        criticalEnabled: boolean;
        highEnabled: boolean;
        mediumEnabled: boolean;
        lowEnabled: boolean;
        weeklyDigestEnabled: boolean;
      }
    > = {
      [workspaceA]: {
        channelId: "channel-a",
        channelName: "team-a-alerts",
        criticalEnabled: false,
        highEnabled: false,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
      },
      [workspaceB]: {
        channelId: null,
        channelName: null,
        criticalEnabled: false,
        highEnabled: false,
        mediumEnabled: false,
        lowEnabled: false,
        weeklyDigestEnabled: false,
      },
    };
    const workspaceBSavedSettingsBefore = { ...slackSettingsByWorkspace[workspaceB] };
    const slackSaveWorkspaceIds: string[] = [];
    let markSlackSaveStarted: (() => void) | undefined;
    const slackSaveStarted = new Promise<void>((resolve) => {
      markSlackSaveStarted = resolve;
    });
    let releaseSlackSave: (() => void) | undefined;
    const slackSaveCanComplete = new Promise<void>((resolve) => {
      releaseSlackSave = resolve;
    });
    let markSlackSaveCompleted: (() => void) | undefined;
    const slackSaveCompleted = new Promise<void>((resolve) => {
      markSlackSaveCompleted = resolve;
    });
    const slackStatusForWorkspace = (workspaceId: string) => {
      const available = workspaceId === workspaceA;
      const settings = slackSettingsByWorkspace[workspaceId];
      return {
        enabled: available,
        configured: available,
        canManage: true,
        status: available ? "connected" : "disconnected",
        teamName: available ? "Workspace A" : null,
        ...settings,
        deliveries: [],
      };
    };
    const fulfillJson = (route: Route, body: unknown) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(body),
      });

    await page.context().route("**/api/**", async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());

      if (pathname === "/api/auth/session" && request.method() === "GET") {
        await fulfillJson(route, {
          authenticated: true,
          user: {
            id: "vendor-watch-e2e-alert-readiness-admin",
            role: "admin",
            status: "active",
            workspaceId: activeWorkspaceId,
          },
        });
        return;
      }
      if (pathname === "/api/workspaces" && request.method() === "GET") {
        await fulfillJson(
          route,
          workspaceIds.map((workspaceId, index) => ({
            workspace: {
              id: workspaceId,
              name: `Alert Readiness Workspace ${index === 0 ? "A" : "B"}`,
            },
            role: "admin",
            status: "active",
          })),
        );
        return;
      }
      if (pathname === "/api/workspaces/select" && request.method() === "POST") {
        activeWorkspaceId = (
          request.postDataJSON() as { workspaceId: string }
        ).workspaceId;
        await fulfillJson(route, { activeWorkspaceId });
        return;
      }
      if (pathname === "/api/vendors" && request.method() === "GET") {
        await fulfillJson(route, [vendorByWorkspace[activeWorkspaceId]]);
        return;
      }
      if (pathname === "/api/notifications" && request.method() === "GET") {
        await fulfillJson(route, {
          preferences: {
            ...notificationPreferencesByWorkspace[activeWorkspaceId],
          },
          digest: {
            generatedAt: null,
            unresolvedCount: 0,
            upcomingCount: 0,
            unresolvedChanges: [],
            upcomingChanges: [],
          },
          deliveries: [],
        });
        return;
      }
      if (
        pathname === "/api/notifications/preferences" &&
        request.method() === "PATCH"
      ) {
        const saveWorkspaceId = activeWorkspaceId;
        const body = request.postDataJSON() as Omit<
          (typeof notificationPreferencesByWorkspace)[string],
          "id" | "updatedAt"
        >;
        emailSaveWorkspaceIds.push(saveWorkspaceId);
        markEmailSaveStarted?.();
        await emailSaveCanComplete;
        notificationPreferencesByWorkspace[saveWorkspaceId] = {
          ...body,
          id: saveWorkspaceId === workspaceA ? 1 : 2,
          updatedAt: new Date().toISOString(),
        };
        await fulfillJson(
          route,
          notificationPreferencesByWorkspace[saveWorkspaceId],
        );
        markEmailSaveCompleted?.();
        return;
      }
      if (pathname === "/api/integrations/slack" && request.method() === "GET") {
        await fulfillJson(route, slackStatusForWorkspace(activeWorkspaceId));
        return;
      }
      if (pathname === "/api/integrations/slack/channels" && request.method() === "GET") {
        await fulfillJson(route, {
          channels: [
            { id: "channel-a", name: "team-a-alerts", isPrivate: false },
          ],
        });
        return;
      }
      if (
        pathname === "/api/integrations/slack/settings" &&
        request.method() === "PATCH"
      ) {
        const saveWorkspaceId = activeWorkspaceId;
        const body = request.postDataJSON() as Omit<
          (typeof slackSettingsByWorkspace)[string],
          "channelName"
        >;
        slackSaveWorkspaceIds.push(saveWorkspaceId);
        markSlackSaveStarted?.();
        await slackSaveCanComplete;
        slackSettingsByWorkspace[saveWorkspaceId] = {
          ...body,
          channelName: "team-a-alerts",
        };
        await fulfillJson(route, slackStatusForWorkspace(saveWorkspaceId));
        markSlackSaveCompleted?.();
        return;
      }
      if (pathname === "/api/dashboard" && request.method() === "GET") {
        const monitored = vendorByWorkspace[activeWorkspaceId].monitored;
        await fulfillJson(route, {
          monitoredVendors: monitored ? 1 : 0,
          totalVendors: 1,
          needsReview: 0,
          highImpact: 0,
          upcoming: 0,
          lastScan: "2026-10-01T12:00:00.000Z",
          riskDistribution: { critical: 0, high: 0, medium: 0, low: 0 },
          recentChanges: [],
          coverage: { sources: 1, documents: 1, reliability: 100 },
        });
        return;
      }
      await route.continue();
    });

    const expectWorkspaceAReadiness = async () => {
      await expect(page.getByTestId("status-alert-setup-providers")).toHaveText(
        /Ready · 1 monitored/,
      );
      await expect(page.getByTestId("status-alert-setup-email")).toHaveText(
        /Ready · address saved/,
      );
      await expect(page.getByTestId("status-alert-setup-slack")).toHaveText(
        /Ready · #team-a-alerts/,
      );
    };
    const expectWorkspaceBReadiness = async () => {
      await expect(page.getByTestId("status-alert-setup-providers")).toHaveText(
        "Choose providers",
      );
      await expect(page.getByTestId("status-alert-setup-email")).toHaveText(
        "Add a team address",
      );
      await expect(page.getByTestId("status-alert-setup-slack")).toHaveText(
        "Unavailable · optional",
      );
    };
    const switchWorkspace = async (workspaceId: string, name: string) => {
      await page.getByTestId("button-workspace-switcher").click();
      await page.getByTestId(`button-switch-workspace-${workspaceId}`).click();
      await expect(page.getByTestId("text-active-workspace")).toHaveText(name);
      await expect(page.getByTestId("page-overview")).toBeVisible();
    };

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await expectWorkspaceAReadiness();
    await switchWorkspace(workspaceB, "Alert Readiness Workspace B");
    await expectWorkspaceBReadiness();
    await switchWorkspace(workspaceA, "Alert Readiness Workspace A");
    await expectWorkspaceAReadiness();

    await page.getByTestId("link-alerts-setup-slack").click();
    await expect(page.getByTestId("page-slack-integration")).toBeVisible();
    await page.getByTestId("switch-slack-weeklyDigestEnabled").click();
    await page.getByTestId("button-slack-save").click();
    await slackSaveStarted;

    await switchWorkspace(workspaceB, "Alert Readiness Workspace B");
    await expectWorkspaceBReadiness();
    expect(slackSettingsByWorkspace[workspaceB]).toEqual(
      workspaceBSavedSettingsBefore,
    );

    releaseSlackSave?.();
    await slackSaveCompleted;
    expect(slackSaveWorkspaceIds).toEqual([workspaceA]);
    expect(slackSettingsByWorkspace[workspaceB]).toEqual(
      workspaceBSavedSettingsBefore,
    );
    await expectWorkspaceBReadiness();

    await switchWorkspace(workspaceA, "Alert Readiness Workspace A");
    await expectWorkspaceAReadiness();
    await page.getByTestId("link-alerts-setup-slack").click();
    await expect(
      page.getByTestId("switch-slack-weeklyDigestEnabled"),
    ).toHaveAttribute("aria-checked", "true");

    await page.getByTestId("link-nav-settings").click();
    await expect(page.getByTestId("input-notification-email")).toHaveValue(
      "team-a@example.com",
    );
    await page
      .getByTestId("input-notification-email")
      .fill("updated-a@example.com");
    await page.getByTestId("button-save-notifications").click();
    await emailSaveStarted;

    await switchWorkspace(workspaceB, "Alert Readiness Workspace B");
    await expectWorkspaceBReadiness();
    await page.getByTestId("link-nav-settings").click();
    await expect(page.getByTestId("input-notification-email")).toHaveValue("");
    expect(notificationPreferencesByWorkspace[workspaceB]).toEqual(
      workspaceBPreferencesBefore,
    );
    await page.getByTestId("link-nav-overview").click();

    releaseEmailSave?.();
    await emailSaveCompleted;
    expect(emailSaveWorkspaceIds).toEqual([workspaceA]);
    expect(notificationPreferencesByWorkspace[workspaceB]).toEqual(
      workspaceBPreferencesBefore,
    );
    await expectWorkspaceBReadiness();

    await switchWorkspace(workspaceA, "Alert Readiness Workspace A");
    await expectWorkspaceAReadiness();
    await page.getByTestId("link-nav-settings").click();
    await expect(page.getByTestId("input-notification-email")).toHaveValue(
      "updated-a@example.com",
    );

    await page.getByTestId("link-nav-overview").click();
    await expectWorkspaceAReadiness();
    const secondTab = await page.context().newPage();
    await secondTab.goto(previewPath("/app"));
    await expect(secondTab.getByTestId("page-overview")).toBeVisible();
    await expect(secondTab.getByTestId("panel-workspace-alerts-setup")).toBeVisible();

    const settingWritesAfterDismissal: string[] = [];
    page.context().on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (
        request.method() !== "GET" &&
        (pathname === "/api/notifications/preferences" ||
          pathname === "/api/integrations/slack/settings" ||
          pathname.endsWith("/monitoring"))
      ) {
        settingWritesAfterDismissal.push(`${request.method()} ${pathname}`);
      }
    });

    await page.getByTestId("button-dismiss-alerts-setup").click();
    await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeHidden();
    await expect(
      secondTab.getByTestId("panel-workspace-alerts-setup"),
    ).toBeHidden();
    await secondTab.close();

    await switchWorkspace(workspaceB, "Alert Readiness Workspace B");
    await expectWorkspaceBReadiness();
    await page.getByTestId("button-dismiss-alerts-setup").click();
    await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeHidden();
    await switchWorkspace(workspaceA, "Alert Readiness Workspace A");
    await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeHidden();
    await switchWorkspace(workspaceB, "Alert Readiness Workspace B");
    await expect(page.getByTestId("panel-workspace-alerts-setup")).toBeHidden();

    expect(emailSaveWorkspaceIds).toEqual([workspaceA]);
    expect(slackSaveWorkspaceIds).toEqual([workspaceA]);
    expect(settingWritesAfterDismissal).toEqual([]);
  });

  test("@release-critical keeps workspace administration focused on customer controls", async ({
    page,
  }) => {
    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await expect(page.getByTestId("page-overview")).toBeVisible();
    await expect(page.getByTestId("link-nav-administration")).toBeVisible();

    await page.goto(previewPath("/app/admin"));
    await expect(
      page.getByRole("heading", { name: "Administration" }),
    ).toBeVisible();

    await expect(page.getByRole("link", { name: "Members" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Delivery history" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Audit Log" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Providers" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Feedback" })).toHaveCount(0);
  });

  test("@release-critical preserves audit freshness through admin tab navigation", async ({
    page,
  }) => {
    const initialAuditEntry = {
      id: 9001,
      createdAt: "2026-09-19T12:00:00.000Z",
      actorUserId: "vendor-watch-e2e-admin",
      action: "ai.routing_updated",
      targetType: "ai_provider_settings",
      targetId: "e2e-initial",
      metadata: {
        previous: { primaryProvider: "replicate", fallbackProvider: null },
        next: { primaryProvider: "openai", fallbackProvider: "replicate" },
      },
    };
    const refreshedAuditEntry = {
      ...initialAuditEntry,
      id: 9002,
      action: "feedback.reviewed",
      targetType: "feedback",
      targetId: "e2e-refreshed",
      metadata: { status: "reviewed" },
    };
    let auditRequestCount = 0;
    let releaseRefetch: (() => void) | undefined;
    const refetchReady = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });

    await page.route("**/api/admin/audit", async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }

      auditRequestCount += 1;
      if (auditRequestCount === 1) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify([initialAuditEntry]),
        });
        return;
      }

      await refetchReady;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([refreshedAuditEntry]),
      });
    });

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await page.goto(previewPath("/app/admin/audit"));
    await expect(page.getByRole("heading", { name: "Administration" })).toBeVisible();
    await expect(page.getByText("AI routing updated")).toBeVisible();
    await expect.poll(() => auditRequestCount).toBe(1);

    const initialRefreshLabel = await page
      .getByTestId("audit-last-refreshed")
      .textContent();
    expect(initialRefreshLabel).toContain("Last refreshed");

    await page.getByRole("link", { name: "Providers", exact: true }).click();
    await expect(page.getByText("Sources", { exact: true }).first()).toBeVisible();
    await page.getByRole("link", { name: "Audit Log", exact: true }).click();

    await expect(page.getByText("AI routing updated")).toBeVisible();
    await expect(page.getByTestId("audit-last-refreshed")).toHaveText(
      initialRefreshLabel!,
    );
    await expect.poll(() => auditRequestCount).toBe(2);

    await page.waitForTimeout(25);
    releaseRefetch?.();

    await expect(page.getByText("feedback.reviewed")).toBeVisible();
    await expect(page.getByTestId("audit-last-refreshed")).not.toHaveText(
      initialRefreshLabel!,
    );
  });

  test("@release-critical preserves audit history through a full browser reload", async ({
    page,
  }) => {
    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    const waitForAuditResponse = () =>
      page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/admin/audit",
      );
    const initialAuditResponsePromise = waitForAuditResponse();
    await page.goto(previewPath("/app/admin/audit"));
    const initialAuditResponse = await initialAuditResponsePromise;
    expect(initialAuditResponse.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Administration" }),
    ).toBeVisible();

    const initialRefreshLabel = await page
      .getByTestId("audit-last-refreshed")
      .textContent();
    expect(initialRefreshLabel).toMatch(/^Last refreshed /);

    const initialAuditRow = page.locator("tbody tr").first();
    await expect(initialAuditRow).toBeVisible();
    const initialAuditEntry = await initialAuditRow.textContent();
    expect(initialAuditEntry?.trim()).toBeTruthy();

    const reloadedAuditResponsePromise = waitForAuditResponse();
    await page.reload();
    const reloadedAuditResponse = await reloadedAuditResponsePromise;
    expect(reloadedAuditResponse.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Administration" }),
    ).toBeVisible();
    await expect(page.getByTestId("audit-last-refreshed")).toHaveText(
      initialRefreshLabel!,
    );
    await expect(page.locator("tbody tr").first()).toHaveText(
      initialAuditEntry!,
    );
  });

  test("@release-critical shows a newly written admin audit entry after a full browser reload", async ({
    page,
  }) => {
    let originalTimezone: string | undefined;
    let changedTimezone: string | undefined;

    const waitForAuditResponse = () =>
      page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/admin/audit",
      );

    try {
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await page.goto(previewPath("/app/admin"));

      const timezoneSelect = page.getByLabel("Shared admin timezone");
      await expect(timezoneSelect).toBeVisible();
      originalTimezone = await timezoneSelect.inputValue();
      changedTimezone =
        originalTimezone === "UTC" ? "America/Los_Angeles" : "UTC";

      const settingsUpdateResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === "/api/admin/settings",
      );
      await timezoneSelect.selectOption(changedTimezone);
      const settingsUpdateResponse = await settingsUpdateResponsePromise;
      expect(settingsUpdateResponse.status()).toBe(200);
      await expect(timezoneSelect).toHaveValue(changedTimezone);

      const auditResponsePromise = waitForAuditResponse();
      await page.getByRole("link", { name: "Audit Log", exact: true }).click();
      const auditResponse = await auditResponsePromise;
      expect(auditResponse.status()).toBe(200);

      const auditEntries = (await auditResponse.json()) as Array<{
        id: number;
        action: string;
        metadata: Record<string, unknown>;
      }>;
      const newAuditEntry = auditEntries.find(
        (entry) =>
          entry.action === "admin.settings_timezone_updated" &&
          entry.metadata.adminTimezone === changedTimezone,
      );
      expect(newAuditEntry).toBeDefined();

      const newAuditRow = page.getByTestId(`audit-row-${newAuditEntry!.id}`);
      await expect(newAuditRow).toBeVisible();
      await expect(newAuditRow).toContainText(
        "admin.settings_timezone_updated",
      );
      await expect(newAuditRow).toContainText(changedTimezone);

      const reloadedAuditResponsePromise = waitForAuditResponse();
      await page.reload();
      const reloadedAuditResponse = await reloadedAuditResponsePromise;
      expect(reloadedAuditResponse.status()).toBe(200);
      await expect(
        page.getByRole("heading", { name: "Administration" }),
      ).toBeVisible();
      const reloadedAuditRow = page.getByTestId(
        `audit-row-${newAuditEntry!.id}`,
      );
      await expect(reloadedAuditRow).toBeVisible();
      await expect(reloadedAuditRow).toContainText(
        "admin.settings_timezone_updated",
      );
      await expect(reloadedAuditRow).toContainText(changedTimezone);
    } finally {
      if (originalTimezone && changedTimezone) {
        const restoreResponse = await page.request.patch(
          previewPath("/api/admin/settings"),
          { data: { adminTimezone: originalTimezone } },
        );
        expect(restoreResponse.status()).toBe(200);
      }
    }
  });

  test("@release-critical recovers a shared timezone save after a temporary API failure", async ({
    page,
  }) => {
    const fixedDate = "2026-09-12T00:30:00.000Z";
    const settingsPatchBodies: string[] = [];
    let settingsPatchAttempts = 0;
    let originalTimezone: string | undefined;
    let selectedTimezone: string | undefined;

    await page.route("**/api/admin/overview", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.checkpointConfirmedAt = fixedDate;
      await route.fulfill({
        response,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    });
    await page.route("**/api/admin/settings", async (route) => {
      if (route.request().method() !== "PATCH") {
        await route.continue();
        return;
      }

      settingsPatchAttempts += 1;
      const requestBody = route.request().postDataJSON() as {
        adminTimezone?: string;
      };
      settingsPatchBodies.push(requestBody.adminTimezone ?? "");

      if (settingsPatchAttempts === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ message: "temporary settings failure" }),
        });
        return;
      }

      await route.continue();
    });

    try {
      await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
      await page.goto(previewPath("/app/admin"));

      const timezoneSelect = page.getByLabel("Shared admin timezone");
      await expect(timezoneSelect).toBeVisible();
      originalTimezone = await timezoneSelect.inputValue();
      selectedTimezone =
        originalTimezone === "UTC" ? "America/Los_Angeles" : "UTC";

      const previousDateLabel = await page.evaluate(
        ({ timestamp, timezone }) =>
          new Intl.DateTimeFormat(undefined, {
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            timeZoneName: "short",
            timeZone: timezone,
          }).format(new Date(timestamp)),
        { timestamp: fixedDate, timezone: originalTimezone },
      );

      const failedSettingsResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === "/api/admin/settings",
      );
      await timezoneSelect.selectOption(selectedTimezone);
      const failedSettingsResponse = await failedSettingsResponsePromise;
      expect(failedSettingsResponse.status()).toBe(503);
      expect(settingsPatchBodies).toEqual([selectedTimezone]);
      await expect(timezoneSelect).toHaveValue(originalTimezone);
      await expect(page.getByTestId("status-timezone-save-error")).toContainText(
        "The previous timezone remains active.",
      );
      await expect(page.getByTestId("overview-checkpoint-freshness")).toContainText(
        previousDateLabel,
      );

      const successfulSettingsResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === "/api/admin/settings",
      );
      await page.getByRole("button", {
        name: "Retry shared timezone save",
      }).click();
      const successfulSettingsResponse = await successfulSettingsResponsePromise;
      expect(successfulSettingsResponse.status()).toBe(200);
      expect(settingsPatchBodies).toEqual([selectedTimezone, selectedTimezone]);
      await expect(timezoneSelect).toHaveValue(selectedTimezone);
      await expect(page.getByTestId("status-timezone-save-error")).not.toBeVisible();

      const recoveredDateLabel = await page.evaluate(
        ({ timestamp, timezone }) =>
          new Intl.DateTimeFormat(undefined, {
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            timeZoneName: "short",
            timeZone: timezone,
          }).format(new Date(timestamp)),
        { timestamp: fixedDate, timezone: selectedTimezone },
      );
      await expect(page.getByTestId("overview-checkpoint-freshness")).toContainText(
        recoveredDateLabel,
      );
      expect(recoveredDateLabel).not.toBe(previousDateLabel);
    } finally {
      if (originalTimezone && selectedTimezone) {
        const restoreResponse = await page.request.patch(
          previewPath("/api/admin/settings"),
          { data: { adminTimezone: originalTimezone } },
        );
        expect(restoreResponse.status()).toBe(200);
      }
    }
  });

  test("@release-critical keeps administration unavailable to a regular member", async ({
    page,
  }) => {
    await signInAs(page, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "MEMBER");
    await expect(page.getByTestId("page-overview")).toBeVisible();
    await expect(page.getByTestId("link-nav-administration")).not.toBeVisible();

    await page.goto(previewPath("/app/admin"));
    await expect(page.getByText("Access Denied")).toBeVisible();
    await expect(page.getByTestId("link-nav-administration")).not.toBeVisible();

    for (const endpoint of [
      "/api/admin/overview",
      "/api/admin/providers",
      "/api/admin/audit",
    ]) {
      const adminResponse = await page.request.get(previewPath(endpoint));
      expect(adminResponse.status()).toBe(403);
      expect(await adminResponse.text()).toContain("authorized");
    }
  });

  test("@release-critical hides provider status in an open tab after an administrator revokes membership", async ({
    page,
  }) => {
    const member = await findClerkUser(env("VENDOR_WATCH_E2E_MEMBER_EMAIL"));
    const administrator = await findClerkUser(env("VENDOR_WATCH_E2E_ADMIN_EMAIL"));
    assertClerkE2EIdentity(member, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "member");
    assertClerkE2EIdentity(administrator, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "admin");
    const database = await import("@workspace/db");
    const { createVendorWatchSessionToken } = await import(
      "../../../api-server/src/lib/vendor-watch-auth.js"
    );
    const workspaceId = database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
    const memberSession = createVendorWatchSessionToken({
      id: member.id,
      role: "member",
      workspaceId,
    });
    const administratorSession = createVendorWatchSessionToken({
      id: administrator.id,
      role: "admin",
      workspaceId,
    });
    const cookieFor = (session: string) =>
      `vendor_watch_session=${encodeURIComponent(session)}; vendor_watch_active_workspace=${encodeURIComponent(session)}`;
    let releaseProviderResponse: (() => void) | undefined;
    let signalProviderResponseHeld: (() => void) | undefined;
    const providerResponseHeld = new Promise<void>((resolve) => {
      signalProviderResponseHeld = resolve;
    });
    const providerResponseGate = new Promise<void>((resolve) => {
      releaseProviderResponse = resolve;
    });
    const providerResult = await database.pool.query<{ id: number; name: string }>(
      `SELECT "id", "name"
       FROM "vendors"
       WHERE "workspace_id" = $1
       ORDER BY "id"
       LIMIT 1`,
      [workspaceId],
    );
    expect(providerResult.rows).toHaveLength(1);
    const provider = providerResult.rows[0]!;
    const administratorPage = await page.context().newPage();

    await page.route("**/api/**", async (route) => {
      const headers = await route.request().allHeaders();
      headers.cookie = cookieFor(memberSession);
      headers.authorization = "";
      await route.continue({ headers });
    });
    await administratorPage.route("**/api/**", async (route) => {
      const headers = await route.request().allHeaders();
      headers.cookie = cookieFor(administratorSession);
      headers.authorization = "";
      await route.continue({ headers });
    });

    try {
      await page.route("**/api/vendors", async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        const headers = await route.request().allHeaders();
        headers.cookie = cookieFor(memberSession);
        headers.authorization = "";
        const response = await route.fetch({ headers });
        signalProviderResponseHeld?.();
        await providerResponseGate;
        await route.fulfill({ response });
      });
      const delayedProviderResponse = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/vendors",
      );
      await page.goto(previewPath("/app/vendors"));
      await providerResponseHeld;
      await expect(page.getByTestId("page-vendors")).toBeVisible();

      await administratorPage.goto(previewPath("/app/admin/members"));
      await expect(administratorPage.getByTestId("panel-invite-member")).toBeVisible();
      await expect(
        administratorPage.getByTestId(`button-suspend-member-${member.id}`),
      ).toBeVisible();
      await administratorPage
        .getByTestId(`button-suspend-member-${member.id}`)
        .click();

      const memberUpdateResponse = administratorPage.waitForResponse((response) =>
        response.request().method() === "PATCH"
        && new URL(response.url()).pathname === `/api/admin/members/${member.id}`,
      );
      const refreshedSessionResponse = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/auth/session",
      );
      await administratorPage.getByRole("button", { name: "Update Member" }).click();
      const [updatedMember, refreshedSession] = await Promise.all([
        memberUpdateResponse,
        refreshedSessionResponse,
      ]);
      expect(updatedMember.status()).toBe(200);
      expect(refreshedSession.status()).toBe(200);
      await expect(refreshedSession.json()).resolves.toMatchObject({
        workspaceAccessRevoked: true,
        user: { workspaceId: null },
      });
      releaseProviderResponse?.();
      const releasedProviderResponse = await delayedProviderResponse;
      expect(releasedProviderResponse.status()).toBe(200);
      await expect(releasedProviderResponse.json()).resolves.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: provider.id })]),
      );
      await expect(page.getByTestId("heading-workspace-access-removed")).toBeVisible();
      await expect(page.getByTestId(`card-vendor-${provider.id}`)).toHaveCount(0);
      await expect(page.getByTestId("page-vendors")).toHaveCount(0);
      await expect(page.getByText(/\d+ active watches \/ \d+ providers/)).toHaveCount(0);
    } finally {
      releaseProviderResponse?.();
      await page.close();
      await administratorPage.close();
      await database.pool.query(
        `UPDATE "vendor_watch_members"
         SET "status" = 'active', "updated_at" = NOW()
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [workspaceId, member.id],
      );
    }
  });

  test("@release-critical hides overview provider metrics when its response arrives after membership is revoked", async ({
    page,
  }) => {
    const member = await findClerkUser(env("VENDOR_WATCH_E2E_MEMBER_EMAIL"));
    const administrator = await findClerkUser(env("VENDOR_WATCH_E2E_ADMIN_EMAIL"));
    assertClerkE2EIdentity(member, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "member");
    assertClerkE2EIdentity(administrator, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "admin");
    const database = await import("@workspace/db");
    const { createVendorWatchSessionToken } = await import(
      "../../../api-server/src/lib/vendor-watch-auth.js"
    );
    const workspaceId = database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
    const memberSession = createVendorWatchSessionToken({
      id: member.id,
      role: "member",
      workspaceId,
    });
    const administratorSession = createVendorWatchSessionToken({
      id: administrator.id,
      role: "admin",
      workspaceId,
    });
    const cookieFor = (session: string) =>
      `vendor_watch_session=${encodeURIComponent(session)}; vendor_watch_active_workspace=${encodeURIComponent(session)}`;
    let releaseDashboardResponse: (() => void) | undefined;
    let signalDashboardResponseHeld: (() => void) | undefined;
    const dashboardResponseHeld = new Promise<void>((resolve) => {
      signalDashboardResponseHeld = resolve;
    });
    const dashboardResponseGate = new Promise<void>((resolve) => {
      releaseDashboardResponse = resolve;
    });
    const administratorPage = await page.context().newPage();

    await page.route("**/api/**", async (route) => {
      const headers = await route.request().allHeaders();
      headers.cookie = cookieFor(memberSession);
      headers.authorization = "";
      await route.continue({ headers });
    });
    await administratorPage.route("**/api/**", async (route) => {
      const headers = await route.request().allHeaders();
      headers.cookie = cookieFor(administratorSession);
      headers.authorization = "";
      await route.continue({ headers });
    });

    try {
      await page.route("**/api/dashboard", async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        const headers = await route.request().allHeaders();
        headers.cookie = cookieFor(memberSession);
        headers.authorization = "";
        const response = await route.fetch({ headers });
        signalDashboardResponseHeld?.();
        await dashboardResponseGate;
        await route.fulfill({ response });
      });
      const delayedDashboardResponse = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/dashboard",
      );
      await page.goto(previewPath("/app"));
      await dashboardResponseHeld;
      await expect(page.getByTestId("page-overview")).toBeVisible();

      await administratorPage.goto(previewPath("/app/admin/members"));
      await expect(administratorPage.getByTestId("panel-invite-member")).toBeVisible();
      await expect(
        administratorPage.getByTestId(`button-suspend-member-${member.id}`),
      ).toBeVisible();
      await administratorPage
        .getByTestId(`button-suspend-member-${member.id}`)
        .click();

      const memberUpdateResponse = administratorPage.waitForResponse((response) =>
        response.request().method() === "PATCH"
        && new URL(response.url()).pathname === `/api/admin/members/${member.id}`,
      );
      const refreshedSessionResponse = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/auth/session",
      );
      await administratorPage.getByRole("button", { name: "Update Member" }).click();
      const [updatedMember, refreshedSession] = await Promise.all([
        memberUpdateResponse,
        refreshedSessionResponse,
      ]);
      expect(updatedMember.status()).toBe(200);
      expect(refreshedSession.status()).toBe(200);
      await expect(refreshedSession.json()).resolves.toMatchObject({
        workspaceAccessRevoked: true,
        user: { workspaceId: null },
      });

      releaseDashboardResponse?.();
      const releasedDashboardResponse = await delayedDashboardResponse;
      expect(releasedDashboardResponse.status()).toBe(200);
      const releasedDashboard = await releasedDashboardResponse.json() as {
        monitoredVendors: number;
        totalVendors: number;
      };
      expect(releasedDashboard.totalVendors).toBeGreaterThan(0);
      expect(releasedDashboard.monitoredVendors).toBeGreaterThanOrEqual(0);
      await expect(page.getByTestId("heading-workspace-access-removed")).toBeVisible();
      await expect(page.getByTestId("page-overview")).toHaveCount(0);
      await expect(page.getByTestId("panel-coverage")).toHaveCount(0);
      await expect(page.getByText("Monitored vendors")).toHaveCount(0);
    } finally {
      releaseDashboardResponse?.();
      await page.close();
      await administratorPage.close();
      await database.pool.query(
        `UPDATE "vendor_watch_members"
         SET "status" = 'active', "updated_at" = NOW()
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [workspaceId, member.id],
      );
    }
  });

  test("@release-critical hides already-loaded overview provider metrics after membership is revoked", async ({
    page,
  }) => {
    const member = await findClerkUser(env("VENDOR_WATCH_E2E_MEMBER_EMAIL"));
    const administrator = await findClerkUser(env("VENDOR_WATCH_E2E_ADMIN_EMAIL"));
    assertClerkE2EIdentity(member, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "member");
    assertClerkE2EIdentity(administrator, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "admin");
    const database = await import("@workspace/db");
    const { createVendorWatchSessionToken } = await import(
      "../../../api-server/src/lib/vendor-watch-auth.js"
    );
    const workspaceId = database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
    const memberSession = createVendorWatchSessionToken({
      id: member.id,
      role: "member",
      workspaceId,
    });
    const administratorSession = createVendorWatchSessionToken({
      id: administrator.id,
      role: "admin",
      workspaceId,
    });
    const cookieFor = (session: string) =>
      `vendor_watch_session=${encodeURIComponent(session)}; vendor_watch_active_workspace=${encodeURIComponent(session)}`;
    const administratorPage = await page.context().newPage();
    let memberPageNavigationCount = 0;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) memberPageNavigationCount += 1;
    });

    await page.route("**/api/**", async (route) => {
      const headers = await route.request().allHeaders();
      headers.cookie = cookieFor(memberSession);
      headers.authorization = "";
      await route.continue({ headers });
    });
    await administratorPage.route("**/api/**", async (route) => {
      const headers = await route.request().allHeaders();
      headers.cookie = cookieFor(administratorSession);
      headers.authorization = "";
      await route.continue({ headers });
    });

    try {
      const dashboardResponse = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/dashboard",
      );
      await page.goto(previewPath("/app"));
      const loadedDashboard = await dashboardResponse;
      expect(loadedDashboard.status()).toBe(200);
      await expect(page.getByTestId("page-overview")).toBeVisible();
      const overview = page.getByTestId("page-overview");
      await expect(overview.getByText("Monitored vendors")).toBeVisible();
      await expect(overview.getByText("Needs review")).toBeVisible();
      await expect(page.getByTestId("panel-coverage")).toBeVisible();
      const navigationCountAfterLoad = memberPageNavigationCount;

      await administratorPage.goto(previewPath("/app/admin/members"));
      await expect(administratorPage.getByTestId("panel-invite-member")).toBeVisible();
      await expect(
        administratorPage.getByTestId(`button-suspend-member-${member.id}`),
      ).toBeVisible();
      await administratorPage
        .getByTestId(`button-suspend-member-${member.id}`)
        .click();

      const memberUpdateResponse = administratorPage.waitForResponse((response) =>
        response.request().method() === "PATCH"
        && new URL(response.url()).pathname === `/api/admin/members/${member.id}`,
      );
      const refreshedSessionResponse = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/auth/session",
      );
      await administratorPage.getByRole("button", { name: "Update Member" }).click();
      const [updatedMember, refreshedSession] = await Promise.all([
        memberUpdateResponse,
        refreshedSessionResponse,
      ]);
      expect(updatedMember.status()).toBe(200);
      expect(refreshedSession.status()).toBe(200);
      await expect(refreshedSession.json()).resolves.toMatchObject({
        workspaceAccessRevoked: true,
        user: { workspaceId: null },
      });

      await expect(page.getByTestId("heading-workspace-access-removed")).toBeVisible();
      await expect(page.getByTestId("page-overview")).toHaveCount(0);
      await expect(page.getByTestId("panel-coverage")).toHaveCount(0);
      await expect(page.getByText("Monitored vendors")).toHaveCount(0);
      await expect(page.getByText("Needs review")).toHaveCount(0);
      expect(memberPageNavigationCount).toBe(navigationCountAfterLoad);
    } finally {
      await page.close();
      await administratorPage.close();
      await database.pool.query(
        `UPDATE "vendor_watch_members"
         SET "status" = 'active', "updated_at" = NOW()
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [workspaceId, member.id],
      );
    }
  });

  test("@release-critical hides overview metrics while a cross-tab revocation session refresh is delayed", async ({
    page,
  }) => {
    const member = await findClerkUser(env("VENDOR_WATCH_E2E_MEMBER_EMAIL"));
    const administrator = await findClerkUser(env("VENDOR_WATCH_E2E_ADMIN_EMAIL"));
    assertClerkE2EIdentity(member, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "member");
    assertClerkE2EIdentity(administrator, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "admin");
    const database = await import("@workspace/db");
    const { createVendorWatchSessionToken } = await import(
      "../../../api-server/src/lib/vendor-watch-auth.js"
    );
    const workspaceId = database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
    const memberSession = createVendorWatchSessionToken({
      id: member.id,
      role: "member",
      workspaceId,
    });
    const administratorSession = createVendorWatchSessionToken({
      id: administrator.id,
      role: "admin",
      workspaceId,
    });
    const cookieFor = (session: string) =>
      `vendor_watch_session=${encodeURIComponent(session)}; vendor_watch_active_workspace=${encodeURIComponent(session)}`;
    let holdMemberSessionRefresh = false;
    let releaseMemberSessionRefresh: (() => void) | undefined;
    let signalMemberSessionRefreshHeld: (() => void) | undefined;
    const memberSessionRefreshGate = new Promise<void>((resolve) => {
      releaseMemberSessionRefresh = resolve;
    });
    const memberSessionRefreshHeld = new Promise<void>((resolve) => {
      signalMemberSessionRefreshHeld = resolve;
    });
    const administratorPage = await page.context().newPage();

    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      const headers = await request.allHeaders();
      headers.cookie = cookieFor(memberSession);
      headers.authorization = "";

      if (
        holdMemberSessionRefresh
        && request.method() === "GET"
        && pathname === "/api/auth/session"
      ) {
        const response = await route.fetch({ headers });
        signalMemberSessionRefreshHeld?.();
        await memberSessionRefreshGate;
        await route.fulfill({ response });
        return;
      }
      await route.continue({ headers });
    });
    await administratorPage.route("**/api/**", async (route) => {
      const headers = await route.request().allHeaders();
      headers.cookie = cookieFor(administratorSession);
      headers.authorization = "";
      await route.continue({ headers });
    });

    try {
      const dashboardResponse = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/dashboard",
      );
      await page.goto(previewPath("/app"));
      expect((await dashboardResponse).status()).toBe(200);
      await expect(page.getByTestId("page-overview")).toBeVisible();
      await expect(page.getByText("Monitored vendors")).toBeVisible();
      await expect(page.getByTestId("panel-coverage")).toBeVisible();

      await administratorPage.goto(previewPath("/app/admin/members"));
      await expect(administratorPage.getByTestId("panel-invite-member")).toBeVisible();
      await expect(
        administratorPage.getByTestId(`button-suspend-member-${member.id}`),
      ).toBeVisible();
      await administratorPage
        .getByTestId(`button-suspend-member-${member.id}`)
        .click();

      const memberUpdateResponse = administratorPage.waitForResponse((response) =>
        response.request().method() === "PATCH"
        && new URL(response.url()).pathname === `/api/admin/members/${member.id}`,
      );
      holdMemberSessionRefresh = true;
      await administratorPage.getByRole("button", { name: "Update Member" }).click();
      expect((await memberUpdateResponse).status()).toBe(200);
      await memberSessionRefreshHeld;

      await expect(page.getByTestId("state-auth-loading")).toBeVisible();
      await expect(page.getByTestId("page-overview")).toBeHidden();
      await expect(page.getByTestId("panel-coverage")).toBeHidden();
      await expect(page.getByText("Monitored vendors")).toBeHidden();

      releaseMemberSessionRefresh?.();
      await expect(page.getByTestId("heading-workspace-access-removed")).toBeVisible();
      await expect(page.getByTestId("page-overview")).toHaveCount(0);
      await expect(page.getByTestId("panel-coverage")).toHaveCount(0);
      await expect(page.getByText("Monitored vendors")).toHaveCount(0);
    } finally {
      releaseMemberSessionRefresh?.();
      await page.close();
      await administratorPage.close();
      await database.pool.query(
        `UPDATE "vendor_watch_members"
         SET "status" = 'active', "updated_at" = NOW()
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [workspaceId, member.id],
      );
    }
  });

  test("@release-critical keeps revoked member overview metrics hidden after a failed session refresh and retry", async ({
    page,
  }) => {
    const member = await findClerkUser(env("VENDOR_WATCH_E2E_MEMBER_EMAIL"));
    const administrator = await findClerkUser(env("VENDOR_WATCH_E2E_ADMIN_EMAIL"));
    assertClerkE2EIdentity(member, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "member");
    assertClerkE2EIdentity(administrator, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "admin");
    const database = await import("@workspace/db");
    const { createVendorWatchSessionToken } = await import(
      "../../../api-server/src/lib/vendor-watch-auth.js"
    );
    const workspaceId = database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
    const memberSession = createVendorWatchSessionToken({
      id: member.id,
      role: "member",
      workspaceId,
    });
    const administratorSession = createVendorWatchSessionToken({
      id: administrator.id,
      role: "admin",
      workspaceId,
    });
    const cookieFor = (session: string) =>
      `vendor_watch_session=${encodeURIComponent(session)}; vendor_watch_active_workspace=${encodeURIComponent(session)}`;
    let failMemberSessionRefresh = false;
    let failWorkspaceLookup = false;
    let dashboardRequests = 0;
    const administratorPage = await page.context().newPage();

    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      const headers = await request.allHeaders();
      headers.cookie = cookieFor(memberSession);
      headers.authorization = "";
      if (request.method() === "GET" && pathname === "/api/dashboard") {
        dashboardRequests += 1;
      }
      if (
        failMemberSessionRefresh
        && request.method() === "GET"
        && pathname === "/api/auth/session"
      ) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Temporary session verification failure" }),
        });
        return;
      }
      if (
        failWorkspaceLookup
        && request.method() === "GET"
        && pathname === "/api/workspaces"
      ) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Temporary workspace lookup failure" }),
        });
        return;
      }
      await route.continue({ headers });
    });
    await administratorPage.route("**/api/**", async (route) => {
      const headers = await route.request().allHeaders();
      headers.cookie = cookieFor(administratorSession);
      headers.authorization = "";
      await route.continue({ headers });
    });

    try {
      const dashboardResponse = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/dashboard",
      );
      await page.goto(previewPath("/app"));
      expect((await dashboardResponse).status()).toBe(200);
      await expect(page.getByTestId("page-overview")).toBeVisible();
      await expect(page.getByText("Monitored vendors")).toBeVisible();
      await expect(page.getByText("Needs review")).toBeVisible();
      await expect(page.getByTestId("panel-coverage")).toBeVisible();

      await administratorPage.goto(previewPath("/app/admin/members"));
      await expect(administratorPage.getByTestId("panel-invite-member")).toBeVisible();
      await expect(
        administratorPage.getByTestId(`button-suspend-member-${member.id}`),
      ).toBeVisible();
      await administratorPage
        .getByTestId(`button-suspend-member-${member.id}`)
        .click();

      const memberUpdateResponse = administratorPage.waitForResponse((response) =>
        response.request().method() === "PATCH"
        && new URL(response.url()).pathname === `/api/admin/members/${member.id}`,
      );
      failMemberSessionRefresh = true;
      const failedSessionRefresh = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/auth/session"
        && response.status() === 503,
      );
      await administratorPage.getByRole("button", { name: "Update Member" }).click();
      const [updatedMember, failedSession] = await Promise.all([
        memberUpdateResponse,
        failedSessionRefresh,
      ]);
      expect(updatedMember.status()).toBe(200);
      expect(failedSession.status()).toBe(503);

      await expect(page.getByTestId("status-auth-error")).toBeVisible();
      await expect(page.getByTestId("page-overview")).toBeHidden();
      await expect(page.getByTestId("panel-coverage")).toBeHidden();
      await expect(page.getByText("Monitored vendors")).toBeHidden();
      await expect(page.getByText("Needs review")).toBeHidden();
      await expect(page.getByTestId("heading-workspace-access-removed")).toHaveCount(0);

      failMemberSessionRefresh = false;
      failWorkspaceLookup = true;
      const recoveredSession = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/auth/session"
        && response.status() === 200,
      );
      const failedWorkspaceLookup = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/workspaces"
        && response.status() === 503,
      );
      await page.getByTestId("button-retry-auth").click();
      const [verifiedSession, unavailableWorkspaces] = await Promise.all([
        recoveredSession,
        failedWorkspaceLookup,
      ]);
      expect(verifiedSession.status()).toBe(200);
      await expect(verifiedSession.json()).resolves.toMatchObject({
        workspaceAccessRevoked: true,
        user: { workspaceId: null },
      });
      expect(unavailableWorkspaces.status()).toBe(503);
      await expect(page.getByTestId("status-workspace-error")).toContainText(
        "Your previous workspace remains protected",
      );
      await expect(page.getByTestId("heading-workspace-access-removed")).toHaveCount(0);
      await expect(page.getByTestId("button-select-workspace-vendor-watch-default")).toHaveCount(0);
      await expect(page.getByTestId("page-overview")).toHaveCount(0);
      await expect(page.getByTestId("panel-coverage")).toHaveCount(0);
      await expect(page.getByText("Monitored vendors")).toHaveCount(0);
      await expect(page.getByText("Needs review")).toHaveCount(0);

      const dashboardRequestsBeforeReload = dashboardRequests;
      const reloadedSession = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/auth/session" &&
          response.status() === 200,
      );
      const unavailableWorkspacesAfterReload = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/workspaces" &&
          response.status() === 503,
      );
      await page.reload();
      const [verifiedReloadedSession, unavailableReloadedWorkspaces] =
        await Promise.all([reloadedSession, unavailableWorkspacesAfterReload]);
      expect(verifiedReloadedSession.status()).toBe(200);
      await expect(verifiedReloadedSession.json()).resolves.toMatchObject({
        workspaceAccessRevoked: true,
        user: { workspaceId: null },
      });
      expect(unavailableReloadedWorkspaces.status()).toBe(503);
      await expect(page.getByTestId("status-workspace-error")).toContainText(
        "Your previous workspace remains protected",
      );
      expect(dashboardRequests).toBe(dashboardRequestsBeforeReload);
      await expect(
        page.getByTestId("heading-workspace-access-removed"),
      ).toHaveCount(0);
      await expect(
        page.getByTestId("button-select-workspace-vendor-watch-default"),
      ).toHaveCount(0);
      await expect(page.getByTestId("page-overview")).toHaveCount(0);
      await expect(page.getByTestId("panel-coverage")).toHaveCount(0);
      await expect(page.getByText("Monitored vendors")).toHaveCount(0);
      await expect(page.getByText("Needs review")).toHaveCount(0);

      failWorkspaceLookup = false;
      const recoveredWorkspaces = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/workspaces"
        && response.status() === 200,
      );
      await page.getByTestId("button-retry-workspaces").click();
      expect((await recoveredWorkspaces).status()).toBe(200);
      await expect(page.getByTestId("heading-workspace-access-removed")).toBeVisible();
      await expect(page.getByTestId("page-overview")).toHaveCount(0);
      await expect(page.getByTestId("panel-coverage")).toHaveCount(0);
      await expect(page.getByText("Monitored vendors")).toHaveCount(0);
      await expect(page.getByText("Needs review")).toHaveCount(0);
    } finally {
      await page.close();
      await administratorPage.close();
      await database.pool.query(
        `UPDATE "vendor_watch_members"
         SET "status" = 'active', "updated_at" = NOW()
         WHERE "workspace_id" = $1 AND "user_id" = $2`,
        [workspaceId, member.id],
      );
    }
  });

  const verifyMemberWorkspaceRefresh = async (
    context: BrowserContext,
    page: Page,
    messagingPath:
      | "BroadcastChannel"
      | "storage events without BroadcastChannel"
      | "BroadcastChannel with blocked localStorage"
      | "storage events with blocked localStorage"
      | "no cross-tab transports",
    rapidlySwitchWorkspaces = false,
    leaveAndReturnDuringSwitch = false,
    delayFirstTabProfileResponse = false,
    failMemberWorkspaceBProfile = false,
    failSessionRefreshThenRecover = false,
    recoverSessionWithStorageEvent = false,
    failManualSessionRetryThenRecover = false,
  ) => {
    const workspaceA = "vendor-watch-e2e-member-workspace-a";
    const workspaceB = "vendor-watch-e2e-member-workspace-b";
    const workspaceC = "vendor-watch-e2e-member-workspace-c";
    const profileNameByWorkspace: Record<string, string> = {
      [workspaceA]: "Member Workspace A Profile",
      [workspaceB]: "Member Workspace B Profile",
      [workspaceC]: "Member Workspace C Profile",
    };
    let activeWorkspaceId = workspaceA;
    const profileWorkspaces: string[] = [];
    let memberPageNavigationCount = 0;
    let delayMemberWorkspaceAProfile = delayFirstTabProfileResponse;
    let delayMemberWorkspaceBProfile = false;
    let workspaceBProfileFailureStarted = false;
    let allowWorkspaceBProfileRetry = false;
    let failMemberSessionRefresh = false;
    let allowMemberSessionRefresh = false;
    let manualSessionRetryFailuresRemaining = 0;
    let releaseDelayedProfile: (() => void) | null = null;
    let resolveDelayedProfileStarted: (() => void) | null = null;
    let resolveDelayedProfileFinished: (() => void) | null = null;
    let resolveWorkspaceBProfileFailureStarted: (() => void) | null = null;
    let releaseWorkspaceBProfileFailure: (() => void) | null = null;
    let resolveMemberSessionRefreshFailureStarted: (() => void) | null = null;
    let resolveMemberSessionRefreshRecoveryStarted: (() => void) | null = null;
    let releaseMemberSessionRefreshRecovery: (() => void) | null = null;
    const delayedProfileStarted = new Promise<void>((resolve) => {
      resolveDelayedProfileStarted = resolve;
    });
    const delayedProfileFinished = new Promise<void>((resolve) => {
      resolveDelayedProfileFinished = resolve;
    });
    const delayedProfileRelease = new Promise<void>((resolve) => {
      releaseDelayedProfile = resolve;
    });
    const workspaceBProfileFailureStartedPromise = new Promise<void>((resolve) => {
      resolveWorkspaceBProfileFailureStarted = resolve;
    });
    const workspaceBProfileFailureRelease = new Promise<void>((resolve) => {
      releaseWorkspaceBProfileFailure = resolve;
    });
    const memberSessionRefreshFailureStarted = new Promise<void>((resolve) => {
      resolveMemberSessionRefreshFailureStarted = resolve;
    });
    const memberSessionRefreshRecoveryStarted = new Promise<void>((resolve) => {
      resolveMemberSessionRefreshRecoveryStarted = resolve;
    });
    const memberSessionRefreshRecoveryRelease = new Promise<void>((resolve) => {
      releaseMemberSessionRefreshRecovery = resolve;
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) memberPageNavigationCount += 1;
    });
    const secondTab = await context.newPage();

    await signInAs(page, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "MEMBER");
    if (
      messagingPath === "storage events without BroadcastChannel" ||
      messagingPath === "storage events with blocked localStorage" ||
      messagingPath === "no cross-tab transports"
    ) {
      await context.addInitScript(() => {
        Object.defineProperty(window, "BroadcastChannel", {
          configurable: true,
          value: undefined,
        });
      });
    }
    if (
      messagingPath === "BroadcastChannel with blocked localStorage" ||
      messagingPath === "no cross-tab transports"
    ) {
      await context.addInitScript(() => {
        Object.defineProperty(window, "localStorage", {
          configurable: true,
          get() {
            throw new DOMException("Storage access is blocked", "SecurityError");
          },
        });
      });
    }
    if (messagingPath === "storage events with blocked localStorage") {
      await page.addInitScript(() => {
        Object.defineProperty(window, "localStorage", {
          configurable: true,
          get() {
            throw new DOMException("Storage access is blocked", "SecurityError");
          },
        });
      });
    }
    await context.route("**/api/**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      const method = request.method();
      const fulfillJson = (body: unknown, status = 200) =>
        route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });

      if (pathname === "/api/auth/session" && method === "GET") {
        if (
          failManualSessionRetryThenRecover &&
          manualSessionRetryFailuresRemaining > 0 &&
          request.frame().page() === page
        ) {
          manualSessionRetryFailuresRemaining -= 1;
          await fulfillJson({ error: "Temporary session verification failure" }, 503);
          return;
        }
        if (
          failMemberSessionRefresh &&
          !allowMemberSessionRefresh &&
          request.frame().page() === page
        ) {
          resolveMemberSessionRefreshFailureStarted?.();
          await fulfillJson({ error: "Temporary session verification failure" }, 503);
          return;
        }
        if (
          recoverSessionWithStorageEvent &&
          allowMemberSessionRefresh &&
          request.frame().page() === page
        ) {
          resolveMemberSessionRefreshRecoveryStarted?.();
          await memberSessionRefreshRecoveryRelease;
        }
        if (
          failSessionRefreshThenRecover &&
          !failManualSessionRetryThenRecover &&
          messagingPath === "no cross-tab transports" &&
          allowMemberSessionRefresh &&
          request.frame().page() === page
        ) {
          resolveMemberSessionRefreshRecoveryStarted?.();
          await memberSessionRefreshRecoveryRelease;
        }
        await fulfillJson({
          authenticated: true,
          user: {
            id: "vendor-watch-e2e-member",
            role: "member",
            status: "active",
            workspaceId: activeWorkspaceId,
          },
        });
        return;
      }

      if (pathname === "/api/workspaces" && method === "GET") {
        await fulfillJson([
          {
            workspace: {
              id: workspaceA,
              name: "Member Workspace A",
              organizationSize: null,
              organizationLevel: null,
            },
            role: "member",
            status: "active",
          },
          {
            workspace: {
              id: workspaceB,
              name: "Member Workspace B",
              organizationSize: null,
              organizationLevel: null,
            },
            role: "member",
            status: "active",
          },
          {
            workspace: {
              id: workspaceC,
              name: "Member Workspace C",
              organizationSize: null,
              organizationLevel: null,
            },
            role: "member",
            status: "active",
          },
        ]);
        return;
      }

      if (pathname === "/api/workspaces/select" && method === "POST") {
        const body = request.postDataJSON() as { workspaceId: string };
        activeWorkspaceId = body.workspaceId;
        await fulfillJson({ activeWorkspaceId });
        return;
      }

      if (pathname === "/api/profile" && method === "GET") {
        const requestedWorkspaceId = activeWorkspaceId;
        profileWorkspaces.push(requestedWorkspaceId);
        if (
          failMemberWorkspaceBProfile &&
          requestedWorkspaceId === workspaceB &&
          !allowWorkspaceBProfileRetry
        ) {
          if (!workspaceBProfileFailureStarted) {
            workspaceBProfileFailureStarted = true;
            resolveWorkspaceBProfileFailureStarted?.();
            await workspaceBProfileFailureRelease;
          }
          await fulfillJson({ error: "Selected workspace profile unavailable" }, 503);
          return;
        }
        if (
          ((delayMemberWorkspaceAProfile &&
            requestedWorkspaceId === workspaceA) ||
            (delayMemberWorkspaceBProfile &&
              requestedWorkspaceId === workspaceB)) &&
          request.frame().page() === page
        ) {
          if (requestedWorkspaceId === workspaceA) {
            delayMemberWorkspaceAProfile = false;
          } else {
            delayMemberWorkspaceBProfile = false;
          }
          resolveDelayedProfileStarted?.();
          await delayedProfileRelease;
          try {
            await fulfillJson({
              companyName: profileNameByWorkspace[requestedWorkspaceId],
              environment: "production",
              dataTypes: ["customer data"],
              trafficTier: "medium",
              onboardingComplete: true,
              canImportLegacyProfile: false,
            });
          } catch {
            // The page can cancel this stale request when it unmounts or a newer workspace wins.
          } finally {
            resolveDelayedProfileFinished?.();
          }
          return;
        }
        await fulfillJson({
          companyName: profileNameByWorkspace[requestedWorkspaceId],
          environment: "production",
          dataTypes: ["customer data"],
          trafficTier: "medium",
          onboardingComplete: true,
          canImportLegacyProfile: false,
        });
        return;
      }

      await route.continue();
    });

    try {
      await page.goto(previewPath("/app/settings"));
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Member Workspace A",
      );
      if (!delayFirstTabProfileResponse) {
        await expect(page.getByTestId("input-company-name")).toHaveValue(
          "Member Workspace A Profile",
        );
      }
      if (failMemberWorkspaceBProfile) {
        await page
          .getByTestId("input-company-name")
          .fill("Unsaved Workspace A Profile");
      }
      const initialMemberPageNavigationCount = memberPageNavigationCount;
      const initialMemberPageUrl = page.url();
      if (messagingPath === "storage events without BroadcastChannel") {
        expect(await page.evaluate(() => typeof window.BroadcastChannel)).toBe(
          "undefined",
        );
        expect(
          await page.evaluate(() => {
            try {
              const key = "vendor-watch-e2e-storage-event-check";
              window.localStorage.setItem(key, "available");
              window.localStorage.removeItem(key);
              return true;
            } catch {
              return false;
            }
          }),
        ).toBe(true);
      } else if (messagingPath === "BroadcastChannel with blocked localStorage") {
        expect(await page.evaluate(() => typeof window.BroadcastChannel)).toBe(
          "function",
        );
        expect(
          await page.evaluate(() => {
            try {
              void window.localStorage;
              return true;
            } catch {
              return false;
            }
          }),
        ).toBe(false);
      } else if (messagingPath === "storage events with blocked localStorage") {
        expect(await page.evaluate(() => typeof window.BroadcastChannel)).toBe(
          "undefined",
        );
        expect(
          await page.evaluate(() => {
            try {
              void window.localStorage;
              return true;
            } catch {
              return false;
            }
          }),
        ).toBe(false);
      } else if (messagingPath === "no cross-tab transports") {
        expect(await page.evaluate(() => typeof window.BroadcastChannel)).toBe(
          "undefined",
        );
        expect(
          await page.evaluate(() => {
            try {
              void window.localStorage;
              return true;
            } catch {
              return false;
            }
          }),
        ).toBe(false);
      }

      await secondTab.goto(previewPath("/app"));
      if (messagingPath === "storage events without BroadcastChannel") {
        expect(
          await secondTab.evaluate(() => typeof window.BroadcastChannel),
        ).toBe("undefined");
        expect(
          await secondTab.evaluate(() => {
            try {
              const key = "vendor-watch-e2e-storage-event-check";
              window.localStorage.setItem(key, "available");
              window.localStorage.removeItem(key);
              return true;
            } catch {
              return false;
            }
          }),
        ).toBe(true);
      } else if (messagingPath === "BroadcastChannel with blocked localStorage") {
        expect(
          await secondTab.evaluate(() => typeof window.BroadcastChannel),
        ).toBe("function");
        expect(
          await secondTab.evaluate(() => {
            try {
              void window.localStorage;
              return true;
            } catch {
              return false;
            }
          }),
        ).toBe(false);
      } else if (messagingPath === "storage events with blocked localStorage") {
        expect(
          await secondTab.evaluate(() => typeof window.BroadcastChannel),
        ).toBe("undefined");
        expect(
          await secondTab.evaluate(() => {
            try {
              window.localStorage.setItem(
                "vendor-watch-e2e-storage-event-check",
                "available",
              );
              window.localStorage.removeItem(
                "vendor-watch-e2e-storage-event-check",
              );
              return true;
            } catch {
              return false;
            }
          }),
        ).toBe(true);
      } else if (messagingPath === "no cross-tab transports") {
        expect(
          await secondTab.evaluate(() => typeof window.BroadcastChannel),
        ).toBe("undefined");
        expect(
          await secondTab.evaluate(() => {
            try {
              void window.localStorage;
              return true;
            } catch {
              return false;
            }
          }),
        ).toBe(false);
      }
      await expect(
        secondTab.getByTestId("text-active-workspace"),
      ).toHaveText("Member Workspace A");
      delayMemberWorkspaceBProfile =
        rapidlySwitchWorkspaces || leaveAndReturnDuringSwitch;
      failMemberSessionRefresh = failSessionRefreshThenRecover;
      await secondTab.getByTestId("button-workspace-switcher").click();
      await secondTab
        .getByTestId(`button-switch-workspace-${workspaceB}`)
        .click();
      await expect(secondTab.getByTestId("text-active-workspace")).toHaveText(
        "Member Workspace B",
      );
      if (
        failSessionRefreshThenRecover &&
        messagingPath === "no cross-tab transports"
      ) {
        await page.bringToFront();
        await memberSessionRefreshFailureStarted;
      }

      if (failSessionRefreshThenRecover) {
        await memberSessionRefreshFailureStarted;
        await expect(page.getByTestId("status-auth-error")).toBeVisible();
        await expect(page.getByTestId("input-company-name")).toHaveCount(0);
        await expect(
          page.getByText(profileNameByWorkspace[workspaceA]),
        ).toHaveCount(0);
        if (messagingPath !== "no cross-tab transports") {
          expect(profileWorkspaces).not.toContain(workspaceB);
        }

        allowMemberSessionRefresh = true;
        if (recoverSessionWithStorageEvent) {
          await secondTab.evaluate(() => {
            window.localStorage.setItem(
              "vendors-eye-workspace-change",
              JSON.stringify({
                eventId: "vendor-watch-e2e-session-recovery",
                sourceId: "vendor-watch-e2e-recovery-tab",
              }),
            );
          });
          await memberSessionRefreshRecoveryStarted;
          await expect(page.getByTestId("state-auth-loading")).toBeVisible();
          await expect(page.getByTestId("input-company-name")).toBeHidden();
          expect(profileWorkspaces).not.toContain(workspaceB);
          releaseMemberSessionRefreshRecovery?.();
        } else if (messagingPath === "no cross-tab transports") {
          if (failManualSessionRetryThenRecover) {
            manualSessionRetryFailuresRemaining = 3;
            await page.getByTestId("button-retry-auth").click();
            await expect(page.getByTestId("status-auth-error")).toBeVisible();
            await expect(page.getByTestId("button-retry-auth")).toBeVisible();
            await expect(
              page.getByText(profileNameByWorkspace[workspaceA]),
            ).toHaveCount(0);
            await expect(page.getByTestId("input-company-name")).toHaveCount(0);

            await page.getByTestId("button-retry-auth").click();
            await expect(page.getByTestId("text-active-workspace")).toHaveText(
              "Member Workspace B",
            );
            await expect(page.getByTestId("input-company-name")).toHaveValue(
              profileNameByWorkspace[workspaceB],
            );
            await expect(
              page.getByText(profileNameByWorkspace[workspaceA]),
            ).toHaveCount(0);
            expect(profileWorkspaces).toContain(workspaceB);
          } else {
            await page.getByTestId("button-retry-auth").click();
            await memberSessionRefreshRecoveryStarted;
            await expect(page.getByTestId("state-auth-loading")).toBeVisible();
            await expect(page.getByTestId("input-company-name")).toBeHidden();
            await expect(
              page.getByText(profileNameByWorkspace[workspaceA]),
            ).toHaveCount(0);
            releaseMemberSessionRefreshRecovery?.();
          }
        } else {
          await secondTab.evaluate(() => {
            const channel = new BroadcastChannel("vendors-eye-workspace-change");
            channel.postMessage({
              eventId: "vendor-watch-e2e-session-recovery",
              sourceId: "vendor-watch-e2e-recovery-tab",
            });
            channel.close();
          });
        }
        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace B",
        );
        await expect(page.getByTestId("input-company-name")).toHaveValue(
          profileNameByWorkspace[workspaceB],
        );
        expect(profileWorkspaces).toContain(workspaceB);
        return;
      }

      if (failMemberWorkspaceBProfile) {
        if (messagingPath === "no cross-tab transports") {
          await expect(page.getByTestId("text-active-workspace")).toHaveText(
            "Member Workspace A",
          );
          await page.getByTestId("link-nav-overview").click();
          await expect(page.getByTestId("page-overview")).toBeVisible();
          await page.getByTestId("link-nav-settings").click();
          await expect(page.getByTestId("text-active-workspace")).toHaveText(
            "Member Workspace B",
          );
        }

        await workspaceBProfileFailureStartedPromise;
        await expect(page.getByTestId("page-settings")).toBeVisible();
        await expect(page.getByTestId("state-loading")).toBeVisible();
        await expect(page.getByTestId("input-company-name")).toHaveCount(0);
        await expect(page.getByText(profileNameByWorkspace[workspaceA])).toHaveCount(
          0,
        );

        releaseWorkspaceBProfileFailure?.();
        await expect(page.getByTestId("state-error")).toBeVisible();
        await expect(page.getByTestId("input-company-name")).toHaveCount(0);
        await expect(page.getByText(profileNameByWorkspace[workspaceA])).toHaveCount(
          0,
        );

        allowWorkspaceBProfileRetry = true;
        await page.getByTestId("button-retry-data").click();
        await expect(page.getByTestId("input-company-name")).toHaveValue(
          profileNameByWorkspace[workspaceB],
        );
        expect(profileWorkspaces).toContain(workspaceB);
        return;
      }

      if (messagingPath === "no cross-tab transports") {
        if (delayFirstTabProfileResponse) {
          await delayedProfileStarted;
          await expect(page.getByTestId("page-settings")).toBeVisible();
          await expect(page.getByTestId("text-active-workspace")).toHaveText(
            "Member Workspace A",
          );
          await page.getByTestId("link-nav-overview").click();
          await expect(page.getByTestId("page-overview")).toBeVisible();
          await expect(page.getByTestId("text-active-workspace")).toHaveText(
            "Member Workspace A",
          );
          await page.getByTestId("link-nav-settings").click();
          await expect(page.getByTestId("text-active-workspace")).toHaveText(
            "Member Workspace B",
          );
          await expect(page.getByTestId("input-company-name")).toHaveValue(
            profileNameByWorkspace[workspaceB],
          );

          releaseDelayedProfile?.();
          await delayedProfileFinished;
          await expect(page.getByTestId("text-active-workspace")).toHaveText(
            "Member Workspace B",
          );
          await expect(page.getByTestId("input-company-name")).toHaveValue(
            profileNameByWorkspace[workspaceB],
          );
          expect(profileWorkspaces).toContain(workspaceA);
          expect(profileWorkspaces).toContain(workspaceB);
          expect(page.url()).toBe(initialMemberPageUrl);
          return;
        }

        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace A",
        );
        await page.getByTestId("link-nav-overview").click();
        await expect(page.getByTestId("page-overview")).toBeVisible();

        await page.getByTestId("link-nav-settings").click();
        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace B",
        );
        await expect(page.getByTestId("input-company-name")).toHaveValue(
          profileNameByWorkspace[workspaceB],
        );
        expect(profileWorkspaces).toContain(workspaceA);
        expect(profileWorkspaces).toContain(workspaceB);
      } else if (leaveAndReturnDuringSwitch) {
        await delayedProfileStarted;
        await page.getByTestId("link-nav-overview").click();
        await expect(page.getByTestId("page-overview")).toBeVisible();

        await secondTab.getByTestId("button-workspace-switcher").click();
        await secondTab
          .getByTestId(`button-switch-workspace-${workspaceC}`)
          .click();
        await expect(secondTab.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace C",
        );

        await page.getByTestId("link-nav-settings").click();
        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace C",
        );
        await expect(page.getByTestId("input-company-name")).toHaveValue(
          profileNameByWorkspace[workspaceC],
        );

        releaseDelayedProfile?.();
        await delayedProfileFinished;
        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace C",
        );
        await expect(page.getByTestId("input-company-name")).toHaveValue(
          profileNameByWorkspace[workspaceC],
        );
        expect(profileWorkspaces).toContain(workspaceB);
        expect(profileWorkspaces).toContain(workspaceC);
        expect(page.url()).toBe(initialMemberPageUrl);
      } else if (rapidlySwitchWorkspaces) {
        await delayedProfileStarted;
        await secondTab.getByTestId("button-workspace-switcher").click();
        await secondTab
          .getByTestId(`button-switch-workspace-${workspaceC}`)
          .click();
        await expect(secondTab.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace C",
        );
        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace C",
        );
        await expect(page.getByTestId("input-company-name")).toHaveValue(
          profileNameByWorkspace[workspaceC],
        );
        releaseDelayedProfile?.();
        await delayedProfileFinished;
        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace C",
        );
        await expect(page.getByTestId("input-company-name")).toHaveValue(
          profileNameByWorkspace[workspaceC],
        );
        expect(profileWorkspaces).toContain(workspaceB);
        expect(profileWorkspaces).toContain(workspaceC);
        expect(page.url()).toBe(initialMemberPageUrl);
        expect(memberPageNavigationCount).toBe(initialMemberPageNavigationCount);
      } else {
        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Member Workspace B",
        );
        await expect(page.getByTestId("input-company-name")).toHaveValue(
          "Member Workspace B Profile",
        );
        await expect.poll(() => profileWorkspaces.at(-1)).toBe(workspaceB);
        expect(page.url()).toBe(initialMemberPageUrl);
        expect(memberPageNavigationCount).toBe(initialMemberPageNavigationCount);
        expect(profileWorkspaces).toContain(workspaceA);
      }
    } finally {
      releaseDelayedProfile?.();
      releaseWorkspaceBProfileFailure?.();
      releaseMemberSessionRefreshRecovery?.();
      await secondTab.close();
    }
  };

  test(
    "@release-critical refreshes an open member page through the BroadcastChannel path when another tab changes workspaces",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(context, page, "BroadcastChannel");
    },
  );

  test(
    "@release-critical refreshes an open member page through storage events when BroadcastChannel is unavailable",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "storage events without BroadcastChannel",
      );
    },
  );

  test(
    "@release-critical refreshes an open member page through BroadcastChannel when localStorage is blocked",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "BroadcastChannel with blocked localStorage",
      );
    },
  );

  test(
    "@release-critical reloads the selected member workspace and profile after returning to settings when browser storage and BroadcastChannel are unavailable",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(context, page, "no cross-tab transports");
    },
  );

  test(
    "@release-critical hides the previous member profile when the selected workspace profile fails and restores it after retry",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "BroadcastChannel",
        false,
        false,
        false,
        true,
      );
    },
  );

  test(
    "@release-critical hides and restores the selected member profile after failure and retry through storage events",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "storage events without BroadcastChannel",
        false,
        false,
        false,
        true,
      );
    },
  );

  test(
    "@release-critical hides and restores the selected member profile after failure and retry through the session refresh fallback",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "no cross-tab transports",
        false,
        false,
        false,
        true,
      );
    },
  );

  test(
    "@release-critical hides protected workspace data after session refresh failures and recovers on a later workspace signal",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "BroadcastChannel",
        false,
        false,
        false,
        false,
        true,
      );
    },
  );

  test(
    "@release-critical recovers protected workspace access through a storage event when localStorage and BroadcastChannel are unavailable",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "storage events with blocked localStorage",
        false,
        false,
        false,
        false,
        true,
        true,
      );
    },
  );

  test(
    "@release-critical retries workspace verification when no cross-tab transport can deliver a workspace change",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "no cross-tab transports",
        false,
        false,
        false,
        false,
        true,
      );
    },
  );

  test(
    "@release-critical keeps workspace data hidden after a failed manual recovery and reveals only the newly selected profile after retry",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "no cross-tab transports",
        false,
        false,
        false,
        false,
        true,
        false,
        true,
      );
    },
  );

  test(
    "@release-critical keeps the selected member profile after returning to settings when an older response completes without browser storage or BroadcastChannel",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "no cross-tab transports",
        false,
        false,
        true,
      );
    },
  );

  test(
    "@release-critical keeps the latest member profile after rapid cross-tab workspace switches and a stale response through BroadcastChannel",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "BroadcastChannel",
        true,
      );
    },
  );

  test(
    "@release-critical keeps the latest member profile after rapid cross-tab workspace switches and a stale response through BroadcastChannel with blocked localStorage",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "BroadcastChannel with blocked localStorage",
        true,
      );
    },
  );

  test(
    "@release-critical keeps the latest member profile after rapid cross-tab workspace switches and a stale response through storage events",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "storage events without BroadcastChannel",
        true,
      );
    },
  );

  test(
    "@release-critical keeps the latest member profile after leaving and returning during a workspace change",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "BroadcastChannel",
        false,
        true,
      );
    },
  );

  test(
    "@release-critical keeps the latest member profile after leaving and returning during a workspace change through storage events when BroadcastChannel is unavailable",
    async ({ context, page }) => {
      await verifyMemberWorkspaceRefresh(
        context,
        page,
        "storage events without BroadcastChannel",
        false,
        true,
      );
    },
  );

  for (const scenario of [
    {
      title:
        "keeps vendor monitoring and overview accurate after a pending save crosses a full workspace switch",
      fails: false,
      failsWhileAway: false,
    },
    {
      title:
        "recovers vendor monitoring and overview after a delayed save fails across a full workspace switch",
      fails: true,
      failsWhileAway: false,
    },
    {
      title: "keeps monitoring failure isolated when another workspace is active",
      fails: true,
      failsWhileAway: true,
    },
  ]) {
    test(`@release-critical ${scenario.title}`, async ({ page }) => {
      const workspaceA = "vendor-watch-e2e-monitoring-workspace-a";
      const workspaceB = "vendor-watch-e2e-monitoring-workspace-b";
      const vendorAId = 87001;
      const vendorBId = 87002;
      let activeWorkspaceId = workspaceA;
      let workspaceAVendor = {
        id: vendorAId,
        name: "Cedar AI",
        slug: "cedar-ai",
        category: "Models",
        description: "A provider used by this workspace.",
        accent: "#4f9d8d",
        monitored: true,
        sourceCount: 2,
        lastChecked: "2026-10-01T12:00:00.000Z",
        changeCount: 1,
      };
      const workspaceBVendor = {
        id: vendorBId,
        name: "Northstar Models",
        slug: "northstar-models",
        category: "Models",
        description: "A provider used by this workspace.",
        accent: "#628793",
        monitored: true,
        sourceCount: 3,
        lastChecked: "2026-10-02T12:00:00.000Z",
        changeCount: 2,
      };
      let resolveMonitoringResponse!: () => void;
      const monitoringResponseGate = new Promise<void>((resolve) => {
        resolveMonitoringResponse = resolve;
      });
      let resolveMonitoringRequestStarted!: (request: {
        workspaceId: string;
        monitored: boolean;
      }) => void;
      const monitoringRequestStarted = new Promise<{
        workspaceId: string;
        monitored: boolean;
      }>((resolve) => {
        resolveMonitoringRequestStarted = resolve;
      });
      let resolveMonitoringResponseDelivery!: (result: string) => void;
      const monitoringResponseDelivery = new Promise<string>((resolve) => {
        resolveMonitoringResponseDelivery = resolve;
      });
      let releaseMonitoringResponse!: () => void;

      await page.context().route("**/api/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const { pathname } = url;
        const method = request.method();
        const fulfillJson = (body: unknown, status = 200) =>
          route.fulfill({
            status,
            contentType: "application/json",
            body: JSON.stringify(body),
          });

        if (pathname === "/api/auth/session" && method === "GET") {
          await fulfillJson({
            authenticated: true,
            user: {
              id: "vendor-watch-e2e-monitoring-member",
              role: "member",
              status: "active",
              workspaceId: activeWorkspaceId,
            },
          });
          return;
        }

        if (pathname === "/api/workspaces" && method === "GET") {
          await fulfillJson([
            {
              workspace: { id: workspaceA, name: "Monitoring Workspace A" },
              role: "member",
              status: "active",
            },
            {
              workspace: { id: workspaceB, name: "Monitoring Workspace B" },
              role: "member",
              status: "active",
            },
          ]);
          return;
        }

        if (pathname === "/api/workspaces/select" && method === "POST") {
          const body = request.postDataJSON() as { workspaceId: string };
          activeWorkspaceId = body.workspaceId;
          await fulfillJson({ activeWorkspaceId });
          return;
        }

        if (pathname === "/api/vendors" && method === "GET") {
          await fulfillJson([
            activeWorkspaceId === workspaceA
              ? workspaceAVendor
              : workspaceBVendor,
          ]);
          return;
        }

        if (
          pathname === `/api/vendors/${vendorAId}/monitoring` &&
          method === "PATCH"
        ) {
          const body = request.postDataJSON() as { monitored: boolean };
          resolveMonitoringRequestStarted({
            workspaceId: activeWorkspaceId,
            monitored: body.monitored,
          });
          // The successful server-side write is reflected by subsequent reads;
          // only its response is held while the browser leaves and reopens the
          // workspace. The failure case leaves the persisted value unchanged.
          if (!scenario.fails) {
            workspaceAVendor = { ...workspaceAVendor, monitored: body.monitored };
          }
          releaseMonitoringResponse = resolveMonitoringResponse;
          await monitoringResponseGate;
          try {
            if (scenario.fails) {
              await fulfillJson(
                { message: "Monitoring update failed." },
                500,
              );
              resolveMonitoringResponseDelivery("rejected");
            } else {
              await fulfillJson(workspaceAVendor);
              resolveMonitoringResponseDelivery("fulfilled");
            }
          } catch {
            resolveMonitoringResponseDelivery("cancelled");
          }
          return;
        }

        if (pathname === "/api/dashboard" && method === "GET") {
          const vendor =
            activeWorkspaceId === workspaceA
              ? workspaceAVendor
              : workspaceBVendor;
          await fulfillJson({
            monitoredVendors: vendor.monitored ? 1 : 0,
            totalVendors: 1,
            needsReview: 0,
            highImpact: 0,
            upcoming: 0,
            lastScan: vendor.lastChecked,
            riskDistribution: {
              critical: 0,
              high: 0,
              medium: 0,
              low: 0,
            },
            recentChanges: [],
            coverage: {
              sources: vendor.sourceCount,
              documents: vendor.sourceCount,
              reliability: 100,
            },
          });
          return;
        }

        await route.continue();
      });

      await signInAs(page, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "MEMBER");
      await page.goto(previewPath("/app/vendors"));
      await expect(page.getByTestId("text-active-workspace")).toHaveText(
        "Monitoring Workspace A",
      );
      await expect(
        page.getByTestId(`button-toggle-vendor-${vendorAId}`),
      ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");

      let fullPageNavigations = 0;
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) fullPageNavigations += 1;
      });
      const initialNavigationCount = fullPageNavigations;

      await page.getByTestId(`button-toggle-vendor-${vendorAId}`).click();
      expect(await monitoringRequestStarted).toEqual({
        workspaceId: workspaceA,
        monitored: false,
      });

      try {
        await page.getByTestId("button-workspace-switcher").click();
        await page.getByTestId(`button-switch-workspace-${workspaceB}`).click();
        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Monitoring Workspace B",
        );
        await expect(page.getByTestId("page-overview")).toBeVisible();
        await expect(page.getByTestId("metric-monitored-vendors")).toHaveText(
          "1/1",
        );
        await expect
          .poll(() => fullPageNavigations)
          .toBeGreaterThan(initialNavigationCount);

        if (scenario.failsWhileAway) {
          releaseMonitoringResponse();
          expect(await monitoringResponseDelivery).toBe("rejected");

          await page.getByTestId("link-nav-vendors").click();
          await expect(page.getByTestId(`card-vendor-${vendorBId}`)).toBeVisible();
          await expect(
            page.getByTestId("status-vendor-mutation-error"),
          ).toHaveCount(0);
          await page.getByTestId("link-nav-overview").click();
          await expect(page.getByTestId("metric-monitored-vendors")).toHaveText(
            "1/1",
          );
        }

        await page.getByTestId("button-workspace-switcher").click();
        await page.getByTestId(`button-switch-workspace-${workspaceA}`).click();
        await expect(page.getByTestId("text-active-workspace")).toHaveText(
          "Monitoring Workspace A",
        );
        await expect(page.getByTestId("page-overview")).toBeVisible();
        await expect(page.getByTestId("metric-monitored-vendors")).toHaveText(
          scenario.fails ? "1/1" : "0/1",
        );
        await expect
          .poll(() => fullPageNavigations)
          .toBeGreaterThan(initialNavigationCount + 1);

        await page.getByTestId("link-nav-vendors").click();
        await expect(page.getByTestId(`card-vendor-${vendorAId}`)).toBeVisible();
        await expect(
          page.getByTestId(`button-toggle-vendor-${vendorAId}`),
        ).toHaveAttribute(
          "aria-label",
          scenario.fails
            ? "Disable monitoring for Cedar AI"
            : "Enable monitoring for Cedar AI",
        );

        if (!scenario.failsWhileAway) {
          releaseMonitoringResponse();
        }
        expect(await monitoringResponseDelivery).toBe(
          scenario.fails ? "rejected" : "fulfilled",
        );
        if (scenario.fails) {
          await expect(page.getByTestId("status-vendor-mutation-error")).toHaveText(
            "Monitoring update failed. The previous state is still active.",
          );
          await expect(
            page.getByTestId(`button-toggle-vendor-${vendorAId}`),
          ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");
        } else {
          await expect(
            page.getByTestId(`button-toggle-vendor-${vendorAId}`),
          ).toHaveAttribute("aria-label", "Enable monitoring for Cedar AI");
        }

        await page.getByTestId("link-nav-overview").click();
        await expect(page.getByTestId("metric-monitored-vendors")).toHaveText(
          scenario.fails ? "1/1" : "0/1",
        );
      } finally {
        releaseMonitoringResponse?.();
      }
    });
  }

  test("@release-critical keeps the same vendor's monitoring choice separate across workspace switches and reloads", async ({
    page,
  }) => {
    const workspaceA = "vendor-watch-e2e-monitoring-isolation-a";
    const workspaceB = "vendor-watch-e2e-monitoring-isolation-b";
    const vendorId = 87005;
    let activeWorkspaceId = workspaceA;
    const monitoringByWorkspace = new Map([
      [workspaceA, true],
      [workspaceB, false],
    ]);
    const monitoringUpdates: Array<{
      workspaceId: string;
      monitored: boolean;
    }> = [];

    await page.context().route("**/api/**", async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      const method = request.method();
      const fulfillJson = (body: unknown, status = 200) =>
        route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      const vendor = {
        id: vendorId,
        name: "Cedar AI",
        slug: "cedar-ai",
        category: "Models",
        description: "A provider used by this workspace.",
        accent: "#4f9d8d",
        monitored: monitoringByWorkspace.get(activeWorkspaceId) ?? false,
        sourceCount: 2,
        lastChecked: "2026-10-01T12:00:00.000Z",
        changeCount: 1,
      };

      if (pathname === "/api/auth/session" && method === "GET") {
        await fulfillJson({
          authenticated: true,
          user: {
            id: "vendor-watch-e2e-monitoring-isolation-member",
            role: "member",
            status: "active",
            workspaceId: activeWorkspaceId,
          },
        });
        return;
      }

      if (pathname === "/api/workspaces" && method === "GET") {
        await fulfillJson([
          {
            workspace: { id: workspaceA, name: "Monitoring Isolation A" },
            role: "member",
            status: "active",
          },
          {
            workspace: { id: workspaceB, name: "Monitoring Isolation B" },
            role: "member",
            status: "active",
          },
        ]);
        return;
      }

      if (pathname === "/api/workspaces/select" && method === "POST") {
        const body = request.postDataJSON() as { workspaceId: string };
        activeWorkspaceId = body.workspaceId;
        await fulfillJson({ activeWorkspaceId });
        return;
      }

      if (pathname === "/api/vendors" && method === "GET") {
        await fulfillJson([vendor]);
        return;
      }

      if (
        pathname === `/api/vendors/${vendorId}/monitoring` &&
        method === "PATCH"
      ) {
        const body = request.postDataJSON() as { monitored: boolean };
        monitoringUpdates.push({
          workspaceId: activeWorkspaceId,
          monitored: body.monitored,
        });
        monitoringByWorkspace.set(activeWorkspaceId, body.monitored);
        await fulfillJson({ ...vendor, monitored: body.monitored });
        return;
      }

      if (pathname === "/api/dashboard" && method === "GET") {
        const monitored =
          monitoringByWorkspace.get(activeWorkspaceId) ?? false;
        await fulfillJson({
          monitoredVendors: monitored ? 1 : 0,
          totalVendors: 1,
          needsReview: 0,
          highImpact: 0,
          upcoming: 0,
          lastScan: "2026-10-01T12:00:00.000Z",
          riskDistribution: {
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
          },
          recentChanges: [],
          coverage: {
            sources: 2,
            documents: 2,
            reliability: 100,
          },
        });
        return;
      }

      await route.continue();
    });

    await signInAs(page, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "MEMBER");
    await page.goto(previewPath("/app/vendors"));
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Isolation A",
    );
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");

    await page.getByTestId("button-workspace-switcher").click();
    await page.getByTestId(`button-switch-workspace-${workspaceB}`).click();
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Isolation B",
    );
    await page.reload();
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Enable monitoring for Cedar AI");

    await page.getByTestId("button-workspace-switcher").click();
    await page.getByTestId(`button-switch-workspace-${workspaceA}`).click();
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Isolation A",
    );
    await page.reload();
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");

    // Change Workspace A's value and restore it so the final values remain
    // distinct; both writes must stay scoped to Workspace A.
    await page.getByTestId(`button-toggle-vendor-${vendorId}`).click();
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Enable monitoring for Cedar AI");
    await page.getByTestId(`button-toggle-vendor-${vendorId}`).click();
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");
    expect(monitoringUpdates).toEqual([
      { workspaceId: workspaceA, monitored: false },
      { workspaceId: workspaceA, monitored: true },
    ]);

    await page.getByTestId("button-workspace-switcher").click();
    await page.getByTestId(`button-switch-workspace-${workspaceB}`).click();
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Isolation B",
    );
    await page.reload();
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Isolation B",
    );
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Enable monitoring for Cedar AI");
    await page.getByTestId("link-nav-overview").click();
    await expect(page.getByTestId("metric-monitored-vendors")).toHaveText(
      "0/1",
    );

    await page.getByTestId("button-workspace-switcher").click();
    await page.getByTestId(`button-switch-workspace-${workspaceA}`).click();
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Isolation A",
    );
    await page.reload();
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Isolation A",
    );
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");
    await page.getByTestId("link-nav-overview").click();
    await expect(page.getByTestId("metric-monitored-vendors")).toHaveText(
      "1/1",
    );
    expect(monitoringByWorkspace.get(workspaceA)).toBe(true);
    expect(monitoringByWorkspace.get(workspaceB)).toBe(false);
  });

  test("@release-critical keeps default-workspace monitoring unchanged when a legacy-session save fails", async ({
    page,
  }) => {
    const memberEmail = env("VENDOR_WATCH_E2E_MEMBER_EMAIL");
    const member = await findClerkUser(memberEmail);
    const database = await import("@workspace/db");
    const {
      createVendorWatchSessionToken,
      verifyVendorWatchSessionToken,
    } = await import("../../../api-server/src/lib/vendor-watch-auth.js");
    const testRunId = randomUUID();
    const organizationWorkspaceId = `legacy-monitoring-browser-${testRunId}`;
    const defaultVendorSlug = `legacy-monitoring-default-${testRunId}`;
    const organizationVendorSlug = `legacy-monitoring-organization-${testRunId}`;
    const failureTriggerName = `legacy_monitoring_failure_${testRunId.replaceAll("-", "")}`;
    const failureFunctionName = `${failureTriggerName}_fn`;
    let vendorIds: number[] = [];
    let defaultVendor:
      | { id: number; name: string; workspace_id: string }
      | undefined;
    let organizationVendor:
      | { id: number; name: string; workspace_id: string }
      | undefined;

    try {
      const setupClient = await database.pool.connect();
      try {
        await setupClient.query(
          `INSERT INTO "vendor_watch_workspaces" ("id", "name", "created_by")
           VALUES ($1, $2, $3)`,
          [
            organizationWorkspaceId,
            "Legacy browser isolation workspace",
            member.id,
          ],
        );
        const seededVendors = await setupClient.query<{
          id: number;
          name: string;
          workspace_id: string;
        }>(
          `INSERT INTO "vendors"
             ("workspace_id", "name", "slug", "category", "description", "accent", "monitored")
           VALUES
             ($1, $2, $3, $4, $5, $6, true),
             ($7, $8, $9, $4, $10, $11, true)
           RETURNING "id", "name", "workspace_id"`,
          [
            database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            `Legacy browser default vendor ${testRunId}`,
            defaultVendorSlug,
            "Test vendor",
            "Default workspace browser monitoring fixture.",
            "#4f9d8d",
            organizationWorkspaceId,
            `Legacy browser organization vendor ${testRunId}`,
            organizationVendorSlug,
            "Organization workspace isolation fixture.",
            "#628793",
          ],
        );
        vendorIds = seededVendors.rows.map(({ id }) => id);
        defaultVendor = seededVendors.rows.find(
          ({ workspace_id }) =>
            workspace_id === database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        );
        organizationVendor = seededVendors.rows.find(
          ({ workspace_id }) => workspace_id === organizationWorkspaceId,
        );
      } finally {
        setupClient.release();
      }
      expect(defaultVendor).toBeDefined();
      expect(organizationVendor).toBeDefined();

      const legacySessionToken = createVendorWatchSessionToken({
        id: member.id,
        role: "member",
      });
      expect(
        verifyVendorWatchSessionToken(legacySessionToken)?.workspaceId,
      ).toBeUndefined();

      await signInAs(page, memberEmail, "MEMBER");
      const legacyCookie = `vendor_watch_session=${encodeURIComponent(legacySessionToken)}`;
      let legacySessionUsed = false;
      let resolvedWorkspaceId: string | undefined;
      page.on("response", async (response) => {
        if (new URL(response.url()).pathname !== "/api/auth/session") return;
        const body = (await response.json().catch(() => null)) as
          | { user?: { workspaceId?: string | null } }
          | null;
        resolvedWorkspaceId = body?.user?.workspaceId ?? undefined;
      });
      await page.context().route("**/api/**", async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const headers = await route.request().allHeaders();
        headers.cookie = legacyCookie;
        // Keep the browser's Clerk identity for rendering the interface, but
        // make every API request authenticate only through the legacy cookie.
        headers.authorization = "";
        if (pathname === "/api/auth/session") {
          legacySessionUsed = true;
        }
        await route.continue({ headers });
      });
      await page.goto(previewPath("/app/vendors"));

      await expect(page.getByTestId("page-vendors")).toBeVisible();
      await expect.poll(() => resolvedWorkspaceId).toBe(
        database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      );
      await expect(
        page.getByTestId(`card-vendor-${defaultVendor!.id}`),
      ).toBeVisible();
      await expect(
        page.getByTestId(`card-vendor-${organizationVendor!.id}`),
      ).toHaveCount(0);
      const defaultVendorToggle = page.getByTestId(
        `button-toggle-vendor-${defaultVendor!.id}`,
      );
      await expect(defaultVendorToggle).toHaveAttribute(
        "aria-label",
        `Disable monitoring for ${defaultVendor!.name}`,
      );
      await defaultVendorToggle.click();
      await expect(defaultVendorToggle).toHaveAttribute(
        "aria-label",
        `Enable monitoring for ${defaultVendor!.name}`,
      );
      await expect(page.getByTestId("status-vendor-mutation-success")).toHaveText(
        "Monitoring state updated.",
      );
      expect(legacySessionUsed).toBe(true);

      await page.reload();
      await expect(
        page.getByTestId(`button-toggle-vendor-${defaultVendor!.id}`),
      ).toHaveAttribute(
        "aria-label",
        `Enable monitoring for ${defaultVendor!.name}`,
      );

      const readPersistedMonitoring = async () => {
        const checkClient = await database.pool.connect();
        try {
          const [persistedDefaultVendor, persistedOrganizationVendor] =
            await Promise.all([
              checkClient.query<{ workspace_id: string; monitored: boolean }>(
                `SELECT "workspace_id", "monitored" FROM "vendors" WHERE "id" = $1`,
                [defaultVendor!.id],
              ),
              checkClient.query<{ workspace_id: string; monitored: boolean }>(
                `SELECT "workspace_id", "monitored" FROM "vendors" WHERE "id" = $1`,
                [organizationVendor!.id],
              ),
            ]);
          return [
            persistedDefaultVendor.rows[0],
            persistedOrganizationVendor.rows[0],
          ];
        } finally {
          checkClient.release();
        }
      };
      const persistedBeforeFailure = await readPersistedMonitoring();
      expect(persistedBeforeFailure).toEqual([
        {
          workspace_id: database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          monitored: false,
        },
        { workspace_id: organizationWorkspaceId, monitored: true },
      ]);

      const rejectedOrganizationUpdate = await page.evaluate(
        async (vendorId) => {
          const response = await fetch(
            `/api/vendors/${vendorId}/monitoring`,
            {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ monitored: false }),
            },
          );
          return {
            status: response.status,
            body: await response.json(),
          };
        },
        organizationVendor!.id,
      );
      expect(rejectedOrganizationUpdate).toEqual({
        status: 404,
        body: { error: "Vendor not found" },
      });
      expect(legacySessionUsed).toBe(true);
      expect(await readPersistedMonitoring()).toEqual(persistedBeforeFailure);

      const failureClient = await database.pool.connect();
      try {
        await failureClient.query(
          `CREATE FUNCTION "${failureFunctionName}"() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN
             IF NEW."id" = ${defaultVendor!.id} AND NEW."monitored" IS TRUE THEN
               RAISE EXCEPTION 'Injected legacy monitoring persistence failure';
             END IF;
             RETURN NEW;
           END;
           $$`,
        );
        await failureClient.query(
          `CREATE TRIGGER "${failureTriggerName}"
           BEFORE UPDATE ON "vendors"
           FOR EACH ROW EXECUTE FUNCTION "${failureFunctionName}"()`,
        );
      } finally {
        failureClient.release();
      }

      const failedMonitoringResponse = page.waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === "PATCH" &&
          new URL(response.url()).pathname ===
            `/api/vendors/${defaultVendor!.id}/monitoring`
        );
      });
      await defaultVendorToggle.click();
      expect((await failedMonitoringResponse).status()).toBe(500);
      await expect(defaultVendorToggle).toHaveAttribute(
        "aria-label",
        `Enable monitoring for ${defaultVendor!.name}`,
      );
      await expect(page.getByTestId("status-vendor-mutation-error")).toHaveText(
        "Monitoring update failed. The previous state is still active.",
      );
      await expect(
        page.getByTestId("status-vendor-mutation-success"),
      ).toHaveCount(0);
      expect(legacySessionUsed).toBe(true);

      await page.reload();
      await expect(
        page.getByTestId(`button-toggle-vendor-${defaultVendor!.id}`),
      ).toHaveAttribute(
        "aria-label",
        `Enable monitoring for ${defaultVendor!.name}`,
      );
      expect(await readPersistedMonitoring()).toEqual(persistedBeforeFailure);
    } finally {
      const cleanupClient = await database.pool.connect();
      try {
        await cleanupClient.query(
          `DROP TRIGGER IF EXISTS "${failureTriggerName}" ON "vendors"`,
        );
        await cleanupClient.query(
          `DROP FUNCTION IF EXISTS "${failureFunctionName}"()`,
        );
        if (vendorIds.length > 0) {
          await cleanupClient.query(
            `DELETE FROM "vendors" WHERE "id" = ANY($1::integer[])`,
            [vendorIds],
          );
        }
        await cleanupClient.query(
          `DELETE FROM "vendor_watch_workspaces" WHERE "id" = $1`,
          [organizationWorkspaceId],
        );
      } finally {
        cleanupClient.release();
      }
    }
  });

  test("@release-critical retries a failed monitoring save and keeps it after browser reload", async ({
    page,
  }) => {
    const workspaceId = "vendor-watch-e2e-monitoring-retry";
    const vendorId = 87003;
    let vendorMonitored = true;
    let monitoringAttempt = 0;
    const monitoringChoices: boolean[] = [];

    await page.context().route("**/api/**", async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      const method = request.method();
      const fulfillJson = (body: unknown, status = 200) =>
        route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      const vendor = {
        id: vendorId,
        name: "Cedar AI",
        slug: "cedar-ai",
        category: "Models",
        description: "A provider used by this workspace.",
        accent: "#4f9d8d",
        monitored: vendorMonitored,
        sourceCount: 2,
        lastChecked: "2026-10-01T12:00:00.000Z",
        changeCount: 1,
      };

      if (pathname === "/api/auth/session" && method === "GET") {
        await fulfillJson({
          authenticated: true,
          user: {
            id: "vendor-watch-e2e-monitoring-retry-member",
            role: "member",
            status: "active",
            workspaceId,
          },
        });
        return;
      }

      if (pathname === "/api/workspaces" && method === "GET") {
        await fulfillJson([
          {
            workspace: { id: workspaceId, name: "Monitoring Retry Workspace" },
            role: "member",
            status: "active",
          },
        ]);
        return;
      }

      if (pathname === "/api/vendors" && method === "GET") {
        await fulfillJson([vendor]);
        return;
      }

      if (
        pathname === `/api/vendors/${vendorId}/monitoring` &&
        method === "PATCH"
      ) {
        const body = request.postDataJSON() as { monitored: boolean };
        monitoringChoices.push(body.monitored);
        monitoringAttempt += 1;
        if (monitoringAttempt === 1) {
          await fulfillJson({ message: "Monitoring update failed." }, 500);
          return;
        }

        vendorMonitored = body.monitored;
        await fulfillJson({ ...vendor, monitored: body.monitored });
        return;
      }

      if (pathname === "/api/dashboard" && method === "GET") {
        await fulfillJson({
          monitoredVendors: vendorMonitored ? 1 : 0,
          totalVendors: 1,
          needsReview: 0,
          highImpact: 0,
          upcoming: 0,
          lastScan: "2026-10-01T12:00:00.000Z",
          riskDistribution: {
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
          },
          recentChanges: [],
          coverage: {
            sources: 2,
            documents: 2,
            reliability: 100,
          },
        });
        return;
      }

      await route.continue();
    });

    await signInAs(page, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "MEMBER");
    await page.goto(previewPath("/app/vendors"));
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Retry Workspace",
    );
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");
    await page.getByTestId("link-nav-overview").click();
    await expect(page.getByTestId("metric-monitored-vendors")).toHaveText("1/1");
    await page.getByTestId("link-nav-vendors").click();

    let fullPageNavigations = 0;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) fullPageNavigations += 1;
    });
    const initialNavigationCount = fullPageNavigations;

    await page.getByTestId(`button-toggle-vendor-${vendorId}`).click();
    await expect(page.getByTestId("status-vendor-mutation-error")).toHaveText(
      "Monitoring update failed. The previous state is still active.",
    );
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");
    expect(vendorMonitored).toBe(true);

    await page.getByTestId(`button-toggle-vendor-${vendorId}`).click();
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Enable monitoring for Cedar AI");
    await expect(page.getByTestId("status-vendor-mutation-error")).toHaveCount(0);
    expect(monitoringChoices).toEqual([false, false]);
    expect(await page.evaluate(() => performance.getEntriesByType("navigation").length))
      .toBe(1);
    expect(fullPageNavigations).toBe(initialNavigationCount);

    await page.reload();
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Retry Workspace",
    );
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Enable monitoring for Cedar AI");
    await page.getByTestId("link-nav-overview").click();
    await expect(page.getByTestId("metric-monitored-vendors")).toHaveText("0/1");
  });

  test("@release-critical keeps newly enabled monitoring after browser reload", async ({
    page,
  }) => {
    const workspaceId = "vendor-watch-e2e-monitoring-enable-reload";
    const vendorId = 87004;
    let vendorMonitored = false;
    const monitoringChoices: boolean[] = [];

    await page.context().route("**/api/**", async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      const method = request.method();
      const fulfillJson = (body: unknown, status = 200) =>
        route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      const vendor = {
        id: vendorId,
        name: "Cedar AI",
        slug: "cedar-ai",
        category: "Models",
        description: "A provider used by this workspace.",
        accent: "#4f9d8d",
        monitored: vendorMonitored,
        sourceCount: 2,
        lastChecked: "2026-10-01T12:00:00.000Z",
        changeCount: 1,
      };

      if (pathname === "/api/auth/session" && method === "GET") {
        await fulfillJson({
          authenticated: true,
          user: {
            id: "vendor-watch-e2e-monitoring-enable-member",
            role: "member",
            status: "active",
            workspaceId,
          },
        });
        return;
      }

      if (pathname === "/api/workspaces" && method === "GET") {
        await fulfillJson([
          {
            workspace: { id: workspaceId, name: "Monitoring Enable Workspace" },
            role: "member",
            status: "active",
          },
        ]);
        return;
      }

      if (pathname === "/api/vendors" && method === "GET") {
        await fulfillJson([vendor]);
        return;
      }

      if (
        pathname === `/api/vendors/${vendorId}/monitoring` &&
        method === "PATCH"
      ) {
        const body = request.postDataJSON() as { monitored: boolean };
        monitoringChoices.push(body.monitored);
        vendorMonitored = body.monitored;
        await fulfillJson({ ...vendor, monitored: body.monitored });
        return;
      }

      if (pathname === "/api/dashboard" && method === "GET") {
        await fulfillJson({
          monitoredVendors: vendorMonitored ? 1 : 0,
          totalVendors: 1,
          needsReview: 0,
          highImpact: 0,
          upcoming: 0,
          lastScan: "2026-10-01T12:00:00.000Z",
          riskDistribution: {
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
          },
          recentChanges: [],
          coverage: {
            sources: 2,
            documents: 2,
            reliability: 100,
          },
        });
        return;
      }

      await route.continue();
    });

    await signInAs(page, env("VENDOR_WATCH_E2E_MEMBER_EMAIL"), "MEMBER");
    await page.goto(previewPath("/app/vendors"));
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Enable Workspace",
    );
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Enable monitoring for Cedar AI");
    await page.getByTestId("link-nav-overview").click();
    await expect(page.getByTestId("metric-monitored-vendors")).toHaveText("0/1");
    await page.getByTestId("link-nav-vendors").click();

    await page.getByTestId(`button-toggle-vendor-${vendorId}`).click();
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");
    await expect(page.getByTestId("status-vendor-mutation-error")).toHaveCount(
      0,
    );
    expect(monitoringChoices).toEqual([true]);
    expect(vendorMonitored).toBe(true);

    await page.reload();
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Monitoring Enable Workspace",
    );
    await expect(
      page.getByTestId(`button-toggle-vendor-${vendorId}`),
    ).toHaveAttribute("aria-label", "Disable monitoring for Cedar AI");
    await page.getByTestId("link-nav-overview").click();
    await expect(page.getByTestId("metric-monitored-vendors")).toHaveText("1/1");
  });

  test("recovers a batched notification backfill across browser reloads", async ({
    page,
  }) => {
    const workspaceId = "vendor-watch-e2e-backfill-recovery";
    const recoveryStorageKey = `vendor-watch-admin-notification-backfill:${workspaceId}`;
    const safeCursor = 42;
    const failureMessage = "forced backfill update failure";
    const backfillRequests: Array<{
      confirmed: boolean;
      workspaceId: string;
      cursor?: number;
    }> = [];
    let backfillAttempt = 0;

    await page.route("**/api/admin/notifications**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;

      if (
        pathname === "/api/admin/notifications" &&
        request.method() === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ deliveries: [] }),
        });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill/audit" &&
        request.method() === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            workspaceId,
            scanned: 1,
            findings: [
              {
                deliveryId: 101,
                type: "alert",
                workspaceId: "different-workspace",
                changeId: null,
                expectedQuarantineReason: "workspace_mismatch",
                existingQuarantineReason: null,
                action: "quarantine",
              },
            ],
          }),
        });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill" &&
        request.method() === "POST"
      ) {
        const body = request.postDataJSON() as {
          confirmed: boolean;
          workspaceId: string;
          cursor?: number;
        };
        backfillRequests.push(body);

        if (backfillAttempt === 0) {
          backfillAttempt += 1;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              workspaceId,
              scanned: 1,
              findings: [],
              quarantined: 1,
              alreadyQuarantined: 0,
              quarantinedDeliveryIds: [101],
              remaining: 1,
              hasMore: true,
              nextCursor: safeCursor,
              batchSize: 1,
              deliveriesChanged: true,
            }),
          });
          return;
        }

        if (backfillAttempt === 1) {
          backfillAttempt += 1;
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({
              error: failureMessage,
              lastConfirmedCursor: safeCursor,
              deliveriesChanged: false,
            }),
          });
          return;
        }

        backfillAttempt += 1;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            workspaceId,
            scanned: 1,
            findings: [],
            quarantined: 1,
            alreadyQuarantined: 0,
            quarantinedDeliveryIds: [102],
            remaining: 0,
            hasMore: false,
            nextCursor: 102,
            batchSize: 1,
            deliveriesChanged: true,
          }),
        });
        return;
      }

      await route.continue();
    });

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await page.goto(previewPath("/app/admin/notifications"));
    await expect(
      page.getByRole("heading", { name: "Administration" }),
    ).toBeVisible();
    await expect(page.getByTestId("button-queue-backfill")).toBeEnabled();

    await page.getByTestId("button-queue-backfill").click();
    await expect(
      page.getByRole("heading", { name: "Queue Unsafe Legacy Records?" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Queue", exact: true }).click();

    await expect
      .poll(() =>
        page.evaluate(
          (key) => window.localStorage.getItem(key),
          recoveryStorageKey,
        ),
      )
      .toBe(JSON.stringify({ cursor: safeCursor, failure: null }));
    expect(backfillRequests).toEqual([{ confirmed: true, workspaceId }]);

    await page.reload();
    await expect(page.getByTestId("button-queue-backfill")).toBeEnabled();
    await expect
      .poll(() =>
        page.evaluate(
          (key) => window.localStorage.getItem(key),
          recoveryStorageKey,
        ),
      )
      .toBe(JSON.stringify({ cursor: safeCursor, failure: null }));

    await page.getByTestId("button-queue-backfill").click();
    await page.getByRole("button", { name: "Queue", exact: true }).click();
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      "last confirmed cursor is 42",
    );
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      "No delivery records changed",
    );
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      failureMessage,
    );
    expect(backfillRequests).toEqual([
      { confirmed: true, workspaceId },
      { confirmed: true, workspaceId, cursor: safeCursor },
    ]);

    await page.reload();
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      "last confirmed cursor is 42",
    );
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      failureMessage,
    );
    await expect(page.getByTestId("button-retry-backfill")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate((key) => {
          const stored = window.localStorage.getItem(key);
          return stored ? JSON.parse(stored) : null;
        }, recoveryStorageKey),
      )
      .toEqual({
        cursor: safeCursor,
        failure: {
          message: expect.stringContaining(failureMessage),
          lastConfirmedCursor: safeCursor,
        },
      });

    await page.getByTestId("button-retry-backfill").click();
    await expect(
      page.getByText(/Retry from the last confirmed cursor \(42\)/),
    ).toBeVisible();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    await expect.poll(() => backfillRequests.length).toBe(3);
    expect(backfillRequests[2]).toEqual({
      confirmed: true,
      workspaceId,
      cursor: safeCursor,
    });
    await expect
      .poll(() =>
        page.evaluate(
          (key) => window.localStorage.getItem(key),
          recoveryStorageKey,
        ),
      )
      .toBeNull();
    await expect(page.getByTestId("button-retry-backfill")).not.toBeVisible();
    await expect(page.getByTestId("button-queue-backfill")).toBeEnabled();
  });

  test("refreshes a stale backfill confirmation after another tab changes workspaces", async ({
    page,
  }) => {
    const workspaceA = "vendor-watch-e2e-stale-backfill-a";
    const workspaceB = "vendor-watch-e2e-stale-backfill-b";
    let activeWorkspaceId = workspaceA;
    const auditWorkspaces: string[] = [];
    const backfillRequests: Array<{ workspaceId: string; confirmed: boolean }> = [];

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await page.context().route("**/api/**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;

      if (pathname === "/api/auth/session" && request.method() === "GET") {
        const response = await route.fetch();
        const session = await response.json() as {
          user: { workspaceId: string | null };
        };
        session.user.workspaceId = activeWorkspaceId;
        await route.fulfill({ response, json: session });
        return;
      }

      if (
        pathname === "/api/admin/notifications" &&
        request.method() === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ deliveries: [] }),
        });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill/audit" &&
        request.method() === "GET"
      ) {
        auditWorkspaces.push(activeWorkspaceId);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            workspaceId: activeWorkspaceId,
            scanned: 1,
            findings: [{
              deliveryId: 101,
              type: "alert",
              workspaceId: "different-workspace",
              changeId: null,
              expectedQuarantineReason: "workspace_mismatch",
              existingQuarantineReason: null,
              action: "quarantine",
            }],
          }),
        });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill" &&
        request.method() === "POST"
      ) {
        const body = request.postDataJSON() as {
          workspaceId: string;
          confirmed: boolean;
        };
        backfillRequests.push(body);
        if (body.workspaceId !== activeWorkspaceId) {
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({
              error: "The active workspace changed after this preview was confirmed. Refresh the preview and confirm again.",
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            workspaceId: activeWorkspaceId,
            scanned: 1,
            findings: [],
            quarantined: 1,
            alreadyQuarantined: 0,
            quarantinedDeliveryIds: [101],
            remaining: 0,
            hasMore: false,
            nextCursor: 101,
            batchSize: 100,
            deliveriesChanged: true,
          }),
        });
        return;
      }

      if (
        pathname === "/api/workspaces/select" &&
        request.method() === "POST"
      ) {
        activeWorkspaceId = (request.postDataJSON() as { workspaceId: string })
          .workspaceId;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ workspaceId: activeWorkspaceId }),
        });
        return;
      }

      await route.continue();
    });

    await page.goto(previewPath("/app/admin/notifications"));
    await expect(
      page.getByRole("heading", { name: "Administration" }),
    ).toBeVisible();
    await expect(page.getByTestId("button-queue-backfill")).toBeEnabled();
    await expect.poll(() => auditWorkspaces.at(-1)).toBe(workspaceA);

    await page.getByTestId("button-queue-backfill").click();
    await expect(
      page.getByRole("heading", { name: "Queue Unsafe Legacy Records?" }),
    ).toBeVisible();

    const otherTab = await page.context().newPage();
    await otherTab.goto(previewPath("/app"));
    const switchResponse = await otherTab.evaluate(async (workspaceId) => {
      const response = await fetch("/api/workspaces/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId }),
      });
      return response.status;
    }, workspaceB);
    expect(switchResponse).toBe(200);

    await page.getByRole("button", { name: "Queue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Queue Unsafe Legacy Records?" }),
    ).not.toBeVisible();
    await expect(page.getByTestId("backfill-workspace-conflict")).toContainText(
      "Review the refreshed preview and confirm again",
    );
    await expect.poll(() => auditWorkspaces.at(-1)).toBe(workspaceB);
    await expect(page.getByTestId("button-queue-backfill")).toBeEnabled();
    expect(backfillRequests).toEqual([
      { confirmed: true, workspaceId: workspaceA },
    ]);

    await page.getByTestId("button-queue-backfill").click();
    await page.getByRole("button", { name: "Queue", exact: true }).click();
    await expect.poll(() => backfillRequests.length).toBe(2);
    expect(backfillRequests[1]).toEqual({
      confirmed: true,
      workspaceId: workspaceB,
    });
    await expect(page.getByTestId("button-queue-backfill")).toBeEnabled();
    expect(page.url()).toContain("/app/admin/notifications");
    await otherTab.close();
  });

  test("keeps notification recovery usable when browser storage is restricted", async ({
    diagnostics,
    page,
  }) => {
    test.skip(
      process.env.VENDOR_WATCH_STORAGE_RESTRICTION_E2E !== "1",
      "Storage restriction coverage is opt-in. Set VENDOR_WATCH_STORAGE_RESTRICTION_E2E=1.",
    );

    const workspaceId = "vendor-watch-e2e-storage-restriction";
    const recoveryStorageKeyPrefix =
      `vendor-watch-admin-notification-backfill:${workspaceId}`;
    const safeCursor = 42;
    const failureMessage = "forced backfill update failure";
    const backfillRequests: Array<{
      confirmed: boolean;
      workspaceId: string;
      cursor?: number;
    }> = [];
    let backfillAttempt = 0;

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    const pageErrorsBeforeStorageRestriction = diagnostics.pageErrors.length;

    await page.addInitScript(
      ({ recoveryStorageKeyPrefix: restrictedKeyPrefix }) => {
        const restrictedStorage = window.localStorage;
        const originalGetItem = Storage.prototype.getItem;
        const originalSetItem = Storage.prototype.setItem;
        const originalRemoveItem = Storage.prototype.removeItem;
        const isRestrictedRecoveryKey = (storage: Storage, key: string) =>
          storage === restrictedStorage && key.startsWith(restrictedKeyPrefix);

        Storage.prototype.getItem = function getItem(key) {
          if (isRestrictedRecoveryKey(this, key)) {
            throw new Error("Storage access denied");
          }
          return originalGetItem.call(this, key);
        };
        Storage.prototype.setItem = function setItem(key, value) {
          if (isRestrictedRecoveryKey(this, key)) {
            throw new Error("Storage access denied");
          }
          return originalSetItem.call(this, key, value);
        };
        Storage.prototype.removeItem = function removeItem(key) {
          if (isRestrictedRecoveryKey(this, key)) {
            throw new Error("Storage access denied");
          }
          return originalRemoveItem.call(this, key);
        };
      },
      { recoveryStorageKeyPrefix },
    );

    await page.route("**/api/admin/notifications**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;

      if (
        pathname === "/api/admin/notifications" &&
        request.method() === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ deliveries: [] }),
        });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill/audit" &&
        request.method() === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            workspaceId,
            scanned: 1,
            findings: [
              {
                deliveryId: 101,
                type: "alert",
                workspaceId: "different-workspace",
                changeId: null,
                expectedQuarantineReason: "workspace_mismatch",
                existingQuarantineReason: null,
                action: "quarantine",
              },
            ],
          }),
        });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill" &&
        request.method() === "POST"
      ) {
        const body = request.postDataJSON() as {
          confirmed: boolean;
          workspaceId: string;
          cursor?: number;
        };
        backfillRequests.push(body);

        if (backfillAttempt === 0) {
          backfillAttempt += 1;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              workspaceId,
              scanned: 1,
              findings: [],
              quarantined: 1,
              alreadyQuarantined: 0,
              quarantinedDeliveryIds: [101],
              remaining: 1,
              hasMore: true,
              nextCursor: safeCursor,
              batchSize: 1,
              deliveriesChanged: true,
            }),
          });
          return;
        }

        if (backfillAttempt === 1) {
          backfillAttempt += 1;
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({
              error: failureMessage,
              lastConfirmedCursor: safeCursor,
              deliveriesChanged: false,
            }),
          });
          return;
        }

        backfillAttempt += 1;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            workspaceId,
            scanned: 1,
            findings: [],
            quarantined: 1,
            alreadyQuarantined: 0,
            quarantinedDeliveryIds: [102],
            remaining: 0,
            hasMore: false,
            nextCursor: null,
            batchSize: 1,
            deliveriesChanged: true,
          }),
        });
        return;
      }

      await route.continue();
    });

    await page.goto(previewPath("/app/admin/notifications"));
    await expect(
      page.getByRole("heading", { name: "Administration" }),
    ).toBeVisible();
    await expect(page.getByTestId("button-queue-backfill")).toBeEnabled();

    await page.getByTestId("button-queue-backfill").click();
    await page.getByRole("button", { name: "Queue", exact: true }).click();
    await expect(page.getByText("1 delivery record changed")).toBeVisible();
    await expect(page.getByTestId("backfill-persistence-warning")).toContainText(
      "Current request cursor: 42",
    );

    await page.getByTestId("button-queue-backfill").click();
    await page.getByRole("button", { name: "Queue", exact: true }).click();
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      "last confirmed cursor is 42",
    );
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      "No delivery records changed",
    );
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      failureMessage,
    );
    await expect(page.getByText("1 delivery record changed")).toBeVisible();
    await expect(page.getByTestId("backfill-persistence-warning")).toContainText(
      "Current request cursor: 42",
    );
    await expect(page.getByTestId("button-retry-backfill")).toHaveText(
      "Retry From Current Cursor",
    );

    await page.getByTestId("button-retry-backfill").click();
    await expect(
      page.getByText("Retry from the last confirmed cursor (42)"),
    ).toBeVisible();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    await expect.poll(() => backfillRequests.length).toBe(3);
    expect(backfillRequests).toEqual([
      { confirmed: true, workspaceId },
      { confirmed: true, workspaceId, cursor: safeCursor },
      { confirmed: true, workspaceId, cursor: safeCursor },
    ]);
    await expect(page.getByTestId("button-queue-backfill")).toBeEnabled();
    expect(diagnostics.pageErrors.slice(pageErrorsBeforeStorageRestriction)).toEqual(
      [],
    );
  });

  test("@release-critical refreshes open admin pages when another tab changes workspaces", async ({
    context,
    page,
  }) => {
    const workspaceA = "vendor-watch-e2e-backfill-confirmation-a";
    const workspaceB = "vendor-watch-e2e-backfill-confirmation-b";
    let activeWorkspaceId = workspaceA;
    const backfillRequests: Array<{
      activeWorkspaceId: string;
      body: { confirmed: boolean; workspaceId: string };
      status: number;
    }> = [];
    const providerWorkspaces: string[] = [];
    const secondTab = await context.newPage();

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await context.route("**/api/**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      const method = request.method();
      const fulfillJson = (
        body: unknown,
        status = 200,
      ) =>
        route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });

      if (pathname === "/api/auth/session" && method === "GET") {
        await fulfillJson({
          authenticated: true,
          user: {
            id: "vendor-watch-e2e-admin",
            role: "admin",
            status: "active",
            workspaceId: activeWorkspaceId,
          },
        });
        return;
      }

      if (pathname === "/api/workspaces" && method === "GET") {
        await fulfillJson([
          {
            workspace: {
              id: workspaceA,
              name: "Backfill Workspace A",
              organizationSize: null,
              organizationLevel: null,
            },
            role: "admin",
            status: "active",
          },
          {
            workspace: {
              id: workspaceB,
              name: "Backfill Workspace B",
              organizationSize: null,
              organizationLevel: null,
            },
            role: "admin",
            status: "active",
          },
        ]);
        return;
      }

      if (pathname === "/api/workspaces/select" && method === "POST") {
        const body = request.postDataJSON() as { workspaceId: string };
        activeWorkspaceId = body.workspaceId;
        await fulfillJson({ activeWorkspaceId });
        return;
      }

      if (pathname === "/api/admin/settings" && method === "GET") {
        await fulfillJson({ adminTimezone: "UTC" });
        return;
      }

      if (pathname === "/api/vendors" && method === "GET") {
        providerWorkspaces.push(activeWorkspaceId);
        await fulfillJson([]);
        return;
      }

      if (pathname === "/api/admin/notifications" && method === "GET") {
        await fulfillJson({ deliveries: [] });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill/audit" &&
        method === "GET"
      ) {
        const count = activeWorkspaceId === workspaceA ? 1 : 2;
        await fulfillJson({
          workspaceId: activeWorkspaceId,
          scanned: count,
          findings: Array.from({ length: count }, (_, index) => ({
            deliveryId: activeWorkspaceId === workspaceA ? 401 + index : 501 + index,
            type: "urgent_alert",
            workspaceId: activeWorkspaceId,
            changeId: null,
            expectedQuarantineReason: "workspace_mismatch",
            existingQuarantineReason: null,
            action: "quarantine",
          })),
        });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill" &&
        method === "POST"
      ) {
        const body = request.postDataJSON() as {
          confirmed: boolean;
          workspaceId: string;
        };
        const status = body.workspaceId === activeWorkspaceId ? 200 : 409;
        backfillRequests.push({ activeWorkspaceId, body, status });
        if (status === 409) {
          await fulfillJson({
            error:
              "The active workspace changed after this preview was confirmed. Refresh the preview and confirm again.",
          }, status);
          return;
        }
        await fulfillJson({
          workspaceId: activeWorkspaceId,
          scanned: 2,
          findings: [],
          quarantined: 2,
          alreadyQuarantined: 0,
          quarantinedDeliveryIds: [501, 502],
          remaining: 0,
          hasMore: false,
          nextCursor: null,
          batchSize: 100,
          deliveriesChanged: true,
        });
        return;
      }

      await route.continue();
    });

    await page.goto(previewPath("/app/admin/notifications"));
    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Backfill Workspace A",
    );
    await expect(
      page.getByText("1 failed delivery relationship need review."),
    ).toBeVisible();
    await page.getByTestId("button-queue-backfill").click();
    await expect(
      page.getByRole("heading", { name: "Queue Unsafe Legacy Records?" }),
    ).toBeVisible();

    await secondTab.goto(previewPath("/app/admin/providers"));
    await expect(secondTab).toHaveURL(/\/app\/vendors$/);
    await expect(
      secondTab.getByTestId("text-active-workspace"),
    ).toHaveText("Backfill Workspace A");
    await expect.poll(() => providerWorkspaces.at(-1)).toBe(workspaceA);
    await secondTab.getByTestId("button-workspace-switcher").click();
    await secondTab
      .getByTestId(`button-switch-workspace-${workspaceB}`)
      .click();
    await expect(secondTab.getByTestId("text-active-workspace")).toHaveText(
      "Backfill Workspace B",
    );

    await expect(page.getByTestId("text-active-workspace")).toHaveText(
      "Backfill Workspace B",
    );
    await expect(
      page.getByText("2 failed delivery relationships need review."),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Queue Unsafe Legacy Records?" }),
    ).not.toBeVisible();
    await expect.poll(() => auditWorkspaces.at(-1)).toBe(workspaceB);
    expect(backfillRequests).toEqual([]);
    expect(page.url()).toContain("/app/admin/notifications");

    await secondTab.goto(previewPath("/app/admin/notifications"));
    await expect(secondTab.getByTestId("text-active-workspace")).toHaveText(
      "Backfill Workspace B",
    );
    await expect(
      secondTab.getByText("2 failed delivery relationships need review."),
    ).toBeVisible();
    await secondTab.getByTestId("button-queue-backfill").click();
    await expect(
      secondTab.getByRole("heading", { name: "Queue Unsafe Legacy Records?" }),
    ).toBeVisible();
    await secondTab
      .getByRole("button", { name: "Queue", exact: true })
      .click();

    await expect.poll(() => backfillRequests.length).toBe(1);
    expect(backfillRequests[0]).toEqual({
      activeWorkspaceId: workspaceB,
      body: { confirmed: true, workspaceId: workspaceB },
      status: 200,
    });
    await expect(secondTab.getByText("2 delivery records changed")).toBeVisible();
  });

  test("keeps notification recovery isolated when workspace identity changes", async ({
    page,
  }) => {
    const workspaceA = "vendor-watch-e2e-workspace-a";
    const workspaceB = "vendor-watch-e2e-workspace-b";
    const recoveryKeyA = `vendor-watch-admin-notification-backfill:${workspaceA}`;
    const recoveryKeyB = `vendor-watch-admin-notification-backfill:${workspaceB}`;
    const cursorA = 42;
    const backfillRequests: Array<{
      confirmed: boolean;
      workspaceId: string;
      cursor?: number;
    }> = [];
    let activeWorkspaceId = workspaceA;

    await page.addInitScript(
      ({ key, cursor }) => {
        window.localStorage.setItem(
          key,
          JSON.stringify({
            cursor,
            failure: {
              message: "workspace A backfill failed",
              lastConfirmedCursor: cursor,
            },
          }),
        );
      },
      { key: recoveryKeyA, cursor: cursorA },
    );

    await page.route("**/api/admin/notifications**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;

      if (
        pathname === "/api/admin/notifications" &&
        request.method() === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ deliveries: [] }),
        });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill/audit" &&
        request.method() === "GET"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            workspaceId: activeWorkspaceId,
            scanned: 1,
            findings: [
              {
                deliveryId: 201,
                type: "alert",
                workspaceId: activeWorkspaceId,
                changeId: null,
                expectedQuarantineReason: "workspace_mismatch",
                existingQuarantineReason: null,
                action: "quarantine",
              },
            ],
          }),
        });
        return;
      }

      if (
        pathname === "/api/admin/notifications/backfill" &&
        request.method() === "POST"
      ) {
        const body = request.postDataJSON() as {
          confirmed: boolean;
          workspaceId: string;
          cursor?: number;
        };
        backfillRequests.push(body);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            workspaceId: activeWorkspaceId,
            scanned: 1,
            findings: [],
            quarantined: 1,
            alreadyQuarantined: 0,
            quarantinedDeliveryIds: [201],
            remaining: 0,
            hasMore: false,
            nextCursor: null,
            batchSize: 100,
            deliveriesChanged: false,
          }),
        });
        return;
      }

      await route.continue();
    });

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await page.goto(previewPath("/app/admin/notifications"));
    await expect(
      page.getByRole("heading", { name: "Administration" }),
    ).toBeVisible();
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      "last confirmed cursor is 42",
    );

    activeWorkspaceId = workspaceB;
    await page.reload();
    await expect(page.getByTestId("button-queue-backfill")).toBeEnabled();
    await expect(page.getByTestId("backfill-failure-state")).not.toBeVisible();
    await page.getByTestId("button-queue-backfill").click();
    await page.getByRole("button", { name: "Queue", exact: true }).click();
    await expect.poll(() => backfillRequests.length).toBe(1);
    expect(backfillRequests[0]).toEqual({
      confirmed: true,
      workspaceId: workspaceB,
    });
    await expect
      .poll(() => page.evaluate((key) => window.localStorage.getItem(key), recoveryKeyB))
      .toBeNull();

    activeWorkspaceId = workspaceA;
    await page.reload();
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      "last confirmed cursor is 42",
    );
    await page.getByTestId("button-retry-backfill").click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() => backfillRequests.length).toBe(2);
    expect(backfillRequests[1]).toEqual({
      confirmed: true,
      workspaceId: workspaceA,
      cursor: cursorA,
    });
  });

  test("keeps notification recovery isolated across two admin tabs", async ({
    context,
    page,
  }) => {
    const workspaceA = "vendor-watch-e2e-tab-workspace-a";
    const workspaceB = "vendor-watch-e2e-tab-workspace-b";
    const recoveryKeyA = `vendor-watch-admin-notification-backfill:${workspaceA}`;
    const recoveryKeyB = `vendor-watch-admin-notification-backfill:${workspaceB}`;
    const cursorA = 42;
    const cursorB = 84;
    const backfillRequestsA: Array<{
      confirmed: boolean;
      workspaceId: string;
      cursor?: number;
    }> = [];
    const backfillRequestsB: Array<{
      confirmed: boolean;
      workspaceId: string;
      cursor?: number;
    }> = [];

    const secondTab = await context.newPage();
    for (const tab of [page, secondTab]) {
      await tab.addInitScript(
        ({ keyA, keyB, cursorA: seededCursorA, cursorB: seededCursorB }) => {
          window.localStorage.setItem(
            keyA,
            JSON.stringify({
              cursor: seededCursorA,
              failure: {
                message: "workspace A backfill failed",
                lastConfirmedCursor: seededCursorA,
              },
            }),
          );
          window.localStorage.setItem(
            keyB,
            JSON.stringify({
              cursor: seededCursorB,
              failure: {
                message: "workspace B backfill failed",
                lastConfirmedCursor: seededCursorB,
              },
            }),
          );
        },
        {
          keyA: recoveryKeyA,
          keyB: recoveryKeyB,
          cursorA,
          cursorB,
        },
      );
    }

    const installNotificationRoutes = async (
      tab: typeof page,
      workspaceId: string,
      requests: Array<{
        confirmed: boolean;
        workspaceId: string;
        cursor?: number;
      }>,
    ) => {
      await tab.route("**/api/admin/notifications**", async (route) => {
        const request = route.request();
        const pathname = new URL(request.url()).pathname;

        if (
          pathname === "/api/admin/notifications" &&
          request.method() === "GET"
        ) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ deliveries: [] }),
          });
          return;
        }

        if (
          pathname === "/api/admin/notifications/backfill/audit" &&
          request.method() === "GET"
        ) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              workspaceId,
              scanned: 1,
              findings: [
                {
                  deliveryId: workspaceId === workspaceA ? 301 : 302,
                  type: "alert",
                  workspaceId,
                  changeId: null,
                  expectedQuarantineReason: "workspace_mismatch",
                  existingQuarantineReason: null,
                  action: "quarantine",
                },
              ],
            }),
          });
          return;
        }

        if (
          pathname === "/api/admin/notifications/backfill" &&
          request.method() === "POST"
        ) {
          requests.push(
            request.postDataJSON() as {
              confirmed: boolean;
              workspaceId: string;
              cursor?: number;
            },
          );
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              workspaceId,
              scanned: 1,
              findings: [],
              quarantined: 1,
              alreadyQuarantined: 0,
              quarantinedDeliveryIds: [
                workspaceId === workspaceA ? 301 : 302,
              ],
              remaining: 0,
              hasMore: false,
              nextCursor: null,
              batchSize: 100,
              deliveriesChanged: false,
            }),
          });
          return;
        }

        await route.continue();
      });
    };

    await installNotificationRoutes(page, workspaceA, backfillRequestsA);
    await installNotificationRoutes(secondTab, workspaceB, backfillRequestsB);

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await page.goto(previewPath("/app/admin/notifications"));
    await expect(
      page.getByRole("heading", { name: "Administration" }),
    ).toBeVisible();
    await expect(page.getByTestId("backfill-failure-state")).toContainText(
      "last confirmed cursor is 42",
    );
    await expect(page.getByTestId("backfill-failure-state")).not.toContainText(
      "last confirmed cursor is 84",
    );

    await secondTab.goto(previewPath("/app/admin/notifications"));
    await expect(
      secondTab.getByRole("heading", { name: "Administration" }),
    ).toBeVisible();
    await expect(secondTab.getByTestId("backfill-failure-state")).toContainText(
      "last confirmed cursor is 84",
    );
    await expect(
      secondTab.getByTestId("backfill-failure-state"),
    ).not.toContainText("last confirmed cursor is 42");

    await page.getByTestId("button-retry-backfill").click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() => backfillRequestsA.length).toBe(1);
    expect(backfillRequestsA).toEqual([
      { confirmed: true, workspaceId: workspaceA, cursor: cursorA },
    ]);
    expect(backfillRequestsB).toEqual([]);
    await expect
      .poll(() =>
        page.evaluate((key) => window.localStorage.getItem(key), recoveryKeyB),
      )
      .toBe(
        JSON.stringify({
          cursor: cursorB,
          failure: {
            message: "workspace B backfill failed",
            lastConfirmedCursor: cursorB,
          },
        }),
      );
    await expect
      .poll(() =>
        secondTab.evaluate(
          (key) => window.localStorage.getItem(key),
          recoveryKeyA,
        ),
      )
      .toBe(
        JSON.stringify({
          cursor: cursorA,
          failure: {
            message: "workspace A backfill failed",
            lastConfirmedCursor: cursorA,
          },
        }),
      );
  });

  test("keeps the shared timezone and admin dates synchronized across open sessions and visibility-only restores", async ({
    context,
    page,
  }) => {
    const secondSession = await context.newPage();
    const fixedDate = "2026-09-12T00:30:00.000Z";
    let secondSessionSettingsRequests = 0;
    let secondSessionLoadEvents = 0;

    await secondSession.addInitScript(() => {
      window.addEventListener("focus", () => {
        const trackedWindow = window as Window & {
          __vendorWatchFocusEvents?: number;
        };
        trackedWindow.__vendorWatchFocusEvents =
          (trackedWindow.__vendorWatchFocusEvents ?? 0) + 1;
      });
    });

    secondSession.on("request", (request) => {
      if (
        request.method() === "GET" &&
        new URL(request.url()).pathname === "/api/admin/settings"
      ) {
        secondSessionSettingsRequests += 1;
      }
    });
    secondSession.on("load", () => {
      secondSessionLoadEvents += 1;
    });

    await secondSession.route("**/api/admin/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }

      if (
        pathname !== "/api/admin/overview" &&
        pathname !== "/api/admin/notifications" &&
        pathname !== "/api/admin/audit"
      ) {
        await route.continue();
        return;
      }

      const response = await route.fetch();
      const body = await response.json();
      if (pathname === "/api/admin/overview") {
        body.checkpointConfirmedAt = fixedDate;
      } else if (pathname === "/api/admin/notifications") {
        body.deliveries = [
          {
            id: 900001,
            type: "weekly_digest",
            status: "accepted",
            recipientEmail: "timezone-review@example.com",
            changeId: null,
            subject: "Timezone synchronization review",
            score: null,
            evidenceUrl: null,
            effectiveDate: null,
            recommendation: null,
            summary: null,
            providerMessageId: null,
            attemptCount: 1,
            sentAt: fixedDate,
            failureReason: null,
            quarantineReason: null,
            quarantinedAt: null,
          },
        ];
      } else {
        body.splice(0, body.length, {
          id: 900001,
          workspaceId: "vendor-watch-e2e-timezone",
          actorUserId: "vendor-watch-e2e-admin",
          action: "admin.settings_timezone_updated",
          targetType: "admin_settings",
          targetId: "vendor-watch-e2e-timezone",
          metadata: { adminTimezone: "America/Los_Angeles" },
          createdAt: fixedDate,
        });
      }

      await route.fulfill({
        response,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    });

    await signInAs(page, env("VENDOR_WATCH_E2E_ADMIN_EMAIL"), "ADMIN");
    await page.goto(previewPath("/app/admin"));
    await expect(page.getByRole("heading", { name: "Administration" })).toBeVisible();

    const settingsResponse = await page.request.get(
      previewPath("/api/admin/settings"),
    );
    expect(settingsResponse.status()).toBe(200);
    const originalTimezone = (
      (await settingsResponse.json()) as { adminTimezone: string }
    ).adminTimezone;
    const selectedTimezone =
      originalTimezone === "America/Los_Angeles"
        ? "Asia/Tokyo"
        : "America/Los_Angeles";

    await secondSession.goto(previewPath("/app/admin"));
    await expect(secondSession.getByRole("heading", { name: "Administration" })).toBeVisible();
    await expect(secondSession.getByLabel("Shared admin timezone")).toHaveValue(
      originalTimezone,
    );

    try {
      const settingsRequestsBeforeFocus = secondSessionSettingsRequests;
      const loadEventsBeforeFocus = secondSessionLoadEvents;
      await page.bringToFront();
      await page.getByLabel("Shared admin timezone").selectOption(selectedTimezone);
      await expect(page.getByLabel("Shared admin timezone")).toHaveValue(selectedTimezone);

      await secondSession.bringToFront();
      await expect
        .poll(() => secondSessionSettingsRequests)
        .toBeGreaterThan(settingsRequestsBeforeFocus);
      expect(secondSessionLoadEvents).toBe(loadEventsBeforeFocus);
      await expect(secondSession.getByLabel("Shared admin timezone")).toHaveValue(
        selectedTimezone,
      );
      const expectedDateLabel = await secondSession.evaluate(
        ({ timestamp, timezone }) =>
          new Intl.DateTimeFormat(undefined, {
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            timeZoneName: "short",
            timeZone: timezone,
          }).format(new Date(timestamp)),
        { timestamp: fixedDate, timezone: selectedTimezone },
      );
      await expect(
        secondSession.getByTestId("overview-checkpoint-freshness"),
      ).toContainText(expectedDateLabel);

      await secondSession.getByRole("link", { name: "Notifications" }).click();
      await expect(secondSession.getByRole("heading", { name: "Administration" })).toBeVisible();
      await expect(secondSession.getByLabel("Shared admin timezone")).toHaveValue(
        selectedTimezone,
      );
      await expect(
        secondSession
          .locator("tbody tr")
          .filter({ hasText: "Timezone synchronization review" })
          .locator("td")
          .nth(4),
      ).toHaveText(expectedDateLabel);

      await secondSession.getByRole("link", { name: "Overview" }).click();
      await expect(secondSession.getByLabel("Shared admin timezone")).toHaveValue(
        selectedTimezone,
      );
      await expect(
        secondSession.getByTestId("overview-checkpoint-freshness"),
      ).toContainText(expectedDateLabel);

      await secondSession.getByRole("link", { name: "Audit Log" }).click();
      await expect(secondSession.getByLabel("Shared admin timezone")).toHaveValue(
        selectedTimezone,
      );
      await expect(
        secondSession
          .locator("tbody tr")
          .filter({ hasText: "admin.settings_timezone_updated" })
          .locator("td")
          .first(),
      ).toHaveText(expectedDateLabel);

      await page.bringToFront();
      await page.getByLabel("Shared admin timezone").selectOption(originalTimezone);
      await expect(page.getByLabel("Shared admin timezone")).toHaveValue(
        originalTimezone,
      );

      const settingsRequestsBeforeVisibilityRestore =
        secondSessionSettingsRequests;
      const loadEventsBeforeVisibilityRestore = secondSessionLoadEvents;
      const focusEventsBeforeVisibilityRestore = await secondSession.evaluate(
        () =>
          (window as Window & { __vendorWatchFocusEvents?: number })
            .__vendorWatchFocusEvents ?? 0,
      );

      await secondSession.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "hidden",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await expect
        .poll(() => secondSessionSettingsRequests)
        .toBe(settingsRequestsBeforeVisibilityRestore);

      await secondSession.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });

      await expect
        .poll(() => secondSessionSettingsRequests)
        .toBeGreaterThan(settingsRequestsBeforeVisibilityRestore);
      expect(secondSessionLoadEvents).toBe(loadEventsBeforeVisibilityRestore);
      expect(
        await secondSession.evaluate(
          () =>
            (window as Window & { __vendorWatchFocusEvents?: number })
              .__vendorWatchFocusEvents ?? 0,
        ),
      ).toBe(focusEventsBeforeVisibilityRestore);
      await expect(secondSession.getByLabel("Shared admin timezone")).toHaveValue(
        originalTimezone,
      );
      const expectedOriginalDateLabel = await secondSession.evaluate(
        ({ timestamp, timezone }) =>
          new Intl.DateTimeFormat(undefined, {
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            timeZoneName: "short",
            timeZone: timezone,
          }).format(new Date(timestamp)),
        { timestamp: fixedDate, timezone: originalTimezone },
      );
      await expect(
        secondSession
          .locator("tbody tr")
          .filter({ hasText: "admin.settings_timezone_updated" })
          .locator("td")
          .first(),
      ).toHaveText(expectedOriginalDateLabel);

      const settingsRequestsBeforeCombinedRestore =
        secondSessionSettingsRequests;
      await secondSession.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "hidden",
        });
        document.dispatchEvent(new Event("visibilitychange"));
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });
      await expect
        .poll(() => secondSessionSettingsRequests)
        .toBe(settingsRequestsBeforeCombinedRestore + 1);

      const settingsRequestsBeforeIndependentRestore =
        secondSessionSettingsRequests;
      await secondSession.evaluate(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await expect
        .poll(() => secondSessionSettingsRequests)
        .toBe(settingsRequestsBeforeIndependentRestore + 1);
    } finally {
      const restoreResponse = await page.request.patch(
        previewPath("/api/admin/settings"),
        { data: { adminTimezone: originalTimezone } },
      );
      expect(restoreResponse.status()).toBe(200);
    }
  });
});
