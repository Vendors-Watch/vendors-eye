import { and, eq } from "drizzle-orm";
import {
  db,
  vendorWatchScanProviderSelectionsTable,
  vendorsTable,
} from "@workspace/db";

export type ScanCoverageProvider = {
  id: number;
  name: string;
};

export type WorkspaceProviderScanCoverage = {
  monitoredProviders: ScanCoverageProvider[];
  scannedProviders: ScanCoverageProvider[];
  excludedProviders: ScanCoverageProvider[];
};

export function calculateWorkspaceProviderScanCoverage(
  monitoredProviders: ScanCoverageProvider[],
  preferredProviderIds: number[],
  maxMonitoredProviders: number,
): WorkspaceProviderScanCoverage {
  const monitoredIds = new Set(monitoredProviders.map((provider) => provider.id));
  const preferredIds = [...new Set(preferredProviderIds)]
    .filter((id) => monitoredIds.has(id));
  const selectedIds = preferredIds.slice(0, maxMonitoredProviders);
  const selectedSet = new Set(selectedIds);

  for (const provider of monitoredProviders) {
    if (selectedIds.length >= maxMonitoredProviders) break;
    if (!selectedSet.has(provider.id)) {
      selectedSet.add(provider.id);
      selectedIds.push(provider.id);
    }
  }

  const scannedSet = new Set(selectedIds);
  return {
    monitoredProviders,
    scannedProviders: selectedIds
      .map((id) => monitoredProviders.find((provider) => provider.id === id))
      .filter((provider): provider is ScanCoverageProvider => provider !== undefined),
    excludedProviders: monitoredProviders.filter((provider) => !scannedSet.has(provider.id)),
  };
}

export function getProvidersRemovedFromScanCoverage(
  previous: WorkspaceProviderScanCoverage,
  next: WorkspaceProviderScanCoverage,
): ScanCoverageProvider[] {
  const nextScannedIds = new Set(next.scannedProviders.map((provider) => provider.id));
  return previous.scannedProviders.filter((provider) => !nextScannedIds.has(provider.id));
}

export async function getWorkspaceProviderScanCoverage(
  workspaceId: string,
  maxMonitoredProviders: number,
): Promise<WorkspaceProviderScanCoverage> {
  const [monitoredProviders, selections] = await Promise.all([
    db.select({ id: vendorsTable.id, name: vendorsTable.name })
      .from(vendorsTable)
      .where(and(
        eq(vendorsTable.workspaceId, workspaceId),
        eq(vendorsTable.monitored, true),
      ))
      .orderBy(vendorsTable.name),
    db.select({ providerIds: vendorWatchScanProviderSelectionsTable.providerIds })
      .from(vendorWatchScanProviderSelectionsTable)
      .where(eq(vendorWatchScanProviderSelectionsTable.workspaceId, workspaceId))
      .limit(1),
  ]);
  const [selection] = selections;
  return calculateWorkspaceProviderScanCoverage(
    monitoredProviders,
    selection?.providerIds ?? [],
    maxMonitoredProviders,
  );
}
