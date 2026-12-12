import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { and, eq, inArray, sql } from "drizzle-orm";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  db,
  exposureProfilesTable,
  vendorWatchMembersTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorWatchWorkspacesTable,
  workspaceExposureProfilesTable,
} from "@workspace/db";
import {
  createVendorWatchSessionToken,
  requireVendorWatchAuth,
} from "../src/lib/vendor-watch-auth";
import vendorWatchRouter from "../src/routes/vendor-watch";

const runId = `${process.pid}-${Date.now()}-${Math.random()}`;
const legacyOwnerId = `legacy-profile-owner-${runId}`;
const otherDefaultMemberId = `legacy-profile-other-member-${runId}`;
const concurrentDefaultMemberAId = `legacy-profile-concurrent-a-${runId}`;
const concurrentDefaultMemberBId = `legacy-profile-concurrent-b-${runId}`;
const concurrentManualMemberId = `legacy-profile-concurrent-manual-${runId}`;
const concurrentImportMemberId = `legacy-profile-concurrent-import-${runId}`;
const organizationMemberId = `legacy-profile-organization-member-${runId}`;
const organizationWorkspaceId = `legacy-profile-organization-${runId}`;
const originalSessionSecret = process.env.SESSION_SECRET;

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  process.env.SESSION_SECRET = "legacy-profile-session-secret-at-least-32";

  // The shared development database may lag checked-in migrations. This
  // idempotent bootstrap mirrors migration 0012 for this database-backed test.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS workspace_exposure_profiles (
      id serial PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      company_name text DEFAULT '' NOT NULL,
      environment text DEFAULT 'production' NOT NULL,
      data_types text[] DEFAULT '{}' NOT NULL,
      traffic_tier text DEFAULT 'medium' NOT NULL,
      fallback_provider text,
      onboarding_complete boolean DEFAULT false NOT NULL,
      CONSTRAINT workspace_exposure_profiles_workspace_id_vendor_watch_workspaces_id_fk
        FOREIGN KEY (workspace_id)
        REFERENCES public.vendor_watch_workspaces(id)
        ON DELETE CASCADE
        ON UPDATE NO ACTION
    )
  `);
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS workspace_exposure_profiles_workspace_unique
      ON workspace_exposure_profiles USING btree (workspace_id)
  `);

  const app = express();
  app.use(express.json());
  app.use(requireVendorWatchAuth, vendorWatchRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSessionSecret;
});

describe("legacy exposure profile isolation", () => {
  it("copies only the signed-in member's legacy profile into the default workspace", async () => {
    const [previousDefaultProfile] = await db
      .select()
      .from(workspaceExposureProfilesTable)
      .where(
        eq(
          workspaceExposureProfilesTable.workspaceId,
          VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        ),
      );

    const ownerLegacyValues = {
      userId: legacyOwnerId,
      companyName: "Owner's private legacy company",
      environment: "staging",
      dataTypes: ["customer records", "billing data"],
      trafficTier: "high",
      fallbackProvider: "private-legacy-provider",
      onboardingComplete: true,
    };
    const organizationLegacyValues = {
      userId: organizationMemberId,
      companyName: "Organization member private company",
      environment: "experimental",
      dataTypes: ["organization-only records"],
      trafficTier: "low",
      fallbackProvider: "organization-private-provider",
      onboardingComplete: true,
    };

    try {
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          userId: legacyOwnerId,
          role: "member",
          status: "active",
        },
        {
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          userId: otherDefaultMemberId,
          role: "member",
          status: "active",
        },
      ]);
      await db.insert(vendorWatchWorkspacesTable).values({
        id: organizationWorkspaceId,
        name: "Legacy profile isolation fixture",
        createdBy: organizationMemberId,
      });
      await db.insert(vendorWatchMembersTable).values({
        workspaceId: organizationWorkspaceId,
        userId: organizationMemberId,
        role: "member",
        status: "active",
      });
      const [ownerLegacyProfile] = await db
        .insert(exposureProfilesTable)
        .values(ownerLegacyValues)
        .returning();
      await db.insert(exposureProfilesTable).values(organizationLegacyValues);

      await db
        .insert(workspaceExposureProfilesTable)
        .values({
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          companyName: "",
          environment: "production",
          dataTypes: [],
          trafficTier: "medium",
          fallbackProvider: null,
          onboardingComplete: false,
        })
        .onConflictDoUpdate({
          target: workspaceExposureProfilesTable.workspaceId,
          set: {
            companyName: "",
            environment: "production",
            dataTypes: [],
            trafficTier: "medium",
            fallbackProvider: null,
            onboardingComplete: false,
          },
        });

      const tokenFor = (userId: string, workspaceId?: string) =>
        createVendorWatchSessionToken({
          id: userId,
          role: "member",
          ...(workspaceId ? { workspaceId } : {}),
        });
      const request = (path: string, token: string, method = "GET") =>
        fetch(`${baseUrl}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
        });

      // A different default-workspace member must not discover or copy the owner's
      // personal source row.
      const otherMemberProfileResponse = await request(
        "/profile",
        tokenFor(otherDefaultMemberId),
      );
      expect(otherMemberProfileResponse.status).toBe(200);
      await expect(otherMemberProfileResponse.json()).resolves.toMatchObject({
        canImportLegacyProfile: false,
        onboardingComplete: false,
      });

      const otherMemberImportResponse = await request(
        "/profile/import-legacy",
        tokenFor(otherDefaultMemberId),
        "POST",
      );
      expect(otherMemberImportResponse.status).toBe(404);

      const ownerProfileResponse = await request(
        "/profile",
        tokenFor(legacyOwnerId),
      );
      expect(ownerProfileResponse.status).toBe(200);
      await expect(ownerProfileResponse.json()).resolves.toMatchObject({
        canImportLegacyProfile: true,
        onboardingComplete: false,
      });

      const ownerImportResponse = await request(
        "/profile/import-legacy",
        tokenFor(legacyOwnerId),
        "POST",
      );
      expect(ownerImportResponse.status).toBe(200);
      await expect(ownerImportResponse.json()).resolves.toMatchObject({
        companyName: ownerLegacyValues.companyName,
        environment: ownerLegacyValues.environment,
        dataTypes: ownerLegacyValues.dataTypes,
        trafficTier: ownerLegacyValues.trafficTier,
        onboardingComplete: true,
        canImportLegacyProfile: false,
      });

      const [persistedLegacyProfile] = await db
        .select()
        .from(exposureProfilesTable)
        .where(eq(exposureProfilesTable.userId, legacyOwnerId));
      expect(persistedLegacyProfile).toEqual(ownerLegacyProfile);

      // A member in another organization sees only that workspace's profile and
      // cannot import the personal legacy row, even when one exists for them.
      const organizationToken = tokenFor(
        organizationMemberId,
        organizationWorkspaceId,
      );
      const organizationProfileResponse = await request(
        "/profile",
        organizationToken,
      );
      expect(organizationProfileResponse.status).toBe(200);
      const organizationProfile = await organizationProfileResponse.json();
      expect(organizationProfile).toMatchObject({
        companyName: "",
        environment: "production",
        dataTypes: [],
        trafficTier: "medium",
        onboardingComplete: false,
        canImportLegacyProfile: false,
      });
      expect(JSON.stringify(organizationProfile)).not.toContain(
        organizationLegacyValues.companyName,
      );

      const organizationImportResponse = await request(
        "/profile/import-legacy",
        organizationToken,
        "POST",
      );
      expect(organizationImportResponse.status).toBe(409);
      const [unchangedOrganizationProfile] = await db
        .select()
        .from(workspaceExposureProfilesTable)
        .where(
          eq(
            workspaceExposureProfilesTable.workspaceId,
            organizationWorkspaceId,
          ),
        );
      expect(unchangedOrganizationProfile).toMatchObject({
        companyName: "",
        onboardingComplete: false,
      });
    } finally {
      await db
        .delete(exposureProfilesTable)
        .where(
          inArray(exposureProfilesTable.userId, [
            legacyOwnerId,
            organizationMemberId,
          ]),
        );
      await db
        .delete(workspaceExposureProfilesTable)
        .where(
          eq(
            workspaceExposureProfilesTable.workspaceId,
            organizationWorkspaceId,
          ),
        );
      await db
        .delete(vendorWatchMembersTable)
        .where(
          and(
            eq(
              vendorWatchMembersTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
            inArray(vendorWatchMembersTable.userId, [
              legacyOwnerId,
              otherDefaultMemberId,
            ]),
          ),
        );
      await db
        .delete(vendorWatchMembersTable)
        .where(
          and(
            eq(vendorWatchMembersTable.workspaceId, organizationWorkspaceId),
            eq(vendorWatchMembersTable.userId, organizationMemberId),
          ),
        );
      await db
        .delete(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, organizationWorkspaceId));

      if (previousDefaultProfile) {
        await db
          .update(workspaceExposureProfilesTable)
          .set({
            companyName: previousDefaultProfile.companyName,
            environment: previousDefaultProfile.environment,
            dataTypes: previousDefaultProfile.dataTypes,
            trafficTier: previousDefaultProfile.trafficTier,
            fallbackProvider: previousDefaultProfile.fallbackProvider,
            onboardingComplete: previousDefaultProfile.onboardingComplete,
          })
          .where(
            eq(
              workspaceExposureProfilesTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
          );
      } else {
        await db
          .delete(workspaceExposureProfilesTable)
          .where(
            eq(
              workspaceExposureProfilesTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
          );
      }
    }
  });

  it("allows only one simultaneous default-workspace legacy profile import", async () => {
    const [previousDefaultProfile] = await db
      .select()
      .from(workspaceExposureProfilesTable)
      .where(
        eq(
          workspaceExposureProfilesTable.workspaceId,
          VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        ),
      );
    const sourceProfiles = [
      {
        userId: concurrentDefaultMemberAId,
        companyName: "Concurrent member A company",
        environment: "staging",
        dataTypes: ["member A records"],
        trafficTier: "high",
        fallbackProvider: "member-a-provider",
        onboardingComplete: true,
      },
      {
        userId: concurrentDefaultMemberBId,
        companyName: "Concurrent member B company",
        environment: "experimental",
        dataTypes: ["member B records", "member B billing"],
        trafficTier: "low",
        fallbackProvider: "member-b-provider",
        onboardingComplete: true,
      },
    ];

    try {
      await db.insert(vendorWatchMembersTable).values(
        sourceProfiles.map(({ userId }) => ({
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          userId,
          role: "member" as const,
          status: "active" as const,
        })),
      );
      await db.insert(exposureProfilesTable).values(sourceProfiles);
      await db
        .insert(workspaceExposureProfilesTable)
        .values({
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          companyName: "",
          environment: "production",
          dataTypes: [],
          trafficTier: "medium",
          fallbackProvider: null,
          onboardingComplete: false,
        })
        .onConflictDoUpdate({
          target: workspaceExposureProfilesTable.workspaceId,
          set: {
            companyName: "",
            environment: "production",
            dataTypes: [],
            trafficTier: "medium",
            fallbackProvider: null,
            onboardingComplete: false,
          },
        });

      const requestImport = (userId: string) =>
        fetch(`${baseUrl}/profile/import-legacy`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${createVendorWatchSessionToken({
              id: userId,
              role: "member",
            })}`,
          },
        });
      const [responseA, responseB] = await Promise.all([
        requestImport(concurrentDefaultMemberAId),
        requestImport(concurrentDefaultMemberBId),
      ]);

      expect([responseA.status, responseB.status].sort()).toEqual([200, 409]);
      const [bodyA, bodyB] = await Promise.all([
        responseA.json(),
        responseB.json(),
      ]);
      const importedProfile = responseA.status === 200 ? bodyA : bodyB;
      const winningSource = sourceProfiles.find(
        (source) => source.companyName === importedProfile.companyName,
      );
      expect(winningSource).toBeDefined();
      if (!winningSource) {
        throw new Error("The imported profile did not match either personal source");
      }

      const [sharedProfile] = await db
        .select()
        .from(workspaceExposureProfilesTable)
        .where(
          eq(
            workspaceExposureProfilesTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ),
        );
      expect(sharedProfile).toMatchObject({
        companyName: winningSource.companyName,
        environment: winningSource.environment,
        dataTypes: winningSource.dataTypes,
        trafficTier: winningSource.trafficTier,
        fallbackProvider: winningSource.fallbackProvider,
        onboardingComplete: true,
      });

      const persistedSourceProfiles = await db
        .select()
        .from(exposureProfilesTable)
        .where(
          inArray(
            exposureProfilesTable.userId,
            sourceProfiles.map(({ userId }) => userId),
          ),
        );
      expect(persistedSourceProfiles).toHaveLength(2);
      for (const source of sourceProfiles) {
        expect(
          persistedSourceProfiles.find((profile) => profile.userId === source.userId),
        ).toMatchObject(source);
      }
    } finally {
      await db
        .delete(exposureProfilesTable)
        .where(
          inArray(
            exposureProfilesTable.userId,
            sourceProfiles.map(({ userId }) => userId),
          ),
        );
      await db
        .delete(vendorWatchMembersTable)
        .where(
          and(
            eq(
              vendorWatchMembersTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
            inArray(
              vendorWatchMembersTable.userId,
              sourceProfiles.map(({ userId }) => userId),
            ),
          ),
        );
      if (previousDefaultProfile) {
        await db
          .update(workspaceExposureProfilesTable)
          .set({
            companyName: previousDefaultProfile.companyName,
            environment: previousDefaultProfile.environment,
            dataTypes: previousDefaultProfile.dataTypes,
            trafficTier: previousDefaultProfile.trafficTier,
            fallbackProvider: previousDefaultProfile.fallbackProvider,
            onboardingComplete: previousDefaultProfile.onboardingComplete,
          })
          .where(
            eq(
              workspaceExposureProfilesTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
          );
      } else {
        await db
          .delete(workspaceExposureProfilesTable)
          .where(
            eq(
              workspaceExposureProfilesTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
          );
      }
    }
  });

  it("allows only one setup action when a manual save races a legacy import", async () => {
    const [previousDefaultProfile] = await db
      .select()
      .from(workspaceExposureProfilesTable)
      .where(
        eq(
          workspaceExposureProfilesTable.workspaceId,
          VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        ),
      );
    const legacyValues = {
      userId: concurrentImportMemberId,
      companyName: "Imported setup company",
      environment: "staging",
      dataTypes: ["imported customer records"],
      trafficTier: "high",
      fallbackProvider: "imported-provider",
      onboardingComplete: true,
    };
    const manualValues = {
      companyName: "Manual setup company",
      environment: "experimental" as const,
      dataTypes: ["manually entered records"],
      trafficTier: "low" as const,
    };

    try {
      await db.insert(vendorWatchMembersTable).values([
        {
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          userId: concurrentManualMemberId,
          role: "member",
          status: "active",
        },
        {
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          userId: concurrentImportMemberId,
          role: "member",
          status: "active",
        },
      ]);
      await db.insert(exposureProfilesTable).values(legacyValues);
      await db
        .insert(workspaceExposureProfilesTable)
        .values({
          workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          companyName: "",
          environment: "production",
          dataTypes: [],
          trafficTier: "medium",
          fallbackProvider: null,
          onboardingComplete: false,
        })
        .onConflictDoUpdate({
          target: workspaceExposureProfilesTable.workspaceId,
          set: {
            companyName: "",
            environment: "production",
            dataTypes: [],
            trafficTier: "medium",
            fallbackProvider: null,
            onboardingComplete: false,
          },
        });

      const tokenFor = (userId: string) =>
        createVendorWatchSessionToken({ id: userId, role: "member" });
      const manualSave = fetch(`${baseUrl}/profile`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${tokenFor(concurrentManualMemberId)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(manualValues),
      });
      const legacyImport = fetch(`${baseUrl}/profile/import-legacy`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokenFor(concurrentImportMemberId)}`,
        },
      });
      const [manualResponse, importResponse] = await Promise.all([
        manualSave,
        legacyImport,
      ]);

      expect([manualResponse.status, importResponse.status].sort()).toEqual([
        200,
        409,
      ]);
      const [manualBody, importBody] = await Promise.all([
        manualResponse.json(),
        importResponse.json(),
      ]);
      const successfulBody = manualResponse.status === 200
        ? manualBody
        : importBody;
      const conflictBody = manualResponse.status === 409
        ? manualBody
        : importBody;
      expect(conflictBody).toMatchObject({
        error: "The workspace profile was configured by another setup action",
      });

      const winningValues = manualResponse.status === 200
        ? manualValues
        : legacyValues;
      expect(successfulBody).toMatchObject({
        companyName: winningValues.companyName,
        environment: winningValues.environment,
        dataTypes: winningValues.dataTypes,
        trafficTier: winningValues.trafficTier,
        onboardingComplete: true,
        canImportLegacyProfile: false,
      });

      const [persistedProfile] = await db
        .select()
        .from(workspaceExposureProfilesTable)
        .where(
          eq(
            workspaceExposureProfilesTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ),
        );
      expect(persistedProfile).toMatchObject({
        companyName: successfulBody.companyName,
        environment: successfulBody.environment,
        dataTypes: successfulBody.dataTypes,
        trafficTier: successfulBody.trafficTier,
        onboardingComplete: successfulBody.onboardingComplete,
      });
      expect(successfulBody).not.toHaveProperty("error");

      const editValues = {
        companyName: "Updated configured company",
        environment: "production" as const,
        dataTypes: ["updated records"],
        trafficTier: "medium" as const,
      };
      const editResponse = await fetch(`${baseUrl}/profile`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${tokenFor(concurrentManualMemberId)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(editValues),
      });
      expect(editResponse.status).toBe(200);
      await expect(editResponse.json()).resolves.toMatchObject({
        ...editValues,
        onboardingComplete: true,
      });
      const [editedProfile] = await db
        .select()
        .from(workspaceExposureProfilesTable)
        .where(
          eq(
            workspaceExposureProfilesTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ),
        );
      expect(editedProfile).toMatchObject({
        ...editValues,
        onboardingComplete: true,
      });
    } finally {
      await db
        .delete(exposureProfilesTable)
        .where(eq(exposureProfilesTable.userId, concurrentImportMemberId));
      await db
        .delete(vendorWatchMembersTable)
        .where(
          and(
            eq(
              vendorWatchMembersTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
            inArray(vendorWatchMembersTable.userId, [
              concurrentManualMemberId,
              concurrentImportMemberId,
            ]),
          ),
        );
      if (previousDefaultProfile) {
        await db
          .update(workspaceExposureProfilesTable)
          .set({
            companyName: previousDefaultProfile.companyName,
            environment: previousDefaultProfile.environment,
            dataTypes: previousDefaultProfile.dataTypes,
            trafficTier: previousDefaultProfile.trafficTier,
            fallbackProvider: previousDefaultProfile.fallbackProvider,
            onboardingComplete: previousDefaultProfile.onboardingComplete,
          })
          .where(
            eq(
              workspaceExposureProfilesTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
          );
      } else {
        await db
          .delete(workspaceExposureProfilesTable)
          .where(
            eq(
              workspaceExposureProfilesTable.workspaceId,
              VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            ),
          );
      }
    }
  });
});
