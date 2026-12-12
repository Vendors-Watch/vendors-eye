import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  db,
  vendorWatchCoverageNoticeDeliveriesTable,
  vendorWatchGoogleIdentitiesTable,
  vendorWatchMembersTable,
  vendorWatchWorkspacesTable,
} from "@workspace/db";

const connectorMocks = vi.hoisted(() => ({
  proxy: vi.fn(),
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy = connectorMocks.proxy;
  },
}));

import {
  notifyWorkspaceOfScanCoverageReduction,
  processCoverageNoticeDeliveries,
} from "../src/lib/vendor-watch-notifications";

const workspaceId = `coverage-notice-test-${randomUUID()}`;
const userId = `coverage-notice-admin-${randomUUID()}`;
const recipientEmail = `coverage-admin-${randomUUID()}@example.test`;
const eventId = `coverage-event-${randomUUID()}`;
const requestHeaders: Headers[] = [];

beforeAll(async () => {
  await db.execute(/* sql */ `
    CREATE TABLE IF NOT EXISTS vendor_watch_coverage_notice_deliveries (
      id serial PRIMARY KEY,
      workspace_id text NOT NULL REFERENCES vendor_watch_workspaces(id) ON DELETE CASCADE,
      event_id text NOT NULL,
      recipient_email text NOT NULL,
      subject text NOT NULL,
      email_payload jsonb NOT NULL,
      idempotency_key text NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      attempt_count integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      failure_reason text,
      provider_message_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      accepted_at timestamptz
    )
  `);
  await db.execute(/* sql */ `
    CREATE UNIQUE INDEX IF NOT EXISTS vendor_watch_coverage_notice_deliveries_workspace_event_recipient_unique
      ON vendor_watch_coverage_notice_deliveries (workspace_id, event_id, recipient_email)
  `);
  await db.insert(vendorWatchWorkspacesTable).values({
    id: workspaceId,
    name: "Coverage Retry Test Workspace",
    createdBy: userId,
  });
  await db.insert(vendorWatchMembersTable).values({
    workspaceId,
    userId,
    role: "admin",
    status: "active",
  });
  await db.insert(vendorWatchGoogleIdentitiesTable).values({
    googleSubject: `coverage-sub-${randomUUID()}`,
    userId,
    verifiedEmail: recipientEmail,
  });
});

afterAll(async () => {
  await db.delete(vendorWatchCoverageNoticeDeliveriesTable)
    .where(eq(vendorWatchCoverageNoticeDeliveriesTable.workspaceId, workspaceId));
  await db.delete(vendorWatchGoogleIdentitiesTable)
    .where(eq(vendorWatchGoogleIdentitiesTable.userId, userId));
  await db.delete(vendorWatchMembersTable)
    .where(eq(vendorWatchMembersTable.workspaceId, workspaceId));
  await db.delete(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, workspaceId));
});

describe("scan coverage notice delivery recovery", () => {
  it("stores failures, retries the saved message with the same idempotency key, and never resends accepted notices", async () => {
    requestHeaders.length = 0;
    connectorMocks.proxy
      .mockImplementationOnce(async (_provider: string, _path: string, init: RequestInit) => {
        requestHeaders.push(new Headers(init.headers));
        return new Response("provider unavailable", { status: 503 });
      })
      .mockImplementationOnce(async (_provider: string, _path: string, init: RequestInit) => {
        requestHeaders.push(new Headers(init.headers));
        return new Response(JSON.stringify({ id: "accepted-coverage-message" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

    const event = {
      workspaceId,
      eventId,
      providers: [{ id: 1, name: "Provider One" }],
      effectiveAt: new Date("2026-11-17T12:30:00.000Z"),
    };
    await notifyWorkspaceOfScanCoverageReduction(event);

    const [failedDelivery] = await db.select().from(vendorWatchCoverageNoticeDeliveriesTable)
      .where(and(
        eq(vendorWatchCoverageNoticeDeliveriesTable.workspaceId, workspaceId),
        eq(vendorWatchCoverageNoticeDeliveriesTable.eventId, eventId),
      ));
    expect(failedDelivery).toMatchObject({
      recipientEmail,
      status: "failed",
      attemptCount: 1,
      subject: "Scan coverage changes for Coverage Retry Test Workspace",
    });
    expect(failedDelivery!.emailPayload.text).toContain("Provider One");
    expect(failedDelivery!.failureReason).toContain("HTTP 503");

    const retryAt = new Date(failedDelivery!.nextAttemptAt.getTime() + 1);
    expect(await processCoverageNoticeDeliveries(retryAt, workspaceId)).toEqual({
      retried: 1,
      skipped: 0,
    });
    const [acceptedDelivery] = await db.select().from(vendorWatchCoverageNoticeDeliveriesTable)
      .where(eq(vendorWatchCoverageNoticeDeliveriesTable.id, failedDelivery!.id));
    expect(acceptedDelivery).toMatchObject({
      status: "accepted",
      attemptCount: 2,
      providerMessageId: "accepted-coverage-message",
      failureReason: null,
    });
    expect(requestHeaders).toHaveLength(2);
    expect(requestHeaders[0].get("Idempotency-Key")).toBe(failedDelivery!.idempotencyKey);
    expect(requestHeaders[1].get("Idempotency-Key")).toBe(failedDelivery!.idempotencyKey);

    await notifyWorkspaceOfScanCoverageReduction(event);
    expect(connectorMocks.proxy).toHaveBeenCalledTimes(2);
    const [stillAccepted] = await db.select().from(vendorWatchCoverageNoticeDeliveriesTable)
      .where(eq(vendorWatchCoverageNoticeDeliveriesTable.id, failedDelivery!.id));
    expect(stillAccepted!.status).toBe("accepted");
  });
});
