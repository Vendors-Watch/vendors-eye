import { eq } from "drizzle-orm";
import {
  db,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorWatchMembersTable,
  vendorWatchWorkspacesTable,
} from "@workspace/db";

/**
 * The default workspace predates persisted memberships, so it remains active
 * for backwards compatibility. All other scheduled workspaces are discovered
 * from active memberships in registered workspaces. Legacy fixture/orphan
 * memberships must not schedule background jobs.
 */
export async function getActiveWorkspaceIds(): Promise<string[]> {
  const activeMembers = await db
    .select({ workspaceId: vendorWatchMembersTable.workspaceId })
    .from(vendorWatchMembersTable)
    .innerJoin(
      vendorWatchWorkspacesTable,
      eq(vendorWatchMembersTable.workspaceId, vendorWatchWorkspacesTable.id),
    )
    .where(eq(vendorWatchMembersTable.status, "active"));

  return [
    VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
    ...new Set(activeMembers
      .map(({ workspaceId }) => workspaceId)
      .filter((workspaceId) => workspaceId !== VENDOR_WATCH_DEFAULT_WORKSPACE_ID)),
  ];
}