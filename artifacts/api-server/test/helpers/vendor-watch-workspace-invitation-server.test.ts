import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import {
  db,
  vendorWatchInvitationsTable,
} from "@workspace/db";
import {
  VENDOR_WATCH_SESSION_COOKIE,
  createVendorWatchSessionToken,
} from "../../src/lib/vendor-watch-auth";

const mocks = vi.hoisted(() => ({
  getAuth: vi.fn((request: { get(name: string): string | undefined }) => ({
    userId: request.get("x-test-clerk-user") ?? null,
  })),
  getUser: vi.fn(async (id: string) => {
    if (process.env.VENDOR_WATCH_TEST_ACCESS_ALERT_LOOKUP_DELAY_MS) {
      await new Promise((resolve) => setTimeout(
        resolve,
        Number(process.env.VENDOR_WATCH_TEST_ACCESS_ALERT_LOOKUP_DELAY_MS),
      ));
    }
    if (process.env.VENDOR_WATCH_TEST_ACCESS_ALERT_LOOKUP_FAIL === "1") {
      throw new Error("Test administrator lookup failure");
    }
    const emailsByUserId = process.env.VENDOR_WATCH_TEST_ACCESS_ALERT_EMAILS_BY_USER_ID
      ? JSON.parse(process.env.VENDOR_WATCH_TEST_ACCESS_ALERT_EMAILS_BY_USER_ID) as Record<string, string[]>
      : undefined;
    return {
      id,
      emailAddresses: (emailsByUserId?.[id] ?? [`${id}@example.com`]).map((emailAddress) => ({
        emailAddress,
        verification: { status: "verified" },
      })),
    };
  }),
  emailProxy: vi.fn(async (_service: string, _path: string, options: RequestInit) => {
    const providerUrl = process.env.VENDOR_WATCH_TEST_ACCESS_ALERT_PROVIDER_URL;
    if (providerUrl) {
      const headers = options.headers as Record<string, string>;
      const providerResponse = await fetch(providerUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": headers["Idempotency-Key"] ?? "",
        },
        body: String(options.body),
      });
      const providerResult = await providerResponse.json() as { id?: string };
      if (process.env.VENDOR_WATCH_TEST_EXIT_AFTER_ACCESS_ALERT_ACCEPTANCE === "1") {
        process.kill(process.pid, "SIGKILL");
      }
      return new Response(JSON.stringify(providerResult), {
        status: providerResponse.status,
        headers: { "content-type": "application/json" },
      });
    }
    const delayMs = Number(
      process.env.VENDOR_WATCH_TEST_ACCESS_REQUEST_ALERT_SEND_DELAY_MS ?? 0,
    );
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return new Response(JSON.stringify({ id: "mock-access-request-alert" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }),
  sendInvitation: vi.fn(async (input: {
    to: string;
    workspaceName: string;
    invitationUrl: string;
  }) => ({ id: `mock-invitation-email-${input.to}` })),
}));

vi.mock("@clerk/express", () => ({
  getAuth: mocks.getAuth,
  clerkClient: { users: { getUser: mocks.getUser } },
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy = mocks.emailProxy;
    createProxyFetch = () => mocks.emailProxy;
  },
}));

vi.mock("../../src/lib/vendor-watch-workspaces", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/vendor-watch-workspaces")>();
  return {
    ...actual,
    getActiveWorkspaceIds: async () => {
      const scheduledWorkspaceId = process.env.VENDOR_WATCH_TEST_SCHEDULED_WORKSPACE_ID;
      return scheduledWorkspaceId
        ? [scheduledWorkspaceId]
        : actual.getActiveWorkspaceIds();
    },
  };
});

vi.mock("../../src/lib/vendor-watch-notifications", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/vendor-watch-notifications")>();
  return {
    ...actual,
    sendWorkspaceInvitationEmail: mocks.sendInvitation,
  };
});

import workspacesRouter from "../../src/routes/workspaces";
import {
  processWorkspaceAccessRequestAlertJobs,
  runNotificationSchedulerCycle,
  startNotificationScheduler,
} from "../../src/lib/vendor-watch-notifications";

const isInvitationWorker = process.env.VENDOR_WATCH_INVITATION_WORKER === "1";
let server: Server;
let schedulerTimer: NodeJS.Timeout | undefined;
let notificationSchedulerTicks = 0;
let resolveWorkerStopped: () => void = () => {};
const workerStopped = new Promise<void>((resolve) => {
  resolveWorkerStopped = resolve;
});
const stopWorker = () => {
  if (schedulerTimer) clearInterval(schedulerTimer);
  resolveWorkerStopped();
};

describe.skipIf(!isInvitationWorker)("cross-process workspace invitation API worker", () => {
  beforeAll(async () => {
    const port = Number(process.env.PORT);
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error("A valid PORT is required for the invitation API worker");
    }
    if (process.env.VENDOR_WATCH_TEST_EXIT_BEFORE_INVITATION_CLAIM === "1") {
      const originalUpdate = db.update.bind(db);
      vi.spyOn(db, "update").mockImplementation(((table: unknown) => {
        if (table === vendorWatchInvitationsTable) {
          process.kill(process.pid, "SIGKILL");
        }
        return originalUpdate(table as typeof vendorWatchInvitationsTable);
      }) as typeof db.update);
    }
    const app = express();
    app.use((request, _response, next) => {
      request.log = { warn: vi.fn(), error: vi.fn() } as unknown as typeof request.log;
      const testUserId = request.get("x-test-clerk-user");
      if (testUserId && !request.get("authorization")) {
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
    app.use(express.json());
    app.get("/__worker/ready", (_request, response) => {
      response.sendStatus(200);
    });
    app.get("/__worker/metrics", (_request, response) => {
      response.json({
        invitationEmails: mocks.sendInvitation.mock.calls.map(([input]) => input.to),
        accessAlertLookups: mocks.getUser.mock.calls.map(([userId]) => userId),
        accessRequestEmails: mocks.emailProxy.mock.calls.flatMap(([, , options]) => {
          const body = JSON.parse(String(options.body)) as { to?: string[] };
          return body.to ?? [];
        }),
        notificationSchedulerTicks,
      });
    });
    app.post("/__worker/process-access-request-alerts", async (request, response) => {
      const workspaceId = typeof request.query.workspaceId === "string"
        ? request.query.workspaceId
        : undefined;
      response.json(await processWorkspaceAccessRequestAlertJobs(new Date(), workspaceId));
    });
    app.post("/__worker/run-notification-scheduler", async (_request, response) => {
      response.json(await runNotificationSchedulerCycle());
    });
    app.post("/__worker/shutdown", (_request, response) => {
      response.once("finish", stopWorker);
      response.sendStatus(202);
    });
    app.use(workspacesRouter);
    server = app.listen(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const schedulerInterval = process.env.VENDOR_WATCH_TEST_NOTIFICATION_SCHEDULER_INTERVAL_MS;
    if (schedulerInterval !== undefined) {
      const originalSetInterval = globalThis.setInterval;
      globalThis.setInterval = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) =>
        originalSetInterval((...callbackArgs: any[]) => {
          notificationSchedulerTicks += 1;
          callback(...callbackArgs);
        }, delay, ...args)) as unknown as typeof globalThis.setInterval;
      try {
        schedulerTimer = startNotificationScheduler({
          intervalMs: Number(schedulerInterval),
          runImmediately: false,
        });
      } finally {
        globalThis.setInterval = originalSetInterval;
      }
    }
  });

  afterAll(async () => {
    if (schedulerTimer) clearInterval(schedulerTimer);
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }, 30_000);

  it("serves API requests until the parent regression test shuts it down", async () => {
    await workerStopped;
  }, 60_000);
});