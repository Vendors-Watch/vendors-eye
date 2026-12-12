import { useEffect, useRef } from 'react';
import { getGetAuthSessionQueryKey, useGetAuthSession } from '@workspace/api-client-react';
import { useQueryClient } from '@tanstack/react-query';
import { SESSION_VERIFICATION_FRESHNESS_MS } from '@/lib/session-recovery';

export default function SessionVisibilityRecovery() {
  const queryClient = useQueryClient();
  const session = useGetAuthSession({
    query: {
      queryKey: getGetAuthSessionQueryKey(),
    },
  });
  const wasHidden = useRef(typeof document !== 'undefined' && document.visibilityState === 'hidden');

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        wasHidden.current = true;
        return;
      }
      if (!wasHidden.current) return;

      wasHidden.current = false;
      const hasCachedVerification = session.dataUpdatedAt > 0;
      const verificationIsStale = hasCachedVerification
        && Date.now() - session.dataUpdatedAt >= SESSION_VERIFICATION_FRESHNESS_MS;
      if (!session.isFetching && (!hasCachedVerification || !verificationIsStale)) return;
      // A browser can suspend an in-flight request while its tab is hidden.
      // Cancel it explicitly before refetching: a first verification has no
      // cached data, so refetch alone may join the suspended promise instead
      // of replacing it. The access gate still waits for a successful response.
      void (async () => {
        const queryKey = getGetAuthSessionQueryKey();
        if (session.isFetching) {
          await queryClient.cancelQueries({ queryKey, exact: true });
        }
        await session.refetch();
      })();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [queryClient, session.dataUpdatedAt, session.isFetching, session.refetch]);

  return null;
}
