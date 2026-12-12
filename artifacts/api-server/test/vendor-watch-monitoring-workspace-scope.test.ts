import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  db,
  changesTable,
  vendorWatchAdminAuditLogsTable,
  vendorWatchMembersTable,
  vendorWatchScanProviderSelectionsTable,
  vendorWatchSubscriptionsTable,
  vendorWatchWorkspacesTable,
  vendorsTable,
} from "@workspace/db";
import { createVendorWatchSessionToken } from "../src/lib/vendor-watch-auth";

const testId = `${process.pid}-${Date.now()}-${Math.random()}`;
const workspaceA = `monitoring-scope-a-${testId}`;
const workspaceB = `monitoring-scope-b-${testId}`;
const actorId = `monitoring-scope-actor-${testId}`;
const originalSessionSecret = process.env.SESSION_SECRET;
let vendorAId = 0;
let vendorBId = 0;
let vendorASecondId = 0;
let vendorAThirdId = 0;
let baseUrl = "";
let server: Server;
let token = "";
let adminToken = "";

async function startServer(): Promise<void> {
  const app = (await import("../src/app")).default;
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function updateMonitoring(vendorId: number, monitored: boolean): Promise<Response> {
  return fetch(`${baseUrl}/api/vendors/${vendorId}/monitoring`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ monitored }),
  });
}

beforeAll(async () => {
  process.env.SESSION_SECRET = "test-session-secret-at-least-32-characters";
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "vendor_watch_scan_provider_selections" (
      "workspace_id" text PRIMARY KEY NOT NULL,
      "provider_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "updated_at" timestamptz NOT NULL DEFAULT now()
    )
  `));
  await db.insert(vendorWatchWorkspacesTable).values([
    { id: workspaceA, name: "Monitoring scope A", createdBy: actorId },
    { id: workspaceB, name: "Monitoring scope B", createdBy: actorId },
  ]);
  await db.insert(vendorWatchMembersTable).values({
    workspaceId: workspaceA,
    userId: actorId,
    role: "member",
    status: "active",
  });
  const vendors = await db.insert(vendorsTable).values([
    {
      workspaceId: workspaceA,
      name: "Shared catalog vendor",
      slug: "shared-catalog-vendor",
      category: "test",
      description: "Workspace A fixture",
      accent: "#123456",
      monitored: true,
    },
    {
      workspaceId: workspaceB,
      name: "Shared catalog vendor",
      slug: "shared-catalog-vendor",
      category: "test",
      description: "Workspace B fixture",
      accent: "#654321",
      monitored: false,
    },
    {
      workspaceId: workspaceA,
      name: "Second Starter provider",
      slug: "second-starter-provider",
      category: "test",
      description: "Workspace A second provider fixture",
      accent: "#123456",
      monitored: true,
    },
    {
      workspaceId: workspaceA,
      name: "Third Starter provider",
      slug: "third-starter-provider",
      category: "test",
      description: "Workspace A third provider fixture",
      accent: "#123456",
      monitored: false,
    },
  ]).returning();
  vendorAId = vendors.find((vendor) => vendor.workspaceId === workspaceA)!.id;
  vendorBId = vendors.find((vendor) => vendor.workspaceId === workspaceB)!.id;
  vendorASecondId = vendors.find((vendor) => vendor.slug === "second-starter-provider")!.id;
  vendorAThirdId = vendors.find((vendor) => vendor.slug === "third-starter-provider")!.id;
  token = createVendorWatchSessionToken({
    id: actorId,
    role: "member",
    workspaceId: workspaceA,
  });
  adminToken = createVendorWatchSessionToken({
    id: actorId,
    role: "admin",
    workspaceId: workspaceA,
  });
  await startServer();
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  if (vendorAThirdId) {
    await db.delete(changesTable).where(eq(changesTable.vendorId, vendorAThirdId));
  }
  if (vendorAId || vendorBId) {
    await db.delete(vendorsTable).where(
      and(
        eq(vendorsTable.workspaceId, workspaceA),
        eq(vendorsTable.id, vendorAId),
      ),
    );
    await db.delete(vendorsTable).where(
      and(
        eq(vendorsTable.workspaceId, workspaceB),
        eq(vendorsTable.id, vendorBId),
      ),
    );
    await db.delete(vendorsTable).where(
      and(
        eq(vendorsTable.workspaceId, workspaceA),
        eq(vendorsTable.id, vendorASecondId),
      ),
    );
    await db.delete(vendorsTable).where(
      and(
        eq(vendorsTable.workspaceId, workspaceA),
        eq(vendorsTable.id, vendorAThirdId),
      ),
    );
  }
  await db.delete(vendorWatchMembersTable)
    .where(eq(vendorWatchMembersTable.workspaceId, workspaceA));
  await db.delete(vendorWatchSubscriptionsTable)
    .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceA));
  await db.delete(vendorWatchScanProviderSelectionsTable)
    .where(eq(vendorWatchScanProviderSelectionsTable.workspaceId, workspaceA));
  await db.delete(vendorWatchAdminAuditLogsTable)
    .where(eq(vendorWatchAdminAuditLogsTable.workspaceId, workspaceA));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, workspaceA));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, workspaceB));
  if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSessionSecret;
});

describe("vendor monitoring workspace isolation", () => {
  it("identifies a legacy Starter workspace above its watch cap without deleting providers", async () => {
    const [history] = await db.insert(changesTable).values({
      vendorId: vendorAThirdId,
      title: "Legacy provider history",
      sourceType: "policy",
      beforeText: "Previous provider terms",
      afterText: "Updated provider terms",
      evidenceUrl: "https://example.test/provider-history",
    }).returning({ id: changesTable.id });
    await db.update(vendorsTable)
      .set({ monitored: true })
      .where(eq(vendorsTable.workspaceId, workspaceA));

    const response = await fetch(`${baseUrl}/api/workspace/provider-watch-limit`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      workspaceId: workspaceA,
      plan: "starter",
      maxMonitoredProviders: 2,
      monitoredProviders: 3,
      overLimit: true,
      scannedProviders: [
        { id: vendorASecondId, name: "Second Starter provider" },
        { id: vendorAId, name: "Shared catalog vendor" },
      ],
      excludedProviders: [{ id: vendorAThirdId, name: "Third Starter provider" }],
    });

    await db.update(vendorsTable)
      .set({ monitored: false })
      .where(and(
        eq(vendorsTable.workspaceId, workspaceA),
        eq(vendorsTable.id, vendorAThirdId),
      ));
    const [pausedVendor] = await db.select()
      .from(vendorsTable)
      .where(eq(vendorsTable.id, vendorAThirdId));
    expect(pausedVendor).toMatchObject({
      id: vendorAThirdId,
      workspaceId: workspaceA,
      monitored: false,
    });
    const [preservedHistory] = await db.select()
      .from(changesTable)
      .where(eq(changesTable.id, history!.id));
    expect(preservedHistory).toMatchObject({
      id: history!.id,
      vendorId: vendorAThirdId,
      title: "Legacy provider history",
    });
  });

  it("lets only administrators save provider scan coverage for their workspace", async () => {
    await db.update(vendorsTable)
      .set({ monitored: true })
      .where(eq(vendorsTable.workspaceId, workspaceA));

    const memberResponse = await fetch(`${baseUrl}/api/workspace/provider-watch-limit`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ providerIds: [vendorAThirdId, vendorASecondId] }),
    });
    expect(memberResponse.status).toBe(403);

    await db.update(vendorWatchMembersTable)
      .set({ role: "admin" })
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, workspaceA),
        eq(vendorWatchMembersTable.userId, actorId),
      ));
    const savedResponse = await fetch(`${baseUrl}/api/workspace/provider-watch-limit`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ providerIds: [vendorAThirdId, vendorASecondId] }),
    });
    expect(savedResponse.status).toBe(200);
    await expect(savedResponse.json()).resolves.toMatchObject({
      scannedProviders: [
        { id: vendorAThirdId, name: "Third Starter provider" },
        { id: vendorASecondId, name: "Second Starter provider" },
      ],
      excludedProviders: [{ id: vendorAId, name: "Shared catalog vendor" }],
    });

    const persisted = await db.select()
      .from(vendorWatchScanProviderSelectionsTable)
      .where(eq(vendorWatchScanProviderSelectionsTable.workspaceId, workspaceA));
    expect(persisted[0]?.providerIds).toEqual([vendorAThirdId, vendorASecondId]);
    await db.update(vendorWatchMembersTable)
      .set({ role: "member" })
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, workspaceA),
        eq(vendorWatchMembersTable.userId, actorId),
      ));
  });

  it("allows more than two provider watches with an active paid subscription", async () => {
    await db.insert(vendorWatchSubscriptionsTable).values({
      workspaceId: workspaceA,
      plan: "pro",
      status: "active",
      currentPeriodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
    });

    const activated = await updateMonitoring(vendorAThirdId, true);
    expect(activated.status).toBe(200);

    const response = await fetch(`${baseUrl}/api/workspace/provider-watch-limit`, {
      headers: { authorization: `Bearer ${token}` },
    });
    await expect(response.json()).resolves.toEqual({
      workspaceId: workspaceA,
      plan: "pro",
      maxMonitoredProviders: 5,
      monitoredProviders: 3,
      overLimit: false,
      scannedProviders: [
        { id: vendorAThirdId, name: "Third Starter provider" },
        { id: vendorASecondId, name: "Second Starter provider" },
        { id: vendorAId, name: "Shared catalog vendor" },
      ],
      excludedProviders: [],
    });
  });

  it("treats an expired paid subscription as Starter for existing excess watches", async () => {
    await db.update(vendorWatchSubscriptionsTable)
      .set({
        status: "active",
        currentPeriodEndsAt: new Date(Date.now() - 60 * 60 * 1_000),
      })
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceA));
    await db.update(vendorsTable)
      .set({ monitored: true })
      .where(and(
        eq(vendorsTable.workspaceId, workspaceA),
        eq(vendorsTable.id, vendorAId),
      ));
    await db.update(vendorsTable)
      .set({ monitored: true })
      .where(and(
        eq(vendorsTable.workspaceId, workspaceA),
        eq(vendorsTable.id, vendorASecondId),
      ));
    await db.update(vendorsTable)
      .set({ monitored: false })
      .where(and(
        eq(vendorsTable.workspaceId, workspaceA),
        eq(vendorsTable.id, vendorAThirdId),
      ));

    const rejected = await updateMonitoring(vendorAThirdId, true);
    expect(rejected.status).toBe(403);

    const response = await fetch(`${baseUrl}/api/workspace/provider-watch-limit`, {
      headers: { authorization: `Bearer ${token}` },
    });
    await expect(response.json()).resolves.toEqual({
      workspaceId: workspaceA,
      plan: "starter",
      maxMonitoredProviders: 2,
      monitoredProviders: 2,
      overLimit: false,
      scannedProviders: [
        { id: vendorASecondId, name: "Second Starter provider" },
        { id: vendorAId, name: "Shared catalog vendor" },
      ],
      excludedProviders: [],
    });
  });

  it("updates only the active workspace's vendor and rejects a foreign vendor ID", async () => {
    const [initialA, initialB] = await Promise.all([
      db.select().from(vendorsTable).where(eq(vendorsTable.id, vendorAId)),
      db.select().from(vendorsTable).where(eq(vendorsTable.id, vendorBId)),
    ]);
    expect(initialA[0]).toMatchObject({ workspaceId: workspaceA, monitored: true });
    expect(initialB[0]).toMatchObject({ workspaceId: workspaceB, monitored: false });

    const activeUpdate = await updateMonitoring(vendorAId, false);
    expect(activeUpdate.status).toBe(200);
    await expect(activeUpdate.json()).resolves.toMatchObject({
      id: vendorAId,
      monitored: false,
    });

    const [workspaceAVendor, workspaceBVendor] = await Promise.all([
      db.select().from(vendorsTable).where(eq(vendorsTable.id, vendorAId)),
      db.select().from(vendorsTable).where(eq(vendorsTable.id, vendorBId)),
    ]);
    expect(workspaceAVendor[0]).toMatchObject({
      id: vendorAId,
      workspaceId: workspaceA,
      monitored: false,
    });
    expect(workspaceBVendor[0]).toMatchObject({
      id: vendorBId,
      workspaceId: workspaceB,
      name: "Shared catalog vendor",
      slug: "shared-catalog-vendor",
      monitored: false,
    });

    const foreignUpdate = await updateMonitoring(vendorBId, true);
    expect(foreignUpdate.status).toBe(404);

    const [storedA, storedB] = await Promise.all([
      db.select().from(vendorsTable).where(eq(vendorsTable.id, vendorAId)),
      db.select().from(vendorsTable).where(eq(vendorsTable.id, vendorBId)),
    ]);
    expect(storedA[0]).toMatchObject({ workspaceId: workspaceA, monitored: false });
    expect(storedB[0]).toMatchObject({ workspaceId: workspaceB, monitored: false });
  });

  it("returns a clear Starter limit when a third provider is enabled", async () => {
    await Promise.all([vendorAId, vendorASecondId].map((vendorId) => db.update(vendorsTable)
      .set({ monitored: true })
      .where(and(eq(vendorsTable.workspaceId, workspaceA), eq(vendorsTable.id, vendorId)))));
    await db.update(vendorsTable)
      .set({ monitored: false })
      .where(and(
        eq(vendorsTable.workspaceId, workspaceA),
        eq(vendorsTable.id, vendorAThirdId),
      ));

    const rejected = await updateMonitoring(vendorAThirdId, true);
    expect(rejected.status).toBe(403);
    await expect(rejected.json()).resolves.toEqual({
      error: "This plan allows up to 2 monitored providers.",
    });

    const [thirdProvider] = await db.select()
      .from(vendorsTable)
      .where(eq(vendorsTable.id, vendorAThirdId));
    expect(thirdProvider?.monitored).toBe(false);
  });
});
