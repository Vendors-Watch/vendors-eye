import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useListAdminProviders, useUpdateAdminVendor, useRetryAdminSource, getListAdminProvidersQueryKey, getGetAdminOverviewQueryKey, getListAdminAuditQueryKey } from '@workspace/api-client-react';
import { AlertTriangle, CheckCircle2, Loader2, RotateCcw } from 'lucide-react';
import { ConfirmModal, AdminTable } from './AdminUi';
import { useAdminDateFormatter } from './adminDate';

export function ProvidersTab() {
  const formatAdminDate = useAdminDateFormatter();
  const { data: providers, isLoading } = useListAdminProviders();
  const queryClient = useQueryClient();
  const updateVendor = useUpdateAdminVendor();
  const retrySource = useRetryAdminSource();
  
  const [vendorAction, setVendorAction] = useState<{id: number, monitored: boolean} | null>(null);
  const [retryingSourceId, setRetryingSourceId] = useState<number | null>(null);

  if (isLoading) return <div className="text-[12px] text-[#6a7776]">Loading providers...</div>;

  const invalidateViews = () => {
    queryClient.invalidateQueries({ queryKey: getListAdminProvidersQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetAdminOverviewQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListAdminAuditQueryKey() });
  };

  const handleConfirmVendor = () => {
    if (!vendorAction) return;
    updateVendor.mutate({ vendorId: vendorAction.id, data: { monitored: vendorAction.monitored, confirmed: true } }, {
      onSuccess: () => {
        setVendorAction(null);
        invalidateViews();
      }
    });
  };

  const handleRetrySource = (sourceId: number) => {
    setRetryingSourceId(sourceId);
    retrySource.mutate({ sourceId, data: { confirmed: true } }, {
      onSuccess: () => {
        setRetryingSourceId(null);
        invalidateViews();
      },
      onError: () => {
        setRetryingSourceId(null);
      },
    });
  };

  const vendorError = updateVendor.error ? (updateVendor.error as Error).message || 'Failed to update vendor.' : null;
  const retryError = retrySource.error ? (retrySource.error as Error).message || 'Failed to retry source.' : null;

  return (
    <div className="flex flex-col gap-8">
      <p className="rounded-[10px] border border-[#d9d8ce] bg-[#f8f7f2] px-4 py-3 text-[11px] leading-5 text-[#6a7776]">
        Choose which providers this workspace monitors. Source URLs and their global availability are managed by Vendors Eye operators; use Retry to request an immediate check for an available source.
      </p>
      {providers?.map(provider => (
        <div key={provider.vendor.id} className="rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6] p-5">
          <div className="flex items-center justify-between border-b border-[#efede5] pb-4">
            <div>
              <h3 className="font-display text-[18px] font-semibold text-[#1e3037]">{provider.vendor.name}</h3>
              <p className="mt-1 font-mono text-[10px] text-[#6a7776]">SLUG: {provider.vendor.slug}</p>
            </div>
            <button 
              onClick={() => setVendorAction({ id: provider.vendor.id, monitored: !provider.vendor.monitored })}
              className={`rounded-lg px-3 py-1.5 text-[11px] font-semibold transition ${provider.vendor.monitored ? 'border border-[#d8d5cb] bg-[#f8f7f2] text-[#6a7776] hover:bg-[#eeece6]' : 'bg-[#397c70] text-[#eff7f1] hover:bg-[#28685f]'}`}
            >
              {provider.vendor.monitored ? 'Disable Monitoring' : 'Enable Monitoring'}
            </button>
          </div>
          
          <div className="mt-4">
            <h4 className="mb-3 font-mono text-[10px] uppercase tracking-[.1em] text-[#6a7776]">Sources</h4>
            <AdminTable headers={['Name', 'Type', 'URL', 'Source Health', 'Last Attempt', 'Last Successful Snapshot', 'Action']}>
              {provider.sources.map(source => (
                <tr key={source.id} className={!source.enabled ? 'opacity-60' : ''}>
                  <td className="px-4 py-3">{source.name}</td>
                  <td className="px-4 py-3 font-mono text-[10px]">{source.sourceType}</td>
                  <td className="px-4 py-3 font-mono text-[10px] truncate max-w-[200px]" title={source.url}>{source.url}</td>
                  <td className="px-4 py-3">
                    <div className="min-w-[220px]">
                      <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[9px] uppercase tracking-[.1em] ${
                        !source.enabled
                          ? 'bg-[#e6e3db] text-[#6a7776]'
                          : source.lastError
                          ? 'bg-[#f5ddd5] text-[#8e3f35]'
                          : 'bg-[#d9ede4] text-[#1e4d4a]'
                      }`}>
                        {!source.enabled ? null : source.lastError ? <AlertTriangle size={11} /> : <CheckCircle2 size={11} />}
                        {!source.enabled ? 'Unavailable' : source.lastError ? 'Failed' : 'Available'}
                      </span>
                      {!source.enabled && (
                        <p className="mt-1.5 max-w-[280px] text-[10px] leading-4 text-[#6a7776]">
                          Disabled globally by Vendors Eye. Workspace administrators cannot turn this source back on.
                        </p>
                      )}
                      {source.lastError && (
                        <p className="mt-1.5 max-w-[280px] text-[11px] leading-4 text-[#8e3f35]">
                          {source.lastError}
                        </p>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-[#6a7776]">
                    <span className="whitespace-nowrap">{source.lastChecked ? formatAdminDate(source.lastChecked) : 'Never'}</span>
                    {source.lastError && <span className="mt-1 block text-[10px] text-[#a74b3e]">Failure recorded</span>}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap text-[#6a7776]">
                    {formatAdminDate(source.lastSuccessfulSnapshotAt, 'Never')}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3 whitespace-nowrap">
                      {source.lastError && source.enabled && (
                        <button
                          onClick={() => handleRetrySource(source.id)}
                          disabled={retrySource.isPending}
                          className="inline-flex items-center gap-1 text-[#397c70] hover:text-[#28685f] disabled:cursor-wait disabled:opacity-60 font-semibold text-[11px]"
                          title="Retry this source now"
                        >
                          {retryingSourceId === source.id ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}
                          {retryingSourceId === source.id ? 'Retrying…' : 'Retry'}
                        </button>
                      )}
                    </div>
                    {retryError && retryingSourceId === null && source.lastError && (
                      <p className="mt-1 text-[10px] text-[#a74b3e]">{retryError}</p>
                    )}
                  </td>
                </tr>
              ))}
            </AdminTable>
          </div>
        </div>
      ))}

      <ConfirmModal 
        open={!!vendorAction}
        title={vendorAction?.monitored ? "Enable vendor monitoring?" : "Disable vendor monitoring?"}
        description={vendorAction?.monitored ? "This will resume active checks across all enabled sources for this vendor." : "This will pause all checks for this vendor. Sources will not be scanned until re-enabled."}
        confirmText={vendorAction?.monitored ? "Enable" : "Disable"}
        intent={vendorAction?.monitored ? "primary" : "danger"}
        pending={updateVendor.isPending}
        error={vendorError}
        onConfirm={handleConfirmVendor}
        onCancel={() => { setVendorAction(null); updateVendor.reset(); }}
      />

    </div>
  );
}
