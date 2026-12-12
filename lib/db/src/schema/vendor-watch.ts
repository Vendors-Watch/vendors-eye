import { createInsertSchema } from "drizzle-zod";
import {
  type AnyPgColumn,
  boolean,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { z } from "zod/v4";

export const VENDOR_WATCH_DEFAULT_WORKSPACE_ID = "vendor-watch-default";

// Keep composite unique columns in Drizzle Kit's PostgreSQL introspection
// order; a different order can make push try to replace an existing index.
export const vendorsTable = pgTable("vendors", {
  id: serial("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  category: text("category").notNull(),
  description: text("description").notNull(),
  accent: text("accent").notNull(),
  monitored: boolean("monitored").notNull().default(true),
  sourceCount: integer("source_count").notNull().default(0),
  lastChecked: timestamp("last_checked", { withTimezone: true })
    .notNull()
    .defaultNow(),
  changeCount: integer("change_count").notNull().default(0),
}, (table) => ({
  workspaceIdUnique: unique("vendors_workspace_id_unique").on(
    table.id,
    table.workspaceId,
  ),
  workspaceSlugUnique: uniqueIndex("vendors_workspace_slug_unique").on(
    table.workspaceId,
    table.slug,
  ),
}));

export const vendorWatchMembersTable = pgTable(
  "vendor_watch_members",
  {
    userId: text("user_id").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    displayName: text("display_name"),
    role: text("role").$type<"member" | "admin">().notNull().default("member"),
    status: text("status").$type<"active" | "suspended">().notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceUserUnique: unique("vendor_watch_members_workspace_user_unique").on(
      table.userId,
      table.workspaceId,
    ),
    workspaceStatusIndex: index("vendor_watch_members_workspace_status_index").on(
      table.workspaceId,
      table.status,
    ),
  }),
);

export const vendorWatchWorkspacesTable = pgTable("vendor_watch_workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  organizationSize: text("organization_size"),
  organizationLevel: text("organization_level"),
  billingOwnerWorkspaceId: text("billing_owner_workspace_id").references(
    (): AnyPgColumn => vendorWatchWorkspacesTable.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: text("created_by").notNull(),
  onboardingReminderEligibleAt: timestamp("onboarding_reminder_eligible_at", { withTimezone: true }),
  onboardingReminderSentAt: timestamp("onboarding_reminder_sent_at", { withTimezone: true }),
}, (table) => ({
  onboardingReminderEligibilityIndex: index("vendor_watch_workspaces_onboarding_reminder_eligibility_index")
    .on(table.onboardingReminderEligibleAt)
    .where(sql`${table.onboardingReminderEligibleAt} is not null and ${table.onboardingReminderSentAt} is null`),
}));

export const vendorWatchScanProviderSelectionsTable = pgTable(
  "vendor_watch_scan_provider_selections",
  {
    workspaceId: text("workspace_id").primaryKey(),
    providerIds: jsonb("provider_ids").$type<number[]>().notNull().default([]),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

export type VendorWatchScanCoverageProvider = {
  id: number;
  name: string;
};

export const vendorWatchInvitationsTable = pgTable(
  "vendor_watch_invitations",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    email: text("email").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    actorUserId: text("actor_user_id").notNull(),
    deliveryUnknown: boolean("delivery_unknown").notNull().default(false),
    deliveryAttemptedAt: timestamp("delivery_attempted_at", { withTimezone: true }).defaultNow(),
    deliveryRejectedAt: timestamp("delivery_rejected_at", { withTimezone: true }),
    replacesInvitationId: text("replaces_invitation_id").references(
      (): AnyPgColumn => vendorWatchInvitationsTable.id,
      { onDelete: "set null" },
    ),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedBy: text("accepted_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tokenHashUnique: uniqueIndex("vendor_watch_invitations_token_hash_unique").on(table.tokenHash),
    workspaceEmailIndex: index("vendor_watch_invitations_workspace_email_index").on(
      table.workspaceId,
      table.email,
    ),
    rejectedCleanupIndex: index("vendor_watch_invitations_rejected_cleanup_index")
      .on(table.deliveryRejectedAt, table.id)
      .where(sql`${table.deliveryRejectedAt} is not null`),
    replacesInvitationUnique: uniqueIndex("vendor_watch_invitations_replaces_invitation_unique")
      .on(table.replacesInvitationId)
      .where(sql`${table.replacesInvitationId} is not null`),
  }),
);

export const vendorWatchWorkspaceAccessRequestsTable = pgTable(
  "vendor_watch_workspace_access_requests",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(
      () => vendorWatchWorkspacesTable.id,
      { onDelete: "cascade" },
    ),
    userId: text("user_id").notNull(),
    email: text("email").notNull(),
    status: text("status").$type<"pending" | "invited">().notNull().default("pending"),
    invitationId: text("invitation_id").references(
      () => vendorWatchInvitationsTable.id,
      { onDelete: "set null" },
    ),
    invitedAt: timestamp("invited_at", { withTimezone: true }),
    invitedBy: text("invited_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceStatusCreatedAtIndex: index(
      "vendor_watch_workspace_access_requests_workspace_status_created_at_index",
    ).on(table.workspaceId, table.status, table.createdAt),
    pendingWorkspaceUserUnique: uniqueIndex(
      "vendor_watch_workspace_access_requests_pending_workspace_user_unique",
    )
      .on(table.workspaceId, table.userId)
      .where(sql`${table.status} = 'pending'`),
  }),
);

export const vendorWatchAccessRequestAlertJobsTable = pgTable(
  "vendor_watch_access_request_alert_jobs",
  {
    id: serial("id").primaryKey(),
    accessRequestId: text("access_request_id")
      .notNull()
      .references(() => vendorWatchWorkspaceAccessRequestsTable.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
    requestsUrl: text("requests_url").notNull(),
    status: text("status")
      .$type<"pending" | "failed" | "complete">()
      .notNull()
      .default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    accessRequestUnique: uniqueIndex("vendor_watch_access_request_alert_jobs_request_unique")
      .on(table.accessRequestId),
    dueIndex: index("vendor_watch_access_request_alert_jobs_due_index")
      .on(table.status, table.nextAttemptAt),
  }),
);

export const vendorWatchAccessRequestAlertDeliveriesTable = pgTable(
  "vendor_watch_access_request_alert_deliveries",
  {
    id: serial("id").primaryKey(),
    jobId: integer("job_id")
      .notNull()
      .references(() => vendorWatchAccessRequestAlertJobsTable.id, { onDelete: "cascade" }),
    recipientEmail: text("recipient_email").notNull(),
    status: text("status")
      .$type<"pending" | "accepted" | "failed" | "superseded">()
      .notNull()
      .default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    failureReason: text("failure_reason"),
    providerMessageId: text("provider_message_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    jobRecipientUnique: uniqueIndex("vendor_watch_access_request_alert_deliveries_job_recipient_unique")
      .on(table.jobId, table.recipientEmail),
    dueIndex: index("vendor_watch_access_request_alert_deliveries_due_index")
      .on(table.status, table.nextAttemptAt),
  }),
);

export const vendorWatchCoverageNoticeDeliveriesTable = pgTable(
  "vendor_watch_coverage_notice_deliveries",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
    eventId: text("event_id").notNull(),
    recipientEmail: text("recipient_email").notNull(),
    subject: text("subject").notNull(),
    emailPayload: jsonb("email_payload")
      .$type<{ html: string; text: string }>()
      .notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status")
      .$type<"pending" | "accepted" | "failed">()
      .notNull()
      .default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    failureReason: text("failure_reason"),
    providerMessageId: text("provider_message_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  },
  (table) => ({
    workspaceEventRecipientUnique: uniqueIndex(
      "vendor_watch_coverage_notice_deliveries_workspace_event_recipient_unique",
    ).on(table.workspaceId, table.eventId, table.recipientEmail),
    retryIndex: index("vendor_watch_coverage_notice_deliveries_retry_index")
      .on(table.status, table.nextAttemptAt),
    workspaceCreatedAtIndex: index("vendor_watch_coverage_notice_deliveries_workspace_created_at_index")
      .on(table.workspaceId, table.createdAt),
  }),
);

export const insertVendorWatchWorkspaceSchema = createInsertSchema(
  vendorWatchWorkspacesTable,
).omit({ createdAt: true });
export const insertVendorWatchInvitationSchema = createInsertSchema(
  vendorWatchInvitationsTable,
).omit({ createdAt: true });

export const vendorWatchScanRunsTable = pgTable(
  "vendor_watch_scan_runs",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    status: text("status").$type<"running" | "completed" | "failed" | "abandoned">().notNull(),
    actorUserId: text("actor_user_id"),
    sourcesChecked: integer("sources_checked").notNull().default(0),
    changesDetected: integer("changes_detected").notNull().default(0),
    unchanged: integer("unchanged").notNull().default(0),
    failed: integer("failed").notNull().default(0),
    scannedProviders: jsonb("scanned_providers").$type<VendorWatchScanCoverageProvider[] | null>(),
    excludedProviders: jsonb("excluded_providers").$type<VendorWatchScanCoverageProvider[] | null>(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    error: text("error"),
  },
  (table) => ({
    workspaceStartedAtIndex: index("vendor_watch_scan_runs_workspace_started_at_index").on(
      table.workspaceId,
      table.startedAt,
    ),
  }),
);

export const vendorWatchAdminAuditLogsTable = pgTable(
  "vendor_watch_admin_audit_logs",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    actorUserId: text("actor_user_id").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceCreatedAtIndex: index("vendor_watch_admin_audit_logs_workspace_created_at_index").on(
      table.workspaceId,
      table.createdAt,
    ),
  }),
);

export const vendorWatchPlatformUserSuspensionsTable = pgTable(
  "vendor_watch_platform_user_suspensions",
  {
    userId: text("user_id").primaryKey(),
    actorUserId: text("actor_user_id").notNull(),
    reason: text("reason").notNull(),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

export const vendorWatchFeedbackTable = pgTable(
  "vendor_watch_feedback",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    userId: text("user_id").notNull(),
    category: text("category")
      .$type<"general" | "usability" | "data_quality" | "bug" | "feature_request">()
      .notNull(),
    rating: integer("rating"),
    message: text("message").notNull(),
    contextPath: text("context_path"),
    status: text("status")
      .$type<"new" | "reviewing" | "planned" | "closed">()
      .notNull()
      .default("new"),
    internalNote: text("internal_note"),
    statusUpdatedBy: text("status_updated_by"),
    statusUpdatedAt: timestamp("status_updated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceCreatedAtIndex: index("vendor_watch_feedback_workspace_created_at_index").on(
      table.workspaceId,
      table.createdAt,
    ),
    userCreatedAtIndex: index("vendor_watch_feedback_user_created_at_index").on(
      table.userId,
      table.createdAt,
    ),
    workspaceStatusIndex: index("vendor_watch_feedback_workspace_status_index").on(
      table.workspaceId,
      table.status,
    ),
  }),
);

export const vendorSourcesTable = pgTable(
  "vendor_sources",
  {
    id: serial("id").primaryKey(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => vendorsTable.id),
    name: text("name").notNull(),
    url: text("url").notNull(),
    sourceType: text("source_type").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    lastChecked: timestamp("last_checked", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (table) => ({
    vendorNameUnique: uniqueIndex("vendor_sources_vendor_name_unique").on(
      table.vendorId,
      table.name,
    ),
  }),
);

export const sourceSnapshotsTable = pgTable(
  "source_snapshots",
  {
    id: serial("id").primaryKey(),
    sourceId: integer("source_id")
      .notNull()
      .references(() => vendorSourcesTable.id),
    fingerprint: text("fingerprint").notNull(),
    content: text("content").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    effectiveDate: date("effective_date", { mode: "string" }),
    normalizationVersion: integer("normalization_version").notNull().default(1),
  },
  (table) => ({
    sourceFetchedAtIndex: index("source_snapshots_source_fetched_at_index").on(
      table.sourceId,
      table.fetchedAt,
    ),
  }),
);

export const scoreBreakdownSchema = z.object({
  availability: z.number().int().min(0).max(100),
  cost: z.number().int().min(0).max(100),
  leadTime: z.number().int().min(0).max(100),
  confidence: z.number().int().min(0).max(100),
});

export type ScoreBreakdown = z.infer<typeof scoreBreakdownSchema>;

export const analysisStatusSchema = z.enum([
  "pending",
  "analyzing",
  "complete",
  "failed",
  "not_required",
]);

export type AnalysisStatus = z.infer<typeof analysisStatusSchema>;

export const analysisAttemptOutcomeSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "abandoned",
]);

export type AnalysisAttempt = {
  startedAt: string;
  outcome: z.infer<typeof analysisAttemptOutcomeSchema>;
  failureSummary: string | null;
  provider?: "replicate" | "openai" | null;
  model?: string | null;
  providerAttempts?: AnalysisProviderAttempt[];
};

export type AnalysisProviderAttempt = {
  provider?: "replicate" | "openai" | null;
  model?: string | null;
  outcome: z.infer<typeof analysisAttemptOutcomeSchema>;
  failureSummary: string | null;
};

export type SecurityAdvisoryProduct = {
  name: string;
  versions: string[];
};

export type SecurityAdvisoryRevision = {
  fingerprint: string;
  observedAt: string;
  sourceUrl?: string;
  title: string;
  description: string;
  publishedAt: string | null;
  updatedAt: string | null;
  severity: string | null;
  cves: string[];
  products: SecurityAdvisoryProduct[];
};

export type SecurityAdvisoryEvidence = {
  identity: string;
  publisher: "Google Cloud" | "AWS" | "Microsoft";
  publishedAt: string | null;
  updatedAt: string | null;
  severity: string | null;
  cves: string[];
  products: SecurityAdvisoryProduct[];
  applicability: "mapped" | "unknown";
  applicabilityEvidence: string | null;
  description: string;
  revisions: SecurityAdvisoryRevision[];
};

export const changesTable = pgTable("changes", {
  id: serial("id").primaryKey(),
  vendorId: integer("vendor_id")
    .notNull()
    .references(() => vendorsTable.id),
  modelId: text("model_id"),
  title: text("title").notNull(),
  summary: text("summary"),
  category: text("category"),
  severity: text("severity"),
  score: integer("score"),
  status: text("status").notNull().default("needs_review"),
  detectedAt: timestamp("detected_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  effectiveDate: date("effective_date", { mode: "string" }),
  confidence: integer("confidence"),
  sourceType: text("source_type").notNull(),
  beforeText: text("before_text").notNull(),
  afterText: text("after_text").notNull(),
  whyItMatters: text("why_it_matters"),
  recommendation: text("recommendation"),
  evidenceUrl: text("evidence_url").notNull(),
  impactedAreas: text("impacted_areas").array(),
  scoreBreakdown: jsonb("score_breakdown").$type<ScoreBreakdown | null>(),
  evidenceBasis: jsonb("evidence_basis").$type<{ before: string; after: string } | null>(),
  reviewer: text("reviewer"),
  reviewNote: text("review_note"),
  sourceId: integer("source_id").references(() => vendorSourcesTable.id),
  beforeFingerprint: text("before_fingerprint"),
  afterFingerprint: text("after_fingerprint"),
  analysisStatus: text("analysis_status")
    .$type<AnalysisStatus>()
    .notNull()
    .default("pending"),
  analysisError: text("analysis_error"),
  analysisProvider: text("analysis_provider").$type<"replicate" | "openai">(),
  analysisModel: text("analysis_model"),
  analysisStartedAt: timestamp("analysis_started_at", { withTimezone: true }),
  analysisRecoveryReason: text("analysis_recovery_reason"),
  analysisAttempts: jsonb("analysis_attempts")
    .$type<AnalysisAttempt[]>()
    .notNull()
    .default([]),
  analyzedAt: timestamp("analyzed_at", { withTimezone: true }),
  advisoryIdentity: text("advisory_identity"),
  securityAdvisory: jsonb("security_advisory").$type<SecurityAdvisoryEvidence | null>(),
}, (table) => ({
  sourceTransitionUnique: uniqueIndex("changes_source_transition_unique").on(
    table.sourceId,
    table.beforeFingerprint,
    table.afterFingerprint,
  ),
  sourceAdvisoryUnique: uniqueIndex("changes_source_advisory_unique").on(
    table.sourceId,
    table.advisoryIdentity,
  ),
}));

export const servicesTable = pgTable(
  "services",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    name: text("name").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceNameUnique: uniqueIndex("services_workspace_name_unique").on(
      table.workspaceId,
      table.name,
    ),
    workspaceIdUnique: unique("services_workspace_id_unique").on(
      table.id,
      table.workspaceId,
    ),
  }),
);

export const serviceVendorDependenciesTable = pgTable(
  "service_vendor_dependencies",
  {
    workspaceId: text("workspace_id").notNull().default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    serviceId: integer("service_id").notNull(),
    vendorId: integer("vendor_id").notNull(),
    modelIds: text("model_ids").array().notNull().default([]),
  },
  (table) => ({
    primaryKey: primaryKey({
      columns: [table.workspaceId, table.serviceId, table.vendorId],
      name: "service_vendor_dependencies_pk",
    }),
    serviceWorkspaceForeignKey: foreignKey({
      columns: [table.serviceId, table.workspaceId],
      foreignColumns: [servicesTable.id, servicesTable.workspaceId],
      name: "service_vendor_dependencies_service_workspace_fk",
    }),
    vendorWorkspaceForeignKey: foreignKey({
      columns: [table.vendorId, table.workspaceId],
      foreignColumns: [vendorsTable.id, vendorsTable.workspaceId],
      name: "service_vendor_dependencies_vendor_workspace_fk",
    }),
    vendorIndex: index("service_vendor_dependencies_vendor_index").on(
      table.workspaceId,
      table.vendorId,
    ),
  }),
);

export const serviceModelLifecycleReviewsTable = pgTable(
  "service_model_lifecycle_reviews",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    serviceId: integer("service_id").notNull(),
    vendorId: integer("vendor_id").notNull(),
    modelId: text("model_id").notNull(),
    effectiveDate: date("effective_date", { mode: "string" }).notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    nextStep: text("next_step").notNull(),
    status: text("status").$type<"planned" | "completed">().notNull().default("planned"),
    version: integer("version").notNull().default(1),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceServiceVendorModelUnique: uniqueIndex(
      "service_model_lifecycle_reviews_workspace_service_vendor_model_unique",
    ).on(table.workspaceId, table.serviceId, table.vendorId, table.modelId),
    workspaceDateIndex: index("service_model_lifecycle_reviews_workspace_date_index")
      .on(table.workspaceId, table.effectiveDate),
    serviceWorkspaceForeignKey: foreignKey({
      columns: [table.serviceId, table.workspaceId],
      foreignColumns: [servicesTable.id, servicesTable.workspaceId],
      name: "service_model_lifecycle_reviews_service_workspace_fk",
    }),
    vendorWorkspaceForeignKey: foreignKey({
      columns: [table.vendorId, table.workspaceId],
      foreignColumns: [vendorsTable.id, vendorsTable.workspaceId],
      name: "service_model_lifecycle_reviews_vendor_workspace_fk",
    }),
    ownerWorkspaceForeignKey: foreignKey({
      columns: [table.ownerUserId, table.workspaceId],
      foreignColumns: [vendorWatchMembersTable.userId, vendorWatchMembersTable.workspaceId],
      name: "service_model_lifecycle_reviews_owner_workspace_fk",
    }),
  }),
);

export const insertServiceModelLifecycleReviewSchema = createInsertSchema(
  serviceModelLifecycleReviewsTable,
).omit({ id: true, createdAt: true, updatedAt: true });
export type ServiceModelLifecycleReview =
  typeof serviceModelLifecycleReviewsTable.$inferSelect;

export const changeImpactsTable = pgTable(
  "change_impacts",
  {
    changeId: integer("change_id").primaryKey().references(() => changesTable.id),
    workspaceId: text("workspace_id").notNull().default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    ownerUserId: text("owner_user_id"),
    decision: text("decision").$type<
      "no_action" | "mitigate" | "monitor" | "not_affected" | null
    >(),
    mitigation: text("mitigation"),
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
  },
  (table) => ({
    workspaceChangeUnique: unique("change_impacts_workspace_change_unique").on(
      table.changeId,
      table.workspaceId,
    ),
    workspaceOwnerForeignKey: foreignKey({
      columns: [table.ownerUserId, table.workspaceId],
      foreignColumns: [vendorWatchMembersTable.userId, vendorWatchMembersTable.workspaceId],
      name: "change_impacts_owner_workspace_fk",
    }),
    workspaceIndex: index("change_impacts_workspace_index").on(table.workspaceId),
  }),
);

export const impactedServicesTable = pgTable(
  "impacted_services",
  {
    workspaceId: text("workspace_id").notNull().default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    changeId: integer("change_id").notNull(),
    serviceId: integer("service_id").notNull(),
  },
  (table) => ({
    primaryKey: primaryKey({
      columns: [table.workspaceId, table.changeId, table.serviceId],
      name: "impacted_services_pk",
    }),
    impactWorkspaceForeignKey: foreignKey({
      columns: [table.changeId, table.workspaceId],
      foreignColumns: [changeImpactsTable.changeId, changeImpactsTable.workspaceId],
      name: "impacted_services_impact_workspace_fk",
    }),
    serviceWorkspaceForeignKey: foreignKey({
      columns: [table.serviceId, table.workspaceId],
      foreignColumns: [servicesTable.id, servicesTable.workspaceId],
      name: "impacted_services_service_workspace_fk",
    }),
    serviceIndex: index("impacted_services_service_index").on(table.workspaceId, table.serviceId),
  }),
);

export type ChangeImpactSnapshot = {
  reviewStatus?: "needs_review" | "resolved";
  ownerUserId: string | null;
  ownerDisplayName?: string | null;
  decision: "no_action" | "mitigate" | "monitor" | "not_affected" | null;
  mitigation: string | null;
  affectedServices: { id: number; name: string }[];
};
export const exposureProfilesTable = pgTable("exposure_profiles", {
  id: serial("id").primaryKey(),
  // Personal rows are retained as migration sources for the default workspace.
  userId: text("user_id"),
  companyName: text("company_name").notNull(),
  environment: text("environment").notNull(),
  dataTypes: text("data_types").array().notNull(),
  trafficTier: text("traffic_tier").notNull(),
  fallbackProvider: text("fallback_provider"),
  onboardingComplete: boolean("onboarding_complete").notNull().default(false),
}, (table) => ({
  userUnique: uniqueIndex("exposure_profiles_user_unique").on(table.userId),
}));

export const workspaceExposureProfilesTable = pgTable(
  "workspace_exposure_profiles",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
    companyName: text("company_name").notNull().default(""),
    environment: text("environment").notNull().default("production"),
    dataTypes: text("data_types").array().notNull().default([]),
    trafficTier: text("traffic_tier").notNull().default("medium"),
    fallbackProvider: text("fallback_provider"),
    onboardingComplete: boolean("onboarding_complete").notNull().default(false),
  },
  (table) => ({
    workspaceUnique: uniqueIndex("workspace_exposure_profiles_workspace_unique").on(
      table.workspaceId,
    ),
  }),
);

export const notificationPreferencesTable = pgTable("notification_preferences", {
  id: serial("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
  adminTimezone: text("admin_timezone").notNull().default("UTC"),
  notificationEmail: text("notification_email").notNull(),
  urgentAlertsEnabled: boolean("urgent_alerts_enabled").notNull().default(true),
  weeklyDigestEnabled: boolean("weekly_digest_enabled").notNull().default(true),
  analysisFallbackAlertsEnabled: boolean("analysis_fallback_alerts_enabled")
    .notNull()
    .default(false),
  urgentThreshold: integer("urgent_threshold").notNull().default(75),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}, (table) => ({
  workspaceUnique: uniqueIndex("notification_preferences_workspace_unique").on(
    table.workspaceId,
  ),
}));

export const workspaceInboxStatesTable = pgTable(
  "workspace_inbox_states",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    notificationId: text("notification_id").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    primaryKey: primaryKey({
      columns: [table.workspaceId, table.userId, table.notificationId],
      name: "workspace_inbox_states_pk",
    }),
    memberWorkspaceForeignKey: foreignKey({
      columns: [table.userId, table.workspaceId],
      foreignColumns: [vendorWatchMembersTable.userId, vendorWatchMembersTable.workspaceId],
      name: "workspace_inbox_states_member_workspace_fk",
    }).onDelete("cascade"),
    userUpdatedIndex: index("workspace_inbox_states_user_updated_index").on(
      table.workspaceId,
      table.userId,
      table.updatedAt,
    ),
  }),
);

export const productAnnouncementDismissalsTable = pgTable(
  "product_announcement_dismissals",
  {
    userId: text("user_id").notNull(),
    announcementId: text("announcement_id").notNull(),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    primaryKey: primaryKey({
      columns: [table.userId, table.announcementId],
      name: "product_announcement_dismissals_pk",
    }),
  }),
);

export const productAnnouncementsTable = pgTable("product_announcements", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  href: text("href").notNull(),
  status: text("status").$type<"draft" | "published" | "archived">().notNull().default("draft"),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const analysisFallbackAlertStatesTable = pgTable(
  "analysis_fallback_alert_states",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
    provider: text("provider").$type<"replicate" | "openai">().notNull(),
    fallbackCount: integer("fallback_count").notNull().default(0),
    windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
    lastFallbackAt: timestamp("last_fallback_at", { withTimezone: true }).notNull(),
    lastNotifiedAt: timestamp("last_notified_at", { withTimezone: true }),
    retryPayload: jsonb("retry_payload").$type<{
      to: string;
      subject: string;
      html: string;
      text: string;
    } | null>(),
    retryIdempotencyKey: text("retry_idempotency_key"),
    retryAttemptCount: integer("retry_attempt_count").notNull().default(0),
    retryLastAttemptAt: timestamp("retry_last_attempt_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceProviderUnique: uniqueIndex("analysis_fallback_alert_states_workspace_provider_unique")
      .on(table.workspaceId, table.provider),
  }),
);

export const aiProviderSettingsTable = pgTable("ai_provider_settings", {
  id: serial("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
  analysisPrimaryProvider: text("analysis_primary_provider")
    .$type<"replicate" | "openai">()
    .notNull()
    .default("replicate"),
  analysisFallbackProvider: text("analysis_fallback_provider")
    .$type<"replicate" | "openai" | null>(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}, (table) => ({
  workspaceUnique: uniqueIndex("ai_provider_settings_workspace_unique").on(
    table.workspaceId,
  ),
}));

export const notificationDeliveriesTable = pgTable(
  "notification_deliveries",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    type: text("type").notNull(),
    status: text("status")
      .$type<"accepted" | "failed" | "quarantined">()
      .notNull(),
    recipientEmail: text("recipient_email").notNull(),
    changeId: integer("change_id").references(() => changesTable.id),
    subject: text("subject").notNull(),
    score: integer("score"),
    evidenceUrl: text("evidence_url"),
    effectiveDate: date("effective_date", { mode: "string" }),
    recommendation: text("recommendation"),
    summary: jsonb("summary"),
    providerMessageId: text("provider_message_id"),
    attemptCount: integer("attempt_count").notNull().default(1),
    sentAt: timestamp("sent_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    failureReason: text("failure_reason"),
    // A safety-skipped delivery remains failed for compatibility with
    // provider failures, but is excluded from automatic retries until an
    // administrator repairs or explicitly quarantines it.
    quarantineReason: text("quarantine_reason"),
    quarantinedAt: timestamp("quarantined_at", { withTimezone: true }),
  },
  (table) => ({
    workspaceSentAtIndex: index("notification_deliveries_workspace_sent_at_index").on(
      table.workspaceId,
      table.sentAt,
    ),
    workspaceQuarantineIndex: index("notification_deliveries_workspace_quarantine_index").on(
      table.workspaceId,
      table.quarantineReason,
    ),
    urgentChangeUnique: uniqueIndex("notification_deliveries_change_type_unique").on(
      table.changeId,
      table.type,
    ),
  }),
);

export const urgentAlertDeliveryRecoveriesTable = pgTable(
  "urgent_alert_delivery_recoveries",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    changeId: integer("change_id").notNull(),
    recipientEmail: text("recipient_email").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    emailPayload: jsonb("email_payload")
      .$type<{ subject: string; html: string; text: string }>()
      .notNull(),
    score: integer("score"),
    evidenceUrl: text("evidence_url"),
    effectiveDate: date("effective_date", { mode: "string" }),
    recommendation: text("recommendation"),
    status: text("status")
      .$type<"pending" | "accepted" | "rejected" | "completed" | "repair_required">()
      .notNull()
      .default("pending"),
    providerMessageId: text("provider_message_id"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(1),
    historyRepairAttemptCount: integer("history_repair_attempt_count")
      .notNull()
      .default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    workspaceChangeUnique: uniqueIndex("urgent_alert_delivery_recoveries_workspace_change_unique").on(
      table.workspaceId,
      table.changeId,
    ),
    pendingWorkspaceRetryIndex: index("urgent_alert_delivery_recoveries_workspace_retry_index").on(
      table.workspaceId,
      table.status,
      table.lastAttemptAt,
    ),
  }),
);

export const analysisRateLimitsTable = pgTable(
  "analysis_rate_limits",
  {
    userId: text("user_id").notNull(),
    changeId: integer("change_id").notNull(),
    windowStartedAt: timestamp("window_started_at", { withTimezone: true })
      .notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    primaryKey: primaryKey({ columns: [table.userId, table.changeId] }),
  }),
);

export const insertVendorSchema = createInsertSchema(vendorsTable).omit({
  id: true,
});
export const insertChangeSchema = createInsertSchema(changesTable).omit({
  id: true,
});
export const insertExposureProfileSchema = createInsertSchema(
  exposureProfilesTable,
).omit({ id: true });
export const insertAiProviderSettingsSchema = createInsertSchema(
  aiProviderSettingsTable,
).omit({ id: true, updatedAt: true });
export const insertVendorWatchFeedbackSchema = createInsertSchema(
  vendorWatchFeedbackTable,
).omit({ id: true, createdAt: true });

export type Vendor = typeof vendorsTable.$inferSelect;
export type Change = typeof changesTable.$inferSelect;
export type ExposureProfile = typeof exposureProfilesTable.$inferSelect;
export type WorkspaceExposureProfile = typeof workspaceExposureProfilesTable.$inferSelect;
export type NotificationPreferences = typeof notificationPreferencesTable.$inferSelect;
export type AiProviderSettings = typeof aiProviderSettingsTable.$inferSelect;
export type NotificationDelivery = typeof notificationDeliveriesTable.$inferSelect;
export type AnalysisRateLimit = typeof analysisRateLimitsTable.$inferSelect;
export type VendorWatchMember = typeof vendorWatchMembersTable.$inferSelect;
export type VendorWatchWorkspace = typeof vendorWatchWorkspacesTable.$inferSelect;
export type VendorWatchInvitation = typeof vendorWatchInvitationsTable.$inferSelect;
export type VendorWatchScanRun = typeof vendorWatchScanRunsTable.$inferSelect;
export type VendorWatchAdminAuditLog = typeof vendorWatchAdminAuditLogsTable.$inferSelect;
export type VendorWatchFeedback = typeof vendorWatchFeedbackTable.$inferSelect;

export const changeImpactHistoryTable = pgTable(
  "change_impact_history",
  {
    id: serial("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().default(VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
    changeId: integer("change_id").notNull(),
    version: integer("version").notNull(),
    actorUserId: text("actor_user_id"),
    actorDisplayName: text("actor_display_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    beforeState: jsonb("before_state").$type<ChangeImpactSnapshot>().notNull(),
    afterState: jsonb("after_state").$type<ChangeImpactSnapshot>().notNull(),
  },
  (table) => ({
    workspaceChangeCreatedIndex: index("change_impact_history_workspace_change_created_index")
      .on(table.workspaceId, table.changeId, table.createdAt),
  }),
);

export const vendorWatchSubscriptionsTable = pgTable(
  "vendor_watch_subscriptions",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
    plan: text("plan").$type<"pro" | "team">().notNull(),
    status: text("status")
      .$type<"active" | "trialing" | "past_due" | "paused" | "canceled" | "refunded">()
      .notNull(),
    paddleCustomerId: text("paddle_customer_id"),
    paddleSubscriptionId: text("paddle_subscription_id"),
    retiredPaddleSubscriptionIds: jsonb("retired_paddle_subscription_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    paddleSubscriptionHistoryReconciledAt: timestamp("paddle_subscription_history_reconciled_at", {
      withTimezone: true,
    }),
    paddlePriceId: text("paddle_price_id"),
    currentPeriodStartsAt: timestamp("current_period_starts_at", { withTimezone: true }),
    currentPeriodEndsAt: timestamp("current_period_ends_at", { withTimezone: true }),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    lastEventOccurredAt: timestamp("last_event_occurred_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    paddleSubscriptionUnique: uniqueIndex("vendor_watch_subscriptions_paddle_subscription_unique")
      .on(table.paddleSubscriptionId)
      .where(sql`${table.paddleSubscriptionId} is not null`),
  }),
);

export const vendorWatchPendingPaddleCheckoutsTable = pgTable(
  "vendor_watch_pending_paddle_checkouts",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
    environment: text("environment").$type<"sandbox" | "production">().notNull(),
    plan: text("plan").$type<"pro" | "team">().notNull(),
    cadence: text("cadence").$type<"monthly" | "yearly">().notNull(),
    priceId: text("price_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    paddleTransactionId: text("paddle_transaction_id"),
    checkoutUrl: text("checkout_url"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceEnvironmentUnique: uniqueIndex("vendor_watch_pending_paddle_checkouts_workspace_environment_unique")
      .on(table.workspaceId, table.environment),
  }),
);

export const vendorWatchPaddleEventsTable = pgTable("vendor_watch_paddle_events", {
  eventId: text("event_id").primaryKey(),
  eventType: text("event_type").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  disposition: text("disposition").$type<"applied" | "ignored">().notNull(),
  ignoreReason: text("ignore_reason"),
  eventData: jsonb("event_data").$type<Record<string, unknown> | null>(),
  processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
});

export type VendorWatchSubscription = typeof vendorWatchSubscriptionsTable.$inferSelect;
export type VendorWatchPaddleEvent = typeof vendorWatchPaddleEventsTable.$inferSelect;
