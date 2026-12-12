import { index, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

export const vendorWatchGoogleIdentitiesTable = pgTable(
  "vendor_watch_google_identities",
  {
    googleSubject: text("google_subject").primaryKey(),
    userId: text("user_id").notNull(),
    verifiedEmail: text("verified_email").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userIdIndex: index("vendor_watch_google_identities_user_id_index").on(table.userId),
    verifiedEmailUnique: uniqueIndex("vendor_watch_google_identities_verified_email_unique")
      .on(table.verifiedEmail),
  }),
);
