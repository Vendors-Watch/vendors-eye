import crypto from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import { db, vendorWatchInvitationsTable } from "@workspace/db";

type InvitationDeliveryDatabase = Pick<typeof db, "update">;

export function hashWorkspaceInvitationToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * Atomically starts delivery and rotates the token before returning plaintext
 * token material to the caller. Competing request and recovery workers can
 * therefore send only one email for an invitation.
 */
export async function claimWorkspaceInvitationDelivery(
  invitationId: string,
  options: {
    token?: string;
    database?: InvitationDeliveryDatabase;
  } = {},
) {
  const database = options.database ?? db;
  const token = options.token ?? crypto.randomBytes(32).toString("base64url");
  const attemptStartedAt = new Date();
  const [invitation] = await database.update(vendorWatchInvitationsTable)
    .set({
      tokenHash: hashWorkspaceInvitationToken(token),
      deliveryAttemptedAt: attemptStartedAt,
      deliveryUnknown: true,
    })
    .where(and(
      eq(vendorWatchInvitationsTable.id, invitationId),
      isNull(vendorWatchInvitationsTable.deliveryAttemptedAt),
      eq(vendorWatchInvitationsTable.deliveryUnknown, false),
      isNull(vendorWatchInvitationsTable.deliveryRejectedAt),
      isNull(vendorWatchInvitationsTable.acceptedAt),
      isNull(vendorWatchInvitationsTable.revokedAt),
      gt(vendorWatchInvitationsTable.expiresAt, attemptStartedAt),
    ))
    .returning();

  return invitation ? { invitation, token } : null;
}
