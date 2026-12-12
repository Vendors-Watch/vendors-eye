import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useGetAdminOverview, useCreateAdminScan, getGetAdminOverviewQueryKey, getListAdminAuditQueryKey } from '@workspace/api-client-react';
import { Play, CheckCircle2, RefreshCw } from 'lucide-react';
import { ConfirmModal, AdminTable } from './AdminUi';
import { useAdminDateFormatter, parseAdminDate } from './adminDate';

type CheckpointFreshness =
  | { kind: 'valid'; date: Date }
  | { kind: 'unavailable' };

function ScanCoverageSummary({
  scannedProviders,
  excludedProviders,
}: {
  scannedProviders: Array<{ id: number; name: string }> | null;
  excludedProviders: Array<{ id: number; name: string }> | null;
}) {
  if (scannedProviders === null || excludedProviders === null) {
    return (
      <p className="mt-4 text-[11px] text-[#6a7776]" data-testid="admin-scan-coverage-unavailable">
        Provider coverage was not recorded for this scan.
      </p>
    );
  }

  return (
    <div className="mt-4 grid gap-3 rounded-[8px] border border-[#dfdcd2] bg-[#f5f4ee] p-3 text-[11px] sm:grid-cols-2" data-testid="admin-scan-provider-coverage">
      <div>
        <span className="block font-semibold text-[#28685f]">Included providers</span>
        <span className="mt-1 block text-[#1e3037]">
          {scannedProviders.length > 0 ? scannedProviders.map((provider) => provider.name).join(', ') : 'None'}
        </span>
      </div>
      <div>
        <span className="block font-semibold text-[#8a5a12]">Excluded by plan limit</span>
        <span className="mt-1 block text-[#1e3037]">
          {excludedProviders.length > 0 ? excludedProviders.map((provider) => provider.name).join(', ') : 'None'}
        </span>
      </div>
    </div>
  );
}

export function OverviewTab() {
  const formatAdminDate = useAdminDateFormatter();
  const { data: overview, isLoading, isError: isOverviewError } = useGetAdminOverview({
    query: {
      queryKey: getGetAdminOverviewQueryKey(),
      refetchInterval: 3000,
    },
  });
  const createScan = useCreateAdminScan();
  const queryClient = useQueryClient();
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [lastOverview, setLastOverview] = useState<typeof overview>(undefined);
  const [checkpointFreshness, setCheckpointFreshness] = useState<CheckpointFreshness | null>(null);

  useEffect(() => {
    if (overview && !isOverviewError) {
      const checkpointConfirmedAt = (overview as { checkpointConfirmedAt?: string }).checkpointConfirmedAt;
      setLastOverview(overview);
      setCheckpointFreshness((previousFreshness) => {
        if (checkpointConfirmedAt) {
          const checkpointDate = parseAdminDate(checkpointConfirmedAt);
          return !checkpointDate
            ? previousFreshness ?? { kind: 'unavailable' }
            : { kind: 'valid', date: checkpointDate };
        }

        return previousFreshness ?? { kind: 'valid', date: new Date() };
      });
    }
  }, [overview, isOverviewError]);

  const displayedOverview = overview ?? lastOverview;
  const healthySources = displayedOverview?.healthySources ?? [];

  if (isLoading && !displayedOverview) return <div className="text-[12px] text-[#6a7776]">Loading overview...</div>;
  if (!displayedOverview) return <div className="text-[12px] text-[#a74b3e]">Failed to load overview.</div>;

  const handleCreateScan = () => {
    createScan.mutate({ data: { confirmed: true } }, {
      onSuccess: () => {
        setScanModalOpen(false);
        queryClient.invalidateQueries({ queryKey: getGetAdminOverviewQueryKey() });
        queryClient.invalidateQueries({ queryKey: getListAdminAuditQueryKey() });
      }
    });
  };

  const errorMessage = createScan.error ? (createScan.error as Error).message || 'Failed to start manual scan.' : null;
  const retryFailedScan = displayedOverview.recentScan && (
    displayedOverview.recentScan.status === 'failed'
    || displayedOverview.recentScan.status === 'abandoned'
    || displayedOverview.recentScan.failed > 0
  );

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-2">
        {isOverviewError && (
          <div role="status" className="rounded-[9px] border border-[#e2c7c0] bg-[#fbf0ec] px-4 py-3 text-[12px] text-[#8b5148]">
            Overview refresh failed. Showing the last known scan progress; automatic retry will continue.
          </div>
        )}
        {checkpointFreshness && (
          <p className="text-[11px] text-[#6a7776]" data-testid="overview-checkpoint-freshness">
            {checkpointFreshness.kind === 'valid'
              ? `Checkpoint last refreshed ${formatAdminDate(checkpointFreshness.date.toISOString())}`
              : 'Checkpoint freshness unavailable'}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between">
        <h2 className="font-display text-[18px] font-semibold text-[#1e3037]">System Health</h2>
        <button onClick={() => setScanModalOpen(true)} className="inline-flex items-center gap-2 rounded-[8px] bg-[#397c70] px-3.5 py-2 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f]">
          <Play size={14} /> Run manual scan
        </button>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
          <p className="font-mono text-[10px] uppercase tracking-[.1em] text-[#6a7776]">Provider Coverage</p>
          <div className="mt-3 flex items-end gap-3">
            <span className="font-display text-[32px] font-semibold leading-none text-[#1e3037]">{displayedOverview.health.vendorCount}</span>
            <span className="text-[12px] font-medium text-[#6a7776]">vendors</span>
          </div>
          <p className="mt-2 text-[11px] text-[#8a9994]">{displayedOverview.health.enabledSourceCount} of {displayedOverview.health.sourceCount} sources enabled</p>
        </div>

        <div className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
          <p className="font-mono text-[10px] uppercase tracking-[.1em] text-[#6a7776]">Members</p>
          <div className="mt-3 flex items-end gap-3">
            <span className="font-display text-[32px] font-semibold leading-none text-[#1e3037]">{displayedOverview.members.active}</span>
            <span className="text-[12px] font-medium text-[#6a7776]">active</span>
          </div>
          <p className="mt-2 text-[11px] text-[#8a9994]">{displayedOverview.members.admins} administrators</p>
        </div>

        <div className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
          <p className="font-mono text-[10px] uppercase tracking-[.1em] text-[#6a7776]">Notifications</p>
          <div className="mt-3 flex items-end gap-3">
            <span className="font-display text-[32px] font-semibold leading-none text-[#1e3037]">{displayedOverview.notifications.accepted}</span>
            <span className="text-[12px] font-medium text-[#6a7776]">delivered</span>
          </div>
          <p className="mt-2 text-[11px] text-[#8a9994]">
            {displayedOverview.notifications.failed > 0 ? <span className="text-[#a74b3e] font-semibold">{displayedOverview.notifications.failed} failed</span> : '0 failures'}
            {displayedOverview.notifications.needsRepair > 0 && <span className="ml-2 text-[#8a5a12] font-semibold">{displayedOverview.notifications.needsRepair} need repair</span>}
            {displayedOverview.notifications.quarantined > 0 && <span className="ml-2 text-[#8a5a12] font-semibold">{displayedOverview.notifications.quarantined} quarantined</span>}
          </p>
        </div>
      </div>

      {displayedOverview.currentScan ? (
        <div className="rounded-[11px] border border-[#b8d0c4] bg-[#e8f1eb] p-5">
          <div className="flex items-center gap-3">
            <RefreshCw size={18} className="animate-spin text-[#397c70]" />
            <div>
              <h3 className="font-display text-[16px] font-semibold text-[#1e3037]">Scan in progress</h3>
              <p className="text-[12px] text-[#5d706d]">Started {formatAdminDate(displayedOverview.currentScan.startedAt)}</p>
            </div>
          </div>
          <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-[8px] border border-[#c7ddd0] bg-[#f3f8f3] p-3">
              <span className="block text-[11px] text-[#5d706d]">Sources Checked</span>
              <span className="mt-1 block font-mono text-[20px] font-semibold text-[#1e3037]">{displayedOverview.currentScan.sourcesChecked}</span>
            </div>
            <div className="rounded-[8px] border border-[#c7ddd0] bg-[#f3f8f3] p-3">
              <span className="block text-[11px] text-[#5d706d]">Changes Detected</span>
              <span className="mt-1 block font-mono text-[20px] font-semibold text-[#1e3037]">{displayedOverview.currentScan.changesDetected}</span>
            </div>
            <div className="rounded-[8px] border border-[#c7ddd0] bg-[#f3f8f3] p-3">
              <span className="block text-[11px] text-[#5d706d]">Unchanged</span>
              <span className="mt-1 block font-mono text-[20px] font-semibold text-[#1e3037]">{displayedOverview.currentScan.unchanged}</span>
            </div>
            <div className="rounded-[8px] border border-[#e2c7c0] bg-[#fbf0ec] p-3">
              <span className="block text-[11px] text-[#8b5148]">Failed</span>
              <span className="mt-1 block font-mono text-[20px] font-semibold text-[#a74b3e]">{displayedOverview.currentScan.failed}</span>
            </div>
          </div>
          <ScanCoverageSummary
            scannedProviders={displayedOverview.currentScan.scannedProviders}
            excludedProviders={displayedOverview.currentScan.excludedProviders}
          />
        </div>
      ) : displayedOverview.recentScan && (
        <div className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="font-display text-[16px] font-semibold text-[#1e3037]">Last Scan Result</h3>
              {retryFailedScan && (
                <p role="status" className="mt-1 text-[12px] text-[#a74b3e]">
                  {displayedOverview.recentScan.error || 'Some sources could not be checked.'} Retry the scan to check them again.
                </p>
              )}
            </div>
            {retryFailedScan && (
              <button
                onClick={() => setScanModalOpen(true)}
                className="inline-flex items-center gap-2 rounded-[8px] border border-[#a74b3e] px-3.5 py-2 text-[12px] font-semibold text-[#8b5148] transition hover:bg-[#fbf0ec]"
              >
                <RefreshCw size={14} /> Retry scan
              </button>
            )}
          </div>
          <div className="mt-3 grid grid-cols-2 gap-4 text-[12px] sm:grid-cols-5">
            <div>
              <span className="block text-[#6a7776]">Status</span>
              <span className="mt-1 inline-flex items-center gap-1.5 font-semibold text-[#28685f]"><CheckCircle2 size={14} /> {displayedOverview.recentScan.status}</span>
            </div>
            <div>
              <span className="block text-[#6a7776]">Sources Checked</span>
              <span className="mt-1 block font-mono text-[#1e3037]">{displayedOverview.recentScan.sourcesChecked}</span>
            </div>
            <div>
              <span className="block text-[#6a7776]">Changes Detected</span>
              <span className="mt-1 block font-mono text-[#1e3037]">{displayedOverview.recentScan.changesDetected}</span>
            </div>
            <div>
              <span className="block text-[#6a7776]">Unchanged</span>
              <span className="mt-1 block font-mono text-[#1e3037]">{displayedOverview.recentScan.unchanged}</span>
            </div>
            <div>
              <span className="block text-[#6a7776]">Failed</span>
              <span className="mt-1 block font-mono text-[#a74b3e]">{displayedOverview.recentScan.failed}</span>
            </div>
            <div>
              <span className="block text-[#6a7776]">Completed</span>
              <span className="mt-1 block text-[#1e3037]">{formatAdminDate(displayedOverview.recentScan.completedAt, '—')}</span>
            </div>
          </div>
          <ScanCoverageSummary
            scannedProviders={displayedOverview.recentScan.scannedProviders}
            excludedProviders={displayedOverview.recentScan.excludedProviders}
          />
        </div>
      )}

      <section aria-labelledby="provider-freshness-heading" data-testid="provider-freshness-summary">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h3 id="provider-freshness-heading" className="font-display text-[16px] font-semibold text-[#1e3037]">Provider Freshness</h3>
          <p className="text-[11px] text-[#6a7776]" data-testid="provider-freshness-scope">
            Only enabled sources are counted; disabled sources are excluded from these totals and issue lists. A source can be both stale and failed.
          </p>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-[9px] border border-[#c7ddd0] bg-[#f3f8f3] px-4 py-3">
            <p className="text-[11px] text-[#5d706d]">Healthy sources</p>
            <p className="mt-1 font-mono text-[22px] font-semibold text-[#28685f]" data-testid="provider-freshness-healthy-count">{healthySources.length}</p>
          </div>
          <div className="rounded-[9px] border border-[#e3d5b7] bg-[#fbf6e9] px-4 py-3">
            <p className="text-[11px] text-[#8a5a12]">Stale sources</p>
            <p className="mt-1 font-mono text-[22px] font-semibold text-[#8a5a12]" data-testid="provider-freshness-stale-count">{displayedOverview.staleSources.length}</p>
          </div>
          <div className="rounded-[9px] border border-[#e2c7c0] bg-[#fbf0ec] px-4 py-3">
            <p className="text-[11px] text-[#8b5148]">Failed sources</p>
            <p className="mt-1 font-mono text-[22px] font-semibold text-[#a74b3e]" data-testid="provider-freshness-failed-count">{displayedOverview.failedSources.length}</p>
          </div>
        </div>
      </section>

      {displayedOverview.failedSources.length > 0 && (
        <div>
          <h3 className="mb-4 font-display text-[16px] font-semibold text-[#1e3037]">Source Health Issues</h3>
          <AdminTable headers={['Vendor', 'Source', 'URL', 'Failure', 'Last Attempt', 'Last Successful Snapshot']}>
            {displayedOverview.failedSources.map(s => (
              <tr key={s.id}>
                <td className="px-4 py-3">{s.vendorName}</td>
                <td className="px-4 py-3">{s.name}</td>
                <td className="px-4 py-3 font-mono text-[10px] text-[#6a7776]">{s.url}</td>
                <td className="max-w-[360px] px-4 py-3 text-[#a74b3e]">
                  <p className="font-semibold">Collection failed</p>
                  <p className="mt-1 text-[11px] leading-4">{s.lastError}</p>
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-[#6a7776]">
                  {formatAdminDate(s.lastChecked)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-[#6a7776]">
                  {formatAdminDate(s.lastSuccessfulSnapshotAt, 'Never')}
                </td>
              </tr>
            ))}
          </AdminTable>
        </div>
      )}

      {displayedOverview.staleSources.length > 0 && (
        <div data-testid="admin-stale-sources">
          <h3 className="mb-4 font-display text-[16px] font-semibold text-[#1e3037]">Stale Sources</h3>
          <AdminTable headers={['Vendor', 'Source', 'URL', 'Status', 'Last Successful Snapshot']}>
            {displayedOverview.staleSources.map(s => (
              <tr key={s.id}>
                <td className="px-4 py-3">{s.vendorName}</td>
                <td className="px-4 py-3">{s.name}</td>
                <td className="px-4 py-3 font-mono text-[10px] text-[#6a7776]">{s.url}</td>
                <td className="px-4 py-3 font-semibold text-[#8a5a12]">Snapshot stale</td>
                <td className="whitespace-nowrap px-4 py-3 text-[#6a7776]">
                  {formatAdminDate(s.lastSuccessfulSnapshotAt, 'Never')}
                </td>
              </tr>
            ))}
          </AdminTable>
        </div>
      )}

      {healthySources.length > 0 && (
        <div data-testid="admin-healthy-sources">
          <h3 className="mb-4 font-display text-[16px] font-semibold text-[#1e3037]">Healthy Sources</h3>
          <AdminTable headers={['Vendor', 'Source', 'URL', 'Status', 'Last Successful Snapshot']}>
            {healthySources.map(s => (
              <tr key={s.id}>
                <td className="px-4 py-3">{s.vendorName}</td>
                <td className="px-4 py-3">{s.name}</td>
                <td className="px-4 py-3 font-mono text-[10px] text-[#6a7776]">{s.url}</td>
                <td className="px-4 py-3 font-semibold text-[#28685f]">Healthy</td>
                <td className="whitespace-nowrap px-4 py-3 text-[#6a7776]">
                  {formatAdminDate(s.lastSuccessfulSnapshotAt)}
                </td>
              </tr>
            ))}
          </AdminTable>
        </div>
      )}

      <ConfirmModal 
        open={scanModalOpen} 
        title={retryFailedScan ? "Retry provider scan?" : "Run manual scan?"}
        description={retryFailedScan
          ? "This will immediately check all enabled sources again. Depending on the source count, it may take a few minutes."
          : "This will immediately queue a check across all enabled sources for all monitored vendors. Depending on the source count, it may take a few minutes."}
        confirmText={retryFailedScan ? "Retry Scan" : "Start Scan"}
        pending={createScan.isPending}
        error={errorMessage}
        onConfirm={handleCreateScan}
        onCancel={() => { setScanModalOpen(false); createScan.reset(); }}
      />
    </div>
  );
}
