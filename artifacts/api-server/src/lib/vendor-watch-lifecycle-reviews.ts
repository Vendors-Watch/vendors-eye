import { and, eq } from "drizzle-orm";
import {
  db,
  serviceModelLifecycleReviewsTable,
  serviceVendorDependenciesTable,
  servicesTable,
  vendorsTable,
} from "@workspace/db";

export const MODEL_LIFECYCLE_DEADLINES = [
  {
    vendorSlug: "anthropic",
    modelId: "claude-sonnet-4-5-20250929",
    effectiveDate: "2026-11-30",
    dateQualifier: "Tentative retirement",
    evidenceUrl: "https://platform.claude.com/docs/en/about-claude/model-deprecations",
    nextStep: "Confirm this service still needs the model, test a supported replacement, and schedule migration before the retirement date.",
  },
] as const;

export type ModelLifecycleReviewItem = {
  serviceId: number;
  serviceName: string;
  serviceDescription: string | null;
  vendorId: number;
  vendorName: string;
  vendorSlug: string;
  modelId: string;
  effectiveDate: string;
  dateQualifier: string;
  evidenceUrl: string;
  suggestedNextStep: string;
  ownerUserId: string | null;
  nextStep: string | null;
  status: "needs_review" | "planned" | "completed";
  version: number;
  updatedAt: Date | null;
};

export function getModelLifecycleDeadline(vendorSlug: string, modelId: string) {
  return MODEL_LIFECYCLE_DEADLINES.find((deadline) =>
    deadline.vendorSlug === vendorSlug && deadline.modelId === modelId,
  );
}

export async function listWorkspaceModelLifecycleReviews(
  workspaceId: string,
): Promise<ModelLifecycleReviewItem[]> {
  const [dependencies, savedReviews] = await Promise.all([
    db.select({
      serviceId: servicesTable.id,
      serviceName: servicesTable.name,
      serviceDescription: servicesTable.description,
      vendorId: vendorsTable.id,
      vendorName: vendorsTable.name,
      vendorSlug: vendorsTable.slug,
      monitored: vendorsTable.monitored,
      modelIds: serviceVendorDependenciesTable.modelIds,
    })
      .from(serviceVendorDependenciesTable)
      .innerJoin(servicesTable, and(
        eq(servicesTable.id, serviceVendorDependenciesTable.serviceId),
        eq(servicesTable.workspaceId, serviceVendorDependenciesTable.workspaceId),
      ))
      .innerJoin(vendorsTable, and(
        eq(vendorsTable.id, serviceVendorDependenciesTable.vendorId),
        eq(vendorsTable.workspaceId, serviceVendorDependenciesTable.workspaceId),
      ))
      .where(eq(serviceVendorDependenciesTable.workspaceId, workspaceId)),
    db.select().from(serviceModelLifecycleReviewsTable)
      .where(eq(serviceModelLifecycleReviewsTable.workspaceId, workspaceId)),
  ]);

  const savedByIdentity = new Map(savedReviews.map((review) => [
    `${review.serviceId}:${review.vendorId}:${review.modelId}`,
    review,
  ]));
  const items: ModelLifecycleReviewItem[] = [];
  for (const dependency of dependencies) {
    if (!dependency.monitored) continue;
    for (const modelId of dependency.modelIds) {
      const deadline = getModelLifecycleDeadline(dependency.vendorSlug, modelId);
      if (!deadline) continue;
      const saved = savedByIdentity.get(
        `${dependency.serviceId}:${dependency.vendorId}:${modelId}`,
      );
      items.push({
        serviceId: dependency.serviceId,
        serviceName: dependency.serviceName,
        serviceDescription: dependency.serviceDescription,
        vendorId: dependency.vendorId,
        vendorName: dependency.vendorName,
        vendorSlug: dependency.vendorSlug,
        modelId,
        effectiveDate: deadline.effectiveDate,
        dateQualifier: deadline.dateQualifier,
        evidenceUrl: deadline.evidenceUrl,
        suggestedNextStep: deadline.nextStep,
        ownerUserId: saved?.ownerUserId ?? null,
        nextStep: saved?.nextStep ?? null,
        status: saved?.status ?? "needs_review",
        version: saved?.version ?? 0,
        updatedAt: saved?.updatedAt ?? null,
      });
    }
  }

  return items.sort((left, right) =>
    left.effectiveDate.localeCompare(right.effectiveDate)
      || left.serviceName.localeCompare(right.serviceName)
      || left.modelId.localeCompare(right.modelId),
  );
}
