import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  users: {
    page: 1,
    pageSize: 12,
    total: 1,
    generatedAt: "2026-12-01T12:00:00.000Z",
    items: [
      {
        id: "user-1",
        email: "customer@example.com",
        createdAt: "2026-11-01T12:00:00.000Z",
        accessStatus: "active",
        suspendedAt: null,
        memberships: [
          {
            workspaceId: "scheduled-membership",
            workspaceName: "Scheduled workspace",
            role: "admin",
            status: "active",
            isOwner: true,
            onboardingComplete: true,
            subscription: {
              plan: "pro",
              status: "active",
              source: "paddle_webhook",
              updatedAt: "2026-12-01T12:00:00.000Z",
              providerEventAt: "2026-12-01T12:00:00.000Z",
              currentPeriodEndsAt: "2026-12-31T12:00:00.000Z",
              cancelAtPeriodEnd: true,
            },
          },
          {
            workspaceId: "completed-membership",
            workspaceName: "Completed workspace",
            role: "admin",
            status: "active",
            isOwner: true,
            onboardingComplete: true,
            subscription: {
              plan: "pro",
              status: "canceled",
              source: "paddle_webhook",
              updatedAt: "2026-12-01T12:00:00.000Z",
              providerEventAt: "2026-12-01T12:00:00.000Z",
              currentPeriodEndsAt: "2026-11-30T12:00:00.000Z",
              cancelAtPeriodEnd: true,
            },
          },
        ],
      },
    ],
  },
  workspaces: {
    page: 1,
    pageSize: 12,
    total: 2,
    generatedAt: "2026-12-01T12:00:00.000Z",
    items: [
      {
        id: "scheduled-workspace",
        name: "Scheduled workspace",
        createdAt: "2026-11-01T12:00:00.000Z",
        ownerUserId: "user-1",
        ownerEmail: "customer@example.com",
        memberCount: 1,
        billingOwnerWorkspaceId: null,
        billingOwnerWorkspaceName: null,
        onboardingComplete: true,
        companyName: "Scheduled Co",
        subscription: {
          plan: "pro",
          status: "active",
          source: "paddle_webhook",
          updatedAt: "2026-12-01T12:00:00.000Z",
          providerEventAt: "2026-12-01T12:00:00.000Z",
          currentPeriodEndsAt: "2026-12-31T12:00:00.000Z",
          cancelAtPeriodEnd: true,
        },
      },
      {
        id: "completed-workspace",
        name: "Completed workspace",
        createdAt: "2026-11-01T12:00:00.000Z",
        ownerUserId: "user-1",
        ownerEmail: "customer@example.com",
        memberCount: 1,
        billingOwnerWorkspaceId: null,
        billingOwnerWorkspaceName: null,
        onboardingComplete: true,
        companyName: "Completed Co",
        subscription: {
          plan: "pro",
          status: "canceled",
          source: "paddle_webhook",
          updatedAt: "2026-12-01T12:00:00.000Z",
          providerEventAt: "2026-12-01T12:00:00.000Z",
          currentPeriodEndsAt: "2026-11-30T12:00:00.000Z",
          cancelAtPeriodEnd: true,
        },
      },
    ],
  },
}));

vi.mock("@workspace/api-client-react", () => ({
  getGetPlatformOverviewQueryKey: () => ["/api/platform/overview"],
  getListPlatformUsersQueryKey: () => ["/api/platform/users"],
  getListPlatformWorkspacesQueryKey: () => ["/api/platform/workspaces"],
  useListPlatformUsers: () => ({ data: state.users, isLoading: false, isError: false, refetch: vi.fn() }),
  useListPlatformWorkspaces: () => ({ data: state.workspaces, isLoading: false, isError: false, refetch: vi.fn() }),
  useUpdatePlatformUserAccess: () => ({ isPending: false, mutate: vi.fn() }),
}));

import { PlatformUsersDirectory, PlatformWorkspacesDirectory } from "../src/components/platform/PlatformCustomerDirectories";

function mount(component: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{component}</QueryClientProvider>);
}

describe("platform customer cancellation labels", () => {
  afterEach(() => cleanup());

  it("shows the scheduled date and does not call a completed cancellation scheduled in the account directory", () => {
    mount(<PlatformUsersDirectory />);
    fireEvent.click(screen.getByTestId("button-open-user-user-1"));

    expect(screen.getByTestId("text-subscription-cancellation-membership-scheduled-membership"))
      .toHaveTextContent("Cancellation scheduled for Dec 31, 2026");
    expect(screen.queryByTestId("text-subscription-cancellation-membership-completed-membership"))
      .not.toBeInTheDocument();
  });

  it("shows the scheduled date and does not call a completed cancellation scheduled in the workspace directory", () => {
    mount(<PlatformWorkspacesDirectory />);
    fireEvent.click(screen.getByTestId("button-open-workspace-scheduled-workspace"));
    expect(screen.getByTestId("text-subscription-cancellation-workspace-scheduled-workspace"))
      .toHaveTextContent("Cancellation scheduled for Dec 31, 2026");

    fireEvent.click(screen.getByTestId("button-open-workspace-completed-workspace"));
    expect(screen.queryByTestId("text-subscription-cancellation-workspace-completed-workspace"))
      .not.toBeInTheDocument();
  });
});
