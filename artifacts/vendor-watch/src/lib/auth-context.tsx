import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useGetAuthSession } from "@workspace/api-client-react";

type BrowserAuthUser = {
  id: string;
  fullName: string | null;
  firstName: string | null;
  lastName: string | null;
  primaryEmailAddress: { emailAddress: string } | null;
};

type AuthContextValue = {
  isLoaded: boolean;
  isSignedIn: boolean;
  userId: string | null;
  user: BrowserAuthUser | null;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const session = useGetAuthSession();
  const user = session.data?.user;
  const email = user?.email ?? null;
  const name = email?.split("@", 1)[0] ?? null;
  const value = useMemo<AuthContextValue>(() => ({
    // A query paused before its first request is pending but not "loading" in
    // TanStack Query. Do not treat that state as a completed signed-out check.
    isLoaded: !session.isPending,
    isSignedIn: session.data?.authenticated === true,
    userId: user?.id ?? null,
    user: user
      ? {
          id: user.id,
          fullName: name,
          firstName: name,
          lastName: null,
          primaryEmailAddress: email ? { emailAddress: email } : null,
        }
      : null,
  }), [email, name, session.data?.authenticated, session.isPending, user]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

function useAuthState(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("Authentication context is missing.");
  return value;
}

export function useAuth() {
  const { isLoaded, isSignedIn, userId } = useAuthState();
  return { isLoaded, isSignedIn, userId };
}

export function useUser() {
  const { isLoaded, user } = useAuthState();
  return { isLoaded, user };
}

export function useAuthActions() {
  const queryClient = useQueryClient();
  const signOut = useCallback(async (options?: { redirectUrl?: string }) => {
    const response = await fetch("/api/auth/session", {
      method: "DELETE",
      credentials: "include",
    });
    if (!response.ok) throw new Error("Sign-out failed.");
    queryClient.clear();
    if (options?.redirectUrl) window.location.assign(options.redirectUrl);
  }, [queryClient]);
  return { signOut };
}
