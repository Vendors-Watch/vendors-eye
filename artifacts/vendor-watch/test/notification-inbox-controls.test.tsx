import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";

const mocks = vi.hoisted(() => ({
  inbox: {
    workspaceId: "workspace-one",
    unreadCount: 2,
    announcements: [{
      id: "workspace-inbox-launch-2026-11",
      title: "Workspace notifications are here",
      message: "Track pending change reviews and mapped-model deadlines in one workspace-scoped inbox.",
      publishedAt: "2026-11-28T00:00:00.000Z",
      href: "/app/updates#workspace-inbox-launch-2026-11",
      status: "published" as "published" | "archived",
      dismissedAt: null,
    }],
    items: [{
      id: "lifecycle:1:2:model-1",
      kind: "lifecycle_review",
      title: "Review Customer assistant",
      detail: "Anthropic · model-1 · Owner and next step needed",
      href: "/app/services#lifecycle-reviews",
      createdAt: null,
      dueDate: "2026-11-30",
      ownerLabel: "Avery Chen",
      readAt: null,
    }],
  },
  updateMutation: vi.fn(),
  dismissMutation: vi.fn(),
  queryOptions: undefined as unknown,
  stateMutationOptions: undefined as unknown,
}));

vi.mock("@workspace/api-client-react", () => ({
  getGetNotificationInboxQueryKey: () => ["/api/notifications/inbox"],
  useGetNotificationInbox: (options: unknown) => {
    mocks.queryOptions = options;
    return {
      data: mocks.inbox,
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    };
  },
  useGetAuthSession: () => ({
    data: { user: { workspaceId: "workspace-one" } },
    isLoading: false,
  }),
  useUpdateNotificationInboxState: (options: unknown) => {
    mocks.stateMutationOptions = options;
    return {
      isPending: false,
      mutate: mocks.updateMutation,
      variables: undefined,
    };
  },
  useDismissProductAnnouncement: () => ({
    isPending: false,
    mutate: mocks.dismissMutation,
  }),
}));

import NotificationInboxControls from "../src/components/NotificationInboxControls";
import ProductUpdatesPage from "../src/pages/ProductUpdatesPage";

function mount(workspaceId = "workspace-one") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <Router>
        <NotificationInboxControls workspaceId={workspaceId} />
      </Router>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

describe("workspace notification inbox controls", () => {
  beforeEach(() => {
    mocks.updateMutation.mockReset();
    mocks.dismissMutation.mockReset();
    mocks.queryOptions = undefined;
    mocks.stateMutationOptions = undefined;
    mocks.inbox = {
      workspaceId: "workspace-one",
      unreadCount: 2,
      announcements: [{
        id: "workspace-inbox-launch-2026-11",
        title: "Workspace notifications are here",
        message: "Track pending change reviews and mapped-model deadlines in one workspace-scoped inbox.",
        publishedAt: "2026-11-28T00:00:00.000Z",
        href: "/app/updates#workspace-inbox-launch-2026-11",
        status: "published" as const,
        dismissedAt: null,
      }],
      items: [{
        id: "lifecycle:1:2:model-1",
        kind: "lifecycle_review",
        title: "Review Customer assistant",
        detail: "Anthropic · model-1 · Owner and next step needed",
        href: "/app/services#lifecycle-reviews",
        createdAt: null,
        dueDate: "2026-11-30",
        ownerLabel: "Avery Chen",
        readAt: null,
      }],
    };
  });

  afterEach(() => cleanup());

  it("shows the product announcement and workspace item with a timezone-safe date", () => {
    mount();

    expect(screen.getByTestId("banner-product-announcement-workspace-inbox-launch-2026-11")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-open-notification-inbox"));

    expect(screen.getByTestId("panel-notification-inbox")).toBeInTheDocument();
    expect(screen.getByTestId("link-notification-lifecycle:1:2:model-1")).toHaveAttribute("href", "/app/services#lifecycle-reviews");
    expect(screen.getByText("Due Nov 30, 2026")).toBeInTheDocument();
    expect(screen.getByText("Avery Chen")).toBeInTheDocument();
  });

  it("uses workspace-scoped query keys and persists read and dismissal actions", () => {
    const { client } = mount();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(screen.getByTestId("button-open-notification-inbox"));
    fireEvent.click(screen.getByTestId("button-mark-notification-read-lifecycle:1:2:model-1"));
    fireEvent.click(screen.getByTestId("button-dismiss-announcement-workspace-inbox-launch-2026-11"));

    expect(mocks.updateMutation).toHaveBeenCalledWith({
      data: { workspaceId: "workspace-one", notificationId: "lifecycle:1:2:model-1", action: "read" },
    });
    expect(mocks.dismissMutation).toHaveBeenCalledWith({
      announcementId: "workspace-inbox-launch-2026-11",
    });
    expect(mocks.queryOptions).toMatchObject({
      query: { queryKey: ["/api/notifications/inbox", "workspace-one"] },
    });
    const callbacks = mocks.stateMutationOptions as {
      mutation?: { onSuccess?: () => Promise<void> };
    };
    expect(callbacks.mutation?.onSuccess).toBeTypeOf("function");
    act(() => {
      void callbacks.mutation?.onSuccess?.();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["/api/notifications/inbox", "workspace-one"],
    });
  });

  it("hides cached notifications from a different workspace", () => {
    mount("workspace-two");

    expect(screen.queryByTestId("banner-product-announcement-workspace-inbox-launch-2026-11")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-open-notification-inbox")).toHaveAccessibleName("Open notifications");
  });

  it("keeps the product announcement available in the full update log", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Router>
          <ProductUpdatesPage />
        </Router>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("page-product-updates")).toBeInTheDocument();
    expect(screen.getByTestId("card-product-update-workspace-inbox-launch-2026-11")).toBeInTheDocument();
    expect(screen.getByText("Workspace notifications are here")).toBeInTheDocument();
  });

  it("keeps archived updates in history without showing them in the banner", () => {
    mocks.inbox.announcements = [{
      id: "workspace-inbox-launch-2026-11",
      title: "Workspace notifications are here",
      message: "Track pending change reviews and mapped-model deadlines in one workspace-scoped inbox.",
      publishedAt: "2026-11-28T00:00:00.000Z",
      href: "/app/updates#workspace-inbox-launch-2026-11",
      status: "archived",
      dismissedAt: null,
    }];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Router>
          <NotificationInboxControls workspaceId="workspace-one" />
          <ProductUpdatesPage />
        </Router>
      </QueryClientProvider>,
    );

    expect(screen.queryByTestId("banner-product-announcement-workspace-inbox-launch-2026-11")).not.toBeInTheDocument();
    expect(screen.getByTestId("card-product-update-workspace-inbox-launch-2026-11")).toHaveTextContent("Archived");
  });
});
