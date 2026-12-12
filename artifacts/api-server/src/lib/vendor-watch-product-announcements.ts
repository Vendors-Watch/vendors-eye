export type VendorWatchProductAnnouncementStatus = "draft" | "published" | "archived";

export const VENDOR_WATCH_PRODUCT_ANNOUNCEMENT_AUDIT_ACTIONS = [
  "platform.announcement_published",
  "platform.announcement_edited",
  "platform.announcement_archived",
] as const;

type ProductAnnouncementAuditAction = typeof VENDOR_WATCH_PRODUCT_ANNOUNCEMENT_AUDIT_ACTIONS[number];

type ProductAnnouncementAuditSnapshot = {
  title: string;
  message: string;
  href: string;
  status: VendorWatchProductAnnouncementStatus;
};

export function getProductAnnouncementAuditEvents(
  previous: ProductAnnouncementAuditSnapshot,
  next: ProductAnnouncementAuditSnapshot,
): Array<{ action: ProductAnnouncementAuditAction; metadata: Record<string, unknown> }> {
  const changedFields = (["title", "message", "href"] as const)
    .filter((field) => previous[field] !== next[field]);
  const events: Array<{ action: ProductAnnouncementAuditAction; metadata: Record<string, unknown> }> = [];

  if (changedFields.length > 0) {
    events.push({
      action: "platform.announcement_edited",
      metadata: { title: next.title, status: next.status, changedFields },
    });
  }
  if (previous.status !== next.status && next.status === "published") {
    events.push({
      action: "platform.announcement_published",
      metadata: { title: next.title, status: next.status },
    });
  }
  if (previous.status !== next.status && next.status === "archived") {
    events.push({
      action: "platform.announcement_archived",
      metadata: { title: next.title, status: next.status },
    });
  }

  return events;
}
