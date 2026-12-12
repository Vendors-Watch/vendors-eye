import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  location: "/",
  userId: "user-a" as string | undefined,
  authLoaded: true,
  isSignedIn: true,
  workspaceId: null as string | null,
  userRole: "admin" as string,
  userStatus: "active" as string,
  workspaceAccessRevoked: false,
  workspaces: [] as {
    workspace: { id: string; name: string };
    role: string;
    status: string;
  }[],
  workspaceRefetch: vi.fn().mockResolvedValue({}),
  accessRequest: null as {
    id: string;
    workspaceId: string;
    userId: string;
    email: string;
    status: 'pending' | 'invited';
    invitationId: string | null;
    invitedAt: string | null;
    invitedBy: string | null;
    createdAt: string;
  } | null,
  accessRequestSubmitCalls: [] as unknown[],
  signOut: vi.fn().mockResolvedValue(undefined),
  trackCampaignEvent: vi.fn(),
  createCalls: [] as unknown[],
  createFailure: null as unknown,
  acceptCalls: [] as unknown[],
  selectCalls: [] as string[],
  selectFailuresRemaining: 0,
  queryClient: {
    cancelQueries: vi.fn(),
    refetchQueries: vi.fn(),
    getQueryState: vi.fn(),
    invalidateQueries: vi.fn(),
    removeQueries: vi.fn(),
    clear: vi.fn(),
  },
}));

vi.mock("../src/lib/analytics", () => ({
  trackCampaignEvent: state.trackCampaignEvent,
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ isLoaded: state.authLoaded, isSignedIn: state.isSignedIn, userId: state.userId }),
  useAuthActions: () => ({ signOut: state.signOut }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => state.queryClient,
}));

vi.mock("@workspace/api-client-react", () => ({
  getGetAuthSessionQueryKey: () => ["/api/auth/session"],
  getGetDashboardQueryKey: () => ["/api/dashboard"],
  getGetMyWorkspaceAccessRequestQueryKey: () => ["/api/workspace-access-requests"],
  getListVendorsQueryKey: () => ["/api/vendors"],
  useAcceptWorkspaceInvitation: () => ({
    mutateAsync: async ({ data }: { data: { token: string } }) => {
      state.acceptCalls.push(data);
      return { workspace: { id: "invited-workspace" } };
    },
  }),
  useCreateWorkspace: () => ({
    isPending: false,
    mutateAsync: async ({ data }: { data: unknown }) => {
      state.createCalls.push(data);
      if (state.createFailure) throw state.createFailure;
      return { workspace: { id: "created-workspace" } };
    },
  }),
  useGetAuthSession: () => ({
    data: {
      authenticated: true,
      workspaceAccessRevoked: state.workspaceAccessRevoked,
      user: { id: state.userId, workspaceId: state.workspaceId, role: state.userRole, status: state.userStatus },
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useGetMyWorkspaceAccessRequest: () => ({
    data: { request: state.accessRequest },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useSubmitWorkspaceAccessRequest: () => ({
    isPending: false,
    mutateAsync: async ({ data }: { data: { email: string } }) => {
      state.accessRequestSubmitCalls.push(data);
      state.accessRequest = {
        id: 'saved-access-request',
        workspaceId: 'removed-workspace',
        userId: 'user-a',
        email: data.email,
        status: 'pending',
        invitationId: null,
        invitedAt: null,
        invitedBy: null,
        createdAt: '2026-10-11T12:00:00.000Z',
      };
      return { request: state.accessRequest };
    },
  }),
  useListMyWorkspaces: () => ({
    data: state.workspaces,
    isLoading: false,
    isError: false,
    refetch: state.workspaceRefetch,
  }),
  useSelectActiveWorkspace: () => ({
    isPending: false,
    mutateAsync: async ({ data }: { data: { workspaceId: string } }) => {
      state.selectCalls.push(data.workspaceId);
      if (state.selectFailuresRemaining > 0) {
        state.selectFailuresRemaining -= 1;
        throw new Error("Workspace selection failed");
      }
    },
  }),
}));

vi.mock("wouter", () => ({
  Link: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
  useLocation: () => [state.location],
}));

let CreateWorkspacePage: typeof import("../src/components/workspace/WorkspaceFlow").CreateWorkspacePage;
let WorkspaceGate: typeof import("../src/components/workspace/WorkspaceFlow").WorkspaceGate;
let WorkspaceSwitcher: typeof import("../src/components/workspace/WorkspaceFlow").WorkspaceSwitcher;
let InvitationPage: typeof import("../src/components/workspace/WorkspaceFlow").InvitationPage;
let pendingInvitation: typeof import("../src/components/workspace/WorkspaceFlow").pendingInvitation;
let pendingInvitationAuthUrl: typeof import("../src/components/workspace/WorkspaceFlow").pendingInvitationAuthUrl;
let pendingInvitationReturnUrl: typeof import("../src/components/workspace/WorkspaceFlow").pendingInvitationReturnUrl;
let locationReplace: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.stubEnv("BASE_URL", "/vendors-eye/");
  vi.resetModules();
  const workspaceFlow = await import("../src/components/workspace/WorkspaceFlow");
  CreateWorkspacePage = workspaceFlow.CreateWorkspacePage;
  WorkspaceGate = workspaceFlow.WorkspaceGate;
  WorkspaceSwitcher = workspaceFlow.WorkspaceSwitcher;
  InvitationPage = workspaceFlow.InvitationPage;
  pendingInvitation = workspaceFlow.pendingInvitation;
  pendingInvitationAuthUrl = workspaceFlow.pendingInvitationAuthUrl;
  pendingInvitationReturnUrl = workspaceFlow.pendingInvitationReturnUrl;
  state.location = "/";
  state.userId = "user-a";
  state.authLoaded = true;
  state.isSignedIn = true;
  state.workspaceId = null;
  state.userRole = "admin";
  state.userStatus = "active";
  state.workspaceAccessRevoked = false;
  state.workspaces = [];
  state.workspaceRefetch = vi.fn().mockResolvedValue({});
  state.accessRequest = null;
  state.accessRequestSubmitCalls = [];
  state.signOut = vi.fn().mockResolvedValue(undefined);
  state.trackCampaignEvent.mockReset();
  state.createCalls = [];
  state.createFailure = null;
  state.acceptCalls = [];
  state.selectCalls = [];
  state.selectFailuresRemaining = 0;
  window.sessionStorage.removeItem("vendors-eye-pending-invitation");
  window.sessionStorage.removeItem("vendors-eye-accepted-invitation");
  state.queryClient.cancelQueries = vi.fn().mockResolvedValue(undefined);
  state.queryClient.refetchQueries = vi.fn().mockResolvedValue(undefined);
  state.queryClient.getQueryState = vi.fn().mockReturnValue({ status: "success" });
  state.queryClient.invalidateQueries = vi.fn().mockResolvedValue(undefined);
  state.queryClient.removeQueries = vi.fn();
  state.queryClient.clear = vi.fn();
  const browserWindow = window;
  locationReplace = vi.fn();
  vi.stubGlobal("window", new Proxy(browserWindow, {
    get(target, property) {
      if (property === "location") return { ...target.location, replace: locationReplace };
      return Reflect.get(target, property, target);
    },
  }));
  browserWindow.history.replaceState({}, "", "/vendors-eye/");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("workspace navigation under a URL prefix", () => {
  it("creates and opens the new workspace within the configured base URL", async () => {
    state.workspaceId = "existing-workspace";
    render(<CreateWorkspacePage />);
    expect(screen.getByTestId("panel-create-workspace-requirements")).toHaveTextContent("up to two workspaces total");
    expect(screen.getByTestId("link-create-workspace-billing")).toHaveAttribute("href", "/app/settings");
    fireEvent.change(screen.getByTestId("input-workspace-name"), {
      target: { value: "Meridian Systems" },
    });
    fireEvent.click(screen.getByTestId("button-create-workspace"));

    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.createCalls).toEqual([{ name: "Meridian Systems" }]);
    expect(state.trackCampaignEvent).toHaveBeenCalledWith("workspace_created");
    expect(JSON.stringify(state.trackCampaignEvent.mock.calls)).not.toContain("Meridian Systems");
    expect(state.selectCalls).toEqual(["created-workspace"]);
    expect(state.queryClient.cancelQueries).toHaveBeenCalledOnce();
    expect(state.queryClient.clear).toHaveBeenCalledOnce();
  });

  it("explains that only an active workspace administrator can create another", () => {
    state.workspaceId = "existing-workspace";
    state.userRole = "member";
    render(<CreateWorkspacePage />);

    expect(screen.getByTestId("text-create-workspace-admin-requirement")).toHaveTextContent(
      "Only an active administrator",
    );
    expect(screen.queryByTestId("input-workspace-name")).not.toBeInTheDocument();
    expect(screen.queryByTestId("button-create-workspace")).not.toBeInTheDocument();
  });

  it("explains the Team plan limit when the server blocks workspace creation", async () => {
    state.workspaceId = "existing-workspace";
    state.createFailure = {
      status: 403,
      data: { error: "This plan cannot add another workspace. Select an existing Team billing workspace or upgrade first." },
    };
    render(<CreateWorkspacePage />);
    fireEvent.change(screen.getByTestId("input-workspace-name"), {
      target: { value: "Separate team" },
    });
    fireEvent.click(screen.getByTestId("button-create-workspace"));

    await waitFor(() => expect(screen.getByTestId("status-workspace-create-error")).toHaveTextContent(
      "The Team plan allows up to two workspaces total",
    ));
    expect(screen.getByTestId("link-workspace-create-error-billing")).toHaveAttribute("href", "/app/settings");
    expect(state.selectCalls).toEqual([]);
  });

  it("returns to the selected checkout after a workspace is created", async () => {
    state.location = "/checkout/start";
    window.history.replaceState({}, "", "/vendors-eye/checkout/start?plan=pro&cadence=yearly");
    render(<CreateWorkspacePage first />);
    fireEvent.change(screen.getByTestId("input-workspace-name"), {
      target: { value: "Meridian Systems" },
    });
    fireEvent.click(screen.getByTestId("button-create-workspace"));

    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith(
      "/vendors-eye/checkout/start?plan=pro&cadence=yearly",
    ));
  });

  it("selects a workspace and opens it within the configured base URL", async () => {
    state.workspaces = [
      { workspace: { id: "selected-workspace", name: "Meridian Systems" }, role: "admin", status: "active" },
    ];
    render(<WorkspaceGate><div>Workspace content</div></WorkspaceGate>);
    fireEvent.click(screen.getByTestId("button-select-workspace-selected-workspace"));

    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.selectCalls).toEqual(["selected-workspace"]);
  });

  it("refreshes remaining memberships and lets a removed member choose an active workspace", async () => {
    state.workspaceAccessRevoked = true;
    state.workspaces = [
      { workspace: { id: "still-available", name: "Available workspace" }, role: "member", status: "active" },
    ];
    render(<WorkspaceGate><div>Protected workspace content</div></WorkspaceGate>);

    expect(screen.getByTestId("state-workspace-loading")).toBeVisible();
    await waitFor(() => expect(screen.getByText("Choose a workspace you can still access.")).toBeVisible());
    expect(state.workspaceRefetch).toHaveBeenCalledOnce();
    expect(screen.getByTestId("button-select-workspace-still-available")).toBeVisible();
    expect(screen.queryByText("Protected workspace content")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-select-workspace-still-available"));
    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.selectCalls).toEqual(["still-available"]);
  });

  it("hides provider status and clears its cached data when workspace access is revoked", async () => {
    state.workspaceId = "removed-workspace";
    let finishCancellation: (() => void) | undefined;
    state.queryClient.cancelQueries.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishCancellation = resolve; }),
    );
    const view = render(
      <WorkspaceGate>
        <div data-testid="provider-status">Cedar AI: watching</div>
      </WorkspaceGate>,
    );
    expect(screen.getByTestId("provider-status")).toBeVisible();

    state.workspaceId = null;
    state.workspaceAccessRevoked = true;
    view.rerender(
      <WorkspaceGate>
        <div data-testid="provider-status">Cedar AI: watching</div>
      </WorkspaceGate>,
    );

    await waitFor(() => expect(screen.getByTestId("heading-workspace-access-removed")).toBeVisible());
    expect(screen.queryByTestId("provider-status")).not.toBeInTheDocument();
    await waitFor(() => expect(state.queryClient.removeQueries).toHaveBeenCalledOnce());
    expect(state.queryClient.cancelQueries).toHaveBeenCalledOnce();
    finishCancellation?.();
    await waitFor(() => expect(state.queryClient.removeQueries).toHaveBeenCalledTimes(2));
    for (const [{ predicate }] of state.queryClient.removeQueries.mock.calls) {
      expect(predicate({ queryKey: ["/api/vendors"] })).toBe(true);
      expect(predicate({ queryKey: ["/api/dashboard"] })).toBe(true);
      expect(predicate({ queryKey: ["/api/auth/session"] })).toBe(false);
    }
  });

  it("hides workspace content during a cross-tab refresh and restores it after confirmation", async () => {
    state.workspaceId = "current-workspace";
    let finishSessionRefresh: (() => void) | undefined;
    state.queryClient.refetchQueries.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishSessionRefresh = resolve; }),
    );
    render(
      <WorkspaceGate>
        <div data-testid="protected-overview">Protected overview metrics</div>
      </WorkspaceGate>,
    );
    expect(screen.getByTestId("protected-overview")).toBeVisible();

    window.dispatchEvent(new StorageEvent("storage", {
      key: "vendors-eye-workspace-change",
      newValue: JSON.stringify({
        eventId: "workspace-access-refresh-pending",
        sourceId: "another-tab",
      }),
    }));

    await waitFor(() => expect(screen.getByTestId("state-workspace-access-checking")).toBeVisible());
    expect(screen.getByTestId("protected-overview")).not.toBeVisible();
    finishSessionRefresh?.();
    await waitFor(() => expect(screen.getByTestId("protected-overview")).toBeVisible());
    expect(screen.queryByTestId("state-workspace-access-checking")).not.toBeInTheDocument();
  });

  it("lets a member request access to the last workspace without granting it automatically", async () => {
    state.workspaceAccessRevoked = true;
    render(<WorkspaceGate><div>Protected workspace content</div></WorkspaceGate>);

    await waitFor(() => expect(screen.getByTestId("heading-workspace-access-removed")).toBeVisible());
    expect(state.workspaceRefetch).toHaveBeenCalledOnce();
    expect(screen.getByText(/An administrator must invite you/)).toBeVisible();
    fireEvent.change(screen.getByTestId("input-workspace-access-request-email"), {
      target: { value: "  user-a@example.com  " },
    });
    fireEvent.click(screen.getByTestId("button-submit-workspace-access-request"));

    await waitFor(() => expect(screen.getByTestId("status-access-request-saved")).toHaveTextContent(
      "Your access request is saved",
    ));
    expect(state.accessRequestSubmitCalls).toEqual([{ email: "user-a@example.com" }]);
    expect(screen.getByTestId("status-access-request-saved")).toHaveTextContent(
      "Access will not change unless an administrator invites you.",
    );
    expect(state.selectCalls).toEqual([]);
    expect(screen.queryByText("Protected workspace content")).not.toBeInTheDocument();
    expect(screen.getByTestId("link-request-workspace-invitation")).toHaveAttribute("href", "/invite");
    expect(screen.getByTestId("button-workspace-sign-out")).toBeVisible();
    expect(screen.queryByTestId("link-new-workspace")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-workspace-sign-out"));
    await waitFor(() => expect(state.signOut).toHaveBeenCalledWith({ redirectUrl: "/vendors-eye/" }));
  });

  it("shows a saved invitation status after the recovery request was reviewed", async () => {
    state.workspaceAccessRevoked = true;
    state.accessRequest = {
      id: "reviewed-access-request",
      workspaceId: "removed-workspace",
      userId: "user-a",
      email: "user-a@example.com",
      status: "invited",
      invitationId: "sent-invitation",
      invitedAt: "2026-10-11T12:00:00.000Z",
      invitedBy: "workspace-admin",
      createdAt: "2026-10-11T11:00:00.000Z",
    };
    render(<WorkspaceGate><div>Protected workspace content</div></WorkspaceGate>);

    await waitFor(() => expect(screen.getByTestId("status-access-request-saved")).toHaveTextContent(
      "An administrator reviewed your request and sent an invitation.",
    ));
    expect(screen.queryByTestId("form-workspace-access-request")).not.toBeInTheDocument();
    expect(screen.queryByText("Protected workspace content")).not.toBeInTheDocument();
  });

  it("switches between workspaces and opens the selected workspace within the configured base URL", async () => {
    state.workspaceId = "current-workspace";
    state.workspaces = [
      { workspace: { id: "current-workspace", name: "Current workspace" }, role: "admin", status: "active" },
      { workspace: { id: "next-workspace", name: "Next workspace" }, role: "member", status: "active" },
    ];
    render(<WorkspaceSwitcher />);
    fireEvent.click(screen.getByTestId("button-workspace-switcher"));
    fireEvent.click(screen.getByTestId("button-switch-workspace-next-workspace"));

    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.selectCalls).toEqual(["next-workspace"]);
  });

  it("accepts an invitation, opens its workspace within the base URL, and clears the invitation", async () => {
    window.sessionStorage.setItem("vendors-eye-pending-invitation", "invitation-token");
    render(<InvitationPage />);

    expect(pendingInvitation()).toBe(true);
    fireEvent.click(screen.getByTestId("button-accept-invitation"));

    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.acceptCalls).toEqual([{ token: "invitation-token" }]);
    expect(state.selectCalls).toEqual(["invited-workspace"]);
    expect(pendingInvitation()).toBe(false);
    expect(window.sessionStorage.getItem("vendors-eye-accepted-invitation")).toBeNull();
    expect(state.queryClient.cancelQueries).toHaveBeenCalledOnce();
    expect(state.queryClient.clear).toHaveBeenCalledOnce();
  });

  it("preserves the exact invitation through sign-in when session storage is blocked", async () => {
    const token = "invite+token/with=chars";
    const encodedToken = encodeURIComponent(token);
    window.history.replaceState({}, "", `/vendors-eye/#token=${encodedToken}`);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage is unavailable", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is unavailable", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Storage is unavailable", "SecurityError");
    });
    state.isSignedIn = false;

    const invitation = render(<InvitationPage />);

    expect(screen.getByTestId("link-invitation-sign-in")).toHaveAttribute(
      "href",
      `/sign-in#token=${encodedToken}`,
    );
    expect(screen.getByTestId("link-invitation-sign-up")).toHaveAttribute(
      "href",
      `/sign-up#token=${encodedToken}`,
    );

    invitation.unmount();
    window.history.replaceState({}, "", `/vendors-eye/sign-in#token=${encodedToken}`);
    expect(pendingInvitation()).toBe(true);
    expect(pendingInvitationAuthUrl("/vendors-eye/sign-up")).toBe(
      `/vendors-eye/sign-up#token=${encodedToken}`,
    );
    const returnUrl = pendingInvitationReturnUrl("/vendors-eye");
    expect(returnUrl).toBe(`/vendors-eye/invite#token=${encodedToken}`);

    window.history.replaceState({}, "", returnUrl);
    state.isSignedIn = true;
    render(<InvitationPage />);

    fireEvent.click(screen.getByTestId("button-accept-invitation"));
    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.acceptCalls).toEqual([{ token }]);
    expect(state.selectCalls).toEqual(["invited-workspace"]);
  });

  it("restores an accepted workspace after a reload and retries without accepting the invitation again", async () => {
    window.sessionStorage.setItem("vendors-eye-pending-invitation", "invitation-token");
    state.selectFailuresRemaining = 1;
    render(<InvitationPage />);

    fireEvent.click(screen.getByTestId("button-accept-invitation"));

    expect(await screen.findByTestId("status-invitation-error")).toHaveTextContent(
      "Your invitation was accepted, but the workspace could not be opened.",
    );
    expect(state.acceptCalls).toEqual([{ token: "invitation-token" }]);
    expect(state.selectCalls).toEqual(["invited-workspace"]);

    cleanup();
    render(<InvitationPage />);
    expect(screen.getByTestId("heading-invitation")).toHaveTextContent("Your invitation is accepted.");

    fireEvent.click(screen.getByTestId("button-accept-invitation"));

    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.acceptCalls).toEqual([{ token: "invitation-token" }]);
    expect(state.selectCalls).toEqual(["invited-workspace", "invited-workspace"]);
    expect(state.queryClient.cancelQueries).toHaveBeenCalledOnce();
    expect(state.queryClient.clear).toHaveBeenCalledOnce();
  });

  it("does not restore an accepted workspace after the signed-in account changes", async () => {
    window.sessionStorage.setItem("vendors-eye-pending-invitation", "invitation-token");
    state.selectFailuresRemaining = 1;
    const view = render(<InvitationPage />);

    fireEvent.click(screen.getByTestId("button-accept-invitation"));
    expect(await screen.findByTestId("status-invitation-error")).toHaveTextContent(
      "Your invitation was accepted, but the workspace could not be opened.",
    );
    expect(JSON.parse(window.sessionStorage.getItem("vendors-eye-accepted-invitation") ?? "{}")).toEqual({
      token: "invitation-token",
      workspaceId: "invited-workspace",
      userId: "user-a",
    });

    state.userId = "user-b";
    view.rerender(<InvitationPage />);
    expect(screen.getByTestId("heading-invitation")).toHaveTextContent("Work together from the same evidence.");
    expect(screen.queryByTestId("status-invitation-error")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-accept-invitation"));
    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.acceptCalls).toEqual([
      { token: "invitation-token" },
      { token: "invitation-token" },
    ]);
    expect(state.selectCalls).toEqual(["invited-workspace", "invited-workspace"]);
  });

  it("restores a saved acceptance only after the accepting account resolves", () => {
    window.sessionStorage.setItem("vendors-eye-pending-invitation", "invitation-token");
    window.sessionStorage.setItem(
      "vendors-eye-accepted-invitation",
      JSON.stringify({ token: "invitation-token", workspaceId: "invited-workspace", userId: "user-a" }),
    );
    state.authLoaded = false;
    state.userId = undefined;
    const view = render(<InvitationPage />);

    expect(screen.getByTestId("heading-invitation")).toHaveTextContent(
      "Work together from the same evidence.",
    );
    expect(screen.queryByRole("button", { name: "Open workspace" })).not.toBeInTheDocument();

    state.userId = "user-a";
    state.authLoaded = true;
    view.rerender(<InvitationPage />);

    expect(screen.getByTestId("heading-invitation")).toHaveTextContent("Your invitation is accepted.");
    expect(screen.getByRole("button", { name: "Open workspace" })).toBeInTheDocument();
  });

  it.each([
    ["invalid JSON", "{"],
    ["a missing account ID", JSON.stringify({ token: "invitation-token", workspaceId: "saved-workspace" })],
    ["a mismatched invitation token", JSON.stringify({ token: "another-token", workspaceId: "saved-workspace", userId: "user-a" })],
    ["an empty workspace ID", JSON.stringify({ token: "invitation-token", workspaceId: "", userId: "user-a" })],
  ])("ignores %s and still accepts the valid pending invitation", async (_description, savedAcceptance) => {
    window.sessionStorage.setItem("vendors-eye-pending-invitation", "invitation-token");
    window.sessionStorage.setItem("vendors-eye-accepted-invitation", savedAcceptance);

    render(<InvitationPage />);

    expect(screen.getByTestId("heading-invitation")).toHaveTextContent(
      "Work together from the same evidence.",
    );
    expect(screen.getByRole("button", { name: "Accept invitation" })).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-accept-invitation"));

    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.acceptCalls).toEqual([{ token: "invitation-token" }]);
    expect(state.selectCalls).toEqual(["invited-workspace"]);
  });

  it("never restores a saved acceptance for a different account resolved after loading", () => {
    window.sessionStorage.setItem("vendors-eye-pending-invitation", "invitation-token");
    window.sessionStorage.setItem(
      "vendors-eye-accepted-invitation",
      JSON.stringify({ token: "invitation-token", workspaceId: "invited-workspace", userId: "user-a" }),
    );
    state.authLoaded = false;
    state.userId = undefined;
    const view = render(<InvitationPage />);

    expect(screen.getByTestId("heading-invitation")).toHaveTextContent(
      "Work together from the same evidence.",
    );

    state.userId = "user-b";
    state.authLoaded = true;
    view.rerender(<InvitationPage />);

    expect(screen.getByTestId("heading-invitation")).toHaveTextContent(
      "Work together from the same evidence.",
    );
    expect(screen.queryByRole("button", { name: "Open workspace" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Accept invitation" })).toBeInTheDocument();
  });

  it("discards a saved acceptance when the pending invitation changes", async () => {
    window.sessionStorage.setItem("vendors-eye-pending-invitation", "old-invitation-token");
    window.sessionStorage.setItem(
      "vendors-eye-accepted-invitation",
      JSON.stringify({ token: "old-invitation-token", workspaceId: "old-workspace" }),
    );
    window.history.replaceState({}, "", "/vendors-eye/#token=new-invitation-token");

    render(<InvitationPage />);

    expect(screen.getByTestId("heading-invitation")).toHaveTextContent("Work together from the same evidence.");
    expect(window.sessionStorage.getItem("vendors-eye-pending-invitation")).toBe("new-invitation-token");
    expect(window.sessionStorage.getItem("vendors-eye-accepted-invitation")).toBeNull();

    fireEvent.click(screen.getByTestId("button-accept-invitation"));
    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith("/vendors-eye/app"));
    expect(state.acceptCalls).toEqual([{ token: "new-invitation-token" }]);
  });
});