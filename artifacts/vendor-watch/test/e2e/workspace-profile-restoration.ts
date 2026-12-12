export type WorkspaceExposureProfile = {
  companyName: string;
  environment: string;
  dataTypes: string[];
  trafficTier: string;
  fallbackProvider: string | null;
  onboardingComplete: boolean;
};

type ProfileDatabasePool = {
  connect: () => Promise<{
    query: (text: string, values?: unknown[]) => Promise<unknown>;
    release: () => void;
  }>;
  end: () => Promise<unknown>;
};

export async function restoreWorkspaceExposureProfile(
  pool: ProfileDatabasePool,
  workspaceId: string,
  originalProfile: WorkspaceExposureProfile | undefined,
): Promise<void> {
  let client: Awaited<ReturnType<ProfileDatabasePool["connect"]>> | undefined;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    if (originalProfile) {
      await client.query(
        `INSERT INTO "workspace_exposure_profiles"
          ("workspace_id", "company_name", "environment", "data_types",
           "traffic_tier", "fallback_provider", "onboarding_complete")
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT ("workspace_id") DO UPDATE SET
           "company_name" = EXCLUDED."company_name",
           "environment" = EXCLUDED."environment",
           "data_types" = EXCLUDED."data_types",
           "traffic_tier" = EXCLUDED."traffic_tier",
           "fallback_provider" = EXCLUDED."fallback_provider",
           "onboarding_complete" = EXCLUDED."onboarding_complete"`,
        [
          workspaceId,
          originalProfile.companyName,
          originalProfile.environment,
          originalProfile.dataTypes,
          originalProfile.trafficTier,
          originalProfile.fallbackProvider,
          originalProfile.onboardingComplete,
        ],
      );
    } else {
      await client.query(
        'DELETE FROM "workspace_exposure_profiles" WHERE "workspace_id" = $1',
        [workspaceId],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client?.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client?.release();
    await pool.end();
  }
}