import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const auditEntries = [
  {
    id: 10,
    workspaceId: "default-workspace",
    actorUserId: "operator-one",
    action: "platform.announcement_published",
    targetType: "product_announcement",
    targetId: "announcement-one",
    metadata: { title: "New dashboard" },
    createdAt: "2026-11-28T12:00:00.000Z",
  },
  {
    id: 11,
    workspaceId: "default-workspace",
    actorUserId: "operator-two",
    action: "platform.announcement_edited",
    targetType: "product_announcement",
    targetId: "announcement-one",
    metadata: { title: "New dashboard", changedFields: ["title", "message", "href"] },
    createdAt: "2026-11-28T13:00:00.000Z",
  },
  {
    id: 12,
    workspaceId: "default-workspace",
    actorUserId: "operator-one",
    action: "platform.announcement_archived",
    targetType: "product_announcement",
    targetId: "announcement-one",
    metadata: { title: "New dashboard" },
    createdAt: "2026-11-28T14:00:00.000Z",
  },
];

vi.mock("@workspace/api-client-react", () => ({
  useListPlatformAudit: () => ({
    data: auditEntries,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

import PlatformAuditLog from "../src/components/platform/PlatformAuditLog";

describe("platform product update activity", () => {
  afterEach(() => cleanup());

  it("shows each announcement action with its title, operator, and timestamp", () => {
    render(<PlatformAuditLog />);

    expect(screen.getByText("Product update published")).toBeTruthy();
    expect(screen.getByText("Product update edited")).toBeTruthy();
    expect(screen.getByText("Product update archived")).toBeTruthy();
    expect(screen.getAllByText("Product update · New dashboard (announcement-one)")).toHaveLength(3);
    expect(screen.getByTestId("text-platform-audit-changed-fields-11").textContent).toBe("Changed: Title, Message, Link");
    expect(screen.queryByTestId("text-platform-audit-changed-fields-10")).toBeNull();
    expect(screen.queryByTestId("text-platform-audit-changed-fields-12")).toBeNull();
    expect(screen.getAllByText(/operator-one|operator-two/u)).toHaveLength(3);
    expect(screen.getAllByText(/Nov 28, 2026/u)).toHaveLength(3);
    expect(screen.getByText(/Customer workspace audit records remain private/u)).toBeTruthy();
  });
});
