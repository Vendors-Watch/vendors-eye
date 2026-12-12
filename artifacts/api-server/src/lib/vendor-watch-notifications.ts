import { createHash } from "node:crypto";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, notExists, or, sql, type SQL } from "drizzle-orm";
import { ReplitConnectors } from "@replit/connectors-sdk";
import {
  changeImpactsTable,
  changesTable,
  db,
  analysisFallbackAlertStatesTable,
  notificationDeliveriesTable,
  notificationPreferencesTable,
  serviceModelLifecycleReviewsTable,
  serviceVendorDependenciesTable,
  servicesTable,
  vendorWatchCoverageNoticeDeliveriesTable,
  urgentAlertDeliveryRecoveriesTable,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorsTable,
  vendorWatchAccessRequestAlertDeliveriesTable,
  vendorWatchAccessRequestAlertJobsTable,
  vendorWatchMembersTable,
  vendorWatchWorkspacesTable,
} from "@workspace/db";
import { logger } from "./logger";
import { getVendorWatchClerkEmailVerification } from "./vendor-watch-auth";
import { getActiveWorkspaceIds } from "./vendor-watch-workspaces";
import { renderUrgentAlertEmail, renderWeeklyDigestEmail } from "./vendor-watch-email-templates";
import { renderVendorWatchTransactionalEmail } from "./vendor-watch-transactional-email-templates";
import { runSlackNotificationCycle } from "./vendor-watch-slack";
import { hasWorkspaceFeature } from "./vendor-watch-entitlements";

export { getActiveWorkspaceIds } from "./vendor-watch-workspaces";

const defaultNotificationPreferences = {
  adminTimezone: "UTC",
  notificationEmail: "security-ops@northstar.ai",
  urgentAlertsEnabled: true,
  weeklyDigestEnabled: true,
  analysisFallbackAlertsEnabled: false,
  urgentThreshold: 75,
} as const;

const connectors = new ReplitConnectors();
const DEFAULT_EMAIL_FROM = "Vendors Eye <onboarding@resend.dev>";
const DEFAULT_EMAIL_TIMEOUT_MS = 15_000;
const NOTIFICATION_SCHEDULER_INTERVAL_MS = 60_000;
const MAX_ACCEPTED_ALERT_HISTORY_REPAIR_ATTEMPTS = 5;
// Jobs and individual deliveries get three attempts, with five minutes between
// attempts. Administrator lookup outages consume the job-level budget too.
export const ACCESS_REQUEST_ALERT_MAX_ATTEMPTS = 3;
const COVERAGE_NOTICE_MAX_ATTEMPTS = 3;
const COVERAGE_NOTICE_RETRY_DELAY_MS = 5 * 60_000;
const ANALYSIS_FALLBACK_ALERT_THRESHOLD = 3;
const ANALYSIS_FALLBACK_WINDOW_MS = 24 * 60 * 60_000;
const ANALYSIS_FALLBACK_ALERT_COOLDOWN_MS = 24 * 60 * 60_000;
const ANALYSIS_FALLBACK_ALERT_RETRY_DELAY_MS = 5 * 60_000;
const ANALYSIS_FALLBACK_ALERT_MAX_ATTEMPTS = 3;
const ANALYSIS_FALLBACK_ALERT_RETRY_BATCH_SIZE = 20;
type AnalysisFallbackAlertEmailPayload = {
  to: string;
  subject: string;
  html: string;
  text: string;
};
export const ACCESS_REQUEST_ALERT_UNVERIFIED_ADMIN_EMAIL_FAILURE_REASON =
  "An active workspace administrator has no verified email address";

export function isWorkspaceAccessRequestAlertBlockedByUnverifiedAdminEmail(job: {
  status: string;
  failureReason: string | null;
}): boolean {
  return job.status === "failed"
    && job.failureReason === ACCESS_REQUEST_ALERT_UNVERIFIED_ADMIN_EMAIL_FAILURE_REASON;
}
const ACCESS_REQUEST_ALERT_RETRY_DELAY_MS = 5 * 60_000;
type NotificationDatabase = Pick<typeof db, "select" | "insert" | "update">;
type TransactionalNotificationDatabase = NotificationDatabase &
  Pick<typeof db, "execute" | "transaction">;
type UrgentAlertNotificationDatabase = NotificationDatabase &
  Pick<typeof db, "execute"> &
  Partial<Pick<typeof db, "transaction" | "$client">>;

export class EmailDeliveryError extends Error {
  constructor(
    message: string,
    readonly outcome: "rejected" | "unknown",
  ) {
    super(message);
    this.name = "EmailDeliveryError";
  }
}

export function isWorkspaceAccessRequestAlertLookupExhausted(job: {
  status: string;
  attemptCount: number;
  failureReason: string | null;
}): boolean {
  return job.status === "failed"
    && job.attemptCount >= ACCESS_REQUEST_ALERT_MAX_ATTEMPTS
    && job.failureReason?.startsWith("Administrator lookup failed after ") === true;
}

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function configuredPositiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getEmailFrom() {
  return process.env.EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;
}

async function sendEmail(input: {
  to: string;
  subject: string;
  html: string;
  text?: string;
  idempotencyKey?: string;
}) {
  if (!input.to.trim()) {
    throw new Error("Notification recipient is not configured for this workspace");
  }
  const timeoutMs = configuredPositiveInteger(
    process.env.VENDOR_WATCH_EMAIL_TIMEOUT_MS,
    DEFAULT_EMAIL_TIMEOUT_MS,
  );
  let timeout: NodeJS.Timeout | undefined;
  let response: Response;
  try {
    response = await Promise.race([
      connectors.proxy("resend", "/emails", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {}),
        },
        body: JSON.stringify({
          from: getEmailFrom(),
          reply_to: "contact@vendorseye.com",
          to: [input.to],
          subject: input.subject,
          html: input.html,
          ...(input.text ? { text: input.text } : {}),
        }),
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Resend email delivery timed out after ${timeoutMs / 1_000} seconds`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    throw new EmailDeliveryError(errorMessage(error), "unknown");
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const outcome = response.status >= 400 && response.status < 500 ? "rejected" : "unknown";
    throw new EmailDeliveryError(
      `Resend returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 500)}` : ""}`,
      outcome,
    );
  }
  try {
    return await response.json() as { id?: string };
  } catch (error) {
    throw new EmailDeliveryError(errorMessage(error), "unknown");
  }
}

export async function sendWorkspaceInvitationEmail(input: {
  to: string;
  workspaceName: string;
  invitationUrl: string;
  invitationId?: string;
}) {
  const workspaceName = input.workspaceName.trim() || "your workspace";
  const email = renderVendorWatchTransactionalEmail({
    subject: `Invitation to join ${workspaceName} on Vendors Eye`,
    preheader: `You’ve been invited to collaborate in ${workspaceName}.`,
    heading: `You’re invited to ${workspaceName}`,
    introduction: "A workspace administrator invited you to use Vendors Eye with your team.",
    actionLabel: "Accept workspace invitation",
    actionUrl: input.invitationUrl,
    details: ["The invitation link is private and can only be used by the email address that received this message."],
    footnote: "If you were not expecting this invitation, you can ignore this email.",
  });
  const result = await sendEmail({
    to: input.to,
    subject: email.subject,
    html: email.html,
    text: email.text,
    ...(input.invitationId ? { idempotencyKey: `workspace-invitation:${input.invitationId}` } : {}),
  });
  return result;
}

export async function sendWorkspaceOnboardingReminderEmail(input: {
  to: string;
  workspaceId: string;
  workspaceName: string;
  continueUrl: string;
}) {
  const workspaceName = input.workspaceName.trim() || "your workspace";
  const email = renderVendorWatchTransactionalEmail({
    subject: `Finish setting up ${workspaceName} in Vendors Eye`,
    preheader: "Your provider monitoring setup is saved and ready to continue.",
    heading: "Your setup is ready when you are",
    introduction: `Your ${workspaceName} workspace is waiting for a few setup choices before Vendors Eye can tailor provider-change assessments to your team.`,
    actionLabel: "Continue workspace setup",
    actionUrl: input.continueUrl,
    details: ["Choose the providers to monitor, map one service, review one change, then configure alerts. You can finish at your own pace."],
    footnote: "This is the only setup reminder we’ll send. You won’t receive it if onboarding is already complete.",
  });
  return sendEmail({
    to: input.to,
    subject: email.subject,
    html: email.html,
    text: email.text,
    idempotencyKey: `workspace-onboarding-reminder:${input.workspaceId}`,
  });
}

export async function sendWorkspaceAccessRequestEmail(input: {
  to: string;
  workspaceName: string;
  requestsUrl: string;
  idempotencyKey?: string;
}) {
  const workspaceName = input.workspaceName.trim() || "your workspace";
  return sendEmail({
    to: input.to,
    subject: `New access request for ${workspaceName} on Vendors Eye`,
    html: `<h1>New workspace access request</h1><p>Someone requested access to ${escapeHtml(workspaceName)}.</p><p><a href="${escapeHtml(input.requestsUrl)}">Review workspace access requests</a></p>`,
    text: `Someone requested access to ${workspaceName} on Vendors Eye.\n\nReview workspace access requests: ${input.requestsUrl}`,
    idempotencyKey: input.idempotencyKey,
  });
}

export async function notifyRepeatedAnalysisFallback(input: {
  workspaceId: string;
  affectedProvider: "replicate" | "openai";
}, database: TransactionalNotificationDatabase = db): Promise<void> {
  try {
    const preferences = await getOrCreateNotificationPreferences(input.workspaceId, database);
    if (
      !preferences.analysisFallbackAlertsEnabled ||
      !preferences.notificationEmail.trim()
    ) {
      return;
    }

    const workspaceName = await notificationWorkspaceName(input.workspaceId, database);
    const providerName = input.affectedProvider === "openai" ? "OpenAI" : "Replicate";
    const subject = "Repeated analysis fallback in Vendors Eye";
    const notificationClaim = await database.transaction(async (transaction) => {
      // Take the row lock before sampling time so a delayed worker evaluates
      // expiry against the window that exists when it can update the state.
      await transaction
        .select({ id: analysisFallbackAlertStatesTable.id })
        .from(analysisFallbackAlertStatesTable)
        .where(and(
          eq(analysisFallbackAlertStatesTable.workspaceId, input.workspaceId),
          eq(analysisFallbackAlertStatesTable.provider, input.affectedProvider),
        ))
        .for("update");
      const now = new Date();
      const windowCutoff = new Date(now.getTime() - ANALYSIS_FALLBACK_WINDOW_MS);
      const cooldownCutoff = new Date(now.getTime() - ANALYSIS_FALLBACK_ALERT_COOLDOWN_MS);
      const idempotencyKey = createHash("sha256")
        .update(`vendor-watch:analysis-fallback:${input.workspaceId}:${input.affectedProvider}:${now.toISOString()}`)
        .digest("hex");
      const [state] = await transaction
        .insert(analysisFallbackAlertStatesTable)
        .values({
          workspaceId: input.workspaceId,
          provider: input.affectedProvider,
          fallbackCount: 1,
          windowStartedAt: now,
          lastFallbackAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            analysisFallbackAlertStatesTable.workspaceId,
            analysisFallbackAlertStatesTable.provider,
          ],
          set: {
            fallbackCount: sql`case
              when ${analysisFallbackAlertStatesTable.windowStartedAt} <= ${windowCutoff}
                then 1
              else ${analysisFallbackAlertStatesTable.fallbackCount} + 1
            end`,
            windowStartedAt: sql`case
              when ${analysisFallbackAlertStatesTable.windowStartedAt} <= ${windowCutoff}
                then ${now}
              else ${analysisFallbackAlertStatesTable.windowStartedAt}
            end`,
            lastFallbackAt: now,
            updatedAt: now,
          },
        })
        .returning();
      if (!state || state.fallbackCount < ANALYSIS_FALLBACK_ALERT_THRESHOLD) return null;
      // Keep an unresolved request as the owner until it is accepted or the
      // definitive-rejection retry limit is reached.
      if (state.retryPayload) return null;
      // This state row is scoped to the workspace and provider, so a warning
      // for one provider must not start the other's cooldown.
      if (state.lastNotifiedAt && state.lastNotifiedAt > cooldownCutoff) return null;

      const currentPreferences = await lockNotificationPreferences(input.workspaceId, transaction);
      if (
        !currentPreferences.analysisFallbackAlertsEnabled ||
        !currentPreferences.notificationEmail.trim()
      ) {
        return null;
      }

      const message =
        `Analyses in ${workspaceName} have repeatedly needed the configured fallback because ` +
        `${providerName} did not complete successfully. Review provider availability and routing in Vendors Eye.`;
      const payload: AnalysisFallbackAlertEmailPayload = {
        to: currentPreferences.notificationEmail,
        subject,
        html: `<h1>Repeated analysis fallback</h1><p>Analyses in <strong>${escapeHtml(workspaceName)}</strong> have repeatedly needed the configured fallback because <strong>${escapeHtml(providerName)}</strong> did not complete successfully.</p><p>Review provider availability and routing in Vendors Eye.</p>`,
        text: message,
      };
      const [claimed] = await transaction
        .update(analysisFallbackAlertStatesTable)
        .set({
          lastNotifiedAt: now,
          retryPayload: payload,
          retryIdempotencyKey: idempotencyKey,
          retryAttemptCount: 1,
          retryLastAttemptAt: now,
          updatedAt: now,
        })
        .where(and(
          eq(analysisFallbackAlertStatesTable.id, state.id),
          isNull(analysisFallbackAlertStatesTable.retryPayload),
          or(
            isNull(analysisFallbackAlertStatesTable.lastNotifiedAt),
            lte(analysisFallbackAlertStatesTable.lastNotifiedAt, cooldownCutoff),
          ),
        ))
        .returning({ id: analysisFallbackAlertStatesTable.id });
      return claimed ? { stateId: claimed.id, payload, idempotencyKey, attemptAt: now } : null;
    });
    if (!notificationClaim) return;

    await sendAnalysisFallbackAlertAttempt({
      stateId: notificationClaim.stateId,
      workspaceId: input.workspaceId,
      affectedProvider: input.affectedProvider,
      payload: notificationClaim.payload,
      idempotencyKey: notificationClaim.idempotencyKey,
      attemptCount: 1,
      attemptAt: notificationClaim.attemptAt,
      database,
    });
  } catch {
    logger.warn(
      { workspaceId: input.workspaceId, affectedProvider: input.affectedProvider },
      "Repeated analysis fallback notice could not be prepared",
    );
  }
}

async function sendAnalysisFallbackAlertAttempt(input: {
  stateId: number;
  workspaceId: string;
  affectedProvider: "replicate" | "openai";
  payload: AnalysisFallbackAlertEmailPayload;
  idempotencyKey: string;
  attemptCount: number;
  attemptAt: Date;
  database: TransactionalNotificationDatabase;
}): Promise<boolean> {
  try {
    await sendEmail({ ...input.payload, idempotencyKey: input.idempotencyKey });
    const [completed] = await input.database
      .update(analysisFallbackAlertStatesTable)
      .set({
        lastNotifiedAt: input.attemptAt,
        retryPayload: null,
        retryIdempotencyKey: null,
        retryAttemptCount: 0,
        retryLastAttemptAt: null,
        updatedAt: input.attemptAt,
      })
      .where(and(
        eq(analysisFallbackAlertStatesTable.id, input.stateId),
        eq(analysisFallbackAlertStatesTable.workspaceId, input.workspaceId),
        eq(analysisFallbackAlertStatesTable.retryIdempotencyKey, input.idempotencyKey),
      ))
      .returning({ id: analysisFallbackAlertStatesTable.id });
    if (!completed) {
      throw new Error("Accepted analysis fallback alert could not be matched to its retry record");
    }
    logger.info(
      { workspaceId: input.workspaceId, affectedProvider: input.affectedProvider },
      "Repeated analysis fallback notice accepted by provider",
    );
    return true;
  } catch (error) {
    if (error instanceof EmailDeliveryError && error.outcome === "rejected") {
      try {
        await input.database
          .update(analysisFallbackAlertStatesTable)
          .set({
            lastNotifiedAt: null,
            ...(input.attemptCount >= ANALYSIS_FALLBACK_ALERT_MAX_ATTEMPTS
              ? {
                  retryPayload: null,
                  retryIdempotencyKey: null,
                  retryAttemptCount: 0,
                  retryLastAttemptAt: null,
                }
              : {}),
            updatedAt: new Date(),
          })
          .where(and(
            eq(analysisFallbackAlertStatesTable.id, input.stateId),
            eq(analysisFallbackAlertStatesTable.workspaceId, input.workspaceId),
            eq(analysisFallbackAlertStatesTable.retryIdempotencyKey, input.idempotencyKey),
            eq(analysisFallbackAlertStatesTable.retryAttemptCount, input.attemptCount),
          ));
      } catch (releaseError) {
        logger.warn(
          {
            err: releaseError,
            workspaceId: input.workspaceId,
            affectedProvider: input.affectedProvider,
          },
          "Rejected repeated analysis fallback notice retry could not be updated",
        );
      }
    }
    // Keep the same serialized request and idempotency key for unknown
    // outcomes or a failed write after acceptance.
    logger.warn(
      { workspaceId: input.workspaceId, affectedProvider: input.affectedProvider },
      "Repeated analysis fallback notice delivery failed",
    );
    return false;
  }
}

async function retryPendingAnalysisFallbackAlerts(
  workspaceId: string,
  now: Date,
  database: TransactionalNotificationDatabase,
): Promise<NotificationRetryResult> {
  const preferences = await getOrCreateNotificationPreferences(workspaceId, database);
  if (!preferences.analysisFallbackAlertsEnabled || !preferences.notificationEmail.trim()) {
    return { retried: 0, skipped: 0 };
  }

  const retryBefore = new Date(now.getTime() - ANALYSIS_FALLBACK_ALERT_RETRY_DELAY_MS);
  const candidates = await database
    .select({ id: analysisFallbackAlertStatesTable.id })
    .from(analysisFallbackAlertStatesTable)
    .where(and(
      eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId),
      isNotNull(analysisFallbackAlertStatesTable.retryPayload),
      isNotNull(analysisFallbackAlertStatesTable.retryIdempotencyKey),
      lt(analysisFallbackAlertStatesTable.retryAttemptCount, ANALYSIS_FALLBACK_ALERT_MAX_ATTEMPTS),
      or(
        isNull(analysisFallbackAlertStatesTable.retryLastAttemptAt),
        lte(analysisFallbackAlertStatesTable.retryLastAttemptAt, retryBefore),
      ),
    ))
    .orderBy(analysisFallbackAlertStatesTable.retryLastAttemptAt)
    .limit(ANALYSIS_FALLBACK_ALERT_RETRY_BATCH_SIZE);

  let retried = 0;
  let skipped = 0;
  for (const candidate of candidates) {
    const claimed = await database.transaction(async (transaction) => {
      const [state] = await transaction
        .select()
        .from(analysisFallbackAlertStatesTable)
        .where(and(
          eq(analysisFallbackAlertStatesTable.id, candidate.id),
          eq(analysisFallbackAlertStatesTable.workspaceId, workspaceId),
        ))
        .limit(1)
        .for("update");
      if (
        !state?.retryPayload ||
        !state.retryIdempotencyKey ||
        state.retryAttemptCount >= ANALYSIS_FALLBACK_ALERT_MAX_ATTEMPTS ||
        (state.retryLastAttemptAt && state.retryLastAttemptAt > retryBefore)
      ) {
        return null;
      }
      const currentPreferences = await lockNotificationPreferences(workspaceId, transaction);
      if (
        !currentPreferences.analysisFallbackAlertsEnabled ||
        !currentPreferences.notificationEmail.trim()
      ) {
        return null;
      }
      const attemptCount = state.retryAttemptCount + 1;
      await transaction
        .update(analysisFallbackAlertStatesTable)
        .set({
          lastNotifiedAt: now,
          retryAttemptCount: attemptCount,
          retryLastAttemptAt: now,
          updatedAt: now,
        })
        .where(eq(analysisFallbackAlertStatesTable.id, state.id));
      return {
        stateId: state.id,
        provider: state.provider,
        payload: state.retryPayload,
        idempotencyKey: state.retryIdempotencyKey,
        attemptCount,
      };
    });
    if (!claimed) continue;
    if (await sendAnalysisFallbackAlertAttempt({
      stateId: claimed.stateId,
      workspaceId,
      affectedProvider: claimed.provider,
      payload: claimed.payload,
      idempotencyKey: claimed.idempotencyKey,
      attemptCount: claimed.attemptCount,
      attemptAt: now,
      database,
    })) {
      retried += 1;
    } else {
      skipped += 1;
    }
  }
  return { retried, skipped };
}

export async function notifyWorkspaceOfScanCoverageReduction(input: {
  workspaceId: string;
  eventId: string;
  providers: Array<{ id: number; name: string }>;
  effectiveAt: Date;
}): Promise<void> {
  const administrators = await db
    .select({ userId: vendorWatchMembersTable.userId })
    .from(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.workspaceId, input.workspaceId),
      eq(vendorWatchMembersTable.role, "admin"),
      eq(vendorWatchMembersTable.status, "active"),
    ));
  const workspaceName = await notificationWorkspaceName(input.workspaceId, db);
  const effectiveAt = `${input.effectiveAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const providerNames = input.providers.map(({ name }) => name);
  const htmlProviders = providerNames.map((name) => `<li>${escapeHtml(name)}</li>`).join("");
  const textProviders = providerNames.map((name) => `- ${name}`).join("\n");

  for (const { userId } of administrators) {
    let verifiedEmails: string[];
    try {
      verifiedEmails = (await getVendorWatchClerkEmailVerification(userId)).verifiedEmails;
    } catch (error) {
      logger.warn(
        { err: error, workspaceId: input.workspaceId, userId },
        "Could not look up an administrator email for a scan coverage notice",
      );
      continue;
    }
    for (const recipientEmail of new Set(verifiedEmails.map(normalizeAlertEmail).filter(Boolean))) {
      const idempotencyKey = createHash("sha256")
        .update(`vendor-watch:scan-coverage-reduction:${input.eventId}:${recipientEmail}`)
        .digest("hex");
      const subject = `Scan coverage changes for ${workspaceName}`;
      const emailPayload = {
        html: `<h1>Scan coverage has changed</h1><p>The plan change for ${escapeHtml(workspaceName)} means these providers will no longer be scanned:</p><ul>${htmlProviders}</ul><p>This takes effect at <strong>${escapeHtml(effectiveAt)}</strong>.</p><p>Review your monitored providers and update your priorities in Vendors Eye.</p>`,
        text: `Scan coverage has changed for ${workspaceName}.\n\nThese providers will no longer be scanned:\n${textProviders}\n\nThis takes effect at ${effectiveAt}.\n\nReview your monitored providers and update your priorities in Vendors Eye.`,
      };
      await db.insert(vendorWatchCoverageNoticeDeliveriesTable)
        .values({
          workspaceId: input.workspaceId,
          eventId: input.eventId,
          recipientEmail,
          subject,
          emailPayload,
          idempotencyKey,
        })
        .onConflictDoNothing({
          target: [
            vendorWatchCoverageNoticeDeliveriesTable.workspaceId,
            vendorWatchCoverageNoticeDeliveriesTable.eventId,
            vendorWatchCoverageNoticeDeliveriesTable.recipientEmail,
          ],
        });
    }
  }

  try {
    await processCoverageNoticeDeliveries(new Date(), input.workspaceId, input.eventId);
  } catch (error) {
    logger.warn(
      { err: error, workspaceId: input.workspaceId, eventId: input.eventId },
      "Could not process queued scan coverage reduction notices",
    );
  }
}

function normalizeAlertEmail(email: string) {
  return email.trim().toLowerCase();
}

async function processCoverageNoticeDelivery(
  deliveryId: number,
  workspaceId: string,
  now: Date,
  force: boolean,
): Promise<"accepted" | "failed" | "skipped"> {
  return db.transaction(async (transaction) => {
    const dueCondition = force
      ? inArray(vendorWatchCoverageNoticeDeliveriesTable.status, ["pending", "failed"])
      : and(
        inArray(vendorWatchCoverageNoticeDeliveriesTable.status, ["pending", "failed"]),
        lte(vendorWatchCoverageNoticeDeliveriesTable.nextAttemptAt, now),
        lt(vendorWatchCoverageNoticeDeliveriesTable.attemptCount, COVERAGE_NOTICE_MAX_ATTEMPTS),
      );
    const [delivery] = await transaction
      .select()
      .from(vendorWatchCoverageNoticeDeliveriesTable)
      .where(and(
        eq(vendorWatchCoverageNoticeDeliveriesTable.id, deliveryId),
        eq(vendorWatchCoverageNoticeDeliveriesTable.workspaceId, workspaceId),
        dueCondition,
      ))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!delivery) return "skipped";

    try {
      const providerResult = await sendEmail({
        to: delivery.recipientEmail,
        subject: delivery.subject,
        html: delivery.emailPayload.html,
        text: delivery.emailPayload.text,
        idempotencyKey: delivery.idempotencyKey,
      });
      await transaction
        .update(vendorWatchCoverageNoticeDeliveriesTable)
        .set({
          status: "accepted",
          attemptCount: delivery.attemptCount + 1,
          failureReason: null,
          providerMessageId: providerResult.id ?? null,
          acceptedAt: now,
          updatedAt: now,
        })
        .where(eq(vendorWatchCoverageNoticeDeliveriesTable.id, delivery.id));
      return "accepted";
    } catch (error) {
      const attemptCount = delivery.attemptCount + 1;
      const failureReason = errorMessage(error);
      await transaction
        .update(vendorWatchCoverageNoticeDeliveriesTable)
        .set({
          status: "failed",
          attemptCount,
          nextAttemptAt: new Date(now.getTime() + COVERAGE_NOTICE_RETRY_DELAY_MS),
          failureReason,
          updatedAt: now,
        })
        .where(eq(vendorWatchCoverageNoticeDeliveriesTable.id, delivery.id));
      logger.warn(
        {
          err: error,
          workspaceId,
          eventId: delivery.eventId,
          deliveryId: delivery.id,
          attemptCount,
          maxAttempts: COVERAGE_NOTICE_MAX_ATTEMPTS,
        },
        "Could not send a scan coverage reduction notice",
      );
      return "failed";
    }
  });
}

export async function processCoverageNoticeDeliveries(
  now = new Date(),
  workspaceId?: string,
  eventId?: string,
): Promise<NotificationRetryResult> {
  const conditions = [
    inArray(vendorWatchCoverageNoticeDeliveriesTable.status, ["pending", "failed"]),
    lte(vendorWatchCoverageNoticeDeliveriesTable.nextAttemptAt, now),
    lt(vendorWatchCoverageNoticeDeliveriesTable.attemptCount, COVERAGE_NOTICE_MAX_ATTEMPTS),
  ];
  if (workspaceId) conditions.push(eq(vendorWatchCoverageNoticeDeliveriesTable.workspaceId, workspaceId));
  if (eventId) conditions.push(eq(vendorWatchCoverageNoticeDeliveriesTable.eventId, eventId));
  const candidates = await db
    .select({
      id: vendorWatchCoverageNoticeDeliveriesTable.id,
      workspaceId: vendorWatchCoverageNoticeDeliveriesTable.workspaceId,
    })
    .from(vendorWatchCoverageNoticeDeliveriesTable)
    .where(and(...conditions))
    .orderBy(vendorWatchCoverageNoticeDeliveriesTable.nextAttemptAt)
    .limit(100);

  let retried = 0;
  let skipped = 0;
  for (const delivery of candidates) {
    const result = await processCoverageNoticeDelivery(delivery.id, delivery.workspaceId, now, false);
    if (result === "accepted") retried += 1;
    else skipped += 1;
  }
  return { retried, skipped };
}

export async function retryFailedCoverageNoticeDeliveries(
  workspaceId: string,
  now = new Date(),
): Promise<NotificationRetryResult> {
  const candidates = await db
    .select({ id: vendorWatchCoverageNoticeDeliveriesTable.id })
    .from(vendorWatchCoverageNoticeDeliveriesTable)
    .where(and(
      eq(vendorWatchCoverageNoticeDeliveriesTable.workspaceId, workspaceId),
      eq(vendorWatchCoverageNoticeDeliveriesTable.status, "failed"),
    ))
    .orderBy(vendorWatchCoverageNoticeDeliveriesTable.updatedAt)
    .limit(100);
  let retried = 0;
  let skipped = 0;
  for (const { id } of candidates) {
    const result = await processCoverageNoticeDelivery(id, workspaceId, now, true);
    if (result === "accepted") retried += 1;
    else if (result === "failed") skipped += 1;
    else skipped += 1;
  }
  return { retried, skipped };
}

export async function listCoverageNoticeDeliveries(workspaceId: string) {
  return db
    .select({
      id: vendorWatchCoverageNoticeDeliveriesTable.id,
      eventId: vendorWatchCoverageNoticeDeliveriesTable.eventId,
      recipientEmail: vendorWatchCoverageNoticeDeliveriesTable.recipientEmail,
      subject: vendorWatchCoverageNoticeDeliveriesTable.subject,
      status: vendorWatchCoverageNoticeDeliveriesTable.status,
      attemptCount: vendorWatchCoverageNoticeDeliveriesTable.attemptCount,
      nextAttemptAt: vendorWatchCoverageNoticeDeliveriesTable.nextAttemptAt,
      failureReason: vendorWatchCoverageNoticeDeliveriesTable.failureReason,
      providerMessageId: vendorWatchCoverageNoticeDeliveriesTable.providerMessageId,
      createdAt: vendorWatchCoverageNoticeDeliveriesTable.createdAt,
      acceptedAt: vendorWatchCoverageNoticeDeliveriesTable.acceptedAt,
    })
    .from(vendorWatchCoverageNoticeDeliveriesTable)
    .where(eq(vendorWatchCoverageNoticeDeliveriesTable.workspaceId, workspaceId))
    .orderBy(desc(vendorWatchCoverageNoticeDeliveriesTable.createdAt))
    .limit(100);
}

function urgentAlertIdempotencyKey(changeId: number, recipientEmail: string) {
  return createHash("sha256")
    .update(`vendor-watch:urgent-alert:${changeId}:${normalizeAlertEmail(recipientEmail)}`)
    .digest("hex");
}

/**
 * Claims and delivers durable access-request alert jobs. Each job row is held
 * under a PostgreSQL row lock until its recipient deliveries are recorded, so
 * separate API workers cannot send the same alert concurrently.
 */
export async function processWorkspaceAccessRequestAlertJobs(
  now = new Date(),
  workspaceId?: string,
) {
  const conditions = [
    inArray(vendorWatchAccessRequestAlertJobsTable.status, ["pending", "failed"]),
    lt(vendorWatchAccessRequestAlertJobsTable.attemptCount, ACCESS_REQUEST_ALERT_MAX_ATTEMPTS),
    lte(vendorWatchAccessRequestAlertJobsTable.nextAttemptAt, now),
  ];
  if (workspaceId) conditions.push(eq(vendorWatchAccessRequestAlertJobsTable.workspaceId, workspaceId));
  const jobs = await db
    .select({ id: vendorWatchAccessRequestAlertJobsTable.id })
    .from(vendorWatchAccessRequestAlertJobsTable)
    .where(and(...conditions))
    .orderBy(vendorWatchAccessRequestAlertJobsTable.nextAttemptAt)
    .limit(20);

  let processed = 0;
  let failed = 0;
  for (const candidate of jobs) {
    try {
      const result = await db.transaction(async (transaction) => {
        const [job] = await transaction
          .select()
          .from(vendorWatchAccessRequestAlertJobsTable)
          .where(and(
            eq(vendorWatchAccessRequestAlertJobsTable.id, candidate.id),
            inArray(vendorWatchAccessRequestAlertJobsTable.status, ["pending", "failed"]),
            lt(vendorWatchAccessRequestAlertJobsTable.attemptCount, ACCESS_REQUEST_ALERT_MAX_ATTEMPTS),
            lte(vendorWatchAccessRequestAlertJobsTable.nextAttemptAt, now),
          ))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!job) return "skipped" as const;

        let recipientEmails: string[];
        let hasActiveAdminWithoutVerifiedEmail: boolean;
        try {
          const administrators = await transaction
            .select({ userId: vendorWatchMembersTable.userId })
            .from(vendorWatchMembersTable)
            .where(and(
              eq(vendorWatchMembersTable.workspaceId, job.workspaceId),
              eq(vendorWatchMembersTable.role, "admin"),
              eq(vendorWatchMembersTable.status, "active"),
            ));
          const emailVerifications = await Promise.all(administrators.map(({ userId }) =>
            getVendorWatchClerkEmailVerification(userId),
          ));
          hasActiveAdminWithoutVerifiedEmail = emailVerifications.some(
            ({ verifiedEmails }) => verifiedEmails.length === 0,
          );
          recipientEmails = [...new Set(
            emailVerifications.flatMap(({ verifiedEmails }) => verifiedEmails)
              .map(normalizeAlertEmail)
              .filter(Boolean),
          )];
        } catch (error) {
          const attemptCount = job.attemptCount + 1;
          const exhausted = attemptCount >= ACCESS_REQUEST_ALERT_MAX_ATTEMPTS;
          const failureReason = exhausted
            ? `Administrator lookup failed after ${ACCESS_REQUEST_ALERT_MAX_ATTEMPTS} attempts: ${errorMessage(error)}`
            : errorMessage(error);
          await transaction
            .update(vendorWatchAccessRequestAlertJobsTable)
            .set({
              status: "failed",
              attemptCount,
              nextAttemptAt: new Date(now.getTime() + ACCESS_REQUEST_ALERT_RETRY_DELAY_MS),
              failureReason,
            })
            .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job.id));
          logger.warn(
            {
              err: error,
              workspaceId: job.workspaceId,
              accessRequestId: job.accessRequestId,
              attemptCount,
              maxAttempts: ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
              exhausted,
            },
            exhausted
              ? "Workspace access request administrator lookup exhausted its retry limit"
              : "Workspace access request administrator lookup failed; alert job will retry",
          );
          return "failed" as const;
        }

        const existingDeliveryRecipients = await transaction
          .select({
            recipientEmail: vendorWatchAccessRequestAlertDeliveriesTable.recipientEmail,
            status: vendorWatchAccessRequestAlertDeliveriesTable.status,
          })
          .from(vendorWatchAccessRequestAlertDeliveriesTable)
          .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job.id));
        const existingNormalizedRecipients = new Set(
          existingDeliveryRecipients.map(({ recipientEmail }) => normalizeAlertEmail(recipientEmail)),
        );
        const acceptedNormalizedRecipients = new Set(
          existingDeliveryRecipients
            .filter(({ status }) => status === "accepted")
            .map(({ recipientEmail }) => normalizeAlertEmail(recipientEmail)),
        );
        const unresolvedDeliveries = await transaction
          .select({
            id: vendorWatchAccessRequestAlertDeliveriesTable.id,
            recipientEmail: vendorWatchAccessRequestAlertDeliveriesTable.recipientEmail,
            status: vendorWatchAccessRequestAlertDeliveriesTable.status,
            attemptCount: vendorWatchAccessRequestAlertDeliveriesTable.attemptCount,
            nextAttemptAt: vendorWatchAccessRequestAlertDeliveriesTable.nextAttemptAt,
          })
          .from(vendorWatchAccessRequestAlertDeliveriesTable)
          .where(and(
            eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job.id),
            inArray(vendorWatchAccessRequestAlertDeliveriesTable.status, [
              "pending",
              "failed",
              "superseded",
            ]),
          ))
          .orderBy(vendorWatchAccessRequestAlertDeliveriesTable.id);
        const unresolvedByRecipient = new Map<string, typeof unresolvedDeliveries>();
        for (const delivery of unresolvedDeliveries) {
          const normalizedRecipient = normalizeAlertEmail(delivery.recipientEmail);
          const rows = unresolvedByRecipient.get(normalizedRecipient) ?? [];
          rows.push(delivery);
          unresolvedByRecipient.set(normalizedRecipient, rows);
        }
        const selectedDeliveryByRecipient = new Map<string, number>();
        for (const [normalizedRecipient, deliveries] of unresolvedByRecipient) {
          // Keep one stable row responsible for this normalized recipient.
          // Backoff and exhausted attempts must not make a newer duplicate
          // eligible as an accidental fallback.
          const selectedDelivery = deliveries.find((delivery) =>
            delivery.status === "pending" || delivery.status === "failed",
          ) ?? deliveries[0];
          if (selectedDelivery) selectedDeliveryByRecipient.set(normalizedRecipient, selectedDelivery.id);
        }
        for (const delivery of unresolvedDeliveries) {
          const normalizedRecipient = normalizeAlertEmail(delivery.recipientEmail);
          if (acceptedNormalizedRecipients.has(normalizedRecipient)) {
            if (delivery.status !== "superseded") {
              await transaction
                .update(vendorWatchAccessRequestAlertDeliveriesTable)
                .set({
                  status: "superseded",
                  failureReason: "Equivalent recipient already has an accepted delivery",
                  updatedAt: now,
                })
                .where(and(
                  eq(vendorWatchAccessRequestAlertDeliveriesTable.id, delivery.id),
                  inArray(vendorWatchAccessRequestAlertDeliveriesTable.status, ["pending", "failed"]),
                ));
            }
            continue;
          }
          if (selectedDeliveryByRecipient.get(normalizedRecipient) !== delivery.id) {
            if (delivery.status !== "superseded") {
              await transaction
                .update(vendorWatchAccessRequestAlertDeliveriesTable)
                .set({
                  status: "superseded",
                  failureReason: "Duplicate unresolved delivery for normalized recipient",
                  updatedAt: now,
                })
                .where(and(
                  eq(vendorWatchAccessRequestAlertDeliveriesTable.id, delivery.id),
                  inArray(vendorWatchAccessRequestAlertDeliveriesTable.status, ["pending", "failed"]),
                ));
            }
            continue;
          }

          const isCurrentRecipient = recipientEmails.includes(normalizedRecipient);
          if (isCurrentRecipient) {
            if (delivery.status === "superseded") {
              await transaction
                .update(vendorWatchAccessRequestAlertDeliveriesTable)
                .set({
                  status: "pending",
                  failureReason: null,
                  nextAttemptAt: now,
                  updatedAt: now,
                })
                .where(and(
                  eq(vendorWatchAccessRequestAlertDeliveriesTable.id, delivery.id),
                  eq(vendorWatchAccessRequestAlertDeliveriesTable.status, "superseded"),
                ));
            }
            continue;
          }
          if (delivery.status === "superseded" || hasActiveAdminWithoutVerifiedEmail) continue;
          await transaction
            .update(vendorWatchAccessRequestAlertDeliveriesTable)
            .set({
              status: "superseded",
              failureReason: "Recipient is no longer an active workspace administrator",
              updatedAt: now,
            })
            .where(and(
              eq(vendorWatchAccessRequestAlertDeliveriesTable.id, delivery.id),
              inArray(vendorWatchAccessRequestAlertDeliveriesTable.status, ["pending", "failed"]),
            ));
        }

        if (recipientEmails.length) {
          const recipientsWithoutExistingDeliveries = recipientEmails.filter(
            (recipientEmail) => !existingNormalizedRecipients.has(normalizeAlertEmail(recipientEmail)),
          );
          if (recipientsWithoutExistingDeliveries.length) {
            await transaction
              .insert(vendorWatchAccessRequestAlertDeliveriesTable)
              .values(recipientsWithoutExistingDeliveries.map((recipientEmail) => ({
                jobId: job.id,
                recipientEmail,
                nextAttemptAt: now,
              })))
              .onConflictDoNothing({
                target: [
                  vendorWatchAccessRequestAlertDeliveriesTable.jobId,
                  vendorWatchAccessRequestAlertDeliveriesTable.recipientEmail,
                ],
              });
          }
        }

        const [workspace] = await transaction
          .select({ name: vendorWatchWorkspacesTable.name })
          .from(vendorWatchWorkspacesTable)
          .where(eq(vendorWatchWorkspacesTable.id, job.workspaceId))
          .limit(1);
        const pendingDeliveries = await transaction
          .select()
          .from(vendorWatchAccessRequestAlertDeliveriesTable)
          .where(and(
            eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job.id),
            inArray(vendorWatchAccessRequestAlertDeliveriesTable.status, ["pending", "failed"]),
            lt(vendorWatchAccessRequestAlertDeliveriesTable.attemptCount, ACCESS_REQUEST_ALERT_MAX_ATTEMPTS),
            lte(vendorWatchAccessRequestAlertDeliveriesTable.nextAttemptAt, now),
          ))
          .orderBy(vendorWatchAccessRequestAlertDeliveriesTable.id);

        for (const delivery of pendingDeliveries) {
          if (hasActiveAdminWithoutVerifiedEmail) continue;
          let status: "accepted" | "failed" = "accepted";
          let failureReason: string | null = null;
          let providerMessageId: string | null = null;
          try {
            const idempotencyKey = createHash("sha256")
              .update(`vendor-watch:workspace-access-request:${job.accessRequestId}:${delivery.recipientEmail}`)
              .digest("hex");
            const result = await sendWorkspaceAccessRequestEmail({
              to: normalizeAlertEmail(delivery.recipientEmail),
              workspaceName: workspace?.name ?? "Organization workspace",
              requestsUrl: job.requestsUrl,
              idempotencyKey,
            });
            providerMessageId = result.id ?? null;
          } catch (error) {
            status = "failed";
            failureReason = errorMessage(error);
          }
          await transaction
            .update(vendorWatchAccessRequestAlertDeliveriesTable)
            .set({
              status,
              attemptCount: delivery.attemptCount + 1,
              nextAttemptAt: new Date(now.getTime() + ACCESS_REQUEST_ALERT_RETRY_DELAY_MS),
              failureReason,
              providerMessageId,
              updatedAt: now,
            })
            .where(eq(vendorWatchAccessRequestAlertDeliveriesTable.id, delivery.id));
        }

        const remainingUnresolvedDeliveries = await transaction
          .select({ id: vendorWatchAccessRequestAlertDeliveriesTable.id })
          .from(vendorWatchAccessRequestAlertDeliveriesTable)
          .where(and(
            eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job.id),
            inArray(vendorWatchAccessRequestAlertDeliveriesTable.status, ["pending", "failed"]),
          ))
          .limit(1);
        const complete = !hasActiveAdminWithoutVerifiedEmail && remainingUnresolvedDeliveries.length === 0;
        await transaction
          .update(vendorWatchAccessRequestAlertJobsTable)
          .set({
            status: complete ? "complete" : "failed",
            attemptCount: hasActiveAdminWithoutVerifiedEmail
              ? job.attemptCount
              : job.attemptCount + 1,
            nextAttemptAt: new Date(now.getTime() + ACCESS_REQUEST_ALERT_RETRY_DELAY_MS),
            failureReason: complete
              ? null
              : hasActiveAdminWithoutVerifiedEmail
                ? ACCESS_REQUEST_ALERT_UNVERIFIED_ADMIN_EMAIL_FAILURE_REASON
                : "One or more administrator alerts could not be delivered",
            completedAt: complete ? now : null,
          })
          .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job.id));
        return complete ? "complete" as const : "failed" as const;
      });
      if (result !== "skipped") processed += 1;
      if (result === "failed") failed += 1;
    } catch (error) {
      failed += 1;
      logger.error({ err: error, jobId: candidate.id }, "Workspace access request alert job failed");
    }
  }
  return { processed, failed };
}

export async function restartExhaustedWorkspaceAccessRequestAlertJob(
  workspaceId: string,
  accessRequestId: string,
  now = new Date(),
): Promise<boolean> {
  return db.transaction(async (transaction) => {
    const [job] = await transaction
      .select({
        id: vendorWatchAccessRequestAlertJobsTable.id,
        status: vendorWatchAccessRequestAlertJobsTable.status,
        attemptCount: vendorWatchAccessRequestAlertJobsTable.attemptCount,
        failureReason: vendorWatchAccessRequestAlertJobsTable.failureReason,
      })
      .from(vendorWatchAccessRequestAlertJobsTable)
      .where(and(
        eq(vendorWatchAccessRequestAlertJobsTable.workspaceId, workspaceId),
        eq(vendorWatchAccessRequestAlertJobsTable.accessRequestId, accessRequestId),
      ))
      .limit(1)
      .for("update");
    if (!job || job.status !== "failed") {
      return false;
    }
    const lookupExhausted = isWorkspaceAccessRequestAlertLookupExhausted(job);
    const exhaustedRecipientDeliveries = lookupExhausted
      ? []
      : await transaction
        .select({ id: vendorWatchAccessRequestAlertDeliveriesTable.id })
        .from(vendorWatchAccessRequestAlertDeliveriesTable)
        .where(and(
          eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job.id),
          eq(vendorWatchAccessRequestAlertDeliveriesTable.status, "failed"),
          gte(
            vendorWatchAccessRequestAlertDeliveriesTable.attemptCount,
            ACCESS_REQUEST_ALERT_MAX_ATTEMPTS,
          ),
        ));
    if (!lookupExhausted && exhaustedRecipientDeliveries.length === 0) {
      return false;
    }

    await transaction
      .update(vendorWatchAccessRequestAlertJobsTable)
      .set({
        attemptCount: 0,
        nextAttemptAt: now,
        failureReason: null,
        completedAt: null,
      })
      .where(eq(vendorWatchAccessRequestAlertJobsTable.id, job.id));
    const exhaustedDeliveryIds = exhaustedRecipientDeliveries.map(({ id }) => id);
    const retryableDeliveriesCondition = lookupExhausted
      ? and(
        eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job.id),
        eq(vendorWatchAccessRequestAlertDeliveriesTable.status, "failed"),
      )
      : and(
        eq(vendorWatchAccessRequestAlertDeliveriesTable.jobId, job.id),
        eq(vendorWatchAccessRequestAlertDeliveriesTable.status, "failed"),
        inArray(vendorWatchAccessRequestAlertDeliveriesTable.id, exhaustedDeliveryIds),
      );
    await transaction
      .update(vendorWatchAccessRequestAlertDeliveriesTable)
      .set({
        attemptCount: 0,
        nextAttemptAt: now,
        failureReason: null,
        updatedAt: now,
      })
      .where(retryableDeliveriesCondition);
    return true;
  });
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message.slice(0, 1000) : "Unknown email delivery error";
}

async function notificationWorkspaceName(workspaceId: string, database: NotificationDatabase) {
  const [workspace] = await database
    .select({ name: vendorWatchWorkspacesTable.name })
    .from(vendorWatchWorkspacesTable)
    .where(eq(vendorWatchWorkspacesTable.id, workspaceId))
    .limit(1);
  return workspace?.name ?? (
    workspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID ? "Default workspace" : "Organization workspace"
  );
}

type ChangeWithVendor = {
  id: number;
  vendorId: number;
  vendorName: string;
  vendorSlug: string;
  title: string;
  modelId: string | null;
  summary: string | null;
  category: string | null;
  severity: string | null;
  score: number | null;
  status: string;
  detectedAt: Date;
  effectiveDate: string | null;
  confidence: number | null;
  sourceType: string;
  analysisStatus: string;
  analysisError: string | null;
  analysisProvider: "replicate" | "openai" | null;
  analysisModel: string | null;
  analysisStartedAt: Date | null;
  analysisRecoveryReason: string | null;
  recommendation?: string | null;
  evidenceUrl?: string;
};

export async function getOrCreateNotificationPreferences(
  workspaceId = VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  database: NotificationDatabase = db,
) {
  let [preferences] = await database
    .select()
    .from(notificationPreferencesTable)
    .where(eq(notificationPreferencesTable.workspaceId, workspaceId))
    .limit(1);
  if (!preferences) {
    const initialPreferences = workspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID
      ? { ...defaultNotificationPreferences, workspaceId }
      : {
          adminTimezone: "UTC",
          notificationEmail: "",
          urgentAlertsEnabled: false,
          weeklyDigestEnabled: false,
          analysisFallbackAlertsEnabled: false,
          urgentThreshold: defaultNotificationPreferences.urgentThreshold,
          workspaceId,
        };
    [preferences] = await database
      .insert(notificationPreferencesTable)
      .values(initialPreferences)
      .onConflictDoNothing({ target: notificationPreferencesTable.workspaceId })
      .returning();
    if (!preferences) {
      [preferences] = await database
        .select()
        .from(notificationPreferencesTable)
        .where(eq(notificationPreferencesTable.workspaceId, workspaceId))
        .limit(1);
    }
    if (!preferences) {
      throw new Error("Notification preferences could not be initialized for this workspace");
    }
  }
  return preferences;
}

async function lockNotificationPreferences(
  workspaceId: string,
  database: NotificationDatabase,
) {
  await getOrCreateNotificationPreferences(workspaceId, database);
  const [preferences] = await database
    .select()
    .from(notificationPreferencesTable)
    .where(eq(notificationPreferencesTable.workspaceId, workspaceId))
    .limit(1)
    .for("update");
  if (!preferences) {
    throw new Error("Notification preferences could not be loaded for this workspace");
  }
  return preferences;
}

async function acquireUrgentAlertLock(
  changeId: number,
  database: Pick<typeof db, "execute">,
) {
  const lockKey = `vendor-watch:urgent-alert:${changeId}`;
  await database.execute(sql`
    select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0::bigint))
  `);
}

export async function sendNotificationTestEmail(
  workspaceId = VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  database: NotificationDatabase = db,
) {
  const preferences = await getOrCreateNotificationPreferences(workspaceId, database);
  if (!preferences.notificationEmail.trim()) {
    throw new Error("Notification recipient is not configured for this workspace");
  }
  const subject = "Vendors Eye email delivery test";
  let status: "accepted" | "failed" = "accepted";
  let failureReason: string | null = null;
  let providerMessageId: string | null = null;

  try {
    const providerResult = await sendEmail({
      to: preferences.notificationEmail,
      subject,
      html: "<h1>Vendors Eye email delivery test</h1><p>Your team notification email is connected and ready to receive weekly digests and urgent provider-change alerts.</p>",
    });
    providerMessageId = providerResult.id ?? null;
  } catch (error) {
    status = "failed";
    failureReason = errorMessage(error);
  }

  const [delivery] = await database
    .insert(notificationDeliveriesTable)
    .values({
      workspaceId,
      type: "settings_test",
      status,
      recipientEmail: preferences.notificationEmail,
      subject,
      summary: { kind: "settings_test" },
      failureReason,
      providerMessageId,
    })
    .returning();

  logger.info(
    {
      deliveryId: delivery.id,
      recipientEmail: preferences.notificationEmail,
    },
    status === "accepted"
      ? "Notification test email accepted by provider"
      : "Notification test email delivery failed",
  );

  return { delivery };
}

function summarizeChange(change: ChangeWithVendor) {
  const analysisComplete = change.analysisStatus === "complete";
  return {
    id: change.id,
    vendorId: change.vendorId,
    vendorName: change.vendorName,
    vendorSlug: change.vendorSlug,
    title: change.title,
    modelId: change.modelId,
    summary: analysisComplete ? change.summary : null,
    category: analysisComplete ? change.category : null,
    severity: analysisComplete ? change.severity : null,
    score: analysisComplete ? change.score : null,
    status: change.status,
    detectedAt: change.detectedAt,
    effectiveDate: change.effectiveDate,
    confidence: analysisComplete ? change.confidence : null,
    sourceType: change.sourceType,
    analysisStatus: change.analysisStatus,
    analysisError: change.analysisError,
    analysisProvider: change.analysisProvider,
    analysisModel: change.analysisModel,
    analysisStartedAt: change.analysisStartedAt,
    analysisRecoveryReason: change.analysisRecoveryReason,
    recommendation: analysisComplete ? change.recommendation : null,
    evidenceUrl: change.evidenceUrl,
  };
}

function dateKeyInTimeZone(date: Date, timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const value = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value ?? "";
    return `${value("year")}-${value("month")}-${value("day")}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function containsExactMappedModelId(text: string, modelId: string) {
  const escaped = modelId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_./:-])${escaped}(?=$|[^A-Za-z0-9_./:-])`).test(text);
}

function matchingDigestServices(
  change: {
    vendorId: number;
    modelId: string | null;
    title: string;
    summary: string | null;
    whyItMatters: string | null;
    beforeText: string;
    afterText: string;
    recommendation: string | null;
  },
  mappings: Array<{ vendorId: number; serviceName: string; modelIds: string[] }>,
) {
  const vendorMappings = mappings.filter((mapping) => mapping.vendorId === change.vendorId);
  if (change.modelId) {
    return vendorMappings
      .filter((mapping) => mapping.modelIds.includes(change.modelId!))
      .map((mapping) => mapping.serviceName);
  }
  const evidenceText = [
    change.title,
    change.summary,
    change.whyItMatters,
    change.beforeText,
    change.afterText,
    change.recommendation,
  ].filter(Boolean).join("\n");
  const exactModelMatches = vendorMappings.filter((mapping) =>
    mapping.modelIds.some((modelId) => containsExactMappedModelId(evidenceText, modelId)),
  );
  if (exactModelMatches.length > 0) {
    return exactModelMatches.map((mapping) => mapping.serviceName);
  }
  const namesSpecificModel =
    /\b(?:claude|gpt|gemini)-[A-Za-z0-9][A-Za-z0-9._-]*\b/i.test(evidenceText);
  return namesSpecificModel ? [] : vendorMappings.map((mapping) => mapping.serviceName);
}

async function loadNotificationChanges(
  workspaceId: string,
  database: NotificationDatabase = db,
) {
  const rows = await database
    .select({
      change: changesTable,
      vendorName: vendorsTable.name,
      vendorSlug: vendorsTable.slug,
    })
    .from(changesTable)
    .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(changesTable.status, "needs_review"),
      eq(vendorsTable.workspaceId, workspaceId),
    ))
    .orderBy(desc(changesTable.detectedAt));

  if (rows.length === 0) return [];
  const changeIds = rows.map(({ change }) => change.id);
  const vendorIds = [...new Set(rows.map(({ change }) => change.vendorId))];
  const [impacts, serviceMappings, lifecycleReviews] = await Promise.all([
    database.select({
      changeId: changeImpactsTable.changeId,
      ownerUserId: changeImpactsTable.ownerUserId,
      mitigation: changeImpactsTable.mitigation,
    }).from(changeImpactsTable).where(and(
      eq(changeImpactsTable.workspaceId, workspaceId),
      inArray(changeImpactsTable.changeId, changeIds),
    )),
    database.select({
      vendorId: serviceVendorDependenciesTable.vendorId,
      serviceId: serviceVendorDependenciesTable.serviceId,
      modelIds: serviceVendorDependenciesTable.modelIds,
      serviceName: servicesTable.name,
    }).from(serviceVendorDependenciesTable)
      .innerJoin(servicesTable, and(
        eq(servicesTable.id, serviceVendorDependenciesTable.serviceId),
        eq(servicesTable.workspaceId, serviceVendorDependenciesTable.workspaceId),
      ))
      .where(and(
        eq(serviceVendorDependenciesTable.workspaceId, workspaceId),
        inArray(serviceVendorDependenciesTable.vendorId, vendorIds),
      )),
    database.select({
      vendorId: serviceModelLifecycleReviewsTable.vendorId,
      serviceId: serviceModelLifecycleReviewsTable.serviceId,
      modelId: serviceModelLifecycleReviewsTable.modelId,
      effectiveDate: serviceModelLifecycleReviewsTable.effectiveDate,
      ownerUserId: serviceModelLifecycleReviewsTable.ownerUserId,
      nextStep: serviceModelLifecycleReviewsTable.nextStep,
      status: serviceModelLifecycleReviewsTable.status,
      serviceName: servicesTable.name,
    }).from(serviceModelLifecycleReviewsTable)
      .innerJoin(servicesTable, and(
        eq(servicesTable.id, serviceModelLifecycleReviewsTable.serviceId),
        eq(servicesTable.workspaceId, serviceModelLifecycleReviewsTable.workspaceId),
      ))
      .where(and(
        eq(serviceModelLifecycleReviewsTable.workspaceId, workspaceId),
        inArray(serviceModelLifecycleReviewsTable.vendorId, vendorIds),
      )),
  ]);
  const ownerIds = [...new Set([
    ...impacts.flatMap((impact) => impact.ownerUserId ? [impact.ownerUserId] : []),
    ...lifecycleReviews.map((review) => review.ownerUserId),
  ])];
  const members = ownerIds.length > 0
    ? await database.select({
      userId: vendorWatchMembersTable.userId,
      displayName: vendorWatchMembersTable.displayName,
    }).from(vendorWatchMembersTable).where(and(
      eq(vendorWatchMembersTable.workspaceId, workspaceId),
      eq(vendorWatchMembersTable.status, "active"),
      inArray(vendorWatchMembersTable.userId, ownerIds),
    ))
    : [];
  const namesByUserId = new Map(
    members.map((member) => [member.userId, member.displayName?.trim() || null]),
  );
  const impactsByChangeId = new Map(impacts.map((impact) => [impact.changeId, impact]));

  return rows.map(({ change, vendorName, vendorSlug }) => {
    const summary = summarizeChange({ ...change, vendorName, vendorSlug });
    const impact = impactsByChangeId.get(change.id);
    const evidenceText = [
      change.title,
      change.summary,
      change.whyItMatters,
      change.beforeText,
      change.afterText,
      change.recommendation,
    ].filter(Boolean).join("\n");
    const servicePlans = lifecycleReviews
      .filter((review) =>
        review.vendorId === change.vendorId &&
        (change.modelId
          ? review.modelId === change.modelId
          : containsExactMappedModelId(evidenceText, review.modelId)),
      )
      .map((review) => ({
        serviceName: review.serviceName,
        ownerName: namesByUserId.get(review.ownerUserId) ?? null,
        status: review.status,
        effectiveDate: review.effectiveDate,
        nextStep: review.nextStep,
      }));
    const lifecycleOwners = [...new Set(servicePlans.flatMap((plan) => plan.ownerName ? [plan.ownerName] : []))];
    return {
      ...summary,
      whyItMatters: change.analysisStatus === "complete" ? change.whyItMatters : null,
      reviewStatus: change.status,
      effectiveDate: change.effectiveDate ??
        servicePlans.map((plan) => plan.effectiveDate).sort()[0] ??
        null,
      ownerName: impact?.ownerUserId
        ? namesByUserId.get(impact.ownerUserId) ?? null
        : lifecycleOwners.length === 1
          ? lifecycleOwners[0]
          : lifecycleOwners.length > 1
            ? "Multiple service owners"
            : null,
      mappedServices: matchingDigestServices(change, serviceMappings),
      assignedNextStep: impact?.mitigation ??
        (servicePlans.length === 1 ? servicePlans[0]?.nextStep : null) ??
        null,
      servicePlans,
    };
  });
}

export async function getDigestSummary(
  workspaceId = VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  database: NotificationDatabase = db,
  now = new Date(),
  timeZone = "UTC",
) {
  const unresolvedChanges = await loadNotificationChanges(workspaceId, database);
  const today = dateKeyInTimeZone(now, timeZone);
  const upcomingChanges = unresolvedChanges.filter(
    (change) => change.effectiveDate != null && change.effectiveDate >= today,
  );
  return {
    generatedAt: now,
    unresolvedCount: unresolvedChanges.length,
    upcomingCount: upcomingChanges.length,
    unresolvedChanges,
    upcomingChanges,
  };
}

export async function getNotificationCenter(
  workspaceId = VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  deliveryConditions: SQL[] = [],
) {
  const [preferences, digest, deliveries] = await Promise.all([
    getOrCreateNotificationPreferences(workspaceId),
    getDigestSummary(workspaceId),
    db
      .select()
      .from(notificationDeliveriesTable)
      .where(and(eq(notificationDeliveriesTable.workspaceId, workspaceId), ...deliveryConditions))
      .orderBy(desc(notificationDeliveriesTable.sentAt))
      .limit(20),
  ]);
  return {
    preferences,
    digest,
    // A delivery that needs repair may contain a stale recipient. Keep the
    // record useful for operations without returning that address.
    deliveries: deliveries.map((delivery) => ({
      ...sanitizeNotificationDeliveryForAdmin(delivery),
    })),
  };
}

export function sanitizeNotificationDeliveryForAdmin(
  delivery: typeof notificationDeliveriesTable.$inferSelect,
) {
  return {
    ...delivery,
    recipientEmail: delivery.quarantineReason || delivery.status === "quarantined"
      ? "redacted@vendor-watch.invalid"
      : delivery.recipientEmail,
  };
}

export type NotificationQuarantineReason =
  | "workspace_mismatch"
  | "missing_change"
  | "invalid_reference";

type LegacyNotificationDeliveryRow = {
  delivery: typeof notificationDeliveriesTable.$inferSelect;
  changeWorkspaceId: string | null;
};

export type LegacyNotificationBackfillFinding = {
  deliveryId: number;
  type: string;
  workspaceId: string;
  changeId: number | null;
  expectedQuarantineReason: NotificationQuarantineReason;
  existingQuarantineReason: string | null;
  action: "quarantine" | "already_quarantined";
};

export type LegacyNotificationBackfillAudit = {
  workspaceId: string;
  scanned: number;
  findings: LegacyNotificationBackfillFinding[];
};

export type LegacyNotificationBackfillOptions = {
  afterDeliveryId?: number;
  batchSize?: number;
};

export const LEGACY_NOTIFICATION_BACKFILL_BATCH_SIZE = 100;

async function selectLegacyNotificationDeliveryRows(
  workspaceId: string,
  database: NotificationDatabase = db,
  lockRows = false,
  options: LegacyNotificationBackfillOptions = {},
): Promise<LegacyNotificationDeliveryRow[]> {
  const conditions: SQL[] = [
    eq(notificationDeliveriesTable.workspaceId, workspaceId),
    eq(notificationDeliveriesTable.status, "failed"),
  ];
  if (options.afterDeliveryId !== undefined) {
    conditions.push(gt(notificationDeliveriesTable.id, options.afterDeliveryId));
  }

  const boundedLimit = options.batchSize === undefined
    ? undefined
    : Math.min(
      Math.max(options.batchSize, 1),
      LEGACY_NOTIFICATION_BACKFILL_BATCH_SIZE,
    );

  if (lockRows) {
    // Lock deliveries before reading nullable relationship data. This makes
    // the backfill and retry paths queue on the same delivery row directly,
    // rather than allowing a join plan to acquire the lock out of order.
    const deliveryQuery = database
      .select()
      .from(notificationDeliveriesTable)
      .where(and(...conditions))
      .orderBy(notificationDeliveriesTable.id);
    const lockedDeliveries = await (boundedLimit === undefined
      ? deliveryQuery
      : deliveryQuery.limit(boundedLimit)
    ).for("update");
    const changeIds = lockedDeliveries
      .map((delivery) => delivery.changeId)
      .filter((changeId): changeId is number => changeId !== null);
    const relationships = changeIds.length === 0
      ? []
      : await database
        .select({
          changeId: changesTable.id,
          changeWorkspaceId: vendorsTable.workspaceId,
        })
        .from(changesTable)
        .leftJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
        .where(inArray(changesTable.id, changeIds));
    const relationshipByChangeId = new Map(
      relationships.map((relationship) => [relationship.changeId, relationship.changeWorkspaceId]),
    );
    return lockedDeliveries.map((delivery) => ({
      delivery,
      changeWorkspaceId: delivery.changeId === null
        ? null
        : relationshipByChangeId.get(delivery.changeId) ?? null,
    }));
  }

  const query = database
    .select({
      delivery: notificationDeliveriesTable,
      changeWorkspaceId: vendorsTable.workspaceId,
    })
    .from(notificationDeliveriesTable)
    .leftJoin(changesTable, eq(notificationDeliveriesTable.changeId, changesTable.id))
    .leftJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(...conditions))
    .orderBy(notificationDeliveriesTable.id);
  return boundedLimit === undefined ? query : query.limit(boundedLimit);
}

function createLegacyNotificationBackfillAudit(
  workspaceId: string,
  rows: LegacyNotificationDeliveryRow[],
): LegacyNotificationBackfillAudit {
  const findings = rows.flatMap(({ delivery, changeWorkspaceId }) => {
    const expectedQuarantineReason = getLegacyNotificationQuarantineReason({
      type: delivery.type,
      workspaceId: delivery.workspaceId,
      changeId: delivery.changeId,
      changeWorkspaceId,
    });
    if (!expectedQuarantineReason) return [];
    return [{
      deliveryId: delivery.id,
      type: delivery.type,
      workspaceId: delivery.workspaceId,
      changeId: delivery.changeId,
      expectedQuarantineReason,
      existingQuarantineReason: delivery.quarantineReason,
      action: delivery.quarantineReason ? "already_quarantined" as const : "quarantine" as const,
    }];
  });

  return {
    workspaceId,
    scanned: rows.length,
    findings,
  };
}

export function getLegacyNotificationQuarantineReason(input: {
  type: string;
  workspaceId: string;
  changeId: number | null;
  changeWorkspaceId: string | null;
}): NotificationQuarantineReason | null {
  if (input.type === "urgent_alert") {
    if (input.changeId == null) return "invalid_reference";
    if (input.changeWorkspaceId == null) return "missing_change";
    if (input.changeWorkspaceId !== input.workspaceId) return "workspace_mismatch";
    return null;
  }

  if (input.type === "weekly_digest") {
    return input.changeId == null ? null : "invalid_reference";
  }

  return "invalid_reference";
}

export async function auditLegacyNotificationDeliveries(
  workspaceId: string,
  database: NotificationDatabase = db,
  lockRows = false,
): Promise<LegacyNotificationBackfillAudit> {
  const rows = await selectLegacyNotificationDeliveryRows(workspaceId, database, lockRows);
  return createLegacyNotificationBackfillAudit(workspaceId, rows);
}

export async function backfillLegacyNotificationDeliveries(
  workspaceId: string,
  database: TransactionalNotificationDatabase = db,
  options: LegacyNotificationBackfillOptions = {},
): Promise<LegacyNotificationBackfillAudit & {
  quarantined: number;
  alreadyQuarantined: number;
  quarantinedDeliveryIds: number[];
  nextCursor: number | null;
  hasMore: boolean;
  remaining: number;
  batchSize: number;
  deliveriesChanged: boolean;
}> {
  const batchSize = Math.min(
    Math.max(options.batchSize ?? LEGACY_NOTIFICATION_BACKFILL_BATCH_SIZE, 1),
    LEGACY_NOTIFICATION_BACKFILL_BATCH_SIZE,
  );
  const result = await database.transaction(async (transaction) => {
    // Keep the audit and the safety updates in one transaction. The retry
    // path takes the same row locks before sending, so whichever path claims
    // a failed delivery first wins without exposing an unsafe send window.
    const rows = await selectLegacyNotificationDeliveryRows(
      workspaceId,
      transaction,
      true,
      { afterDeliveryId: options.afterDeliveryId, batchSize },
    );
    const audit = createLegacyNotificationBackfillAudit(workspaceId, rows);
    const quarantinedDeliveryIds: number[] = [];

    for (const finding of audit.findings) {
      if (finding.action === "already_quarantined") continue;
      const [updated] = await transaction
        .update(notificationDeliveriesTable)
        .set({
          quarantineReason: finding.expectedQuarantineReason,
          quarantinedAt: new Date(),
        })
        .where(and(
          eq(notificationDeliveriesTable.id, finding.deliveryId),
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.status, "failed"),
          isNull(notificationDeliveriesTable.quarantineReason),
        ))
        .returning({ id: notificationDeliveriesTable.id });
      if (updated) quarantinedDeliveryIds.push(updated.id);
    }

    return {
      ...audit,
      quarantined: quarantinedDeliveryIds.length,
      alreadyQuarantined: audit.findings.filter(
        (finding) => finding.action === "already_quarantined",
      ).length + audit.findings.filter(
        (finding) => finding.action === "quarantine" &&
          !quarantinedDeliveryIds.includes(finding.deliveryId),
      ).length,
      quarantinedDeliveryIds,
      nextCursor: rows.at(-1)?.delivery.id ?? options.afterDeliveryId ?? null,
      batchSize,
      deliveriesChanged: quarantinedDeliveryIds.length > 0,
    };
  });

  const remainingConditions: SQL[] = [
    eq(notificationDeliveriesTable.workspaceId, workspaceId),
    eq(notificationDeliveriesTable.status, "failed"),
  ];
  if (result.nextCursor !== null) {
    remainingConditions.push(gt(notificationDeliveriesTable.id, result.nextCursor));
  }
  const [remainingRow] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(notificationDeliveriesTable)
    .where(and(...remainingConditions));
  const remaining = Number(remainingRow?.count ?? 0);

  return {
    ...result,
    remaining,
    hasMore: remaining > 0,
  };
}

export async function quarantineNotificationDelivery(
  deliveryId: number,
  workspaceId: string,
  reason: NotificationQuarantineReason,
  database: NotificationDatabase = db,
) {
  const [delivery] = await database
    .update(notificationDeliveriesTable)
    .set({
      quarantineReason: reason,
      quarantinedAt: new Date(),
    })
    .where(and(
      eq(notificationDeliveriesTable.id, deliveryId),
      eq(notificationDeliveriesTable.workspaceId, workspaceId),
      eq(notificationDeliveriesTable.status, "failed"),
    ))
    .returning();
  return delivery ?? null;
}

async function deliverWeeklyDigest(
  workspaceId: string,
  existingDelivery: typeof notificationDeliveriesTable.$inferSelect | undefined,
  preferences: typeof notificationPreferencesTable.$inferSelect,
  database: NotificationDatabase = db,
  sentAt = new Date(),
) {
  const recipientEmail = existingDelivery?.recipientEmail ?? preferences.notificationEmail;
  if (!recipientEmail.trim()) {
    throw new Error("Notification recipient is not configured for this workspace");
  }
  if (!preferences.weeklyDigestEnabled) {
    throw new Error("Weekly digest delivery is disabled");
  }
  const digest = await getDigestSummary(workspaceId, database, sentAt, preferences.adminTimezone);
  const summary = {
    unresolvedCount: digest.unresolvedCount,
    upcomingCount: digest.upcomingCount,
    unresolvedChangeIds: digest.unresolvedChanges.map((change) => change.id),
    upcomingChangeIds: digest.upcomingChanges.map((change) => change.id),
  };
  const email = renderWeeklyDigestEmail({
    workspaceName: await notificationWorkspaceName(workspaceId, database),
    generatedAt: digest.generatedAt,
    timeZone: preferences.adminTimezone,
    unresolvedCount: summary.unresolvedCount,
    upcomingCount: summary.upcomingCount,
    changes: digest.unresolvedChanges,
  });
  const subject = email.subject;
  let status: "accepted" | "failed" = "accepted";
  let failureReason: string | null = null;
  let providerMessageId: string | null = null;
  try {
    const providerResult = await sendEmail({
      to: recipientEmail,
      ...email,
    });
    providerMessageId = providerResult.id ?? null;
  } catch (error) {
    status = "failed";
    failureReason = errorMessage(error);
  }
  const deliveryValues: typeof notificationDeliveriesTable.$inferInsert = {
    type: "weekly_digest",
    status,
    recipientEmail,
    subject,
    summary,
    sentAt,
    failureReason,
    providerMessageId,
  };
  const [delivery] = existingDelivery
    ? await database
        .update(notificationDeliveriesTable)
        .set({
          ...deliveryValues,
          attemptCount: existingDelivery.attemptCount + 1,
        })
         .where(and(
           eq(notificationDeliveriesTable.id, existingDelivery.id),
           eq(notificationDeliveriesTable.workspaceId, workspaceId),
         ))
        .returning()
    : await database
        .insert(notificationDeliveriesTable)
         .values({ ...deliveryValues, workspaceId })
        .returning();

  logger.info(
    {
      deliveryId: delivery.id,
      recipientEmail,
      unresolvedCount: digest.unresolvedCount,
    },
    status === "accepted" ? "Weekly digest accepted by provider" : "Weekly digest delivery failed",
  );
  return { digest, delivery };
}

async function acquireWeeklyDigestWorkspaceLock(
  workspaceId: string,
  database: Pick<typeof db, "execute">,
) {
  const lockKey = `vendor-watch:weekly-digest:${workspaceId}`;
  await database.execute(sql`
    select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0::bigint))
  `);
}

export async function sendWeeklyDigest(
  workspaceId = VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  database: TransactionalNotificationDatabase = db,
) {
  return database.transaction(async (transaction) => {
    // A delivery row does not exist before the first attempt. Serialize all
    // weekly sends for this workspace before looking for a retry candidate so
    // separate API instances cannot both send and then create the first row.
    await acquireWeeklyDigestWorkspaceLock(workspaceId, transaction);
    const [failedDelivery] = await transaction
      .select()
      .from(notificationDeliveriesTable)
      .where(
        and(
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.type, "weekly_digest"),
          eq(notificationDeliveriesTable.status, "failed"),
          lt(notificationDeliveriesTable.attemptCount, 3),
        ),
      )
      .orderBy(desc(notificationDeliveriesTable.sentAt))
      .limit(1)
      .for("update");
    if (failedDelivery?.quarantineReason) {
      throw new Error("The weekly digest delivery must be repaired before it can be sent");
    }
    const preferences = await lockNotificationPreferences(workspaceId, transaction);
    const recipientEmail = failedDelivery?.recipientEmail ?? preferences.notificationEmail;
    if (!recipientEmail.trim()) {
      throw new Error("Notification recipient is not configured for this workspace");
    }
    if (!preferences.weeklyDigestEnabled) {
      throw new Error("Weekly digest delivery is disabled");
    }
    return deliverWeeklyDigest(workspaceId, failedDelivery, preferences, transaction);
  });
}

export async function maybeSendScheduledWeeklyDigest(
  now = new Date(),
  workspaceId = VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  database: TransactionalNotificationDatabase = db,
) {
  const preferences = await getOrCreateNotificationPreferences(workspaceId, database);
  if (!preferences.weeklyDigestEnabled || now.getUTCDay() !== 1 || now.getUTCHours() < 9) {
    return null;
  }

  const startOfMonday = new Date(now);
  startOfMonday.setUTCHours(0, 0, 0, 0);
  const [existingDelivery] = await database
    .select()
    .from(notificationDeliveriesTable)
    .where(
      and(
        eq(notificationDeliveriesTable.workspaceId, workspaceId),
        eq(notificationDeliveriesTable.type, "weekly_digest"),
        gte(notificationDeliveriesTable.sentAt, startOfMonday),
      ),
    )
    .limit(1);
  if (existingDelivery?.status === "accepted") return null;
  if (existingDelivery) {
    const retryAfter = existingDelivery.sentAt.getTime() + 5 * 60_000;
    if (existingDelivery.attemptCount >= 3 || now.getTime() < retryAfter) return null;
  }
  return database.transaction(async (transaction) => {
    await acquireWeeklyDigestWorkspaceLock(workspaceId, transaction);
    const [lockedDelivery] = await transaction
      .select()
      .from(notificationDeliveriesTable)
      .where(and(
        eq(notificationDeliveriesTable.workspaceId, workspaceId),
        eq(notificationDeliveriesTable.type, "weekly_digest"),
        gte(notificationDeliveriesTable.sentAt, startOfMonday),
      ))
      .limit(1)
      .for("update");
    if (lockedDelivery?.status === "accepted" || lockedDelivery?.quarantineReason) return null;
    if (lockedDelivery) {
      const retryAfter = lockedDelivery.sentAt.getTime() + 5 * 60_000;
      if (lockedDelivery.attemptCount >= 3 || now.getTime() < retryAfter) return null;
    }
    const lockedPreferences = await lockNotificationPreferences(workspaceId, transaction);
    if (!lockedPreferences.weeklyDigestEnabled) return null;
    return deliverWeeklyDigest(workspaceId, lockedDelivery, lockedPreferences, transaction, now);
  });
}

export async function queueUrgentAlert(
  changeId: number,
  workspaceId?: string,
  database: UrgentAlertNotificationDatabase = db,
  now = new Date(),
): Promise<typeof notificationDeliveriesTable.$inferSelect | null> {
  if (database.transaction && "$client" in database) {
    const delivery: typeof notificationDeliveriesTable.$inferSelect | null =
      await database.transaction(async (transaction) => {
        return queueUrgentAlert(changeId, workspaceId, transaction, now);
      });
    if (delivery?.status === "accepted") {
      await db.update(urgentAlertDeliveryRecoveriesTable)
        .set({ status: "completed", failureReason: null, updatedAt: now })
        .where(and(
          eq(urgentAlertDeliveryRecoveriesTable.workspaceId, delivery.workspaceId),
          eq(urgentAlertDeliveryRecoveriesTable.changeId, changeId),
          inArray(urgentAlertDeliveryRecoveriesTable.status, ["accepted", "repair_required"]),
        ));
    }
    return delivery;
  }

  const [row] = await database
    .select({
      change: changesTable,
      vendorName: vendorsTable.name,
      workspaceId: vendorsTable.workspaceId,
    })
    .from(changesTable)
    .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
    .where(and(
      eq(changesTable.id, changeId),
      ...(workspaceId ? [eq(vendorsTable.workspaceId, workspaceId)] : []),
    ));
  if (!row) {
    return null;
  }
  // A high score is not trustworthy until the analysis has completed. This
  // guard also protects retry paths from resending an alert after a later
  // analysis attempt failed and cleared the generated fields.
  if (row.change.analysisStatus !== "complete") {
    return null;
  }
  if (!await hasWorkspaceFeature(row.workspaceId, "urgent_alerts")) {
    return null;
  }
  const preferences = await getOrCreateNotificationPreferences(row.workspaceId, database);
  if (
    !preferences.urgentAlertsEnabled ||
    row.change.score == null ||
    row.change.score < preferences.urgentThreshold
  ) {
    return null;
  }
  const findExistingDelivery = () => database
    .select()
    .from(notificationDeliveriesTable)
    .where(
      and(
        eq(notificationDeliveriesTable.workspaceId, row.workspaceId),
        eq(notificationDeliveriesTable.changeId, changeId),
        eq(notificationDeliveriesTable.type, "urgent_alert"),
      ),
    )
    .limit(1)
    .for("update");
  let [existingDelivery] = await findExistingDelivery();
  if (!existingDelivery) {
    // No delivery row exists for a first send. Serialize on the change, then
    // recheck history so another worker's newly created row is authoritative.
    await acquireUrgentAlertLock(changeId, database);
    [existingDelivery] = await findExistingDelivery();
  }
  if (existingDelivery?.status === "accepted") return null;
  if (existingDelivery) {
    const retryAfter = existingDelivery.sentAt.getTime() + 5 * 60_000;
    if (existingDelivery.attemptCount >= 3 || now.getTime() < retryAfter) return null;
  }
  const [savedRecovery] = await db.select()
    .from(urgentAlertDeliveryRecoveriesTable)
    .where(and(
      eq(urgentAlertDeliveryRecoveriesTable.workspaceId, row.workspaceId),
      eq(urgentAlertDeliveryRecoveriesTable.changeId, changeId),
    ))
    .limit(1);
  // This provider acceptance is already durable. Until an administrator can
  // restore its delivery history, never route it back through the send path.
  if (savedRecovery?.status === "repair_required") return null;
  const preserveSavedPayload = savedRecovery?.status === "pending" || savedRecovery?.status === "accepted";
  const recipientEmail = preserveSavedPayload
    ? savedRecovery.recipientEmail
    : existingDelivery?.recipientEmail ?? preferences.notificationEmail;
  if (!recipientEmail.trim()) {
    throw new Error("Notification recipient is not configured for this workspace");
  }

  const email = preserveSavedPayload
    ? savedRecovery.emailPayload
    : renderUrgentAlertEmail({
        workspaceName: await notificationWorkspaceName(row.workspaceId, database),
        vendorName: row.vendorName,
        title: row.change.title,
        modelId: row.change.modelId,
        summary: row.change.summary,
        whyItMatters: row.change.whyItMatters,
        recommendation: row.change.recommendation,
        score: row.change.score,
        threshold: preferences.urgentThreshold,
        effectiveDate: row.change.effectiveDate,
        detectedAt: row.change.detectedAt,
        severity: row.change.severity,
        confidence: row.change.confidence,
        category: row.change.category,
        impactedAreas: row.change.impactedAreas,
        evidenceUrl: row.change.evidenceUrl,
      });
  const subject = email.subject;
  const idempotencyKey = preserveSavedPayload
    ? savedRecovery.idempotencyKey
    : urgentAlertIdempotencyKey(changeId, recipientEmail);
  if (!savedRecovery) {
    await db.insert(urgentAlertDeliveryRecoveriesTable).values({
      workspaceId: row.workspaceId,
      changeId,
      recipientEmail,
      idempotencyKey,
      emailPayload: email,
      score: row.change.score,
      evidenceUrl: row.change.evidenceUrl,
      effectiveDate: row.change.effectiveDate,
      recommendation: row.change.recommendation,
      status: "pending",
      lastAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing();
  }
  let [recovery] = await db.select()
    .from(urgentAlertDeliveryRecoveriesTable)
    .where(and(
      eq(urgentAlertDeliveryRecoveriesTable.workspaceId, row.workspaceId),
      eq(urgentAlertDeliveryRecoveriesTable.changeId, changeId),
    ))
    .limit(1);
  if (!recovery) throw new Error("Urgent alert recovery record could not be loaded");

  if (recovery.status === "rejected" || recovery.status === "completed") {
    [recovery] = await db.update(urgentAlertDeliveryRecoveriesTable)
      .set({
        recipientEmail,
        idempotencyKey,
        emailPayload: email,
        score: row.change.score,
        evidenceUrl: row.change.evidenceUrl,
        effectiveDate: row.change.effectiveDate,
        recommendation: row.change.recommendation,
        status: "pending",
        providerMessageId: null,
        acceptedAt: null,
        attemptCount: recovery.attemptCount + 1,
        lastAttemptAt: now,
        failureReason: null,
        updatedAt: now,
      })
      .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery.id))
      .returning();
    if (!recovery) throw new Error("Urgent alert recovery record could not be reset");
  }

  let status: "accepted" | "failed" = recovery.status === "accepted" ? "accepted" : "failed";
  let failureReason: string | null = recovery.failureReason;
  let providerMessageId: string | null = recovery.providerMessageId;
  if (recovery.status !== "accepted") {
    try {
      const providerResult = await sendEmail({
        to: recovery.recipientEmail,
        ...recovery.emailPayload,
        idempotencyKey: recovery.idempotencyKey,
      });
      status = "accepted";
      failureReason = null;
      providerMessageId = providerResult.id ?? null;
      [recovery] = await db.update(urgentAlertDeliveryRecoveriesTable)
        .set({
          status: "accepted",
          providerMessageId,
          acceptedAt: now,
          lastAttemptAt: now,
          failureReason: null,
          updatedAt: now,
        })
        .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery.id))
        .returning();
      if (!recovery) throw new Error("Urgent alert acceptance could not be recorded for recovery");
    } catch (error) {
      if (status === "accepted") throw error;
      status = "failed";
      failureReason = errorMessage(error);
      const recoveryStatus = error instanceof EmailDeliveryError && error.outcome === "rejected"
        ? "rejected"
        : "pending";
      [recovery] = await db.update(urgentAlertDeliveryRecoveriesTable)
        .set({
          status: recoveryStatus,
          attemptCount: recovery.attemptCount + 1,
          lastAttemptAt: now,
          failureReason,
          updatedAt: now,
        })
        .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery.id))
        .returning();
      if (!recovery) throw new Error("Urgent alert failure could not be recorded for recovery");
    }
  }
  const deliveryValues: typeof notificationDeliveriesTable.$inferInsert = {
    type: "urgent_alert",
    workspaceId: recovery.workspaceId,
    status,
    recipientEmail: recovery.recipientEmail,
    changeId: recovery.changeId,
    subject: recovery.emailPayload.subject,
    score: recovery.score,
    evidenceUrl: recovery.evidenceUrl,
    effectiveDate: recovery.effectiveDate,
    recommendation: recovery.recommendation,
    sentAt: recovery.acceptedAt ?? now,
    failureReason,
    providerMessageId,
  };
  const [delivery] = existingDelivery
    ? await database
        .update(notificationDeliveriesTable)
        .set({
          ...deliveryValues,
          attemptCount: existingDelivery.attemptCount + 1,
        })
         .where(and(
           eq(notificationDeliveriesTable.id, existingDelivery.id),
           eq(notificationDeliveriesTable.workspaceId, row.workspaceId),
         ))
        .returning()
    : await database
        .insert(notificationDeliveriesTable)
        .values(deliveryValues)
        .returning();

  if (!delivery) return null;
  logger.info(
    { deliveryId: delivery.id, changeId, score: row.change.score },
    status === "accepted" ? "Urgent alert accepted by provider" : "Urgent alert delivery failed",
  );
  return delivery;
}

async function recoverUrgentAlertDeliveryHistory(
  workspaceId: string,
  database: TransactionalNotificationDatabase,
  now: Date,
): Promise<NotificationRetryResult> {
  const retryBefore = new Date(now.getTime() - 5 * 60_000);
  const candidates = await database.select({
    id: urgentAlertDeliveryRecoveriesTable.id,
    lastAttemptAt: urgentAlertDeliveryRecoveriesTable.lastAttemptAt,
    status: urgentAlertDeliveryRecoveriesTable.status,
    historyRepairAttemptCount: urgentAlertDeliveryRecoveriesTable.historyRepairAttemptCount,
  })
    .from(urgentAlertDeliveryRecoveriesTable)
    .where(and(
      eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
      inArray(urgentAlertDeliveryRecoveriesTable.status, ["pending", "accepted"]),
      lt(urgentAlertDeliveryRecoveriesTable.lastAttemptAt, retryBefore),
    ))
    .orderBy(
      urgentAlertDeliveryRecoveriesTable.lastAttemptAt,
      urgentAlertDeliveryRecoveriesTable.id,
    )
    .limit(20);

  let retried = 0;
  let skipped = 0;
  for (const candidate of candidates) {
    try {
      const recovered = await database.transaction(async (transaction) => {
        const [recovery] = await transaction.select()
          .from(urgentAlertDeliveryRecoveriesTable)
          .where(and(
            eq(urgentAlertDeliveryRecoveriesTable.id, candidate.id),
            eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
          ))
          .limit(1)
          .for("update");
        if (
          !recovery ||
          (recovery.status !== "pending" && recovery.status !== "accepted") ||
          recovery.lastAttemptAt >= retryBefore
        ) {
          return false;
        }

        let acceptedRecovery = recovery;
        const [existingDelivery] = await transaction.select()
          .from(notificationDeliveriesTable)
          .where(and(
            eq(notificationDeliveriesTable.workspaceId, workspaceId),
            eq(notificationDeliveriesTable.changeId, recovery.changeId),
            eq(notificationDeliveriesTable.type, "urgent_alert"),
          ))
          .limit(1)
          .for("update");
        if (existingDelivery?.status === "accepted") {
          await transaction.update(urgentAlertDeliveryRecoveriesTable)
            .set({ status: "completed", updatedAt: now })
            .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery.id));
          return true;
        }

        if (recovery.status === "pending") {
          const preferences = await lockNotificationPreferences(workspaceId, transaction);
          if (
            !preferences.urgentAlertsEnabled ||
            !await hasWorkspaceFeature(workspaceId, "urgent_alerts")
          ) {
            return null;
          }
          try {
            const providerResult = await sendEmail({
              to: recovery.recipientEmail,
              ...recovery.emailPayload,
              idempotencyKey: recovery.idempotencyKey,
            });
            const [updatedRecovery] = await transaction.update(urgentAlertDeliveryRecoveriesTable)
              .set({
                status: "accepted",
                providerMessageId: providerResult.id ?? null,
                acceptedAt: now,
                attemptCount: recovery.attemptCount + 1,
                lastAttemptAt: now,
                failureReason: null,
                updatedAt: now,
              })
              .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery.id))
              .returning();
            if (!updatedRecovery) throw new Error("Urgent alert recovery acceptance could not be saved");
            acceptedRecovery = updatedRecovery;
          } catch (error) {
            if (!(error instanceof EmailDeliveryError)) throw error;
            const [updatedRecovery] = await transaction.update(urgentAlertDeliveryRecoveriesTable)
              .set({
                status: error.outcome === "rejected" ? "rejected" : "pending",
                attemptCount: recovery.attemptCount + 1,
                lastAttemptAt: now,
                failureReason: error.message,
                updatedAt: now,
              })
              .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery.id))
              .returning();
            if (!updatedRecovery) throw new Error("Urgent alert recovery failure could not be saved");
            return false;
          }
        }

        const deliveryValues: typeof notificationDeliveriesTable.$inferInsert = {
          workspaceId,
          type: "urgent_alert",
          status: "accepted",
          recipientEmail: acceptedRecovery.recipientEmail,
          changeId: acceptedRecovery.changeId,
          subject: acceptedRecovery.emailPayload.subject,
          score: acceptedRecovery.score,
          evidenceUrl: acceptedRecovery.evidenceUrl,
          effectiveDate: acceptedRecovery.effectiveDate,
          recommendation: acceptedRecovery.recommendation,
          sentAt: acceptedRecovery.acceptedAt ?? now,
          failureReason: null,
          providerMessageId: acceptedRecovery.providerMessageId,
        };
        if (existingDelivery) {
          await transaction.update(notificationDeliveriesTable)
            .set({
              ...deliveryValues,
              attemptCount: existingDelivery.attemptCount + 1,
            })
            .where(eq(notificationDeliveriesTable.id, existingDelivery.id));
        } else {
          await transaction.insert(notificationDeliveriesTable).values(deliveryValues);
        }
        await transaction.update(urgentAlertDeliveryRecoveriesTable)
          .set({ status: "completed", updatedAt: now })
          .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery.id));
        return true;
      });
      if (recovered === true) retried += 1;
      else if (recovered === false) skipped += 1;
    } catch (error) {
      logger.error(
        { err: error, recoveryId: candidate.id, workspaceId },
        "Urgent alert delivery history recovery failed",
      );
      try {
        // A rolled-back history write must not leave the same accepted row at
        // the front of every bounded batch. Defer only if this is still the
        // exact attempt that was selected, so a concurrent retry is untouched.
        await database.update(urgentAlertDeliveryRecoveriesTable)
          .set(candidate.status === "accepted"
            ? {
                status: candidate.historyRepairAttemptCount + 1 >= MAX_ACCEPTED_ALERT_HISTORY_REPAIR_ATTEMPTS
                  ? "repair_required"
                  : "accepted",
                historyRepairAttemptCount: candidate.historyRepairAttemptCount + 1,
                lastAttemptAt: now,
                failureReason: "Accepted alert history could not be restored; administrator review is required.",
                updatedAt: now,
              }
            : { lastAttemptAt: now, updatedAt: now })
          .where(and(
            eq(urgentAlertDeliveryRecoveriesTable.id, candidate.id),
            eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
            eq(urgentAlertDeliveryRecoveriesTable.status, candidate.status),
            eq(urgentAlertDeliveryRecoveriesTable.lastAttemptAt, candidate.lastAttemptAt),
            ...(candidate.status === "accepted"
              ? [eq(urgentAlertDeliveryRecoveriesTable.historyRepairAttemptCount, candidate.historyRepairAttemptCount)]
              : []),
          ));
      } catch (deferError) {
        logger.error(
          { err: deferError, recoveryId: candidate.id, workspaceId },
          "Urgent alert delivery history recovery could not be deferred",
        );
      }
      skipped += 1;
    }
  }
  return { retried, skipped };
}

export type AcceptedAlertHistoryRepair = {
  id: number;
  changeId: number;
  recipientEmail: string;
  subject: string;
  providerMessageId: string | null;
  acceptedAt: Date;
  historyRepairAttemptCount: number;
  failureReason: string | null;
  updatedAt: Date;
};

export async function listAcceptedAlertHistoryRepairs(
  workspaceId: string,
): Promise<AcceptedAlertHistoryRepair[]> {
  const recoveries = await db.select({
    id: urgentAlertDeliveryRecoveriesTable.id,
    changeId: urgentAlertDeliveryRecoveriesTable.changeId,
    recipientEmail: urgentAlertDeliveryRecoveriesTable.recipientEmail,
    subject: sql<string>`${urgentAlertDeliveryRecoveriesTable.emailPayload}->>'subject'`,
    providerMessageId: urgentAlertDeliveryRecoveriesTable.providerMessageId,
    acceptedAt: urgentAlertDeliveryRecoveriesTable.acceptedAt,
    historyRepairAttemptCount: urgentAlertDeliveryRecoveriesTable.historyRepairAttemptCount,
    failureReason: urgentAlertDeliveryRecoveriesTable.failureReason,
    updatedAt: urgentAlertDeliveryRecoveriesTable.updatedAt,
  })
    .from(urgentAlertDeliveryRecoveriesTable)
    .where(and(
      eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
      inArray(urgentAlertDeliveryRecoveriesTable.status, ["repair_required", "completed"]),
      notExists(
        db.select({ id: notificationDeliveriesTable.id })
          .from(notificationDeliveriesTable)
          .where(and(
            eq(notificationDeliveriesTable.workspaceId, workspaceId),
            eq(notificationDeliveriesTable.changeId, urgentAlertDeliveryRecoveriesTable.changeId),
            eq(notificationDeliveriesTable.type, "urgent_alert"),
            eq(notificationDeliveriesTable.status, "accepted"),
          )),
      ),
    ))
    .orderBy(desc(urgentAlertDeliveryRecoveriesTable.updatedAt))
    .limit(100);
  return recoveries.filter((recovery): recovery is typeof recovery & { acceptedAt: Date } =>
    recovery.acceptedAt !== null,
  );
}

export type AcceptedAlertHistoryRepairResult =
  | { outcome: "completed" }
  | { outcome: "already_completed" }
  | { outcome: "not_found" }
  | { outcome: "not_repairable" }
  | { outcome: "failed" };

/**
 * Rebuilds an accepted urgent alert's history without contacting the provider.
 * Only terminal, provider-accepted recovery records are eligible.
 */
export async function retryAcceptedAlertHistoryRepair(
  workspaceId: string,
  recoveryId: number,
  now = new Date(),
  database: typeof db = db,
): Promise<AcceptedAlertHistoryRepairResult> {
  try {
    const result = await database.transaction(async (transaction) => {
      const [recovery] = await transaction.select()
        .from(urgentAlertDeliveryRecoveriesTable)
        .where(and(
          eq(urgentAlertDeliveryRecoveriesTable.id, recoveryId),
          eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
        ))
        .limit(1)
        .for("update");
      if (!recovery) return "not_found" as const;
      if (recovery.acceptedAt === null) {
        return "not_repairable" as const;
      }
      if (recovery.status !== "repair_required" && recovery.status !== "completed") {
        return "not_repairable" as const;
      }

      const [existingDelivery] = await transaction.select()
        .from(notificationDeliveriesTable)
        .where(and(
          eq(notificationDeliveriesTable.workspaceId, workspaceId),
          eq(notificationDeliveriesTable.changeId, recovery.changeId),
          eq(notificationDeliveriesTable.type, "urgent_alert"),
        ))
        .limit(1)
        .for("update");
      if (existingDelivery?.status === "accepted") {
        if (recovery.status === "completed") return "already_completed" as const;
        await transaction.update(urgentAlertDeliveryRecoveriesTable)
          .set({ status: "completed", failureReason: null, updatedAt: now })
          .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery.id));
        return "completed" as const;
      }

      const deliveryValues: typeof notificationDeliveriesTable.$inferInsert = {
        workspaceId,
        type: "urgent_alert",
        status: "accepted",
        recipientEmail: recovery.recipientEmail,
        changeId: recovery.changeId,
        subject: recovery.emailPayload.subject,
        score: recovery.score,
        evidenceUrl: recovery.evidenceUrl,
        effectiveDate: recovery.effectiveDate,
        recommendation: recovery.recommendation,
        sentAt: recovery.acceptedAt,
        failureReason: null,
        providerMessageId: recovery.providerMessageId,
      };
      if (existingDelivery) {
        await transaction.update(notificationDeliveriesTable)
          .set({
            ...deliveryValues,
            attemptCount: existingDelivery.attemptCount + 1,
          })
          .where(and(
            eq(notificationDeliveriesTable.id, existingDelivery.id),
            eq(notificationDeliveriesTable.workspaceId, workspaceId),
          ));
      } else {
        await transaction.insert(notificationDeliveriesTable).values(deliveryValues);
      }
      await transaction.update(urgentAlertDeliveryRecoveriesTable)
        .set({
          status: "completed",
          failureReason: null,
          lastAttemptAt: now,
          updatedAt: now,
        })
        .where(eq(urgentAlertDeliveryRecoveriesTable.id, recovery.id));
      return "completed" as const;
    });
    return { outcome: result };
  } catch (error) {
    logger.error({ err: error, recoveryId, workspaceId }, "Accepted urgent alert history repair failed");
    try {
      await database.update(urgentAlertDeliveryRecoveriesTable)
        .set({
          historyRepairAttemptCount: sql`${urgentAlertDeliveryRecoveriesTable.historyRepairAttemptCount} + 1`,
          lastAttemptAt: now,
          failureReason: "The accepted alert's history repair still needs administrator attention.",
          updatedAt: now,
        })
        .where(and(
          eq(urgentAlertDeliveryRecoveriesTable.id, recoveryId),
          eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
          eq(urgentAlertDeliveryRecoveriesTable.status, "repair_required"),
        ));
    } catch (recordError) {
      logger.error(
        { err: recordError, recoveryId, workspaceId },
        "Accepted urgent alert history repair failure could not be recorded",
      );
    }
    return { outcome: "failed" };
  }
}

export type NotificationRetryResult = {
  retried: number;
  skipped: number;
};

export type SingleNotificationRetryResult =
  | { outcome: "not_found" }
  | { outcome: "not_ready"; reason: string }
  | { outcome: "completed"; result: NotificationRetryResult };

async function retryNotificationDeliveryInTransaction(
  database: UrgentAlertNotificationDatabase,
  workspaceId: string,
  deliveryId: number,
  now: Date,
): Promise<SingleNotificationRetryResult> {
  const [delivery] = await database
    .select()
    .from(notificationDeliveriesTable)
    .where(and(
      eq(notificationDeliveriesTable.id, deliveryId),
      eq(notificationDeliveriesTable.workspaceId, workspaceId),
    ))
    .limit(1)
    // Hold the delivery row through urgent provider delivery. Legacy failed
    // alerts may have no recovery row to serialize retries against.
    .for("update");
  if (!delivery) return { outcome: "not_found" };
  if (delivery.status !== "failed" || delivery.quarantineReason) {
    return { outcome: "not_ready", reason: "The delivery must be repaired before it can be retried" };
  }
  if (delivery.attemptCount >= 3) {
    return { outcome: "not_ready", reason: "The delivery has reached its retry limit" };
  }
  if (delivery.sentAt >= new Date(now.getTime() - 5 * 60_000)) {
    return { outcome: "not_ready", reason: "Please wait five minutes between delivery attempts" };
  }

  if (delivery.type === "urgent_alert") {
    if (delivery.changeId == null) {
      await quarantineNotificationDelivery(
        delivery.id,
        workspaceId,
        "invalid_reference",
        database,
      );
      return { outcome: "completed", result: { retried: 0, skipped: 1 } };
    }
    const [changeOwner] = await database
      .select({ workspaceId: vendorsTable.workspaceId })
      .from(changesTable)
      .innerJoin(vendorsTable, eq(changesTable.vendorId, vendorsTable.id))
      .where(eq(changesTable.id, delivery.changeId))
      .limit(1);
    if (!changeOwner) {
      await quarantineNotificationDelivery(
        delivery.id,
        workspaceId,
        "missing_change",
        database,
      );
      return { outcome: "completed", result: { retried: 0, skipped: 1 } };
    }
    if (changeOwner.workspaceId !== workspaceId) {
      await quarantineNotificationDelivery(
        delivery.id,
        workspaceId,
        "workspace_mismatch",
        database,
      );
      return { outcome: "completed", result: { retried: 0, skipped: 1 } };
    }
    const [recovery] = await database
      .select({
        lastAttemptAt: urgentAlertDeliveryRecoveriesTable.lastAttemptAt,
        status: urgentAlertDeliveryRecoveriesTable.status,
      })
      .from(urgentAlertDeliveryRecoveriesTable)
      .where(and(
        eq(urgentAlertDeliveryRecoveriesTable.workspaceId, workspaceId),
        eq(urgentAlertDeliveryRecoveriesTable.changeId, delivery.changeId),
      ))
      .limit(1);
    if (recovery?.status === "repair_required") {
      return {
        outcome: "not_ready",
        reason: "Accepted alert history requires administrator repair and cannot be resent",
      };
    }
    // Older failed alerts may predate recovery history; keep their delivery
    // timestamp as the cooldown anchor when no recovery row exists.
    const latestAttemptAt = recovery && recovery.lastAttemptAt > delivery.sentAt
      ? recovery.lastAttemptAt
      : delivery.sentAt;
    if (latestAttemptAt >= new Date(now.getTime() - 5 * 60_000)) {
      return { outcome: "not_ready", reason: "Please wait five minutes between delivery attempts" };
    }
    const preferences = await lockNotificationPreferences(workspaceId, database);
    if (!preferences.urgentAlertsEnabled) {
      return { outcome: "not_ready", reason: "Urgent alert delivery is disabled" };
    }
    const retriedDelivery = await queueUrgentAlert(
      delivery.changeId,
      workspaceId,
      database,
      now,
    );
    return {
      outcome: "completed",
      result: retriedDelivery
        ? { retried: 1, skipped: 0 }
        : { retried: 0, skipped: 1 },
    };
  }

  const preferences = await lockNotificationPreferences(workspaceId, database);
  if (!preferences.weeklyDigestEnabled) {
    return { outcome: "not_ready", reason: "Weekly digest delivery is disabled" };
  }
  await deliverWeeklyDigest(workspaceId, delivery, preferences, database, now);
  return { outcome: "completed", result: { retried: 1, skipped: 0 } };
}

export function retryFailedNotificationDeliveries(now?: Date): Promise<NotificationRetryResult>;
export function retryFailedNotificationDeliveries(
  workspaceId: string,
  now?: Date,
  database?: TransactionalNotificationDatabase,
): Promise<NotificationRetryResult>;
export async function retryFailedNotificationDeliveries(
  workspaceIdOrNow: string | Date = VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  requestedNow = new Date(),
  database: TransactionalNotificationDatabase = db,
) {
  const workspaceId =
    typeof workspaceIdOrNow === "string"
      ? workspaceIdOrNow
      : VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
  const now = workspaceIdOrNow instanceof Date ? workspaceIdOrNow : requestedNow;
  const recoveredHistory = await recoverUrgentAlertDeliveryHistory(workspaceId, database, now);
  await getOrCreateNotificationPreferences(workspaceId, database);
  const retryBefore = new Date(now.getTime() - 5 * 60_000);
  const digestRetriesEnabled = sql`exists (
    select 1
    from ${notificationPreferencesTable}
    where ${notificationPreferencesTable.workspaceId} = ${workspaceId}
      and ${notificationPreferencesTable.weeklyDigestEnabled} = true
  )`;
  const urgentRetriesEnabled = sql`exists (
    select 1
    from ${notificationPreferencesTable}
    where ${notificationPreferencesTable.workspaceId} = ${workspaceId}
      and ${notificationPreferencesTable.urgentAlertsEnabled} = true
  )`;
  const urgentRecoveryPending = sql`not exists (
    select 1
    from ${urgentAlertDeliveryRecoveriesTable}
    where ${urgentAlertDeliveryRecoveriesTable.workspaceId} = ${notificationDeliveriesTable.workspaceId}
      and ${urgentAlertDeliveryRecoveriesTable.changeId} = ${notificationDeliveriesTable.changeId}
      and ${urgentAlertDeliveryRecoveriesTable.status} in ('pending', 'accepted', 'repair_required')
  )`;
  const failedDeliveries = await database
    .select()
    .from(notificationDeliveriesTable)
    .where(
      and(
        eq(notificationDeliveriesTable.workspaceId, workspaceId),
        eq(notificationDeliveriesTable.status, "failed"),
        isNull(notificationDeliveriesTable.quarantineReason),
        lt(notificationDeliveriesTable.attemptCount, 3),
        lt(notificationDeliveriesTable.sentAt, retryBefore),
        or(
          ne(notificationDeliveriesTable.type, "weekly_digest"),
          digestRetriesEnabled,
        ),
        or(
          ne(notificationDeliveriesTable.type, "urgent_alert"),
          and(urgentRetriesEnabled, urgentRecoveryPending),
        ),
      ),
    )
    .orderBy(notificationDeliveriesTable.sentAt)
    .limit(20);

  let retried = recoveredHistory.retried;
  let skipped = recoveredHistory.skipped;
  for (const delivery of failedDeliveries) {
    const result = await database.transaction((transaction) =>
      retryNotificationDeliveryInTransaction(transaction, workspaceId, delivery.id, now),
    );
    if (result.outcome === "completed") {
      retried += result.result.retried;
      skipped += result.result.skipped;
    } else {
      if (result.outcome === "not_found") {
        logger.warn({ deliveryId: delivery.id, workspaceId }, "Skipping notification retry because the delivery no longer exists");
      }
      skipped += 1;
    }
  }
  const fallbackRetries = await retryPendingAnalysisFallbackAlerts(workspaceId, now, database);
  retried += fallbackRetries.retried;
  skipped += fallbackRetries.skipped;
  return { retried, skipped };
}

/**
 * Retry one delivery after checking its relationship again. This is kept
 * separate from the batch job so an administrator cannot accidentally retry
 * unrelated failed deliveries while repairing a single record.
 */
export async function retryNotificationDelivery(
  workspaceId: string,
  deliveryId: number,
  now = new Date(),
  database: TransactionalNotificationDatabase = db,
): Promise<SingleNotificationRetryResult> {
  return database.transaction((transaction) =>
    retryNotificationDeliveryInTransaction(transaction, workspaceId, deliveryId, now),
  );
}

export type NotificationSchedulerWorkspaceResult = {
  workspaceId: string;
  retriedDeliveries: number;
  skippedDeliveries: number;
};

/**
 * Runs one complete notification cycle for every active workspace. Each
 * workspace owns its retry preferences and digest history, and a failure in
 * one workspace must not prevent another workspace from being processed.
 */
export async function runNotificationSchedulerCycle(
  now = new Date(),
): Promise<NotificationSchedulerWorkspaceResult[]> {
  try {
    await processWorkspaceAccessRequestAlertJobs(now);
  } catch (error) {
    logger.error({ err: error }, "Workspace access request alert jobs failed");
  }
  const workspaceIds = await getActiveWorkspaceIds();
  const results: NotificationSchedulerWorkspaceResult[] = [];
  for (let index = 0; index < workspaceIds.length; index += 2) {
    results.push(...await Promise.all(workspaceIds.slice(index, index + 2).map(async (workspaceId) => {
      let retryResult: NotificationRetryResult = { retried: 0, skipped: 0 };
      try {
        retryResult = await retryFailedNotificationDeliveries(workspaceId, now);
      } catch (error) {
        logger.error({ err: error, workspaceId }, "Notification delivery retries failed");
      }
      try {
        const coverageRetryResult = await processCoverageNoticeDeliveries(now, workspaceId);
        retryResult = {
          retried: retryResult.retried + coverageRetryResult.retried,
          skipped: retryResult.skipped + coverageRetryResult.skipped,
        };
      } catch (error) {
        logger.error({ err: error, workspaceId }, "Scan coverage notice retries failed");
      }
      try {
        await maybeSendScheduledWeeklyDigest(now, workspaceId);
      } catch (error) {
        logger.error({ err: error, workspaceId }, "Scheduled weekly digest failed");
      }
      try {
        await runSlackNotificationCycle(workspaceId, now);
      } catch (error) {
        logger.warn({ err: error, workspaceId }, "Slack delivery cycle failed without affecting email");
      }
      return {
        workspaceId,
        retriedDeliveries: retryResult.retried,
        skippedDeliveries: retryResult.skipped,
      };
    })));
  }
  return results;
}

export function startNotificationScheduler(options: {
  intervalMs?: number;
  runImmediately?: boolean;
} = {}): NodeJS.Timeout {
  let running = false;
  const run = async () => {
    if (running) {
      logger.warn("Skipping notification cycle because the previous cycle is still running");
      return;
    }
    running = true;
    try {
      await runNotificationSchedulerCycle();
    } catch (error) {
      logger.error({ err: error }, "Notification scheduler cycle failed");
    } finally {
      running = false;
    }
  };

  if (options.runImmediately ?? true) {
    void run();
  }
  const timer = setInterval(run, options.intervalMs ?? NOTIFICATION_SCHEDULER_INTERVAL_MS);
  timer.unref();
  return timer;
}