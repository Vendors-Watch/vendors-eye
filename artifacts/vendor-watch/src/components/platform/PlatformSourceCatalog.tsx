import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getListPlatformAuditQueryKey,
  getListPlatformProvidersQueryKey,
  useGetPlatformSourceHealth,
  useListPlatformProviders,
  useUpdatePlatformSource,
} from "@workspace/api-client-react";
import type { PlatformSource } from "@workspace/api-client-react";
import { AlertTriangle, CheckCircle2, Clock3, Globe2, Loader2, RefreshCw, XCircle } from "lucide-react";
import { AdminTable, ConfirmModal } from "@/components/admin/AdminUi";

function formatTime(value: string | null) {
  if (!value) return "Not recorded";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function statusStyle(status: string) {
  if (status === "current" || status === "healthy" || status === "completed") {
    return "bg-[#d9ede4] text-[#1e4d4a]";
  }
  if (status === "paused" || status === "out_of_scope") return "bg-[#e6e3db] text-[#6a7776]";
  if (status === "no_data" || status === "stale" || status === "abandoned" || status === "running") {
    return "bg-[#f7f0df] text-[#796b31]";
  }
  return "bg-[#f8e9e3] text-[#8e3f35]";
}

function statusLabel(status: string) {
  return status === "no_data" ? "No scan data" : status.replaceAll("_", " ");
}

export default function PlatformSourceCatalog() {
  const queryClient = useQueryClient();
  const { data: sources, isLoading, isError, refetch } = useListPlatformProviders();
  const sourceHealth = useGetPlatformSourceHealth();
  const updateSource = useUpdatePlatformSource();
  const [pendingSource, setPendingSource] = useState<PlatformSource | null>(null);
  const groupedSources = useMemo(() => {
    const groups = new Map<string, PlatformSource[]>();
    for (const source of sources ?? []) {
      groups.set(source.vendorSlug, [...(groups.get(source.vendorSlug) ?? []), source]);
    }
    return [...groups.values()];
  }, [sources]);

  const confirmAvailability = () => {
    if (!pendingSource) return;
    updateSource.mutate({
      sourceId: pendingSource.id,
      data: { enabled: !pendingSource.enabled, confirmed: true },
    }, {
      onSuccess: async () => {
        setPendingSource(null);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: getListPlatformProvidersQueryKey() }),
          queryClient.invalidateQueries({ queryKey: getListPlatformAuditQueryKey() }),
        ]);
      },
    });
  };

  return (
    <main data-testid="page-platform-providers" className="space-y-5">
      <section className="rounded-[14px] border border-[#d9d8ce] bg-[#faf9f3] p-5 sm:p-6">
        <div className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-[11px] border border-[#d6e2d8] bg-[#edf3ec] text-[#34776a]"><Globe2 size={18} /></span>
          <div>
            <p className="font-mono text-[9px] font-bold uppercase tracking-[.14em] text-[#9a7337]">Vendors Eye operations</p>
            <h1 data-testid="heading-platform-providers" className="mt-1 font-display text-[25px] font-semibold tracking-[-.035em] text-[#20383d]">Global source catalog</h1>
            <p className="mt-2 max-w-[700px] text-[12px] leading-5 text-[#687973]">
              Control which official provider sources are available to every workspace. Workspace administrators can choose which providers their organization monitors, but cannot override a global source pause.
            </p>
          </div>
        </div>
        <div className="mt-4 flex items-start gap-2 rounded-[9px] border border-[#ead9b8] bg-[#f7f0df] px-3 py-2.5 text-[11px] leading-5 text-[#796b51]">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          Pausing a source stops future scans for every workspace. Existing change history remains available.
        </div>
      </section>

      <section data-testid="section-platform-source-health" className="rounded-[14px] border border-[#d9d8ce] bg-[#faf9f3] p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-mono text-[9px] font-bold uppercase tracking-[.14em] text-[#9a7337]">Customer workspace diagnostics</p>
            <h2 className="mt-1 font-display text-[21px] font-semibold tracking-[-.03em] text-[#20383d]">Source health across workspaces</h2>
            <p className="mt-2 max-w-[720px] text-[12px] leading-5 text-[#687973]">
              This view uses each customer workspace’s collection records. The internal operator catalog is not counted. A source is fresh when it has a successful snapshot within {sourceHealth.data?.freshnessWindowHours ?? 24} hours.
            </p>
          </div>
          <button
            type="button"
            data-testid="button-refresh-platform-source-health"
            onClick={() => void sourceHealth.refetch()}
            disabled={sourceHealth.isFetching}
            className="inline-flex items-center gap-2 rounded-lg border border-[#c9d8d0] px-3 py-2 text-[11px] font-semibold text-[#347b70] disabled:opacity-60"
          >
            <RefreshCw size={13} className={sourceHealth.isFetching ? "animate-spin" : ""} />
            Refresh health
          </button>
        </div>

        {sourceHealth.isLoading ? (
          <p className="mt-5 text-[12px] text-[#6a7776]" data-testid="state-platform-source-health-loading">Loading customer workspace health…</p>
        ) : sourceHealth.isError ? (
          <div role="alert" data-testid="state-platform-source-health-error" className="mt-5 rounded-[10px] border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
            Cross-workspace source health could not be loaded.
            <button type="button" onClick={() => void sourceHealth.refetch()} data-testid="button-retry-platform-source-health" className="ml-2 font-semibold underline">Try again</button>
          </div>
        ) : sourceHealth.data ? (
          <>
            <div className="mt-5 grid gap-3 sm:grid-cols-3">
              <div className="rounded-[10px] border border-[#dedbd1] bg-[#fbfaf6] p-3">
                <p className="font-mono text-[9px] uppercase tracking-[.1em] text-[#6a7776]">Customer workspaces</p>
                <p className="mt-1 font-mono text-[21px] font-semibold text-[#263d42]" data-testid="text-source-health-workspace-count">{sourceHealth.data.customerWorkspaceCount}</p>
              </div>
              <div className="rounded-[10px] border border-[#dedbd1] bg-[#fbfaf6] p-3">
                <p className="font-mono text-[9px] uppercase tracking-[.1em] text-[#6a7776]">Current data</p>
                <p className="mt-1 font-mono text-[21px] font-semibold text-[#28685f]" data-testid="text-source-health-current-count">{sourceHealth.data.currentWorkspaceCount}</p>
              </div>
              <div className="rounded-[10px] border border-[#dedbd1] bg-[#fbfaf6] p-3">
                <p className="font-mono text-[9px] uppercase tracking-[.1em] text-[#6a7776]">Incomplete or missing</p>
                <p className="mt-1 font-mono text-[21px] font-semibold text-[#8a5a12]" data-testid="text-source-health-incomplete-count">{sourceHealth.data.incompleteWorkspaceCount}</p>
              </div>
            </div>

            {sourceHealth.data.incompleteWorkspaceCount > 0 && (
              <div role="status" data-testid="notice-platform-source-health-incomplete" className="mt-4 flex items-start gap-2 rounded-[9px] border border-[#ead9b8] bg-[#f7f0df] px-3 py-2.5 text-[11px] leading-5 text-[#796b51]">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                {sourceHealth.data.incompleteWorkspaceCount} workspace{sourceHealth.data.incompleteWorkspaceCount === 1 ? "" : "s"} lack a recent successful scan or have failed, stale, or missing source data. These are not counted as current.
              </div>
            )}

            {sourceHealth.data.customerWorkspaceCount === 0 ? (
              <p className="mt-4 rounded-[10px] border border-[#dedbd1] bg-[#fbfaf6] p-4 text-[12px] text-[#687973]" data-testid="state-platform-source-health-empty">
                No customer workspaces are registered yet. The internal default workspace is intentionally excluded.
              </p>
            ) : (
              <div className="mt-4">
                <AdminTable headers={["Workspace", "Data status", "Source health", "Latest collection"]}>
                  {sourceHealth.data.workspaces.map((workspace) => (
                    <tr key={workspace.id} data-testid={`row-platform-workspace-health-${workspace.id}`}>
                      <td className="px-4 py-3">
                        <span className="block font-medium text-[#263d42]">{workspace.name}</span>
                        <span className="mt-1 block font-mono text-[9px] text-[#82908a]">{workspace.id}</span>
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex rounded-full px-2 py-1 font-mono text-[9px] uppercase tracking-[.08em] ${statusStyle(workspace.completeness)}`}>
                          {statusLabel(workspace.completeness)}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-[10px] leading-5">
                        <span className="text-[#28685f]">{workspace.healthySourceCount} healthy</span>
                        <span className="text-[#9a9b8f]"> · </span>
                        <span className="text-[#a74b3e]">{workspace.failedSourceCount} failed</span>
                        <span className="text-[#9a9b8f]"> · </span>
                        <span className="text-[#8a5a12]">{workspace.staleSourceCount} stale</span>
                        <span className="text-[#9a9b8f]"> · </span>
                        <span className="text-[#6a7776]">{workspace.pausedSourceCount} paused</span>
                        <span className="text-[#9a9b8f]"> · </span>
                        <span className="text-[#6a7776]">{workspace.outOfScopeSourceCount} outside scan scope</span>
                      </td>
                      <td className="px-4 py-3">
                        {workspace.latestScan ? (
                          <>
                            <span className={`inline-flex rounded-full px-2 py-1 font-mono text-[9px] uppercase tracking-[.08em] ${statusStyle(workspace.latestScan.status)}`}>
                              {workspace.latestScan.status}
                            </span>
                            <span className="mt-1 block text-[10px] text-[#687973]">
                              {workspace.latestScan.sourcesChecked} checked · {workspace.latestScan.failed} failed
                            </span>
                            <span className="mt-1 block text-[10px] text-[#82908a]" data-testid={`text-platform-latest-scan-time-${workspace.id}`}>
                              {formatTime(workspace.latestScan.completedAt ?? workspace.latestScan.startedAt)}
                            </span>
                          </>
                        ) : <span className="text-[10px] text-[#8a5a12]">No scan recorded</span>}
                        <details className="mt-2">
                          <summary data-testid={`details-platform-workspace-health-${workspace.id}`} className="cursor-pointer text-[10px] font-semibold text-[#397c70] underline underline-offset-2">View source and scan details</summary>
                          <div className="mt-3 min-w-[460px] space-y-4">
                            <div>
                              <h3 className="mb-2 font-mono text-[9px] font-semibold uppercase tracking-[.1em] text-[#657474]">Configured sources</h3>
                              {workspace.sources.length ? (
                                <div className="space-y-2">
                                  {workspace.sources.map((source) => (
                                    <div key={source.id} data-testid={`row-platform-source-health-${source.id}`} className="rounded-lg border border-[#e5e2d8] bg-[#fbfaf6] px-3 py-2 text-[10px]">
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="font-medium text-[#263d42]">{source.vendorName} / {source.name}</span>
                                        <span className={`rounded-full px-2 py-1 font-mono text-[9px] uppercase ${statusStyle(source.status)}`}>{source.status}</span>
                                      </div>
                                      <p className="mt-1 text-[#687973]">
                                        Last checked: {formatTime(source.lastChecked)} · Last successful snapshot: {formatTime(source.lastSuccessfulSnapshotAt)}
                                      </p>
                                      {source.status === "out_of_scope" && <p className="mt-1 text-[#6a7776]">Not currently collected under this workspace’s provider limit.</p>}
                                      {source.lastError && <p className="mt-1 flex items-start gap-1 text-[#8e3f35]"><XCircle size={12} className="mt-0.5 shrink-0" />{source.lastError}</p>}
                                      {source.status === "stale" && <p className="mt-1 flex items-center gap-1 text-[#8a5a12]"><Clock3 size={12} />No successful snapshot within the freshness window.</p>}
                                    </div>
                                  ))}
                                </div>
                              ) : <p className="text-[10px] text-[#82908a]">No source records found for this workspace.</p>}
                            </div>
                            <div>
                              <h3 className="mb-2 font-mono text-[9px] font-semibold uppercase tracking-[.1em] text-[#657474]">Five most recent scans</h3>
                              {workspace.recentScans.length ? (
                                <div className="space-y-1">
                                  {workspace.recentScans.map((scan) => (
                                    <div key={scan.id} data-testid={`row-platform-scan-${scan.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#f0eee7] px-3 py-2 text-[10px]">
                                      <span className="text-[#687973]">{formatTime(scan.startedAt)}</span>
                                      <span className={`rounded-full px-2 py-1 font-mono text-[9px] uppercase ${statusStyle(scan.status)}`}>{scan.status}</span>
                                      <span className="font-mono text-[#566762]">{scan.sourcesChecked} checked · {scan.failed} failed</span>
                                      {scan.scannedProviders === null || scan.excludedProviders === null ? (
                                        <span className="w-full text-[#82908a]">Provider coverage was not recorded for this scan.</span>
                                      ) : (
                                        <>
                                          <span className="w-full text-[#566762]">
                                            Included: {scan.scannedProviders.length
                                              ? scan.scannedProviders.map((provider) => provider.name).join(", ")
                                              : "none"}
                                          </span>
                                          <span className="w-full text-[#8a5a12]">
                                            Excluded by plan limit: {scan.excludedProviders.length
                                              ? scan.excludedProviders.map((provider) => provider.name).join(", ")
                                              : "none"}
                                          </span>
                                        </>
                                      )}
                                      {scan.error && <span className="w-full text-[#8e3f35]">{scan.error}</span>}
                                    </div>
                                  ))}
                                </div>
                              ) : <p className="text-[10px] text-[#82908a]">No collection history recorded.</p>}
                            </div>
                          </div>
                        </details>
                      </td>
                    </tr>
                  ))}
                </AdminTable>
              </div>
            )}
            <p className="mt-3 text-[10px] text-[#82908a]" data-testid="text-platform-source-health-generated-at">
              Updated {formatTime(sourceHealth.data.generatedAt)} · Showing up to five recent scans per workspace.
            </p>
          </>
        ) : null}
      </section>

      {isLoading && <p className="text-[12px] text-[#6a7776]" data-testid="state-platform-providers-loading">Loading global source catalog…</p>}
      {isError && (
        <section role="alert" data-testid="state-platform-providers-error" className="rounded-[12px] border border-[#e8c8bf] bg-[#fcf2ed] p-5 text-[12px] text-[#8b5e56]">
          The global provider catalog could not be loaded.
          <button type="button" onClick={() => void refetch()} data-testid="button-retry-platform-providers" className="ml-2 font-semibold underline">Try again</button>
        </section>
      )}
      {!isLoading && !isError && groupedSources.map((providerSources) => (
        <section key={providerSources[0]?.vendorSlug} className="rounded-[12px] border border-[#dedbd1] bg-[#faf9f3] p-4 sm:p-5">
          <h2 className="mb-3 font-display text-[17px] font-semibold text-[#263d42]">{providerSources[0]?.vendorName}</h2>
          <AdminTable headers={["Source", "Type", "Official URL", "Global status", ""]}>
            {providerSources.map((source) => (
              <tr key={source.id} data-testid={`row-platform-source-${source.id}`}>
                <td className="px-4 py-3 font-medium">{source.name}</td>
                <td className="px-4 py-3 font-mono text-[10px]">{source.sourceType}</td>
                <td className="max-w-[360px] truncate px-4 py-3 font-mono text-[10px]" title={source.url}>
                  <a href={source.url} target="_blank" rel="noreferrer" className="text-[#397c70] underline underline-offset-2">{source.url}</a>
                </td>
                <td className="px-4 py-3">
                  <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 font-mono text-[9px] uppercase tracking-[.1em] ${source.enabled ? "bg-[#d9ede4] text-[#1e4d4a]" : "bg-[#e6e3db] text-[#6a7776]"}`}>
                    {source.enabled ? <CheckCircle2 size={11} /> : null}
                    {source.enabled ? "Enabled" : "Paused"}
                  </span>
                </td>
                <td className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => setPendingSource(source)}
                    disabled={updateSource.isPending}
                    data-testid={`button-toggle-platform-source-${source.id}`}
                    className={`whitespace-nowrap rounded-md px-2.5 py-1.5 text-[10px] font-semibold disabled:opacity-60 ${source.enabled ? "border border-[#e1c6bc] text-[#8e3f35] hover:bg-[#f8e9e3]" : "bg-[#397c70] text-white hover:bg-[#28685f]"}`}
                  >
                    {updateSource.isPending && pendingSource?.id === source.id ? <Loader2 size={11} className="mr-1 inline animate-spin" /> : null}
                    {source.enabled ? "Pause globally" : "Enable globally"}
                  </button>
                </td>
              </tr>
            ))}
          </AdminTable>
        </section>
      ))}

      <ConfirmModal
        open={pendingSource !== null}
        title={pendingSource?.enabled ? "Pause this source globally?" : "Enable this source globally?"}
        description={pendingSource?.enabled
          ? <>{pendingSource.name} will stop being scanned across all workspaces. Existing history will remain.</>
          : <>{pendingSource?.name} will become available for monitoring in all workspaces. Workspace administrators still choose which providers to monitor.</>}
        confirmText={pendingSource?.enabled ? "Pause globally" : "Enable globally"}
        intent={pendingSource?.enabled ? "danger" : "primary"}
        pending={updateSource.isPending}
        error={updateSource.error instanceof Error ? updateSource.error.message : null}
        onConfirm={confirmAvailability}
        onCancel={() => {
          setPendingSource(null);
          updateSource.reset();
        }}
      />
    </main>
  );
}
