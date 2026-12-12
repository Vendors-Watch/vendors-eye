import { and, asc, eq, isNotNull, isNull, lte } from "drizzle-orm";
import {
  db,
  vendorWatchWorkspacesTable,
  workspaceExposureProfilesTable,
} from "@workspace/db";
import {
  getVerifiedVendorWatchClerkEmails,
  getVendorWatchAllowedOrigins,
} from "./vendor-watch-auth";
import { logger } from "./logger";
import { sendWorkspaceOnboardingReminderEmail } from "./vendor-watch-notifications";

export const WORKSPACE_ONBOARDING_REMINDER_DELAY_MS = 24 * 60 * 60_000;
export const WORKSPACE_ONBOARDING_REMINDER_BATCH_SIZE = 25;
export const WORKSPACE_ONBOARDING_REMINDER_INTERVAL_MS = 15 * 60_000;

/**
 * Sends one setup reminder to the verified address of the workspace creator.
 * Existing workspaces are intentionally excluded: only workspaces created
 * after this reminder was enabled receive an eligibility timestamp.
 */
export async function runWorkspaceOnboardingReminderBatch(): Promise<number> {
  const origin = getVendorWatchAllowedOrigins().values().next().value;
  if (!origin) {
    logger.warn("Skipping workspace onboarding reminders because no application origin is configured");
    return 0;
  }

  const dueBefore = new Date(Date.now() - WORKSPACE_ONBOARDING_REMINDER_DELAY_MS);
  const candidates = await db
    .select({ workspaceId: vendorWatchWorkspacesTable.id })
    .from(vendorWatchWorkspacesTable)
    .innerJoin(
      workspaceExposureProfilesTable,
      eq(workspaceExposureProfilesTable.workspaceId, vendorWatchWorkspacesTable.id),
    )
    .where(and(
      isNotNull(vendorWatchWorkspacesTable.onboardingReminderEligibleAt),
      lte(vendorWatchWorkspacesTable.onboardingReminderEligibleAt, dueBefore),
      isNull(vendorWatchWorkspacesTable.onboardingReminderSentAt),
      eq(workspaceExposureProfilesTable.onboardingComplete, false),
    ))
    .orderBy(asc(vendorWatchWorkspacesTable.onboardingReminderEligibleAt))
    .limit(WORKSPACE_ONBOARDING_REMINDER_BATCH_SIZE);

  let delivered = 0;
  for (const candidate of candidates) {
    try {
      const wasDelivered = await db.transaction(async (transaction) => {
        const [workspace] = await transaction
          .select({
            id: vendorWatchWorkspacesTable.id,
            name: vendorWatchWorkspacesTable.name,
            createdBy: vendorWatchWorkspacesTable.createdBy,
          })
          .from(vendorWatchWorkspacesTable)
          .innerJoin(
            workspaceExposureProfilesTable,
            eq(workspaceExposureProfilesTable.workspaceId, vendorWatchWorkspacesTable.id),
          )
          .where(and(
            eq(vendorWatchWorkspacesTable.id, candidate.workspaceId),
            isNotNull(vendorWatchWorkspacesTable.onboardingReminderEligibleAt),
            lte(vendorWatchWorkspacesTable.onboardingReminderEligibleAt, dueBefore),
            isNull(vendorWatchWorkspacesTable.onboardingReminderSentAt),
            eq(workspaceExposureProfilesTable.onboardingComplete, false),
          ))
          .for("update", { of: vendorWatchWorkspacesTable })
          .limit(1);
        if (!workspace) return false;

        const [recipient] = await getVerifiedVendorWatchClerkEmails(workspace.createdBy);
        if (!recipient) {
          logger.info(
            { workspaceId: workspace.id },
            "Workspace onboarding reminder skipped because its creator has no verified email",
          );
          return false;
        }

        await sendWorkspaceOnboardingReminderEmail({
          to: recipient,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          continueUrl: `${origin}/`,
        });
        const [updated] = await transaction
          .update(vendorWatchWorkspacesTable)
          .set({ onboardingReminderSentAt: new Date() })
          .where(and(
            eq(vendorWatchWorkspacesTable.id, workspace.id),
            isNull(vendorWatchWorkspacesTable.onboardingReminderSentAt),
          ))
          .returning({ id: vendorWatchWorkspacesTable.id });
        return Boolean(updated);
      });
      if (wasDelivered) delivered += 1;
    } catch (error) {
      logger.error(
        { err: error, workspaceId: candidate.workspaceId },
        "Workspace onboarding reminder delivery failed",
      );
    }
  }
  return delivered;
}
