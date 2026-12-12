import { get as httpGet, type ClientRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse as parseStandardCsv } from "csv-parse/sync";
import {
  changeImpactHistoryTable,
  changeImpactsTable,
  changesTable,
  db,
  impactedServicesTable,
  pool,
  serviceVendorDependenciesTable,
  servicesTable,
  vendorWatchMembersTable,
  vendorWatchPasswordCredentialsTable,
  vendorsTable,
} from "@workspace/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createVendorWatchSessionToken } from "../src/lib/vendor-watch-auth";

const testId = `${process.pid}-${Date.now()}-${Math.random()}`;
const workspaceA = `service-impact-a-${testId}`;
const workspaceB = `service-impact-b-${testId}`;
const actorId = `service-impact-actor-${testId}`;
const ownerId = `service-impact-owner-${testId}`;
const emailOnlyOwnerId = `service-impact-email-owner-${testId}`;
const emailOnlyOwnerEmail = `member-${testId}@example.com`;
const foreignOwnerId = `service-impact-foreign-owner-${testId}`;
let vendorAId = 0;
let vendorBId = 0;
let changeAId = 0;
let changeBId = 0;
let foreignServiceId = 0;
let app: express.Express;
let baseUrl = "";
let server: Server;
let token = "";

async function startServer(handler: express.Express): Promise<{
  baseUrl: string;
  server: Server;
}> {
  const listeningServer = handler.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    listeningServer.once("listening", resolve);
    listeningServer.once("error", reject);
  });
  const address = listeningServer.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, server: listeningServer };
}

function authHeaders(json = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

function parseCsv(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < csv.length; index++) {
    const character = csv[index]!;
    if (quoted) {
      if (character === '"' && csv[index + 1] === '"') {
        cell += '"';
        index++;
      } else if (character === '"') {
        quoted = false;
      } else {
        cell += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      row.push(cell);
      cell = "";
    } else if (character === "\n") {
      row.push(cell.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += character;
    }
  }
  return rows;
}

async function insertChange(vendorId: number, title: string, modelId: string | null = null) {
  const [change] = await db.insert(changesTable).values({
    vendorId,
    title,
    modelId,
    sourceType: "test",
    beforeText: "Before",
    afterText: "After",
    evidenceUrl: "https://example.com/evidence",
  }).returning();
  return change!;
}

async function jsonRequest(path: string, init: RequestInit = {}) {
  return fetch(`${baseUrl}/api${path}`, {
    ...init,
    headers: { ...authHeaders(init.body !== undefined), ...init.headers },
  });
}

beforeAll(async () => {
  process.env.SESSION_SECRET = "test-session-secret-at-least-32-characters";
  // Development PostgreSQL may lag the checked-in migrations; bootstrap only
  // the history table needed by this isolated API fixture.
  await db.execute(sql.raw(`
    ALTER TABLE "service_vendor_dependencies"
    ADD COLUMN IF NOT EXISTS "model_ids" text[] NOT NULL DEFAULT '{}'
  `));
  await db.execute(sql.raw(`
    ALTER TABLE "changes"
    ADD COLUMN IF NOT EXISTS "model_id" text
  `));
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "change_impact_history" (
      "id" serial PRIMARY KEY,
      "workspace_id" text NOT NULL DEFAULT 'vendor-watch-default',
      "change_id" integer NOT NULL,
      "version" integer NOT NULL,
      "actor_user_id" text,
      "actor_display_name" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "before_state" jsonb NOT NULL,
      "after_state" jsonb NOT NULL
    )
  `));
  await db.execute(sql.raw(`
    CREATE INDEX IF NOT EXISTS "change_impact_history_workspace_change_created_index"
    ON "change_impact_history" ("workspace_id", "change_id", "created_at")
  `));
  await db.insert(vendorWatchMembersTable).values([
    { workspaceId: workspaceA, userId: actorId, displayName: "Actor", status: "active" },
    { workspaceId: workspaceA, userId: ownerId, displayName: "Owner", status: "active" },
    { workspaceId: workspaceA, userId: emailOnlyOwnerId, displayName: null, status: "active" },
    { workspaceId: workspaceA, userId: `suspended-${testId}`, displayName: "Suspended", status: "suspended" },
    { workspaceId: workspaceB, userId: foreignOwnerId, displayName: "Foreign owner", status: "active" },
  ]);
  await db.insert(vendorWatchPasswordCredentialsTable).values({
    userId: emailOnlyOwnerId,
    email: emailOnlyOwnerEmail,
    passwordHash: "test-hash",
    emailVerifiedAt: new Date(),
  });
  const [vendorA] = await db.insert(vendorsTable).values({
    workspaceId: workspaceA,
    name: "Service impact vendor A",
    slug: `service-impact-a-${testId}`,
    category: "test",
    description: "Fixture",
    accent: "#123456",
  }).returning();
  const [vendorB] = await db.insert(vendorsTable).values({
    workspaceId: workspaceB,
    name: "Service impact vendor B",
    slug: `service-impact-b-${testId}`,
    category: "test",
    description: "Fixture",
    accent: "#654321",
  }).returning();
  vendorAId = vendorA!.id;
  vendorBId = vendorB!.id;
  changeAId = (await insertChange(vendorAId, "Workspace A change")).id;
  changeBId = (await insertChange(vendorBId, "Workspace B change")).id;
  token = createVendorWatchSessionToken({
    id: actorId,
    role: "member",
    workspaceId: workspaceA,
  });
  app = (await import("../src/app")).default;
  const started = await startServer(app);
  baseUrl = started.baseUrl;
  server = started.server;
});



afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  try {
    await db.delete(changeImpactHistoryTable).where(eq(changeImpactHistoryTable.workspaceId, workspaceA));
    await db.delete(changeImpactHistoryTable).where(eq(changeImpactHistoryTable.workspaceId, workspaceB));
    await db.delete(impactedServicesTable).where(eq(impactedServicesTable.workspaceId, workspaceA));
    await db.delete(changeImpactsTable).where(eq(changeImpactsTable.workspaceId, workspaceA));
  } catch {
    // The API test can still report a missing migration while cleaning its base fixtures.
  }
  try {
    await db.delete(serviceVendorDependenciesTable)
      .where(eq(serviceVendorDependenciesTable.workspaceId, workspaceA));
    await db.delete(servicesTable).where(eq(servicesTable.workspaceId, workspaceA));
  } catch {
    // These tables are introduced by the migration under test.
  }
  if (foreignServiceId > 0) {
    await db.delete(servicesTable).where(eq(servicesTable.id, foreignServiceId));
  }
  await db.delete(changesTable).where(eq(changesTable.vendorId, vendorAId));
  await db.delete(changesTable).where(eq(changesTable.vendorId, vendorBId));
  await db.delete(vendorsTable).where(eq(vendorsTable.workspaceId, workspaceA));
  await db.delete(vendorsTable).where(eq(vendorsTable.workspaceId, workspaceB));
  await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, workspaceA));
  await db.delete(vendorWatchMembersTable).where(eq(vendorWatchMembersTable.workspaceId, workspaceB));
  await db.delete(vendorWatchPasswordCredentialsTable).where(eq(vendorWatchPasswordCredentialsTable.userId, emailOnlyOwnerId));
});

describe("Vendors Eye service and change-impact API", () => {
  it("hides stale analysis advice from change details, lists, and dashboard until analysis completes", async () => {
    const change = await insertChange(vendorAId, "Stale analysis output");
    const staleAnalysis = {
      summary: "Stale summary",
      category: "privacy",
      severity: "high",
      score: 91,
      confidence: 88,
      whyItMatters: "Stale impact context",
      recommendation: "Stale recommendation",
      evidenceBasis: {
        before: "The previous policy required notice to users.",
        after: "The updated policy requires notice to users.",
      },
      impactedAreas: ["privacy"],
      scoreBreakdown: { availability: 91, cost: 82, leadTime: 73, confidence: 88 },
    };
    await db.update(changesTable)
      .set(staleAnalysis)
      .where(eq(changesTable.id, change.id));

    const analysisAdvice = {
      summary: null,
      category: null,
      severity: null,
      score: null,
      confidence: null,
    };
    const detailAnalysisAdvice = {
      ...analysisAdvice,
      whyItMatters: null,
      recommendation: null,
      evidenceBasis: null,
      impactedAreas: null,
      scoreBreakdown: null,
    };

    for (const analysisStatus of ["pending", "analyzing", "failed"] as const) {
      await db.update(changesTable)
        .set({ analysisStatus })
        .where(eq(changesTable.id, change.id));

      const detailResponse = await jsonRequest(`/changes/${change.id}`);
      expect(detailResponse.status).toBe(200);
      await expect(detailResponse.json()).resolves.toMatchObject({
        analysisStatus,
        ...detailAnalysisAdvice,
      });

      const listResponse = await jsonRequest("/changes");
      expect(listResponse.status).toBe(200);
      const listedChange = (await listResponse.json()).find(
        (item: { id: number }) => item.id === change.id,
      );
      expect(listedChange).toMatchObject({
        analysisStatus,
        ...analysisAdvice,
      });

      const dashboardResponse = await jsonRequest("/dashboard");
      expect(dashboardResponse.status).toBe(200);
      const dashboard = await dashboardResponse.json();
      const recentChange = dashboard.recentChanges.find(
        (item: { id: number }) => item.id === change.id,
      );
      expect(recentChange).toMatchObject({
        analysisStatus,
        ...analysisAdvice,
      });
    }

    await db.update(changesTable)
      .set({ analysisStatus: "complete" })
      .where(eq(changesTable.id, change.id));

    const completedDetailResponse = await jsonRequest(`/changes/${change.id}`);
    expect(completedDetailResponse.status).toBe(200);
    await expect(completedDetailResponse.json()).resolves.toMatchObject({
      analysisStatus: "complete",
      ...staleAnalysis,
    });

    const completedListResponse = await jsonRequest("/changes");
    expect(completedListResponse.status).toBe(200);
    const listedCompletedChange = (await completedListResponse.json()).find(
      (item: { id: number }) => item.id === change.id,
    );
    expect(listedCompletedChange).toMatchObject({
      analysisStatus: "complete",
      summary: staleAnalysis.summary,
      category: staleAnalysis.category,
      severity: staleAnalysis.severity,
      score: staleAnalysis.score,
      confidence: staleAnalysis.confidence,
    });

    const completedDashboardResponse = await jsonRequest("/dashboard");
    expect(completedDashboardResponse.status).toBe(200);
    const completedDashboard = await completedDashboardResponse.json();
    const completedRecentChange = completedDashboard.recentChanges.find(
      (item: { id: number }) => item.id === change.id,
    );
    expect(completedRecentChange).toMatchObject({
      analysisStatus: "complete",
      summary: staleAnalysis.summary,
      category: staleAnalysis.category,
      severity: staleAnalysis.severity,
      score: staleAnalysis.score,
      confidence: staleAnalysis.confidence,
    });
  });

  it("saves monitoring and dismissal with queue state, actor accountability, and preserved earlier review notes", async () => {
    const change = await insertChange(vendorAId, "Unified decision lifecycle");
    await db.update(changesTable).set({ reviewer: "Earlier reviewer", reviewNote: "Keep this earlier context" }).where(eq(changesTable.id, change.id));
    const send = (decision: string, expectedVersion: number, expectedReviewStatus = "needs_review") => jsonRequest(`/changes/${change.id}/impact`, {
      method: "PUT", body: JSON.stringify({
        decision, expectedVersion, expectedReviewStatus, updateReviewStatus: true,
        ownerUserId: null, affectedServiceIds: [], mitigation: null,
      }),
    });
    const monitor = await send("monitor", 0);
    expect(monitor.status).toBe(200);
    await expect(monitor.json()).resolves.toMatchObject({ version: 1, decision: "monitor", reviewStatus: "needs_review", ownerUserId: actorId });
    const dismiss = await send("no_action", 1);
    expect(dismiss.status).toBe(200);
    await expect(dismiss.json()).resolves.toMatchObject({ version: 2, decision: "no_action", reviewStatus: "resolved" });
    const [stored] = await db.select().from(changesTable).where(eq(changesTable.id, change.id));
    expect(stored).toMatchObject({ status: "resolved", reviewer: "Earlier reviewer", reviewNote: "Keep this earlier context" });
    const history = await jsonRequest(`/changes/${change.id}/impact/history`);
    await expect(history.json()).resolves.toMatchObject({ entries: [
      { version: 2, beforeState: { reviewStatus: "needs_review", decision: "monitor" }, afterState: { reviewStatus: "resolved", decision: "no_action" } },
      { version: 1, beforeState: { reviewStatus: "needs_review", decision: null }, afterState: { reviewStatus: "needs_review", ownerUserId: actorId } },
    ] });
    const csv = parseStandardCsv(await (await jsonRequest(`/changes/${change.id}/impact/history.csv`)).text(), { bom: true, columns: true });
    expect(csv[1]).toMatchObject({ "Before review state": "needs_review", "After review state": "resolved" });
    const reopen = await send("monitor", 2, "resolved");
    expect(reopen.status).toBe(200);
    await expect(reopen.json()).resolves.toMatchObject({ version: 3, reviewStatus: "needs_review" });
  });

  it("keeps mitigation open until explicit completion and rejects completion for other outcomes", async () => {
    const change = await insertChange(vendorAId, "Explicit action completion");
    const body = { decision: "mitigate", expectedVersion: 0, expectedReviewStatus: "needs_review", updateReviewStatus: true, ownerUserId: ownerId, affectedServiceIds: [], mitigation: "Deploy the replacement" };
    const saved = await jsonRequest(`/changes/${change.id}/impact`, { method: "PUT", body: JSON.stringify(body) });
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toMatchObject({ reviewStatus: "needs_review", version: 1 });
    const invalid = await jsonRequest(`/changes/${change.id}/impact`, { method: "PUT", body: JSON.stringify({ ...body, decision: "monitor", expectedVersion: 1, completeMitigation: true }) });
    expect(invalid.status).toBe(400);
    const complete = await jsonRequest(`/changes/${change.id}/impact`, { method: "PUT", body: JSON.stringify({ ...body, expectedVersion: 1, completeMitigation: true }) });
    expect(complete.status).toBe(200);
    await expect(complete.json()).resolves.toMatchObject({ decision: "mitigate", reviewStatus: "resolved", version: 2 });
  });

  it("rejects stale queue state and stale versions without changing a saved decision or history", async () => {
    const change = await insertChange(vendorAId, "Queue concurrency guard");
    const body = { decision: "monitor", expectedVersion: 0, expectedReviewStatus: "needs_review", updateReviewStatus: true, ownerUserId: null, affectedServiceIds: [], mitigation: null };
    await db.update(changesTable).set({ status: "resolved" }).where(eq(changesTable.id, change.id));
    const staleQueue = await jsonRequest(`/changes/${change.id}/impact`, { method: "PUT", body: JSON.stringify(body) });
    expect(staleQueue.status).toBe(409);
    const saved = await jsonRequest(`/changes/${change.id}/impact`, { method: "PUT", body: JSON.stringify({ ...body, expectedReviewStatus: "resolved" }) });
    expect(saved.status).toBe(200);
    const staleVersion = await jsonRequest(`/changes/${change.id}/impact`, { method: "PUT", body: JSON.stringify({ ...body, decision: "not_affected" }) });
    expect(staleVersion.status).toBe(409);
    const current = await jsonRequest(`/changes/${change.id}/impact`);
    await expect(current.json()).resolves.toMatchObject({ decision: "monitor", reviewStatus: "needs_review", version: 1 });
    const history = await jsonRequest(`/changes/${change.id}/impact/history`);
    const page = await history.json() as { entries: unknown[] };
    expect(page.entries).toHaveLength(1);
  });

  it("serializes simultaneous unified saves so only one decision and history entry commit", async () => {
    const change = await insertChange(vendorAId, "Simultaneous unified decisions");
    const send = (decision: string) => jsonRequest(`/changes/${change.id}/impact`, {
      method: "PUT", body: JSON.stringify({
        decision, expectedVersion: 0, expectedReviewStatus: "needs_review", updateReviewStatus: true,
        ownerUserId: null, affectedServiceIds: [], mitigation: null,
      }),
    });
    const responses = await Promise.all([send("monitor"), send("no_action")]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    const current = await (await jsonRequest(`/changes/${change.id}/impact`)).json() as { decision: string; reviewStatus: string; version: number };
    expect(current.version).toBe(1);
    expect(current.reviewStatus).toBe(current.decision === "monitor" ? "needs_review" : "resolved");
    const history = await (await jsonRequest(`/changes/${change.id}/impact/history`)).json() as { entries: { afterState: { decision: string; reviewStatus: string } }[] };
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]?.afterState).toMatchObject({ decision: current.decision, reviewStatus: current.reviewStatus });
  });

  it("requires an explicit outcome and queue baseline for unified saves", async () => {
    const change = await insertChange(vendorAId, "Unified validation");
    const body = { decision: "monitor", expectedVersion: 0, updateReviewStatus: true, ownerUserId: null, affectedServiceIds: [], mitigation: null };
    for (const invalidBody of [body, { ...body, decision: null, expectedReviewStatus: "needs_review" }]) {
      const invalid = await jsonRequest(`/changes/${change.id}/impact`, { method: "PUT", body: JSON.stringify(invalidBody) });
      expect(invalid.status).toBe(400);
    }
    const current = await jsonRequest(`/changes/${change.id}/impact`);
    await expect(current.json()).resolves.toMatchObject({ decision: null, version: 0, reviewStatus: "needs_review" });
  });

  it("creates, lists, and replaces an owned service, including an empty dependency list", async () => {
    const create = await jsonRequest("/services", {
      method: "POST",
      body: JSON.stringify({
        name: "  Payments  ",
        description: null,
        vendorIds: [vendorAId],
        providerModels: [{ vendorId: vendorAId, modelIds: ["payments-v3"] }],
        workspaceId: workspaceB,
      }),
    });
    expect(create.status).toBe(201);
    const service = await create.json() as Record<string, unknown>;
    expect(service).toMatchObject({
      name: "Payments",
      description: null,
      vendorIds: [vendorAId],
      providerModels: [{ vendorId: vendorAId, modelIds: ["payments-v3"] }],
    });
    const serviceId = service.id as number;

    const listed = await jsonRequest("/services");
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toEqual([expect.objectContaining({ id: serviceId })]);

    const updated = await jsonRequest(`/services/${serviceId}`, {
      method: "PUT",
      body: JSON.stringify({ name: "Payments platform", description: "Updated", vendorIds: [], providerModels: [] }),
    });
    expect(updated.status).toBe(200);
    await expect(updated.json()).resolves.toMatchObject({
      id: serviceId,
      name: "Payments platform",
      vendorIds: [],
      providerModels: [],
    });

    const foreignService = await db.insert(servicesTable).values({
      workspaceId: workspaceB,
      name: `Foreign service ${testId}`,
    }).returning();
    foreignServiceId = foreignService[0]!.id;
    const foreignUpdate = await jsonRequest(`/services/${foreignService[0]!.id}`, {
      method: "PUT",
      body: JSON.stringify({ name: "Intrusion", description: null, vendorIds: [] }),
    });
    expect(foreignUpdate.status).toBe(404);
    await db.delete(servicesTable).where(eq(servicesTable.id, foreignServiceId));
    foreignServiceId = 0;

    const foreignVendor = await jsonRequest("/services", {
      method: "POST",
      body: JSON.stringify({
        name: "Rejected foreign vendor",
        description: null,
        vendorIds: [vendorBId],
      }),
    });
    expect(foreignVendor.status).toBe(400);
    const members = await jsonRequest("/workspace/assignable-members");
    expect(members.status).toBe(200);
    const assignableMembers = await members.json() as {
      userId: string;
      displayName: string | null;
      email: string | null;
    }[];
    expect(assignableMembers).toEqual(expect.arrayContaining([
      { userId: actorId, displayName: "Actor", email: null },
      { userId: ownerId, displayName: "Owner", email: null },
      { userId: emailOnlyOwnerId, displayName: null, email: emailOnlyOwnerEmail },
    ]));
  });

  it("narrows model-specific changes only to services with the exact mapped model ID", async () => {
    const modelId = `claude-sonnet-4-5-${testId}`;
    const createdServiceIds: number[] = [];
    const createdChangeIds: number[] = [];
    try {
      const withModel = await jsonRequest("/services", {
        method: "POST",
        body: JSON.stringify({
          name: `Uses exact model ${testId}`,
          description: null,
          vendorIds: [vendorAId],
          providerModels: [{ vendorId: vendorAId, modelIds: [modelId] }],
        }),
      });
      const providerOnly = await jsonRequest("/services", {
        method: "POST",
        body: JSON.stringify({
          name: `Provider only ${testId}`,
          description: null,
          vendorIds: [vendorAId],
        }),
      });
      const longerModelId = await jsonRequest("/services", {
        method: "POST",
        body: JSON.stringify({
          name: `Uses another exact model ${testId}`,
          description: null,
          vendorIds: [vendorAId],
          providerModels: [{ vendorId: vendorAId, modelIds: [`${modelId}-extended`] }],
        }),
      });
      expect(withModel.status).toBe(201);
      expect(providerOnly.status).toBe(201);
      expect(longerModelId.status).toBe(201);
      const modelService = await withModel.json() as { id: number };
      const providerService = await providerOnly.json() as { id: number };
      const longerModelService = await longerModelId.json() as { id: number };
      createdServiceIds.push(modelService.id, providerService.id, longerModelService.id);

      const modelChange = await insertChange(vendorAId, `Retirement of ${modelId}`);
      createdChangeIds.push(modelChange.id);
      const modelImpactResponse = await jsonRequest(`/changes/${modelChange.id}/impact`);
      expect(modelImpactResponse.status).toBe(200);
      await expect(modelImpactResponse.json()).resolves.toMatchObject({
        candidateServices: [expect.objectContaining({
          id: modelService.id,
          providerModels: [{ vendorId: vendorAId, modelIds: [modelId] }],
        })],
      });
      const modelImpact = await (await jsonRequest(`/changes/${modelChange.id}/impact`)).json() as {
        candidateServices: { id: number }[];
      };
      expect(modelImpact.candidateServices.map(({ id }) => id)).not.toContain(providerService.id);
      expect(modelImpact.candidateServices.map(({ id }) => id)).not.toContain(longerModelService.id);

      const structuredChange = await insertChange(
        vendorAId,
        "Provider lifecycle update without a model ID in its visible text",
        modelId,
      );
      createdChangeIds.push(structuredChange.id);
      await expect((await jsonRequest(`/changes/${structuredChange.id}`)).json())
        .resolves.toMatchObject({ modelId });
      const structuredImpact = await (await jsonRequest(
        `/changes/${structuredChange.id}/impact`,
      )).json() as { candidateServices: { id: number }[] };
      expect(structuredImpact.candidateServices.map(({ id }) => id)).toEqual([modelService.id]);

      const invalidModelSelection = await jsonRequest(`/changes/${modelChange.id}/impact`, {
        method: "PUT",
        body: JSON.stringify({
          affectedServiceIds: [providerService.id],
          ownerUserId: null,
          decision: null,
          mitigation: null,
          expectedVersion: 0,
        }),
      });
      expect(invalidModelSelection.status).toBe(400);

      const unknownModelChange = await insertChange(vendorAId, "Retirement of claude-opus-9-unknown");
      createdChangeIds.push(unknownModelChange.id);
      const unknownModelImpact = await (await jsonRequest(`/changes/${unknownModelChange.id}/impact`)).json() as {
        candidateServices: { id: number }[];
      };
      expect(unknownModelImpact.candidateServices).toEqual([]);

      const providerChange = await insertChange(vendorAId, "General provider terms changed");
      createdChangeIds.push(providerChange.id);
      const providerImpact = await (await jsonRequest(`/changes/${providerChange.id}/impact`)).json() as {
        candidateServices: { id: number; providerModels: { modelIds: string[] }[] }[];
      };
      expect(providerImpact.candidateServices.map(({ id }) => id)).toEqual(
        expect.arrayContaining([modelService.id, providerService.id, longerModelService.id]),
      );
      expect(providerImpact.candidateServices.find(({ id }) => id === providerService.id)?.providerModels)
        .toEqual([{ vendorId: vendorAId, modelIds: [] }]);
    } finally {
      if (createdServiceIds.length > 0) {
        await db.delete(serviceVendorDependenciesTable).where(and(
          eq(serviceVendorDependenciesTable.workspaceId, workspaceA),
          inArray(serviceVendorDependenciesTable.serviceId, createdServiceIds),
        ));
        await db.delete(servicesTable).where(inArray(servicesTable.id, createdServiceIds));
      }
      if (createdChangeIds.length > 0) {
        await db.delete(changesTable).where(inArray(changesTable.id, createdChangeIds));
      }
    }
  });

  it("matches Amazon Ergo changes to mapped endpoint IDs for the same model only", async () => {
    const createdServiceIds: number[] = [];
    const createdChangeIds: number[] = [];
    try {
      const createService = (name: string, modelIds: string[]) => jsonRequest("/services", {
        method: "POST",
        body: JSON.stringify({
          name,
          description: null,
          vendorIds: [vendorAId],
          providerModels: modelIds.length > 0 ? [{ vendorId: vendorAId, modelIds }] : [],
        }),
      });
      const [baseResponse, globalProfileResponse, otherModelResponse, providerOnlyResponse] = await Promise.all([
        createService("Amazon Ergo base ID", ["amazon.ergo-1.0"]),
        createService("Amazon Ergo global profile", ["global.amazon.ergo-1.0"]),
        createService("Different Ergo version", ["amazon.ergo-1.1"]),
        createService("AWS provider only", []),
      ]);
      for (const response of [baseResponse, globalProfileResponse, otherModelResponse, providerOnlyResponse]) {
        expect(response.status).toBe(201);
      }
      const [baseService, globalProfileService, otherModelService, providerOnlyService] = await Promise.all(
        [baseResponse, globalProfileResponse, otherModelResponse, providerOnlyResponse]
          .map(async (response) => response.json() as Promise<{ id: number }>),
      );
      createdServiceIds.push(
        baseService.id,
        globalProfileService.id,
        otherModelService.id,
        providerOnlyService.id,
      );

      const modelChange = await insertChange(
        vendorAId,
        "Amazon Ergo-1.0 model card changed",
        "amazon.ergo-1.0",
      );
      createdChangeIds.push(modelChange.id);
      const impactResponse = await jsonRequest(`/changes/${modelChange.id}/impact`);
      expect(impactResponse.status).toBe(200);
      const impact = await impactResponse.json() as {
        candidateServices: { id: number; providerModels: { modelIds: string[] }[] }[];
      };
      expect(impact.candidateServices.map(({ id }) => id)).toEqual(
        expect.arrayContaining([baseService.id, globalProfileService.id]),
      );
      expect(impact.candidateServices.map(({ id }) => id)).not.toContain(otherModelService.id);
      expect(impact.candidateServices.map(({ id }) => id)).not.toContain(providerOnlyService.id);
      expect(impact.candidateServices.find(({ id }) => id === baseService.id)?.providerModels)
        .toEqual([{ vendorId: vendorAId, modelIds: ["amazon.ergo-1.0"] }]);
      expect(impact.candidateServices.find(({ id }) => id === globalProfileService.id)?.providerModels)
        .toEqual([{ vendorId: vendorAId, modelIds: ["global.amazon.ergo-1.0"] }]);

      const textOnlyChange = await insertChange(
        vendorAId,
        "Amazon Ergo-1.0 model card changed",
      );
      createdChangeIds.push(textOnlyChange.id);
      const textOnlyImpact = await (await jsonRequest(`/changes/${textOnlyChange.id}/impact`))
        .json() as { candidateServices: { id: number }[] };
      expect(textOnlyImpact.candidateServices.map(({ id }) => id)).toEqual(
        expect.arrayContaining([baseService.id, globalProfileService.id]),
      );
      expect(textOnlyImpact.candidateServices.map(({ id }) => id)).not.toContain(otherModelService.id);
      expect(textOnlyImpact.candidateServices.map(({ id }) => id)).not.toContain(providerOnlyService.id);
    } finally {
      if (createdServiceIds.length > 0) {
        await db.delete(serviceVendorDependenciesTable).where(and(
          eq(serviceVendorDependenciesTable.workspaceId, workspaceA),
          inArray(serviceVendorDependenciesTable.serviceId, createdServiceIds),
        ));
        await db.delete(servicesTable).where(inArray(servicesTable.id, createdServiceIds));
      }
      if (createdChangeIds.length > 0) {
        await db.delete(changesTable).where(inArray(changesTable.id, createdChangeIds));
      }
    }
  });

  it("rejects foreign changes and owners, rolls back invalid selections, and preserves historical links", async () => {
    const created = await jsonRequest("/services", {
      method: "POST",
      body: JSON.stringify({
        name: "Impact candidate",
        description: "For dependency decision",
        vendorIds: [vendorAId],
      }),
    });
    expect(created.status).toBe(201);
    const service = await created.json() as { id: number };

    const foreignChange = await jsonRequest(`/changes/${changeBId}/impact`);
    expect(foreignChange.status).toBe(404);
    const foreignHistory = await jsonRequest(`/changes/${changeBId}/impact/history`);
    expect(foreignHistory.status).toBe(404);
    const foreignHistoryExport = await jsonRequest(`/changes/${changeBId}/impact/history.csv`);
    expect(foreignHistoryExport.status).toBe(404);
    const firstRead = await jsonRequest(`/changes/${changeAId}/impact`);
    const secondRead = await jsonRequest(`/changes/${changeAId}/impact`);
    expect(firstRead.status).toBe(200);
    expect(secondRead.status).toBe(200);
    const firstVersion = await firstRead.json() as { version: number };
    const secondVersion = await secondRead.json() as { version: number };
    expect(firstVersion.version).toBe(0);
    expect(secondVersion.version).toBe(0);

    const foreignOwner = await jsonRequest(`/changes/${changeAId}/impact`, {
      method: "PUT",
      body: JSON.stringify({
        expectedVersion: 0,
        affectedServiceIds: [service.id],
        ownerUserId: foreignOwnerId,
        decision: "mitigate",
        mitigation: "Coordinate an alternative",
      }),
    });
    expect(foreignOwner.status).toBe(400);

    const saved = await jsonRequest(`/changes/${changeAId}/impact`, {
      method: "PUT",
      body: JSON.stringify({
        expectedVersion: firstVersion.version,
        affectedServiceIds: [service.id],
        ownerUserId: ownerId,
        decision: "mitigate",
        mitigation: "Coordinate an alternative",
      }),
    });
    expect(saved.status).toBe(200);
    const savedBody = await saved.json() as Record<string, unknown>;
    expect(savedBody).toMatchObject({
      changeId: changeAId,
      version: 1,
      affectedServiceIds: [service.id],
      ownerUserId: ownerId,
      decision: "mitigate",
      updatedBy: actorId,
    });
    const firstHistoryResponse = await jsonRequest(`/changes/${changeAId}/impact/history`);
    expect(firstHistoryResponse.status).toBe(200);
    await expect(firstHistoryResponse.json()).resolves.toMatchObject({ entries: [expect.objectContaining({
      version: 1,
      actorUserId: actorId,
      actorDisplayName: "Actor",
      beforeState: {
        reviewStatus: "needs_review",
        ownerUserId: null,
        ownerDisplayName: null,
        decision: null,
        mitigation: null,
        affectedServices: [],
      },
      afterState: {
        ownerUserId: ownerId,
        ownerDisplayName: "Owner",
        reviewStatus: "needs_review",
        decision: "mitigate",
        mitigation: "Coordinate an alternative",
        affectedServices: [{ id: service.id, name: "Impact candidate" }],
      },
    })], nextCursor: null, hasMore: false });

    const stale = await jsonRequest(`/changes/${changeAId}/impact`, {
      method: "PUT",
      body: JSON.stringify({
        expectedVersion: secondVersion.version,
        affectedServiceIds: [],
        ownerUserId: actorId,
        decision: "monitor",
        mitigation: "Stale replacement",
      }),
    });
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toEqual({
      error: "Change impact has changed; reload before saving.",
    });
    const afterStale = await jsonRequest(`/changes/${changeAId}/impact`);
    await expect(afterStale.json()).resolves.toMatchObject(savedBody);

    const refreshed = await jsonRequest(`/changes/${changeAId}/impact`);
    const refreshedBody = await refreshed.json() as { version: number };
    expect(refreshedBody.version).toBe(1);
    const specialCharacterMitigation = 'Updated with a comma, a "quote",\nand an embedded line break';
    const freshSave = await jsonRequest(`/changes/${changeAId}/impact`, {
      method: "PUT",
      body: JSON.stringify({
        expectedVersion: refreshedBody.version,
        affectedServiceIds: [service.id],
        ownerUserId: ownerId,
        decision: "mitigate",
        mitigation: specialCharacterMitigation,
      }),
    });
    expect(freshSave.status).toBe(200);
    const savedFreshBody = await freshSave.json() as Record<string, unknown>;
    expect(savedFreshBody).toMatchObject({
      version: 2,
      affectedServiceIds: [service.id],
      mitigation: specialCharacterMitigation,
    });
    const historyAfterTwoSaves = await jsonRequest(`/changes/${changeAId}/impact/history`);
    await expect(historyAfterTwoSaves.json()).resolves.toMatchObject({ entries: [
      expect.objectContaining({ version: 2, beforeState: expect.objectContaining({ mitigation: "Coordinate an alternative" }), afterState: expect.objectContaining({ mitigation: specialCharacterMitigation }) }),
      expect.objectContaining({
        version: 1,
        actorDisplayName: "Actor",
        afterState: expect.objectContaining({ affectedServices: [{ id: service.id, name: "Impact candidate" }] }),
      }),
    ], nextCursor: null, hasMore: false });
    const csvResponse = await jsonRequest(`/changes/${changeAId}/impact/history.csv`);
    expect(csvResponse.status).toBe(200);
    expect(csvResponse.headers.get("content-type")).toContain("text/csv");
    expect(csvResponse.headers.get("content-disposition")).toBe(
      `attachment; filename="change-${changeAId}-impact-history.csv"`,
    );
    expect(csvResponse.headers.get("cache-control")).toBe("no-store");
    const csvText = await csvResponse.text();
    const csvRows = parseCsv(csvText.replace(/^\uFEFF/, ""));
    const standardsParsedRows = parseStandardCsv(csvText, {
      bom: true,
      relax_column_count: false,
      relax_quotes: false,
    }) as string[][];
    expect(standardsParsedRows).toEqual(csvRows);
    expect(standardsParsedRows.every((row) => row.length === 16)).toBe(true);
    expect(standardsParsedRows[2]?.slice(11, 14)).toEqual([
      "mitigate", specialCharacterMitigation, "Impact candidate",
    ]);
    expect(csvRows[0]).toEqual([
      "Actor", "Actor ID", "Timestamp", "Revision",
      "Before owner", "Before owner ID", "Before decision", "Before mitigation", "Before affected services",
      "After owner", "After owner ID", "After decision", "After mitigation", "After affected services",
      "Before review state", "After review state",
    ]);
    expect(csvRows).toHaveLength(3);
    expect(csvRows[1]).toEqual([
      "Actor", actorId, expect.stringMatching(/Z$/), "1",
      "", "", "", "", "",
      "Owner", ownerId, "mitigate", "Coordinate an alternative", "Impact candidate",
      "needs_review", "needs_review",
    ]);
    expect(csvRows[2]).toEqual([
      "Actor", actorId, expect.stringMatching(/Z$/), "2",
      "Owner", ownerId, "mitigate", "Coordinate an alternative", "Impact candidate",
      "Owner", ownerId, "mitigate", specialCharacterMitigation, "Impact candidate",
      "needs_review", "needs_review",
    ]);
    const historyAsForeignWorkspace = await db.select().from(changeImpactHistoryTable).where(eq(changeImpactHistoryTable.workspaceId, workspaceB));
    expect(historyAsForeignWorkspace).toHaveLength(0);

    await db.update(vendorWatchMembersTable).set({ displayName: "Renamed Owner" }).where(and(
      eq(vendorWatchMembersTable.workspaceId, workspaceA),
      eq(vendorWatchMembersTable.userId, ownerId),
    ));
    const afterRenameCsv = await jsonRequest(`/changes/${changeAId}/impact/history.csv`);
    const afterRenameRows = parseCsv((await afterRenameCsv.text()).replace(/^\uFEFF/, ""));
    expect(afterRenameRows[1]?.[9]).toBe("Owner");
    expect(afterRenameRows[2]?.slice(4, 10)).toEqual([
      "Owner", ownerId, "mitigate", "Coordinate an alternative", "Impact candidate", "Owner",
    ]);

    const invalid = await jsonRequest(`/changes/${changeAId}/impact`, {
      method: "PUT",
      body: JSON.stringify({
        expectedVersion: 2,
        affectedServiceIds: [service.id, 999999999],
        ownerUserId: ownerId,
        decision: "mitigate",
        mitigation: "Should not be written",
      }),
    });
    expect(invalid.status).toBe(400);
    const afterInvalid = await jsonRequest(`/changes/${changeAId}/impact`);
    await expect(afterInvalid.json()).resolves.toMatchObject(savedFreshBody);

    const duplicateSelection = await jsonRequest(`/changes/${changeAId}/impact`, {
      method: "PUT",
      body: JSON.stringify({
        expectedVersion: 2,
        affectedServiceIds: [service.id, service.id],
        ownerUserId: ownerId,
        decision: "monitor",
        mitigation: null,
      }),
    });
    expect(duplicateSelection.status).toBe(400);
    const afterDuplicate = await jsonRequest(`/changes/${changeAId}/impact`);
    await expect(afterDuplicate.json()).resolves.toMatchObject(savedFreshBody);

    const unmapped = await jsonRequest(`/services/${service.id}`, {
      method: "PUT",
      body: JSON.stringify({ name: "Impact candidate renamed", description: null, vendorIds: [] }),
    });
    expect(unmapped.status).toBe(200);
    const historicalImpact = await jsonRequest(`/changes/${changeAId}/impact`);
    await expect(historicalImpact.json()).resolves.toMatchObject({
      candidateServices: [expect.objectContaining({ id: service.id, name: "Impact candidate renamed", vendorIds: [] })],
      affectedServiceIds: [service.id],
    });

    const cleared = await jsonRequest(`/changes/${changeAId}/impact`, {
      method: "PUT",
      body: JSON.stringify({
        expectedVersion: 2,
        affectedServiceIds: [],
        ownerUserId: null,
        decision: null,
        mitigation: null,
      }),
    });
    expect(cleared.status).toBe(200);
    await expect(cleared.json()).resolves.toMatchObject({
      affectedServiceIds: [],
      ownerUserId: null,
      decision: null,
      mitigation: null,
      version: 3,
    });

    const decisionWithoutOwner = await jsonRequest(`/changes/${changeAId}/impact`, {
      method: "PUT",
      body: JSON.stringify({
        expectedVersion: 3,
        affectedServiceIds: [],
        ownerUserId: null,
        decision: "monitor",
        mitigation: null,
      }),
    });
    expect(decisionWithoutOwner.status).toBe(400);
    const afterRejectedDecision = await jsonRequest(`/changes/${changeAId}/impact`);
    await expect(afterRejectedDecision.json()).resolves.toMatchObject({
      affectedServiceIds: [],
      ownerUserId: null,
      decision: null,
      mitigation: null,
    });
    const finalHistory = await jsonRequest(`/changes/${changeAId}/impact/history`);
    await expect(finalHistory.json()).resolves.toMatchObject({ entries: [
      expect.objectContaining({
        version: 3,
        actorUserId: actorId,
        beforeState: expect.objectContaining({
          ownerUserId: ownerId,
          ownerDisplayName: "Owner",
          decision: "mitigate",
          mitigation: specialCharacterMitigation,
          affectedServices: [{ id: service.id, name: "Impact candidate renamed" }],
        }),
        afterState: {
          ownerUserId: null,
          ownerDisplayName: null,
          decision: null,
          mitigation: null,
          affectedServices: [],
          reviewStatus: "needs_review",
        },
      }),
      expect.objectContaining({
        version: 2,
        afterState: expect.objectContaining({ affectedServices: [{ id: service.id, name: "Impact candidate" }] }),
      }),
      expect.objectContaining({
        version: 1,
        afterState: expect.objectContaining({ affectedServices: [{ id: service.id, name: "Impact candidate" }] }),
      }),
    ], nextCursor: null, hasMore: false });
  });

  it("reads legacy snapshots and falls back to names and IDs within their workspace", async () => {
    const legacyChange = await insertChange(vendorAId, "Legacy owner snapshot change");
    const legacyOwnerId = `legacy-owner-${testId}`;
    await db.insert(vendorWatchMembersTable).values([
      { workspaceId: workspaceA, userId: legacyOwnerId, displayName: "Legacy owner", status: "suspended" },
      { workspaceId: workspaceB, userId: legacyOwnerId, displayName: "Foreign workspace owner", status: "active" },
    ]);
    const legacySnapshot = {
      ownerUserId: legacyOwnerId,
      decision: "monitor" as const,
      mitigation: null,
      affectedServices: [],
    };
    await db.insert(changeImpactHistoryTable).values({
      workspaceId: workspaceA,
      changeId: legacyChange.id,
      version: 1,
      actorUserId: actorId,
      actorDisplayName: "Actor",
      beforeState: legacySnapshot,
      afterState: legacySnapshot,
    });

    const legacyHistory = await jsonRequest(`/changes/${legacyChange.id}/impact/history`);
    expect(legacyHistory.status).toBe(200);
    await expect(legacyHistory.json()).resolves.toMatchObject({
      entries: [expect.objectContaining({
        afterState: expect.objectContaining({ ownerUserId: legacyOwnerId }),
      })],
    });
    const namedCsv = await jsonRequest(`/changes/${legacyChange.id}/impact/history.csv`);
    const namedRows = parseCsv((await namedCsv.text()).replace(/^\uFEFF/, ""));
    expect(namedRows[1]?.[4]).toBe("Legacy owner");
    expect(namedRows[1]?.[9]).toBe("Legacy owner");

    await db.delete(vendorWatchMembersTable).where(and(
      eq(vendorWatchMembersTable.workspaceId, workspaceA),
      eq(vendorWatchMembersTable.userId, legacyOwnerId),
    ));
    const removedOwnerCsv = await jsonRequest(`/changes/${legacyChange.id}/impact/history.csv`);
    const removedOwnerRows = parseCsv((await removedOwnerCsv.text()).replace(/^\uFEFF/, ""));
    expect(removedOwnerRows[1]?.[4]).toBe(legacyOwnerId);
    expect(removedOwnerRows[1]?.[9]).toBe(legacyOwnerId);
  });

  it("preserves formula-leading historical owner names and sanitizes CSV labels", async () => {
    const formulaChange = await insertChange(vendorAId, "Formula-leading owner history");
    const formulaOwnerId = `formula-owner-${testId}`;
    await db.insert(vendorWatchMembersTable).values({
      workspaceId: workspaceA,
      userId: formulaOwnerId,
      displayName: "Current owner name",
      status: "active",
    });

    const ownerLabels = [
      { before: "=Before equals", after: "+After plus" },
      { before: "-Before minus", after: "@After at" },
    ];
    const snapshot = (ownerDisplayName: string) => ({
      ownerUserId: formulaOwnerId,
      ownerDisplayName,
      decision: "monitor" as const,
      mitigation: null,
      affectedServices: [],
    });
    await db.insert(changeImpactHistoryTable).values(ownerLabels.map((labels, index) => ({
      workspaceId: workspaceA,
      changeId: formulaChange.id,
      version: index + 1,
      actorUserId: actorId,
      actorDisplayName: "Actor",
      beforeState: snapshot(labels.before),
      afterState: snapshot(labels.after),
    })));

    const historyResponse = await jsonRequest(`/changes/${formulaChange.id}/impact/history`);
    expect(historyResponse.status).toBe(200);
    const history = await historyResponse.json() as {
      entries: Array<{
        beforeState: { ownerDisplayName: string };
        afterState: { ownerDisplayName: string };
      }>;
    };
    expect(history.entries.map(({ beforeState, afterState }) => [
      beforeState.ownerDisplayName,
      afterState.ownerDisplayName,
    ])).toEqual([...ownerLabels].reverse().map(({ before, after }) => [before, after]));

    const csvResponse = await jsonRequest(`/changes/${formulaChange.id}/impact/history.csv`);
    expect(csvResponse.status).toBe(200);
    const rows = parseCsv((await csvResponse.text()).replace(/^\uFEFF/, ""));
    expect(rows.slice(1).map((row) => [row[4], row[9]])).toEqual([
      ["'=Before equals", "'+After plus"],
      ["'-Before minus", "'@After at"],
    ]);
  });

  it("keeps formula-like actor, mitigation, and service text inert in CSV exports", async () => {
    const formulaChange = await insertChange(vendorAId, "Formula-like impact history");
    const snapshot = (mitigation: string, serviceName: string) => ({
      ownerUserId: null,
      ownerDisplayName: null,
      decision: "mitigate" as const,
      mitigation,
      affectedServices: [{ id: 1, name: serviceName }],
    });
    await db.insert(changeImpactHistoryTable).values([
      {
        workspaceId: workspaceA,
        changeId: formulaChange.id,
        version: 1,
        actorUserId: actorId,
        actorDisplayName: " \t=1+1",
        beforeState: snapshot("\t=1+1", "-1+1"),
        afterState: snapshot('=HYPERLINK("https://example.com","Open")', "@SUM(1,1)"),
      },
      {
        workspaceId: workspaceA,
        changeId: formulaChange.id,
        version: 2,
        actorUserId: actorId,
        actorDisplayName: "Normal actor",
        beforeState: snapshot("Normal mitigation", "Normal service"),
        afterState: snapshot("Still normal", "Another normal service"),
      },
    ]);

    const response = await jsonRequest(`/changes/${formulaChange.id}/impact/history.csv`);
    expect(response.status).toBe(200);
    const rows = parseCsv((await response.text()).replace(/^\uFEFF/, ""));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual([
      "Actor", "Actor ID", "Timestamp", "Revision",
      "Before owner", "Before owner ID", "Before decision", "Before mitigation", "Before affected services",
      "After owner", "After owner ID", "After decision", "After mitigation", "After affected services",
      "Before review state", "After review state",
    ]);
    expect(rows[1]).toEqual([
      "' \t=1+1", actorId, expect.stringMatching(/Z$/), "1",
      "", "", "mitigate", "'\t=1+1", "'-1+1",
      "", "", "mitigate", "'=HYPERLINK(\"https://example.com\",\"Open\")", "'@SUM(1,1)",
      "", "",
    ]);
    expect(rows[2]?.[0]).toBe("Normal actor");
    expect(rows[2]?.[7]).toBe("Normal mitigation");
    expect(rows[2]?.[8]).toBe("Normal service");
    expect(rows[2]?.[12]).toBe("Still normal");
    expect(rows[2]?.[13]).toBe("Another normal service");
  });

  it("keeps legacy owner labels stable when a member is renamed between CSV pages", async () => {
    const change = await insertChange(vendorAId, "Owner rename during CSV export");
    const legacyOwnerId = `csv-legacy-owner-${testId}`;
    await db.insert(vendorWatchMembersTable).values({
      workspaceId: workspaceA,
      userId: legacyOwnerId,
      displayName: "Owner before rename",
      status: "active",
    });

    const streamingBarrier = `CSV owner rename barrier ${"x".repeat(4 * 1024 * 1024)}`;
    const revisionCount = 201;
    const snapshot = (ownerDisplayName: string | null = null) => ({
      ownerUserId: legacyOwnerId,
      ownerDisplayName,
      decision: "monitor" as const,
      mitigation: null,
      affectedServices: [],
    });
    await db.insert(changeImpactHistoryTable).values(
      Array.from({ length: revisionCount }, (_, index) => ({
        workspaceId: workspaceA,
        changeId: change.id,
        version: index + 1,
        actorUserId: actorId,
        actorDisplayName: index === 0 ? streamingBarrier : "Actor",
        beforeState: snapshot(index === 0 ? "Recorded owner name" : null),
        afterState: snapshot(index === 0 ? "Recorded owner name" : null),
      })),
    );

    const response = await jsonRequest(`/changes/${change.id}/impact/history.csv`);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let csv = "";
    while (!csv.includes("CSV owner rename barrier")) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      csv += decoder.decode(value, { stream: true });
    }

    await db.update(vendorWatchMembersTable).set({
      displayName: "Owner after rename",
    }).where(and(
      eq(vendorWatchMembersTable.workspaceId, workspaceA),
      eq(vendorWatchMembersTable.userId, legacyOwnerId),
    ));

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      csv += decoder.decode(value, { stream: true });
    }
    csv += decoder.decode();
    const rows = parseCsv(csv.replace(/^\uFEFF/, ""));
    expect(rows).toHaveLength(revisionCount + 1);
    expect(rows.slice(1).map((row) => [row[4], row[9]])).toEqual(
      Array.from({ length: revisionCount }, (_, index) => {
        const label = index === 0 ? "Recorded owner name" : "Owner before rename";
        return [label, label];
      }),
    );
  });

  it("keeps repeated revisions ordered across CSV page boundaries", async () => {
    const change = await insertChange(vendorAId, "Repeated revision CSV history");
    const rowCount = 201;
    const snapshot = {
      ownerUserId: null,
      ownerDisplayName: null,
      decision: null,
      mitigation: null,
      affectedServices: [],
    };
    const fixtureRows = Array.from({ length: rowCount }, (_, index) => ({
      revision: index < 199 ? index + 1 : 200,
      actor: `CSV row ${index + 1}`,
    }));
    const insertedRows = await db.insert(changeImpactHistoryTable).values(fixtureRows.map(({ revision, actor }) => ({
      workspaceId: workspaceA,
      changeId: change.id,
      version: revision,
      actorUserId: actorId,
      actorDisplayName: actor,
      beforeState: snapshot,
      afterState: snapshot,
    }))).returning({
      id: changeImpactHistoryTable.id,
      version: changeImpactHistoryTable.version,
      actorDisplayName: changeImpactHistoryTable.actorDisplayName,
    });
    const expectedRows = insertedRows.sort((left, right) =>
      left.version - right.version || left.id - right.id,
    );
    expect(expectedRows[199]?.version).toBe(expectedRows[200]?.version);
    expect(expectedRows[199]!.id).toBeLessThan(expectedRows[200]!.id);

    const response = await jsonRequest(`/changes/${change.id}/impact/history.csv`);
    expect(response.status).toBe(200);
    const rows = parseStandardCsv(await response.text(), {
      bom: true,
      relax_column_count: false,
      relax_quotes: false,
    }) as string[][];

    expect(rows).toHaveLength(rowCount + 1);
    expect(rows.slice(1).map((row) => [row[3], row[0]])).toEqual(expectedRows.map(({ version, actorDisplayName }) => [
      String(version),
      actorDisplayName!,
    ]));
  });

  it("paginates revision history newest-first with stable boundaries and workspace isolation", async () => {
    const change = await insertChange(vendorAId, "Paginated history change");
    const snapshot = {
      ownerUserId: null,
      decision: null,
      mitigation: null,
      affectedServices: [],
    };
    const createdAt = new Date("2026-09-01T10:00:00.000Z");
    await db.insert(changeImpactHistoryTable).values(
      Array.from({ length: 5 }, (_, index) => ({
        workspaceId: workspaceA,
        changeId: change.id,
        version: index + 1,
        actorUserId: actorId,
        actorDisplayName: "Actor",
        createdAt,
        beforeState: snapshot,
        afterState: snapshot,
      })),
    );
    await db.insert(changeImpactHistoryTable).values({
      workspaceId: workspaceB,
      changeId: change.id,
      version: 99,
      actorUserId: foreignOwnerId,
      actorDisplayName: "Foreign owner",
      createdAt,
      beforeState: snapshot,
      afterState: snapshot,
    });

    const firstResponse = await jsonRequest(`/changes/${change.id}/impact/history?limit=2`);
    expect(firstResponse.status).toBe(200);
    const firstPage = await firstResponse.json() as {
      entries: { id: number; version: number }[];
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(firstPage).toMatchObject({
      entries: [expect.objectContaining({ version: 5 }), expect.objectContaining({ version: 4 })],
      hasMore: true,
    });
    expect(firstPage.nextCursor).toBe(`${firstPage.entries[1]!.version}:${firstPage.entries[1]!.id}`);
    await db.insert(changeImpactHistoryTable).values({
      workspaceId: workspaceA,
      changeId: change.id,
      version: 6,
      actorUserId: actorId,
      actorDisplayName: "Actor",
      createdAt,
      beforeState: snapshot,
      afterState: snapshot,
    });

    const secondResponse = await jsonRequest(`/changes/${change.id}/impact/history?cursor=${firstPage.nextCursor}&limit=2`);
    const secondPage = await secondResponse.json() as typeof firstPage;
    expect(secondPage).toMatchObject({
      entries: [expect.objectContaining({ version: 3 }), expect.objectContaining({ version: 2 })],
      hasMore: true,
    });
    expect(secondPage.nextCursor).toBe(`${secondPage.entries[1]!.version}:${secondPage.entries[1]!.id}`);

    const lastResponse = await jsonRequest(`/changes/${change.id}/impact/history?cursor=${secondPage.nextCursor}&limit=2`);
    const lastPage = await lastResponse.json() as typeof firstPage;
    expect(lastPage).toEqual({
      entries: [expect.objectContaining({ version: 1 })],
      nextCursor: null,
      hasMore: false,
    });
    const lastCursor = `${lastPage.entries[0]!.version}:${lastPage.entries[0]!.id}`;
    const emptyBoundary = await jsonRequest(`/changes/${change.id}/impact/history?cursor=${lastCursor}&limit=2`);
    await expect(emptyBoundary.json()).resolves.toEqual({ entries: [], nextCursor: null, hasMore: false });

    expect((await jsonRequest(`/changes/${change.id}/impact/history?limit=101`)).status).toBe(400);
    expect((await jsonRequest(`/changes/${change.id}/impact/history?cursor=invalid`)).status).toBe(400);
    expect((await jsonRequest(`/changes/${changeBId}/impact/history?cursor=4:4&limit=2`)).status).toBe(404);
  });

  it("returns every repeated-revision history row exactly once across JSON page boundaries", async () => {
    const change = await insertChange(vendorAId, "Repeated revision JSON history");
    const snapshot = {
      ownerUserId: null,
      decision: null,
      mitigation: null,
      affectedServices: [],
    };
    const insertedRows = await db.insert(changeImpactHistoryTable).values([
      { version: 10, actorDisplayName: "Revision ten" },
      { version: 9, actorDisplayName: "Revision nine A" },
      { version: 9, actorDisplayName: "Revision nine B" },
      { version: 9, actorDisplayName: "Revision nine C" },
      { version: 8, actorDisplayName: "Revision eight" },
    ].map(({ version, actorDisplayName }) => ({
      workspaceId: workspaceA,
      changeId: change.id,
      version,
      actorUserId: actorId,
      actorDisplayName,
      beforeState: snapshot,
      afterState: snapshot,
    }))).returning({
      id: changeImpactHistoryTable.id,
      version: changeImpactHistoryTable.version,
    });
    const expectedRows = [...insertedRows].sort((left, right) =>
      right.version - left.version || right.id - left.id,
    );
    expect(expectedRows[1]!.version).toBe(expectedRows[2]!.version);

    const collected: { id: number; version: number }[] = [];
    let cursor: string | null = null;
    let hasMore = true;
    while (hasMore) {
      const query = new URLSearchParams({ limit: "2" });
      if (cursor !== null) query.set("cursor", cursor);
      const response = await jsonRequest(`/changes/${change.id}/impact/history?${query}`);
      expect(response.status).toBe(200);
      const page = await response.json() as {
        entries: { id: number; version: number }[];
        nextCursor: string | null;
        hasMore: boolean;
      };
      collected.push(...page.entries.map(({ id, version }) => ({ id, version })));
      cursor = page.nextCursor;
      hasMore = page.hasMore;
    }

    expect(collected).toEqual(expectedRows);
    expect(new Set(collected.map(({ id }) => id)).size).toBe(expectedRows.length);
  });

  it("streams large CSV history to a slow reader without truncating or reordering rows", async () => {
    const change = await insertChange(vendorAId, "Concurrent CSV history");
    const snapshot = {
      ownerUserId: null,
      decision: null,
      mitigation: null,
      affectedServices: [],
    };
    const revisionCount = 450;
    // Keep the CSV inside its first page while the concurrent save completes.
    const streamingBarrier = `CSV streaming barrier ${"x".repeat(4 * 1024 * 1024)}`;
    const firstPageBoundaryActor = 'First-page boundary, with a "quote"\nand line break';
    const secondPageBoundaryActor = 'Second-page boundary, with a "quote"\nand line break';
    await db.insert(changeImpactHistoryTable).values(
      Array.from({ length: revisionCount }, (_, index) => ({
        workspaceId: workspaceA,
        changeId: change.id,
        version: index + 1,
        actorUserId: actorId,
        actorDisplayName: index === 0
          ? streamingBarrier
          : index === 199
            ? firstPageBoundaryActor
            : index === 200
              ? secondPageBoundaryActor
              : index === 201
                ? "=1+1"
                : "History actor",
        beforeState: snapshot,
        afterState: snapshot,
      })),
    );
    await db.insert(changeImpactHistoryTable).values({
      workspaceId: workspaceB,
      changeId: change.id,
      version: revisionCount + 1,
      actorUserId: foreignOwnerId,
      actorDisplayName: "Foreign workspace row",
      beforeState: snapshot,
      afterState: snapshot,
    });
    await db.insert(changeImpactsTable).values({
      workspaceId: workspaceA,
      changeId: change.id,
      ownerUserId: null,
      decision: "monitor",
      mitigation: null,
      version: revisionCount,
      updatedAt: new Date(),
      updatedBy: actorId,
    });

    const response = await jsonRequest(`/changes/${change.id}/impact/history.csv`);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let csv = "";
    while (!csv.includes("CSV streaming barrier")) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      csv += decoder.decode(value, { stream: true });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const savedRevision = await jsonRequest(`/changes/${change.id}/impact`, {
      method: "PUT",
      body: JSON.stringify({
        expectedVersion: revisionCount,
        affectedServiceIds: [],
        ownerUserId: null,
        decision: null,
        mitigation: null,
      }),
    });
    const savedRevisionStatus = savedRevision.status;
    const savedRevisionBody = await savedRevision.json();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      csv += decoder.decode(value, { stream: true });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    csv += decoder.decode();
    const csvRows = parseStandardCsv(csv, {
      bom: true,
      relax_column_count: false,
      relax_quotes: false,
      skip_records_with_error: false,
    }) as string[][];
    expect(savedRevisionStatus).toBe(200);
    expect(savedRevisionBody).toMatchObject({ version: revisionCount + 1 });
    expect(csvRows[0]).toEqual([
      "Actor", "Actor ID", "Timestamp", "Revision",
      "Before owner", "Before owner ID", "Before decision", "Before mitigation", "Before affected services",
      "After owner", "After owner ID", "After decision", "After mitigation", "After affected services",
      "Before review state", "After review state",
    ]);
    expect(csvRows.every((row) => row.length === 16)).toBe(true);
    expect(csvRows).toHaveLength(revisionCount + 1);
    expect(csvRows.slice(1).map((row) => Number(row[3]))).toEqual(
      Array.from({ length: revisionCount }, (_, index) => index + 1),
    );
    expect(csvRows[200]?.[0]).toBe(firstPageBoundaryActor);
    expect(csvRows[200]?.[3]).toBe("200");
    expect(csvRows[201]?.[0]).toBe(secondPageBoundaryActor);
    expect(csvRows[201]?.[3]).toBe("201");
    expect(csvRows[202]?.[0]).toBe("'=1+1");
    expect(csvRows.some((row) => row.includes("Foreign workspace row"))).toBe(false);
  });

  it("stops CSV processing when the client disconnects during a pending history-page query", async () => {
    const change = await insertChange(vendorAId, "Cancelled CSV query");
    const snapshot = {
      ownerUserId: ownerId,
      decision: null,
      mitigation: null,
      affectedServices: [],
    };
    await db.insert(changeImpactHistoryTable).values(
      Array.from({ length: 201 }, (_, index) => ({
        workspaceId: workspaceA,
        changeId: change.id,
        version: index + 1,
        actorUserId: actorId,
        actorDisplayName: "History actor",
        beforeState: snapshot,
        afterState: snapshot,
      })),
    );

    let resolvePageQueryStarted!: () => void;
    const pageQueryStarted = new Promise<void>((resolve) => {
      resolvePageQueryStarted = resolve;
    });
    let releasePageQuery!: () => void;
    const pageQueryGate = new Promise<void>((resolve) => {
      releasePageQuery = resolve;
    });
    let resolvePageQuerySettled!: () => void;
    const pageQuerySettled = new Promise<void>((resolve) => {
      resolvePageQuerySettled = resolve;
    });
    let resolveRequestClosed!: () => void;
    const requestClosed = new Promise<void>((resolve) => {
      resolveRequestClosed = resolve;
    });
    let resolveServerSocketClosed!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      resolveServerSocketClosed = resolve;
    });
    let rejectRequestError!: (error: Error) => void;
    const requestError = new Promise<never>((_resolve, reject) => {
      rejectRequestError = reject;
    });

    let pageQueryCount = 0;
    let ownerLabelLookupCount = 0;
    const originalQuery = pool.query.bind(pool);
    const querySpy = vi.spyOn(pool, "query").mockImplementation((...args) => {
      const query = args[0] as string | { text?: string };
      const text = typeof query === "string" ? query : (query.text ?? "");
      const isHistoryPageQuery =
        /^select\b/i.test(text.trim()) &&
        text.includes('"change_impact_history"') &&
        /order by "change_impact_history"\."version", "change_impact_history"\."id"/i.test(
          text,
        );

      if (isHistoryPageQuery) {
        pageQueryCount++;
        if (pageQueryCount === 1) {
          resolvePageQueryStarted();
          const pendingQuery = pageQueryGate.then(() =>
            Reflect.apply(originalQuery, pool, args) as ReturnType<
              typeof pool.query
            >
          );
          void pendingQuery.then(resolvePageQuerySettled, resolvePageQuerySettled);
          return pendingQuery as ReturnType<typeof pool.query>;
        }
      }
      if (
        text.includes('"vendor_watch_members"') &&
        text.includes('"vendor_watch_members"."display_name"') &&
        /"vendor_watch_members"\."user_id"\s+in\s*\(/i.test(text)
      ) {
        ownerLabelLookupCount++;
      }
      return Reflect.apply(originalQuery, pool, args) as ReturnType<
        typeof pool.query
      >;
    });

    let request: ClientRequest | undefined;
    let disconnectRequested = false;
    server.once("request", (incoming) => {
      incoming.socket.once("close", resolveServerSocketClosed);
    });

    try {
      request = httpGet(
        `${baseUrl}/api/changes/${change.id}/impact/history.csv`,
        { headers: authHeaders() },
      );
      request.once("close", resolveRequestClosed);
      request.on("error", (error) => {
        if (!disconnectRequested) rejectRequestError(error);
      });

      await Promise.race([pageQueryStarted, requestError]);
      expect(pageQueryCount).toBe(1);

      disconnectRequested = true;
      request.destroy();
      await Promise.all([requestClosed, serverSocketClosed]);

      releasePageQuery();
      await pageQuerySettled;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(pageQueryCount).toBe(1);
      expect(ownerLabelLookupCount).toBe(0);
    } finally {
      disconnectRequested = true;
      request?.destroy();
      releasePageQuery();
      if (pageQueryCount > 0) await pageQuerySettled;
      if (request) await Promise.all([requestClosed, serverSocketClosed]);
      querySpy.mockRestore();
    }
  });

  it("stops CSV processing when the client disconnects during a pending owner-label lookup", async () => {
    const change = await insertChange(vendorAId, "Cancelled CSV owner lookup");
    const snapshot = {
      ownerUserId: ownerId,
      decision: null,
      mitigation: null,
      affectedServices: [],
    };
    await db.insert(changeImpactHistoryTable).values(
      Array.from({ length: 201 }, (_, index) => ({
        workspaceId: workspaceA,
        changeId: change.id,
        version: index + 1,
        actorUserId: actorId,
        actorDisplayName: "History actor",
        beforeState: snapshot,
        afterState: snapshot,
      })),
    );

    let resolveOwnerLookupStarted!: () => void;
    const ownerLookupStarted = new Promise<void>((resolve) => {
      resolveOwnerLookupStarted = resolve;
    });
    let releaseOwnerLookup!: () => void;
    const ownerLookupGate = new Promise<void>((resolve) => {
      releaseOwnerLookup = resolve;
    });
    let resolveOwnerLookupSettled!: () => void;
    const ownerLookupSettled = new Promise<void>((resolve) => {
      resolveOwnerLookupSettled = resolve;
    });
    let resolveRequestClosed!: () => void;
    const requestClosed = new Promise<void>((resolve) => {
      resolveRequestClosed = resolve;
    });
    let resolveServerSocketClosed!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      resolveServerSocketClosed = resolve;
    });
    let rejectRequestError!: (error: Error) => void;
    const requestError = new Promise<never>((_resolve, reject) => {
      rejectRequestError = reject;
    });

    let pageQueryCount = 0;
    let ownerLabelLookupCount = 0;
    let rowWriteCount = 0;
    const originalQuery = pool.query.bind(pool);
    const querySpy = vi.spyOn(pool, "query").mockImplementation((...args) => {
      const query = args[0] as string | { text?: string };
      const text = typeof query === "string" ? query : (query.text ?? "");
      const isHistoryPageQuery =
        /^select\b/i.test(text.trim()) &&
        text.includes('"change_impact_history"') &&
        /order by "change_impact_history"\."version", "change_impact_history"\."id"/i.test(
          text,
        );
      const isOwnerLabelLookup =
        /^select\b/i.test(text.trim()) &&
        text.includes('"vendor_watch_members"') &&
        text.includes('"display_name"') &&
        /"user_id"\s+in\s*\(/i.test(text);

      if (isHistoryPageQuery) pageQueryCount++;
      if (isOwnerLabelLookup) {
        ownerLabelLookupCount++;
        if (ownerLabelLookupCount === 1) {
          resolveOwnerLookupStarted();
          const pendingQuery = ownerLookupGate.then(() =>
            Reflect.apply(originalQuery, pool, args) as ReturnType<
              typeof pool.query
            >
          );
          void pendingQuery.then(resolveOwnerLookupSettled, resolveOwnerLookupSettled);
          return pendingQuery as ReturnType<typeof pool.query>;
        }
      }
      return Reflect.apply(originalQuery, pool, args) as ReturnType<
        typeof pool.query
      >;
    });

    let request: ClientRequest | undefined;
    let disconnectRequested = false;
    server.once("request", (incoming, outgoing) => {
      incoming.socket.once("close", resolveServerSocketClosed);
      const originalWrite = outgoing.write.bind(outgoing);
      outgoing.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
        const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
        if (text.startsWith("\r\n")) rowWriteCount++;
        return Reflect.apply(originalWrite, outgoing, [chunk, ...args]) as ReturnType<
          typeof outgoing.write
        >;
      }) as typeof outgoing.write;
    });

    try {
      request = httpGet(
        `${baseUrl}/api/changes/${change.id}/impact/history.csv`,
        { headers: authHeaders() },
      );
      request.once("close", resolveRequestClosed);
      request.on("error", (error) => {
        if (!disconnectRequested) rejectRequestError(error);
      });
      request.once("response", (response) => {
        if (response.statusCode !== 200) {
          rejectRequestError(new Error(`CSV download returned ${response.statusCode}`));
          response.resume();
        }
      });

      await Promise.race([ownerLookupStarted, requestError]);
      expect(pageQueryCount).toBe(1);
      expect(ownerLabelLookupCount).toBe(1);

      disconnectRequested = true;
      request.destroy();
      await Promise.all([requestClosed, serverSocketClosed]);

      releaseOwnerLookup();
      await ownerLookupSettled;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(rowWriteCount).toBe(0);
      expect(pageQueryCount).toBe(1);
      expect(ownerLabelLookupCount).toBe(1);
    } finally {
      disconnectRequested = true;
      request?.destroy();
      releaseOwnerLookup();
      if (ownerLabelLookupCount > 0) await ownerLookupSettled;
      if (request) await Promise.all([requestClosed, serverSocketClosed]);
      querySpy.mockRestore();
    }
  });

  it("stops fetching CSV history pages after the client disconnects", async () => {
    const change = await insertChange(vendorAId, "Cancelled CSV history");
    const snapshot = {
      ownerUserId: null,
      decision: null,
      mitigation: null,
      affectedServices: [],
    };
    const revisionCount = 450;
    const disconnectBarrier = `CSV disconnect barrier ${"x".repeat(4 * 1024 * 1024)}`;
    await db.insert(changeImpactHistoryTable).values(
      Array.from({ length: revisionCount }, (_, index) => ({
        workspaceId: workspaceA,
        changeId: change.id,
        version: index + 1,
        actorUserId: actorId,
        actorDisplayName: index === 0 ? disconnectBarrier : "History actor",
        beforeState: snapshot,
        afterState: snapshot,
      })),
    );

    const historySelects: string[] = [];
    const originalQuery = pool.query.bind(pool);
    const querySpy = vi.spyOn(pool, "query").mockImplementation((...args) => {
      const query = args[0] as string | { text?: string };
      const text = typeof query === "string" ? query : (query.text ?? "");
      if (
        /^select\b/i.test(text.trim()) &&
        text.includes('"change_impact_history"')
      ) {
        historySelects.push(text);
      }
      return Reflect.apply(originalQuery, pool, args) as ReturnType<
        typeof pool.query
      >;
    });

    try {
      const serverSocketClosed = new Promise<void>((resolve) => {
        server.once("request", (incoming) => incoming.socket.once("close", resolve));
      });
      await new Promise<void>((resolve, reject) => {
        let disconnected = false;
        const request = httpGet(
          `${baseUrl}/api/changes/${change.id}/impact/history.csv`,
          { headers: authHeaders() },
        );
        request.on("error", (error) => {
          if (!disconnected) reject(error);
        });
        request.once("response", (response) => {
          if (response.statusCode !== 200) {
            reject(new Error(`CSV download returned ${response.statusCode}`));
            return;
          }
          let received = "";
          response.on("data", (chunk: Buffer) => {
            received += chunk.toString();
            if (received.includes("CSV disconnect barrier")) {
              disconnected = true;
              response.pause();
              request.destroy();
            }
          });
          response.once("end", () => {
            if (!disconnected) {
              reject(new Error("CSV download completed instead of being cancelled"));
            }
          });
          response.once("close", () => {
            if (disconnected) resolve();
            else {
              reject(new Error("CSV response closed before the disconnect barrier"));
            }
          });
        });
      });
      await serverSocketClosed;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(historySelects).toHaveLength(2);
      expect(
        historySelects.some((text) =>
          /order by "change_impact_history"\."version", "change_impact_history"\."id"/i.test(
            text,
          ),
        ),
      ).toBe(true);
    } finally {
      querySpy.mockRestore();
    }
  });

  it("closes partial CSV downloads when the second history-page query fails", async () => {
    const change = await insertChange(vendorAId, "Failed CSV history query");
    const snapshot = {
      ownerUserId: ownerId,
      decision: null,
      mitigation: null,
      affectedServices: [],
    };
    await db.insert(changeImpactHistoryTable).values(
      Array.from({ length: 201 }, (_, index) => ({
        workspaceId: workspaceA,
        changeId: change.id,
        version: index + 1,
        actorUserId: actorId,
        actorDisplayName: index === 199 ? "CSV first page streamed barrier" : "History actor",
        beforeState: snapshot,
        afterState: snapshot,
      })),
    );

    let resolvePageQueryStarted!: () => void;
    const pageQueryStarted = new Promise<void>((resolve) => {
      resolvePageQueryStarted = resolve;
    });
    let rejectPageQuery!: (error: Error) => void;
    const pageQueryGate = new Promise<never>((_resolve, reject) => {
      rejectPageQuery = reject;
    });
    let resolvePageQuerySettled!: () => void;
    const pageQuerySettled = new Promise<void>((resolve) => {
      resolvePageQuerySettled = resolve;
    });
    let resolveResponseClosed!: () => void;
    const responseClosed = new Promise<void>((resolve) => {
      resolveResponseClosed = resolve;
    });
    let resolveServerSocketClosed!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      resolveServerSocketClosed = resolve;
    });
    let rejectRequestError!: (error: Error) => void;
    const requestError = new Promise<never>((_resolve, reject) => {
      rejectRequestError = reject;
    });
    let pageQueryCount = 0;
    let rowWriteCount = 0;
    let queryFailureTriggered = false;
    const originalQuery = pool.query.bind(pool);
    const querySpy = vi.spyOn(pool, "query").mockImplementation((...args) => {
      const query = args[0] as string | { text?: string };
      const text = typeof query === "string" ? query : (query.text ?? "");
      const isHistoryPageQuery =
        /^select\b/i.test(text.trim()) &&
        text.includes('"change_impact_history"') &&
        /order by "change_impact_history"\."version", "change_impact_history"\."id"/i.test(
          text,
        );

      if (isHistoryPageQuery) {
        pageQueryCount++;
        if (pageQueryCount === 2) {
          resolvePageQueryStarted();
          void pageQueryGate.then(resolvePageQuerySettled, resolvePageQuerySettled);
          return pageQueryGate as ReturnType<typeof pool.query>;
        }
      }
      return Reflect.apply(originalQuery, pool, args) as ReturnType<
        typeof pool.query
      >;
    });

    let request: ClientRequest | undefined;
    let responseEnded = false;
    let received = "";
    let resolveFirstPageRowsReceived!: () => void;
    const firstPageRowsReceived = new Promise<void>((resolve) => {
      resolveFirstPageRowsReceived = resolve;
    });
    server.once("request", (incoming, outgoing) => {
      incoming.socket.once("close", resolveServerSocketClosed);
      const originalWrite = outgoing.write.bind(outgoing);
      outgoing.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
        const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
        if (text.startsWith("\r\n")) rowWriteCount++;
        return Reflect.apply(originalWrite, outgoing, [chunk, ...args]) as ReturnType<
          typeof outgoing.write
        >;
      }) as typeof outgoing.write;
    });

    try {
      request = httpGet(
        `${baseUrl}/api/changes/${change.id}/impact/history.csv`,
        { headers: authHeaders() },
      );
      request.on("error", (error) => {
        if (!queryFailureTriggered) rejectRequestError(error);
      });
      const responsePromise = new Promise<IncomingMessage>((resolve) => {
        request!.once("response", resolve);
      });
      const response = await Promise.race([responsePromise, requestError]);
      expect(response.statusCode).toBe(200);
      response.on("data", (chunk: Buffer) => {
        received += chunk.toString();
        if (received.includes("CSV first page streamed barrier")) {
          resolveFirstPageRowsReceived();
        }
      });
      response.once("end", () => {
        responseEnded = true;
      });
      response.once("close", resolveResponseClosed);

      await Promise.all([
        Promise.race([pageQueryStarted, requestError]),
        Promise.race([firstPageRowsReceived, requestError]),
      ]);
      expect(received).toContain('"Actor","Actor ID"');
      expect(received).toContain("CSV first page streamed barrier");
      expect(pageQueryCount).toBe(2);
      expect(rowWriteCount).toBe(200);

      queryFailureTriggered = true;
      rejectPageQuery(new Error("controlled history page failure"));
      await Promise.all([responseClosed, serverSocketClosed]);
      await pageQuerySettled;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(responseEnded).toBe(false);
      expect(received.endsWith("\r\n")).toBe(false);
      expect(pageQueryCount).toBe(2);
      expect(rowWriteCount).toBe(200);
    } finally {
      queryFailureTriggered = true;
      request?.destroy();
      rejectPageQuery(new Error("release controlled history page query"));
      if (pageQueryCount > 1) await pageQuerySettled;
      querySpy.mockRestore();
    }
  });

  it("closes CSV downloads without rows when the owner-name query fails", async () => {
    const change = await insertChange(vendorAId, "Failed CSV owner-name query");
    const snapshot = {
      ownerUserId: ownerId,
      decision: null,
      mitigation: null,
      affectedServices: [],
    };
    await db.insert(changeImpactHistoryTable).values(
      Array.from({ length: 201 }, (_, index) => ({
        workspaceId: workspaceA,
        changeId: change.id,
        version: index + 1,
        actorUserId: actorId,
        actorDisplayName: "History actor",
        beforeState: snapshot,
        afterState: snapshot,
      })),
    );

    let resolveOwnerLookupStarted!: () => void;
    const ownerLookupStarted = new Promise<void>((resolve) => {
      resolveOwnerLookupStarted = resolve;
    });
    let rejectOwnerLookup!: (error: Error) => void;
    const ownerLookupGate = new Promise<never>((_resolve, reject) => {
      rejectOwnerLookup = reject;
    });
    let resolveOwnerLookupSettled!: () => void;
    const ownerLookupSettled = new Promise<void>((resolve) => {
      resolveOwnerLookupSettled = resolve;
    });
    let resolveResponseClosed!: () => void;
    const responseClosed = new Promise<void>((resolve) => {
      resolveResponseClosed = resolve;
    });
    let resolveServerSocketClosed!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      resolveServerSocketClosed = resolve;
    });
    let rejectRequestError!: (error: Error) => void;
    const requestError = new Promise<never>((_resolve, reject) => {
      rejectRequestError = reject;
    });
    let resolveHeaderReceived!: () => void;
    const headerReceived = new Promise<void>((resolve) => {
      resolveHeaderReceived = resolve;
    });

    let pageQueryCount = 0;
    let ownerLookupCount = 0;
    let rowWriteCount = 0;
    let lookupFailureTriggered = false;
    let responseEnded = false;
    let received = "";
    const originalQuery = pool.query.bind(pool);
    const querySpy = vi.spyOn(pool, "query").mockImplementation((...args) => {
      const query = args[0] as string | { text?: string };
      const text = typeof query === "string" ? query : (query.text ?? "");
      const isHistoryPageQuery =
        /^select\b/i.test(text.trim()) &&
        text.includes('"change_impact_history"') &&
        /order by "change_impact_history"\."version", "change_impact_history"\."id"/i.test(
          text,
        );
      const isOwnerNameQuery =
        /^select\b/i.test(text.trim()) &&
        text.includes('"vendor_watch_members"') &&
        text.includes('"display_name"') &&
        /"user_id"\s+in\s*\(/i.test(text);

      if (isHistoryPageQuery) pageQueryCount++;
      if (isOwnerNameQuery) {
        ownerLookupCount++;
        resolveOwnerLookupStarted();
        void ownerLookupGate.then(
          () => undefined,
          () => resolveOwnerLookupSettled(),
        );
        return ownerLookupGate as ReturnType<typeof pool.query>;
      }
      return Reflect.apply(originalQuery, pool, args) as ReturnType<
        typeof pool.query
      >;
    });

    let request: ClientRequest | undefined;
    server.once("request", (incoming, outgoing) => {
      incoming.socket.once("close", resolveServerSocketClosed);
      const originalWrite = outgoing.write.bind(outgoing);
      outgoing.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
        const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
        if (text.startsWith("\r\n")) rowWriteCount++;
        return Reflect.apply(originalWrite, outgoing, [chunk, ...args]) as ReturnType<
          typeof outgoing.write
        >;
      }) as typeof outgoing.write;
    });

    try {
      request = httpGet(
        `${baseUrl}/api/changes/${change.id}/impact/history.csv`,
        { headers: authHeaders() },
      );
      request.on("error", (error) => {
        if (!lookupFailureTriggered) rejectRequestError(error);
      });
      const responsePromise = new Promise<IncomingMessage>((resolve) => {
        request!.once("response", resolve);
      });
      const response = await Promise.race([responsePromise, requestError]);
      expect(response.statusCode).toBe(200);
      response.on("data", (chunk: Buffer) => {
        received += chunk.toString();
        if (received.includes('"Actor","Actor ID"')) resolveHeaderReceived();
      });
      response.once("end", () => {
        responseEnded = true;
      });
      response.once("close", resolveResponseClosed);

      await Promise.all([
        Promise.race([ownerLookupStarted, requestError]),
        Promise.race([headerReceived, requestError]),
      ]);
      expect(pageQueryCount).toBe(1);
      expect(ownerLookupCount).toBe(1);

      lookupFailureTriggered = true;
      rejectOwnerLookup(new Error("controlled owner-name lookup failure"));
      await Promise.all([responseClosed, serverSocketClosed, ownerLookupSettled]);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(responseEnded).toBe(false);
      expect(received).toContain('"Actor","Actor ID"');
      expect(received).not.toContain("History actor");
      expect(received.endsWith("\r\n")).toBe(false);
      expect(pageQueryCount).toBe(1);
      expect(ownerLookupCount).toBe(1);
      expect(rowWriteCount).toBe(0);
    } finally {
      lookupFailureTriggered = true;
      request?.destroy();
      rejectOwnerLookup(new Error("release controlled owner-name query"));
      if (ownerLookupCount > 0) await ownerLookupSettled;
      if (request) await Promise.all([responseClosed, serverSocketClosed]);
      querySpy.mockRestore();
    }
  });

  it("closes partial CSV downloads when the second-page owner-name query fails", async () => {
    const change = await insertChange(vendorAId, "Failed second-page CSV owner lookup");
    const nextOwnerId = `second-page-owner-${testId}`;
    const snapshot = (userId: string) => ({
      ownerUserId: userId,
      decision: null,
      mitigation: null,
      affectedServices: [],
    });
    await db.insert(changeImpactHistoryTable).values(
      Array.from({ length: 201 }, (_, index) => ({
        workspaceId: workspaceA,
        changeId: change.id,
        version: index + 1,
        actorUserId: actorId,
        actorDisplayName: index === 199
          ? "CSV first page streamed barrier"
          : index === 200
            ? "CSV failing second-page row"
            : "History actor",
        beforeState: snapshot(index === 200 ? nextOwnerId : ownerId),
        afterState: snapshot(index === 200 ? nextOwnerId : ownerId),
      })),
    );

    let resolveOwnerLookupStarted!: () => void;
    const ownerLookupStarted = new Promise<void>((resolve) => {
      resolveOwnerLookupStarted = resolve;
    });
    let rejectOwnerLookup!: (error: Error) => void;
    const ownerLookupGate = new Promise<never>((_resolve, reject) => {
      rejectOwnerLookup = reject;
    });
    let resolveOwnerLookupSettled!: () => void;
    const ownerLookupSettled = new Promise<void>((resolve) => {
      resolveOwnerLookupSettled = resolve;
    });
    let resolveResponseClosed!: () => void;
    const responseClosed = new Promise<void>((resolve) => {
      resolveResponseClosed = resolve;
    });
    let resolveServerSocketClosed!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      resolveServerSocketClosed = resolve;
    });
    let rejectRequestError!: (error: Error) => void;
    const requestError = new Promise<never>((_resolve, reject) => {
      rejectRequestError = reject;
    });
    let resolveFirstPageRowsReceived!: () => void;
    const firstPageRowsReceived = new Promise<void>((resolve) => {
      resolveFirstPageRowsReceived = resolve;
    });

    let pageQueryCount = 0;
    let ownerLookupCount = 0;
    let rowWriteCount = 0;
    let lookupFailureTriggered = false;
    let responseEnded = false;
    let received = "";
    const originalQuery = pool.query.bind(pool);
    const querySpy = vi.spyOn(pool, "query").mockImplementation((...args) => {
      const query = args[0] as string | { text?: string };
      const text = typeof query === "string" ? query : (query.text ?? "");
      const isHistoryPageQuery =
        /^select\b/i.test(text.trim()) &&
        text.includes('"change_impact_history"') &&
        /order by "change_impact_history"\."version", "change_impact_history"\."id"/i.test(
          text,
        );
      const isOwnerNameQuery =
        /^select\b/i.test(text.trim()) &&
        text.includes('"vendor_watch_members"') &&
        text.includes('"display_name"') &&
        /"user_id"\s+in\s*\(/i.test(text);

      if (isHistoryPageQuery) pageQueryCount++;
      if (isOwnerNameQuery) {
        ownerLookupCount++;
        if (ownerLookupCount === 2) {
          resolveOwnerLookupStarted();
          void ownerLookupGate.then(
            () => undefined,
            () => resolveOwnerLookupSettled(),
          );
          return ownerLookupGate as ReturnType<typeof pool.query>;
        }
      }
      return Reflect.apply(originalQuery, pool, args) as ReturnType<
        typeof pool.query
      >;
    });

    let request: ClientRequest | undefined;
    server.once("request", (incoming, outgoing) => {
      incoming.socket.once("close", resolveServerSocketClosed);
      const originalWrite = outgoing.write.bind(outgoing);
      outgoing.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
        const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
        if (text.startsWith("\r\n")) rowWriteCount++;
        return Reflect.apply(originalWrite, outgoing, [chunk, ...args]) as ReturnType<
          typeof outgoing.write
        >;
      }) as typeof outgoing.write;
    });

    try {
      request = httpGet(
        `${baseUrl}/api/changes/${change.id}/impact/history.csv`,
        { headers: authHeaders() },
      );
      request.on("error", (error) => {
        if (!lookupFailureTriggered) rejectRequestError(error);
      });
      const responsePromise = new Promise<IncomingMessage>((resolve) => {
        request!.once("response", resolve);
      });
      const response = await Promise.race([responsePromise, requestError]);
      expect(response.statusCode).toBe(200);
      response.on("data", (chunk: Buffer) => {
        received += chunk.toString();
        if (received.includes("CSV first page streamed barrier")) {
          resolveFirstPageRowsReceived();
        }
      });
      response.once("end", () => {
        responseEnded = true;
      });
      response.once("close", resolveResponseClosed);

      await Promise.all([
        Promise.race([ownerLookupStarted, requestError]),
        Promise.race([firstPageRowsReceived, requestError]),
      ]);
      expect(received).toContain('"Actor","Actor ID"');
      expect(received).toContain("CSV first page streamed barrier");
      expect(pageQueryCount).toBe(2);
      expect(ownerLookupCount).toBe(2);
      expect(rowWriteCount).toBe(200);

      lookupFailureTriggered = true;
      rejectOwnerLookup(new Error("controlled second-page owner-name lookup failure"));
      await Promise.all([responseClosed, serverSocketClosed, ownerLookupSettled]);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(responseEnded).toBe(false);
      expect(received).not.toContain("CSV failing second-page row");
      expect(received.endsWith("\r\n")).toBe(false);
      expect(pageQueryCount).toBe(2);
      expect(ownerLookupCount).toBe(2);
      expect(rowWriteCount).toBe(200);
    } finally {
      lookupFailureTriggered = true;
      request?.destroy();
      rejectOwnerLookup(new Error("release controlled second-page owner-name query"));
      if (ownerLookupCount > 1) await ownerLookupSettled;
      if (request) await Promise.all([responseClosed, serverSocketClosed]);
      querySpy.mockRestore();
    }
  });
});