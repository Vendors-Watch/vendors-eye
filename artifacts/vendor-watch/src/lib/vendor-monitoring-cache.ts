import type { QueryClient } from '@tanstack/react-query';
import { getGetDashboardQueryKey, getListVendorsQueryKey } from '@workspace/api-client-react';
import type { Vendor } from '@workspace/api-client-react';
import { isCurrentMutationContext } from './mutation-identity';
import type { MutationContext } from './mutation-identity';

export function applyVendorMonitoringSuccessIfCurrent(
  queryClient: QueryClient,
  context: MutationContext,
  updated: Vendor,
): boolean {
  if (!isCurrentMutationContext(context)) return false;

  queryClient.setQueryData<Vendor[]>(getListVendorsQueryKey(), (old) =>
    old?.map((item) => item.id === updated.id ? updated : item),
  );
  void queryClient.invalidateQueries({ queryKey: getGetDashboardQueryKey() });
  return true;
}
