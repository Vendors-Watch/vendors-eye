function responseStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

export const SESSION_VERIFICATION_FRESHNESS_MS = 30_000;
export const SESSION_STARTUP_WATCHDOG_MS = 15_000;

export const sessionRecoveryOptions = {
  networkMode: 'online' as const,
  refetchOnWindowFocus: false,
  // Several routes observe the same session query. Keep a successful
  // verification fresh briefly so mounting another observer does not
  // immediately hide the app behind another session check.
  staleTime: SESSION_VERIFICATION_FRESHNESS_MS,
  retry: (failureCount: number, error: unknown) => {
    if (failureCount >= 2) return false;
    const status = responseStatus(error);
    return status === undefined || status === 401 || status === 408 || status === 429
      || (status >= 500 && status <= 599);
  },
  retryDelay: (attempt: number) => attempt === 0 ? 1_000 : 2_500,
};

export function sessionWaitingForConnection(fetchStatus: string, isOnline: boolean) {
  return fetchStatus === 'paused' || (!isOnline && fetchStatus === 'fetching');
}

export function sessionFailureMessage(error: unknown) {
  if (error instanceof Error && error.name === 'SessionVerificationTimeoutError') return {
    title: 'Sign-in verification timed out.',
    message: 'Your session could not be verified because the access service took too long to respond. Check your connection and try again, or sign out and sign back in.',
  };
  const status = responseStatus(error);
  if (status === 401) return {
    title: 'Please check your sign-in.',
    message: 'Your session could not be verified. Your sign-in may have expired. Try again, or sign out and sign back in.',
  };
  if (status === 403) return {
    title: 'Access needs approval.',
    message: 'Your account is not authorized to access Vendors Eye. Contact your workspace administrator if this is unexpected.',
  };
  if (status === 429) return {
    title: 'Please wait before retrying.',
    message: 'Too many session-verification requests were made. Wait briefly, then try again.',
  };
  if (status === undefined) return {
    title: 'Connection interrupted.',
    message: 'Your session could not be verified because the verification service could not be reached. Check your connection and try again.',
  };
  if (status === 408 || status >= 500) return {
    title: 'Access service temporarily unavailable.',
    message: 'Your session could not be verified because the access service did not respond successfully. Try again shortly.',
  };
  return {
    title: 'Session verification failed.',
    message: 'Your session could not be verified. The service returned an unexpected response. Try again; if it continues, contact your workspace administrator.',
  };
}

export function sessionConnectionWaitMessage() {
  return {
    title: 'Waiting for an internet connection.',
    message: 'Reconnect to the internet. We’ll verify your sign-in automatically when the connection returns. Any unsaved drafts will stay in place, and protected content will remain hidden until verification succeeds.',
  };
}