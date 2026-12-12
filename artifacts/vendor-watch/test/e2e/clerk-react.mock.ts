export function useAuth() {
  return { userId: "fixture-admin", isLoaded: true, isSignedIn: true };
}

export function useClerk() {
  return { signOut: async () => {} };
}

export function useUser() {
  return { isLoaded: true, isSignedIn: true, user: null };
}

export function ClerkProvider({ children }: { children: unknown }) {
  return children;
}

export function SignIn() {
  return null;
}

export function SignUp() {
  return null;
}
