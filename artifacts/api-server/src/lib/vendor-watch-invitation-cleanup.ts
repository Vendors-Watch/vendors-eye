import { and, asc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  db,
  vendorWatchInvitationsTable,
  vendorWatchWorkspacesTable,
} from "@workspace/db";
import { getVendorWatchAllowedOrigins } from "./vendor-watch-auth";
import { logger } from "./logger";
import { EmailDeliveryError, sendWorkspaceInvitationEmail } from "./vendor-watch-notifications";
import { claimWorkspaceInvitationDelivery } from "./vendor-watch-invitation-delivery";

export const REJECTED_INVITATION_CLEANUP_BATCH_SIZE = 100;
export const UNSENT_INVITATION_RECOVERY_BATCH_SIZE = 50;
const INVITATION_CLEANUP_INTERVAL_MS = 60_000;
const INVITATION_RECOVERY_INTERVAL_MS = 60_000;

/**
 * Atomically claims a bounded set of valid invitations whose delivery has
 * never started, then attempts each send once. Claims persist before contacting
 * the provider, so an interrupted or ambiguous send cannot be retried.
 */
export async function recoverUnsentWorkspaceInvitationsBatch(workspaceId?: string): Promise<number> {
  const origin = getVendorWatchAllowedOrigins().values().next().value;
  if (!origin) {
    logger.warn("Skipping unsent workspace invitation recovery because no application origin is configured");
    return 0;
  }

  const claimedInvitations = await db.transaction(async (transaction) => {
    const now = new Date();
    const candidates = await transaction
      .select({
        id: vendorWatchInvitationsTable.id,
        email: vendorWatchInvitationsTable.email,
        workspaceName: vendorWatchWorkspacesTable.name,
      })
      .from(vendorWatchInvitationsTable)
      .innerJoin(
        vendorWatchWorkspacesTable,
        eq(vendorWatchInvitationsTable.workspaceId, vendorWatchWorkspacesTable.id),
      )
      .where(and(
        isNull(vendorWatchInvitationsTable.deliveryAttemptedAt),
        eq(vendorWatchInvitationsTable.deliveryUnknown, false),
        isNull(vendorWatchInvitationsTable.deliveryRejectedAt),
        isNull(vendorWatchInvitationsTable.acceptedAt),
        isNull(vendorWatchInvitationsTable.revokedAt),
        gt(vendorWatchInvitationsTable.expiresAt, now),
        ...(workspaceId ? [eq(vendorWatchInvitationsTable.workspaceId, workspaceId)] : []),
      ))
      .orderBy(
        asc(vendorWatchInvitationsTable.createdAt),
        asc(vendorWatchInvitationsTable.id),
      )
      .limit(UNSENT_INVITATION_RECOVERY_BATCH_SIZE)
      .for("update", { of: vendorWatchInvitationsTable, skipLocked: true });

    const claimed: Array<{
      email: string;
      workspaceName: string;
      token: string;
      invitationId: string;
    }> = [];
    for (const candidate of candidates) {
      const result = await claimWorkspaceInvitationDelivery(candidate.id, {
        database: transaction,
      });
      if (result) {
        claimed.push({
          email: result.invitation.email,
          workspaceName: candidate.workspaceName,
          token: result.token,
          invitationId: result.invitation.id,
        });
      }
    }
    return claimed;
  });

  let delivered = 0;
  for (const candidate of claimedInvitations) {
    try {
      await sendWorkspaceInvitationEmail({
        to: candidate.email,
        workspaceName: candidate.workspaceName,
        invitationUrl: `${origin}/invite#token=${encodeURIComponent(candidate.token)}`,
        invitationId: candidate.invitationId,
      });
    } catch (error) {
      const rejected = error instanceof EmailDeliveryError && error.outcome === "rejected";
      if (rejected) {
        try {
          await db.update(vendorWatchInvitationsTable)
            .set({ deliveryRejectedAt: new Date(), deliveryUnknown: false })
            .where(and(
              eq(vendorWatchInvitationsTable.id, candidate.invitationId),
              eq(vendorWatchInvitationsTable.deliveryUnknown, true),
              isNull(vendorWatchInvitationsTable.acceptedAt),
            ));
        } catch (persistError) {
          logger.error(
            { err: persistError, invitationId: candidate.invitationId },
            "Could not persist rejected workspace invitation recovery",
          );
        }
      }
      logger.error(
        {
          err: error,
          invitationId: candidate.invitationId,
          deliveryOutcome: rejected ? "rejected" : "unknown",
        },
        "Recovered workspace invitation email delivery failed",
      );
      continue;
    }

    try {
      const [finalized] = await db.update(vendorWatchInvitationsTable)
        .set({ deliveryUnknown: false })
        .where(and(
          eq(vendorWatchInvitationsTable.id, candidate.invitationId),
          eq(vendorWatchInvitationsTable.deliveryUnknown, true),
        ))
        .returning({ id: vendorWatchInvitationsTable.id });
      if (finalized) {
        delivered += 1;
      } else {
        logger.warn(
          { invitationId: candidate.invitationId },
          "Recovered workspace invitation was sent but its delivery state could not be finalized",
        );
      }
    } catch (error) {
      logger.error(
        { err: error, invitationId: candidate.invitationId },
        "Could not finalize recovered workspace invitation delivery",
      );
    }
  }
  return delivered;
}

/**
 * Removes a bounded set of invitations only after the provider explicitly
 * rejected delivery. Row locks let multiple API instances share the repair
 * work without selecting the same records.
 */
export async function cleanRejectedWorkspaceInvitationsBatch(): Promise<number> {
  return db.transaction(async (transaction) => {
    const candidates = await transaction
      .select({ id: vendorWatchInvitationsTable.id })
      .from(vendorWatchInvitationsTable)
      .where(and(
        isNotNull(vendorWatchInvitationsTable.deliveryRejectedAt),
        eq(vendorWatchInvitationsTable.deliveryUnknown, false),
        isNull(vendorWatchInvitationsTable.acceptedAt),
      ))
      .orderBy(
        asc(vendorWatchInvitationsTable.deliveryRejectedAt),
        asc(vendorWatchInvitationsTable.id),
      )
      .limit(REJECTED_INVITATION_CLEANUP_BATCH_SIZE)
      .for("update", { skipLocked: true });

    if (candidates.length === 0) return 0;

    const deleted = await transaction
      .delete(vendorWatchInvitationsTable)
      .where(inArray(
        vendorWatchInvitationsTable.id,
        candidates.map(({ id }) => id),
      ))
      .returning({ id: vendorWatchInvitationsTable.id });
    return deleted.length;
  });
}

export function startRejectedWorkspaceInvitationCleanupWorker(): NodeJS.Timeout {
  let running = false;
  const run = async () => {
    if (running) {
      logger.warn("Skipping rejected invitation cleanup because the previous batch is still running");
      return;
    }
    running = true;
    try {
      const deleted = await cleanRejectedWorkspaceInvitationsBatch();
      if (deleted > 0) {
        logger.info({ deleted }, "Removed provider-rejected workspace invitations");
      }
    } catch (error) {
      logger.error({ err: error }, "Rejected workspace invitation cleanup failed");
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(run, INVITATION_CLEANUP_INTERVAL_MS);
  timer.unref();
  return timer;
}

export function startUnsentWorkspaceInvitationRecoveryWorker(): NodeJS.Timeout {
  let running = false;
  const run = async () => {
    if (running) {
      logger.warn("Skipping unsent workspace invitation recovery because the previous batch is still running");
      return;
    }
    running = true;
    try {
      const delivered = await recoverUnsentWorkspaceInvitationsBatch();
      if (delivered > 0) {
        logger.info({ delivered }, "Delivered previously unsent workspace invitations");
      }
    } catch (error) {
      logger.error({ err: error }, "Unsent workspace invitation recovery failed");
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(run, INVITATION_RECOVERY_INTERVAL_MS);
  timer.unref();
  return timer;
}
