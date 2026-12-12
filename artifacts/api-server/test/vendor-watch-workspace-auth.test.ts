import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const testClerk = vi.hoisted(() => ({
  getAuth: vi.fn((request: { get(name: string): string | undefined }) => ({
    userId: request.get("x-test-clerk-user") ?? null,
  })),
  getUser: vi.fn(async (id: string) => ({ id, emailAddresses: [] })),
}));

vi.mock("@clerk/express", () => ({
  getAuth: testClerk.getAuth,
  clerkClient: { users: { getUser: testClerk.getUser } },
}));

import {
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  db,
  vendorWatchMembersTable,
} from "@workspace/db";
import {
  VENDOR_WATCH_SESSION_COOKIE,
  createVendorWatchSessionToken,
  requireVendorWatchAuth,
} from "../src/lib/vendor-watch-auth";
import authRouter from "../src/routes/auth";

const runId = `${process.pid}-${Date.now()}-${Math.random()}`;
const userId = `workspace-auth-user-${runId}`;
const memberWorkspaceId = `workspace-auth-member-${runId}`;
const unavailableWorkspaceId = `workspace-auth-unavailable-${runId}`;
const originalSessionSecret = process.env.SESSION_SECRET;
const originalAdminClerkUserIds = process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS;
const originalAllowedOrigins = process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
let server: Server;
let baseUrl: string;
let organizationData = "original organization data";

beforeAll(async () => {
  process.env.SESSION_SECRET = "test-session-secret-at-least-32-characters";
  process.env.VENDOR_WATCH_ALLOWED_ORIGINS = "https://approved.vendor-watch.test";
  await db.insert(vendorWatchMembersTable).values({
    workspaceId: memberWorkspaceId,
    userId,
    role: "member",
    status: "active",
  });

  const app = express();
  app.use((request, _response, next) => {
    const testUserId = request.get("x-test-clerk-user");
    if (testUserId) {
      const sessionToken = createVendorWatchSessionToken({
        id: testUserId,
        role: "member",
        authProvider: "google",
      });
      request.headers.cookie = [
        request.headers.cookie,
        `${VENDOR_WATCH_SESSION_COOKIE}=${encodeURIComponent(sessionToken)}`,
      ].filter(Boolean).join("; ");
    }
    next();
  });
  app.get("/data", requireVendorWatchAuth, (request, response) => {
    response.json({
      workspaceId: request.vendorWatchUser?.workspaceId,
      data: organizationData,
    });
  });
  app.patch("/data", requireVendorWatchAuth, (_request, response) => {
    organizationData = "changed organization data";
    response.json({ data: organizationData });
  });
  app.use("/api", authRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await db.delete(vendorWatchMembersTable)
    .where(eq(vendorWatchMembersTable.userId, userId));
  if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSessionSecret;
  if (originalAdminClerkUserIds === undefined) {
    delete process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS;
  } else {
    process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS = originalAdminClerkUserIds;
  }
  if (originalAllowedOrigins === undefined) {
    delete process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
  } else {
    process.env.VENDOR_WATCH_ALLOWED_ORIGINS = originalAllowedOrigins;
  }
});

describe("active workspace authorization", () => {
  it("validates selected membership on each request and denies stale workspace cookies", async () => {
    const activeToken = createVendorWatchSessionToken({
      id: userId,
      role: "member",
      workspaceId: memberWorkspaceId,
    });
    const valid = await fetch(`${baseUrl}/data`, {
      headers: {
        "x-test-clerk-user": userId,
        cookie: `vendor_watch_active_workspace=${encodeURIComponent(activeToken)}`,
      },
    });
    expect(valid.status).toBe(200);
    await expect(valid.json()).resolves.toMatchObject({ workspaceId: memberWorkspaceId });

    const staleToken = createVendorWatchSessionToken({
      id: userId,
      role: "admin",
      workspaceId: unavailableWorkspaceId,
    });
    const stale = await fetch(`${baseUrl}/data`, {
      headers: {
        "x-test-clerk-user": userId,
        cookie: `vendor_watch_active_workspace=${encodeURIComponent(staleToken)}`,
      },
    });
    expect(stale.status).toBe(403);
    await expect(stale.json()).resolves.toMatchObject({
      error: "Select or join a workspace to access Vendors Eye data",
    });

    const recoverySession = await fetch(`${baseUrl}/api/auth/session`, {
      headers: {
        "x-test-clerk-user": userId,
        cookie: `vendor_watch_active_workspace=${encodeURIComponent(staleToken)}`,
      },
    });
    expect(recoverySession.status).toBe(200);
    await expect(recoverySession.json()).resolves.toMatchObject({
      authenticated: true,
      workspaceAccessRevoked: true,
      user: { id: userId, workspaceId: null },
    });
  });

  it("does not restore a revoked default-workspace membership from a stale selection cookie", async () => {
    process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS = userId;
    await db.insert(vendorWatchMembersTable).values({
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      userId,
      role: "admin",
      status: "active",
    });
    const activeToken = createVendorWatchSessionToken({
      id: userId,
      role: "admin",
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
    });
    const headers = {
      "x-test-clerk-user": userId,
      cookie: `vendor_watch_active_workspace=${encodeURIComponent(activeToken)}`,
      origin: "https://approved.vendor-watch.test",
    };

    try {
      organizationData = "original organization data";
      const validRead = await fetch(`${baseUrl}/data`, { headers });
      expect(validRead.status).toBe(200);
      await expect(validRead.json()).resolves.toMatchObject({
        workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        data: "original organization data",
      });

      const validWrite = await fetch(`${baseUrl}/data`, {
        method: "PATCH",
        headers,
      });
      expect(validWrite.status).toBe(200);
      expect(organizationData).toBe("changed organization data");

      await db.delete(vendorWatchMembersTable)
        .where(and(
          eq(
            vendorWatchMembersTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ),
          eq(vendorWatchMembersTable.userId, userId),
        ));
      organizationData = "original organization data";

      const revokedRead = await fetch(`${baseUrl}/data`, { headers });
      const revokedWrite = await fetch(`${baseUrl}/data`, {
        method: "PATCH",
        headers,
      });
      expect(revokedRead.status).toBe(403);
      expect(revokedWrite.status).toBe(403);
      expect(organizationData).toBe("original organization data");
      const restoredMembership = await db.select()
        .from(vendorWatchMembersTable)
        .where(and(
          eq(
            vendorWatchMembersTable.workspaceId,
            VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
          ),
          eq(vendorWatchMembersTable.userId, userId),
        ));
      expect(restoredMembership).toHaveLength(0);
    } finally {
      await db.delete(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
          eq(vendorWatchMembersTable.userId, userId),
        ));
    }
  });
});