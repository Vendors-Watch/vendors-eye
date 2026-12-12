import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  changeImpactsTable,
  changesTable,
  db,
  impactedServicesTable,
  productAnnouncementDismissalsTable,
  serviceModelLifecycleReviewsTable,
  serviceVendorDependenciesTable,
  servicesTable,
  vendorWatchMembersTable,
  vendorWatchWorkspacesTable,
  vendorsTable,
  workspaceInboxStatesTable,
} from "@workspace/db";
import * as entitlements from "../src/lib/vendor-watch-entitlements";
import { logger } from "../src/lib/logger";
import vendorWatchRouter from "../src/routes/vendor-watch";
import vendorWatchServicesRouter from "../src/routes/vendor-watch-services";

const testId = `${process.pid}-${Date.now()}-${Math.random()}`;
const workspaceId = `lifecycle-review-${testId}`;
const actorId = `lifecycle-review-admin-${testId}`;
const ownerId = `lifecycle-review-owner-${testId}`;
const modelId = "claude-sonnet-4-5-20250929";
let vendorId = 0;
let inboxChangeId = 0;
let exactServiceId = 0;
let providerOnlyServiceId = 0;
let baseUrl = "";
let server: ReturnType<express.Express["listen"]>;
let restoreEntitlements: (() => void) | undefined;

async function jsonRequest(path: string, init?: RequestInit) {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

beforeAll(async () => {
  restoreEntitlements = vi.spyOn(entitlements, "getWorkspaceEntitlements").mockResolvedValue({
    plan: "team",
    billingWorkspaceId: workspaceId,
    maxMonitoredProviders: 5,
    visibleHistoryDays: 365,
    maxWorkspaces: 2,
    urgentAlerts: true,
    slackAlerts: true,
  });

  await db.insert(vendorWatchWorkspacesTable).values({
    id: workspaceId,
    name: "Lifecycle review test workspace",
    createdBy: actorId,
  });
  const [vendor] = await db.insert(vendorsTable).values({
    workspaceId,
    name: "Anthropic",
    slug: "anthropic",
    category: "Model platform",
    description: "Claude API and model lifecycle",
    accent: "#c27a4b",
    monitored: true,
  }).returning({ id: vendorsTable.id });
  vendorId = vendor!.id;

  const [exactService] = await db.insert(servicesTable).values({
    workspaceId,
    name: "Customer support assistant",
    description: "Production-facing support workflow",
  }).returning({ id: servicesTable.id });
  exactServiceId = exactService!.id;
  const [providerOnlyService] = await db.insert(servicesTable).values({
    workspaceId,
    name: "General research tools",
    description: null,
  }).returning({ id: servicesTable.id });
  providerOnlyServiceId = providerOnlyService!.id;

  await db.insert(serviceVendorDependenciesTable).values([
    { workspaceId, serviceId: exactServiceId, vendorId, modelIds: [modelId] },
    { workspaceId, serviceId: providerOnlyServiceId, vendorId, modelIds: [] },
  ]);
  await db.insert(vendorWatchMembersTable).values([
    { workspaceId, userId: actorId, displayName: "Workspace admin", role: "admin", status: "active" },
    { workspaceId, userId: ownerId, displayName: "Avery Chen", role: "member", status: "active" },
  ]);

  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const userId = request.header("x-test-user") === ownerId ? ownerId : actorId;
    request.vendorWatchUser = {
      id: userId,
      role: userId === actorId ? "admin" : "member",
      workspaceId,
    };
    request.log = logger;
    next();
  });
  app.use(vendorWatchRouter);
  app.use(vendorWatchServicesRouter);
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
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    );
  }
  await db.delete(workspaceInboxStatesTable)
    .where(eq(workspaceInboxStatesTable.workspaceId, workspaceId));
  await db.delete(productAnnouncementDismissalsTable)
    .where(eq(productAnnouncementDismissalsTable.userId, actorId));
  if (inboxChangeId) {
    await db.delete(impactedServicesTable)
      .where(eq(impactedServicesTable.changeId, inboxChangeId));
    await db.delete(changeImpactsTable)
      .where(eq(changeImpactsTable.changeId, inboxChangeId));
    await db.delete(changesTable).where(eq(changesTable.id, inboxChangeId));
  }
  if (vendorId) {
    await db.delete(serviceModelLifecycleReviewsTable)
      .where(eq(serviceModelLifecycleReviewsTable.workspaceId, workspaceId));
    await db.delete(serviceVendorDependenciesTable)
      .where(eq(serviceVendorDependenciesTable.workspaceId, workspaceId));
    await db.delete(vendorWatchMembersTable)
      .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
    await db.delete(servicesTable).where(eq(servicesTable.workspaceId, workspaceId));
    await db.delete(vendorsTable).where(eq(vendorsTable.workspaceId, workspaceId));
  }
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
  restoreEntitlements?.();
});

describe("model lifecycle review items", () => {
  it("creates an upcoming item only for an exact model-to-service mapping", async () => {
    const response = await jsonRequest("/lifecycle-reviews");
    expect(response.status).toBe(200);
    const reviews = await response.json() as { serviceId: number; modelId: string; status: string }[];
    expect(reviews).toEqual([expect.objectContaining({
      serviceId: exactServiceId,
      modelId,
      status: "needs_review",
      effectiveDate: expect.stringMatching(/^2026-11-30/),
      ownerUserId: null,
      nextStep: null,
    })]);

    const dashboardResponse = await jsonRequest("/dashboard");
    const dashboardText = await dashboardResponse.text();
    expect(dashboardResponse.status, dashboardText).toBe(200);
    const dashboard = JSON.parse(dashboardText) as { upcoming: number };
    expect(dashboard.upcoming).toBe(1);
  });

  it("shows real workspace work, persists read and dismiss actions, and keeps product updates separate", async () => {
    const [change] = await db.insert(changesTable).values({
      vendorId,
      title: "A provider change needing review",
      summary: "A confirmed API behavior change.",
      score: 83,
      sourceType: "official",
      beforeText: "Previous behavior",
      afterText: "Updated behavior",
      evidenceUrl: "https://example.com/provider-change",
      analysisStatus: "complete",
    }).returning({ id: changesTable.id });
    inboxChangeId = change!.id;
    await db.insert(changeImpactsTable).values({
      changeId: inboxChangeId,
      workspaceId,
      ownerUserId: ownerId,
    });
    await db.insert(impactedServicesTable).values({
      workspaceId,
      changeId: inboxChangeId,
      serviceId: exactServiceId,
    });

    const response = await jsonRequest("/notifications/inbox");
    const responseText = await response.text();
    expect(response.status, responseText).toBe(200);
    const inbox = JSON.parse(responseText) as {
      items: { id: string }[];
      announcements: { id: string }[];
      unreadCount: number;
    };
    expect(inbox).toMatchObject({
      workspaceId,
      unreadCount: 3,
      items: expect.arrayContaining([
        expect.objectContaining({
          id: `change:${inboxChangeId}`,
          kind: "change_review",
          title: "A provider change needing review",
          ownerLabel: "Avery Chen",
          detail: expect.stringContaining("Mapped service: Customer support assistant"),
          readAt: null,
        }),
        expect.objectContaining({
          id: `lifecycle:${exactServiceId}:${vendorId}:${modelId}`,
          kind: "lifecycle_review",
          title: "Review Customer support assistant",
          ownerLabel: null,
          dueDate: "2026-11-30",
        }),
      ]),
      announcements: [expect.objectContaining({
        id: "workspace-inbox-launch-2026-11",
        title: "Workspace notifications are here",
      })],
    });
    expect(inbox.items.map((item) => item.id)).toEqual([
      `lifecycle:${exactServiceId}:${vendorId}:${modelId}`,
      `change:${inboxChangeId}`,
    ]);

    const staleWorkspaceAction = await jsonRequest("/notifications/inbox/state", {
      method: "POST",
      body: JSON.stringify({
        workspaceId: "a-different-active-workspace",
        notificationId: `change:${inboxChangeId}`,
        action: "read",
      }),
    });
    expect(staleWorkspaceAction.status).toBe(409);

    const markRead = await jsonRequest("/notifications/inbox/state", {
      method: "POST",
      body: JSON.stringify({
        workspaceId,
        notificationId: `change:${inboxChangeId}`,
        action: "read",
      }),
    });
    expect(markRead.status).toBe(200);
    expect(await markRead.json()).toMatchObject({
      notificationId: `change:${inboxChangeId}`,
      dismissed: false,
      readAt: expect.any(String),
    });

    const dismissLifecycle = await jsonRequest("/notifications/inbox/state", {
      method: "POST",
      body: JSON.stringify({
        workspaceId,
        notificationId: `lifecycle:${exactServiceId}:${vendorId}:${modelId}`,
        action: "dismiss",
      }),
    });
    expect(dismissLifecycle.status).toBe(200);

    const dismissAnnouncement = await jsonRequest(
      "/notifications/announcements/workspace-inbox-launch-2026-11/dismiss",
      { method: "POST" },
    );
    expect(dismissAnnouncement.status).toBe(200);

    const refreshed = await jsonRequest("/notifications/inbox");
    expect(refreshed.status).toBe(200);
    await expect(refreshed.json()).resolves.toMatchObject({
      unreadCount: 0,
      items: [expect.objectContaining({
        id: `change:${inboxChangeId}`,
        readAt: expect.any(String),
      })],
      announcements: [expect.objectContaining({
        id: "workspace-inbox-launch-2026-11",
        dismissedAt: expect.any(String),
      })],
    });

    const ownerInbox = await jsonRequest("/notifications/inbox", {
      headers: { "x-test-user": ownerId },
    });
    expect(ownerInbox.status).toBe(200);
    await expect(ownerInbox.json()).resolves.toMatchObject({
      unreadCount: 3,
      items: expect.arrayContaining([
        expect.objectContaining({ id: `change:${inboxChangeId}`, readAt: null }),
        expect.objectContaining({
          id: `lifecycle:${exactServiceId}:${vendorId}:${modelId}`,
          readAt: null,
        }),
      ]),
      announcements: [expect.objectContaining({
        id: "workspace-inbox-launch-2026-11",
        dismissedAt: null,
      })],
    });
  });

  it("requires an active owner and next step, then persists versioned plans", async () => {
    const invalidOwner = await jsonRequest("/lifecycle-reviews", {
      method: "PUT",
      body: JSON.stringify({
        serviceId: exactServiceId,
        vendorId,
        modelId,
        ownerUserId: "inactive-member",
        nextStep: "Test the replacement model",
        status: "planned",
        expectedVersion: 0,
      }),
    });
    expect(invalidOwner.status).toBe(400);

    const save = await jsonRequest("/lifecycle-reviews", {
      method: "PUT",
      body: JSON.stringify({
        serviceId: exactServiceId,
        vendorId,
        modelId,
        ownerUserId: ownerId,
        nextStep: "Test and deploy a supported replacement.",
        status: "planned",
        expectedVersion: 0,
      }),
    });
    const saveText = await save.text();
    expect(save.status, saveText).toBe(200);
    expect(JSON.parse(saveText)).toMatchObject({
      serviceId: exactServiceId,
      serviceName: "Customer support assistant",
      modelId,
      ownerUserId: ownerId,
      nextStep: "Test and deploy a supported replacement.",
      status: "planned",
      version: 1,
    });

    const staleSave = await jsonRequest("/lifecycle-reviews", {
      method: "PUT",
      body: JSON.stringify({
        serviceId: exactServiceId,
        vendorId,
        modelId,
        ownerUserId: ownerId,
        nextStep: "Stale plan",
        status: "planned",
        expectedVersion: 0,
      }),
    });
    expect(staleSave.status).toBe(409);

    const complete = await jsonRequest("/lifecycle-reviews", {
      method: "PUT",
      body: JSON.stringify({
        serviceId: exactServiceId,
        vendorId,
        modelId,
        ownerUserId: ownerId,
        nextStep: "Test and deploy a supported replacement.",
        status: "completed",
        expectedVersion: 1,
      }),
    });
    expect(complete.status).toBe(200);
    expect(await complete.json()).toMatchObject({ status: "completed", version: 2 });

    const dashboardResponse = await jsonRequest("/dashboard");
    const dashboard = await dashboardResponse.json() as { upcoming: number };
    expect(dashboard.upcoming).toBe(0);
  });

  it("does not allow a review save after the model is unmapped", async () => {
    await db.update(serviceVendorDependenciesTable).set({ modelIds: [] }).where(and(
      eq(serviceVendorDependenciesTable.workspaceId, workspaceId),
      eq(serviceVendorDependenciesTable.serviceId, exactServiceId),
      eq(serviceVendorDependenciesTable.vendorId, vendorId),
    ));
    const response = await jsonRequest("/lifecycle-reviews", {
      method: "PUT",
      body: JSON.stringify({
        serviceId: exactServiceId,
        vendorId,
        modelId,
        ownerUserId: ownerId,
        nextStep: "Test replacement",
        status: "planned",
        expectedVersion: 2,
      }),
    });
    expect(response.status).toBe(404);
  });
});
