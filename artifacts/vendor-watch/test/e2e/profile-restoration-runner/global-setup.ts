import { readFile, writeFile } from "node:fs/promises";
import {
  restoreWorkspaceExposureProfile,
  type WorkspaceExposureProfile,
} from "../workspace-profile-restoration.js";

type FixtureState = {
  workspaceId: string;
  profile: WorkspaceExposureProfile | null;
};

function fixturePath(): string {
  const value = process.env.VENDOR_WATCH_PROFILE_RESTORE_FIXTURE;
  if (!value) throw new Error("Profile restoration fixture path is required.");
  return value;
}

function setupMarkerPath(): string {
  const value = process.env.VENDOR_WATCH_PROFILE_RESTORE_SETUP_MARKER;
  if (!value)
    throw new Error("Profile restoration setup marker path is required.");
  return value;
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const filePath = fixturePath();
  const markerPath = setupMarkerPath();
  const originalState = JSON.parse(
    await readFile(filePath, "utf8"),
  ) as FixtureState;
  const originalProfile = originalState.profile ?? undefined;
  const temporaryProfile: WorkspaceExposureProfile = {
    companyName: "Temporary browser profile",
    environment: "production",
    dataTypes: ["test fixture"],
    trafficTier: "medium",
    fallbackProvider: "anthropic",
    onboardingComplete: false,
  };

  await writeFile(
    filePath,
    JSON.stringify({ ...originalState, profile: temporaryProfile }),
  );
  await writeFile(
    markerPath,
    JSON.stringify({
      workspaceId: originalState.workspaceId,
      profile: temporaryProfile,
    }),
  );

  const fixturePool = {
    connect: async () => ({
      query: async (text: string, values?: unknown[]) => {
        if (text.startsWith('INSERT INTO "workspace_exposure_profiles"')) {
          const [
            ,
            companyName,
            environment,
            dataTypes,
            trafficTier,
            fallbackProvider,
            onboardingComplete,
          ] = values ?? [];
          const state = JSON.parse(
            await readFile(filePath, "utf8"),
          ) as FixtureState;
          state.profile = {
            companyName: String(companyName),
            environment: String(environment),
            dataTypes: dataTypes as string[],
            trafficTier: String(trafficTier),
            fallbackProvider: fallbackProvider as string | null,
            onboardingComplete: Boolean(onboardingComplete),
          };
          await writeFile(filePath, JSON.stringify(state));
        } else if (
          text.startsWith('DELETE FROM "workspace_exposure_profiles"')
        ) {
          const state = JSON.parse(
            await readFile(filePath, "utf8"),
          ) as FixtureState;
          state.profile = null;
          await writeFile(filePath, JSON.stringify(state));
        }
      },
      release: () => {},
    }),
    end: async () => {},
  };

  return async () => {
    await restoreWorkspaceExposureProfile(
      fixturePool,
      originalState.workspaceId,
      originalProfile,
    );
  };
}
