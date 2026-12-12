import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const emailMock = vi.hoisted(() => ({
  sent: [] as Array<Record<string, unknown>>,
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    async proxy(_provider: string, _path: string, request: {
      body: string;
      headers?: Record<string, string>;
    }) {
      emailMock.sent.push({
        ...JSON.parse(request.body) as Record<string, unknown>,
        idempotencyKey: request.headers?.["Idempotency-Key"],
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "onboarding-reminder-test-email" }),
      };
    }
  },
}));

import {
  db,
  vendorWatchGoogleIdentitiesTable,
  vendorWatchWorkspacesTable,
  workspaceExposureProfilesTable,
} from "@workspace/db";
import {
  runWorkspaceOnboardingReminderBatch,
  WORKSPACE_ONBOARDING_REMINDER_DELAY_MS,
} from "../src/lib/vendor-watch-onboarding-reminders";
import { sendWorkspaceInvitationEmail } from "../src/lib/vendor-watch-notifications";

const runId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const workspaceIds = [
  `onboarding-reminder-due-${runId}`,
  `onboarding-reminder-complete-${runId}`,
  `onboarding-reminder-new-${runId}`,
  `onboarding-reminder-legacy-${runId}`,
];
const createdByIds = workspaceIds.map((workspaceId) => `google:${workspaceId}`);
const originalAllowedOrigins = process.env.VENDOR_WATCH_ALLOWED_ORIGINS;

async function createWorkspace(input: {
  id: string;
  complete: boolean;
  eligibleAt: Date | null;
}) {
  const index = workspaceIds.indexOf(input.id);
  const userId = createdByIds[index]!;
  await db.insert(vendorWatchWorkspacesTable).values({
    id: input.id,
    name: "Northstar Engineering",
    createdBy: userId,
    onboardingReminderEligibleAt: input.eligibleAt,
  });
  await db.insert(workspaceExposureProfilesTable).values({
    workspaceId: input.id,
    companyName: "",
    environment: "production",
    dataTypes: [],
    trafficTier: "medium",
    fallbackProvider: null,
    onboardingComplete: input.complete,
  });
  await db.insert(vendorWatchGoogleIdentitiesTable).values({
    googleSubject: `subject:${input.id}`,
    userId,
    verifiedEmail: `${input.id}@example.test`,
  });
}

beforeAll(async () => {
  process.env.VENDOR_WATCH_ALLOWED_ORIGINS = "https://vendorseye.com";
});

afterAll(async () => {
  await db.delete(vendorWatchGoogleIdentitiesTable).where(
    eq(vendorWatchGoogleIdentitiesTable.userId, createdByIds[0]!),
  );
  await db.delete(vendorWatchGoogleIdentitiesTable).where(
    eq(vendorWatchGoogleIdentitiesTable.userId, createdByIds[1]!),
  );
  await db.delete(vendorWatchGoogleIdentitiesTable).where(
    eq(vendorWatchGoogleIdentitiesTable.userId, createdByIds[2]!),
  );
  await db.delete(vendorWatchGoogleIdentitiesTable).where(
    eq(vendorWatchGoogleIdentitiesTable.userId, createdByIds[3]!),
  );
  for (const workspaceId of workspaceIds) {
    await db.delete(vendorWatchWorkspacesTable).where(
      eq(vendorWatchWorkspacesTable.id, workspaceId),
    );
  }
  emailMock.sent = [];
  if (originalAllowedOrigins === undefined) delete process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
  else process.env.VENDOR_WATCH_ALLOWED_ORIGINS = originalAllowedOrigins;
});

describe("workspace onboarding reminder delivery", () => {
  it("sends branded invitations with a stable retry identity", async () => {
    await sendWorkspaceInvitationEmail({
      to: "teammate@example.test",
      workspaceName: "Northstar Engineering",
      invitationUrl: "https://vendorseye.com/invite#token=private-token",
      invitationId: "invitation-123",
    });

    expect(emailMock.sent).toHaveLength(1);
    expect(emailMock.sent[0]?.to).toEqual(["teammate@example.test"]);
    expect(emailMock.sent[0]?.reply_to).toBe("contact@vendorseye.com");
    expect(emailMock.sent[0]?.subject).toContain("Northstar Engineering");
    expect(emailMock.sent[0]?.html).toContain("Accept workspace invitation");
    expect(emailMock.sent[0]?.html).toContain("Vendors Eye");
    expect(emailMock.sent[0]?.idempotencyKey).toBe("workspace-invitation:invitation-123");
    emailMock.sent = [];
  });

  it("sends one branded reminder after 24 hours and stops after completion or delivery", async () => {
    const eligibleAt = new Date(Date.now() - WORKSPACE_ONBOARDING_REMINDER_DELAY_MS - 60_000);
    await createWorkspace({ id: workspaceIds[0]!, complete: false, eligibleAt });
    await createWorkspace({ id: workspaceIds[1]!, complete: true, eligibleAt });
    await createWorkspace({ id: workspaceIds[2]!, complete: false, eligibleAt: new Date() });
    await createWorkspace({ id: workspaceIds[3]!, complete: false, eligibleAt: null });

    expect(await runWorkspaceOnboardingReminderBatch()).toBe(1);
    expect(emailMock.sent).toHaveLength(1);
    const message = emailMock.sent[0]!;
    expect(message.to).toEqual([`${workspaceIds[0]}@example.test`]);
    expect(message.reply_to).toBe("contact@vendorseye.com");
    expect(message.subject).toContain("Finish setting up Northstar Engineering");
    expect(message.html).toContain("Choose the providers to monitor, map one service, review one change, then configure alerts.");
    expect(message.html).toContain("https://vendorseye.com/");
    expect(message.text).toContain("This is the only setup reminder we’ll send.");
    expect(message.idempotencyKey).toBe(`workspace-onboarding-reminder:${workspaceIds[0]}`);

    const [workspace] = await db
      .select({ sentAt: vendorWatchWorkspacesTable.onboardingReminderSentAt })
      .from(vendorWatchWorkspacesTable)
      .where(eq(vendorWatchWorkspacesTable.id, workspaceIds[0]!))
      .limit(1);
    expect(workspace?.sentAt).toBeInstanceOf(Date);
    expect(await runWorkspaceOnboardingReminderBatch()).toBe(0);
    expect(emailMock.sent).toHaveLength(1);
  });
});
