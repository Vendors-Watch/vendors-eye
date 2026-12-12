import { describe, expect, it } from "vitest";
import {
  createVendorWatchSessionToken,
  verifyVendorWatchSessionToken,
} from "../src/lib/vendor-watch-auth";
import {
  hashWorkspaceInvitationToken,
  normalizeWorkspaceInvitationEmail,
} from "../src/routes/workspaces";

describe("workspace identity security primitives", () => {
  it("normalizes invitation addresses and persists only a one-way token digest", () => {
    const token = "a-secret-invitation-token-that-is-never-persisted";
    const digest = hashWorkspaceInvitationToken(token);

    expect(normalizeWorkspaceInvitationEmail("  OWNER@Example.COM ")).toBe("owner@example.com");
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toContain(token);
    expect(hashWorkspaceInvitationToken(token)).toBe(digest);
  });

  it("signs an active workspace selection into the HttpOnly cookie payload", () => {
    const token = createVendorWatchSessionToken({
      id: "clerk-workspace-user",
      role: "member",
      workspaceId: "workspace-selected",
    });

    expect(verifyVendorWatchSessionToken(token)).toEqual({
      id: "clerk-workspace-user",
      role: "member",
      workspaceId: "workspace-selected",
    });
    expect(verifyVendorWatchSessionToken(`${token}tampered`)).toBeNull();
  });
});