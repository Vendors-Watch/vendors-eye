import { eq } from "drizzle-orm";
import { db, workspaceExposureProfilesTable } from "@workspace/db";

export function newWorkspaceExposureProfileValues(workspaceId: string) {
  return {
    workspaceId,
    companyName: "",
    environment: "production",
    dataTypes: [] as string[],
    trafficTier: "medium",
    onboardingComplete: false,
  };
}

export async function getOrCreateWorkspaceExposureProfile(workspaceId: string) {
  await db
    .insert(workspaceExposureProfilesTable)
    .values(newWorkspaceExposureProfileValues(workspaceId))
    .onConflictDoNothing({
      target: workspaceExposureProfilesTable.workspaceId,
    });

  const [profile] = await db
    .select()
    .from(workspaceExposureProfilesTable)
    .where(eq(workspaceExposureProfilesTable.workspaceId, workspaceId))
    .limit(1);

  if (!profile) {
    throw new Error("Workspace exposure profile could not be created");
  }

  return profile;
}