import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { onlineManager, QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getGetAuthSessionQueryKey, SESSION_VERIFICATION_TIMEOUT_MS, useGetAuthSession } from '@workspace/api-client-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SessionAccessGate from '../src/components/SessionAccessGate';
import { sessionRecoveryOptions } from '../src/lib/session-recovery';
import {
  captureMutationContext,
  isCurrentMutationContext,
  setCurrentClerkIdentity,
  setCurrentWorkspaceId,
} from '../src/lib/mutation-identity';

const auth = vi.hoisted(() => ({ isLoaded: true, isSignedIn: true, userId: 'test-member' as string | null }));
const signOut = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const analytics = vi.hoisted(() => ({ trackEvent: vi.fn() }));
vi.mock('../src/lib/auth-context', () => ({ useAuth: () => auth, useAuthActions: () => ({ signOut }) }));
vi.mock('../src/lib/analytics', () => analytics);

const session = { authenticated: true, user: { id: 'test-member', role: 'member', status: 'active', workspaceId: 'test-workspace' } };
const reply = (status: number, body: unknown = { error: 'Verification rejected' }) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let fetchMock: ReturnType<typeof vi.fn>;
let client: QueryClient;
function ProtectedDraft({ loadProfile = false }: { loadProfile?: boolean }) {
  // A second observer must inherit the same bounded retry policy.
  const { data } = useGetAuthSession();
  const { data: profile } = useQuery({
    queryKey: ['/api/profile'],
    queryFn: async ({ signal }) => {
      const response = await fetch('/api/profile', { credentials: 'include', signal });
      if (!response.ok) throw new Error('Could not load workspace profile');
      return response.json() as Promise<{ companyName: string }>;
    },
    enabled: loadProfile,
  });
  return <>
    <input aria-label="Protected draft" defaultValue="Original draft" />
    <p data-testid="protected-workspace">{data?.user.workspaceId}</p>
    {profile && <p data-testid="protected-profile">{(profile as { companyName: string }).companyName}</p>}
  </>;
}
function PendingWorkspaceSaveProbe() {
  useEffect(() => {
    setCurrentClerkIdentity(auth.userId);
  }, [auth.userId]);
  const { data: activeSession } = useGetAuthSession();
  const activeWorkspaceId = activeSession?.user.workspaceId ?? null;
  const queryClient = useQueryClient();
  const getProfile = () => queryClient.getQueryData<{ companyName: string }>(['/api/profile']);
  const profile = useSyncExternalStore(
    (onStoreChange) => queryClient.getQueryCache().subscribe(onStoreChange),
    getProfile,
    getProfile,
  );
  const save = useMutation({
    mutationFn: async () => {
      const response = await fetch('/api/profile', { method: 'PUT' });
      if (!response.ok) throw new Error('Could not save workspace profile');
      return response.json() as Promise<{ companyName: string }>;
    },
  });
  const startSave = () => {
    const mutationContext = captureMutationContext(auth.userId, activeWorkspaceId);
    save.mutate(undefined, {
      onSuccess: (savedProfile) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        queryClient.setQueryData(['/api/profile'], savedProfile);
      },
    });
  };
  return <>
    <button type="button" data-testid="button-start-workspace-save" onClick={startSave}>Save workspace</button>
    {profile && <p data-testid="visible-workspace-profile">{profile.companyName}</p>}
  </>;
}
function AdditionalSessionObserver() {
  useGetAuthSession();
  return <p data-testid="additional-session-observer">Session observer mounted</p>;
}
function SessionObserverMountProbe() {
  const [showObserver, setShowObserver] = useState(false);
  return <>
    <button type="button" onClick={() => setShowObserver(true)}>Mount another observer</button>
    {showObserver && <AdditionalSessionObserver />}
  </>;
}
function mountWithPendingWorkspaceSave() {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } });
  client.setQueryDefaults(getGetAuthSessionQueryKey(), sessionRecoveryOptions);
  return render(<QueryClientProvider client={client}>
    <SessionAccessGate signedOutContent={<p>Sign in to continue</p>} signOutRedirect="/vendors-eye/">
      <ProtectedDraft />
    </SessionAccessGate>
    <PendingWorkspaceSaveProbe />
  </QueryClientProvider>);
}
function mount() {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } });
  client.setQueryDefaults(getGetAuthSessionQueryKey(), sessionRecoveryOptions);
  return render(<QueryClientProvider client={client}>
    <SessionAccessGate signedOutContent={<p>Sign in to continue</p>} signOutRedirect="/vendors-eye/">
      <ProtectedDraft />
    </SessionAccessGate>
  </QueryClientProvider>);
}
const advance = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
beforeEach(() => {
  vi.useFakeTimers();
  onlineManager.setOnline(true);
  auth.isLoaded = true;
  auth.isSignedIn = true;
  auth.userId = 'test-member';
  signOut.mockClear();
  analytics.trackEvent.mockClear();
  setCurrentClerkIdentity(auth.userId);
  setCurrentWorkspaceId(undefined);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(true);
  setCurrentClerkIdentity(undefined);
  setCurrentWorkspaceId(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('session verification recovery with the real API client and query cache', () => {
  it('reuses a fresh verified session when another route observer mounts', async () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryDefaults(getGetAuthSessionQueryKey(), sessionRecoveryOptions);
    fetchMock.mockResolvedValue(reply(200, session));
    render(<QueryClientProvider client={client}>
      <SessionAccessGate signedOutContent={<p>Sign in to continue</p>} signOutRedirect="/vendors-eye/">
        <ProtectedDraft />
      </SessionAccessGate>
      <SessionObserverMountProbe />
    </QueryClientProvider>);
    await advance();

    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Mount another observer' }));

    expect(screen.getByTestId('additional-session-observer')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('explains a verification that cannot start offline and resumes it on reconnect', async () => {
    onlineManager.setOnline(false);
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText('Waiting for an internet connection.')).toBeVisible();
    expect(screen.getByText(/Reconnect to the internet/)).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();

    onlineManager.setOnline(true);
    await advance();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(fetchMock.mock.calls[0][1].credentials).toBe('include');
    expect(new Headers(fetchMock.mock.calls[0][1].headers).has('authorization')).toBe(false);
  });

  it('shows pending sign-out while offline and recovers after the attempt fails', async () => {
    onlineManager.setOnline(false);
    let rejectSignOut!: (reason: Error) => void;
    signOut.mockReturnValueOnce(new Promise<void>((_resolve, reject) => { rejectSignOut = reject; }));
    mount();
    await advance();

    expect(screen.getByText('Waiting for an internet connection.')).toBeVisible();
    const button = screen.getByRole('button', { name: 'Sign out' });
    expect(button).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(signOut).toHaveBeenCalledWith({ redirectUrl: '/vendors-eye/' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveTextContent('Signing out…');

    await act(async () => {
      rejectSignOut(new Error('Network unavailable'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Unable to sign out. Check your connection and try again.');
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'false');
    expect(button).toHaveTextContent('Sign out');
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    expect(analytics.trackEvent.mock.calls.filter(([event]) => event === 'account_signed_out')).toHaveLength(0);

    signOut.mockResolvedValueOnce(undefined);
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(signOut).toHaveBeenCalledTimes(2);
    expect(analytics.trackEvent.mock.calls.filter(([event]) => event === 'account_signed_out')).toHaveLength(1);
  });

  it('blocks repeated sign-out clicks until a pending request succeeds', async () => {
    onlineManager.setOnline(false);
    let resolveSignOut!: () => void;
    signOut.mockReturnValueOnce(new Promise<void>(resolve => { resolveSignOut = resolve; }));
    mount();
    await advance();

    const button = screen.getByRole('button', { name: 'Sign out' });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(signOut).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveTextContent('Signing out…');

    await act(async () => {
      resolveSignOut();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'false');
    expect(button).toHaveTextContent('Sign out');
  });

  it('shows the pending state for sign-out from a verification error', async () => {
    fetchMock.mockResolvedValueOnce(reply(403));
    let resolveSignOut!: () => void;
    signOut.mockReturnValueOnce(new Promise<void>(resolve => { resolveSignOut = resolve; }));
    mount();
    await advance();

    const button = screen.getByRole('button', { name: 'Sign out' });
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveTextContent('Signing out…');

    await act(async () => {
      resolveSignOut();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'false');
    expect(button).toHaveTextContent('Sign out');
  });

  it('keeps a draft hidden while a paused retry waits for reconnection, then restores it', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    fireEvent.change(screen.getByLabelText('Protected draft'), { target: { value: 'Keep this draft offline' } });

    let rejectForRetry!: (value: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { rejectForRetry = resolve; }));
    fetchMock.mockResolvedValueOnce(reply(200, session));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    onlineManager.setOnline(false);
    rejectForRetry(reply(401));
    await advance(1_000);
    await advance();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(getGetAuthSessionQueryKey())?.fetchStatus).toBe('paused');
    expect(screen.getByText('Waiting for an internet connection.')).toBeVisible();
    const draft = screen.getByLabelText('Protected draft');
    expect(draft).not.toBeVisible();
    expect(draft.closest('[hidden]')).toHaveAttribute('inert');
    expect(draft).toHaveValue('Keep this draft offline');

    onlineManager.setOnline(true);
    await advance();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(screen.getByLabelText('Protected draft')).toHaveValue('Keep this draft offline');
  });

  it('times out never-settling requests, bounds retries, and allows a fresh manual recovery', async () => {
    const attempts: Array<{ signal: AbortSignal; resolve: (value: Response) => void }> = [];
    fetchMock.mockImplementation((_url, init) => new Promise<Response>(resolve => {
      attempts.push({ signal: init.signal, resolve });
    }));
    mount();
    await advance();
    await advance(SESSION_VERIFICATION_TIMEOUT_MS - 1);
    expect(attempts[0].signal.aborted).toBe(false);
    expect(screen.getByTestId('state-auth-loading')).toBeVisible();
    await advance(1);
    expect(attempts[0].signal.aborted).toBe(true);
    await advance(1_000);
    expect(attempts).toHaveLength(2);
    expect(attempts[1].signal).not.toBe(attempts[0].signal);
    expect(attempts[1].signal.aborted).toBe(false);
    await advance(SESSION_VERIFICATION_TIMEOUT_MS);
    await advance(2_500);
    expect(attempts).toHaveLength(3);
    expect(attempts[2].signal.aborted).toBe(false);
    await advance(SESSION_VERIFICATION_TIMEOUT_MS + 100);
    expect(attempts.every(attempt => attempt.signal.aborted)).toBe(true);
    expect(screen.queryByTestId('state-auth-loading')).not.toBeInTheDocument();
    expect(screen.getByText('Sign-in verification timed out.')).toBeVisible();
    expect(screen.getByTestId('status-auth-error')).toHaveTextContent('took too long');
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    await advance(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Late success from an abandoned attempt must not authorize the user.
    attempts[0].resolve(reply(200, session));
    await advance();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('button-retry-auth'));
    await advance();
    expect(attempts).toHaveLength(4);
    expect(attempts[3].signal.aborted).toBe(false);
    expect(screen.getByTestId('state-auth-loading')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    await advance(SESSION_VERIFICATION_TIMEOUT_MS - 1);
    attempts[3].resolve(reply(200, session));
    await advance();
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    await advance(SESSION_VERIFICATION_TIMEOUT_MS + 100);
    expect(attempts[3].signal.aborted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(signOut).not.toHaveBeenCalled();
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.credentials).toBe('include');
      expect(new Headers(init.headers).has('authorization')).toBe(false);
    }
  });

  it('removes cached protected content after background verification times out across observers', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    fireEvent.change(screen.getByLabelText('Protected draft'), { target: { value: 'Unsaved draft' } });
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance();
    expect(screen.getByLabelText('Protected draft')).not.toBeVisible();
    expect(screen.getByLabelText('Protected draft').closest('[hidden]')).toHaveAttribute('inert');
    await advance(3 * SESSION_VERIFICATION_TIMEOUT_MS + 3_600);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(session);
    expect(screen.getByText('Sign-in verification timed out.')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}));
    fireEvent.click(screen.getByTestId('button-retry-auth'));
    await advance();
    expect(screen.getByLabelText('Protected draft')).not.toBeVisible();
    expect(screen.getByLabelText('Protected draft').closest('[hidden]')).toHaveAttribute('inert');
    expect(screen.getByTestId('state-auth-loading')).toBeVisible();
  });

  it('composes query cancellation with the deadline and starts recovery with a fresh signal', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    mount();
    await advance();
    const firstSignal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    await act(async () => { await client.cancelQueries({ queryKey: getGetAuthSessionQueryKey() }); });
    expect(firstSignal.aborted).toBe(true);
    await advance(SESSION_VERIFICATION_TIMEOUT_MS + 4_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(getGetAuthSessionQueryKey())?.error).toBeNull();
    fetchMock.mockResolvedValueOnce(reply(200, session));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance();
    expect(fetchMock.mock.calls[1][1].signal).not.toBe(firstSignal);
    expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(false);
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
  });

  it('recovers from one rejected check without showing an outage or exposing content early', async () => {
    fetchMock.mockResolvedValueOnce(reply(401)).mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    expect(screen.getByTestId('state-auth-loading')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    expect(screen.queryByTestId('status-auth-error')).not.toBeInTheDocument();
    await advance(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(101);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/session');
    expect(fetchMock.mock.calls[0][1].credentials).toBe('include');
    expect(new Headers(fetchMock.mock.calls[0][1].headers).has('authorization')).toBe(false);
  });

  it('accepts a verified sign-in when the selected workspace was removed', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, {
      authenticated: true,
      workspaceAccessRevoked: true,
      user: { ...session.user, workspaceId: null },
    }));
    mount();
    await advance();

    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(screen.queryByTestId('status-auth-error')).not.toBeInTheDocument();
  });

  it('stops after two retries for a persistent 401 and waits for verification on manual retry', async () => {
    fetchMock.mockImplementation(async () => reply(401));
    mount();
    await advance(4_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByText('Please check your sign-in.')).toBeVisible();
    expect(screen.getByTestId('status-auth-error')).toHaveTextContent('may have expired');
    expect(screen.getByTestId('link-auth-help')).toHaveAttribute('href', '/help#sign-in-trouble');
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    await advance(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    let verify!: (value: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { verify = resolve; }));
    fireEvent.click(screen.getByTestId('button-retry-auth'));
    await advance();
    expect(screen.getByTestId('state-auth-loading')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    verify(reply(200, session));
    await advance();
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(signOut).not.toHaveBeenCalled();
  });

  it('does not retry denied access or expose protected content', async () => {
    fetchMock.mockImplementation(async () => reply(403));
    mount();
    await advance(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Access needs approval.')).toBeVisible();
    expect(screen.getByTestId('status-auth-error')).toHaveTextContent('not authorized');
    expect(screen.getByTestId('link-auth-help')).toHaveAttribute('href', '/help#sign-in-trouble');
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
  });

  it.each([
    ['network', undefined, 'Connection interrupted.'],
    ['server', 503, 'Access service temporarily unavailable.'],
    ['timeout', 408, 'Access service temporarily unavailable.'],
    ['rate limit', 429, 'Please wait before retrying.'],
  ])('bounds retries and explains a persistent %s failure', async (_name, status, title) => {
    fetchMock.mockImplementation(async () => {
      if (status === undefined) throw new TypeError('Failed to fetch');
      return reply(status);
    });
    mount();
    await advance(4_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByText(title)).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
  });

  it('keeps a mounted draft hidden and inert during rechecking, then restores it unchanged', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    fireEvent.change(screen.getByLabelText('Protected draft'), { target: { value: 'Keep these unsaved edits' } });
    fetchMock.mockResolvedValueOnce(reply(401)).mockResolvedValueOnce(reply(200, session));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance();
    const draft = screen.getByLabelText('Protected draft');
    expect(draft).not.toBeVisible();
    expect(draft.closest('[hidden]')).toHaveAttribute('inert');
    expect(screen.getByTestId('state-auth-loading')).toBeVisible();
    await advance(1_100);
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(screen.getByLabelText('Protected draft')).toHaveValue('Keep these unsaved edits');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not trust cached authentication after a background check is denied', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    fetchMock.mockResolvedValueOnce(reply(403));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance();
    expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(session);
    expect(screen.getByTestId('status-auth-error')).toHaveTextContent('not authorized');
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a previous account workspace hidden until Clerk identity is confirmed by the server', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, session));
    const view = mount();
    await advance();
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('test-workspace');

    const cachedProfileKey = ['/api/profile'];
    await act(async () => {
      client.setQueryData(cachedProfileKey, { companyName: 'First account workspace' });
    });
    expect(client.getQueryData(cachedProfileKey)).toEqual({ companyName: 'First account workspace' });

    let resolvePreviousIdentity!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {
      resolvePreviousIdentity = resolve;
    }));
    auth.userId = 'second-member';
    view.rerender(<QueryClientProvider client={client}>
      <SessionAccessGate signedOutContent={<p>Sign in to continue</p>} signOutRedirect="/vendors-eye/">
        <ProtectedDraft />
      </SessionAccessGate>
    </QueryClientProvider>);
    await advance();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('protected-workspace')).not.toBeInTheDocument();
    expect(screen.queryByTestId('protected-profile')).not.toBeInTheDocument();

    await act(async () => {
      resolvePreviousIdentity(reply(200, session));
      await Promise.resolve();
    });
    await advance();

    expect(screen.getByTestId('status-auth-error')).toBeVisible();
    expect(screen.queryByTestId('protected-workspace')).not.toBeInTheDocument();
    expect(screen.queryByTestId('protected-profile')).not.toBeInTheDocument();

    const secondAccountSession = {
      ...session,
      user: { ...session.user, id: 'second-member', workspaceId: 'second-workspace' },
    };
    fetchMock.mockResolvedValueOnce(reply(200, secondAccountSession));
    fireEvent.click(screen.getByTestId('button-retry-auth'));
    await advance();

    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('second-workspace');
    expect(screen.queryByTestId('protected-profile')).not.toBeInTheDocument();
    expect(client.getQueryData(cachedProfileKey)).toBeUndefined();
  });

  it('ignores a pending protected workspace response from the previous Clerk identity', async () => {
    const secondAccountSession = {
      ...session,
      user: { ...session.user, id: 'second-member', workspaceId: 'second-workspace' },
    };
    fetchMock.mockResolvedValueOnce(reply(200, session));
    const view = mount();
    await advance();
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('test-workspace');

    let resolvePreviousProfile!: (response: Response) => void;
    let previousProfileSignal!: AbortSignal;
    fetchMock.mockImplementationOnce((_url, init) => new Promise<Response>(resolve => {
      resolvePreviousProfile = resolve;
      previousProfileSignal = init.signal;
    }));
    view.rerender(<QueryClientProvider client={client}>
      <SessionAccessGate signedOutContent={<p>Sign in to continue</p>} signOutRedirect="/vendors-eye/">
        <ProtectedDraft loadProfile />
      </SessionAccessGate>
    </QueryClientProvider>);
    await advance();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(['/api/profile'])?.fetchStatus).toBe('fetching');

    fetchMock.mockResolvedValueOnce(reply(200, secondAccountSession));
    auth.userId = 'second-member';
    view.rerender(<QueryClientProvider client={client}>
      <SessionAccessGate signedOutContent={<p>Sign in to continue</p>} signOutRedirect="/vendors-eye/">
        <ProtectedDraft />
      </SessionAccessGate>
    </QueryClientProvider>);
    await advance();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(previousProfileSignal.aborted).toBe(true);
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('second-workspace');
    expect(screen.queryByTestId('protected-profile')).not.toBeInTheDocument();
    expect(client.getQueryData(['/api/profile'])).toBeUndefined();
    expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(secondAccountSession);

    await act(async () => {
      resolvePreviousProfile(reply(200, { companyName: 'First account workspace' }));
      await Promise.resolve();
    });
    await advance();

    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('second-workspace');
    expect(screen.queryByTestId('protected-profile')).not.toBeInTheDocument();
    expect(client.getQueryData(['/api/profile'])).toBeUndefined();
    expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(secondAccountSession);
  });

  it('does not let a pending workspace save from the previous Clerk identity replace the new account cache', async () => {
    const secondAccountSession = {
      ...session,
      user: { ...session.user, id: 'second-member', workspaceId: 'second-workspace' },
    };
    fetchMock.mockResolvedValueOnce(reply(200, session));
    const view = mountWithPendingWorkspaceSave();
    await advance();
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('test-workspace');

    await act(async () => {
      client.setQueryData(['/api/profile'], { companyName: 'First account workspace' });
    });
    expect(screen.getByTestId('visible-workspace-profile')).toHaveTextContent('First account workspace');

    let resolvePreviousSave!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {
      resolvePreviousSave = resolve;
    }));
    fireEvent.click(screen.getByTestId('button-start-workspace-save'));
    await advance();

    fetchMock.mockResolvedValueOnce(reply(200, secondAccountSession));
    auth.userId = 'second-member';
    view.rerender(<QueryClientProvider client={client}>
      <SessionAccessGate signedOutContent={<p>Sign in to continue</p>} signOutRedirect="/vendors-eye/">
        <ProtectedDraft />
      </SessionAccessGate>
      <PendingWorkspaceSaveProbe />
    </QueryClientProvider>);
    await advance();
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('second-workspace');
    expect(client.getQueryData(['/api/profile'])).toBeUndefined();

    await act(async () => {
      client.setQueryData(['/api/profile'], { companyName: 'Second account workspace' });
    });
    expect(screen.getByTestId('visible-workspace-profile')).toHaveTextContent('Second account workspace');

    await act(async () => {
      resolvePreviousSave(reply(200, { companyName: 'First account saved over cache' }));
      await Promise.resolve();
    });
    await advance();

    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('second-workspace');
    expect(screen.getByTestId('visible-workspace-profile')).toHaveTextContent('Second account workspace');
    expect(client.getQueryData(['/api/profile'])).toEqual({ companyName: 'Second account workspace' });
  });

  it('does not let a pending workspace save overwrite cache after the same user switches workspaces', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mountWithPendingWorkspaceSave();
    await advance();
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('test-workspace');

    await act(async () => {
      client.setQueryData(['/api/profile'], { companyName: 'First workspace profile' });
    });
    expect(screen.getByTestId('visible-workspace-profile')).toHaveTextContent('First workspace profile');

    let resolvePreviousSave!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {
      resolvePreviousSave = resolve;
    }));
    fireEvent.click(screen.getByTestId('button-start-workspace-save'));
    await advance();

    const secondWorkspaceSession = {
      ...session,
      user: { ...session.user, workspaceId: 'second-workspace' },
    };
    await act(async () => {
      client.setQueryData(getGetAuthSessionQueryKey(), secondWorkspaceSession);
    });
    await advance();
    expect(auth.userId).toBe('test-member');
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('second-workspace');

    await act(async () => {
      client.removeQueries({ queryKey: ['/api/profile'], exact: true });
      client.setQueryData(['/api/profile'], { companyName: 'Second workspace profile' });
    });
    expect(screen.getByTestId('visible-workspace-profile')).toHaveTextContent('Second workspace profile');

    await act(async () => {
      resolvePreviousSave(reply(200, { companyName: 'First workspace saved over cache' }));
      await Promise.resolve();
    });
    await advance();

    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('second-workspace');
    expect(screen.getByTestId('visible-workspace-profile')).toHaveTextContent('Second workspace profile');
    expect(client.getQueryData(['/api/profile'])).toEqual({ companyName: 'Second workspace profile' });
  });

  it('discards a pending workspace save after a cross-tab signal refreshes the same user into another workspace', async () => {
    const secondWorkspaceSession = {
      ...session,
      user: { ...session.user, workspaceId: 'second-workspace' },
    };
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mountWithPendingWorkspaceSave();
    await advance();
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('test-workspace');

    await act(async () => {
      client.setQueryData(['/api/profile'], { companyName: 'First workspace profile' });
    });
    expect(screen.getByTestId('visible-workspace-profile')).toHaveTextContent('First workspace profile');

    let resolvePreviousSave!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {
      resolvePreviousSave = resolve;
    }));
    fireEvent.click(screen.getByTestId('button-start-workspace-save'));
    await advance();

    fetchMock
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance(4_000);
    expect(screen.getByTestId('status-auth-error')).toBeVisible();

    fetchMock.mockResolvedValueOnce(reply(200, secondWorkspaceSession));
    fireEvent(
      window,
      new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({
          eventId: 'workspace-save-cross-tab-refresh',
          sourceId: 'another-tab',
        }),
      }),
    );
    await advance();

    expect(auth.userId).toBe('test-member');
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('second-workspace');
    expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(secondWorkspaceSession);

    await act(async () => {
      client.removeQueries({ queryKey: ['/api/profile'], exact: true });
      client.setQueryData(['/api/profile'], { companyName: 'Second workspace profile' });
    });
    expect(screen.getByTestId('visible-workspace-profile')).toHaveTextContent('Second workspace profile');

    await act(async () => {
      resolvePreviousSave(reply(200, { companyName: 'First workspace save completed late' }));
      await Promise.resolve();
    });
    await advance();

    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('second-workspace');
    expect(screen.getByTestId('visible-workspace-profile')).toHaveTextContent('Second workspace profile');
    expect(client.getQueryData(['/api/profile'])).toEqual({ companyName: 'Second workspace profile' });
    expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(secondWorkspaceSession);
  });

  it('reverifies access on a later workspace signal after session verification fails', async () => {
    const nextSession = {
      ...session,
      user: { ...session.user, workspaceId: 'next-workspace' },
    };
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('test-workspace');
    const cachedProfileKey = ['/api/profile'];
    client.setQueryData(cachedProfileKey, { companyName: 'Stale workspace profile' });

    fetchMock
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance(4_000);
    expect(screen.getByTestId('status-auth-error')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(4);

    fetchMock.mockResolvedValueOnce(reply(200, nextSession));
    fireEvent(
      window,
      new StorageEvent('storage', {
        key: 'vendors-eye-workspace-change',
        newValue: JSON.stringify({
          eventId: 'workspace-session-recovery',
          sourceId: 'another-tab',
        }),
      }),
    );
    await advance();

    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('next-workspace');
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(client.getQueryState(cachedProfileKey)?.isInvalidated).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('retries failed session verification and invalidates cached protected workspace data before restoring access', async () => {
    const nextSession = {
      ...session,
      user: { ...session.user, workspaceId: 'next-workspace' },
    };
    const cachedProfileKey = ['/api/profile'];
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    client.setQueryData(cachedProfileKey, { companyName: 'Old workspace profile' });

    fetchMock
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance(4_000);
    expect(screen.getByTestId('status-auth-error')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();

    let resolveRetry!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { resolveRetry = resolve; }));
    fireEvent.click(screen.getByTestId('button-retry-auth'));
    await advance();
    expect(screen.getByTestId('state-auth-loading')).toBeVisible();
    expect(screen.getByLabelText('Protected draft')).not.toBeVisible();

    await act(async () => {
      resolveRetry(reply(200, nextSession));
      await Promise.resolve();
    });
    await advance();

    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('next-workspace');
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(client.getQueryState(cachedProfileKey)?.isInvalidated).toBe(true);
  });

  it('keeps old workspace data hidden when a manual retry fails, then restores only the newly verified workspace', async () => {
    const nextSession = {
      ...session,
      user: { ...session.user, workspaceId: 'next-workspace' },
    };
    const cachedProfileKey = ['/api/profile'];
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    client.setQueryData(cachedProfileKey, { companyName: 'Old workspace profile' });

    fetchMock
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance(4_000);
    expect(screen.getByTestId('status-auth-error')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    expect(screen.queryByText('Old workspace profile')).not.toBeInTheDocument();

    fetchMock
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503));
    fireEvent.click(screen.getByTestId('button-retry-auth'));
    await advance(4_000);

    expect(screen.getByTestId('status-auth-error')).toBeVisible();
    expect(screen.getByTestId('button-retry-auth')).toBeVisible();
    expect(screen.getByText('Access service temporarily unavailable.')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    expect(screen.queryByTestId('protected-workspace')).not.toBeInTheDocument();
    expect(screen.queryByText('Old workspace profile')).not.toBeInTheDocument();
    expect(client.getQueryData(cachedProfileKey)).toEqual({
      companyName: 'Old workspace profile',
    });

    fetchMock.mockResolvedValueOnce(reply(200, nextSession));
    fireEvent.click(screen.getByTestId('button-retry-auth'));
    await advance();

    expect(screen.getByTestId('protected-workspace')).toHaveTextContent('next-workspace');
    expect(screen.getByLabelText('Protected draft')).toBeVisible();
    expect(screen.getByTestId('protected-workspace')).not.toHaveTextContent('test-workspace');
    expect(client.getQueryState(cachedProfileKey)?.isInvalidated).toBe(true);
  });

  it('keeps cached protected workspace data hidden when a manual retry succeeds without authentication', async () => {
    const cachedProfileKey = ['/api/profile'];
    fetchMock.mockResolvedValueOnce(reply(200, session));
    mount();
    await advance();
    client.setQueryData(cachedProfileKey, { companyName: 'Protected workspace profile' });

    fetchMock
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503));
    void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey() });
    await advance(4_000);

    expect(screen.getByTestId('status-auth-error')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    expect(client.getQueryData(cachedProfileKey)).toEqual({
      companyName: 'Protected workspace profile',
    });

    fetchMock.mockResolvedValueOnce(reply(200, { authenticated: false }));
    fireEvent.click(screen.getByTestId('button-retry-auth'));
    await advance();

    expect(screen.getByTestId('status-auth-error')).toBeVisible();
    expect(screen.getByTestId('button-retry-auth')).toBeVisible();
    expect(screen.getByTestId('button-auth-sign-out')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
    expect(screen.queryByTestId('protected-workspace')).not.toBeInTheDocument();
    expect(screen.queryByText('Protected workspace profile')).not.toBeInTheDocument();
    expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual({ authenticated: false });
    expect(client.getQueryData(cachedProfileKey)).toEqual({
      companyName: 'Protected workspace profile',
    });
  });

  it('never admits a successful response that does not confirm authentication', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { authenticated: false }));
    mount();
    await advance();
    expect(screen.getByTestId('status-auth-error')).toBeVisible();
    expect(screen.queryByLabelText('Protected draft')).not.toBeInTheDocument();
  });

  it('makes no verification request while Clerk is loading or signed out', async () => {
    auth.isLoaded = false;
    const view = mount();
    await advance();
    expect(screen.getByTestId('state-auth-loading')).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
    auth.isLoaded = true;
    auth.isSignedIn = false;
    view.rerender(<QueryClientProvider client={client}>
      <SessionAccessGate signedOutContent={<p>Sign in to continue</p>} signOutRedirect="/vendors-eye/">
        <ProtectedDraft />
      </SessionAccessGate>
    </QueryClientProvider>);
    await advance();
    expect(screen.getByText('Sign in to continue')).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([400, 404, 422])('does not retry terminal HTTP %s errors', async status => {
    fetchMock.mockImplementation(async () => reply(status));
    mount();
    await advance(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Session verification failed.')).toBeVisible();
  });
});