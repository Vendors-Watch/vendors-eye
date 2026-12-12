import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  announcements: [
    {
      id: "draft-one",
      title: "A draft",
      message: "Details to edit",
      href: "/app/updates#draft-one",
      status: "draft" as const,
      publishedAt: null,
      createdAt: "2026-11-28T12:00:00.000Z",
      updatedAt: "2026-11-28T12:00:00.000Z",
    },
    {
      id: "published-one",
      title: "A published update",
      message: "Already visible to customers",
      href: "/app/updates#published-one",
      status: "published" as const,
      publishedAt: "2026-11-28T12:00:00.000Z",
      createdAt: "2026-11-28T12:00:00.000Z",
      updatedAt: "2026-11-28T12:00:00.000Z",
    },
  ],
}));

vi.mock("@workspace/api-client-react", () => ({
  getGetNotificationInboxQueryKey: () => ["/api/notifications/inbox"],
  getListPlatformAnnouncementsQueryKey: () => ["/api/platform/announcements"],
  useListPlatformAnnouncements: () => ({
    data: state.announcements,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useCreatePlatformAnnouncement: () => ({
    isPending: false,
    mutate: state.create,
  }),
  useUpdatePlatformAnnouncement: () => ({
    isPending: false,
    isError: false,
    mutate: state.update,
  }),
}));

import PlatformAnnouncementsManager from "../src/components/platform/PlatformAnnouncementsManager";

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PlatformAnnouncementsManager />
    </QueryClientProvider>,
  );
}

describe("platform product update publishing", () => {
  beforeEach(() => {
    state.create.mockReset();
    state.update.mockReset();
  });
  afterEach(() => cleanup());

  it("creates drafts and supports editing, publishing, and archiving", async () => {
    mount();

    fireEvent.change(screen.getByTestId("input-new-platform-announcement-title"), {
      target: { value: "New release" },
    });
    fireEvent.change(screen.getByTestId("input-new-platform-announcement-message"), {
      target: { value: "A customer-facing release note." },
    });
    fireEvent.click(screen.getByTestId("button-create-platform-announcement-draft"));
    await waitFor(() => expect(state.create).toHaveBeenCalledWith({
      data: {
        title: "New release",
        message: "A customer-facing release note.",
        href: "/app/updates",
      },
    }, expect.any(Object)));

    fireEvent.change(screen.getByTestId("input-platform-announcement-title-draft-one"), {
      target: { value: "Edited draft" },
    });
    fireEvent.click(screen.getByTestId("button-save-platform-announcement-draft-one"));
    await waitFor(() => expect(state.update).toHaveBeenCalledWith({
      announcementId: "draft-one",
      data: {
        title: "Edited draft",
        message: "Details to edit",
        href: "/app/updates#draft-one",
      },
    }, expect.any(Object)));

    fireEvent.click(screen.getByTestId("button-publish-platform-announcement-draft-one"));
    expect(state.update).toHaveBeenLastCalledWith({
      announcementId: "draft-one",
      data: { status: "published" },
    }, expect.any(Object));

    fireEvent.click(screen.getByTestId("button-archive-platform-announcement-published-one"));
    expect(state.update).toHaveBeenLastCalledWith({
      announcementId: "published-one",
      data: { status: "archived" },
    }, expect.any(Object));
  });
});
