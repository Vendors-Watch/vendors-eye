import { eq } from "drizzle-orm";
import {
  db,
  vendorWatchSubscriptionsTable,
  vendorWatchWorkspacesTable,
} from "@workspace/db";

export type VendorWatchPlan = "starter" | "pro" | "team";
export type WorkspaceFeature = "slack" | "urgent_alerts";

export type WorkspaceEntitlements = {
  plan: VendorWatchPlan;
  billingWorkspaceId: string;
  maxMonitoredProviders: number;
  visibleHistoryDays: number;
  maxWorkspaces: number;
  urgentAlerts: boolean;
  slackAlerts: boolean;
};

const starterEntitlements = (billingWorkspaceId: string): WorkspaceEntitlements => ({
  plan: "starter",
  billingWorkspaceId,
  maxMonitoredProviders: 2,
  visibleHistoryDays: 30,
  maxWorkspaces: 1,
  urgentAlerts: false,
  slackAlerts: false,
});

export async function getWorkspaceEntitlements(
  workspaceId: string,
  now = new Date(),
): Promise<WorkspaceEntitlements> {
  const [workspace] = await db
    .select({ billingOwnerWorkspaceId: vendorWatchWorkspacesTable.billingOwnerWorkspaceId })
    .from(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, workspaceId))
    .limit(1);
  const billingWorkspaceId = workspace?.billingOwnerWorkspaceId ?? workspaceId;
  const [subscription] = await db
    .select()
    .from(vendorWatchSubscriptionsTable)
    .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingWorkspaceId))
    .limit(1);

  if (
    !subscription ||
    (subscription.status !== "active" && subscription.status !== "trialing") ||
    !subscription.currentPeriodEndsAt ||
    subscription.currentPeriodEndsAt <= now
  ) {
    return starterEntitlements(billingWorkspaceId);
  }

  return subscription.plan === "team"
    ? {
        plan: "team",
        billingWorkspaceId,
        maxMonitoredProviders: 5,
        visibleHistoryDays: 365,
        maxWorkspaces: 2,
        urgentAlerts: true,
        slackAlerts: true,
      }
    : {
        plan: "pro",
        billingWorkspaceId,
        maxMonitoredProviders: 5,
        visibleHistoryDays: 90,
        maxWorkspaces: 1,
        urgentAlerts: true,
        slackAlerts: true,
      };
}

export async function hasWorkspaceFeature(
  workspaceId: string,
  feature: WorkspaceFeature,
): Promise<boolean> {
  const entitlements = await getWorkspaceEntitlements(workspaceId);
  return feature === "slack" ? entitlements.slackAlerts : entitlements.urgentAlerts;
}
