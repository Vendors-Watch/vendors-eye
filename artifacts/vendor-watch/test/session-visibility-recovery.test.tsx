import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getGetAuthSessionQueryKey } from '@workspace/api-client-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SessionAccessGate from '../src/components/SessionAccessGate';
import SessionVisibilityRecovery from '../src/components/SessionVisibilityRecovery';
import { AuthProvider, useAuth } from '../src/lib/auth-context';
import { sessionRecoveryOptions, SESSION_STARTUP_WATCHDOG_MS } from '../src/lib/session-recovery';

const session = {
  authenticated: true,
  user: { id: 'resume-user', role: 'admin', status: 'active', workspaceId: 'resume-workspace' },
};

function response() {
  return new Response(JSON.stringify(session), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function AuthStateProbe() {
  const auth = useAuth();
  return <p data-testid="auth-state-probe">{`${auth.isLoaded}/${auth.isSignedIn}/${auth.userId ?? 'none'}`}</p>;
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('session recovery after a tab resumes', () => {
  it('shows connection guidance instead of a spinner when a fresh tab cannot start verification offline', async () => {
    onlineManager.setOnline(false);
    const fetchMock = vi.fn().mockResolvedValue(response());
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryDefaults(getGetAuthSessionQueryKey(), sessionRecoveryOptions);

    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <SessionVisibilityRecovery />
          <SessionAccessGate signedOutContent={<p>Sign in</p>} signOutRedirect="/">
            <p>Protected app content</p>
          </SessionAccessGate>
        </AuthProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Waiting for an internet connection.')).toBeVisible();
    expect(screen.queryByText('Checking your sign-in…')).not.toBeInTheDocument();
    expect(screen.queryByText('Protected app content')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    onlineManager.setOnline(true);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('Protected app content')).toBeVisible());
    client.clear();
  });

  it('cancels and replaces a suspended first verification when no session is cached yet', async () => {
    const previousVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let requestCount = 0;
    let suspendedRequestSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      requestCount += 1;
      if (requestCount === 1) {
        suspendedRequestSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          suspendedRequestSignal?.addEventListener('abort', () => {
            reject(new DOMException('Session request was replaced', 'AbortError'));
          }, { once: true });
        });
      }
      return Promise.resolve(response());
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryDefaults(getGetAuthSessionQueryKey(), sessionRecoveryOptions);

    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <SessionVisibilityRecovery />
          <SessionAccessGate signedOutContent={<p>Sign in</p>} signOutRedirect="/">
            <p>Protected app content</p>
          </SessionAccessGate>
        </AuthProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => expect(requestCount).toBe(1));
      expect(client.getQueryData(getGetAuthSessionQueryKey())).toBeUndefined();
      expect(screen.getByTestId('state-auth-loading')).toBeInTheDocument();
      expect(screen.queryByText('Protected app content')).not.toBeInTheDocument();

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));

      await waitFor(() => expect(requestCount).toBe(2));
      await waitFor(() => expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(session));
      await waitFor(() => expect(client.getQueryState(getGetAuthSessionQueryKey())?.fetchStatus).toBe('idle'));
      expect(suspendedRequestSignal?.aborted).toBe(true);
      expect(screen.getByText('Protected app content')).toBeVisible();
    } finally {
      if (previousVisibility) Object.defineProperty(document, 'visibilityState', previousVisibility);
      else Reflect.deleteProperty(document, 'visibilityState');
      client.clear();
    }
  });

  it('shows a retry path when a fresh tab session request never settles', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let requestCount = 0;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      requestCount += 1;
      if (requestCount < 3) {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(response());
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryDefaults(getGetAuthSessionQueryKey(), sessionRecoveryOptions);

    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <SessionVisibilityRecovery />
          <AuthStateProbe />
          <SessionAccessGate signedOutContent={<p>Sign in</p>} signOutRedirect="/">
            <p>Protected app content</p>
          </SessionAccessGate>
        </AuthProvider>
      </QueryClientProvider>,
    );

    try {
      await act(async () => { await Promise.resolve(); });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Checking your sign-in…')).toBeVisible();
      expect(screen.queryByText('Protected app content')).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(SESSION_STARTUP_WATCHDOG_MS);
      });
      expect(signals.length).toBe(2);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(screen.getByText('Sign-in check is taking too long.')).toBeVisible();
      expect(screen.getByTestId('status-auth-startup-timeout')).toBeVisible();
      expect(screen.queryByText('Checking your sign-in…')).not.toBeInTheDocument();
      expect(screen.queryByText('Protected app content')).not.toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByTestId('button-retry-auth'));
        await vi.advanceTimersByTimeAsync(0);
        for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      vi.useRealTimers();
      await waitFor(() => expect(client.getQueryState(getGetAuthSessionQueryKey())).toMatchObject({
        status: 'success',
        fetchStatus: 'idle',
      }));
      expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(session);
      expect(screen.getByTestId('auth-state-probe')).toHaveTextContent('true/true/resume-user');
      await waitFor(() => expect(screen.getByText('Protected app content')).toBeVisible());
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      client.clear();
    }
  });

  it('replaces a stale in-flight verification and settles the session query', async () => {
    const previousVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let requestCount = 0;
    let suspendedRequestSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      requestCount += 1;
      if (requestCount === 2) {
        suspendedRequestSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(response());
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryDefaults(getGetAuthSessionQueryKey(), sessionRecoveryOptions);

    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <SessionVisibilityRecovery />
          <SessionAccessGate signedOutContent={<p>Sign in</p>} signOutRedirect="/">
            <p>Protected app content</p>
          </SessionAccessGate>
        </AuthProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => expect(requestCount).toBe(1));
      await waitFor(() => expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(session));
      expect(screen.getByText('Protected app content')).toBeVisible();

      void client.refetchQueries({ queryKey: getGetAuthSessionQueryKey(), type: 'active' });
      await waitFor(() => expect(requestCount).toBe(2));
      expect(screen.queryByText('Protected app content')).not.toBeVisible();

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));

      await waitFor(() => expect(requestCount).toBe(3));
      await waitFor(() => expect(client.getQueryState(getGetAuthSessionQueryKey())?.fetchStatus).toBe('idle'));
      expect(suspendedRequestSignal?.aborted).toBe(true);
      expect(client.getQueryData(getGetAuthSessionQueryKey())).toEqual(session);
      expect(screen.getByText('Protected app content')).toBeVisible();
    } finally {
      if (previousVisibility) Object.defineProperty(document, 'visibilityState', previousVisibility);
      else Reflect.deleteProperty(document, 'visibilityState');
      client.clear();
    }
  });
});
