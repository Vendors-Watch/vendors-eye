import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const uiState = vi.hoisted(() => ({
  auth: { isLoaded: true, isSignedIn: true, userId: "invitee-user" },
  signOut: vi.fn(),
  acceptInvitation: vi.fn(),
  selectWorkspace: vi.fn(),
}));
const analytics = vi.hoisted(() => ({ trackEvent: vi.fn() }));

vi.mock("../src/lib/auth-context", () => ({
  useAuth: () => uiState.auth,
  useAuthActions: () => ({ signOut: uiState.signOut }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ cancelQueries: vi.fn(), clear: vi.fn() }),
}));

vi.mock("@workspace/api-client-react", () => ({
  useAcceptWorkspaceInvitation: () => ({ mutateAsync: uiState.acceptInvitation }),
  useCreateWorkspace: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useGetAuthSession: () => ({
    data: { user: { id: "invitee-user", workspaceId: null, role: "admin", status: "active" } },
    isLoading: false,
    isError: false,
  }),
  useSelectActiveWorkspace: () => ({ isPending: false, mutateAsync: uiState.selectWorkspace }),
}));

vi.mock("wouter", () => ({
  Link: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>,
  useLocation: () => ["/"],
}));

vi.mock("../src/lib/analytics", () => analytics);

let CreateWorkspacePage: typeof import("../src/components/workspace/WorkspaceFlow").CreateWorkspacePage;
let InvitationPage: typeof import("../src/components/workspace/WorkspaceFlow").InvitationPage;

beforeEach(async () => {
  vi.stubEnv("BASE_URL", "/vendors-eye/");
  vi.resetModules();
  const workspaceFlow = await import("../src/components/workspace/WorkspaceFlow");
  CreateWorkspacePage = workspaceFlow.CreateWorkspacePage;
  InvitationPage = workspaceFlow.InvitationPage;
  uiState.auth = { isLoaded: true, isSignedIn: true, userId: "invitee-user" };
  uiState.signOut.mockReset();
  uiState.acceptInvitation.mockReset();
  uiState.selectWorkspace.mockReset();
  analytics.trackEvent.mockReset();
  window.history.replaceState({}, "", "/vendors-eye/");
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("workspace sign-out controls", () => {
  it("shows pending and failure states on workspace setup, blocks duplicates, and permits a successful retry", async () => {
    let rejectSignOut!: (reason: Error) => void;
    let resolveRetry!: () => void;
    uiState.signOut
      .mockReturnValueOnce(new Promise<void>((_resolve, reject) => { rejectSignOut = reject; }))
      .mockReturnValueOnce(new Promise<void>(resolve => { resolveRetry = resolve; }));

    render(<CreateWorkspacePage first />);
    const button = screen.getByTestId("button-workspace-sign-out");

    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    expect(uiState.signOut).toHaveBeenCalledTimes(1);
    expect(uiState.signOut).toHaveBeenCalledWith({ redirectUrl: "/vendors-eye/" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveTextContent("Signing out…");

    await act(async () => {
      rejectSignOut(new Error("Network unavailable"));
      await Promise.resolve();
    });

    expect(screen.getByTestId("status-workspace-sign-out-error")).toHaveTextContent("Unable to sign out");
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent("Try sign out again");

    fireEvent.click(button);
    expect(uiState.signOut).toHaveBeenCalledTimes(2);
    expect(button).toBeDisabled();
    await act(async () => {
      resolveRetry();
      await Promise.resolve();
    });

    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-busy", "false");
    expect(screen.queryByTestId("status-workspace-sign-out-error")).not.toBeInTheDocument();
  });

  it("shows pending and failure states while switching accounts from an invitation, then retries", async () => {
    window.history.replaceState({}, "", "/vendors-eye/invite#token=invite-token");
    let rejectSignOut!: (reason: Error) => void;
    let resolveRetry!: () => void;
    uiState.signOut
      .mockReturnValueOnce(new Promise<void>((_resolve, reject) => { rejectSignOut = reject; }))
      .mockReturnValueOnce(new Promise<void>(resolve => { resolveRetry = resolve; }));

    render(<InvitationPage />);
    const button = screen.getByTestId("button-invitation-switch-account");

    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    expect(uiState.signOut).toHaveBeenCalledTimes(1);
    expect(uiState.signOut).toHaveBeenCalledWith({
      redirectUrl: "/vendors-eye/invite#token=invite-token",
    });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveTextContent("Signing out…");

    await act(async () => {
      rejectSignOut(new Error("Network unavailable"));
      await Promise.resolve();
    });

    expect(screen.getByTestId("status-invitation-sign-out-error")).toHaveTextContent("Unable to sign out");
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent("Try sign out again");

    fireEvent.click(button);
    expect(uiState.signOut).toHaveBeenCalledTimes(2);
    expect(button).toBeDisabled();
    await act(async () => {
      resolveRetry();
      await Promise.resolve();
    });

    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-busy", "false");
    expect(screen.queryByTestId("status-invitation-sign-out-error")).not.toBeInTheDocument();
    expect(analytics.trackEvent.mock.calls.filter(([event]) => event === "account_signed_out")).toHaveLength(0);
  });

  it("keeps the invitation token and offers account switching after an email mismatch", async () => {
    window.history.replaceState({}, "", "/vendors-eye/invite#token=invite-token");
    uiState.acceptInvitation
      .mockRejectedValueOnce(Object.assign(new Error("Email needs verification"), {
        status: 403,
        data: { code: "INVITATION_EMAIL_UNVERIFIED" },
      }))
      .mockRejectedValueOnce(Object.assign(new Error("Invitation unavailable"), {
        status: 409,
        data: { code: "INVITATION_UNAVAILABLE" },
      }));

    render(<InvitationPage />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("button-accept-invitation"));
      await Promise.resolve();
    });

    expect(screen.getByTestId("status-invitation-error")).toHaveTextContent(
      "The invited email address is on this account but is not verified",
    );
    expect(screen.getByTestId("button-invitation-switch-account")).toHaveTextContent("Switch Google account");
    expect(window.sessionStorage.getItem("vendors-eye-pending-invitation")).toBe("invite-token");
    expect(screen.queryByTestId("button-invitation-verify-email")).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-accept-invitation"));
      await Promise.resolve();
    });

    expect(uiState.acceptInvitation).toHaveBeenNthCalledWith(1, { data: { token: "invite-token" } });
    expect(uiState.acceptInvitation).toHaveBeenNthCalledWith(2, { data: { token: "invite-token" } });
    expect(screen.getByTestId("status-invitation-error")).toHaveTextContent(
      "This invitation is unavailable. It may have expired, already been accepted, or been revoked.",
    );
  });
});