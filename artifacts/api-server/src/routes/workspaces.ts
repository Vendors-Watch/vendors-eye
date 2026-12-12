import crypto from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { Router, type IRouter } from "express";
import {
  AcceptWorkspaceInvitationBody,
  AcceptWorkspaceInvitationResponse,
  CreateWorkspaceBody,
  CreateWorkspaceResponse,
  InviteWorkspaceMemberBody,
  InviteWorkspaceMemberParams,
  InviteWorkspaceMemberResponse,
  ListMyWorkspacesResponse,
  GetMyWorkspaceAccessRequestResponse,
  ListWorkspaceAccessRequestsParams,
  ListWorkspaceAccessRequestsResponse,
  GetMyWorkspaceEmailVerificationParams,
  GetMyWorkspaceEmailVerificationResponse,
  ListWorkspaceInvitationsParams,
  ListWorkspaceInvitationsResponse,
  ListWorkspaceInvitationHistoryParams,
  ListWorkspaceInvitationHistoryQueryParams,
  ListWorkspaceInvitationHistoryResponse,
  RevokeWorkspaceInvitationParams,
  SubmitWorkspaceAccessRequestBody,
  SubmitWorkspaceAccessRequestResponse,
  MarkWorkspaceAccessRequestInvitedParams,
  MarkWorkspaceAccessRequestInvitedBody,
  MarkWorkspaceAccessRequestInvitedResponse,
  RestartWorkspaceAccessRequestAlertParams,
  RestartWorkspaceAccessRequestAlertResponse,
  SelectActiveWorkspaceBody,
  SelectActiveWorkspaceResponse,
} from "@workspace/api-zod";
import {
  db,
  vendorWatchInvitationsTable,
  vendorWatchAccessRequestAlertJobsTable,
  vendorWatchAccessRequestAlertDeliveriesTable,
  vendorWatchMembersTable,
  vendorWatchSubscriptionsTable,
  vendorWatchWorkspaceAccessRequestsTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorWatchWorkspacesTable,
  vendorsTable,
  workspaceExposureProfilesTable,
} from "@workspace/db";
import {
  createVendorWatchSessionToken,
  getVendorWatchClerkEmailVerification,
  getVendorWatchUserId,
  getVerifiedVendorWatchClerkEmails,
  getVendorWatchUser,
  isVendorWatchOriginAllowed,
  resolveVendorWatchUser,
  getVendorWatchSelectedWorkspaceId,
  VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE,
} from "../lib/vendor-watch-auth";
import {
  newWorkspaceExposureProfileValues,
} from "../lib/vendor-watch-exposure-profile";
import { ensureWorkspaceCatalog, startInitialWorkspaceScan } from "../lib/vendor-watch-collector";
import {
  ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
  EmailDeliveryError,
  isWorkspaceAccessRequestAlertBlockedByUnverifiedAdminEmail,
  isWorkspaceAccessRequestAlertLookupExhausted,
  restartExhaustedWorkspaceAccessRequestAlertJob,
  sendWorkspaceInvitationEmail,
} from "../lib/vendor-watch-notifications";
import {
  claimWorkspaceInvitationDelivery,
  hashWorkspaceInvitationToken,
} from "../lib/vendor-watch-invitation-delivery";

const router: IRouter = Router();
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const INVITATION_HISTORY_PAGE_SIZE = 50;

type InvitationHistoryCursor = {
  workspaceId: string;
  createdAt: string;
  id: string;
};

function encodeInvitationHistoryCursor(cursor: InvitationHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeInvitationHistoryCursor(value: string, workspaceId: string): InvitationHistoryCursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const cursor = parsed as Record<string, unknown>;
    if (
      cursor.workspaceId !== workspaceId
      || typeof cursor.id !== "string"
      || cursor.id.length < 1
      || cursor.id.length > 256
      || typeof cursor.createdAt !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.createdAt)
      || !Number.isFinite(Date.parse(cursor.createdAt))
    ) {
      return null;
    }
    return {
      workspaceId,
      createdAt: cursor.createdAt,
      id: cursor.id,
    };
  } catch {
    return null;
  }
}

function workspaceCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/api",
    maxAge: 8 * 60 * 60 * 1_000,
  };
}

export function normalizeWorkspaceInvitationEmail(email: string): string {
  return email.trim().toLowerCase();
}

export { hashWorkspaceInvitationToken };

function workspaceMembership(
  workspace: typeof vendorWatchWorkspacesTable.$inferSelect | null,
  membership: typeof vendorWatchMembersTable.$inferSelect,
) {
  return {
    workspace: workspace ?? {
      id: membership.workspaceId,
      name: membership.workspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID
        ? "Default workspace"
        : "Workspace",
      organizationSize: null,
      organizationLevel: null,
    },
    role: membership.role,
    status: membership.status,
  };
}

async function ensureDefaultWorkspaceRow(): Promise<void> {
  await db
    .insert(vendorWatchWorkspacesTable)
    .values({
      id: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      name: "Default workspace",
      createdBy: "system:legacy-default",
    })
    .onConflictDoNothing({ target: vendorWatchWorkspacesTable.id });
}

function originForInvitation(request: Parameters<typeof isVendorWatchOriginAllowed>[0]): string | null {
  if (!isVendorWatchOriginAllowed(request)) return null;
  const origin = request.get("origin");
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin ? parsed.origin : null;
  } catch {
    return null;
  }
}

async function isSameWorkspaceAdministrator(
  request: Parameters<typeof resolveVendorWatchUser>[0],
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const actor = await resolveVendorWatchUser(request, { allowRemoteAdminLookup: false });
  return Boolean(
    actor &&
      actor.id === userId &&
      actor.workspaceId === workspaceId &&
      actor.role === "admin" &&
      actor.status !== "suspended",
  );
}

router.get("/workspaces", async (request, response): Promise<void> => {
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  await ensureDefaultWorkspaceRow();
  const rows = await db
    .select({ membership: vendorWatchMembersTable, workspace: vendorWatchWorkspacesTable })
    .from(vendorWatchMembersTable)
    .leftJoin(
      vendorWatchWorkspacesTable,
      eq(vendorWatchMembersTable.workspaceId, vendorWatchWorkspacesTable.id),
    )
    .where(and(
      eq(vendorWatchMembersTable.userId, userId),
      eq(vendorWatchMembersTable.status, "active"),
    ));
  response.json(ListMyWorkspacesResponse.parse(
    rows.map(({ membership, workspace }) => workspaceMembership(workspace, membership)),
  ));
});

function workspaceAccessRequestResponse(
  request: typeof vendorWatchWorkspaceAccessRequestsTable.$inferSelect,
  alertRetryAvailable = false,
) {
  return {
    id: request.id,
    workspaceId: request.workspaceId,
    userId: request.userId,
    email: request.email,
    status: request.status,
    invitationId: request.invitationId,
    invitedAt: request.invitedAt,
    invitedBy: request.invitedBy,
    createdAt: request.createdAt,
    alertRetryAvailable,
  };
}

async function hasAnyActiveWorkspaceMembership(userId: string): Promise<boolean> {
  const [membership] = await db
    .select({ workspaceId: vendorWatchMembersTable.workspaceId })
    .from(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.userId, userId),
      eq(vendorWatchMembersTable.status, "active"),
    ))
    .limit(1);
  return Boolean(membership);
}

router.get("/workspace-access-requests", async (request, response): Promise<void> => {
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const selectedWorkspaceId = getVendorWatchSelectedWorkspaceId(request);
  if (!selectedWorkspaceId || await hasAnyActiveWorkspaceMembership(userId)) {
    response.json(GetMyWorkspaceAccessRequestResponse.parse({ request: null }));
    return;
  }
  const [accessRequest] = await db
    .select()
    .from(vendorWatchWorkspaceAccessRequestsTable)
    .where(and(
      eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, selectedWorkspaceId),
      eq(vendorWatchWorkspaceAccessRequestsTable.userId, userId),
    ))
    .orderBy(desc(vendorWatchWorkspaceAccessRequestsTable.createdAt))
    .limit(1);
  response.json(GetMyWorkspaceAccessRequestResponse.parse({
    request: accessRequest ? workspaceAccessRequestResponse(accessRequest) : null,
  }));
});

router.post("/workspace-access-requests", async (request, response): Promise<void> => {
  const requestOrigin = originForInvitation(request);
  if (!requestOrigin) {
    response.status(403).json({ error: "This request origin is not authorized" });
    return;
  }
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const selectedWorkspaceId = getVendorWatchSelectedWorkspaceId(request);
  if (!selectedWorkspaceId) {
    response.status(409).json({ error: "No previous workspace is available for an access request" });
    return;
  }
  if (await hasAnyActiveWorkspaceMembership(userId)) {
    response.status(409).json({ error: "An active workspace membership already exists" });
    return;
  }
  const body = SubmitWorkspaceAccessRequestBody.safeParse(
    request.body && typeof request.body === "object" && !Array.isArray(request.body)
      ? {
          ...request.body,
          email: typeof request.body.email === "string"
            ? normalizeWorkspaceInvitationEmail(request.body.email)
            : request.body.email,
        }
      : request.body,
  );
  if (!body.success) {
    response.status(400).json({ error: body.error.message });
    return;
  }
  let verifiedEmails: string[];
  try {
    verifiedEmails = (await getVendorWatchClerkEmailVerification(userId)).verifiedEmails
      .map(normalizeWorkspaceInvitationEmail);
  } catch (error) {
    request.log.warn({ err: error, userId }, "Clerk identity verification service unavailable");
    response.status(503).json({ error: "Identity verification is temporarily unavailable; retry the access request" });
    return;
  }
  const email = normalizeWorkspaceInvitationEmail(body.data.email);
  if (!verifiedEmails.includes(email)) {
    response.status(400).json({ error: "Use an email address verified on this account" });
    return;
  }
  if (selectedWorkspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID) {
    await ensureDefaultWorkspaceRow();
  }
  const [workspace] = await db
    .select({ id: vendorWatchWorkspacesTable.id, name: vendorWatchWorkspacesTable.name })
    .from(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, selectedWorkspaceId))
    .limit(1);
  if (!workspace) {
    response.status(404).json({ error: "The previously selected workspace is no longer available" });
    return;
  }
  const accessRequest = await db.transaction(async (transaction) => {
    const [inserted] = await transaction
      .insert(vendorWatchWorkspaceAccessRequestsTable)
      .values({
        id: crypto.randomUUID(),
        workspaceId: selectedWorkspaceId,
        userId,
        email,
      })
      .onConflictDoNothing()
      .returning();
    const [savedRequest] = inserted
      ? [inserted]
      : await transaction
          .select()
          .from(vendorWatchWorkspaceAccessRequestsTable)
          .where(and(
            eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, selectedWorkspaceId),
            eq(vendorWatchWorkspaceAccessRequestsTable.userId, userId),
            eq(vendorWatchWorkspaceAccessRequestsTable.status, "pending"),
          ))
          .orderBy(desc(vendorWatchWorkspaceAccessRequestsTable.createdAt))
          .limit(1);
    if (!savedRequest) return null;

    const requestsUrl = new URL("/app/admin/members", requestOrigin);
    requestsUrl.searchParams.set("workspaceId", selectedWorkspaceId);
    await transaction
      .insert(vendorWatchAccessRequestAlertJobsTable)
      .values({
        accessRequestId: savedRequest.id,
        workspaceId: selectedWorkspaceId,
        requestsUrl: requestsUrl.toString(),
      })
      .onConflictDoNothing({
        target: vendorWatchAccessRequestAlertJobsTable.accessRequestId,
      });
    return savedRequest;
  });
  if (!accessRequest) {
    response.status(409).json({ error: "The access request could not be saved because it has already changed" });
    return;
  }
  response.json(SubmitWorkspaceAccessRequestResponse.parse({
    request: workspaceAccessRequestResponse(accessRequest),
  }));
});

router.get("/workspaces/:workspaceId/access-requests", async (request, response): Promise<void> => {
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const params = ListWorkspaceAccessRequestsParams.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ error: params.error.message });
    return;
  }
  if (!await isSameWorkspaceAdministrator(request, userId, params.data.workspaceId)) {
    response.status(403).json({ error: "Administrator access to the same workspace is required" });
    return;
  }
  const accessRequests = await db
    .select({
      accessRequest: vendorWatchWorkspaceAccessRequestsTable,
      alertJob: {
        id: vendorWatchAccessRequestAlertJobsTable.id,
        status: vendorWatchAccessRequestAlertJobsTable.status,
        attemptCount: vendorWatchAccessRequestAlertJobsTable.attemptCount,
        failureReason: vendorWatchAccessRequestAlertJobsTable.failureReason,
      },
    })
    .from(vendorWatchWorkspaceAccessRequestsTable)
    .leftJoin(
      vendorWatchAccessRequestAlertJobsTable,
      and(
        eq(vendorWatchAccessRequestAlertJobsTable.accessRequestId, vendorWatchWorkspaceAccessRequestsTable.id),
        eq(vendorWatchAccessRequestAlertJobsTable.workspaceId, params.data.workspaceId),
      ),
    )
    .where(eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, params.data.workspaceId))
    .orderBy(desc(vendorWatchWorkspaceAccessRequestsTable.createdAt));
  const alertJobIds = accessRequests.flatMap(({ alertJob }) =>
    alertJob ? [alertJob.id] : [],
  );
  const alertDeliveries = alertJobIds.length
    ? await db
        .select({
          jobId: vendorWatchAccessRequestAlertDeliveriesTable.jobId,
          status: vendorWatchAccessRequestAlertDeliveriesTable.status,
          attemptCount: vendorWatchAccessRequestAlertDeliveriesTable.attemptCount,
        })
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(inArray(vendorWatchAccessRequestAlertDeliveriesTable.jobId, alertJobIds))
    : [];
  const deliveriesByJobId = new Map<number, typeof alertDeliveries>();
  for (const delivery of alertDeliveries) {
    const deliveries = deliveriesByJobId.get(delivery.jobId) ?? [];
    deliveries.push(delivery);
    deliveriesByJobId.set(delivery.jobId, deliveries);
  }
  response.json(ListWorkspaceAccessRequestsResponse.parse(
    accessRequests.map(({ accessRequest, alertJob }) => {
      const deliveries = alertJob ? deliveriesByJobId.get(alertJob.id) ?? [] : [];
      const undeliveredCount = deliveries.filter(({ status }) =>
        status === "pending" || status === "failed",
      ).length;
      const acceptedCount = deliveries.filter(({ status }) => status === "accepted").length;
      const lookupExhausted = alertJob !== null
        && isWorkspaceAccessRequestAlertLookupExhausted(alertJob);
      const blockedByUnverifiedAdminEmail = alertJob !== null
        && isWorkspaceAccessRequestAlertBlockedByUnverifiedAdminEmail(alertJob);
      const recipientDeliveryExhausted = deliveries.some(({ status, attemptCount }) =>
        status === "failed" && attemptCount >= ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
      );
      const alertExhausted = Boolean(alertJob && (
        lookupExhausted
        || (alertJob.status === "failed"
          && alertJob.attemptCount >= ACCESS_REQUEST_ALERT_MAX_ATTEMPTS)
        || recipientDeliveryExhausted
      ));
      const alertDeliveryStatus = !alertJob
        ? "not_sent"
        : blockedByUnverifiedAdminEmail
          ? "blocked_unverified_admin_email"
          : alertExhausted
          ? "exhausted"
          : undeliveredCount > 0 || alertJob.status !== "complete"
            ? "retrying"
            : acceptedCount > 0
              ? "delivered"
              : "not_sent";
      return {
        ...workspaceAccessRequestResponse(
          accessRequest,
          lookupExhausted || recipientDeliveryExhausted,
        ),
        alertDeliveryStatus,
        alertUndeliveredCount: undeliveredCount,
      };
    }),
  ));
});

router.get("/workspaces/:workspaceId/my-email-verification", async (request, response): Promise<void> => {
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const params = GetMyWorkspaceEmailVerificationParams.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ error: params.error.message });
    return;
  }
  if (!await isSameWorkspaceAdministrator(request, userId, params.data.workspaceId)) {
    response.status(403).json({ error: "Administrator access to the same workspace is required" });
    return;
  }
  try {
    const { verifiedEmails } = await getVendorWatchClerkEmailVerification(userId);
    response.json(GetMyWorkspaceEmailVerificationResponse.parse({
      hasVerifiedEmail: verifiedEmails.length > 0,
    }));
  } catch (error) {
    request.log.warn({ err: error, userId }, "Clerk identity verification service unavailable");
    response.status(503).json({ error: "Identity verification is temporarily unavailable; retry the status check" });
  }
});

router.post(
  "/workspaces/:workspaceId/access-requests/:requestId/alert/retry",
  async (request, response): Promise<void> => {
    const userId = getVendorWatchUserId(request);
    if (!userId) {
      response.status(401).json({ error: "A signed-in Clerk identity is required" });
      return;
    }
    const params = RestartWorkspaceAccessRequestAlertParams.safeParse(request.params);
    if (!params.success) {
      response.status(400).json({ error: params.error.message });
      return;
    }
    if (!await isSameWorkspaceAdministrator(request, userId, params.data.workspaceId)) {
      response.status(403).json({ error: "Administrator access to the same workspace is required" });
      return;
    }
    const restarted = await restartExhaustedWorkspaceAccessRequestAlertJob(
      params.data.workspaceId,
      params.data.requestId,
    );
    if (!restarted) {
      response.status(409).json({
        error: "No exhausted access alert is available to restart for this request",
      });
      return;
    }
    response.json(RestartWorkspaceAccessRequestAlertResponse.parse({ restarted: true }));
  },
);

router.post(
  "/workspaces/:workspaceId/access-requests/:requestId/invited",
  async (request, response): Promise<void> => {
    if (!originForInvitation(request)) {
      response.status(403).json({ error: "A validated request Origin is required" });
      return;
    }
    const userId = getVendorWatchUserId(request);
    if (!userId) {
      response.status(401).json({ error: "A signed-in Clerk identity is required" });
      return;
    }
    const params = MarkWorkspaceAccessRequestInvitedParams.safeParse(request.params);
    const body = MarkWorkspaceAccessRequestInvitedBody.safeParse(request.body);
    if (!params.success || !body.success) {
      response.status(400).json({
        error: !params.success
          ? params.error.message
          : body.success
            ? "Invalid access-request update"
            : body.error.message,
      });
      return;
    }
    if (!await isSameWorkspaceAdministrator(request, userId, params.data.workspaceId)) {
      response.status(403).json({ error: "Administrator access to the same workspace is required" });
      return;
    }
    const [accessRequest] = await db
      .select()
      .from(vendorWatchWorkspaceAccessRequestsTable)
      .where(and(
        eq(vendorWatchWorkspaceAccessRequestsTable.id, params.data.requestId),
        eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, params.data.workspaceId),
      ))
      .limit(1);
    if (!accessRequest) {
      response.status(404).json({ error: "Workspace access request not found" });
      return;
    }
    if (
      accessRequest.status === "invited" &&
      accessRequest.invitationId === body.data.invitationId
    ) {
      response.json(MarkWorkspaceAccessRequestInvitedResponse.parse(
        workspaceAccessRequestResponse(accessRequest),
      ));
      return;
    }
    if (accessRequest.status !== "pending") {
      response.status(409).json({ error: "Workspace access request is no longer pending" });
      return;
    }
    const [invitation] = await db
      .select({ id: vendorWatchInvitationsTable.id })
      .from(vendorWatchInvitationsTable)
      .where(and(
        eq(vendorWatchInvitationsTable.id, body.data.invitationId),
        eq(vendorWatchInvitationsTable.workspaceId, params.data.workspaceId),
        sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${accessRequest.email}`,
        isNotNull(vendorWatchInvitationsTable.deliveryAttemptedAt),
        isNull(vendorWatchInvitationsTable.deliveryRejectedAt),
        eq(vendorWatchInvitationsTable.deliveryUnknown, false),
        isNull(vendorWatchInvitationsTable.acceptedAt),
        isNull(vendorWatchInvitationsTable.revokedAt),
        gt(vendorWatchInvitationsTable.expiresAt, new Date()),
      ))
      .limit(1);
    if (!invitation) {
      response.status(404).json({ error: "A confirmed pending invitation for this request was not found" });
      return;
    }
    const [updated] = await db
      .update(vendorWatchWorkspaceAccessRequestsTable)
      .set({
        status: "invited",
        invitationId: invitation.id,
        invitedAt: new Date(),
        invitedBy: userId,
      })
      .where(and(
        eq(vendorWatchWorkspaceAccessRequestsTable.id, accessRequest.id),
        eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, params.data.workspaceId),
        eq(vendorWatchWorkspaceAccessRequestsTable.status, "pending"),
      ))
      .returning();
    if (!updated) {
      const [current] = await db
        .select()
        .from(vendorWatchWorkspaceAccessRequestsTable)
        .where(eq(vendorWatchWorkspaceAccessRequestsTable.id, accessRequest.id))
        .limit(1);
      if (current?.status === "invited" && current.invitationId === invitation.id) {
        response.json(MarkWorkspaceAccessRequestInvitedResponse.parse(
          workspaceAccessRequestResponse(current),
        ));
        return;
      }
      response.status(409).json({ error: "Workspace access request changed before it could be updated" });
      return;
    }
    response.json(MarkWorkspaceAccessRequestInvitedResponse.parse(
      workspaceAccessRequestResponse(updated),
    ));
  },
);

router.get("/workspaces/:workspaceId/invitations", async (request, response): Promise<void> => {
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const params = ListWorkspaceInvitationsParams.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ error: params.error.message });
    return;
  }
  if (!await isSameWorkspaceAdministrator(request, userId, params.data.workspaceId)) {
    response.status(403).json({ error: "Administrator access to the same workspace is required" });
    return;
  }
  if (params.data.workspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID) {
    await ensureDefaultWorkspaceRow();
  }
  const now = new Date();
  const invitations = await db
    .select({
      id: vendorWatchInvitationsTable.id,
      workspaceId: vendorWatchInvitationsTable.workspaceId,
      email: vendorWatchInvitationsTable.email,
      expiresAt: vendorWatchInvitationsTable.expiresAt,
      actorUserId: vendorWatchInvitationsTable.actorUserId,
      deliveryUnknown: vendorWatchInvitationsTable.deliveryUnknown,
      deliveryRejectedCleanupPending: sql<boolean>`${vendorWatchInvitationsTable.deliveryRejectedAt} is not null`,
      acceptedAt: vendorWatchInvitationsTable.acceptedAt,
      createdAt: vendorWatchInvitationsTable.createdAt,
    })
    .from(vendorWatchInvitationsTable)
    .where(and(
      eq(vendorWatchInvitationsTable.workspaceId, params.data.workspaceId),
      isNull(vendorWatchInvitationsTable.acceptedAt),
      isNull(vendorWatchInvitationsTable.revokedAt),
      gt(vendorWatchInvitationsTable.expiresAt, now),
    ))
    .orderBy(asc(vendorWatchInvitationsTable.expiresAt));
  response.json(ListWorkspaceInvitationsResponse.parse(invitations));
});

router.get("/workspaces/:workspaceId/invitations/history", async (request, response): Promise<void> => {
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const params = ListWorkspaceInvitationHistoryParams.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ error: params.error.message });
    return;
  }
  const query = ListWorkspaceInvitationHistoryQueryParams.safeParse(request.query);
  if (!query.success) {
    response.status(400).json({ error: query.error.message });
    return;
  }
  if (!await isSameWorkspaceAdministrator(request, userId, params.data.workspaceId)) {
    response.status(403).json({ error: "Administrator access to the same workspace is required" });
    return;
  }
  const cursor = query.data.cursor
    ? decodeInvitationHistoryCursor(query.data.cursor, params.data.workspaceId)
    : null;
  if (query.data.cursor && !cursor) {
    response.status(400).json({ error: "Invalid invitation-history cursor" });
    return;
  }
  const now = new Date();
  const invitations = await db
    .select({
      id: vendorWatchInvitationsTable.id,
      workspaceId: vendorWatchInvitationsTable.workspaceId,
      email: vendorWatchInvitationsTable.email,
      createdAt: vendorWatchInvitationsTable.createdAt,
      expiresAt: vendorWatchInvitationsTable.expiresAt,
      actorUserId: vendorWatchInvitationsTable.actorUserId,
      deliveryUnknown: vendorWatchInvitationsTable.deliveryUnknown,
      acceptedAt: vendorWatchInvitationsTable.acceptedAt,
      acceptedBy: vendorWatchInvitationsTable.acceptedBy,
      revokedAt: vendorWatchInvitationsTable.revokedAt,
      revokedBy: vendorWatchInvitationsTable.revokedBy,
      cursorCreatedAt: sql<string>`to_char(${vendorWatchInvitationsTable.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(vendorWatchInvitationsTable)
    .where(and(
      eq(vendorWatchInvitationsTable.workspaceId, params.data.workspaceId),
      or(
        isNotNull(vendorWatchInvitationsTable.acceptedAt),
        isNotNull(vendorWatchInvitationsTable.revokedAt),
        and(
          isNull(vendorWatchInvitationsTable.acceptedAt),
          isNull(vendorWatchInvitationsTable.revokedAt),
          lte(vendorWatchInvitationsTable.expiresAt, now),
        ),
      ),
      cursor
        ? or(
          sql`${vendorWatchInvitationsTable.createdAt} < ${cursor.createdAt}::timestamptz`,
          and(
            sql`${vendorWatchInvitationsTable.createdAt} = ${cursor.createdAt}::timestamptz`,
            lt(vendorWatchInvitationsTable.id, cursor.id),
          ),
        )
        : undefined,
    ))
    .orderBy(desc(vendorWatchInvitationsTable.createdAt), desc(vendorWatchInvitationsTable.id))
    .limit(INVITATION_HISTORY_PAGE_SIZE + 1);
  const page = invitations.slice(0, INVITATION_HISTORY_PAGE_SIZE);
  const expiredPageInvitations = page.filter((invitation) =>
    invitation.acceptedAt === null
    && invitation.revokedAt === null
    && invitation.expiresAt <= now
  );
  const successorCandidates = expiredPageInvitations.length === 0
    ? []
    : await db
      .select({
        id: vendorWatchInvitationsTable.id,
        email: vendorWatchInvitationsTable.email,
        replacesInvitationId: vendorWatchInvitationsTable.replacesInvitationId,
        createdAt: vendorWatchInvitationsTable.createdAt,
        expiresAt: vendorWatchInvitationsTable.expiresAt,
        acceptedAt: vendorWatchInvitationsTable.acceptedAt,
        revokedAt: vendorWatchInvitationsTable.revokedAt,
      })
      .from(vendorWatchInvitationsTable)
      .where(and(
        eq(vendorWatchInvitationsTable.workspaceId, params.data.workspaceId),
        or(
          inArray(
            vendorWatchInvitationsTable.replacesInvitationId,
            expiredPageInvitations.map((invitation) => invitation.id),
          ),
          and(
            inArray(
              sql<string>`lower(trim(${vendorWatchInvitationsTable.email}))`,
              [...new Set(expiredPageInvitations.map((invitation) => invitation.email.trim().toLowerCase()))],
            ),
            gte(
              vendorWatchInvitationsTable.createdAt,
              new Date(Math.min(...expiredPageInvitations.map((invitation) => invitation.createdAt.getTime()))),
            ),
          ),
        ),
      ))
      .orderBy(desc(vendorWatchInvitationsTable.createdAt), desc(vendorWatchInvitationsTable.id));
  const successorByExpiredInvitationId = new Map(
    expiredPageInvitations.map((invitation) => {
      const email = invitation.email.trim().toLowerCase();
      const successor = successorCandidates
        .filter((candidate) =>
          candidate.id !== invitation.id
          && (
            candidate.replacesInvitationId === invitation.id
            || (
              candidate.email.trim().toLowerCase() === email
              && candidate.createdAt >= invitation.createdAt
            )
          )
        )
        .sort((left, right) =>
          Number(right.replacesInvitationId === invitation.id)
            - Number(left.replacesInvitationId === invitation.id)
          || right.createdAt.getTime() - left.createdAt.getTime()
          || right.id.localeCompare(left.id)
        )[0];
      return [invitation.id, successor] as const;
    }),
  );
  const lastInvitation = page.at(-1);
  const nextCursor = invitations.length > INVITATION_HISTORY_PAGE_SIZE && lastInvitation
    ? encodeInvitationHistoryCursor({
      workspaceId: params.data.workspaceId,
      createdAt: lastInvitation.cursorCreatedAt,
      id: lastInvitation.id,
    })
    : null;
  response.json(ListWorkspaceInvitationHistoryResponse.parse(
    {
      items: page.map(({ cursorCreatedAt: _cursorCreatedAt, ...invitation }) => ({
        ...invitation,
        supersededBy: (() => {
          const successor = successorByExpiredInvitationId.get(invitation.id);
          if (!successor) return null;
          return {
            id: successor.id,
            status: successor.acceptedAt
              ? "accepted" as const
              : successor.revokedAt
                ? "revoked" as const
                : successor.expiresAt > now
                  ? "pending" as const
                  : "expired" as const,
            createdAt: successor.createdAt,
          };
        })(),
        status: invitation.acceptedAt
          ? "accepted" as const
          : invitation.revokedAt
            ? "revoked" as const
            : "expired" as const,
      })),
      nextCursor,
    },
  ));
});

router.post("/workspaces", async (request, response): Promise<void> => {
  if (!originForInvitation(request)) {
    response.status(403).json({ error: "This request origin is not authorized" });
    return;
  }
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const body = CreateWorkspaceBody.safeParse(request.body);
  if (!body.success) {
    response.status(400).json({ error: body.error.message });
    return;
  }
  if (!body.data.name.trim()) {
    response.status(400).json({ error: "Workspace name must contain a non-whitespace character" });
    return;
  }
  const workspaceId = crypto.randomUUID();
  const selectedWorkspaceId = getVendorWatchSelectedWorkspaceId(request);
  let activeToken: string;
  try {
    activeToken = createVendorWatchSessionToken({
      id: userId,
      role: "admin",
      workspaceId,
    });
  } catch (error) {
    request.log.error({ err: error }, "Could not create active workspace session");
    response.status(503).json({ error: "Workspace session configuration is unavailable" });
    return;
  }
  const createdWorkspace = await db.transaction(async (transaction) => {
    let billingOwnerWorkspaceId: string | null = null;
    if (selectedWorkspaceId) {
      const [selectedMembership] = await transaction
        .select({ role: vendorWatchMembersTable.role })
        .from(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.workspaceId, selectedWorkspaceId),
          eq(vendorWatchMembersTable.userId, userId),
          eq(vendorWatchMembersTable.status, "active"),
        ))
        .limit(1);
      if (selectedMembership?.role !== "admin") return null;
      if (selectedWorkspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID) {
        const [ownedWorkspace] = await transaction
          .select({ id: vendorWatchWorkspacesTable.id })
          .from(vendorWatchWorkspacesTable)
          .where(and(
            eq(vendorWatchWorkspacesTable.createdBy, userId),
            isNull(vendorWatchWorkspacesTable.billingOwnerWorkspaceId),
          ))
          .limit(1);
        if (ownedWorkspace) return null;
      } else {
        const [selectedWorkspace] = await transaction
          .select({ billingOwnerWorkspaceId: vendorWatchWorkspacesTable.billingOwnerWorkspaceId })
          .from(vendorWatchWorkspacesTable)
          .where(eq(vendorWatchWorkspacesTable.id, selectedWorkspaceId))
          .limit(1);
        if (!selectedWorkspace) return null;
        const billingRootId = selectedWorkspace?.billingOwnerWorkspaceId ?? selectedWorkspaceId;
        await transaction.execute(sql`
          select pg_advisory_xact_lock(hashtextextended(${`vendor-watch:team-workspace:${billingRootId}`}, 0::bigint))
        `);
        const [subscription] = await transaction
          .select({
            plan: vendorWatchSubscriptionsTable.plan,
            status: vendorWatchSubscriptionsTable.status,
            currentPeriodEndsAt: vendorWatchSubscriptionsTable.currentPeriodEndsAt,
          })
          .from(vendorWatchSubscriptionsTable)
          .where(eq(vendorWatchSubscriptionsTable.workspaceId, billingRootId))
          .limit(1)
          .for("update");
        const activeTeamPlan =
          subscription?.plan === "team" &&
          ["active", "trialing"].includes(subscription.status) &&
          subscription.currentPeriodEndsAt !== null &&
          subscription.currentPeriodEndsAt > new Date();
        const existingBillingWorkspaces = await transaction
          .select({ id: vendorWatchWorkspacesTable.id })
          .from(vendorWatchWorkspacesTable)
          .where(or(
            eq(vendorWatchWorkspacesTable.id, billingRootId),
            eq(vendorWatchWorkspacesTable.billingOwnerWorkspaceId, billingRootId),
          ));
        if (existingBillingWorkspaces.length >= (activeTeamPlan ? 2 : 1)) return null;
        if (activeTeamPlan) billingOwnerWorkspaceId = billingRootId;
      }
    } else {
      const [ownedWorkspace] = await transaction
        .select({ id: vendorWatchWorkspacesTable.id })
        .from(vendorWatchWorkspacesTable)
        .where(and(
          eq(vendorWatchWorkspacesTable.createdBy, userId),
          isNull(vendorWatchWorkspacesTable.billingOwnerWorkspaceId),
        ))
        .limit(1);
      if (ownedWorkspace) return null;
    }
    const [created] = await transaction
      .insert(vendorWatchWorkspacesTable)
      .values({
        id: workspaceId,
        name: body.data.name.trim(),
        organizationSize: body.data.organizationSize ?? null,
        organizationLevel: body.data.organizationLevel ?? null,
        billingOwnerWorkspaceId,
        createdBy: userId,
        onboardingReminderEligibleAt: new Date(),
      })
      .returning();
    const [member] = await transaction
      .insert(vendorWatchMembersTable)
      .values({
        workspaceId,
        userId,
        role: "admin",
        status: "active",
      })
      .returning();
    await transaction
      .insert(workspaceExposureProfilesTable)
      .values(newWorkspaceExposureProfileValues(workspaceId));
    await ensureWorkspaceCatalog(workspaceId, transaction);
    await transaction
      .update(vendorsTable)
      .set({ monitored: false })
      .where(eq(vendorsTable.workspaceId, workspaceId));
    await transaction
      .update(vendorsTable)
      .set({ monitored: true })
      .where(and(
        eq(vendorsTable.workspaceId, workspaceId),
        inArray(vendorsTable.slug, ["anthropic", "openai"]),
      ));
    return [created!, member!] as const;
  });
  if (!createdWorkspace) {
    response.status(403).json({
      error: "This plan cannot add another workspace. Select an existing Team billing workspace or upgrade first.",
    });
    return;
  }
  const [workspace, membership] = createdWorkspace;
  response.cookie(
    VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE,
    activeToken,
    workspaceCookieOptions(),
  );
  response.status(201).json(
    CreateWorkspaceResponse.parse(workspaceMembership(workspace, membership)),
  );
  startInitialWorkspaceScan(workspaceId);
});

router.post("/workspaces/select", async (request, response): Promise<void> => {
  if (!originForInvitation(request)) {
    response.status(403).json({ error: "This request origin is not authorized" });
    return;
  }
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const body = SelectActiveWorkspaceBody.safeParse(request.body);
  if (!body.success) {
    response.status(400).json({ error: body.error.message });
    return;
  }
  const [membership] = await db
    .select()
    .from(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.userId, userId),
      eq(vendorWatchMembersTable.workspaceId, body.data.workspaceId),
      eq(vendorWatchMembersTable.status, "active"),
    ))
    .limit(1);
  if (!membership) {
    response.status(403).json({ error: "Active membership in the selected workspace is required" });
    return;
  }
  try {
    response.cookie(
      VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE,
      createVendorWatchSessionToken({
        id: userId,
        role: membership.role,
        workspaceId: membership.workspaceId,
      }),
      workspaceCookieOptions(),
    );
  } catch (error) {
    request.log.error({ err: error }, "Could not create active workspace session");
    response.status(503).json({ error: "Workspace session configuration is unavailable" });
    return;
  }
  response.json(SelectActiveWorkspaceResponse.parse({
    activeWorkspaceId: membership.workspaceId,
  }));
});

router.post("/workspaces/:workspaceId/invitations", async (request, response): Promise<void> => {
  const origin = originForInvitation(request);
  if (!origin) {
    response.status(403).json({ error: "A validated request Origin is required" });
    return;
  }
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const params = InviteWorkspaceMemberParams.safeParse(request.params);
  const invitationBody = request.body &&
    typeof request.body === "object" &&
    !Array.isArray(request.body)
    ? {
        ...request.body,
        email: typeof request.body.email === "string"
          ? normalizeWorkspaceInvitationEmail(request.body.email)
          : request.body.email,
      }
    : request.body;
  const body = InviteWorkspaceMemberBody.safeParse(invitationBody);
  if (!params.success || !body.success) {
    response.status(400).json({
      error: !params.success
        ? params.error.message
        : !body.success
          ? body.error.message
          : "Invalid invitation request",
    });
    return;
  }
  if (!await isSameWorkspaceAdministrator(request, userId, params.data.workspaceId)) {
    response.status(403).json({ error: "Administrator access to the active workspace is required" });
    return;
  }
  const email = normalizeWorkspaceInvitationEmail(body.data.email);
  if (params.data.workspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID) {
    await ensureDefaultWorkspaceRow();
  }
  const [workspace] = await db
    .select()
    .from(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, params.data.workspaceId))
    .limit(1);
  if (!workspace) {
    response.status(404).json({ error: "Workspace not found" });
    return;
  }
  const invitationResult = await db.transaction(async (transaction) => {
    const lockKey = `vendor-watch:workspace-invitation:${workspace.id}:${email}`;
    await transaction.execute(sql`
      select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0::bigint))
    `);

    const now = new Date();
    if (body.data.replacesInvitationId) {
      const [expiredInvitation] = await transaction
        .select({
          id: vendorWatchInvitationsTable.id,
          expiresAt: vendorWatchInvitationsTable.expiresAt,
          acceptedAt: vendorWatchInvitationsTable.acceptedAt,
          revokedAt: vendorWatchInvitationsTable.revokedAt,
        })
        .from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.id, body.data.replacesInvitationId),
          eq(vendorWatchInvitationsTable.workspaceId, workspace.id),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${email}`,
        ))
        .limit(1);
      if (
        !expiredInvitation ||
        expiredInvitation.acceptedAt !== null ||
        expiredInvitation.revokedAt !== null ||
        expiredInvitation.expiresAt > now
      ) {
        return { kind: "stale-replacement" as const };
      }
    }

    const [existingInvitation] = await transaction
      .select()
      .from(vendorWatchInvitationsTable)
      .where(and(
        eq(vendorWatchInvitationsTable.workspaceId, workspace.id),
        sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${email}`,
        isNull(vendorWatchInvitationsTable.acceptedAt),
        isNull(vendorWatchInvitationsTable.revokedAt),
        gt(vendorWatchInvitationsTable.expiresAt, now),
      ))
      .orderBy(asc(vendorWatchInvitationsTable.createdAt))
      .limit(1);
    if (existingInvitation) {
      if (
        existingInvitation.deliveryAttemptedAt === null &&
        !existingInvitation.deliveryUnknown &&
        existingInvitation.deliveryRejectedAt === null
      ) {
        return { kind: "recovery-candidate" as const, invitation: existingInvitation };
      }
      return { kind: "duplicate" as const, invitation: existingInvitation };
    }

    if (body.data.replacesInvitationId) {
      const [newerInvitationForEmail] = await transaction
        .select({ id: vendorWatchInvitationsTable.id })
        .from(vendorWatchInvitationsTable)
        .where(and(
          eq(vendorWatchInvitationsTable.workspaceId, workspace.id),
          sql`lower(trim(${vendorWatchInvitationsTable.email})) = ${email}`,
          sql`${vendorWatchInvitationsTable.id} <> ${body.data.replacesInvitationId}
            AND ${vendorWatchInvitationsTable.createdAt} >= (
              SELECT created_at
              FROM vendor_watch_invitations
              WHERE id = ${body.data.replacesInvitationId}
            )`,
        ))
        .limit(1);
      if (newerInvitationForEmail) {
        return { kind: "stale-replacement" as const };
      }
    }

    const token = crypto.randomBytes(32).toString("base64url");
    const [invitation] = await transaction
      .insert(vendorWatchInvitationsTable)
      .values({
        id: crypto.randomUUID(),
        workspaceId: workspace.id,
        email,
        replacesInvitationId: body.data.replacesInvitationId ?? null,
        tokenHash: hashWorkspaceInvitationToken(token),
        expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
        actorUserId: userId,
        deliveryAttemptedAt: null,
      })
      .returning();
    return { kind: "created" as const, invitation: invitation!, token };
  });
  if (invitationResult.kind === "stale-replacement") {
    response.status(409).json({
      error: "The expired invitation changed or is no longer available. Refresh invitation history before trying again",
    });
    return;
  }
  if (invitationResult.kind === "duplicate") {
    response.status(409).json({
      error: "A pending invitation already exists for this email in this workspace",
      existingInvitationId: invitationResult.invitation.id,
      expiresAt: invitationResult.invitation.expiresAt,
    });
    return;
  }
  const invitationId = invitationResult.invitation.id;
  const claim = await claimWorkspaceInvitationDelivery(invitationId, {
    ...(invitationResult.kind === "created" ? { token: invitationResult.token } : {}),
  });
  if (!claim) {
    response.status(409).json({
      error: "A pending invitation already exists for this email in this workspace",
      existingInvitationId: invitationId,
      expiresAt: invitationResult.invitation.expiresAt,
    });
    return;
  }
  const { invitation: claimedInvitation, token } = claim;
  try {
    await sendWorkspaceInvitationEmail({
      to: claimedInvitation.email,
      workspaceName: workspace.name,
      invitationUrl: `${origin}/invite#token=${encodeURIComponent(token)}`,
      invitationId: claimedInvitation.id,
    });
  } catch (error) {
    const confirmedRejection = error instanceof EmailDeliveryError && error.outcome === "rejected";
    if (confirmedRejection) {
      try {
        const [markedRejected] = await db.update(vendorWatchInvitationsTable)
          .set({ deliveryRejectedAt: new Date(), deliveryUnknown: false })
          .where(and(
            eq(vendorWatchInvitationsTable.id, claimedInvitation.id),
            eq(vendorWatchInvitationsTable.deliveryUnknown, true),
            isNull(vendorWatchInvitationsTable.acceptedAt),
          ))
          .returning({ id: vendorWatchInvitationsTable.id });
        if (!markedRejected) {
          throw new Error("Invitation could not be marked as a confirmed delivery rejection");
        }
        await db.delete(vendorWatchInvitationsTable)
          .where(and(
            eq(vendorWatchInvitationsTable.id, claimedInvitation.id),
            isNull(vendorWatchInvitationsTable.acceptedAt),
          ));
      } catch (cleanupError) {
        request.log.error(
          {
            err: cleanupError,
            workspaceId: workspace.id,
            invitationId: claimedInvitation.id,
            deliveryOutcome: "rejected",
          },
          "Could not remove workspace invitation after confirmed email rejection",
        );
        response.status(503).json({
          error: "Invitation email was rejected; automatic cleanup is queued and may take time. Revoke the retained invitation before retrying",
          invitationId: claimedInvitation.id,
        });
        return;
      }
    }
    request.log.error(
      {
        err: error,
        workspaceId: workspace.id,
        invitationId: claimedInvitation.id,
        deliveryOutcome: confirmedRejection ? "rejected" : "unknown",
      },
      "Workspace invitation email delivery failed",
    );
    if (confirmedRejection) {
      response.status(503).json({ error: "Invitation email could not be delivered; no invitation was retained" });
    } else {
      response.status(503).json({
        error: "Invitation email delivery status is unknown; the invitation was retained to protect any link already sent",
        invitationId: claimedInvitation.id,
      });
    }
    return;
  }
  const [deliveredInvitation] = await db.update(vendorWatchInvitationsTable)
    .set({ deliveryUnknown: false })
    .where(eq(vendorWatchInvitationsTable.id, claimedInvitation.id))
    .returning();
  if (!deliveredInvitation) {
    response.status(503).json({
      error: "Invitation email delivery status is unknown; the invitation was retained to protect any link already sent",
      invitationId: claimedInvitation.id,
    });
    return;
  }
  response.status(201).json(InviteWorkspaceMemberResponse.parse({
    id: deliveredInvitation.id,
    workspaceId: deliveredInvitation.workspaceId,
    email: deliveredInvitation.email,
    expiresAt: deliveredInvitation.expiresAt,
    actorUserId: deliveredInvitation.actorUserId,
    deliveryUnknown: deliveredInvitation.deliveryUnknown,
    deliveryRejectedCleanupPending: deliveredInvitation.deliveryRejectedAt !== null,
    acceptedAt: deliveredInvitation.acceptedAt,
    createdAt: deliveredInvitation.createdAt,
  }));
});

router.delete(
  "/workspaces/:workspaceId/invitations/:invitationId",
  async (request, response): Promise<void> => {
    if (!originForInvitation(request)) {
      response.status(403).json({ error: "A validated request Origin is required" });
      return;
    }
    const userId = getVendorWatchUserId(request);
    if (!userId) {
      response.status(401).json({ error: "A signed-in Clerk identity is required" });
      return;
    }
    const params = RevokeWorkspaceInvitationParams.safeParse(request.params);
    if (!params.success) {
      response.status(400).json({ error: params.error.message });
      return;
    }
    if (!await isSameWorkspaceAdministrator(request, userId, params.data.workspaceId)) {
      response.status(403).json({ error: "Administrator access to the same workspace is required" });
      return;
    }
    const [revoked] = await db
      .update(vendorWatchInvitationsTable)
      .set({ revokedAt: new Date(), revokedBy: userId })
      .where(and(
        eq(vendorWatchInvitationsTable.id, params.data.invitationId),
        eq(vendorWatchInvitationsTable.workspaceId, params.data.workspaceId),
        isNull(vendorWatchInvitationsTable.acceptedAt),
        isNull(vendorWatchInvitationsTable.revokedAt),
        gt(vendorWatchInvitationsTable.expiresAt, new Date()),
      ))
      .returning({ id: vendorWatchInvitationsTable.id });
    if (!revoked) {
      response.status(409).json({
        error: "Invitation is accepted, revoked, expired, or no longer available. Refresh pending invitations before trying again",
      });
      return;
    }
    response.sendStatus(204);
  },
);

router.post("/workspace-invitations/accept", async (request, response): Promise<void> => {
  if (!originForInvitation(request)) {
    response.status(403).json({ error: "This request origin is not authorized" });
    return;
  }
  const userId = getVendorWatchUserId(request);
  if (!userId) {
    response.status(401).json({ error: "A signed-in Clerk identity is required" });
    return;
  }
  const body = AcceptWorkspaceInvitationBody.safeParse(request.body);
  if (!body.success) {
    response.status(400).json({ error: body.error.message });
    return;
  }
  let emailVerification: Awaited<ReturnType<typeof getVendorWatchClerkEmailVerification>>;
  try {
    emailVerification = await getVendorWatchClerkEmailVerification(userId);
  } catch (error) {
    request.log.warn({ err: error, userId }, "Clerk identity verification service unavailable");
    response.status(503).json({ error: "Identity verification is temporarily unavailable; retry invitation acceptance" });
    return;
  }
  const verifiedEmailSet = new Set(
    emailVerification.verifiedEmails.map(normalizeWorkspaceInvitationEmail),
  );
  const unverifiedEmailSet = new Set(
    emailVerification.unverifiedEmails.map(normalizeWorkspaceInvitationEmail),
  );
  const currentTokenHash = hashWorkspaceInvitationToken(body.data.token);
  let joined: {
    workspace: typeof vendorWatchWorkspacesTable.$inferSelect;
    membership: typeof vendorWatchMembersTable.$inferSelect;
  };
  try {
    joined = await db.transaction(async (transaction) => {
      const [invitation] = await transaction
        .select()
        .from(vendorWatchInvitationsTable)
        .where(eq(vendorWatchInvitationsTable.tokenHash, currentTokenHash))
        .for("update")
        .limit(1);
      if (
        !invitation ||
        invitation.acceptedAt ||
        invitation.revokedAt ||
        invitation.expiresAt <= new Date()
      ) {
        throw new Error("INVITATION_UNAVAILABLE");
      }
      const invitationEmail = normalizeWorkspaceInvitationEmail(invitation.email);
      if (!verifiedEmailSet.has(invitationEmail)) {
        if (unverifiedEmailSet.has(invitationEmail)) {
          throw new Error("INVITATION_EMAIL_UNVERIFIED");
        }
        throw new Error("INVITATION_EMAIL_MISMATCH");
      }
      const [existingMembership] = await transaction
        .select()
        .from(vendorWatchMembersTable)
        .where(and(
          eq(vendorWatchMembersTable.userId, userId),
          eq(vendorWatchMembersTable.workspaceId, invitation.workspaceId),
        ))
        .limit(1)
        .for("update");
      if (existingMembership) throw new Error("MEMBERSHIP_EXISTS");
      const [accepted] = await transaction
        .update(vendorWatchInvitationsTable)
        .set({ acceptedAt: new Date(), acceptedBy: userId })
        .where(and(
          eq(vendorWatchInvitationsTable.id, invitation.id),
          isNull(vendorWatchInvitationsTable.acceptedAt),
        ))
        .returning();
      if (!accepted) throw new Error("INVITATION_UNAVAILABLE");
      const [membership] = await transaction
        .insert(vendorWatchMembersTable)
        .values({
          workspaceId: invitation.workspaceId,
          userId,
          role: "member",
          status: "active",
        })
        .onConflictDoNothing({
          target: [vendorWatchMembersTable.userId, vendorWatchMembersTable.workspaceId],
        })
        .returning();
      if (!membership) throw new Error("MEMBERSHIP_EXISTS");
      const [workspace] = await transaction
        .select()
        .from(vendorWatchWorkspacesTable)
        .where(eq(vendorWatchWorkspacesTable.id, invitation.workspaceId))
        .limit(1);
      if (!workspace) throw new Error("INVITATION_UNAVAILABLE");
      await transaction
        .update(vendorWatchWorkspaceAccessRequestsTable)
        .set({
          status: "invited",
          invitationId: invitation.id,
          invitedAt: invitation.createdAt,
          invitedBy: invitation.actorUserId,
        })
        .where(and(
          eq(vendorWatchWorkspaceAccessRequestsTable.workspaceId, invitation.workspaceId),
          eq(vendorWatchWorkspaceAccessRequestsTable.userId, userId),
          eq(vendorWatchWorkspaceAccessRequestsTable.status, "pending"),
          sql`lower(trim(${vendorWatchWorkspaceAccessRequestsTable.email})) = ${invitationEmail}`,
        ));
      return { workspace, membership: membership! };
    });
  } catch (error) {
    if (error instanceof Error && error.message === "INVITATION_EMAIL_UNVERIFIED") {
      response.status(403).json({
        code: "INVITATION_EMAIL_UNVERIFIED",
        error: "The invited email address is on this account but has not been verified",
      });
      return;
    }
    if (error instanceof Error && error.message === "INVITATION_EMAIL_MISMATCH") {
      response.status(409).json({
        code: "INVITATION_EMAIL_MISMATCH",
        error: "The invited email address is not on this account",
      });
      return;
    }
    if (error instanceof Error && error.message === "INVITATION_UNAVAILABLE") {
      response.status(409).json({
        code: "INVITATION_UNAVAILABLE",
        error: "Invitation is expired, accepted, revoked, or unavailable",
      });
      return;
    }
    if (error instanceof Error && error.message === "MEMBERSHIP_EXISTS") {
      response.status(409).json({
        code: "MEMBERSHIP_EXISTS",
        error: "This identity already has a workspace membership; invitation cannot change existing access",
      });
      return;
    }
    request.log.error({ err: error }, "Workspace invitation acceptance failed");
    response.status(503).json({ error: "Invitation acceptance is temporarily unavailable" });
    return;
  }
  try {
    response.cookie(
      VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE,
      createVendorWatchSessionToken({
        id: userId,
        role: joined.membership.role,
        workspaceId: joined.membership.workspaceId,
      }),
      workspaceCookieOptions(),
    );
  } catch (error) {
    request.log.error({ err: error }, "Could not create active workspace session");
    response.status(503).json({ error: "Invitation accepted; workspace session configuration is unavailable" });
    return;
  }
  response.json(AcceptWorkspaceInvitationResponse.parse(
    workspaceMembership(joined.workspace, joined.membership),
  ));
});

export default router;