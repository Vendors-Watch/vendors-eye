import { and, desc, eq, gte, gt, inArray, lt, lte, or, sql } from "drizzle-orm";
import { Router, type IRouter } from "express";
import {
  changeImpactHistoryTable,
  changeImpactsTable,
  type ChangeImpactSnapshot,
  db,
  impactedServicesTable,
  serviceVendorDependenciesTable,
  serviceModelLifecycleReviewsTable,
  servicesTable,
  vendorWatchMembersTable,
  vendorsTable,
  changesTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
} from "@workspace/db";
import {
  CreateServiceBody,
  CreateServiceResponse,
  GetChangeImpactParams,
  GetChangeImpactHistoryParams,
  GetChangeImpactHistoryQueryParams,
  GetChangeImpactHistoryResponse,
  GetChangeImpactResponse,
  ListAssignableMembersResponse,
  ListServicesResponse,
  ListModelLifecycleReviewsResponse,
  SaveModelLifecycleReviewBody,
  SaveModelLifecycleReviewResponse,
  SaveChangeImpactBody,
  SaveChangeImpactParams,
  SaveChangeImpactResponse,
  UpdateServiceBody,
  UpdateServiceParams,
  UpdateServiceResponse,
} from "@workspace/api-zod";
import { getWorkspaceEntitlements } from "../lib/vendor-watch-entitlements";
import {
  getModelLifecycleDeadline,
  listWorkspaceModelLifecycleReviews,
} from "../lib/vendor-watch-lifecycle-reviews";
import { getVerifiedVendorWatchClerkEmails } from "../lib/vendor-watch-auth";
import { containsAmazonErgoModelId, normalizeProviderModelId } from "../lib/vendor-watch-model-identifiers";

const router: IRouter = Router();
type ServiceRow = typeof servicesTable.$inferSelect;
type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ProviderModelMapping = { vendorId: number; modelIds: string[] };

function workspaceIdFor(request: Express.Request): string {
  return request.vendorWatchUser?.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
}

function hasDuplicates(values: number[]): boolean {
  return new Set(values).size !== values.length;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as { code?: string }).code === "23505";
}

router.get("/lifecycle-reviews", async (req, res): Promise<void> => {
  const workspaceId = workspaceIdFor(req);
  const items = await listWorkspaceModelLifecycleReviews(workspaceId);
  res.json(ListModelLifecycleReviewsResponse.parse(items));
});

router.put("/lifecycle-reviews", async (req, res): Promise<void> => {
  const body = SaveModelLifecycleReviewBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const actorUserId = req.vendorWatchUser?.id;
  if (!actorUserId) {
    res.status(401).json({ error: "Authentication is required" });
    return;
  }

  const { serviceId, vendorId, modelId } = body.data;
  const ownerUserId = body.data.ownerUserId.trim();
  const nextStep = body.data.nextStep.trim();
  const workspaceId = workspaceIdFor(req);
  if (!ownerUserId || !nextStep) {
    res.status(400).json({ error: "Choose an owner and record a next step" });
    return;
  }

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        select pg_advisory_xact_lock(hashtextextended(
          ${`vendor-watch-model-lifecycle:${workspaceId}:${serviceId}:${vendorId}:${modelId}`},
          0::bigint
        ))
      `);

      const [dependency] = await tx.select({
        modelIds: serviceVendorDependenciesTable.modelIds,
        vendorSlug: vendorsTable.slug,
        monitored: vendorsTable.monitored,
      })
        .from(serviceVendorDependenciesTable)
        .innerJoin(vendorsTable, and(
          eq(vendorsTable.id, serviceVendorDependenciesTable.vendorId),
          eq(vendorsTable.workspaceId, serviceVendorDependenciesTable.workspaceId),
        ))
        .where(and(
          eq(serviceVendorDependenciesTable.workspaceId, workspaceId),
          eq(serviceVendorDependenciesTable.serviceId, serviceId),
          eq(serviceVendorDependenciesTable.vendorId, vendorId),
        ))
        .for("update", { of: serviceVendorDependenciesTable });
      const deadline = dependency
        ? getModelLifecycleDeadline(dependency.vendorSlug, modelId)
        : undefined;
      if (!dependency || !dependency.monitored || !deadline || !dependency.modelIds.includes(modelId)) {
        throw new Error("LIFECYCLE_REVIEW_NOT_FOUND");
      }

      const [owner] = await tx.select({ userId: vendorWatchMembersTable.userId })
        .from(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.workspaceId, workspaceId),
          eq(vendorWatchMembersTable.userId, ownerUserId),
          eq(vendorWatchMembersTable.status, "active"),
        ));
      if (!owner) throw new Error("INVALID_OWNER");

      const [existing] = await tx.select()
        .from(serviceModelLifecycleReviewsTable)
        .where(and(
          eq(serviceModelLifecycleReviewsTable.workspaceId, workspaceId),
          eq(serviceModelLifecycleReviewsTable.serviceId, serviceId),
          eq(serviceModelLifecycleReviewsTable.vendorId, vendorId),
          eq(serviceModelLifecycleReviewsTable.modelId, modelId),
        ))
        .for("update");
      if ((existing?.version ?? 0) !== body.data.expectedVersion) {
        throw new Error("LIFECYCLE_REVIEW_CONFLICT");
      }

      const values = {
        workspaceId,
        serviceId,
        vendorId,
        modelId,
        effectiveDate: deadline.effectiveDate,
        ownerUserId,
        nextStep,
        status: body.data.status,
        version: (existing?.version ?? 0) + 1,
        updatedBy: actorUserId,
        updatedAt: new Date(),
      };
      if (existing) {
        await tx.update(serviceModelLifecycleReviewsTable)
          .set(values)
          .where(eq(serviceModelLifecycleReviewsTable.id, existing.id));
      } else {
        await tx.insert(serviceModelLifecycleReviewsTable).values(values);
      }
    });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === "LIFECYCLE_REVIEW_NOT_FOUND") {
        res.status(404).json({ error: "No matching active model mapping was found" });
        return;
      }
      if (error.message === "INVALID_OWNER") {
        res.status(400).json({ error: "Choose an active member of this workspace" });
        return;
      }
      if (error.message === "LIFECYCLE_REVIEW_CONFLICT" || isUniqueViolation(error)) {
        res.status(409).json({ error: "This lifecycle review changed; reload before saving" });
        return;
      }
    }
    throw error;
  }

  const item = (await listWorkspaceModelLifecycleReviews(workspaceId)).find((review) =>
    review.serviceId === serviceId && review.vendorId === vendorId && review.modelId === modelId,
  );
  if (!item) {
    res.status(404).json({ error: "No matching active model mapping was found" });
    return;
  }
  res.json(SaveModelLifecycleReviewResponse.parse(item));
});

async function serializeServices(rows: ServiceRow[], workspaceId: string, connection: Pick<DbTransaction, "select"> = db) {
  if (rows.length === 0) return [];
  const dependencies = await connection
    .select({
      serviceId: serviceVendorDependenciesTable.serviceId,
      vendorId: serviceVendorDependenciesTable.vendorId,
      modelIds: serviceVendorDependenciesTable.modelIds,
    })
    .from(serviceVendorDependenciesTable)
    .where(and(
      eq(serviceVendorDependenciesTable.workspaceId, workspaceId),
      inArray(serviceVendorDependenciesTable.serviceId, rows.map((row) => row.id)),
    ));
  const vendorIdsByService = new Map<number, number[]>();
  const providerModelsByService = new Map<number, ProviderModelMapping[]>();
  for (const dependency of dependencies) {
    const ids = vendorIdsByService.get(dependency.serviceId) ?? [];
    ids.push(dependency.vendorId);
    vendorIdsByService.set(dependency.serviceId, ids);
    const mappings = providerModelsByService.get(dependency.serviceId) ?? [];
    mappings.push({
      vendorId: dependency.vendorId,
      modelIds: dependency.modelIds,
    });
    providerModelsByService.set(dependency.serviceId, mappings);
  }
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    vendorIds: (vendorIdsByService.get(row.id) ?? []).sort((a, b) => a - b),
    providerModels: (providerModelsByService.get(row.id) ?? [])
      .sort((a, b) => a.vendorId - b.vendorId),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}

function hasDuplicateProviderMappings(mappings: ProviderModelMapping[]): boolean {
  return new Set(mappings.map(({ vendorId }) => vendorId)).size !== mappings.length;
}

function containsExactModelId(text: string, modelId: string): boolean {
  if (containsAmazonErgoModelId(text, modelId)) return true;
  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const identifierCharacters = "A-Za-z0-9_./:-";
  return new RegExp(
    `(^|[^${identifierCharacters}])${escapeRegExp(modelId)}(?=$|[^${identifierCharacters}])`,
  ).test(text);
}

function modelMatchedServiceIds(
  structuredModelId: string | null,
  changeText: string[],
  dependencies: { serviceId: number; modelIds: string[] }[],
): Set<number> | null {
  if (structuredModelId !== null) {
    const normalizedStructuredModelId = normalizeProviderModelId(structuredModelId);
    return new Set(
      dependencies
        .filter(({ modelIds }) => modelIds.some((modelId) =>
          normalizeProviderModelId(modelId) === normalizedStructuredModelId
        ))
        .map(({ serviceId }) => serviceId),
    );
  }

  const text = changeText.filter(Boolean).join("\n");
  const matchedServiceIds = new Set<number>();
  let hasMappedModelId = false;
  for (const dependency of dependencies) {
    const matchingIds = dependency.modelIds.filter((modelId) => containsExactModelId(text, modelId));
    if (matchingIds.length > 0) {
      hasMappedModelId = true;
      matchedServiceIds.add(dependency.serviceId);
    }
  }
  if (hasMappedModelId) return matchedServiceIds;
  // Provider model IDs commonly use these well-defined families. Still narrow
  // the candidate list when a change names such an ID that no service records.
  const namesProviderModel =
    /\b(?:claude|gpt|gemini)-[A-Za-z0-9][A-Za-z0-9._-]*\b/i.test(text) ||
    containsAmazonErgoModelId(text, "amazon.ergo-1.0");
  return namesProviderModel ? matchedServiceIds : null;
}

async function findWorkspaceChange(changeId: number, workspaceId: string, historyCutoff?: Date) {
  const [change] = await db
    .select({
      id: changesTable.id,
      vendorId: changesTable.vendorId,
      modelId: changesTable.modelId,
      status: changesTable.status,
    })
    .from(changesTable)
    .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(changesTable.id, changeId),
      eq(vendorsTable.workspaceId, workspaceId),
      historyCutoff ? gte(changesTable.detectedAt, historyCutoff) : undefined,
    ));
  return change;
}

async function visibleHistoryCutoff(workspaceId: string): Promise<Date> {
  const now = new Date(Date.now());
  const entitlements = await getWorkspaceEntitlements(workspaceId, now);
  return new Date(
    now.getTime() - entitlements.visibleHistoryDays * 24 * 60 * 60 * 1_000,
  );
}

async function buildImpactSnapshot(
  tx: DbTransaction,
  workspaceId: string,
  state: {
    ownerUserId: string | null;
    ownerDisplayName: string | null;
    decision: ChangeImpactSnapshot["decision"];
    mitigation: string | null;
    reviewStatus?: "needs_review" | "resolved";
  },
  serviceIds: number[],
): Promise<ChangeImpactSnapshot> {
  const services = serviceIds.length > 0
    ? await tx.select({ id: servicesTable.id, name: servicesTable.name })
      .from(servicesTable)
      .where(and(
        eq(servicesTable.workspaceId, workspaceId),
        inArray(servicesTable.id, serviceIds),
      ))
    : [];
  const servicesById = new Map(services.map((service) => [service.id, service]));
  return {
    ...state,
    affectedServices: serviceIds
      .map((id) => servicesById.get(id))
      .filter((service): service is { id: number; name: string } => service !== undefined)
      .sort((a, b) => a.id - b.id),
  };
}

async function snapshotOwnerDisplayName(
  tx: DbTransaction,
  workspaceId: string,
  ownerUserId: string | null,
  previousState?: ChangeImpactSnapshot,
): Promise<string | null> {
  if (!ownerUserId) return null;
  if (previousState?.ownerUserId === ownerUserId && previousState.ownerDisplayName) {
    return previousState.ownerDisplayName;
  }
  const [owner] = await tx.select({ displayName: vendorWatchMembersTable.displayName })
    .from(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.workspaceId, workspaceId),
      eq(vendorWatchMembersTable.userId, ownerUserId),
    ));
  return owner?.displayName || ownerUserId;
}

async function buildChangeImpact(changeId: number, workspaceId: string, historyCutoff?: Date) {
  // Keep queue state and decision version coherent, including in save responses.
  return db.transaction(async (tx) => {
  const [change] = await tx.select({
    id: changesTable.id,
    vendorId: changesTable.vendorId,
    modelId: changesTable.modelId,
    status: changesTable.status,
    title: changesTable.title,
    summary: changesTable.summary,
    beforeText: changesTable.beforeText,
    afterText: changesTable.afterText,
    recommendation: changesTable.recommendation,
  }).from(changesTable).innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(changesTable.id, changeId),
      eq(vendorsTable.workspaceId, workspaceId),
      historyCutoff ? gte(changesTable.detectedAt, historyCutoff) : undefined,
    ))
    .for("share", { of: changesTable });
  if (!change) return null;
  const [impact] = await tx.select().from(changeImpactsTable).where(and(
    eq(changeImpactsTable.changeId, changeId),
    eq(changeImpactsTable.workspaceId, workspaceId),
  ));
  const historicalLinks = await tx.select({
    serviceId: impactedServicesTable.serviceId,
  }).from(impactedServicesTable).where(and(
    eq(impactedServicesTable.workspaceId, workspaceId),
    eq(impactedServicesTable.changeId, changeId),
  ));
  const currentDependencies = await tx.select({
    serviceId: serviceVendorDependenciesTable.serviceId,
    modelIds: serviceVendorDependenciesTable.modelIds,
  }).from(serviceVendorDependenciesTable).where(and(
    eq(serviceVendorDependenciesTable.workspaceId, workspaceId),
    eq(serviceVendorDependenciesTable.vendorId, change.vendorId),
  ));
  const changeText = [
    change.title,
    change.summary ?? "",
    change.beforeText,
    change.afterText,
    change.recommendation ?? "",
  ];
  const modelSpecificServiceIds = modelMatchedServiceIds(
    change.modelId,
    changeText,
    currentDependencies,
  );
  const affectedServiceIds = historicalLinks
    .map(({ serviceId }) => serviceId)
    .filter((serviceId) => !modelSpecificServiceIds || modelSpecificServiceIds.has(serviceId))
    .sort((a, b) => a - b);
  const candidateIds = [...new Set([
    ...(modelSpecificServiceIds
      ? [...modelSpecificServiceIds]
      : [...affectedServiceIds, ...currentDependencies.map(({ serviceId }) => serviceId)]),
  ])];
  const candidateRows = candidateIds.length > 0
    ? await tx.select().from(servicesTable).where(and(
      eq(servicesTable.workspaceId, workspaceId),
      inArray(servicesTable.id, candidateIds),
    )).orderBy(servicesTable.name)
    : [];
  let candidateServices = await serializeServices(candidateRows, workspaceId, tx);
  if (modelSpecificServiceIds) {
    const text = changeText.join("\n");
    candidateServices = candidateServices.map((service) => ({
      ...service,
      providerModels: service.providerModels
        .map((mapping) => ({
          ...mapping,
          modelIds: mapping.vendorId === change.vendorId
            ? mapping.modelIds.filter((modelId) => change.modelId !== null
              ? normalizeProviderModelId(modelId) === normalizeProviderModelId(change.modelId)
              : containsExactModelId(text, modelId))
            : [],
        }))
        .filter((mapping) => mapping.modelIds.length > 0),
    }));
  }
  return {
    changeId,
    reviewStatus: change.status,
    candidateServices,
    affectedServiceIds,
    ownerUserId: impact?.ownerUserId ?? null,
    decision: impact?.decision ?? null,
    mitigation: impact?.mitigation ?? null,
    updatedAt: impact?.updatedAt ?? null,
    updatedBy: impact?.updatedBy ?? null,
    version: impact?.version ?? 0,
  };
  });
}

async function validateVendorIds(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  vendorIds: number[],
  workspaceId: string,
): Promise<boolean> {
  if (vendorIds.length === 0) return true;
  const vendors = await tx.select({ id: vendorsTable.id }).from(vendorsTable).where(and(
    eq(vendorsTable.workspaceId, workspaceId),
    inArray(vendorsTable.id, vendorIds),
  ));
  return vendors.length === vendorIds.length;
}

router.get("/services", async (req, res): Promise<void> => {
  const workspaceId = workspaceIdFor(req);
  const rows = await db.select().from(servicesTable)
    .where(eq(servicesTable.workspaceId, workspaceId))
    .orderBy(servicesTable.name);
  res.json(ListServicesResponse.parse(await serializeServices(rows, workspaceId)));
});

router.post("/services", async (req, res): Promise<void> => {
  const body = CreateServiceBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const name = body.data.name.trim();
  if (!name || name.length > 120 || hasDuplicates(body.data.vendorIds)) {
    res.status(400).json({ error: "Name must be nonempty and vendorIds must be unique" });
    return;
  }
  const providerModels = body.data.providerModels ?? [];
  if (
    hasDuplicateProviderMappings(providerModels) ||
    providerModels.some(({ vendorId, modelIds }) =>
      !body.data.vendorIds.includes(vendorId) ||
      modelIds.some((modelId) => modelId.trim() !== modelId || modelId.length === 0 || modelId.length > 200)
    )
  ) {
    res.status(400).json({ error: "Provider model IDs must belong to unique selected vendors" });
    return;
  }
  const workspaceId = workspaceIdFor(req);
  try {
    const service = await db.transaction(async (tx) => {
      if (!(await validateVendorIds(tx, body.data.vendorIds, workspaceId))) {
        throw new Error("INVALID_VENDOR_SELECTION");
      }
      const [created] = await tx.insert(servicesTable).values({
        workspaceId,
        name,
        description: body.data.description,
      }).returning();
      if (!created) throw new Error("Service could not be created");
      if (body.data.vendorIds.length > 0) {
        await tx.insert(serviceVendorDependenciesTable).values(
          body.data.vendorIds.map((vendorId) => ({
            workspaceId,
            serviceId: created.id,
            vendorId,
            modelIds: providerModels.find((mapping) => mapping.vendorId === vendorId)?.modelIds ?? [],
          })),
        );
      }
      return created;
    });
    res.status(201).json(CreateServiceResponse.parse((await serializeServices([service], workspaceId))[0]));
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_VENDOR_SELECTION") {
      res.status(400).json({ error: "One or more vendors are not available in this workspace" });
      return;
    }
    if (isUniqueViolation(error)) {
      res.status(409).json({ error: "A service with this name already exists" });
      return;
    }
    throw error;
  }
});

router.put("/services/:serviceId", async (req, res): Promise<void> => {
  const params = UpdateServiceParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const body = UpdateServiceBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const name = body.data.name.trim();
  if (!name || name.length > 120 || hasDuplicates(body.data.vendorIds)) {
    res.status(400).json({ error: "Name must be nonempty and vendorIds must be unique" });
    return;
  }
  const providerModels = body.data.providerModels ?? [];
  if (
    hasDuplicateProviderMappings(providerModels) ||
    providerModels.some(({ vendorId, modelIds }) =>
      !body.data.vendorIds.includes(vendorId) ||
      modelIds.some((modelId) => modelId.trim() !== modelId || modelId.length === 0 || modelId.length > 200)
    )
  ) {
    res.status(400).json({ error: "Provider model IDs must belong to unique selected vendors" });
    return;
  }
  const workspaceId = workspaceIdFor(req);
  try {
    const service = await db.transaction(async (tx) => {
      const [existing] = await tx.select().from(servicesTable).where(and(
        eq(servicesTable.id, params.data.serviceId),
        eq(servicesTable.workspaceId, workspaceId),
      ));
      if (!existing) return null;
      if (!(await validateVendorIds(tx, body.data.vendorIds, workspaceId))) {
        throw new Error("INVALID_VENDOR_SELECTION");
      }
      const [updated] = await tx.update(servicesTable).set({
        name,
        description: body.data.description,
        updatedAt: new Date(),
      }).where(and(
        eq(servicesTable.id, existing.id),
        eq(servicesTable.workspaceId, workspaceId),
      )).returning();
      if (!updated) throw new Error("Service could not be updated");
      await tx.delete(serviceVendorDependenciesTable).where(and(
        eq(serviceVendorDependenciesTable.workspaceId, workspaceId),
        eq(serviceVendorDependenciesTable.serviceId, existing.id),
      ));
      if (body.data.vendorIds.length > 0) {
        await tx.insert(serviceVendorDependenciesTable).values(
          body.data.vendorIds.map((vendorId) => ({
            workspaceId,
            serviceId: existing.id,
            vendorId,
            modelIds: providerModels.find((mapping) => mapping.vendorId === vendorId)?.modelIds ?? [],
          })),
        );
      }
      return updated;
    });
    if (!service) {
      res.status(404).json({ error: "Service not found" });
      return;
    }
    res.json(UpdateServiceResponse.parse((await serializeServices([service], workspaceId))[0]));
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_VENDOR_SELECTION") {
      res.status(400).json({ error: "One or more vendors are not available in this workspace" });
      return;
    }
    if (isUniqueViolation(error)) {
      res.status(409).json({ error: "A service with this name already exists" });
      return;
    }
    throw error;
  }
});

router.get("/workspace/assignable-members", async (req, res): Promise<void> => {
  const members = await db.select({
    userId: vendorWatchMembersTable.userId,
    displayName: vendorWatchMembersTable.displayName,
  }).from(vendorWatchMembersTable).where(and(
    eq(vendorWatchMembersTable.workspaceId, workspaceIdFor(req)),
    eq(vendorWatchMembersTable.status, "active"),
  )).orderBy(vendorWatchMembersTable.displayName);
  const membersWithoutName = members.filter((member) => !member.displayName?.trim());
  const emailByUserId = new Map<string, string>();
  await Promise.all(membersWithoutName.map(async (member) => {
    try {
      const [email] = await getVerifiedVendorWatchClerkEmails(member.userId);
      if (email) emailByUserId.set(member.userId, email);
    } catch (error) {
      req.log.warn(
        { err: error, userId: member.userId },
        "Could not resolve a recognizable label for an assignable workspace member",
      );
    }
  }));
  res.json(ListAssignableMembersResponse.parse(members.map((member) => ({
    ...member,
    email: emailByUserId.get(member.userId) ?? null,
  }))));
});

router.get("/changes/:changeId/impact", async (req, res): Promise<void> => {
  const params = GetChangeImpactParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const workspaceId = workspaceIdFor(req);
  const historyCutoff = await visibleHistoryCutoff(workspaceId);
  const impact = await buildChangeImpact(params.data.changeId, workspaceId, historyCutoff);
  if (!impact) {
    res.status(404).json({ error: "Change not found" });
    return;
  }
  res.json(GetChangeImpactResponse.parse(impact));
});

router.get("/changes/:changeId/impact/history", async (req, res): Promise<void> => {
  const params = GetChangeImpactHistoryParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const query = GetChangeImpactHistoryQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const workspaceId = workspaceIdFor(req);
  const historyCutoff = await visibleHistoryCutoff(workspaceId);
  const change = await findWorkspaceChange(params.data.changeId, workspaceId, historyCutoff);
  if (!change) {
    res.status(404).json({ error: "Change not found" });
    return;
  }
  const conditions = [
    eq(changeImpactHistoryTable.workspaceId, workspaceId),
    eq(changeImpactHistoryTable.changeId, params.data.changeId),
  ];
  let cursorVersion: number | undefined;
  let cursorId: number | undefined;
  if (query.data.cursor !== undefined) {
    [cursorVersion, cursorId] = query.data.cursor.split(":").map(Number);
    if (
      !Number.isSafeInteger(cursorVersion) || cursorVersion <= 0 ||
      !Number.isSafeInteger(cursorId) || cursorId <= 0
    ) {
      res.status(400).json({ error: "Invalid history cursor" });
      return;
    }
    conditions.push(or(
      lt(changeImpactHistoryTable.version, cursorVersion),
      and(
        eq(changeImpactHistoryTable.version, cursorVersion),
        lt(changeImpactHistoryTable.id, cursorId),
      ),
    )!);
  }
  const rows = await db.select().from(changeImpactHistoryTable).where(and(...conditions))
    .orderBy(desc(changeImpactHistoryTable.version), desc(changeImpactHistoryTable.id))
    .limit(query.data.limit + 1);
  const hasMore = rows.length > query.data.limit;
  const entries = rows.slice(0, query.data.limit);
  const lastEntry = entries.at(-1);
  res.json(GetChangeImpactHistoryResponse.parse({
    entries,
    nextCursor: hasMore && lastEntry ? `${lastEntry.version}:${lastEntry.id}` : null,
    hasMore,
  }));
});

function csvCell(value: string | number | null): string {
  let text = value === null ? "" : String(value);
  if (/^[\u0000-\u0020]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function ownerLabel(
  userId: string | null,
  preservedDisplayName: string | null | undefined,
  namesByUserId: Map<string, string>,
): string {
  if (!userId) return "";
  return preservedDisplayName || namesByUserId.get(userId) || userId;
}

const IMPACT_HISTORY_CSV_PAGE_SIZE = 200;

router.get("/changes/:changeId/impact/history.csv", async (req, res): Promise<void> => {
  const params = GetChangeImpactHistoryParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const workspaceId = workspaceIdFor(req);
  const historyCutoff = await visibleHistoryCutoff(workspaceId);
  const change = await findWorkspaceChange(params.data.changeId, workspaceId, historyCutoff);
  if (!change) {
    res.status(404).json({ error: "Change not found" });
    return;
  }
  const [latestHistoryEntry] = await db.select({
    version: changeImpactHistoryTable.version,
  }).from(changeImpactHistoryTable).where(and(
    eq(changeImpactHistoryTable.workspaceId, workspaceId),
    eq(changeImpactHistoryTable.changeId, params.data.changeId),
  )).orderBy(desc(changeImpactHistoryTable.version), desc(changeImpactHistoryTable.id)).limit(1);
  const revisionBoundary = latestHistoryEntry?.version ?? null;
  const columns = [
    "Actor", "Actor ID", "Timestamp", "Revision",
    "Before owner", "Before owner ID", "Before decision", "Before mitigation", "Before affected services",
    "After owner", "After owner ID", "After decision", "After mitigation", "After affected services",
    "Before review state", "After review state",
  ];
  res
    .status(200)
    .set({
      "Cache-Control": "no-store",
      "Content-Disposition": `attachment; filename="change-${params.data.changeId}-impact-history.csv"`,
      "Content-Type": "text/csv; charset=utf-8",
    });

  const writeChunk = async (chunk: string): Promise<boolean> => {
    if (res.destroyed) return false;
    if (res.write(chunk)) return true;
    return new Promise((resolve) => {
      const cleanup = () => {
        res.off("drain", onDrain);
        res.off("close", onClose);
      };
      const onDrain = () => {
        cleanup();
        resolve(true);
      };
      const onClose = () => {
        cleanup();
        resolve(false);
      };
      res.once("drain", onDrain);
      res.once("close", onClose);
      if (res.destroyed) onClose();
    });
  };

  if (!(await writeChunk(`\uFEFF${columns.map(csvCell).join(",")}`))) return;

  try {
    let lastVersion: number | null = null;
    let lastId: number | null = null;
    const namesByUserId = new Map<string, string>();
    while (!res.destroyed && revisionBoundary !== null) {
      const conditions = [
        eq(changeImpactHistoryTable.workspaceId, workspaceId),
        eq(changeImpactHistoryTable.changeId, params.data.changeId),
        lte(changeImpactHistoryTable.version, revisionBoundary),
      ];
      if (lastVersion !== null && lastId !== null) {
        conditions.push(or(
          gt(changeImpactHistoryTable.version, lastVersion),
          and(
            eq(changeImpactHistoryTable.version, lastVersion),
            gt(changeImpactHistoryTable.id, lastId),
          ),
        )!);
      }
      const historyPage = await db.select().from(changeImpactHistoryTable).where(and(...conditions))
        .orderBy(changeImpactHistoryTable.version, changeImpactHistoryTable.id)
        .limit(IMPACT_HISTORY_CSV_PAGE_SIZE);
      if (res.destroyed) return;
      if (historyPage.length === 0) break;

      const ownerIds = [...new Set(historyPage.flatMap((entry) => [
        entry.beforeState.ownerUserId,
        entry.afterState.ownerUserId,
      ]).filter((id): id is string => id !== null && !namesByUserId.has(id)))];
      const members = ownerIds.length > 0
        ? await db.select({
          userId: vendorWatchMembersTable.userId,
          displayName: vendorWatchMembersTable.displayName,
        }).from(vendorWatchMembersTable).where(and(
          eq(vendorWatchMembersTable.workspaceId, workspaceId),
          inArray(vendorWatchMembersTable.userId, ownerIds),
        ))
        : [];
      if (res.destroyed) return;
      for (const ownerId of ownerIds) namesByUserId.set(ownerId, ownerId);
      for (const member of members) {
        namesByUserId.set(member.userId, member.displayName || member.userId);
      }

      for (const entry of historyPage) {
        const row = [
          entry.actorDisplayName || entry.actorUserId || "Workspace session",
          entry.actorUserId,
          entry.createdAt.toISOString(),
          entry.version,
          ownerLabel(entry.beforeState.ownerUserId, entry.beforeState.ownerDisplayName, namesByUserId),
          entry.beforeState.ownerUserId,
          entry.beforeState.decision,
          entry.beforeState.mitigation,
          entry.beforeState.affectedServices.map((service) => service.name).join("; "),
          ownerLabel(entry.afterState.ownerUserId, entry.afterState.ownerDisplayName, namesByUserId),
          entry.afterState.ownerUserId,
          entry.afterState.decision,
          entry.afterState.mitigation,
          entry.afterState.affectedServices.map((service) => service.name).join("; "),
          entry.beforeState.reviewStatus ?? null,
          entry.afterState.reviewStatus ?? null,
        ];
        if (!(await writeChunk(`\r\n${row.map(csvCell).join(",")}`))) return;
      }

      const lastEntry = historyPage.at(-1)!;
      lastVersion = lastEntry.version;
      lastId = lastEntry.id;
    }

    if (!res.destroyed) {
      res.end("\r\n");
    }
  } catch (error) {
    req.log.error({ err: error, changeId: params.data.changeId }, "Could not stream change-impact history CSV");
    if (!res.destroyed) res.destroy();
  }
});

router.put("/changes/:changeId/impact", async (req, res): Promise<void> => {
  const params = SaveChangeImpactParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const body = SaveChangeImpactBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const { affectedServiceIds } = body.data;
  const actorUserId = req.vendorWatchUser?.id ?? null;
  const unified = body.data.updateReviewStatus === true;
  const ownerUserId = body.data.ownerUserId?.trim() ||
    (unified && body.data.decision !== "mitigate" ? actorUserId : null);
  const mitigation = body.data.mitigation?.trim() || null;
  if (
    hasDuplicates(affectedServiceIds) ||
    (body.data.ownerUserId !== null && ownerUserId === null) ||
    (body.data.decision !== null && ownerUserId === null) ||
    (body.data.decision === "mitigate" && mitigation === null) ||
    (unified && (body.data.decision === null || !body.data.expectedReviewStatus)) ||
    (body.data.completeMitigation === true && (!unified || body.data.decision !== "mitigate")) ||
    (unified && body.data.decision === "not_affected" && affectedServiceIds.length > 0)
  ) {
    res.status(400).json({ error: "Invalid service selection, owner, or decision details" });
    return;
  }
  const workspaceId = workspaceIdFor(req);
  const now = new Date(Date.now());
  const entitlements = await getWorkspaceEntitlements(workspaceId, now);
  const historyCutoff = new Date(
    now.getTime() - entitlements.visibleHistoryDays * 24 * 60 * 60 * 1_000,
  );
  try {
    await db.transaction(async (tx) => {
      const [change] = await tx.select({
        id: changesTable.id,
        vendorId: changesTable.vendorId,
        modelId: changesTable.modelId,
        status: changesTable.status,
        detectedAt: changesTable.detectedAt,
        title: changesTable.title,
        summary: changesTable.summary,
        beforeText: changesTable.beforeText,
        afterText: changesTable.afterText,
        recommendation: changesTable.recommendation,
      }).from(changesTable)
        .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
        .where(and(
          eq(changesTable.id, params.data.changeId),
          eq(vendorsTable.workspaceId, workspaceId),
        )).for("update", { of: changesTable });
      if (!change || change.detectedAt < historyCutoff) {
        throw new Error("CHANGE_NOT_FOUND");
      }
      if (unified && change.status !== body.data.expectedReviewStatus) {
        throw new Error("IMPACT_VERSION_CONFLICT");
      }
      const nextReviewStatus = unified
        ? body.data.decision === "no_action" || body.data.decision === "not_affected" || body.data.completeMitigation === true
          ? "resolved" as const : "needs_review" as const
        : change.status as "needs_review" | "resolved";

      let nextOwnerDisplayName: string | null = null;
      if (ownerUserId !== null) {
        const [owner] = await tx.select({
          userId: vendorWatchMembersTable.userId,
          displayName: vendorWatchMembersTable.displayName,
        })
          .from(vendorWatchMembersTable).where(and(
            eq(vendorWatchMembersTable.workspaceId, workspaceId),
            eq(vendorWatchMembersTable.userId, ownerUserId),
            eq(vendorWatchMembersTable.status, "active"),
          ));
        if (!owner) throw new Error("INVALID_OWNER");
        nextOwnerDisplayName = owner.displayName || ownerUserId;
      }

      const oldLinks = await tx.select({
        serviceId: impactedServicesTable.serviceId,
      }).from(impactedServicesTable).where(and(
        eq(impactedServicesTable.workspaceId, workspaceId),
        eq(impactedServicesTable.changeId, change.id),
      ));
      const [previousImpact] = await tx.select().from(changeImpactsTable).where(and(
        eq(changeImpactsTable.workspaceId, workspaceId),
        eq(changeImpactsTable.changeId, change.id),
      ));
      const [latestHistory] = await tx.select({
        afterState: changeImpactHistoryTable.afterState,
      }).from(changeImpactHistoryTable).where(and(
        eq(changeImpactHistoryTable.workspaceId, workspaceId),
        eq(changeImpactHistoryTable.changeId, change.id),
      )).orderBy(desc(changeImpactHistoryTable.version)).limit(1);
      const previousOwnerUserId = previousImpact?.ownerUserId ?? null;
      const beforeState = await buildImpactSnapshot(
        tx,
        workspaceId,
        {
          ownerUserId: previousOwnerUserId,
          ownerDisplayName: await snapshotOwnerDisplayName(
            tx,
            workspaceId,
            previousOwnerUserId,
            latestHistory?.afterState,
          ),
          decision: previousImpact?.decision ?? null,
          mitigation: previousImpact?.mitigation ?? null,
          reviewStatus: change.status as "needs_review" | "resolved",
        },
        oldLinks.map(({ serviceId }) => serviceId),
      );
      const previouslySelected = new Set(oldLinks.map(({ serviceId }) => serviceId));
      const mappedIds = await tx.select({
        serviceId: serviceVendorDependenciesTable.serviceId,
        modelIds: serviceVendorDependenciesTable.modelIds,
      }).from(serviceVendorDependenciesTable).where(and(
        eq(serviceVendorDependenciesTable.workspaceId, workspaceId),
        eq(serviceVendorDependenciesTable.vendorId, change.vendorId),
      ));
      const modelSpecificServiceIds = modelMatchedServiceIds(
        change.modelId,
        [
          change.title,
          change.summary ?? "",
          change.beforeText,
          change.afterText,
          change.recommendation ?? "",
        ],
        mappedIds,
      );
      const allowedIds = modelSpecificServiceIds ?? new Set([
        ...previouslySelected,
        ...mappedIds.map(({ serviceId }) => serviceId),
      ]);
      if (affectedServiceIds.some((id) => !allowedIds.has(id))) {
        throw new Error("INVALID_SERVICE_SELECTION");
      }

      if (body.data.expectedVersion === 0) {
        const [inserted] = await tx.insert(changeImpactsTable).values({
          changeId: change.id,
          workspaceId,
          ownerUserId,
          decision: body.data.decision,
          mitigation,
          updatedBy: actorUserId,
          updatedAt: new Date(),
          version: 1,
        }).onConflictDoNothing({
          target: changeImpactsTable.changeId,
        }).returning({ changeId: changeImpactsTable.changeId });
        if (!inserted) throw new Error("IMPACT_VERSION_CONFLICT");
      } else {
        const [updatedImpact] = await tx.update(changeImpactsTable).set({
          ownerUserId,
          decision: body.data.decision,
          mitigation,
          updatedBy: actorUserId,
          updatedAt: new Date(),
          version: sql`${changeImpactsTable.version} + 1`,
        }).where(and(
          eq(changeImpactsTable.changeId, change.id),
          eq(changeImpactsTable.workspaceId, workspaceId),
          eq(changeImpactsTable.version, body.data.expectedVersion),
        )).returning({ changeId: changeImpactsTable.changeId });
        if (!updatedImpact) throw new Error("IMPACT_VERSION_CONFLICT");
      }
      if (unified) {
        await tx.update(changesTable).set({ status: nextReviewStatus }).where(eq(changesTable.id, change.id));
      }
      await tx.delete(impactedServicesTable).where(and(
        eq(impactedServicesTable.workspaceId, workspaceId),
        eq(impactedServicesTable.changeId, change.id),
      ));
      if (affectedServiceIds.length > 0) {
        await tx.insert(impactedServicesTable).values(
          affectedServiceIds.map((serviceId) => ({
            workspaceId,
            changeId: change.id,
            serviceId,
          })),
        );
      }
      const afterState = await buildImpactSnapshot(
        tx,
        workspaceId,
        {
          ownerUserId,
          ownerDisplayName: nextOwnerDisplayName,
          decision: body.data.decision,
          mitigation,
          reviewStatus: nextReviewStatus,
        },
        affectedServiceIds,
      );
      const [actor] = actorUserId
        ? await tx.select({ displayName: vendorWatchMembersTable.displayName })
          .from(vendorWatchMembersTable).where(and(
            eq(vendorWatchMembersTable.workspaceId, workspaceId),
            eq(vendorWatchMembersTable.userId, actorUserId),
          ))
        : [];
      await tx.insert(changeImpactHistoryTable).values({
        workspaceId,
        changeId: change.id,
        version: body.data.expectedVersion + 1,
        actorUserId,
        actorDisplayName: actor?.displayName ?? null,
        createdAt: new Date(),
        beforeState,
        afterState,
      });
    });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === "CHANGE_NOT_FOUND") {
        res.status(404).json({ error: "Change not found" });
        return;
      }
      if (error.message === "INVALID_OWNER") {
        res.status(400).json({ error: "Owner must be an active member of this workspace" });
        return;
      }
      if (error.message === "INVALID_SERVICE_SELECTION") {
        res.status(400).json({ error: "Affected services must depend on this vendor or be previously selected" });
        return;
      }
      if (error.message === "IMPACT_VERSION_CONFLICT") {
        res.status(409).json({ error: "Change impact has changed; reload before saving." });
        return;
      }
    }
    throw error;
  }
  const impact = await buildChangeImpact(params.data.changeId, workspaceId);
  if (!impact) {
    res.status(404).json({ error: "Change not found" });
    return;
  }
  res.json(SaveChangeImpactResponse.parse(impact));
});

export default router;