import { TriangleAlert } from 'lucide-react';
import { Link } from 'wouter';
import {
  getGetProviderWatchLimitQueryKey,
  useGetProviderWatchLimit,
} from '@workspace/api-client-react';

export default function ProviderWatchLimitWarning({ workspaceId }: { workspaceId?: string | null }) {
  const providerWatchLimit = useGetProviderWatchLimit({
    query: {
      queryKey: [...getGetProviderWatchLimitQueryKey(), workspaceId],
      enabled: Boolean(workspaceId),
      staleTime: 0,
      refetchInterval: 60_000,
      refetchIntervalInBackground: false,
    },
  });
  const limit = providerWatchLimit.data;

  if (!workspaceId || !limit?.overLimit || limit.workspaceId !== workspaceId) return null;

  const planName = limit.plan.charAt(0).toUpperCase() + limit.plan.slice(1);

  return (
    <section
      role="status"
      data-testid="notice-overview-provider-watch-limit"
      className="mb-5 flex flex-col gap-3 rounded-[11px] border border-[#e6c790] bg-[#fff6e5] p-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex items-start gap-3">
        <TriangleAlert size={17} className="mt-0.5 shrink-0 text-[#9a691d]" />
        <div>
          <h2 className="text-[13px] font-semibold text-[#72501f]">This workspace is over its provider watch limit</h2>
          <p className="mt-1 text-[12px] leading-5 text-[#725a34]" data-testid="text-overview-provider-watch-count">
            {limit.monitoredProviders} active watches; the {planName} plan allows {limit.maxMonitoredProviders}.
            {' '}Scans include {limit.scannedProviders.map((provider) => provider.name).join(', ')}.
            {limit.excludedProviders.length > 0
              ? ` Excluded from scans: ${limit.excludedProviders.map((provider) => provider.name).join(', ')}.`
              : ''}
          </p>
        </div>
      </div>
      <Link
        href="/app/vendors"
        data-testid="link-overview-provider-watches"
        className="inline-flex shrink-0 items-center justify-center rounded-[8px] border border-[#d6bd8f] bg-[#fffaf0] px-3 py-2 text-[11px] font-semibold text-[#72501f] hover:bg-white"
      >
        Review provider watches
      </Link>
    </section>
  );
}
