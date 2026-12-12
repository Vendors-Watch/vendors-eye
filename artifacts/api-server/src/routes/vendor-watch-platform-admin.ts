import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { Router, type IRouter } from "express";
import {
  aiProviderSettingsTable,
  db,
  vendorWatchFeedbackTable,
  vendorWatchGoogleIdentitiesTable,
  vendorWatchMembersTable,
  vendorWatchPasswordCredentialsTable,
  vendorWatchSubscriptionsTable,
  vendorWatchPlatformUserSuspensionsTable,
  vendorWatchScanRunsTable,
  vendorWatchWorkspacesTable,
  sourceSnapshotsTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorWatchAdminAuditLogsTable,
  workspaceExposureProfilesTable,
  vendorsTable,
  vendorSourcesTable,
  productAnnouncementsTable,
} from "@workspace/db";
import {
  ListAdminAuditResponse,
  ListPlatformFeedbackQueryParams,
  ListPlatformFeedbackResponse,
  ListPlatformProvidersResponse,
  GetPlatformSourceHealthResponse,
  type AdminScanRunOutput,
  UpdatePlatformSourceParams,
  UpdatePlatformSourceBody,
  UpdatePlatformSourceResponse,
  UpdatePlatformFeedbackParams,
  UpdatePlatformFeedbackBody,
  UpdatePlatformFeedbackResponse,
  GetPlatformAiProviderSettingsResponse,
  GetPlatformOverviewResponse,
  UpdatePlatformAiProviderSettingsBody,
  UpdatePlatformAiProviderSettingsResponse,
  ListPlatformAnnouncementsResponse,
  CreatePlatformAnnouncementBody,
  CreatePlatformAnnouncementResponse,
  UpdatePlatformAnnouncementParams,
  UpdatePlatformAnnouncementBody,
  UpdatePlatformAnnouncementResponse,
  ListPlatformUsersQueryParams,
  ListPlatformUsersResponse,
  UpdatePlatformUserAccessParams,
  UpdatePlatformUserAccessBody,
  UpdatePlatformUserAccessResponse,
  ListPlatformWorkspacesQueryParams,
  ListPlatformWorkspacesResponse,
} from "@workspace/api-zod";
import {
  aiProviderSettingsResponse,
  getOrCreateAiProviderSettings,
  isAiProviderAvailable,
} from "../lib/vendor-watch-analysis";
import { describeSourceFailure, ensureWorkspaceCatalog } from "../lib/vendor-watch-collector";
import { getWorkspaceEntitlements } from "../lib/vendor-watch-entitlements";
import {
  getProductAnnouncementAuditEvents,
  VENDOR_WATCH_PRODUCT_ANNOUNCEMENT_AUDIT_ACTIONS,
} from "../lib/vendor-watch-product-announcements";
import { isConfiguredPlatformOperator } from "../lib/vendor-watch-auth";

const router: IRouter = Router();

function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function subscriptionSnapshot(subscription: {
  plan: string;
  status: string;
  updatedAt: Date;
  lastEventOccurredAt: Date | null;
  currentPeriodEndsAt: Date | null;
  cancelAtPeriodEnd: boolean | null;
} | null) {
  if (!subscription) return null;
  return {
    plan: subscription.plan,
    status: subscription.status,
    source: subscription.lastEventOccurredAt ? "paddle_webhook" as const : "local_record" as const,
    updatedAt: subscription.updatedAt,
    providerEventAt: subscription.lastEventOccurredAt,
    currentPeriodEndsAt: subscription.currentPeriodEndsAt,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd ?? false,
  };
}

const accountIdentityCte = sql`
  WITH identity_events AS (
    SELECT ${vendorWatchMembersTable.userId} AS user_id,
      ${vendorWatchMembersTable.createdAt} AS created_at,
      NULL::text AS email,
      NULL::text AS auth_provider
    FROM ${vendorWatchMembersTable}
    UNION ALL
    SELECT ${vendorWatchGoogleIdentitiesTable.userId},
      ${vendorWatchGoogleIdentitiesTable.createdAt},
      ${vendorWatchGoogleIdentitiesTable.verifiedEmail},
      'google'::text
    FROM ${vendorWatchGoogleIdentitiesTable}
    UNION ALL
    SELECT ${vendorWatchPasswordCredentialsTable.userId},
      ${vendorWatchPasswordCredentialsTable.createdAt},
      ${vendorWatchPasswordCredentialsTable.email},
      'password'::text
    FROM ${vendorWatchPasswordCredentialsTable}
    WHERE ${vendorWatchPasswordCredentialsTable.emailVerifiedAt} IS NOT NULL
  ),
  account_records AS (
    SELECT user_id, MIN(created_at) AS created_at,
      MAX(email) AS email, MAX(auth_provider) AS auth_provider
    FROM identity_events
    GROUP BY user_id
  )
`;

function platformAnnouncementResponse(row: typeof productAnnouncementsTable.$inferSelect) {
  return {
    ...row,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

router.get("/users", async (req, res): Promise<void> => {
  const query = ListPlatformUsersQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const search = `%${escapeLikePattern(query.data.q.trim())}%`;
  const searchCondition = query.data.q.trim()
    ? sql`(
        a.user_id ILIKE ${search}
        OR COALESCE(a.email, '') ILIKE ${search}
        OR EXISTS (
          SELECT 1 FROM ${vendorWatchMembersTable} m
          WHERE m.user_id = a.user_id
            AND m.workspace_id <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}
            AND COALESCE(m.display_name, '') ILIKE ${search}
        )
      )`
    : sql`TRUE`;
  const pageOffset = (query.data.page - 1) * query.data.pageSize;
  const [countResult, userResult] = await Promise.all([
    db.execute(sql`${accountIdentityCte}
      SELECT COUNT(*)::int AS total
      FROM account_records a
      WHERE ${searchCondition}
    `),
    db.execute(sql`${accountIdentityCte}
      SELECT a.user_id AS id, a.email, a.created_at AS "createdAt",
        s.suspended_at AS "suspendedAt"
      FROM account_records a
      LEFT JOIN ${vendorWatchPlatformUserSuspensionsTable} s ON s.user_id = a.user_id
      WHERE ${searchCondition}
      ORDER BY a.created_at DESC, a.user_id
      LIMIT ${query.data.pageSize} OFFSET ${pageOffset}
    `),
  ]);
  const users = userResult.rows as Array<{
    id: string;
    email: string | null;
    createdAt: Date | null;
    suspendedAt: Date | null;
  }>;
  const userIds = users.map((user) => user.id);
  const membershipRows = userIds.length > 0
    ? await db.select({
      userId: vendorWatchMembersTable.userId,
      workspaceId: vendorWatchMembersTable.workspaceId,
      workspaceName: vendorWatchWorkspacesTable.name,
      role: vendorWatchMembersTable.role,
      status: vendorWatchMembersTable.status,
      ownerUserId: vendorWatchWorkspacesTable.createdBy,
      onboardingComplete: workspaceExposureProfilesTable.onboardingComplete,
      plan: vendorWatchSubscriptionsTable.plan,
      subscriptionStatus: vendorWatchSubscriptionsTable.status,
      subscriptionUpdatedAt: vendorWatchSubscriptionsTable.updatedAt,
      providerEventAt: vendorWatchSubscriptionsTable.lastEventOccurredAt,
      currentPeriodEndsAt: vendorWatchSubscriptionsTable.currentPeriodEndsAt,
      cancelAtPeriodEnd: vendorWatchSubscriptionsTable.cancelAtPeriodEnd,
    })
      .from(vendorWatchMembersTable)
      .innerJoin(vendorWatchWorkspacesTable, eq(
        vendorWatchWorkspacesTable.id,
        vendorWatchMembersTable.workspaceId,
      ))
      .leftJoin(workspaceExposureProfilesTable, eq(
        workspaceExposureProfilesTable.workspaceId,
        vendorWatchMembersTable.workspaceId,
      ))
      .leftJoin(vendorWatchSubscriptionsTable, eq(
        vendorWatchSubscriptionsTable.workspaceId,
        sql`COALESCE(${vendorWatchWorkspacesTable.billingOwnerWorkspaceId}, ${vendorWatchWorkspacesTable.id})`,
      ))
      .where(and(
        inArray(vendorWatchMembersTable.userId, userIds),
        sql`${vendorWatchMembersTable.workspaceId} <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}`,
      ))
      .orderBy(vendorWatchWorkspacesTable.name)
    : [];
  const membershipsByUser = new Map<string, typeof membershipRows>();
  for (const row of membershipRows) {
    const memberships = membershipsByUser.get(row.userId) ?? [];
    memberships.push(row);
    membershipsByUser.set(row.userId, memberships);
  }
  const total = Number((countResult.rows[0] as { total: number }).total);
  const page = {
    page: query.data.page,
    pageSize: query.data.pageSize,
    total,
    generatedAt: new Date(),
    items: users.map((user) => ({
      id: user.id,
      email: user.email,
      createdAt: user.createdAt,
      accessStatus: user.suspendedAt ? "suspended" as const : "active" as const,
      suspendedAt: user.suspendedAt,
      memberships: (membershipsByUser.get(user.id) ?? []).map((membership) => ({
        workspaceId: membership.workspaceId,
        workspaceName: membership.workspaceName,
        role: membership.role,
        status: membership.status,
        isOwner: membership.ownerUserId === user.id,
        onboardingComplete: membership.onboardingComplete,
        subscription: subscriptionSnapshot(membership.plan ? {
          plan: membership.plan,
          status: membership.subscriptionStatus!,
          updatedAt: membership.subscriptionUpdatedAt!,
          lastEventOccurredAt: membership.providerEventAt,
          currentPeriodEndsAt: membership.currentPeriodEndsAt,
          cancelAtPeriodEnd: membership.cancelAtPeriodEnd,
        } : null),
      })),
    })),
  };
  res.set("Cache-Control", "no-store");
  res.json(ListPlatformUsersResponse.parse(page));
});

router.patch("/users/:userId/access", async (req, res): Promise<void> => {
  const params = UpdatePlatformUserAccessParams.safeParse(req.params);
  const body = UpdatePlatformUserAccessBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: !params.success ? params.error.message : body.error!.message });
    return;
  }
  const reason = body.data.reason.trim();
  if (reason.length < 3) {
    res.status(400).json({ error: "Provide a reason of at least three characters" });
    return;
  }
  const [target] = await db.execute(sql`${accountIdentityCte}
    SELECT user_id AS id, email, auth_provider AS "authProvider"
    FROM account_records
    WHERE user_id = ${params.data.userId}
    LIMIT 1
  `).then((result) => result.rows as Array<{
    id: string;
    email: string | null;
    authProvider: "google" | "password" | null;
  }>);
  if (!target) {
    res.status(404).json({ error: "Customer account not found" });
    return;
  }
  if (body.data.action === "suspend" && await isConfiguredPlatformOperator({
    id: target.id,
    role: "member",
    ...(target.email ? { email: target.email } : {}),
    ...(target.authProvider ? { authProvider: target.authProvider } : {}),
  })) {
    res.status(409).json({ error: "Platform operator accounts cannot be suspended here" });
    return;
  }
  const actorUserId = req.vendorWatchUser!.id;
  const result = await db.transaction(async (tx) => {
    if (body.data.action === "suspend") {
      const [created] = await tx.insert(vendorWatchPlatformUserSuspensionsTable)
        .values({ userId: target.id, actorUserId, reason, suspendedAt: new Date() })
        .onConflictDoNothing()
        .returning();
      if (!created) return null;
      await tx.insert(vendorWatchAdminAuditLogsTable).values({
        workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        actorUserId,
        action: "platform.user_access_suspended",
        targetType: "customer_user",
        targetId: target.id,
        metadata: { result: "suspended", reason },
      });
      return { userId: target.id, accessStatus: "suspended" as const, suspendedAt: created.suspendedAt };
    }

    const [removed] = await tx.delete(vendorWatchPlatformUserSuspensionsTable)
      .where(eq(vendorWatchPlatformUserSuspensionsTable.userId, target.id))
      .returning();
    if (!removed) return null;
    await tx.insert(vendorWatchAdminAuditLogsTable).values({
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      actorUserId,
      action: "platform.user_access_restored",
      targetType: "customer_user",
      targetId: target.id,
      metadata: { result: "restored", reason, previousReason: removed.reason },
    });
    return { userId: target.id, accessStatus: "active" as const, suspendedAt: null };
  });
  if (!result) {
    res.status(409).json({ error: `Account is already ${body.data.action === "suspend" ? "suspended" : "active"}` });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json(UpdatePlatformUserAccessResponse.parse(result));
});

router.get("/workspaces", async (req, res): Promise<void> => {
  const query = ListPlatformWorkspacesQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const search = `%${escapeLikePattern(query.data.q.trim())}%`;
  const searchCondition = query.data.q.trim()
    ? sql`(
        w.id ILIKE ${search}
        OR w.name ILIKE ${search}
        OR w.created_by ILIKE ${search}
        OR COALESCE(owner.email, '') ILIKE ${search}
      )`
    : sql`TRUE`;
  const pageOffset = (query.data.page - 1) * query.data.pageSize;
  const [countResult, workspaceResult] = await Promise.all([
    db.execute(sql`${accountIdentityCte}
      SELECT COUNT(*)::int AS total
      FROM ${vendorWatchWorkspacesTable} w
      LEFT JOIN account_records owner ON owner.user_id = w.created_by
      WHERE w.id <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}
        AND ${searchCondition}
    `),
    db.execute(sql`${accountIdentityCte}
      SELECT w.id, w.name, w.created_at AS "createdAt",
        w.created_by AS "ownerUserId", owner.email AS "ownerEmail",
        (SELECT COUNT(*)::int FROM ${vendorWatchMembersTable} m
          WHERE m.workspace_id = w.id AND m.status = 'active') AS "memberCount",
        w.billing_owner_workspace_id AS "billingOwnerWorkspaceId",
        billing_owner.name AS "billingOwnerWorkspaceName",
        profile.onboarding_complete AS "onboardingComplete",
        profile.company_name AS "companyName",
        sub.plan, sub.status, sub.updated_at AS "subscriptionUpdatedAt",
        sub.last_event_occurred_at AS "providerEventAt",
        sub.current_period_ends_at AS "currentPeriodEndsAt",
        sub.cancel_at_period_end AS "cancelAtPeriodEnd"
      FROM ${vendorWatchWorkspacesTable} w
      LEFT JOIN account_records owner ON owner.user_id = w.created_by
      LEFT JOIN ${vendorWatchWorkspacesTable} billing_owner
        ON billing_owner.id = w.billing_owner_workspace_id
      LEFT JOIN ${workspaceExposureProfilesTable} profile ON profile.workspace_id = w.id
      LEFT JOIN ${vendorWatchSubscriptionsTable} sub
        ON sub.workspace_id = COALESCE(w.billing_owner_workspace_id, w.id)
      WHERE w.id <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}
        AND ${searchCondition}
      ORDER BY w.created_at DESC, w.id
      LIMIT ${query.data.pageSize} OFFSET ${pageOffset}
    `),
  ]);
  const total = Number((countResult.rows[0] as { total: number }).total);
  const items = (workspaceResult.rows as Array<{
    id: string;
    name: string;
    createdAt: Date;
    ownerUserId: string;
    ownerEmail: string | null;
    memberCount: number;
    billingOwnerWorkspaceId: string | null;
    billingOwnerWorkspaceName: string | null;
    onboardingComplete: boolean | null;
    companyName: string | null;
    plan: string | null;
    status: string | null;
    subscriptionUpdatedAt: Date | null;
    providerEventAt: Date | null;
    currentPeriodEndsAt: Date | null;
    cancelAtPeriodEnd: boolean | null;
  }>).map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    createdAt: workspace.createdAt,
    ownerUserId: workspace.ownerUserId,
    ownerEmail: workspace.ownerEmail,
    memberCount: Number(workspace.memberCount),
    billingOwnerWorkspaceId: workspace.billingOwnerWorkspaceId,
    billingOwnerWorkspaceName: workspace.billingOwnerWorkspaceName,
    onboardingComplete: workspace.onboardingComplete,
    companyName: workspace.companyName,
    subscription: subscriptionSnapshot(workspace.plan ? {
      plan: workspace.plan,
      status: workspace.status!,
      updatedAt: workspace.subscriptionUpdatedAt!,
      lastEventOccurredAt: workspace.providerEventAt,
      currentPeriodEndsAt: workspace.currentPeriodEndsAt,
      cancelAtPeriodEnd: workspace.cancelAtPeriodEnd,
    } : null),
  }));
  res.set("Cache-Control", "no-store");
  res.json(ListPlatformWorkspacesResponse.parse({
    page: query.data.page,
    pageSize: query.data.pageSize,
    total,
    generatedAt: new Date(),
    items,
  }));
});

function isSafeAnnouncementHref(href: string) {
  return href.startsWith("/") && !href.startsWith("//");
}

router.get("/announcements", async (_req, res): Promise<void> => {
  const rows = await db.select().from(productAnnouncementsTable)
    .orderBy(desc(productAnnouncementsTable.updatedAt), desc(productAnnouncementsTable.createdAt));
  res.set("Cache-Control", "no-store");
  res.json(ListPlatformAnnouncementsResponse.parse(rows.map(platformAnnouncementResponse)));
});

router.post("/announcements", async (req, res): Promise<void> => {
  const body = CreatePlatformAnnouncementBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const title = body.data.title.trim();
  const message = body.data.message.trim();
  const href = body.data.href.trim();
  if (!title || !message || !isSafeAnnouncementHref(href)) {
    res.status(400).json({ error: "Provide a title, update details, and an internal Vendors Eye link" });
    return;
  }
  const now = new Date();
  const [created] = await db.insert(productAnnouncementsTable).values({
    id: randomUUID(),
    title,
    message,
    href,
    status: "draft",
    publishedAt: null,
    createdAt: now,
    updatedAt: now,
  }).returning();
  res.status(201).json(CreatePlatformAnnouncementResponse.parse(platformAnnouncementResponse(created!)));
});

router.patch("/announcements/:announcementId", async (req, res): Promise<void> => {
  const params = UpdatePlatformAnnouncementParams.safeParse(req.params);
  const body = UpdatePlatformAnnouncementBody.safeParse(req.body);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const update = {
    ...body.data,
    ...(body.data.title !== undefined ? { title: body.data.title.trim() } : {}),
    ...(body.data.message !== undefined ? { message: body.data.message.trim() } : {}),
    ...(body.data.href !== undefined ? { href: body.data.href.trim() } : {}),
  };
  if (
    (update.title !== undefined && !update.title)
    || (update.message !== undefined && !update.message)
    || (update.href !== undefined && !isSafeAnnouncementHref(update.href))
  ) {
    res.status(400).json({ error: "Provide non-empty update text and an internal Vendors Eye link" });
    return;
  }
  const [existing] = await db.select().from(productAnnouncementsTable)
    .where(eq(productAnnouncementsTable.id, params.data.announcementId));
  if (!existing) {
    res.status(404).json({ error: "Product announcement not found" });
    return;
  }
  if (
    (existing.status === "archived" && update.status !== undefined && update.status !== "archived")
    || (existing.status === "published" && update.status === "draft")
  ) {
    res.status(400).json({ error: "Announcement status cannot move backward after publishing or archiving" });
    return;
  }
  const status = update.status ?? existing.status;
  const updated = await db.transaction(async (tx) => {
    const [updatedRow] = await tx.update(productAnnouncementsTable).set({
      ...update,
      publishedAt: status === "published" ? existing.publishedAt ?? new Date() : existing.publishedAt,
      updatedAt: new Date(),
    }).where(eq(productAnnouncementsTable.id, params.data.announcementId)).returning();
    if (!updatedRow) return null;

    const events = getProductAnnouncementAuditEvents(existing, updatedRow);
    if (events.length > 0) {
      await tx.insert(vendorWatchAdminAuditLogsTable).values(events.map((event) => ({
        workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        actorUserId: req.vendorWatchUser!.id,
        action: event.action,
        targetType: "product_announcement",
        targetId: updatedRow.id,
        metadata: event.metadata,
      })));
    }
    return updatedRow;
  });
  if (!updated) {
    res.status(404).json({ error: "Product announcement not found" });
    return;
  }
  res.json(UpdatePlatformAnnouncementResponse.parse(platformAnnouncementResponse(updated!)));
});

router.get("/providers", async (_req, res): Promise<void> => {
  await ensureWorkspaceCatalog(VENDOR_WATCH_DEFAULT_WORKSPACE_ID);
  const rows = await db
    .select({
      id: vendorSourcesTable.id,
      vendorName: vendorsTable.name,
      vendorSlug: vendorsTable.slug,
      name: vendorSourcesTable.name,
      url: vendorSourcesTable.url,
      sourceType: vendorSourcesTable.sourceType,
      enabled: vendorSourcesTable.enabled,
    })
    .from(vendorSourcesTable)
    .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
    .where(eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID))
    .orderBy(vendorsTable.name, vendorSourcesTable.name);
  res.set("Cache-Control", "no-store");
  res.json(ListPlatformProvidersResponse.parse(rows));
});

router.get("/source-health", async (_req, res): Promise<void> => {
  const freshnessWindowHours = 24;
  const staleBefore = new Date(Date.now() - freshnessWindowHours * 60 * 60 * 1000);
  const workspaces = await db
    .select({
      id: vendorWatchWorkspacesTable.id,
      name: vendorWatchWorkspacesTable.name,
      createdAt: vendorWatchWorkspacesTable.createdAt,
    })
    .from(vendorWatchWorkspacesTable)
    .where(sql`${vendorWatchWorkspacesTable.id} <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}`)
    .orderBy(vendorWatchWorkspacesTable.name, vendorWatchWorkspacesTable.id);

  const workspaceIds = workspaces.map((workspace) => workspace.id);
  const [sourceRows, providerRows, scanRows] = workspaceIds.length
    ? await Promise.all([
      db
        .select({
          id: vendorSourcesTable.id,
          vendorId: vendorsTable.id,
          workspaceId: vendorsTable.workspaceId,
          vendorName: vendorsTable.name,
          vendorSlug: vendorsTable.slug,
          name: vendorSourcesTable.name,
          enabled: vendorSourcesTable.enabled,
          monitored: vendorsTable.monitored,
          lastChecked: vendorSourcesTable.lastChecked,
          lastError: vendorSourcesTable.lastError,
          lastSuccessfulSnapshotAt: sql<Date | null>`(
            select max(${sourceSnapshotsTable.fetchedAt})
            from ${sourceSnapshotsTable}
            where ${sourceSnapshotsTable.sourceId} = ${vendorSourcesTable.id}
          )`,
        })
        .from(vendorSourcesTable)
        .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
        .where(inArray(vendorsTable.workspaceId, workspaceIds))
        .orderBy(vendorsTable.workspaceId, vendorsTable.name, vendorSourcesTable.name),
      db
        .select({
          id: vendorsTable.id,
          workspaceId: vendorsTable.workspaceId,
          name: vendorsTable.name,
          monitored: vendorsTable.monitored,
        })
        .from(vendorsTable)
        .where(inArray(vendorsTable.workspaceId, workspaceIds))
        .orderBy(vendorsTable.workspaceId, vendorsTable.name),
      db.execute(sql`
        with ranked_scans as (
          select
            id,
            workspace_id as "workspaceId",
            status,
            actor_user_id as "actorUserId",
            sources_checked as "sourcesChecked",
            changes_detected as "changesDetected",
            unchanged,
            failed,
            scanned_providers as "scannedProviders",
            excluded_providers as "excludedProviders",
            started_at as "startedAt",
            completed_at as "completedAt",
            error,
            row_number() over (
              partition by workspace_id
              order by started_at desc, id desc
            ) as workspace_rank
          from vendor_watch_scan_runs
          where workspace_id in (${sql.join(workspaceIds.map((id) => sql`${id}`), sql`, `)})
        )
        select id, "workspaceId", status, "actorUserId", "sourcesChecked",
          "changesDetected", unchanged, failed, "scannedProviders", "excludedProviders",
          "startedAt", "completedAt", error
        from ranked_scans
        where workspace_rank <= 5
        order by "workspaceId", "startedAt" desc, id desc
      `),
    ])
    : [[], [] as Array<{
      id: number;
      workspaceId: string;
      name: string;
      monitored: boolean;
    }>, { rows: [] }];

  type ScanRow = {
    id: number;
    workspaceId: string;
    status: "running" | "completed" | "failed" | "abandoned";
    actorUserId: string | null;
    sourcesChecked: number;
    changesDetected: number;
    unchanged: number;
    failed: number;
    scannedProviders: Array<{ id: number; name: string }> | null;
    excludedProviders: Array<{ id: number; name: string }> | null;
    startedAt: Date;
    completedAt: Date | null;
    error: string | null;
  };
  const scansByWorkspace = new Map<string, AdminScanRunOutput[]>();
  for (const scan of scanRows.rows as ScanRow[]) {
    const recentScans = scansByWorkspace.get(scan.workspaceId) ?? [];
    recentScans.push({
      ...scan,
      startedAt: new Date(scan.startedAt),
      completedAt: scan.completedAt ? new Date(scan.completedAt) : null,
    });
    scansByWorkspace.set(scan.workspaceId, recentScans);
  }

  const entitlementsByWorkspace = new Map(await Promise.all(
    workspaces.map(async (workspace) => [
      workspace.id,
      await getWorkspaceEntitlements(workspace.id),
    ] as const),
  ));
  const eligibleVendorIdsByWorkspace = new Map<string, Set<number>>();
  for (const workspace of workspaces) {
    const allowedCount = entitlementsByWorkspace.get(workspace.id)?.maxMonitoredProviders ?? 0;
    const eligibleVendorIds = providerRows
      .filter((vendor) => vendor.workspaceId === workspace.id && vendor.monitored)
      .slice(0, allowedCount)
      .map((vendor) => vendor.id);
    eligibleVendorIdsByWorkspace.set(workspace.id, new Set(eligibleVendorIds));
  }

  const sourcesByWorkspace = new Map<string, Array<{
    id: number;
    vendorId: number;
    vendorName: string;
    vendorSlug: string;
    name: string;
    enabled: boolean;
    monitored: boolean;
    scanEligible: boolean;
    status: "healthy" | "failed" | "stale" | "paused" | "out_of_scope";
    lastChecked: Date | null;
    lastSuccessfulSnapshotAt: Date | null;
    lastError: string | null;
  }>>();
  for (const source of sourceRows) {
    const active = source.enabled && source.monitored;
    const scanEligible = active
      && (eligibleVendorIdsByWorkspace.get(source.workspaceId)?.has(source.vendorId) ?? false);
    const snapshotAt = source.lastSuccessfulSnapshotAt
      ? new Date(source.lastSuccessfulSnapshotAt)
      : null;
    const lastError = source.lastError
      ? describeSourceFailure(new Error(source.lastError))
      : null;
    const status = !active
      ? "paused"
      : !scanEligible
        ? "out_of_scope"
        : lastError
        ? "failed"
        : !snapshotAt || snapshotAt < staleBefore
          ? "stale"
          : "healthy";
    const workspaceSources = sourcesByWorkspace.get(source.workspaceId) ?? [];
    workspaceSources.push({
      id: source.id,
      vendorId: source.vendorId,
      vendorName: source.vendorName,
      vendorSlug: source.vendorSlug,
      name: source.name,
      enabled: source.enabled,
      monitored: source.monitored,
      scanEligible,
      status,
      lastChecked: source.lastChecked,
      lastSuccessfulSnapshotAt: snapshotAt,
      lastError: scanEligible ? lastError : null,
    });
    sourcesByWorkspace.set(source.workspaceId, workspaceSources);
  }

  const healthWorkspaces = workspaces.map((workspace) => {
    const sources = sourcesByWorkspace.get(workspace.id) ?? [];
    const recentScans = scansByWorkspace.get(workspace.id) ?? [];
    const latestScan = recentScans[0] ?? null;
    const monitoredSources = sources.filter((source) => source.scanEligible);
    const hasRecentSuccessfulScan = Boolean(
      latestScan
      && latestScan.status === "completed"
      && latestScan.startedAt >= staleBefore,
    );
    const hasCurrentSourceData = monitoredSources.every((source) => source.status === "healthy");
    const completeness = !latestScan
      ? "no_data"
      : hasRecentSuccessfulScan && latestScan.failed === 0 && hasCurrentSourceData
        ? "current"
        : "partial";
    return {
      ...workspace,
      completeness,
      monitoredSourceCount: monitoredSources.length,
      healthySourceCount: monitoredSources.filter((source) => source.status === "healthy").length,
      failedSourceCount: monitoredSources.filter((source) => source.status === "failed").length,
      staleSourceCount: monitoredSources.filter((source) => source.status === "stale").length,
      pausedSourceCount: sources.filter((source) => source.status === "paused").length,
      outOfScopeSourceCount: sources.filter((source) => source.status === "out_of_scope").length,
      latestScan,
      recentScans,
      sources,
    };
  });
  const currentWorkspaceCount = healthWorkspaces.filter((workspace) => workspace.completeness === "current").length;

  res.set("Cache-Control", "no-store");
  res.json(GetPlatformSourceHealthResponse.parse({
    generatedAt: new Date(),
    freshnessWindowHours,
    customerWorkspaceCount: healthWorkspaces.length,
    currentWorkspaceCount,
    incompleteWorkspaceCount: healthWorkspaces.length - currentWorkspaceCount,
    workspaces: healthWorkspaces,
  }));
});

router.patch("/sources/:sourceId", async (req, res): Promise<void> => {
  const params = UpdatePlatformSourceParams.safeParse(req.params);
  const body = UpdatePlatformSourceBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: !params.success ? params.error.message : body.error!.message });
    return;
  }

  const [existing] = await db
    .select({
      source: vendorSourcesTable,
      vendorName: vendorsTable.name,
      vendorSlug: vendorsTable.slug,
    })
    .from(vendorSourcesTable)
    .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(vendorSourcesTable.id, params.data.sourceId),
      eq(vendorsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    ))
    .limit(1);
  if (!existing) {
    res.status(404).json({ error: "Global provider source not found" });
    return;
  }

  const matchingSources = await db
    .select({ id: vendorSourcesTable.id })
    .from(vendorSourcesTable)
    .innerJoin(vendorsTable, eq(vendorSourcesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(vendorsTable.slug, existing.vendorSlug),
      eq(vendorSourcesTable.name, existing.source.name),
    ));
  const sourceIds = matchingSources.map((source) => source.id);
  const updated = await db.transaction(async (tx) => {
    if (sourceIds.length > 0) {
      const updatedRows = await tx.update(vendorSourcesTable)
        .set({ enabled: body.data.enabled })
        .where(inArray(vendorSourcesTable.id, sourceIds))
        .returning();
      const updatedCanonical = updatedRows.find((source) => source.id === existing.source.id);
      if (!updatedCanonical) throw new Error("Global source changed before the update could be saved");
      await tx.insert(vendorWatchAdminAuditLogsTable).values({
        workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        actorUserId: req.vendorWatchUser!.id,
        action: "platform.source_availability_updated",
        targetType: "provider_source",
        targetId: String(updatedCanonical.id),
        metadata: {
          vendorSlug: existing.vendorSlug,
          sourceName: updatedCanonical.name,
          previousEnabled: existing.source.enabled,
          enabled: updatedCanonical.enabled,
          workspacesUpdated: matchingSources.length,
        },
      });
      return updatedCanonical;
    }
    return null;
  });
  if (!updated) {
    res.status(404).json({ error: "Global provider source not found" });
    return;
  }

  res.set("Cache-Control", "no-store");
  res.json(UpdatePlatformSourceResponse.parse({
    id: updated.id,
    vendorName: existing.vendorName,
    vendorSlug: existing.vendorSlug,
    name: updated.name,
    url: updated.url,
    sourceType: updated.sourceType,
    enabled: updated.enabled,
  }));
});

router.get("/audit", async (_req, res): Promise<void> => {
  const rows = await db.select().from(vendorWatchAdminAuditLogsTable)
    .where(and(
      eq(vendorWatchAdminAuditLogsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
      inArray(vendorWatchAdminAuditLogsTable.action, [
        "ai.routing_updated",
        "platform.source_availability_updated",
        "platform.feedback_review_updated",
        "platform.user_access_suspended",
        "platform.user_access_restored",
        ...VENDOR_WATCH_PRODUCT_ANNOUNCEMENT_AUDIT_ACTIONS,
      ]),
    ))
    .orderBy(desc(vendorWatchAdminAuditLogsTable.createdAt), desc(vendorWatchAdminAuditLogsTable.id))
    .limit(100);
  res.set("Cache-Control", "no-store");
  res.json(ListAdminAuditResponse.parse(rows));
});

router.get("/feedback", async (req, res): Promise<void> => {
  const query = ListPlatformFeedbackQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  const conditions = [
    ...(query.data.status !== "all" ? [eq(vendorWatchFeedbackTable.status, query.data.status)] : []),
    ...(query.data.category !== "all" ? [eq(vendorWatchFeedbackTable.category, query.data.category)] : []),
    ...(query.data.rating === "unrated"
      ? [isNull(vendorWatchFeedbackTable.rating)]
      : query.data.rating !== "all"
        ? [eq(vendorWatchFeedbackTable.rating, Number(query.data.rating))]
        : []),
    ...(query.data.contextPath !== "all"
      ? [eq(vendorWatchFeedbackTable.contextPath, query.data.contextPath)]
      : []),
  ];

  const rows = await db
    .select({
      feedback: vendorWatchFeedbackTable,
      companyName: workspaceExposureProfilesTable.companyName,
      workspaceName: vendorWatchWorkspacesTable.name,
    })
    .from(vendorWatchFeedbackTable)
    .leftJoin(
      workspaceExposureProfilesTable,
      eq(workspaceExposureProfilesTable.workspaceId, vendorWatchFeedbackTable.workspaceId),
    )
    .leftJoin(
      vendorWatchWorkspacesTable,
      eq(vendorWatchWorkspacesTable.id, vendorWatchFeedbackTable.workspaceId),
    )
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(vendorWatchFeedbackTable.createdAt))
    .limit(200);

  res.set("Cache-Control", "no-store");
  res.json(ListPlatformFeedbackResponse.parse(
    rows.map(({ feedback, companyName, workspaceName }) => ({
      ...feedback,
      companyName,
      workspaceName: workspaceName ?? "Unregistered workspace",
    })),
  ));
});

router.patch("/feedback/:feedbackId", async (req, res): Promise<void> => {
  const params = UpdatePlatformFeedbackParams.safeParse(req.params);
  const body = UpdatePlatformFeedbackBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: !params.success ? params.error.message : body.error!.message });
    return;
  }

  const actor = req.vendorWatchUser?.id;
  if (!actor) {
    res.status(401).json({ error: "Authentication is required" });
    return;
  }

  const [existing] = await db.select().from(vendorWatchFeedbackTable)
    .where(eq(vendorWatchFeedbackTable.id, params.data.feedbackId))
    .limit(1);
  if (!existing) {
    res.status(404).json({ error: "Feedback not found" });
    return;
  }

  const internalNote = body.data.internalNote?.trim() || null;
  const updated = await db.transaction(async (tx) => {
    const [updatedFeedback] = await tx.update(vendorWatchFeedbackTable)
      .set({
        status: body.data.status,
        internalNote,
        statusUpdatedBy: actor,
        statusUpdatedAt: new Date(),
      })
      .where(eq(vendorWatchFeedbackTable.id, params.data.feedbackId))
      .returning();

    if (!updatedFeedback) throw new Error("Feedback changed before the review could be saved");

    await tx.insert(vendorWatchAdminAuditLogsTable).values({
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      actorUserId: actor,
      action: "platform.feedback_review_updated",
      targetType: "feedback",
      targetId: String(updatedFeedback.id),
      metadata: {
        workspaceId: updatedFeedback.workspaceId,
        previousStatus: existing.status,
        status: updatedFeedback.status,
        hasInternalNote: internalNote !== null,
      },
    });

    return updatedFeedback;
  });

  const [context] = await db
    .select({
      companyName: workspaceExposureProfilesTable.companyName,
      workspaceName: vendorWatchWorkspacesTable.name,
    })
    .from(vendorWatchWorkspacesTable)
    .leftJoin(
      workspaceExposureProfilesTable,
      eq(workspaceExposureProfilesTable.workspaceId, vendorWatchWorkspacesTable.id),
    )
    .where(eq(vendorWatchWorkspacesTable.id, updated.workspaceId))
    .limit(1);

  res.set("Cache-Control", "no-store");
  res.json(UpdatePlatformFeedbackResponse.parse({
    ...updated,
    companyName: context?.companyName ?? null,
    workspaceName: context?.workspaceName ?? "Unregistered workspace",
  }));
});

router.get("/ai/settings", async (_req, res): Promise<void> => {
  const settings = await getOrCreateAiProviderSettings();
  res.set("Cache-Control", "no-store");
  res.json(GetPlatformAiProviderSettingsResponse.parse(await aiProviderSettingsResponse(settings)));
});

router.patch("/ai/settings", async (req, res): Promise<void> => {
  const body = UpdatePlatformAiProviderSettingsBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  if (
    !(await isAiProviderAvailable(body.data.analysisPrimaryProvider)) ||
    (
      body.data.analysisFallbackProvider !== null &&
      !(await isAiProviderAvailable(body.data.analysisFallbackProvider))
    )
  ) {
    res.status(409).json({ error: "A selected AI provider is not connected" });
    return;
  }
  if (body.data.analysisPrimaryProvider === body.data.analysisFallbackProvider) {
    res.status(400).json({ error: "Primary and fallback providers must be different" });
    return;
  }

  const existing = await getOrCreateAiProviderSettings();
  const updated = await db.transaction(async (tx) => {
    const [updatedSettings] = await tx
      .update(aiProviderSettingsTable)
      .set({ ...body.data, updatedAt: new Date() })
      .where(and(
        eq(aiProviderSettingsTable.id, existing.id),
        eq(aiProviderSettingsTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
      ))
      .returning();

    if (!updatedSettings) throw new Error("AI provider settings could not be updated");

    await tx.insert(vendorWatchAdminAuditLogsTable).values({
      workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      actorUserId: req.vendorWatchUser!.id,
      action: "ai.routing_updated",
      targetType: "ai_provider_settings",
      targetId: String(updatedSettings.id),
      metadata: {
        previous: {
          primaryProvider: existing.analysisPrimaryProvider,
          fallbackProvider: existing.analysisFallbackProvider,
        },
        next: {
          primaryProvider: updatedSettings.analysisPrimaryProvider,
          fallbackProvider: updatedSettings.analysisFallbackProvider,
        },
      },
    });

    return updatedSettings;
  });
  res.set("Cache-Control", "no-store");
  res.json(UpdatePlatformAiProviderSettingsResponse.parse(await aiProviderSettingsResponse(updated)));
});

router.get("/overview", async (_req, res): Promise<void> => {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [userStatsResult, workspaceStatsResult, subscriptionStatsResult, onboardingStatsResult, feedbackStatsResult] =
    await Promise.all([
      db.execute(sql`
        WITH identity_events AS (
          SELECT ${vendorWatchMembersTable.userId} AS user_id, ${vendorWatchMembersTable.createdAt} AS created_at
          FROM ${vendorWatchMembersTable}
          UNION ALL
          SELECT ${vendorWatchGoogleIdentitiesTable.userId} AS user_id, ${vendorWatchGoogleIdentitiesTable.createdAt} AS created_at
          FROM ${vendorWatchGoogleIdentitiesTable}
          UNION ALL
          SELECT ${vendorWatchPasswordCredentialsTable.userId} AS user_id, ${vendorWatchPasswordCredentialsTable.createdAt} AS created_at
          FROM ${vendorWatchPasswordCredentialsTable}
          WHERE ${vendorWatchPasswordCredentialsTable.emailVerifiedAt} IS NOT NULL
        ),
        first_seen AS (
          SELECT user_id, MIN(created_at) AS created_at
          FROM identity_events
          GROUP BY user_id
        )
        SELECT
          COUNT(*)::int AS "knownAccounts",
          COUNT(*) FILTER (WHERE created_at >= ${thirtyDaysAgo})::int AS "newAccountsLast30Days",
          (
            SELECT COUNT(*)::int
            FROM ${vendorWatchMembersTable}
            WHERE ${vendorWatchMembersTable.status} = 'active'
              AND ${vendorWatchMembersTable.workspaceId} <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}
          ) AS "activeWorkspaceMembers",
          (SELECT COUNT(*)::int FROM ${vendorWatchPlatformUserSuspensionsTable}) AS "suspendedAccounts"
        FROM first_seen
      `),
      db.execute(sql`
        SELECT
          COUNT(*) FILTER (WHERE ${vendorWatchWorkspacesTable.id} <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID})::int AS "customerWorkspaces",
          COUNT(*) FILTER (
            WHERE ${vendorWatchWorkspacesTable.id} <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}
              AND ${vendorWatchWorkspacesTable.createdAt} >= ${thirtyDaysAgo}
          )::int AS "newLast30Days"
        FROM ${vendorWatchWorkspacesTable}
      `),
      db.execute(sql`
        SELECT
          COUNT(*) FILTER (WHERE ${vendorWatchSubscriptionsTable.status} = 'active')::int AS active,
          COUNT(*) FILTER (WHERE ${vendorWatchSubscriptionsTable.status} = 'trialing')::int AS trialing,
          COUNT(*) FILTER (WHERE ${vendorWatchSubscriptionsTable.status} = 'past_due')::int AS "pastDue",
          COUNT(*) FILTER (WHERE ${vendorWatchSubscriptionsTable.status} = 'paused')::int AS paused,
          COUNT(*) FILTER (WHERE ${vendorWatchSubscriptionsTable.status} = 'canceled')::int AS canceled,
          COUNT(*) FILTER (WHERE ${vendorWatchSubscriptionsTable.status} = 'refunded')::int AS refunded,
          COUNT(*) FILTER (
            WHERE ${vendorWatchSubscriptionsTable.status} = 'active'
              AND ${vendorWatchSubscriptionsTable.plan} = 'pro'
          )::int AS pro,
          COUNT(*) FILTER (
            WHERE ${vendorWatchSubscriptionsTable.status} = 'active'
              AND ${vendorWatchSubscriptionsTable.plan} = 'team'
          )::int AS team
        FROM ${vendorWatchSubscriptionsTable}
        WHERE ${vendorWatchSubscriptionsTable.workspaceId} <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}
      `),
      db.execute(sql`
        SELECT
          COUNT(*) FILTER (WHERE profile.onboarding_complete = TRUE)::int AS "completedWorkspaces",
          COUNT(*) FILTER (WHERE profile.onboarding_complete = FALSE)::int AS "incompleteWorkspaces",
          COUNT(*) FILTER (WHERE profile.workspace_id IS NULL)::int AS "notStartedWorkspaces"
        FROM ${vendorWatchWorkspacesTable} workspace
        LEFT JOIN ${workspaceExposureProfilesTable} profile
          ON profile.workspace_id = workspace.id
        WHERE workspace.id <> ${VENDOR_WATCH_DEFAULT_WORKSPACE_ID}
      `),
      db.execute(sql`
        SELECT COUNT(*) FILTER (
          WHERE ${vendorWatchFeedbackTable.status} IN ('new', 'reviewing')
        )::int AS "awaitingReview"
        FROM ${vendorWatchFeedbackTable}
      `),
    ]);

  const users = userStatsResult.rows[0] as {
    knownAccounts: number;
    activeWorkspaceMembers: number;
    newAccountsLast30Days: number;
    suspendedAccounts: number;
  };
  const workspaces = workspaceStatsResult.rows[0] as {
    customerWorkspaces: number;
    newLast30Days: number;
  };
  const subscriptions = subscriptionStatsResult.rows[0] as {
    active: number;
    trialing: number;
    pastDue: number;
    paused: number;
    canceled: number;
    refunded: number;
    pro: number;
    team: number;
  };
  const onboarding = onboardingStatsResult.rows[0] as {
    completedWorkspaces: number;
    incompleteWorkspaces: number;
    notStartedWorkspaces: number;
  };
  const feedback = feedbackStatsResult.rows[0] as { awaitingReview: number };

  res.set("Cache-Control", "no-store");
  res.json(GetPlatformOverviewResponse.parse({
    generatedAt: new Date(),
    users,
    workspaces,
    subscriptions,
    onboarding,
    feedback,
  }));
});

export default router;
