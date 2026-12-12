import { describe, expect, it, vi } from "vitest";

const {
  auditLegacyNotificationDeliveriesMock,
  backfillLegacyNotificationDeliveriesMock,
  listAcceptedAlertHistoryRepairsMock,
  getNotificationCenterMock,
  listCoverageNoticeDeliveriesMock,
  retryAcceptedAlertHistoryRepairMock,
  auditInsertMock,
} = vi.hoisted(() => ({
  auditLegacyNotificationDeliveriesMock: vi.fn(),
  backfillLegacyNotificationDeliveriesMock: vi.fn(),
  listAcceptedAlertHistoryRepairsMock: vi.fn(),
  getNotificationCenterMock: vi.fn(),
  listCoverageNoticeDeliveriesMock: vi.fn(),
  retryAcceptedAlertHistoryRepairMock: vi.fn(),
  auditInsertMock: vi.fn(),
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    createProxyFetch = () => vi.fn();
  },
}));

vi.mock("@workspace/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@workspace/db")>()),
  db: {
    insert: () => ({
      values: async (values: unknown) => {
        auditInsertMock(values);
        return [];
      },
    }),
  },
}));

vi.mock("../src/lib/logger", () => ({
  logger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock("../src/lib/vendor-watch-workspaces", () => ({
  getActiveWorkspaceIds: vi.fn(),
}));

vi.mock("../src/lib/vendor-watch-notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/vendor-watch-notifications")>()),
  auditLegacyNotificationDeliveries: auditLegacyNotificationDeliveriesMock,
  backfillLegacyNotificationDeliveries: backfillLegacyNotificationDeliveriesMock,
  listAcceptedAlertHistoryRepairs: listAcceptedAlertHistoryRepairsMock,
  getNotificationCenter: getNotificationCenterMock,
  listCoverageNoticeDeliveries: listCoverageNoticeDeliveriesMock,
  retryAcceptedAlertHistoryRepair: retryAcceptedAlertHistoryRepairMock,
}));

import express from "express";
import { getLegacyNotificationQuarantineReason } from "../src/lib/vendor-watch-notifications";
import vendorWatchAdminRouter from "../src/routes/vendor-watch-admin";

describe("legacy notification relationship audit", () => {
  it.each([
    [
      "missing urgent change reference",
      { type: "urgent_alert", workspaceId: "workspace-a", changeId: null, changeWorkspaceId: null },
      "invalid_reference",
    ],
    [
      "deleted urgent change",
      { type: "urgent_alert", workspaceId: "workspace-a", changeId: 42, changeWorkspaceId: null },
      "missing_change",
    ],
    [
      "urgent change owned by another workspace",
      { type: "urgent_alert", workspaceId: "workspace-a", changeId: 42, changeWorkspaceId: "workspace-b" },
      "workspace_mismatch",
    ],
    [
      "weekly digest with a change reference",
      { type: "weekly_digest", workspaceId: "workspace-a", changeId: 42, changeWorkspaceId: "workspace-a" },
      "invalid_reference",
    ],
  ])("classifies %s", (_description, input, expected) => {
    expect(getLegacyNotificationQuarantineReason(input)).toBe(expected);
  });

  it("leaves a valid urgent alert and weekly digest unquarantined", () => {
    expect(getLegacyNotificationQuarantineReason({
      type: "urgent_alert",
      workspaceId: "workspace-a",
      changeId: 42,
      changeWorkspaceId: "workspace-a",
    })).toBeNull();
    expect(getLegacyNotificationQuarantineReason({
      type: "weekly_digest",
      workspaceId: "workspace-a",
      changeId: null,
      changeWorkspaceId: null,
    })).toBeNull();
  });
});

describe("administrator scan coverage notice history", () => {
  it("returns delivery outcomes only from the active workspace notification route", async () => {
    getNotificationCenterMock.mockResolvedValueOnce({
      preferences: {
        id: 1,
        notificationEmail: "admin@example.test",
        urgentAlertsEnabled: true,
        weeklyDigestEnabled: true,
        urgentThreshold: 75,
        updatedAt: new Date("2026-11-17T10:00:00.000Z"),
      },
      digest: {
        generatedAt: new Date("2026-11-17T10:00:00.000Z"),
        unresolvedCount: 0,
        upcomingCount: 0,
        unresolvedChanges: [],
        upcomingChanges: [],
      },
      deliveries: [],
    });
    listCoverageNoticeDeliveriesMock.mockResolvedValueOnce([{
      id: 8,
      eventId: "paddle-event-8",
      recipientEmail: "admin@example.test",
      subject: "Scan coverage changes for Workspace A",
      status: "failed",
      attemptCount: 1,
      nextAttemptAt: new Date("2026-11-17T10:05:00.000Z"),
      failureReason: "Resend returned HTTP 503",
      providerMessageId: null,
      createdAt: new Date("2026-11-17T10:00:00.000Z"),
      acceptedAt: null,
    }]);

    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, {
        vendorWatchUser: { id: "admin-user", workspaceId: "workspace-a" },
        log: { error: vi.fn() },
      });
      next();
    });
    app.use("/api", vendorWatchAdminRouter);
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Test server did not bind");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/admin/notifications`);
      const body = await response.json() as { coverageNotices: Array<Record<string, unknown>> };

      expect(response.status).toBe(200);
      expect(body.coverageNotices).toMatchObject([{
        id: 8,
        eventId: "paddle-event-8",
        status: "failed",
        attemptCount: 1,
        failureReason: "Resend returned HTTP 503",
      }]);
      expect(listCoverageNoticeDeliveriesMock).toHaveBeenCalledWith("workspace-a");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe("legacy notification backfill API failures", () => {
  it("returns a safe error when notification history cannot be read", async () => {
    const sql = "SELECT * FROM notification_deliveries";
    const parameterValue = "private-workspace-value";
    auditLegacyNotificationDeliveriesMock.mockRejectedValueOnce(
      new Error(`Failed query: ${sql}; params: [${parameterValue}]`),
    );
    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, {
        vendorWatchUser: { id: "admin-user", workspaceId: "workspace-a" },
        log: { error: vi.fn() },
      });
      next();
    });
    app.use("/api", vendorWatchAdminRouter);

    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Test server did not bind to a TCP port");
      }

      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/admin/notifications/backfill/audit`,
      );
      const body = await response.json() as { error: string };

      expect(response.status).toBe(500);
      expect(body).toEqual({
        error: "Legacy notification backfill audit could not be read",
      });
      expect(JSON.stringify(body)).not.toContain(sql);
      expect(JSON.stringify(body)).not.toContain(parameterValue);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("does not expose SQL or parameter values when persistence fails", async () => {
    const sql = "UPDATE notification_deliveries SET status = 'failed'";
    const parameterValue = "private-workspace-value";
    backfillLegacyNotificationDeliveriesMock.mockRejectedValueOnce(
      new Error(`Failed query: ${sql}; params: [${parameterValue}]`),
    );
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, {
        vendorWatchUser: { id: "admin-user", workspaceId: "workspace-a" },
        log: { error: vi.fn() },
      });
      next();
    });
    app.use("/api", vendorWatchAdminRouter);

    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Test server did not bind to a TCP port");
      }

      const response = await fetch(`http://127.0.0.1:${address.port}/api/admin/notifications/backfill`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmed: true, workspaceId: "workspace-a" }),
      });
      const body = await response.json() as {
        error: string;
        lastConfirmedCursor: string | null;
        deliveriesChanged: boolean;
      };

      expect(response.status).toBe(500);
      expect(body).toEqual({
        error: "Legacy notification backfill could not be saved",
        lastConfirmedCursor: null,
        deliveriesChanged: false,
      });
      expect(JSON.stringify(body)).not.toContain(sql);
      expect(JSON.stringify(body)).not.toContain(parameterValue);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("rejects a backfill confirmation from a different active workspace", async () => {
    backfillLegacyNotificationDeliveriesMock.mockClear();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, {
        vendorWatchUser: { id: "admin-user", workspaceId: "workspace-b" },
        log: { error: vi.fn() },
      });
      next();
    });
    app.use("/api", vendorWatchAdminRouter);

    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Test server did not bind to a TCP port");
      }

      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/admin/notifications/backfill`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            confirmed: true,
            workspaceId: "workspace-a",
          }),
        },
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error:
          "The active workspace changed after this preview was confirmed. Refresh the preview and confirm again.",
      });
      expect(backfillLegacyNotificationDeliveriesMock).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe("accepted alert history repair admin API", () => {
  it("lists only the active workspace repair queue and accepts a history-only retry", async () => {
    const repairs = [{
      id: 16,
      changeId: 803,
      recipientEmail: "ops@example.com",
      subject: "Accepted urgent alert",
      providerMessageId: "provider-accepted-803",
      acceptedAt: new Date("2026-10-27T09:00:00.000Z"),
      historyRepairAttemptCount: 5,
      failureReason: "Administrator review is required.",
      updatedAt: new Date("2026-10-27T09:30:00.000Z"),
    }];
    listAcceptedAlertHistoryRepairsMock.mockResolvedValueOnce(repairs);
    retryAcceptedAlertHistoryRepairMock.mockResolvedValueOnce({ outcome: "completed" });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, {
        vendorWatchUser: { id: "admin-user", workspaceId: "workspace-a" },
        log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      });
      next();
    });
    app.use("/api", vendorWatchAdminRouter);

    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Test server did not bind to a TCP port");
      }

      const listResponse = await fetch(
        `http://127.0.0.1:${address.port}/api/admin/notifications/accepted-history-repairs`,
      );
      expect(listResponse.status).toBe(200);
      expect(await listResponse.json()).toMatchObject([{
        id: 16,
        changeId: 803,
        historyRepairAttemptCount: 5,
      }]);
      expect(listAcceptedAlertHistoryRepairsMock).toHaveBeenCalledWith("workspace-a");

      const retryResponse = await fetch(
        `http://127.0.0.1:${address.port}/api/admin/notifications/accepted-history-repairs/16/retry`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true }),
        },
      );
      expect(retryResponse.status).toBe(200);
      expect(await retryResponse.json()).toEqual({ outcome: "completed" });
      expect(retryAcceptedAlertHistoryRepairMock).toHaveBeenCalledWith("workspace-a", 16);
      expect(auditInsertMock).toHaveBeenCalledWith(expect.objectContaining({
        action: "notification.accepted_history_repaired",
        metadata: { providerResent: false, alreadyCompleted: false },
      }));

      auditInsertMock.mockClear();
      retryAcceptedAlertHistoryRepairMock.mockResolvedValueOnce({ outcome: "already_completed" });
      const repeatedRetryResponse = await fetch(
        `http://127.0.0.1:${address.port}/api/admin/notifications/accepted-history-repairs/16/retry`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true }),
        },
      );
      expect(repeatedRetryResponse.status).toBe(200);
      expect(await repeatedRetryResponse.json()).toEqual({ outcome: "completed" });
      expect(auditInsertMock).toHaveBeenCalledWith(expect.objectContaining({
        action: "notification.accepted_history_repaired",
        metadata: { providerResent: false, alreadyCompleted: true },
      }));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});