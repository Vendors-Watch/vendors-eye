import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  changeImpactsTable,
  changesTable,
  db,
  impactedServicesTable,
  productAnnouncementDismissalsTable,
  productAnnouncementsTable,
  servicesTable,
  vendorWatchGoogleIdentitiesTable,
  vendorWatchMembersTable,
  vendorWatchPasswordCredentialsTable,
  vendorsTable,
  workspaceInboxStatesTable,
} from "@workspace/db";
import { listWorkspaceModelLifecycleReviews } from "./vendor-watch-lifecycle-reviews";

const MAX_INBOX_ITEMS = 50;
type InboxItemWithDismissal = {
  id: string;
  kind: "change_review" | "lifecycle_review";
  title: string;
  detail: string;
  href: string;
  createdAt: string | null;
  dueDate: string | null;
  ownerLabel: string | null;
  readAt: string | null;
  dismissedAt: string | null;
};

export async function getNotificationInbox(workspaceId: string, userId: string) {
  const [changeRows, lifecycleReviews, states, announcementRows, announcementDismissals] = await Promise.all([
    db.select({
      id: changesTable.id,
      title: changesTable.title,
      vendorName: vendorsTable.name,
      detectedAt: changesTable.detectedAt,
      effectiveDate: changesTable.effectiveDate,
      score: changesTable.score,
      ownerUserId: changeImpactsTable.ownerUserId,
      ownerDisplayName: vendorWatchMembersTable.displayName,
    })
      .from(changesTable)
      .innerJoin(vendorsTable, and(
        eq(vendorsTable.id, changesTable.vendorId),
        eq(vendorsTable.workspaceId, workspaceId),
      ))
      .leftJoin(changeImpactsTable, and(
        eq(changeImpactsTable.changeId, changesTable.id),
        eq(changeImpactsTable.workspaceId, workspaceId),
      ))
      .leftJoin(vendorWatchMembersTable, and(
        eq(vendorWatchMembersTable.userId, changeImpactsTable.ownerUserId),
        eq(vendorWatchMembersTable.workspaceId, workspaceId),
        eq(vendorWatchMembersTable.status, "active"),
      ))
      .where(and(
        eq(vendorsTable.workspaceId, workspaceId),
        eq(vendorsTable.monitored, true),
        eq(changesTable.status, "needs_review"),
        eq(changesTable.analysisStatus, "complete"),
      ))
      .orderBy(sql`${changesTable.score} desc nulls last`, desc(changesTable.detectedAt))
      .limit(MAX_INBOX_ITEMS),
    listWorkspaceModelLifecycleReviews(workspaceId),
    db.select().from(workspaceInboxStatesTable).where(and(
      eq(workspaceInboxStatesTable.workspaceId, workspaceId),
      eq(workspaceInboxStatesTable.userId, userId),
    )),
    db.select().from(productAnnouncementsTable).where(inArray(
      productAnnouncementsTable.status,
      ["published", "archived"],
    )).orderBy(desc(productAnnouncementsTable.publishedAt), desc(productAnnouncementsTable.createdAt)),
    db.select({
      announcementId: productAnnouncementDismissalsTable.announcementId,
      dismissedAt: productAnnouncementDismissalsTable.dismissedAt,
    })
      .from(productAnnouncementDismissalsTable)
      .where(eq(productAnnouncementDismissalsTable.userId, userId)),
  ]);

  const changeIds = changeRows.map((change) => change.id);
  const impactedServices = changeIds.length
    ? await db.select({
      changeId: impactedServicesTable.changeId,
      serviceName: servicesTable.name,
    }).from(impactedServicesTable)
      .innerJoin(servicesTable, and(
        eq(servicesTable.id, impactedServicesTable.serviceId),
        eq(servicesTable.workspaceId, impactedServicesTable.workspaceId),
      ))
      .where(and(
        eq(impactedServicesTable.workspaceId, workspaceId),
        inArray(impactedServicesTable.changeId, changeIds),
      ))
    : [];
  const serviceNamesByChangeId = new Map<number, string[]>();
  for (const impactedService of impactedServices) {
    const names = serviceNamesByChangeId.get(impactedService.changeId) ?? [];
    names.push(impactedService.serviceName);
    serviceNamesByChangeId.set(impactedService.changeId, names);
  }

  const ownerIds = [...new Set([
    ...changeRows.map((change) => change.ownerUserId),
    ...lifecycleReviews
      .filter((review) => review.status !== "completed")
      .map((review) => review.ownerUserId),
  ].filter((userId): userId is string => userId !== null))];
  const owners = ownerIds.length
    ? await db.select({
      userId: vendorWatchMembersTable.userId,
      displayName: vendorWatchMembersTable.displayName,
    }).from(vendorWatchMembersTable).where(and(
      eq(vendorWatchMembersTable.workspaceId, workspaceId),
      eq(vendorWatchMembersTable.status, "active"),
      inArray(vendorWatchMembersTable.userId, ownerIds),
    ))
    : [];
  const activeOwnersById = new Map(owners.map((owner) => [owner.userId, owner]));
  const ownerLabels = new Map(owners.map((owner) => [
    owner.userId,
    owner.displayName?.trim() || null,
  ]));
  const ownersWithoutNames = owners.filter((owner) => !owner.displayName?.trim());
  const ownersWithoutNamesIds = ownersWithoutNames.map((owner) => owner.userId);
  const [googleOwnerEmails, passwordOwnerEmails] = ownersWithoutNamesIds.length
    ? await Promise.all([
      db.select({
        userId: vendorWatchGoogleIdentitiesTable.userId,
        email: vendorWatchGoogleIdentitiesTable.verifiedEmail,
      }).from(vendorWatchGoogleIdentitiesTable)
        .where(inArray(vendorWatchGoogleIdentitiesTable.userId, ownersWithoutNamesIds)),
      db.select({
        userId: vendorWatchPasswordCredentialsTable.userId,
        email: vendorWatchPasswordCredentialsTable.email,
      }).from(vendorWatchPasswordCredentialsTable)
        .where(and(
          isNotNull(vendorWatchPasswordCredentialsTable.emailVerifiedAt),
          inArray(vendorWatchPasswordCredentialsTable.userId, ownersWithoutNamesIds),
        )),
    ])
    : [[], []];
  const ownerEmails = new Map<string, string>();
  for (const owner of googleOwnerEmails) ownerEmails.set(owner.userId, owner.email);
  for (const owner of passwordOwnerEmails) {
    if (!ownerEmails.has(owner.userId)) ownerEmails.set(owner.userId, owner.email);
  }
  for (const owner of ownersWithoutNames) {
    const email = ownerEmails.get(owner.userId);
    if (email) ownerLabels.set(owner.userId, email);
  }
  const stateById = new Map(states.map((state) => [state.notificationId, state]));

  const items: InboxItemWithDismissal[] = [
    ...changeRows.map((change) => {
      const id = `change:${change.id}`;
      const state = stateById.get(id);
      const serviceNames = serviceNamesByChangeId.get(change.id) ?? [];
      return {
        id,
        kind: "change_review" as const,
        title: change.title,
        detail: `${change.vendorName} · ${change.score === null ? "Priority not scored" : `${change.score}/100 priority`} · ${serviceNames.length ? `Mapped service: ${serviceNames.join(", ")}` : "No service confirmed yet"} · Review needed`,
        href: `/app/changes/${change.id}`,
        createdAt: change.detectedAt.toISOString(),
        dueDate: change.effectiveDate,
        ownerLabel: change.ownerUserId
          ? ownerLabels.get(change.ownerUserId) ?? (activeOwnersById.has(change.ownerUserId) ? "Assigned owner" : "Former workspace member")
          : null,
        readAt: state?.readAt?.toISOString() ?? null,
        dismissedAt: state?.dismissedAt?.toISOString() ?? null,
      };
    }),
    ...lifecycleReviews
      .filter((review) => review.status !== "completed")
      .map((review) => {
        const id = `lifecycle:${review.serviceId}:${review.vendorId}:${review.modelId}`;
        const state = stateById.get(id);
        return {
          id,
          kind: "lifecycle_review" as const,
          title: `Review ${review.serviceName}`,
          detail: `${review.vendorName} · ${review.modelId} · ${review.status === "planned" ? review.nextStep ?? "Action planned" : "Owner and next step needed"}`,
          href: "/app#lifecycle-reviews",
          createdAt: review.updatedAt?.toISOString() ?? null,
          dueDate: review.effectiveDate,
          ownerLabel: review.ownerUserId
            ? ownerLabels.get(review.ownerUserId) ?? (activeOwnersById.has(review.ownerUserId) ? "Assigned owner" : "Former workspace member")
            : null,
          readAt: state?.readAt?.toISOString() ?? null,
          dismissedAt: state?.dismissedAt?.toISOString() ?? null,
        };
      }),
  ];

  const visibleItems = items
    .filter((item) => item.dismissedAt === null)
    .sort((left, right) => {
      if (left.dueDate && right.dueDate && left.dueDate !== right.dueDate) {
        return left.dueDate.localeCompare(right.dueDate);
      }
      if (left.dueDate !== right.dueDate) return left.dueDate ? -1 : 1;
      return (right.createdAt ?? "").localeCompare(left.createdAt ?? "");
    })
    .slice(0, MAX_INBOX_ITEMS)
    .map(({ dismissedAt: _dismissedAt, ...item }) => item);

  const dismissedAnnouncementAt = new Map(announcementDismissals.map((entry) => [
    entry.announcementId,
    entry.dismissedAt.toISOString(),
  ]));
  const announcements = announcementRows
    .filter((announcement) => announcement.publishedAt !== null)
    .map((announcement) => ({
      id: announcement.id,
      title: announcement.title,
      message: announcement.message,
      publishedAt: announcement.publishedAt!.toISOString(),
      href: announcement.href,
      status: announcement.status as "published" | "archived",
      dismissedAt: dismissedAnnouncementAt.get(announcement.id) ?? null,
    }));

  return {
    workspaceId,
    items: visibleItems,
    announcements,
    unreadCount: visibleItems.filter((item) => item.readAt === null).length
      + announcements.filter((announcement) =>
        announcement.status === "published" && announcement.dismissedAt === null,
      ).length,
  };
}

export async function updateWorkspaceInboxState(
  workspaceId: string,
  userId: string,
  notificationId: string,
  action: "read" | "dismiss",
) {
  const inbox = await getNotificationInbox(workspaceId, userId);
  const item = inbox.items.find((candidate) => candidate.id === notificationId);
  if (!item) return null;

  const [existing] = await db.select().from(workspaceInboxStatesTable).where(and(
    eq(workspaceInboxStatesTable.workspaceId, workspaceId),
    eq(workspaceInboxStatesTable.userId, userId),
    eq(workspaceInboxStatesTable.notificationId, notificationId),
  ));
  const now = new Date();
  const readAt = action === "read" ? now : existing?.readAt ?? null;
  const dismissedAt = action === "dismiss" ? now : existing?.dismissedAt ?? null;

  await db.insert(workspaceInboxStatesTable).values({
    workspaceId,
    userId,
    notificationId,
    readAt,
    dismissedAt,
    updatedAt: now,
  }).onConflictDoUpdate({
    target: [
      workspaceInboxStatesTable.workspaceId,
      workspaceInboxStatesTable.userId,
      workspaceInboxStatesTable.notificationId,
    ],
    set: { readAt, dismissedAt, updatedAt: now },
  });

  return {
    notificationId,
    readAt,
    dismissed: dismissedAt !== null,
  };
}

export async function dismissProductAnnouncement(userId: string, announcementId: string) {
  const [announcement] = await db.select({ id: productAnnouncementsTable.id })
    .from(productAnnouncementsTable)
    .where(and(
      eq(productAnnouncementsTable.id, announcementId),
      eq(productAnnouncementsTable.status, "published"),
    ));
  if (!announcement) {
    return false;
  }
  await db.insert(productAnnouncementDismissalsTable)
    .values({ userId, announcementId })
    .onConflictDoNothing({
      target: [
        productAnnouncementDismissalsTable.userId,
        productAnnouncementDismissalsTable.announcementId,
      ],
    });
  return true;
}
