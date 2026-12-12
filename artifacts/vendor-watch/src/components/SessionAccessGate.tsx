import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Link } from 'wouter';
import { useAuth, useAuthActions } from '@/lib/auth-context';
import { onlineManager, useQueryClient } from '@tanstack/react-query';
import { getGetAuthSessionQueryKey, useGetAuthSession } from '@workspace/api-client-react';
import { AlertCircle, LogOut, RefreshCw, WifiOff } from 'lucide-react';
import { trackEvent } from '@/lib/analytics';
import { setCurrentWorkspaceId } from '@/lib/mutation-identity';
import { sessionConnectionWaitMessage, sessionFailureMessage, sessionRecoveryOptions, sessionWaitingForConnection, SESSION_STARTUP_WATCHDOG_MS } from '@/lib/session-recovery';
import { useSignOutFlow } from '@/hooks/useSignOutFlow';
import { listenForWorkspaceChanges } from '@/components/workspace/workspaceChange';

const subscribeOnlineStatus = (onChange: () => void) => onlineManager.subscribe(onChange);
const getOnlineStatus = () => onlineManager.isOnline();

export default function SessionAccessGate({ children, signedOutContent, signOutRedirect }: {
  children: ReactNode;
  signedOutContent: ReactNode;
  signOutRedirect: string;
}) {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const { signOut } = useAuthActions();
  const queryClient = useQueryClient();
  const isOnline = useSyncExternalStore(subscribeOnlineStatus, getOnlineStatus, getOnlineStatus);
  const session = useGetAuthSession({
    query: { queryKey: getGetAuthSessionQueryKey(), enabled: Boolean(isLoaded && isSignedIn), ...sessionRecoveryOptions },
  });
  const [workspaceRecoveryPending, setWorkspaceRecoveryPending] = useState(false);
  const [startupCheckStalled, setStartupCheckStalled] = useState(false);
  const lastVerifiedIdentity = useRef<string | null>(null);
  const lastVerifiedIdentityRef = useRef<string | null>(null);
  const identityRecheckRequested = useRef<string | null>(null);
  const { signOutPending, signOutError, runSignOut } = useSignOutFlow();
  useEffect(() => {
    if (isLoaded || session.dataUpdatedAt > 0 || session.isError) {
      setStartupCheckStalled(false);
      return;
    }
    if (!session.isPending || session.fetchStatus !== 'fetching') return;

    const timeout = window.setTimeout(() => {
      setStartupCheckStalled(true);
      void queryClient.cancelQueries({
        queryKey: getGetAuthSessionQueryKey(),
        exact: true,
      });
    }, SESSION_STARTUP_WATCHDOG_MS);
    return () => window.clearTimeout(timeout);
  }, [isLoaded, queryClient, session.dataUpdatedAt, session.fetchStatus, session.isError, session.isPending]);
  useEffect(() => {
    const sessionUser = session.data?.user;
    let verifiedWorkspaceId: string | null = null;
    if (sessionUser && sessionUser.id === userId) {
      verifiedWorkspaceId = sessionUser.workspaceId ?? null;
    }
    setCurrentWorkspaceId(verifiedWorkspaceId);
  }, [session.data?.user?.id, session.data?.user?.workspaceId, userId]);

  useEffect(() => {
    if (!isLoaded || !isSignedIn || !userId) {
      lastVerifiedIdentityRef.current = null;
      identityRecheckRequested.current = null;
      return;
    }

    const identityChanged = lastVerifiedIdentityRef.current !== null && lastVerifiedIdentityRef.current !== userId;
    lastVerifiedIdentityRef.current = userId;
    const sessionIdentity = session.data?.user?.id ?? null;
    if (
      (identityChanged || (sessionIdentity !== null && sessionIdentity !== userId))
      && identityRecheckRequested.current !== userId
    ) {
      identityRecheckRequested.current = userId;
      const requestedIdentity = userId;
      void (async () => {
        const protectedQueries = {
          predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
            queryKey[0] !== getGetAuthSessionQueryKey()[0],
        };
        await queryClient.cancelQueries(protectedQueries);
        queryClient.removeQueries(protectedQueries);
        if (lastVerifiedIdentityRef.current === requestedIdentity) {
          await session.refetch();
        }
      })();
    } else if (sessionIdentity === userId) {
      identityRecheckRequested.current = null;
    }
  }, [isLoaded, isSignedIn, userId, session.data?.user?.id, session.refetch, queryClient]);

  useEffect(() => {
    if (!isLoaded || !isSignedIn || !userId) return;
    const sessionQueryKey = getGetAuthSessionQueryKey();
    let changeRevision = 0;
    let refreshInFlight = false;

    const refreshWorkspace = async () => {
      if (refreshInFlight) return;
      refreshInFlight = true;
      setWorkspaceRecoveryPending(true);
      let processedRevision = 0;
      let failed = false;
      try {
        while (processedRevision !== changeRevision) {
          const revisionBeingProcessed = changeRevision;
          const refreshedSession = await session.refetch();
          if (refreshedSession.isError) {
            throw new Error('Could not refresh the active workspace session');
          }
          const protectedQuery = {
            predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
              queryKey[0] !== sessionQueryKey[0],
          };
          await queryClient.cancelQueries(protectedQuery);
          await queryClient.invalidateQueries(protectedQuery);
          processedRevision = revisionBeingProcessed;
        }
      } catch {
        failed = true;
      } finally {
        refreshInFlight = false;
        setWorkspaceRecoveryPending(false);
        if (!failed && processedRevision !== changeRevision) {
          void refreshWorkspace();
        }
      }
    };

    return listenForWorkspaceChanges(() => {
      changeRevision += 1;
      void refreshWorkspace();
    });
  }, [isLoaded, isSignedIn, userId, queryClient, session.refetch]);

  const handleSignOut = () => {
    void runSignOut(async () => {
      await signOut({ redirectUrl: signOutRedirect });
      trackEvent('account_signed_out');
    });
  };
  const retrySessionVerification = async () => {
    setStartupCheckStalled(false);
    setWorkspaceRecoveryPending(true);
    try {
      if (session.isFetching) {
        await queryClient.cancelQueries({
          queryKey: getGetAuthSessionQueryKey(),
          exact: true,
        });
      }
      const refreshedSession = await session.refetch();
      if (refreshedSession.isError || refreshedSession.data?.authenticated !== true) return;

      const protectedQuery = {
        predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
          queryKey[0] !== getGetAuthSessionQueryKey()[0],
      };
      await queryClient.cancelQueries(protectedQuery);
      await queryClient.invalidateQueries(protectedQuery);
    } finally {
      setWorkspaceRecoveryPending(false);
    }
  };
  const waitingForConnection = sessionWaitingForConnection(session.fetchStatus, isOnline);
  if (!isLoaded) {
    if (waitingForConnection) return <CheckingSession waitingMessage={sessionConnectionWaitMessage()} />;
    if (!startupCheckStalled) return <CheckingSession />;
    return (
      <div className="noise-layer signal-shell flex min-h-[100dvh] items-center justify-center px-5 py-10">
        <main className="w-full max-w-[470px] rounded-[18px] border border-[#e8c8bf] bg-[#fcf2ed] p-7 shadow-[0_22px_50px_rgba(47,54,47,.1)] sm:p-9">
          <div className="grid size-11 place-items-center rounded-[13px] bg-[#f2d8cf] text-[#a74b3e]"><AlertCircle size={21} /></div>
          <h1 className="mt-5 font-display text-[28px] font-semibold leading-[1.08] tracking-[-.04em] text-[#713c36]">Sign-in check is taking too long.</h1>
          <p data-testid="status-auth-startup-timeout" role="alert" className="mt-3 text-[13px] leading-6 text-[#8b5e56]">Your workspace stays hidden until your session is verified. Retry the check, or sign out and sign in again.</p>
          <button type="button" data-testid="button-retry-auth" onClick={() => void retrySessionVerification()} className="mt-6 inline-flex items-center gap-2 rounded-[8px] bg-[#a74b3e] px-4 py-2.5 text-[12px] font-semibold text-[#fff6f0]"><RefreshCw size={14} /> Retry session check</button>
          <button type="button" data-testid="button-auth-sign-out" onClick={() => void handleSignOut()} disabled={signOutPending} aria-busy={signOutPending} className="ml-3 inline-flex items-center gap-2 rounded-[8px] border border-[#d9aaa0] px-4 py-2.5 text-[12px] font-semibold text-[#8e4037] disabled:cursor-wait disabled:opacity-60">
            {signOutPending ? <RefreshCw size={14} className="animate-spin" /> : <LogOut size={14} />}
            {signOutPending ? 'Signing out…' : 'Sign out'}
          </button>
          {signOutError && <p role="alert" className="mt-3 text-[12px] leading-5 text-[#8b5e56]">{signOutError}</p>}
          <Link href="/help#sign-in-trouble" data-testid="link-auth-help" className="mt-4 inline-flex text-[12px] font-semibold text-[#397c70] underline underline-offset-2">Read sign-in troubleshooting</Link>
        </main>
      </div>
    );
  }
  if (!isSignedIn) return <>{signedOutContent}</>;

  const checking = waitingForConnection || session.isFetching || session.isLoading || (!session.data && !session.isError) || workspaceRecoveryPending;
  const sessionIdentity = session.data?.user?.id ?? null;
  const workspaceRecoveryConfirmed = session.data?.workspaceAccessRevoked === true
    && session.data.user.workspaceId == null;
  const sessionIdentityVerified = session.data?.authenticated === true
    && sessionIdentity === userId
    && (!session.data.workspaceAccessRevoked || workspaceRecoveryConfirmed);
  // Losing one workspace does not invalidate the Google sign-in. Let the
  // workspace gate show recovery while keeping its own active-membership
  // check in place before any protected workspace content is rendered.
  const verified = !waitingForConnection && !session.isError && sessionIdentityVerified;
  const identity = userId ?? sessionIdentity;
  if (verified && identity) lastVerifiedIdentity.current = identity;
  const sameVerifiedIdentity = userId
    ? lastVerifiedIdentity.current === userId
    : identity === null || lastVerifiedIdentity.current === identity;
  const preserveDraft = checking && lastVerifiedIdentity.current !== null && sameVerifiedIdentity;
  const failure = waitingForConnection
    ? sessionConnectionWaitMessage()
    : sessionFailureMessage(session.error ?? { status: 401 });
  return <>
    {checking ? (
      <CheckingSession
        waitingMessage={waitingForConnection ? failure : undefined}
        onSignOut={waitingForConnection ? handleSignOut : undefined}
        signOutError={waitingForConnection ? signOutError : null}
        signOutPending={signOutPending}
      />
    ) : !verified && (
      <div className="noise-layer signal-shell flex min-h-[100dvh] items-center justify-center px-5 py-10">
        <main className="w-full max-w-[470px] rounded-[18px] border border-[#e8c8bf] bg-[#fcf2ed] p-7 shadow-[0_22px_50px_rgba(47,54,47,.1)] sm:p-9">
          <div className="grid size-11 place-items-center rounded-[13px] bg-[#f2d8cf] text-[#a74b3e]"><AlertCircle size={21} /></div>
          <h1 className="mt-5 font-display text-[28px] font-semibold leading-[1.08] tracking-[-.04em] text-[#713c36]">{failure.title}</h1>
          <p data-testid="status-auth-error" role="alert" className="mt-3 text-[13px] leading-6 text-[#8b5e56]">{failure.message}</p>
          <button type="button" data-testid="button-retry-auth" onClick={() => void retrySessionVerification()} className="mt-6 inline-flex items-center gap-2 rounded-[8px] bg-[#a74b3e] px-4 py-2.5 text-[12px] font-semibold text-[#fff6f0]"><RefreshCw size={14} /> Try again</button>
          <button type="button" data-testid="button-auth-sign-out" onClick={() => void handleSignOut()} disabled={signOutPending} aria-busy={signOutPending} className="ml-3 inline-flex items-center gap-2 rounded-[8px] border border-[#d9aaa0] px-4 py-2.5 text-[12px] font-semibold text-[#8e4037] disabled:cursor-wait disabled:opacity-60">
            {signOutPending ? <RefreshCw size={14} className="animate-spin" /> : <LogOut size={14} />}
            {signOutPending ? 'Signing out…' : 'Sign out'}
          </button>
          <Link href="/help#sign-in-trouble" data-testid="link-auth-help" className="mt-4 inline-flex text-[12px] font-semibold text-[#397c70] underline underline-offset-2">Read sign-in troubleshooting</Link>
          {signOutError && <p role="alert" className="mt-3 text-[12px] leading-5 text-[#8b5e56]">{signOutError}</p>}
        </main>
      </div>
    )}
    {(verified || preserveDraft) && (
      // Preserve mounted drafts during a check, but hide and disable all
      // protected content until the server has finished verifying access.
      <div hidden={checking} inert={checking}>{children}</div>
    )}
  </>;
}

function CheckingSession({ waitingMessage, onSignOut, signOutError, signOutPending }: {
  waitingMessage?: ReturnType<typeof sessionConnectionWaitMessage>;
  onSignOut?: () => void;
  signOutError?: string | null;
  signOutPending?: boolean;
}) {
  return <div className="signal-shell flex min-h-[100dvh] items-center justify-center px-5" data-testid="state-auth-loading">
    <div className="w-full max-w-[440px] space-y-3">
      {waitingMessage ? (
        <>
          <div role="status" aria-live="polite" className="space-y-2">
            <p className="flex items-center gap-2 text-[13px] text-[#6a7776]"><WifiOff size={15} /> {waitingMessage.title}</p>
            <p className="text-[12px] leading-5 text-[#6a7776]">{waitingMessage.message}</p>
          </div>
          {onSignOut && (
            <div className="space-y-2">
              <button type="button" data-testid="button-auth-sign-out" onClick={onSignOut} disabled={signOutPending} aria-busy={signOutPending} className="inline-flex items-center gap-2 rounded-[8px] border border-[#cbd2ce] px-4 py-2.5 text-[12px] font-semibold text-[#465653] disabled:cursor-wait disabled:opacity-60">
                {signOutPending ? <RefreshCw size={14} className="animate-spin" /> : <LogOut size={14} />}
                {signOutPending ? 'Signing out…' : 'Sign out'}
              </button>
              {signOutError && <p role="alert" className="text-[12px] leading-5 text-[#8b5e56]">{signOutError}</p>}
            </div>
          )}
          <Link href="/help#sign-in-trouble" data-testid="link-auth-help" className="inline-flex text-[12px] font-semibold text-[#397c70] underline underline-offset-2">Read sign-in troubleshooting</Link>
        </>
      ) : (
        <>
          <p role="status" aria-live="polite" className="flex items-center gap-2 text-[13px] text-[#6a7776]"><RefreshCw size={15} className="animate-spin" /> Checking your sign-in…</p>
          <div className="skeleton h-8 w-2/3 rounded" /><div className="skeleton h-16 rounded" />
        </>
      )}
    </div>
  </div>;
}