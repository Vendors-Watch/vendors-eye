import { describe, expect, it } from "vitest";
import { getProductAnnouncementAuditEvents } from "../src/lib/vendor-watch-product-announcements";

const draft = {
  title: "Release update",
  message: "New features are available.",
  href: "/app/updates",
  status: "draft" as const,
};

describe("product announcement platform activity", () => {
  it("records only changed content fields as an edit", () => {
    expect(getProductAnnouncementAuditEvents(draft, {
      ...draft,
      title: "Updated release title",
    })).toEqual([{
      action: "platform.announcement_edited",
      metadata: {
        title: "Updated release title",
        status: "draft",
        changedFields: ["title"],
      },
    }]);
  });

  it("records publishing and archiving status transitions", () => {
    const published = { ...draft, status: "published" as const };
    expect(getProductAnnouncementAuditEvents(draft, published)).toEqual([{
      action: "platform.announcement_published",
      metadata: { title: draft.title, status: "published" },
    }]);
    expect(getProductAnnouncementAuditEvents(published, {
      ...published,
      status: "archived",
    })).toEqual([{
      action: "platform.announcement_archived",
      metadata: { title: draft.title, status: "archived" },
    }]);
  });

  it("records a content edit and publish when one request does both", () => {
    expect(getProductAnnouncementAuditEvents(draft, {
      ...draft,
      title: "Published release title",
      status: "published",
    }).map((event) => event.action)).toEqual([
      "platform.announcement_edited",
      "platform.announcement_published",
    ]);
  });

  it("does not create an event when announcement content and status are unchanged", () => {
    expect(getProductAnnouncementAuditEvents(draft, draft)).toEqual([]);
  });
});
