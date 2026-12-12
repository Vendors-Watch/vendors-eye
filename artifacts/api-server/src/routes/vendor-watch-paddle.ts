import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, exists, isNull, lt, lte, or, sql } from "drizzle-orm";
import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import { Environment, Paddle } from "@paddle/paddle-node-sdk";
import {
  CreatePaddleCheckoutBody,
  CreatePaddleCheckoutResponse,
  PaddleBillingSummary,
  CreatePaddlePortalSessionResponse,
  ListPaddleCheckoutHistoryQueryParams,
  ListPaddleCheckoutHistoryResponse,
  PaddlePendingCheckoutCancellationResponse,
  ListPaddleIgnoredEventsQueryParams,
  ListPaddleIgnoredEventsResponse,
  ListPaddleRecoveryHistoryQueryParams,
  ListPaddleRecoveryHistoryResponse,
  PaddleIgnoredEvent,
  PaddlePendingCheckoutCancellationInput,
  RecoverPaddleIgnoredEventParams,
  RecoverPaddleIgnoredEventResponseSchema,
  GetPaddleCheckoutConfigResponse,
} from "@workspace/api-zod";
import {
  db,
  pool,
  vendorWatchAdminAuditLogsTable,
  vendorWatchMembersTable,
  vendorWatchPendingPaddleCheckoutsTable,
  vendorWatchPaddleEventsTable,
  vendorWatchScanProviderSelectionsTable,
  vendorWatchSubscriptionsTable,
  vendorWatchWorkspacesTable,
  vendorsTable,
} from "@workspace/db";
import { requireVendorWatchAuth } from "../lib/vendor-watch-auth";
import {
  calculateWorkspaceProviderScanCoverage,
  getProvidersRemovedFromScanCoverage,
} from "../lib/vendor-watch-scan-coverage";
import { notifyWorkspaceOfScanCoverageReduction } from "../lib/vendor-watch-notifications";

const router: IRouter = Router();
const PADDLE_API_TIMEOUT_MS = 12_000;
const PADDLE_IGNORED_EVENTS_PAGE_SIZE = 100;
const PADDLE_CHECKOUT_HISTORY_LIMIT = 100;
const MANAGEABLE_SUBSCRIPTION_STATUSES = ["active", "trialing", "past_due", "paused"] as const;
const inFlightPaddlePortalSessions = new Map<string, Promise<string>>();

type PaddleIgnoredEventsCursor = {
  workspaceId: string;
  processedAt: string;
  eventId: string;
};

function encodePaddleIgnoredEventsCursor(cursor: PaddleIgnoredEventsCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodePaddleIgnoredEventsCursor(value: unknown, workspaceId: string): PaddleIgnoredEventsCursor | null {
  if (
    typeof value !== "string" ||
    value.length > 2_048 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) return null;

  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const cursor = parsed as Record<string, unknown>;
    if (
      cursor.workspaceId !== workspaceId ||
      typeof cursor.eventId !== "string" ||
      cursor.eventId.length < 1 ||
      cursor.eventId.length > 255 ||
      typeof cursor.processedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.processedAt) ||
      !Number.isFinite(Date.parse(cursor.processedAt))
    ) return null;
    return {
      workspaceId,
      processedAt: cursor.processedAt,
      eventId: cursor.eventId,
    };
  } catch {
    return null;
  }
}

function setNoStore(_request: Request, response: Response, next: NextFunction): void {
  response.set("Cache-Control", "no-store");
  next();
}

type PaddlePlan = "pro" | "team";
type PaddleCadence = "monthly" | "yearly";
type PaddleSubscriptionStatus = "active" | "trialing" | "past_due" | "paused" | "canceled";

type PaddleEvent = {
  event_id: string;
  event_type: string;
  occurred_at: string;
  data: Record<string, unknown>;
};

type PaddleSubscriptionHistoryEntry = {
  id: string;
  customerId: string;
  status: string;
  createdAt: Date;
};

type PaddleSubscriptionHistory = {
  workspaceId: string;
  customerId: string;
  subscriptions: PaddleSubscriptionHistoryEntry[];
};

type PaddleCheckoutOutcome =
  | "canceled"
  | "expired"
  | "missing_transaction"
  | "cleanup_failed"
  | "reconciled";

type PaddleCheckoutTerminalState = "canceled" | "expired" | "missing";
type PaddleCheckoutHistoryTerminalOutcome = "canceled" | "expired" | "missing_transaction";

function paddleEnvironment(): "sandbox" | "production" | null {
  const value = process.env.PADDLE_ENVIRONMENT?.trim();
  return value === "sandbox" || value === "production" ? value : null;
}

function checkoutHistoryAuditValues(
  actor: { workspaceId: string; userId: string },
  checkout: { paddleTransactionId: string; plan: "pro" | "team"; cadence: "monthly" | "yearly" },
  environment: "sandbox" | "production",
  outcome: PaddleCheckoutOutcome,
  terminalState?: PaddleCheckoutHistoryTerminalOutcome,
) {
  return {
    workspaceId: actor.workspaceId,
    actorUserId: actor.userId,
    action: "billing.paddle_checkout_recovery",
    targetType: "paddle_checkout",
    targetId: checkout.paddleTransactionId,
    metadata: {
      environment,
      plan: checkout.plan,
      cadence: checkout.cadence,
      outcome,
      ...(terminalState ? { terminalState } : {}),
    },
  };
}

async function clearTerminalPendingCheckout(
  actor: { workspaceId: string; userId: string },
  checkout: {
    environment: "sandbox" | "production";
    plan: "pro" | "team";
    cadence: "monthly" | "yearly";
    idempotencyKey: string;
    paddleTransactionId: string;
  },
  terminalOutcome: PaddleCheckoutHistoryTerminalOutcome,
): Promise<void> {
  await db.transaction(async (transaction) => {
    const [priorCleanupFailure] = await transaction
      .select({ id: vendorWatchAdminAuditLogsTable.id })
      .from(vendorWatchAdminAuditLogsTable)
      .where(and(
        eq(vendorWatchAdminAuditLogsTable.workspaceId, actor.workspaceId),
        eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_checkout_recovery"),
        eq(vendorWatchAdminAuditLogsTable.targetType, "paddle_checkout"),
        eq(vendorWatchAdminAuditLogsTable.targetId, checkout.paddleTransactionId),
        sql`${vendorWatchAdminAuditLogsTable.metadata}->>'environment' = ${checkout.environment}`,
        sql`${vendorWatchAdminAuditLogsTable.metadata}->>'outcome' = 'cleanup_failed'`,
      ))
      .limit(1);
    await transaction
      .delete(vendorWatchPendingPaddleCheckoutsTable)
      .where(and(
        eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, actor.workspaceId),
        eq(vendorWatchPendingPaddleCheckoutsTable.environment, checkout.environment),
        eq(vendorWatchPendingPaddleCheckoutsTable.idempotencyKey, checkout.idempotencyKey),
        eq(vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId, checkout.paddleTransactionId),
      ))
      .returning({ idempotencyKey: vendorWatchPendingPaddleCheckoutsTable.idempotencyKey });

    const historyRows = [
      checkoutHistoryAuditValues(actor, checkout, checkout.environment, terminalOutcome),
      ...(priorCleanupFailure
        ? [checkoutHistoryAuditValues(
          actor,
          checkout,
          checkout.environment,
          "reconciled",
          terminalOutcome,
        )]
        : []),
    ];
    await transaction.insert(vendorWatchAdminAuditLogsTable).values(historyRows);
  });
}

function paddleApiKey(environment: "sandbox" | "production"): string | null {
  const key = environment === "production"
    ? process.env.PADDLE_LIVE_API_KEY
    : process.env.PADDLE_API_KEY;
  return key?.trim() || null;
}

function paddleWebhookSecret(environment: "sandbox" | "production"): string | null {
  const secret = environment === "production"
    ? process.env.PADDLE_LIVE_WEBHOOK_SECRET
    : process.env.PADDLE_WEBHOOK_SECRET;
  return secret?.trim() || null;
}

function paddlePriceId(
  plan: PaddlePlan,
  cadence: PaddleCadence,
  environment: "sandbox" | "production",
): string | null {
  const priceKeysByEnvironment: Record<
    "sandbox" | "production",
    Record<PaddlePlan, Record<PaddleCadence, string>>
  > = {
    sandbox: {
      pro: {
        monthly: "PADDLE_PRO_PRICE_ID",
        yearly: "PADDLE_PRO_YEARLY_PRICE_ID",
      },
      team: {
        monthly: "PADDLE_TEAM_PRICE_ID",
        yearly: "PADDLE_TEAM_YEARLY_PRICE_ID",
      },
    },
    production: {
      pro: {
        monthly: "PADDLE_LIVE_PRO_PRICE_ID",
        yearly: "PADDLE_LIVE_PRO_YEARLY_PRICE_ID",
      },
      team: {
        monthly: "PADDLE_LIVE_TEAM_PRICE_ID",
        yearly: "PADDLE_LIVE_TEAM_YEARLY_PRICE_ID",
      },
    },
  };
  const value = process.env[priceKeysByEnvironment[environment][plan][cadence]]?.trim();
  return value || null;
}

function configuredPlanForPrice(priceId: string): PaddlePlan | null {
  const environment = paddleEnvironment();
  if (!environment) return null;
  if (
    priceId === paddlePriceId("pro", "monthly", environment) ||
    priceId === paddlePriceId("pro", "yearly", environment)
  ) return "pro";
  if (
    priceId === paddlePriceId("team", "monthly", environment) ||
    priceId === paddlePriceId("team", "yearly", environment)
  ) return "team";
  return null;
}

router.get("/billing/paddle/config", setNoStore, (_request, response): void => {
  const environment = paddleEnvironment();
  const clientToken = environment === "production"
    ? process.env.VITE_PADDLE_LIVE_CLIENT_TOKEN?.trim()
    : process.env.PADDLE_SANDBOX_CLIENT_TOKEN?.trim();
  const enabled = Boolean(
    environment &&
    paddleApiKey(environment) &&
    paddleWebhookSecret(environment) &&
    clientToken?.startsWith(environment === "production" ? "live_" : "test_") &&
    (environment !== "production" || process.env.PADDLE_LIVE_BILLING_ENABLED?.trim() === "true") &&
    (["pro", "team"] as const).every((plan) =>
      (["monthly", "yearly"] as const).every((cadence) => paddlePriceId(plan, cadence, environment))),
  );
  response.json(GetPaddleCheckoutConfigResponse.parse({
    enabled,
    environment,
    clientToken: enabled ? clientToken : null,
  }));
});

router.get("/billing/paddle/summary", setNoStore, requireVendorWatchAuth, async (request, response): Promise<void> => {
  const actor = await resolveWorkspaceAdmin(request, response);
  if (!actor) return;

  const [workspace] = await db
    .select({
      id: vendorWatchWorkspacesTable.id,
      name: vendorWatchWorkspacesTable.name,
      billingOwnerWorkspaceId: vendorWatchWorkspacesTable.billingOwnerWorkspaceId,
    })
    .from(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, actor.workspaceId))
    .limit(1);
  if (!workspace) {
    response.status(404).json({ error: "The active workspace could not be found." });
    return;
  }

  const inherited = workspace.billingOwnerWorkspaceId !== null;
  const billingWorkspaceId = workspace.billingOwnerWorkspaceId ?? workspace.id;
  const [billingWorkspace] = inherited
    ? await db
      .select({ name: vendorWatchWorkspacesTable.name })
      .from(vendorWatchWorkspacesTable)
      .where(eq(vendorWatchWorkspacesTable.id, billingWorkspaceId))
      .limit(1)
    : [{ name: workspace.name }];
  if (!billingWorkspace) {
    response.status(404).json({ error: "The billing workspace could not be found." });
    return;
  }

  const [subscription] = await db
    .select({
      plan: vendorWatchSubscriptionsTable.plan,
      status: vendorWatchSubscriptionsTable.status,
      paddleCustomerId: vendorWatchSubscriptionsTable.paddleCustomerId,
      paddleSubscriptionId: vendorWatchSubscriptionsTable.paddleSubscriptionId,
      cancelAtPeriodEnd: vendorWatchSubscriptionsTable.cancelAtPeriodEnd,
      currentPeriodEndsAt: vendorWatchSubscriptionsTable.currentPeriodEndsAt,
      canceledAt: vendorWatchSubscriptionsTable.canceledAt,
    })
    .from(vendorWatchSubscriptionsTable)
    .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingWorkspaceId))
    .limit(1);
  const canManageSubscription = Boolean(
    !inherited &&
    subscription?.paddleCustomerId &&
    subscription.paddleSubscriptionId &&
    MANAGEABLE_SUBSCRIPTION_STATUSES.includes(
      subscription.status as typeof MANAGEABLE_SUBSCRIPTION_STATUSES[number],
    ),
  );
  const environment = paddleEnvironment();
  const [pendingCheckout] = !inherited && environment
    ? await db
      .select({
        reservationId: vendorWatchPendingPaddleCheckoutsTable.idempotencyKey,
        plan: vendorWatchPendingPaddleCheckoutsTable.plan,
        cadence: vendorWatchPendingPaddleCheckoutsTable.cadence,
        environment: vendorWatchPendingPaddleCheckoutsTable.environment,
      })
      .from(vendorWatchPendingPaddleCheckoutsTable)
      .where(and(
        eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, billingWorkspaceId),
        eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment),
      ))
      .limit(1)
    : [undefined];

  response.json(PaddleBillingSummary.parse({
    workspaceId: workspace.id,
    billingWorkspaceName: billingWorkspace.name,
    inherited,
    plan: subscription?.plan ?? "starter",
    status: subscription?.status ?? null,
    cancelAtPeriodEnd: subscription?.cancelAtPeriodEnd ?? false,
    currentPeriodEndsAt: subscription?.currentPeriodEndsAt?.toISOString() ?? null,
    canceledAt: subscription?.canceledAt?.toISOString() ?? null,
    canManageSubscription,
    pendingCheckout: pendingCheckout ?? null,
  }));
});

router.get(
  "/billing/paddle/checkout-history",
  setNoStore,
  requireVendorWatchAuth,
  async (request, response): Promise<void> => {
    const actor = await resolveWorkspaceAdmin(request, response);
    if (!actor) return;

    const query = ListPaddleCheckoutHistoryQueryParams.safeParse(request.query);
    if (!query.success) {
      response.status(400).json({ error: "Paddle checkout history parameters are invalid." });
      return;
    }
    if (query.data.workspaceId && query.data.workspaceId !== actor.workspaceId) {
      response.status(409).json({ error: "The active workspace changed. Confirm it and try again." });
      return;
    }

    const [workspace] = await db
      .select({ billingOwnerWorkspaceId: vendorWatchWorkspacesTable.billingOwnerWorkspaceId })
      .from(vendorWatchWorkspacesTable)
      .where(eq(vendorWatchWorkspacesTable.id, actor.workspaceId))
      .limit(1);
    if (!workspace) {
      response.status(404).json({ error: "The active workspace could not be found." });
      return;
    }
    if (workspace.billingOwnerWorkspaceId) {
      response.status(403).json({ error: "Review checkout history from its billing workspace." });
      return;
    }

    const environment = paddleEnvironment();
    if (!environment) {
      response.status(503).json({ error: "Paddle checkout history is not configured." });
      return;
    }

    const history = await db
      .select({
        id: vendorWatchAdminAuditLogsTable.id,
        transactionId: vendorWatchAdminAuditLogsTable.targetId,
        plan: sql<"pro" | "team">`${vendorWatchAdminAuditLogsTable.metadata}->>'plan'`,
        cadence: sql<"monthly" | "yearly">`${vendorWatchAdminAuditLogsTable.metadata}->>'cadence'`,
        outcome: sql<PaddleCheckoutOutcome>`${vendorWatchAdminAuditLogsTable.metadata}->>'outcome'`,
        terminalState: sql<PaddleCheckoutHistoryTerminalOutcome | null>`${vendorWatchAdminAuditLogsTable.metadata}->>'terminalState'`,
        createdAt: vendorWatchAdminAuditLogsTable.createdAt,
      })
      .from(vendorWatchAdminAuditLogsTable)
      .where(and(
        eq(vendorWatchAdminAuditLogsTable.workspaceId, actor.workspaceId),
        eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_checkout_recovery"),
        eq(vendorWatchAdminAuditLogsTable.targetType, "paddle_checkout"),
        sql`${vendorWatchAdminAuditLogsTable.metadata}->>'environment' = ${environment}`,
        sql`${vendorWatchAdminAuditLogsTable.metadata}->>'outcome' in ('canceled', 'expired', 'missing_transaction', 'cleanup_failed', 'reconciled')`,
      ))
      .orderBy(desc(vendorWatchAdminAuditLogsTable.createdAt), desc(vendorWatchAdminAuditLogsTable.id))
      .limit(PADDLE_CHECKOUT_HISTORY_LIMIT);

    response.json(ListPaddleCheckoutHistoryResponse.parse(history.map((entry) => ({
      ...entry,
      environment,
      createdAt: entry.createdAt.toISOString(),
    }))));
  },
);

function paddleApiUrl(environment: "sandbox" | "production"): string {
  return environment === "sandbox"
    ? "https://sandbox-api.paddle.com"
    : "https://api.paddle.com";
}

function approvedPaddleCheckoutUrl(
  environment: "sandbox" | "production",
  checkoutUrl: unknown,
): string | null {
  if (typeof checkoutUrl !== "string") return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(checkoutUrl);
  } catch {
    return null;
  }
  const allowedCheckoutHosts = environment === "sandbox"
    ? new Set(["sandbox-checkout.paddle.com", "sandbox-buy.paddle.com", "vendorseye.com"])
    : new Set(["checkout.paddle.com", "buy.paddle.com", "vendorseye.com"]);
  const invalidOwnPaymentLink = environment === "production" &&
    parsedUrl.hostname === "vendorseye.com" &&
    (parsedUrl.pathname !== "/checkout" ||
      !/^txn_[a-z0-9]{26}$/.test(parsedUrl.searchParams.get("_ptxn") ?? ""));
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.port ||
    !allowedCheckoutHosts.has(parsedUrl.hostname) ||
    invalidOwnPaymentLink
  ) return null;
  return parsedUrl.toString();
}

async function getPaddleTransaction(
  environment: "sandbox" | "production",
  apiKey: string,
  transactionId: string,
): Promise<Record<string, unknown> | null> {
  const response = await fetch(
    `${paddleApiUrl(environment)}/transactions/${encodeURIComponent(transactionId)}`,
    {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(PADDLE_API_TIMEOUT_MS),
    },
  );
  const payload: unknown = await response.json().catch(() => null);
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Paddle transaction lookup failed with status ${response.status}`);
  }
  if (typeof payload !== "object" || payload === null) {
    throw new Error("Paddle returned an invalid transaction response");
  }
  const data = (payload as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) {
    throw new Error("Paddle returned an invalid transaction response");
  }
  return data as Record<string, unknown>;
}

async function createPaddlePortalSessionUrl(
  environment: "sandbox" | "production",
  apiKey: string,
  customerId: string,
  subscriptionId: string,
): Promise<string> {
  const paddleResponse = await fetch(
    `${paddleApiUrl(environment)}/customers/${encodeURIComponent(customerId)}/portal-sessions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ subscription_ids: [subscriptionId] }),
      signal: AbortSignal.timeout(PADDLE_API_TIMEOUT_MS),
    },
  );
  const payload: unknown = await paddleResponse.json().catch(() => null);
  const data = typeof payload === "object" && payload !== null && "data" in payload
    ? (payload as { data?: unknown }).data
    : null;
  const subscriptionUrls = typeof data === "object" && data !== null &&
    "urls" in data && typeof (data as { urls?: unknown }).urls === "object" &&
    (data as { urls?: object }).urls !== null
    ? (data as { urls: { subscriptions?: unknown } }).urls.subscriptions
    : null;
  const managementUrl = Array.isArray(subscriptionUrls)
    ? subscriptionUrls.find((entry) =>
        typeof entry === "object" && entry !== null &&
        (entry as { id?: unknown }).id === subscriptionId
      )
    : null;
  const portalUrl = typeof managementUrl === "object" && managementUrl !== null
    ? (managementUrl as { view_subscription?: unknown }).view_subscription
    : null;
  if (!paddleResponse.ok || typeof portalUrl !== "string") {
    throw new Error("Paddle could not open billing management. Please try again.");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(portalUrl);
  } catch {
    throw new Error("Paddle returned an invalid billing link.");
  }
  const allowedPortalHosts = environment === "production"
    ? new Set(["customer-portal.paddle.com"])
    : new Set(["sandbox-customer-portal.paddle.com"]);
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    !allowedPortalHosts.has(parsedUrl.hostname)
  ) {
    throw new Error("Paddle returned an unexpected billing link.");
  }
  return parsedUrl.toString();
}

async function createOrJoinPaddlePortalSession(
  operationKey: string,
  environment: "sandbox" | "production",
  apiKey: string,
  customerId: string,
  subscriptionId: string,
): Promise<string> {
  const client = await pool.connect();
  const channel = `paddle_portal_${createHash("sha256").update(operationKey).digest("hex").slice(0, 48)}`;
  let sharedResult: string | null = null;
  let lockAcquired = false;
  const onNotification = (notification: { channel: string; payload?: string }) => {
    if (notification.channel === channel && notification.payload) {
      sharedResult = notification.payload;
    }
  };
  client.on("notification", onNotification);

  try {
    // LISTEN must be active before waiting for the lock, so a fast leader cannot
    // publish its result before another API process is able to receive it.
    await client.query(`LISTEN ${channel}`);
    await client.query(
      "SELECT pg_advisory_lock(hashtextextended($1, 0::bigint))",
      [operationKey],
    );
    lockAcquired = true;

    if (sharedResult !== null) {
      const result = JSON.parse(sharedResult) as { ok?: unknown; portalUrl?: unknown; error?: unknown };
      if (result.ok === true && typeof result.portalUrl === "string") return result.portalUrl;
      throw new Error(typeof result.error === "string"
        ? result.error
        : "Paddle could not open billing management. Please try again.");
    }

    let portalUrl: string;
    try {
      portalUrl = await createPaddlePortalSessionUrl(
        environment,
        apiKey,
        customerId,
        subscriptionId,
      );
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : "Paddle could not open billing management. Please try again.";
      try {
        await client.query("SELECT pg_notify($1, $2)", [
          channel,
          JSON.stringify({ ok: false, error: message.slice(0, 1_000) }),
        ]);
      } catch {
        // Waiters will take over if the leader cannot publish its failure.
      }
      throw error;
    }

    // NOTIFY is transient: it lets only currently listening requests share the
    // URL. Nothing is written to a table or retained after these requests end.
    await client.query("SELECT pg_notify($1, $2)", [
      channel,
      JSON.stringify({ ok: true, portalUrl }),
    ]);
    return portalUrl;
  } finally {
    client.off("notification", onNotification);
    if (lockAcquired) {
      try {
        await client.query(
          "SELECT pg_advisory_unlock(hashtextextended($1, 0::bigint))",
          [operationKey],
        );
      } catch {
        // Releasing the pooled client below also releases session locks.
      }
    }
    try {
      await client.query(`UNLISTEN ${channel}`);
    } catch {
      // The connection will be discarded by pg if it is no longer usable.
    }
    client.release();
  }
}

async function resolveWorkspaceAdmin(
  request: Request,
  response: Response,
): Promise<{ workspaceId: string; userId: string } | null> {
  const user = request.vendorWatchUser;
  if (!user?.workspaceId || !user.id || user.id === "vendor-watch-api-client") {
    response.status(403).json({ error: "An active workspace administrator session is required." });
    return null;
  }
  const [member] = await db
    .select({ role: vendorWatchMembersTable.role })
    .from(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.workspaceId, user.workspaceId),
      eq(vendorWatchMembersTable.userId, user.id),
      eq(vendorWatchMembersTable.status, "active"),
    ))
    .limit(1);
  if (!member || member.role !== "admin") {
    response.status(403).json({ error: "Only an active workspace administrator can manage billing." });
    return null;
  }
  return { workspaceId: user.workspaceId, userId: user.id };
}

router.post("/billing/paddle/checkout", setNoStore, requireVendorWatchAuth, async (request, response): Promise<void> => {
  const actor = await resolveWorkspaceAdmin(request, response);
  if (!actor) return;
  const body = CreatePaddleCheckoutBody.safeParse(request.body);
  if (!body.success) {
    response.status(400).json({ error: "Choose a valid paid plan." });
    return;
  }
  const environment = paddleEnvironment();
  const apiKey = environment ? paddleApiKey(environment) : null;
  const priceId = environment ? paddlePriceId(body.data.plan, body.data.cadence, environment) : null;
  if (!environment || !apiKey || !priceId) {
    response.status(503).json({ error: "Paddle checkout is not configured." });
    return;
  }
  if (
    environment === "production" &&
    process.env.PADDLE_LIVE_BILLING_ENABLED?.trim() !== "true"
  ) {
    response.status(503).json({ error: "Live billing is still gated." });
    return;
  }

  const [workspace] = await db
    .select({ billingOwnerWorkspaceId: vendorWatchWorkspacesTable.billingOwnerWorkspaceId })
    .from(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, actor.workspaceId))
    .limit(1);
  if (workspace?.billingOwnerWorkspaceId) {
    response.status(409).json({ error: "Manage this plan from its billing workspace." });
    return;
  }

  const lock = await pool.connect();
  const operationKey = `vendor-watch:paddle-checkout:${environment}:${actor.workspaceId}`;
  let lockAcquired = false;
  try {
    await lock.query("SELECT pg_advisory_lock(hashtextextended($1, 0::bigint))", [operationKey]);
    lockAcquired = true;

    const [existingSubscription] = await db
      .select({ status: vendorWatchSubscriptionsTable.status })
      .from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, actor.workspaceId))
      .limit(1);
    if (
      existingSubscription &&
      ["active", "trialing", "past_due", "paused"].includes(existingSubscription.status)
    ) {
      response.status(409).json({ error: "This workspace already has a paid subscription." });
      return;
    }

    let pendingCheckout: typeof vendorWatchPendingPaddleCheckoutsTable.$inferSelect | undefined;
    [pendingCheckout] = await db
      .select()
      .from(vendorWatchPendingPaddleCheckoutsTable)
      .where(and(
        eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, actor.workspaceId),
        eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment),
      ))
      .limit(1);

    if (pendingCheckout?.paddleTransactionId) {
      const paddleTransaction = await getPaddleTransaction(
        environment,
        apiKey,
        pendingCheckout.paddleTransactionId,
      );
      const reservationConditions = and(
        eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, actor.workspaceId),
        eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment),
        eq(vendorWatchPendingPaddleCheckoutsTable.idempotencyKey, pendingCheckout.idempotencyKey),
        eq(vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId, pendingCheckout.paddleTransactionId),
      );
      const [currentReservation] = await db
        .select({ idempotencyKey: vendorWatchPendingPaddleCheckoutsTable.idempotencyKey })
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(reservationConditions)
        .limit(1);
      if (!currentReservation) {
        response.status(409).json({
          error: "A different checkout is now pending. Refresh and try again.",
        });
        return;
      }
      const transactionStatus = stringField(paddleTransaction?.status);
      const providerExpiry = dateField(paddleTransaction?.expires_at);
      const isExpired = Boolean(
        providerExpiry && providerExpiry.getTime() <= Date.now(),
      );
      if (!paddleTransaction || transactionStatus === "canceled" || transactionStatus === "expired" || isExpired) {
        const [deletedReservation] = await db.delete(vendorWatchPendingPaddleCheckoutsTable)
          .where(reservationConditions)
          .returning({ idempotencyKey: vendorWatchPendingPaddleCheckoutsTable.idempotencyKey });
        if (!deletedReservation) {
          response.status(409).json({
            error: "A different checkout is now pending. Refresh and try again.",
          });
          return;
        }
        pendingCheckout = undefined;
      } else if (
        transactionStatus === "completed" ||
        transactionStatus === "billed" ||
        transactionStatus === "paid"
      ) {
        response.status(409).json({
          error: "A purchase is being confirmed for this workspace. Try again after billing updates.",
        });
        return;
      } else {
        const paddleCheckout = typeof paddleTransaction.checkout === "object" &&
          paddleTransaction.checkout !== null
          ? paddleTransaction.checkout as Record<string, unknown>
          : null;
        const refreshedUrl = approvedPaddleCheckoutUrl(environment, paddleCheckout?.url);
        if (refreshedUrl) {
          const [refreshedReservation] = await db.update(vendorWatchPendingPaddleCheckoutsTable)
            .set({
              checkoutUrl: refreshedUrl,
              expiresAt: providerExpiry,
              updatedAt: new Date(),
            })
            .where(reservationConditions)
            .returning();
          if (!refreshedReservation) {
            response.status(409).json({
              error: "A different checkout is now pending. Refresh and try again.",
            });
            return;
          }
          pendingCheckout = refreshedReservation;
        }
      }
    }

    if (
      pendingCheckout &&
      (pendingCheckout.plan !== body.data.plan ||
        pendingCheckout.cadence !== body.data.cadence ||
        pendingCheckout.priceId !== priceId)
    ) {
      response.status(409).json({
        error: "A checkout for another plan is still pending. Finish or cancel it before choosing a different plan.",
      });
      return;
    }

    if (pendingCheckout?.checkoutUrl) {
      response.json(CreatePaddleCheckoutResponse.parse({ checkoutUrl: pendingCheckout.checkoutUrl }));
      return;
    }

    if (!pendingCheckout) {
      [pendingCheckout] = await db.insert(vendorWatchPendingPaddleCheckoutsTable)
        .values({
          workspaceId: actor.workspaceId,
          environment,
          plan: body.data.plan,
          cadence: body.data.cadence,
          priceId,
          idempotencyKey: randomUUID(),
        })
        .onConflictDoNothing()
        .returning();
      if (!pendingCheckout) {
        response.status(409).json({ error: "A checkout is already starting for this workspace." });
        return;
      }
    }

    const paddleResponse = await fetch(`${paddleApiUrl(environment)}/transactions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": pendingCheckout.idempotencyKey,
      },
      body: JSON.stringify({
        items: [{ price_id: pendingCheckout.priceId, quantity: 1 }],
        ...(environment === "production" ? {
          checkout: { url: "https://vendorseye.com/checkout" },
        } : {}),
        custom_data: {
          vendorWatchWorkspaceId: actor.workspaceId,
          vendorWatchAdminUserId: actor.userId,
          vendorWatchCheckoutIdempotencyKey: pendingCheckout.idempotencyKey,
        },
      }),
      signal: AbortSignal.timeout(PADDLE_API_TIMEOUT_MS),
    });
    const payload: unknown = await paddleResponse.json().catch(() => null);
    const transactionData = typeof payload === "object" && payload !== null
      ? (payload as { data?: unknown }).data
      : undefined;
    const data = typeof transactionData === "object" && transactionData !== null
      ? transactionData as Record<string, unknown>
      : null;
    const paddleTransactionId = stringField(data?.id);
    if (!paddleResponse.ok || !paddleTransactionId || !data) {
      request.log.warn({ statusCode: paddleResponse.status }, "Paddle did not create a checkout link");
      response.status(502).json({ error: "Paddle could not start checkout. Please try again." });
      return;
    }
    const expiresAt = dateField(data.expires_at);
    await db.update(vendorWatchPendingPaddleCheckoutsTable)
      .set({ paddleTransactionId, expiresAt, updatedAt: new Date() })
      .where(and(
        eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, actor.workspaceId),
        eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment),
        eq(vendorWatchPendingPaddleCheckoutsTable.idempotencyKey, pendingCheckout.idempotencyKey),
      ));
    const checkout = typeof data.checkout === "object" && data.checkout !== null
      ? data.checkout as Record<string, unknown>
      : null;
    const checkoutUrl = approvedPaddleCheckoutUrl(environment, checkout?.url);
    if (!checkoutUrl) {
      let hostname: string | null = null;
      if (typeof checkout?.url === "string") {
        try {
          hostname = new URL(checkout.url).hostname;
        } catch {}
      }
      request.log.warn({ hostname }, "Paddle returned an unexpected checkout link");
      response.status(502).json({ error: "Paddle returned an unexpected checkout link." });
      return;
    }
    await db.update(vendorWatchPendingPaddleCheckoutsTable)
      .set({ checkoutUrl, updatedAt: new Date() })
      .where(and(
        eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, actor.workspaceId),
        eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment),
        eq(vendorWatchPendingPaddleCheckoutsTable.idempotencyKey, pendingCheckout.idempotencyKey),
      ));
    response.json(CreatePaddleCheckoutResponse.parse({ checkoutUrl }));
  } catch (error) {
    request.log.error({ err: error }, "Could not create Paddle checkout");
    response.status(502).json({ error: "Paddle could not start checkout. Please try again." });
  } finally {
    try {
      if (lockAcquired) {
        await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 0::bigint))", [operationKey]);
      }
    } finally {
      lock.release();
    }
  }
});

router.post(
  "/billing/paddle/pending-checkout/cancel",
  setNoStore,
  requireVendorWatchAuth,
  async (request, response): Promise<void> => {
    const actor = await resolveWorkspaceAdmin(request, response);
    if (!actor) return;

    const parsedBody = PaddlePendingCheckoutCancellationInput.safeParse(request.body);
    if (!parsedBody.success) {
      response.status(422).json({ error: parsedBody.error.message });
      return;
    }

    const environment = paddleEnvironment();
    const apiKey = environment ? paddleApiKey(environment) : null;
    if (!environment || !apiKey) {
      response.status(503).json({ error: "Paddle checkout cancellation is not configured." });
      return;
    }

    const [workspace] = await db
      .select({ billingOwnerWorkspaceId: vendorWatchWorkspacesTable.billingOwnerWorkspaceId })
      .from(vendorWatchWorkspacesTable)
      .where(eq(vendorWatchWorkspacesTable.id, actor.workspaceId))
      .limit(1);
    if (!workspace) {
      response.status(404).json({ error: "The active workspace could not be found." });
      return;
    }
    if (workspace.billingOwnerWorkspaceId) {
      response.status(403).json({ error: "Cancel this checkout from its billing workspace." });
      return;
    }

    const lock = await pool.connect();
    const operationKey = `vendor-watch:paddle-checkout:${environment}:${actor.workspaceId}`;
    let lockAcquired = false;
    let paddleConfirmedTerminalState: "canceled" | "expired" | "missing" | null = null;
    let pendingCheckout: typeof vendorWatchPendingPaddleCheckoutsTable.$inferSelect | undefined;
    let pendingCheckoutForHistory: {
      environment: "sandbox" | "production";
      plan: "pro" | "team";
      cadence: "monthly" | "yearly";
      idempotencyKey: string;
      paddleTransactionId: string;
    } | undefined;
    try {
      await lock.query("SELECT pg_advisory_lock(hashtextextended($1, 0::bigint))", [operationKey]);
      lockAcquired = true;

      [pendingCheckout] = await db
        .select()
        .from(vendorWatchPendingPaddleCheckoutsTable)
        .where(and(
          eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, actor.workspaceId),
          eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment),
        ))
        .limit(1);
      if (!pendingCheckout) {
        response.status(404).json({ error: "No pending checkout exists for this billing environment." });
        return;
      }
      if (pendingCheckout.idempotencyKey !== parsedBody.data.reservationId) {
        response.status(409).json({
          error: "The pending checkout changed after confirmation. Refresh billing details before trying again.",
        });
        return;
      }
      if (!pendingCheckout.paddleTransactionId) {
        response.status(409).json({ error: "The checkout is still starting. Refresh billing details and try again." });
        return;
      }
      pendingCheckoutForHistory = {
        environment: pendingCheckout.environment,
        plan: pendingCheckout.plan,
        cadence: pendingCheckout.cadence,
        idempotencyKey: pendingCheckout.idempotencyKey,
        paddleTransactionId: pendingCheckout.paddleTransactionId,
      };

      const paddleTransaction = await getPaddleTransaction(
        environment,
        apiKey,
        pendingCheckout.paddleTransactionId,
      );
      const transactionStatus = stringField(paddleTransaction?.status);
      const providerExpiry = dateField(paddleTransaction?.expires_at);
      if (["completed", "billed", "paid"].includes(transactionStatus ?? "")) {
        response.status(409).json({
          error: "This checkout is already being confirmed by Paddle and cannot be canceled.",
        });
        return;
      }
      paddleConfirmedTerminalState = !paddleTransaction
        ? "missing"
        : transactionStatus === "canceled" || transactionStatus === "expired"
          ? transactionStatus
          : null;
      if (paddleConfirmedTerminalState !== null) {
        const terminalOutcome = paddleConfirmedTerminalState === "missing"
          ? "missing_transaction"
          : paddleConfirmedTerminalState;
        await clearTerminalPendingCheckout(actor, pendingCheckoutForHistory, terminalOutcome);
        response.json(PaddlePendingCheckoutCancellationResponse.parse({ cancelled: true }));
        return;
      }
      if (providerExpiry && providerExpiry.getTime() <= Date.now()) {
        paddleConfirmedTerminalState = "expired";
        await clearTerminalPendingCheckout(actor, pendingCheckoutForHistory, "expired");
        response.json(PaddlePendingCheckoutCancellationResponse.parse({ cancelled: true }));
        return;
      }
      if (transactionStatus !== "ready") {
        response.status(409).json({
          error: "Paddle has not confirmed this checkout can be canceled. Refresh billing details and try again.",
        });
        return;
      }

      const paddleResponse = await fetch(
        `${paddleApiUrl(environment)}/transactions/${encodeURIComponent(pendingCheckout.paddleTransactionId)}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ status: "canceled" }),
          signal: AbortSignal.timeout(PADDLE_API_TIMEOUT_MS),
        },
      );
      const payload: unknown = await paddleResponse.json().catch(() => null);
      const transactionData = typeof payload === "object" && payload !== null
        ? (payload as { data?: unknown }).data
        : null;
      const canceledTransaction = typeof transactionData === "object" && transactionData !== null
        ? transactionData as Record<string, unknown>
        : null;
      if (
        !paddleResponse.ok ||
        canceledTransaction?.id !== pendingCheckout.paddleTransactionId ||
        canceledTransaction?.status !== "canceled"
      ) {
        request.log.warn(
          { statusCode: paddleResponse.status },
          "Paddle did not confirm pending checkout cancellation",
        );
        response.status(502).json({
          error: "Paddle has not confirmed cancellation. The pending checkout is still reserved; try again.",
        });
        return;
      }

      paddleConfirmedTerminalState = "canceled";
      await clearTerminalPendingCheckout(actor, pendingCheckoutForHistory, "canceled");
      response.json(PaddlePendingCheckoutCancellationResponse.parse({ cancelled: true }));
    } catch (error) {
      request.log.error({ err: error }, "Could not cancel pending Paddle checkout");
      if (paddleConfirmedTerminalState) {
        if (pendingCheckoutForHistory) {
          const terminalOutcome = paddleConfirmedTerminalState === "missing"
            ? "missing_transaction"
            : paddleConfirmedTerminalState;
          try {
            await db.insert(vendorWatchAdminAuditLogsTable).values([
              checkoutHistoryAuditValues(
                actor,
                pendingCheckoutForHistory,
                environment,
                terminalOutcome,
              ),
              checkoutHistoryAuditValues(
                actor,
                pendingCheckoutForHistory,
                environment,
                "cleanup_failed",
                terminalOutcome,
              ),
            ]);
          } catch (historyError) {
            request.log.error(
              { err: historyError, workspaceId: actor.workspaceId },
              "Could not record Paddle checkout cleanup failure history",
            );
          }
        }
        const terminalStateMessage = paddleConfirmedTerminalState === "canceled"
          ? "Paddle canceled the checkout"
          : paddleConfirmedTerminalState === "expired"
            ? "Paddle confirmed the checkout expired"
            : "Paddle confirmed the checkout no longer exists";
        response.status(500).json({
          error: `${terminalStateMessage}, but its local reservation could not be cleared. The checkout is no longer payable. Try again to reconcile the local reservation before choosing another plan.`,
        });
        return;
      }
      response.status(502).json({
        error: "Paddle could not confirm checkout cancellation. The pending checkout is still reserved; try again.",
      });
    } finally {
      try {
        if (lockAcquired) {
          await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 0::bigint))", [operationKey]);
        }
      } finally {
        lock.release();
      }
    }
  },
);

router.post("/billing/paddle/portal-session", setNoStore, requireVendorWatchAuth, async (request, response): Promise<void> => {
  const actor = await resolveWorkspaceAdmin(request, response);
  if (!actor) return;

  const [workspace] = await db
    .select({ billingOwnerWorkspaceId: vendorWatchWorkspacesTable.billingOwnerWorkspaceId })
    .from(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, actor.workspaceId))
    .limit(1);
  if (!workspace) {
    response.status(404).json({ error: "The active workspace could not be found." });
    return;
  }
  if (workspace.billingOwnerWorkspaceId) {
    response.status(403).json({ error: "Manage this subscription from its billing workspace." });
    return;
  }

  const [subscription] = await db
    .select({
      status: vendorWatchSubscriptionsTable.status,
      paddleCustomerId: vendorWatchSubscriptionsTable.paddleCustomerId,
      paddleSubscriptionId: vendorWatchSubscriptionsTable.paddleSubscriptionId,
    })
    .from(vendorWatchSubscriptionsTable)
    .where(eq(vendorWatchSubscriptionsTable.workspaceId, actor.workspaceId))
    .limit(1);
  if (
    !subscription ||
    !subscription.paddleCustomerId ||
    !subscription.paddleSubscriptionId ||
    !["active", "trialing", "past_due", "paused"].includes(subscription.status)
  ) {
    response.status(409).json({ error: "This workspace does not have a paid subscription to manage." });
    return;
  }

  const environment = paddleEnvironment();
  const apiKey = environment ? paddleApiKey(environment) : null;
  if (!environment || !apiKey) {
    response.status(503).json({ error: "Paddle billing management is not configured." });
    return;
  }
  const portalSessionKey = `${environment}:${actor.workspaceId}:${subscription.paddleCustomerId}:${subscription.paddleSubscriptionId}`;
  let portalSessionPromise = inFlightPaddlePortalSessions.get(portalSessionKey);
  if (!portalSessionPromise) {
    portalSessionPromise = createOrJoinPaddlePortalSession(
      portalSessionKey,
      environment,
      apiKey,
      subscription.paddleCustomerId,
      subscription.paddleSubscriptionId,
    );
    inFlightPaddlePortalSessions.set(portalSessionKey, portalSessionPromise);
  }

  try {
    const portalUrl = await portalSessionPromise;
    response.json(CreatePaddlePortalSessionResponse.parse({ portalUrl }));
  } catch (error) {
    request.log.error({ err: error }, "Could not create Paddle customer portal session");
    response.status(502).json({
      error: error instanceof Error
        ? error.message
        : "Paddle could not open billing management. Please try again.",
    });
  } finally {
    if (inFlightPaddlePortalSessions.get(portalSessionKey) === portalSessionPromise) {
      inFlightPaddlePortalSessions.delete(portalSessionKey);
    }
  }
});

async function verifyPaddleSignature(
  rawBody: Buffer,
  signature: string,
  secret: string,
  apiKey: string,
  environment: "sandbox" | "production",
): Promise<boolean> {
  try {
    const paddle = new Paddle(apiKey, {
      environment: environment === "sandbox" ? Environment.sandbox : Environment.production,
    });
    await paddle.webhooks.unmarshal(rawBody.toString("utf8"), secret, signature);
    return true;
  } catch {
    return false;
  }
}

function parsePaddleEvent(value: unknown): PaddleEvent | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.event_id !== "string" ||
    candidate.event_id.length === 0 ||
    candidate.event_id.length > 255 ||
    typeof candidate.event_type !== "string" ||
    typeof candidate.occurred_at !== "string" ||
    !Number.isFinite(Date.parse(candidate.occurred_at)) ||
    typeof candidate.data !== "object" ||
    candidate.data === null ||
    Array.isArray(candidate.data)
  ) {
    return null;
  }
  return {
    event_id: candidate.event_id,
    event_type: candidate.event_type,
    occurred_at: candidate.occurred_at,
    data: candidate.data as Record<string, unknown>,
  };
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function dateField(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function paddleSubscriptionStatus(value: unknown, eventType: string): PaddleSubscriptionStatus {
  if (eventType === "subscription.canceled") return "canceled";
  switch (value) {
    case "active":
    case "trialing":
    case "past_due":
    case "paused":
    case "canceled":
      return value;
    default:
      return "paused";
  }
}

function paddleCustomWorkspaceId(data: Record<string, unknown>): string | null {
  const customData = data.custom_data;
  if (typeof customData !== "object" || customData === null || Array.isArray(customData)) return null;
  return stringField((customData as Record<string, unknown>).vendorWatchWorkspaceId);
}

function paddleCustomCheckoutIdempotencyKey(data: Record<string, unknown>): string | null {
  const customData = data.custom_data;
  if (typeof customData !== "object" || customData === null || Array.isArray(customData)) return null;
  return stringField((customData as Record<string, unknown>).vendorWatchCheckoutIdempotencyKey);
}

function paddleSubscriptionPriceId(data: Record<string, unknown>): string | null {
  if (!Array.isArray(data.items)) return null;
  for (const item of data.items) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.price_id === "string") return entry.price_id;
    if (typeof entry.price === "object" && entry.price !== null && !Array.isArray(entry.price)) {
      const id = (entry.price as Record<string, unknown>).id;
      if (typeof id === "string") return id;
    }
  }
  return null;
}

function scheduledToCancel(data: Record<string, unknown>): boolean {
  const scheduledChange = data.scheduled_change;
  return typeof scheduledChange === "object" &&
    scheduledChange !== null &&
    !Array.isArray(scheduledChange) &&
    (scheduledChange as Record<string, unknown>).action === "cancel";
}

function paddleEventDataSnapshot(data: Record<string, unknown>): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const key of ["id", "customer_id", "status"] as const) {
    const value = stringField(data[key]);
    if (value) snapshot[key] = value;
  }
  const canceledAt = stringField(data.canceled_at);
  if (canceledAt && dateField(canceledAt)) snapshot.canceled_at = canceledAt;

  const workspaceId = paddleCustomWorkspaceId(data);
  const checkoutIdempotencyKey = paddleCustomCheckoutIdempotencyKey(data);
  if (workspaceId || checkoutIdempotencyKey) {
    snapshot.custom_data = {
      ...(workspaceId ? { vendorWatchWorkspaceId: workspaceId } : {}),
      ...(checkoutIdempotencyKey
        ? { vendorWatchCheckoutIdempotencyKey: checkoutIdempotencyKey }
        : {}),
    };
  }
  const priceId = paddleSubscriptionPriceId(data);
  if (priceId) snapshot.items = [{ price_id: priceId }];

  const period = data.current_billing_period;
  if (typeof period === "object" && period !== null && !Array.isArray(period)) {
    const value = period as Record<string, unknown>;
    const startsAt = stringField(value.starts_at);
    const endsAt = stringField(value.ends_at);
    if (startsAt || endsAt) {
      snapshot.current_billing_period = {
        ...(startsAt && dateField(startsAt) ? { starts_at: startsAt } : {}),
        ...(endsAt && dateField(endsAt) ? { ends_at: endsAt } : {}),
      };
    }
  }
  if (scheduledToCancel(data)) snapshot.scheduled_change = { action: "cancel" };
  return snapshot;
}

async function fetchPaddleSubscriptionHistory(
  environment: "sandbox" | "production",
  apiKey: string,
  customerId: string,
  workspaceId: string,
): Promise<PaddleSubscriptionHistory> {
  const subscriptions: PaddleSubscriptionHistoryEntry[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < 100; page++) {
    const url = new URL(`${paddleApiUrl(environment)}/subscriptions`);
    url.searchParams.set("customer_id", customerId);
    url.searchParams.set("per_page", "100");
    if (cursor) url.searchParams.set("after", cursor);

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(PADDLE_API_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Paddle subscription history request failed with status ${response.status}`);
    }

    const payload: unknown = await response.json();
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new Error("Paddle returned an invalid subscription history response");
    }
    const result = payload as Record<string, unknown>;
    if (!Array.isArray(result.data)) {
      throw new Error("Paddle returned an invalid subscription history page");
    }

    for (const rawEntry of result.data) {
      if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
        throw new Error("Paddle returned an invalid subscription history record");
      }
      const entry = rawEntry as Record<string, unknown>;
      const id = stringField(entry.id);
      const entryCustomerId = stringField(entry.customer_id);
      const createdAt = dateField(entry.created_at);
      if (!id || !entryCustomerId || !createdAt || typeof entry.status !== "string") {
        throw new Error("Paddle returned an incomplete subscription history record");
      }
      if (entryCustomerId !== customerId) {
        // A history response containing another customer's subscription cannot establish
        // ownership for this workspace. Discard the whole response rather than failing the
        // webhook or trusting any other records from a mixed-customer result.
        return { workspaceId, customerId, subscriptions: [] };
      }
      subscriptions.push({ id, customerId: entryCustomerId, status: entry.status, createdAt });
    }

    const meta = result.meta;
    const pagination = typeof meta === "object" && meta !== null && !Array.isArray(meta)
      ? (meta as Record<string, unknown>).pagination
      : null;
    if (
      typeof pagination !== "object" ||
      pagination === null ||
      Array.isArray(pagination) ||
      typeof (pagination as Record<string, unknown>).has_more !== "boolean"
    ) {
      throw new Error("Paddle returned invalid subscription history pagination metadata");
    }
    const hasMore = (pagination as Record<string, unknown>).has_more as boolean;
    if (!hasMore) return { workspaceId, customerId, subscriptions };

    const lastEntry = subscriptions[subscriptions.length - 1];
    if (!lastEntry || seenCursors.has(lastEntry.id)) {
      throw new Error("Paddle subscription history pagination did not advance");
    }
    seenCursors.add(lastEntry.id);
    cursor = lastEntry.id;
  }

  throw new Error("Paddle subscription history exceeded the safe pagination limit");
}

async function applyPaddleEvent(
  event: PaddleEvent,
  recoveryActor?: { workspaceId: string; userId: string },
): Promise<"applied" | "ignored" | "duplicate"> {
  const occurredAt = new Date(event.occurred_at);
  const scanCoverageReductionNotices: Array<{
    workspaceId: string;
    eventId: string;
    providers: Array<{ id: number; name: string }>;
    effectiveAt: Date;
  }> = [];
  let paddleHistory: PaddleSubscriptionHistory | null = null;
  const isSubscriptionEvent = event.event_type.startsWith("subscription.");
  const eventSubscriptionId = isSubscriptionEvent ? stringField(event.data.id) : null;
  if (eventSubscriptionId) {
    const [knownSubscription] = await db
      .select()
      .from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.paddleSubscriptionId, eventSubscriptionId))
      .limit(1);
    const eventPriceId = paddleSubscriptionPriceId(event.data);
    const hasConfiguredEventPrice = eventPriceId !== null &&
      configuredPlanForPrice(eventPriceId) !== null;
    const eventCustomerId = stringField(event.data.customer_id);
    let workspaceId = paddleCustomWorkspaceId(event.data);
    if (!workspaceId && eventCustomerId) {
      const [subscriptionByCustomer] = await db
        .select({ workspaceId: vendorWatchSubscriptionsTable.workspaceId })
        .from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.paddleCustomerId, eventCustomerId))
        .limit(1);
      workspaceId = subscriptionByCustomer?.workspaceId ?? null;
    }
    if (!knownSubscription && workspaceId && hasConfiguredEventPrice) {
      const [currentSubscription] = await db
        .select()
        .from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId))
        .limit(1);
      if (
        currentSubscription &&
        currentSubscription.paddleSubscriptionId !== eventSubscriptionId &&
        !currentSubscription.retiredPaddleSubscriptionIds.includes(eventSubscriptionId)
      ) {
        const environment = paddleEnvironment();
        const apiKey = environment ? paddleApiKey(environment) : null;
        if (
          environment &&
          apiKey &&
          currentSubscription.paddleCustomerId &&
          eventCustomerId === currentSubscription.paddleCustomerId
        ) {
          paddleHistory = await fetchPaddleSubscriptionHistory(
            environment,
            apiKey,
            currentSubscription.paddleCustomerId,
            workspaceId,
          );
        } else {
          // Without a verified customer identity, an unknown ID cannot safely change access.
          paddleHistory = { workspaceId, customerId: "", subscriptions: [] };
        }
      }
    }
  }

  const outcome = await db.transaction(async (transaction) => {
    let recoveryAuditId: number | null = null;
    const finishRecovery = async (
      result: "applied" | "ignored" | "duplicate",
    ): Promise<"applied" | "ignored" | "duplicate"> => {
      if (recoveryAuditId !== null) {
        const [finalizedAudit] = await transaction
          .update(vendorWatchAdminAuditLogsTable)
          .set({
            metadata: {
              eventType: event.event_type,
              priceId: paddleSubscriptionPriceId(event.data),
              outcome: result === "applied" ? "applied" : "superseded",
            },
          })
          .where(eq(vendorWatchAdminAuditLogsTable.id, recoveryAuditId))
          .returning({ id: vendorWatchAdminAuditLogsTable.id });
        if (!finalizedAudit) {
          throw new Error("Paddle recovery audit record could not be finalized.");
        }
      }
      return result;
    };

    if (recoveryActor) {
      const [storedEvent] = await transaction
        .select()
        .from(vendorWatchPaddleEventsTable)
        .where(eq(vendorWatchPaddleEventsTable.eventId, event.event_id))
        .limit(1)
        .for("update");
      const priceId = paddleSubscriptionPriceId(event.data);
      if (
        !storedEvent ||
        storedEvent.disposition !== "ignored" ||
        storedEvent.ignoreReason !== "unconfigured_price" ||
        !storedEvent.eventData ||
        !priceId ||
        !configuredPlanForPrice(priceId)
      ) return finishRecovery("duplicate");

      const customWorkspaceId = paddleCustomWorkspaceId(event.data);
      const customerId = stringField(event.data.customer_id);
      let eventWorkspaceId = customWorkspaceId;
      if (!eventWorkspaceId && customerId) {
        const [customerSubscription] = await transaction
          .select({ workspaceId: vendorWatchSubscriptionsTable.workspaceId })
          .from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.paddleCustomerId, customerId))
          .limit(1);
        eventWorkspaceId = customerSubscription?.workspaceId ?? null;
      }
      if (eventWorkspaceId !== recoveryActor.workspaceId) {
        return finishRecovery("duplicate");
      }

      const [auditLog] = await transaction.insert(vendorWatchAdminAuditLogsTable).values({
          workspaceId: recoveryActor.workspaceId,
          actorUserId: recoveryActor.userId,
          action: "billing.paddle_event_recovery",
          targetType: "paddle_event",
          targetId: event.event_id,
          metadata: { eventType: event.event_type, priceId, outcome: "processing" },
        })
        .returning({ id: vendorWatchAdminAuditLogsTable.id });
      recoveryAuditId = auditLog?.id ?? null;
      if (recoveryAuditId === null) {
        throw new Error("Paddle recovery audit record could not be created.");
      }
      await transaction
        .update(vendorWatchPaddleEventsTable)
        .set({ ignoreReason: null, processedAt: new Date() })
        .where(eq(vendorWatchPaddleEventsTable.eventId, event.event_id));
    } else {
      const [insertedEvent] = await transaction
        .insert(vendorWatchPaddleEventsTable)
        .values({
          eventId: event.event_id,
          eventType: event.event_type,
          occurredAt,
          disposition: "ignored",
          eventData: paddleEventDataSnapshot(event.data),
        })
        .onConflictDoNothing()
        .returning({ eventId: vendorWatchPaddleEventsTable.eventId });
      if (!insertedEvent) return "duplicate";
    }

    const subscriptionEvent = event.event_type.startsWith("subscription.");
    const transactionEvent = event.event_type.startsWith("transaction.") ||
      event.event_type === "adjustment.created" ||
      event.event_type === "adjustment.updated";
    if (!subscriptionEvent && !transactionEvent) return finishRecovery("ignored");

    const transactionId = transactionEvent ? stringField(event.data.id) : null;
    const transactionStatus = transactionEvent ? stringField(event.data.status) : null;
    const environment = paddleEnvironment();
    if (
      transactionId &&
      environment &&
      (transactionStatus === "canceled" || transactionStatus === "expired")
    ) {
      await transaction.delete(vendorWatchPendingPaddleCheckoutsTable)
        .where(and(
          eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment),
          eq(vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId, transactionId),
        ));
    }

    const checkoutIdempotencyKey = transactionEvent &&
        event.event_type === "transaction.completed" &&
        transactionId &&
        stringField(event.data.subscription_id)
      ? paddleCustomCheckoutIdempotencyKey(event.data)
      : null;
    const checkoutWorkspaceId = checkoutIdempotencyKey
      ? paddleCustomWorkspaceId(event.data)
      : null;
    const checkoutPriceId = checkoutIdempotencyKey
      ? paddleSubscriptionPriceId(event.data)
      : null;
    if (
      transactionId &&
      environment &&
      checkoutIdempotencyKey &&
      checkoutWorkspaceId &&
      checkoutPriceId &&
      configuredPlanForPrice(checkoutPriceId)
    ) {
      await transaction
        .update(vendorWatchPendingPaddleCheckoutsTable)
        .set({ paddleTransactionId: transactionId, updatedAt: new Date() })
        .where(and(
          eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, checkoutWorkspaceId),
          eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment),
          eq(vendorWatchPendingPaddleCheckoutsTable.idempotencyKey, checkoutIdempotencyKey),
          eq(vendorWatchPendingPaddleCheckoutsTable.priceId, checkoutPriceId),
          or(
            isNull(vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId),
            eq(vendorWatchPendingPaddleCheckoutsTable.paddleTransactionId, transactionId),
          ),
        ));
    }

    let subscriptionId = subscriptionEvent
      ? stringField(event.data.id)
      : stringField(event.data.subscription_id);
    if (!subscriptionId) return finishRecovery("ignored");

    const [existingBySubscription] = await transaction
      .select()
      .from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.paddleSubscriptionId, subscriptionId))
      .limit(1)
      .for("update");

    if (transactionEvent) {
      // Transaction events describe payment activity, not subscription lifecycle.
      // Only a later subscription event may reactivate a canceled subscription.
      if (!existingBySubscription) return "ignored";
      const [currentWorkspaceSubscription] = await transaction
        .select()
        .from(vendorWatchSubscriptionsTable)
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, existingBySubscription.workspaceId))
        .limit(1)
        .for("update");
      if (
        !currentWorkspaceSubscription ||
        currentWorkspaceSubscription.paddleSubscriptionId !== subscriptionId ||
        currentWorkspaceSubscription.status === "canceled"
      ) {
        return "ignored";
      }
      const status = event.event_type === "transaction.payment_failed"
        ? "past_due"
        : event.event_type === "transaction.refunded" ||
            ((event.event_type === "adjustment.created" || event.event_type === "adjustment.updated") &&
              event.data.action === "refund" && event.data.status === "approved" &&
              event.data.type === "full")
          ? "refunded"
          : event.event_type === "transaction.completed"
            ? "active"
            : null;
      if (
        !status ||
        occurredAt <= (currentWorkspaceSubscription.lastEventOccurredAt ?? new Date(0))
      ) {
        return "ignored";
      }
      await transaction
        .update(vendorWatchSubscriptionsTable)
        .set({ status, lastEventOccurredAt: occurredAt, updatedAt: new Date() })
        .where(and(
          eq(vendorWatchSubscriptionsTable.workspaceId, existingBySubscription.workspaceId),
          eq(vendorWatchSubscriptionsTable.paddleSubscriptionId, subscriptionId),
        ));
      await transaction
        .update(vendorWatchPaddleEventsTable)
        .set({ disposition: "applied" })
        .where(eq(vendorWatchPaddleEventsTable.eventId, event.event_id));
      return "applied";
    }

    const workspaceId = existingBySubscription?.workspaceId ??
      paddleCustomWorkspaceId(event.data) ??
      paddleHistory?.workspaceId ??
      null;
    const paddleStatus = paddleSubscriptionStatus(event.data.status, event.event_type);
    const priceId = paddleSubscriptionPriceId(event.data) ?? existingBySubscription?.paddlePriceId ?? null;
    const plan = priceId ? configuredPlanForPrice(priceId) : null;
    if (!workspaceId || !plan) {
      await transaction
        .update(vendorWatchPaddleEventsTable)
        .set({
          ignoreReason: priceId && !plan ? "unconfigured_price" : null,
        })
        .where(eq(vendorWatchPaddleEventsTable.eventId, event.event_id));
      return finishRecovery("ignored");
    }

    const [workspace] = await transaction
      .select({ id: vendorWatchWorkspacesTable.id })
      .from(vendorWatchWorkspacesTable)
      .where(eq(vendorWatchWorkspacesTable.id, workspaceId))
      .limit(1);
    if (!workspace) return finishRecovery("ignored");

    const [currentWorkspaceSubscription] = await transaction
      .select()
      .from(vendorWatchSubscriptionsTable)
      .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId))
      .limit(1)
      .for("update");
    if (
      currentWorkspaceSubscription?.paddleSubscriptionId !== subscriptionId &&
      currentWorkspaceSubscription?.retiredPaddleSubscriptionIds.includes(subscriptionId)
    ) {
      return finishRecovery("ignored");
    }

    if (
      currentWorkspaceSubscription &&
      currentWorkspaceSubscription.paddleSubscriptionId !== subscriptionId
    ) {
      if (
        !paddleHistory ||
        paddleHistory.workspaceId !== workspaceId ||
        !currentWorkspaceSubscription.paddleCustomerId ||
        paddleHistory.customerId !== currentWorkspaceSubscription.paddleCustomerId
      ) {
        return finishRecovery("ignored");
      }

      const historyById = new Map(paddleHistory.subscriptions.map((entry) => [entry.id, entry]));
      const candidate = historyById.get(subscriptionId);
      const current = currentWorkspaceSubscription.paddleSubscriptionId
        ? historyById.get(currentWorkspaceSubscription.paddleSubscriptionId)
        : undefined;
      const retiredIds = new Set(currentWorkspaceSubscription.retiredPaddleSubscriptionIds);
      if (current) {
        for (const historyEntry of paddleHistory.subscriptions) {
          if (
            historyEntry.id !== current.id &&
            (historyEntry.status === "canceled" || historyEntry.createdAt < current.createdAt)
          ) {
            retiredIds.add(historyEntry.id);
          }
        }
      }
      const reconciledRetiredIds = [...retiredIds];
      const isHistorical = !candidate ||
        !current ||
        retiredIds.has(subscriptionId) ||
        candidate.status !== paddleStatus;
      const reconciledAt = new Date();
      await transaction
        .update(vendorWatchSubscriptionsTable)
        .set({
          retiredPaddleSubscriptionIds: reconciledRetiredIds,
          paddleSubscriptionHistoryReconciledAt: reconciledAt,
          updatedAt: reconciledAt,
        })
        .where(eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId));
      if (isHistorical) {
        return finishRecovery("ignored");
      }
      currentWorkspaceSubscription.retiredPaddleSubscriptionIds = reconciledRetiredIds;
      currentWorkspaceSubscription.paddleSubscriptionHistoryReconciledAt = reconciledAt;
    }

    // A delayed lifecycle event for a replaced subscription must not overwrite the
    // workspace's newer paid subscription, even when the old event is newer by timestamp.
    if (
      currentWorkspaceSubscription &&
      currentWorkspaceSubscription.paddleSubscriptionId !== subscriptionId &&
      ["active", "trialing", "past_due", "paused"].includes(currentWorkspaceSubscription.status)
    ) {
      return finishRecovery("ignored");
    }
    if (
      existingBySubscription &&
      occurredAt <= (existingBySubscription.lastEventOccurredAt ?? new Date(0))
    ) {
      return finishRecovery("ignored");
    }

    const period = typeof event.data.current_billing_period === "object" &&
      event.data.current_billing_period !== null &&
      !Array.isArray(event.data.current_billing_period)
      ? event.data.current_billing_period as Record<string, unknown>
      : {};
    const nextPeriodEndsAt = dateField(period.ends_at);
    const previousHasPaidCoverage = Boolean(
      currentWorkspaceSubscription &&
      ["active", "trialing"].includes(currentWorkspaceSubscription.status) &&
      currentWorkspaceSubscription.currentPeriodEndsAt &&
      currentWorkspaceSubscription.currentPeriodEndsAt >= occurredAt,
    );
    const nextHasPaidCoverage = ["active", "trialing"].includes(paddleStatus) &&
      nextPeriodEndsAt !== null &&
      nextPeriodEndsAt > occurredAt;
    if (previousHasPaidCoverage && !nextHasPaidCoverage) {
      const affectedWorkspaces = await transaction
        .select({ id: vendorWatchWorkspacesTable.id })
        .from(vendorWatchWorkspacesTable)
        .where(or(
          eq(vendorWatchWorkspacesTable.id, workspaceId),
          eq(vendorWatchWorkspacesTable.billingOwnerWorkspaceId, workspaceId),
        ));
      for (const affectedWorkspace of affectedWorkspaces) {
        const [monitoredProviders, providerSelections] = await Promise.all([
          transaction
            .select({ id: vendorsTable.id, name: vendorsTable.name })
            .from(vendorsTable)
            .where(and(
              eq(vendorsTable.workspaceId, affectedWorkspace.id),
              eq(vendorsTable.monitored, true),
            ))
            .orderBy(vendorsTable.name),
          transaction
            .select({ providerIds: vendorWatchScanProviderSelectionsTable.providerIds })
            .from(vendorWatchScanProviderSelectionsTable)
            .where(eq(vendorWatchScanProviderSelectionsTable.workspaceId, affectedWorkspace.id))
            .limit(1),
        ]);
        const preferredProviderIds = providerSelections[0]?.providerIds ?? [];
        const previousCoverage = calculateWorkspaceProviderScanCoverage(
          monitoredProviders,
          preferredProviderIds,
          5,
        );
        const nextCoverage = calculateWorkspaceProviderScanCoverage(
          monitoredProviders,
          preferredProviderIds,
          2,
        );
        const providers = getProvidersRemovedFromScanCoverage(previousCoverage, nextCoverage);
        if (providers.length > 0) {
          scanCoverageReductionNotices.push({
            workspaceId: affectedWorkspace.id,
            eventId: event.event_id,
            providers,
            effectiveAt: occurredAt,
          });
        }
      }
    }
    const retiredPaddleSubscriptionIds = currentWorkspaceSubscription?.retiredPaddleSubscriptionIds ?? [];
    if (
      currentWorkspaceSubscription?.paddleSubscriptionId &&
      currentWorkspaceSubscription.paddleSubscriptionId !== subscriptionId &&
      !retiredPaddleSubscriptionIds.includes(currentWorkspaceSubscription.paddleSubscriptionId)
    ) {
      retiredPaddleSubscriptionIds.push(currentWorkspaceSubscription.paddleSubscriptionId);
    }
    await transaction
      .insert(vendorWatchSubscriptionsTable)
      .values({
        workspaceId,
        plan,
        status: paddleStatus,
        paddleCustomerId: stringField(event.data.customer_id),
        paddleSubscriptionId: subscriptionId,
        retiredPaddleSubscriptionIds,
        paddleSubscriptionHistoryReconciledAt:
          currentWorkspaceSubscription?.paddleSubscriptionHistoryReconciledAt ?? null,
        paddlePriceId: priceId,
        currentPeriodStartsAt: dateField(period.starts_at),
        currentPeriodEndsAt: dateField(period.ends_at),
        cancelAtPeriodEnd: scheduledToCancel(event.data),
        canceledAt: paddleStatus === "canceled" ? dateField(event.data.canceled_at) : null,
        lastEventOccurredAt: occurredAt,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: vendorWatchSubscriptionsTable.workspaceId,
        set: {
          plan,
          status: paddleStatus,
          paddleCustomerId: stringField(event.data.customer_id) ?? currentWorkspaceSubscription?.paddleCustomerId ?? null,
          paddleSubscriptionId: subscriptionId,
          retiredPaddleSubscriptionIds,
          paddleSubscriptionHistoryReconciledAt:
            currentWorkspaceSubscription?.paddleSubscriptionHistoryReconciledAt ?? null,
          paddlePriceId: priceId,
          currentPeriodStartsAt: dateField(period.starts_at),
          currentPeriodEndsAt: dateField(period.ends_at),
          cancelAtPeriodEnd: scheduledToCancel(event.data),
          canceledAt: paddleStatus === "canceled" ? dateField(event.data.canceled_at) : null,
          lastEventOccurredAt: occurredAt,
          updatedAt: new Date(),
        },
      });
    const subscriptionCheckoutIdempotencyKey = paddleCustomCheckoutIdempotencyKey(event.data);
    await transaction.delete(vendorWatchPendingPaddleCheckoutsTable)
      .where(and(
        eq(vendorWatchPendingPaddleCheckoutsTable.workspaceId, workspaceId),
        ...(environment
          ? [eq(vendorWatchPendingPaddleCheckoutsTable.environment, environment)]
          : []),
        ...(subscriptionCheckoutIdempotencyKey
          ? [eq(vendorWatchPendingPaddleCheckoutsTable.idempotencyKey, subscriptionCheckoutIdempotencyKey)]
          : [lte(vendorWatchPendingPaddleCheckoutsTable.createdAt, occurredAt)]),
      ));
    await transaction
      .update(vendorWatchPaddleEventsTable)
      .set({ disposition: "applied", ignoreReason: null })
      .where(eq(vendorWatchPaddleEventsTable.eventId, event.event_id));
    return finishRecovery("applied");
  });
  if (outcome === "applied") {
    for (const notice of scanCoverageReductionNotices) {
      await notifyWorkspaceOfScanCoverageReduction(notice);
    }
  }
  return outcome;
}

function storedPaddleEvent(
  row: typeof vendorWatchPaddleEventsTable.$inferSelect,
): PaddleEvent | null {
  if (!row.eventData || !row.eventType.startsWith("subscription.")) return null;
  return parsePaddleEvent({
    event_id: row.eventId,
    event_type: row.eventType,
    occurred_at: row.occurredAt.toISOString(),
    data: row.eventData,
  });
}

async function paddleEventBelongsToWorkspace(
  event: PaddleEvent,
  workspaceId: string,
): Promise<boolean> {
  const eventWorkspaceId = paddleCustomWorkspaceId(event.data);
  if (eventWorkspaceId) return eventWorkspaceId === workspaceId;
  const customerId = stringField(event.data.customer_id);
  if (!customerId) return false;
  const [subscription] = await db
    .select({ workspaceId: vendorWatchSubscriptionsTable.workspaceId })
    .from(vendorWatchSubscriptionsTable)
    .where(and(
      eq(vendorWatchSubscriptionsTable.workspaceId, workspaceId),
      eq(vendorWatchSubscriptionsTable.paddleCustomerId, customerId),
    ))
    .limit(1);
  return Boolean(subscription);
}

router.get(
  "/billing/paddle/ignored-events",
  setNoStore,
  requireVendorWatchAuth,
  async (request, response): Promise<void> => {
    const actor = await resolveWorkspaceAdmin(request, response);
    if (!actor) return;
    const query = ListPaddleIgnoredEventsQueryParams.safeParse(request.query);
    if (!query.success) {
      response.status(400).json({ error: "Paddle event history parameters are invalid." });
      return;
    }
    if (query.data.workspaceId && query.data.workspaceId !== actor.workspaceId) {
      response.status(409).json({ error: "The active workspace changed. Confirm it and try again." });
      return;
    }
    const cursorValue = query.data.cursor;
    const cursor = cursorValue === undefined
      ? null
      : decodePaddleIgnoredEventsCursor(cursorValue, actor.workspaceId);
    if (cursorValue !== undefined && !cursor) {
      response.status(400).json({ error: "A valid Paddle event history cursor is required." });
      return;
    }
    const customWorkspaceId = sql<string | null>`
      CASE
        WHEN jsonb_typeof(${vendorWatchPaddleEventsTable.eventData}->'custom_data'->'vendorWatchWorkspaceId') = 'string'
          AND ${vendorWatchPaddleEventsTable.eventData}->'custom_data'->>'vendorWatchWorkspaceId' <> ''
        THEN ${vendorWatchPaddleEventsTable.eventData}->'custom_data'->>'vendorWatchWorkspaceId'
        ELSE NULL
      END
    `;
    const customerId = sql<string | null>`
      CASE
        WHEN jsonb_typeof(${vendorWatchPaddleEventsTable.eventData}->'customer_id') = 'string'
          AND ${vendorWatchPaddleEventsTable.eventData}->>'customer_id' <> ''
        THEN ${vendorWatchPaddleEventsTable.eventData}->>'customer_id'
        ELSE NULL
      END
    `;
    const events = await db
      .select({
        event: vendorWatchPaddleEventsTable,
        cursorProcessedAt: sql<string>`to_char(${vendorWatchPaddleEventsTable.processedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(vendorWatchPaddleEventsTable)
      .where(and(
        eq(vendorWatchPaddleEventsTable.disposition, "ignored"),
        eq(vendorWatchPaddleEventsTable.ignoreReason, "unconfigured_price"),
        ...(cursor ? [
          or(
            sql`${vendorWatchPaddleEventsTable.processedAt} < ${cursor.processedAt}::timestamptz`,
            and(
              sql`${vendorWatchPaddleEventsTable.processedAt} = ${cursor.processedAt}::timestamptz`,
              lt(vendorWatchPaddleEventsTable.eventId, cursor.eventId),
            ),
          )!,
        ] : []),
        or(
          eq(customWorkspaceId, actor.workspaceId),
          and(
            isNull(customWorkspaceId),
            exists(
              db
                .select({ workspaceId: vendorWatchSubscriptionsTable.workspaceId })
                .from(vendorWatchSubscriptionsTable)
                .where(and(
                  eq(vendorWatchSubscriptionsTable.workspaceId, actor.workspaceId),
                  eq(vendorWatchSubscriptionsTable.paddleCustomerId, customerId),
                ))
                .limit(1),
            ),
          ),
        ),
      ))
      .orderBy(desc(vendorWatchPaddleEventsTable.processedAt), desc(vendorWatchPaddleEventsTable.eventId))
      .limit(PADDLE_IGNORED_EVENTS_PAGE_SIZE + 1);
    const pageRows = events.slice(0, PADDLE_IGNORED_EVENTS_PAGE_SIZE);
    const lastPageRow = pageRows.at(-1);
    const nextCursor = events.length > PADDLE_IGNORED_EVENTS_PAGE_SIZE && lastPageRow
      ? encodePaddleIgnoredEventsCursor({
        workspaceId: actor.workspaceId,
        processedAt: lastPageRow.cursorProcessedAt,
        eventId: lastPageRow.event.eventId,
      })
      : null;
    const result: Array<{
      eventId: string;
      eventType: string;
      occurredAt: Date;
      priceId: string | null;
      canRecover: boolean;
    }> = [];
    for (const { event: row } of pageRows) {
      const event = storedPaddleEvent(row);
      if (!event) continue;
      const priceId = paddleSubscriptionPriceId(event.data);
      result.push({
        eventId: row.eventId,
        eventType: row.eventType,
        occurredAt: row.occurredAt,
        priceId,
        canRecover: priceId !== null && configuredPlanForPrice(priceId) !== null,
      });
    }
    if (nextCursor) response.set("X-Next-Cursor", nextCursor);
    response.json(ListPaddleIgnoredEventsResponse.parse(result));
  },
);

router.get(
  "/billing/paddle/recovery-history",
  setNoStore,
  requireVendorWatchAuth,
  async (request, response): Promise<void> => {
    const actor = await resolveWorkspaceAdmin(request, response);
    if (!actor) return;
    const query = ListPaddleRecoveryHistoryQueryParams.safeParse(request.query);
    if (!query.success) {
      response.status(400).json({ error: "Paddle recovery history parameters are invalid." });
      return;
    }
    if (query.data.workspaceId && query.data.workspaceId !== actor.workspaceId) {
      response.status(409).json({ error: "The active workspace changed. Confirm it and try again." });
      return;
    }
    const cursorValue = query.data.cursor;
    const cursor = cursorValue === undefined
      ? null
      : decodePaddleIgnoredEventsCursor(cursorValue, actor.workspaceId);
    if (cursorValue !== undefined && !cursor) {
      response.status(400).json({ error: "A valid Paddle recovery history cursor is required." });
      return;
    }

    const customWorkspaceId = sql<string | null>`
      CASE
        WHEN jsonb_typeof(${vendorWatchPaddleEventsTable.eventData}->'custom_data'->'vendorWatchWorkspaceId') = 'string'
          AND ${vendorWatchPaddleEventsTable.eventData}->'custom_data'->>'vendorWatchWorkspaceId' <> ''
        THEN ${vendorWatchPaddleEventsTable.eventData}->'custom_data'->>'vendorWatchWorkspaceId'
        ELSE NULL
      END
    `;
    const customerId = sql<string | null>`
      CASE
        WHEN jsonb_typeof(${vendorWatchPaddleEventsTable.eventData}->'customer_id') = 'string'
          AND ${vendorWatchPaddleEventsTable.eventData}->>'customer_id' <> ''
        THEN ${vendorWatchPaddleEventsTable.eventData}->>'customer_id'
        ELSE NULL
      END
    `;
    const pendingEvents = await db
      .select({
        event: vendorWatchPaddleEventsTable,
        historyAt: sql<string>`to_char(${vendorWatchPaddleEventsTable.processedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(vendorWatchPaddleEventsTable)
      .where(and(
        eq(vendorWatchPaddleEventsTable.disposition, "ignored"),
        eq(vendorWatchPaddleEventsTable.ignoreReason, "unconfigured_price"),
        ...(cursor ? [
          or(
            sql`${vendorWatchPaddleEventsTable.processedAt} < ${cursor.processedAt}::timestamptz`,
            and(
              sql`${vendorWatchPaddleEventsTable.processedAt} = ${cursor.processedAt}::timestamptz`,
              lt(vendorWatchPaddleEventsTable.eventId, cursor.eventId),
            ),
          )!,
        ] : []),
        or(
          eq(customWorkspaceId, actor.workspaceId),
          and(
            isNull(customWorkspaceId),
            exists(
              db
                .select({ workspaceId: vendorWatchSubscriptionsTable.workspaceId })
                .from(vendorWatchSubscriptionsTable)
                .where(and(
                  eq(vendorWatchSubscriptionsTable.workspaceId, actor.workspaceId),
                  eq(vendorWatchSubscriptionsTable.paddleCustomerId, customerId),
                ))
                .limit(1),
            ),
          ),
        ),
      ))
      .orderBy(desc(vendorWatchPaddleEventsTable.processedAt), desc(vendorWatchPaddleEventsTable.eventId))
      .limit(PADDLE_IGNORED_EVENTS_PAGE_SIZE + 1);
    const completedRecoveries = await db
      .select({
        event: vendorWatchPaddleEventsTable,
        historyAt: sql<string>`to_char(${vendorWatchAdminAuditLogsTable.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        status: sql<"applied" | "superseded">`${vendorWatchAdminAuditLogsTable.metadata}->>'outcome'`,
      })
      .from(vendorWatchAdminAuditLogsTable)
      .innerJoin(
        vendorWatchPaddleEventsTable,
        eq(vendorWatchPaddleEventsTable.eventId, vendorWatchAdminAuditLogsTable.targetId),
      )
      .where(and(
        eq(vendorWatchAdminAuditLogsTable.workspaceId, actor.workspaceId),
        eq(vendorWatchAdminAuditLogsTable.action, "billing.paddle_event_recovery"),
        eq(vendorWatchAdminAuditLogsTable.targetType, "paddle_event"),
        sql`${vendorWatchAdminAuditLogsTable.metadata}->>'outcome' in ('applied', 'superseded')`,
        ...(cursor ? [
          or(
            sql`${vendorWatchAdminAuditLogsTable.createdAt} < ${cursor.processedAt}::timestamptz`,
            and(
              sql`${vendorWatchAdminAuditLogsTable.createdAt} = ${cursor.processedAt}::timestamptz`,
              lt(vendorWatchAdminAuditLogsTable.targetId, cursor.eventId),
            ),
          )!,
        ] : []),
      ))
      .orderBy(desc(vendorWatchAdminAuditLogsTable.createdAt), desc(vendorWatchAdminAuditLogsTable.targetId))
      .limit(PADDLE_IGNORED_EVENTS_PAGE_SIZE + 1);

    const toHistoryEntry = (
      event: typeof vendorWatchPaddleEventsTable.$inferSelect,
      historyAt: string,
      status: "pending" | "applied" | "superseded",
    ) => {
      const priceId = event.eventData ? paddleSubscriptionPriceId(event.eventData) : null;
      return {
        eventId: event.eventId,
        eventType: event.eventType,
        occurredAt: event.occurredAt,
        priceId,
        canRecover: priceId !== null && configuredPlanForPrice(priceId) !== null,
        status,
        historyAt,
      };
    };
    const combined = [
      ...pendingEvents.map(({ event, historyAt }) => toHistoryEntry(event, historyAt, "pending")),
      ...completedRecoveries.map(({ event, historyAt, status }) => toHistoryEntry(event, historyAt, status)),
    ].sort((left, right) =>
      right.historyAt.localeCompare(left.historyAt) ||
      right.eventId.localeCompare(left.eventId),
    );
    const page = combined.slice(0, PADDLE_IGNORED_EVENTS_PAGE_SIZE);
    const lastPageRow = page.at(-1);
    const nextCursor = combined.length > PADDLE_IGNORED_EVENTS_PAGE_SIZE && lastPageRow
      ? encodePaddleIgnoredEventsCursor({
        workspaceId: actor.workspaceId,
        processedAt: lastPageRow.historyAt,
        eventId: lastPageRow.eventId,
      })
      : null;
    if (nextCursor) response.set("X-Next-Cursor", nextCursor);
    response.json(ListPaddleRecoveryHistoryResponse.parse(page.map(({
      historyAt: _historyAt,
      ...entry
    }) => entry)));
  },
);

router.post(
  "/billing/paddle/ignored-events/:eventId/recover",
  setNoStore,
  requireVendorWatchAuth,
  async (request, response): Promise<void> => {
    const actor = await resolveWorkspaceAdmin(request, response);
    if (!actor) return;
    const params = RecoverPaddleIgnoredEventParams.safeParse(request.params);
    if (!params.success) {
      response.status(400).json({ error: "A valid Paddle event ID is required." });
      return;
    }
    const [row] = await db
      .select()
      .from(vendorWatchPaddleEventsTable)
      .where(eq(vendorWatchPaddleEventsTable.eventId, params.data.eventId))
      .limit(1);
    if (
      !row ||
      row.disposition !== "ignored" ||
      row.ignoreReason !== "unconfigured_price"
    ) {
      response.status(404).json({ error: "An eligible Paddle event could not be found." });
      return;
    }
    const event = storedPaddleEvent(row);
    if (!event || !(await paddleEventBelongsToWorkspace(event, actor.workspaceId))) {
      response.status(404).json({ error: "An eligible Paddle event could not be found." });
      return;
    }
    const priceId = paddleSubscriptionPriceId(event.data);
    if (!priceId || !configuredPlanForPrice(priceId)) {
      response.status(409).json({
        error: "Configure this Paddle price before recovering the event.",
      });
      return;
    }

    const outcome = await applyPaddleEvent(event, actor);
    if (outcome === "duplicate") {
      response.status(409).json({ error: "This Paddle event is no longer eligible for recovery." });
      return;
    }
    response.json(RecoverPaddleIgnoredEventResponseSchema.parse({
      eventId: event.event_id,
      outcome: outcome === "applied" ? "applied" : "superseded",
    }));
  },
);

router.post("/billing/paddle/webhook", setNoStore, async (request, response): Promise<void> => {
  const environment = paddleEnvironment();
  const secret = environment ? paddleWebhookSecret(environment) : null;
  const apiKey = environment ? paddleApiKey(environment) : null;
  if (!secret || !apiKey || !environment) {
    response.status(503).json({ error: "Paddle webhook verification is not configured." });
    return;
  }
  const rawBody = (request as Request & { rawBody?: Buffer }).rawBody;
  const signature = request.get("paddle-signature");
  if (!rawBody) {
    request.log.warn({ reason: "raw_body_missing" }, "Rejected Paddle webhook");
    response.status(400).json({ error: "Paddle webhook signature or payload is invalid." });
    return;
  }
  if (!signature) {
    request.log.warn({ reason: "signature_missing" }, "Rejected Paddle webhook");
    response.status(400).json({ error: "Paddle webhook signature or payload is invalid." });
    return;
  }
  if (!(await verifyPaddleSignature(rawBody, signature, secret, apiKey, environment))) {
    request.log.warn({ reason: "signature_invalid" }, "Rejected Paddle webhook");
    response.status(400).json({ error: "Paddle webhook signature or payload is invalid." });
    return;
  }
  let input: unknown;
  try {
    input = JSON.parse(rawBody.toString("utf8"));
  } catch {
    response.status(400).json({ error: "Paddle webhook body is not valid JSON." });
    return;
  }
  const event = parsePaddleEvent(input);
  if (!event) {
    response.status(400).json({ error: "Paddle webhook event is invalid." });
    return;
  }
  try {
    const result = await applyPaddleEvent(event);
    response.status(200).json({
      received: true,
      duplicate: result === "duplicate",
    });
  } catch (error) {
    request.log.error({ err: error, eventType: event.event_type }, "Could not apply Paddle webhook");
    response.status(500).json({ error: "Paddle event could not be applied." });
  }
});

export { applyPaddleEvent, verifyPaddleSignature };
export default router;
