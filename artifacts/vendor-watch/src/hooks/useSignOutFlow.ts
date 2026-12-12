import { useCallback, useRef, useState } from 'react';

const signOutFailureMessage = 'Unable to sign out. Check your connection and try again.';

type SignOutAction = () => Promise<unknown>;

export function useSignOutFlow() {
  const [signOutPending, setSignOutPending] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const signOutPendingRef = useRef(false);

  const runSignOut = useCallback(async (action: SignOutAction) => {
    if (signOutPendingRef.current) return;
    signOutPendingRef.current = true;
    setSignOutPending(true);
    setSignOutError(null);
    try {
      await action();
    } catch {
      setSignOutError(signOutFailureMessage);
    } finally {
      signOutPendingRef.current = false;
      setSignOutPending(false);
    }
  }, []);

  return { signOutPending, signOutError, runSignOut };
}